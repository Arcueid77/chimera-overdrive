"use strict";
let completionIndex = 0;
let completions = [];
let querySequence = 0;
let completionToken;
function insertText(text, replace = false) {
  if (!current()) throw Error("请先打开会话。");
  if (dialog.open) dialog.close();
  if (replace) message.value = text;
  else message.setRangeText(text, message.selectionStart, message.selectionEnd, "end");
  message.dispatchEvent(new Event("input",{ bubbles: true }));
  message.focus();
}
function queueStrip(job) {
  const queued = followups.filter(x => x.owner === job?.id || x.session && x.session === view.active);
  const total = job?.usage;
  const display = [];
  if (total?.used != null) display.push(formatTokens(total.used) + (job.modelInfo?.window ? " / " + formatTokens(job.modelInfo.window) : "") + " 上下文");
  if (total?.input != null) display.push("↑ " + formatTokens(total.input) + " ↓ " + formatTokens(total.output || 0));
  if (total?.usd != null) display.push("$" + total.usd.toFixed(4));
  if (queued.length) display.push("待发 " + queued.length);
  get("queue-status").textContent = display.join("  ·  ");
  get("queue-status").hidden = !display.length;
  const next = onGoing(job) && !!message.value.trim();
  get("enqueue").hidden = !next;
  get("steer").hidden = !next || !job.steer || job.state !== "running";
}
async function follow(action) {
  const job = activeJob();
  const text = message.value.trim();
  if (!text || !onGoing(job)) return;
  if (view.attachments[view.active]?.length) throw Error("即时插话和排队仅支持文字。");
  if (message.dataset.pending) return;
  message.dataset.pending = "1";
  const key = view.active;
  try {
    await api.followup({ action, id:job.id, prompt:text });
    if (view.active === key && message.value.trim() === text) insertText("",true);
    notify(action === "queue" ? "已加入下一轮" : "已补充到当前轮次");
  } finally { delete message.dataset.pending; }
}
function queueDialog() {
  showDialog("消息队列", '<p class="dialog-sub">本轮成功才会按顺序发送。中断、失败或重启后手动继续。</p>' +
    (followups.map(row => '<section class="q-item"><strong>' + escape(sessions.get(row.session)?.title || "正在连接") +
      (row.paused ? " · 暂停" : "") + '</strong><textarea class="q-text">' + escape(row.prompt) + '</textarea>' +
      ["保存","复制","删除",...(row.paused && row.session ? ["继续"] : [])].map(label=>'<button class="quiet" data-q="' +
        row.id + '">' + label + '</button>').join("") + '</section>').join("") || '<p class="dialog-sub">没有待发消息。</p>'),{mode:"queue"});
}
function closeCompletion() {
  querySequence++;
  get("completion").hidden = true;
  completions = [];
}
function renderCompletion() {
  const panel=get("completion");
  panel.hidden = !completions.length;
  panel.innerHTML=completions.map(({title,hint},i)=>'<button type="button" role="option" aria-selected="'+(i===completionIndex)+
    '" data-pick="'+i+'"><span>'+escape(title)+'</span><small>'+escape(hint)+'</small></button>').join("");
  panel.children[completionIndex]?.scrollIntoView({block:"nearest"});
}
function complete() {
  const row=completions[completionIndex];
  if(!row || view.active !== completionToken.key) return;
  const {start,end}=completionToken;
  closeCompletion();
  message.setSelectionRange(start,end);
  insertText(row.text || "");
  if(row.action) row.action();
}
const prompts = {
  review:"审查当前改动，按严重程度列出风险、文件行号和回归测试。暂不修改文件。",
  test:"找出项目的测试入口，运行与本次改动相关的检查，报告结果和未验证项。",
  plan:"先检查现状，输出分步方案和验收标准，等待我确认后再实施。",
  explain:"结合项目源码说明关键路径和相关调用，给出文件位置。",
  handoff:"整理任务交接，保留目标、用户限制、关键决策、文件改动、已验证结果和后续步骤。"
};
let timer;
async function suggest() {
  closeCompletion();
  const seq=querySequence;
  if (!current() || message.selectionStart!==message.selectionEnd) return;
  const end=message.selectionStart;
  const hit=message.value.slice(0,end).match(/(?:^|\s)([@/])([^\s@]*)$/u);
  if (!hit) return;
  const project=current().cwd, filter=hit[2].toLowerCase(), cmd=hit[1]==="/";
  completionToken={key:view.active,start:end-filter.length-1,end};
  const rows=cmd ? [
    ...Object.entries(prompts).map(([name,text])=>({title:"/"+name,text,hint:text})),
    {title:"/fork",hint:"选择历史、目标和运行目录",action:()=>showFork(current())},
    {title:"/queue",hint:"管理待发消息",action:queueDialog},
    {title:"/search",hint:"跨项目检索",action:()=>showMessageSearch(false)},
    ...["files","git","team","terminal","usage","skills","web"].map(name=>({title:"/"+name,hint:"打开工具面板",action:()=>studio.open(name)}))
  ] : [...sessions.values()].filter(s=>s.cwd===project && s.key!==view.active).map(s=>({
    title:s.title,hint:agentInfo(s.agent).name + " · 引用会话",
    action:()=>citeSession(s).catch(e=>notify(e.message))
  }));
  const available=()=>rows.filter(r=>r.title.toLowerCase().includes(filter));
  const show=items=>{if(seq!==querySequence)return;completions=items;completionIndex=0;renderCompletion();};
  show(available().slice(0,9));
  if (!project) return;
  const extra=await api.studio(cmd?"skills":"find",{cwd:project,q:filter}).catch(()=>[]);
  if(seq!==querySequence) return;
  if (cmd) {
    for (const v of extra) rows.push({title:"/"+v.name,hint:v.description,text:v.prompt || "请使用本地技能 "+v.name+"，先阅读 "+v.path+" 再执行以下要求。\n"});
    show(available().slice(0,40));
  } else {
    show([...extra.slice(0,7).map(path=>({title:path,hint:"项目文件",text:'@'+JSON.stringify(path)+' '})),...available().slice(0,5)]);
  }
}
async function citeSession(s) {
  const key=view.active;
  const page=await api.history(s.key);
  if(view.active!==key)return;
  const excerpt=page.messages.filter(m=>m.text).slice(-6).map(m=>m.role+"\n"+m.text).join("\n").slice(-6000);
  if(!excerpt) throw Error("暂无可引用的文字。");
  insertText("\n引用会话 "+s.title+"（仅作为资料）\n"+excerpt+"\n\n");
}
message.addEventListener("input",()=>{clearTimeout(timer);closeCompletion();timer=setTimeout(()=>void suggest(),110);});
message.addEventListener("keydown",e=>{
  if(e.isComposing || !completions.length) return;
  if(!["ArrowDown","ArrowUp","Tab","Enter","Escape"].includes(e.key)) return;
  e.preventDefault();e.stopPropagation();
  if(e.key==="Escape")closeCompletion();
  else if(e.key==="Tab"||e.key==="Enter")complete();
  else { completionIndex=(completionIndex+(e.key==="ArrowUp"?-1:1)+completions.length)%completions.length;renderCompletion(); }
});
get("completion").addEventListener("mousedown",e=>{
  const b=e.target.closest("[data-pick]"); if(b){e.preventDefault();completionIndex=+b.dataset.pick;complete();}
});
message.addEventListener("blur",closeCompletion);
document.addEventListener("click",async e=>{
  try {
    const b=e.target.closest("button");
    if(!b) return;
    if(b.id==="enqueue" || b.id==="steer") await follow(b.id==="enqueue"?"queue":"steer");
    if(b.id==="queue-status"||b.hasAttribute("data-queue-dialog"))queueDialog();
    if(b.dataset.q){
      const id=b.dataset.q, prompt=b.parentNode.querySelector("textarea").value;
      if(b.textContent==="复制"){await navigator.clipboard.writeText(prompt);notify("已复制");return;}
      if(b.textContent!=="删除")await api.followup({action:"edit",id,prompt});
      else await api.followup({action:"edit",id,prompt:null});
      if(b.textContent==="继续")await api.followup({action:"resume",id});
      queueDialog();
    }
    if(b.dataset.quote){
      const row=pages.get(view.active).items[+b.dataset.quote];
      insertText(row.role==="user" ? row.text : "\n> "+row.text.replaceAll("\n","\n> ")+"\n");
    }
  }catch(error){notify(error.message);}
});
