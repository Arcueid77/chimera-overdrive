import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseEnv } from "node:util";
import path from "node:path";
import { parse as parseToml } from "toml";
import { forkSelection } from "./handoff.mjs";
import { attachmentRefs } from "./content.mjs";
import { modelReport, modelSelection } from "./model-options.mjs";
import { agents, directory, directoryKey, home, isExecutionMode, maxPromptLength, projectId } from "./system.mjs";

export const localConnection = "local";
const initial = () => ({
  directories: [], projects: {}, sessions: {}, connections: [], sessionViews: {}, failures: {}, pendingRuns: {},
  closeToTray: true, notifications: true, appearance: "system",
  ui: { active: "", expanded: [], drafts: {}, forkDrafts: {}, attachments: {}, positions: {}, agent: "all" },
});
const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const string = (value, max = 300) => typeof value === "string" ? value.trim().slice(0, max) : "";
const supportedProfile = (agent) => ["claude", "codex", "gemini"].includes(agent);

function publicConnection(conn) {
  return {
    id: conn.id, agent: conn.agent, name: conn.name, endpoint: conn.endpoint || "",
    model: conn.model || "", authKind: conn.authKind || "",
    hasKey: !!conn.cipher, source: conn.source || "manual",
  };
}

export class Preferences {
  #pending = Promise.resolve();
  #state = initial();
  constructor(location, encryption) {
    this.location = location;
    this.encryption = encryption;
  }

  async load() {
    try {
      const raw = JSON.parse(await readFile(this.location, "utf8"));
      const base = initial();
      this.#state = {
        ...base, ...raw,
        directories: Array.isArray(raw.directories) ? raw.directories.filter(directory) : [],
        projects: object(raw.projects), sessions: object(raw.sessions), sessionViews: object(raw.sessionViews), failures: object(raw.failures),
        pendingRuns: object(raw.pendingRuns),
        connections: Array.isArray(raw.connections) ? raw.connections.filter((conn) => conn && supportedProfile(conn.agent)) : [],
        ui: { ...base.ui, ...object(raw.ui), drafts: object(raw.ui?.drafts), forkDrafts: object(raw.ui?.forkDrafts),
          attachments: object(raw.ui?.attachments) },
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("无法读取工作台设置。请检查设置文件是否可访问。");
    }
  }

  get folders() { return this.#state.directories; }
  get tray() { return this.#state.closeToTray; }
  get ui() { return this.#state.ui; }
  get failures() { return this.#state.failures; }
  get pendingRuns() { return this.#state.pendingRuns; }

  async saveRun(run) {
    this.#state.pendingRuns[run.id] = run;
    await this.save();
  }

  async clearRun(id) {
    if (!Object.hasOwn(this.#state.pendingRuns, id)) return;
    delete this.#state.pendingRuns[id];
    await this.save();
  }

  snapshot() {
    const { connections, ...rest } = this.#state;
    return { ...rest, connections: connections.map(publicConnection) };
  }

  save() {
    const content = JSON.stringify(this.#state, null, 2);
    const tmp = this.location + ".tmp";
    this.#pending = this.#pending.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.location), { recursive: true });
      await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, this.location);
    });
    return this.#pending;
  }

  async addFolder(value) {
    const cwd = directory(value);
    if (!cwd) throw new Error("请选择一个本地文件夹。");
    if (!this.#state.directories.some((folder) => directoryKey(folder) === directoryKey(cwd))) {
      this.#state.directories.push(cwd);
      await this.save();
    }
    return projectId(cwd);
  }

  async removeFolder(cwd) {
    const key = directoryKey(cwd);
    this.#state.directories = this.#state.directories.filter((folder) => directoryKey(folder) !== key);
    await this.save();
  }

  async hideProject(cwd, hidden) {
    this.#state.projects[projectId(cwd)] = { ...this.project(cwd), hidden: !!hidden };
    await this.save();
  }

  async sessionView(key, data) {
    const view = { ...this.#state.sessionViews[key] };
    if (typeof data.title === "string") view.title = string(data.title, 160);
    if (typeof data.archived === "boolean") view.archived = data.archived;
    if (typeof data.pinned === "boolean") view.pinned = data.pinned;
    this.#state.sessionViews[key] = view;
    await this.save();
  }

  async saveFailure(key, failure) {
    if (!key) return;
    delete this.#state.failures[key];
    this.#state.failures[key] = failure;
    const oldest = Object.keys(this.#state.failures).slice(0, -100);
    for (const old of oldest) delete this.#state.failures[old];
    await this.save();
  }

  async clearFailure(...keys) {
    const saved = keys.filter((key) => key && Object.hasOwn(this.#state.failures, key));
    if (!saved.length) return;
    for (const key of saved) delete this.#state.failures[key];
    await this.save();
  }

  project(cwd) {
    return this.#state.projects[projectId(cwd)] || { agent: "", connections: {} };
  }

  async updateProject(cwd, data) {
    const previous = this.project(cwd);
    const raw = object(data);
    const connections = { ...previous.connections };
    for (const [agent, id] of Object.entries(object(raw.connections))) {
      if (Object.hasOwn(agents, agent)) connections[agent] = this.resolveConnection(agent, id);
    }
    this.#state.projects[projectId(cwd)] = {
      ...previous,
      agent: raw.agent === "" || Object.hasOwn(agents, raw.agent) ? raw.agent : previous.agent,
      connections,
      pinned: typeof raw.pinned === "boolean" ? raw.pinned : !!previous.pinned,
    };
    if (!this.#state.directories.some((folder) => directoryKey(folder) === directoryKey(cwd))) {
      this.#state.directories.push(cwd);
    }
    await this.save();
  }

  resolveConnection(agent, id) {
    return this.#state.connections.some((conn) => conn.agent === agent && conn.id === id) ? id : localConnection;
  }

  binding(entry) {
    return this.resolveConnection(entry.agent, this.#state.sessions[entry.key]?.connection);
  }

  executionMode(entry) {
    const mode = this.#state.sessions[entry.key]?.executionMode;
    return isExecutionMode(entry.agent, mode) ? mode : "";
  }

  modelSelection(entry) { return modelSelection(this.#state.sessions[entry.key]?.modelSelection); }

  async recordModel(key, report) {
    const session = this.#state.sessions[key];
    if (!session) return;
    session.modelInfo = modelReport(report);
    await this.save();
  }

  recentModel(agent, connection, cwd, model, scope) {
    return Object.values(this.#state.sessions)
      .filter((item) => item?.agent === agent && item.connection === connection && directoryKey(item.cwd) === directoryKey(cwd)
        && item.modelInfo?.window && (!model || item.modelInfo.model === model) && (!scope || item.scope === scope))
      .sort((a, b) => b.updated - a.updated)[0]?.modelInfo;
  }

  forkInfo(entry) { return this.#state.sessions[entry.key]?.forkedFrom; }

  pendingFork(entry) {
    const fork = this.forkInfo(entry);
    return fork?.pending ? fork : null;
  }

  hasForkTarget(draftKey) {
    return Object.values(this.#state.sessions).some((session) => session?.forkedFrom?.draftKey === draftKey);
  }

  async bind(entry, connection, executionMode = this.executionMode(entry), forkedFrom = this.#state.sessions[entry.key]?.forkedFrom,
    selection = this.modelSelection(entry)) {
    if (!isExecutionMode(entry.agent, executionMode)) throw new Error("此 Agent 不支持所选执行模式。");
    this.#state.sessions[entry.key] = {
      connection: this.resolveConnection(entry.agent, connection),
      ...(executionMode ? { executionMode } : {}),
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(this.#state.sessions[entry.key]?.modelInfo ? { modelInfo: this.#state.sessions[entry.key].modelInfo } : {}),
      modelSelection: modelSelection(selection),
      agent: entry.agent, nativeId: entry.nativeId, scope: entry.scope, cwd: entry.cwd,
      title: entry.title, updated: Date.now(),
    };
    if (forkedFrom?.draftKey) {
      const ui = this.#state.ui;
      delete ui.forkDrafts[forkedFrom.draftKey];
      delete ui.drafts[forkedFrom.draftKey];
      delete ui.attachments[forkedFrom.draftKey];
      if (ui.active === forkedFrom.draftKey) ui.active = entry.key;
    }
    await this.save();
  }

  async finishFork(key, report) {
    const fork = this.#state.sessions[key]?.forkedFrom;
    if (!fork?.pending) return;
    fork.pending = false;
    if (report) fork.result = report;
    await this.save();
  }

  async updateUI(data) {
    const input = object(data);
    const ui = this.#state.ui;
    const boundForks = new Map();
    for (const [key, info] of Object.entries(this.#state.sessions)) {
      if (info?.forkedFrom?.draftKey) boundForks.set(info.forkedFrom.draftKey, key);
    }
    if (typeof input.active === "string") ui.active = boundForks.get(input.active) || input.active.slice(0, 160);
    if (Object.hasOwn(agents, input.agent) || input.agent === "all") ui.agent = input.agent;
    if (Array.isArray(input.expanded)) ui.expanded = input.expanded.filter((id) => typeof id === "string").slice(0, 2000);
    if (input.drafts) ui.drafts = Object.fromEntries(Object.entries(object(input.drafts)).slice(-100)
      .filter(([key, value]) => !boundForks.has(key) && key.length < 160 && typeof value === "string" && value.length > 0)
      .map(([key, value]) => [key, value.slice(0, maxPromptLength)]));
    if (input.forkDrafts) {
      ui.forkDrafts = {};
      for (const [key, value] of Object.entries(object(input.forkDrafts)).slice(-100)) {
        const cwd = directory(value?.cwd);
        const fork = forkSelection(value?.fork);
        if (boundForks.has(key) || !key.startsWith("draft:fork:") || key.length >= 160 || !cwd || !fork || !Object.hasOwn(agents, value.agent)) continue;
        ui.forkDrafts[key] = {
          key, project: projectId(cwd), cwd, agent: value.agent,
          connection: this.resolveConnection(value.agent, value.connection),
          executionMode: isExecutionMode(value.agent, value.executionMode) ? value.executionMode : "",
          modelSelection: modelSelection(value.modelSelection),
          title: string(value.title, 300) || "分支草稿", draft: true,
          fork: { ...fork, draftKey: key, sourceTitle: string(value.fork.sourceTitle, 300), sourceAgent: string(value.fork.sourceAgent, 40) },
        };
      }
    }
    if (input.positions) ui.positions = Object.fromEntries(Object.entries(object(input.positions)).slice(-150)
      .filter(([key, value]) => key.length < 160 && Number.isFinite(value) && value >= 0));
    if (input.attachments) ui.attachments = Object.fromEntries(Object.entries(object(input.attachments)).slice(-100)
      .filter(([key]) => key.length < 160 && !boundForks.has(key))
      .map(([key, items]) => [key, attachmentRefs(items)]).filter(([, items]) => items.length));
    if (typeof input.draftProject === "string") ui.draftProject = string(input.draftProject, 500);
    if (Object.hasOwn(agents, input.draftAgent)) ui.draftAgent = input.draftAgent;
    if (typeof input.draftConnection === "string") ui.draftConnection = string(input.draftConnection, 120);
    if (input.draftModelSelection) ui.draftModelSelection = modelSelection(input.draftModelSelection);
    if (typeof input.draftExecutionMode === "string") {
      ui.draftExecutionMode = isExecutionMode(ui.draftAgent, input.draftExecutionMode) ? input.draftExecutionMode : "";
    }
    for (const field of ["showHidden", "showArchived", "hideTemporary"]) {
      if (typeof input[field] === "boolean") ui[field] = input[field];
    }
    await this.save();
  }

  async settings(data) {
    if (typeof data.closeToTray === "boolean") this.#state.closeToTray = data.closeToTray;
    if (typeof data.notifications === "boolean") this.#state.notifications = data.notifications;
    if (["system", "light", "dark"].includes(data.appearance)) this.#state.appearance = data.appearance;
    await this.save();
  }

  runtime(agent, id) {
    const conn = this.#state.connections.find((item) => item.id === id && item.agent === agent);
    if (!conn) return { env: {}, secrets: [], args: [] };
    let key;
    try { key = this.encryption.decryptString(Buffer.from(conn.cipher, "base64")); }
    catch { throw new Error("此连接的密钥无法在当前系统账户解密。请重新保存连接。"); }
    const env = { ...conn.env };
    const remove = [];
    const args = [];
    let modelProvider;
    if (agent === "claude") {
      env.ANTHROPIC_BASE_URL = conn.endpoint;
      if (conn.model) env.ANTHROPIC_MODEL = conn.model;
      const credentials = conn.authKind === "apiKey" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
      env[credentials] = key;
      remove.push(conn.authKind === "apiKey" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS");
      for (const flag of Object.keys(claudeCloudProviders)) env[flag] = "0";
    } else if (agent === "codex") {
      env.AGENT_WORKBENCH_CODEX_API_KEY = key;
      modelProvider = "workbench_" + conn.id.replace(/[^a-z0-9]/gi, "");
      const add = (field, value) => args.push("-c", field + "=" + JSON.stringify(value));
      add("model_provider", modelProvider);
      add("model_providers." + modelProvider + ".name", conn.name);
      add("model_providers." + modelProvider + ".base_url", conn.endpoint);
      add("model_providers." + modelProvider + ".env_key", "AGENT_WORKBENCH_CODEX_API_KEY");
      add("model_providers." + modelProvider + ".wire_api", "responses");
      if (conn.model) add("model", conn.model);
    } else if (agent === "gemini") {
      env.GEMINI_API_KEY = key;
      if (conn.endpoint) env.GOOGLE_GEMINI_BASE_URL = conn.endpoint;
      if (conn.model) env.GEMINI_MODEL = conn.model;
    }
    return { env, remove, secrets: [key], args, model: conn.model, modelProvider, providerName: conn.name };
  }

  async saveConnection(input) {
    const agent = input.agent;
    if (!supportedProfile(agent)) throw new Error("当前可为 Claude Code、Codex 和 Gemini CLI 添加供应商。");
    const previous = this.#state.connections.find((item) => item.id === input.id);
    if (previous && previous.agent !== agent) throw new Error("已有连接的 Agent 不能更改。");
    const name = string(input.name, 90);
    const endpoint = string(input.endpoint, 3000);
    const model = string(input.model, 230);
    if (!name || (!endpoint && agent !== "gemini")) throw new Error("请输入连接名称和 Base URL。");
    let cipher = previous?.cipher;
    const secret = string(input.key, 20000);
    if (secret) {
      if (!this.encryption.isEncryptionAvailable() || (process.platform==="linux" && this.encryption.getSelectedStorageBackend?.()==="basic_text")) throw new Error("当前用户的系统密钥保护不可用。");
      cipher = this.encryption.encryptString(secret).toString("base64");
    }
    if (!cipher) throw new Error("请输入该连接的密钥。");
    const next = {
      id: previous?.id || randomUUID(), name, agent, endpoint, model, cipher,
      authKind: input.authKind === "apiKey" ? "apiKey" : "authToken",
      source: input.source || previous?.source || "manual",
      env: input.env || previous?.env || {},
    };
    if (previous) this.#state.connections.splice(this.#state.connections.indexOf(previous), 1, next);
    else this.#state.connections.push(next);
    await this.save();
    return publicConnection(next);
  }

  async removeConnection(id) {
    this.#state.connections = this.#state.connections.filter((item) => item.id !== id);
    await this.save();
  }
}

const claudeAliases = /^ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL(?:_NAME|_DESCRIPTION|_SUPPORTED_CAPABILITIES)?$/;
const claudeEnvNames = new Set(["CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING", "API_TIMEOUT_MS"]);

function ccProfile(row) {
  const settings = JSON.parse(row.settings_config);
  const agent = row.app_type;
  const profile = { agent, name: row.name, endpoint: "", model: "", key: "", authKind: "authToken" };
  if (agent === "claude") {
    const env = object(settings.env);
    const apiKey = typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY;
    profile.endpoint = env.ANTHROPIC_BASE_URL || "";
    profile.model = env.ANTHROPIC_MODEL || "";
    profile.key = apiKey || env.ANTHROPIC_AUTH_TOKEN || "";
    profile.authKind = apiKey ? "apiKey" : "authToken";
    profile.env = Object.fromEntries(Object.entries(env).filter(([name, value]) =>
      (claudeAliases.test(name) || claudeEnvNames.has(name)) && ["string", "number", "boolean"].includes(typeof value)
    ).map(([key, value]) => [key, String(value)]));
  } else if (agent === "codex") {
    const config = object(typeof settings.config === "string" ? parseToml(settings.config) : settings.config);
    const custom = object(config.model_providers?.[config.model_provider]);
    profile.endpoint = custom.base_url || config.openai_base_url || "";
    profile.model = config.model || "";
    profile.key = settings.auth?.OPENAI_API_KEY || (custom.env_key ? process.env[custom.env_key] : "") || "";
    if (custom.wire_api && custom.wire_api !== "responses") profile.reason = "该连接需要 CC Switch 的协议转换。";
  } else if (agent === "gemini") {
    const env = object(settings.env);
    profile.endpoint = env.GOOGLE_GEMINI_BASE_URL || "";
    profile.model = env.GEMINI_MODEL || "";
    profile.key = env.GEMINI_API_KEY || "";
  }
  if (!profile.reason && (!profile.key || (!profile.endpoint && agent !== "gemini"))) {
    profile.reason = "此项使用本机登录或本机路由，请选择本机 CLI 配置。";
  }
  return profile;
}

const ccSelect = "SELECT id, app_type, name, settings_config FROM providers";

function readCcSwitch(dir, query) {
  const file = path.join(dir, "cc-switch.db");
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=500");
    return query(db);
  } finally { db.close(); }
}

function ccRows(id) {
  return readCcSwitch(path.join(home, ".cc-switch"), (db) => {
    const base = ccSelect + " WHERE app_type IN ('claude','codex','gemini')";
    return id
      ? db.prepare(base + " AND id = ? AND app_type = ?").all(id.id, id.agent)
      : db.prepare(base + " ORDER BY app_type, name").all();
  }) || [];
}

export function ccSwitchEntries() {
  return ccRows().map((row) => {
    try {
      const { endpoint, model, reason } = ccProfile(row);
      return { id: row.id, agent: row.app_type, name: row.name, endpoint, model, reason };
    } catch {
      return { id: row.id, agent: row.app_type, name: row.name, reason: "暂时无法解析此连接。" };
    }
  });
}

export async function importCcSwitch(preferences, selection) {
  const row = ccRows({ id: string(selection.id, 300), agent: string(selection.agent, 25) })[0];
  if (!row) throw new Error("CC Switch 里的这项连接已不可用。");
  const profile = ccProfile(row);
  if (profile.reason) throw new Error(profile.reason);
  const source = "cc-switch:" + row.app_type + ":" + row.id;
  const existing = preferences.snapshot().connections.find((conn) => conn.source === source);
  return preferences.saveConnection({ ...profile, id: existing?.id, source });
}

async function providerConfig(file, parse = JSON.parse) {
  try { return object(parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""))); }
  catch (error) { return error.code === "ENOENT" ? {} : null; }
}

const ccCurrentSetting = { claude: "currentProviderClaude", codex: "currentProviderCodex", gemini: "currentProviderGemini" };
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const providerHosts = new Map([
  ["api.anthropic.com", "Anthropic"], ["api.openai.com", "OpenAI"], ["generativelanguage.googleapis.com", "Google Gemini"],
]);
const claudeCloudProviders = {
  CLAUDE_CODE_USE_BEDROCK: "AWS Bedrock",
  CLAUDE_CODE_USE_MANTLE: "AWS Bedrock Mantle",
  CLAUDE_CODE_USE_VERTEX: "Google Vertex AI",
  CLAUDE_CODE_USE_FOUNDRY: "Microsoft Foundry",
  CLAUDE_CODE_USE_ANTHROPIC_AWS: "Claude Platform on AWS",
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "Claude Models on Google Cloud",
};

async function ccSwitchProvider(agent, dir, endpoint, url) {
  const settings = await providerConfig(path.join(dir, "settings.json"));
  const selected = settings?.[ccCurrentSetting[agent]];
  try {
    return readCcSwitch(dir, (db) => {
      if (loopbackHosts.has(url.hostname)) {
        // A takeover routes at request time, and may fail over between providers.
        const proxy = db.prepare("SELECT listen_port, live_takeover_active FROM proxy_config WHERE app_type = ?").get(agent);
        if (proxy?.live_takeover_active && String(proxy.listen_port) === url.port) return "CC Switch 本地路由";
      }
      const row = (typeof selected === "string" && db.prepare(ccSelect + " WHERE app_type = ? AND id = ?").get(agent, selected)) ||
        db.prepare(ccSelect + " WHERE app_type = ? AND is_current = 1").get(agent);
      if (row && ccProfile(row).endpoint === endpoint) return string(row.name, 90);
    });
  } catch { return ""; }
}

async function configuredProvider(agent, { scope, cwd, root, env }) {
  if (agent === "claude") {
    const dir = scope || env.CLAUDE_CONFIG_DIR || path.join(root, ".claude");
    const project = cwd && path.join(cwd, ".claude");
    const files = [path.join(dir, "settings.json")];
    if (project) files.push(path.join(project, "settings.json"), path.join(project, "settings.local.json"));
    const configs = await Promise.all(files.map((file) => providerConfig(file)));
    if (configs.some((config) => config === null)) return {};
    const settings = Object.assign(Object.create(null), env, ...configs.map((config) => object(config.env)));
    const cloud = Object.entries(claudeCloudProviders).find(([field]) => ["1", "true", "yes", "on"].includes(String(settings[field]).toLowerCase()));
    if (cloud) return { name: cloud[1] };
    return { endpoint: settings.ANTHROPIC_BASE_URL, defaultName: "Anthropic" };
  }
  if (agent === "codex") {
    const dir = scope || env.CODEX_HOME || path.join(root, ".codex");
    const config = await providerConfig(path.join(dir, "config.toml"), parseToml);
    if (!config) return {};
    const profile = config.profiles?.[config.profile];
    const id = profile?.model_provider || config.model_provider || "openai";
    const current = config.model_providers?.[id];
    if (id === "openai") return { endpoint: profile?.openai_base_url || config.openai_base_url || env.OPENAI_BASE_URL, defaultName: "OpenAI" };
    return { endpoint: current?.base_url, name: string(current?.name || id, 90) };
  }
  const dir = path.join(env.GEMINI_CLI_HOME || root, ".gemini");
  const [settings, dotEnv] = await Promise.all([
    providerConfig(path.join(dir, "settings.json")), providerConfig(path.join(dir, ".env"), parseEnv),
  ]);
  const variables = { ...dotEnv, ...env };
  const auth = settings?.security?.auth?.selectedType;
  if (auth === "vertex-ai" || (!auth && variables.GOOGLE_GENAI_USE_VERTEXAI === "true")) {
    return { endpoint: variables.GOOGLE_VERTEX_BASE_URL, defaultName: "Google Vertex AI" };
  }
  if (auth === "oauth-personal" || (!auth && variables.GOOGLE_GENAI_USE_GCA === "true")) return { name: "Google Gemini" };
  if (auth === "gemini-api-key" || (!auth && variables.GEMINI_API_KEY)) {
    return { endpoint: variables.GOOGLE_GEMINI_BASE_URL, defaultName: "Google Gemini" };
  }
  return {};
}

export async function localProviderName(agent, { scope, cwd, root = home, env = process.env } = {}) {
  if (!supportedProfile(agent)) return "";
  const { endpoint, name = "", defaultName = "" } = await configuredProvider(agent, { scope, cwd, root, env });
  if (!endpoint) return name || defaultName;
  let url;
  try { url = new URL(endpoint); } catch { return name; }
  if (!["http:", "https:"].includes(url.protocol)) return name;
  return await ccSwitchProvider(agent, path.join(root, ".cc-switch"), endpoint, url) || name || providerHosts.get(url.hostname) || url.host;
}
