import { RpcError, RpcProcess } from "../rpc.mjs";
import { inlineImages } from "../content.mjs";
import { acpModelControls, acpModelReport } from "../model-options.mjs";
import { agents, agyDesktopDataDir, executable, home, isDirectory, previewText } from "../system.mjs";

const args = {
  opencode: ["acp"], agy: ["acp"], gemini: ["--acp"],
  kimi: ["acp"], minimax: ["acp"], copilot: ["--acp"],
};
export const acpAgents = Object.keys(args);

async function attach(agent, { agyDataDir, launchArgs = [], ...options } = {}) {
  const cli = executable(agent);
  if (!cli) throw new Error("未发现 " + agents[agent].name + " 的可执行文件。");
  const dataArgs = agent === "agy" && agyDataDir === agyDesktopDataDir ? ["--app-data-dir", agyDesktopDataDir] : [];
  const rpc = new RpcProcess(cli, [...(args[agent] || []), ...dataArgs, ...launchArgs], { cwd: home, ...options });
  try {
    const init = await rpc.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agent-workbench", title: "Chimera Overdrive", version: "0.9.0" },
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

async function loadResponse(rpc, capabilities, entry, replay, mcpServers=[]) {
  const params = { cwd: entry.cwd, sessionId: entry.nativeId, mcpServers };
  if (!replay && capabilities.sessionCapabilities?.resume) {
    try { return await rpc.call("session/resume", params, 60000); }
    catch (error) { if (error.code !== -32601) throw error; }
  }
  return rpc.call("session/load", params, 60000);
}

async function selectConfigOption(rpc, sessionId, option, values, unavailable) {
  const options = option?.options?.flatMap((item) => item.options || [item]) || [];
  const value = values.find((id) => options.some((item) => item.value === id));
  if (!value) throw unavailable;
  if (option.currentValue === value) return;
  const result = await rpc.call("session/set_config_option", { sessionId, configId: option.id, value });
  if (result?.configOptions?.find((item) => item.id === option.id)?.currentValue !== value) throw unavailable;
  return result;
}

export async function applyModelSelection(rpc, sessionId, state, selection, agent) {
  if (!selection) return state;
  for (const field of ["model", "effort"]) {
    const value = selection[field];
    if (!value) continue;
    const option = acpModelControls(state)[field];
    if (option) {
      if (option.currentValue === value) continue;
      const result = await rpc.call("session/set_config_option", { sessionId, configId: option.id, value });
      const confirmed = result?.configOptions?.find((item) => item.id === option.id)?.currentValue;
      if (confirmed !== value) throw new Error("Agent 返回的配置与所选" + (field === "model" ? "模型" : "推理级别") + "不同。");
      state = { ...state, configOptions: result.configOptions };
    } else if (field === "model" && state.models) {
      if (state.models.currentModelId !== value) {
        await rpc.call("session/set_model", { sessionId, modelId: value });
        state = { ...state, models: { ...state.models, currentModelId: value } };
      }
    } else if (field !== "model" || agent !== "gemini") {
      throw new Error("当前 Agent 未提供会话级" + (field === "model" ? "模型" : "推理级别") + "设置。可清空该项使用 CLI 默认配置。");
    }
  }
  return state;
}

async function applyExecutionMode(rpc, sessionId, state, agent, executionMode) {
  if (!executionMode || agent === "gemini") return;
  const modeName = agents[agent].executionModes.find((mode) => mode.id === executionMode)?.label || executionMode;
  const unavailable = new Error(agents[agent].name + " 当前未提供或未启用「" + modeName + "」模式。");
  let requested = [executionMode];
  if (agent === "minimax" && executionMode !== "plan") {
    const permission = state.configOptions?.find((option) => option.id === "permissionMode" && option.type === "select");
    await selectConfigOption(rpc, sessionId, permission, requested, unavailable);
    requested = ["default"];
  }
  if (agent === "copilot") {
    const mode = executionMode === "plan" ? "plan" : "agent";
    requested = [mode, "https://agentclientprotocol.com/protocol/session-modes#" + mode];
    if (mode === "agent") requested.push("interactive");
  }
  const config = state.configOptions?.find((option) => option.category === "mode" && option.type === "select");
  if (config) {
    try { return await selectConfigOption(rpc, sessionId, config, requested, unavailable); }
    catch (error) { if (error.code !== -32601 || !state.modes) throw error; }
  }
  const modeId = requested.find((id) => state.modes?.availableModes?.some((mode) => mode.id === id));
  if (!modeId) throw unavailable;
  if (state.modes.currentModeId !== modeId) await rpc.call("session/set_mode", { sessionId, modeId });
}

export async function readAcp(entry, before, { signal, visit } = {}) {
  signal?.throwIfAborted();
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
      message.historyPosition = "row:" + (count + 1);
      ring[count % pageSize] = message;
      count++;
      visit?.(message, count);
    }
    message = null;
  };
  const connection = await attach(entry.agent, {
    cwd: entry.cwd, agyDataDir: entry.agyDataDir,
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
  const stop = () => rpc.dispose();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    const state = await loadResponse(rpc, capabilities, entry, true);
    flush();
    const size = Math.min(count, pageSize);
    const start = count - size;
    return { messages: Array.from({ length: size }, (_, i) => ring[(start + i) % pageSize]), before: start || null,
      modelInfo: acpModelReport(state) };
  } finally {
    signal?.removeEventListener("abort", stop);
    await rpc.shutdown();
  }
}

export async function runAcp(context) {
  const { agent, entry, cwd, runtime, signal, executionMode } = context;
  let nativeId = entry?.nativeId;
  let accepting = false;
  let currentUsage;
  const launchArgs = [];
  if (agent === "gemini" && executionMode) launchArgs.push("--approval-mode", executionMode);
  if (agent === "gemini" && context.modelSelection?.model) launchArgs.push("--model", context.modelSelection.model);
  if (agent === "copilot" && executionMode === "accept-edits") launchArgs.push("--allow-tool=write");

  const { rpc, capabilities } = await attach(agent, {
    cwd, agyDataDir: entry?.agyDataDir || context.forkOrigin?.agyDataDir, launchArgs, env: runtime.env, remove: runtime.remove, secrets: runtime.secrets,
    notification(method, params) {
      if (method !== "session/update" || params.sessionId !== nativeId) return;
      const update = params.update || {};
      if (update.sessionUpdate === "usage_update" && update.size) {
        currentUsage = update;
        context.usage?.({ used: update.used });
        context.reportModel?.({ window: update.size });
      }
      if (!accepting) return;
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        context.delta(update.content.text);
      }
      if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) context.tool(asTool(update));
      if (update.sessionUpdate === "session_info_update" && update.title) context.title(update.title);
      if (update.sessionUpdate === "config_option_update") context.reportModel?.(acpModelReport(update));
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
    let state;
    if (entry) {
      state = await loadResponse(rpc, capabilities, entry, false, context.tools?.mcpServers);
      if (state?.sessionId && state.sessionId !== nativeId) {
        throw new Error(agents[agent].name + " 返回了不同的会话 ID，发送已停止。");
      }
    } else {
      state = await rpc.call("session/new", { cwd, mcpServers: context.tools?.mcpServers || [] }, 60000);
      nativeId = state?.sessionId;
      if (!nativeId) throw new Error("Agent 没有返回新会话 ID。");
      await context.bind("native", nativeId);
    }
    if (signal.aborted) return;
    const changed = await applyExecutionMode(rpc, nativeId, state || {}, agent, executionMode);
    if (changed?.configOptions) state = { ...state, configOptions: changed.configOptions };
    state = await applyModelSelection(rpc, nativeId, state || {}, context.modelSelection, agent);
    const report = acpModelReport({ ...state, usage: currentUsage || state?.usage });
    context.reportModel?.(report);
    if (signal.aborted) return;
    const images = capabilities.promptCapabilities?.image ? await inlineImages(context.attachments) : [];
    const prompt = context.preparePrompt ? await context.preparePrompt(report, images.length) : context.prompt;
    if (signal.aborted) return;
    accepting = true;
    await context.dispatched?.();
    if (signal.aborted) return;
    const result = await rpc.call("session/prompt", { sessionId: nativeId,
      prompt: [{ type: "text", text: prompt }, ...images.map(({ mimeType, data }) => ({ type: "image", mimeType, data }))],
    }, 4 * 60 * 60 * 1000);
    if (result?.usage) context.usage?.({ input: result.usage.inputTokens, output: result.usage.outputTokens });
    if (result?.stopReason === "cancelled") throw Error("Agent 已取消本轮。");
    if (result?.stopReason === "refusal") throw new Error("Agent 拒绝了此请求。");
  } finally {
    signal.removeEventListener("abort", stop);
    await rpc.shutdown();
  }
}
