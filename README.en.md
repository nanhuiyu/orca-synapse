# Orca Synapse

**Turn multi-agent AI conversations into a shared, branching knowledge map.**

[中文文档](README.md) · [Quick start](#quick-start) · [MIT license](LICENSE) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md)

Orca Synapse is independently maintained. It adapts parts of [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse), a visual workspace for DeepSeek Harness, and uses local SQLite storage and MCP to share a map across assistants. See [license and attribution](#license-and-attribution).

## Supported environments and features

Version 0.5.0 provides three canvas views. Open the **Orca sidebar** or **VS Code extension sidebar** inside the application, or run the **local Web workbench** in your browser.

| Environment | Open the map | Import history | Follow up from a node |
| --- | --- | --- | --- |
| [Orca desktop](#orca-sidebar) | Load the native plugin and open Synapse | Orca history, active chats and local log fallback | Preview the context, launch a workspace agent and attach its final reply automatically |
| [VS Code and compatible IDEs](#ide-sidebar) | Install the VSIX and select Synapse in the Activity Bar | Local Codex, Claude Code and DeepSeek Harness (DSH) logs | Configure MCP separately to let an assistant access maps. The sidebar cannot launch an agent. |
| [Local Web workbench](#local-web-workbench) (optional) | Run `npm run web` to open a browser | Same as the IDE sidebar | Same as the IDE sidebar |

**Compatibility and test coverage**

- **Desktop and IDEs.** The native plugin has been loaded and checked in Orca. The VSIX was installed in VS Code 1.151.1 on Windows to verify opening the sidebar, loading a sample map and running the refresh command. The [packaging test](test/vsix-smoke.mjs) runs the bridge and MCP server from the archive. Cursor, Windsurf, Kiro and Trae are compatibility targets. They require VSIX installation and Webview views. Individual IDE variants have not all been tested.
- **Logs and tools.** Import Codex, Claude Code and DSH sessions from local logs. Assistants that support local `stdio` can read and write maps with MCP. Configuring MCP alone does not add a canvas to the chat. Open one of the three views above to see the results.

Point each client at the same SQLite file (default `~/.synapse-local/maps.sqlite`, configurable via `SYNAPSE_HOME`). All three views support search, folding, focus, Markdown, editing, tags, dragging, layout resets and branch deletion.

## Orca sidebar preview

The current interface is in Chinese. The screenshots use example conversations.

| Branches | Markdown and tags |
| --- | --- |
| ![Branching map](docs/images/canvas-branches.png) | ![Markdown detail](docs/images/detail-markdown.png) |

| Session browser | Turn selection |
| --- | --- |
| ![Session browser](docs/images/history-browse.png) | ![Import preview](docs/images/history-preview.png) |

| Follow-up preview | Shared MCP configuration |
| --- | --- |
| ![Follow-up](docs/images/agent-followup.png) | ![MCP settings](docs/images/mcp-info.png) |

Select up to eight sessions, preview the turns, and import only the ranges you want. Focus on one branch or collapse its descendants. In Orca, review the selected node and its ancestors before launching an agent. Only the final reply is attached automatically.

## Quick Start

Choose one view. For source installs, clone this repository or extract its source archive and open the folder containing `package.json` and `server.mjs`. If you already have a VSIX, go straight to the [IDE sidebar](#ide-sidebar).

Requires **Node.js `>= 22.19.0`** (`Orca >= 1.4.276` is only required for Orca plugin mode).

### Local Web workbench

```bash
npm ci
npm run web
```

The browser opens at `http://127.0.0.1:4789` by default. If the port is busy, use the URL printed in the terminal. Append `?map=<id>&node=<id>` to open a specific node. The Web URL serves the local UI only. It is not a remote MCP endpoint.

### Orca sidebar

Setup looks for `orca-ide` on Linux and `orca` on other platforms. Substitute the appropriate executable in the commands below. Set `ORCA_CLI_COMMAND` to override the path used by setup.

```bash
npm ci
npm run setup
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
orca plugin dev load ./plugin --json
```

Review the requested capabilities before approving them. The plugin reads workspace context (`workspace:read`), lists local sessions (`history:read`) and launches a chosen agent after you review a follow-up (`agent:launch`).

Setup writes local executable paths to `plugin/orca-plugin.json`, `plugin/src/cli-path.local.json` and `mcp.local.json`. Rerun it after moving the checkout or switching Node installations. Run `orca plugin dev unload ./plugin --json` to unload the plugin and keep your maps.

For external MCP clients, click **本机共享 · MCP** in the panel footer to copy your local JSON config (or merge the generated `mcp.local.json`, see [mcp.example.json](mcp.example.json)).

#### Importing history

Use the agent, timestamp and last eight characters of the session ID to distinguish identical titles. The catalog counts individual messages. A preview counts complete question and answer pairs. Tool events also occupy space in Orca's 100-record window.

If the transcript is unavailable or incomplete, select **改读此会话的本机日志** to read the matching local log. Check the preview before confirming. In addition to Codex, Claude Code and DSH, the Orca panel can read the tested local Antigravity SQLite format under `agy-sessions/<profile>/conversations/<session-id>.db`. It checks the session ID, rejects ambiguous matches and takes the last visible reply for each question. The IDE and Web catalogs do not scan these databases.

### IDE sidebar

The extension targets VS Code API `^1.85.0` and requires Node.js 22.19.0 or newer on the extension host. Choose **Extensions → … → Install from VSIX** and select the Synapse package. The VSIX includes the canvas, history reader, bridge and MCP server.

To build and install from a checkout, run these commands in the repository root.

```bash
npm ci
npm run package:vsix
code --install-extension ./artifacts/orca-synapse-ide-0.5.0.vsix
```

Select **Synapse** in the Activity Bar or run **Synapse: Open Conversation Map** from the Command Palette. For clients using `mcpServers`, run **Synapse: Copy MCP Config JSON**. For editor-managed `.vscode/mcp.json`, run **Synapse: Copy VS Code MCP Config JSON** to get a `servers` object. Merge the entry into the local configuration. Refresh the copied path after an extension upgrade.

In a narrow sidebar, drag the canvas to see branches outside the current view. For two branches side by side, widen the sidebar to about 600 pixels and click the zoom percentage to fit the map.

These previews use example data from the [sidebar interaction test](test/panel-smoke.mjs).

| Branches | Node details |
| --- | --- |
| ![Sidebar map](docs/images/vscode-map.png) | ![Node details](docs/images/vscode-detail.png) |

See the [extension guide](vscode-extension/README.md) for settings and installation details.

### Connect an assistant via MCP

1. From a checkout, run `npm ci` in the repository root. If you already installed the VSIX, you can copy its bundled MCP configuration instead.
2. Register a local `stdio` server using `node` with the absolute path to [server.mjs](server.mjs) as its argument. See [mcp.example.json](mcp.example.json) for clients using `mcpServers`.

## MCP tools (11)

- **Read**: `list_maps`, `get_map`, `get_map_outline`, `get_turn`, `get_branch_context`, `search_turns`
- **Write**: `create_map`, `add_turn`, `create_branch`, `update_turn`, `tag_turn`

Before editing, read `get_turn` and pass its `version` as `expectedVersion` to `update_turn` with only the changed fields. On conflict, read the node again and reconcile the changes. The panel always checks the version. Direct MCP calls that omit it skip the check.

Retry `add_turn` or `create_branch` with the same `requestId` and original parameters, including tags. An edit or a change of parent preserves the original node ID. Retrying after deletion returns an error. In the panel, enter one tag per line to preserve commas and spaces.

Opening local history in the Web or IDE panel reads Codex and Claude log headers and scans compressed DSH logs to identify workspaces. The 200-session limit applies after workspace filtering. Orca history links provider IDs and chat IDs for repeat imports at the same position in the same map. Existing duplicate branches are left intact.

Orca, Web and IDE panels share node positions. Visible, idle panels check for changes every four seconds. Moving nodes and resetting the layout preserve map order. If the focused node disappears, the canvas exits focus mode and fits the remaining nodes into view.

## Data and privacy

- **Shared storage.** Every assistant connected to the same database can read and modify all maps in it, across workspaces. An assistant may send retrieved text to its model provider. Keep credentials and private transcripts out of shared maps. For separate collections, set a different `SYNAPSE_HOME` for each group of clients.
- **Imports.** Orca previews use the latest 100 records from its CLI or a local log you select. Imported turns are snapshots. Editing the map leaves the original conversation unchanged. A branch carries text context only, without attachments, a live tool environment or hidden model state.
- **Local Web access.** The Web workbench listens on `127.0.0.1`. The RPC endpoint checks the host, origin and a new token on each server start.
- **Limits.** A map holds up to 400 nodes. Questions and answers accept up to 16,000 and 64,000 UTF-16 code units respectively. Each node accepts up to eight tags.

## Development & Tests

The UI tests use a local Chrome installation by default. Set `BROWSER_CHANNEL` to select another installed Playwright Chromium channel. The Orca checks require its CLI.

```bash
npm test
npm run test:ui
npm run test:vsix
npm run format:check
orca plugin validate ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```

Before committing changes, run `npm run setup:portable` so `plugin/orca-plugin.json` contains no machine-specific paths.

## License and attribution

Thanks to [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse) for the original DeepSeek Harness workspace. [graph.js](plugin/src/graph.js) adapts its connector, folding and branch focus logic. [dsh-log.mjs](plugin/src/dsh-log.mjs) adapts its Zstandard reader to open the exact session selected by the user.

Orca Synapse is distributed under the [MIT license](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) identify the upstream files, local changes and original license text. The VSIX also includes the licenses of bundled npm dependencies.
