import { randomUUID } from 'node:crypto'
import { makePrompt, extractAnswer } from './prompt.mjs'

function sessionFromLaunch(result) {
  const outcome = (result.launch ?? result).outcome
  if (outcome?.kind !== 'structured') return null
  const handle = outcome.handle || outcome.orcaSessionId || outcome.sessionId
  const id =
    typeof handle === 'string' && handle.replace(/^(?:orca_session_id:|structured-agent-session-)/, '')
  return typeof id === 'string' && /^[a-z0-9-]{5,100}$/i.test(id) ? id : null
}
export class AgentRuns {
  constructor(store, command, workspace) {
    this.store = store
    this.db = store.db
    this.command = command
    this.workspace = workspace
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
  async choices() {
    const ctx = await this.workspace()
    if (!ctx?.workspaceId) throw Error('请选择本机工作区')
    const { agents } = await this.command('installed', '--worktree', 'id:' + ctx.workspaceId)
    return {
      workspaceId: ctx.workspaceId,
      workspace: ctx.displayName || ctx.workspaceId,
      agents: agents.filter((a) => typeof a.id === 'string' && a.id.length <= 48),
    }
  }
  async prepare(input) {
    const { parentId, agent, workspaceId } = input
    const opts = await this.choices()
    if (opts.workspaceId !== workspaceId) throw Error('工作区已切换，请重新选择 Agent')
    const target = opts.agents.find((a) => a.id === agent)
    if (!target) throw Error('当前工作区没有此 Agent')
    const id = randomUUID()
    const { mapId } = this.store.node(parentId)
    const text = makePrompt(this.store, input, id)
    for (const [key, p] of this.previews) if (p.expires < Date.now()) this.previews.delete(key)
    if (this.previews.size >= 20) this.previews.delete(this.previews.keys().next().value)
    this.previews.set(id, {
      ...text,
      mapId,
      parentId,
      workspaceId,
      agent,
      id,
      expires: Date.now() + 300000,
    })
    return { ...text, id, workspace: opts.workspace, agentName: target.name }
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
          "INSERT INTO agent_runs(id,mapId,parentId,agent,question,state,created) VALUES(?,?,?,?,?,'launching',?)",
        )
        .run(id, p.mapId, p.parentId, p.agent, p.question, Date.now())
    })
    this.active.add(id)
    try {
      const launch = await this.command(
        'launch',
        '--agent',
        p.agent,
        '--worktree',
        'id:' + p.workspaceId,
        '--surface',
        'chat',
      )
      if (this.closed) return { id }
      const sessionId = sessionFromLaunch(launch)
      if (!sessionId) return this.fail(id, '未取得结构化聊天，会话可能已打开。未发送上下文。')
      // A freshly opened chat can take a moment to appear. Retry lookup only.
      let target
      for (const delay of [0, 350, 1000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        if (this.closed) return { id }
        try {
          target = await this.command('show', 'orca_session_id:' + sessionId)
          break
        } catch {}
      }
      if (this.closed) return { id }
      if (
        target?.kind !== 'chat' ||
        target.orcaSessionId !== sessionId ||
        target.places?.some((place) => place.worktreeId !== p.workspaceId || place.agent !== p.agent)
      )
        return this.fail(id, '新会话身份不匹配，未发送上下文。')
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
      if (!this.closed) this.fail(id, '启动或发送未获确认，请检查 Orca 新聊天和登录状态。不会自动重发。')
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
      return this.fail(id, '未收到匹配的请求编号，请检查新聊天。不会自动重发。')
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
      this.store.transaction(() => {
        if (!this.db.prepare("SELECT 1 FROM agent_runs WHERE id=? AND state='waiting'").get(id)) return
        const saved = this.store.insert(
          job.mapId,
          job.parentId,
          { question: job.question, agent: job.agent, answer },
          null,
        )
        this.db.prepare("UPDATE agent_runs SET state='done',nodeId=? WHERE id=?").run(saved.id, id)
      })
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
          this.fail(job.id, '启动时连接中断，请检查新聊天。不会自动重发。')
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
