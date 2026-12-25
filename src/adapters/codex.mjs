import path from "node:path";
import { RpcError, RpcProcess } from "../rpc.mjs";
import { inlineImages } from "../content.mjs";
import { codexEfforts } from "../model-options.mjs";
import { desktopCodexExecutable, directoryKey, executable, home, previewText } from "../system.mjs";

export async function connectCodex({ cwd = home, runtime = {}, scope, cli = executable("codex"), notification, request,
  timeout = 20000, signal } = {}) {
  if (!cli) throw new Error("未发现 Codex CLI。");
  signal?.throwIfAborted();
  const rpc = new RpcProcess(cli, [...(runtime.args || []), "app-server"], {
    cwd, env: { ...runtime.env, ...(scope ? { CODEX_HOME: scope } : {}) },
    remove: runtime.remove, secrets: runtime.secrets, jsonrpc: false, notification, request,
  });
  const stop = () => rpc.dispose();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await rpc.call("initialize", { clientInfo: { name: "agent_workbench", title: "Chimera Overdrive", version: "0.9.0" },
      capabilities: { experimentalApi: true },
    }, timeout);
    rpc.notify("initialized");
    return rpc;
  } catch (error) {
    rpc.dispose();
    throw error;
  } finally { signal?.removeEventListener("abort", stop); }
}

const approvalChoices = [
  { id: "allow", label: "仅允许这次", primary: true },
  { id: "deny", label: "拒绝" },
];

const executionPolicies = {
  "read-only": { sandbox: "read-only", approvalPolicy: "never" },
  "workspace-write": { sandbox: "workspace-write", approvalPolicy: "on-request" },
  auto: { sandbox: "workspace-write", approvalPolicy: "never" },
};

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
    id: item.id, title: "终端", status: item.status, text: [item.command, item.aggregatedOutput?.slice(-4500)].filter(Boolean).join("\n"),
  };
  if (item.type === "fileChange") return {
    id: item.id, title: "文件改动", status: item.status,
    text: (item.changes || []).map((change) => [change.path,change.diff].filter(Boolean).join("\n")).join("\n").slice(0, 2200),
  };
  if (["mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall"].includes(item.type)) return {
    id: item.id, title: item.tool || (item.type === "webSearch" ? "搜索" : "工具调用"),
    status: item.status, text: previewText(item.query || item.server, 500),
  };
  return null;
}

function unsupportedPaginatedHistory(error) {
  return error.code === -32601 && error.message === "paginated_threads is not supported yet";
}

async function configuredProvider(rpc, cwd) {
  try {
    const result = await rpc.call("config/read", { cwd, includeLayers: false }, 12000);
    return result?.config?.model_provider || "openai";
  } catch (error) {
    if (error.code !== -32601) throw error;
  }
}

export async function runCodex(context) {
  const { entry, cwd, runtime, signal, forkSource } = context;
  const selected = context.modelSelection || {};
  const model = selected.model || runtime.model;
  const executionPolicy = executionPolicies[context.executionMode];
  const turnPermissions = executionPolicy && {
    approvalPolicy: executionPolicy.approvalPolicy,
    sandboxPolicy: executionPolicy.sandbox === "read-only"
      ? { type: "readOnly" }
      : { type: "workspaceWrite", writableRoots: [cwd] },
  };
  let threadId = entry?.nativeId;
  let turnId = null;
  let prompting = false;
  let complete;
  const finished = new Promise((resolve) => { complete = resolve; });
  const streamed = new Set();
  const scope = entry?.scope || context.forkOrigin?.scope || forkSource?.scope || process.env.CODEX_HOME || path.join(home, ".codex");
  const connection = {
    cwd, scope, runtime: selected.effort ? { ...runtime,
      args: [...(runtime.args || []), "-c", "model_reasoning_effort=" + JSON.stringify(selected.effort)] } : runtime,
    notification(method, payload) {
      if (payload.threadId && payload.threadId !== threadId) return;
      if (method === "thread/name/updated" && payload.threadName) context.title(payload.threadName);
      if (method === "thread/tokenUsage/updated" && payload.tokenUsage?.modelContextWindow) {
        context.reportModel?.({ window: payload.tokenUsage.modelContextWindow });
        const u = payload.tokenUsage.last;
        if (prompting && u) context.usage?.({ used: u.totalTokens, input: u.inputTokens, output: u.outputTokens });
      }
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
  };
  const cli = executable("codex");
  let rpc = await connectCodex({ ...connection, cli });
  const threadOptions = {
    cwd, ...executionPolicy,
    ...(runtime.modelProvider ? { modelProvider: runtime.modelProvider } : {}),
    ...(model ? { model } : {}),
  };
  const resume = async () => {
    // Otherwise Codex may reuse the provider ID recorded in the saved thread.
    const modelProvider = runtime.modelProvider || await configuredProvider(rpc, cwd);
    if (signal.aborted) return;
    return rpc.call(forkSource ? "thread/fork" : "thread/resume", {
      ...threadOptions, threadId: forkSource?.nativeId || threadId, excludeTurns: true, modelProvider,
    }, 90000);
  };
  const stop = () => {
    if (!turnId || rpc.closed) { rpc.dispose(); return; }
    void rpc.call("turn/interrupt", { threadId, turnId }, 5500)
      .then(() => complete({ status: "interrupted" }))
      .catch(() => rpc.dispose());
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) return;
    let result;
    if (entry || forkSource) {
      try { result = await resume(); }
      catch (error) {
        if (!unsupportedPaginatedHistory(error)) throw error;
        await rpc.shutdown();
        if (signal.aborted) return;
        const desktop = await desktopCodexExecutable();
        if (!desktop || directoryKey(desktop.command) === directoryKey(cli.command)) throw error;
        if (signal.aborted) return;
        rpc = await connectCodex({ ...connection, cli: desktop });
        if (signal.aborted) return;
        result = await resume();
      }
    } else {
      result = await rpc.call("thread/start", threadOptions, 60000);
    }
    if (signal.aborted) return;
    const actual = result?.thread?.id;
    if (!actual) throw new Error("Codex 没有返回会话 ID。");
    if (entry && actual !== threadId) throw new Error("Codex 返回了不同的会话 ID，发送已停止。");
    if (forkSource && actual === forkSource.nativeId) throw new Error("Codex 未创建独立分支，发送已停止。");
    if (runtime.modelProvider && result.modelProvider && result.modelProvider !== runtime.modelProvider) {
      throw new Error("Codex 未应用所选供应商，发送已停止。");
    }
    threadId = actual;
    if (!entry) await context.bind(scope, threadId, { file: result.thread.path || "" });
    const report = { model: selected.model || result.model, effort: result.reasoningEffort, efforts: codexEfforts,
      window: result.modelContextWindow || result.thread.modelContextWindow };
    context.reportModel?.(report);
    if (signal.aborted) return;
    const images = await inlineImages(context.attachments);
    const prompt = context.preparePrompt ? await context.preparePrompt(report, images.length) : context.prompt;
    if (signal.aborted) return;
    prompting = true;
    await context.dispatched?.();
    if (signal.aborted) return;
    const turn = await rpc.call("turn/start", {
      threadId, input: [{ type: "text", text: prompt, text_elements: [] },
        ...images.map((image) => ({ type: "localImage", path: image.path }))], ...turnPermissions,
      ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { effort: selected.effort } : {}),
    }, 60000);
    turnId = turn?.turn?.id || turnId;
    if (turnId) context.steering?.((text) => rpc.call("turn/steer", {
      threadId, expectedTurnId: turnId, input: [{ type: "text", text, text_elements: [] }],
    }, 15000));
    if (signal.aborted) stop();
    const end = await Promise.race([finished, rpc.exited.then((error) => Promise.reject(error))]);
    if (end?.status === "failed") throw new Error(end.error?.message || "Codex 本轮失败。");
  } catch (error) {
    if (unsupportedPaginatedHistory(error)) {
      throw new Error("这条会话使用分页历史，需要支持该格式的 Codex CLI。也可以在 Codex 桌面端继续。");
    }
    if (error.code === -32600 && /already has an active writer/i.test(error.message)) {
      throw new Error("这条会话正由另一个 Codex 客户端占用。请在原客户端继续，或释放该会话后重试。");
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    await rpc.shutdown();
  }
}
