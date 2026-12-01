# 会话工作台

Windows 桌面客户端。按工作目录浏览本机多 Agent 会话，使用原 CLI 创建会话或继续原来的会话 ID。

## 打开

- 便携版解压到任意目录，运行目录内的 AgentWorkbench.exe。
- 点右上角关闭会留在系统托盘。单击托盘图标恢复窗口，托盘菜单里的「退出」会关闭工作台。
- 选择目录旁的「＋」创建会话。右键目录名或点「项目偏好」可以保存默认 Agent 和各 Agent 的连接。
- 左下角「管理供应商连接」支持添加独立连接和只读导入 CC Switch。默认沿用已安装 CLI 的配置。

## 本地记录和运行方式

Claude Code 和 Codex 的历史由本机记录索引。Codex 的压缩历史与归档同样可预览。OpenCode、Gemini CLI、Kimi Code、MiniMax Code 和 GitHub Copilot 通过 ACP 发现、加载及运行会话。Antigravity 优先读取本机索引，并使用已安装的 agy 提供原生交互。Agent 的实际可用性取决于本机 CLI、登录和所选供应商。

- Kimi Code 使用本机 `kimi` 的登录与配置。安装 CLI 后，可在终端运行 `kimi login` 完成登录，再在工作台的新会话里选择 Kimi Code。
- MiniMax Code 使用本机 `mcode` 的登录与配置。可用 `mcode login` 登录，国际账号可用 `mcode login --region global`。
- GitHub Copilot 使用本机 `copilot` 的登录或已有供应商配置。需要登录时，可在 Copilot CLI 中运行 `/login`。

工作台设置与密钥保存在 Electron 的应用数据目录。密钥使用 Windows 账户保护。项目默认配置用于新会话，已打开会话保存独立连接。

## 构建

需要 Node.js 24 或兼容版本。安装依赖后通过 npm start 运行源码。npm run check 检查会话分页、压缩历史和项目偏好。npm run pack:win 生成 Windows x64 便携目录。
