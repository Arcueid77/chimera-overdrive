import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const attachmentLimit = 16;
const clipboardLimit = 16 * 1024 * 1024;
const inlineLimit = 4 * 1024 * 1024;
const imageExtensions = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const imageSuffix = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };
const attachmentMarker = "\n\n本轮本机附件路径\n";
const previewLimit = 16 * 1024 * 1024;

export function attachmentRefs(items) {
  if (!Array.isArray(items)) return [];
  const refs = new Map();
  for (const item of items) {
    const value = typeof item === "string" ? item : item?.path;
    if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0")) continue;
    const file = path.normalize(value);
    refs.set(process.platform === "win32" ? file.toLowerCase() : file, {
      path: file, name: path.basename(file), mimeType: imageExtensions[path.extname(file).toLowerCase()] || "",
    });
    if (refs.size === attachmentLimit) break;
  }
  return [...refs.values()];
}

function imageMime(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a$/.test(buffer.toString("ascii", 0, 6))) return "image/gif";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "";
}

export async function saveClipboardImage(root, input) {
  if (!(input.data instanceof Uint8Array) || !input.data.byteLength || input.data.byteLength > clipboardLimit) {
    throw new Error("剪贴板图片需小于 16 MB。可以保存为文件并附加路径。");
  }
  const bytes = Buffer.from(input.data);
  const type = imageMime(bytes);
  if (!type) throw new Error("请选择 PNG、JPEG、GIF 或 WebP 图片。");
  const folder = path.join(root, "attachments");
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, "截图-" + randomUUID().slice(0, 12) + imageSuffix[type]);
  await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
  return attachmentRefs([file])[0];
}

export async function verifyAttachments(items) {
  return Promise.all(attachmentRefs(items).map(async (item) => {
    const info = await stat(item.path).catch(() => null);
    if (!info?.isFile()) throw new Error("附件当前不可读取 · " + item.name);
    return { ...item, size: info.size };
  }));
}

export async function inlineImages(items = []) {
  const images = [];
  let used = 0;
  for (const item of items) {
    if (!item.mimeType || item.size > inlineLimit || used + item.size > 3 * inlineLimit) continue;
    const handle = await open(item.path, "r");
    let bytes;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > inlineLimit || used + info.size > 3 * inlineLimit) continue;
      bytes = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== bytes.length) continue;
    } finally { await handle.close(); }
    const mimeType = imageMime(bytes);
    if (!mimeType || bytes.length > inlineLimit || used + bytes.length > 3 * inlineLimit) continue;
    images.push({ path: item.path, mimeType, data: bytes.toString("base64") });
    used += bytes.length;
  }
  return images;
}

export function promptWithAttachments(prompt, items = []) {
  return items.length ? prompt + attachmentMarker + JSON.stringify(items.map((item) => item.path)) : prompt;
}

export function displayAttachments(text) {
  const boundary = typeof text === "string" ? text.lastIndexOf(attachmentMarker) : -1;
  if (boundary < 0) return { text };
  try {
    const raw = text.slice(boundary + attachmentMarker.length);
    const newline = raw.indexOf("\n");
    const encoded = newline < 0 ? raw : raw.slice(0, newline);
    const tail = newline < 0 ? "" : raw.slice(newline);
    const attachments = attachmentRefs(JSON.parse(encoded));
    if (!attachments.length) return { text };
    // Codex adds empty image wrappers around its native image blocks in the transcript.
    const nativeImageTags = /^(?:\s*<image\b[^>]*>\s*<\/image>\s*)+$/i.test(tail);
    return { text: text.slice(0, boundary) + (nativeImageTags ? "" : tail), attachments };
  } catch { return { text }; }
}

export function resolveReference(href, cwd = "") {
  if (typeof href !== "string" || !href.trim() || href.length > 4096 || /[\0\r\n]/.test(href)) throw new Error("无法识别这条引用。");
  if (/^https?:\/\//i.test(href)) return { kind: "web", url: new URL(href).href };
  let file = href;
  let line = 0;
  const fragment = /#L?(\d+)(?:-L?\d+)?$/i.exec(file);
  if (fragment) { line = Number(fragment[1]); file = file.slice(0, fragment.index); }
  if (/^file:/i.test(file)) {
    const url = new URL(file);
    if (url.hostname && url.hostname !== "localhost") throw new Error("请选择本机文件引用。");
    file = fileURLToPath(url);
  } else {
    try { file = decodeURIComponent(file); } catch { /* An existing local percent sign is valid. */ }
  }
  const suffix = /^(.*?):(\d+)(?::\d+)?$/.exec(file);
  if (suffix) { file = suffix[1]; line ||= Number(suffix[2]); }
  if (/^[a-z][a-z0-9+.-]*:/i.test(file) && !/^[a-z]:[\\/]/i.test(file)) throw new Error("该引用类型当前不可打开。");
  if (!path.isAbsolute(file) && !cwd) throw new Error("相对文件引用需要原工作目录。");
  const resolved = path.resolve(cwd || path.parse(file).root, file);
  if (/^(?:\\\\|\/\/)/.test(resolved)) throw new Error("请选择本机文件引用。");
  return { kind: "file", path: resolved, line: Number.isSafeInteger(line) ? line : 0 };
}

export async function previewReference(reference) {
  const info = await stat(reference.path).catch(() => null);
  if (!info) throw new Error("找不到引用的本机文件。");
  if (info.isDirectory()) return { ...reference, rows: [], directory: true };
  if (!info.isFile()) throw new Error("该引用当前无法预览。");
  const handle = await open(reference.path, "r");
  const sample = Buffer.alloc(512);
  let bytesRead;
  try { ({ bytesRead } = await handle.read(sample, 0, sample.length, 0)); }
  finally { await handle.close(); }
  const utf16 = sample[0] === 255 && sample[1] === 254;
  if (!utf16 && sample.subarray(0, bytesRead).includes(0)) return { ...reference, rows: [], binary: true };
  const first = Math.max(1, reference.line - 22);
  const stream = createReadStream(reference.path, { encoding: utf16 ? "utf16le" : "utf8", end: previewLimit - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const rows = [];
  let number = 0;
  try {
    for await (const text of lines) {
      number++;
      if (number >= first) rows.push({ number, text: text.slice(0, 4000) });
      if (rows.length === 45) break;
    }
  } finally { lines.close(); stream.destroy(); }
  return { ...reference, rows, limited: reference.line > number || info.size > previewLimit };
}
