import { existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

export const agents = {
  claude: { name: "Claude Code", glyph: "✳", color: "copper" },
  codex: { name: "Codex", glyph: "◎", color: "jade" },
  opencode: { name: "OpenCode", glyph: "{ }", color: "blue" },
  agy: { name: "Antigravity", glyph: "✦", color: "purple" },
  gemini: { name: "Gemini CLI", glyph: "◇", color: "violet" },
  kimi: { name: "Kimi Code", glyph: "◐", color: "blue" },
  minimax: { name: "MiniMax Code", glyph: "M", color: "copper" },
  copilot: { name: "GitHub Copilot", glyph: "⊙", color: "jade" },
};

export const home = homedir();
export const claudeRetentionDays = 36_500;
const win = process.platform === "win32";
export const windowsPowerShell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const names = {
  claude: "claude", codex: "codex", opencode: "opencode", agy: "agy", gemini: "gemini", kimi: "kimi",
  minimax: "mcode", copilot: "copilot",
};

export function identity(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

export function directory(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  let name = value.trim();
  if (/^\\\\\?\\UNC\\/i.test(name)) name = "\\\\" + name.slice(8);
  else if (name.startsWith("\\\\?\\")) name = name.slice(4);
  if (win && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(name)) {
    return name.startsWith("/") ? path.posix.normalize(name) : "";
  }
  if (!path.isAbsolute(name)) return "";
  const normalized = path.normalize(name);
  return normalized.length > path.parse(normalized).root.length
    ? normalized.replace(/[\\/]+$/, "")
    : normalized;
}

export const directoryKey = (value) => win ? directory(value).toLowerCase() : directory(value);
export const projectId = (value) => identity(directoryKey(value));
export const sessionKey = (agent, scope, nativeId) => agent + ":" + identity(scope + "\n" + nativeId);

export function projectName(cwd) {
  return (cwd.startsWith("/") ? path.posix : path).basename(cwd) || cwd;
}

export function isDirectory(cwd) {
  if (!cwd || (win && /^\/[^/]/.test(cwd))) return false;
  try { return statSync(cwd).isDirectory(); } catch { return false; }
}

const npmRoot = win
  ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "node_modules")
  : path.join(home, ".npm-global", "lib", "node_modules");
const suffix = win ? ".exe" : "";
const platformArch = process.arch === "arm64" ? "arm64" : "x64";
const rustTarget = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";

function namedFile(name) {
  return (process.env.PATH || "").split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.join(entry.replace(/^"|"$/g, ""), name))
    .find((file) => {
      try { return statSync(file).isFile(); } catch { return false; }
    });
}

export function executable(agent) {
  if (!Object.hasOwn(names, agent)) return null;
  const name = names[agent];
  const cli = name + suffix;
  const known = {
    claude: [path.join(npmRoot, "@anthropic-ai", "claude-code", "bin", cli)],
    codex: [path.join(npmRoot, "@openai", "codex", "node_modules", "@openai", "codex-win32-" + platformArch,
      "vendor", rustTarget, "bin", cli)],
    opencode: [path.join(npmRoot, "opencode-ai", "bin", cli),
      path.join(npmRoot, "opencode-ai", "node_modules", "opencode-windows-" + platformArch, "bin", cli)],
    agy: [path.join(process.env.LOCALAPPDATA || home, "agy", "bin", cli)],
    gemini: [],
    kimi: [path.join(home, ".kimi-code", "bin", cli)],
    minimax: [],
    copilot: win ? [
      path.join(process.env.LOCALAPPDATA || home, "Microsoft", "WinGet", "Links", cli),
      path.join(process.env.LOCALAPPDATA || home, "Microsoft", "WinGet", "Packages",
        "GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe", cli),
    ] : [],
  };
  const explicit = process.env["AGENT_WORKBENCH_" + agent.toUpperCase() + "_EXECUTABLE"];
  const found = [explicit, ...known[agent], path.join(home, ".local", "bin", cli), namedFile(cli)]
    .find((file) => file && existsSync(file));
  if (found) return { command: found, args: [] };

  // npm's PowerShell and cmd shims route to the same JavaScript entry point.
  // Run that entry point directly so a prompt or filename never enters a shell.
  const npmEntry = {
    codex: "@openai/codex/bin/codex.js",
    gemini: "@google/gemini-cli/dist/index.js",
    kimi: "@moonshot-ai/kimi-code/dist/main.mjs",
    minimax: "@minimax-ai/code/cli.js",
    copilot: "@github/copilot/npm-loader.js",
  }[agent];
  const js = npmEntry && path.join(npmRoot, npmEntry);
  const node = namedFile("node" + suffix);
  if (node && js && existsSync(js)) return { command: node, args: [js] };

  if (win && agent === "minimax") {
    // The Windows installer selects the current MiniMax release through its PowerShell launcher.
    const launcher = namedFile("mcode.ps1") || path.join(home, ".minimax-code", "mcode.ps1");
    if (existsSync(launcher) && existsSync(windowsPowerShell)) {
      return { command: windowsPowerShell, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", launcher] };
    }
  }
  return null;
}

export function uniqueHomes(...items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item) return false;
    const key = path.resolve(item).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function numberTime(value) {
  const numeric = typeof value === "string" && /^\d{9,20}$/.test(value) ? Number(value) : value;
  if (typeof numeric === "number" && Number.isFinite(numeric)) {
    if (numeric >= 100_000_000_000_000_000) return Math.floor(numeric / 1_000_000);
    if (numeric >= 100_000_000_000_000) return Math.floor(numeric / 1000);
    return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  }
  return typeof value === "string" ? Date.parse(value) || 0 : 0;
}

export function previewText(source, limit = 110) {
  if (typeof source !== "string") return "";
  return source.replace(/\s+/g, " ").trim().slice(0, limit);
}

export function safeError(error, secretValues = []) {
  let detail = error?.message || String(error || "操作未完成");
  for (const secret of secretValues) if (secret?.length > 3) detail = detail.split(secret).join("[已隐藏]");
  return detail
    .replace(/\b(?:sk-(?:ant-)?|gh[opusr]_|AIza)[A-Za-z0-9_-]{10,}\b/g, "[已隐藏]")
    .replace(/\b(Bearer\s+)[^\s,;"']+/gi, "$1[已隐藏]")
    .slice(0, 800);
}
