const { contextBridge, ipcRenderer, webUtils } = require("electron");

const invoke = (name, data) => ipcRenderer.invoke("workbench:" + name, data).then((response) => {
  if (!response?.ok) throw new Error(response?.error || "工作台未完成此操作。");
  return response.result;
});

contextBridge.exposeInMainWorld("workbench", {
  list: () => invoke("list"),
  refresh: () => invoke("refresh"),
  history: (key, before) => invoke("history", { key, before }),
  searchMessages: (data) => invoke("search-messages", data),
  cancelSearch: (request) => invoke("cancel-search", { request }),
  historyMatch: (data) => invoke("history-match", data),
  previewFork: (data) => invoke("preview-fork", data),
  inspectSession: (key) => invoke("inspect-session", { key }),
  changes: (key) => invoke("changes", { key }),
  changeDiff: (data) => invoke("change-diff", data),
  restoreChange: (data) => invoke("restore-change", data),
  createWorktree: (cwd) => invoke("create-worktree", { cwd }),
  exportSession: (key, format) => invoke("export-session", { key, format }),
  attachFiles: () => invoke("attach-files"),
  droppedFiles: (files) => invoke("dropped-files", { paths: files.map((file) => webUtils.getPathForFile(file)).filter(Boolean) }),
  clipboardImage: (data) => invoke("clipboard-image", { data }),
  openReference: (data) => invoke("open-reference", data),
  revealReference: (path) => invoke("reveal-reference", { path }),
  followup: (data) => invoke("followup", data),
  studio: (action, data = {}) => invoke("studio", { ...data, action }),
  send: (data) => invoke("send", data),
  queueOriginal: (data) => invoke("queue-original", data),
  checkRun: (id) => invoke("check-run", { id }),
  dismissRun: (id) => invoke("dismiss-run", { id }),
  retry: (data) => invoke("retry", data),
  stop: (id) => invoke("stop", { id }),
  approve: (id, approval, answer) => invoke("approve", { id, approval, answer }),
  addDirectory: () => invoke("add-directory"),
  projectPreferences: (data) => invoke("project-preferences", data),
  projectOrganize: (data) => invoke("project-organize", data),
  sessionOrganize: (data) => invoke("session-organize", data),
  dismissFailure: (data) => invoke("dismiss-failure", data),
  saveView: (data) => invoke("save-view", data),
  localProvider: (data) => invoke("local-provider", data),
  sessionConnection: (data) => invoke("session-connection", data),
  sessionExecutionMode: (data) => invoke("session-execution-mode", data),
  sessionModel: (data) => invoke("session-model", data),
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
