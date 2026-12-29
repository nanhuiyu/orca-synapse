# Synapse 对话地图

在 IDE 侧栏浏览会话分支、编辑节点、添加标签，或导入本机的 Codex、Claude Code 和 DeepSeek Harness 历史记录。侧栏与 MCP 服务共用 SQLite 数据库。

本扩展使用 MIT 许可。分支处理和 DSH 日志读取器改编自 [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse)。安装包内的 `LICENSE.txt` 和 `THIRD_PARTY_NOTICES.md` 分别提供项目许可及上游和打包依赖的许可原文。

## 适配范围

本扩展面向 **VS Code 桌面版**，扩展清单要求 VS Code API `^1.85.0`。Cursor、Windsurf、Kiro、Trae 是兼容目标，具体版本需允许安装本地 VSIX、提供活动栏 Webview，并能启动本机 Node.js 子进程。安装包、桥接进程和 MCP 服务已通过自动化测试，尚未逐一验证这些 IDE。

- **使用侧栏**　无需安装 Orca、配置 MCP 或另开浏览器。可导入本机日志、编辑节点、删除分支、拖动卡片和重排。侧栏与其他指向同一数据库的视图共享布局。
- **使用聊天助手**　按下方说明单独配置 MCP。助手通过工具读写地图，画布显示在 IDE 侧栏。启动 Agent 并自动接回回答是 Orca 插件的功能。

## 从 VSIX 安装

1. 在运行扩展的机器上安装 Node.js 22.19.0 或更新版本。
2. 在 VS Code 的扩展视图中打开「…」，选择「从 VSIX 安装」，选中 `orca-synapse-ide-0.6.0.vsix`。
3. 点击活动栏的 Synapse 图标，或运行命令 `Synapse: Open Conversation Map`。

VSIX 包含画布、历史读取器、桥接进程和 MCP 服务及其 JavaScript 依赖。安装时无需下载仓库或执行 npm 命令。

在窄侧栏中可以拖动画布查看旁支。并排比较两个分支时，建议把侧栏拉宽到约 600 像素，然后点击左下角的缩放百分比让地图适应画布。

## 接入助手

仅使用侧栏无需配置 MCP。要让助手操作同一张地图，按客户端所用的配置格式选一个命令。

| 目标 | 命令 | 顶层字段 |
| --- | --- | --- |
| Copilot 工作区 `.mcp.json` 或其他支持该格式的客户端 | `Synapse: Copy MCP Config JSON` | `mcpServers` |
| VS Code 编辑器管理的 `.vscode/mcp.json` | `Synapse: Copy VS Code MCP Config JSON` | `servers` |

将复制的 `synapse` 条目合并到对应字段中，保留已有服务。侧栏底部「本机共享 · MCP」提供通用的 `mcpServers` 格式。配置包含本机绝对路径，请勿提交到共享仓库。升级扩展、移动安装目录或更改数据库路径后，请重新复制配置并重启对应的 MCP 服务。

## 设置

- `synapse.nodePath` 默认使用 `node`。如果 IDE 找不到 Node，请填写可执行文件的绝对路径。
- `synapse.synapseHome` 指定数据库目录，默认使用环境变量 `SYNAPSE_HOME` 或 `~/.synapse-local`。设置后复制的配置会携带相同的目录。
- `synapse.serverRoot` 留空即可使用内置运行时。开发时可指定受信任的源码仓库根目录，先在该目录执行 `npm ci`。

## 从源码开发和打包

在仓库根目录运行以下命令。

```bash
npm ci
code --extensionDevelopmentPath="$PWD/vscode-extension"
npm run test:vsix
```

单独运行 `npm run package:vsix` 可生成 `artifacts/orca-synapse-ide-0.6.0.vsix`。打包使用文件白名单，随包保留第三方许可。测试会在临时目录解压 VSIX，运行桥接和 MCP 服务并验证 11 个工具和共享数据。

本地包使用 `orca-synapse` 作为 publisher 标识。公开分发前请核对市场发布者账号与清单是否一致，并补齐仓库地址。更改 publisher 会改变扩展 ID。
