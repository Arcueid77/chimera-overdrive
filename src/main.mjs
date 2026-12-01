import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, nativeTheme, safeStorage, shell } from "electron";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Preferences, ccSwitchEntries, importCcSwitch } from "./preferences.mjs";
import { Workbench } from "./workbench.mjs";
import { isDirectory, safeError } from "./system.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const binaryIcon = path.join(root, "assets", "workbench.ico");
const trayIcon = path.join(root, "assets", "tray.png");
let window;
let tray;
let workbench;
let preferences;
let quitting = false;
let confirmingQuit = false;

app.setName("会话工作台");
if (process.env.AGENT_WORKBENCH_USER_DATA) app.setPath("userData", process.env.AGENT_WORKBENCH_USER_DATA);
if (process.platform === "win32") app.setAppUserModelId("Local.AgentWorkbench");

function publish(kind, payload) {
  if (window && !window.isDestroyed()) window.webContents.send("workbench:event", { kind, payload });
  if (tray && kind === "run") {
    const count = workbench?.runningCount || 0;
    tray.setToolTip(count ? "会话工作台 · " + count + " 条正在运行" : "会话工作台");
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
    title: "会话工作台", icon: binaryIcon, show: false, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#222320" : "#fbfaf6",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  window.setMenuBarVisibility(false);
  window.once("ready-to-show", () => { if (window && !window.isDestroyed()) window.show(); });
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
  window.on("closed", () => { window = null; });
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
  register("send", (input) => workbench.send(input));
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
  register("save-view", (input) => preferences.updateUI(input));
  register("session-connection", async (input) => {
    const entry = workbench.catalog.get(input.key);
    if (!entry) throw new Error("无法找回这条会话。");
    await preferences.bind(entry, input.connection);
    publish("preferences", preferences.snapshot());
    return preferences.snapshot();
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
  workbench = new Workbench(preferences, publish);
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
