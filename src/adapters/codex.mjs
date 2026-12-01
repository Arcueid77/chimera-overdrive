import path from "node:path";
import { RpcError, RpcProcess } from "../rpc.mjs";
import { executable, home, previewText } from "../system.mjs";

export async function connectCodex({ cwd = home, runtime = {}, scope, notification, request } = {}) {
  const cli = executable("codex");
  if (!cli) throw new Error("未发现 Codex CLI。");
  const rpc = new RpcProcess(cli, [...(runtime.args || []), "app-server"], {
    cwd, env: { ...runtime.env, ...(scope ? { CODEX_HOME: scope } : {}) },
    remove: runtime.remove, secrets: runtime.secrets, jsonrpc: false, notification, request,
  });
  try {
    await rpc.call("initialize", { clientInfo: { name: "agent_workbench", title: "会话工作台", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    }, 20000);
    rpc.notify("initialized");
    return rpc;
  } catch (error) {
    rpc.dispose();
    throw error;
  }
}

const approvalChoices = [
  { id: "allow", label: "仅允许这次", primary: true },
  { id: "deny", label: "拒绝" },
];

async function handleRequest(context, method, params) {
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(method)) {
    const command = typeof params.command === "string" ? params.command : "";
    const answer = await context.ask({
      title: method.startsWith("item/command") ? "允许运行命令？" : "允许文件改动？",
      text: [command, params.reason || params.grantRoot].filter(Boolean).join("\n").slice(0, 6000),
      choices: approvalChoices,
    });
    return { decision: answer === "allow" ? "accept" : answer === "deny" ? "decline" : "cancel" };
  }
  if (method === "item/permissions/requestApproval") {
    const permissions = params.permissions || params.requestedPermissions || {};
    const answer = await context.ask({
      title: "允许本轮的附加权限？", text: JSON.stringify(permissions, null, 2).slice(0, 5500),
      choices: approvalChoices,
    });
    return { permissions: answer === "allow" ? permissions : {}, scope: "turn" };
  }
  if (method === "item/tool/requestUserInput") {
    const answers = {};
    for (const question of params.questions || []) {
      const answer = await context.ask({
        title: question.header || "Codex 需要你的回答",
        text: question.question || "",
        choices: (question.options || []).map((option) => ({ id: option.label, label: option.label })),
        freeText: true,
      });
      answers[question.id] = { answers: answer ? [answer] : [] };
    }
    return { answers };
  }
  if (method === "mcpServer/elicitation/request") {
    const choice = await context.ask({ title: "MCP 请求确认", text: params.message || "",
      choices: [{ id: "cancel", label: "取消" }, { id: "decline", label: "拒绝" }] });
    return { action: choice === "decline" ? "decline" : "cancel", content: null, _meta: null };
  }
  throw new RpcError("工作台暂不支持该 Codex 请求。", -32601);
}

function codexTool(item) {
  if (item.type === "commandExecution") return {
    id: item.id, title: "终端", status: item.status, text: previewText(item.command, 2000),
  };
  if (item.type === "fileChange") return {
    id: item.id, title: "文件改动", status: item.status,
    text: (item.changes || []).map((change) => change.path).join("\n").slice(0, 2200),
  };
  if (["mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall"].includes(item.type)) return {
    id: item.id, title: item.tool || (item.type === "webSearch" ? "搜索" : "工具调用"),
    status: item.status, text: previewText(item.query || item.server, 500),
  };
  return null;
}

export async function runCodex(context) {
  const { entry, cwd, runtime, signal } = context;
  let threadId = entry?.nativeId;
  let turnId = null;
  let prompting = false;
  let complete;
  const finished = new Promise((resolve) => { complete = resolve; });
  const streamed = new Set();
  const scope = entry?.scope || process.env.CODEX_HOME || path.join(home, ".codex");
  const rpc = await connectCodex({
    cwd, runtime, scope,
    notification(method, payload) {
      if (payload.threadId && payload.threadId !== threadId) return;
      if (method === "thread/name/updated" && payload.threadName) context.title(payload.threadName);
      if (!prompting || (turnId && payload.turnId && payload.turnId !== turnId)) return;
      if (method === "turn/started" && !turnId) turnId = payload.turn?.id;
      if (method === "item/agentMessage/delta") {
        streamed.add(payload.itemId);
        context.delta(payload.delta || "");
      }
      if (["item/started", "item/completed"].includes(method) && payload.item) {
        const tool = codexTool(payload.item);
        if (tool) context.tool(tool);
        if (method === "item/completed" && payload.item.type === "agentMessage" && !streamed.has(payload.item.id)) {
          context.delta(payload.item.text || "");
        }
      }
      if (method === "turn/completed" && (!turnId || turnId === payload.turn?.id)) complete(payload.turn);
    },
    request: (method, payload) => handleRequest(context, method, payload),
  });
  const stop = () => {
    if (!turnId || rpc.closed) { rpc.dispose(); return; }
    void rpc.call("turn/interrupt", { threadId, turnId }, 5500)
      .then(() => complete({ status: "interrupted" }))
      .catch(() => rpc.dispose());
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) return;
    const result = entry
      ? await rpc.call("thread/resume", { threadId, cwd, excludeTurns: true }, 90000)
      : await rpc.call("thread/start", { cwd }, 60000);
    const actual = result?.thread?.id;
    if (!actual) throw new Error("Codex 没有返回会话 ID。");
    if (entry && actual !== threadId) throw new Error("Codex 返回了不同的会话 ID，发送已停止。");
    threadId = actual;
    if (!entry) await context.bind(scope, threadId, { file: result.thread.path || "" });
    if (signal.aborted) return;
    prompting = true;
    const turn = await rpc.call("turn/start", { threadId, input: [{ type: "text", text: context.prompt, text_elements: [] }] }, 60000);
    turnId = turn?.turn?.id || turnId;
    if (signal.aborted) stop();
    const end = await Promise.race([finished, rpc.exited.then((error) => Promise.reject(error))]);
    if (end?.status === "failed") throw new Error(end.error?.message || "Codex 本轮失败。");
  } finally {
    signal.removeEventListener("abort", stop);
    await rpc.shutdown();
  }
}
