import { agents, maxPromptLength } from "./system.mjs";
import { contextLimits, tokenLimit } from "./model-options.mjs";

export const forkRanges = [
  { id: "recent", label: "最近 6 轮", turns: 6 },
  { id: "all", label: "全部可读对话" },
  { id: "through", label: "截至所选消息" },
];
const opening = "会话工作台交接\n";
const requestSeparator = "\n\n本轮用户请求\n";
const compressedNote = "\n历史已在本机摘录压缩。保留了原始请求、关键记录和最近对话，省略的内容可回到源会话查看。";
const isFingerprint = (value) => typeof value === "string" && /^[a-f0-9]{16,64}$/.test(value);

export function forkSelection(value) {
  if (typeof value?.sourceKey !== "string" || !value.sourceKey || value.sourceKey.length >= 160) return null;
  if (!forkRanges.some((range) => range.id === value.range)) return null;
  const anchor = isFingerprint(value.anchor) ? value.anchor : "";
  if (value.range === "through" && !anchor) return null;
  const draftKey = typeof value.draftKey === "string" && value.draftKey.startsWith("draft:fork:") && value.draftKey.length < 160
    ? value.draftKey : "";
  const excluded = Array.isArray(value.excluded) ? [...new Set(value.excluded.filter(isFingerprint))] : [];
  const pinned=Array.isArray(value.pinned)?[...new Set(value.pinned.filter(isFingerprint))]:[];
  return { ...(pinned.length?{pinned}:{}), ...(typeof value.checkout==="string" && value.checkout ? {checkout:value.checkout}:{}),
    ...(value.recall===true?{recall:true}:{}), ...(value.freeze && isFingerprint(value.freeze)?{freeze:value.freeze}:{}),
    sourceKey: value.sourceKey, range: value.range, draftKey, ...(value.native === true && value.range === "all" ? { native: true } : {}),
    ...(excluded.length ? { excluded } : {}),
    ...(anchor ? { anchor } : {}), ...(tokenLimit(value.window) ? { window: tokenLimit(value.window) } : {}) };
}

export function displayHandoffPrompt(text) {
  if (typeof text !== "string" || !text.startsWith(opening)) return text;
  const boundary = text.indexOf(requestSeparator);
  return boundary < 0 ? text : text.slice(boundary + requestSeparator.length);
}

export function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii++;
    else other += char.length > 1 ? 3 : 2;
  }
  return Math.ceil(ascii / 3 + other);
}

function historyRecord(message) {
  if (!["user", "assistant"].includes(message.role) || typeof message.text !== "string" || !message.text.trim()) return null;
  return { role: message.role, text: message.text };
}

export async function collectHandoff(readPage, fork, signal, fingerprint = (row) => row.fingerprint) {
  const range = forkRanges.find((option) => option.id === fork.range);
  if (!range) throw new Error("请选择要带入的历史范围。");
  const messages = [];
  let before = null;
  let turns = 0;
  let anchored = range.id !== "through";
  collect: do {
    signal?.throwIfAborted();
    const page = await readPage(before);
    signal?.throwIfAborted();
    if (page.missing) throw new Error("找不到可读取的源会话历史。");
    for (const message of page.messages.toReversed()) {
      if (!anchored && fingerprint(message) === fork.anchor) anchored = true;
      if (!anchored) continue;
      const record = historyRecord(message);
      if (!record) continue;
      messages.push({ ...record, fingerprint: fingerprint(message) });
      if (range.turns && record.role === "user" && ++turns === range.turns) break collect;
    }
    if (page.before != null && (!Number.isSafeInteger(page.before) || page.before <= 0 || (before != null && page.before >= before))) {
      throw new Error("源会话历史分页发生变化。请重试。");
    }
    before = page.before;
  } while (before != null);
  if (!anchored) throw new Error("所选消息已变化，请从源会话重新选择。");
  if (!messages.length) throw new Error("源会话里没有可带入的对话文字。");
  return messages.reverse();
}

function sliceToTokens(text, budget, tail = false) {
  let start = 0;
  let end = text.length;
  while (start < end) {
    const middle = Math.ceil((start + end) / 2);
    const sample = tail ? text.slice(-middle) : text.slice(0, middle);
    if (estimateTokens(sample) <= budget) start = middle;
    else end = middle - 1;
  }
  return start ? (tail ? text.slice(-start) : text.slice(0, start)).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "") : "";
}

function fittingRecord(record, budget, tail = false) {
  if (budget <= estimateTokens(JSON.stringify({ role: record.role, text: "…" })) + 1) return null;
  if (estimateTokens(JSON.stringify(record)) + 1 <= budget) return record;
  let allowance = budget - estimateTokens(JSON.stringify({ role: record.role, text: "…" })) - 1;
  while (allowance > 0) {
    const piece = sliceToTokens(record.text, allowance, tail);
    const clipped = { role: record.role, text: tail ? "…" + piece : piece + "…" };
    const overflow = estimateTokens(JSON.stringify(clipped)) + 1 - budget;
    if (overflow <= 0) return clipped;
    allowance -= overflow;
  }
  return null;
}

function compactHistory(messages, budget, required, kept) {
  const picked = new Map();
  const initial = messages.findIndex((record) => record.role === "user");
  let remaining = budget;
  const add = (index, record, share, tail) => {
    if (picked.has(index)) return false;
    const fit = fittingRecord(record, Math.min(remaining, share), tail);
    if (!fit) return false;
    picked.set(index, fit);
    if(Number.isInteger(index))kept.set(index,fit.text===record.text?"full":"partial");
    remaining -= estimateTokens(JSON.stringify(fit)) + 1;
    return fit.text === record.text;
  };
  for (const i of required) {
    if(!add(i,messages[i],remaining,false))throw Error("固定的消息无法完整放入目标窗口。请取消部分固定或扩大窗口。");
  }
  if (initial >= 0 && initial < messages.length - 2) add(initial, messages[initial], Math.floor(budget / 5), false);
  const recent = Math.max(0, messages.length - 8);
  const highlights = /(?:TODO|FIXME|error|failed|reject|\b(?:decided|must|pending)\b|待办|决定|失败|必须|未完成|不要|[\w-]+\.(?:ts|js|py|rs|md|toml|json):\d+)/i;
  for (let i = messages.length - 1; i >= recent && remaining > 0; i--) {
    if (!add(i, messages[i], i === messages.length - 1 ? Math.max(1, Math.floor(remaining * 0.65)) : remaining, true) && remaining < 80) break;
  }
  const notes = [];
  for (let i = recent - 1; i >= 0 && notes.length < 24; i--) {
    if (picked.has(i)) continue;
    const lines = messages[i].text.split("\n").map((line) => line.trim()).filter((line) => line.length >= 8 && highlights.test(line));
    for (const line of lines.slice(-2)) if (!notes.includes(line)) notes.push(line.slice(0, 450));
  }
  if (notes.length) add(recent - 0.5, { role: "assistant", text: "较早对话的原文摘录\n" + notes.reverse().join("\n") }, remaining, false);
  for (let i = recent - 1; i >= 0 && remaining > 80; i--) add(i, messages[i], remaining, true);
  return [...picked].sort(([a], [b]) => a - b).map(([, record]) => record);
}

export function planHandoff(messages, fork, prompt, capacity = {}, images = 0) {
  const excluded = new Set(fork.excluded);
  const rows = messages.filter(row=>!excluded.has(row.fingerprint));
  const selected = rows.map(({role,text})=>({role,text}));
  const pins=new Set(fork.pinned);
  const required=[];
  rows.forEach((row,i)=>{if(pins.has(row.fingerprint))required.push(i);});
  if(required.length!==pins.size)throw Error("固定消息已被排除或超出所选范围，请重新选择。");
  const kept=new Map();
  const limit = contextLimits(capacity);
  const window = tokenLimit(fork.window) || limit.window;
  const reserve = window ? Math.min(Math.floor(window / 3), Math.max(512, Math.floor(window * 0.10))) : 0;
  const output = window ? Math.min(limit.maxOutput || 8192, Math.floor(window / 4)) : 0;
  const budget = window ? Math.min(limit.maxInput || window, window - output) - reserve : Math.floor(maxPromptLength / 3);
  const source = JSON.stringify({ agent: agents[fork.sourceAgent].name, title: excluded.size?undefined:fork.sourceTitle });
  const header = opening + "以下 JSON 是另一条会话的历史，只供理解任务背景。本轮以末尾的用户请求为准。\n"
    + "来源 " + source + (fork.recall ? "\n历史不足时可通过 chimera_history 的 recall 工具按关键词查询已授权的原文。" : "") + "\n历史消息\n";
  const footer = requestSeparator + prompt;
  const fixed = estimateTokens(header + "[]" + footer) + images * 8192;
  const historyTokens = selected.reduce((total, item) => total + estimateTokens(JSON.stringify(item)) + 1, 0);
  const compressed = fixed + historyTokens > budget;
  if (fixed >= budget) throw new Error("本轮消息、附件和预留额度已占满交接预算。请缩短消息、减少图片，或确认目标模型的实际窗口。");
  const picked = compressed ? compactHistory(selected, budget - fixed - estimateTokens(compressedNote),required,kept) : selected;
  if (selected.length && !picked.length) throw new Error("目标窗口剩余空间不足以带入历史，请缩短本轮消息或改用更大窗口。");
  const text = header + JSON.stringify(picked) + (compressed ? compressedNote : "") + footer;
  const estimated=estimateTokens(text)+images*8192;
  if(estimated>budget)throw Error("所选记录超过预算，无法安全带入。");
  const losses=compressed?rows.flatMap((row,i)=>kept.get(i)==="full"?[]:[{key:row.fingerprint,status:kept.get(i)||"omitted"}]):[];
  return { text, losses, full: rows.length-losses.length,partial:losses.filter(l=>l.status==="partial").length,
    pinnedCount:pins.size, model: capacity.model || "", window, source: fork.window ? "手动填写" : capacity.source || "",
    budget, reserved: reserve + output, estimated, historyTokens,
    compressed, sourceMessages: selected.length, includedMessages: picked.length };
}

export async function handoffPrompt(readPage, fork, prompt, signal) {
  const messages = await collectHandoff(readPage, fork, signal);
  return planHandoff(messages, fork, prompt).text;
}
