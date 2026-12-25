import path from "node:path";
import { readdir, lstat, readFile, realpath, open, link, unlink, rename } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { home } from "./system.mjs";

const ignore = new Set([".git","node_modules","target","dist","__pycache__",".venv","vendor",".next",".cache","build"]);
const unsafe = /(^|[\\/])(?:\.git|\.env(?:\..*)?|\.ssh|\.gnupg|\.npmrc|\.pypirc|\.aws|\.kube|\.netrc|id_rsa|id_ed25519|[^\\/]*\.(?:key|pem|pfx))([\\/]|$)/i;
export async function locate(cwd, name, create = false) {
  if(typeof name!=="string" || !name || unsafe.test(name) || path.isAbsolute(name) || /[:\0]/.test(name)
    || name.split(/[\\/]/).some(p=>!p || p==="." || p===".." || p.endsWith(" ") || p.endsWith("."))) throw Error("请选择项目中的普通文件。");
  const root=await realpath(cwd);
  let file=root;
  for (const part of name.split(/[\\/]/)) {
    file=path.join(file,part);
    const st=await lstat(file).catch(e=>{if(e.code!=="ENOENT") throw e;return null;});
    if(st?.isSymbolicLink())throw Error("不跟随符号链接。");
    if(!st && !(create && file===path.resolve(root,name)))throw Error("文件已不存在。");
  }
  return file;
}
export async function listFiles(cwd, q="", limit=2000) {
  const result=[], dirs=[""];
  const find=String(q).toLowerCase();
  let visited=0;
  for (const dir of dirs) {
    if(++visited>3500)break;
    const items=await readdir(path.join(cwd,dir),{withFileTypes:true}).catch(()=>[]);
    for(const f of items){
      if(ignore.has(f.name)||unsafe.test(f.name)||f.isSymbolicLink())continue;
      const relative=dir?dir+"/"+f.name:f.name;
      if(f.isDirectory())dirs.push(relative);
      else if(f.isFile()&&relative.toLowerCase().includes(find))result.push(relative);
      if(result.length>=limit)return result;
    }
  }
  return result;
}
export async function readText(cwd, name) {
  const file=await locate(cwd,name);
  const meta=await lstat(file);
  if(!meta.isFile()||meta.size>1500000||meta.nlink>1)throw Error("只可编辑 1.5 MB 以内的独立文本文件。");
  const data=await readFile(file);
  const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(data);
  if(text.includes("\0"))throw Error("无法编辑二进制文件。");
  return {name,text,mode:meta.mode,hash:createHash("sha256").update(data).digest("hex")};
}
export async function saveText(cwd,{name,text,hash}){
  if(typeof text!=="string"||Buffer.byteLength(text)>1500000)throw Error("文件过大。");
  const file=await locate(cwd,name,!hash);
  const prev=hash&&await readText(cwd,name);
  if(hash&&hash!==prev.hash)throw Error("外部已修改此文件，请重新打开后合并。");
  const tmp=path.join(path.dirname(file),".chimera-"+randomUUID());
  const handle=await open(tmp,"wx",prev?.mode??0o600);
  try{
    try{await handle.writeFile(text);await handle.sync();}finally{await handle.close();}
    if(!hash)await link(tmp,file);
    else{
      if((await readText(cwd,name)).hash!==hash)throw Error("文件已变动。");
      await rename(tmp,file);
    }
  }finally{await unlink(tmp).catch(()=>{});}
  return readText(cwd,name);
}
export async function skills(cwd) {
  const output=[];
  for (const base of new Set([cwd,home])) {
    for (const root of [".agents/skills",".claude/skills",".codex/skills",".kimi/skills"]) {
      const dir=await locate(base,root).catch(()=>null);
      if(!dir)continue;
      for(const item of (await readdir(dir,{withFileTypes:true})).slice(0,150)){
        if(!item.isDirectory())continue;
        const name=root+"/"+item.name+"/SKILL.md";
        const data=await readText(base,name).catch(()=>null);
        if(!data)continue;
        output.push({name:item.name,path:path.join(base,name),description:data.text.match(/^description:\s*(.+)$/m)?.[1]?.slice(0,200)||name});
      }
    }
  }
  return output;
}
