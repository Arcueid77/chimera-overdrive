import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const agents = {
  claude: {
    name: "Claude Code", glyph: "✳", color: "copper",
    executionModes: [
      { id: "default", label: "默认审批", description: "使用 Claude Code 的默认审批方式。" },
      { id: "acceptEdits", label: "接受编辑", description: "自动接受文件编辑，其他工具按权限规则确认。" },
      { id: "auto", label: "自动", description: "由 Claude Code 评估工具调用并决定是否批准。" },
      { id: "plan", label: "计划", description: "先调研并制定计划，再由你决定是否执行。" },
    ],
  },
  codex: {
    name: "Codex", glyph: "◎", color: "jade",
    executionModes: [
      { id: "read-only", label: "只读", description: "使用只读沙盒，禁用权限提升请求。" },
      { id: "workspace-write", label: "工作区写入", description: "在沙盒内读写工作区，额外权限按需确认。" },
      { id: "auto", label: "工作区自动", description: "在工作区沙盒内执行，超出沙盒权限的操作会被拦截。" },
    ],
  },
  opencode: {
    name: "OpenCode", glyph: "{ }", color: "blue",
    executionModes: [
      { id: "build", label: "构建", description: "使用 OpenCode 的 Build Agent 和已配置的权限规则。" },
      { id: "plan", label: "计划", description: "使用 OpenCode 的 Plan Agent 调研和规划。" },
    ],
  },
  agy: {
    name: "Antigravity", glyph: "✦", color: "purple",
    executionModes: [
      { id: "default", label: "默认审批", description: "按照 Antigravity 的权限设置确认编辑和命令。" },
      { id: "accept-edits", label: "接受编辑", description: "自动接受工作区内的文件改动，命令按权限规则确认。" },
      { id: "auto", label: "自动", description: "自动处理工作区编辑和安全命令，风险操作仍需确认。" },
      { id: "plan", label: "计划", description: "先分析任务并制定计划。" },
    ],
  },
  gemini: {
    name: "Gemini CLI", glyph: "◇", color: "violet",
    executionModes: [
      { id: "default", label: "默认审批", description: "按 Gemini CLI 的默认策略确认工具调用。" },
      { id: "auto_edit", label: "接受编辑", description: "自动批准编辑工具，其他工具按策略确认。" },
      { id: "plan", label: "计划", description: "在 Gemini CLI 的只读计划模式下工作。" },
    ],
  },
  kimi: {
    name: "Kimi Code", glyph: "◐", color: "blue",
    executionModes: [
      { id: "default", label: "默认审批", description: "由 Kimi Code 按权限规则请求确认。" },
      { id: "auto", label: "自动", description: "由 Kimi Code 自动处理可自动批准的操作。" },
      { id: "plan", label: "计划", description: "在 Kimi Code 的只读计划模式下工作。" },
    ],
  },
  minimax: {
    name: "MiniMax Code", glyph: "M", color: "copper",
    executionModes: [
      { id: "default", label: "默认审批", description: "从计划模式切回执行，并使用 MiniMax Code 的 Ask 策略。" },
      { id: "auto", label: "自动", description: "从计划模式切回执行，并使用 MiniMax Code 的 Auto 审批策略。" },
      { id: "plan", label: "计划", description: "先调研并拟定实施计划。" },
    ],
  },
  copilot: {
    name: "GitHub Copilot", glyph: "⊙", color: "jade",
    executionModes: [
      { id: "agent", label: "交互", description: "使用普通 Agent 模式，工具调用按 Copilot 的权限设置处理。" },
      { id: "accept-edits", label: "接受编辑", description: "通过 Copilot 的工具规则预先允许文件编辑。" },
      { id: "plan", label: "计划", description: "使用 Copilot 的 Plan 模式。" },
    ],
  },
};

export function isExecutionMode(agent, value) {
  return value === "" || !!agents[agent]?.executionModes?.some((mode) => mode.id === value);
}

export const home = homedir();
export const maxPromptLength = 60000;
export const claudeRetentionDays = 36_500;
export const agyDesktopDataDir = "antigravity";
const win = process.platform === "win32";
export const windowsPowerShell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const execFileAsync = promisify(execFile);
export function runCli(spec, args, { cwd, env = {}, remove = [], signal, timeout = 8000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  const variables = { ...process.env, ...env };
  for (const key of remove) delete variables[key];
  return execFileAsync(spec.command, [...spec.args, ...args], {
    cwd, env: variables, signal, timeout, maxBuffer, encoding: "utf8", windowsHide: true,
  });
}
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

export function namedFile(name, accept = () => true) {
  return (process.env.PATH || "").split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.join(entry.replace(/^"|"$/g, ""), name))
    .find((file) => {
      if (!accept(file)) return false;
      try { return statSync(file).isFile(); } catch { return false; }
    });
}

export async function desktopCodexExecutable() {
  if (!win) return null;
  const onPath = namedFile("codex.exe", (file) => /\\OpenAI\.Codex_[^\\]+\\app\\resources\\codex\.exe$/i.test(file));
  if (onPath) return { command: onPath, args: [] };
  try {
    const { stdout } = await execFileAsync(windowsPowerShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 -ExpandProperty InstallLocation",
    ], { encoding: "utf8", windowsHide: true, timeout: 12000 });
    const install = stdout.trim();
    if (!path.isAbsolute(install)) return null;
    const command = path.join(install, "app", "resources", "codex.exe");
    return statSync(command).isFile() ? { command, args: [] } : null;
  } catch { return null; }
}

export const customCommands = new Map();
export function executable(agent) {
  if(customCommands.has(agent)) return customCommands.get(agent);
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

export function safeError(error, secretValues = [], limit = 800) {
  let detail = error?.message || String(error || "操作未完成");
  for (const secret of secretValues) if (secret?.length > 3) detail = detail.split(secret).join("[已隐藏]");
  return detail
    .replace(/\b(?:sk-(?:ant-)?|gh[opusr]_|AIza)[A-Za-z0-9_-]{10,}\b/g, "[已隐藏]")
    .replace(/\b(Bearer\s+)[^\s,;"']+/gi, "$1[已隐藏]")
    .slice(0, limit);
}
