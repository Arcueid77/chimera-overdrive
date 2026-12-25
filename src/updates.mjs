import { app, dialog, shell } from "electron";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const latest="https://github.com/Arcueid77/chimera-overdrive/releases/latest";
let busy=false,client;
export async function updates(window, wb) {
  if(busy)return "正在检查或下载更新。";
  busy=true;
  try{
    if(process.platform!=="win32"||!app.isPackaged||!existsSync(path.join(process.resourcesPath,"app-update.yml"))){
      await shell.openExternal(latest);
      return "已打开最新正式版，当前版本 "+app.getVersion()+"。";
    }
    if(!client){
      client=createRequire(import.meta.url)("electron-updater").autoUpdater;
      client.autoDownload=false;
      client.autoInstallOnAppQuit=false;
      client.allowPrerelease=false;
      client.on("error",()=>{}); // check/download reject on errors and surface them via IPC.
    }
    const result=await client.checkForUpdates();
    if(!result?.isUpdateAvailable)return "已是最新正式版 "+app.getVersion()+"。";
    const version=result.updateInfo.version;
    const ask=async(message,detail,ok)=>(await dialog.showMessageBox(window,{type:"question",message,detail,buttons:["取消",ok],defaultId:0,cancelId:0})).response===1;
    if(!await ask("发现 Chimera Overdrive "+version,"从项目的 GitHub Releases 下载安装程序。请确认你信任该未签名发行包。","下载"))return "已取消下载。";
    await client.downloadUpdate();
    if(wb.runningCount)return "更新已下载。请等待任务结束后再次检查更新。";
    if(await ask("重启并安装 "+version+"？","会关闭所有终端和连接，请先保存未写入磁盘的编辑。","安装并重启")){
      if(wb.runningCount)return "已有新任务运行，请稍后重试。";
      client.quitAndInstall(false,true);
    }
    return "已下载更新。";
  }catch{
    const result=await dialog.showMessageBox(window,{type:"warning",message:"无法从 GitHub 检查或下载更新。",buttons:["关闭","打开发行页"],defaultId:0,cancelId:0});
    if(result.response===1)await shell.openExternal(latest);
    return "本次更新未完成。";
  }finally{busy=false;}
}
