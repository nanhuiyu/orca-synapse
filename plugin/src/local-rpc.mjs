import { fileURLToPath } from 'node:url'
import { Store } from './store.mjs'
import { LocalHistory } from './local-catalog.mjs'
import { MCP_TOOLS, MCP_PROMPTS, mcpConfigJson } from './mcp-meta.mjs'

const serverPath = fileURLToPath(new URL('../../server.mjs', import.meta.url))

export function createLocalRpc({ mode, dataDir = process.env.SYNAPSE_HOME, localReader }) {
  const store = new Store(dataDir)
  const history = new LocalHistory(store, localReader)
  let closed = false

  const handlers = {
    'map.list': () => store.list(),
    'map.create': (p) => store.create(p.title),
    'map.remove': (p) => store.removeMap(p),
    'map.read': (p) => store.graph(p.mapId),
    'map.outline': (p) => store.outline(p.mapId),
    'map.turn': (p) => store.node(p.id),
    'map.add': (p) => store.append({ ...p, agent: '手记' }),
    'map.edit': (p) => store.edit(p),
    'map.tag': (p) => store.setTags(p),
    'map.removeNode': (p) => store.removeNode(p),
    'map.move': (p) => {
      store.move(p.id, p.x, p.y)
      return true
    },
    'map.reset': (p) => {
      store.reset(p.mapId)
      return true
    },
    'map.search': (p) => store.search(p.mapId, p.query, p.offset),
    'mcp.info': () => ({
      version: '0.6.0',
      mode,
      dbPath: store.dbPath,
      configJson: mcpConfigJson(serverPath, store.dbPath, dataDir),
      tools: MCP_TOOLS,
      prompts: MCP_PROMPTS,
    }),
    'history.list': (p) => history.list(p),
    'orca.preview': (p) => history.preview(p),
    'orca.full': (p) => history.full(p),
    'orca.import': (p) => history.commit(p),
    'orca.release': (p) => {
      for (const t of p.tokens || []) history.previews.delete(t)
      return true
    },
    'agent.jobs': () => [],
    'agent.choices': () => {
      throw Error('当前模式暂不支持直接拉起 Orca 聊天，请通过 MCP 协同或在 Orca 插件内使用。')
    },
  }

  return {
    store,
    history,
    async request(method, input = {}) {
      if (closed) throw Error('本机服务已关闭')
      if (typeof method !== 'string' || !Object.hasOwn(handlers, method)) {
        throw Object.assign(Error('未知接口：' + (typeof method === 'string' ? method : '')), {
          status: 404,
        })
      }
      if (
        input === null ||
        typeof input !== 'object' ||
        Object.getPrototypeOf(input) !== Object.prototype
      )
        throw Error('input 必须是普通 JSON 对象')
      return handlers[method](input)
    },
    close() {
      if (closed) return
      closed = true
      history.clear()
      store.close()
    },
  }
}
