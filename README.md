# Chimera Overdrive

[官网](https://arcueid77.github.io/chimera-overdrive/) · [下载 0.9.0](https://github.com/Arcueid77/chimera-overdrive/releases/tag/v0.9.0) · [路线与验收](ROADMAP.md) · [MIT](LICENSE)

按项目找回本机的编程对话。从一条消息分出多条路线，把重要约束原样交给另一个 CLI，再对照 Git 差异挑选实现。

**A local workbench for eight coding CLIs.** Resume a native session, fork at a message with a visible context budget, and compare work in isolated Git worktrees. The desktop interface is in Simplified Chinese.

![从 Git 差异中选择一行带回对话，示例数据](docs/images/workspace-090.png)

## 下载与启动

| 平台 | 文件 | 启动 |
| --- | --- | --- |
| Windows x64 | [安装版](https://github.com/Arcueid77/chimera-overdrive/releases/download/v0.9.0/Chimera-Overdrive-Setup-0.9.0-x64.exe) · [便携 ZIP](https://github.com/Arcueid77/chimera-overdrive/releases/download/v0.9.0/Chimera-Overdrive-0.9.0-win32-x64.zip) | 安装，或完整解压后运行 `AgentWorkbench.exe` |
| macOS | [Apple Silicon](https://github.com/Arcueid77/chimera-overdrive/releases/download/v0.9.0/Chimera-Overdrive-0.9.0-darwin-arm64.zip) · [Intel](https://github.com/Arcueid77/chimera-overdrive/releases/download/v0.9.0/Chimera-Overdrive-0.9.0-darwin-x64.zip) | 解压后打开 Chimera Overdrive.app |
| Linux x64 | [tar.gz](https://github.com/Arcueid77/chimera-overdrive/releases/download/v0.9.0/Chimera-Overdrive-0.9.0-linux-x64.tar.gz) | 解压后运行 `./AgentWorkbench` |

安装一个需要的 CLI 并按其要求登录。Git 功能依赖本机 Git，GitHub 面板需要已登录的 `gh`。发行包未使用开发者证书签名，macOS 版本未公证。请从项目发行页下载并比对 [SHA-256](https://github.com/Arcueid77/chimera-overdrive/releases/download/v0.9.0/SHA256SUMS.txt)。Windows 安装版可在开发工作区检查更新，其他版本从发行页更新。

## 开始一个任务

1. 用 `Ctrl+K` 找到项目里的会话。选择任意一条消息下的「从此处 Fork」，选择原 CLI 或另一款 CLI。
2. 固定必须保留的要求，排除无关内容，检查窗口估算与摘录。要隔离代码时选择一个已提交版本。新目录不会包含原目录中尚未提交的改动。
3. 用 `Ctrl+J` 打开开发工作区。在「协作」安排成员和复核者，在「接力」并排查看会话，在 Git 面板选择改动行并写下评审意见。
4. 在「连接」选择内网地址，核对临时证书指纹后扫码。只读是默认值。允许操作后，配对设备可以续聊、停止任务、排队和处理审批。

<details>
<summary>查看交接预览和更多操作</summary>

![消息级 Fork 与窗口预算](docs/images/handoff-090.png)

- Windows 下点右上角关闭会留在系统托盘。单击托盘图标恢复窗口，托盘菜单里的「退出」会关闭工作台。
- 选择目录旁的「＋」创建会话。右键目录名或点「项目偏好」可以保存默认 Agent 和各 Agent 的连接。
- 输入框下方显示会话的供应商。点供应商可切换已保存的连接，下一轮继续使用同一个会话。沿用本机 CLI 时会显示可识别的供应商或路由。
- 在输入框下方选择「执行模式」。模式按会话保存，下一轮发送时应用，各 Agent 的可选项不同。
- 在会话菜单选择「Fork 到…」或点一条消息下方的「从此处 Fork」。可以在原 CLI 新建会话，也可以选其他 CLI。从消息创建分支时默认带入截至该条消息的历史。可更换连接、模式、模型及要带入的消息。预览显示目标窗口、估算用量和压缩结果，也可以手填窗口。Codex 会话菜单还提供保留完整原生历史的 Codex 分支。
- 右键会话可重命名、置顶、归档或导出 Markdown 和 JSON。使用「任务与审批」查看后台轮次、恢复记录和失败草稿。系统通知可以在设置中切换。
- Codex 原会话被占用时，可将文字排队交给原窗口执行和审批。任务与审批会标记何时看到原会话收到消息或写回回复。
- `Ctrl+F` 搜当前会话正文。`Ctrl+K` 的「搜索消息正文」支持按项目、Agent 和日期筛选，索引保存在本机，点击结果可跳到原文。
- 会话顶部的「改动」显示工作台在本轮前后观察到的 Git 文件差异。已有修改标在文件旁。只有文件仍符合本轮后的快照时，才会执行用户确认的恢复操作。
- Git 项目的「项目偏好」可以从当前提交开独立工作目录。新目录使用分离的 HEAD，可以创建独立会话。
- 输入区可附加文件、拖入文件或粘贴截图。支持图片的 Agent 会收到内联图片，附件也会随消息带上本机路径。回答中的本机文件链接可打开行号预览。
- 「模型」显示 CLI 报告的模型和推理级别，可为下一轮设置原 CLI 接受的值。留空沿用 CLI 或供应商连接。
- 左下角「管理供应商连接」支持添加独立连接和只读导入 CC Switch。默认沿用已安装 CLI 的配置。

</details>

## 本地记录和运行方式

Claude Code 和 Codex 的历史由本机记录索引。Codex 的压缩历史与归档同样可预览。OpenCode、Gemini CLI、Kimi Code、MiniMax Code 和 GitHub Copilot 通过 ACP 发现、加载及运行会话。Antigravity 优先读取本机索引，并使用已安装的 agy 提供原生交互。Agent 的实际可用性取决于本机 CLI、登录和所选供应商。

- Kimi Code 使用本机 `kimi` 的登录与配置。安装 CLI 后，可在终端运行 `kimi login` 完成登录，再在工作台的新会话里选择 Kimi Code。
- MiniMax Code 使用本机 `mcode` 的登录与配置。可用 `mcode login` 登录，国际账号可用 `mcode login --region global`。
- GitHub Copilot 使用本机 `copilot` 的登录或已有供应商配置。需要登录时，可在 Copilot CLI 中运行 `/login`。

设置、索引、会话摘录、调度记录与本地改动快照保存在应用数据目录。连接密钥使用操作系统的凭据保护。请将工作台数据和导出文件视为敏感内容。模型用量来自 CLI 报告或本地估算，费用取决于供应商账单。

### 使用边界

- 跨 CLI 携带选中的对话文字。目标窗口未报告时使用保守预算，可手动改写。按需回查依赖本机 Node.js 和目标 CLI 对 MCP 的支持，查询范围仅限本轮获授权的历史。模型可能将内容发给远程服务。
- 只运行可信的 CLI、项目和扩展。命令参数会以明文存储，请勿填写凭据。工作树仅隔离代码改动。计划任务需要桌面进程在线，退出不会在云端接着运行。
- 远程功能默认关闭。配对链接只用一次，3 分钟有效。连接最长 8 小时，关闭即撤销。仅在可信网络上使用，核对桌面显示的证书指纹。可操作权限允许 Agent 以本机权限执行任务，不要公开配对链接或将端口暴露在公网。

## 开发和验证

使用 Node.js 24 和 npm，在目标平台执行以下命令。

```sh
npm ci
npm run check
npm run check:desktop
npm start
```

`npm run pack` 生成当前平台应用目录。`npm run package:release` 生成压缩包，在 Windows x64 上额外构建 NSIS 安装包和更新元数据。成品测试运行在临时项目和独立应用数据目录中，可使用 `node scripts/desktop.test.mjs "<可执行文件路径>"` 单独复验。[构建记录](https://github.com/Arcueid77/chimera-overdrive/actions/workflows/desktop.yml) 包含各平台结果。

本仓库代码使用 [MIT 许可](LICENSE)。第三方依赖和本机 CLI 各自适用原有许可。
