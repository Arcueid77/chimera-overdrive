import { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, nativeTheme, safeStorage, shell } from "electron";
import { fileURLToPath } from "node:url";
import { readFile,stat,writeFile } from "node:fs/promises";
import path from "node:path";
import { git, isolate, projectOperation } from "./repository.mjs";
import { manage } from "./extensions.mjs";
import { updates } from "./updates.mjs";
import { Remote } from "./remote.mjs";
import { Team } from "./team.mjs";
import { Panels } from "./panels.mjs";
import { Preferences, ccSwitchEntries, importCcSwitch } from "./preferences.mjs";
import { Workbench } from "./workbench.mjs";
import { previewReference, resolveReference, saveClipboardImage, verifyAttachments } from "./content.mjs";
import { isDirectory, safeError } from "./system.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const binaryIcon = path.join(root, "assets", "workbench.ico");
const trayIcon = path.join(root, "assets", "tray.png");
const panels = new Panels(()=>window,publish);
let window;
let tray;
let workbench;
let team;
let remote;
let preferences;
let quitting = false;
let confirmingQuit = false;
const notified = new Map();

app.setName("Chimera Overdrive");
// Keep existing projects, dispatch history and encrypted connections across the rename.
app.setPath("userData", process.env.AGENT_WORKBENCH_USER_DATA || path.join(app.getPath("appData"), "会话工作台"));
if (process.platform === "win32") app.setAppUserModelId("Local.AgentWorkbench");

function publish(kind, payload) {
  if(kind==="run") team?.event(payload);
  if (window && !window.isDestroyed()) window.webContents.send("workbench:event", { kind, payload });
  if (tray && kind === "run") {
    const count = workbench?.runningCount || 0;
    tray.setToolTip(count ? "会话工作台 · " + count + " 条正在运行" : "会话工作台");
  }
  if (kind === "run" && preferences?.snapshot().notifications && Notification.isSupported() && payload?.id) {
    const titles = { waiting: "会话等待审批", failed: "会话发送失败", completed: "会话本轮完成", recorded: "原会话已写回回复" };
    const previous = notified.get(payload.id);
    if (titles[payload.state] && previous !== payload.state && !window?.isFocused()) {
      const notice = new Notification({ title: titles[payload.state], body: "会话工作台 · 点击查看任务", icon: trayIcon });
      notice.on("click", () => { present(); publish("tasks", null); });
      notice.show();
    }
    notified.set(payload.id, payload.state);
    if (notified.size > 150) notified.delete(notified.keys().next().value);
  }
}

function present() {
  if (!window || window.isDestroyed()) { createWindow(); return; }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

async function requestQuit() {
  if (confirmingQuit) return;
  if (workbench.runningCount) {
    confirmingQuit = true;
    try {
      const result = await dialog.showMessageBox({
        type: "question", title: "退出工作台", message: "还有会话正在运行。退出会停止这些会话的当前轮次。",
        buttons: ["留在后台", "退出"], defaultId: 0, cancelId: 0, icon: binaryIcon,
      });
      if (result.response !== 1) return;
    } finally { confirmingQuit = false; }
  }
  quitting = true;
  workbench.stopAll();
  app.quit();
}

function trayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开会话工作台", click: present },
    { label: "任务与审批", click: () => { present(); publish("tasks", null); } },
    { label: "关闭窗口时留在托盘", type: "checkbox", checked: preferences.tray,
      click: (menuItem) => {
        void preferences.settings({ closeToTray: menuItem.checked }).then(() => {
          trayMenu();
          publish("preferences", preferences.snapshot());
        }).catch((error) => publish("error", safeError(error)));
      },
    },
    { type: "separator" },
    { label: "退出", click: () => { void requestQuit(); } },
  ]));
}

function createWindow() {
  window = new BrowserWindow({
    width: 1320, height: 860, minWidth: 800, minHeight: 560,
    title: "Chimera Overdrive", icon: process.platform==="win32"?binaryIcon:trayIcon, show: false, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#222320" : "#fbfaf6",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: process.env.CHIMERA_TEST_OFFLINE !== "1",
    },
  });
  window.setMenuBarVisibility(false);
  window.once("ready-to-show", () => { if (window && !window.isDestroyed() && process.env.CHIMERA_TEST_OFFLINE !== "1") window.show(); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.on("close", (event) => {
    if (!quitting && preferences.tray && tray) {
      event.preventDefault();
      window.hide();
    } else if (!quitting && workbench.runningCount) {
      event.preventDefault();
      void requestQuit();
    }
  });
  window.on("closed", () => { panels.close(); window = null; });
  void window.loadFile(path.join(root, "ui", "index.html")).catch((error) => {
    dialog.showErrorBox("无法打开会话工作台", safeError(error));
  });
}

function register(name, action) {
  ipcMain.handle("workbench:" + name, async (event, input) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error("工作台窗口已关闭。");
    }
    try { return { ok: true, result: await action(input || {}) }; }
    catch (error) { return { ok: false, error: safeError(error) }; }
  });
}

function bindActions() {
  register("list", () => workbench.snapshot());
  register("refresh", () => workbench.refresh());
  register("history", (input) => workbench.history(input.key, input.before));
  register("search-messages", (input) => workbench.searchMessages(input));
  register("cancel-search", (input) => workbench.cancelSearch(input.request));
  register("history-match", (input) => workbench.historyMatch(input));
  register("preview-fork", (input) => workbench.previewFork(input));
  register("inspect-session", (input) => workbench.inspectSession(input.key));
  register("changes", (input) => workbench.changes(input.key));
  register("change-diff", (input) => workbench.changeDiff(input));
  register("restore-change", async (input) => {
    const answer = await dialog.showMessageBox(window, { type: "question", title: "恢复文件", message: "将这个文件恢复到本轮发送前？",
      detail: String(input.path || ""), buttons: ["取消", "恢复"], defaultId: 0, cancelId: 0 });
    if (answer.response !== 1) return false;
    await workbench.restoreChange(input, (file) => shell.trashItem(file));
    return true;
  });
  register("create-worktree", async (input) => {
    const result = await dialog.showOpenDialog(window, { title: "选择独立工作目录的空文件夹", properties: ["openDirectory", "createDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    return workbench.newWorktree(input.cwd, result.filePaths[0]);
  });
  register("export-session", async (input) => {
    const format = input.format === "json" ? "json" : "md";
    const session = workbench.catalog.get(input.key);
    if (!session) throw new Error("找不到要导出的会话。");
    const name = session.title.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-").slice(0, 80).trim() || "会话";
    const output = await dialog.showSaveDialog(window, { title: "导出会话", defaultPath: name + "." + format,
      filters: [{ name: format === "json" ? "JSON" : "Markdown", extensions: [format] }] });
    if (output.canceled || !output.filePath) return false;
    await writeFile(output.filePath, await workbench.exportSession(input.key, format), "utf8");
    return true;
  });
  register("attach-files", async () => {
    const result = await dialog.showOpenDialog(window, { title: "附加本机文件", properties: ["openFile", "multiSelections"] });
    return result.canceled ? [] : verifyAttachments(result.filePaths);
  });
  register("dropped-files", (input) => verifyAttachments(input.paths));
  register("clipboard-image", (input) => saveClipboardImage(app.getPath("userData"), input));
  register("open-reference", async (input) => {
    const cwd = workbench.catalog.get(input.key)?.cwd || (input.cwd ? workbench.knownProject(input.cwd) : "");
    const reference = resolveReference(input.href, cwd);
    if (reference.kind === "web") { await shell.openExternal(reference.url); return null; }
    return previewReference(reference);
  });
  register("reveal-reference", (input) => {
    const reference = resolveReference(input.path);
    if (reference.kind !== "file") throw new Error("请选择本机文件。");
    shell.showItemInFolder(reference.path);
  });
  register("studio", async (data) => {
    const confirm = async(message, detail) => {
      const reply=await dialog.showMessageBox(window,{type:"question",message,detail,buttons:["取消","确认"],defaultId:0,cancelId:0});
      if(reply.response!==1)throw Error("已取消。");
    };
    if(data.action==="updates")return updates(window,workbench);
    if (data.action==="clone"){
      const url=new URL(data.url);
      if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash)throw Error("请输入不含密钥的 HTTPS 仓库地址。");
      const result=await dialog.showOpenDialog(window,{title:"选择空文件夹",properties:["openDirectory","createDirectory"]});
      if(result.canceled)return;
      const folder=result.filePaths[0];
      await confirm("克隆远程项目？",url.href+"\n"+folder);
      await git(folder,"clone","--",url.href,".");
      await preferences.addFolder(folder);
      publish("catalog",null);
      return folder;
    }
    if(data.action==="remoteState")return remote.status();
    if(data.action==="remoteStart")return remote.start(data.cwd,data,confirm);
    if(data.action==="remoteStop")return remote.stop();
    if (data.action.startsWith("web")) return panels.browse(data);
    if (data.action==="binary") {
      const files=await dialog.showOpenDialog(window,{title:"选择可执行文件",properties:["openFile"]});
      return files.filePaths[0]||"";
    }
    const cwd = workbench.knownProject(data.cwd);
    if (["skills","extensions","extensionAdd","extensionRemove","extensionTest","extensionToggle","diagnose","pricing"].includes(data.action))return manage(workbench,cwd,data,confirm);
    if(data.action.startsWith("team"))return team.run(cwd,data,confirm);
    if (data.action==="isolate"){
      const item=await isolate(cwd,path.join(app.getPath("userData"),"worktrees"),data.head||"HEAD");
      await preferences.addFolder(item.cwd);
      workbench.dispatch.set("checkout:"+item.cwd,{source:cwd,head:item.head});
      return {...item,snapshot:workbench.snapshot()};
    }
    if(data.action==="importChat"){
      const files=await dialog.showOpenDialog(window,{title:"将导出的对话导入草稿",properties:["openFile"],filters:[{name:"记录",extensions:["json"]}]});
      if(!files.filePaths[0])return;
      const file=files.filePaths[0];
      if((await stat(file)).size>8000000)throw Error("请选择 8 MB 以下的导出记录。");
      const rows=JSON.parse(await readFile(file,"utf8")).messages;
      if(!Array.isArray(rows))throw Error("缺少 messages 记录。");
      const text=JSON.stringify(rows.filter(r=>r&&["user","assistant"].includes(r.role)&&typeof r.text==="string").map(({text,role})=>({text,role})));
      if(text.length>50000)throw Error("导入文本过长，请分段导出或使用原会话 Fork。");
      return text;
    }
    if(["notes","saveNote","forget"].includes(data.action)){
      const key="notes:"+cwd,notes=workbench.dispatch.get(key);
      if(data.action==="notes")return notes;
      if(data.action==="forget")return workbench.dispatch.set(key,notes.filter(n=>n.id!==data.id));
      if(!data.text?.trim())throw Error("请填写内容。");
      return workbench.dispatch.set(key,[{id:crypto.randomUUID(),text:data.text.slice(0,8000)},...notes]);
    }
    if (data.action==="recall")return workbench.recall(data.key,data.q);
    if (data.action.startsWith("term")) return panels.terminal(data,cwd);
    if (data.action==="stats") return workbench.dispatch.stats(data.all?"":cwd,data.since||0);
    return projectOperation(cwd,data,confirm);
  });
  register("followup", (input) => workbench.followup(input));
  register("send", (input) => workbench.send(input));
  register("queue-original", (input) => workbench.queue(input));
  register("check-run", (input) => workbench.checkPending(input.id));
  register("dismiss-run", async (input) => {
    await preferences.clearRun(input.id);
    return workbench.snapshot();
  });
  register("retry", (input) => workbench.retry(input));
  register("stop", (input) => workbench.stop(input.id));
  register("approve", (input) => workbench.approve(input.id, input.approval, input.answer));
  register("add-directory", async () => {
    const result = await dialog.showOpenDialog(window, { title: "添加工作目录", properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    await preferences.addFolder(result.filePaths[0]);
    publish("catalog", null);
    return result.filePaths[0];
  });
  register("project-preferences", async (input) => {
    const cwd = workbench.knownProject(input.cwd);
    await preferences.updateProject(cwd, input);
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
  });
  register("project-organize", async (input) => {
    const cwd = workbench.knownProject(input.cwd);
    if (input.remove === true) await preferences.removeFolder(cwd);
    if (typeof input.hidden === "boolean") await preferences.hideProject(cwd, input.hidden);
    publish("catalog", null);
    return workbench.snapshot();
  });
  register("session-organize", async (input) => {
    if (!workbench.catalog.get(input.key)) throw new Error("无法找回这条会话。");
    await preferences.sessionView(input.key, input);
    publish("catalog", null);
    return workbench.snapshot();
  });
  register("dismiss-failure", async (input) => {
    if (preferences.failures[input.key]?.id === input.id) await preferences.clearFailure(input.key);
    publish("catalog", null);
    return workbench.snapshot();
  });
  register("save-view", (input) => preferences.updateUI(input));
  register("local-provider", (input) => workbench.localProvider(input));
  register("session-connection", async (input) => {
    await workbench.setSessionConnection(input.key, input.connection);
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
  });
  register("session-execution-mode", async (input) => {
    const entry = workbench.catalog.get(input.key);
    if (!entry) throw new Error("无法找回这条会话。");
    await preferences.bind(entry, preferences.binding(entry), input.executionMode);
    const snapshot = preferences.snapshot();
    publish("preferences", snapshot);
    return snapshot;
  });
  register("session-model", async (input) => {
    await workbench.setSessionModel(input.key, input.modelSelection);
    const snapshot = preferences.snapshot();
    publish("preferences", snapshot);
    return snapshot;
  });
  register("settings", async (input) => {
    await preferences.settings(input);
    applyAppearance();
    trayMenu();
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
  });
  register("save-connection", async (input) => {
    const { id, agent, name, endpoint, model, authKind, key } = input;
    await preferences.saveConnection({ id, agent, name, endpoint, model, authKind, key });
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
  });
  register("remove-connection", async (input) => {
    await preferences.removeConnection(input.id);
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
  });
  register("cc-switch", () => ccSwitchEntries());
  register("import-connection", async (input) => {
    await importCcSwitch(preferences, input);
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
  });
  register("folder", async (input) => {
    const cwd = workbench.knownProject(input.cwd);
    if (!isDirectory(cwd)) throw new Error("该目录当前不可访问。");
    const failure = await shell.openPath(cwd);
    if (failure) throw new Error(failure);
  });
  register("terminal", (input) => workbench.openTerminal(input));
}

function applyAppearance() { nativeTheme.themeSource = preferences.snapshot().appearance || "system"; }

async function boot() {
  preferences = new Preferences(path.join(app.getPath("userData"), "workbench.json"), safeStorage);
  await preferences.load();
  workbench = new Workbench(preferences, publish, app.getVersion());
  remote=new Remote(workbench);
  team=new Team(workbench);
  team.startClock();
  applyAppearance();
  bindActions();
  Menu.setApplicationMenu(null);
  if (process.platform === "win32") {
    const image = nativeImage.createFromPath(trayIcon);
    if (!image.isEmpty()) {
      tray = new Tray(image);
      tray.setToolTip("会话工作台");
      tray.on("click", present);
      tray.on("double-click", present);
      trayMenu();
    }
  }
  createWindow();
  workbench.startDiscovery();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", present);
  app.on("activate", () => { if (workbench) present(); });
  app.on("before-quit", () => {
    quitting = true;
    remote?.stop();
    team?.close();
    workbench?.stopDiscovery();
    workbench?.stopAll();
    tray?.destroy();
    tray = null;
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.whenReady().then(boot).catch((error) => {
    dialog.showErrorBox("会话工作台启动失败", safeError(error));
    app.exit(1);
  });
}
