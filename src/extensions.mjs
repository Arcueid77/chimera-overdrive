import path from "node:path";
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { agents, customCommands, projectId, executable, runCli, safeError } from "./system.mjs";
import { acpAgents } from "./adapters/acp.mjs";
import { RpcProcess } from "./rpc.mjs";
import { skills } from "./files.mjs";

export function registerCustom(item){
  if(!/^custom-[0-9a-f-]{36}$/.test(item.id))throw Error("无效的 Agent。");
  agents[item.id]={name:item.name,glyph:"◇",color:"blue",executionModes:item.modes.map(id=>({id,label:id,description:"使用 ACP 模式 "+id}))};
  customCommands.set(item.id,{command:item.command,args:item.args});
  if(!acpAgents.includes(item.id))acpAgents.push(item.id);
}
export function readConfig(db,cwd) {
  return db.get("extensions:"+projectId(cwd),{mcp:[],prompts:[],prices:[],budget:0});
}
export function agentTools(db,cwd,agent) {
  const servers=readConfig(db,cwd).mcp.filter(s=>s.enabled && (!s.agent||s.agent===agent));
  const mcpServers=servers.map(({name,command,args})=>({name,command,args,env:[]}));
  const sdk=Object.fromEntries(servers.map(({name,command,args})=>[name,{command,args}]));
  const args=servers.flatMap(s=>["-c","mcp_servers."+s.name+".command="+JSON.stringify(s.command),
    "-c","mcp_servers."+s.name+".args="+JSON.stringify(s.args)]);
  return {mcpServers,sdk,args};
}
export async function probeServer(kind,spec,cwd){
  const rpc=new RpcProcess(spec,[],{cwd});
  try{
    if(kind==="acp"){
      const init=await rpc.call("initialize",{protocolVersion:1,clientCapabilities:{},clientInfo:{name:"chimera",version:"0.9.0"}},12000);
      return {name:init.agentInfo?.name||spec.name,capabilities:init.agentCapabilities||{}};
    }
    await rpc.call("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"chimera",version:"0.9.0"}},12000);
    rpc.notify("notifications/initialized",{});
    const tools=await rpc.call("tools/list",{},12000);
    return tools.tools?.map(t=>t.name)||[];
  }finally{await rpc.shutdown();}
}
const str=(value,max=100)=>typeof value==="string"?value.trim().slice(0,max):"";
const number=x=>Number.isFinite(+x)&&+x>=0?+x:0;
export async function manage(wb,cwd,data,confirm){
  const db=wb.dispatch;
  const custom=db.get("acp");
  const config=readConfig(db,cwd);
  const save=()=>db.set("extensions:"+projectId(cwd),config);
  const kind=data.kind;
  if(data.action==="skills")return [...config.prompts,...await skills(cwd)];
  if(data.action==="pricing"){
    const model=str(data.model,240);
    if(model)config.prices=[...config.prices.filter(p=>p.model!==model),{model,input:number(data.input),output:number(data.output)}];
    config.budget=number(data.budget);
    return save();
  }
  if(data.action==="diagnose"){
    const cli=executable(data.agent);
    if(!cli)throw Error("没有定位到此 CLI。");
    if(customCommands.has(data.agent))return probeServer("acp",cli,cwd);
    const out=await runCli(cli,["--version"],{cwd,timeout:6000});
    return safeError(out.stdout||out.stderr);
  }
  if(data.action==="extensionRemove"){
    if(kind==="acp"){
      if(wb.runningCount)throw Error("请在轮次结束后调整 Agent。");
      if(!custom.some(c=>c.id===data.id))throw Error("找不到 Agent。");
      db.set("acp",custom.filter(c=>c.id!==data.id));
      customCommands.delete(data.id);
      const idx=acpAgents.indexOf(data.id);
      if(idx>=0)acpAgents.splice(idx,1);
      // Keep labels for archived sessions until restart.
      wb.publish("catalog",null);
    }else if(["mcp","prompts"].includes(kind)){
      config[kind]=config[kind].filter(m=>m.id!==data.id);save();
    }
    return;
  }
  if(data.action==="extensionAdd"){
    const name=str(data.name);
    if(!name)throw Error("请填写名称。");
    const id=randomUUID();
    if(kind==="prompts"){
      const prompt=str(data.prompt,16000);
      if(!prompt||!/^[-\p{L}\d_]+$/u.test(name))throw Error("命令名只能含文字、数字、短横线和下划线。");
      config.prompts=[{id,name,prompt,description:prompt.slice(0,80)},...config.prompts.filter(p=>p.name!==name)];
      return save();
    }
    const command=str(data.command,2000);
    const args=data.args || [];
    if(!path.isAbsolute(command)||!(await stat(command)).isFile())throw Error("请输入可信可执行文件的完整路径。");
    if(!Array.isArray(args)||args.some(arg=>typeof arg!=="string"||arg.includes("\0")))throw Error("参数请使用 JSON 字符串数组。");
    if(!["mcp","acp"].includes(kind))throw Error("未知扩展。");
    if(kind==="mcp"&&!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name))throw Error("MCP 名称使用英文字母、数字、短横线和下划线。");
    await confirm("信任并运行本地 "+kind.toUpperCase()+" 程序？",command+"\n"+JSON.stringify(args)+"\n程序可访问本机文件和环境变量。参数以明文保存在本机，请勿填写密钥。");
    const spec={id,name,command,args};
    if(kind==="acp"){
      const item={...spec,id:"custom-"+id,modes:str(data.modes,500).split(",").map(s=>s.trim()).filter(Boolean)};
      await probeServer(kind,item,cwd);
      db.set("acp",[...custom,item]);registerCustom(item);wb.publish("catalog",null);
      void wb.refreshAgent(item.id,true);
      return;
    }
    const agent=Object.hasOwn(agents,data.agent)?data.agent:"";
    config.mcp=[...config.mcp.filter(s=>s.name!==name),{...spec,agent,enabled:true}];save();return;
  }
  if(data.action==="extensionTest"||data.action==="extensionToggle"){
    const spec=config.mcp.find(s=>s.id===data.id);
    if(!spec)throw Error("找不到服务。");
    if(data.action==="extensionTest")return probeServer("mcp",spec,cwd);
    spec.enabled=!spec.enabled;return save();
  }
  return {...config,custom,skills:await skills(cwd)};
}
