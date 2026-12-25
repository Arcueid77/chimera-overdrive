import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { fullText } from "../history.mjs";
import { inlineImages } from "../content.mjs";
import { claudeEfforts } from "../model-options.mjs";
import { claudeRetentionDays, executable, home, previewText, safeError } from "../system.mjs";

async function requestTool(context, name, input) {
  if (name === "AskUserQuestion" && Array.isArray(input.questions)) {
    const answers = {};
    for (const question of input.questions) {
      const answer = await context.ask({
        title: question.header || "Claude Code 需要你的回答",
        text: question.question || "",
        choices: (question.options || []).map((option) => ({ id: option.label, label: option.label })),
        freeText: true,
      });
      if (!answer) return { behavior: "deny", message: "用户取消了回答。" };
      answers[question.question] = answer;
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }
  const text = input.command || input.file_path || input.path || input.description || "";
  const allowed = await context.ask({
    title: "允许 " + name + "？", text: typeof text === "string" ? text.slice(0, 6000) : "",
    choices: [{ id: "allow", label: "仅允许这次", primary: true }, { id: "deny", label: "拒绝" }],
  });
  return allowed === "allow" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "用户拒绝了本次操作。" };
}

export async function runClaude(context) {
  const { entry, cwd, runtime, signal } = context;
  const selected = context.modelSelection || {};
  const model = selected.model || runtime.model;
  const cli = executable("claude");
  if (!cli) throw new Error("未发现 Claude Code CLI。");
  const scope = entry?.scope || context.forkOrigin?.scope || process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const env = { ...process.env, CLAUDE_CONFIG_DIR: scope };
  delete env.ELECTRON_RUN_AS_NODE;
  const abortController = new AbortController();
  const onStop = () => abortController.abort();
  signal.addEventListener("abort", onStop, { once: true });
  if (signal.aborted) abortController.abort();
  let bound = !!entry;
  let activeMessageId = "";
  let streamed = "";
  const known = new Map();
  const tools = new Map();
  let sawResult = false;
  let observedModel = model;
  const ready = Promise.withResolvers();

  async function* input() {
    if (!await ready.promise) return;
    const images = await inlineImages(context.attachments);
    let prompt = context.prompt;
    if (context.preparePrompt && !signal.aborted) {
      const usage = await Promise.race([
        Promise.resolve().then(() => active.getContextUsage({ detail: "summary" })).catch(() => null),
        delay(3200, null, { ref: false }),
      ]);
      const report = { model: usage?.model || model, window: usage?.rawMaxTokens ?? usage?.maxTokens, maxInput: usage?.maxTokens };
      if (report.window) context.reportModel?.(report);
      prompt = await context.preparePrompt(report, images.length);
    }
    if (signal.aborted) return;
    const content = images.length ? [{ type: "text", text: prompt },
      ...images.map(({ mimeType, data }) => ({ type: "image", source: { type: "base64", media_type: mimeType, data } }))] : prompt;
    await context.dispatched?.();
    if (signal.aborted) return;
    yield { type: "user", message: { role: "user", content },
      parent_tool_use_id: null, session_id: entry?.nativeId || "" };
  }

  const options = {
    cwd, env, includePartialMessages: true,
    settingSources: ["user", "project", "local"],
    abortController, canUseTool: (name, input) => requestTool(context, name, input),
    persistSession: true,
    ...(context.tools?.mcpServers.length ? {mcpServers:context.tools.sdk} : {}),
    ...(cli.args.length ? {} : { pathToClaudeCodeExecutable: cli.command }),
    ...(entry ? { resume: entry.nativeId } : {}),
    ...(model ? { model } : {}),
    ...(selected.effort ? { effort: selected.effort } : {}),
    ...(context.executionMode ? { permissionMode: context.executionMode } : {}),
    settings: {
      // Claude Code prunes transcripts on startup. Keep its native store intact
      // when the user opens it from this history workbench.
      cleanupPeriodDays: claudeRetentionDays,
    },
  };
  let active;
  try {
    // A streaming input generator and partial events keep the SDK on the bidirectional
    // stream-json transport, including while permission decisions are pending.
    active = query({ prompt: input(), options });
    if (runtime.providerName) {
      // Apply the route and credentials over stdio before releasing the prompt.
      const overrides = { ...runtime.env };
      for (const key of runtime.remove || []) overrides[key] = "";
      await active.applyFlagSettings({ ...options.settings, env: overrides });
    }
    ready.resolve(!signal.aborted);
    for await (const event of active) {
      // Model-related stream warnings are informational. Only a terminal result/exit fails a turn.
      if (event.type === "system" && event.subtype === "init") {
        observedModel = event.model || observedModel;
        if (entry && event.session_id && event.session_id !== entry.nativeId) {
          throw new Error("Claude Code 返回了不同的会话 ID。");
        }
        if (!bound && event.session_id) {
          bound = true;
          await context.bind(scope, event.session_id);
        }
        context.reportModel?.({ model: event.model, effort: event.effort, efforts: claudeEfforts });
      }
      if (event.type === "stream_event" && !event.parent_tool_use_id) {
        const part = event.event;
        if (part.type === "message_start") {
          if (part.message?.model) {
            observedModel = part.message.model;
            context.reportModel?.({ model: observedModel });
          }
          if (activeMessageId) known.set(activeMessageId, streamed);
          activeMessageId = part.message?.id || "";
          streamed = "";
        }
        if (part.type === "content_block_delta" && part.delta?.type === "text_delta") {
          streamed += part.delta.text;
          context.delta(part.delta.text);
        }
      }
      if (event.type === "assistant" && !event.parent_tool_use_id) {
        const message = event.message || {};
        const output = fullText(message.content);
        const sent = message.id === activeMessageId ? streamed : known.get(message.id) || "";
        if (!sent && output) context.delta(output);
        else if (output.startsWith(sent) && output.length > sent.length) context.delta(output.slice(sent.length));
        for (const tool of (message.content || []).filter((block) => block.type === "tool_use")) {
          const detail = { id: tool.id, title: tool.name, status: "in_progress",
            text: previewText(tool.input?.command || tool.input?.file_path || tool.input?.description, 1400) };
          tools.set(detail.id, detail);
          context.tool(detail);
        }
      }
      if (event.type === "user") {
        for (const result of (Array.isArray(event.message?.content) ? event.message.content : [])) {
          const tool = tools.get(result.tool_use_id);
          if (result.type === "tool_result" && tool) {
            tools.delete(result.tool_use_id);
            context.tool({ ...tool, text: [tool.text, previewText(fullText(result.content), 4000)].filter(Boolean).join("\n"), status: result.is_error ? "failed" : "completed" });
          }
        }
      }
      if (event.type === "result") {
        if (!bound && event.session_id) {
          bound = true;
          await context.bind(scope, event.session_id);
        }
        sawResult = true;
        context.usage?.({ input: event.usage?.input_tokens, output: event.usage?.output_tokens, usd: event.total_cost_usd });
        const modelUsage = event.modelUsage?.[observedModel];
        if (modelUsage?.contextWindow) context.reportModel?.({ model: observedModel, ...modelUsage });
        if (event.is_error || event.subtype !== "success") {
          const errors = (event.errors || []).filter((value) => typeof value === "string");
          throw new Error(errors.join(" ") || event.result || "Claude Code 本轮未完成（" + event.subtype + "）。");
        }
        if (!context.hasText() && typeof event.result === "string") context.delta(event.result);
        break;
      }
    }
    if (!sawResult && !signal.aborted) throw new Error("Claude Code 在返回本轮结果前关闭了连接。");
  } catch (error) {
    throw new Error(safeError(error, runtime.secrets));
  } finally {
    ready.resolve(false);
    signal.removeEventListener("abort", onStop);
    active?.close();
  }
}
