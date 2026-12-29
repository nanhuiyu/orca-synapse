import { randomUUID } from 'node:crypto'
import { makePrompt, makeContinuePrompt, extractAnswer } from './prompt.mjs'
import { latestTranscriptTurn } from './import.mjs'
import { workspaceSelector, resolveWorkspace } from './workspace.mjs'

const fallbackReason = (detail) => detail + '，将携带上下文新建会话'
const continueBlockedError = (detail) =>
  detail + '，无法直接追加到原会话，请切换为「新建会话开分支」或刷新重试'

function sessionFromLaunch(outcome) {
  if (outcome?.kind !== 'structured') return null
  const ids = [outcome.handle, outcome.orcaSessionId, outcome.sessionId]
    .filter((value) => value != null)
    .map(
      (value) =>
        typeof value === 'string' &&
        value.replace(/^(?:orca_session_id:|structured-agent-session-)/, ''),
    )
  const [id] = ids
  return id && /^[a-z0-9-]{5,100}$/i.test(id) && ids.every((value) => value === id) ? id : null
}
export class AgentRuns {
  constructor(store, command, workspace, { onSessionBound } = {}) {
    this.store = store
    this.db = store.db
    this.command = command
    this.workspace = workspace
    this.onSessionBound = onSessionBound
    this.previews = new Map()
    this.active = new Set()
    this.closed = false
    this.db.exec(`CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY, mapId TEXT NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
      parentId TEXT NOT NULL, agent TEXT NOT NULL, question TEXT NOT NULL,
      state TEXT NOT NULL, created INTEGER NOT NULL, sessionId TEXT, requestId TEXT,
      nodeId TEXT, note TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS run_states ON agent_runs(state);
    CREATE UNIQUE INDEX IF NOT EXISTS run_active ON agent_runs(parentId,agent,question)
      WHERE state IN ('launching','sending','waiting');`)
    if (
      this.db.prepare("SELECT 1 FROM agent_runs WHERE state IN ('launching','sending','waiting')").get()
    )
      this.schedule()
  }
  async choices(input = {}) {
    const ctx = await this.workspace()
    if (!ctx?.workspaceId) throw Error('请选择本机工作区')
    const { agents } = await this.command('installed', '--worktree', workspaceSelector(ctx.workspaceId))
    const validAgents = agents.filter((a) => typeof a.id === 'string' && a.id.length <= 48)
    const result = {
      workspaceId: ctx.workspaceId,
      workspace: ctx.displayName || ctx.workspaceId,
      agents: validAgents,
    }
    if (input?.parentId) {
      result.continuation = await this.inspectContinuation(input.parentId, ctx.workspaceId, validAgents)
    }
    return result
  }
  async inspectContinuation(parentId, workspaceOrId, agents, { expectedAgent = null } = {}) {
    const unavailable = (detail, extra = {}) => ({
      available: false,
      detail,
      reason: fallbackReason(detail),
      ...extra,
    })
    let ref
    try {
      ref = this.store.sessionForNode(parentId)
    } catch {
      return unavailable('找不到当前节点，无法检查原会话')
    }
    if (!ref) {
      return unavailable('此节点未关联活跃的 Orca 聊天')
    }
    if (expectedAgent && expectedAgent !== ref.agent) {
      return unavailable('目标 Agent 与原会话不同', {
        sessionId: ref.sessionId,
        agent: ref.agent,
      })
    }
    const targetAgent = agents.find((a) => a.id === ref.agent)
    if (!targetAgent) {
      return unavailable('当前工作区未启用原会话对应的 Agent', {
        sessionId: ref.sessionId,
        agent: ref.agent,
      })
    }
    if (!ref.isMapTail) {
      return unavailable('当前节点不是原会话在地图中的最新一轮，为避免上下文串味', {
        sessionId: ref.sessionId,
        agent: ref.agent,
      })
    }
    if (this.hasActiveSession(ref.sessionId)) {
      return unavailable('原会话已有进行中的追问', {
        sessionId: ref.sessionId,
        agent: ref.agent,
      })
    }
    let workspace = workspaceOrId
    if (typeof workspaceOrId === 'string') {
      try {
        workspace = await resolveWorkspace(workspaceOrId, this.command)
      } catch {
        return unavailable('无法核对当前工作区', {
          sessionId: ref.sessionId,
          agent: ref.agent,
        })
      }
    }
    const verifyError = await this._verifyExistingSession(
      parentId,
      ref.sessionId,
      ref.agent,
      workspace.worktreeId,
      ref.bindingId,
    )
    if (verifyError) {
      return unavailable(verifyError, {
        sessionId: ref.sessionId,
        agent: ref.agent,
      })
    }
    return {
      available: true,
      sessionId: ref.sessionId,
      agent: ref.agent,
      agentName: targetAgent.name,
      title: ref.title || '',
    }
  }
  async _verifyExistingSession(parentId, sessionId, agent, worktreeId, bindingId = null) {
    const address = 'orca_session_id:' + sessionId
    let target
    try {
      target = await this.command('show', address)
    } catch {
      return '原 Orca 聊天已关闭或无法定位'
    }
    if (this.closed) return '插件正在关闭'
    if (target?.kind === 'terminal') {
      return '原会话为终端模式（非 Orca Chat），无法直接追加'
    }
    if (target?.kind !== 'chat' || target.orcaSessionId !== sessionId || !Array.isArray(target.places)) {
      return '原 Orca 聊天信息不完整'
    }
    if (!target.places.length) {
      return '原 Orca 聊天已关闭'
    }
    if (target.places.some((place) => place?.worktreeId !== worktreeId || place.agent !== agent)) {
      return '原聊天不在当前工作区或 Agent 不一致'
    }
    let chat
    try {
      chat = await this.command('read', address, '--limit', '100')
    } catch {
      return '无法读取原聊天记录'
    }
    if (this.closed) return '插件正在关闭'
    if (
      chat?.orcaSessionId !== sessionId ||
      !Array.isArray(chat.entries) ||
      (chat.agent && chat.agent !== agent)
    ) {
      return '原聊天记录校验不匹配'
    }
    if (chat.state === 'working') {
      return '原会话正在回复中'
    }
    let latest
    try {
      latest = latestTranscriptTurn(chat.entries)
    } catch {
      return '无法解析原聊天记录'
    }
    if (latest.kind === 'empty') {
      return '原会话暂无已完成的对话记录（可能已清空）'
    }
    if (latest.kind !== 'complete') {
      return '原会话末尾存在未完成、报错或被截断的新轮次'
    }
    let matches = false
    try {
      matches = this.store.nodeMatchesTurn(parentId, sessionId, latest.turn, bindingId)
    } catch {
      return '找不到当前节点'
    }
    if (!matches) {
      return '原会话已有更新对话或上下文已变化（可先同步最新对话后再追问）'
    }
    return null
  }
  async prepare(input) {
    const { parentId, agent, workspaceId, mode = 'auto' } = input
    if (!['auto', 'continue', 'branch'].includes(mode)) throw Error('无效发送模式')
    const opts = await this.choices()
    if (opts.workspaceId !== workspaceId) throw Error('工作区已切换，请重新选择 Agent')
    const target = opts.agents.find((a) => a.id === agent)
    if (!target) throw Error('当前工作区没有此 Agent')
    const workspace = await resolveWorkspace(workspaceId, this.command)
    const { mapId } = this.store.node(parentId)
    let continuation = null
    let effectiveMode = 'branch'
    if (mode !== 'branch') {
      continuation = await this.inspectContinuation(parentId, workspace, opts.agents, {
        expectedAgent: agent,
      })
      if (continuation.available) {
        effectiveMode = 'continue'
      } else if (mode === 'continue') {
        throw Error(continueBlockedError(continuation.detail || '原会话状态已变化'))
      }
    }
    const id = randomUUID()
    const text =
      effectiveMode === 'continue'
        ? makeContinuePrompt(input.question, id)
        : makePrompt(this.store, input, id)
    for (const [key, p] of this.previews) if (p.expires < Date.now()) this.previews.delete(key)
    if (this.previews.size >= 20) this.previews.delete(this.previews.keys().next().value)
    const sessionId = effectiveMode === 'continue' ? continuation.sessionId : null
    this.previews.set(id, {
      ...text,
      mapId,
      parentId,
      workspaceId,
      workspace,
      agent,
      mode: effectiveMode,
      sessionId,
      id,
      expires: Date.now() + 300000,
    })
    return {
      ...text,
      id,
      mode: effectiveMode,
      sessionId,
      fallbackReason: mode === 'auto' && effectiveMode === 'branch' ? continuation?.reason || '' : '',
      workspace: opts.workspace,
      agentName: target.name,
    }
  }
  async verifyChat(p, launch, sessionId) {
    const { worktreeId } = p.workspace
    if (launch.worktreeId != null && launch.worktreeId !== worktreeId)
      return '启动回执中的工作区不匹配，未发送上下文。'
    const address = 'orca_session_id:' + sessionId
    // Retry only read-only lookups while Orca registers a new tab.
    for (const delay of [0, 350, 1000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      if (this.closed) return
      let target
      try {
        target = await this.command('show', address)
      } catch {
        continue
      }
      if (target?.kind !== 'chat' || target.orcaSessionId !== sessionId || !Array.isArray(target.places))
        return '无法核对新聊天的会话编号或类型，未发送上下文。'
      if (target.places.length) {
        if (target.places.some((place) => place?.worktreeId !== worktreeId || place.agent !== p.agent))
          return '新聊天的工作区或 Agent 不匹配，未发送上下文。'
        return
      }
      // Before the first message, Orca may report places: [] indefinitely.
      // Bind this exact launch to the worktree and verify the untouched chat independently.
      if (launch.worktreeId !== worktreeId) continue
      if (this.closed) return
      let chat
      try {
        chat = await this.command('read', address, '--limit', '1')
      } catch {
        continue
      }
      if (
        chat?.kind !== 'chat' ||
        chat.orcaSessionId !== sessionId ||
        chat.agent !== p.agent ||
        (chat.worktreeId != null && chat.worktreeId !== worktreeId)
      )
        return '无法核对空白聊天的会话编号、Agent 或工作区，未发送上下文。'
      if (chat.limited !== false || !Array.isArray(chat.entries) || chat.entries.length !== 0)
        return '无法确认新聊天仍为空白，未发送上下文。'
      return
    }
    return 'Orca 未提供完整的新聊天信息，未发送上下文。'
  }
  async start({ id }) {
    const p = this.previews.get(id)
    this.previews.delete(id)
    if (!p || p.expires < Date.now()) throw Error('预览已用过或已过期，请重新预览')
    const ctx = await this.workspace()
    if (ctx?.workspaceId !== p.workspaceId) throw Error('工作区已切换，请重新预览')
    this.store.transaction(() => {
      this.store.node(p.parentId)
      if (this.db.prepare('SELECT COUNT(*) n FROM nodes WHERE mapId=?').get(p.mapId).n >= 400)
        throw Error('地图已满')
      if (p.mode === 'continue' && this.hasActiveSession(p.sessionId))
        throw Error('原会话已有进行中的追问，请等待完成后重试，或改用开新分支')
      if (
        this.db
          .prepare(
            "SELECT 1 FROM agent_runs WHERE parentId=? AND agent=? AND question=? AND state IN ('launching','sending','waiting')",
          )
          .get(p.parentId, p.agent, p.question)
      )
        throw Error('相同追问已经在运行')
      this.db
        .prepare(
          "INSERT INTO agent_runs(id,mapId,parentId,agent,question,state,created,sessionId) VALUES(?,?,?,?,?,'launching',?,?)",
        )
        .run(
          id,
          p.mapId,
          p.parentId,
          p.agent,
          p.question,
          Date.now(),
          p.mode === 'continue' ? p.sessionId : null,
        )
    })
    this.active.add(id)
    try {
      let sessionId
      if (p.mode === 'continue') {
        sessionId = p.sessionId
        const ref = this.store.sessionForNode(p.parentId)
        if (!ref || ref.sessionId !== sessionId || !ref.isMapTail) {
          return this.fail(id, '原会话状态已变化，未发送追问，请重新预览或改用开新分支。')
        }
        const error = await this._verifyExistingSession(
          p.parentId,
          sessionId,
          p.agent,
          p.workspace.worktreeId,
          ref.bindingId,
        )
        if (this.closed) return { id }
        if (error) return this.fail(id, error + '，未发送追问，请重新预览或改用开新分支。')
      } else {
        const result = await this.command(
          'launch',
          '--agent',
          p.agent,
          '--worktree',
          p.workspace.selector,
          '--surface',
          'chat',
        )
        if (this.closed) return { id }
        const launch = result.launch ?? result
        sessionId = sessionFromLaunch(launch.outcome)
        if (!sessionId) return this.fail(id, '未取得结构化聊天，会话可能已打开。未发送上下文。')
        const error = await this.verifyChat(p, launch, sessionId)
        if (this.closed) return { id }
        if (error) return this.fail(id, error)
      }
      const current = await this.workspace()
      if (this.closed) return { id }
      if (current?.workspaceId !== p.workspaceId)
        return this.fail(id, '启动期间工作区已切换，未发送上下文。')
      const changed = this.db
        .prepare("UPDATE agent_runs SET state='sending',sessionId=? WHERE id=? AND state='launching'")
        .run(sessionId, id)
      if (!changed.changes) return { id }
      const sent = await this.command('send', 'orca_session_id:' + sessionId, '--text', p.prompt)
      if (this.closed) return { id }
      this.recordReceipt(id, sessionId, sent)
      this.schedule()
      return { id }
    } catch {
      if (!this.closed)
        this.fail(
          id,
          p.mode === 'continue'
            ? '向原会话发送未获确认，请检查 Orca 对应聊天。不会自动重发。'
            : '启动或发送未获确认，请检查 Orca 新聊天和登录状态。不会自动重发。',
        )
      return { id }
    } finally {
      this.active.delete(id)
    }
  }
  recordReceipt(id, sessionId, sent) {
    const receipt = sent.receipt
    if (
      sent.status !== 'accepted' ||
      receipt?.kind !== 'chat' ||
      receipt.orcaSessionId !== sessionId ||
      !receipt.requestId
    )
      return this.fail(id, '未收到匹配的请求编号，请检查对应聊天。不会自动重发。')
    this.db
      .prepare(
        "UPDATE agent_runs SET state='waiting',requestId=?,note='' WHERE id=? AND sessionId=? AND state='sending'",
      )
      .run(receipt.requestId, id, sessionId)
  }
  fail(id, note) {
    this.db
      .prepare(
        "UPDATE agent_runs SET state='failed',note=? WHERE id=? AND state IN ('launching','sending','waiting')",
      )
      .run(note, id)
    return { id }
  }
  list(mapId) {
    return this.db
      .prepare(
        `SELECT id,parentId,nodeId,agent,state,note,created,sessionId,substr(question,1,100) question
      FROM agent_runs WHERE mapId=? AND state!='dismissed'
      ORDER BY (state IN ('waiting','launching','sending')) DESC,created DESC LIMIT 30`,
      )
      .all(mapId)
  }
  dismiss(id) {
    this.db
      .prepare(
        "UPDATE agent_runs SET state='dismissed' WHERE id=? AND state NOT IN ('launching','sending')",
      )
      .run(id)
    return true
  }
  hasActiveSession(sessionId) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM agent_runs WHERE sessionId=? AND state IN ('launching','sending','waiting')",
      )
      .get(sessionId)
  }
  async check(job) {
    const { id, requestId, sessionId } = job
    if (this.active.has(id)) return
    this.active.add(id)
    try {
      const receipt = await this.command('wait', requestId, '--timeout', '1')
      if (this.closed) return
      if (receipt.requestId !== requestId) return this.fail(id, '回执编号不匹配，未接回')
      if (receipt.status === 'timed_out') return
      if (
        receipt.status !== 'done' ||
        receipt.outcome !== 'success' ||
        receipt.turn !== 'own' ||
        receipt.orcaSessionId !== sessionId
      )
        return this.fail(id, '没有独立完成的成功回执，请在 Orca 核对会话后手动导入。')
      const history = await this.command('read', 'orca_session_id:' + sessionId, '--limit', '100')
      if (this.closed) return
      const answer = extractAnswer(job, history)
      if (!answer) throw Error('未找到完整回答')
      let bound = false
      this.store.transaction(() => {
        if (!this.db.prepare("SELECT 1 FROM agent_runs WHERE id=? AND state='waiting'").get(id)) return
        const saved = this.store.insert(
          job.mapId,
          job.parentId,
          { question: job.question, agent: job.agent, answer },
          null,
        )
        this.store.recordNodeSession(saved.id, job.sessionId, job.agent)
        this.db.prepare("UPDATE agent_runs SET state='done',nodeId=? WHERE id=?").run(saved.id, id)
        try {
          const existingBinding = this.store.findSessionBinding(job.mapId, job.sessionId)
          const autoSync = existingBinding ? existingBinding.autoSync : true
          this.store._upsertSessionBinding({
            mapId: job.mapId,
            sessionId: job.sessionId,
            agent: job.agent,
            title: existingBinding?.title || job.question.slice(0, 80),
            anchorParentId: existingBinding ? null : job.parentId,
            lastNodeId: saved.id,
            autoSync,
            syncedTurns: [{ question: job.question, answer, nodeId: saved.id }],
          })
          bound = autoSync
        } catch {
          /* Do not fail round-1 capture if auto-sync limit is reached. */
        }
      })
      if (bound) this.onSessionBound?.()
    } catch {
      if (this.closed) return
      if (job.tries >= 5) this.fail(id, '无法取得完整回答或地图已满，请查看原聊天。不会自动重发。')
      else this.db.prepare('UPDATE agent_runs SET tries=tries+1 WHERE id=?').run(id)
    } finally {
      this.active.delete(id)
    }
  }
  async poll() {
    if (this.closed) return
    const rows = this.db
      .prepare("SELECT * FROM agent_runs WHERE state IN ('launching','sending','waiting')")
      .all()
    await Promise.all(
      rows.map((job) => {
        const age = Date.now() - job.created
        if (job.state === 'waiting') {
          if (age > 3600000) return this.fail(job.id, '等待超过一小时，请从原聊天手动导入')
          return this.check(job)
        }
        if (!this.active.has(job.id) && age > 60000)
          this.fail(job.id, '启动时连接中断，请检查对应聊天。不会自动重发。')
      }),
    )
    if (!this.closed && rows.length) this.schedule()
  }
  schedule() {
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.poll().catch(() => this.schedule())
    }, 3000)
    this.timer.unref?.()
  }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.previews.clear()
  }
}
