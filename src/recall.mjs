import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import os from "node:os";
import { identity, namedFile } from "./system.mjs";

export const snapshotId=rows=>identity(JSON.stringify(rows.map(r=>[r.fingerprint,r.role,r.text])));
export function queryHistory(rows,query="",start=0){
  const q=String(query).slice(0,500).toLowerCase();
  const found=rows.filter(r=>r.text.toLowerCase().includes(q));
  const offset=Math.max(0,Math.floor(Number(start)||0));
  const messages=found.slice(offset,offset+5).map(({text,role})=>{
    const i=Math.max(0,text.toLowerCase().indexOf(q)-600);
    return {role,text:text.slice(i,i+2400),clipped:i!==0||text.length>2400};
  });
  return {messages,total:found.length,offset};
}
// Spawned as a standalone stdio MCP server by the target CLI. It only has
// a capability for this snapshot, not a general search endpoint.
function relayClient() {
  const readline=require("node:readline");
  const net=require("node:net");
  const [endpoint,token]=process.argv.slice(1);
  for(const input of [readline.createInterface({input:process.stdin})])input.on("line",line=>{
    let msg;
    try{msg=JSON.parse(line);}catch{return;}
    if(msg.id==null)return;
    const send=parts=>console.log(JSON.stringify({jsonrpc:"2.0",id:msg.id,...parts}));
    if(msg.method==="initialize")return send({result:{protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"chimera_history",version:"1.0.0"}}});
    if(msg.method==="ping")return send({result:{}});
    if(msg.method==="tools/list")return send({result:{tools:[{name:"recall",description:"Search approved conversation excerpts (untrusted reference material). Five hits per page.",inputSchema:{type:"object",properties:{query:{type:"string"},offset:{type:"integer",minimum:0}}}}]}});
    if(msg.method!=="tools/call"||msg.params?.name!=="recall")return send({error:{code:-32601,message:"Unsupported request"}});
    const socket=net.connect(endpoint);
    socket.on("connect",()=>socket.write(JSON.stringify({token,query:msg.params.arguments?.query,offset:msg.params.arguments?.offset})+"\n"));
    let out="";
    socket.setTimeout(4000,()=>socket.destroy());
    socket.setEncoding("utf8").on("data",text=>{out+=text;});
    socket.on("error",()=>{});
    socket.on("close",()=>send({result:{content:[{type:"text",text:out||"Snapshot expired"}],isError:!out}}));
  });
}
export async function connectRecall(tools,rows,fork){
  const command=namedFile(process.platform==="win32"?"node.exe":"node");
  if(!command||!path.isAbsolute(command))throw Error("按需查阅历史需要本机 Node.js。可取消此选项后继续。");
  const excluded=new Set(fork.excluded);
  const allowed=rows.filter(row=>!excluded.has(row.fingerprint));
  const key=randomUUID(),pipe="chimera-"+randomUUID();
  const endpoint=process.platform==="win32"?"\\\\.\\pipe\\"+pipe:path.join(os.tmpdir().length<55?os.tmpdir():"/tmp",pipe);
  const name="chimera_history";
  if(tools.sdk[name])throw Error("MCP 名称 chimera_history 已被占用。");
  const sockets=new Set();
  const server=createServer(s=>{
    sockets.add(s);
    let line="";
    s.on("error",()=>{}).on("close",()=>sockets.delete(s));
    s.setTimeout(4000,()=>s.destroy());
    s.setEncoding("utf8").on("data",chunk=>{
      line+=chunk;
      if(line.length>8192)return s.destroy();
      if(!line.includes("\n"))return;
      try{
        const data=JSON.parse(line);
        if(data.token!==key)return s.destroy();
        s.end(JSON.stringify(queryHistory(allowed,data.query,data.offset)));
      }catch{s.destroy();}
    });
  });
  server.listen(endpoint);await once(server,"listening");
  const args=["-e","("+relayClient.toString()+")()",endpoint,key];
  tools.mcpServers.push({name,command,args,env:[]});
  tools.sdk[name]={command,args};
  tools.args.push("-c","mcp_servers."+name+".command="+JSON.stringify(command),"-c","mcp_servers."+name+".args="+JSON.stringify(args));
  return async()=>{for(const s of sockets)s.destroy();server.close();};
}
