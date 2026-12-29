import { MCP_TOOLS } from '../plugin/src/mcp-meta.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Store } from '../plugin/src/store.mjs'
import { parseTranscript } from '../plugin/src/import.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-test-'))
  const db = new Store(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { force: true, recursive: true, maxRetries: 3 })
  })
  return { dir, db }
}
test('import is atomic and replay skips identical turns', (t) => {
  const { db } = fixture(t)
  const { id } = db.create('中文')
  const a = { question: '问', answer: '答', agent: 'Claude' }
  assert.throws(() => db.importTurns(id, 'chat', [a, { ...a, question: ' ' }]))
  assert.equal(db.graph(id).nodes.length, 0)
  const last = db.importTurns(id, 'chat', [a, a])
  assert.equal(last.added, 2)
  assert.equal(db.importTurns(id, 'chat', [a, a]).added, 0)
  assert.equal(db.node(last.id).imported, 1)
  assert.equal(db.context(last.id).turns.length, 2)
  db.move(last.id, 0, -20)
  assert.equal(db.graph(id).nodes[1].y, -20)
  db.reset(id)
  assert.equal(db.graph(id).nodes[1].x, null)
  assert.throws(() => db.removeMap({ mapId: id, title: '中文', rev: 0 }))
  assert.throws(() => db.removeMap({ mapId: id, title: 'wrong', rev: 2 }))
  db.removeMap({ mapId: id, title: '中文', rev: 2 })
  assert.equal(db.list().length, 0)
})
test('layout changes sync across connections without changing content versions or map order', (t) => {
  const { db, dir } = fixture(t)
  const mapId = db.create('位置同步').id
  const { id } = db.append({ mapId, question: '根' })
  const otherId = db.create('另一张图').id
  const reader = new Store(dir)
  try {
    const before = reader.map(mapId)
    const check = (layoutRev, x, y) => {
      const [other, map] = reader.list()
      assert.equal(other.id, otherId)
      assert.equal(other.layoutRev, 0)
      assert.equal(map.id, mapId)
      assert.equal(map.layoutRev, layoutRev)
      assert.equal(map.rev, before.rev)
      assert.equal(map.updated, before.updated)
      const graph = reader.graph(mapId)
      assert.equal(graph.map.layoutRev, layoutRev)
      assert.deepEqual([graph.nodes[0].x, graph.nodes[0].y], [x, y])
    }
    check(0, null, null)
    db.move(id, 0, -25)
    check(1, 0, -25)
    db.move(id, 0, -25)
    check(1, 0, -25)
    db.move(id, 22.5, -25)
    check(2, 22.5, -25)
    db.reset(mapId)
    db.reset(mapId)
    check(3, null, null)
    db.move(id, 12, 13)
    db.removeMap({ mapId, title: before.title, rev: before.rev })
    assert.equal(reader.db.prepare('SELECT count(*) AS n FROM layout_revisions').get().n, 0)
  } finally {
    reader.close()
  }
})
test('node update clears origin on change and removeNode supports reparenting, cascade, and agent_runs cleanup', (t) => {
  const { db } = fixture(t)
  const { id: mapId } = db.create('编辑与删除')
  const a = db.importTurns(mapId, 'sess-1', [{ question: '根问题', answer: '根回答', agent: 'codex' }])
  const b = db.append({ mapId, parentId: a.id, question: '节点B', answer: '答B', agent: 'codex' })
  const c = db.append({ mapId, parentId: b.id, question: '节点C', answer: '答C', agent: 'dsh' })
  const d = db.append({ mapId, parentId: c.id, question: '节点D', answer: '答D', agent: 'dsh' })
  db.move(b.id, 10, 20)
  db.move(c.id, 30, 40)

  // No-op edit preserves rev and origin.
  const revBefore = db.map(mapId).rev
  db.update({ id: a.id, question: '根问题', answer: '根回答' })
  assert.equal(db.map(mapId).rev, revBefore)
  assert.equal(db.node(a.id).imported, 1)

  // Real edit updates text, bumps rev, clears origin so re-import does not throw conflict.
  const edited = db.update({ id: a.id, question: '根问题（修订）', answer: '新答案' })
  assert.equal(edited.question, '根问题（修订）')
  assert.equal(edited.imported, 0)
  assert.equal(db.map(mapId).rev, revBefore + 1)
  assert.throws(() => db.update({ id: a.id, question: '   ', answer: '' }))

  // Reparent delete removes only B and moves C directly under A.
  const reparented = db.removeNode({ id: b.id, cascade: false, expectedRev: db.map(mapId).rev })
  assert.deepEqual(reparented, { removed: 1, mapId, fallbackId: a.id })
  assert.equal(db.node(c.id).parentId, a.id)
  assert.equal(db.graph(mapId).nodes.length, 3)

  // Cascade delete removes C + D and cleans up agent_runs referencing them.
  db.db.exec(`CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY, mapId TEXT NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
    parentId TEXT NOT NULL, agent TEXT NOT NULL, question TEXT NOT NULL,
    state TEXT NOT NULL, created INTEGER NOT NULL, sessionId TEXT, requestId TEXT,
    nodeId TEXT, note TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0
  )`)
  db.db
    .prepare(
      "INSERT INTO agent_runs(id,mapId,parentId,agent,question,state,created,nodeId) VALUES('r1',?,?,?,?,?,?,NULL)",
    )
    .run(mapId, c.id, 'codex', '追问C', 'waiting', Date.now())
  db.db
    .prepare(
      "INSERT INTO agent_runs(id,mapId,parentId,agent,question,state,created,nodeId) VALUES('r2',?,?,?,?,?,?,?)",
    )
    .run(mapId, a.id, 'dsh', '已完成', 'done', Date.now(), d.id)

  const cascaded = db.removeNode({ id: c.id, cascade: true, expectedRev: db.map(mapId).rev })
  assert.deepEqual(cascaded, { removed: 2, mapId, fallbackId: a.id })
  assert.deepEqual(
    db.graph(mapId).nodes.map((n) => n.id),
    [a.id],
  )
  assert.equal(db.db.prepare("SELECT state FROM agent_runs WHERE id='r1'").get().state, 'failed')
  assert.equal(db.db.prepare("SELECT nodeId FROM agent_runs WHERE id='r2'").get().nodeId, null)
})
test('two connections reject stale edits and deletes, including a newly appended descendant', (t) => {
  const { db, dir } = fixture(t)
  const other = new Store(dir)
  try {
    const mapId = db.create('共享').id
    const { id } = db.append({ mapId, question: '原问题', answer: '原回答' })
    const first = db.node(id)
    const child = other.append({ mapId, parentId: id, question: '子节点' })
    const edited = db.edit({ id, expectedVersion: first.version, question: '修订问题' })
    assert.equal(edited.answer, '原回答')
    assert.throws(() => db.edit({ id, answer: '旧客户端' }), /缺少节点版本/)
    other.setTags({ id, add: ['已确认'] })
    assert.throws(() => db.edit({ id, expectedVersion: edited.version, tags: [] }), /节点已被/)
    assert.deepEqual(db.node(id).tags, ['已确认'])
    const expectedRev = db.graph(mapId).map.rev
    other.append({ mapId, parentId: child.id, question: '确认框出现后新增' })
    for (const cascade of [true, false]) {
      assert.throws(() => db.removeNode({ id, cascade, expectedRev }), /地图已更新/)
    }
    assert.throws(() => db.removeNode({ id, cascade: true }), /地图已更新/)
    const current = db.graph(mapId)
    assert.equal(current.nodes.length, 3)
    assert.equal(db.removeNode({ id, cascade: true, expectedRev: current.map.rev }).removed, 3)
  } finally {
    other.close()
  }
})
test('request IDs survive editing, moving, restarting and deleting the original node', (t) => {
  const { db, dir } = fixture(t)
  const mapId = db.create('请求记录').id
  const parentId = db.append({ mapId, question: 'parent' }).id
  const request = {
    mapId,
    parentId,
    question: ' Q ',
    answer: 'A',
    tags: ['review needed'],
    requestId: 'retry',
  }
  const { id } = db.append(request)
  db.update({ id, answer: 'revised', tags: ['changed'] })
  db.removeNode({ id: parentId, expectedRev: db.map(mapId).rev })
  const other = new Store(dir)
  try {
    const rev = other.map(mapId).rev
    assert.deepEqual(other.append(request), { mapId, parentId: null, id, duplicate: true })
    assert.throws(() => other.append({ ...request, tags: ['new'] }), /同一请求编号/)
    assert.throws(() => other.append({ ...request, answer: 'revised' }), /同一请求编号/)
    assert.equal(other.node(id).answer, 'revised')
    assert.deepEqual(other.node(id).tags, ['changed'])
    assert.equal(other.map(mapId).rev, rev)
    assert.equal(other.graph(mapId).nodes.length, 1)
    other.removeNode({ id, expectedRev: rev })
    assert.throws(() => db.append(request), /节点已删除/)
    assert.equal(db.graph(mapId).nodes.length, 0)
    db.removeMap({ mapId, title: '请求记录', rev: db.map(mapId).rev })
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM mcp_requests').get().n, 0)
  } finally {
    other.close()
  }
})
test('opening a legacy map preserves existing request keys before the first edit', (t) => {
  const { db, dir } = fixture(t)
  const mapId = db.create('旧地图').id
  const requests = ['a', 'b'].map((requestId) => ({
    mapId,
    requestId,
    question: 'question',
    tags: ['t'],
  }))
  const ids = requests.map((req) => db.append(req).id)
  db.db.exec('DROP TABLE mcp_requests')
  const upgraded = new Store(dir)
  try {
    for (const [i, id] of ids.entries()) {
      upgraded.update({ id, question: 'edited' })
      assert.equal(upgraded.append(requests[i]).id, id)
    }
    assert.equal(upgraded.graph(mapId).nodes.length, 2)
  } finally {
    upgraded.close()
  }
})
test('outline counts every tag as data, including inherited object property names', (t) => {
  const { db } = fixture(t)
  const mapId = db.create('标签').id
  const tags = ['__proto__', 'constructor', 'toString', 'one,two', 'review needed']
  for (const question of ['one', 'two']) db.append({ mapId, question, tags })
  const summary = JSON.parse(JSON.stringify(db.outline(mapId).tagSummary))
  for (const tag of tags) assert.equal(summary[tag], 2)
})
test('ignore orphan progress, tools, partial, and shortened content', () => {
  const u = (text) => ({ kind: 'message', role: 'user', text })
  const a = (text) => ({ ...u(text), role: 'assistant' })
  const result = parseTranscript({
    state: 'working',
    limited: true,
    entries: [
      a('orphan'),
      u('1'),
      a('progress'),
      { kind: 'tool' },
      a('final'),
      u('2'),
      { ...a('short'), shortened: true },
      u('3'),
      a('pending'),
    ],
  })
  assert.deepEqual(result, {
    turns: [{ question: '1', answer: 'final', shortened: false }],
    skipped: 2,
    limited: true,
  })
})
test('two real stdio clients and panel store share branch data, paging, retry and isolation', async (t) => {
  const { db, dir } = fixture(t)
  const clients = []
  async function connect() {
    const c = new Client({ name: 'smoke', version: '1' })
    clients.push(c)
    await c.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../server.mjs', import.meta.url))],
        env: { SYNAPSE_HOME: dir },
      }),
    )
    return async (name, args = {}, error = false) => {
      const reply = await c.callTool({ name, arguments: args })
      assert.equal(!!reply.isError, error, reply.content[0].text)
      return reply.structuredContent
    }
  }
  try {
    const a = await connect(),
      b = await connect()
    const { tools } = await clients[0].listTools()
    assert.equal(tools.length, 11)
    assert.equal(clients[0].getServerCapabilities().resources, undefined)
    assert.ok(tools.every((tool) => !tool._meta?.ui))
    assert.deepEqual(tools.map((t) => t.name).sort(), MCP_TOOLS.map((t) => t.name).sort())
    const { id: mapId } = await a('create_map', { title: '分支实验' })
    assert.equal((await b('list_maps')).maps[0].id, mapId)
    const root = { mapId, question: 'start', agent: 'Codex', answer: 'abc', requestId: 'retry' }
    const { id: parentId } = await a('add_turn', root)
    assert.equal((await b('add_turn', root)).duplicate, true)
    await a('add_turn', { ...root, answer: 'changed' }, true)
    await b('update_turn', { nodeId: parentId, answer: 'edited' })
    assert.equal((await a('add_turn', root)).id, parentId)
    assert.equal((await b('get_turn', { nodeId: parentId })).answer, 'edited')
    const [x, y] = await Promise.all([
      a('create_branch', { mapId, parentId, question: '甲', tags: ['待验证'] }),
      b('create_branch', { mapId, parentId, question: '乙' }),
    ])
    assert.equal(db.graph(mapId).nodes.length, 3)
    assert.equal((await b('get_turn', { nodeId: parentId })).imported, 0)
    assert.equal((await a('get_map', { mapId, offset: 2 })).nodes.length, 1)
    assert.equal((await b('get_branch_context', { nodeId: x.id, limit: 1 })).olderNodeId, parentId)
    assert.deepEqual(
      (await b('get_branch_context', { nodeId: x.id })).turns.map((n) => n.id),
      [parentId, x.id],
    )
    // Exercise tag_turn, update_turn, search by tag, and get_map_outline
    const tagged = await a('tag_turn', { nodeId: y.id, add: ['已采纳', '核心方案'] })
    assert.deepEqual(tagged.tags, ['已采纳', '核心方案'])
    const { version } = await a('get_turn', { nodeId: x.id })
    assert.match(version, /^[a-f0-9]{64}$/)
    const updated = await b('update_turn', {
      nodeId: x.id,
      expectedVersion: version,
      answer: '补充验证结论',
      tags: ['否决'],
    })
    assert.equal(updated.answer, '补充验证结论')
    assert.deepEqual(updated.tags, ['否决'])
    await a('update_turn', { nodeId: x.id, expectedVersion: version, answer: '过期修改' }, true)
    assert.equal(db.node(x.id).answer, updated.answer)
    const outline = await a('get_map_outline', { mapId })
    assert.equal(outline.nodeCount, 3)
    assert.equal(outline.leafCount, 2)
    assert.deepEqual(outline.rootIds, [parentId])
    assert.deepEqual(outline.tagSummary, { 否决: 1, 已采纳: 1, 核心方案: 1 })
    assert.equal(outline.branches.length, 2)
    assert.equal((await a('search_turns', { mapId, query: '已采纳' })).matches[0].id, y.id)
    assert.equal((await a('search_turns', { mapId, query: '乙' })).matches[0].id, y.id)
    await a('tag_turn', { nodeId: y.id, tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }, true)
    await a('update_turn', { nodeId: y.id }, true)
    await a('create_branch', { mapId: db.create('other').id, parentId, question: 'bad' }, true)
    await b('add_turn', { mapId, question: ' ' }, true)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
  }
})
