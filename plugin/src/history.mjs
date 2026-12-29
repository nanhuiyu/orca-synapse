import { randomUUID } from 'node:crypto'
import { parseTranscript, previewTurn, questionBody } from './import.mjs'
import { readLocal, supportsLocal } from './local-history.mjs'
import { resolveWorkspace } from './workspace.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const generic =
  /^(?:新建?(?:会话|对话|聊天|任务)|未命名(?:会话|对话|聊天)?|new (?:chat|session|conversation|thread)|untitled|chat|terminal)(?:[\s#-]*\d+)?$/i
const clean = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
const asTitle = (t) =>
  clean(t)
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, '')
const sourceKey = (kind, agent, id) =>
  JSON.stringify([kind, agent, uuid.test(id) ? id.toLowerCase() : id])

// Orca returns a native provider ID for history rows. Its CLI distinguishes
// these from chat IDs and supplies the corresponding address in the diagnostic.
export function providerAddress(error) {
  if (error?.code !== 'agent_provider_id') return null
  const ids = String(error.message).match(/orca_session_id:[a-f0-9-]+/gi) ?? []
  const id = ids[0]?.split(':')[1]
  return ids.length === 1 && uuid.test(id) ? id : null
}

export class History {
  constructor(store, host, cli, local = readLocal) {
    this.store = store
    this.host = host
    this.cli = cli
    this.local = local
    this.catalog = new Map()
    this.previews = new Map()
  }
  async list({ workspaceId, live = false } = {}) {
    const [ctx, all] = await Promise.all([
      this.host('workspace.readContext'),
      this.host('workspace.list').catch(() => ({ workspaces: [] })),
    ])
    const workspaces = all.workspaces
      .filter((w) => !w.hostId || w.hostId === 'local')
      .map((w) => ({
        id: w.id,
        name: w.project && w.project !== w.name ? w.project + ' / ' + w.name : w.name,
      }))
    if (ctx?.workspaceId && !workspaces.some((w) => w.id === ctx.workspaceId))
      workspaces.unshift({ id: ctx.workspaceId, name: ctx.displayName || ctx.workspaceId })
    const scope = workspaceId === undefined ? ctx?.workspaceId : workspaceId
    let rows, truncated
    if (live) {
      if (!ctx?.workspaceId) throw Error('请先打开工作区')
      const { selector, worktreeId } = await resolveWorkspace(ctx.workspaceId, this.cli)
      const data = await this.cli('list', '--worktree', selector)
      rows = data.agents
        .filter((a) => a.orcaSessionId && a.worktreeId === worktreeId)
        .map((a) => ({
          sessionId: a.orcaSessionId,
          workspaceId: ctx.workspaceId,
          title: a.title,
          agent: a.agent || 'Orca',
          running: a.state === 'working',
          updatedAt: a.updatedAt,
          hostId: 'local',
        }))
      truncated = data.truncated
    } else {
      const data = await this.host('agent.listSessions', {
        limit: 200,
        ...(scope ? { workspaceId: scope } : {}),
      })
      rows = data.sessions.filter((r) => !scope || r.workspaceId === scope)
      truncated = data.truncated
    }
    const imported = this.store.importedSources()
    const sessions = []
    for (const row of rows) {
      const id = row.sessionId,
        agent = row.agent
      if (!id || !agent) continue
      const source = sourceKey(live ? 'live' : 'history', agent, id)
      const key = JSON.stringify([source, row.workspaceId])
      let title = clean(row.title)
      const isSynapse = /^\[Synapse [a-f0-9-]+\]/i.test(title)
      const untitled = !title || generic.test(title) || isSynapse
      if (untitled) title = (isSynapse ? 'Synapse 追问' : '未命名会话') + ' · ' + id.slice(-6)
      const item = {
        key,
        source,
        id,
        agent,
        title: title.slice(0, 150),
        untitled,
        workspaceId: row.workspaceId ?? null,
        live,
        updatedAt: Number(row.updatedAt) || Date.parse(row.updatedAt) || 0,
        branch: row.branch ?? null,
        messageCount: row.messageCount ?? null,
        running: !!row.running,
        imported: imported.has(source),
        local: !live && row.hostId === 'local' && supportsLocal(agent, id),
      }
      this.catalog.delete(key)
      this.catalog.set(key, item)
      sessions.push(item)
    }
    while (this.catalog.size > 2000) this.catalog.delete(this.catalog.keys().next().value)
    return {
      sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt),
      truncated: !!truncated,
      workspaces,
      currentWorkspace: ctx?.workspaceId ?? '',
      scope: live ? ctx.workspaceId : scope || '',
    }
  }
  clear() {
    this.catalog.clear()
    this.previews.clear()
  }
  prune() {
    for (const [key, p] of this.previews) if (p.expires <= Date.now()) this.previews.delete(key)
  }
  async preview({ key, local = false }) {
    const item = this.catalog.get(key)
    if (!item) throw Error('列表已刷新，请重新选择会话')
    const { agent, id, source } = item
    let address = item.live ? id : null,
      transcript
    if (!address && /^[\w.-]{1,160}$/.test(id) && !id.startsWith('-')) {
      const info = await this.cli('show', id).catch(() => null)
      if (info?.orcaSessionId && uuid.test(info.orcaSessionId)) address = info.orcaSessionId
    }
    const read = async () => {
      if (!address) return null
      return this.cli('read', 'orca_session_id:' + address, '--limit', '100').catch(() => null)
    }
    const matches = (data) => data && data.orcaSessionId === address && (data.agent || 'Orca') === agent
    let state
    if (local) {
      if (!item.local) throw Error('不支持此来源的本机日志')
      transcript = await this.local(agent, id)
      state = transcript.state
      if (!state && item.running && address) {
        const latest = await read()
        if (matches(latest)) state = latest.state
      }
    } else {
      transcript = await read()
      if (!matches(transcript) || !Array.isArray(transcript.entries)) {
        const reason = !address
          ? '历史编号无法定位到 Orca 聊天'
          : transcript && !matches(transcript)
            ? '返回的聊天编号或 Agent 与所选会话不同，已停止读取'
            : '聊天正文暂时无法读取'
        const recovery = item.local
          ? '可改读同一编号的本机日志。'
          : '请在原工作区恢复聊天，再从「当前会话」导入。'
        throw Error('Orca 未提供匹配的聊天正文。' + reason + '。' + recovery)
      }
      state = transcript.state
    }
    // The directory can lag behind the final reply. Only use it as a last resort.
    state ||= item.running ? 'working' : undefined
    const parsed = parseTranscript({ ...transcript, state })
    const { turns } = parsed
    const token = randomUUID()
    this.prune()
    const bytes = Buffer.byteLength(JSON.stringify(turns))
    if (
      this.previews.size >= 32 ||
      [...this.previews.values()].reduce((n, p) => n + p.bytes, bytes) > 24 * 1024 * 1024
    )
      throw Error('预览缓存已满，请分批导入或关闭后重试')
    const sources = [source]
    if (address && !item.live) sources.push(sourceKey('live', agent, address))
    const sessionId = address || source
    const question = questionBody(turns[0]?.question || '')
    const suggested = item.untitled ? question : item.title
    const suggestedTitle = asTitle(suggested) || asTitle(item.title)
    this.previews.set(token, {
      turns,
      sessionId,
      provider: item.live ? null : source,
      sources,
      agent,
      title: suggestedTitle,
      syncable: uuid.test(sessionId),
      expires: Date.now() + 300000,
      bytes,
    })
    return {
      token,
      local,
      working: state === 'working',
      title: suggestedTitle,
      syncable: uuid.test(sessionId),
      limited: parsed.limited,
      skipped: parsed.skipped,
      turns: turns.map(previewTurn),
    }
  }
  get(token) {
    this.prune()
    const p = this.previews.get(token)
    if (!p) throw Error('预览已过期，请返回列表重新预览')
    return p
  }
  full({ token, index }) {
    const { turns } = this.get(token)
    if (!Number.isInteger(index) || !turns[index]) throw Error('无效问答')
    return turns[index]
  }
  commit(payload) {
    const selections = payload.selections || [payload]
    if (!Array.isArray(selections) || !selections.length || selections.length > 8)
      throw Error('一次可导入 1–8 个会话')
    const seen = new Set()
    const groups = selections.map(({ token, start, end }) => {
      const { turns, sessionId, provider, agent, sources, title, syncable } = this.get(token)
      if (seen.has(sessionId)) throw Error('同一会话只能选择一次')
      seen.add(sessionId)
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start > end ||
        end >= turns.length
      )
        throw Error('无效问答范围')
      return {
        sessionId,
        provider,
        sources,
        title,
        bindSync: !!payload.autoSync && !!syncable,
        turns: turns.slice(start, end + 1).map((t) => ({ ...t, agent })),
      }
    })
    const result = this.store.importBatch(payload, groups)
    for (const s of selections) this.previews.delete(s.token)
    return result
  }
}
