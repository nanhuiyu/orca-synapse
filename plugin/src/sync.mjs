import { parseTranscript, questionBody } from './import.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const sourceKey = (kind, agent, id) =>
  JSON.stringify([kind, agent, uuid.test(id) ? id.toLowerCase() : id])
const MAX_FAILS = 8
const POLL_MS = 8000

export class SessionSync {
  constructor(store, command, { isBusySession = () => false, pollMs = POLL_MS } = {}) {
    this.store = store
    this.command = command
    this.isBusySession = isBusySession
    this.pollMs = pollMs
    this.active = new Set()
    this.failures = new Map()
    this.closed = false
    this.timer = null
    if (this.store.allAutoSyncBindings(1).length) this.schedule()
  }
  list(mapId) {
    return this.store.listSessionBindings(mapId)
  }
  async bind({ mapId, sessionId, agent, title, parentId = null, autoSync = true }) {
    if (typeof sessionId !== 'string' || !uuid.test(sessionId))
      throw Error('仅支持关联有效的 Orca 会话编号')
    const transcript = await this.command('read', 'orca_session_id:' + sessionId, '--limit', '100')
    if (this.closed) return { added: 0, skipped: true }
    const resolvedAgent = transcript?.agent || agent || 'Orca'
    if (
      transcript?.orcaSessionId !== sessionId ||
      !Array.isArray(transcript.entries) ||
      (agent && transcript.agent && transcript.agent !== agent)
    )
      throw Error('Orca 返回的会话编号或 Agent 与所选会话不匹配，未建立关联')
    const parsed = parseTranscript({ ...transcript, state: transcript.state })
    const resolvedTitle =
      String(title || '').trim() ||
      questionBody(parsed.turns[0]?.question || '') ||
      'Orca 会话 · ' + sessionId.slice(-6)
    const binding = this.store.upsertSessionBinding({
      mapId,
      sessionId,
      agent: resolvedAgent,
      title: resolvedTitle,
      anchorParentId: parentId,
      autoSync: !!autoSync,
    })
    const synced = this.store.syncSessionTurns(binding.id, {
      turns: parsed.turns,
      title: resolvedTitle,
      sources: [sourceKey('live', resolvedAgent, sessionId)],
    })
    this.failures.delete(binding.id)
    if (autoSync) this.schedule()
    return {
      ...synced,
      working: transcript.state === 'working',
      limited: parsed.limited,
      skipped: parsed.skipped,
    }
  }
  async syncOne(bindingId, { manual = false } = {}) {
    if (this.closed || this.active.has(bindingId)) return { added: 0, busy: true }
    const b = this.store.getSessionBinding(bindingId)
    if (!b) return { added: 0, skipped: true }
    if (!manual && this.isBusySession(b.sessionId)) return { added: 0, deferred: true }
    if (!uuid.test(b.sessionId)) {
      if (manual) throw Error('此会话缺少 Orca 聊天编号，请通过「导入会话」读取本机日志')
      this.store.setSessionNote(b.id, '缺少 Orca 聊天编号，已暂停自动同步', { pause: true })
      return { added: 0, skipped: true }
    }
    this.active.add(bindingId)
    try {
      const transcript = await this.command('read', 'orca_session_id:' + b.sessionId, '--limit', '100')
      if (this.closed) return { added: 0, skipped: true }
      if (
        transcript?.orcaSessionId !== b.sessionId ||
        !Array.isArray(transcript.entries) ||
        (transcript.agent && transcript.agent !== b.agent)
      )
        throw Error('返回的聊天编号或 Agent 不匹配，未写入节点')
      const parsed = parseTranscript({ ...transcript, state: transcript.state })
      const result = this.store.syncSessionTurns(b.id, {
        turns: parsed.turns,
        sources: [sourceKey('live', b.agent, b.sessionId)],
      })
      this.failures.delete(b.id)
      return {
        ...result,
        working: transcript.state === 'working',
        limited: parsed.limited,
        skipped: parsed.skipped,
      }
    } catch (error) {
      if (this.closed) return { added: 0, skipped: true }
      const message = error?.message || '会话暂时无法读取'
      if (manual) {
        this.store.setSessionNote(b.id, message)
        throw error
      }
      if (message.includes('400 个节点')) {
        this.store.setSessionNote(b.id, '地图已达 400 节点上限，已暂停自动同步', { pause: true })
        return { added: 0, error: message }
      }
      const tries = (this.failures.get(b.id) || 0) + 1
      this.failures.set(b.id, tries)
      if (tries >= MAX_FAILS) {
        this.failures.delete(b.id)
        this.store.setSessionNote(b.id, '会话暂时无法读取，已暂停自动同步，可手动重试', { pause: true })
      } else {
        this.store.setSessionNote(b.id, message)
      }
      return { added: 0, error: message }
    } finally {
      this.active.delete(bindingId)
    }
  }
  async syncNow({ mapId, bindingId }) {
    if (bindingId) return this.syncOne(bindingId, { manual: true })
    const bindings = this.list(mapId)
    let added = 0
    let lastNodeId = null
    let working = false
    const errors = []
    for (const b of bindings) {
      try {
        const res = await this.syncOne(b.id, { manual: true })
        added += res.added || 0
        if (res.id) lastNodeId = res.id
        if (res.working) working = true
      } catch (err) {
        errors.push({ id: b.id, title: b.title, message: err.message || '同步失败' })
      }
    }
    return {
      added,
      synced: bindings.length,
      working,
      id: lastNodeId,
      mapId,
      errors,
      bindings: this.list(mapId),
    }
  }
  toggle({ id, autoSync }) {
    const updated = this.store.setSessionAutoSync(id, !!autoSync)
    this.failures.delete(id)
    if (updated.autoSync) this.schedule()
    return updated
  }
  unbind({ id }) {
    this.failures.delete(id)
    return this.store.unbindSession(id)
  }
  async poll() {
    if (this.closed) return
    const bindings = this.store.allAutoSyncBindings()
    if (!bindings.length) return
    let cursor = 0
    const worker = async () => {
      while (cursor < bindings.length && !this.closed) {
        const b = bindings[cursor++]
        await this.syncOne(b.id, { manual: false })
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, bindings.length) }, worker))
    if (!this.closed && this.store.allAutoSyncBindings(1).length) this.schedule()
  }
  schedule() {
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.poll().catch(() => {
        if (!this.closed && this.store.allAutoSyncBindings(1).length) this.schedule()
      })
    }, this.pollMs)
    this.timer.unref?.()
  }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = null
  }
}
