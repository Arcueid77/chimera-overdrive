import assert from "node:assert/strict";
import {request} from "node:https";
import { Remote } from "../src/remote.mjs";
const cwd=process.cwd();
const key="approved",calls=[];
const wb={
 knownProject(folder){assert.equal(folder,cwd);},
 publish(){},
 snapshot(){return {projects:[{cwd,name:"Test",sessions:[{key,title:"Example",agent:"fixture"}]},
  {cwd:cwd+"/other",name:"private",sessions:[{key:"other"}]}],
  runs:[{id:"test",cwd,key,agent:"fixture",state:"waiting",text:"Running",prompt:"OK",tools:[],approvals:[{id:"approve",title:"Allow?",choices:[]}]}]};},
 approve(...args){calls.push(args);},
 history(){return {messages:[{text:"history",role:"user"}]};}
};
const r=new Remote(wb);
async function verify(write){
 const s=await r.start(cwd,{write,host:"127.0.0.1"},async()=>{});
 assert.match(s.qr,/^data:image\/png/);
 let secret;
 function post(data,origin=s.url){
  return new Promise((resolve,reject)=>{
   const req=request(s.url+"/api",{method:"POST",rejectUnauthorized:false,agent:false,headers:{
     Origin:origin,"Content-Type":"application/json",Authorization:"Bearer "+secret}},res=>{
      assert.equal(res.socket.getPeerCertificate().fingerprint256,s.fingerprint);
      let text="";res.on("data",x=>text+=x);res.on("end",()=>resolve({code:res.statusCode,...JSON.parse(text)}));});
   req.on("error",reject);req.end(JSON.stringify(data));
  });
 }
 const pair={action:"pair",token:s.link.split("#")[1]};
 assert.equal((await post({action:"list"})).code,403);
 assert.equal((await post(pair,"https://example.org")).code,403);
 secret=(await post(pair)).secret;
 assert.ok(secret);
 assert.equal((await post(pair)).code,403);
 const result=await post({action:"list"});
 assert.deepEqual(result.sessions.map(x=>x.key),[key]);
 assert.equal((await post({action:"history",key:"other"})).code,403);
 assert.equal((await post({action:"history",key})).messages[0].text,"history");
 assert.equal((await post({action:"approve",id:"test",approval:"approve",answer:"deny"})).code,write?200:403);
 r.stop();
 await assert.rejects(post({action:"list"}));
}
try{await verify(false);await verify(true);assert.deepEqual(calls,[["test","approve","deny"]]);}
finally{r.stop();}
console.log("HTTPS device pairing, one-time use, project boundaries, read-only approvals and revocation passed.");
