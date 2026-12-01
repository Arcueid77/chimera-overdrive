const { contextBridge, ipcRenderer } = require("electron");

const invoke = (name, data) => ipcRenderer.invoke("workbench:" + name, data).then((response) => {
  if (!response?.ok) throw new Error(response?.error || "工作台未完成此操作。");
  return response.result;
});

contextBridge.exposeInMainWorld("workbench", {
  list: () => invoke("list"),
  refresh: () => invoke("refresh"),
  history: (key, before) => invoke("history", { key, before }),
  send: (data) => invoke("send", data),
  stop: (id) => invoke("stop", { id }),
  approve: (id, approval, answer) => invoke("approve", { id, approval, answer }),
  addDirectory: () => invoke("add-directory"),
  projectPreferences: (data) => invoke("project-preferences", data),
  saveView: (data) => invoke("save-view", data),
  sessionConnection: (data) => invoke("session-connection", data),
  settings: (data) => invoke("settings", data),
  saveConnection: (data) => invoke("save-connection", data),
  removeConnection: (id) => invoke("remove-connection", { id }),
  ccSwitch: () => invoke("cc-switch"),
  importConnection: (data) => invoke("import-connection", data),
  folder: (cwd) => invoke("folder", { cwd }),
  terminal: (data) => invoke("terminal", data),
  onEvent: (listener) => {
    const handler = (_event, message) => listener(message);
    ipcRenderer.on("workbench:event", handler);
    return () => ipcRenderer.removeListener("workbench:event", handler);
  },
});
