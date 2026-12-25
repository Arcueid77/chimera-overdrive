"use strict";
(()=>{
 const {add,bind,call,row,btn,section,hint,value,open}=studio;
 add("remote",async()=>{
   const state=await call("remoteState");
   if(state.url)return section(state.paired?"设备已连接":"等待设备配对",hint(state.cwd+"\n"+(state.write?"可发送和审批":"只读")+" · "+dateTime(state.expires)+" 到期")+
     (state.qr?'<img src="'+state.qr+'" alt="一次性配对码">'+hint("仅限一台可信设备，配对码三分钟内有效。首次访问使用临时自签名证书，请先比对下方指纹。")+
       btn("copyPair","复制配对链接"):hint(state.paired?state.url:"链接已过期，请关闭后重开。"))+
     hint("证书 SHA-256\n"+state.fingerprint)+row(btn("visit","刷新","remote")+btn("remoteStop","关闭并撤销授权","","hot")));
   return section("从其他设备接入",hint(studio.cwd()+"\n仅共享这个项目。使用临时 HTTPS 服务，退出即失效。")+
     '<select id="d-host">'+state.addresses.map(a=>'<option value="'+a+'">'+a+(a==="127.0.0.1"?" · 仅本机":" · 内网")+'</option>').join("")+'</select>'+
     '<label class="check"><input type="checkbox" id="d-write">允许续聊、排队、停止和审批</label>'+
     hint("只在可信网络上启用。链接等同临时访问凭据，请勿公开。无需配置公网端口。")+btn("remoteStart","生成配对码","","hot"));
 });
 bind("remoteStart",async()=>{await call("remoteStart",{host:value("host"),write:get("d-write").checked});await open("remote");});
 bind("remoteStop",async()=>{await call("remoteStop");await open("remote");});
 bind("copyPair",async()=>{const s=await call("remoteState");if(!s.link)throw Error("该链接已失效。");await navigator.clipboard.writeText(s.link);notify("一次性链接已复制");});
 api.onEvent(({kind})=>{if(kind==="paired"&&studio.tab()==="remote")void open("remote");});
})();
