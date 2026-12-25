import assert from "node:assert/strict";
import {mkdtemp} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {manage,agentTools} from "../src/extensions.mjs";
import {Workbench} from "../src/workbench.mjs";
import {Preferences} from "../src/preferences.mjs";
export const cwd=await mkdtemp(path.join(os.tmpdir(),"chimera-ext-"));
process.env.AGENT_WORKBENCH_DISCOVERY_HOME=cwd;
process.env.CHIMERA_TEST_OFFLINE="1";
const prefs=new Preferences(path.join(cwd,"settings.json"),{});
await prefs.load();await prefs.addFolder(cwd);
export const jobs=new Map();
export const wb=new Workbench(prefs,(kind,p)=>{if(kind==="run")jobs.set(p.id,p);});
const run=data=>manage(wb,cwd,data,async()=>{});
const spec={action:"extensionAdd",command:process.execPath,args:[path.resolve("scripts/fixture-acp.mjs")]};
await run({...spec,kind:"acp",modes:"plan",name:"fixture"});
await run({...spec,kind:"mcp",name:"tools"});
const cfg=await run({action:"extensions"});
export const agent=cfg.custom[0].id;
assert.ok(wb.snapshot().agents.some(a=>a.id===agent&&a.installed));
assert.deepEqual(await run({action:"extensionTest",id:cfg.mcp[0].id}),["check-fixture"]);
assert.equal(agentTools(wb.dispatch,cwd,agent).mcpServers.length,1);
const job=wb.send({agent,cwd,prompt:"Hello",executionMode:"plan"});
await wb.followup({id:job.id,action:"queue",prompt:"Second"});
export async function until(ready){
 for(let i=0;i<200;i++){if(ready())return;await new Promise(resolve=>setTimeout(resolve,75));}
 throw Error("Timed out: "+JSON.stringify([...jobs.values()].map(j=>[j.state,j.error])));
}
await until(()=>jobs.size===2 && [...jobs.values()].every(x=>x.state==="completed"));
assert.equal([...jobs.values()].at(-1).text,"Echo: Second");
assert.equal(wb.dispatch.stats(cwd)[0].output,30);
console.log("Custom ACP, MCP tools/list, usage and queued native resume passed.");
if(process.argv[1].endsWith("extensions.test.mjs"))wb.stopDiscovery();
