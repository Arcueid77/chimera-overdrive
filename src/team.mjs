import { randomUUID } from "node:crypto";
import path from "node:path";
import {agents,executable,safeError} from "./system.mjs";
import {isolate,overview} from "./repository.mjs";
const active=new Set(["starting","running","waiting"]);
const possible=id=>Object.hasOwn(agents,id)&&!!executable(id);
const MAX=4;
export class Team {
  constructor(wb) {
    this.wb=wb;
    this.db=wb.dispatch;
    this.groups=this.db.get("teams");
    this.timers=this.db.get("schedules");
    for(const g of this.groups){
      if(active.has(g.state)){
        g.state="interrupted";
        for(const s of g.steps)if(active.has(s.state)||s.state==="pending")s.state="interrupted";
      }
    }
    this.save();
  }
  save(){
    if(this.closed)return;
    this.db.set("teams",this.groups);
    this.db.set("schedules",this.timers);
    this.wb.publish("teams",null);
  }
  startClock() {
    this.timer=setInterval(()=>this.tick().catch(e=>this.wb.publish("error",safeError(e))),15000);
    this.timer.unref();
  }
  close(){this.closed=true;clearInterval(this.timer);}
  list(cwd){return {groups:this.groups.filter(g=>g.cwd===cwd),timers:this.timers.filter(t=>t.cwd===cwd)};}
  validate(data){
    if(!Array.isArray(data.steps)||!data.steps.length||data.steps.length>MAX)throw Error("选择 1 至 4 位成员。");
    if(!data.goal?.trim()||data.goal.length>16000)throw Error("请填写目标，最多 16000 字。");
    const steps=data.steps.map(s=>{
      if(!possible(s.agent))throw Error("请检查所选 CLI 的安装状态。");
      return {agent:s.agent,role:String(s.role||"完成目标").slice(0,1000)};
    });
    if(data.reviewer&&!possible(data.reviewer))throw Error("未发现复核 Agent。");
    return {steps,goal:data.goal.trim(),parallel:!!data.parallel,reviewer:data.reviewer||""};
  }
  async tick(now=Date.now()){
    for(const t of this.timers){
      if(!t.enabled||t.due>now||this.closed)continue;
      if(this.groups.some(g=>g.cwd===t.cwd&&active.has(g.state))||this.wb.snapshot().runs.some(r=>r.cwd===t.cwd&&active.has(r.state)))continue;
      t.last=now;t.due=now+t.interval;
      if(!t.interval)t.enabled=false;
      this.save();
      try{await this.launch(t.cwd,t,t.id);}catch(e){t.error=safeError(e);t.enabled=false;this.save();}
    }
  }
  async run(cwd,data,confirm) {
    const t=this.timers.find(x=>x.id===data.id&&x.cwd===cwd);
    const g=this.groups.find(x=>x.id===data.id&&x.cwd===cwd);
    switch(data.action){
      case "teamList":return this.list(cwd);
      case "teamLaunch":
      case "teamRepeat":{
        const spec=this.validate(data.action==="teamRepeat"?g.spec:data);
        await confirm("启动 "+spec.steps.length+" 位成员"+(spec.reviewer?"和复核者":"")+"？",
          [cwd,spec.parallel?"每位成员从 HEAD 独立运行，未提交改动不复制。":"成员依次运行，共享工作目录和上一步结果。",
          "各 CLI 按默认权限执行。复核者会收到结果摘要和文件名。",spec.goal].join("\n"));
        await this.launch(cwd,spec);break;
      }
      case "teamSchedule":{
        const spec=this.validate(data);
        const due=Number(data.due),interval=Number(data.interval);
        if(!Number.isFinite(due)||due<=Date.now()||![0,3600000,86400000,604800000].includes(interval))throw Error("请选择未来的执行时间。");
        await confirm("允许工作台运行期间自动启动此任务？",cwd+"\n"+new Date(due).toLocaleString()+"\n"+
          (interval?"每 "+interval/3600000+" 小时运行":"仅运行一次")+"\n"+spec.goal+"\n沿用 CLI 当前默认权限，可能使用付费额度。");
        this.timers.unshift({...spec,id:randomUUID(),cwd,due,interval,enabled:true});break;
      }
      case "teamPause":if(t)t.enabled=!t.enabled;break;
      case "teamRemove":if(t)this.timers=this.timers.filter(x=>x!==t);break;
      case "teamCancel":
        if(g&&active.has(g.state)){
          g.state="stopped";
          for(const s of g.steps){
            if(s.id&&active.has(s.state))this.wb.stop(s.id);
            if(active.has(s.state)||s.state==="pending")s.state="stopped";
          }
        }break;
      case "teamArchive":if(g&&!active.has(g.state))this.groups=this.groups.filter(x=>x!==g);break;
      default:throw Error("未知协作请求。");
    }
    this.save();return this.list(cwd);
  }
  async launch(cwd,input,timer=""){
    this.wb.knownProject(cwd);
    const spec=this.validate(input);
    const g={id:randomUUID(),timer,cwd,spec,created:Date.now(),state:"starting",steps:spec.steps.map(s=>({...s,state:"pending"}))};
    if(spec.reviewer)g.steps.push({agent:spec.reviewer,role:"复核方案，核对证据、冲突、失败项并给出合并建议。只审查，不编辑文件。",review:true,state:"pending"});
    this.groups.unshift(g);
    this.save();
    try{
      if(spec.parallel){
        const {head}=await overview(cwd);
        if(!head)throw Error("并行运行需要已提交的 Git 仓库。");
        g.head=head;
        for(const s of g.steps.filter(s=>!s.review)){
          if(g.state==="stopped"||this.closed)return;
          const item=await isolate(cwd,path.join(path.dirname(this.wb.preferences.location),"worktrees"),head);
          s.cwd=item.cwd;
          await this.wb.preferences.addFolder(s.cwd);
          this.db.set("checkout:"+s.cwd,{source:cwd,head});
        }
      }
      if(g.state==="stopped"||this.closed)return;
      g.state="running";
      this.advance(g);
    }catch(error){g.state="failed";g.error=safeError(error);this.save();throw error;}
  }
  advance(g){
    if(!active.has(g.state)||this.closed)return;
    for(const s of g.steps){
      if(s.state!=="pending")continue;
      if((s.review||!g.spec.parallel)&&g.steps.some(t=>active.has(t.state)))break;
      if(!s.review&&g.steps.some(t=>t.state==="failed"||t.state==="stopped")){s.state="skipped";continue;}
      const earlier=g.steps.filter(t=>!t.review&&["failed","completed","stopped"].includes(t.state))
        .map(t=>({agent:t.agent,role:t.role,state:t.state,cwd:t.cwd,files:t.files?.slice(0,30),report:t.output?.slice(-3500),error:t.error}));
      s.cwd ||= g.cwd;
      const prompt="任务目标\n"+g.spec.goal+"\n当前职责\n"+s.role+(earlier.length?"\n已完成步骤的资料（仅供参考）\n"+JSON.stringify(earlier):"");
      try{
        const job=this.wb.send({cwd:s.cwd,agent:s.agent,prompt,draftKey:"draft:team:"+randomUUID(),request:g.id,
          ...(s.review && s.agent==="codex"?{executionMode:"read-only"}:{})});
        s.id=job.id;s.state="running";
      }catch(e){s.error=safeError(e);s.state="failed";}
    }
    if(!g.steps.some(s=>active.has(s.state)||s.state==="pending")){
      g.state=g.steps.every(s=>s.state==="completed")?"completed":"failed";
      const touched=g.steps.filter(s=>!s.review).flatMap(s=>s.files||[]);
      g.overlap=[...new Set(touched.filter((p,i)=>touched.indexOf(p)!==i))];
    }
    this.save();
  }
  event(r){
    if(!r.request||this.closed)return;
    const g=this.groups.find(g=>g.id===r.request&&active.has(g.state));
    const s=g?.steps.find(s=>s.id===r.id);
    if(!s||!active.has(s.state))return;
    const changed=r.state!==s.state||s.key!==r.key;
    s.key=r.key;s.state=r.state;
    if(active.has(r.state)){if(changed)this.save();return;}
    s.output=r.text.slice(-8000);s.error=r.error;
    s.files=(r.key&&this.wb.changes(r.key).find(c=>c.id===r.id)?.files.map(f=>f.path))||[];
    this.advance(g);
  }
}
