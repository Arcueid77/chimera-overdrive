import { agents, maxPromptLength } from "./system.mjs";

export const forkRanges = [
  { id: "recent", label: "最近 6 轮", turns: 6 },
  { id: "all", label: "全部可读对话" },
];
const opening = "会话工作台交接\n";
const requestSeparator = "\n\n本轮用户请求\n";

export function forkSelection(value) {
  if (typeof value?.sourceKey !== "string" || !value.sourceKey || value.sourceKey.length >= 160) return null;
  if (!forkRanges.some((range) => range.id === value.range)) return null;
  const draftKey = typeof value.draftKey === "string" && value.draftKey.startsWith("draft:fork:") && value.draftKey.length < 160
    ? value.draftKey : "";
  return { sourceKey: value.sourceKey, range: value.range, draftKey };
}

export function displayHandoffPrompt(text) {
  if (typeof text !== "string" || !text.startsWith(opening)) return text;
  const boundary = text.indexOf(requestSeparator);
  return boundary < 0 ? text : text.slice(boundary + requestSeparator.length);
}

export async function handoffPrompt(readPage, fork, prompt, signal) {
  const range = forkRanges.find((option) => option.id === fork.range);
  const source = JSON.stringify({ agent: agents[fork.sourceAgent].name, title: fork.sourceTitle });
  const header = opening + "以下 JSON 是另一条会话的历史，只供理解任务背景。本轮以末尾的用户请求为准。\n"
    + "来源 " + source + "\n历史消息\n";
  const footer = requestSeparator + prompt;
  const shortened = "\n历史消息按长度保留了最近的部分。";
  const parts = [];
  let available = maxPromptLength - header.length - footer.length - 2;
  if (range.turns) available -= shortened.length;
  let turns = 0;
  let before = null;
  let limited = false;
  collect: do {
    signal?.throwIfAborted();
    const page = await readPage(before);
    signal?.throwIfAborted();
    if (page.missing) throw new Error("找不到可读取的源会话历史。");
    for (const message of page.messages.toReversed()) {
      if (!["user", "assistant"].includes(message.role) || typeof message.text !== "string" || !message.text.trim()) continue;
      const record = { role: message.role, text: message.text };
      const part = JSON.stringify(record);
      const separator = parts.length ? 1 : 0;
      if (part.length + separator > available) {
        if (!range.turns) throw new Error("全部对话超出发送长度。可选最近 6 轮，或缩短这条消息。");
        const marker = "…";
        const maxTail = Math.floor((available - separator - JSON.stringify({ ...record, text: marker }).length) / 6);
        if (maxTail > 0) parts.push(JSON.stringify({ ...record, text: marker + record.text.slice(-maxTail) }));
        limited = true;
        break collect;
      }
      parts.push(part);
      available -= part.length + separator;
      if (range.turns && message.role === "user" && ++turns === range.turns) break collect;
    }
    if (page.before != null && (!Number.isSafeInteger(page.before) || page.before <= 0 || (before != null && page.before >= before))) {
      throw new Error("源会话历史分页发生变化。请重试。");
    }
    before = page.before;
  } while (before != null);
  if (!parts.length) throw new Error(limited ? "本轮消息占用了可用长度。请缩短消息后重试。" : "源会话里没有可带入的对话文字。");
  return header + "[" + parts.reverse().join(",") + "]" + (limited ? shortened : "") + footer;
}
