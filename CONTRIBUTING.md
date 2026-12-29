# Contributing to Orca Synapse

## Development Setup

Use Node.js 22.19.0 or newer. From the repository root, run `npm ci`. For the local Web workbench, run `npm run web`. For VS Code, see the [extension guide](vscode-extension/README.md).

For Orca development, run the following after installing dependencies. Use `orca-ide` on Linux if that is the name of your CLI.

```bash
npm run setup
orca plugin dev load ./plugin --json
```

## Coding & Security Rules

- **No `innerHTML`**: All panel DOM updates (including Markdown rendering) must use DOM APIs and `textContent`.
- **No shell interpolation**: Invoke external CLIs via `execFile` with explicit argument arrays.
- **Parameterized SQL only**: Every SQLite query in `plugin/src/store.mjs` and `plugin/src/runs.mjs` must use `?` placeholders.
- **No machine-specific paths in Git**: Before opening a PR, run `npm run setup:portable` so `plugin/orca-plugin.json` contains portable defaults rather than your local Node or filesystem path.

## Checks Before Submitting

The UI tests use Chrome by default. The VSIX check builds and unpacks a new extension, then exercises its bridge and MCP server.

```bash
npm run format:check
npm test
npm run test:ui
npm run test:vsix
```

For changes to the Orca plugin, also run the Orca CLI checks.

```bash
orca plugin validate ./plugin --json
orca plugin check ./plugin --json
orca plugin test ./plugin --json
```

## Updating upstream code

Review changes to `graph.js` and `dsh-log.mjs` against [dsh-synapse](https://github.com/liangmianya/dsh-synapse). Run `node setup.mjs --portable --sync-upstream <upstream-directory>` only in a disposable checkout. It overwrites both files, including the local reader's file-handle and duplicate-match handling. Merge the relevant changes into your working copy and update [third-party notices](THIRD_PARTY_NOTICES.md).

## Release checklist

- Update [README.md](README.md), [README.en.md](README.en.md) and [CHANGELOG.md](CHANGELOG.md) together. Check the version in the root, extension, setup and Orca manifests.
- Run `npm run setup:portable` and check the staged diff. Keep local settings, credentials, logs, database files and generated screenshots containing personal data out of the repository.
- Ship the source with `LICENSE`, `plugin/LICENSE` and `THIRD_PARTY_NOTICES.md`. Attach the tested VSIX from `artifacts/` separately if distributing the IDE extension.
- Run `npm run setup` again locally if you need to restore the Orca executable paths after preparing the release.
