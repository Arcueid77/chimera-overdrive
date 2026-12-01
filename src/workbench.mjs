import { randomUUID } from "node:crypto";
import path from "node:path";
import { spawn } from "node:child_process";
import { SessionCatalog, groupProjects, readAntigravityIndex, readHistory } from "./history.mjs";
import { acpAgents, listAcp, readAcp, runAcp } from "./adapters/acp.mjs";
import { runClaude } from "./adapters/claude.mjs";
import { runCodex } from "./adapters/codex.mjs";
import { agents, claudeRetentionDays, directory, executable, isDirectory, previewText, projectId, safeError } from "./system.mjs";

const running = new Set(["starting", "running", "waiting"]);
const executors = { claude: runClaude, codex: runCodex };
const resumeArgs = {
  claude: ["--resume"], codex: ["resume"], opencode: ["--session"], agy: ["--conversation"],
  gemini: ["--resume"], kimi: ["--session"],
};

export class Workbench {
  #scan;
  #remoteScans = new Map();
  #agentStatus = {};
  #jobs = new Map();
  #subscriptions = [];

  constructor(preferences, publish) {
    this.preferences = preferences;
    this.publish = publish;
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
    return {
      projects: groupProjects(sessions, preferences.directories),
      agents: info, preferences,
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

  async history(key, before) {
    const entry = this.catalog.get(key);
    if (!entry) throw new Error("已找不到这个本机会话。");
    if (entry.historyDb) {
      const indexed = readAntigravityIndex(entry, before);
      if (indexed) return indexed;
    }
    return acpAgents.includes(entry.agent) ? readAcp(entry, before) : readHistory(entry, before);
  }

  #publicJob(job) {
    return {
      id: job.id, request: job.request, key: job.key, agent: job.agent,
      cwd: job.cwd, prompt: job.prompt, started: job.started,
      state: job.state, text: job.text, error: job.error, connection: job.connection,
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

  send(input) {
    const entry = input.key ? this.catalog.get(input.key) : null;
    if (input.key && !entry) throw new Error("找不到原会话。请刷新后再试。");
    const agent = entry?.agent || input.agent;
    if (!Object.hasOwn(agents, agent) || !executable(agent)) throw new Error("所选 Agent 的 CLI 尚未安装或无法定位。");
    const cwd = this.knownProject(entry?.cwd || input.cwd);
    if (!isDirectory(cwd)) throw new Error("本机找不到此工作目录。请确认原目录可访问。");
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!prompt || prompt.length > 60000) throw new Error("请输入一条长度合适的消息。");
    if (entry && [...this.#jobs.values()].some((job) => job.key === entry.key && running.has(job.state))) {
      throw new Error("这条会话仍在运行。请等待本轮完成。");
    }
    const connection = this.preferences.resolveConnection(agent,
      input.connection || (entry ? this.preferences.binding(entry) : this.preferences.project(cwd).connections[agent]));
    const runtime = this.preferences.runtime(agent, connection);
    const job = {
      id: randomUUID(), request: typeof input.request === "string" ? input.request.slice(0, 160) : "",
      key: entry?.key || "", agent, cwd, connection, prompt, started: Date.now(),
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
      agent: job.agent, cwd: job.cwd, entry, prompt: job.prompt, runtime, signal,
      bind: async (scope, nativeId, detail = {}) => {
        if (typeof nativeId !== "string" || !nativeId) throw new Error("Agent 返回了无效的会话 ID。");
        const record = this.catalog.remember(job.agent, scope, nativeId, job.cwd, {
          title: previewText(job.prompt, 90), ...detail,
        });
        job.key = record.key;
        await this.preferences.bind(record, job.connection);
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
      if (entry) await this.preferences.bind(entry, job.connection);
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

  openTerminal(input) {
    if (process.platform !== "win32") throw new Error("终端入口当前面向 Windows。");
    const entry = input.key ? this.catalog.get(input.key) : null;
    if (input.key && !entry) throw new Error("原会话已不可用。");
    const agent = entry?.agent || input.agent;
    const cli = executable(agent);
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
    const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(ps, ["-NoLogo", "-NoExit", "-EncodedCommand", encoded], {
      detached: true, stdio: "ignore", windowsHide: false, shell: false, cwd,
    });
    child.on("error", () => this.publish("error", "打开终端失败。"));
    child.unref();
  }
}
