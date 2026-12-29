import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const args = process.argv.slice(2)
const portable = args.includes('--portable')
const skipCliCheck = args.includes('--skip-cli-check')
const syncIdx = args.indexOf('--sync-upstream')
const upstreamDir = syncIdx >= 0 ? args[syncIdx + 1] : null

const saveJson = (name, value) => writeFileSync(here(name), JSON.stringify(value, null, 2) + '\n')

const mcpConfig = portable
  ? { command: 'node', args: ['../server.mjs'] }
  : { command: process.execPath, args: [here('server.mjs')] }

const manifest = {
  manifestVersion: 2,
  id: 'synapse-map',
  name: 'Synapse',
  version: '0.6.0',
  license: 'MIT',
  description: '浏览 Orca 智能体会话历史，选取问答导入地图，从节点继续追问',
  engines: { orca: '>=1.4.276' },
  execution: 'trusted-worker',
  pluginApi: 1,
  main: 'src/worker.mjs',
  contributes: {
    panels: [
      {
        id: 'map',
        title: 'Synapse',
        icon: {
          path: 'M 8 12 C 12.5 12 11.5 5 16 5 M 8 12 C 12.5 12 11.5 19 16 19 M 2 12 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0 M 16 5 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0 M 16 19 a 3 3 0 1 0 6 0 a 3 3 0 1 0 -6 0',
          viewBox: '0 0 24 24',
          mode: 'stroke',
        },
        entry: 'src/panel.html',
      },
    ],
    mcpServers: [{ name: 'synapse', ...mcpConfig }],
  },
  capabilities: [{ kind: 'workspace:read' }, { kind: 'agent:launch' }, { kind: 'history:read' }],
}

if (upstreamDir) {
  const base = resolve(upstreamDir)
  const original = readFileSync(resolve(base, 'app.js'), 'utf8')
  writeFileSync(here('plugin/src/dsh-log.mjs'), readFileSync(resolve(base, 'session-bodies.js')))
  const between = (a, b) => {
    const start = original.indexOf('function ' + a + '('),
      end = original.indexOf('function ' + b + '(', start)
    if (start < 0 || end < 0) throw Error('Cannot extract ' + a)
    return original.slice(start, end).trim().replaceAll('\r', '')
  }
  writeFileSync(
    here('plugin/src/graph.js'),
    [
      '// Adapted from dsh-synapse app.js (MIT). See THIRD_PARTY_NOTICES.md.',
      'const CARD_WIDTH = 300, CARD_HEIGHT = 180',
      between('connectorPath', 'connectorPathFromElements'),
      between('conversationThreadScope', 'scopedConversationCards'),
      between('conversationGraphView', 'revealConversationThread').replace(
        'state.collapsedCardIds',
        'new Set()',
      ),
    ].join('\n\n') + '\n',
  )
}

saveJson('plugin/orca-plugin.json', manifest)

if (portable) {
  console.log('Reset plugin/orca-plugin.json to portable defaults.')
} else {
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'linux' ? 'orca-ide' : 'orca')
  if (!skipCliCheck) execFileSync(cli, ['--version'], { windowsHide: true })
  saveJson('mcp.local.json', { mcpServers: { synapse: mcpConfig } })
  saveJson('plugin/src/cli-path.local.json', { cli })
  console.log('Ready:', here('plugin'))
}
