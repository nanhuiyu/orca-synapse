import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { parseTranscript } from './import.mjs'
import activate, { deactivate } from './worker.mjs'

test('preview skips unfinished replies and tools', () => {
  const entries = [
    { kind: 'message', role: 'user', text: '问题' },
    { kind: 'tool', text: 'ignored' },
    { kind: 'message', role: 'assistant', text: '答复' },
    { kind: 'message', role: 'user', text: '下一步' },
  ]
  const result = parseTranscript({ entries, state: 'working' })
  assert.equal(result.skipped, 1)
  assert.equal(result.turns[0].answer, '答复')
})

test('activate wires map and history RPC handlers and deactivate cleans up', async () => {
  const prevHome = process.env.SYNAPSE_HOME
  const dir = mkdtempSync(join(tmpdir(), 'synapse-worker-test-'))
  process.env.SYNAPSE_HOME = dir
  const handlers = new Map<string, (input?: unknown) => Promise<unknown>>()
  const fakeOrca = {
    panels: {
      handle(name: string, fn: (input?: unknown) => Promise<unknown>) {
        handlers.set(name, fn)
        return { dispose() {} }
      },
    },
    host: {
      async call(method: string) {
        if (method === 'workspace.readContext') return { workspaceId: 'ws-1', displayName: '测试工作区' }
        if (method === 'workspace.list')
          return { workspaces: [{ id: 'ws-1', name: '测试工作区', hostId: 'local' }] }
        if (method === 'agent.listSessions')
          return {
            sessions: [
              {
                sessionId: '11111111-1111-4111-8111-111111111111',
                agent: 'codex',
                title: '会话标题',
                workspaceId: 'ws-1',
                hostId: 'local',
                branch: 'main',
                updatedAt: 1000,
                messageCount: 2,
                running: false,
              },
            ],
            truncated: false,
          }
        throw Error('unexpected host call ' + method)
      },
    },
  }
  try {
    activate(fakeOrca as never)
    for (const method of [
      'agent.choices',
      'agent.prepare',
      'agent.start',
      'agent.jobs',
      'agent.dismiss',
      'map.list',
      'map.create',
      'map.remove',
      'map.read',
      'map.outline',
      'map.turn',
      'map.add',
      'map.edit',
      'map.tag',
      'map.removeNode',
      'map.move',
      'map.reset',
      'map.search',
      'mcp.info',
      'history.list',
      'orca.sessions',
      'orca.preview',
      'orca.full',
      'orca.import',
      'orca.release',
    ]) {
      assert.ok(handlers.has(method), 'missing handler ' + method)
    }
    const created = (await handlers.get('map.create')!({ title: '测试图' })) as {
      id: string
      title: string
      rev: number
    }
    const added = (await handlers.get('map.add')!({
      mapId: created.id,
      question: '问题一',
      answer: '回答一',
    })) as { id: string }
    const turn = (await handlers.get('map.turn')!({ id: added.id })) as {
      version: string
      question: string
      answer: string
    }
    assert.equal(turn.question, '问题一')
    assert.equal(turn.answer, '回答一')
    const edited = (await handlers.get('map.edit')!({
      id: added.id,
      expectedVersion: turn.version,
      question: '问题一（改）',
      answer: '**Markdown** 回答',
    })) as { question: string; answer: string }
    assert.equal(edited.question, '问题一（改）')
    assert.equal(edited.answer, '**Markdown** 回答')
    const tagged = (await handlers.get('map.tag')!({ id: added.id, add: ['已采纳'] })) as {
      tags: string[]
    }
    assert.deepEqual(tagged.tags, ['已采纳'])
    const outline = (await handlers.get('map.outline')!({ mapId: created.id })) as {
      nodeCount: number
      leafCount: number
    }
    assert.equal(outline.nodeCount, 1)
    assert.equal(outline.leafCount, 1)
    const mcpInfo = (await handlers.get('mcp.info')!({})) as {
      dbPath: string
      tools: unknown[]
      configJson: string
    }
    assert.ok(mcpInfo.dbPath.endsWith('maps.sqlite'))
    assert.equal(mcpInfo.tools.length, 11)
    assert.ok(JSON.parse(mcpInfo.configJson).mcpServers.synapse.args[0].endsWith('server.mjs'))
    assert.equal(JSON.parse(mcpInfo.configJson).mcpServers.synapse.env.SYNAPSE_HOME, dir)
    const snapshot = (await handlers.get('map.read')!({ mapId: created.id })) as { map: { rev: number } }
    const removed = (await handlers.get('map.removeNode')!({
      id: added.id,
      cascade: false,
      expectedRev: snapshot.map.rev,
    })) as {
      removed: number
    }
    assert.equal(removed.removed, 1)
    const listed = (await handlers.get('history.list')!({})) as { sessions: { id: string }[] }
    assert.equal(listed.sessions.length, 1)
    assert.equal(await handlers.get('orca.release')!({}), true)
    const graph = (await handlers.get('map.read')!({ mapId: created.id })) as {
      map: { title: string; rev: number }
    }
    await handlers.get('map.remove')!({
      mapId: created.id,
      title: graph.map.title,
      rev: graph.map.rev,
    })
    assert.deepEqual(await handlers.get('map.list')!({}), [])
  } finally {
    deactivate()
    if (prevHome === undefined) delete process.env.SYNAPSE_HOME
    else process.env.SYNAPSE_HOME = prevHome
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})
