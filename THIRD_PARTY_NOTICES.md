# Third-Party Notices

Orca Synapse is an independent project. Its own code is distributed under the MIT license. The following notice covers the upstream code used in the Orca plugin, Web workbench and VS Code extension.

## dsh-synapse

The upstream project is [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse), a visual workspace for DeepSeek Harness. The local upstream source used for comparison identifies itself as version 0.5.13. The [upstream MIT license](https://github.com/liangmianya/dsh-synapse/blob/main/LICENSE) is reproduced below.

| Orca Synapse file | Upstream file | Adaptation |
| --- | --- | --- |
| `plugin/src/graph.js` | `app.js` | Uses the connector, branch focus and folding functions (`connectorPath`, `conversationThreadScope`, `conversationGraphView`) with local card dimensions and collapse state. |
| `plugin/src/dsh-log.mjs` | `session-bodies.js` | Adapts the bounded Zstandard session reader to scan an already opened file and optionally reject ambiguous session matches across workspaces. |

```text
MIT License

Copyright (c) 2026

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## npm dependencies

The source distribution records dependency versions in `package-lock.json`. The VSIX build appends the license texts of npm packages bundled into the MCP server to this file inside the extension. See `scripts/package-vsix.mjs` in the source distribution.
