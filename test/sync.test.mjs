import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../plugin/src/store.mjs'
import { SessionSync } from '../plugin/src/sync.mjs'
import { History } from '../plugin/src/history.mjs'
import { fakeHost } from './agent-fixture.mjs'

const SID_A = '11111111-1111-4111-8111-111111111111'
const SID_B = '22222222-2222-4222-8222-222222222222'

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-sync-'))
  const db = new Store(dir)
  const transcripts = new Map()
  const cli = async (op, target) => {
    if (op === 'read') {
      const id = String(target || '').replace(/^orca_session_id:/, '')
      const data = transcripts.get(id)
      if (!data) throw Error('agent_unknown')
      return typeof data === 'function' ? data() : data
    }
    throw Error('unexpected cli ' + op)
  }
  const sync = new SessionSync(db, cli, { pollMs: 60000 })
  t.after(() => {
    sync.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const map = db.create('实时同步测试')
  return { db, sync, transcripts, mapId: map.id }
}

test('binding a non-Synapse Orca chat skips in-progress turns and auto-appends completed rounds', async (t) => {
  const { db, sync, transcripts, mapId } = makeEnv(t)
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'antigravity',
    state: 'working',
    limited: false,
    entries: [
      { kind: 'message', role: 'user', text: '第一问' },
      { kind: 'message', role: 'assistant', text: '第一答' },
      { kind: 'message', role: 'user', text: '第二问（正在生成）' },
      { kind: 'message', role: 'assistant', text: '半截回答' },
    ],
  })
  const first = await sync.bind({
    mapId,
    sessionId: SID_A,
    agent: 'antigravity',
    title: '当前对话',
    autoSync: true,
  })
  assert.equal(first.added, 1)
  assert.equal(first.working, true)
  assert.equal(db.graph(mapId).nodes.length, 1)
  assert.equal(db.graph(mapId).nodes[0].question, '第一问')

  // Once round 2 finishes, poll appends it cleanly under round 1 without duplicating round 1.
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'antigravity',
    state: 'done',
    limited: false,
    entries: [
      { kind: 'message', role: 'user', text: '第一问' },
      { kind: 'message', role: 'assistant', text: '第一答' },
      { kind: 'message', role: 'user', text: '第二问（正在生成）' },
      { kind: 'message', role: 'assistant', text: '第二完整回答' },
    ],
  })
  await sync.poll()
  const nodes = db.graph(mapId).nodes
  assert.equal(nodes.length, 2)
  assert.equal(nodes[1].parentId, nodes[0].id)
  assert.equal(nodes[1].question, '第二问（正在生成）')
  assert.equal(db.node(nodes[1].id).answer, '第二完整回答')

  // Polling again with no new turns is a clean no-op.
  await sync.poll()
  assert.equal(db.graph(mapId).nodes.length, 2)
})

test('sliding 100-entry windows, edits and deletions append onto the tail without duplicates or zombies', async (t) => {
  const { db, sync, transcripts, mapId } = makeEnv(t)
  const branch = db.append({ mapId, question: '已有分支节点', answer: '分支起点' })
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'codex',
    state: 'done',
    limited: false,
    entries: [
      { kind: 'message', role: 'user', text: 'Q1' },
      { kind: 'message', role: 'assistant', text: 'A1' },
      { kind: 'message', role: 'user', text: 'Q2' },
      { kind: 'message', role: 'assistant', text: 'A2' },
    ],
  })
  const bound = await sync.bind({
    mapId,
    sessionId: SID_A,
    agent: 'codex',
    title: '分支对话',
    parentId: branch.id,
    autoSync: true,
  })
  assert.equal(bound.added, 2)
  let nodes = db.graph(mapId).nodes
  assert.equal(nodes[1].parentId, branch.id)
  assert.equal(nodes[2].parentId, nodes[1].id)

  // User manually edits Q2 node; original turn hash must still anchor Q3 without re-importing Q2.
  const q2 = db.node(nodes[2].id)
  db.edit({ id: q2.id, expectedVersion: q2.version, answer: 'A2（人工补充）' })

  // Q1 slides off Orca's 100-entry window; Q3 arrives.
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'codex',
    state: 'done',
    limited: true,
    entries: [
      { kind: 'message', role: 'user', text: 'Q2' },
      { kind: 'message', role: 'assistant', text: 'A2' },
      { kind: 'message', role: 'user', text: 'Q3' },
      { kind: 'message', role: 'assistant', text: 'A3' },
    ],
  })
  const res = await sync.syncNow({ bindingId: bound.binding.id })
  assert.equal(res.added, 1)
  nodes = db.graph(mapId).nodes
  assert.equal(nodes.length, 4)
  assert.equal(nodes[3].parentId, q2.id)
  assert.equal(db.node(q2.id).answer, 'A2（人工补充）')

  // User deletes Q3; binding falls back to Q2 and Q3 does not zombie-reappear on next poll.
  db.removeNode({ id: nodes[3].id, cascade: false, expectedRev: db.map(mapId).rev })
  assert.equal(sync.list(mapId)[0].lastNodeId, q2.id)
  await sync.poll()
  assert.equal(db.graph(mapId).nodes.length, 3)

  // Q4 arrives and appends directly under Q2.
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'codex',
    state: 'done',
    limited: true,
    entries: [
      { kind: 'message', role: 'user', text: 'Q3' },
      { kind: 'message', role: 'assistant', text: 'A3' },
      { kind: 'message', role: 'user', text: 'Q4' },
      { kind: 'message', role: 'assistant', text: 'A4' },
    ],
  })
  await sync.poll()
  nodes = db.graph(mapId).nodes
  assert.equal(nodes.length, 4)
  assert.equal(nodes[3].parentId, q2.id)
  assert.equal(nodes[3].question, 'Q4')
})

test('Agent follow-up chats auto-bind after round 1 and sync subsequent rounds without duplicating round 1', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-followup-sync-'))
  const db = new Store(dir)
  const h = fakeHost(db)
  let scheduled = 0
  const sync = new SessionSync(db, (...args) => h.cli(...args), {
    isBusySession: (sid) => h.runs.hasActiveSession(sid),
    pollMs: 60000,
  })
  h.runs.onSessionBound = () => {
    scheduled++
  }
  t.after(() => {
    sync.close()
    h.runs.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { id: mapId } = db.create('追问续更')
  const root = db.append({ mapId, question: '初始问题', answer: '初始回答' })
  const preview = await h.runs.prepare({
    parentId: root.id,
    agent: 'codex',
    workspaceId: h.workspaceId,
    question: '第一轮追问',
    limit: 6,
  })
  await h.runs.start(preview)
  await h.runs.poll()
  assert.equal(scheduled, 1)
  const bindings = sync.list(mapId)
  assert.equal(bindings.length, 1)
  assert.equal(bindings[0].sessionId, h.session)
  assert.equal(bindings[0].autoSync, true)
  const r1NodeId = bindings[0].lastNodeId
  assert.equal(db.graph(mapId).nodes.length, 2)

  // Now the user continues chatting directly inside that Orca chat for round 2 & round 3.
  const origCli = h.cli.bind(h)
  sync.command = async (op, target) => {
    if (op === 'read') {
      return {
        orcaSessionId: h.session,
        agent: 'codex',
        state: 'done',
        limited: false,
        entries: [
          { kind: 'message', role: 'user', text: h.prompt },
          { kind: 'message', role: 'assistant', text: '最终回答' },
          { kind: 'message', role: 'user', text: '在原聊天里的第二轮' },
          { kind: 'message', role: 'assistant', text: '第二轮回复' },
          { kind: 'message', role: 'user', text: '在原聊天里的第三轮' },
          { kind: 'message', role: 'assistant', text: '第三轮回复' },
        ],
      }
    }
    return origCli(op, target)
  }
  await sync.poll()
  const nodes = db.graph(mapId).nodes
  assert.equal(nodes.length, 4)
  assert.equal(nodes[2].parentId, r1NodeId)
  assert.equal(nodes[2].question, '在原聊天里的第二轮')
  assert.equal(nodes[3].parentId, nodes[2].id)
  assert.equal(nodes[3].question, '在原聊天里的第三轮')
})

test('pause, unbind, mismatch guards, repeated failures and history autoSync import', async (t) => {
  const { db, sync, transcripts, mapId } = makeEnv(t)
  await assert.rejects(
    sync.bind({ mapId, sessionId: 'not-a-uuid', agent: 'codex', title: 'bad' }),
    /有效/,
  )
  transcripts.set(SID_A, {
    orcaSessionId: SID_B,
    agent: 'codex',
    state: 'done',
    entries: [],
  })
  await assert.rejects(
    sync.bind({ mapId, sessionId: SID_A, agent: 'codex', title: 'mismatch' }),
    /不匹配/,
  )

  // Bind valid session, then pause and verify poll skips it.
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'codex',
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '首轮' },
      { kind: 'message', role: 'assistant', text: '首答' },
    ],
  })
  const b = (await sync.bind({ mapId, sessionId: SID_A, agent: 'codex', title: 'A' })).binding
  sync.toggle({ id: b.id, autoSync: false })
  transcripts.set(SID_A, {
    orcaSessionId: SID_A,
    agent: 'codex',
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '首轮' },
      { kind: 'message', role: 'assistant', text: '首答' },
      { kind: 'message', role: 'user', text: '暂停期间的新问题' },
      { kind: 'message', role: 'assistant', text: '暂停期间的新回答' },
    ],
  })
  await sync.poll()
  assert.equal(db.graph(mapId).nodes.length, 1)

  // Resume and poll catches up.
  sync.toggle({ id: b.id, autoSync: true })
  await sync.poll()
  assert.equal(db.graph(mapId).nodes.length, 2)

  // Repeated background failures pause auto-sync with a note.
  transcripts.delete(SID_A)
  for (let i = 0; i < 8; i++) await sync.poll()
  const paused = sync.list(mapId)[0]
  assert.equal(paused.autoSync, false)
  assert.match(paused.note, /暂停自动同步/)

  // Unbinding removes binding but keeps existing map nodes intact.
  sync.unbind({ id: b.id })
  assert.equal(sync.list(mapId).length, 0)
  assert.equal(db.graph(mapId).nodes.length, 2)

  // History.commit with autoSync=true binds live sessions for future sync.
  const liveCli = async (op) => {
    if (op === 'worktree.show') return { worktree: { id: 'wt-1', address: 'id:wt-1' } }
    if (op === 'list')
      return {
        agents: [{ orcaSessionId: SID_B, worktreeId: 'wt-1', agent: 'claude', title: 'Live B' }],
      }
    if (op === 'read')
      return {
        orcaSessionId: SID_B,
        agent: 'claude',
        state: 'done',
        entries: [
          { kind: 'message', role: 'user', text: '导入首问' },
          { kind: 'message', role: 'assistant', text: '导入首答' },
        ],
      }
    throw Error('unexpected ' + op)
  }
  const history = new History(
    db,
    async (op) => (op === 'workspace.readContext' ? { workspaceId: 'wt-1' } : { workspaces: [] }),
    liveCli,
  )
  const listed = await history.list({ live: true })
  const prev = await history.preview({ key: listed.sessions[0].key })
  assert.equal(prev.syncable, true)
  history.commit({
    mapId,
    autoSync: true,
    selections: [{ token: prev.token, start: 0, end: 0 }],
  })
  const boundB = sync.list(mapId)
  assert.equal(boundB.length, 1)
  assert.equal(boundB[0].sessionId, SID_B)
  assert.equal(boundB[0].autoSync, true)
})
