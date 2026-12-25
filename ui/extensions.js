"use strict";
(()=>{
 const {add,bind,btn,open,call,row,field,value,section,hint}=studio;
 const options=()=>installed.filter(a=>a.installed).map(a=>'<option value="'+escape(a.id)+'">'+escape(a.name)+'</option>').join("");
 add("skills",async()=>{
   const {custom,mcp,skills,prompts}=await call("extensions");
   const list=(kind,items)=>items.map(t=>row('<span class="grow">'+escape(t.name)+'<small>'+escape(t.agent||t.description||t.command)+'</small></span>'+
     (kind==="mcp"?btn("toggleMcp",t.enabled?"停用":"启用",t.id)+btn("probeMcp","工具",t.id):kind==="prompts"?btn("prompt","插入",t.prompt):"")+
     btn("removeExtension","移除",kind+"|"+t.id))).join("");
   return section("自定义 Agent 与项目工具",list("acp",custom)+list("mcp",mcp)+
    '<select id="d-ext"><option value="acp">ACP · 添加本机 Agent</option><option value="mcp">MCP · 项目 stdio 服务</option></select>'+
    field("name","扩展名")+row(field("bin","可执行文件绝对路径")+btn("pickBin","选择文件"))+
    field("args",'JSON 参数数组，例如 ["acp"]',"[]")+
    field("modes","ACP 模式 ID，用英文逗号分隔")+
    '<select id="d-agent"><option value="">MCP · 全部 Agent</option>'+options()+'</select>'+
    hint("仅添加可信程序。不要在参数中填入密钥。ACP 先验证协议，MCP 在后续会话使用，实际支持由 CLI 决定。")+
    btn("extension","验证并添加","","hot"))+
    section("自定义斜杠命令",list("prompts",prompts)+field("command","命令名，例如 check-ui")+
      '<textarea placeholder="提示模板，输入 / 后可选择" id="d-template"></textarea>'+btn("addCommand","保存模板"))+
    section("已发现技能 · "+skills.length,skills.map(s=>row('<span class="grow">'+escape(s.name)+'<small>'+escape(s.description)+'</small></span>'+
      btn("prompt","引用","请阅读技能 "+s.path+" 后使用 "+s.name+" 处理以下任务。\n"))).join("")||hint("扫描项目和用户目录下的 .agents、.codex、.claude、.kimi 技能。"))+
    section("本机 CLI",installed.map(a=>row(glyph(a.id)+'<span class="grow">'+escape(a.name)+'</span>'+(a.installed?btn("probe","检查",a.id):hint("未检测到")))).join(""));
 });
 bind("pickBin",async()=>{const file=await call("binary");if(file&&get("d-bin"))get("d-bin").value=file;});
 bind("extension",async()=>{
   await call("extensionAdd",{kind:value("ext"),name:value("name"),command:value("bin"),args:JSON.parse(value("args")||"[]"),modes:value("modes"),agent:value("agent")});
   await open("skills");notify("扩展已保存");
 });
 bind("addCommand",async()=>{await call("extensionAdd",{kind:"prompts",name:value("command"),prompt:value("template")});await open("skills");});
 bind("removeExtension",async key=>{
   const [kind,id]=key.split("|");if(!confirm("移除此扩展？不会删除原程序。"))return;
   await call("extensionRemove",{kind,id});await open("skills");
 });
 bind("toggleMcp",async id=>{await call("extensionToggle",{id});await open("skills");});
 bind("probeMcp",async id=>notify((await call("extensionTest",{id})).join(" · ")||"没有列出工具"));
 bind("probe",async agent=>{const info=await call("diagnose",{agent});notify(typeof info==="string"?info:JSON.stringify(info));});
 add("usage",async(_,arg)=>{
   const all=arg==="all";
   const [data,config]=await Promise.all([call("stats",{all,since:Date.now()-30*86400000}),call("extensions")]);
   let turns=0,total=0,cost=0,unpriced=0;
   const rows=data.map(d=>{
     const price=!all && config.prices.find(p=>p.model===d.model);
     const amount=d.priced===d.turns?d.usd:price?(d.input*price.input+d.output*price.output)/1e6:null;
     turns+=d.turns;total+=d.input+d.output;cost+=amount||0;
     if(amount==null)unpriced+=d.turns;
     return section(agentInfo(d.agent).name+"  ·  "+(d.model||"未报告模型"),
       hint(d.provider+" · "+d.turns+" 轮 · "+d.failures+" 轮失败 · "+Math.round(d.duration/1000)+" 秒")+
       row("<strong>↑ "+formatTokens(d.input)+"　↓ "+formatTokens(d.output)+"</strong>　"+(amount==null?"未计价":(d.priced===d.turns?"$":"约 $")+amount.toFixed(4)))+
       (d.estimated?hint(d.estimated+" 轮仅按可见文本估算"):""));
   }).join("");
   return section("近 30 天 · "+(all?"所有项目":"当前项目"),btn("usageScope",all?"查看本项目":"查看全部",all?"project":"all")+
     "<h2>"+turns+" 轮　"+formatTokens(total)+"　$"+cost.toFixed(3)+"</h2>"+
     hint("只统计本工作台执行的轮次。"+unpriced+" 轮未计价。CLI 上报口径可能不同，费用以服务商账单为准。")+
     (!all&&config.budget?'<progress max="'+config.budget+'" value="'+cost+'"></progress>'+hint(cost>=config.budget?"已达到提醒额度":"提醒额度 $"+config.budget):""))+
     (all?"":section("估算单价 · USD / 百万 tokens",config.prices.map(p=>hint(p.model+"　↑ "+p.input+"　↓ "+p.output)).join("")+
      field("priceModel","模型 ID，留空只更新提醒额度")+row(field("pin","输入",0,"number")+field("pout","输出",0,"number"))+
      row("30 天提醒额度"+field("budget","额度",config.budget,"number")+btn("price","保存"))))+rows;
 });
 bind("usageScope",v=>open("usage",v));bind("price",async()=>{
   await call("pricing",{model:value("priceModel"),input:value("pin"),output:value("pout"),budget:value("budget")});
   await open("usage");
 });
})();
