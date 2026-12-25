import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createZstdDecompress } from "node:zlib";
import {
  agyDesktopDataDir, directory, directoryKey, home, numberTime, previewText, projectId, projectName, sessionKey, uniqueHomes,
} from "./system.mjs";

const chunkSize = 256 * 1024;
const maxLine = 2 * 1024 * 1024;
const maxPage = 70;
const searchWindow = 24 * 1024 * 1024;

const json = (line) => {
  try { return JSON.parse(line); } catch { return null; }
};

async function entries(folder) {
  try { return await readdir(folder, { withFileTypes: true }); } catch { return []; }
}

async function fileStat(file) {
  try {
    const value = await stat(file);
    return value.isFile() ? value : null;
  } catch { return null; }
}

async function* filesIn(root, descend) {
  for (const item of await entries(root)) {
    const resolved = path.join(root, item.name);
    if (item.isDirectory() && descend) yield* filesIn(resolved, true);
    else if (item.isFile() && /\.jsonl(?:\.zst)?$/i.test(item.name)) yield resolved;
  }
}

async function* forwardLines(file, compressed = false) {
  const source = createReadStream(file, { highWaterMark: chunkSize });
  const stream = compressed ? source.pipe(createZstdDecompress()) : source;
  if (stream !== source) source.on("error", (error) => stream.destroy(error));
  let parts = [];
  let lineBytes = 0;
  try {
    for await (const chunk of stream) {
      let begin = 0;
      while (begin < chunk.length) {
        const newline = chunk.indexOf(10, begin);
        const end = newline < 0 ? chunk.length : newline;
        lineBytes += end - begin;
        if (lineBytes <= maxLine) parts.push(chunk.subarray(begin, end));
        else parts = [];
        if (newline < 0) break;
        if (parts.length) yield Buffer.concat(parts).toString("utf8");
        parts = [];
        lineBytes = 0;
        begin = newline + 1;
      }
    }
    if (parts.length) yield Buffer.concat(parts).toString("utf8");
  } finally {
    source.destroy();
    if (stream !== source) stream.destroy();
  }
}

async function head(file) {
  if (file.endsWith(".zst")) {
    const result = [];
    let bytes = 0;
    for await (const line of forwardLines(file, true)) {
      bytes += line.length;
      result.push(line);
      if (result.length >= 36 || bytes >= chunkSize) break;
    }
    return result;
  }
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(chunkSize);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const raw = buffer.subarray(0, bytesRead).toString("utf8");
    return raw.split("\n").slice(0, 100);
  } finally { await handle.close(); }
}

export function fullText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => ["text", "input_text", "output_text"].includes(part?.type))
    .map((part) => part.text || "").filter(Boolean).join("\n\n");
}

function realUserText(content) {
  const text = fullText(content).trim();
  const internal = /^(?:<environment_context>|# AGENTS\.md instructions|<system-reminder>|<local-command-|<command-name>|<user_shell_command>|<turn_aborted>|<INSTRUCTIONS>\s*(?:#|$))/i;
  return internal.test(text) ? "" : text;
}

function toolData(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part?.type === "tool_use")
    .map((part) => ({
      title: part.name || "工具",
      text: previewText(part.input?.command || part.input?.file_path || part.input?.description, 400),
    }));
}

export function decodeHistory(agent, value) {
  if (!value) return null;
  if (agent === "claude") {
    if (value.isSidechain || !["user", "assistant"].includes(value.type)) return null;
    const content = value.message?.content;
    const text = value.type === "user" ? realUserText(content) : fullText(content);
    const tools = value.type === "assistant" ? toolData(content) : [];
    return text || tools.length
      ? { role: value.type, text, time: numberTime(value.timestamp), tools }
      : null;
  }
  if (agent !== "codex" || value.type !== "response_item") return null;
  const item = value.payload;
  if (item?.type === "message" && ["user", "assistant"].includes(item.role)) {
    const text = item.role === "user" ? realUserText(item.content) : fullText(item.content);
    return text ? { role: item.role, text, time: numberTime(value.timestamp), tools: [] } : null;
  }
  if (["function_call", "custom_tool_call"].includes(item?.type)) {
    return {
      role: "assistant", text: "", time: numberTime(value.timestamp),
      tools: [{ title: item.name || "工具", text: previewText(item.arguments || item.input, 460) }],
    };
  }
  return null;
}

function session(agent, scope, nativeId, cwd, detail) {
  return {
    key: sessionKey(agent, directoryKey(scope) || scope, nativeId),
    agent, nativeId, scope, cwd: directory(cwd),
    ...detail,
  };
}

export function publicSession(entry) {
  return {
    key: entry.key, agent: entry.agent, nativeId: entry.nativeId,
    cwd: entry.cwd, project: projectId(entry.cwd),
    title: entry.title, updated: entry.updated, archived: !!entry.archived,
    terminalAvailable: entry.agyDataDir !== agyDesktopDataDir,
  };
}

async function fileSession(agent, scope, file, archived, mtime, titles) {
  const lines = (await head(file)).map(json).filter(Boolean);
  if (!lines.length) return null;
  if (agent === "codex") {
    const meta = lines.find((row) => row.type === "session_meta")?.payload;
    if (!meta?.id || !meta.cwd || JSON.stringify(meta.source || "").includes('"subagent"')) return null;
    const first = lines.map((row) => decodeHistory(agent, row)).find((row) => row?.role === "user");
    return session(agent, scope, meta.id, meta.cwd, {
      title: previewText(titles.get(meta.id)?.title || first?.text) || "Codex 会话",
      updated: Math.max(titles.get(meta.id)?.updated || 0, mtime),
      file, archived, historyMode: meta.history_mode,
    });
  }
  const meta = lines.find((row) => row.cwd && row.sessionId && !row.isSidechain);
  if (!meta) return null;
  const first = lines.map((row) => decodeHistory(agent, row)).find((row) => row?.role === "user");
  const titleRow = lines.findLast((row) => row.type === "custom-title" && row.customTitle);
  return session(agent, scope, meta.sessionId, meta.cwd, {
    title: previewText(titleRow?.customTitle || titles.get(meta.sessionId)?.title || first?.text) || "Claude Code 会话",
    updated: Math.max(titles.get(meta.sessionId)?.updated || 0, mtime),
    file, archived: false,
  });
}

async function codexTitles(scope) {
  const titles = new Map();
  try {
    const file = path.join(scope, "session_index.jsonl");
    if (!(await fileStat(file))) return titles;
    for await (const line of forwardLines(file)) {
      const row = json(line);
      if (row?.id) titles.set(row.id, { title: row.thread_name, updated: numberTime(row.updated_at) });
    }
  } catch { /* Projects and histories are still available from rollouts. */ }
  return titles;
}

async function claudeTitles(folder) {
  const titles = new Map();
  try {
    const index = json(await readFile(path.join(folder, "sessions-index.json"), "utf8"));
    for (const row of index?.entries || []) {
      if (row.sessionId) titles.set(row.sessionId, {
        title: row.customTitle || row.summary, updated: numberTime(row.modified),
      });
    }
  } catch { /* Older versions and new transcripts may have no index. */ }
  return titles;
}

async function codexDatabase(scope, titles) {
  const names = (await entries(scope)).filter((file) => file.isFile() && /^state_\d+\.sqlite$/.test(file.name))
    .map((file) => file.name).sort((left, right) => Number(right.match(/\d+/)[0]) - Number(left.match(/\d+/)[0]));
  for (const name of names) {
    let database;
    try {
      database = new DatabaseSync(path.join(scope, name), { readOnly: true });
      database.exec("PRAGMA busy_timeout=500");
      const cols = new Set(database.prepare("PRAGMA table_info(threads)").all().map((col) => col.name));
      if (!["id", "cwd", "rollout_path"].every((col) => cols.has(col))) continue;
      const columns = ["id", "cwd", "rollout_path", "title", "name", "preview", "first_user_message",
        "updated_at", "updated_at_ms", "archived", "source", "thread_source", "history_mode"].filter((col) => cols.has(col));
      const children = database.prepare("PRAGMA table_info(thread_spawn_edges)").all()
        .some((col) => col.name === "child_thread_id");
      const where = children ? " WHERE NOT EXISTS (SELECT 1 FROM thread_spawn_edges WHERE child_thread_id = threads.id)" : "";
      const rows = database.prepare("SELECT " + columns.join(",") + " FROM threads" + where).all();
      const included = new Set();
      const skipped = new Set();
      if (children) {
        for (const row of database.prepare(
          "SELECT rollout_path FROM threads WHERE EXISTS (SELECT 1 FROM thread_spawn_edges WHERE child_thread_id = threads.id)"
        ).iterate()) {
          if (row.rollout_path) skipped.add(directoryKey(row.rollout_path).replace(/\.zst$/, ""));
        }
      }
      const result = [];
      for (const row of rows) {
        if (row.rollout_path) included.add(directoryKey(row.rollout_path).replace(/\.zst$/, ""));
        if (!row.id || !row.cwd || /subagent/i.test(row.source || "")) continue;
        const indexed = titles.get(row.id);
        result.push(session("codex", scope, row.id, row.cwd, {
          file: row.rollout_path, historyMode: row.history_mode,
          title: previewText(indexed?.title || row.name || row.title || row.preview || row.first_user_message) || "Codex 会话",
          updated: Math.max(indexed?.updated || 0, numberTime(row.updated_at_ms ?? row.updated_at)),
          archived: !!row.archived,
        }));
      }
      return { result, paths: new Set([...included, ...skipped]) };
    } catch { /* The provider may be upgrading the index. The rollouts remain readable. */ }
    finally { database?.close(); }
  }
  return { result: [], paths: new Set() };
}

function firstAntigravityDirectory(value) {
  const parsed = json(value);
  for (const uri of Array.isArray(parsed) ? parsed : []) {
    if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
    try { return directory(fileURLToPath(uri)); }
    catch {
      try {
        const pathname = decodeURIComponent(new URL(uri).pathname);
        return directory(pathname.replace(/^\/([a-z]:)/i, "$1"));
      } catch { /* A malformed workspace URI does not supply a local working directory. */ }
    }
  }
  return "";
}

async function antigravityDatabase(userHome) {
  const found = new Map();
  const cliDataDir = "antigravity-cli";
  const dataDirs = [cliDataDir, agyDesktopDataDir];
  const gemini = path.join(userHome, ".gemini");
  const conversationFiles = await Promise.all(dataDirs.map((location) => entries(path.join(gemini, location, "conversations"))));
  const [cliTrajectories, desktopTrajectories] = conversationFiles.map((files) => new Set(
    files.filter((item) => item.isFile() && /\.(?:db|pb)$/i.test(item.name))
      .map((item) => item.name.replace(/\.(?:db|pb)$/i, "").toLowerCase()),
  ));
  for (const location of dataDirs) {
    const file = path.join(gemini, location, "conversation_summaries.db");
    if (!(await fileStat(file))) continue;
    let database;
    try {
      database = new DatabaseSync(file, { readOnly: true });
      database.exec("PRAGMA busy_timeout=500");
      const cols = new Set(database.prepare("PRAGMA table_info(conversation_summaries)").all().map((row) => row.name));
      const core = ["conversation_id", "title", "preview", "last_modified_time", "workspace_uris", "parent_conversation_id", "app_data_dir"];
      if (!core.slice(0, 5).every((name) => cols.has(name))) continue;
      const hasIndex = !!database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get();
      const sql = "SELECT " + core.filter((name) => cols.has(name)).join(",") + " FROM conversation_summaries";
      for (const row of database.prepare(sql).iterate()) {
        if (typeof row.conversation_id !== "string" || row.parent_conversation_id) continue;
        const cwd = firstAntigravityDirectory(row.workspace_uris);
        const old = found.get(row.conversation_id);
        if (old && !(old.cwd === "" && cwd) && !(hasIndex && !old.hasIndex)) continue;
        const id = row.conversation_id.toLowerCase();
        const hasCli = cliTrajectories.has(id);
        const hasDesktop = desktopTrajectories.has(id);
        let agyDataDir = dataDirs.includes(row.app_data_dir) ? row.app_data_dir : location;
        // A CLI summary can point at a trajectory that only exists in the desktop store.
        if (hasCli !== hasDesktop) agyDataDir = hasDesktop ? agyDesktopDataDir : cliDataDir;
        found.set(row.conversation_id, session("agy", "native", row.conversation_id, cwd || old?.cwd, {
          title: old?.title || previewText(row.title || row.preview) || "Antigravity 会话",
          preview: old?.preview || (typeof row.preview === "string" ? row.preview.slice(0, 2000) : ""),
          historyDb: file, hasIndex, agyDataDir, updated: Math.max(numberTime(row.last_modified_time), old?.updated || 0),
        }));
      }
    } catch { /* A running Antigravity can replace its indexes; retry on the next refresh. */ }
    finally { database?.close(); }
  }
  return [...found.values()];
}

export function readAntigravityIndex(entry, before, visit) {
  let database;
  try {
    database = new DatabaseSync(entry.historyDb, { readOnly: true });
    database.exec("PRAGMA busy_timeout=500");
    const indexed = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get();
    if (!indexed) return null;
    const rows = database.prepare(
      "SELECT chunk_index, CAST(last_modified_time AS TEXT) AS recorded_at, user_step_byte_offsets, agent_step_byte_offsets, user_body, agent_body " +
      "FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index",
    ).iterate(entry.nativeId);
    const result = new Map();
    const addRole = (row, prefix, role) => {
      const body = Buffer.from(String(row[prefix + "_body"] || ""), "utf8");
      const rawOffsets = row[prefix + "_step_byte_offsets"];
      const offsets = json(typeof rawOffsets === "string" ? rawOffsets : Buffer.from(rawOffsets || []).toString("utf8"));
      if (!Array.isArray(offsets)) return;
      for (let i = 0; i < offsets.length; i++) {
        const step = offsets[i];
        if (!Array.isArray(step) || !Number.isInteger(step[0]) || !Number.isInteger(step[1])) continue;
        const end = offsets[i + 1]?.[1] ?? body.length;
        const text = body.subarray(step[1], end).toString("utf8").trim();
        if (text) result.set(String(step[0]) + "-" + role, {
          step: step[0], role, text, tools: [], time: numberTime(row.recorded_at), historyPosition: "step:" + step[0],
        });
      }
    };
    for (const row of rows) {
      addRole(row, "user", "user");
      addRole(row, "agent", "assistant");
    }
    const all = [...result.values()].sort((a, b) => a.step - b.step);
    if (!all.length) return null;
    if (visit) all.forEach((row, index) => visit(row, index + 1));
    const end = Number.isSafeInteger(before) && before > 0 ? Math.min(all.length, before) : all.length;
    const start = Math.max(0, end - maxPage);
    return { messages: all.slice(start, end), before: start || null, indexed: true };
  } catch { return null; }
  finally { database?.close(); }
}

export class SessionCatalog {
  #cache = new Map();
  #local = new Map();
  #remote = new Map();
  #remembered = new Map();

  constructor({ userHome = home, inheritShell = true } = {}) {
    this.home = userHome;
    this.claudeHomes = uniqueHomes(inheritShell ? process.env.CLAUDE_CONFIG_DIR : "", path.join(userHome, ".claude"));
    this.codexHomes = uniqueHomes(inheritShell ? process.env.CODEX_HOME : "", path.join(userHome, ".codex"));
  }

  get(key) { return this.#local.get(key) || this.#remote.get(key) || this.#remembered.get(key); }

  remember(agent, scope, nativeId, cwd, detail = {}) {
    const entry = session(agent, scope, nativeId, cwd, { updated: Date.now(), title: "新会话", ...detail });
    this.#remembered.set(entry.key, entry);
    return this.get(entry.key);
  }

  replaceRemote(agent, entries) {
    for (const [key, value] of this.#remote) if (value.agent === agent) this.#remote.delete(key);
    for (const item of entries) {
      if (typeof item.sessionId !== "string") continue;
      const entry = session(agent, "native", item.sessionId, item.cwd, {
        title: previewText(item.title) || "本机会话",
        updated: numberTime(item.updatedAt),
      });
      this.#remote.set(entry.key, entry);
    }
  }

  async #parseFile(agent, scope, file, archived, titles, output) {
    let cached = this.#cache.get(file);
    const meta = await fileStat(file);
    if (!meta) return;
    if (!cached || cached.size !== meta.size || cached.updated !== meta.mtimeMs ||
      cached.indexedTitle !== titles.get(cached.entry?.nativeId)?.title) {
      let parsed;
      try { parsed = await fileSession(agent, scope, file, archived, meta.mtimeMs, titles); }
      catch { return; }
      cached = { entry: parsed, size: meta.size, updated: meta.mtimeMs, indexedTitle: titles.get(parsed?.nativeId)?.title };
      this.#cache.set(file, cached);
    }
    if (cached.entry) output.set(cached.entry.key, cached.entry);
  }

  async scan() {
    const output = new Map();
    const parseBatch = async (candidates, parse) => {
      let batch = [];
      for await (const file of candidates) {
        batch.push(file);
        if (batch.length < 12) continue;
        await Promise.all(batch.map(parse));
        batch = [];
      }
      await Promise.all(batch.map(parse));
    };
    await Promise.all([
      (async () => {
        for (const scope of this.claudeHomes) {
          const projects = path.join(scope, "projects");
          await Promise.all((await entries(projects)).filter((item) => item.isDirectory()).map(async (item) => {
            const project = path.join(projects, item.name);
            const titles = await claudeTitles(project);
            await parseBatch(filesIn(project, false), (file) => this.#parseFile("claude", scope, file, false, titles, output));
          }));
        }
      })(),
      (async () => {
        for (const scope of this.codexHomes) {
          const titles = await codexTitles(scope);
          const { result, paths } = await codexDatabase(scope, titles);
          for (const item of result) output.set(item.key, item);
          for (const bin of ["sessions", "archived_sessions"]) {
            await parseBatch(filesIn(path.join(scope, bin), true), async (file) => {
              if (paths.has(directoryKey(file).replace(/\.zst$/, ""))) return;
              await this.#parseFile("codex", scope, file, bin === "archived_sessions", titles, output);
            });
          }
        }
      })(),
      (async () => {
        for (const item of await antigravityDatabase(this.home)) output.set(item.key, item);
      })(),
    ]);
    this.#local = output;
    return this.list();
  }

  list() {
    return Array.from(new Map([...this.#remembered, ...this.#remote, ...this.#local]).values(), publicSession)
      .sort((left, right) => right.updated - left.updated || left.title.localeCompare(right.title));
  }
}

export function groupProjects(sessions, manual) {
  const projects = new Map();
  for (const cwd of manual || []) {
    if (directory(cwd)) projects.set(projectId(cwd), { id: projectId(cwd), cwd, name: projectName(cwd), updated: 0, sessions: [] });
  }
  for (const entry of sessions) {
    if (!projects.has(entry.project)) projects.set(entry.project, {
      id: entry.project, cwd: entry.cwd, name: entry.cwd ? projectName(entry.cwd) : "未记录目录", updated: entry.updated, sessions: [],
    });
    const project = projects.get(entry.project);
    project.sessions.push(entry);
    project.updated = Math.max(project.updated, entry.updated || 0);
  }
  return [...projects.values()].sort((a, b) => b.updated - a.updated || a.name.localeCompare(b.name));
}

async function reversePage(file, agent, size, before) {
  const messages = [];
  const handle = await open(file, "r");
  let end = Math.min(size, before ?? size);
  const scanStart = end;
  let scanBytes = 0;
  let pending = Buffer.alloc(0);
  let oversize = false;
  let next = 0;
  let boundarySeen = false;
  const accept = (left, offset) => {
    if (oversize || pending.length + left.length > maxLine) return;
    const raw = pending.length ? Buffer.concat([left, pending]) : left;
    const item = decodeHistory(agent, json(raw.toString("utf8")));
    if (item) messages.push({ ...item, historyPosition: "byte:" + offset });
  };

  try {
    while (end > 0) {
      const size = Math.min(chunkSize, end);
      const start = end - size;
      const chunk = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(chunk, 0, size, start);
      end = start;
      scanBytes += bytesRead;
      let at = bytesRead;
      while (at > 0) {
        const newline = chunk.lastIndexOf(10, at - 1);
        if (newline < 0) break;
        const startOfLine = start + newline + 1;
        accept(chunk.subarray(newline + 1, at), startOfLine);
        pending = Buffer.alloc(0);
        oversize = false;
        at = newline;
        if (startOfLine < scanStart) {
          next = startOfLine;
          boundarySeen = true;
          if (messages.length >= maxPage || scanBytes >= searchWindow) {
            return { messages: messages.reverse(), before: next };
          }
        }
      }
      if (at && !oversize) {
        if (at + pending.length > maxLine) { oversize = true; pending = Buffer.alloc(0); }
        else pending = Buffer.concat([chunk.subarray(0, at), pending]);
      }
      if (scanBytes >= searchWindow && boundarySeen) return { messages: messages.reverse(), before: next };
    }
    accept(Buffer.alloc(0), 0);
    return { messages: messages.reverse(), before: null };
  } finally { await handle.close(); }
}

async function compressedPage(file, agent, before) {
  const start = before == null ? Infinity : before;
  const ring = Array(maxPage);
  let accepted = 0;
  for await (const line of forwardLines(file, true)) {
    const row = decodeHistory(agent, json(line));
    if (!row) continue;
    if (accepted >= start) break;
    ring[accepted % maxPage] = { ...row, historyPosition: "row:" + (accepted + 1) };
    accepted++;
    if (accepted % 500 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  const count = Math.min(accepted, maxPage);
  const oldest = accepted - count;
  return { messages: Array.from({ length: count }, (_, i) => ring[(oldest + i) % maxPage]), before: oldest || null };
}

async function historyFile(entry) {
  if (!entry?.file) return null;
  let file = entry.file;
  let meta = await fileStat(file);
  if (!meta && !file.endsWith(".zst")) {
    file += ".zst";
    meta = await fileStat(file);
  }
  return meta ? { file, size: meta.size } : null;
}

export async function visitCompressedHistory(entry, visit, signal) {
  const source = await historyFile(entry);
  if (!source?.file.endsWith(".zst")) return false;
  let ordinal = 0;
  for await (const line of forwardLines(source.file, true)) {
    signal?.throwIfAborted();
    const row = decodeHistory(entry.agent, json(line));
    if (row) { ordinal++; visit({ ...row, historyPosition: "row:" + ordinal }, ordinal); }
  }
  return true;
}

export async function readHistory(entry, before = null) {
  const source = await historyFile(entry);
  if (!source) return { messages: [], before: null, missing: true };
  const cursor = Number.isSafeInteger(before) && before > 0 ? before : null;
  return source.file.endsWith(".zst")
    ? compressedPage(source.file, entry.agent, cursor)
    : reversePage(source.file, entry.agent, source.size, cursor);
}
