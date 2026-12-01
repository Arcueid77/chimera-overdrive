import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { fullText } from "../history.mjs";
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
  const cli = executable("claude");
  if (!cli) throw new Error("未发现 Claude Code CLI。");
  const scope = entry?.scope || process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const env = { ...process.env, ...runtime.env, CLAUDE_CONFIG_DIR: scope };
  for (const key of runtime.remove || []) delete env[key];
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

  async function* input() {
    yield { type: "user", message: { role: "user", content: context.prompt },
      parent_tool_use_id: null, session_id: entry?.nativeId || "" };
  }

  const options = {
    cwd, env, includePartialMessages: true,
    settingSources: ["user", "project", "local"],
    abortController, canUseTool: (name, input) => requestTool(context, name, input),
    persistSession: true,
    ...(cli.args.length ? {} : { pathToClaudeCodeExecutable: cli.command }),
    ...(entry ? { resume: entry.nativeId } : {}),
    ...(runtime.model ? { model: runtime.model } : {}),
    settings: {
      // Claude Code prunes transcripts on startup. Keep its native store intact
      // when the user opens it from this history workbench.
      cleanupPeriodDays: claudeRetentionDays,
      env: Object.fromEntries(Object.entries(runtime.env).filter(([name]) => !/(?:API_KEY|AUTH_TOKEN|SECRET|PASSWORD)(?:_|$)/.test(name))),
    },
  };
  let active;
  try {
    // A streaming input generator and partial events keep the SDK on the bidirectional
    // stream-json transport, including while permission decisions are pending.
    active = query({ prompt: input(), options });
    for await (const event of active) {
      // Model-related stream warnings are informational. Only a terminal result/exit fails a turn.
      if (event.type === "system" && event.subtype === "init") {
        if (entry && event.session_id && event.session_id !== entry.nativeId) {
          throw new Error("Claude Code 返回了不同的会话 ID。");
        }
        if (!bound && event.session_id) {
          bound = true;
          await context.bind(scope, event.session_id);
        }
      }
      if (event.type === "stream_event" && !event.parent_tool_use_id) {
        const part = event.event;
        if (part.type === "message_start") {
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
            context.tool({ ...tool, status: result.is_error ? "failed" : "completed" });
          }
        }
      }
      if (event.type === "result") {
        if (!bound && event.session_id) {
          bound = true;
          await context.bind(scope, event.session_id);
        }
        sawResult = true;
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
    signal.removeEventListener("abort", onStop);
    active?.close();
  }
}
