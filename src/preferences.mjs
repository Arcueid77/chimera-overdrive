import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { parse as parseToml } from "toml";
import { agents, directory, directoryKey, home, projectId } from "./system.mjs";

export const localConnection = "local";
const initial = () => ({
  directories: [], projects: {}, sessions: {}, connections: [],
  closeToTray: true, appearance: "system",
  ui: { active: "", expanded: [], drafts: {}, positions: {}, agent: "all" },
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
        projects: object(raw.projects), sessions: object(raw.sessions),
        connections: Array.isArray(raw.connections) ? raw.connections.filter((conn) => conn && supportedProfile(conn.agent)) : [],
        ui: { ...base.ui, ...object(raw.ui) },
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("无法读取工作台设置。请检查设置文件是否可访问。");
    }
  }

  get folders() { return this.#state.directories; }
  get tray() { return this.#state.closeToTray; }
  get ui() { return this.#state.ui; }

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

  async bind(entry, connection) {
    this.#state.sessions[entry.key] = {
      connection: this.resolveConnection(entry.agent, connection),
      agent: entry.agent, nativeId: entry.nativeId, scope: entry.scope, cwd: entry.cwd,
      title: entry.title, updated: Date.now(),
    };
    await this.save();
  }

  async updateUI(data) {
    const input = object(data);
    const ui = this.#state.ui;
    if (typeof input.active === "string") ui.active = input.active.slice(0, 160);
    if (Object.hasOwn(agents, input.agent) || input.agent === "all") ui.agent = input.agent;
    if (Array.isArray(input.expanded)) ui.expanded = input.expanded.filter((id) => typeof id === "string").slice(0, 2000);
    if (input.drafts) ui.drafts = Object.fromEntries(Object.entries(object(input.drafts)).slice(-100)
      .filter(([key, value]) => key.length < 160 && typeof value === "string" && value.length > 0)
      .map(([key, value]) => [key, value.slice(0, 60000)]));
    if (input.positions) ui.positions = Object.fromEntries(Object.entries(object(input.positions)).slice(-150)
      .filter(([key, value]) => key.length < 160 && Number.isFinite(value) && value >= 0));
    if (typeof input.draftProject === "string") ui.draftProject = string(input.draftProject, 500);
    if (Object.hasOwn(agents, input.draftAgent)) ui.draftAgent = input.draftAgent;
    if (typeof input.draftConnection === "string") ui.draftConnection = string(input.draftConnection, 120);
    await this.save();
  }

  async settings(data) {
    if (typeof data.closeToTray === "boolean") this.#state.closeToTray = data.closeToTray;
    if (["system", "light", "dark"].includes(data.appearance)) this.#state.appearance = data.appearance;
    await this.save();
  }

  runtime(agent, id) {
    const conn = this.#state.connections.find((item) => item.id === id && item.agent === agent);
    if (!conn) return { env: {}, secrets: [], args: [] };
    let key;
    try { key = this.encryption.decryptString(Buffer.from(conn.cipher, "base64")); }
    catch { throw new Error("此连接的密钥无法在当前 Windows 账户解密。请重新保存连接。"); }
    const env = { ...conn.env };
    const remove = [];
    const args = [];
    if (agent === "claude") {
      env.ANTHROPIC_BASE_URL = conn.endpoint;
      if (conn.model) env.ANTHROPIC_MODEL = conn.model;
      env[conn.authKind === "apiKey" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN"] = key;
      remove.push(conn.authKind === "apiKey" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY");
    } else if (agent === "codex") {
      env.AGENT_WORKBENCH_CODEX_API_KEY = key;
      const provider = "workbench_" + conn.id.replace(/[^a-z0-9]/gi, "");
      const add = (field, value) => args.push("-c", field + "=" + JSON.stringify(value));
      add("model_provider", provider);
      add("model_providers." + provider + ".name", conn.name);
      add("model_providers." + provider + ".base_url", conn.endpoint);
      add("model_providers." + provider + ".env_key", "AGENT_WORKBENCH_CODEX_API_KEY");
      add("model_providers." + provider + ".wire_api", "responses");
      if (conn.model) add("model", conn.model);
    } else if (agent === "gemini") {
      env.GEMINI_API_KEY = key;
      if (conn.endpoint) env.GOOGLE_GEMINI_BASE_URL = conn.endpoint;
      if (conn.model) env.GEMINI_MODEL = conn.model;
    }
    return { env, remove, secrets: [key], args, model: conn.model };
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
      if (!this.encryption.isEncryptionAvailable()) throw new Error("当前用户的系统密钥保护不可用。");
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

function ccRows(id) {
  const file = path.join(home, ".cc-switch", "cc-switch.db");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=500");
    const base = "SELECT id, app_type, name, settings_config FROM providers WHERE app_type IN ('claude','codex','gemini')";
    return id
      ? db.prepare(base + " AND id = ? AND app_type = ?").all(id.id, id.agent)
      : db.prepare(base + " ORDER BY app_type, name").all();
  } finally { db.close(); }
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
