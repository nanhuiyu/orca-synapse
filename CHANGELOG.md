# Changelog

All notable changes to Orca Synapse are documented in this file.

## [0.6.0] - 2026-12-29

### Added

- In-session Agent follow-up continuation: clicking **继续追问** on the latest node of an active Orca Chat now appends directly to the original conversation without launching a duplicate chat or resending quoted history, while automatically falling back to a new context-carrying chat for middle nodes, closed/terminal/busy/diverged sessions, or manual/MCP nodes.
- Live Orca session sync: explicitly bind any active Orca chat (including non-Synapse chats) to a map or branch node for one-click sync and optional background auto-sync, with pause/unbind controls and sliding-window deduplication.
- Continue syncing subsequent rounds from chats launched via Agent follow-up automatically onto the captured reply node.

### Fixed

- Fix empty-map action button text clipping (`添加第一条问答`) by letting empty-state buttons size to their label and wrap cleanly in narrow sidebars.
- Show replies after leading quotes in map cards, import previews, search and outlines. Preserve the complete original turn and flag limited Orca history.
- Verify newly launched Orca chats with empty `places` using the launch worktree, session ID and agent metadata before sending the first follow-up.
- Preserve Orca workspace selectors when listing agents, launching a follow-up and importing current chats. Resolve the underlying worktree ID for session checks and allow retrying agent discovery in the panel.

### Changed

- Split node detail actions into **继续追问** (continue in original chat when eligible), **开新分支** (always launch a new branched Agent chat with selected ancestor context), and **＋ 添加手记** (manual local note node), matching the branching semantics of Synapse.
- Format Orca follow-ups with Markdown headings, numbered history and a separate current request. Preview the rendered prompt or inspect the exact text before sending.

## [0.5.0] - 2026-12-29

### Added
- Add an explicit local log option for Antigravity sessions stored by Orca in the supported SQLite format.
- Installable VSIX with a bundled MCP server, local history reader, sidebar assets and third-party licenses. Run `npm run test:vsix` to package and verify it outside the checkout.
- Separate copy commands for portable `mcpServers` and editor-managed VS Code `servers` configurations.
- **VS Code sidebar extension** (`vscode-extension/`) with a Webview, theme sync, a Node.js bridge and MCP configuration commands. Cursor, Windsurf, Kiro and Trae are compatibility targets that require local VSIX installation and the VS Code Webview API.
- **Standalone Local Web Workbench (`npm run web` / `web.mjs`)** and **Orca-free local session catalog (`plugin/src/local-catalog.mjs`)** for Codex (including multi-account dirs), Claude Code, and DeepSeek Harness (`.jsonl.zstd`).

### Fixed

- Use the transcript or local completion state before the Orca history list's running flag. A stale flag no longer hides a completed final turn.
- Distinguish same-title sessions by agent, timestamp and ID in previews. Separate catalog messages from importable turns and offer retries when Orca cannot resolve a transcript.
- Orca, IDE and Web panels now detect moves and layout resets from another client without changing the map's content revision or sort order.
- All views leave branch focus and recenter the remaining nodes when another client removes the focused node.

## [0.4.0] - 2026-12-29

### Added
- **Node editing & flexible deletion**: Edit node questions, answers, and tags in place; delete leaf nodes, reparent direct children on single-node delete, or cascade-delete entire subtrees with automatic `agent_runs` cleanup.
- **Safe Markdown rendering & code copy**: Zero-dependency DOM-only Markdown renderer (`plugin/src/markdown.js`) supporting headings, emphasis, strikethrough, inline code, GFM tables, task lists, blockquotes, safe external links, and fenced code blocks with one-click copy.
- **3 new MCP tools (11 total)**: `get_map_outline`, `update_turn`, and `tag_turn`, plus `tags` support on `add_turn`, `create_branch`, `search_turns`, and canvas/detail views.
- **Footer MCP status sheet**: Click **本机共享 · MCP** in the sidebar footer to inspect the active SQLite path, browse all 11 tools, and copy external MCP JSON config or starter prompts.
- **Custom Synapse SVG sidebar icon**: Replaced the built-in `branch` icon with Synapse's dedicated 3-node branching SVG path icon.
- **Standalone open-source packaging**: Portable `plugin/orca-plugin.json` & `cli-path.mjs`, standalone `setup.mjs` (`--portable` / `--sync-upstream`), CI workflow, and sanitized documentation.

## [0.3.0] - 2026-12-29

### Added
- Integrated Orca Agent Session History (`history:read` / `agent.listSessions`) with cross-workspace, agent, and text filtering.
- Reworked import flow to browse and multi-select 1–8 sessions first, preview and trim turn ranges with concurrent loading and inline card removal, and choose or auto-create a map on confirmation.
- Explicit opt-in local log fallback for Codex (including multi-account Orca directories), Claude Code, and DeepSeek Harness with symlink protection, malformed-line tolerance, and bounded 800-entry rolling memory.

## [0.2.0] - 2026-12-29

### Added
- Launch Agent follow-ups directly from any map node (`agent:launch`), inheriting selected ancestor lineage with prompt preview, terminal fallback guard, restart-safe polling, and automatic reply capture.

## [0.1.0] - 2026-12-29

### Added
- Initial Orca sidebar canvas plugin and 8-tool local stdio MCP server sharing SQLite WAL storage.
