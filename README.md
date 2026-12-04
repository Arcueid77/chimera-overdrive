# 会话工作台

Windows 桌面客户端。按工作目录浏览本机多 Agent 会话，使用原 CLI 创建会话或继续原来的会话 ID。

## 打开

- 便携版解压到任意目录，运行目录内的 AgentWorkbench.exe。
- 点右上角关闭会留在系统托盘。单击托盘图标恢复窗口，托盘菜单里的「退出」会关闭工作台。
- 选择目录旁的「＋」创建会话。右键目录名或点「项目偏好」可以保存默认 Agent 和各 Agent 的连接。
- 输入框下方显示会话的供应商。点供应商可切换已保存的连接，下一轮继续使用同一个会话。沿用本机 CLI 时会显示可识别的供应商或路由。
- 在输入框下方选择「执行模式」。模式按会话保存，下一轮发送时应用，各 Agent 的可选项不同。
- 在会话菜单选择「Fork 到…」，选择目标 CLI、连接、模式和历史范围。分支草稿的第一条消息会携带所选对话。
- 右键会话可重命名、置顶或归档到工作台。使用左栏筛选管理隐藏目录和归档，用「任务与审批」查看后台轮次与保留的失败草稿。
- `Ctrl+F` 搜当前会话正文。`Ctrl+K` 的「搜索消息正文」可跨会话找消息，点结果跳到原文。
- 输入区可附加文件、拖入文件或粘贴截图。支持图片的 Agent 会收到内联图片，附件也会随消息带上本机路径。回答中的本机文件链接可打开行号预览。
- 「模型」显示 CLI 报告的模型和推理级别，可为下一轮设置原 CLI 接受的值。留空沿用 CLI 或供应商连接。
- 左下角「管理供应商连接」支持添加独立连接和只读导入 CC Switch。默认沿用已安装 CLI 的配置。

## 本地记录和运行方式

Claude Code 和 Codex 的历史由本机记录索引。Codex 的压缩历史与归档同样可预览。OpenCode、Gemini CLI、Kimi Code、MiniMax Code 和 GitHub Copilot 通过 ACP 发现、加载及运行会话。Antigravity 优先读取本机索引，并使用已安装的 agy 提供原生交互。Agent 的实际可用性取决于本机 CLI、登录和所选供应商。

- Kimi Code 使用本机 `kimi` 的登录与配置。安装 CLI 后，可在终端运行 `kimi login` 完成登录，再在工作台的新会话里选择 Kimi Code。
- MiniMax Code 使用本机 `mcode` 的登录与配置。可用 `mcode login` 登录，国际账号可用 `mcode login --region global`。
- GitHub Copilot 使用本机 `copilot` 的登录或已有供应商配置。需要登录时，可在 Copilot CLI 中运行 `/login`。

工作台设置与密钥保存在 Electron 的应用数据目录。密钥使用 Windows 账户保护。项目默认配置用于新会话，已打开会话保存独立连接。

## 构建

需要 Node.js 24 或兼容版本。安装依赖后通过 `npm start` 运行源码，`npm run check` 执行本地检查。`npm run pack:win` 按 `package.json` 版本生成独立的 Windows x64 便携目录并输出 exe 路径。版本可在工作台设置中查看。
