import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(root, "dist");
await mkdir(output, { recursive: true });
const locations = await packager({
  dir: root, out: output, platform: "win32", arch: "x64",
  name: "AgentWorkbench", executableName: "AgentWorkbench",
  appVersion: "0.1.0", electronVersion: "45.5.0",
  icon: path.join(root, "assets", "workbench.ico"),
  asar: { unpack: "**/*.{exe,dll}" },
  prune: true, overwrite: false,
  ignore: [/^\/dist(?:\/|$)/, /^\/scripts(?:\/|$)/, /^\/\.git(?:\/|$)/,
    /^\/node_modules\/@anthropic-ai\/claude-agent-sdk-(?:win32|darwin|linux)[^/]*(?:\/|$)/],
  win32metadata: { ProductName: "会话工作台", FileDescription: "会话工作台", InternalName: "AgentWorkbench" },
});
for (const location of locations) process.stdout.write(path.join(location, "AgentWorkbench.exe") + "\n");
