import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../plugin/src/store.mjs'
import { fakeHost } from './agent-fixture.mjs'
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
