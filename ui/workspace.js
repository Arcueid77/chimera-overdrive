"use strict";

const api = window.workbench;
const get = (id) => document.getElementById(id);
const dialog = get("dialog");
const modal = get("dialog-body");
const reader = get("reader");
const message = get("message");
const tree = get("tree");
const md = globalThis.markdownit?.({ html: false, linkify: false, breaks: false });
const escape = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);
const markdown = (text) => md ? md.render(String(text || "")) : escape(text);
const onGoing = (job) => ["starting", "running", "waiting"].includes(job?.state);
const sidebarHidden = () => document.querySelector(".workspace").classList.contains("sidebar-hidden");

const view = { active: "", expanded: new Set(), shown: new Map(), drafts: {}, positions: {}, agent: "all" };
const jobs = new Map();
const pages = new Map();
const pendingRequests = new Map();
const draftInfo = new Map();
const approvalAnswers = new Map();
let installed = [];
let projects = [];
let sessions = new Map();
let byProject = new Map();
let preferences = { ui: {}, projects: {}, sessions: {}, connections: [] };
let activeModal = null;
let hydrated = false;
let started = false;
let saveTimer;
let refreshTimer;
let noticeTimer;

function notify(text) {
  get("notice").textContent = text;
  get("notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { get("notice").hidden = true; }, 4500);
}

const current = () => sessions.get(view.active) || draftInfo.get(view.active);
const agentInfo = (id) => installed.find((agent) => agent.id === id) || { name: id || "", color: "", glyph: "·" };
const currentProject = () => byProject.get(current()?.project);
const jobsFor = (key) => [...jobs.values()].filter((job) => job.key === key || pendingRequests.get(job.request) === key);
const activeJob = () => jobsFor(view.active).at(-1);
const profilesFor = (agent) => preferences.connections.filter((item) => item.agent === agent);
const connectionName = (id) => preferences.connections.find((item) => item.id === id)?.name || "本机 CLI";
const savedProfile = (entry) => entry?.connection || preferences.sessions[entry?.key]?.connection || "local";
const dateTime = (value) => value ? new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" }) : "";
const glyph = (agent, compact = false) => {
  const info = agentInfo(agent);
  return '<span class="agent-glyph' + (compact ? ' compact-glyph' : '') + '" aria-hidden="true" data-color="' +
    escape(info.color) + '">' + escape(info.glyph) + '</span>';
};
const connectionOptions = (agent, selected) => [{ id: "local", name: "本机 CLI" }, ...profilesFor(agent)]
  .map((conn) => '<option value="' + escape(conn.id) + '"' + (conn.id === selected ? " selected" : "") + ">" + escape(conn.name) + "</option>").join("");

function saveView() {
  clearTimeout(saveTimer);
  if (!hydrated) return;
  saveTimer = setTimeout(() => {
    const draft = draftInfo.get(view.active);
    void api.saveView({
      active: view.active, expanded: [...view.expanded], drafts: view.drafts, positions: view.positions, agent: view.agent,
      draftProject: draft?.cwd || "", draftAgent: draft?.agent, draftConnection: draft?.connection || "",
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
  get("project-count").textContent = projects.length ? projects.length.toString() : "";
  get("source-label").textContent = "本机 · " + installed.filter((source) => source.installed).length + " 个 Agent";
  if (!projects.length) {
    tree.innerHTML = '<p class="tree-info">' + (started ? "这里会显示保存过会话的本机目录。" : "正在发现本机会话…") + "</p>";
    return;
  }
  const runningByKey = new Map([...jobs.values()].filter(onGoing).map((job) => [job.key, job]));
  tree.innerHTML = projects.map((project) => {
    const open = view.expanded.has(project.id);
    const valid = !!project.cwd;
    const matches = project.sessions.filter((item) => view.agent === "all" || view.agent === item.agent);
    const limit = view.shown.get(project.id) || 12;
    const pinned = preferences.projects[project.id]?.pinned;
    const rows = !open ? "" : matches.slice(0, limit).map((item) => {
      const agent = agentInfo(item.agent);
      const job = runningByKey.get(item.key);
      const indicator = job ? '<span class="run-mark ' + (job.state === "waiting" ? "waiting" : "") + '">' +
        (job.state === "waiting" ? "待确认" : "运行中") + "</span>" :
        view.drafts[item.key] ? '<span class="run-mark draft" aria-label="有草稿">✎</span>' : "";
      return '<button type="button" class="session-row" data-action="session" data-key="' + escape(item.key) +
        '" title="' + escape(item.title + " · " + agent.name) + '"' + (view.active === item.key ? ' aria-current="page"' : "") +
        '><span class="session-title">' + escape(item.title) + '</span>' + indicator +
        '<span class="agent-tag" data-color="' + escape(agent.color) + '">' + escape(agent.name) + "</span></button>";
    }).join("");
    const extra = open && matches.length > limit ? '<button class="children-extra" type="button" data-action="more-sessions" data-id="' + project.id +
      '">显示更多 · ' + (matches.length - limit) + " 条</button>" : "";
    return '<section class="project"><div class="project-row" data-project="' + project.id + '">' +
      '<button class="project-title" type="button" data-action="project" data-id="' + project.id + '" aria-expanded="' + open + '" title="' +
      escape(project.cwd || project.name) + '"><span class="chevron">' + (open ? "⌄" : "›") +
      '</span><span class="folder-icon" aria-hidden="true"></span><span class="project-label">' + escape(project.name) +
      '</span><span class="project-count">' + (pinned ? "◆ " : "") + matches.length + '</span></button>' +
      '<button class="icon project-new" type="button" data-action="new" data-id="' + project.id + '" aria-label="' +
      escape("在 " + project.name + " 新建会话") + '" title="在此目录新建会话"' + (valid ? "" : " disabled") + ">＋</button></div>" +
      (open ? '<div class="children">' + (rows || '<p class="tree-info">此处暂无匹配的会话</p>') + extra + "</div>" : "") + "</section>";
  }).join("");
  tree.scrollTop = previous;
}

function applySnapshot(value) {
  if (!value) return;
  preferences = value.preferences;
  installed = value.agents;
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
    view.positions = saved.positions || {};
    view.agent = saved.agent || "all";
    hydrated = true;
  }
  if (view.active.startsWith("draft:") && !draftInfo.has(view.active)) {
    const project = projects.find((item) => item.cwd === preferences.ui.draftProject);
    const agent = preferences.ui.draftAgent;
    if (project && agent) draftInfo.set(view.active, { key: view.active, project: project.id, cwd: project.cwd,
      agent, title: "新会话", connection: preferences.ui.draftConnection || "local", draft: true });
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
  if (sessions.has(view.active) && !pages.has(view.active)) void getHistory(view.active);
}

function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { void api.list().then(applySnapshot).catch((error) => notify(error.message)); }, 120);
}

function toolList(tools, open = false) {
  if (!tools?.length) return "";
  const labels = { in_progress: "执行中", pending: "等待", completed: "完成", failed: "失败", declined: "已拒绝" };
  return '<details class="tool-log"' + (open ? " open" : "") + "><summary>" + tools.length + " 项工具活动</summary>" +
    tools.map((tool) => '<div class="tool-row"><b>' + escape(tool.title || "工具调用") + "</b>" +
      escape(labels[tool.status] || "") + (tool.text ? "<p>" + escape(tool.text) + "</p>" : "") + "</div>").join("") + "</details>";
}

function assistant(text, agent, time, tools, extra = "") {
  return '<article class="message"><div class="speaker">' + glyph(agent) + escape(agentInfo(agent).name) +
    (time ? '<span class="time">' + escape(dateTime(time)) + "</span>" : "") +
    (extra ? '<span class="time">' + escape(extra) + "</span>" : "") +
    '</div>' + (text ? '<div class="markdown">' + markdown(text) + "</div>" : "") +
    toolList(tools) + "</article>";
}
const userMessage = (text) => '<div class="message user"><div class="user-bubble">' + escape(text) + "</div></div>";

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
  const content = page.items.map((entry) => entry.role === "user" ? userMessage(entry.text) :
    assistant(entry.text, currentEntry.agent, entry.time, entry.tools)).join("");
  const empty = !content && page.before == null ? '<div class="callout">' +
    (page.missing ? "暂未找到本机记录。可用原 Agent 打开此会话。" : "这条会话暂无可预览的文字记录。") + "</div>" : "";
  target.innerHTML = older + content + empty;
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
  const buttons = card.choices.map((choice) => '<button type="button" class="' + (choice.primary ? "primary" : "secondary") +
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
  if (!job || !current() || (job.state === "completed" && alreadyInHistory(job))) {
    if (target.childNodes.length) target.replaceChildren();
    return;
  }
  const scroll = atBottom();
  const focus = document.activeElement?.matches("input.answer") ? document.activeElement.dataset.card : null;
  const open = target.querySelector(".tool-log")?.open;
  const runningMessage = job.state === "starting" ? "正在连接 " + agentInfo(job.agent).name + "…" :
    job.state === "running" && !job.text ? "正在等待回复…" : "";
  const content = userMessage(job.prompt) +
    (job.text || job.tools.length ? assistant(job.text, job.agent, 0, job.tools, connectionName(job.connection)) : "") +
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
  const job = activeJob();
  const busy = onGoing(job);
  get("composer-engine").innerHTML = glyph(entry.agent, true) + escape(agentInfo(entry.agent).name);
  const connection = get("composer-connection");
  connection.textContent = connectionName(savedProfile(entry)) + " ⌄";
  connection.title = "本条会话的供应商连接";
  connection.disabled = busy;
  message.placeholder = entry.draft ? "在此目录开始一条会话…" : "继续这个会话…";
  get("send-status").textContent = job?.state === "waiting" ? "等待你的确认" : busy ? "Agent 运行中" : "Enter 发送";
  const send = get("send");
  send.disabled = !busy && (!message.value.trim() || !entry.cwd || !agentInfo(entry.agent).installed);
  send.textContent = busy ? "■" : "↑";
  send.setAttribute("aria-label", busy ? "停止本轮" : "发送消息");
  send.title = busy ? "停止本轮" : "发送消息";
}

function drawThread() {
  const entry = current();
  get("empty").hidden = !!entry;
  reader.hidden = !entry;
  get("composer-area").hidden = !entry;
  get("current-actions").hidden = !entry?.cwd;
  get("crumb-project").textContent = currentProject()?.name || "本机工作区";
  if (!entry) return;
  get("crumb-thread").textContent = reader.scrollTop > 75 ? entry.title : entry.draft ? "新会话" : "会话";
  get("thread-title").textContent = entry.title;
  const time = dateTime(entry.updated);
  get("thread-meta").innerHTML = '<span>' + escape(agentInfo(entry.agent).name) + '</span>' +
    (time ? '<span>·</span><span>' + escape(time) + "</span>" : "") +
    (entry.archived ? "<span>已归档</span>" : "") +
    (entry.cwd ? '<button type="button" data-action="reveal-folder" title="在资源管理器中打开目录">' + escape(entry.cwd) + "</button>" : "");
  const draft = view.drafts[view.active] || "";
  if (message.value !== draft) message.value = draft;
  drawHistory();
  drawLive();
  drawComposer();
}

async function getHistory(key, { older = false, replace = false } = {}) {
  if (!sessions.has(key)) return;
  const previous = pages.get(key);
  if (previous?.loading || (older && previous?.before == null)) return;
  if (!older && !replace && previous && !previous.error) return;
  const pending = { ...previous, items: previous?.items || [], loading: true };
  pages.set(key, pending);
  try {
    const response = await api.history(key, older ? previous.before : null);
    pages.set(key, { items: older ? [...response.messages, ...previous.items] : response.messages,
      before: response.before, missing: response.missing });
  } catch (error) {
    pages.set(key, previous?.items?.length ? { ...previous, loading: false } :
      { items: [], error: error.message });
    if (older && previous?.items?.length) notify(error.message);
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
  if (older) reader.scrollTop = y + Math.max(0, reader.scrollHeight - priorHeight);
  else if (replace && priorHeight - y - reader.clientHeight < 110) reader.scrollTop = reader.scrollHeight;
  else reader.scrollTop = view.positions[key] ?? reader.scrollHeight;
}

function choose(key, focus = false) {
  if (!sessions.has(key) && !draftInfo.has(key)) return;
  if (view.active) view.positions[view.active] = reader.scrollTop;
  view.active = key;
  const entry = current();
  view.expanded.add(entry.project);
  if (view.agent !== "all" && view.agent !== entry.agent) view.agent = "all";
  const project = byProject.get(entry.project);
  const at = project?.sessions.findIndex((item) => item.key === key);
  if (at >= (view.shown.get(entry.project) || 12)) view.shown.set(entry.project, at + 1);
  if (dialog.open) dialog.close();
  drawTree();
  drawThread();
  const selected = tree.querySelector('[aria-current="page"]');
  selected?.scrollIntoView({ block: "nearest" });
  reader.scrollTop = view.positions[key] ?? reader.scrollHeight;
  if (focus) message.focus();
  if (!entry.draft) void getHistory(key);
  saveView();
}

function received(job) {
  const old = jobs.get(job.id);
  jobs.set(job.id, job);
  const draft = pendingRequests.get(job.request);
  if (job.key && draft && view.active === draft && sessions.has(job.key)) {
    delete view.drafts[draft];
    choose(job.key, true);
  }
  if (old?.state !== job.state || old?.key !== job.key) drawTree();
  if ((job.key || draft) === view.active || draft === view.active) {
    if (job.state === "failed" && current() && !message.value && old?.state !== "failed") {
      view.drafts[view.active] = job.prompt;
      message.value = job.prompt;
      saveView();
    }
    drawLive();
    drawComposer();
  }
  if (job.key && !sessions.has(job.key)) refreshSoon();
  if (job.state === "completed" && old?.state !== "completed" && job.key) {
    setTimeout(() => {
      if (view.active === job.key) void getHistory(job.key, { replace: true });
    }, 400);
  }
}

async function submit() {
  const entry = current();
  if (!entry) return;
  const active = activeJob();
  if (onGoing(active)) { await api.stop(active.id); return; }
  const prompt = message.value.trim();
  if (!prompt || get("send").disabled) return;
  const request = crypto.randomUUID();
  const previousKey = view.active;
  pendingRequests.set(request, previousKey);
  delete view.drafts[previousKey];
  message.value = "";
  drawComposer();
  try {
    const result = await api.send({ key: entry.draft ? "" : entry.key, cwd: entry.cwd, agent: entry.agent,
      connection: savedProfile(entry), prompt, request });
    if (!jobs.has(result.id)) received(result);
    saveView();
    reader.scrollTop = reader.scrollHeight;
    message.focus();
  } catch (error) {
    view.drafts[previousKey] = prompt;
    if (view.active === previousKey) { message.value = prompt; drawComposer(); }
    pendingRequests.delete(request);
    throw error;
  }
}

function showDialog(title, content, state) {
  get("dialog-title").textContent = title;
  modal.innerHTML = content;
  activeModal = state;
  if (!dialog.open) dialog.showModal();
}
const buttons = (action, label, before = "") =>
  '<div class="dialog-actions">' + before + '<button class="secondary" type="button" data-action="close-dialog">取消</button>' +
  '<button class="primary" type="button" data-action="' + action + '">' + label + "</button></div>";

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
    '>将这个目录置顶</label>' + buttons("save-project", "保存偏好"), { mode: "project", project });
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
  draftInfo.set(key, { key, project: project.id, cwd: project.cwd, agent, connection, title: "新会话", draft: true });
  choose(key, true);
}

function showConnection() {
  const entry = current();
  if (!entry || onGoing(activeJob())) return;
  showDialog("本会话的供应商连接", '<div class="dialog-sub">' + escape(agentInfo(entry.agent).name) + " · " +
    escape(currentProject()?.name || "") + '</div><label class="field">下轮使用<select id="next-connection">' +
    connectionOptions(entry.agent, savedProfile(entry)) + "</select></label>" +
    buttons("apply-connection", "应用到本会话", '<button type="button" class="secondary start" data-action="connections">管理连接</button>'),
    { mode: "session-connection", key: entry.key });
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
    '<div id="search-results" class="search-results"></div>', { mode: "search" });
  drawSearch();
  get("search-input").focus();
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
  showDialog("设置", '<label class="field">外观<select id="theme">' +
    [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([id, label]) =>
      '<option value="' + id + '"' + (id === theme ? " selected" : "") + ">" + label + "</option>").join("") +
    '</select></label><label class="check"><input type="checkbox" id="close-tray"' + (preferences.closeToTray ? " checked" : "") +
    '>点关闭时留在 Windows 系统托盘</label>' + buttons("save-settings", "保存"), { mode: "settings" });
}

async function act(button) {
  const action = button.dataset.action;
  const project = byProject.get(button.dataset.id);
  switch (action) {
    case "search": search(); break;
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
    case "project-prefs": projectPreferences(project || currentProject()); break;
    case "save-project": {
      const target = activeModal.project;
      const connections = Object.fromEntries([...modal.querySelectorAll("select[data-default]")].map((el) => [el.dataset.default, el.value]));
      preferences = await api.projectPreferences({ cwd: target.cwd, agent: get("default-agent").value,
        connections, pinned: get("pin-project").checked });
      dialog.close(); refreshSoon(); break;
    }
    case "connection": showConnection(); break;
    case "apply-connection": {
      const entry = current();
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
      preferences = await api.removeConnection(activeModal.item.id); manageConnections(); break;
    case "from-cc-switch": await fromCcSwitch(); break;
    case "import": {
      const { id, agent } = activeModal.entries[Number(button.dataset.index)];
      preferences = await api.importConnection({ id, agent });
      notify("连接已导入工作台。"); manageConnections(); break;
    }
    case "settings": settings(); break;
    case "save-settings":
      preferences = await api.settings({ appearance: get("theme").value, closeToTray: get("close-tray").checked });
      dialog.close(); break;
    case "sources": sources(); break;
    case "refresh":
      applySnapshot(await api.refresh()); if (activeModal?.mode === "sources") sources(); break;
    case "reveal-folder": if (current()?.cwd) await api.folder(current().cwd); break;
    case "terminal": {
      const entry = current();
      if (entry) await api.terminal({ key: entry.draft ? "" : entry.key, cwd: entry.cwd, agent: entry.agent });
      break;
    }
    case "older": await getHistory(view.active, { older: true }); break;
    case "retry-history": await getHistory(view.active, { replace: true }); break;
    case "send": await submit(); break;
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
  const button = event.target.closest("button[data-action]");
  if (button) void act(button).catch((error) => notify(error.message));
  if (event.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  }
});
tree.addEventListener("contextmenu", (event) => {
  const id = event.target.closest("[data-project]")?.dataset.project;
  if (id) { event.preventDefault(); projectPreferences(byProject.get(id)); }
});
dialog.addEventListener("close", () => { activeModal = null; });
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.id === "engine-filter") { view.agent = target.value; drawTree(); saveView(); }
  if (target.id === "edit-agent") get("auth-field").hidden = target.value !== "claude";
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
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); search(); return; }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
    event.preventDefault(); currentProject() ? projectLaunch(currentProject()) : search(); return;
  }
  if (event.target === message && event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!onGoing(activeJob())) void submit().catch((error) => notify(error.message));
  }
  if (event.target.id === "search-input" && event.key === "Enter") modal.querySelector(".result")?.click();
  if (activeModal?.mode === "search" && ["ArrowDown", "ArrowUp"].includes(event.key)) {
    const choices = [...modal.querySelectorAll(".result")];
    const position = choices.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? Math.min(position + 1, choices.length - 1) : position - 1;
    if (choices.length) { event.preventDefault(); (choices[next] || get("search-input")).focus(); }
  }
});

if (api) {
  api.onEvent(({ kind, payload }) => {
    if (kind === "run") received(payload);
    else if (kind === "catalog") refreshSoon();
    else if (kind === "preferences") { preferences = payload; refreshSoon(); }
    else if (kind === "error") notify(payload);
  });
  void api.list().then(applySnapshot).catch((error) => notify(error.message));
} else {
  notify("请通过桌面应用打开会话工作台。");
}
