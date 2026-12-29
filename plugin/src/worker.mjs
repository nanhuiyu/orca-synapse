import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { History, providerAddress } from './history.mjs'
import { Store } from './store.mjs'
import { AgentRuns } from './runs.mjs'
import { SessionSync } from './sync.mjs'
import { MCP_TOOLS, MCP_PROMPTS, mcpConfigJson } from './mcp-meta.mjs'

import cli from './cli-path.mjs'

const run = promisify(execFile)
const serverPath = resolve(fileURLToPath(new URL('../../server.mjs', import.meta.url)))
const cliErrors = {
  'worktree.show': '无法核对 Orca 工作区，请确认工作区仍然存在后重试',
  installed: '无法读取当前工作区可用的 Agent 列表，请确认 Orca 状态后重试',
  launch: '启动 Agent 会话失败，请检查目标 Agent 与工作区状态',
  send: '向聊天发送追问失败，请检查 Orca 对应聊天并避免重复发送',
  list: '无法读取当前工作区的活跃会话，请确认工作区可用后刷新列表',
}
export async function orcaCommand(...args) {
  const command =
    args[0] === 'worktree.show' ? ['worktree', 'show', ...args.slice(1)] : ['agent', ...args]
  let code
  try {
    const { stdout } = await run(cli, [...command, '--json'], {
      windowsHide: true,
      timeout: args[0] === 'launch' ? 45000 : 15000,
      maxBuffer: 12 * 1024 * 1024,
    }).catch((error) => {
      // Orca reports timed_out and unproven via JSON with non-zero exit codes.
      if (error.stdout && ['wait', 'show', 'installed', 'list', 'worktree.show'].includes(args[0]))
        return error
      throw error
    })
    const reply = JSON.parse(stdout)
    if (reply.ok) return reply.result
    code = reply.error?.code
    if (args[0] === 'show') {
      const orcaSessionId = providerAddress(reply.error)
      if (orcaSessionId) return { orcaSessionId }
    }
  } catch {
    /* CLI output can contain private transcripts. */
  }
  if (code === 'selector_not_found' && ['worktree.show', 'installed', 'list'].includes(args[0]))
    throw Error('Orca 找不到当前工作区，请重新选择工作区后重试')
  if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) && !['wait', 'show'].includes(args[0]))
    console.warn('Synapse CLI', args[0], code)
  throw Error(cliErrors[args[0]] || 'Orca 会话读取失败，请确认会话仍可用并刷新列表')
}
let store, runs, history, sync
export function deactivate() {
  history?.clear()
  history = undefined
  sync?.close()
  sync = undefined
  runs?.close()
  runs = undefined
  store?.close()
  store = undefined
}
export default function activate(orca) {
  const db = () => (store ??= new Store())
  const handle = (name, fn) => orca.panels.handle(name, async (input) => fn(input ?? {}))
  runs = new AgentRuns(db(), orcaCommand, () => orca.host.call('workspace.readContext'), {
    onSessionBound: () => sync?.schedule(),
  })
  sync = new SessionSync(db(), orcaCommand, {
    isBusySession: (sessionId) => runs?.hasActiveSession(sessionId),
  })
  handle('agent.choices', (p) => runs.choices(p))
  handle('agent.prepare', (p) => runs.prepare(p))
  handle('agent.start', (p) => runs.start(p))
  handle('agent.jobs', (p) => runs.list(p.mapId))
  handle('agent.dismiss', (p) => runs.dismiss(p.id))
  handle('sync.list', (p) => sync.list(p.mapId))
  handle('sync.bind', (p) => sync.bind(p))
  handle('sync.now', (p) => sync.syncNow(p))
  handle('sync.toggle', (p) => sync.toggle(p))
  handle('sync.unbind', (p) => sync.unbind(p))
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
      version: '0.6.0',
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
  handle('orca.import', (p) => {
    const result = history.commit(p)
    if (p.autoSync) sync?.schedule()
    return result
  })
  handle('orca.release', (p) => {
    for (const t of p.tokens || []) history.previews.delete(t)
    return true
  })
}
