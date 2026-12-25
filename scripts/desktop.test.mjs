import { _electron as electron } from "playwright-core";
import {mkdtemp,mkdir,writeFile,readFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {createServer} from "node:http";
import {once} from "node:events";
import {git} from "../src/repository.mjs";
const root=await mkdtemp(path.join(os.tmpdir(),"chimera-smoke-"));
const cwd=path.join(root,"Constellation");
const data=path.join(root,"app");
const archive=path.join(root,".claude","projects","demo");
for(const p of [cwd,data,archive])await mkdir(p,{recursive:true});
const sessionId="7932e602-1c2e-4b6e-a078-7f9194eea1b8";
const texts=["在星图里加入亮度筛选","筛选组件已经接入，接下来检查键盘操作。","请同时支持浅色与深色模式。","已验证两种主题。"];
await writeFile(path.join(archive,sessionId+".jsonl"),texts.map((content,i)=>JSON.stringify({cwd,sessionId,type:i%2?"assistant":"user",timestamp:new Date().toISOString(),message:{content}})).join("\n")+"\n");
await git(cwd,"init","--quiet");
await writeFile(path.join(cwd,"sample.md"),"check\n");
const env={...process.env,AGENT_WORKBENCH_DISCOVERY_HOME:root,AGENT_WORKBENCH_USER_DATA:data,CHIMERA_TEST_OFFLINE:"1",AGENT_WORKBENCH_CLAUDE_EXECUTABLE:process.execPath};
delete env.ELECTRON_RUN_AS_NODE;
const pkg=process.argv[2];
const args=["--disable-gpu",...(process.platform==="linux"&&process.env.CI?["--no-sandbox"]:[]),...(pkg?[]:["."])];
const app=await electron.launch({executablePath:pkg||createRequire(import.meta.url)("electron"),args,env,timeout:35000});
const server=createServer((_req,res)=>res.end("<h1>Preview</h1>"));
const errors=[];
try{
 const p=await app.firstWindow();
 const screenshot=async name=>{
   if(!process.env.CHIMERA_SHOTS)return;
   await p.evaluate(folder=>{
     const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
     let n;
     while(n=walk.nextNode())if(n.nodeValue.includes(folder))n.nodeValue=n.nodeValue.replaceAll(folder,"D:\\Projects\\Constellation");
   },cwd);
   assert.ok(!(await p.locator("body").innerText()).includes(root));
   await p.screenshot({path:path.join(process.env.CHIMERA_SHOTS,name+".png")});
 };p.setDefaultTimeout(9500);
 p.on("pageerror",e=>{errors.push(e.message);console.error(e.message)});
 p.on("console",m=>{if(m.type()==="error") console.warn(m.text().slice(0,250))});
 await p.locator(".session-row").first().click();
 await p.locator("#history .message").last().waitFor();
 console.log("Conversation ready",await p.title());
 await p.locator("#message").fill("@sam");await p.locator("[data-pick]").first().click();
 assert.match(await p.locator("#message").inputValue(),/sample.md/);
 await p.locator(".dock-toggle").click();
 const tab=name=>p.locator('#desk-nav [data-value="'+name+'"]').click();
 await tab("files");await p.locator('[data-do="file"]').first().click();
 const sample="## 亮度筛选\n\n- 0 至 6 等星\n- 方向键微调亮度\n- 重置时恢复焦点\n";await p.fill("#d-editor",sample);await p.click('[data-do="save"]');
 await p.waitForFunction(()=>document.querySelector("#notice").textContent.includes("已保存"));
 assert.equal(await readFile(path.join(cwd,"sample.md"),"utf8"),sample);
 await tab("git");await p.locator('[data-do="diff"]').first().click();
 await p.locator(".plus").first().click();await p.fill("#d-review","加一条键盘操作测试。");await p.click('[data-do="review"]');
 assert.match(await p.locator("#message").inputValue(),/键盘操作测试/);
 await screenshot("workspace");
 await tab("terminal");
 await p.locator(".xterm").waitFor();
 await p.keyboard.type("echo CHIMERA_TERM");await p.keyboard.press("Enter");
 await p.waitForFunction(()=>document.querySelector(".xterm-rows")?.innerText.includes("CHIMERA_TERM"));
 console.log("Editor, diff review and PTY passed.");
 server.listen(0,"127.0.0.1");await once(server,"listening");
 await tab("web");await p.fill("#d-url","http://127.0.0.1:"+server.address().port);
 await p.click('[data-do="webOpen"]');
 await p.waitForFunction(()=>document.querySelector("#d-url").value.endsWith("/"));
 await p.click('[data-do="webImage"]');await p.waitForSelector(".attachment-pill");
 await tab("home");
 await p.click('[data-do="close"]');
 await p.locator('#history [data-action="fork-at-message"]').last().click();
 await p.locator(".fork-budget").waitFor();
 await p.click(".fork-choices summary");
 await p.locator("[data-fork-pin]").first().check();
 await p.waitForFunction(()=>document.querySelector(".fork-budget")?.innerText.includes("固定 1"));
 await screenshot("handoff");
 await p.click('[data-action="create-fork"]');
 await p.waitForFunction(()=>document.querySelector("#thread-title").textContent.startsWith("分支草稿"));
 await p.click(".dock-toggle");
 for(const name of ["skills","usage","relay","team","remote"]) {
   await tab(name);await p.locator("#desk .d-section").first().waitFor();
   assert.doesNotMatch(await p.locator("#desk").innerText(),/无法完成/);
 }
 console.log("Starting phone pairing");
 await app.evaluate(({dialog})=>{
   const original=dialog.showMessageBox;
   dialog.showMessageBox=async(_,opts)=>{
     if(!opts?.message?.includes("127.0.0.1"))throw Error("Unexpected prompt");
     dialog.showMessageBox=original;
     return {response:1};
   };
 });
 await p.click('[data-do="remoteStart"]');
 await p.waitForSelector('#desk img[alt="一次性配对码"]');
 const pair=await p.evaluate(()=>window.workbench.studio("remoteState"));
 assert.match(pair.url,/^https:\/\/127\.0\.0\.1:\d+$/);
 const ready=app.waitForEvent("window",{timeout:15000});
 await app.evaluate(({BrowserWindow,session},{link,fingerprint})=>{
   const ses=session.fromPartition("remote-qa");
   ses.setCertificateVerifyProc((req,cb)=>cb(req.hostname==="127.0.0.1"&&req.certificate.fingerprint===fingerprint?0:-2));
   const guest=new BrowserWindow({width:390,height:825,show:false,webPreferences:{session:ses,backgroundThrottling:false}});
   return guest.loadURL(link).catch(e=>{throw Error("Mobile load failed: "+e.code);});
 },{link:pair.link,fingerprint:"sha256/"+Buffer.from(pair.fingerprint.replaceAll(":",""),"hex").toString("base64")});
 const mobile=await ready;
 await mobile.waitForSelector("#chat article",{timeout:11000}).catch(async e=>{console.warn("Phone:",(await mobile.locator("body").innerText()).slice(-250));throw e;});
 assert.equal(await mobile.locator("#status").innerText(),"只读");
 assert.ok(await mobile.locator("#composer").isHidden());
 assert.match(await mobile.locator("#chat").innerText(),/键盘操作/);
 assert.ok(!new URL(mobile.url()).hash);
 await p.click('[data-do="remoteStop"]');
 await p.waitForSelector("#d-host");
 await mobile.close();
 console.log("Paired a mobile viewport over TLS and read the fixture thread.");
 console.log("Preview capture, pinned relay preview, extension and usage panels passed.");
 assert.deepEqual(errors,[]);
} catch(e) {
 const p=app.windows()[0];if(p){console.error((await p.locator("body").innerText()).slice(-1100));}
 throw e;
}finally{server.close();await app.close();}
