import { WebContentsView,session } from "electron";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { windowsPowerShell } from "./system.mjs";
const require=createRequire(import.meta.url);
const checked=url=>{
  try{
    const u=new URL(url);
    return !u.username&&!u.password&&(u.protocol==="https:"||u.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(u.hostname));
  } catch {return false;}
};
export class Panels {
  terminals=new Map();
  constructor(window,publish){this.window=window;this.publish=publish;}
  terminal(data,cwd){
    const {id,action,cols=90,rows=28}=data;
    const t=this.terminals.get(id);
    const w=Math.min(500,Math.max(5,cols|0)), h=Math.min(250,Math.max(2,rows|0));
    if(action==="termNew"){
      if(this.terminals.size>=12)throw Error("请先关闭不再使用的终端。");
      const termId=randomUUID();
      const win=process.platform==="win32";
      const env={...process.env,TERM:"xterm-256color",COLORTERM:"truecolor"};
      delete env.ELECTRON_RUN_AS_NODE;
      const shell=win?windowsPowerShell:process.env.SHELL||"/bin/sh";
      // Unix node-pty resolves its own spawn-helper from app.asar. Resolving
      // its entry in .unpacked too would apply the path rewrite twice on macOS.
      const entry=require.resolve("@lydell/node-pty");
      const pty=require(win?entry.replace(/app\.asar([\\/])/, "app.asar.unpacked$1"):entry).spawn(shell,win?["-NoLogo"]:[],{name:"xterm-256color",cols:w,rows:h,cwd,env});
      this.terminals.set(termId,{cwd,pty});
      pty.onData(text=>this.publish("pty",{id:termId,text}));
      pty.onExit(({exitCode})=>{this.terminals.delete(termId);this.publish("pty",{id:termId,exitCode});});
      return termId;
    }
    if(!t||t.cwd!==cwd)throw Error("终端已结束。");
    if(action==="termWrite")t.pty.write(String(data.text));
    if(action==="termResize")t.pty.resize(w,h);
    if(action==="termKill")t.pty.kill();
  }
  async browse(data){
    const win=this.window();
    if(data.action==="webClose"){
      if(this.preview){
        win?.contentView.removeChildView(this.preview);
        this.preview.webContents.close();
        this.preview=null;
      }
      return;
    }
    if(data.action==="webOpen"&&!checked(data.url))throw Error("仅支持 HTTPS 和本机 HTTP 服务。");
    if(!this.preview&&data.action!=="webOpen")return;
    if(!this.preview){
      const isolated=session.fromPartition("preview-"+randomUUID());
      isolated.setPermissionCheckHandler(()=>false);
      isolated.setPermissionRequestHandler((_web,_permission,cb)=>cb(false));
      isolated.on("will-download",e=>e.preventDefault());
      const view=this.preview=new WebContentsView({webPreferences:{
        sandbox:true,nodeIntegration:false,contextIsolation:true,session:isolated,webSecurity:true,allowRunningInsecureContent:false
      }});
      const wc=view.webContents;
      wc.setWindowOpenHandler(()=>({action:"deny"}));
      for(const evt of ["will-navigate","will-redirect"])wc.on(evt,(e,url)=>{if(!checked(url))e.preventDefault();});
      wc.on("did-navigate",(_,url)=>this.publish("web-url",url));
      wc.on("context-menu",(_,p)=>{
        const snippet=p.selectionText?.slice(0,3000) || p.linkText || p.mediaType;
        this.publish("web-note",{url:wc.getURL(),x:p.x,y:p.y,text:snippet||""});
      });
      win.contentView.addChildView(view);
    }
    const wc=this.preview.webContents;
    if(data.bounds){
      const {x,y,width,height}=data.bounds;
      this.preview.setBounds({x:Math.max(0,x|0),y:Math.max(0,y|0),width:Math.max(0,width|0),height:Math.max(0,height|0)});
      this.preview.setVisible(width>0&&height>0);
    }
    if(data.action==="webOpen")await wc.loadURL(data.url);
    if(data.action==="webReload")wc.reload();
    if(data.action==="webBack"&&wc.navigationHistory.canGoBack())wc.navigationHistory.goBack();
    if(data.action==="webImage")return (await wc.capturePage()).toDataURL();
  }
  close(){
    for(const {pty} of this.terminals.values())pty.kill();
    this.terminals.clear();
    if(this.preview&&!this.preview.webContents.isDestroyed())this.preview.webContents.close();
    this.preview=null;
  }
}
