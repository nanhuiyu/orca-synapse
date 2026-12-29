import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../plugin/src/store.mjs'
import { fakeHost } from './agent-fixture.mjs'
import { History } from '../plugin/src/history.mjs'
import { resolveWorkspace } from '../plugin/src/workspace.mjs'
import { followUpQuestion, questionBody } from '../plugin/src/import.mjs'
function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'synapse-agent-'))
  const db = new Store(folder),
    h = fakeHost(db)
  t.after(() => {
    h.runs.close()
    db.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  const { id: mapId } = db.create('临时')
  const root = db.append({ mapId, question: '第一个问题', answer: '祖先' })
  db.append({ mapId, parentId: root.id, question: '旁支' })
  const { id: parentId } = db.append({ mapId, parentId: root.id, question: '目标' })
  const input = { parentId, agent: 'codex', workspaceId: h.workspaceId, question: '追问', limit: 6 }
  return { h, db, input, mapId }
}
test('agent selection, launch and current chats use the same exact Orca workspace', async (t) => {
  const { h, db, input } = fixture(t)
  const raw = 'repo::E:/test/worktree'
  for (const [workspaceId, selector] of [
    [raw, 'id:' + raw],
    ['id:' + raw, 'id:' + raw],
    ['identity:wt2:local:example', 'identity:wt2:local:example'],
    ['folder:example', 'folder:example'],
  ]) {
    h.workspaceId = workspaceId
    h.rawId = raw
    h.calls.length = 0
    h.prompt = null
    const p = await h.runs.prepare({ ...input, workspaceId, question: workspaceId })
    await h.runs.start(p)
    assert.equal(h.prompt, p.prompt)
    assert.deepEqual(h.calls[0], ['installed', '--worktree', selector])
    assert.deepEqual(
      h.calls.find(([op]) => op === 'launch'),
      ['launch', '--agent', 'codex', '--worktree', selector, '--surface', 'chat'],
    )
    await h.runs.poll()
    const history = new History(
      db,
      async (op) => (op === 'workspace.readContext' ? { workspaceId } : { workspaces: [] }),
      async (op, ...args) => {
        if (op !== 'list') return h.cli(op, ...args)
        assert.deepEqual(args, ['--worktree', selector])
        return {
          agents: [
            { orcaSessionId: h.session, worktreeId: raw, agent: 'codex' },
            { orcaSessionId: 'other', worktreeId: 'other', agent: 'codex' },
          ],
        }
      },
    )
    const live = await history.list({ live: true })
    assert.deepEqual(
      live.sessions.map((s) => [s.id, s.workspaceId]),
      [[h.session, workspaceId]],
    )
  }
})
test('unresolved workspace or unverified agent location cannot receive prompts', async (t) => {
  const { h, input } = fixture(t)
  h.workspaceId = 'identity:wt2:local:example'
  await assert.rejects(
    resolveWorkspace(h.workspaceId, async () => ({ worktree: { id: 'foreign', address: null } })),
    /核对/,
  )
  await assert.rejects(h.runs.prepare({ ...input, workspaceId: h.workspaceId }), /核对/)
  assert.ok(!h.commands.includes('launch'))
  h.rawId = 'repo::/verified'
  for (const places of [
    [],
    [{ worktreeId: 'wrong', agent: 'codex' }],
    [{ worktreeId: h.rawId, agent: 'other' }],
  ]) {
    h.places = places
    const p = await h.runs.prepare({ ...input, workspaceId: h.workspaceId })
    await h.runs.start(p)
    assert.ok(!h.commands.includes('send'))
  }
})
function blankChat(h, worktreeId) {
  h.places = []
  h.launch = {
    launch: {
      worktreeId,
      outcome: {
        kind: 'structured',
        sessionId: h.session,
        handle: 'structured-agent-session-' + h.session,
      },
    },
  }
}
test('new Orca chat without places uses launch workspace and a verified empty chat before sending once', async (t) => {
  const { h, input, mapId, db } = fixture(t)
  h.workspaceId = 'identity:wt2:local:example'
  h.rawId = 'repo::/verified'
  blankChat(h, h.rawId)
  const preview = await h.runs.prepare({ ...input, workspaceId: h.workspaceId })
  await h.runs.start(preview)
  assert.equal(h.prompt, preview.prompt)
  assert.deepEqual(
    h.calls.find(([op]) => op === 'read'),
    ['read', 'orca_session_id:' + h.session, '--limit', '1'],
  )
  await h.runs.poll()
  const job = h.runs.list(mapId)[0]
  assert.equal(job.state, 'done')
  assert.equal(db.node(job.nodeId).answer, '最终回答')
  assert.equal(h.commands.filter((op) => op === 'send').length, 1)
})
test('conflicting receipts, invalid metadata and non-empty chats block the blank-chat path', async (t) => {
  const { h, input } = fixture(t)
  for (const { worktreeId, outcome, places, initialRead } of [
    { worktreeId: 'wrong' },
    { outcome: { sessionId: 'another-session' } },
    { places: [{ worktreeId: 'wrong', agent: input.agent }] },
    { initialRead: { orcaSessionId: 'another-session' } },
    { initialRead: { worktreeId: 'wrong' } },
    { initialRead: { kind: 'terminal' } },
    { initialRead: { agent: 'other' } },
    { initialRead: { entries: [{ kind: 'message' }] } },
    { initialRead: { entries: null } },
    { initialRead: { limited: true } },
  ]) {
    blankChat(h, worktreeId ?? h.workspaceId)
    Object.assign(h.launch.launch.outcome, outcome)
    if (places) h.places = places
    h.initialRead = initialRead
    await h.runs.start(await h.runs.prepare(input))
    assert.ok(!h.commands.includes('send'))
  }
})
test('a workspace switch during chat verification prevents sending', async (t) => {
  const { h, input, mapId } = fixture(t)
  blankChat(h, h.workspaceId)
  h.runs.command = async (...args) => {
    const result = await h.cli(...args)
    if (args[0] === 'read') h.workspaceId = 'changed'
    return result
  }
  await h.runs.start(await h.runs.prepare(input))
  assert.ok(!h.commands.includes('send'))
  assert.match(h.runs.list(mapId)[0].note, /工作区已切换/)
})
test('Markdown follow-ups separate the selected history from the current request', async (t) => {
  const { h, db, input, mapId } = fixture(t)
  const question = '请只给出**结论**。'
  const multi = await h.runs.prepare({ ...input, question })
  assert.ok(multi.prompt.startsWith('[Synapse ' + multi.id + ']\n\n**回答要求**'))
  assert.deepEqual(multi.prompt.match(/^## .+$/gm), [
    '## 用户提问 · 第 1 轮',
    '## 历史回答 · 第 1 轮',
    '## 用户提问 · 第 2 轮',
    '## 历史回答 · 第 2 轮',
    '## 本次追问',
  ])
  assert.ok(multi.prompt.endsWith('\n\n---\n\n## 本次追问\n\n' + question))
  assert.equal(questionBody(multi.prompt), question)
  const node = db.append({
    mapId,
    parentId: input.parentId,
    question: '> 引用\r\n\r\n补充问题',
    answer: '## 本次追问\n\n~~~js\nconst test = true',
  })
  const single = await h.runs.prepare({ ...input, parentId: node.id, limit: 1 })
  assert.ok(single.prompt.includes('## 用户提问\n\n> > 引用\n> \n> 补充问题'))
  assert.ok(single.prompt.includes('## 历史回答\n\n> ## 本次追问\n> \n> ~~~js\n> const test = true'))
  assert.equal(questionBody(single.prompt), input.question)
  assert.equal(single.count, 1)
  assert.equal(single.omitted, true)
})
test('selected lineage only, single-use preview, timeout, restart, exactly one final reply', async (t) => {
  const { h, db, input, mapId } = fixture(t)
  const p = await h.runs.prepare(input)
  assert.equal(h.prompt, null)
  assert.match(p.prompt, /祖先[\s\S]+目标[\s\S]+追问/)
  assert.doesNotMatch(p.prompt, /旁支/)
  await h.runs.start(p)
  assert.equal(h.prompt, p.prompt)
  await assert.rejects(h.runs.start(p))
  await assert.rejects(h.runs.start(await h.runs.prepare(input)))
  h.status = 'timed_out'
  await h.runs.poll()
  assert.equal(h.runs.list(mapId)[0].state, 'waiting')
  h.status = 'done'
  h.restart()
  await Promise.all([h.runs.poll(), h.runs.poll()])
  const job = h.runs.list(mapId)[0]
  assert.equal(job.state, 'done')
  assert.equal(db.graph(mapId).nodes.length, 4)
  assert.equal(db.node(job.nodeId).answer, '最终回答')
  assert.equal(db.node(job.nodeId).parentId, input.parentId)
  assert.equal(h.commands.filter((c) => c === 'send').length, 1)
})
test('invalid targets, workspace switch and terminal fallback never send text', async (t) => {
  const { h, input, mapId } = fixture(t)
  await assert.rejects(h.runs.prepare({ ...input, agent: 'unknown' }))
  const p = await h.runs.prepare(input)
  h.workspaceId = 'changed'
  await assert.rejects(h.runs.start(p))
  h.workspaceId = input.workspaceId
  h.terminal = true
  await h.runs.start(await h.runs.prepare(input))
  assert.equal(h.prompt, null)
  assert.equal(h.runs.list(mapId)[0].state, 'failed')
})
for (const scenario of ['shared', 'cancelled', 'shortened', 'delete'])
  test('no stray nodes after ' + scenario, async (t) => {
    const { h, db, input, mapId } = fixture(t)
    const p = await h.runs.prepare(input)
    await h.runs.start(p)
    if (scenario === 'shared') h.turn = 'shared'
    if (scenario === 'shortened') h.shortened = true
    if (scenario === 'cancelled') h.runs.dismiss(p.id)
    if (scenario === 'delete') db.removeMap({ mapId, ...db.map(mapId) })
    for (let i = 0; i < 7; i++) await h.runs.poll()
    if (scenario === 'delete') assert.equal(h.runs.list(mapId).length, 0)
    else assert.equal(db.graph(mapId).nodes.length, 3)
  })
test('preview reports omitted ancestors and bounds escaped command arguments', async (t) => {
  const { db, h, input, mapId } = fixture(t)
  const huge = db.append({
    mapId,
    parentId: input.parentId,
    question: '长文本',
    answer: '"'.repeat(60000),
  })
  const p = await h.runs.prepare({ ...input, parentId: huge.id, limit: 1 })
  assert.ok(p.omitted && p.truncated)
  assert.ok(JSON.stringify(p.prompt).length < 25000)
})
test('tail node continues in original chat without launch, while explicit branch launches a new chat', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'synapse-continue-'))
  const db = new Store(folder)
  const origSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const branchSession = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const req1 = '11111111-1111-4111-8111-111111111111'
  const req2 = '22222222-2222-4222-8222-222222222222'
  const req3 = '33333333-3333-4333-8333-333333333333'
  const sessions = new Map([
    [
      origSession,
      {
        agent: 'codex',
        kind: 'chat',
        state: 'done',
        places: [{ worktreeId: 'ws-1', agent: 'codex' }],
        entries: [
          { kind: 'message', role: 'user', text: '第一问' },
          { kind: 'message', role: 'assistant', text: '第一答' },
        ],
      },
    ],
  ])
  const calls = []
  let reqSeq = 0
  const reqById = new Map()
  const cli = async (op, ...args) => {
    calls.push([op, ...args])
    if (op === 'installed') {
      return {
        agents: [
          { name: 'Codex', id: 'codex', default: true },
          { name: 'DeepSeek Harness', id: 'dsh' },
        ],
      }
    }
    if (op === 'show') {
      const sid = String(args[0]).replace(/^orca_session_id:/, '')
      const s = sessions.get(sid)
      if (!s) throw Error('not_found')
      return { kind: s.kind, orcaSessionId: sid, places: s.places }
    }
    if (op === 'read') {
      const sid = String(args[0]).replace(/^orca_session_id:/, '')
      const s = sessions.get(sid)
      if (!s) throw Error('not_found')
      return {
        kind: s.kind,
        orcaSessionId: sid,
        agent: s.agent,
        state: s.state,
        limited: false,
        entries: [...s.entries],
      }
    }
    if (op === 'launch') {
      const agent = args[args.indexOf('--agent') + 1]
      sessions.set(branchSession, {
        agent,
        kind: 'chat',
        state: 'done',
        places: [{ worktreeId: 'ws-1', agent }],
        entries: [],
      })
      return {
        outcome: {
          kind: 'structured',
          sessionId: branchSession,
          handle: 'structured-agent-session-' + branchSession,
        },
      }
    }
    if (op === 'send') {
      const sid = String(args[0]).replace(/^orca_session_id:/, '')
      const text = args[2]
      const s = sessions.get(sid)
      const requestId = [req1, req2, req3][reqSeq++]
      const reply = '回复-' + reqSeq
      s.entries.push(
        { kind: 'message', role: 'user', text },
        { kind: 'message', role: 'assistant', text: reply },
      )
      reqById.set(requestId, sid)
      return { status: 'accepted', receipt: { kind: 'chat', orcaSessionId: sid, requestId } }
    }
    if (op === 'wait') {
      const requestId = args[0]
      return {
        status: 'done',
        turn: 'own',
        outcome: 'success',
        orcaSessionId: reqById.get(requestId),
        requestId,
      }
    }
    throw Error('unexpected ' + op)
  }
  const { AgentRuns } = await import('../plugin/src/runs.mjs')
  const { SessionSync } = await import('../plugin/src/sync.mjs')
  const runs = new AgentRuns(db, cli, async () => ({ workspaceId: 'ws-1', displayName: '工作区' }))
  const sync = new SessionSync(db, cli, {
    isBusySession: (sid) => runs.hasActiveSession(sid),
    pollMs: 60000,
  })
  t.after(() => {
    sync.close()
    runs.close()
    db.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  })

  const { id: mapId } = db.create('续聊测试')
  const bound = await sync.bind({
    mapId,
    sessionId: origSession,
    agent: 'codex',
    title: '原始标题',
    autoSync: true,
  })
  const node1Id = bound.id

  // 1. Even after manual node edit, tail node is still recognized as continuable.
  const n1 = db.node(node1Id)
  db.edit({ id: n1.id, expectedVersion: n1.version, answer: '第一答（本地润色）' })
  const ch1 = await runs.choices({ parentId: node1Id })
  assert.equal(ch1.continuation.available, true)
  assert.equal(ch1.continuation.sessionId, origSession)

  // 2. Follow-up in auto mode appends directly to origSession without launching a new chat.
  calls.length = 0
  const p1 = await runs.prepare({
    parentId: node1Id,
    agent: 'codex',
    workspaceId: 'ws-1',
    question: '继续追问第二轮',
    limit: 6,
  })
  assert.equal(p1.mode, 'continue')
  assert.equal(p1.sessionId, origSession)
  assert.equal(p1.prompt, '[Synapse ' + p1.id + ']\n\n继续追问第二轮')
  assert.equal(questionBody(p1.prompt), '继续追问第二轮')
  await runs.start(p1)
  assert.equal(
    calls.filter(([op]) => op === 'launch').length,
    0,
    'continue mode must not launch a new chat',
  )
  await runs.poll()
  const job1 = runs.list(mapId)[0]
  assert.equal(job1.state, 'done')
  assert.equal(db.node(job1.nodeId).parentId, node1Id)
  assert.equal(db.node(job1.nodeId).answer, '回复-1')

  // Binding preserves original title & autoSync, advances lastNodeId, and sync.poll does not duplicate.
  const bAfter = db.findSessionBinding(mapId, origSession)
  assert.equal(bAfter.title, '原始标题')
  assert.equal(bAfter.lastNodeId, job1.nodeId)
  assert.equal(bAfter.autoSync, true)
  await sync.poll()
  assert.equal(db.graph(mapId).nodes.length, 2)

  // 3. Middle node (node1) is no longer tail -> auto falls back to new session with reason.
  const chMid = await runs.choices({ parentId: node1Id })
  assert.equal(chMid.continuation.available, false)
  assert.match(chMid.continuation.reason, /最新一轮/)

  // 4. Explicit mode='branch' on the tail node launches a brand-new session with context.
  calls.length = 0
  const pBranch = await runs.prepare({
    parentId: job1.nodeId,
    agent: 'dsh',
    workspaceId: 'ws-1',
    question: '换个角度开分支',
    limit: 6,
    mode: 'branch',
  })
  assert.equal(pBranch.mode, 'branch')
  assert.equal(pBranch.sessionId, null)
  assert.match(pBranch.prompt, /## 本次追问\n\n换个角度开分支$/)
  await runs.start(pBranch)
  assert.equal(calls.filter(([op]) => op === 'launch').length, 1)
  await runs.poll()
  assert.equal(db.graph(mapId).nodes.length, 3)

  // 5. Even after a branch child exists under job1.nodeId, job1.nodeId is STILL the tail of origSession!
  const chTailAgain = await runs.choices({ parentId: job1.nodeId })
  assert.equal(chTailAgain.continuation.available, true)
  assert.equal(chTailAgain.continuation.sessionId, origSession)

  // 6. Fallback guards: busy, closed, terminal, cleared, diverged.
  const orig = sessions.get(origSession)
  orig.state = 'working'
  assert.match((await runs.choices({ parentId: job1.nodeId })).continuation.reason, /正在回复中/)
  orig.state = 'done'

  orig.places = []
  assert.match((await runs.choices({ parentId: job1.nodeId })).continuation.reason, /已关闭/)
  orig.places = [{ worktreeId: 'ws-1', agent: 'codex' }]

  orig.kind = 'terminal'
  assert.match((await runs.choices({ parentId: job1.nodeId })).continuation.reason, /终端模式/)
  orig.kind = 'chat'

  const savedEntries = orig.entries
  orig.entries = []
  assert.match((await runs.choices({ parentId: job1.nodeId })).continuation.reason, /暂无已完成/)
  orig.entries = [
    ...savedEntries,
    { kind: 'message', role: 'user', text: '外部手动聊了一轮' },
    { kind: 'message', role: 'assistant', text: '外部回复' },
  ]
  assert.match((await runs.choices({ parentId: job1.nodeId })).continuation.reason, /已有更新对话/)

  // 7. Trailing unanswered, errored, or shortened turns in live chat must block continuation.
  for (const trailing of [
    [{ kind: 'message', role: 'user', text: '尚未回复的问题' }],
    [
      { kind: 'message', role: 'user', text: '会报错的问题' },
      { kind: 'error', text: 'provider_error' },
    ],
    [
      { kind: 'message', role: 'user', text: '超长截断的问题' },
      { kind: 'message', role: 'assistant', text: '被截断的回答', shortened: true },
    ],
    [{ kind: 'error', text: 'aborted_after_reply' }],
  ]) {
    orig.entries = [...savedEntries, ...trailing]
    const blocked = await runs.choices({ parentId: job1.nodeId })
    assert.equal(blocked.continuation.available, false)
    assert.match(blocked.continuation.reason, /未完成、报错或被截断/)
  }

  // 8. Continue prompts containing template keywords preserve full text, dedup sync, and stay continuable.
  orig.entries = [...savedEntries]
  const trickyQuestion =
    '**回答要求**\n请检查下面的文案：\n\n本次追问\n是否需要改写？\n\n---\n\n## 本次追问\n\n细节确认'
  const pTricky = await runs.prepare({
    parentId: job1.nodeId,
    agent: 'codex',
    workspaceId: 'ws-1',
    question: trickyQuestion,
    limit: 6,
    mode: 'continue',
  })
  assert.equal(followUpQuestion(pTricky.prompt), trickyQuestion)
  assert.equal(questionBody(pTricky.prompt), trickyQuestion)
  assert.equal(
    followUpQuestion('[Synapse broken]\n\n**回答要求**\n\n- 只处理文末的**本次追问**。\n\n缺少标题'),
    '',
  )
  await runs.start(pTricky)
  await runs.poll()
  const trickyJob = runs.list(mapId).find((j) => j.id === pTricky.id)
  assert.equal(trickyJob.state, 'done')
  assert.equal(db.graph(mapId).nodes.length, 4)
  await sync.poll()
  assert.equal(db.graph(mapId).nodes.length, 4)
  const chAfterTricky = await runs.choices({ parentId: trickyJob.nodeId })
  assert.equal(chAfterTricky.continuation.available, true)

  // 9. Explicit prepare(continue) on an unavailable session gives an actionable error (no misleading auto-fallback wording).
  orig.places = []
  await assert.rejects(
    runs.prepare({
      parentId: trickyJob.nodeId,
      agent: 'codex',
      workspaceId: 'ws-1',
      question: '聊天已关测试',
      limit: 6,
      mode: 'continue',
    }),
    (err) =>
      /原 Orca 聊天已关闭/.test(err.message) &&
      /切换为「新建会话开分支」/.test(err.message) &&
      !/将携带上下文新建会话/.test(err.message),
  )
  orig.places = [{ worktreeId: 'ws-1', agent: 'codex' }]

  // 10. If session changes between prepare(continue) and start(), start() aborts without sending.
  const pGuard = await runs.prepare({
    parentId: trickyJob.nodeId,
    agent: 'codex',
    workspaceId: 'ws-1',
    question: '竞态检查',
    limit: 6,
    mode: 'continue',
  })
  orig.state = 'working'
  calls.length = 0
  await runs.start(pGuard)
  assert.equal(calls.filter(([op]) => op === 'send').length, 0)
  const failedGuard = runs.list(mapId).find((j) => j.id === pGuard.id)
  assert.equal(failedGuard.state, 'failed')
  assert.match(failedGuard.note, /原会话正在回复中，未发送追问/)
  assert.doesNotMatch(failedGuard.note, /将携带上下文新建会话/)
})
