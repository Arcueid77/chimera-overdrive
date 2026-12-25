import { connectRecall, snapshotId } from "./recall.mjs";
import { registerCustom, agentTools } from "./extensions.mjs";
import { Dispatch } from "./dispatch.mjs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionCatalog, groupProjects, readAntigravityIndex, readHistory, visitCompressedHistory } from "./history.mjs";
import { acpAgents, listAcp, readAcp, runAcp } from "./adapters/acp.mjs";
import { runClaude } from "./adapters/claude.mjs";
import { runCodex } from "./adapters/codex.mjs";
import { enqueueCodex, queueExecutable } from "./codex-queue.mjs";
import { collectHandoff, displayHandoffPrompt, forkRanges, forkSelection, planHandoff } from "./handoff.mjs";
import { forkMessageIdentity, matchMessage, messageIdentity } from "./message-search.mjs";
import { MessageIndex } from "./message-index.mjs";
import { captureWorktree, collectTurnChanges, makeDetachedWorktree, TurnChanges } from "./turn-changes.mjs";
import { attachmentRefs, displayAttachments, promptWithAttachments, verifyAttachments } from "./content.mjs";
import { contextLimits, modelReport, modelSelection } from "./model-options.mjs";
import { targetContext } from "./target-context.mjs";
import { localConnection, localProviderName } from "./preferences.mjs";
import {
  agents, agyDesktopDataDir, claudeRetentionDays, desktopCodexExecutable, directory, directoryKey, executable, isDirectory, isExecutionMode,
  maxPromptLength, previewText, projectId, runCli, safeError, windowsPowerShell,
} from "./system.mjs";

const running = new Set(["starting", "running", "waiting"]);
const executors = { claude: runClaude, codex: runCodex };
const resumeArgs = {
  claude: ["--resume"], codex: ["resume"], opencode: ["--session"], agy: ["--conversation"],
  gemini: ["--resume"], kimi: ["--session"], minimax: ["--session"], copilot: ["--resume"],
};

function resumeIssue(message) {
  if (/active writer|already (?:in use|locked)|占用/.test(message.toLowerCase())) return "busy";
  if (/auth(?:entication)? required|unauthenticated|not logged in|sign in|登录|401\b/i.test(message)) return "login";
  if (/trajectory not found|no rollout found|记录不可用/i.test(message)) return "unavailable";
  if (/paginated_threads|分页历史|版本.*不支持|unsupported protocol/i.test(message)) return "version";
  return "";
}

function temporaryDirectory(cwd) {
  const relative = cwd && path.relative(directoryKey(tmpdir()), directoryKey(cwd));
  return !!cwd && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function displayMessage(row, fork) {
  if (row.role !== "user") return row;
  return { ...row, ...displayAttachments(fork ? displayHandoffPrompt(row.text) : row.text) };
}

export class Workbench {
  #scan;
  #remoteScans = new Map();
  #agentStatus = {};
  #jobs = new Map();
  #subscriptions = [];
  #messageSearch;
  #forkPreview;
  #forkHistory;
  #targetProbe;
  #checkingRuns;
  #queuing = new Set();

  constructor(preferences, publish, version = "") {
    this.preferences = preferences;
    this.messageIndex = new MessageIndex(path.join(path.dirname(preferences.location), "message-index.sqlite"));
    this.turnChanges = new TurnChanges(path.join(path.dirname(preferences.location), "turn-changes.sqlite"));
    this.publish = publish;
    this.dispatch = new Dispatch(path.join(path.dirname(preferences.location), "studio.sqlite"), (data) => this.send(data),
      () => this.publish("queue", this.dispatch.list()));
    for(const c of this.dispatch.get("acp")) registerCustom(c);
    this.version = version;
    const discoveryHome = process.env.AGENT_WORKBENCH_DISCOVERY_HOME;
    this.catalog = new SessionCatalog(discoveryHome ? { userHome: discoveryHome, inheritShell: false } : undefined);
    for (const item of Object.values(preferences.snapshot().sessions)) {
      if (item && Object.hasOwn(agents, item.agent) && item.nativeId && item.scope && item.cwd) {
        this.catalog.remember(item.agent, item.scope, item.nativeId, item.cwd, { title: item.title, updated: item.updated });
      }
    }
  }

  startDiscovery() {
    void this.refresh();
    const disk = setInterval(() => { void this.refreshDisk(); }, 12000);
    const acp = setInterval(() => { for (const agent of acpAgents) void this.refreshAgent(agent); }, 65000);
    this.#subscriptions.push(disk, acp);
  }

  stopDiscovery() {
    for (const timer of this.#subscriptions) clearInterval(timer);
    this.#subscriptions.length = 0;
    this.cancelSearch();
    this.#forkPreview?.abort();
    this.messageIndex.close();
    this.dispatch.close();
    this.turnChanges.close();
  }

  async refresh() {
    const local = this.refreshDisk();
    for (const agent of acpAgents) void this.refreshAgent(agent, true);
    await local;
    return this.snapshot();
  }

  refreshDisk() {
    if (this.#scan) return this.#scan;
    this.#scan = this.catalog.scan().then(() => {
      this.publish("catalog", null);
      void this.checkPending().catch((error) => this.publish("error", safeError(error)));
    })
      .catch(() => {}).finally(() => { this.#scan = null; });
    return this.#scan;
  }

  refreshAgent(agent, forced = false) {
    if (process.env.CHIMERA_TEST_OFFLINE==="1" || !executable(agent) || this.#remoteScans.has(agent)) return;
    const earlier = this.#agentStatus[agent];
    if (!forced && earlier?.state === "error" && Date.now() - earlier.checked < 180000) return;
    this.#agentStatus[agent] = { state: "loading" };
    this.publish("catalog", null);
    const next = listAcp(agent).then((items) => {
      this.catalog.replaceRemote(agent, items);
      this.#agentStatus[agent] = { state: "ready", count: items.length, checked: Date.now() };
    }).catch((error) => {
      this.#agentStatus[agent] = { state: "error", detail: safeError(error), checked: Date.now() };
    }).finally(() => {
      this.#remoteScans.delete(agent);
      this.publish("catalog", null);
    });
    this.#remoteScans.set(agent, next);
    return next;
  }

  snapshot() {
    const preferences = this.preferences.snapshot();
    const sessions = this.catalog.list();
    const counts = {};
    for (const session of sessions) counts[session.agent] = (counts[session.agent] || 0) + 1;
    const info = Object.entries(agents).map(([id, agent]) => ({
      id, ...agent,
      installed: !!executable(id),
      ...(this.#agentStatus[id] || { state: acpAgents.includes(id) ? "idle" : "ready" }),
      count: counts[id] || 0,
    }));
    const available = new Map(info.map((item) => [item.id, item]));
    const directories = new Map();
    const views = sessions.map((session) => {
      const local = preferences.sessionViews[session.key];
      const agent = available.get(session.agent);
      if (!directories.has(session.cwd)) directories.set(session.cwd, isDirectory(session.cwd));
      const failure = preferences.failures[session.key];
      let readiness = { state: "ready", label: "可尝试续聊" };
      if (!agent?.installed || !directories.get(session.cwd)) {
        readiness = { state: "preview", label: "历史预览", detail: !agent?.installed ? "本机未定位到此 CLI。" : "原工作目录当前不可访问。" };
      } else {
        const issue = failure?.resumeIssue || (agent.state === "error" ? resumeIssue(agent.detail || "") : "");
        if (issue) readiness = {
          state: issue, label: { busy: "上次被占用", login: "需要登录", unavailable: "上次恢复失败", version: "CLI 版本不兼容" }[issue],
          detail: failure?.error || agent.detail || "",
        };
      }
      return { ...session, title: local?.title || session.title, archived: local?.archived ?? session.archived, pinned: !!local?.pinned, readiness };
    });
    const manual = new Set(preferences.directories.map(directoryKey));
    return {
      projects: groupProjects(views, preferences.directories).map((project) => ({ ...project,
        manual: manual.has(directoryKey(project.cwd)), temporary: temporaryDirectory(project.cwd),
      })),
      agents: info, preferences, followups: this.dispatch.list(), forkRanges, version: this.version,
      runs: Array.from(this.#jobs.values(), (job) => this.#publicJob(job)),
    };
  }

  knownProject(cwd) {
    const name = directory(cwd);
    if (!name) throw new Error("此会话没有可用的本机工作目录。");
    const id = projectId(name);
    if (!this.catalog.list().some((entry) => entry.project === id)
      && !this.preferences.folders.some((folder) => projectId(folder) === id)) {
      throw new Error("这个目录已不在工作台中。");
    }
    return name;
  }

  async history(key, before, { includeHandoff = false, signal } = {}) {
    const entry = this.catalog.get(key);
    if (!entry) throw new Error("已找不到这个本机会话。");
    const indexed = entry.historyDb ? readAntigravityIndex(entry, before) : null;
    const page = indexed ?? await (acpAgents.includes(entry.agent) ? readAcp(entry, before, { signal }) : readHistory(entry, before));
    if (includeHandoff) return page;
    const fork = this.preferences.forkInfo(entry);
    return { ...page, messages: page.messages.map((row) => {
      const displayed = displayMessage(row, fork);
      return { ...displayed, fingerprint: messageIdentity(displayed), forkFingerprint: forkMessageIdentity(displayed) };
    }) };
  }

  async #readFork(fork, signal) {
    const source = this.catalog.get(fork.sourceKey);
    if (!source) throw new Error("找不到可读取的源会话历史。");
    const key = JSON.stringify([source.key, source.updated, fork.range, fork.anchor]);
    if (this.#forkHistory?.key === key) return this.#forkHistory.messages;
    const readPage = async (before) => {
      if (before != null || (!source.historyDb && !acpAgents.includes(source.agent) && !source.file?.endsWith(".zst"))) {
        return this.history(source.key, before, { includeHandoff: true, signal });
      }
      const messages = [];
      const visit = (row) => { signal?.throwIfAborted(); messages.push(row); };
      if (source.historyDb && readAntigravityIndex(source, null, visit)) return { messages, before: null };
      if (acpAgents.includes(source.agent)) {
        const page = await readAcp(source, null, { signal, visit });
        return { messages, before: null, missing: page.missing };
      }
      if (await visitCompressedHistory(source, visit, signal)) return { messages, before: null };
      return this.history(source.key, before, { includeHandoff: true, signal });
    };
    const messages = await collectHandoff(async before=>{
      const page=await readPage(before);
      return {...page,messages:page.messages.map(row=>displayMessage(row,this.preferences.forkInfo(source)))};
    }, fork, signal, row=>forkMessageIdentity(row));
    this.#forkHistory = { key, messages };
    return messages;
  }

  async #targetContext(agent, cwd, connection, runtime, selection, fork, signal, scope) {
    const model = selection.model || runtime.model || "";
    const key = JSON.stringify([agent, cwd, connection, model, fork.window, scope]);
    if (this.#targetProbe?.key === key && Date.now() - this.#targetProbe.checked < 30000) return this.#targetProbe.capability;
    const capability = await targetContext({ agent, cwd, model, runtime, window: fork.window, signal, scope, root: this.catalog.home,
      observed: this.preferences.recentModel(agent, connection, cwd, model, scope) });
    this.#targetProbe = { key, capability, checked: Date.now() };
    return capability;
  }

  async previewFork(input) {
    const fork = forkSelection(input.fork);
    const source = fork && this.catalog.get(fork.sourceKey);
    if (!source?.cwd || !Object.hasOwn(agents, input.agent)) {
      throw new Error("请选择源会话和目标 CLI。");
    }
    const original = source.agent === input.agent ? source : null;
    const connection = this.preferences.resolveConnection(input.agent, input.connection || (original && this.preferences.binding(original)));
    const runtime = this.preferences.runtime(input.agent, connection);
    this.#forkPreview?.abort();
    const controller = new AbortController();
    this.#forkPreview = controller;
    const target = { ...fork, sourceAgent: source.agent, sourceTitle: source.title };
    const attachments = attachmentRefs(input.attachments);
    const prompt = typeof input.prompt === "string" ? input.prompt.slice(0, maxPromptLength) : "";
    const [messages, capacity] = await Promise.all([this.#readFork(target, controller.signal),
      this.#targetContext(input.agent, source.cwd, connection, runtime,
        modelSelection(input.modelSelection ?? (original && this.preferences.modelSelection(original))), target, controller.signal, original?.scope)]);
    const plan = planHandoff(messages, target, promptWithAttachments(prompt, attachments), capacity,
      attachments.filter((item) => item.mimeType?.startsWith("image/")).length);
    if (input.summaryOnly) { const { text, ...summary } = plan; return summary; }
    return { ...plan, freeze:snapshotId(messages), choices: messages.map((row) => ({ key: row.fingerprint, role: row.role, excerpt: previewText(row.text, 130) })) };
  }

  cancelSearch(request) {
    if (!request || this.#messageSearch?.request === request) this.#messageSearch?.controller.abort();
  }

  async searchMessages(input) {
    const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    if (!query || query.length > 200) throw new Error("请输入 1 至 200 个字符进行正文搜索。");
    const request = typeof input.request === "string" ? input.request.slice(0, 160) : "";
    this.cancelSearch();
    const controller = new AbortController();
    this.#messageSearch = { request, controller };
    const signal = controller.signal;
    const sessions = this.catalog.list().filter((entry) => (!input.key || input.key === entry.key)
      && (!input.project || input.project === entry.project) && (!input.agent || input.agent === entry.agent));
    const from = input.from && /^\d{4}-\d{2}-\d{2}$/.test(input.from) ? Date.parse(input.from + "T00:00:00") : 0;
    const until = input.until && /^\d{4}-\d{2}-\d{2}$/.test(input.until) ? new Date(input.until + "T00:00:00") : null;
    const to = until ? until.setDate(until.getDate() + 1) : 0;
    if (from && to && from >= to) throw new Error("开始日期须早于或等于结束日期。");
    const sessionViews = this.preferences.snapshot().sessionViews;
    const limit = 50;
    const fresh = [];
    const changed = [];
    let skipped = 0;
    try {
      for (const item of sessions) {
        const entry = this.catalog.get(item.key);
        if (!entry) continue;
        if (this.messageIndex.fresh(entry)) fresh.push(entry.key);
        else changed.push(entry);
      }
      let hits = this.messageIndex.find(fresh, query, from, to, limit + 1);
      for (const entry of changed) {
        if (hits.length > limit) break;
        signal.throwIfAborted();
        try {
          const messages = await this.#collectHistory(entry, signal);
          if (!messages) { skipped++; continue; }
          this.messageIndex.replace(entry, messages);
          const added = this.messageIndex.find([entry.key], query, from, to, limit + 1);
          hits = hits.concat(added).sort((a, b) => b.recorded - a.recorded).slice(0, limit + 1);
        } catch (error) {
          if (signal.aborted) throw error;
          skipped++;
        }
      }
      const results = hits.slice(0, limit).flatMap((hit) => {
        const entry = this.catalog.get(hit.session);
        if (!entry) return [];
        return [{ ...matchMessage({ text: hit.body, role: hit.role, time: hit.recorded }, query), fingerprint: hit.fingerprint,
          key: entry.key, title: sessionViews[entry.key]?.title || entry.title, agent: entry.agent,
          before: hit.cursor, index: hit.position, ordinal: hit.ordinal }];
      });
      return { results, skipped, limited: hits.length > limit };
    } finally {
      if (this.#messageSearch?.controller === controller) this.#messageSearch = null;
    }
  }

  async #collectHistory(entry, signal) {
    const fork = this.preferences.forkInfo(entry);
    const collected = [];
    const push = (raw, location) => {
      const row = displayMessage(raw, fork);
      collected.push({ row: { ...row, fingerprint: messageIdentity(row) }, ...location });
    };
    const visit = (row, ordinal) => push(row, { ordinal, before: ordinal + 30 });
    if (entry.historyDb && readAntigravityIndex(entry, null, visit)) return collected;
    if (acpAgents.includes(entry.agent)) {
      const page = await readAcp(entry, null, { signal, visit });
      return page.missing ? null : collected;
    }
    if (await visitCompressedHistory(entry, visit, signal)) return collected;
    const pages = [];
    let before = null;
    do {
      signal?.throwIfAborted();
      const page = await readHistory(entry, before);
      if (page.missing) return null;
      pages.push({ before, messages: page.messages });
      if (page.before == null || (before != null && page.before >= before)) break;
      before = page.before;
    } while (true);
    for (const page of pages.reverse()) page.messages.forEach((row, index) => push(row, { before: page.before, index }));
    return collected;
  }

  async recall(key,query) {
    const entry=this.catalog.get(key);
    const fork=entry&&this.preferences.forkInfo(entry);
    if(!fork||fork.native)throw Error("请选择通过文字接力创建的会话。");
    const rows=await this.#readFork(fork);
    const dropped=new Set(fork.excluded);
    if(fork.freeze&&snapshotId(rows)!==fork.freeze)throw Error("来源已变化，请在源会话手动核对。");
    return rows.filter(r=>!dropped.has(r.fingerprint)&&r.text.toLowerCase().includes(String(query||"").toLowerCase()))
      .slice(-60).map(({role,text})=>({role,text:text.slice(0,12000)}));
  }

  async exportSession(key, format) {
    const entry = this.catalog.get(key);
    if (!entry) throw new Error("找不到要导出的会话。");
    const messages = await this.#collectHistory(entry);
    if (!messages) throw new Error("这条会话的原生历史当前不可读取。");
    const title = this.preferences.snapshot().sessionViews[entry.key]?.title || entry.title;
    const rows = messages.map(({ row: { fingerprint, ...row } }) => row);
    if (format === "json") return JSON.stringify({ title, agent: agents[entry.agent]?.name || entry.agent, messages: rows }, null, 2) + "\n";
    return "# " + title.replace(/\s+/g, " ") + "\n\n" + rows.map((row) => {
      const heading = row.role === "user" ? "用户" : agents[entry.agent].name;
      const tools = (row.tools || []).map((tool) => "- " + tool.title + (tool.text ? "\n\n" + tool.text : "")).join("\n\n");
      return "## " + heading + "\n\n" + (row.text || "") + (tools ? "\n\n" + tools : "");
    }).join("\n\n") + "\n";
  }

  async historyMatch(input) {
    const page = await this.history(input.key, input.before);
    const matches = (row) => row && messageIdentity(row) === input.fingerprint;
    const expected = input.ordinal ? input.ordinal - (page.before || 0) - 1 : input.index;
    const index = matches(page.messages[expected]) ? expected : page.messages.findLastIndex(matches);
    if (index < 0) throw new Error("原消息位置已变化，请重新搜索。");
    return { ...page, index };
  }

  localProvider(input) {
    const entry = input.key ? this.catalog.get(input.key) : null;
    if (input.key && !entry) return "";
    const cwd = entry ? entry.cwd : this.knownProject(input.cwd);
    return localProviderName(entry?.agent || input.agent, { cwd, scope: entry?.scope, root: this.catalog.home });
  }

  #sessionRunning(key) {
    return [...this.#jobs.values()].some((job) => job.key === key && running.has(job.state));
  }

  async setSessionConnection(key, connection) {
    const entry = this.catalog.get(key);
    if (!entry) throw new Error("无法找回这条会话。");
    if (this.#sessionRunning(key)) throw new Error("请在本轮结束后切换供应商。");
    if (this.preferences.resolveConnection(entry.agent, connection) !== connection) throw new Error("所选供应商连接已不可用。");
    await this.preferences.bind(entry, connection);
  }

  async setSessionModel(key, selection) {
    const entry = this.catalog.get(key);
    if (!entry) throw new Error("无法找回这条会话。");
    if (this.#sessionRunning(key)) throw new Error("请在本轮结束后切换模型。");
    await this.preferences.bind(entry, this.preferences.binding(entry), undefined, undefined, selection);
  }

  async inspectSession(key) {
    const entry = this.catalog.get(key);
    if (!entry) throw new Error("找不到原会话。");
    const cli = executable(entry.agent);
    const cwd = isDirectory(entry.cwd);
    const version = cli && cwd ? await runCli(cli, ["--version"], { cwd: entry.cwd, timeout: 4500 })
      .then((result) => previewText(result.stdout || result.stderr, 180), () => "") : "";
    const stored = this.preferences.failures[entry.key];
    const readiness = this.snapshot().projects.flatMap((project) => project.sessions).find((session) => session.key === key)?.readiness;
    return { agent: agents[entry.agent]?.name || entry.agent, version, cwd, installed: !!cli, historyMode: entry.historyMode || "",
      found: !!entry.nativeId, readiness, error: stored?.error || "",
      queued: entry.agent === "codex" && cwd ? !!await queueExecutable(entry.cwd) : false };
  }

  changes(key) {
    if (!this.catalog.get(key)) throw new Error("找不到原会话。");
    return this.turnChanges.list(key);
  }

  changeDiff(input) {
    if (!this.catalog.get(input.key)) throw new Error("找不到原会话。");
    return this.turnChanges.diff(input.key, input.id, input.path);
  }

  restoreChange(input, trash) {
    const entry = this.catalog.get(input.key);
    if (!entry) throw new Error("找不到原会话。");
    if ([...this.#jobs.values()].some((job) => running.has(job.state) && directoryKey(job.cwd) === directoryKey(entry.cwd))) {
      throw new Error("请等待当前工作目录的任务结束再恢复文件。");
    }
    return this.turnChanges.restore(input.key, input.id, input.path, trash);
  }

  async newWorktree(cwd, destination) {
    const folder = await makeDetachedWorktree(this.knownProject(cwd), destination);
    await this.preferences.addFolder(folder);
    this.publish("catalog", null);
    return folder;
  }

  async followup({ id, action, prompt }) {
    if (action === "edit") return this.dispatch.edit(id,prompt);
    if (action === "resume") return this.dispatch.resume(id);
    const job = this.#jobs.get(id);
    if (action === "queue") return this.dispatch.enqueue(job,prompt);
    this.dispatch.validate(prompt);
    if (action !== "steer" || !job?.steer || job.state !== "running") throw Error("本轮不支持即时插话。");
    await job.steer(prompt);
    (job.steered ||= []).push(prompt);
    this.#send(job,true);
  }

  async queue(input) {
    const entry = this.catalog.get(input.key);
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!entry || entry.agent !== "codex" || !isDirectory(entry.cwd)) throw new Error("请选择本机 Codex 原会话。");
    if (!prompt || prompt.length > maxPromptLength || attachmentRefs(input.attachments).length) {
      throw new Error("原会话队列只接收文字，请先移除附件或缩短内容。");
    }
    if (this.#sessionRunning(entry.key)) throw new Error("这条会话正在由工作台运行。");
    if (Object.values(this.preferences.pendingRuns).some((item) => item.key === entry.key && item.prompt === prompt
      && ["queueing", "queued", "received", "unverified"].includes(item.state))) throw new Error("同一条消息已有排队或待核对记录。");
    const run = { id: randomUUID(), key: entry.key, request: input.request, agent: entry.agent, cwd: entry.cwd,
      prompt, started: Date.now(), state: "queueing", transport: "queue", dispatched: false, tools: [], approvals: [] };
    this.#queuing.add(run.id);
    try {
      await this.preferences.saveRun(run);
      const cli = await queueExecutable(entry.cwd);
      if (!cli) throw new Error("本机 Codex CLI 和桌面版都没有可用的队列命令。");
      const latest = await this.history(entry.key, null).catch(() => null);
      run.previousUser = latest?.messages.findLast((row) => row.role === "user")?.fingerprint || "";
      run.dispatched = true;
      await this.preferences.saveRun(run);
      run.receipt = await enqueueCodex(cli, entry, prompt);
      run.state = "queued";
      await this.preferences.saveRun(run);
      await this.preferences.clearFailure(entry.key);
      this.publish("catalog", null);
      return run;
    } catch (error) {
      if (!run.dispatched) await this.preferences.clearRun(run.id);
      else {
        await this.preferences.saveRun({ ...run, state: "unverified", error: "未能确认队列是否接收，已保留待核对记录。" });
        this.publish("catalog", null);
      }
      if (run.dispatched) throw new Error("未能确认排队结果。请先从任务与审批核对原会话。");
      throw error;
    } finally { this.#queuing.delete(run.id); }
  }

  checkPending(id) {
    if (this.#checkingRuns) return this.#checkingRuns;
    this.#checkingRuns = this.#reconcileRuns(id).finally(() => { this.#checkingRuns = null; });
    return this.#checkingRuns;
  }

  async #reconcileRuns(id) {
    for (const record of Object.values(this.preferences.pendingRuns)) {
      if ((id && record.id !== id) || this.#jobs.has(record.id) || this.#queuing.has(record.id) || record.state === "recorded") continue;
      if (!record.dispatched) {
        await this.preferences.saveFailure(record.key || record.draftKey, { ...record, state: "failed", error: "上次在发送前中断。" });
        await this.preferences.clearRun(record.id);
        this.publish("catalog", null);
        continue;
      }
      const page = record.key ? await this.history(record.key, null).catch(() => null) : null;
      const rows = page?.messages || [];
      const match = rows.findLastIndex((row) => row.role === "user" && row.text?.trim() === record.prompt
        && (row.time >= record.started - 2000 || (!row.time && record.previousUser && row.fingerprint !== record.previousUser)));
      let state = record.state === "queued" ? "queued" : "unverified";
      if (match >= 0) {
        const later = rows.slice(match + 1);
        const nextUser = later.findIndex((row) => row.role === "user");
        const replies = nextUser < 0 ? later : later.slice(0, nextUser);
        state = replies.some((row) => row.role === "assistant" && row.text) ? "recorded" : "received";
      }
      if (state !== record.state && this.preferences.pendingRuns[record.id] === record) {
        await this.preferences.saveRun({ ...record, state, error: "" });
        this.publish("catalog", null);
        if (state === "recorded") this.publish("run", { ...record, state, text: "" });
      }
    }
    return this.snapshot();
  }

  #publicJob(job) {
    return {
      id: job.id, request: job.request, key: job.key, agent: job.agent,
      cwd: job.cwd, prompt: job.prompt, started: job.started,
      state: job.state, text: job.text, error: job.error, connection: job.connection, providerName: job.providerName,
      draftKey: job.draftKey, executionMode: job.executionMode, fork: job.fork, attachments: job.attachments,
      modelSelection: job.modelSelection, modelInfo: job.modelInfo,
      handoff: job.handoff, steer: !!job.steer, steered: job.steered, usage: job.usage,
      tools: [...job.tools.values()], approvals: [...job.approvals.values()].map((item) => item.card),
    };
  }

  #send(job, immediately = false) {
    if (immediately) {
      clearTimeout(job.timer);
      job.timer = null;
      this.publish("run", this.#publicJob(job));
    } else if (!job.timer) {
      job.timer = setTimeout(() => this.#send(job, true), 75);
    }
  }

  get runningCount() {
    let total = 0;
    for (const job of this.#jobs.values()) if (running.has(job.state)) total++;
    return total;
  }

  async retry(input) {
    const failure = Object.hasOwn(this.preferences.failures, input.key) ? this.preferences.failures[input.key] : null;
    if (!failure || failure.id !== input.id) throw new Error("这条失败记录已更新，请刷新后重试。");
    if (failure.dispatched) {
      if (!failure.key) throw new Error("上次发送结果未能确认。草稿已保留，可核对原 CLI 后发送。");
      const page = await this.history(failure.key, null);
      if (page.missing) throw new Error("暂时无法核对原生历史，草稿已保留。");
      const last = page.messages.findLast((row) => row.role === "user");
      const sameAttachments = JSON.stringify(attachmentRefs(last?.attachments)) === JSON.stringify(attachmentRefs(failure.attachments));
      if (last?.text?.trim() === failure.prompt && sameAttachments && (!last.time || last.time >= failure.started - 5000)) {
        throw new Error("这条消息已出现在原生历史。可以在此会话输入下一条消息。");
      }
    }
    if (this.preferences.failures[input.key]?.id !== failure.id) throw new Error("这条失败记录已更新。");
    return this.send({ ...failure, fork: failure.key ? undefined : failure.fork, request: input.request,
      modelSelection: input.modelSelection ?? failure.modelSelection, connection: input.connection ?? failure.connection,
      executionMode: input.executionMode ?? failure.executionMode });
  }

  send(input) {
    const entry = input.key ? this.catalog.get(input.key) : null;
    if (input.key && !entry) throw new Error("找不到原会话。请刷新后再试。");
    const agent = entry?.agent || input.agent;
    if (!Object.hasOwn(agents, agent) || !executable(agent)) throw new Error("所选 Agent 的 CLI 尚未安装或无法定位。");
    if (entry && input.fork != null) throw new Error("请选择一个新会话来接收分支上下文。");
    const requestedFork = input.fork ?? (entry && this.preferences.pendingFork(entry));
    const selection = forkSelection(requestedFork);
    if (requestedFork != null && !selection) throw new Error("请选择要带入的源会话和历史范围。");
    if (input.fork && selection.draftKey && (this.preferences.hasForkTarget(selection.draftKey)
      || [...this.#jobs.values()].some((job) => job.fork?.draftKey === selection.draftKey && running.has(job.state)))) {
      throw new Error("这份分支草稿已开始创建会话。请在目标会话继续。");
    }
    const source = selection ? this.catalog.get(selection.sourceKey) : null;
    if (selection && !source?.cwd) throw new Error("找不到带工作目录的源会话。");
    if (selection?.native && (source?.agent !== "codex" || agent !== "codex")) {
      throw new Error("完整的 Codex 原生分支需要以 Codex 会话为源和目标。");
    }
    if (selection?.checkout) {
      const record=this.dispatch.get("checkout:"+selection.checkout,null);
      if (!record || record.source!==source?.cwd || selection.native) throw Error("此工作目录不属于该分支。");
    }
    if (entry && source && projectId(entry.cwd) !== projectId(selection.checkout||source.cwd)) throw new Error("源会话的工作目录已变化。");
    const fork = source ? { ...selection, sourceAgent: source.agent, sourceTitle: source.title, pending: true } : null;
    const cwd = this.knownProject(entry?.cwd || selection?.checkout || source?.cwd || input.cwd);
    if (!isDirectory(cwd)) throw new Error("本机找不到此工作目录。请确认原目录可访问。");
    const attachments = attachmentRefs(input.attachments);
    const prompt = (typeof input.prompt === "string" ? input.prompt.trim() : "") || (attachments.length ? "请查看附加文件。" : "");
    if (!prompt || prompt.length > maxPromptLength) throw new Error("请输入一条长度合适的消息。");
    if (entry && this.#sessionRunning(entry.key)) {
      throw new Error("这条会话仍在运行。请等待本轮完成。");
    }
    const defaults = entry || (source?.agent === agent ? source : null);
    const connection = this.preferences.resolveConnection(agent,
      input.connection || (defaults ? this.preferences.binding(defaults) : this.preferences.project(cwd).connections?.[agent]));
    if (input.connection && input.connection !== connection) throw new Error("所选供应商连接已不可用。");
    const executionMode = input.executionMode ?? (defaults ? this.preferences.executionMode(defaults) : "");
    if (!isExecutionMode(agent, executionMode)) throw new Error("此 Agent 不支持所选执行模式。");
    const selectionModel = modelSelection(input.modelSelection ?? (defaults ? this.preferences.modelSelection(defaults) : undefined));
    const runtime = this.preferences.runtime(agent, connection);
    const draftKey = selection?.draftKey || (typeof input.draftKey === "string" && /^draft:[\w:-]{1,153}$/.test(input.draftKey) ? input.draftKey : "");
    if (draftKey && [...this.#jobs.values()].some((job) => job.draftKey === draftKey && running.has(job.state))) {
      throw new Error("这份草稿已有一轮正在运行。");
    }
    const job = {
      id: randomUUID(), request: typeof input.request === "string" ? input.request.slice(0, 160) : "",
      key: entry?.key || "", agent, cwd, connection, executionMode, prompt, fork, draftKey, attachments, started: Date.now(),
      modelSelection: selectionModel,
      providerName: runtime.providerName || "",
      state: "starting", controller: new AbortController(), text: "", tools: new Map(), approvals: new Map(),
    };
    this.#jobs.set(job.id, job);
    // Keep in-flight turns and the most recent completed turn of each open session.
    for (const [key, prior] of this.#jobs) {
      if (prior !== job && !running.has(prior.state) && (job.key && job.key === prior.key || this.#jobs.size > 60)) {
        this.#jobs.delete(key);
      }
    }
    this.#send(job, true);
    void this.#run(job, entry, runtime);
    return this.#publicJob(job);
  }

  async #run(job, entry, runtime) {
    const signal = job.controller.signal;
    const origin = job.fork?.sourceAgent === job.agent ? this.catalog.get(job.fork.sourceKey) : null;
    let baseline;
    const tools = agentTools(this.dispatch, job.cwd, job.agent);
    let releaseRecall;
    const context = {
      tools,
      agent: job.agent, cwd: job.cwd, entry, prompt: job.prompt, executionMode: job.executionMode, runtime, signal,
      modelSelection: job.modelSelection, forkOrigin: origin,
      dispatched: async () => { job.dispatched = true; await this.#persistRun(job); },
      steering: (handler) => {
        job.steer = handler;
        if (job.state === "starting") job.state = "running";
        this.#send(job, true);
      },
      usage: (data) => {
        job.usage ||= {};
        for (const [name,value] of Object.entries(data)) if (Number.isFinite(value) && value >= 0) job.usage[name] = value;
        this.#send(job);
      },
      reportModel: (value) => {
        const previous = value?.model && job.modelInfo?.model && value.model !== job.modelInfo.model
          ? { models: job.modelInfo.models, efforts: job.modelInfo.efforts } : job.modelInfo;
        const next = modelReport({ ...previous, ...value });
        if (next.model || next.window || next.effort || next.models.length || next.efforts.length) {
          job.modelInfo = next;
          this.#send(job);
        }
      },
      bind: async (scope, nativeId, detail = {}) => {
        if (typeof nativeId !== "string" || !nativeId) throw new Error("Agent 返回了无效的会话 ID。");
        if (origin && nativeId === origin.nativeId) throw new Error("Agent 返回了源会话 ID，未创建独立分支。");
        const record = this.catalog.remember(job.agent, scope, nativeId, job.cwd, {
          title: previewText(job.prompt, 90), ...detail,
        });
        job.key = record.key;
        this.dispatch.bind(job.id, job.key);
        await this.preferences.bind(record, job.connection, job.executionMode, job.fork || undefined, job.modelSelection);
        await this.#persistRun(job);
        this.publish("catalog", null);
        this.#send(job, true);
      },
      title: (title) => {
        const record = this.catalog.get(job.key);
        if (!record) return;
        this.catalog.remember(record.agent, record.scope, record.nativeId, record.cwd, {
          file: record.file, title: previewText(title) || record.title,
        });
        this.publish("catalog", null);
      },
      delta: (text) => {
        if (typeof text !== "string" || !text) return;
        job.text += text;
        if (job.text.length > 1_500_000) job.text = job.text.slice(-1_500_000);
        job.state = job.approvals.size ? "waiting" : "running";
        this.#send(job);
      },
      hasText: () => !!job.text,
      tool: (item) => {
        if (!item?.id) return;
        const previous = job.tools.get(item.id) || { title: "工具调用", text: "", status: "in_progress" };
        const patch = Object.fromEntries(Object.entries(item).filter(([, value]) => Boolean(value)));
        job.tools.set(item.id, { ...previous, ...patch, text: safeError(patch.text || previous.text || " ", runtime.secrets, 6000).trim() });
        if (job.tools.size > 180) job.tools.delete(job.tools.keys().next().value);
        this.#send(job);
      },
      ask: (details) => this.#ask(job, details, runtime.secrets),
    };
    try {
      if (job.key || job.draftKey) await this.#persistRun(job);
      context.attachments = await verifyAttachments(job.attachments);
      const message = promptWithAttachments(job.prompt, context.attachments);
      if (message.length > maxPromptLength) throw new Error("消息与附件路径超出发送长度，请缩短消息。");
      context.prompt = message;
      if (job.fork?.native) {
        if (!entry) context.forkSource = origin;
        if (!entry && !context.forkSource) throw new Error("找不到 Codex 源会话。");
      } else if (job.fork) {
        this.#forkHistory=null;
        const messages = await this.#readFork(job.fork, signal);
        if(job.fork.freeze && job.fork.freeze!==snapshotId(messages)) throw Error("来源历史已变动，请重新打开 Fork 预览并确认。");
        if(job.fork.recall)releaseRecall=await connectRecall(tools,messages,job.fork,path.dirname(this.preferences.location));
        context.preparePrompt = async (reported, imageCount) => {
          const actual = contextLimits(reported);
          const capacity = !job.fork.window && actual.window
            ? { ...actual, model: reported.model, source: "目标 CLI 本轮报告" }
            : await this.#targetContext(job.agent, job.cwd, job.connection, runtime,
              { model: reported?.model || job.modelSelection.model }, job.fork, signal, origin?.scope);
          const { text, losses, ...summary } = planHandoff(messages, job.fork, message, capacity, imageCount);
          job.handoff = summary;
          this.#send(job, true);
          return text;
        };
      }
      if (entry) await this.preferences.bind(entry, job.connection, job.executionMode, undefined, job.modelSelection);
      if (!signal.aborted && job.connection === localConnection) {
        job.providerName = await localProviderName(job.agent, { cwd: job.cwd, scope: entry?.scope, root: this.catalog.home }).catch(() => "");
        if (job.providerName && !signal.aborted) this.#send(job, true);
      }
      if (!signal.aborted) {
        baseline = await captureWorktree(job.cwd);
      }
      if (!signal.aborted) {
        if(job.agent==="codex" && tools.args.length) context.runtime={...runtime,args:[...(runtime.args||[]),...tools.args]};
        const execute = executors[job.agent] || runAcp;
        await execute(context);
      }
      job.state = signal.aborted ? "stopped" : "completed";
    } catch (error) {
      job.state = signal.aborted ? "stopped" : "failed";
      if (!signal.aborted) job.error = safeError(error, runtime.secrets);
    } finally {
      if(releaseRecall)await releaseRecall().catch(()=>{});
      job.steer = null;
      for (const entry of job.approvals.values()) entry.resolve(null);
      job.approvals.clear();
      if (baseline && job.key && job.dispatched) {
        try {
          const changes = await collectTurnChanges(baseline);
          if (changes?.files.length || changes?.skipped) this.turnChanges.save(job, changes);
        } catch { /* A Git snapshot can fail without affecting the native turn. */ }
      }
      if (job.key && job.modelInfo) await this.preferences.recordModel(job.key, job.modelInfo).catch((error) => this.publish("error", safeError(error)));
      if (job.fork && job.key && (job.state === "completed" || job.text || job.tools.size)) {
        await this.preferences.finishFork(job.key, job.handoff).catch((error) => this.publish("error", safeError(error)));
        this.publish("catalog", null);
      }
      if (job.state === "failed") {
        const failure = this.#publicJob(job);
        await this.preferences.saveFailure(job.key || job.draftKey, {
          ...failure, text: "", tools: [], approvals: [], dispatched: !!job.dispatched, resumeIssue: resumeIssue(job.error || ""),
        }).catch((error) => this.publish("error", safeError(error)));
        if (job.key && job.draftKey) await this.preferences.clearFailure(job.draftKey).catch(() => {});
      } else if (job.state === "completed") {
        await this.preferences.clearFailure(job.key, job.draftKey).catch((error) => this.publish("error", safeError(error)));
      }
      if (job.state === "failed" || job.state === "completed") this.publish("catalog", null);
      await this.preferences.clearRun(job.id).catch((error) => this.publish("error", safeError(error)));
      this.#send(job, true);
      try { this.dispatch.finish(job); } catch (error) { this.publish("error", safeError(error)); }
      if (job.key && job.state === "completed") {
        if (acpAgents.includes(job.agent)) void this.refreshAgent(job.agent, true);
        else void this.refreshDisk();
      }
    }
  }

  #persistRun(job) {
    return this.preferences.saveRun({ ...this.#publicJob(job), text: "", tools: [], approvals: [], dispatched: !!job.dispatched });
  }

  #ask(job, details, secrets) {
    if (job.controller.signal.aborted || !running.has(job.state)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = randomUUID();
      const choices = Array.isArray(details.choices) ? details.choices.filter((item) =>
        typeof item.id === "string" && typeof item.label === "string").slice(0, 15) : [];
      job.approvals.set(id, {
        resolve,
        card: { id, title: safeError(details.title || "Agent 需要确认", secrets),
          text: details.text ? safeError(details.text, secrets) : "", choices, freeText: !!details.freeText },
      });
      job.state = "waiting";
      this.#send(job, true);
    });
  }

  approve(id, approval, answer) {
    const job = this.#jobs.get(id);
    const pending = job?.approvals.get(approval);
    if (!pending) throw new Error("这条请求已经处理。");
    if (typeof answer !== "string" || (!pending.card.freeText && !pending.card.choices.some((item) => item.id === answer))) {
      throw new Error("请选择一个有效的答复。");
    }
    job.approvals.delete(approval);
    pending.resolve(answer.slice(0, 12000));
    job.state = job.approvals.size ? "waiting" : "running";
    this.#send(job, true);
  }

  stop(id) {
    const job = this.#jobs.get(id);
    if (!job || !running.has(job.state)) return;
    job.controller.abort();
    for (const pending of job.approvals.values()) pending.resolve(null);
    job.approvals.clear();
    this.#send(job, true);
  }

  stopAll() { for (const [id] of this.#jobs) this.stop(id); }

  async openTerminal(input) {

    const entry = input.key ? this.catalog.get(input.key) : null;
    if (input.key && !entry) throw new Error("原会话已不可用。");
    if (entry?.agyDataDir === agyDesktopDataDir) throw new Error("请在工作台或 Antigravity 桌面端继续这条会话。");
    const agent = entry?.agent || input.agent;
    const cli = (entry?.historyMode === "paginated" && await desktopCodexExecutable()) || executable(agent);
    if (!cli) throw new Error("未发现该 Agent 的 CLI。");
    const cwd = this.knownProject(entry?.cwd || input.cwd);
    if (!isDirectory(cwd)) throw new Error("原目录当前不可用。");
    if (!resumeArgs[agent]) throw Error("此 Agent 未提供 CLI 恢复命令。");
    if (process.platform !== "win32") {
      const args = [...cli.args, ...(entry ? [...resumeArgs[agent],entry.nativeId] : [])];
      if (process.platform === "darwin") {
        const quote = v => "'"+v.replaceAll("'","'\\''")+"'";
        const line="cd "+quote(cwd)+" && "+[cli.command,...args].map(quote).join(" ");
        await runCli({command:"osascript",args:[]},["-e","on run argv","-e",'tell application "Terminal" to do script (item 1 of argv)',"-e","end run",line],{cwd});
      } else {
        const child=spawn("x-terminal-emulator",["-e",cli.command,...args],{cwd,detached:true,stdio:"ignore",shell:false});
        child.on("error", error=>this.publish("error",safeError(error)));child.unref();
      }
      return;
    }
    const settings = agent === "claude" ? ["--settings", JSON.stringify({ cleanupPeriodDays: claudeRetentionDays })] : [];
    const argv = [...cli.args, ...settings, ...(entry ? [...resumeArgs[agent], entry.nativeId] : [])];
    const quote = (item) => "'" + String(item).replace(/'/g, "''") + "'";
    const lines = ["Set-Location -LiteralPath " + quote(cwd)];
    if (entry && (agent === "claude" || agent === "codex")) {
      lines.push("$env:" + (agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME") + " = " + quote(entry.scope));
    }
    lines.push("& " + [cli.command, ...argv].map(quote).join(" "));
    const encoded = Buffer.from(lines.join("\r\n"), "utf16le").toString("base64");
    const child = spawn(windowsPowerShell, ["-NoLogo", "-NoExit", "-EncodedCommand", encoded], {
      detached: true, stdio: "ignore", windowsHide: false, shell: false, cwd,
    });
    child.on("error", () => this.publish("error", "打开终端失败。"));
    child.unref();
  }
}
