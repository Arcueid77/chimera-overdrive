import { createServer } from "node:https";
import { randomBytes, X509Certificate } from "node:crypto";
import { networkInterfaces } from "node:os";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { generate } from "selfsigned";
import QRCode from "qrcode";
import { directoryKey, safeError } from "./system.mjs";
const assets=new Map([["/","index.html"],["/mobile.js","mobile.js"],["/mobile.css","mobile.css"]]);
const types={html:"text/html",js:"text/javascript",css:"text/css"};
const nonce=()=>randomBytes(32).toString("base64url");
const addresses=()=>["127.0.0.1",...new Set(Object.values(networkInterfaces()).flat().filter(n=>n.family==="IPv4"&&!n.internal&&
  /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(n.address)).map(n=>n.address))];
export class Remote {
  constructor(wb){this.wb=wb;}
  async status(){
    const s=this.active;
    if(!s)return {addresses:addresses()};
    const link=s.pair&&s.until>Date.now()?s.origin+"/#"+s.pair:"";
    return {url:s.origin,link,paired:!!s.secret,cwd:s.cwd,write:s.write,until:s.until,expires:s.expires,
      fingerprint:s.fingerprint,qr:link?await QRCode.toDataURL(link,{width:230,margin:2}):""};
  }
  async start(cwd,{host,write},confirm){
    if(this.active||this.starting)throw Error("请先停止当前连接。");
    if(!addresses().includes(host))throw Error("请选择本机的回环或内网地址。");
    this.starting=true;
    try{
      this.wb.knownProject(cwd);
      await confirm("在 "+host+" 开启项目远程访问？",cwd+"\n"+(write?"此设备能发送消息、停止任务和回复审批，可能影响本机文件并使用模型额度。":"仅可读取此项目的会话与任务。")+"\n只与可信设备配对，首次连接须核对证书指纹。");
      const cert=await generate([{name:"commonName",value:"Chimera Overdrive"}],{keySize:2048,algorithm:"sha256",
        extensions:[{name:"subjectAltName",altNames:[{type:7,ip:host}]}]});
      const s={cwd,write:write===true,pair:nonce(),until:Date.now()+3*60000,expires:Date.now()+8*3600000,
        fingerprint:new X509Certificate(cert.cert).fingerprint256};
      const server=createServer({key:cert.private,cert:cert.cert,minVersion:"TLSv1.2",maxHeaderSize:8192},(req,res)=>{
        res.setHeader("Cache-Control","no-store");
        res.setHeader("Referrer-Policy","no-referrer");
        res.setHeader("X-Content-Type-Options","nosniff");
        res.setHeader("Content-Security-Policy","default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
        this.handle(req,res,s).catch(()=>{res.writeHead(400);res.end('{"error":"请求失败，请检查会话状态。"}');});
      });
      server.maxConnections=12;server.requestTimeout=10000;server.headersTimeout=8000;
      server.listen(0,host);await once(server,"listening");
      s.origin="https://"+host+":"+server.address().port;
      this.server=server;this.active=s;
      server.on("error",e=>{this.stop();this.wb.publish("error",safeError(e));});
      this.timer=setTimeout(()=>this.stop(),8*3600000);this.timer.unref();
      return await this.status();
    }finally{this.starting=false;}
  }
  stop(){
    this.active=null;
    clearTimeout(this.timer);
    this.server?.close();this.server?.closeAllConnections();this.server=null;
  }
  async handle(req,res,s){
    const send=(status,result)=>{res.writeHead(status,{"Content-Type":"application/json; charset=utf-8"});res.end(JSON.stringify(result));};
    const deny=()=>send(403,{error:"未配对、授权过期或权限不足。"});
    if(s!==this.active||Date.now()>s.expires||"https://"+req.headers.host!==s.origin)return deny();
    if(req.method==="GET"&&assets.has(req.url)){
      const file=assets.get(req.url);
      const bytes=await readFile(new URL("../ui/mobile/"+file,import.meta.url));
      res.writeHead(200,{"Content-Type":types[file.split(".")[1]]+"; charset=utf-8"});res.end(bytes);return;
    }
    if(req.method!=="POST"||req.url!=="/api"||req.headers.origin!==s.origin||req.headers["content-type"]!=="application/json")return deny();
    let raw="";
    for await(const chunk of req.setEncoding("utf8")){raw+=chunk;if(raw.length>64000)return deny();}
    if(s!==this.active)return deny();
    const data=JSON.parse(raw);
    if(data.action==="pair"){
      if(!s.pair||Date.now()>s.until||data.token!==s.pair)return deny();
      s.pair=null;s.secret=nonce();
      this.wb.publish("paired",null);return send(200,{secret:s.secret});
    }
    if(!s.secret||req.headers.authorization!=="Bearer "+s.secret)return deny();
    const same=o=>o&&directoryKey(o.cwd)===directoryKey(s.cwd);
    const view=this.wb.snapshot();
    const project=view.projects.find(same);
    if(!project)return deny();
    const runs=view.runs.filter(same);
    if(data.action==="list"){
      return send(200,{project:project.name,write:s.write,sessions:project.sessions.filter(r=>!r.archived).map(({key,title,agent})=>({key,title,agent})),
        runs:runs.map(({id,key,agent,prompt,text,approvals,state,tools})=>({id,key,agent,prompt:prompt.slice(0,220),text:text.slice(-10000),approvals,state,
          tools:tools.slice(-4).map(t=>({title:t.title,status:t.status}))}))});
    }
    const entry=project.sessions.find(e=>e.key===data.key&&!e.archived);
    if(data.action==="history"&&entry){
      const page=await this.wb.history(entry.key,data.before);
      return send(200,{before:page.before,messages:page.messages.map(({role,text})=>({role,text:text?.slice(-10000)}))});
    }
    if(!s.write)return deny();
    const job=runs.find(r=>r.id===data.id);
    if(data.action==="approve"&&job?.approvals.some(a=>a.id===data.approval))this.wb.approve(job.id,data.approval,data.answer);
    else if(data.action==="stop"&&job)this.wb.stop(job.id);
    else if(data.action==="send"&&entry)this.wb.send({key:entry.key,prompt:data.prompt});
    else if(data.action==="queue"&&job)await this.wb.followup({action:"queue",id:job.id,prompt:data.prompt});
    else return deny();
    send(200,{ok:true});
  }
}
