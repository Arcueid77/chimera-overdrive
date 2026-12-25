import { runCli } from "./system.mjs";
import { readText, locate, saveText, listFiles, skills } from "./files.mjs";
import { realpath, mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";

async function execute(cwd, command, args, timeout=20000) {
  try {
    const {stdout,stderr}=await runCli({command,args:[]},args,{
      cwd,timeout,maxBuffer:8*1024*1024,env:{GIT_TERMINAL_PROMPT:"0",GH_PROMPT_DISABLED:"1",GIT_LITERAL_PATHSPECS:"1"}
    });
    return stdout||stderr||"";
  }catch(e){throw Error((e.stderr||e.message).replace(/https?:\/\/[^/\s]+@/g,"https://…@").slice(-1400));}
}
export const git=(cwd,...args)=>execute(cwd,"git",["--no-pager","-c","core.quotepath=false",...args]);
export async function repoRoot(cwd) {return realpath((await git(cwd,"rev-parse","--show-toplevel")).trim());}
export async function overview(cwd){
  const root=await repoRoot(cwd);
  const [branch,head,status,trees,log]=await Promise.all([
    git(root,"branch","--show-current"),
    git(root,"rev-parse","--verify","HEAD").catch(()=>""),
    git(root,"status","--porcelain=v1","--no-renames","-z","-uall"),
    git(root,"worktree","list","--porcelain","-z"),
    git(root,"log","-40","--format=%H%x09%s").catch(()=>"")
  ]);
  return {root,branch:branch.trim(),head:head.trim(),files:status.split("\0").filter(Boolean).map(line=>({
    name:line.slice(3),x:line[0],y:line[1]})),
    trees:trees.split("\0\0").filter(Boolean).map(t=>{const [dir,rev,ref]=t.split("\0");return {path:dir.slice(9),head:rev?.slice(5),branch:ref?.replace(/^branch refs\/heads\//,"")};}),
    commits:log.trim().split("\n").filter(Boolean).map(l=>({id:l.slice(0,40),title:l.slice(41)}))};
}
export async function isolate(cwd,base,head="HEAD"){
  const root=await repoRoot(cwd);
  if(head!=="HEAD"&&!/^[0-9a-f]{40,64}$/.test(head))throw Error("无效的提交。");
  const revision=(await git(root,"rev-parse","--verify",head+"^{commit}")).trim();
  await mkdir(base,{recursive:true});
  const target=await mkdtemp(path.join(base,"run-"));
  await git(root,"worktree","add","--detach","--",target,revision);
  return {cwd:target,head:revision};
}
export async function gitOperation(cwd,data,confirm){
  const {action,name,id}=data;
  const repo=await overview(cwd);
  const root=repo.root;
  const item=repo.files.find(f=>f.name===name);
  if(action==="git")return repo;
  if(action==="commitDiff"){
    if(!repo.commits.some(c=>c.id===id))throw Error("请选择当前提交。");
    return git(root,"show","--no-ext-diff","--no-textconv","--format=short",id,"--");
  }
  if(action==="diff"||action==="stage"||action==="unstage"){
    if(!item)throw Error("改动已更新，请刷新。");
    if(action==="stage"){await locate(root,name,true);await git(root,"add","--",name);}
    if(action==="unstage")await git(root,...(repo.head?["restore","--staged"]:["rm","--cached"]),"--",name);
    if(action==="diff"){
      if(item.x==="?")return (await readText(root,name)).text.split("\n").map(l=>"+"+l).join("\n");
      return git(root,"diff","--no-ext-diff","--no-textconv",...(data.staged?["--cached"]:[]),"--",name);
    }
    return overview(root);
  }
  if(action==="commit"){
    const files=repo.files.filter(f=>![" ","?"].includes(f.x));
    const title=String(data.title||"").trim();
    if(!title||!files.length)throw Error("请输入提交信息并暂存文件。");
    const tree=await git(root,"write-tree");
    await confirm("提交暂存的 "+files.length+" 个文件？",title+"\n"+files.map(f=>f.name).join("\n"));
    if(tree!==await git(root,"write-tree") || repo.head!==(await overview(root)).head)throw Error("暂存区或提交发生变化。");
    return git(root,"commit","-m",title);
  }
  if(action==="push"){
    if(!repo.branch)throw Error("当前为分离 HEAD，请先明确选择或创建分支。");
    await confirm("推送到 origin？",repo.branch+" · "+repo.head);
    return git(root,"push","--set-upstream","origin","refs/heads/"+repo.branch);
  }
  if(action==="branch"){
    const branch=String(data.branch||"").trim();
    if(!branch||branch.startsWith("-")||branch.startsWith("@"))throw Error("请输入新分支名。");
    await git(root,"check-ref-format","--branch",branch);
    await confirm("新建并切换 Git 分支？",root+"\n"+branch);
    return git(root,"switch","-c",branch);
  }
  if(action==="compare"){
    const other=repo.trees.find(t=>t.path===data.target);
    if(!other||!repo.head)throw Error("当前工作树不可用。");
    return git(other.path,"diff","--no-ext-diff","--no-textconv",repo.head,"--");
  }
  if(action==="integrate"){
    const other=repo.trees.find(t=>t.path===data.target);
    if(!other?.head||!repo.branch||repo.files.length||other.head===repo.head)throw Error("请在干净的目标分支上选择已独立提交的工作树。");
    if((await overview(other.path)).files.length)throw Error("请先在来源工作树提交剩余改动。");
    await confirm("仅快进合并到 "+repo.branch+"？",other.path+"\n"+other.head);
    return git(root,"merge","--ff-only",other.head);
  }
  if(action==="prList"){
    const query=async args=>JSON.parse(await execute(root,"gh",args));
    const [prs,runs,issues]=await Promise.all([
      query(["pr","list","--limit","30","--json","number,title,headRefName,url,isDraft,reviewDecision,mergeable"]),
      query(["run","list","--limit","16","--json","databaseId,displayTitle,status,conclusion,url,headBranch"]).catch(()=>null),
      query(["issue","list","--limit","25","--json","number,title,url"]).catch(()=>null)]);
    return {prs,runs,issues};
  }
  if(action==="prCreate"){
    if(!data.title?.trim()||!repo.branch)throw Error("请输入 PR 标题并确认当前分支。");
    await confirm("在 GitHub 创建 PR？",repo.branch+"\n"+data.title+"\n"+data.body);
    return execute(root,"gh",["pr","create","--head",repo.branch,"--title",data.title,"--body",data.body||""]);
  }
  if(!Number.isSafeInteger(id)||id<=0)throw Error("无效的操作或编号。");
  if(action==="prDiff")return execute(root,"gh",["pr","diff",String(id)]);
  if(action==="runLog")return execute(root,"gh",["run","view",String(id),"--log-failed"]);
  if(action==="rerun"){
    await confirm("在 GitHub 重新运行失败的作业？",String(id));
    return execute(root,"gh",["run","rerun",String(id),"--failed"]);
  }
  if(action==="prComment"&&data.body?.trim()){
    await confirm("发布 PR 评审评论？","#"+id+"\n"+data.body);
    return execute(root,"gh",["pr","review",String(id),"--comment","--body",data.body]);
  }
  if(action==="prMerge"){
    const sha=(await execute(root,"gh",["pr","view",String(id),"--json","headRefOid","--jq",".headRefOid"])).trim();
    await confirm("将 PR #"+id+" 合入目标分支？",sha);
    return execute(root,"gh",["pr","merge",String(id),"--squash","--match-head-commit",sha]);
  }
  throw Error("不支持的操作。");
}

export async function projectOperation(cwd,data,confirm) {
  switch(data.action) {
    case "find":return listFiles(cwd,data.q,75);
    case "files":return listFiles(cwd,data.q);
    case "read":return readText(cwd,data.name);
    case "write":return saveText(cwd,data);
    case "skills":return skills(cwd);
    default:return gitOperation(cwd,data,confirm);
  }
}
