import readline from "node:readline";
import { randomUUID } from "node:crypto";
const respond=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
for await (const line of readline.createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)continue;
 if(method==="initialize")respond(id,{agentInfo:{name:"Fixture"},agentCapabilities:{loadSession:true}});
 else if(method==="tools/list") respond(id,{tools:[{name:"check-fixture"}]});
 else if(method==="session/list")respond(id,{sessions:[]});
 else if(["session/new","session/load"].includes(method)) respond(id,{sessionId:params.sessionId||randomUUID(),modes:{currentModeId:"plan",availableModes:[{id:"plan"}]}});
 else if(method==="session/prompt"){
   const text=params.prompt[0].text;
   console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:params.sessionId,update:{
     sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Echo: "+text.slice(-500)}}}}));
   respond(id,{stopReason:"end_turn",usage:{inputTokens:42,outputTokens:15}});
 } else respond(id,{});
}
