"use strict";
const el=id=>document.getElementById(id);
const token=location.hash.slice(1);history.replaceState(null,"","/");
let secret=sessionStorage.getItem("pair"), state,active,prev="";
const node=(tag,text,c="")=>{const n=document.createElement(tag);n.textContent=text;n.className=c;return n;};
const fail=e=>{el("notice").textContent=e.message;};
async function request(action,data={}){
 const res=await fetch("/api",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+(secret||"")},body:JSON.stringify({action,...data})});
 const result=await res.json();if(!res.ok)throw Error(result.error||"连接失败");return result;
}
function button(title,action){
 const b=node("button",title);b.type="button";
 b.onclick=async()=>{b.disabled=true;try{await action();await refresh();}catch(e){fail(e);}finally{b.disabled=false;}};
 return b;
}
const sel=el("threads");
async function historyPage(before){
 const key=sel.value;if(!key){el("chat").replaceChildren();return;}
 const page=await request("history",{key,before});
 if(key!==sel.value)return;
 const nodes=page.messages.map(m=>node("article",m.text,m.role));
 if(page.before)nodes.unshift(button("更早的消息",()=>historyPage(page.before)));
 if(before){el("chat").querySelector("button")?.remove();el("chat").prepend(...nodes);}
 else el("chat").replaceChildren(...nodes);
}
function render(r){
 const box=node("article","");
 box.append(node("small",r.agent+" · "+r.state),node("p",r.prompt),node("div",r.text));
 for(const t of r.tools)box.append(node("small","\n"+t.title+" / "+t.status));
 if(state.write){
  for(const a of r.approvals){
    box.append(node("h3",a.title),node("pre",a.text));
    const approve=answer=>request("approve",{id:r.id,approval:a.id,answer});
    for(const c of a.choices)box.append(button(c.label,()=>approve(c.id)));
    if(a.freeText){const input=node("input","");box.append(input,button("回答",()=>approve(input.value)));}
  }
  box.append(button("停止",()=>request("stop",{id:r.id})));
 }
 return box;
}
let pending=false;
async function refresh(){
 if(pending)return;pending=true;
 try{
  const s=await request("list"),last=state;state=s;
  el("status").textContent=s.write?"已连接":"只读";el("project").textContent=s.project;
  const key=sel.value;
  if(JSON.stringify(s.sessions)!==JSON.stringify(last?.sessions)){
    sel.replaceChildren(...s.sessions.map(t=>new Option(t.agent+" · "+t.title,t.key)));
    if(s.sessions.some(t=>t.key===key))sel.value=key;
  }
  const running=s.runs.filter(r=>["starting","running","waiting"].includes(r.state));
  active=running.find(r=>r.key===sel.value);
  const sig=JSON.stringify(running);
  if(sig!==prev&&!el("runs").contains(document.activeElement)){el("runs").replaceChildren(...running.map(render));prev=sig;}
  el("composer").hidden=!s.write||!sel.value;
  el("composer").querySelector("button").textContent=active?"排队":"发送";
  if(!last||key!==sel.value||s.runs.some(r=>r.key===sel.value&&last.runs.find(t=>t.id===r.id)?.state!==r.state&&!active))await historyPage();
 }finally{pending=false;}
}
sel.onchange=()=>{void historyPage().catch(fail);void refresh().catch(fail);};
el("composer").onsubmit=async e=>{
 e.preventDefault();const input=e.target.querySelector("textarea"),prompt=input.value.trim();
 if(!prompt||input.disabled)return;
 input.disabled=true;el("notice").textContent="";
 try{await request(active?"queue":"send",{key:sel.value,id:active?.id,prompt});input.value="";await refresh();}
 catch(err){fail(err);}finally{input.disabled=false;}
};
(async()=>{
 if(token){secret=(await request("pair",{token})).secret;sessionStorage.setItem("pair",secret);}
 if(!secret)throw Error("请打开桌面端生成的配对链接。");
 await refresh();
 setInterval(()=>{if(!document.hidden)refresh().catch(e=>{el("status").textContent="离线";fail(e);});},3000);
})().catch(e=>{el("status").textContent="未连接";fail(e);});
