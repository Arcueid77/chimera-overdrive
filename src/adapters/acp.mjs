import { RpcError, RpcProcess } from "../rpc.mjs";
import { agents, executable, home, isDirectory, previewText } from "../system.mjs";

const args = {
  opencode: ["acp"], agy: ["acp"], gemini: ["--acp"],
  kimi: ["acp"], minimax: ["acp"], copilot: ["--acp"],
};
export const acpAgents = Object.keys(args);

async function attach(agent, options = {}) {
  const cli = executable(agent);
  if (!cli) throw new Error("未发现 " + agents[agent].name + " 的可执行文件。");
  const rpc = new RpcProcess(cli, args[agent], { cwd: home, ...options });
  try {
    const init = await rpc.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agent-workbench", title: "会话工作台", version: "0.1.0" },
    }, 15000);
    return { rpc, capabilities: init?.agentCapabilities || {} };
  } catch (error) {
    rpc.dispose();
    throw error;
  }
}

export async function listAcp(agent) {
  const { rpc } = await attach(agent);
  try {
    const sessions = [];
    const seen = new Set();
    let cursor;
    do {
      const result = await rpc.call("session/list", cursor ? { cursor } : {}, 9000);
      for (const entry of result?.sessions || []) {
        if (typeof entry.sessionId !== "string" || seen.has(entry.sessionId)) continue;
        seen.add(entry.sessionId);
        sessions.push(entry);
      }
      const next = result?.nextCursor;
      if (!next || cursor === next) break;
      cursor = next;
    } while (true);
    return sessions;
  } finally { await rpc.shutdown(); }
}

function asTool(update) {
  const details = (update.content || []).map((part) => {
    if (part.type === "diff") return previewText(part.path, 300);
    if (part.type === "content" && part.content?.type === "text") return previewText(part.content.text, 900);
    return "";
  }).filter(Boolean);
  return {
    id: update.toolCallId,
    title: update.title,
    status: update.status,
    text: details.join("\n").slice(0, 1500),
  };
}

async function loadResponse(rpc, capabilities, entry, replay) {
  const params = { cwd: entry.cwd, sessionId: entry.nativeId, mcpServers: [] };
  if (!replay && capabilities.sessionCapabilities?.resume) {
    try { return await rpc.call("session/resume", params, 60000); }
    catch (error) { if (error.code !== -32601) throw error; }
  }
  return rpc.call("session/load", params, 60000);
}

export async function readAcp(entry, before) {
  if (!isDirectory(entry.cwd)) return { messages: [], before: null, missing: true };
  const pageSize = 70;
  const limit = Number.isInteger(before) && before > 0 ? before : Infinity;
  const ring = [];
  let count = 0;
  let message = null;
  const tools = new Map();
  const flush = () => {
    if (!message) return;
    if (count < limit) {
      ring[count % pageSize] = message;
      count++;
    }
    message = null;
  };
  const connection = await attach(entry.agent, {
    cwd: entry.cwd,
    notification(method, payload) {
      if (method !== "session/update" || payload.sessionId !== entry.nativeId || count >= limit) return;
      const update = payload.update || {};
      const type = update.sessionUpdate;
      if (["user_message_chunk", "agent_message_chunk"].includes(type) && update.content?.type === "text") {
        const role = type === "user_message_chunk" ? "user" : "assistant";
        if (message?.role !== role) flush();
        if (count >= limit) return;
        message ||= { role, text: "", tools: [] };
        if (message.text.length < 600000) message.text += update.content.text;
      } else if (type === "tool_call") {
        if (message?.role !== "assistant") flush();
        if (count >= limit) return;
        message ||= { role: "assistant", text: "", tools: [] };
        const tool = asTool(update);
        message.tools.push(tool);
        tools.set(tool.id, tool);
        if (tools.size > 250) tools.delete(tools.keys().next().value);
      } else if (type === "tool_call_update") {
        const tool = tools.get(update.toolCallId);
        if (tool) {
          const patch = asTool(update);
          for (const [key, value] of Object.entries(patch)) if (value) tool[key] = value;
        }
      }
    },
    request(method) {
      if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
      throw new RpcError("预览时无法处理该请求。", -32601);
    },
  });
  const { rpc, capabilities } = connection;
  try {
    await loadResponse(rpc, capabilities, entry, true);
    flush();
    const size = Math.min(count, pageSize);
    const start = count - size;
    return { messages: Array.from({ length: size }, (_, i) => ring[(start + i) % pageSize]), before: start || null };
  } finally { await rpc.shutdown(); }
}

export async function runAcp(context) {
  const { agent, entry, cwd, runtime, signal } = context;
  let nativeId = entry?.nativeId;
  let accepting = false;

  const { rpc, capabilities } = await attach(agent, {
    cwd, env: runtime.env, remove: runtime.remove, secrets: runtime.secrets,
    notification(method, params) {
      if (method !== "session/update" || !accepting || params.sessionId !== nativeId) return;
      const update = params.update || {};
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        context.delta(update.content.text);
      }
      if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) context.tool(asTool(update));
      if (update.sessionUpdate === "session_info_update" && update.title) context.title(update.title);
    },
    async request(method, params) {
      if (method !== "session/request_permission") throw new RpcError("工作台尚未实现该 ACP 请求。", -32601);
      if (!accepting) return { outcome: { outcome: "cancelled" } };
      const selected = await context.ask({
        title: params.toolCall?.title || "Agent 需要确认",
        text: previewText(params.toolCall?.rawInput?.command || params.toolCall?.locations?.[0]?.path, 1000),
        choices: (params.options || []).map((item) => ({ id: item.optionId, label: item.name, primary: item.kind === "allow_once" })),
      });
      return { outcome: selected ? { outcome: "selected", optionId: selected } : { outcome: "cancelled" } };
    },
  });
  const stop = () => {
    if (nativeId && accepting) {
      try { rpc.notify("session/cancel", { sessionId: nativeId }); } catch { /* The process exited. */ }
    }
    rpc.dispose();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) return;
    if (entry) {
      await loadResponse(rpc, capabilities, entry, false);
    } else {
      const created = await rpc.call("session/new", { cwd, mcpServers: [] }, 60000);
      nativeId = created?.sessionId;
      if (!nativeId) throw new Error("Agent 没有返回新会话 ID。");
      await context.bind("native", nativeId);
    }
    if (signal.aborted) return;
    accepting = true;
    const result = await rpc.call("session/prompt", { sessionId: nativeId,
      prompt: [{ type: "text", text: context.prompt }],
    }, 4 * 60 * 60 * 1000);
    if (result?.stopReason === "refusal") throw new Error("Agent 拒绝了此请求。");
  } finally {
    signal.removeEventListener("abort", stop);
    await rpc.shutdown();
  }
}
