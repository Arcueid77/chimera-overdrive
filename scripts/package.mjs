import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const dist = path.join(root, "dist");
await mkdir(dist, { recursive: true });
const output = await mkdtemp(path.join(dist, "portable-" + pkg.version + "-"));
const locations = await packager({
  dir: root, out: output, platform: "win32", arch: "x64",
  name: "AgentWorkbench", executableName: "AgentWorkbench",
  appVersion: pkg.version, electronVersion: pkg.devDependencies.electron,
  icon: path.join(root, "assets", "workbench.ico"),
  asar: { unpack: "**/*.{exe,dll}" },
  prune: true, overwrite: false,
  ignore: [/^\/dist(?:\/|$)/, /^\/scripts(?:\/|$)/, /^\/\.git(?:\/|$)/,
    /^\/node_modules\/@anthropic-ai\/claude-agent-sdk-(?:win32|darwin|linux)[^/]*(?:\/|$)/],
  win32metadata: { ProductName: "会话工作台", FileDescription: "会话工作台", InternalName: "AgentWorkbench" },
});
for (const location of locations) process.stdout.write(path.join(location, "AgentWorkbench.exe") + "\n");
