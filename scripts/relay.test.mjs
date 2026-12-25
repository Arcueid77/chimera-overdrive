import assert from "node:assert/strict";
import {planHandoff,collectHandoff} from "../src/handoff.mjs";
import {connectRecall,snapshotId} from "../src/recall.mjs";
import {identity} from "../src/system.mjs";
import {RpcProcess} from "../src/rpc.mjs";
const constraint="本次发布只提供便携包，不生成安装程序。";
const all=Array.from({length:120},(_,i)=>({role:i%2?"assistant":"user",fingerprint:identity(String(i)),
 text:i===50?constraint:i===52?"PRIVATE_EXCLUDED":i===119?"AFTER_CHECKPOINT":"record "+i+" "+"x".repeat(1200)}));
const fork={sourceAgent:"codex",range:"through",sourceKey:"test",anchor:all[117].fingerprint,excluded:[all[52].fingerprint]};
const rows=await collectHandoff(async()=>({messages:all,before:null}),fork);
assert.equal(rows.length,118);
assert.notEqual(snapshotId(all),snapshotId(rows));
const normal=planHandoff(rows,fork,"continue",{window:8192});
assert.ok(normal.compressed);
assert.ok(!normal.text.includes(constraint));
fork.pinned=[all[50].fingerprint];
for(const window of [4096,8192,32000,128000]){
 const plan=planHandoff(rows,fork,"continue",{window});
 assert.ok(plan.text.includes(constraint));
 assert.doesNotMatch(plan.text,/PRIVATE_EXCLUDED|AFTER_CHECKPOINT/);
 assert.ok(plan.estimated<=plan.budget);
 assert.equal(plan.full+plan.losses.length,117);
}
assert.throws(()=>planHandoff(rows,{...fork,pinned:rows.slice(0,30).map(r=>r.fingerprint)},"continue",{window:4096}),/固定/);
const tools={mcpServers:[],sdk:{},args:[]};
const release=await connectRecall(tools,rows,fork);
const rpc=new RpcProcess(tools.sdk.chimera_history,[]);
try {
 for(const [query,n] of [["便携包",1],["PRIVATE_EXCLUDED",0],["AFTER_CHECKPOINT",0]]){
  const data=await rpc.call("tools/call",{name:"recall",arguments:{query}},5000);
  assert.equal(JSON.parse(data.content[0].text).total,n);
 }
 await release();
 assert.ok((await rpc.call("tools/call",{name:"recall",arguments:{}},5000)).isError);
}finally{await rpc.shutdown();}
console.log("Pinned constraints, cutoff, exclusions, budget failures and expiring recall verified.");
