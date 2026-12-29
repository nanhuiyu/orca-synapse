# Synapse for Orca

本机开发插件。右侧栏提供多分支对话地图，支持浏览 Orca 智能体会话历史并多选预览导入、从任意节点唤起 Agent 追问并自动接回最终回答、节点编辑与分支删除、安全 Markdown 渲染以及 11 个共享 MCP 工具。

声明权限：`workspace:read`、`agent:launch`、`history:read`。

安装或移动目录后，请在上级根目录运行 `npm ci` 与 `npm run setup` 以写入本机路径。详见 [项目说明](../README.md)。

本插件使用 [MIT 许可](LICENSE)。画布分支处理和 DSH 日志读取器改编自 [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse)。上游许可原文和改动范围见[第三方声明](../THIRD_PARTY_NOTICES.md)。
