import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { collectHandoff, displayHandoffPrompt, handoffPrompt, planHandoff } from "../src/handoff.mjs";
import { maxPromptLength } from "../src/system.mjs";
import { SessionCatalog, groupProjects, readHistory } from "../src/history.mjs";
import { Preferences, localProviderName } from "../src/preferences.mjs";
import { Workbench } from "../src/workbench.mjs";
import { applyModelSelection } from "../src/adapters/acp.mjs";
import { acpModelReport } from "../src/model-options.mjs";
import { captureWorktree, collectTurnChanges, makeDetachedWorktree, TurnChanges } from "../src/turn-changes.mjs";
import { displayAttachments, inlineImages, previewReference, promptWithAttachments, resolveReference, saveClipboardImage, verifyAttachments } from "../src/content.mjs";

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
  { type: "session_meta", payload: { id: sharedId, cwd, timestamp: stamp, history_mode: "paginated" } },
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
assert.equal(catalog.get(found.find((entry) => entry.agent === "codex").key).historyMode, "paginated");

const ccDir = path.join(testDirectory, ".cc-switch");
const claudeDir = path.join(testDirectory, ".claude");
const projectClaudeDir = path.join(cwd, ".claude");
const geminiDir = path.join(testDirectory, ".gemini");
await Promise.all([mkdir(ccDir), mkdir(projectClaudeDir), mkdir(geminiDir)]);
const endpoint = "https://claude-fixture.example.test/v1";
const claudeSettings = (url) => JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } });
const ccDb = new DatabaseSync(path.join(ccDir, "cc-switch.db"));
try {
  ccDb.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER)");
  const insert = ccDb.prepare("INSERT INTO providers VALUES (?, 'claude', ?, ?, ?)");
  insert.run("synced", "Synced provider", claudeSettings(endpoint), 1);
  insert.run("device", "Local provider", claudeSettings(endpoint), 0);
} finally { ccDb.close(); }
await Promise.all([
  writeFile(path.join(ccDir, "settings.json"), JSON.stringify({ currentProviderClaude: "device" })),
  writeFile(path.join(claudeDir, "settings.json"), claudeSettings(endpoint)),
  writeFile(path.join(testDirectory, ".codex", "config.toml"),
    'model_provider = "fixture"\n[model_providers.fixture]\nname = "Codex provider"\nbase_url = "https://example.test/v1"'),
  writeFile(path.join(geminiDir, ".env"), "GEMINI_API_KEY=fixture\nGOOGLE_GEMINI_BASE_URL=https://gemini-fixture.test/v1"),
]);
const providerOptions = { root: testDirectory, cwd, env: {} };
assert.equal(await localProviderName("claude", providerOptions), "Local provider");
assert.equal(await localProviderName("codex", providerOptions), "Codex provider");
assert.equal(await localProviderName("gemini", providerOptions), "gemini-fixture.test");
assert.equal(await localProviderName("opencode", providerOptions), "");
await writeFile(path.join(projectClaudeDir, "settings.local.json"), claudeSettings("https://secret:password@override.test/private?token=hidden"));
assert.equal(await localProviderName("claude", providerOptions), "override.test");

const agyCli = path.join(testDirectory, ".gemini", "antigravity-cli");
const agyDesktop = path.join(testDirectory, ".gemini", "antigravity");
await Promise.all([agyCli, agyDesktop].map((root) => mkdir(path.join(root, "conversations"), { recursive: true })));
const agyIndex = new DatabaseSync(path.join(agyCli, "conversation_summaries.db"));
try {
  agyIndex.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT, app_data_dir TEXT
  )`);
  const uri = JSON.stringify([pathToFileURL(cwd).href]);
  const insert = agyIndex.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)");
  insert.run("desktop-session", "Desktop session", "", stamp, uri, "antigravity");
  insert.run("cli-session", "CLI session", "", stamp, uri, "antigravity-cli");
  insert.run("legacy-session", "Session without a stored origin", "", stamp, uri, null);
} finally { agyIndex.close(); }
await Promise.all([
  writeFile(path.join(agyDesktop, "conversations", "desktop-session.db"), ""),
  writeFile(path.join(agyDesktop, "conversations", "legacy-session.pb"), ""),
  writeFile(path.join(agyCli, "conversations", "cli-session.db"), ""),
]);
found = await catalog.scan();
for (const nativeId of ["desktop-session", "legacy-session"]) {
  const entry = found.find((item) => item.agent === "agy" && item.nativeId === nativeId);
  assert.equal(catalog.get(entry.key).agyDataDir, "antigravity");
  assert.equal(entry.terminalAvailable, false);
}
const cliEntry = found.find((item) => item.agent === "agy" && item.nativeId === "cli-session");
assert.equal(catalog.get(cliEntry.key).agyDataDir, "antigravity-cli");
assert.equal(cliEntry.terminalAvailable, true);
const agy = catalog.get(cliEntry.key);
await prefs.bind(agy, "local", "auto");
await prefs.bind(agy, "local");
await prefs.updateUI({ draftAgent: "agy", draftExecutionMode: "accept-edits" });
const restored = new Preferences(prefs.location);
await restored.load();
assert.equal(restored.executionMode(agy), "auto");
assert.equal(restored.snapshot().ui.draftExecutionMode, "accept-edits");
await assert.rejects(restored.bind(agy, "local", "unsupported"), /执行模式/);
await restored.bind(agy, "local", "");
assert.equal(restored.executionMode(agy), "");

const draftKey = "draft:fork:test";
const fork = { sourceKey: agy.key, sourceAgent: "agy", sourceTitle: agy.title, range: "recent", draftKey };
const forkDraft = { key: draftKey, cwd, title: "分支草稿", agent: "codex", connection: "local", executionMode: "read-only", fork };
const savedForkView = { active: draftKey, drafts: { [draftKey]: "Continue from here" }, forkDrafts: { [draftKey]: forkDraft } };
await restored.updateUI(savedForkView);
const reloaded = new Preferences(prefs.location);
await reloaded.load();
assert.equal(reloaded.ui.forkDrafts[draftKey].fork.range, "recent");
assert.equal(reloaded.ui.forkDrafts[draftKey].executionMode, "read-only");
const target = catalog.get(found.find((entry) => entry.agent === "codex").key);
await reloaded.bind(target, "local", "read-only", { ...fork, pending: true });
assert.equal(reloaded.pendingFork(target).sourceKey, agy.key);
await reloaded.updateUI(savedForkView);
assert.equal(reloaded.ui.active, target.key);
assert.equal(reloaded.ui.forkDrafts[draftKey], undefined, "a stale renderer save must not recreate a bound fork draft");
await reloaded.finishFork(target.key);
await reloaded.bind(target, "local");
assert.equal(reloaded.pendingFork(target), null);
assert.equal(reloaded.forkInfo(target).sourceKey, agy.key, "changing the connection preserves the fork source");

const dialogue = Array.from({ length: 8 }, (_, index) => [
  { role: "user", text: "source-user-" + index },
  { role: "assistant", text: "source-answer-" + index },
]).flat();
const readSource = async (before) => before == null
  ? { messages: dialogue.slice(8), before: 8 }
  : { messages: dialogue.slice(0, before), before: null };
const prompt = "Continue this work\n\n本轮用户请求\nIncluding this line";
const recent = await handoffPrompt(readSource, fork, prompt);
assert.doesNotMatch(recent, /source-user-[01]/);
assert.ok(recent.indexOf("source-user-2") < recent.indexOf("source-answer-7"));
assert.equal(displayHandoffPrompt(recent), prompt);
const all = await handoffPrompt(readSource, { ...fork, range: "all" }, prompt);
assert.match(all, /source-user-0/);
const longDialogue = [...dialogue, { role: "assistant", text: "A\n".repeat(maxPromptLength) + "last constraint" }];
const limited = planHandoff(longDialogue, { ...fork, range: "all" }, prompt, { window: 4096 });
assert.ok(limited.compressed && limited.estimated <= limited.budget && limited.window === 4096);
assert.match(limited.text, /source-user-0/);
assert.match(limited.text, /last constraint/);
assert.equal(displayHandoffPrompt(limited.text), prompt);
assert.equal(planHandoff(dialogue, fork, prompt, { window: 8000 }).compressed, false);
const anchored = await collectHandoff(readSource, { ...fork, range: "through", anchor: "source-user-3" }, null, (row) => row.text);
assert.equal(anchored.at(-1).text, "source-user-3");
const included = planHandoff([
  { role: "user", text: "selected fixture", fingerprint: "available" },
  { role: "assistant", text: "excluded fixture", fingerprint: "marked" },
], { ...fork, range: "all", excluded: ["marked"], window: 8192 }, prompt);
assert.match(included.text, /selected fixture/);
assert.doesNotMatch(included.text, /excluded fixture/);
assert.equal(included.source, "手动填写");

await reloaded.addFolder(cwd);
await reloaded.hideProject(cwd, true);
await reloaded.removeFolder(cwd);
assert.equal(reloaded.folders.includes(cwd), false);
assert.equal(reloaded.project(cwd).hidden, true);
await reloaded.sessionView(target.key, { title: "可定位的旧会话", pinned: true, archived: false });
await reloaded.bind(target, "local", "read-only", undefined, { model: "custom-model-exact", effort: "high" });
await reloaded.recordModel(target.key, { model: "actual-response-model", effort: "high" });
await reloaded.bind(target, "local");
assert.equal(reloaded.modelSelection(target).model, "custom-model-exact");
assert.equal(reloaded.snapshot().sessions[target.key].modelInfo.model, "actual-response-model");

const workbench = new Workbench(reloaded, () => {}, "0.2.0");
workbench.catalog = catalog;
const snapshot = workbench.snapshot();
assert.equal(snapshot.version, "0.2.0");
const projected = snapshot.projects.flatMap((item) => item.sessions).find((item) => item.key === target.key);
assert.equal(projected.title, "可定位的旧会话");
assert.equal(projected.pinned, true);
assert.equal(projected.archived, false);
assert.ok(projected.readiness.label);
const firstMessage = (await workbench.history(target.key, 1)).messages[0];
const checkpoint = { sourceKey: target.key, range: "through", anchor: firstMessage.forkFingerprint, window: 8192 };
for (const agent of [target.agent, "kimi"]) {
  const preview = await workbench.previewFork({ agent, fork: checkpoint });
  assert.equal(preview.sourceMessages, 1, agent + " must stop at the selected message");
  assert.deepEqual(preview.choices.map((item) => item.key), [firstMessage.forkFingerprint]);
  assert.ok(preview.text.includes(firstMessage.text));
}
const hits = await workbench.searchMessages({ key: target.key, query: firstMessage.text });
assert.ok(hits.results.length);
const located = await workbench.historyMatch(hits.results[0]);
assert.equal(located.messages[located.index].text, firstMessage.text);
assert.equal((await workbench.searchMessages({ key: target.key, agent: "copilot", query: firstMessage.text })).results.length, 0);
assert.ok((await workbench.searchMessages({ key: target.key, agent: "codex", query: firstMessage.text })).results.length);
assert.ok((await workbench.exportSession(target.key, "json")).includes("可定位的旧会话"));
const lastUser = (await workbench.history(target.key, null)).messages.findLast((row) => row.role === "user");
await reloaded.saveFailure(target.key, { id: "uncertain-delivery", key: target.key, prompt: lastUser.text, dispatched: true,
  started: lastUser.time || Date.now(), attachments: [] });
await assert.rejects(workbench.retry({ key: target.key, id: "uncertain-delivery" }), /已出现在原生历史/);
const failureReload = new Preferences(reloaded.location);
await failureReload.load();
assert.equal(failureReload.failures[target.key].prompt, lastUser.text);
await reloaded.saveRun({ id: "restart-fixture", key: target.key, agent: "codex", started: lastUser.time || Date.now(),
  state: "starting", prompt: "未发出的工作", dispatched: false, tools: [], approvals: [] });
await workbench.checkPending("restart-fixture");
assert.equal(reloaded.pendingRuns["restart-fixture"], undefined);
assert.match(reloaded.failures[target.key].error, /发送前中断/);

const referenced = path.join(cwd, "引用文件.txt");
await writeFile(referenced, "one\ntwo\n目标行\nfour\n", "utf8");
const reference = resolveReference(pathToFileURL(referenced).href + "#L3");
const preview = await previewReference(reference);
assert.equal(preview.line, 3);
assert.equal(preview.rows.find((row) => row.number === 3).text, "目标行");
assert.equal(resolveReference("引用文件.txt:3", cwd).path, referenced);
assert.throws(() => resolveReference("javascript:alert(1)", cwd), /引用类型/);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+P2S8AAAAASUVORK5CYII=", "base64");
const screenshot = await saveClipboardImage(testDirectory, { data: png });
const files = await verifyAttachments([referenced, screenshot]);
assert.equal((await inlineImages(files))[0].mimeType, "image/png");
const normalized = displayAttachments(promptWithAttachments("保留原始消息", files));
assert.equal(normalized.text, "保留原始消息");
assert.deepEqual(normalized.attachments.map((item) => item.path), [referenced, screenshot.path]);
const withImageTags = displayAttachments(promptWithAttachments("识别原生图片", files) + "\n\n<image name=[Image #1]>\n\n</image>");
assert.equal(withImageTags.text, "识别原生图片");
assert.equal(withImageTags.attachments.length, 2);

let state = { configOptions: [
  { id: "provider-model", type: "select", category: "model", currentValue: "old-id", options: [] },
  { id: "effort", type: "select", category: "thought_level", currentValue: "low", options: [] },
] };
const changes = [];
state = await applyModelSelection({ async call(method, params) {
  assert.equal(method, "session/set_config_option");
  changes.push([params.configId, params.value]);
  state = { configOptions: state.configOptions.map((item) => item.id === params.configId ? { ...item, currentValue: params.value } : item) };
  return state;
} }, "native-fixture", state, { model: "user-custom-model", effort: "high" }, "kimi");
assert.deepEqual(changes, [["provider-model", "user-custom-model"], ["effort", "high"]]);
assert.equal(acpModelReport(state).model, "user-custom-model");
assert.equal(acpModelReport(state).effort, "high");
const gitFolder = path.join(testDirectory, "change-fixture");
await mkdir(gitFolder);
const git = (...args) => {
  const run = spawnSync("git", ["-c", "user.name=Workbench Fixture", "-c", "user.email=fixture@example.test",
    "-c", "core.autocrlf=false", ...args], { cwd: gitFolder, encoding: "utf8", windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};
git("init", "--quiet");
await Promise.all(["unchanged.txt", "working.txt"].map((file) => writeFile(path.join(gitFolder, file), "committed\n")));
git("add", "--", "unchanged.txt", "working.txt");
const rootCommit = git("commit-tree", git("write-tree"), "-m", "Fixture baseline");
git("update-ref", "--no-deref", "HEAD", rootCommit);
await Promise.all(["unchanged.txt", "working.txt"].map((file) => writeFile(path.join(gitFolder, file), "preexisting\n")));
const baseline = await captureWorktree(gitFolder);
assert.ok(baseline);
await writeFile(path.join(gitFolder, "working.txt"), "preexisting\nbetween-send-and-reply\n");
const recorded = await collectTurnChanges(baseline);
assert.deepEqual(recorded.files.map((item) => item.path), ["working.txt"]);
assert.equal(recorded.files[0].preexisting, true);
const changeStore = new TurnChanges(path.join(testDirectory, "changes-fixture.sqlite"));
changeStore.save({ id: "turn", key: "session", started: Date.now() }, recorded);
assert.match(await changeStore.diff("session", "turn", "working.txt"), /\+between-send-and-reply/);
assert.equal(changeStore.list("session")[0].files[0].before, undefined);
await changeStore.restore("session", "turn", "working.txt", () => assert.fail("A modification must not trash a file."));
assert.equal(await (await import("node:fs/promises")).readFile(path.join(gitFolder, "working.txt"), "utf8"), "preexisting\n");
await assert.rejects(changeStore.restore("session", "turn", "working.txt"), /又发生了变化/);
const createdTree = path.join(testDirectory, "detached-worktree");
await mkdir(createdTree);
// The helper returns a canonical path. Temp folders may use /var or a Windows 8.3 alias.
assert.equal(await makeDetachedWorktree(gitFolder, createdTree), await realpath(createdTree));
assert.equal(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: createdTree }).status, 1);
changeStore.close();
process.stdout.write("Native history, indexed search, export, recovery, attachments, model controls, context-aware forks, and turn diffs passed.\n");
