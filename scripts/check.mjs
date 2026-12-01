import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { SessionCatalog, groupProjects, readHistory } from "../src/history.mjs";
import { Preferences } from "../src/preferences.mjs";

for (const folder of ["src", "ui", "scripts"]) {
  const files = await readdir(folder, { recursive: true });
  for (const file of files.filter((item) => /\.(js|mjs|cjs)$/.test(item))) {
    const result = spawnSync(process.execPath, ["--check", path.join(folder, file)], { stdio: "inherit" });
    assert.equal(result.status, 0, file + " must parse");
  }
}

const testDirectory = await mkdtemp(path.join(tmpdir(), "agent-workbench-check-"));
const cwd = path.join(testDirectory, "同一个目录");
const claude = path.join(testDirectory, ".claude", "projects", "sample");
const codex = path.join(testDirectory, ".codex", "archived_sessions");
await Promise.all([mkdir(claude, { recursive: true }), mkdir(codex, { recursive: true }), mkdir(cwd, { recursive: true })]);
const sharedId = "7932e602-1c2e-4b6e-a078-7f9194eea1b8";
const stamp = "2025-01-01T02:00:00Z";
const claudeRows = Array.from({ length: 155 }, (_, index) => ({
  cwd, sessionId: sharedId, type: index % 2 ? "assistant" : "user", timestamp: stamp,
  message: { content: "消息 " + index },
}));
const rollout = [
  { type: "session_meta", payload: { id: sharedId, cwd, timestamp: stamp } },
  ...Array.from({ length: 155 }, (_, index) => ({
    type: "response_item", timestamp: stamp,
    payload: { type: "message", role: index % 2 ? "assistant" : "user", content: [{ type: "input_text", text: "对话 " + index }] },
  })),
];
const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
await writeFile(path.join(claude, sharedId + ".jsonl"), lines(claudeRows));
await writeFile(path.join(codex, "rollout-" + sharedId + ".jsonl.zst"), zstdCompressSync(Buffer.from(lines(rollout))));
const catalog = new SessionCatalog({ userHome: testDirectory, inheritShell: false });
let found = await catalog.scan();
assert.equal(found.length, 2);
assert.equal(groupProjects(found, []).length, 1);
assert.notEqual(found[0].key, found[1].key, "the Agent is part of the session identity");
for (const item of found) {
  const all = [];
  let cursor;
  do {
    const page = await readHistory(catalog.get(item.key), cursor);
    all.unshift(...page.messages);
    cursor = page.before;
  } while (cursor != null);
  assert.equal(all.length, 155, item.agent + " history pagination must not skip or duplicate records");
  assert.match(all[0].text, / 0$/);
  assert.match(all.at(-1).text, /154$/);
}
const prefs = new Preferences(path.join(testDirectory, "workbench.json"));
await prefs.load();
await prefs.updateProject(cwd, { agent: "codex", connections: { codex: "local" }, pinned: true });
await prefs.bind(catalog.get(found.find((entry) => entry.agent === "claude").key), "local");
assert.equal(prefs.project(cwd).agent, "codex");
assert.equal(prefs.project(cwd).pinned, true);
assert.equal(prefs.binding(catalog.get(found.find((entry) => entry.agent === "claude").key)), "local");
process.stdout.write("Syntax, native identity, old and compressed history, paging, and project preferences passed.\n");
