"use strict";
(()=>{
 const {call,btn,open,row,field,section,hint,add,bind,value}=studio;
 const status={starting:"准备",pending:"排队",completed:"完成",failed:"失败",stopped:"已停止",running:"执行中",waiting:"等待审批",interrupted:"已中断",skipped:"跳过"};
 const options=()=>'<option value="">不启用</option>'+installed.filter(a=>a.installed).map(a=>'<option value="'+escape(a.id)+'">'+escape(a.name)+'</option>').join("");
 function reports(data){
   return data.timers.map(t=>section((t.enabled?"运行计划":"已暂停")+" · "+dateTime(t.due),hint(t.goal)+(t.error?hint(t.error):"")+
     row(btn("teamPause",t.enabled?"暂停":"恢复",t.id)+btn("teamRemove","移除",t.id)))).join("")+
   data.groups.map(g=>section(status[g.state]+" · "+dateTime(g.created),hint(g.spec.goal)+(g.error?hint(g.error):"")+
     g.steps.map(s=>'<details><summary>'+escape(agentInfo(s.agent).name+" · "+s.role+" · "+status[s.state])+'</summary>'+
     hint(s.cwd||g.cwd)+hint(s.output||s.error||"")+(s.files?.length?hint("改动 "+s.files.join(" · ")):"")+
     row((s.key?btn("choose","进入会话",s.key):"")+(s.cwd&&s.cwd!==g.cwd?btn("compare","对比改动",s.cwd):""))+'</details>').join("")+
     (g.overlap?.length?hint("多步骤改动了相同文件，合并前请核对\n"+g.overlap.join("\n")):"")+
     row(onGoing(g)?btn("teamCancel","停止所有步骤",g.id):btn("teamRepeat","重新运行",g.id)+btn("teamArchive","移除记录",g.id)))).join("");
 }
 add("team",async()=>{
   const data=await call("teamList");
   const members=["分析约束并提出实现计划","按照计划实现并验证","检查回归与边界情况","补充测试和文档"];
   const opt=options();
   return section("任务编排",'<textarea id="d-goal" placeholder="共同目标和约束"></textarea>'+
    '<select id="d-mode"><option value="series">依次执行 · 共享目录并传递结果</option><option value="parallel">并行执行 · 各自从 HEAD 建立独立目录</option></select>'+
    members.map((role,i)=>row('<select aria-label="成员 '+(i+1)+'" id="d-member'+i+'">'+(i===0?opt.replace('value=""','disabled value=""').replace('value="">不启用','value="">选择成员'):opt)+'</select>'+field("role"+i,"职责",role))).join("")+
    row("最终复核"+'<select id="d-reviewer">'+opt+'</select>')+
    hint("默认权限由各 CLI 决定。独立工作树只隔离文件，不隔离进程。合并前请手动核对。")+
    row(btn("teamLaunch","开始执行","","hot")+btn("visit","刷新","team")+'<button class="d-btn" data-action="tasks">审批</button>')+
    '<details><summary>定时运行</summary>'+field("due","首次执行时间","","datetime-local")+
    '<select id="d-repeat"><option value="0">一次</option><option value="3600000">每小时</option><option value="86400000">每 24 小时</option><option value="604800000">每周</option></select>'+
    hint("工作台需保持运行。过期计划恢复后只补一次。")+btn("teamSchedule","创建计划")+'</details>')+
    '<div id="team-results">'+reports(data)+'</div>';
 });
 for(const op of ["teamLaunch","teamSchedule","teamRepeat","teamPause","teamRemove","teamArchive","teamCancel"])bind(op,async(id,b)=>{
   const steps=[0,1,2,3].map(i=>({agent:value("member"+i),role:value("role"+i)})).filter(s=>s.agent);
   b.disabled=true;
   try {
     const data=await call(op,{goal:value("goal"),parallel:value("mode")==="parallel",steps,reviewer:value("reviewer"),id,
       due:Date.parse(value("due")),interval:+value("repeat")});
     if(get("team-results"))get("team-results").innerHTML=reports(data);
   }finally{b.disabled=false;}
 });
 let timeout;
 api.onEvent(({kind})=>{
   if(kind!=="teams"||!get("team-results"))return;
   clearTimeout(timeout);
   timeout=setTimeout(async()=>{
     const current=get("team-results");if(!current)return;
     const data=await call("teamList").catch(()=>null);
     if(data&&current.isConnected)current.innerHTML=reports(data);
   },200);
 });
})();
