import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { lstat, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runCli } from "./system.mjs";

const git = { command: "git", args: ["--no-optional-locks"] };
const textLimit = 240000;
const fileLimit = 240;
const splitPaths = (text) => text.split("\0").filter(Boolean);

function within(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

async function status(root) {
  const { stdout } = await runCli(git, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { cwd: root });
  return splitPaths(stdout).map((line) => line.slice(3));
}

async function revision(root) {
  try { return (await runCli(git, ["rev-parse", "--verify", "HEAD"], { cwd: root })).stdout.trim(); }
  catch { return ""; }
}

const hash = (data) => createHash("sha256").update(data).digest("hex");
function textState(data) {
  const text = typeof data === "string" ? data : data.toString("utf8");
  return { hash: hash(data), text: /[\0\uFFFD]/.test(text) ? null : text };
}

async function workingFile(root, name) {
  const file = path.resolve(root, name);
  try {
    const meta = await lstat(file);
    if (!meta.isFile()) return null;
    const resolved = await realpath(file);
    if (!within(root, resolved) || resolved === root) return null;
    if (meta.size <= textLimit) return textState(await readFile(resolved));
    const { stdout } = await runCli(git, ["hash-object", "--no-filters", "--", resolved], { cwd: root });
    return { hash: stdout.trim(), text: null };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

async function committedFile(root, head, name) {
  if (!head) return null;
  const object = head + ":" + name;
  let size;
  try { size = Number((await runCli(git, ["cat-file", "-s", object], { cwd: root })).stdout.trim()); }
  catch { return null; }
  if (size > textLimit) {
    return { hash: (await runCli(git, ["rev-parse", object], { cwd: root })).stdout.trim(), text: null };
  }
  return textState((await runCli(git, ["cat-file", "blob", object], { cwd: root, maxBuffer: textLimit * 2 })).stdout);
}

export async function captureWorktree(cwd) {
  try {
    const { stdout } = await runCli(git, ["rev-parse", "--show-toplevel"], { cwd });
    const root = await realpath(stdout.trim());
    const [head, paths] = await Promise.all([revision(root), status(root)]);
    const dirty = new Map();
    for (const file of paths.slice(0, fileLimit)) dirty.set(file, await workingFile(root, file));
    return { root, head, dirty, originalPaths: new Set(paths) };
  } catch { return null; }
}

export async function collectTurnChanges(before) {
  const after = await captureWorktree(before.root);
  if (!after) return null;
  const paths = new Set([...before.originalPaths, ...after.originalPaths]);
  if (before.head && after.head && before.head !== after.head) {
    const { stdout } = await runCli(git, ["diff", "--no-renames", "--name-only", "-z", before.head, after.head, "--"], { cwd: before.root });
    for (const file of splitPaths(stdout)) paths.add(file);
  } else if (before.head !== after.head) {
    const { stdout } = await runCli(git, ["ls-tree", "--name-only", "-r", "-z", before.head || after.head], { cwd: before.root });
    for (const file of splitPaths(stdout)) paths.add(file);
  }
  const files = [];
  let skipped = 0;
  for (const file of paths) {
    if (files.length >= fileLimit || (before.originalPaths.has(file) && !before.dirty.has(file))) { skipped++; continue; }
    try {
      const orig = before.dirty.has(file) ? before.dirty.get(file) : await committedFile(before.root, before.head, file);
      const next = after.dirty.has(file) ? after.dirty.get(file) : await workingFile(before.root, file);
      if (orig?.hash === next?.hash) continue;
      files.push({ path: file, kind: !orig ? "added" : !next ? "deleted" : "modified", preexisting: before.dirty.has(file),
        binary: (!!orig && orig.text === null) || (!!next && next.text === null), before: orig?.text ?? "", after: next?.text ?? "" });
    } catch { skipped++; }
  }
  return { root: before.root, files, skipped };
}

export async function makeDetachedWorktree(cwd, destination) {
  const { stdout } = await runCli(git, ["rev-parse", "--show-toplevel"], { cwd });
  const root = await realpath(stdout.trim());
  const target = await realpath(destination);
  const meta = await lstat(target);
  if (!meta.isDirectory() || path.relative(root, target) === "") throw new Error("请选择作为独立工作目录的空文件夹。");
  await runCli(git, ["worktree", "add", "--detach", "--", target, "HEAD"], { cwd: root, timeout: 30000 });
  return target;
}

async function gitDiff(file) {
  if (file.binary) return "二进制或较大的文件。可在原项目中查看完整差异。";
  const temp = await mkdtemp(path.join(tmpdir(), "workbench-diff-"));
  const left = path.join(temp, "before");
  const right = path.join(temp, "after");
  try {
    await Promise.all([writeFile(left, file.before), writeFile(right, file.after)]);
    let stdout;
    try { ({ stdout } = await runCli(git, ["diff", "--no-index", "--no-color", "--", left, right])); }
    catch (error) { if (error.code !== 1) throw error; stdout = error.stdout; }
    return stdout.split(/\r?\n/).slice(4).join("\n") || "只有文件状态发生变化。";
  } finally {
    await Promise.allSettled([unlink(left), unlink(right)]);
    await rmdir(temp).catch(() => {});
  }
}

export class TurnChanges {
  #database;
  constructor(file) { this.file = file; }

  #open() {
    if (this.#database) return this.#database;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const db = new DatabaseSync(this.file);
    db.exec("CREATE TABLE IF NOT EXISTS turn_changes (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, started INTEGER NOT NULL, info TEXT NOT NULL)");
    db.exec("CREATE INDEX IF NOT EXISTS turn_changes_session ON turn_changes(session_key, started DESC)");
    return (this.#database = db);
  }

  save(job, changes) {
    this.#open().prepare("INSERT OR REPLACE INTO turn_changes VALUES (?, ?, ?, ?)")
      .run(job.id, job.key, job.started, JSON.stringify(changes));
  }

  list(key) {
    return this.#open().prepare("SELECT id, started, info FROM turn_changes WHERE session_key = ? ORDER BY started DESC LIMIT 40").all(key)
      .map((row) => {
        const { files, ...info } = JSON.parse(row.info);
        return { id: row.id, started: row.started, ...info,
          files: files.map(({ before, after, ...file }) => file) };
      });
  }

  #file(key, id, name) {
    const row = this.#open().prepare("SELECT info FROM turn_changes WHERE session_key = ? AND id = ?").get(key, id);
    const record = row && JSON.parse(row.info);
    const file = record?.files.find((item) => item.path === name);
    if (!file) throw new Error("找不到该轮记录的文件改动。");
    return { file, root: record.root };
  }

  diff(key, id, name) { return gitDiff(this.#file(key, id, name).file); }

  async restore(key, id, name, trash) {
    const { file, root: originalRoot } = this.#file(key, id, name);
    if (file.binary) throw new Error("此文件仅支持查看改动状态。");
    const root = await realpath(originalRoot);
    const destination = path.resolve(root, name);
    const parent = await realpath(path.dirname(destination));
    if (!within(root, destination) || !within(root, parent)) throw new Error("文件已离开原工作目录。");
    const verify = async () => {
      const actual = await workingFile(root, name);
      if (file.kind === "deleted" ? !!actual : actual?.text !== file.after) {
        throw new Error("文件在本轮结束后又发生了变化。请核对当前工作区。");
      }
    };
    await verify();
    if (file.kind === "added") return trash(destination);
    if (file.kind === "deleted") return writeFile(destination, file.before, { flag: "wx" });
    const mode = (await lstat(destination)).mode;
    const temp = path.join(parent, `.workbench-restore-${randomUUID()}`);
    try {
      await writeFile(temp, file.before, { flag: "wx", mode });
      await verify();
      await rename(temp, destination);
    } finally { await unlink(temp).catch(() => {}); }
  }

  close() { this.#database?.close(); this.#database = undefined; }
}
