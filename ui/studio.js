"use strict";
const studio = (() => {
  const root=get("studio"), area=get("desk"), workspace=document.querySelector(".workspace");
  const names={home:"工作区",files:"文件",git:"Git",terminal:"终端",web:"预览",pull:"PR · CI",team:"协作",relay:"接力",skills:"扩展",usage:"用量",remote:"连接"};
  const actions={},pagesByName={},terminals=new Map(),buffers=new Map();
  let page="",ticket=0,folder="",actualFile=null,term,resize;
  const btn=(op,title,value="",cls="")=>'<button type="button" class="d-btn '+cls+'" data-do="'+op+'" data-value="'+escape(value)+'">'+escape(title)+'</button>';
  const row=html=>'<div class="d-row">'+html+'</div>';
  const section=(title,html)=>'<section class="d-section"><h3>'+escape(title)+'</h3>'+html+'</section>';
  const hint=text=>'<p class="d-hint">'+escape(text)+'</p>';
  const field=(id,placeholder,value="",type="text")=>'<input id="d-'+id+'" type="'+type+'" placeholder="'+escape(placeholder)+'" aria-label="'+escape(placeholder)+'" value="'+escape(value)+'">';
  const value=id=>get("d-"+id)?.value||"";
  const call=(name,input={})=>api.studio(name,{cwd:folder,...input});
  const add=(name,fn)=>{pagesByName[name]=fn;};
  const bind=(op,fn)=>{actions[op]=fn;};
  const onError=e=>{notify(e.message);};
  const nav=()=>{get("desk-nav").innerHTML=Object.entries(names).map(([k,label])=>btn("visit",label,k,page===k?"selected":"")).join("");};
  function saveBuffer(){
    if(!actualFile||!get("d-editor"))return;
    const text=get("d-editor").value;
    if(text!==actualFile.text.replace(/\r\n/g,"\n")||!actualFile.hash)buffers.set(actualFile.key,{...actualFile,draft:text});
    else buffers.delete(actualFile.key);
  }
  function cleanup(){
    saveBuffer();actualFile=null;
    resize?.disconnect();resize=null;
    if(page==="web")void call("webClose").catch(onError);
    if(term)term.box.remove();
    term=null;
  }
  function close(){
    cleanup();ticket++;page="";root.hidden=true;workspace.classList.remove("docked","wide-dock");
    area.replaceChildren();
  }
  async function open(tab="home",arg) {
    if(!pagesByName[tab])return;
    if(dialog.open)dialog.close();
    const seq=++ticket;
    cleanup();
    page=tab;
    folder=current()?.cwd || projects[0]?.cwd || "";
    root.hidden=false;workspace.classList.add("docked");
    get("desk-title").textContent=names[tab]+"  /  "+(projects.find(p=>p.cwd===folder)?.name || "Chimera");
    nav();
    area.className="desk-"+tab;
    area.innerHTML=hint("正在读取…");
    const context={cwd:folder,current:()=>seq===ticket,set(html){if(seq===ticket)area.innerHTML=html;}};
    try{
      const html=await pagesByName[tab](context,arg);
      if(typeof html==="string")context.set(html);
      if(seq===ticket)area.scrollTop=0;
    }catch(e){context.set(section("无法完成",hint(e.message)+btn("visit","重试",tab)+btn("visit","工作区","home")));}
  }
  bind("visit",open);bind("close",close);
  bind("wide",()=>{workspace.classList.toggle("wide-dock");alignWeb();});
  bind("choose",key=>{choose(key,true);});
  bind("prompt",s=>insertText(s));
  bind("add",()=>act(document.querySelector('[data-action="add-directory"]')));
  bind("clone",()=>showDialog("克隆项目",field("repo","https://github.com/owner/repo.git")+btn("cloneGo","选择空目录","","hot"),{mode:"clone"}));
  bind("cloneGo",async()=>{const cwd=await call("clone",{url:value("repo")});if(cwd){dialog.close();notify("已添加 "+cwd);}});
  bind("new",id=>projectLaunch(byProject.get(id)));
  bind("prefs",id=>projectPreferences(byProject.get(id)));
  document.addEventListener("click",e=>{
    const b=e.target.closest("[data-do]");if(!b||b.disabled)return;
    const fn=actions[b.dataset.do];
    if(!fn)return;
    Promise.resolve().then(()=>fn(b.dataset.value||"",b)).catch(onError);
  });
  document.addEventListener("keydown",e=>{
    if(dialog.open)return;
    if((e.ctrlKey||e.metaKey)&&["\u0060","p","b","j"].includes(e.key)){
      if(e.target.closest(".xterm")&&e.key!=="\u0060")return;
      e.preventDefault();
      if(e.key==="b"){document.querySelector(".sidebar-close").click();return;}
      const next=e.key==="p"?"files":e.key==="j"?"home":"terminal";
      void (page===next?close():open(next));
    }else if(e.key==="Escape"&&page&&!e.target.closest(".xterm")&&!completions.length)close();
  });
  add("home",()=> {
    const p=projects.find(p=>p.cwd===folder);
    const running=[...jobs.values()].filter(onGoing);
    return section("项目",hint(folder||"添加项目以开始工作。")+row(btn("add","添加目录")+btn("clone","克隆仓库")+
      (p?btn("new","新会话",p.id,"hot")+btn("prefs","项目偏好",p.id):"")))+
      section("正在进行 · "+running.length,running.map(r=>row(btn("choose",r.prompt.slice(0,66),r.key,"grow")+escape(r.state))).join("")+
        '<button class="d-btn" data-action="tasks">任务与审批</button><button class="d-btn" data-queue-dialog>消息队列 · '+followups.length+'</button>')+
      section("常用工具",row(btn("visit","文件  Ctrl P","files")+btn("visit","终端  Ctrl \u0060","terminal")+btn("visit","版本控制","git")+btn("visit","网页","web"))+
        row(btn("visit","多 Agent","team")+btn("visit","分支关系","relay")+btn("visit","配对手机","remote")))+
      section("本机 Agent",installed.map(a=>row(glyph(a.id)+ '<strong class="grow">'+escape(a.name)+'</strong><small>'+escape(!a.installed?"未找到":a.state==="error"?"发现失败":"已检测 · "+a.count)+'</small>')).join("")+
        '<button class="d-btn" data-action="sources">查看诊断</button><button class="d-btn" data-action="connections">供应商</button>'+btn("visit","添加 ACP","skills"))+
      section("Chimera Overdrive · "+version,btn("updates","检查更新")+btn("visit","使用量","usage"));
  });
  bind("updates",async()=>{notify("正在检查更新…");notify(await call("updates"));});
  add("files",async(ctx,arg)=>{
    if(arg?.name){
      const key=folder+"\n"+arg.name;
      const file=buffers.get(key) || (arg.create ? {name:arg.name,text:""} : await call("read",{name:arg.name}));
      if(!ctx.current())return;
      actualFile={...file,key};
      ctx.set(row(btn("visit","文件","files")+ '<strong class="grow">'+escape(file.name)+'</strong>'+btn("citeLines","引用选区")+btn("save","保存","", "hot"))+
        '<textarea id="d-editor" wrap="off" spellcheck="false" aria-label="文本编辑器"></textarea>'+row('<small id="d-position"></small>'+btn("reload","丢弃编辑并重读")));
      const edit=get("d-editor"); edit.value=file.draft??file.text;
      const pos=()=>get("d-position").textContent="UTF-8 · 行 "+edit.value.slice(0,edit.selectionStart).split("\n").length+
        (edit.value!==file.text.replace(/\r\n/g,"\n")?" · 未保存":"");
      edit.addEventListener("input",pos);edit.addEventListener("keyup",pos);edit.addEventListener("click",pos);
      edit.addEventListener("keydown",e=>{if((e.ctrlKey||e.metaKey)&&e.key==="s"){e.preventDefault();actions.save().catch(onError);}});
      pos();return;
    }
    ctx.set(row(field("filter","搜索文件，或输入新文件名")+btn("newFile","新建"))+
      [...buffers.values()].filter(b=>b.key.startsWith(folder+"\n")).map(b=>btn("file","● "+b.name,b.name)).join("")+
      '<div id="file-results"></div>');
    const input=get("d-filter");
    let seq=0;
    const load=async()=>{
      const n=++seq, list=await call("files",{q:input.value});
      if(!ctx.current()||seq!==n)return;
      const nodes={};
      for(const name of list.sort()){
        let at=nodes;const parts=name.split("/");
        for(const key of parts.slice(0,-1))at=at["/"+key]??={};
        at[":"+parts.at(-1)]=name;
      }
      const show=o=>Object.entries(o).map(([k,v])=>k[0]==="/" ? '<details '+(input.value?"open":"")+'><summary>'+escape(k.slice(1))+'</summary>'+show(v)+'</details>':
        row(btn("file",k.slice(1),v,"grow")+btn("prompt","@",'@'+JSON.stringify(v)+' '))).join("");
      get("file-results").innerHTML=hint(list.length+" 个文件"+(list.length===2000?" · 已到显示上限":""))+show(nodes);
    };
    let pending;
    input.oninput=()=>{clearTimeout(pending);pending=setTimeout(()=>load().catch(onError),150);};
    input.focus();await load();
  });
  bind("file",name=>open("files",{name}));
  bind("newFile",()=>{const name=value("filter").trim();if(!name)throw Error("先在搜索框输入新文件名。");return open("files",{name,create:true});});
  bind("reload",()=>{if(confirm("舍弃这个编辑缓冲区？")){const {key,name}=actualFile;buffers.delete(key);actualFile=null;return open("files",{name});}});
  bind("save",async()=>{
    const file=actualFile,editor=get("d-editor"),text=editor.value;
    const saved=await call("write",{name:file.name,hash:file.hash,text:file.text.includes("\r\n")?text.replaceAll("\n","\r\n"):text});
    buffers.delete(file.key);
    if(actualFile===file){Object.assign(file,saved);editor.dispatchEvent(new Event("input"));}
    notify("已保存 "+file.name);
  });
  bind("citeLines",()=>{
    const edit=get("d-editor"),line=edit.value.slice(0,edit.selectionStart).split("\n").length;
    insertText("\n"+actualFile.name+":"+line+"\n"+edit.value.slice(edit.selectionStart,edit.selectionEnd).slice(0,8000)+"\n");
  });
  function diff(title,text,back="git"){
    return row(btn("visit","返回",back)+ '<strong class="grow">'+escape(title)+'</strong>')+hint("选择一行或多行，点击「评审」带回对话。")+
      row(field("review","行内评审意见")+btn("review","评审",title,"hot"))+
      '<pre id="d-diff">'+text.slice(0,300000).split("\n").map((l,i)=>'<span data-line="'+(i+1)+'" class="'+(l.startsWith("+")?"plus":l.startsWith("-")?"minus":"")+'">'+escape(l||" ")+'</span>').join("")+
      '</pre>'+(text.length>300000?hint("Diff 过长，仅显示前 30 万字符。"):"");
  }
  area.addEventListener("click",e=>{e.target.closest("[data-line]")?.classList.toggle("marked");});
  bind("review",title=>{
    const lines=[...area.querySelectorAll(".marked")].map(l=>l.textContent);
    insertText("\n评审 "+title+"\n"+(lines.join("\n")||String(window.getSelection())).slice(0,7000)+"\n"+value("review")+"\n");
  });
  add("git",async(ctx,arg)=>{
    if(arg?.action)return diff(arg.name||arg.id,await call(arg.action,arg));
    const repo=await call("git");
    const group=staged=>repo.files.filter(f=>staged?!["?"," "].includes(f.x):f.y!==" ").map(f=>row(
      btn(staged?"stagedDiff":"diff",(staged?f.x:f.y)+"  "+f.name,f.name,"grow")+
      btn(staged?"unstage":"stage",staged?"取消暂存":"暂存",f.name))).join("");
    return row('<strong class="grow">'+escape(repo.branch||"分离 HEAD")+" · "+repo.head.slice(0,8)+'</strong>'+btn("visit","刷新","git")+btn("visit","PR · CI","pull"))+
      section("工作区 · "+repo.files.length,group(false)||hint("无未暂存改动"))+
      section("暂存区",group(true)+row(field("commit","提交信息")+btn("commit","提交","","hot")+btn("push","推送")))+
      section("独立目录",repo.trees.map(t=>row('<span class="grow">'+escape(t.branch||t.head.slice(0,8))+'<small>'+escape(t.path)+'</small></span>'+
        (t.head?btn("compare","比较",t.path)+btn("integrate","快进合并",t.path):""))).join("")+
        row(btn("worktree","创建独立目录")+field("branch","新分支名称")+btn("branch","新建分支")))+
      section("最近提交",repo.commits.map(c=>row(btn("commitDiff",c.id.slice(0,7)+"  "+c.title,c.id,"grow"))).join(""));
  });
  bind("worktree",async()=>{if(await api.createWorktree(folder))await open("git");});
  for(const op of ["diff","stagedDiff","compare","commitDiff"])bind(op,v=>open("git",{action:op==="stagedDiff"?"diff":op,staged:op==="stagedDiff",target:v,name:v,id:v}));
  for(const action of ["stage","unstage","commit","push","branch","integrate"])bind(action,async name=>{
    const result=await call(action,{name,target:name,branch:value("branch"),title:value("commit")});
    if(typeof result==="string")notify(result||"操作完成");
    if(page==="git")await open("git");
  });
  add("pull",async(ctx,arg)=>{
    if(arg?.action)return diff("#"+arg.id,await call(arg.action,arg),"pull");
    const {prs,issues,runs}=await call("prList");
    return row(btn("visit","Git","git")+btn("visit","刷新","pull"))+
      section("Pull requests",prs.map(o=>'<details><summary>#'+o.number+" "+escape(o.title)+'</summary>'+hint([o.headRefName,o.mergeable,o.reviewDecision].filter(Boolean).join(" · "))+
        row(btn("prDiff","差异",o.number)+btn("prComment","提交评论",o.number)+btn("prMerge","合并",o.number)+btn("prompt","引用",o.url))+'</details>').join("")||hint("当前没有打开的 PR"))+
      section("新建 PR / 评审",field("pr","PR 标题")+'<textarea id="d-body" placeholder="PR 正文或评审意见"></textarea>'+btn("prCreate","创建 PR"))+
      section("Actions",runs?.map(o=>row('<span class="grow">'+escape(o.displayTitle)+'<small>'+escape(o.headBranch+" · "+(o.conclusion||o.status))+'</small></span>'+
        (o.conclusion==="failure"?btn("runLog","日志",o.databaseId)+btn("rerun","重跑",o.databaseId):""))).join("")??hint("未读取到 Actions 权限"))+
      section("Issues",issues?.map(o=>row(btn("prompt","#"+o.number+" "+o.title,"请处理 "+o.url+" "+o.title,"grow"))).join("")??hint("未读取到 Issues"));
  });
  for(const op of ["prDiff","runLog"])bind(op,id=>open("pull",{action:op,id:+id}));
  for(const op of ["prCreate","prComment","prMerge","rerun"])bind(op,async id=>{
    const result=await call(op,{id:+id,title:value("pr"),body:value("body")});notify(result||"已完成");return open("pull");
  });
  add("terminal",async(ctx,id)=>{
    const list=[...terminals.values()].filter(t=>t.cwd===folder);
    ctx.set(row(list.map((t,i)=>btn("term","终端 "+(i+1),t.id)).join("")+btn("termNew","新建")+btn("termCite","引用选区")+btn("termKill","关闭终端"))+'<div id="d-shell"></div>');
    term=list.find(t=>t.id===id)||(id==="new"?null:list.at(-1));
    if(!term){
      const key=await call("termNew");
      const x=new Terminal({fontSize:13,fontFamily:"Cascadia Mono, Consolas, monospace",scrollback:5000,cursorBlink:true,theme:{background:"#181917"}});
      const fit=new FitAddon.FitAddon();x.loadAddon(fit);
      const t={id:key,cwd:ctx.cwd,x,fit,box:document.createElement("div")};
      terminals.set(key,t);
      x.onData(text=>{if(!t.ended)void call("termWrite",{cwd:t.cwd,id:key,text}).catch(onError);});
      x.onResize(({cols,rows})=>{if(!t.ended)void call("termResize",{cwd:t.cwd,id:key,cols,rows}).catch(onError);});
      if(!ctx.current())return;
      term=t;
      get("d-shell").append(t.box);x.open(t.box);
    }
    get("d-shell").append(term.box);
    if(!term.x.element)term.x.open(term.box);
    term.x.focus();term.fit.fit();
    resize=new ResizeObserver(()=>term?.fit.fit());resize.observe(term.box);
  });
  bind("term",id=>open("terminal",id));bind("termNew",()=>open("terminal","new"));
  bind("termCite",()=>insertText("\n终端输出\n"+term.x.getSelection()+"\n"));
  bind("termKill",async()=>{
    const t=term;if(!t||!confirm("关闭该终端及其运行中的命令？"))return;
    if(!t.ended)await call("termKill",{id:t.id});
    t.x.dispose();terminals.delete(t.id);return open("home");
  });
  const webBounds=()=>{
    const box=get("d-web");if(!box||dialog.open)return {x:0,y:0,width:0,height:0};
    const {x,y,width,height}=box.getBoundingClientRect();return {x,y,width,height};
  };
  function alignWeb(){if(page==="web")void call("webBounds",{bounds:webBounds()}).catch(onError);}
  new MutationObserver(alignWeb).observe(dialog,{attributes:true,attributeFilter:["open"]});
  new MutationObserver(alignWeb).observe(workspace,{attributes:true,attributeFilter:["class"]});
  add("web",ctx=>{
    ctx.set(row(btn("webBack","返回")+field("url","网址","http://localhost:3000")+btn("webOpen","打开","","hot"))+
      row(btn("webReload","刷新")+btn("webNarrow","切换手机宽度")+btn("webImage","截图到对话"))+hint("右键引用选中文字和页面坐标。预览与本机浏览器隔离。")+'<div id="d-web"></div>');
    resize=new ResizeObserver(alignWeb);resize.observe(get("d-web"));
    get("d-url").onkeydown=e=>{if(e.key==="Enter")actions.webOpen().catch(onError);};
  });
  for(const op of ["webBack","webOpen","webReload"])bind(op,()=>call(op,{bounds:webBounds(),url:value("url")}));
  bind("webNarrow",()=>get("d-web").classList.toggle("narrow"));
  bind("webImage",async()=>{
    const key=view.active;
    if(!key)throw Error("请先打开对话。");
    const data=await call("webImage");if(!data)throw Error("请先打开网页。");
    const bytes=Uint8Array.from(atob(data.split(",")[1]),c=>c.charCodeAt(0));
    addAttachments(key,[await api.clipboardImage(bytes)]);
  });
  api?.onEvent(({kind,payload})=>{
    if(kind==="pty"){
      const t=terminals.get(payload.id);
      if(!t)return;
      if(payload.text)t.x.write(payload.text);
      else {t.ended=true;t.x.writeln("\r\n[退出 "+payload.exitCode+"]");}
    }
    if(kind==="web-url"&&get("d-url"))get("d-url").value=payload;
    if(kind==="web-note"&&page==="web"&&current())insertText("\n网页 "+payload.url+" ("+payload.x+", "+payload.y+") "+payload.text+"\n");
  });
  return {open,close,add,bind,call,row,field,btn,section,hint,value,area,tab:()=>page,cwd:()=>folder,
    change(){ if(page&&folder!==current()?.cwd)close(); }};
})();
