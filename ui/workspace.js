"use strict";

const api = window.workbench;
const get = (id) => document.getElementById(id);
const dialog = get("dialog");
const modal = get("dialog-body");
const reader = get("reader");
const message = get("message");
const tree = get("tree");
const md = globalThis.markdownit?.({ html: false, linkify: false, breaks: false });
if (md) {
  const validLink = md.validateLink.bind(md);
  md.validateLink = (value) => /^(?:file:|[a-z]:[\\/])/i.test(value) || validLink(value);
}
const escape = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);
const fenceOpen = /<pre><code(?: class="language-([^"]+)")?>/g;
const markdown = (text) => {
  if (!md) return escape(text);
  return md.render(String(text || "")).replace(fenceOpen, (match, lang) =>
    "<pre>" + (lang ? '<span class="md-lang">' + escape(lang) + "</span>" : "") +
    '<button type="button" class="md-copy">' + ICON.copy + "<span>复制</span></button><code" + (lang ? ' class="language-' + escape(lang) + '"' : "") + ">");
};
const svg = (inner, size = 16) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="' + size + '" height="' + size + '">' + inner + "</svg>";
const ICON = {
  chevron: svg('<path d="m9 18 6-6-6-6"/>', 12),
  chevronDown: svg('<path d="m6 9 6 6 6-6"/>', 12),
  pin: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" width="9" height="9" class="pin-mark"><rect x="3.7" y="3.7" width="8.6" height="8.6" rx="1.6" transform="rotate(45 8 8)"/></svg>',
  pencil: svg('<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>', 11),
  send: svg('<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>', 15),
  stop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" width="12" height="12"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg>',
  wrench: svg('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>', 12),
  copy: svg('<rect width="13" height="13" x="9" y="9" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', 12),
  plug: svg('<path d="M12 22v-5"/><path d="M9 2v6"/><path d="M15 2v6"/><path d="M18 8v5a6 6 0 0 1-12 0V8Z"/>', 12),
  cpu: svg('<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>', 12),
};
const onGoing = (job) => ["starting", "running", "waiting"].includes(job?.state);
const sidebarHidden = () => document.querySelector(".workspace").classList.contains("sidebar-hidden");

const view = { active: "", expanded: new Set(), shown: new Map(), drafts: {}, attachments: {}, positions: {}, agent: "all",
  showHidden: false, showArchived: false, hideTemporary: false };
let followups = [];
const jobs = new Map();
const pages = new Map();
const pendingRequests = new Map();
const draftInfo = new Map();
const approvalAnswers = new Map();
const restoredFailures = new Set();
let installed = [];
let forkRanges = [];
let version = "";
let projects = [];
let sessions = new Map();
let byProject = new Map();
let preferences = { ui: {}, projects: {}, sessions: {}, connections: [] };
let localProvider = { key: "", name: "" };
let providerLookup = 0;
let activeModal = null;
let hydrated = false;
let started = false;
let saveTimer;
let refreshTimer;
let noticeTimer;
let forkEstimateTimer;
let forkEstimate;

function notify(text) {
  get("notice").textContent = text;
  get("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { get("notice").hidden = true; }, 4500);
}

const current = () => sessions.get(view.active) || draftInfo.get(view.active);
const forkDrafts = () => [...draftInfo.values()].filter((draft) => draft.fork);
const forkFor = (entry) => entry?.fork || preferences.sessions[entry?.key]?.forkedFrom;
const forkTargets = () => installed.filter((agent) => agent.installed);
const agentInfo = (id) => installed.find((agent) => agent.id === id) || { name: id || "", color: "", glyph: "·" };
const currentProject = () => byProject.get(current()?.project);
const jobsFor = (key) => [...jobs.values()].filter((job) => job.key === key || job.draftKey === key || pendingRequests.get(job.request) === key);
const activeJob = () => jobsFor(view.active).at(-1);
const selectedModel = (entry) => (entry?.draft ? entry.modelSelection : preferences.sessions[entry?.key]?.modelSelection) || {};
function currentModelInfo(entry) {
  const job = activeJob();
  return (onGoing(job) ? job.modelInfo : null) || pages.get(entry.key)?.modelInfo ||
    preferences.sessions[entry.key]?.modelInfo || job?.modelInfo || {};
}
const profilesFor = (agent) => preferences.connections.filter((item) => item.agent === agent);
const savedProfile = (entry) => {
  const id = entry.draft ? entry.connection : preferences.sessions[entry.key]?.connection;
  return profilesFor(entry.agent).some((item) => item.id === id) ? id : "local";
};
const localProviderFor = (entry) => localProvider.key === entry.key ? localProvider.name : "";
const followCliLabel = (name) => name ? "跟随本机 CLI · " + name : "跟随本机 CLI";
const dateTime = (value) => value ? new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" }) : "";
const glyph = (agent, compact = false) => {
  const info = agentInfo(agent);
  return '<span class="agent-glyph' + (compact ? ' compact-glyph' : '') + '" aria-hidden="true" data-color="' +
    escape(info.color) + '">' + escape(info.glyph) + '</span>';
};
const connectionOptions = (agent, selected, nativeName) => [{ id: "local", name: followCliLabel(nativeName) }, ...profilesFor(agent)]
  .map((conn) => '<option value="' + escape(conn.id) + '"' + (conn.id === selected ? " selected" : "") + ">" + escape(conn.name) + "</option>").join("");

function refreshLocalProvider() {
  const entry = current();
  if (!entry) return;
  const lookup = ++providerLookup;
  const update = (name) => {
    if (lookup !== providerLookup || current()?.key !== entry.key || localProviderFor(entry) === name) return;
    localProvider = { key: entry.key, name };
    drawComposer();
    if (activeModal?.mode === "session-connection" && activeModal.key === entry.key) {
      const option = get("next-connection").querySelector('option[value="local"]');
      option.textContent = followCliLabel(name);
    }
  };
  void api.localProvider({ key: entry.draft ? "" : entry.key, agent: entry.agent, cwd: entry.cwd }).then(update, () => update(""));
}

const executionModeOptions = (agent) => '<option value="">跟随 CLI</option>' + (agentInfo(agent).executionModes || [])
  .map((mode) => '<option value="' + escape(mode.id) + '">' + escape(mode.label) + '</option>').join("");

function saveView() {
  clearTimeout(saveTimer);
  if (!hydrated) return;
  saveTimer = setTimeout(() => {
    const draft = draftInfo.get(view.active);
    void api.saveView({
      active: view.active, expanded: [...view.expanded], drafts: view.drafts, attachments: view.attachments, positions: view.positions, agent: view.agent,
      draftProject: draft?.cwd || "", draftAgent: draft?.agent, draftConnection: draft?.connection || "",
      draftExecutionMode: draft?.executionMode || "",
      draftModelSelection: draft?.modelSelection || {},
      forkDrafts: Object.fromEntries(forkDrafts().map((item) => [item.key, item])),
      showHidden: view.showHidden, showArchived: view.showArchived, hideTemporary: view.hideTemporary,
    }).catch((error) => notify(error.message));
  }, 200);
}

function drawTree() {
  const previous = tree.scrollTop;
  const filter = get("engine-filter");
  filter.innerHTML = '<option value="all">全部 Agent</option>' + installed
    .filter((source) => source.installed || source.count)
    .map((source) => '<option value="' + escape(source.id) + '">' + escape(source.name) + "</option>").join("");
  filter.value = view.agent;
  if (!filter.value) { view.agent = "all"; filter.value = "all"; }
  const listedProjects = projects.filter((project) => view.showHidden ||
    (!preferences.projects[project.id]?.hidden && !(view.hideTemporary && project.temporary)));
  get("project-count").textContent = listedProjects.length ? listedProjects.length.toString() : "";
  get("source-label").textContent = "本机 · " + installed.filter((source) => source.installed).length + " 个 Agent";
  drawTaskCount();
  if (!listedProjects.length) {
    tree.innerHTML = '<p class="tree-info">' + (projects.length ? "当前筛选下没有可见目录。" : started ? "这里会显示保存过会话的本机目录。" : "正在发现本机会话…") + "</p>";
    return;
  }
  const runningByKey = new Map([...jobs.values()].filter(onGoing).map((job) => [job.key, job]));
  const drafts = forkDrafts();
  tree.innerHTML = listedProjects.map((project) => {
    const open = view.expanded.has(project.id);
    const valid = !!project.cwd;
    const matches = [...drafts.filter((draft) => draft.project === project.id), ...project.sessions]
      .filter((item) => (view.agent === "all" || view.agent === item.agent) && (view.showArchived || !item.archived))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    const limit = view.shown.get(project.id) || 12;
    const pinned = preferences.projects[project.id]?.pinned;
    const rows = !open ? "" : matches.slice(0, limit).map((item) => {
      const agent = agentInfo(item.agent);
      const job = runningByKey.get(item.key);
      const indicator = job ? '<span class="run-mark ' + (job.state === "waiting" ? "waiting" : "") + '">' +
        (job.state === "waiting" ? "待确认" : "运行中") + "</span>" :
        view.drafts[item.key] ? '<span class="run-mark draft" aria-label="有草稿">' + ICON.pencil + "</span>" : "";
      return '<button type="button" class="session-row" data-action="session" data-key="' + escape(item.key) +
        '" title="' + escape(item.title + " · " + agent.name) + '"' + (view.active === item.key ? ' aria-current="page"' : "") +
        '><span class="session-title">' + (item.pinned ? ICON.pin : "") + escape(item.title) + '</span>' + indicator +
        '<span class="agent-tag" data-color="' + escape(agent.color) + '">' + escape(agent.name) + "</span></button>";
    }).join("");
    const extra = open && matches.length > limit ? '<button class="children-extra" type="button" data-action="more-sessions" data-id="' + project.id +
      '">显示更多 · ' + (matches.length - limit) + " 条</button>" : "";
    return '<section class="project"><div class="project-row" data-project="' + project.id + '">' +
      '<button class="project-title" type="button" data-action="project" data-id="' + project.id + '" aria-expanded="' + open + '" title="' +
      escape(project.cwd || project.name) + '"><span class="chevron">' + ICON.chevron +
      '</span><span class="folder-icon" aria-hidden="true"></span><span class="project-label">' + escape(project.name) +
      '</span><span class="project-count">' + (pinned ? ICON.pin : "") + matches.length + '</span></button>' +
      '<button class="icon project-new" type="button" data-action="new" data-id="' + project.id + '" aria-label="' +
      escape("在 " + project.name + " 新建会话") + '" title="在此目录新建会话"' + (valid ? "" : " disabled") + ">＋</button></div>" +
      (open ? '<div class="children">' + (rows || '<p class="tree-info">此处暂无匹配的会话</p>') + extra + "</div>" : "") + "</section>";
  }).join("");
  tree.scrollTop = previous;
}

function applySnapshot(value, { refreshHistory = false } = {}) {
  if (!value) return;
  preferences = value.preferences;
  followups = value.followups || [];
  installed = value.agents;
  forkRanges = value.forkRanges || [];
  version = value.version || version;
  projects = value.projects.sort((a, b) => Number(!!preferences.projects[b.id]?.pinned) - Number(!!preferences.projects[a.id]?.pinned)
    || b.updated - a.updated || a.name.localeCompare(b.name));
  byProject = new Map(projects.map((project) => [project.id, project]));
  sessions = new Map(projects.flatMap((project) => project.sessions).map((entry) => [entry.key, entry]));
  for (const job of value.runs || []) jobs.set(job.id, job);
  if (!hydrated) {
    const saved = preferences.ui;
    view.active = saved.active || "";
    view.expanded = new Set(saved.expanded || []);
    view.drafts = saved.drafts || {};
    view.attachments = saved.attachments || {};
    view.positions = saved.positions || {};
    view.agent = saved.agent || "all";
    for (const field of ["showHidden", "showArchived", "hideTemporary"]) view[field] = !!saved[field];
    for (const draft of Object.values(saved.forkDrafts || {})) {
      if (draft?.key?.startsWith("draft:fork:") && draft.fork) draftInfo.set(draft.key, draft);
    }
    hydrated = true;
  }
  for (const failure of Object.values(preferences.failures || {})) restoreFailure(failure);
  if (view.active.startsWith("draft:") && !view.active.startsWith("draft:fork:") && !draftInfo.has(view.active)) {
    const project = projects.find((item) => item.cwd === preferences.ui.draftProject);
    const agent = preferences.ui.draftAgent;
    if (project && agent) draftInfo.set(view.active, { key: view.active, project: project.id, cwd: project.cwd,
      agent, title: "新会话", connection: preferences.ui.draftConnection || "local",
      executionMode: preferences.ui.draftExecutionMode || "", modelSelection: preferences.ui.draftModelSelection, draft: true });
  }
  let completedFork;
  if (draftInfo.size) {
    for (const [key, binding] of Object.entries(preferences.sessions)) {
      const draftKey = binding?.forkedFrom?.draftKey;
      if (!draftInfo.get(draftKey)?.fork || !sessions.has(key)) continue;
      const text = view.drafts[draftKey];
      if (text && !view.drafts[key]) view.drafts[key] = text;
      if (view.attachments[draftKey]?.length && !view.attachments[key]) view.attachments[key] = view.attachments[draftKey];
      draftInfo.delete(draftKey);
      delete view.drafts[draftKey];
      delete view.attachments[draftKey];
      if (view.active === draftKey) completedFork = key;
    }
  }
  if (completedFork) {
    choose(completedFork, document.activeElement === message);
    return;
  }
  const justBound = view.active.startsWith("draft:") &&
    [...jobs.values()].find((job) => pendingRequests.get(job.request) === view.active && sessions.has(job.key));
  if (justBound) {
    delete view.drafts[view.active];
    const focus = document.activeElement === message;
    choose(justBound.key, focus);
    return;
  }
  if (!started && projects.length) {
    started = true;
    if (!view.expanded.size) view.expanded.add(current()?.project || projects[0].id);
  }
  drawTree();
  drawThread();
  refreshLocalProvider();
  if (sessions.has(view.active)) refreshVisibleHistory(refreshHistory);
  if (activeModal?.mode === "tasks") showTasks();
}

function refreshVisibleHistory(force = false) {
  const entry = sessions.get(view.active);
  if (!entry) return;
  const page = pages.get(entry.key);
  if (!page) { void getHistory(entry.key); return; }
  if (force || (!page.searchPage && page.stamp !== entry.updated && !onGoing(activeJob()))) {
    void getHistory(entry.key, { replace: true });
  }
}

function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { void api.list().then(applySnapshot).catch((error) => notify(error.message)); }, 120);
}

function toolList(tools, open = false) {
  if (!tools?.length) return "";
  const labels = { in_progress: "执行中", pending: "等待", completed: "完成", failed: "失败", declined: "已拒绝" };
  return '<details class="tool-log"' + (open ? " open" : "") + "><summary>" + ICON.wrench + tools.length + " 项工具活动</summary>" +
    tools.map((tool) => '<div class="tool-row ' + escape(tool.status || "") + '"><b>' + escape(tool.title || "工具调用") + "</b>" +
      '<span class="tool-status">' + escape(labels[tool.status] || "") + '</span>' + (tool.text ? "<pre>" + escape(tool.text) + "</pre>" : "") + "</div>").join("") + "</details>";
}

function assistant(text, agent, time, tools, extra = "") {
  return '<article class="message"><div class="speaker">' + glyph(agent) + escape(agentInfo(agent).name) +
    (time ? '<span class="time">' + escape(dateTime(time)) + "</span>" : "") +
    (extra ? '<span class="time">' + escape(extra) + "</span>" : "") +
    '</div>' + (text ? '<div class="markdown">' + markdown(text) + "</div>" : "") +
    toolList(tools) + "</article>";
}
function attachmentLinks(items = []) {
  return items.length ? '<div class="attachment-list">' + items.map((item) => '<button class="attachment-tag" type="button" data-action="reference" data-path="' +
    escape(item.path) + '" title="' + escape(item.path) + '">' + escape(item.name) + '</button>').join("") + '</div>' : "";
}

function drawDraftAttachments(items, busy) {
  const target = get("draft-attachments");
  target.hidden = !items.length;
  target.innerHTML = items.map((item, index) => '<span class="attachment-pill"><button class="quiet" type="button" data-action="reference" data-path="' +
    escape(item.path) + '" title="' + escape(item.path) + '">' + escape(item.name) + '</button><button class="quiet" type="button" data-action="remove-attachment" data-index="' + index +
    '" aria-label="移除 ' + escape(item.name) + '"' + (busy ? ' disabled' : '') + '>×</button></span>').join("");
  get("attach-button").disabled = busy;
}

function addAttachments(key, items) {
  if (!key || !items.length || (!sessions.has(key) && !draftInfo.has(key))) return;
  const byPath = new Map((view.attachments[key] || []).map((item) => [item.path.toLowerCase(), item]));
  for (const item of items) byPath.set(item.path.toLowerCase(), item);
  if (byPath.size > 16) notify("每条消息最多可附加 16 个文件。");
  view.attachments[key] = [...byPath.values()].slice(0, 16);
  if (view.active === key) drawComposer();
  saveView();
}

async function showReference(href) {
  const entry = current();
  const result = await api.openReference({ href, key: entry?.draft ? "" : entry?.key, cwd: entry?.cwd });
  if (!result) return;
  const rows = result.rows.map((row) => '<div class="reference-line' + (row.number === result.line ? ' target-line' : '') +
    '"><span class="reference-number">' + row.number + '</span><code>' + escape(row.text) + '</code></div>').join("");
  showDialog(result.line ? "文件引用 · 第 " + result.line + " 行" : "本机文件引用",
    '<div class="dialog-sub">' + escape(result.path) + '</div>' + (rows ? '<div class="reference-lines">' + rows + '</div>' :
      '<p class="dialog-sub">' + (result.directory ? "这是一个本机目录。" : result.binary ? "此文件格式通过资源管理器打开。" : "未读到引用位置的文本。") + '</p>') +
    (result.limited ? '<p class="dialog-sub">预览范围有限。可在资源管理器中定位原文件。</p>' : '') +
    '<div class="dialog-actions"><button class="primary" type="button" data-action="reveal-reference">在资源管理器中显示</button></div>',
    { mode: "reference", path: result.path });
  modal.querySelector(".target-line")?.scrollIntoView({ block: "center" });
}

const userMessage = (text, items) => '<div class="message user"><div class="user-bubble">' + escape(text) + attachmentLinks(items) + "</div></div>";

function drawHistory() {
  const currentEntry = current();
  const page = pages.get(view.active);
  const target = get("history");
  if (!currentEntry || currentEntry.draft) {
    target.innerHTML = currentEntry?.draft ? '<div class="callout">第一条消息会在该目录创建一个原生 ' + escape(agentInfo(currentEntry.agent).name) + " 会话。</div>" : "";
    return;
  }
  if (!page || (page.loading && !page.items.length)) {
    target.innerHTML = '<div class="callout">正在读取原会话…</div>';
    return;
  }
  if (page.error) {
    target.innerHTML = '<div class="callout error">' + escape(page.error) +
      ' <button class="quiet" type="button" data-action="retry-history">重试</button></div>';
    return;
  }
  const older = page.before != null ? '<button class="secondary older" type="button" data-action="older">加载更早的消息</button>' : "";
  const forkHere = currentEntry.cwd && forkTargets().length > 0;
  const content = page.items.map((entry, index) => '<div data-history-index="' + index + '"' +
    (index === page.match ? ' class="history-match"' : '') + '>' + (entry.role === "user" ? userMessage(entry.text, entry.attachments) :
      assistant(entry.text, currentEntry.agent, entry.time, entry.tools)) + (forkHere && entry.forkFingerprint && entry.text
      ? '<div class="history-actions"><button class="quiet" data-quote="' + index + '">' + (entry.role === 'user' ? "复用" : "引用") + '</button><button class="quiet" type="button" data-action="fork-at-message" data-index="' + index + '">从此处 Fork</button></div>' : "") + '</div>').join("");
  const empty = !content && page.before == null ? '<div class="callout">' +
    (page.missing ? "暂未找到本机记录。可用原 Agent 打开此会话。" : "这条会话暂无可预览的文字记录。") + "</div>" : "";
  target.innerHTML = older + (page.searchPage ? '<button class="secondary older" type="button" data-action="latest-history">回到最新消息</button>' : "") + content + empty;
}

function atBottom() { return reader.scrollHeight - reader.scrollTop - reader.clientHeight < 100; }
function compareText(text) { return text.replace(/\s+/g, "").slice(-300); }

function alreadyInHistory(job) {
  const page = pages.get(job.key);
  if (!page?.items?.length || !job.text) return false;
  const start = page.items.findLastIndex((item) => item.role === "user" && compareText(item.text) === compareText(job.prompt));
  if (start < 0) return false;
  const last = page.items.slice(start + 1).filter((item) => item.role === "assistant").map((item) => item.text).join("");
  return compareText(last).includes(compareText(job.text));
}

function approvalCard(job, card) {
  const buttons = card.choices.map((choice) => '<button type="button" class="' + (choice.primary ? "primary" : "ghost") +
    '" data-action="approve" data-job="' + escape(job.id) + '" data-card="' + escape(card.id) + '" data-answer="' + escape(choice.id) + '">' +
    escape(choice.label) + "</button>").join("");
  const textInput = card.freeText
    ? '<input class="answer" data-card="' + escape(card.id) + '" placeholder="输入回答" value="' + escape(approvalAnswers.get(card.id) || "") + '">' +
      '<button class="primary" type="button" data-action="answer" data-job="' + escape(job.id) + '" data-card="' + escape(card.id) + '">提交</button>'
    : "";
  return '<div class="callout approval"><strong>' + escape(card.title) + "</strong>" +
    (card.text ? '<code class="command">' + escape(card.text) + "</code>" : "") +
    '<div class="approval-actions">' + buttons + textInput + "</div></div>";
}

function drawLive() {
  const target = get("live");
  const job = activeJob();
  if (!job || !current() || job.state === "recorded" || (job.state === "completed" && alreadyInHistory(job))) {
    if (target.childNodes.length) target.replaceChildren();
    return;
  }
  const scroll = atBottom();
  const focus = document.activeElement?.matches("input.answer") ? document.activeElement.dataset.card : null;
  const open = target.querySelector(".tool-log")?.open;
  const runningMessage = job.state === "starting" ? "正在连接 " + agentInfo(job.agent).name + "…" :
    job.state === "queued" ? "已排队，由原 Codex 会话处理。" :
    job.state === "running" && !job.text ? "正在等待回复…" : "";
  const content = userMessage(job.prompt, job.attachments) + (job.steered || []).map(text=>userMessage(text)).join("") +
    (job.text || job.tools.length ? assistant(job.text, job.agent, 0, job.tools, job.providerName || "本机 CLI") : "") +
    job.approvals.map((card) => approvalCard(job, card)).join("") +
    (job.error ? '<div class="callout error" role="alert">' + escape(job.error) + "</div>" :
      runningMessage ? '<div class="callout">' + escape(runningMessage) + "</div>" :
      job.state === "stopped" ? '<div class="callout">已停止本轮。</div>' : "");
  if (target.innerHTML !== content) target.innerHTML = content;
  if (open && target.querySelector(".tool-log")) target.querySelector(".tool-log").open = true;
  if (focus) [...target.querySelectorAll("input.answer")].find((input) => input.dataset.card === focus)?.focus({ preventScroll: true });
  if (scroll && !focus) reader.scrollTop = reader.scrollHeight;
}

function drawComposer() {
  const entry = current();
  if (!entry) return;
  const agent = agentInfo(entry.agent);
  const job = activeJob();
  const busy = onGoing(job);
  const attachments = view.attachments[entry.key] || [];
  queueStrip(job);
  updateDraftContext(entry, attachments, busy);
  drawDraftAttachments(attachments, busy);
  const readiness = get("resume-state");
  readiness.hidden = entry.draft || !entry.readiness;
  readiness.textContent = entry.readiness?.label || "";
  readiness.title = entry.readiness?.detail || "查看原会话与 CLI 状态";
  const queue = get("queue-original");
  queue.hidden = entry.agent !== "codex" || entry.draft || entry.readiness?.state !== "busy";
  queue.disabled = busy || attachments.length > 0 || !message.value.trim();
  queue.title = "由原 Codex 窗口执行和审批，文字发送到同一条会话";
  get("composer-engine").innerHTML = glyph(entry.agent, true) + escape(agent.name);
  const connection = get("composer-connection");
  const selected = profilesFor(entry.agent).find((item) => item.id === savedProfile(entry));
  const provider = (busy ? job.providerName : selected?.name || localProviderFor(entry)) || "本机 CLI";
  connection.innerHTML = ICON.plug + "<span>" + escape(provider) + "</span>" + ICON.chevronDown;
  connection.title = (busy ? "本轮使用 " : "下轮使用 ") + provider;
  connection.disabled = busy;
  const model = get("composer-model");
  const info = currentModelInfo(entry);
  const selection = selectedModel(entry);
  model.innerHTML = ICON.cpu + "<span>" + escape(info.model || selection.model || "跟随 CLI") + (info.effort ? " / " + escape(info.effort) : "") + "</span>" + ICON.chevronDown;
  model.title = (info.model ? "CLI 报告的模型 " + info.model + (info.effort ? " / " + info.effort : "") : "等待 CLI 报告模型") +
    (selection.model || selection.effort ? " · 下轮 " + (selection.model || "跟随 CLI") + (selection.effort ? " / " + selection.effort : "") : "");
  model.disabled = busy;
  const picker = get("execution-mode");
  const modes = agent.executionModes || [];
  get("execution-wrap").hidden = !modes.length;
  if (modes.length) {
    if (picker.dataset.agent !== entry.agent) {
      picker.dataset.agent = entry.agent;
      picker.innerHTML = executionModeOptions(entry.agent);
    }
    const saved = entry.draft ? entry.executionMode : preferences.sessions[entry.key]?.executionMode;
    const selected = modes.find((mode) => mode.id === saved);
    picker.value = selected?.id || "";
    picker.title = selected?.description || "按会话保存，在下一轮发送时应用。";
    picker.disabled = busy || !agent.installed;
  }
  const base = entry.fork ? "输入要在目标 CLI 继续的消息" : entry.draft ? "在此目录开始一条会话" : "继续这个会话";
  message.placeholder = busy ? "输入补充内容，Enter 排队…" : base + "…  @ 引用   / 命令";
  message.classList.toggle("busy", busy);
  const status = get("send-status");
  status.hidden = !busy;
  status.textContent = job?.state === "waiting" ? "等待你的确认" : "Agent 运行中";
  status.classList.toggle("urgent", job?.state === "waiting");
  const send = get("send");
  send.disabled = !busy && ((!message.value.trim() && !attachments.length) || !entry.cwd || !agent.installed || entry.readiness?.state === "preview");
  send.innerHTML = busy ? ICON.stop : ICON.send;
  send.classList.toggle("busy", busy && job?.state !== "waiting");
  send.classList.toggle("waiting", job?.state === "waiting");
  send.setAttribute("aria-label", busy ? "停止本轮" : "发送消息");
  send.title = busy ? "停止本轮" : "发送消息";
  growComposer();
}

function updateDraftContext(entry, attachments, busy) {
  const button = get("draft-context");
  button.hidden = !entry.fork || !!entry.fork.native || busy;
  if (button.hidden || activeModal?.mode === "fork") return;
  const data = { agent: entry.agent, connection: savedProfile(entry), modelSelection: selectedModel(entry),
    fork: entry.fork, prompt: message.value, attachments, summaryOnly: true };
  const signature = JSON.stringify([entry.key, data]);
  if (forkEstimate?.signature === signature) return;
  forkEstimate = { signature };
  clearTimeout(forkEstimateTimer);
  button.textContent = "检查目标上下文…";
  forkEstimateTimer = setTimeout(async () => {
    if (activeModal?.mode === "fork" || current()?.key !== entry.key) { forkEstimate = null; return; }
    try {
      const plan = await api.previewFork(data);
      if (forkEstimate?.signature !== signature || current()?.key !== entry.key) return;
      button.textContent = (plan.window ? "窗口 " + formatTokens(plan.window) : "窗口未知") + " · 约 " +
        formatTokens(plan.estimated) + " tokens · " + (plan.compressed ? "发送时压缩历史" : "可直接带入历史");
    } catch (error) {
      if (forkEstimate?.signature === signature && current()?.key === entry.key) button.textContent = error.message;
    }
  }, 420);
}

function growComposer() {
  message.style.height = "auto";
  const capped = message.scrollHeight > 176;
  message.style.height = (capped ? 176 : message.scrollHeight) + "px";
  message.style.overflowY = capped ? "auto" : "hidden";
}

function drawThread() {
  const entry = current();
  get("empty").hidden = !!entry;
  reader.hidden = !entry;
  get("composer-area").hidden = !entry;
  get("current-actions").hidden = !entry?.cwd;
  get("open-terminal").hidden = entry?.terminalAvailable === false || !!entry?.fork;
  const source = entry?.draft ? sessions.get(entry.fork?.sourceKey) : entry;
  const forkButton = get("open-fork");
  forkButton.hidden = !!entry?.fork?.native || !source?.cwd || !forkRanges.length || !forkTargets().length;
  forkButton.textContent = entry?.fork ? "Fork 选项" : "Fork 到…";
  forkButton.disabled = !!entry?.draft && onGoing(activeJob());
  get("open-organize").hidden = !entry || (!!entry.draft && !entry.fork);
  get("open-changes").hidden = !entry || !!entry.draft;
  get("crumb-project").textContent = currentProject()?.name || "本机工作区";
  if (!entry) return;
  get("crumb-thread").textContent = reader.scrollTop > 75 ? entry.title : entry.draft ? "新会话" : "会话";
  get("thread-title").textContent = entry.title;
  const time = dateTime(entry.updated);
  get("thread-meta").innerHTML = '<span>' + escape(agentInfo(entry.agent).name) + '</span>' +
    (time ? '<span>·</span><span>' + escape(time) + "</span>" : "") +
    (entry.archived ? "<span>已归档</span>" : "") +
    (entry.readiness ? '<span title="' + escape(entry.readiness.detail || "") + '">' + escape(entry.readiness.label) + '</span>' : '') + forkReference(entry) +
    (entry.cwd ? '<button type="button" data-action="reveal-folder" title="在资源管理器中打开目录">' + escape(entry.cwd) + "</button>" : "");
  const draft = view.drafts[view.active] || "";
  if (message.value !== draft) message.value = draft;
  drawHistory();
  drawLive();
  drawComposer();
}

function forkReference(entry) {
  const fork = forkFor(entry);
  if (!fork) return "";
  const source = sessions.get(fork.sourceKey);
  const name = "Fork 自 " + (source?.title || fork.sourceTitle || agentInfo(fork.sourceAgent).name);
  const link = source ? '<button type="button" data-action="session" data-key="' + escape(source.key) +
    '" title="打开源会话">' + escape(name) + '</button>' : '<span>' + escape(name) + '</span>';
  const range = (entry.draft || fork.pending) && (fork.native ? "复制 Codex 原生历史" : forkRanges.find((option) => option.id === fork.range)?.label);
  const result = fork.result;
  return link + (range ? '<span>' + escape(range) + ' · 随下次消息带入</span>' : "") + (result
    ? '<span>' + (result.compressed ? "已摘录压缩" : "已带入历史") + ' · 约 ' + formatTokens(result.estimated) + ' tokens</span>' : "");
}

function mergeLatest(previous, fresh) {
  if (!previous?.items?.length || previous.searchPage || !fresh.messages.length) return { items: fresh.messages, before: fresh.before };
  const old = previous.items;
  const same = (left, right) => left.role === right.role && left.text === right.text && left.time === right.time;
  let start = -1;
  let overlap = 0;
  for (let index = old.length - 1; index >= 0; index--) {
    if (!same(old[index], fresh.messages[0])) continue;
    let length = 1;
    while (index + length < old.length && length < fresh.messages.length && same(old[index + length], fresh.messages[length])) length++;
    if (length > overlap) { start = index; overlap = length; }
  }
  return start > 0 ? { items: [...old.slice(0, start), ...fresh.messages], before: previous.before }
    : { items: fresh.messages, before: fresh.before };
}

async function getHistory(key, { older = false, replace = false } = {}) {
  if (!sessions.has(key)) return;
  const stamp = sessions.get(key).updated;
  const previous = pages.get(key);
  if (previous?.loading || (older && previous?.before == null)) return;
  if (!older && !replace && previous && !previous.error) return;
  const pending = { ...previous, items: previous?.items || [], loading: true };
  pages.set(key, pending);
  try {
    const response = await api.history(key, older ? previous.before : null);
    if (pages.get(key) !== pending) return;
    const history = older ? { items: [...response.messages, ...previous.items], before: response.before }
      : mergeLatest(previous, response);
    pages.set(key, { ...history, stamp: older ? previous.stamp : stamp, missing: response.missing,
      modelInfo: response.modelInfo?.model ? response.modelInfo : previous?.modelInfo, searchPage: older && previous.searchPage });
  } catch (error) {
    if (pages.get(key) !== pending) return;
    pages.set(key, previous?.items?.length ? { ...previous, loading: false, stamp } :
      { items: [], error: error.message, stamp });
    if (previous?.items?.length) notify(error.message);
  }
  for (const id of pages.keys()) {
    if (pages.size <= 24) break;
    if (id !== key && id !== view.active && !pages.get(id)?.loading) pages.delete(id);
  }
  if (key !== view.active) return;
  const priorHeight = reader.scrollHeight;
  const y = reader.scrollTop;
  drawHistory();
  drawLive();
  drawComposer();
  if (older) reader.scrollTop = y + Math.max(0, reader.scrollHeight - priorHeight);
  else if (replace && priorHeight - y - reader.clientHeight < 110) reader.scrollTop = reader.scrollHeight;
  else if (replace) reader.scrollTop = y;
  else reader.scrollTop = view.positions[key] ?? reader.scrollHeight;
  if (sessions.get(key)?.updated !== stamp) refreshVisibleHistory();
}

function choose(key, focus = false) {
  if (!sessions.has(key) && !draftInfo.has(key)) return;
  if (view.active) view.positions[view.active] = reader.scrollTop;
  view.active = key;
  const entry = current();
  studio.change();
  view.expanded.add(entry.project);
  if (view.agent !== "all" && view.agent !== entry.agent) view.agent = "all";
  const project = byProject.get(entry.project);
  const at = project?.sessions.findIndex((item) => item.key === key);
  if (at >= (view.shown.get(entry.project) || 12)) view.shown.set(entry.project, at + 1);
  if (dialog.open) dialog.close();
  drawTree();
  drawThread();
  refreshLocalProvider();
  const selected = tree.querySelector('[aria-current="page"]');
  selected?.scrollIntoView({ block: "nearest" });
  reader.scrollTop = view.positions[key] ?? reader.scrollHeight;
  if (focus) message.focus();
  if (!entry.draft) refreshVisibleHistory();
  saveView();
}

function restoreFailure(job) {
  const key = job.key || job.draftKey || pendingRequests.get(job.request);
  if (!key || !job.prompt) return;
  if (key.startsWith("draft:") && !draftInfo.has(key)) {
    const project = projects.find((item) => item.cwd === job.cwd);
    if (project) draftInfo.set(key, { key, project: project.id, cwd: job.cwd, agent: job.agent, title: "发送失败的草稿",
      connection: job.connection, executionMode: job.executionMode || "", modelSelection: job.modelSelection, fork: job.fork, draft: true });
  }
  if (restoredFailures.has(job.id)) return;
  restoredFailures.add(job.id);
  view.drafts[key] ||= job.prompt;
  if (job.attachments?.length && !view.attachments[key]) view.attachments[key] = job.attachments;
  if (view.active === key && !message.value) message.value = view.drafts[key];
  saveView();
}

function received(job) {
  const old = jobs.get(job.id);
  jobs.set(job.id, job);
  const draft = pendingRequests.get(job.request);
  if (job.state === "failed" || (!job.key && job.state === "stopped" && draftInfo.get(draft)?.fork)) restoreFailure(job);
  if (job.key && draft && view.active === draft && sessions.has(job.key)) {
    delete view.drafts[draft];
    if (draftInfo.get(draft)?.fork) draftInfo.delete(draft);
    choose(job.key, true);
  }
  if (old?.state !== job.state || old?.key !== job.key) drawTree();
  if ((job.key || draft) === view.active || draft === view.active) {
    drawLive();
    drawComposer();
  }
  if (job.key && !sessions.has(job.key)) refreshSoon();
  if (activeModal?.mode === "tasks" && (old?.state !== job.state || old?.approvals.length !== job.approvals.length)) showTasks();
  if (job.state === "completed" && old?.state !== "completed" && job.key) {
    setTimeout(() => {
      if (view.active === job.key && !pages.get(job.key)?.searchPage) void getHistory(job.key, { replace: true });
    }, 400);
  }
}

async function submit(retryRecord = null, queueOriginal = false) {
  const entry = current();
  if (!entry) return;
  const active = activeJob();
  if (onGoing(active)) { if (!queueOriginal) await api.stop(active.id); return; }
  const prompt = message.value.trim();
  const attachments = view.attachments[entry.key] || [];
  if ((!prompt && !attachments.length) || get("send").disabled) return;
  if (queueOriginal && (!prompt || attachments.length)) { notify("原会话队列只接收文字。"); return; }
  if (!entry.draft && pages.get(entry.key)?.searchPage) void getHistory(entry.key, { replace: true });
  const picker = get("execution-mode");
  const executionMode = get("execution-wrap").hidden ? "" : picker.value;
  const request = crypto.randomUUID();
  const previousKey = view.active;
  pendingRequests.set(request, previousKey);
  delete view.drafts[previousKey];
  delete view.attachments[previousKey];
  message.value = "";
  drawComposer();
  try {
    const result = queueOriginal ? await api.queueOriginal({ key: entry.key, prompt, request, attachments }) : retryRecord
      ? await api.retry({ key: retryRecord.key || retryRecord.draftKey, id: retryRecord.id, request,
        connection: savedProfile(entry), executionMode, modelSelection: selectedModel(entry) })
      : await api.send({ key: entry.draft ? "" : entry.key, draftKey: entry.draft ? entry.key : "", cwd: entry.cwd, agent: entry.agent,
        connection: savedProfile(entry), executionMode, prompt, request, attachments, modelSelection: selectedModel(entry), fork: entry.fork });
    if (!jobs.has(result.id)) received(result);
    if (queueOriginal) { notify("文字已排队到原会话。"); refreshSoon(); }
    saveView();
    reader.scrollTop = reader.scrollHeight;
    message.focus();
  } catch (error) {
    view.drafts[previousKey] = prompt;
    if (attachments.length) view.attachments[previousKey] ||= attachments;
    if (view.active === previousKey) { message.value = prompt; drawComposer(); }
    pendingRequests.delete(request);
    saveView();
    throw error;
  }
}

function showDialog(title, content, state) {
  if (activeModal?.mode === "content-search" && activeModal.request) void api.cancelSearch(activeModal.request).catch(() => {});
  get("dialog-title").textContent = title;
  modal.innerHTML = content;
  activeModal = state;
  if (!dialog.open) {
    dialog.showModal();
    dialog.focus({ preventScroll: true });
  }
}
const buttons = (action, label, before = "") =>
  '<div class="dialog-actions">' + before + '<button class="secondary" type="button" data-action="close-dialog">取消</button>' +
  '<button class="primary" type="button" data-action="' + action + '">' + label + "</button></div>";

const formatTokens = (number) => Number.isFinite(number) ? number.toLocaleString("zh-CN") : "–";

function showFork(source, draft, messageAnchor) {
  if (!source?.cwd || source.draft) return;
  const targets = forkTargets();
  if (!targets.length) { notify("请先安装一个可用于 Fork 的 Agent CLI。"); return; }
  if (draft && onGoing(activeJob())) return;
  const stored = preferences.projects[source.project] || {};
  const original = targets.find((agent) => agent.id === source.agent);
  const alternatives = targets.filter((agent) => agent.id !== source.agent);
  const preferred = draft?.agent || (messageAnchor ? source.agent : stored.agent);
  const defaultAgent = targets.find((agent) => agent.id === preferred)?.id || (alternatives[0] || original).id;
  const anchor = messageAnchor || draft?.fork.anchor || "";
  const selectedRange = messageAnchor ? "through" : draft?.fork.range || forkRanges[0]?.id;
  const options = (items, currentId) => items.map((item) => '<option value="' + escape(item.id) + '"' +
    (item.id === currentId ? " selected" : "") + '>' + escape(item.label || item.name) + '</option>').join("");
  const originalOption = original ? options([{ ...original, label: original.name + "（原 CLI）" }], defaultAgent)
    : '<option disabled>' + escape(agentInfo(source.agent).name) + '（未安装）</option>';
  const targetOptions = '<optgroup label="原 CLI">' + originalOption + '</optgroup>' + (alternatives.length
    ? '<optgroup label="其他 CLI">' + options(alternatives, defaultAgent) + '</optgroup>' : "");
  showDialog("Fork 会话", '<div class="dialog-sub">' + escape(source.title) + ' · ' + escape(source.cwd) + '</div>' +
    '<label class="field">目标 CLI<select id="fork-target">' + targetOptions + '</select></label>' +
    '<label class="field">供应商连接<select id="fork-connection"></select></label>' +
    '<label class="field">执行模式<select id="fork-execution-mode"></select></label>' +
    '<label class="field">历史范围<select id="fork-range">' + options(forkRanges.filter((range) => range.id !== "through" || anchor), selectedRange) + '</select></label>' +
    '<div class="fork-fields"><label class="field">目标模型<input id="fork-model" placeholder="沿用目标 CLI 的模型" maxlength="240" spellcheck="false"></label>' +
    '<label class="field">手填窗口（可选）<input id="fork-window" type="number" min="1" step="1" placeholder="自动探测，单位 tokens" value="' + escape(draft?.fork.window) + '"></label></div>' +
    '<label class="field">代码状态<select id="fork-code"><option value="">共享当前目录，保留现有改动</option></select></label>'+
    '<div id="fork-base" class="dialog-sub">消息检查点只截取对话。独立目录从 Git 提交创建，不复制未提交文件。</div>'+
    '<label class="check"><input id="fork-recall" type="checkbox" '+(draft?.fork.recall?"checked":"")+'>本轮允许目标 Agent 通过 MCP 查阅所选原文（需 Node.js）</label>'+
    '<div id="fork-preview" aria-live="polite"></div>' + buttons("create-fork", draft ? "应用到草稿" : "创建分支草稿"),
    { mode: "fork", source, draft, stored, anchor, pinned:new Set(draft?.fork.pinned), excluded: new Set(draft?.fork.excluded), shown: 80 });
  const state=activeModal;
  const optionsEl=get("fork-code");
  if(draft?.fork.checkout)optionsEl.add(new Option("沿用独立目录","existing",true,true));
  void api.studio("git",{cwd:source.cwd}).then(repo=>{
    if(activeModal!==state)return;
    get("fork-base").textContent=(repo.branch||"分离 HEAD")+" · "+repo.head.slice(0,8)+" · "+repo.files.length+" 处改动。对话检查点不回退文件，独立目录仅含选定提交。";
    for(const c of repo.commits)optionsEl.add(new Option("独立目录 · "+c.id.slice(0,7)+" "+c.title,c.id));
  }).catch(()=>{});
  updateForkOptions(defaultAgent);
  void previewFork();
}

function updateForkOptions(agent) {
  const state = activeModal;
  const previous = state.draft?.agent === agent ? state.draft : null;
  const original = state.source.agent === agent ? state.source : null;
  const base = previous || original;
  const settings = selectedModel(base);
  get("fork-connection").innerHTML = connectionOptions(agent, base ? savedProfile(base) : state.stored.connections?.[agent] || "local");
  const mode = get("fork-execution-mode");
  mode.innerHTML = executionModeOptions(agent);
  mode.value = (previous ? previous.executionMode : preferences.sessions[original?.key]?.executionMode) || "";
  get("fork-model").value = settings.model || "";
  get("fork-window").value = previous?.fork.window || "";
  state.effort = settings.effort || "";
}

function forkForm() {
  const { source, anchor, excluded, effort } = activeModal;
  const agent = get("fork-target").value;
  return { agent, connection: get("fork-connection").value, executionMode: get("fork-execution-mode").value,
    modelSelection: { model: get("fork-model").value.trim(), effort },
    fork: { sourceKey: source.key, sourceTitle: source.title, sourceAgent: source.agent, range: get("fork-range").value,
      ...(anchor ? { anchor } : {}), excluded: [...excluded], pinned:[...activeModal.pinned], recall:get("fork-recall").checked,
      ...(get("fork-window").value ? { window: Number(get("fork-window").value) } : {}) } };
}

async function previewFork() {
  const state = activeModal;
  if (state?.mode !== "fork") return;
  const data = forkForm();
  const request = crypto.randomUUID();
  state.request = request;
  const output = get("fork-preview");
  const create = modal.querySelector('[data-action="create-fork"]');
  state.showChoices = output.querySelector(".fork-choices")?.open || state.showChoices;
  state.showText = output.querySelector(".fork-preview")?.open || state.showText;
  output.textContent = "正在读取历史和目标模型窗口…";
  create.disabled = true;
  try {
    const plan = await api.previewFork({ ...data, prompt: view.drafts[state.draft?.key], attachments: view.attachments[state.draft?.key] });
    if (activeModal !== state || state.request !== request) return;
    state.plan = plan;
    drawForkPreview(state, data.agent);
    create.disabled = false;
  } catch (error) {
    if (activeModal === state && state.request === request) output.innerHTML = '<p class="callout error">' + escape(error.message) + '</p><button class="secondary" data-action="reset-pins">重置固定与筛选</button>';
  }
}

function drawForkPreview(state, agent) {
  const plan = state.plan;
  const label = plan.window ? "上下文窗口 " + formatTokens(plan.window) : "目标窗口未知，使用保守预算";
  const loss=new Map(plan.losses.map(l=>[l.key,l.status]));
  const choices = plan.choices.slice(-state.shown).map(row=>{
    const status=state.excluded.has(row.key)?"排除":loss.get(row.key)==="omitted"?"省略":loss.has(row.key)?"摘录":"完整";
    return '<div class="relay-row"><label class="check"><input type="checkbox" data-fork-message="'+escape(row.key)+'" '+(state.excluded.has(row.key)?"":"checked")+'>'+
      '<span><b class="'+(status==="完整"?"ok":"partial")+'">'+status+'</b> '+(row.role==="user"?"你":"回复")+" · "+escape(row.excerpt)+'</span></label>'+
      '<label class="check"><input type="checkbox" data-fork-pin="'+escape(row.key)+'" '+(state.pinned.has(row.key)?"checked":"")+'>固定</label></div>';
  }).join("");
  get("fork-preview").innerHTML = '<div class="callout fork-budget"><strong>' + escape(plan.model || agentInfo(agent).name) + '</strong>' +
    (agent === state.source.agent ? '<span>在原 CLI 新建会话，带入所选历史</span>' : "") +
    '<span>' + escape(label + " · " + plan.source) + '</span><span>' + escape("预估发送 " + formatTokens(plan.estimated) + " / " +
    formatTokens(plan.budget) + " tokens，所选历史原始约 " + formatTokens(plan.historyTokens) + " tokens") + '</span><span>' +
    ("固定 "+plan.pinnedCount+" · 完整 "+plan.full+" · 摘录 "+plan.partial+" · 省略 "+(plan.losses.length-plan.partial)) + '</span></div>' +
    '<details class="fork-choices"' + (state.showChoices ? " open" : "") + '><summary>选择消息（' + plan.sourceMessages + '/' + plan.choices.length +
    '）</summary><div class="search-results">' + choices + '</div>' + (plan.choices.length > state.shown ?
      '<button class="secondary" type="button" data-action="more-fork-messages">显示更早的消息</button>' : "") + '</details>' +
    '<details class="fork-preview"' + (state.showText ? " open" : "") + '><summary>查看将带入的上下文</summary><pre>' + escape(plan.text) + '</pre></details>';
}

async function createForkDraft() {
  const { source, draft } = activeModal;
  const { agent, connection, executionMode, modelSelection, fork } = forkForm();
  const { range } = fork;
  if (!forkTargets().some((target) => target.id === agent) || !forkRanges.some((item) => item.id === range)) {
    throw new Error("请选择目标 CLI 和历史范围。");
  }
  fork.freeze=activeModal.plan.freeze;
  const state=activeModal;
  const code=get("fork-code").value;
  if (code==="existing")fork.checkout=draft.fork.checkout;
  else if (code) {
    modal.querySelector('[data-action="create-fork"]').disabled=true;
    try{
      const result=await api.studio("isolate",{cwd:source.cwd,head:code});
      if(activeModal!==state)return;
      applySnapshot(result.snapshot);
      fork.checkout=result.cwd;
    }finally{if(activeModal===state)modal.querySelector('[data-action="create-fork"]').disabled=false;}
  }
  const target=projects.find(p=>p.cwd===(fork.checkout||source.cwd));
  if(!target)throw Error("请刷新项目列表。");
  const key = draft?.key || "draft:fork:" + crypto.randomUUID();
  draftInfo.set(key, {
    key, project: target.id, cwd: target.cwd, agent, title: "分支草稿 · " + source.title, draft: true,
    modelSelection, connection, executionMode,
    fork: { ...fork, draftKey: key },
  });
  choose(key, true);
}

function createNativeFork(source) {
  if (!source?.cwd || source.agent !== "codex" || source.draft) return;
  const key = "draft:fork:" + crypto.randomUUID();
  draftInfo.set(key, { key, project: source.project, cwd: source.cwd, agent: "codex", title: "Codex 分支 · " + source.title,
    draft: true, modelSelection: selectedModel(source), connection: savedProfile(source), executionMode: preferences.sessions[source.key]?.executionMode || "",
    fork: { sourceKey: source.key, sourceTitle: source.title, sourceAgent: source.agent, range: "all", native: true, draftKey: key } });
  choose(key, true);
}

function projectLaunch(project) {
  if (!project?.cwd) return;
  const stored = preferences.projects[project.id] || { connections: {} };
  const defaultAgent = installed.find((item) => item.id === stored.agent && item.installed)?.id ||
    installed.find((item) => item.installed)?.id || "";
  const choices = installed.map((agent) => '<label class="agent-option" data-agent="' + escape(agent.id) + '">' +
    '<input type="radio" name="new-agent" value="' + escape(agent.id) + '"' + (agent.id === defaultAgent ? " checked" : "") +
    (agent.installed ? "" : " disabled") + ">" + glyph(agent.id) + escape(agent.name) + (agent.installed ? "" : "<small>未安装</small>") + "</label>").join("");
  showDialog(project.name + " · 新会话", '<div class="dialog-sub">' + escape(project.cwd) + '</div><div class="agent-grid">' +
    choices + '</div><label class="field">本次的供应商连接<select id="launch-connection">' +
    connectionOptions(defaultAgent, stored.connections?.[defaultAgent] || "local") +
    '</select></label><label class="check"><input id="remember-project" type="checkbox">记为此目录的新会话默认</label>' +
    buttons("create", "创建会话"), { mode: "launch", project, stored });
  modal.querySelector('[data-action="create"]').disabled = !defaultAgent;
}

function projectPreferences(project) {
  if (!project?.cwd) return;
  const saved = preferences.projects[project.id] || {};
  showDialog(project.name + " · 项目偏好", '<div class="dialog-sub">' + escape(project.cwd) +
    '</div><label class="field">新会话默认 Agent<select id="default-agent"><option value="">按可用 Agent 选择</option>' +
    installed.map((agent) => '<option value="' + escape(agent.id) + '"' + (agent.id === saved.agent ? " selected" : "") +
      ">" + escape(agent.name) + "</option>").join("") + '</select></label>' +
    installed.map((agent) => '<label class="preference-row">' + glyph(agent.id, true) + "<span>" + escape(agent.name) +
      '</span><select data-default="' + escape(agent.id) + '" aria-label="' + escape(agent.name + " 默认连接") + '">' +
      connectionOptions(agent.id, saved.connections?.[agent.id] || "local") + "</select></label>").join("") +
    '<label class="check"><input type="checkbox" id="pin-project"' + (saved.pinned ? " checked" : "") +
    '>将这个目录置顶</label>' + buttons("save-project", "保存偏好",
      '<button type="button" class="secondary" data-action="hide-project">' + (saved.hidden ? "显示目录" : "隐藏目录") + '</button>' +
      (project.manual ? '<button type="button" class="secondary" data-action="remove-project">移除手动登记</button>' : "") +
      '<button type="button" class="secondary" data-action="create-worktree">从当前提交开独立目录</button>'), { mode: "project", project });
}

function sidebarFilter() {
  const check = (key, label) => '<label class="check"><input type="checkbox" data-view-filter="' + key + '"' +
    (view[key] ? " checked" : "") + '>' + label + '</label>';
  showDialog("目录和归档筛选", check("hideTemporary", "隐藏系统临时目录") + check("showHidden", "显示隐藏目录") +
    check("showArchived", "显示归档会话"), { mode: "sidebar-filter" });
}

function organizeSession(entry) {
  if (!entry) return;
  if (entry.draft) {
    if (!entry.fork) return;
    showDialog("分支草稿", '<div class="dialog-sub">' + escape(entry.title) + '</div>' +
      '<div class="dialog-actions"><button class="secondary" type="button" data-action="discard-fork">放弃草稿</button>' +
      (entry.fork.native ? "" : '<button class="primary" type="button" data-action="edit-fork">Fork 选项</button>') + '</div>', { mode: "organize", entry });
    modal.querySelector('[data-action="discard-fork"]').disabled = jobsFor(entry.key).some(onGoing);
    return;
  }
  showDialog("会话操作", '<label class="field">工作台标题<input id="session-view-title" maxlength="160" value="' + escape(entry.title) + '"></label>' +
    '<label class="check"><input id="session-view-pinned" type="checkbox"' + (entry.pinned ? " checked" : "") + '>置顶会话</label>' +
    '<label class="check"><input id="session-view-archived" type="checkbox"' + (entry.archived ? " checked" : "") + '>归档到工作台</label>' +
    '<div class="dialog-actions session-export"><button type="button" class="secondary" data-action="export-session" data-key="' +
    escape(entry.key) + '" data-format="md">导出 Markdown</button><button type="button" class="secondary" data-action="export-session" data-key="' +
    escape(entry.key) + '" data-format="json">导出 JSON</button>' + (entry.cwd && entry.agent === "codex" && agentInfo("codex").installed
      ? '<button type="button" class="secondary" data-action="native-fork">Codex 原生 Fork</button>' : "") + '</div>' +
    buttons("save-session-view", "应用", entry.cwd && forkTargets().length ?
      '<button type="button" class="secondary start" data-action="fork-from-menu">Fork 到…</button>' : ""),
    { mode: "organize", entry });
}

async function discardFork(entry) {
  if (!entry?.fork || jobsFor(entry.key).some(onGoing)) return;
  const failure = preferences.failures?.[entry.key];
  if (failure) applySnapshot(await api.dismissFailure({ key: entry.key, id: failure.id }));
  draftInfo.delete(entry.key);
  delete view.drafts[entry.key];
  delete view.attachments[entry.key];
  delete view.positions[entry.key];
  dialog.close();
  if (view.active === entry.key) {
    view.active = "";
    if (sessions.has(entry.fork.sourceKey)) { choose(entry.fork.sourceKey); return; }
  }
  drawTree();
  drawThread();
  saveView();
}

function taskEntries() {
  const live = [...jobs.values()].filter(onGoing);
  const activeKeys = new Set(live.map((job) => job.key || job.draftKey).filter(Boolean));
  const tasks = new Map(Object.values(preferences.failures || {}).filter((job) => !activeKeys.has(job.key || job.draftKey))
    .map((job) => [job.id, job]));
  for (const job of Object.values(preferences.pendingRuns || {})) tasks.set(job.id, { ...job, persisted: true });
  for (const job of live) tasks.set(job.id, job);
  const order = { waiting: 0, failed: 1, unverified: 2, received: 3, queued: 4, queueing: 5, running: 6, starting: 7, recorded: 8 };
  return [...tasks.values()].sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || b.started - a.started);
}

function drawTaskCount() {
  const tasks = taskEntries().filter((task) => task.state !== "recorded");
  const count = get("task-count");
  count.hidden = !tasks.length;
  count.textContent = tasks.length > 99 ? "99+" : String(tasks.length);
  get("task-button").title = tasks.length ? "任务与审批 · " + tasks.length : "任务与审批";
}

function showTasks() {
  const label = { waiting: "待审批", failed: "失败", running: "运行中", starting: "启动中", queueing: "正在交给原会话",
    queued: "已排队", received: "原会话已接收，等待回复", unverified: "需要核对原会话", recorded: "原会话已写回回复" };
  const rows = taskEntries().map((job) => {
    const entry = sessions.get(job.key) || draftInfo.get(job.draftKey);
    const title = entry?.title || (job.prompt || "启动会话").slice(0, 65);
    const id = escape(job.id);
    const action = job.persisted ? (job.state === "recorded" ? "" : '<button type="button" class="secondary" data-action="check-run" data-job="' + id + '">核对原会话</button>') +
      '<button type="button" class="quiet" data-action="dismiss-run" data-job="' + id + '">关闭记录</button>' :
      job.state === "failed" ? '<button type="button" class="secondary" data-action="retry-task" data-job="' + id +
      '">重试发送</button><button type="button" class="quiet" data-action="dismiss-task" data-job="' + id + '">关闭记录</button>' :
      '<button type="button" class="secondary" data-action="stop-task" data-job="' + id + '">停止</button>';
    return '<section class="task-item"><strong>' + escape(title) + '</strong><small>' + escape(agentInfo(job.agent).name) + ' · ' +
      escape(label[job.state]) + '</small>' + (job.error ? '<p>' + escape(job.error) + '</p>' : '') +
      (job.approvals || []).map((card) => approvalCard(job, card)).join("") +
      '<div class="dialog-actions"><button type="button" class="secondary start" data-action="open-task" data-job="' + id + '">打开会话</button>' + action + '</div></section>';
  }).join("");
  showDialog("任务与审批", rows || '<p class="dialog-sub">没有待处理的任务。</p>', { mode: "tasks" });
}

function openTask(job) {
  if (!job) return false;
  const key = job.key || job.draftKey || pendingRequests.get(job.request);
  if (job.state === "failed") restoreFailure(job);
  if (!key || (!sessions.has(key) && !draftInfo.has(key))) {
    notify("任务的原会话当前不可用。");
    return false;
  }
  choose(key, true);
  return true;
}

async function inspectSession() {
  const entry = current();
  if (!entry || entry.draft) return;
  const info = await api.inspectSession(entry.key);
  if (current()?.key !== entry.key) return;
  const rows = [["原 CLI", info.agent], ["本机版本", info.version || (info.installed ? "CLI 未报告版本" : "未安装")],
    ["原目录", info.cwd ? "可访问" : "不可访问"], ["会话状态", info.readiness?.label || "待复查"],
    ...(info.queued ? [["原会话队列", "支持文字，沿用原窗口的执行与审批"]] : [])];
  showDialog("续聊诊断", rows.map(([name, value]) => '<div class="diagnostic-row"><strong>' + escape(name) +
    '</strong><span>' + escape(value) + '</span></div>').join("") + (info.error ? '<p class="callout error">' + escape(info.error) + '</p>' : ''),
    { mode: "diagnostic" });
}

function drawChanges(state) {
  const selected = state.turns.find((turn) => turn.id === state.selected);
  const items = selected?.files.map((file) => '<button class="search-hit" type="button" data-action="change-file" data-path="' + escape(file.path) +
    '"><strong>' + escape(file.path) + '</strong><small>' + escape({ added: "新增", deleted: "删除", modified: "修改" }[file.kind]) +
    (file.preexisting ? " · 本轮前已有改动" : "") + '</small></button>').join("") || "";
  showDialog("本轮工作区改动", '<p class="dialog-sub">记录工作台运行前后的 Git 文件差异。并行任务可能出现在同一份快照里。</p>' + (selected ?
    '<label class="field">轮次<select id="change-turn">' + state.turns.map((turn) => '<option value="' + escape(turn.id) + '"' +
      (turn.id === state.selected ? ' selected' : '') + '>' + escape(new Date(turn.started).toLocaleString() + " · " + turn.files.length + " 个文件") +
      '</option>').join("") + '</select></label><div class="search-results">' + items + '</div>' +
      (selected.skipped ? '<p class="dialog-sub">另有 ' + selected.skipped + ' 个路径未能读取或超出预览范围。</p>' : '') +
      '<pre id="turn-diff" class="diff-preview" hidden></pre><button type="button" id="restore-change" class="secondary" data-action="restore-change" hidden>恢复到本轮前</button>' :
      '<p class="dialog-sub">这条会话暂无工作台记录的 Git 改动。</p>'), state);
}

async function showChanges() {
  const key = current()?.key;
  if (!key) return;
  const turns = await api.changes(key);
  if (current()?.key === key) drawChanges({ mode: "changes", key, turns, selected: turns[0]?.id });
}

async function createDraft() {
  const state = activeModal;
  const selected = modal.querySelector('input[name="new-agent"]:checked');
  if (!selected || !state?.project) return;
  const project = state.project;
  const agent = selected.value;
  const connection = get("launch-connection").value || "local";
  if (get("remember-project").checked) preferences = await api.projectPreferences({ cwd: project.cwd, agent, connections: { [agent]: connection } });
  const key = "draft:" + project.id + ":" + agent;
  const executionMode = draftInfo.get(key)?.executionMode || "";
  draftInfo.set(key, { key, project: project.id, cwd: project.cwd, agent, connection, executionMode,
    modelSelection: draftInfo.get(key)?.modelSelection, title: "新会话", draft: true });
  choose(key, true);
}

function showConnection() {
  const entry = current();
  if (!entry || onGoing(activeJob())) return;
  showDialog("本会话的供应商连接", '<div class="dialog-sub">' + escape(agentInfo(entry.agent).name) + " · " +
    escape(currentProject()?.name || "") + '</div><label class="field">下轮使用<select id="next-connection">' +
    connectionOptions(entry.agent, savedProfile(entry), localProviderFor(entry)) + "</select></label>" +
    buttons("apply-connection", "应用到本会话", '<button type="button" class="secondary start" data-action="connections">管理连接</button>'),
    { mode: "session-connection", key: entry.key });
  refreshLocalProvider();
}

function showModelSettings() {
  const entry = current();
  if (!entry || onGoing(activeJob())) return;
  const info = currentModelInfo(entry);
  const selection = selectedModel(entry);
  const efforts = info.efforts?.length ? info.efforts : ["claude", "codex"].includes(entry.agent)
    ? (entry.agent === "codex" ? ["none", "minimal", "low", "medium", "high", "xhigh"] : ["low", "medium", "high", "xhigh", "max"])
      .map((value) => ({ value })) : [];
  const options = (items) => (items || []).map((item) => '<option value="' + escape(item.value) + '">' + escape(item.label || item.value) + '</option>').join("");
  showDialog("会话模型", '<p class="dialog-sub">' + (info.model ? "CLI 报告 " + escape(info.model) +
    (info.effort ? " · " + escape(info.effort) : "") : "启动会话后显示 CLI 报告的模型与推理级别。") + '</p>' +
    '<label class="field">下轮模型<input id="session-model-id" list="session-models" maxlength="240" placeholder="留空跟随 CLI 或供应商连接" value="' +
    escape(selection.model || "") + '"></label><datalist id="session-models">' + options(info.models) + '</datalist>' +
    '<label class="field">下轮推理级别<input id="session-effort" list="session-efforts" maxlength="80" placeholder="留空跟随 CLI" value="' +
    escape(selection.effort || "") + '"></label><datalist id="session-efforts">' + options(efforts) + '</datalist>' +
    '<p class="dialog-sub">选择按会话保存，选项是否可用由原 CLI 判定。</p>' + buttons("save-model-settings", "应用到会话"),
    { mode: "model", entry });
}

function manageConnections() {
  const list = preferences.connections.map((conn) => '<div class="connection-row">' + glyph(conn.agent, true) + "<div>" +
    escape(conn.name) + "<small>" + escape(agentInfo(conn.agent).name + (conn.model ? " · " + conn.model : "")) +
    '</small></div><button class="secondary" type="button" data-action="edit-connection" data-id="' +
    escape(conn.id) + '">编辑</button></div>').join("");
  showDialog("供应商连接", (list || '<p class="dialog-sub">新会话可直接使用本机 CLI 的现有配置。</p>') +
    '<div class="dialog-actions"><button class="secondary start" type="button" data-action="from-cc-switch">从 CC Switch 导入</button>' +
    '<button class="primary" type="button" data-action="edit-connection">添加连接</button></div>', { mode: "connections" });
}

function editConnection(item) {
  const options = ["claude", "codex", "gemini"];
  showDialog(item ? "编辑连接" : "添加连接", '<label class="field">Agent<select id="edit-agent"' + (item ? " disabled" : "") + ">" +
    options.map((id) => '<option value="' + id + '"' + (item?.agent === id ? " selected" : "") + ">" + escape(agentInfo(id).name) + "</option>").join("") +
    '</select></label><label class="field">连接名称<input id="conn-name" value="' + escape(item?.name) + '" maxlength="90"></label>' +
    '<label class="field">Base URL<input id="conn-url" value="' + escape(item?.endpoint) + '" placeholder="https://…" spellcheck="false"></label>' +
    '<label class="field">模型名 <input id="conn-model" value="' + escape(item?.model) + '" placeholder="可选，使用 CLI 的模型选择" spellcheck="false"></label>' +
    '<label class="field" id="auth-field">Claude 鉴权字段<select id="conn-auth"><option value="authToken">ANTHROPIC_AUTH_TOKEN</option>' +
    '<option value="apiKey"' + (item?.authKind === "apiKey" ? " selected" : "") + '>ANTHROPIC_API_KEY</option></select></label>' +
    '<label class="field">密钥<input id="conn-key" type="password" autocomplete="off" placeholder="' + (item?.hasKey ? "留空继续使用已保存的密钥" : "") +
    '"></label>' + buttons("save-connection", "保存",
      item ? '<button type="button" class="secondary start" data-action="remove-connection">移除工作台中的连接</button>' : ""),
    { mode: "edit-connection", item });
  get("auth-field").hidden = get("edit-agent").value !== "claude";
}

async function fromCcSwitch() {
  const entries = await api.ccSwitch();
  const rows = entries.map((item, i) => '<div class="connection-row">' + glyph(item.agent, true) + "<div>" +
    escape(item.name) + "<small>" + escape(item.reason || [agentInfo(item.agent).name, item.model].filter(Boolean).join(" · ")) +
    '</small></div><button type="button" class="secondary" data-action="import" data-index="' + i + '"' +
    (item.reason ? " disabled" : "") + ">导入</button></div>").join("");
  showDialog("从 CC Switch 导入", (rows || '<p class="dialog-sub">未发现本机的 CC Switch 供应商记录。</p>') +
    '<div class="dialog-actions"><button type="button" class="secondary" data-action="connections">返回</button></div>', { mode: "import", entries });
}

function search() {
  showDialog("搜索本机项目和会话", '<label class="visually-hidden" for="search-input">搜索项目和会话</label>' +
    '<input id="search-input" class="search-field" placeholder="项目名、目录、会话标题或 Agent" spellcheck="false">' +
    '<button type="button" class="quiet" data-action="text-search">搜索消息正文</button>' +
    '<div id="search-results" class="search-results"></div>', { mode: "search" });
  drawSearch();
  get("search-input").focus();
}

function showMessageSearch(currentOnly = false, query = "") {
  const entry = current()?.draft ? null : current();
  showDialog("搜索消息正文", '<label class="field">搜索范围<select id="message-search-scope">' +
    '<option value="">全部本机会话</option>' + (entry ? '<option value="' + escape(entry.key) + '"' +
    (currentOnly ? ' selected' : '') + '>当前会话</option>' : '') + '</select></label>' +
    '<div class="fork-fields"><label class="field">项目<select id="search-by-project"><option value="">全部项目</option>' +
    projects.map((project) => '<option value="' + escape(project.id) + '">' + escape(project.name) + '</option>').join("") +
    '</select></label><label class="field">Agent<select id="search-by-agent"><option value="">全部 Agent</option>' +
    installed.map((agent) => '<option value="' + escape(agent.id) + '">' + escape(agent.name) + '</option>').join("") +
    '</select></label><label class="field">开始日期<input id="search-from" type="date"></label>' +
    '<label class="field">结束日期<input id="search-until" type="date"></label></div>' +
    '<input id="message-search-text" class="search-field" aria-label="搜索消息正文" maxlength="200" value="' + escape(query) +
    '" placeholder="输入消息里的关键词" spellcheck="false">' +
    '<div class="dialog-actions"><button class="primary" type="button" data-action="run-text-search">搜索</button></div>' +
    '<div id="message-search-results" class="search-results" aria-live="polite"></div>', { mode: "content-search" });
  get("message-search-text").focus();
}

async function runMessageSearch() {
  const state = activeModal;
  const query = get("message-search-text").value.trim();
  if (!query || state?.mode !== "content-search") return;
  const request = crypto.randomUUID();
  state.request = request;
  const target = get("message-search-results");
  target.innerHTML = '<p class="dialog-sub">正在读取本机会话…</p>';
  try {
    const answer = await api.searchMessages({ query, key: get("message-search-scope").value, request,
      project: get("search-by-project").value, agent: get("search-by-agent").value,
      from: get("search-from").value, until: get("search-until").value });
    if (activeModal !== state || state.request !== request) return;
    target.innerHTML = answer.results.map((hit) => '<button type="button" class="result text-result" data-action="message-hit" data-key="' + escape(hit.key) +
      '" data-before="' + escape(hit.before) + '" data-ordinal="' + escape(hit.ordinal) + '" data-index="' + escape(hit.index) +
      '" data-fingerprint="' + escape(hit.fingerprint) + '"><strong>' + escape(hit.title) + '</strong><small>' + escape(agentInfo(hit.agent).name) + ' · ' +
      escape(hit.role === "user" ? "你" : "回复") + '</small><span>' + escape(hit.excerpt) + '</span></button>').join("") +
      (!answer.results.length ? '<p class="dialog-sub">没有匹配的消息。</p>' : '') +
      (answer.limited ? '<p class="dialog-sub">已显示最近的 50 条匹配。</p>' : '') +
      (answer.skipped ? '<p class="dialog-sub">' + answer.skipped + ' 条会话的历史当前不可读取。</p>' : '');
  } catch (error) {
    if (activeModal === state && state.request === request) target.textContent = error.message;
  } finally {
    if (state.request === request) state.request = "";
  }
}

async function jumpToMessage(hit) {
  if (!hit || !sessions.has(hit.key)) return;
  const page = await api.historyMatch(hit);
  pages.set(hit.key, { items: page.messages, before: page.before, modelInfo: page.modelInfo, searchPage: true, match: page.index });
  choose(hit.key);
  get("history").querySelector('[data-history-index="' + page.index + '"]')?.scrollIntoView({ block: "center" });
}

function drawSearch() {
  const query = get("search-input").value.toLocaleLowerCase().trim();
  const terms = query.split(/\s+/).filter(Boolean);
  const matches = (...values) => terms.every((term) => values.join(" ").toLocaleLowerCase().includes(term));
  const foundProjects = query ? projects.filter((project) => matches(project.name, project.cwd)).slice(0, 20) : projects.slice(0, 5);
  const foundSessions = [...sessions.values()].filter((entry) =>
    matches(entry.title, entry.cwd, agentInfo(entry.agent).name, entry.nativeId)).slice(0, query ? 80 : 8);
  get("search-results").innerHTML = foundProjects.map((project) => '<button type="button" class="result" data-action="search-project" data-id="' +
    project.id + '"><span class="folder-icon" aria-hidden="true"></span><span class="project-label">' + escape(project.name) +
    "</span><small>目录</small></button>").join("") + foundSessions.map((entry) =>
    '<button type="button" class="result" data-action="session" data-key="' + escape(entry.key) + '">' + glyph(entry.agent, true) +
    '<span class="session-title">' + escape(entry.title) + "</span><small>" + escape(byProject.get(entry.project)?.name || "") + "</small></button>").join("") ||
    '<p class="tree-info">没有匹配的项目或会话。</p>';
}

function sources() {
  const rows = installed.map((item) => '<div class="source-row">' + glyph(item.id) + "<div>" + escape(item.name) +
    (item.detail ? "<small>" + escape(item.detail) + "</small>" : "") + "</div><strong>" +
    escape(!item.installed ? "未安装" : item.state === "loading" ? "扫描中" : item.count + " 条") + "</strong></div>").join("");
  showDialog("本机会话来源", rows +
    '<div class="dialog-actions"><button type="button" class="secondary" data-action="refresh">刷新本机会话</button></div>', { mode: "sources" });
}

function settings() {
  const theme = preferences.appearance || "system";
  showDialog("设置", '<button class="secondary" data-queue-dialog>消息队列</button>' + (version ? '<p class="dialog-sub">Chimera Overdrive ' + escape(version) + '</p>' : '') + '<label class="field">外观<select id="theme">' +
    [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([id, label]) =>
      '<option value="' + id + '"' + (id === theme ? " selected" : "") + ">" + label + "</option>").join("") +
    '</select></label><label class="check"><input type="checkbox" id="close-tray"' + (preferences.closeToTray ? " checked" : "") +
    '>点关闭时留在 Windows 系统托盘</label><label class="check"><input type="checkbox" id="system-notifications"' +
    (preferences.notifications !== false ? " checked" : "") + '>在后台时通知待审批、失败和完成</label>' + buttons("save-settings", "保存"), { mode: "settings" });
}

async function act(button) {
  const action = button.dataset.action;
  const project = byProject.get(button.dataset.id);
  switch (action) {
    case "search": search(); break;
    case "text-search": showMessageSearch(false, get("search-input")?.value || ""); break;
    case "run-text-search": await runMessageSearch(); break;
    case "message-hit": await jumpToMessage({ key: button.dataset.key, before: Number(button.dataset.before) || null,
      ordinal: Number(button.dataset.ordinal) || undefined, index: button.dataset.index ? Number(button.dataset.index) : undefined,
      fingerprint: button.dataset.fingerprint }); break;
    case "latest-history": await getHistory(view.active, { replace: true }); break;
    case "attach": {
      const key = view.active;
      if (!onGoing(activeJob())) addAttachments(key, await api.attachFiles());
      break;
    }
    case "remove-attachment": {
      if (onGoing(activeJob())) break;
      const items = view.attachments[view.active];
      if (items) items.splice(Number(button.dataset.index), 1);
      drawComposer();
      saveView();
      break;
    }
    case "reference": await showReference(button.dataset.path); break;
    case "reveal-reference": if (activeModal?.path) await api.revealReference(activeModal.path); break;
    case "sidebar-filter": sidebarFilter(); break;
    case "tasks": showTasks(); break;
    case "inspect-session": await inspectSession(); break;
    case "turn-changes": await showChanges(); break;
    case "change-file": {
      const state = activeModal;
      if (state?.mode !== "changes") break;
      const request = crypto.randomUUID();
      state.request = request;
      const output = get("turn-diff");
      const restore = get("restore-change");
      restore.hidden = true;
      output.textContent = "正在生成文件差异…";
      output.hidden = false;
      const diff = await api.changeDiff({ key: state.key, id: state.selected, path: button.dataset.path });
      if (activeModal === state && state.request === request && output.isConnected) {
        output.textContent = diff;
        const file = state.turns.find((turn) => turn.id === state.selected)?.files.find((item) => item.path === button.dataset.path);
        restore.dataset.path = button.dataset.path;
        restore.hidden = !file || file.binary;
      }
      break;
    }
    case "restore-change": {
      const state = activeModal;
      if (state?.mode !== "changes") break;
      const restored = await api.restoreChange({ key: state.key, id: state.selected, path: button.dataset.path });
      if (restored) { button.hidden = true; notify("文件已恢复到本轮前。"); }
      break;
    }
    case "create-worktree": {
      const folder = await api.createWorktree(activeModal?.project?.cwd);
      if (folder) {
        applySnapshot(await api.list());
        const item = projects.find((entry) => entry.cwd === folder);
        if (item) projectLaunch(item);
      }
      break;
    }
    case "export-session": {
      const output = await api.exportSession(button.dataset.key, button.dataset.format);
      if (output) notify("会话已导出。");
      break;
    }
    case "sidebar": document.querySelector(".workspace").classList.toggle("sidebar-hidden", !sidebarHidden()); break;
    case "close-dialog": dialog.close(); break;
    case "add-directory": {
      const folder = await api.addDirectory();
      if (folder) { applySnapshot(await api.list()); const found = projects.find((item) => item.cwd === folder); if (found) projectLaunch(found); }
      break;
    }
    case "project":
    case "search-project": {
      if (!project) return;
      if (action === "search-project") {
        dialog.close();
        view.expanded.add(project.id);
        drawTree();
        tree.querySelector('[data-project="' + project.id + '"]')?.scrollIntoView({ block: "nearest" });
      } else {
        if (view.expanded.has(project.id)) view.expanded.delete(project.id);
        else view.expanded.add(project.id);
        drawTree();
      }
      saveView();
      break;
    }
    case "more-sessions":
      view.shown.set(project.id, (view.shown.get(project.id) || 12) + 16); drawTree(); break;
    case "session": choose(button.dataset.key, true); break;
    case "new": projectLaunch(project); break;
    case "create": await createDraft(); break;
    case "fork": {
      clearTimeout(forkEstimateTimer);
      forkEstimate = null;
      const entry = current();
      const draft = entry?.fork ? entry : null;
      showFork(draft ? sessions.get(draft.fork.sourceKey) : entry, draft);
      break;
    }
    case "fork-at-message": {
      const source = current();
      const row = pages.get(source?.key)?.items[Number(button.dataset.index)];
      if (row?.forkFingerprint) showFork(source, null, row.forkFingerprint);
      break;
    }
    case "native-fork": createNativeFork(activeModal?.entry); break;
    case "more-fork-messages": {
      const state = activeModal;
      if (state?.mode !== "fork" || !state.plan) break;
      state.shown += 80;
      state.showChoices = true;
      drawForkPreview(state, get("fork-target").value);
      break;
    }
    case "create-fork": await createForkDraft(); break;
    case "reset-pins":activeModal.pinned.clear();activeModal.excluded.clear();await previewFork();break;
    case "organize-session": organizeSession(current()); break;
    case "fork-from-menu": showFork(activeModal?.entry); break;
    case "edit-fork": {
      const draft = activeModal?.entry;
      if (draft?.fork) showFork(sessions.get(draft.fork.sourceKey), draft);
      break;
    }
    case "discard-fork": await discardFork(activeModal?.entry); break;
    case "save-session-view": {
      const entry = activeModal?.entry;
      if (!entry) break;
      const result = await api.sessionOrganize({ key: entry.key, title: get("session-view-title").value,
        pinned: get("session-view-pinned").checked, archived: get("session-view-archived").checked });
      dialog.close();
      applySnapshot(result);
      break;
    }
    case "project-prefs": projectPreferences(project || currentProject()); break;
    case "hide-project":
    case "remove-project": {
      const target = activeModal?.project;
      if (!target) break;
      const result = await api.projectOrganize({ cwd: target.cwd,
        ...(action === "hide-project" ? { hidden: !preferences.projects[target.id]?.hidden } : { remove: true }) });
      dialog.close();
      applySnapshot(result);
      break;
    }
    case "save-project": {
      const target = activeModal.project;
      const connections = Object.fromEntries([...modal.querySelectorAll("select[data-default]")].map((el) => [el.dataset.default, el.value]));
      preferences = await api.projectPreferences({ cwd: target.cwd, agent: get("default-agent").value,
        connections, pinned: get("pin-project").checked });
      dialog.close(); refreshSoon(); break;
    }
    case "connection": showConnection(); break;
    case "model-settings": showModelSettings(); break;
    case "save-model-settings": {
      const entry = activeModal?.entry;
      if (!entry) break;
      const selection = { model: get("session-model-id").value.trim(), effort: get("session-effort").value.trim() };
      if (entry.draft) { entry.modelSelection = selection; saveView(); }
      else preferences = await api.sessionModel({ key: entry.key, modelSelection: selection });
      dialog.close();
      drawComposer();
      break;
    }
    case "apply-connection": {
      const entry = current();
      if (!entry || entry.key !== activeModal.key || onGoing(activeJob())) return;
      const conn = get("next-connection").value;
      if (entry.draft) { entry.connection = conn; saveView(); }
      else preferences = await api.sessionConnection({ key: activeModal.key, connection: conn });
      dialog.close(); drawComposer(); break;
    }
    case "connections": manageConnections(); break;
    case "edit-connection": editConnection(preferences.connections.find((item) => item.id === button.dataset.id)); break;
    case "save-connection":
      preferences = await api.saveConnection({ id: activeModal.item?.id, agent: get("edit-agent").value,
        name: get("conn-name").value, endpoint: get("conn-url").value, model: get("conn-model").value,
        authKind: get("conn-auth").value, key: get("conn-key").value });
      manageConnections(); drawComposer(); break;
    case "remove-connection":
      if (!window.confirm("移除工作台中的这项连接？项目和会话将使用本机 CLI 配置。")) return;
      preferences = await api.removeConnection(activeModal.item.id); manageConnections(); drawComposer(); break;
    case "from-cc-switch": await fromCcSwitch(); break;
    case "import": {
      const { id, agent } = activeModal.entries[Number(button.dataset.index)];
      preferences = await api.importConnection({ id, agent });
      notify("连接已导入工作台。"); manageConnections(); break;
    }
    case "settings": settings(); break;
    case "save-settings":
      preferences = await api.settings({ appearance: get("theme").value, closeToTray: get("close-tray").checked,
        notifications: get("system-notifications").checked });
      dialog.close(); break;
    case "sources": sources(); break;
    case "refresh":
      applySnapshot(await api.refresh(), { refreshHistory: true }); if (activeModal?.mode === "sources") sources(); break;
    case "reveal-folder": if (current()?.cwd) await api.folder(current().cwd); break;
    case "terminal": {
      const entry = current();
      if (entry) await api.terminal({ key: entry.draft ? "" : entry.key, cwd: entry.cwd, agent: entry.agent });
      break;
    }
    case "older": await getHistory(view.active, { older: true }); break;
    case "retry-history": await getHistory(view.active, { replace: true }); break;
    case "send": await submit(); break;
    case "queue-original": await submit(null, true); break;
    case "check-run": applySnapshot(await api.checkRun(button.dataset.job), { refreshHistory: true }); showTasks(); break;
    case "dismiss-run": applySnapshot(await api.dismissRun(button.dataset.job)); showTasks(); break;
    case "open-task": openTask(taskEntries().find((job) => job.id === button.dataset.job)); break;
    case "stop-task": await api.stop(button.dataset.job); break;
    case "retry-task": {
      const task = taskEntries().find((job) => job.id === button.dataset.job);
      if (openTask(task)) {
        const paths = (items = []) => JSON.stringify(items.map((item) => item.path));
        if (message.value.trim() !== task.prompt || paths(view.attachments[view.active]) !== paths(task.attachments)) {
          notify("输入框已有编辑过的草稿，可直接发送当前内容。");
        }
        else await submit(task);
      }
      break;
    }
    case "dismiss-task": {
      const task = taskEntries().find((job) => job.id === button.dataset.job);
      if (task?.state === "failed") {
        jobs.delete(task.id);
        applySnapshot(await api.dismissFailure({ key: task.key || task.draftKey, id: task.id }));
        showTasks();
      }
      break;
    }
    case "approve":
    case "answer": {
      const value = action === "approve" ? button.dataset.answer : approvalAnswers.get(button.dataset.card);
      if (!value?.trim()) return;
      await api.approve(button.dataset.job, button.dataset.card, value);
      approvalAnswers.delete(button.dataset.card);
      break;
    }
  }
}

document.addEventListener("click", (event) => {
  const copyButton = event.target.closest(".md-copy");
  if (copyButton) {
    const code = copyButton.parentElement?.querySelector("code");
    const label = copyButton.querySelector("span");
    if (!code || !label || !navigator.clipboard) return;
    void navigator.clipboard.writeText(code.textContent || "").then(() => {
      label.textContent = "已复制";
      copyButton.classList.add("done");
      setTimeout(() => { label.textContent = "复制"; copyButton.classList.remove("done"); }, 1200);
    }, (error) => notify(error.message));
    return;
  }
  const link = event.target.closest(".markdown a[href]");
  if (link) { event.preventDefault(); void showReference(link.getAttribute("href")).catch((error) => notify(error.message)); return; }
  const button = event.target.closest("button[data-action]");
  if (button) void act(button).catch((error) => notify(error.message));
  if (event.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  }
});

document.addEventListener("dragover", (event) => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
document.addEventListener("drop", (event) => {
  const files = Array.from(event.dataTransfer?.files || []);
  if (!files.length) return;
  event.preventDefault();
  if (!current()) { notify("先打开会话，再拖入文件。"); return; }
  if (onGoing(activeJob())) return;
  const key = view.active;
  void api.droppedFiles(files).then((items) => addAttachments(key, items)).catch((error) => notify(error.message));
});
message.addEventListener("paste", (event) => {
  const pictures = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith("image/"));
  if (!pictures.length || !current() || onGoing(activeJob())) return;
  event.preventDefault();
  const key = view.active;
  void Promise.all(pictures.slice(0, 16).map(async (file) => {
    if (file.size > 16 * 1024 * 1024) throw new Error("剪贴板图片需小于 16 MB。");
    return api.clipboardImage(new Uint8Array(await file.arrayBuffer()));
  })).then((items) => addAttachments(key, items)).catch((error) => notify(error.message));
});
tree.addEventListener("contextmenu", (event) => {
  const key = event.target.closest(".session-row")?.dataset.key;
  if (key) {
    event.preventDefault();
    organizeSession(sessions.get(key) || draftInfo.get(key));
    return;
  }
  const id = event.target.closest("[data-project]")?.dataset.project;
  if (id) { event.preventDefault(); projectPreferences(byProject.get(id)); }
});
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  if (activeModal?.mode === "content-search" && activeModal.request) void api.cancelSearch(activeModal.request).catch(() => {});
  activeModal = null;
});
document.addEventListener("change", async (event) => {
  const target = event.target;
  if (target.id === "engine-filter") { view.agent = target.value; drawTree(); saveView(); }
  if (["showHidden", "showArchived", "hideTemporary"].includes(target.dataset.viewFilter)) {
    view[target.dataset.viewFilter] = target.checked;
    drawTree();
    saveView();
  }
  if (activeModal?.mode === "fork" && ["fork-target", "fork-connection", "fork-range", "fork-model", "fork-window", "fork-recall"].includes(target.id)) {
    if (target.id === "fork-target") updateForkOptions(target.value);
    void previewFork();
  }
  if (activeModal?.mode === "fork" && target.dataset.forkMessage) {
    if (target.checked) activeModal.excluded.delete(target.dataset.forkMessage);
    else {activeModal.excluded.add(target.dataset.forkMessage);activeModal.pinned.delete(target.dataset.forkMessage);}
    void previewFork();
  }
  if(activeModal?.mode==="fork" && target.dataset.forkPin){
    const k=target.dataset.forkPin;
    if(target.checked){activeModal.pinned.add(k);activeModal.excluded.delete(k);}else activeModal.pinned.delete(k);
    void previewFork();
  }
  if (target.id === "execution-mode") {
    const entry = current();
    if (!entry || onGoing(activeJob())) return;
    const executionMode = target.value;
    try {
      if (entry.draft) { entry.executionMode = executionMode; saveView(); }
      else preferences = await api.sessionExecutionMode({ key: entry.key, executionMode });
    } catch (error) { notify(error.message); }
    drawComposer();
  }
  if (target.id === "edit-agent") get("auth-field").hidden = target.value !== "claude";
  if (target.id === "change-turn" && activeModal?.mode === "changes") {
    activeModal.selected = target.value;
    activeModal.request = null;
    drawChanges(activeModal);
  }
  if (target.name === "new-agent" && activeModal?.mode === "launch") {
    get("launch-connection").innerHTML = connectionOptions(target.value, activeModal.stored.connections?.[target.value] || "local");
  }
});
document.addEventListener("input", (event) => {
  if (event.target === message) {
    if (message.value) view.drafts[view.active] = message.value;
    else delete view.drafts[view.active];
    drawComposer();
    saveView();
  }
  if (event.target.id === "search-input") drawSearch();
  if (event.target.matches("input.answer")) approvalAnswers.set(event.target.dataset.card, event.target.value);
});
reader.addEventListener("scroll", () => {
  const entry = current();
  if (!entry) return;
  view.positions[view.active] = reader.scrollTop;
  get("crumb-thread").textContent = reader.scrollTop > 75 ? entry.title : entry.draft ? "新会话" : "会话";
  saveView();
}, { passive: true });
document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") { event.preventDefault(); showMessageSearch(true); return; }
  if (event.target.id === "message-search-text" && event.key === "Enter") { event.preventDefault(); void runMessageSearch(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); search(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
    event.preventDefault(); currentProject() ? projectLaunch(currentProject()) : search(); return;
  }
  if (event.target === message && event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void (onGoing(activeJob()) ? follow(event.ctrlKey ? "steer" : "queue") : submit()).catch(error=>notify(error.message));
  }
  if (event.target.id === "search-input" && event.key === "Enter") modal.querySelector(".result")?.click();
  if (activeModal?.mode === "search" && ["ArrowDown", "ArrowUp"].includes(event.key)) {
    const choices = [...modal.querySelectorAll(".result")];
    const position = choices.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? Math.min(position + 1, choices.length - 1) : position - 1;
    if (choices.length) { event.preventDefault(); (choices[next] || get("search-input")).focus(); }
  }
});

window.addEventListener("DOMContentLoaded",()=>{
if (api) {
  api.onEvent(({ kind, payload }) => {
    if (kind === "queue") { followups=payload; queueStrip(activeJob()); }
    else if (kind === "run") received(payload);
    else if (kind === "catalog") refreshSoon();
    else if (kind === "preferences") { preferences = payload; refreshSoon(); }
    else if (kind === "error") notify(payload);
    else if (kind === "tasks") showTasks();
  });
  void api.list().then(applySnapshot).catch((error) => notify(error.message));
} else {
  notify("请通过桌面应用打开会话工作台。");
}
});
