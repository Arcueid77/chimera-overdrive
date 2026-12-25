import { chmod, mkdir, mkdtemp, readFile, writeFile, copyFile, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const dist = path.join(root, "dist");
const platform = process.platform, arch = process.arch;
const mac = platform === "darwin", win = platform === "win32";
const name = mac ? pkg.productName : "AgentWorkbench";
const run = (bin, args) => execFileSync(bin,args,{cwd:root,stdio:"inherit",windowsHide:true});
await mkdir(dist, { recursive: true });
const output = await mkdtemp(path.join(dist, "portable-" + pkg.version + "-"));
const [folder] = await packager({
  dir: root, out: output, platform, arch, name, executableName:name,
  appBundleId:"io.github.arcueid77.chimera-overdrive",
  appVersion: pkg.version, electronVersion: pkg.devDependencies.electron,
  ...(win ? { icon:path.join(root,"assets","workbench.ico") } : {}),
  asar: { unpack:"**/*.{exe,dll,node,so,dylib}", unpackDir:"node_modules/@lydell" },
  prune:true, overwrite:false,
  ignore:[/^\/(?!ui(?:\/|$)|assets(?:\/|$)|src(?:\/|$)|node_modules(?:\/|$)|package\.json$|LICENSE$).+/,
    /^\/node_modules\/@anthropic-ai\/claude-agent-sdk-(?:win32|darwin|linux)[^/]*(?:\/|$)/],
  win32metadata: { ProductName:pkg.productName, FileDescription:pkg.productName, InternalName:name },
});
const bundle = path.join(folder,name+".app");
const exe = mac ? path.join(bundle,"Contents","MacOS",name) : path.join(folder,name+(win?".exe":""));
const resources = mac ? path.join(bundle,"Contents","Resources") : path.join(folder,"resources");
await access(exe);
await access(path.join(resources,"app.asar.unpacked","node_modules","@lydell","node-pty-"+platform+"-"+arch,"lib","index.js"));
await copyFile(path.join(root,"LICENSE"),path.join(folder,"LICENSE-Chimera.txt"));
await writeFile(path.join(dist,"executable.txt"),exe);
console.log(exe);
if(process.argv.includes("--archive")){
  const dir=path.join(dist,"release");
  await mkdir(dir,{recursive:true});
  const prefix=path.join(dir,"Chimera-Overdrive-"+pkg.version+"-"+platform+"-"+arch);
  if(mac){
    const helper=path.join(resources,"app.asar.unpacked","node_modules","@lydell","node-pty-darwin-"+arch,"prebuilds","darwin-"+arch,"spawn-helper");
    await chmod(helper,0o755);
    run("codesign",["--force","--deep","--sign","-",bundle]);
    run("codesign",["--verify","--deep","--strict",bundle]);
    run("ditto",["-c","-k","--keepParent",bundle,prefix+".zip"]);
  }
  else if(win){
    run("tar.exe",["-a","-c","-f",prefix+".zip","-C",folder,"."]);
    if(arch!=="x64")throw Error("Installer build requires a Windows x64 runner");
    // Only installed copies should offer in-place upgrades.
    await writeFile(path.join(resources,"app-update.yml"),"provider: github\nowner: Arcueid77\nrepo: chimera-overdrive\nupdaterCacheDirName: chimera-overdrive-updater\n");
    const cli=createRequire(import.meta.url).resolve("electron-builder/cli.js");
    run(process.execPath,[cli,"--win","nsis","--x64","--prepackaged",folder,"--publish","never"]);
  }else run("tar",["-czf",prefix+".tar.gz","-C",folder,"."]);
}
