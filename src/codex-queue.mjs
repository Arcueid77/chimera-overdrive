import { desktopCodexExecutable, executable, runCli } from "./system.mjs";

const capabilities = new Map();

async function supportsQueue(cli, cwd, signal) {
  const key = JSON.stringify(cli);
  const prior = capabilities.get(key);
  if (prior && Date.now() - prior.checked < 60_000) return prior.supported;
  let supported = false;
  try {
    const { stdout } = await runCli(cli, ["queue", "--help"], { cwd, signal, timeout: 5000 });
    supported = stdout.includes("--thread") && stdout.includes("--message");
  } catch { signal?.throwIfAborted(); }
  capabilities.set(key, { supported, checked: Date.now() });
  return supported;
}

export async function queueExecutable(cwd, signal) {
  const cli = executable("codex");
  if (cli && await supportsQueue(cli, cwd, signal)) return cli;
  const desktop = await desktopCodexExecutable();
  if (desktop && await supportsQueue(desktop, cwd, signal)) return desktop;
  return null;
}

export async function enqueueCodex(cli, entry, prompt, signal) {
  // CreateProcessW limits the complete command line to 32767 UTF-16 units.
  const args = ["queue", "--thread=" + entry.nativeId, "--message=" + prompt];
  const length = [cli.command, ...cli.args, ...args].reduce((size, item) => size + item.length +
    (item.match(/["\\]/g)?.length || 0) + 3, 0);
  if (process.platform === "win32" && length >= 32767) throw new Error("文字超过 Windows 队列命令的长度，请分成两条发送。");
  const env = entry.scope ? { CODEX_HOME: entry.scope } : {};
  const { stdout } = await runCli(cli, args, { cwd: entry.cwd, env, signal, timeout: 18000 });
  const receipt = stdout.match(/queued message\s+([\w-]+)/i)?.[1] || "";
  return receipt;
}
