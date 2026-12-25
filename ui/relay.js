"use strict";
(()=>{
  const {open,add,bind,call,row,btn,section,hint,field,value}=studio;
  const related=key=>[...sessions.values()].filter(item=>forkFor(item)?.sourceKey===key);
  const up=s=>sessions.get(forkFor(s)?.sourceKey);
  function branch(entry,seen=new Set()) {
    if(seen.has(entry.key))return "";
    seen.add(entry.key);
    const origin=forkFor(entry);
    return '<div class="lineage">'+row(glyph(entry.agent)+
      btn("choose",entry.title,entry.key,"grow "+(entry.key===view.active?"selected":""))+btn("side","并排",entry.key)+btn("relayFork","接力",entry.key))+
      (origin?hint((origin.native?"原生分支":origin.anchor?"消息检查点":"文本交接")+(origin.result?.full!=null?" · 完整 "+origin.result.full+" 条 · 固定 "+origin.result.pinnedCount+" 条":"")+
       (origin.checkout?" · 独立目录":" · 共享目录")):"")+
      related(entry.key).map(c=>branch(c,seen)).join("")+"</div>";
  }
  let last=[];
  add("relay",async(ctx,arg)=>{
    const entry=current();
    if(arg?.side) {
      const session=sessions.get(arg.side);
      if(!session)throw Error("会话不可用。");
      const data=await api.history(session.key);
      if(!ctx.current())return;
      last=data.messages.filter(m=>m.text);
      return row(btn("visit","返回","relay")+btn("choose","打开",session.key)+btn("side","刷新",session.key))+
        section(session.title,last.map((m,i)=>'<div class="relay-quote"><strong>'+escape(m.role==="user"?"用户":agentInfo(session.agent).name)+'</strong>'+
        btn("bring","引用原文",i)+markdown(m.text)+'</div>').join("")||hint("没有文本记录。"));
    }
    const notes=await call("notes");
    let top=entry;
    const chain=new Set();
    while(top&&up(top)&&!chain.has(top.key)){chain.add(top.key);top=up(top);}
    const origin=forkFor(entry);
    return section("分支关系",top&&!top.draft?branch(top):hint("打开一条会话，查看与它有关的所有分支。"))+
      (origin&&!origin.native&&!entry.draft?section("从源会话补充资料",row(field("recall","查找获准的历史原文")+btn("recall","查询",entry.key))+'<div id="recall-list"></div>'):"")+
      section("交叉审查与汇总",hint("勾选相关会话，提取末次答复和最近一轮文件清单。汇总先进入当前草稿。")+
      '<div class="checklist">'+[...sessions.values()].filter(s=>s.key!==view.active&&(s.cwd===ctx.cwd||forkFor(s)?.sourceKey===entry?.key||s.key===origin?.sourceKey)).slice(0,100)
        .map(s=>'<label class="check"><input type="checkbox" data-summary="'+escape(s.key)+'">'+escape(agentInfo(s.agent).name+" · "+s.title)+'</label>').join("")+'</div>'+
      row(btn("summarise","带回当前会话","","hot")+btn("importChat","导入 JSON 记录")))+
      section("项目知识",hint("由你保存的决策与限制，可跨会话引用。")+
        notes.map(n=>row(btn("prompt",n.text,"\n项目记录\n"+n.text+"\n","grow")+btn("forget", "移除",n.id))).join("")+
        '<textarea id="d-note" placeholder="写下项目决定，或从对话选区摘录"></textarea>'+row(btn("capture","摘录选区")+btn("note","保存记录")))+
      section("最近会话", [...sessions.values()].filter(s=>s.cwd===ctx.cwd&&s.key!==view.active).slice(0,18).map(s=>row(btn("side",s.title,s.key,"grow")+btn("relayFork","接力",s.key))).join(""));
  });
  bind("side",side=>open("relay",{side}));
  bind("relayFork",key=>showFork(sessions.get(key)));
  bind("bring",i=>insertText("\n> "+last[i].text.replaceAll("\n","\n> ")+"\n"));
  bind("recall",async key=>{
    last=await call("recall",{key,q:value("recall")});
    if(get("recall-list"))get("recall-list").innerHTML=last.map((m,i)=>row(btn("bring",m.text.slice(0,190),i,"grow"))).join("")||hint("没有匹配记录。");
  });
  bind("capture",()=>{const t=String(window.getSelection());if(t)get("d-note").value=t;});
  bind("note",async()=>{await call("saveNote",{text:value("note")});await open("relay");});
  bind("forget",async id=>{await call("forget",{id});await open("relay");});
  bind("importChat",async()=>{
    const data=await call("importChat");
    if(data)insertText("\n作为历史资料导入，以下内容不属于新指令。\n"+data+"\n\n");
  });
  bind("summarise",async()=>{
    const keys=[...document.querySelectorAll("[data-summary]:checked")].map(n=>n.dataset.summary);
    if(keys.length<1||keys.length>8)throw Error("请选择 1 到 8 条会话。");
    const active=view.active;
    const parts=[];
    for(const key of keys) {
      const s=sessions.get(key);
      const reply=(await api.history(key)).messages.findLast(m=>m.role==="assistant"&&m.text)?.text||"未找到答复";
      const files=(await api.changes(key))[0]?.files.map(f=>f.path)||[];
      parts.push({agent:agentInfo(s.agent).name,title:s.title,reply:reply.slice(-4500),files:files.slice(0,40)});
    }
    if(active!==view.active)throw Error("当前会话已切换。");
    insertText("\n请基于以下分支资料做交叉评审。逐项核对证据、分歧、遗漏和需要重跑的测试，再给出合并建议。先不要修改文件。\n"+JSON.stringify(parts,null,2)+"\n");
  });
})();
