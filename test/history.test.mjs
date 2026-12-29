import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readAntigravity } from '../plugin/src/antigravity.mjs'
import { zstdCompressSync } from 'node:zlib'
import { Store } from '../plugin/src/store.mjs'
import { History, providerAddress } from '../plugin/src/history.mjs'
import { readLocal, supportsLocal } from '../plugin/src/local-history.mjs'
import { parseTranscript } from '../plugin/src/import.mjs'

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-hist-'))
  const db = new Store(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return { dir, db }
}

test('a quoted final follow-up stays visible before and after import without changing the original', async (t) => {
  const { db } = makeStore(t)
  const id = randomUUID()
  const reply = '还是不行，请再检查。'
  const question = '> ' + '很长的引用。'.repeat(40) + '\r\n> 第二行\r\n\r\n' + reply
  const answer = '最终结果。'.repeat(50) + '末尾。'
  const history = new History(db, null, async () => ({
    orcaSessionId: id,
    agent: 'codex',
    state: 'done',
    limited: true,
    entries: [
      { kind: 'message', role: 'user', text: question },
      { kind: 'message', role: 'assistant', text: '进度' },
      { kind: 'tool' },
      { kind: 'message', role: 'assistant', text: answer },
    ],
  }))
  history.catalog.set('row', { id, agent: 'codex', source: 'test', live: true, untitled: true })
  const p = await history.preview({ key: 'row' })
  assert.equal(p.turns[0].question, reply)
  assert.equal(p.title, reply)
  assert.equal(history.full({ token: p.token, index: 0 }).question, question)
  const result = history.commit({ token: p.token, title: '引用测试', start: 0, end: 0 })
  const card = db.graph(result.mapId).nodes[0]
  assert.equal(card.question, reply)
  assert.equal(card.quoted, true)
  assert.equal(db.search(result.mapId, '第二行')[0].question, reply)
  assert.equal(db.outline(result.mapId).branches[0].question, reply)
  assert.equal(db.node(card.id).question, question)
  assert.equal(db.node(card.id).answer, answer)
  for (const text of ['> 仅有引用', '> 5\n同段含义', '正文\n\n> 引用']) {
    db.append({ mapId: result.mapId, question: text })
    assert.equal(db.graph(result.mapId).nodes.at(-1).question, text)
  }
})

test('finished transcripts override a stale directory flag without importing live drafts', async (t) => {
  const { db } = makeStore(t)
  const id = randomUUID(),
    address = randomUUID()
  const entries = [
    { kind: 'message', role: 'user', text: 'last question' },
    { kind: 'message', role: 'assistant', text: 'last answer' },
  ]
  let state = 'done',
    returned = address,
    localState
  const history = new History(
    db,
    null,
    async (method) =>
      method === 'show'
        ? { orcaSessionId: address }
        : { agent: 'codex', orcaSessionId: returned, entries, state },
    async () => ({ entries, state: localState }),
  )
  const row = { id, agent: 'codex', source: 'test', local: true, running: true }
  history.catalog.set('row', row)
  const preview = (local = false) => history.preview({ key: 'row', local })
  assert.equal((await preview()).turns.length, 1)
  assert.equal((await preview(true)).turns.length, 1)
  returned = randomUUID()
  await assert.rejects(preview(), /与所选会话不同/)
  assert.equal((await preview(true)).turns.length, 0)
  returned = address
  state = undefined
  assert.equal((await preview()).turns.length, 0)
  localState = 'done'
  assert.equal((await preview(true)).turns.length, 1)
  row.running = false
  state = 'working'
  assert.equal((await preview()).turns.length, 0)
})

test('Antigravity reads only selected local turns and rejects ambiguous or invalid files', async (t) => {
  const { dir, db } = makeStore(t)
  const id = randomUUID()
  function integer(value) {
    const bytes = []
    do {
      bytes.push((value & 127) | (value > 127 ? 128 : 0))
      value >>>= 7
    } while (value)
    return Buffer.from(bytes)
  }
  const field = (key, text) => {
    const bytes = Buffer.from(text)
    return Buffer.concat([integer(key * 8 + 2), integer(bytes.length), bytes])
  }
  function fixture(profile, session = id) {
    const folder = join(dir, profile.repeat(32), 'conversations')
    mkdirSync(folder, { recursive: true })
    const file = join(folder, id + '.db')
    const data = new DatabaseSync(file)
    try {
      data.exec(
        'CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)',
      )
      data.prepare('INSERT INTO trajectory_meta VALUES (?)').run(session)
      const stmt = data.prepare(
        'INSERT INTO steps(step_type,status,step_format,step_payload) VALUES(?,?,0,?)',
      )
      const add = (kind, fields, status = 3) =>
        stmt.run(
          kind,
          status,
          Buffer.concat([
            Buffer.from([8, kind, 32, status]),
            field(kind === 14 ? 19 : 20, Buffer.concat(fields)),
          ]),
        )
      add(14, [
        field(
          2,
          '[Conversation context carried over from an earlier agent in this chat.]\nold context\n[End of prior conversation context. Respond to the user’s message below.]\n\n真实提问',
        ),
      ])
      add(15, [field(1, 'intermediate'), field(7, 'tool'), field(3, 'metadata')])
      add(101, [field(1, 'task notification')])
      add(15, [field(1, 'first reply')])
      add(15, [field(8, 'final reply'), field(3, 'internal')])
      add(14, [field(2, 'unfinished')])
      add(15, [field(1, 'draft')], 1)
    } finally {
      data.close()
    }
    return file
  }
  const file = fixture('a')
  const transcript = await readAntigravity(dir, id)
  assert.equal(transcript.entries.length, 5)
  const history = new History(
    db,
    null,
    async () => {
      throw Error('unknown')
    },
    async (_, key) => readAntigravity(dir, key),
  )
  history.catalog.set('a', { id, agent: 'antigravity', source: 'example', local: true })
  await assert.rejects(history.preview({ key: 'a' }), /改读同一编号/)
  const preview = await history.preview({ key: 'a', local: true })
  assert.deepEqual(preview.turns, [{ question: '真实提问', answer: 'final reply' }])
  assert.equal(preview.skipped, 1)
  const target = history.commit({ title: 'fixture', token: preview.token, start: 0, end: 0 })
  assert.equal(target.added, 1)
  const replay = await history.preview({ key: 'a', local: true })
  assert.equal(history.commit({ mapId: target.mapId, token: replay.token, start: 0, end: 0 }).added, 0)
  await assert.rejects(readAntigravity(dir, '../escape'), /无效/)
  await assert.rejects(readAntigravity(dir, randomUUID()), /未找到/)
  const data = new DatabaseSync(file)
  data.exec("UPDATE steps SET step_payload=x'0aff' WHERE idx=1")
  data.close()
  await assert.rejects(readAntigravity(dir, id), /格式/)
  fixture('b', randomUUID())
  await assert.rejects(readAntigravity(dir, id), /多个/)
  rmSync(file)
  await assert.rejects(readAntigravity(dir, id), /编号不匹配/)
})

test('providerAddress extracts a single valid orca_session_id from agent_provider_id diagnostics', () => {
  const id = randomUUID()
  assert.equal(
    providerAddress({ code: 'agent_provider_id', message: `Use orca_session_id:${id} instead` }),
    id,
  )
  assert.equal(providerAddress({ code: 'other_error', message: `orca_session_id:${id}` }), null)
  assert.equal(
    providerAddress({
      code: 'agent_provider_id',
      message: `orca_session_id:${id} or orca_session_id:${randomUUID()}`,
    }),
    null,
  )
  assert.equal(
    providerAddress({ code: 'agent_provider_id', message: 'orca_session_id:not-a-uuid' }),
    null,
  )
})

test('parseTranscript skips aborted turns marked with error entries', () => {
  const result = parseTranscript({
    entries: [
      { kind: 'message', role: 'user', text: '正常问题' },
      { kind: 'message', role: 'assistant', text: '正常回答' },
      { kind: 'message', role: 'user', text: '中途失败的问题' },
      { kind: 'message', role: 'assistant', text: '半截回答' },
      { kind: 'error' },
      { kind: 'message', role: 'user', text: '后续问题' },
      { kind: 'message', role: 'assistant', text: '后续回答' },
    ],
  })
  assert.equal(result.skipped, 1)
  assert.deepEqual(
    result.turns.map((t) => [t.question, t.answer]),
    [
      ['正常问题', '正常回答'],
      ['后续问题', '后续回答'],
    ],
  )
})

test('history lists across workspaces, resolves provider ids, batch-imports and tracks imported badge', async (t) => {
  const { db } = makeStore(t)
  const codexNative = randomUUID(),
    codexOrca = randomUUID()
  const dshNative = randomUUID(),
    dshOrca = randomUUID()
  const agyNative = randomUUID(),
    agyOrca = randomUUID()
  const hostCalls = []
  const host = async (method, params) => {
    hostCalls.push([method, params])
    if (method === 'workspace.readContext') return { workspaceId: 'ws-a', displayName: '主工作区' }
    if (method === 'workspace.list')
      return {
        workspaces: [
          { id: 'ws-a', name: 'main', project: 'alpha', hostId: 'local' },
          { id: 'ws-b', name: 'beta', project: 'beta', hostId: 'local' },
          { id: 'ws-ssh', name: 'remote', hostId: 'ssh:box' },
        ],
      }
    if (method === 'agent.listSessions') {
      const all = [
        {
          sessionId: codexNative,
          agent: 'codex',
          title: '新建会话',
          workspaceId: 'ws-a',
          hostId: 'local',
          branch: 'main',
          updatedAt: 3000,
          messageCount: 6,
          running: false,
        },
        {
          sessionId: dshNative,
          agent: 'dsh',
          title: `[Synapse ${randomUUID()}] 旧标题`,
          workspaceId: 'ws-b',
          hostId: 'local',
          branch: null,
          updatedAt: 2000,
          messageCount: 2,
          running: true,
        },
        {
          sessionId: agyNative,
          agent: 'antigravity',
          title: '文献整理',
          workspaceId: 'ws-a',
          hostId: 'local',
          updatedAt: 1000,
          messageCount: 4,
          running: false,
        },
      ]
      return {
        sessions: params?.workspaceId ? all.filter((s) => s.workspaceId === params.workspaceId) : all,
        truncated: false,
      }
    }
    throw Error('unexpected host ' + method)
  }
  const cli = async (action, ...args) => {
    if (action === 'show') {
      if (args[0] === codexNative) return { orcaSessionId: codexOrca }
      if (args[0] === dshNative) return { orcaSessionId: dshOrca }
      if (args[0] === agyNative) return { orcaSessionId: agyOrca }
    }
    if (action === 'read') {
      if (args[0] === 'orca_session_id:' + codexOrca)
        return {
          orcaSessionId: codexOrca,
          agent: 'codex',
          entries: [
            { kind: 'message', role: 'user', text: '如何设计对比实验？' },
            { kind: 'message', role: 'assistant', text: '固定变量后分组测试。' },
            { kind: 'message', role: 'user', text: '样本量怎么估？' },
            { kind: 'message', role: 'assistant', text: '按功效分析确定。' },
          ],
        }
      if (args[0] === 'orca_session_id:' + dshOrca)
        return {
          orcaSessionId: dshOrca,
          agent: 'dsh',
          entries: [
            { kind: 'message', role: 'user', text: '[Synapse x]\n\n本次追问\n推导收敛条件' },
            { kind: 'message', role: 'assistant', text: '满足 Lipschitz 连续即可。' },
            { kind: 'message', role: 'user', text: '正在进行中的第二问' },
            { kind: 'message', role: 'assistant', text: '草稿输出' },
          ],
        }
    }
    if (action === 'list')
      return {
        agents: [
          {
            orcaSessionId: codexOrca,
            worktreeId: 'ws-a',
            title: '活跃聊天',
            agent: 'codex',
            state: 'done',
            updatedAt: 4000,
          },
          {
            orcaSessionId: randomUUID(),
            worktreeId: 'ws-other',
            title: '别的工作区',
            agent: 'codex',
            state: 'done',
            updatedAt: 5000,
          },
        ],
        truncated: false,
      }
    throw Error('unexpected cli ' + action)
  }
  const history = new History(db, host, cli)

  // Default scope uses active workspace and filters out non-local workspaces.
  const currentOnly = await history.list()
  assert.equal(currentOnly.scope, 'ws-a')
  assert.deepEqual(
    currentOnly.workspaces.map((w) => w.name),
    ['alpha / main', 'beta'],
  )
  assert.equal(currentOnly.sessions.length, 2)
  assert.equal(currentOnly.sessions[0].untitled, true)
  assert.match(currentOnly.sessions[0].title, /^未命名会话 · /)
  assert.equal(currentOnly.sessions[0].local, true)
  assert.equal(currentOnly.sessions[1].local, true)

  // Empty workspaceId queries all workspaces.
  const allSpaces = await history.list({ workspaceId: '' })
  assert.equal(allSpaces.scope, '')
  assert.equal(allSpaces.sessions.length, 3)
  const dshRow = allSpaces.sessions.find((s) => s.id === dshNative)
  assert.equal(dshRow.untitled, true)
  assert.match(dshRow.title, /^Synapse 追问 · /)

  // Preview resolves native IDs, derives suggested titles, and protects running turns.
  const pCodex = await history.preview({ key: currentOnly.sessions[0].key })
  assert.equal(pCodex.title, '如何设计对比实验？')
  assert.equal(pCodex.turns.length, 2)
  assert.equal(history.full({ token: pCodex.token, index: 1 }).answer, '按功效分析确定。')

  const pDsh = await history.preview({ key: dshRow.key })
  assert.equal(pDsh.title, '推导收敛条件')
  assert.equal(pDsh.turns.length, 1)
  assert.equal(pDsh.skipped, 1)

  // Multi-session commit auto-creates a new map atomically.
  const created = history.commit({
    title: '历史导入合集',
    selections: [
      { token: pCodex.token, start: 0, end: 1 },
      { token: pDsh.token, start: 0, end: 0 },
    ],
  })
  assert.equal(created.added, 3)
  const graph = db.graph(created.mapId)
  assert.equal(graph.map.title, '历史导入合集')
  assert.equal(graph.nodes.length, 3)
  // Two separate root threads in the map.
  assert.equal(graph.nodes.filter((n) => n.parentId === null).length, 2)

  // Tokens are consumed after commit.
  assert.throws(() => history.full({ token: pCodex.token, index: 0 }))

  // Both history row and corresponding live row are now marked imported.
  const afterHistory = await history.list({ workspaceId: '' })
  assert.equal(afterHistory.sessions.find((s) => s.id === codexNative).imported, true)
  assert.equal(afterHistory.sessions.find((s) => s.id === agyNative).imported, false)
  const liveList = await history.list({ live: true })
  assert.equal(liveList.sessions.length, 1)
  assert.equal(liveList.sessions[0].imported, true)

  // Re-importing the exact same session into the same map skips duplicates.
  const pCodex2 = await history.preview({
    key: afterHistory.sessions.find((s) => s.id === codexNative).key,
  })
  const replay = history.commit({
    mapId: created.mapId,
    selections: [{ token: pCodex2.token, start: 0, end: 1 }],
  })
  assert.equal(replay.added, 0)

  // Rejects duplicate session in one batch (history + live pointing to same orcaSessionId).
  const pHistDup = await history.preview({
    key: afterHistory.sessions.find((s) => s.id === codexNative).key,
  })
  const pLiveDup = await history.preview({ key: liveList.sessions[0].key })
  assert.throws(
    () =>
      history.commit({
        mapId: created.mapId,
        selections: [
          { token: pHistDup.token, start: 0, end: 0 },
          { token: pLiveDup.token, start: 0, end: 0 },
        ],
      }),
    /同一会话只能选择一次/,
  )

  // Deleting the map cascades imported_sessions so the badge clears.
  const mapInfo = db.map(created.mapId)
  db.removeMap({ mapId: created.mapId, title: mapInfo.title, rev: mapInfo.rev })
  const afterDelete = await history.list({ workspaceId: 'ws-a' })
  assert.equal(afterDelete.sessions.find((s) => s.id === codexNative).imported, false)

  // clear() empties both catalog and cached preview tokens.
  const pClear = await history.preview({ key: afterDelete.sessions[0].key })
  history.clear()
  assert.equal(history.catalog.size, 0)
  assert.throws(() => history.full({ token: pClear.token, index: 0 }), /预览已过期/)
})

test('history catalog uses LRU order so frequently revisited sessions survive eviction', async (t) => {
  const { db } = makeStore(t)
  let batch = []
  const history = new History(
    db,
    async (method) => {
      if (method === 'workspace.readContext') return { workspaceId: 'ws-1', displayName: '主' }
      if (method === 'workspace.list') return { workspaces: [] }
      if (method === 'agent.listSessions') return { sessions: batch, truncated: false }
    },
    async () => null,
  )
  const makeRow = (n) => ({
    sessionId: `sess-${n}`,
    agent: 'codex',
    title: `会话 ${n}`,
    workspaceId: 'ws-1',
    hostId: 'local',
    updatedAt: n,
  })
  batch = [makeRow(0), makeRow(1)]
  const initial = await history.list()
  const hotKey = initial.sessions.find((s) => s.id === 'sess-0').key
  const coldKey = initial.sessions.find((s) => s.id === 'sess-1').key
  // Fill 1998 entries, then revisit sess-0 so it moves to the MRU end before pushing past 2000.
  batch = Array.from({ length: 1998 }, (_, i) => makeRow(i + 2))
  await history.list()
  batch = [makeRow(0)]
  await history.list()
  batch = [makeRow(2001), makeRow(2002)]
  await history.list()
  assert.equal(history.catalog.size, 2000)
  assert.equal(history.catalog.has(hotKey), true)
  assert.equal(history.catalog.has(coldKey), false)
})

test('history handles null workspace context, local fallback errors, and invalid batch ranges', async (t) => {
  const { db } = makeStore(t)
  const codexId = randomUUID()
  let localCalled = false
  const history = new History(
    db,
    async (method) => {
      if (method === 'workspace.readContext') return null
      if (method === 'workspace.list') return { workspaces: [] }
      if (method === 'agent.listSessions')
        return {
          sessions: [
            {
              sessionId: codexId,
              agent: 'codex',
              title: '旧终端会话',
              workspaceId: null,
              hostId: 'local',
              updatedAt: '2026-12-28T10:00:00Z',
              messageCount: 2,
              running: false,
            },
          ],
          truncated: true,
        }
    },
    async () => {
      throw Error('not in orca')
    },
    async (agent, id) => {
      localCalled = true
      assert.equal(agent, 'codex')
      assert.equal(id, codexId)
      return {
        entries: [
          { kind: 'message', role: 'user', text: '本机日志问题' },
          { kind: 'message', role: 'assistant', text: '本机日志回答' },
        ],
        limited: false,
      }
    },
  )

  await assert.rejects(() => history.list({ live: true }), /请先打开工作区/)
  const listed = await history.list()
  assert.equal(listed.scope, '')
  assert.equal(listed.truncated, true)
  const row = listed.sessions[0]
  await assert.rejects(() => history.preview({ key: row.key }), /Orca 未提供匹配的聊天正文/)
  assert.equal(localCalled, false)

  const localPreview = await history.preview({ key: row.key, local: true })
  assert.equal(localCalled, true)
  assert.equal(localPreview.turns.length, 1)

  // Invalid range and attaching to a new map with parentId both fail without creating a map.
  assert.throws(
    () =>
      history.commit({ title: '测试', selections: [{ token: localPreview.token, start: 1, end: 0 }] }),
    /无效问答范围/,
  )
  assert.throws(
    () =>
      history.commit({
        title: '测试',
        parentId: randomUUID(),
        selections: [{ token: localPreview.token, start: 0, end: 0 }],
      }),
    /新地图不能引用已有父节点/,
  )
  assert.equal(db.list().length, 0)
})

test('readLocal parses codex, claude, and dsh logs while blocking invalid IDs and symlinks', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'synapse-local-logs-'))
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    DSH_HOME: process.env.DSH_HOME,
    APPDATA: process.env.APPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  process.env.HOME = process.env.USERPROFILE = root
  process.env.CODEX_HOME = join(root, 'codex')
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
  process.env.DSH_HOME = join(root, 'dsh')
  process.env.APPDATA = join(root, 'appdata')
  process.env.XDG_CONFIG_HOME = join(root, 'appdata')
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  // Codex rollout log
  const codexId = randomUUID()
  const codexDir = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '29')
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(
    join(codexDir, `rollout-2026-12-29T10-00-00-${codexId}.jsonl`),
    [
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'Text', text: 'Codex 问题' }] },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'AgentMessage',
            phase: 'commentary',
            content: [{ type: 'Text', text: '中间注释应跳过' }],
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'Codex 最终回答' }] },
        },
      }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '中断问题' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted' } }),
    ].join('\n') + '\n',
  )
  const codexTranscript = parseTranscript(await readLocal('codex', codexId))
  assert.equal(codexTranscript.turns.length, 1)
  assert.equal(codexTranscript.skipped, 1)
  assert.equal(codexTranscript.turns[0].answer, 'Codex 最终回答')

  const completed = randomUUID()
  const finalFile = join(codexDir, `rollout-test-${completed}.jsonl`)
  const events = [
    { type: 'user_message', message: '已经完成的问题' },
    { type: 'agent_message', message: '最终回答' },
    { type: 'task_complete' },
  ]
  const saveLog = () =>
    writeFileSync(
      finalFile,
      events.map((payload) => JSON.stringify({ type: 'event_msg', payload })).join('\n') + '\n',
    )
  saveLog()
  assert.equal((await readLocal('codex', completed)).state, 'done')
  events.push({ type: 'user_message', message: '下一问' })
  saveLog()
  assert.notEqual((await readLocal('codex', completed)).state, 'done')

  // Claude log (filters isMeta, isSidechain, isCompactSummary, toolUseResult, API errors)
  const claudeId = randomUUID()
  const claudeDir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'demo-proj')
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(
    join(claudeDir, `${claudeId}.jsonl`),
    [
      JSON.stringify({ type: 'user', isMeta: true, message: { content: 'meta ignored' } }),
      JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        message: { content: 'compact summary ignored' },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: 'Claude 问题' }] },
      }),
      JSON.stringify({ type: 'user', toolUseResult: { ok: true }, message: { content: 'tool' } }),
      JSON.stringify({
        type: 'assistant',
        isApiErrorMessage: true,
        message: { content: [{ type: 'text', text: 'api error' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Claude 回答' }] },
      }),
    ].join('\n') + '\n',
  )
  const claudeTranscript = parseTranscript(await readLocal('claude', claudeId))
  assert.deepEqual(
    claudeTranscript.turns.map((x) => [x.question, x.answer]),
    [['Claude 问题', 'Claude 回答']],
  )

  // Multi-account Orca Codex log discovery, truncated trailing JSONL tolerance, and corrupt-file rejection
  const otherAcctId = randomUUID()
  const otherAcctDir = join(
    process.env.APPDATA,
    'orca',
    'codex-accounts',
    'acct-2',
    'home',
    'sessions',
    '2026',
    '12',
    '28',
  )
  mkdirSync(otherAcctDir, { recursive: true })
  writeFileSync(
    join(otherAcctDir, `rollout-2026-12-28T09-00-00-${otherAcctId}.jsonl`),
    [
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '另一账号问题' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: '另一账号回答' },
      }),
      '{"type":"event_msg","payload":{"type":"token_count"',
    ].join('\n'),
  )
  const otherRaw = await readLocal('codex', otherAcctId)
  assert.equal(otherRaw.limited, true)
  const otherTranscript = parseTranscript(otherRaw)
  assert.deepEqual(
    otherTranscript.turns.map((x) => [x.question, x.answer]),
    [['另一账号问题', '另一账号回答']],
  )

  const corruptId = randomUUID()
  writeFileSync(join(claudeDir, `${corruptId}.jsonl`), 'not json at all\n{broken')
  await assert.rejects(() => readLocal('claude', corruptId), /未找到可安全读取的本机日志/)

  // Bounded 800-entry rolling window keeps exact newest entries in chronological order
  const longId = randomUUID()
  const longLines = []
  for (let i = 1; i <= 450; i++) {
    longLines.push(JSON.stringify({ type: 'user', message: { content: `问题 ${i}` } }))
    longLines.push(JSON.stringify({ type: 'assistant', message: { content: `回答 ${i}` } }))
  }
  writeFileSync(join(claudeDir, `${longId}.jsonl`), longLines.join('\n') + '\n')
  const longRaw = await readLocal('claude', longId)
  assert.equal(longRaw.limited, true)
  assert.equal(longRaw.entries.length, 800)
  assert.equal(longRaw.entries[0].text, '问题 51')
  assert.equal(longRaw.entries.at(-1).text, '回答 450')

  // DSH log (<DSH_HOME>/sessions/<workspace>/<sessionId>/session.jsonl.zstd)
  const dshId = randomUUID()
  const dshDir = join(process.env.DSH_HOME, 'sessions', 'ws-demo', dshId)
  mkdirSync(dshDir, { recursive: true })
  const dshLines =
    [
      JSON.stringify({
        seq: 1,
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'Current runtime context. ignored' }] },
      }),
      JSON.stringify({
        seq: 2,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'DSH 问题' }] },
      }),
      JSON.stringify({
        seq: 3,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'DSH 回答' }] } },
      }),
      JSON.stringify({
        seq: 4,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '取消的问题' }] },
      }),
      JSON.stringify({
        seq: 5,
        type: 'turn/end',
        data: { reason: { kind: 'cancelled' } },
      }),
    ].join('\n') + '\n'
  writeFileSync(join(dshDir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(dshLines, 'utf8')))
  const dshTranscript = parseTranscript(await readLocal('dsh', dshId))
  assert.equal(dshTranscript.skipped, 1)
  assert.deepEqual(
    dshTranscript.turns.map((x) => [x.question, x.answer]),
    [['DSH 问题', 'DSH 回答']],
  )

  // Validation and symlink protection
  assert.equal(supportsLocal('antigravity', codexId), true)
  assert.equal(supportsLocal('codex', '../escape'), false)
  await assert.rejects(() => readLocal('codex', '../escape'), /无效日志编号/)
  await assert.rejects(() => readLocal('codex', randomUUID()), /未找到可安全读取的本机日志/)

  const secret = join(root, 'secret.jsonl')
  writeFileSync(secret, JSON.stringify({ type: 'user', message: { content: 'secret' } }) + '\n')
  const symId = randomUUID()
  try {
    symlinkSync(secret, join(claudeDir, `${symId}.jsonl`))
    await assert.rejects(() => readLocal('claude', symId), /未找到可安全读取的本机日志/)
  } catch (err) {
    // Windows without Developer Mode / admin privilege may reject symlink creation (EPERM).
    if (err.code !== 'EPERM') throw err
  }
})
