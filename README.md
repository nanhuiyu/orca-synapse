# Orca Synapse

[![下载最新版 VS Code 插件（VSIX）](https://img.shields.io/badge/VS%20Code-下载最新版插件%20%28VSIX%29-007ACC?style=for-the-badge)](https://github.com/nanhuiyu/orca-synapse/releases/latest/download/orca-synapse-ide.vsix)

**把多个 Agent 的问答整理成一张共享地图，从任意节点查看上下文、比较分支或继续追问。**

[English README](README.en.md) · [MIT 许可](LICENSE) · [快速开始](#快速开始) · [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [第三方许可说明](THIRD_PARTY_NOTICES.md)

Orca Synapse 是一个独立维护的项目，部分代码改编自 [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse)。原项目为 DeepSeek Harness 提供可视化会话工作台。本项目通过本机 SQLite 和 MCP 让多个助手共享同一张地图。[了解代码来源与许可](#致谢与开源许可)。

## 适配对象与功能范围

v0.6.0 提供三个画布入口。**Orca 侧栏**和 **VS Code 扩展侧栏**可直接在应用内使用。**独立 Web 工作台**可在本机浏览器中打开。

| 使用环境 | 在哪里打开地图 | 可以导入哪些会话 | 从节点继续追问 |
| --- | --- | --- | --- |
| [Orca 桌面工作台](#orca-侧栏) | 加载原生插件，打开 Synapse 侧栏 | Orca 历史和当前会话，支持选择本机日志 | 预览上下文后启动工作区内的 Agent，完成后自动接回回答 |
| [VS Code 及兼容 IDE](#ide-侧栏) | 安装 VSIX，点击活动栏的 Synapse | 本机 Codex、Claude Code、DeepSeek Harness（DSH）日志 | 可另配 MCP 让助手读写地图，侧栏不启动 Agent |
| [本机 Web 工作台](#本机-web-工作台)（可选） | 运行 `npm run web`，在浏览器中打开 | 与 IDE 侧栏相同 | 与 IDE 侧栏相同 |

**兼容性与验证范围**

- **桌面与 IDE**　Orca 插件已在本机加载验证。已在 Windows 的 VS Code 1.151.1 中安装 VSIX，验证侧栏打开、读取测试地图和刷新命令。[安装包测试](test/vsix-smoke.mjs)还会检查桥接进程与 MCP 服务能否共享数据。Cursor、Windsurf、Kiro、Trae 是兼容目标，具体版本需支持安装 VSIX 和 Webview 侧栏，尚未逐一实机验证。
- **历史导入与 MCP**　可从本机的 Codex、Claude Code 和 DSH 日志导入会话。支持本机 `stdio` 的助手还可以通过 MCP 读写地图。单独配置 MCP 不会在助手的聊天窗口中添加画布，请在上表的三个入口之一查看结果。

三个入口指向同一份数据库（默认 `~/.synapse-local/maps.sqlite`）时共享地图。均支持搜索、编辑、标签、删除分支、拖动和重排。

---

## Orca 侧栏预览

| 多分支思维画布 | 详情 Markdown 渲染与标签 |
| :---: | :---: |
| ![多分支思维画布](docs/images/canvas-branches.png) | ![详情 Markdown 与代码复制](docs/images/detail-markdown.png) |

| 智能体会话历史中心 | 预览选轮与本机日志兜底 |
| :---: | :---: |
| ![智能体会话历史](docs/images/history-browse.png) | ![多选预览与本机日志](docs/images/history-preview.png) |

| 从节点交给 Agent 追问 | 本机 MCP 状态与一键复制配置 |
| :---: | :---: |
| ![交给 Agent 追问](docs/images/agent-followup.png) | ![MCP 状态与配置](docs/images/mcp-info.png) |

---

## 核心能力

- **浏览分支**　平移、缩放、折叠子树或聚焦单条分支。窄侧栏纵向排列，宽视图横向排列。节点详情支持 Markdown 表格、任务列表和代码复制。
- **整理会话**　在支持导入的入口按工作区筛选，一次预览 1–8 个会话，选择要导入的轮次。删除节点时可保留并上移子节点，或删除整条分支。
- **在 Orca 中追问**　预览选中节点及其祖先的内容，排除旁支，再启动结构化聊天。可停止自动接回，也可在重启后继续等待结果。
- **共享地图**　本机 MCP 服务提供 11 个工具。Orca、IDE 和 Web 的「本机共享 · MCP」面板可查看数据库路径、工具清单并复制配置与提示词。

---

## 工作流示意

```text
                [原始研究问题]
                       │
                [Codex 初步分析]
                       │
           ┌───────────┴───────────┐
           ↓                       ↓
   [DeepSeek 理论推导]       [Antigravity 方案验证]
        (待验证)                   (已采纳)
           │                       │
           ↓                       ↓
    继续追问 / 修订           MCP get_map_outline
                             供其他 Agent 读取汇总
```

---

## 快速开始

从源码运行时，请克隆本仓库或下载并解压源码，进入包含 `package.json` 和 `server.mjs` 的根目录。下面三个入口任选其一。已有 VSIX 安装包可直接跳到 [IDE 侧栏](#ide-侧栏)。

### 环境要求

- **Node.js** `>= 22.19.0`（使用内置 `node:sqlite` 与 `node:zlib` Zstandard 支持）
- **Orca** `>= 1.4.276`（仅 Orca 插件模式需要；独立 Web 工作台与 MCP 服务不依赖 Orca）

### Orca 侧栏

先安装依赖并生成本机配置。Linux 默认使用 `orca-ide`，请相应替换下方命令中的 `orca`。其他平台默认使用 `orca`。可通过 `ORCA_CLI_COMMAND` 指定安装脚本使用的 CLI 路径。

```bash
npm ci
npm run setup
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
orca plugin dev load ./plugin --json
```

加载时请核对 [Orca 权限](#orca-权限与本机配置)，按提示批准后打开 Synapse 侧栏。

#### 导入历史会话

- 同名聊天可按 Agent、时间和会话编号末 8 位区分。目录中的消息数统计单条发言，预览只计算已配对的完整问答。工具记录会占用 Orca 最近 100 条记录的额度。
- 找不到聊天正文或预览不全时，点击「改读此会话的本机日志」。可读取本机 Codex、Claude Code、DSH 日志，以及 Orca 保存的 Antigravity 会话数据库。读取后仍需确认导入。多个库匹配同一编号时会停止读取。
- Antigravity 支持已验证的 Orca 本机 SQLite 格式（`agy-sessions/<配置目录>/conversations/<会话编号>.db`）。只取当前会话中的用户问题与对应的最后一条可见回答。独立 Web 和 IDE 不扫描这些数据库。

### IDE 侧栏

扩展清单要求 VS Code API `^1.85.0`。在运行扩展的机器上安装 Node.js 22.19.0 或更新版本，然后在扩展视图的「…」菜单中选择「从 VSIX 安装」。安装包内置画布和 MCP 服务，无需启动独立 Web 服务。

从源码打包并安装可在仓库根目录执行以下命令。

```bash
npm ci
npm run package:vsix
code --install-extension ./artifacts/orca-synapse-ide-0.6.0.vsix
```

点击活动栏的 Synapse 图标，或按 `Ctrl+Shift+P` 运行 `Synapse: Open Conversation Map`。要让助手读写地图，可按客户端的配置格式复制 MCP 配置，详见[扩展使用说明](vscode-extension/README.md)。

侧栏较窄时可拖动画布查看旁支。要并排阅读两条分支，可把侧栏拉宽到约 600 像素，再点左下角的缩放百分比让地图适应画布。

以下为[侧栏交互测试](test/panel-smoke.mjs)生成的预览，使用示例数据。

| 两条分支 | 节点详情 |
| --- | --- |
| ![侧栏地图](docs/images/vscode-map.png) | ![侧栏详情](docs/images/vscode-detail.png) |

### 本机 Web 工作台

```bash
npm ci
npm run web
```

默认在浏览器打开 `http://127.0.0.1:4789`。端口占用时以终端输出为准。可在地址后附加 `?map=<id>&node=<id>` 定位节点。此地址仅用于本机 Web 页面，不能填入远程 MCP 连接器。

---

### Orca 权限与本机配置

`npm run setup` 会检查 Orca CLI，并将本机启动配置写入下列文件。

- `plugin/orca-plugin.json`（供 Orca 启动同机 MCP 服务）
- `plugin/src/cli-path.local.json`（已 gitignore）
- `mcp.local.json`（已 gitignore，供外部客户端复制）

> 移动仓库目录或切换 Node 安装路径后，重新执行 `npm run setup` 即可。

插件申请以下权限。

- `workspace:read`：读取本机工作区上下文与列表
- `agent:launch`：经用户预览确认后，在工作区启动指定 Agent 聊天
- `history:read`：读取本机智能体会话历史目录（不包含远端 SSH 或对话正文）

停用开发版可执行 `orca plugin dev unload ./plugin --json`，本机数据库保留。

### 接入其他 MCP 客户端（可选）

Orca 内部启动的 Agent 已通过插件自动挂载 `synapse` MCP，无需重复配置。

其他支持本机 `stdio` 的客户端可从 **本机共享 · MCP** 复制配置，按各自的配置格式合并 `synapse` 条目。仅使用 MCP 时，在仓库根目录运行 `npm ci`，再按 [mcp.example.json](mcp.example.json) 配置 `node` 和 `server.mjs` 的绝对路径。

---

## MCP 工具一览（11 个）

| 工具 | 读写 | 参数与行为 |
| --- | :---: | --- |
| `list_maps` | 读 | `offset` 可选，按更新时间倒序每页 50 张 |
| `create_map` | 写 | `title`（1–80 字符） |
| `get_map` | 读 | `mapId`、可选 `offset`，按写入顺序每页 50 条预览（含 `parentId` 与 `tags`） |
| `get_map_outline` | 读 | `mapId`，一次返回整张图的树状骨架、标签统计与所有分支终点摘要 |
| `get_turn` | 读 | `nodeId`，读取单条完整问答与标签 |
| `get_branch_context` | 读 | `nodeId`、可选 `limit`（默认 12、上限 40、受 8 万字符限制），支持 `olderNodeId` 往前翻页 |
| `search_turns` | 读 | `mapId`、`query`、可选 `offset`，按问题、回答或标签搜索，每页 25 条 |
| `add_turn` | 写 | `mapId`、`question`、可选 `answer` / `agent` / `parentId` / `requestId` / `tags` |
| `create_branch` | 写 | 同 `add_turn`，必须指定 `parentId`（逻辑分支，不启动 Agent） |
| `update_turn` | 写 | `nodeId`、可选 `expectedVersion`，以及 `question` / `answer` / `tags` 中至少一项 |
| `tag_turn` | 写 | `nodeId`、可选 `tags` / `add` / `remove`，管理状态/主题标签（每节点最多 8 个） |

- 单张地图上限 400 个节点；问题上限 16,000、回答上限 64,000 UTF-16 代码单元。
- 在同一地图内重试 `add_turn` / `create_branch` 时，请沿用原 `requestId` 和相同参数（含标签）。即使节点已编辑或上移，重试也会返回原节点。若该节点已删除，重试会提示错误，不会恢复它。
- 画布中每行输入一个标签，空格和逗号会保留在同一标签内。通过 MCP 写入时使用字符串数组。
- Orca、Web 和 IDE 侧栏共享节点坐标。可见且空闲的画布每 4 秒检查一次更新，拖动和重排不会改变地图排序。聚焦节点被删除后，画布会自动退出聚焦并显示剩余节点。
- 编辑前调用 `get_turn`，把返回的 `version` 作为 `expectedVersion` 传给 `update_turn`，只提交修改过的字段。若节点已变化，请重新读取并核对内容。画布默认执行此检查，直接调用 MCP 时省略版本会跳过检查。

---

## 数据安全与边界

- **本地存储**：默认保存在 `~/.synapse-local/maps.sqlite`（SQLite WAL）。可通过环境变量 `SYNAPSE_HOME` 自定义目录（需确保 Orca worker 与所有 MCP 客户端指向同一路径）。
- Orca 面板在预览时通过 Orca CLI 读取最近 100 条记录，也可手动选择本机日志。Web 和 IDE 侧栏打开历史目录时会读取本机 Codex、Claude 日志头并扫描 DSH 压缩日志，以识别工作区和标题。先按工作区筛选，再显示最近 200 条会话。
- 本机目录和 Orca 历史可在同一张图的相同位置重复导入同一段问答。首次建立会话编号对应关系需要 Orca 历史提供原生会话编号和聊天编号。已存在的重复分支不会被自动删除。
- **共享可见性**：所有接入同一数据库的 Agent 均可读写其中地图，未按仓库做访问隔离。Agent 读到的内容可能发送给其模型提供方，**请勿导入密钥、凭据或无权共享的敏感数据**。
- **独立 Web 服务安全防护**：`web.mjs` 严格仅监听 `127.0.0.1`（不暴露局域网），对所有请求校验 `Host` 白名单，对 `/api/rpc` 强制校验同源 `Origin` 与每次启动随机生成的 256-bit `X-Synapse-Token`，静态文件采用显式白名单并附加 `CSP`、`X-Frame-Options: DENY` 等响应头。
- **渲染与执行安全**：面板前端零 `innerHTML`，Markdown 链接仅放行 `http:` / `https:` / `mailto:`，全部 SQL 参数化，全部 CLI 调用走 `execFile` 无 Shell 拼接。
- **能力边界**：分支为地图逻辑链接与历史文本继承，不复制模型的隐藏状态、附件或工具沙箱；导入内容是静态快照，不会在后台自动同步或修改原会话。

---

## 开发与测试

```bash
npm test                     # 单元测试（Store、MCP stdio、Agent 调度、历史与本机日志）
npm run test:ui              # Playwright 浏览器端到端 UI 测试（需要本机 Chrome）
npm run test:vsix            # 打包并验证 VSIX 独立运行
npm run format:check         # Prettier 代码格式校验
orca plugin validate ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```

提交 PR 前请运行 `npm run setup:portable`，将 `plugin/orca-plugin.json` 恢复为不含本机绝对路径的可移植默认值。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 致谢与开源许可

感谢 [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse) 为 DeepSeek Harness 提供的开源实现。Orca Synapse 沿用了其中的连线、聚焦和折叠逻辑，并修改了 DSH 日志读取器，以便准确读取用户选中的会话文件。对应源码为 [graph.js](plugin/src/graph.js) 和 [dsh-log.mjs](plugin/src/dsh-log.mjs)。

本项目采用 [MIT 许可](LICENSE)。[第三方声明](THIRD_PARTY_NOTICES.md) 列出了上游文件、改动范围和原始许可全文。VSIX 内另附打包依赖的许可文本。
