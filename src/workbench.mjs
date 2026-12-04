import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionCatalog, groupProjects, readAntigravityIndex, readHistory, visitCompressedHistory } from "./history.mjs";
import { acpAgents, listAcp, readAcp, runAcp } from "./adapters/acp.mjs";
import { runClaude } from "./adapters/claude.mjs";
import { runCodex } from "./adapters/codex.mjs";
import { displayHandoffPrompt, forkRanges, forkSelection, handoffPrompt } from "./handoff.mjs";
import { matchMessage, messageIdentity, replayMatches } from "./message-search.mjs";
import { attachmentRefs, displayAttachments, promptWithAttachments, verifyAttachments } from "./content.mjs";
import { modelReport, modelSelection } from "./model-options.mjs";
import { localConnection, localProviderName } from "./preferences.mjs";
import {
  agents, agyDesktopDataDir, claudeRetentionDays, desktopCodexExecutable, directory, directoryKey, executable, isDirectory, isExecutionMode,
  maxPromptLength, previewText, projectId, safeError, windowsPowerShell,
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

  constructor(preferences, publish, version = "") {
    this.preferences = preferences;
    this.publish = publish;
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
  }

  async refresh() {
    const local = this.refreshDisk();
    for (const agent of acpAgents) void this.refreshAgent(agent, true);
    await local;
    return this.snapshot();
  }

  refreshDisk() {
    if (this.#scan) return this.#scan;
    this.#scan = this.catalog.scan().then(() => this.publish("catalog", null))
      .catch(() => {}).finally(() => { this.#scan = null; });
    return this.#scan;
  }

  refreshAgent(agent, forced = false) {
    if (!executable(agent) || this.#remoteScans.has(agent)) return;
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
          state: issue, label: { busy: "上次被占用", login: "需要登录", unavailable: "上次恢复失败" }[issue],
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
      agents: info, preferences, forkRanges, version: this.version,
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
    return { ...page, messages: page.messages.map((row) => displayMessage(row, fork)) };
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
    const sessions = this.catalog.list().filter((entry) => !input.key || input.key === entry.key);
    const sessionViews = this.preferences.snapshot().sessionViews;
    const limit = 50;
    const results = [];
    let skipped = 0;
    try {
      for (const item of sessions) {
        signal.throwIfAborted();
        const entry = this.catalog.get(item.key);
        try {
          const matches = await this.#findInSession(entry, query, limit - results.length, signal);
          if (!matches) { skipped++; continue; }
          const title = sessionViews[entry.key]?.title || entry.title;
          for (const match of matches) results.push({ ...match, key: entry.key, title, agent: entry.agent });
        } catch (error) {
          if (signal.aborted) throw error;
          skipped++;
        }
        if (results.length >= limit) break;
      }
      return { results, skipped, limited: results.length >= limit };
    } finally {
      if (this.#messageSearch?.controller === controller) this.#messageSearch = null;
    }
  }

  async #findInSession(entry, query, limit, signal) {
    const fork = this.preferences.forkInfo(entry);
    const display = (row) => displayMessage(row, fork);
    const matches = replayMatches(query, limit, display);
    if (entry.historyDb && readAntigravityIndex(entry, null, matches.visit)) return matches.results();
    if (acpAgents.includes(entry.agent)) {
      const page = await readAcp(entry, null, { signal, visit: matches.visit });
      return page.missing ? null : matches.results();
    }
    if (await visitCompressedHistory(entry, matches.visit, signal)) return matches.results();
    const results = [];
    let before = null;
    do {
      signal.throwIfAborted();
      const page = await readHistory(entry, before);
      if (page.missing) return null;
      for (let index = page.messages.length - 1; index >= 0; index--) {
        const match = matchMessage(display(page.messages[index]), query);
        if (match) results.push({ ...match, before, index });
        if (results.length >= limit) return results;
      }
      if (page.before == null || (before != null && page.before >= before)) break;
      before = page.before;
    } while (true);
    return results;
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

  #publicJob(job) {
    return {
      id: job.id, request: job.request, key: job.key, agent: job.agent,
      cwd: job.cwd, prompt: job.prompt, started: job.started,
      state: job.state, text: job.text, error: job.error, connection: job.connection, providerName: job.providerName,
      draftKey: job.draftKey, executionMode: job.executionMode, fork: job.fork, attachments: job.attachments,
      modelSelection: job.modelSelection, modelInfo: job.modelInfo,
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
    if (source?.agent === agent) throw new Error("请选择另一种 CLI 继续分支。");
    if (entry && source && projectId(entry.cwd) !== projectId(source.cwd)) throw new Error("源会话的工作目录已变化。");
    const fork = source ? { ...selection, sourceAgent: source.agent, sourceTitle: source.title, pending: true } : null;
    const cwd = this.knownProject(entry?.cwd || source?.cwd || input.cwd);
    if (!isDirectory(cwd)) throw new Error("本机找不到此工作目录。请确认原目录可访问。");
    const attachments = attachmentRefs(input.attachments);
    const prompt = (typeof input.prompt === "string" ? input.prompt.trim() : "") || (attachments.length ? "请查看附加文件。" : "");
    if (!prompt || prompt.length > maxPromptLength) throw new Error("请输入一条长度合适的消息。");
    if (entry && this.#sessionRunning(entry.key)) {
      throw new Error("这条会话仍在运行。请等待本轮完成。");
    }
    const connection = this.preferences.resolveConnection(agent,
      input.connection || (entry ? this.preferences.binding(entry) : this.preferences.project(cwd).connections?.[agent]));
    if (input.connection && input.connection !== connection) throw new Error("所选供应商连接已不可用。");
    const executionMode = input.executionMode ?? (entry ? this.preferences.executionMode(entry) : "");
    if (!isExecutionMode(agent, executionMode)) throw new Error("此 Agent 不支持所选执行模式。");
    const selectionModel = modelSelection(input.modelSelection ?? (entry ? this.preferences.modelSelection(entry) : undefined));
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
    const context = {
      agent: job.agent, cwd: job.cwd, entry, prompt: job.prompt, executionMode: job.executionMode, runtime, signal,
      modelSelection: job.modelSelection,
      dispatched: () => { job.dispatched = true; },
      reportModel: (value) => {
        const next = modelReport({ ...job.modelInfo, ...value });
        if (next.model || next.effort || next.models.length || next.efforts.length) {
          job.modelInfo = next;
          this.#send(job);
        }
      },
      bind: async (scope, nativeId, detail = {}) => {
        if (typeof nativeId !== "string" || !nativeId) throw new Error("Agent 返回了无效的会话 ID。");
        const record = this.catalog.remember(job.agent, scope, nativeId, job.cwd, {
          title: previewText(job.prompt, 90), ...detail,
        });
        job.key = record.key;
        await this.preferences.bind(record, job.connection, job.executionMode, job.fork || undefined, job.modelSelection);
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
        job.tools.set(item.id, { ...previous, ...patch, text: safeError(patch.text || previous.text || " ", runtime.secrets).trim() });
        if (job.tools.size > 180) job.tools.delete(job.tools.keys().next().value);
        this.#send(job);
      },
      ask: (details) => this.#ask(job, details, runtime.secrets),
    };
    try {
      context.attachments = await verifyAttachments(job.attachments);
      const message = promptWithAttachments(job.prompt, context.attachments);
      if (message.length > maxPromptLength) throw new Error("消息与附件路径超出发送长度，请缩短消息。");
      context.prompt = message;
      if (job.fork) {
        context.prompt = await handoffPrompt((before) => this.history(job.fork.sourceKey, before, { includeHandoff: true, signal }),
          job.fork, message, signal);
      }
      if (entry) await this.preferences.bind(entry, job.connection, job.executionMode, undefined, job.modelSelection);
      if (!signal.aborted && job.connection === localConnection) {
        job.providerName = await localProviderName(job.agent, { cwd: job.cwd, scope: entry?.scope, root: this.catalog.home }).catch(() => "");
        if (job.providerName && !signal.aborted) this.#send(job, true);
      }
      if (!signal.aborted) {
        const execute = executors[job.agent] || runAcp;
        await execute(context);
      }
      job.state = signal.aborted ? "stopped" : "completed";
    } catch (error) {
      job.state = signal.aborted ? "stopped" : "failed";
      if (!signal.aborted) job.error = safeError(error, runtime.secrets);
    } finally {
      for (const entry of job.approvals.values()) entry.resolve(null);
      job.approvals.clear();
      if (job.key && job.modelInfo) await this.preferences.recordModel(job.key, job.modelInfo).catch((error) => this.publish("error", safeError(error)));
      if (job.fork && job.key && (job.state === "completed" || job.text || job.tools.size)) {
        await this.preferences.finishFork(job.key).catch((error) => this.publish("error", safeError(error)));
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
      this.#send(job, true);
      if (job.key && job.state === "completed") {
        if (acpAgents.includes(job.agent)) void this.refreshAgent(job.agent, true);
        else void this.refreshDisk();
      }
    }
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
    if (process.platform !== "win32") throw new Error("终端入口当前面向 Windows。");
    const entry = input.key ? this.catalog.get(input.key) : null;
    if (input.key && !entry) throw new Error("原会话已不可用。");
    if (entry?.agyDataDir === agyDesktopDataDir) throw new Error("请在工作台或 Antigravity 桌面端继续这条会话。");
    const agent = entry?.agent || input.agent;
    const cli = (entry?.historyMode === "paginated" && await desktopCodexExecutable()) || executable(agent);
    if (!cli) throw new Error("未发现该 Agent 的 CLI。");
    const cwd = this.knownProject(entry?.cwd || input.cwd);
    if (!isDirectory(cwd)) throw new Error("原目录当前不可用。");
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
