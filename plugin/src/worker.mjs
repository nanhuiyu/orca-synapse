import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { History, providerAddress } from './history.mjs'
import { Store } from './store.mjs'
import { AgentRuns } from './runs.mjs'
import { MCP_TOOLS, MCP_PROMPTS, mcpConfigJson } from './mcp-meta.mjs'

import cli from './cli-path.mjs'

const run = promisify(execFile)
const serverPath = resolve(fileURLToPath(new URL('../../server.mjs', import.meta.url)))
const cliErrors = {
  installed: '无法读取当前工作区可用的 Agent 列表，请确认 Orca 状态后重试',
  launch: '启动 Agent 会话失败，请检查目标 Agent 与工作区状态',
  send: '向新聊天发送追问失败，请检查 Orca 新聊天并避免重复发送',
  list: '无法读取当前工作区的活跃会话，请确认工作区可用后刷新列表',
}
export async function orcaCommand(...args) {
  try {
    const { stdout } = await run(cli, ['agent', ...args, '--json'], {
      windowsHide: true,
      timeout: args[0] === 'launch' ? 45000 : 15000,
      maxBuffer: 12 * 1024 * 1024,
    }).catch((error) => {
      // Orca reports timed_out and unproven via JSON with non-zero exit codes.
      if (['wait', 'show'].includes(args[0]) && error.stdout) return error
      if (error.stdout) {
        try {
          console.warn('Synapse CLI', args[0], JSON.parse(error.stdout).error?.code)
        } catch {}
      }
      throw error
    })
    const reply = JSON.parse(stdout)
    if (reply.ok) return reply.result
    if (args[0] === 'show') {
      const orcaSessionId = providerAddress(reply.error)
      if (orcaSessionId) return { orcaSessionId }
    }
  } catch {
    /* CLI output can contain private transcripts. */
  }
  throw Error(cliErrors[args[0]] || 'Orca 会话读取失败，请确认会话仍可用并刷新列表')
}
let store, runs, history
export function deactivate() {
  history?.clear()
  history = undefined
  runs?.close()
  runs = undefined
  store?.close()
  store = undefined
}
export default function activate(orca) {
  const db = () => (store ??= new Store())
  const handle = (name, fn) => orca.panels.handle(name, async (input) => fn(input ?? {}))
  runs = new AgentRuns(db(), orcaCommand, () => orca.host.call('workspace.readContext'))
  handle('agent.choices', () => runs.choices())
  handle('agent.prepare', (p) => runs.prepare(p))
  handle('agent.start', (p) => runs.start(p))
  handle('agent.jobs', (p) => runs.list(p.mapId))
  handle('agent.dismiss', (p) => runs.dismiss(p.id))
  handle('map.list', () => db().list())
  handle('map.create', (p) => db().create(p.title))
  handle('map.remove', (p) => db().removeMap(p))
  handle('map.read', (p) => db().graph(p.mapId))
  handle('map.outline', (p) => db().outline(p.mapId))
  handle('map.turn', (p) => db().node(p.id))
  handle('map.add', (p) => db().append({ ...p, agent: '手记' }))
  handle('map.edit', (p) => db().edit(p))
  handle('map.tag', (p) => db().setTags(p))
  handle('map.removeNode', (p) => db().removeNode(p))
  handle('map.move', (p) => {
    db().move(p.id, p.x, p.y)
    return true
  })
  handle('map.reset', (p) => {
    db().reset(p.mapId)
    return true
  })
  handle('map.search', (p) => db().search(p.mapId, p.query, p.offset))
  handle('mcp.info', () => {
    return {
      version: '0.5.0',
      dbPath: db().dbPath,
      configJson: mcpConfigJson(serverPath, db().dbPath),
      tools: MCP_TOOLS,
      prompts: MCP_PROMPTS,
    }
  })
  history = new History(db(), (name, p) => orca.host.call(name, p), orcaCommand)
  handle('history.list', (p) => history.list(p))
  handle('orca.sessions', async () => (await history.list({ live: true })).sessions)
  handle('orca.preview', (p) => history.preview(p))
  handle('orca.full', (p) => history.full(p))
  handle('orca.import', (p) => history.commit(p))
  handle('orca.release', (p) => {
    for (const t of p.tokens || []) history.previews.delete(t)
    return true
  })
}
