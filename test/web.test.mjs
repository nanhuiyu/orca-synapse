import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startWebServer } from '../web.mjs'
import { LocalHistory } from '../plugin/src/local-catalog.mjs'
import { History } from '../plugin/src/history.mjs'
import { Store } from '../plugin/src/store.mjs'
import { readLocal } from '../plugin/src/local-history.mjs'
import { SessionLogReader } from '../plugin/src/dsh-log.mjs'

function makeEnvFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'synapse-web-'))
  const dataDir = join(root, 'db')
  const prev = {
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

  const codexId = randomUUID()
  const codexDir = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '29')
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(
    join(codexDir, `rollout-2026-12-29T10-00-00-${codexId}.jsonl`),
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: codexId, cwd: '/work/climate-lab', git: { branch: 'main' } },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'Text', text: '如何优化采样网格？' }] },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'AgentMessage', content: [{ type: 'Text', text: '按地形梯度分层加密网格。' }] },
        },
      }),
    ].join('\n') + '\n',
  )

  const claudeId = randomUUID()
  const claudeDir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'alpha-proj')
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(
    join(claudeDir, `${claudeId}.jsonl`),
    [
      JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        cwd: '/work/alpha-proj',
        message: { content: 'ignored summary' },
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/work/alpha-proj',
        gitBranch: 'feat/eval',
        message: { content: 'Claude 如何验证误差？' },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: '采用留一交叉验证对比 RMSE。' }] },
      }),
    ].join('\n') + '\n',
  )

  const dshId = randomUUID()
  const dshDir = join(process.env.DSH_HOME, 'sessions', '--work-dsh-lab--', dshId)
  mkdirSync(dshDir, { recursive: true })
  const dshLines =
    [
      JSON.stringify({
        seq: 1,
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'DSH 理论推导前提是什么？' }],
        },
      }),
      JSON.stringify({
        seq: 2,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '需满足局部平稳性与有界方差。' }] } },
      }),
    ].join('\n') + '\n'
  writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(dshLines, 'utf8')))

  const cleanup = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  return { root, dataDir, codexId, claudeId, dshId, cleanup }
}

function rawHttp(port, { method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () =>
        resolveReq({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
    })
    req.on('error', rejectReq)
    if (body) req.write(body)
    req.end()
  })
}

test('web server enforces host, origin, token, static allowlist, and shares SQLite with MCP + local history', async (t) => {
  const { dataDir, codexId, claudeId, dshId, cleanup } = makeEnvFixture(t)
  const web = await startWebServer({ port: 0, dataDir })
  t.after(async () => {
    await web.close()
    cleanup()
  })

  // 1. HTML serves injected token and security headers; non-allowlisted paths return 404.
  const indexRes = await fetch(web.url + '/')
  assert.equal(indexRes.status, 200)
  assert.equal(indexRes.headers.get('x-frame-options'), 'DENY')
  assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff')
  const html = await indexRes.text()
  const tokenMatch = html.match(/<meta name="synapse-token" content="([a-f0-9]{64})" \/>/)
  assert.ok(tokenMatch)
  const token = tokenMatch[1]
  assert.equal(token, web.token)

  assert.equal((await fetch(web.url + '/server.mjs')).status, 404)
  assert.equal((await fetch(web.url + '/../package.json')).status, 404)

  // 2. Host, Origin, and CSRF token defenses reject untrusted requests.
  const badHost = await rawHttp(web.port, {
    method: 'GET',
    path: '/',
    headers: { Host: `evil.example:${web.port}` },
  })
  assert.equal(badHost.status, 403)

  const noToken = await fetch(web.url + '/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'map.list' }),
  })
  assert.equal(noToken.status, 403)

  const badOrigin = await rawHttp(web.port, {
    method: 'POST',
    path: '/api/rpc',
    headers: {
      Host: `127.0.0.1:${web.port}`,
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
      'X-Synapse-Token': token,
    },
    body: JSON.stringify({ method: 'map.list' }),
  })
  assert.equal(badOrigin.status, 403)

  const rpc = async (method, input = {}) => {
    const res = await fetch(web.url + '/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Synapse-Token': token },
      body: JSON.stringify({ method, input }),
    })
    const payload = await res.json()
    assert.equal(res.status, 200, JSON.stringify(payload))
    assert.equal(payload.ok, true)
    return payload.result
  }

  for (const input of [null, [], 1, 'bad', false]) {
    const res = await fetch(web.url + '/api/rpc', {
      method: 'POST',
      headers: { 'X-Synapse-Token': token },
      body: JSON.stringify({ method: 'map.list', input }),
    })
    assert.equal(res.status, 400)
    assert.match((await res.json()).error, /input/)
  }
  const unknown = await fetch(web.url + '/api/rpc', {
    method: 'POST',
    headers: { 'X-Synapse-Token': token },
    body: JSON.stringify({ method: 'constructor' }),
  })
  assert.equal(unknown.status, 404)

  // 3. Local session catalog discovers Codex, Claude Code, and DSH without Orca.
  const catalog = await rpc('history.list', {})
  assert.equal(catalog.mode, 'local')
  const foundIds = new Set(catalog.sessions.map((s) => s.id))
  assert.ok(foundIds.has(codexId), 'codex session discovered')
  assert.ok(foundIds.has(claudeId), 'claude session discovered')
  assert.ok(foundIds.has(dshId), 'dsh session discovered')
  assert.equal(catalog.sessions.find((s) => s.id === codexId).branch, 'main')
  assert.equal(catalog.sessions.find((s) => s.id === claudeId).branch, 'feat/eval')

  const pCodex = await rpc('orca.preview', { key: catalog.sessions.find((s) => s.id === codexId).key })
  const pDsh = await rpc('orca.preview', { key: catalog.sessions.find((s) => s.id === dshId).key })
  assert.equal(pCodex.local, true)
  assert.equal(pCodex.turns[0].answer, '按地形梯度分层加密网格。')
  assert.equal(pDsh.turns[0].answer, '需满足局部平稳性与有界方差。')

  const imported = await rpc('orca.import', {
    title: '免 Orca 本地导入测试',
    selections: [
      { token: pCodex.token, start: 0, end: 0 },
      { token: pDsh.token, start: 0, end: 0 },
    ],
  })
  assert.equal(imported.added, 2)

  // 4. Real MCP stdio client reads and tags the exact map created by Web workbench.
  const client = new Client({ name: 'web-mcp-interop', version: '1' })
  const info = await rpc('mcp.info')
  const config = JSON.parse(info.configJson).mcpServers.synapse
  assert.deepEqual(config.env, { SYNAPSE_HOME: dataDir })
  await client.connect(new StdioClientTransport(config))
  try {
    const outlineRes = await client.callTool({
      name: 'get_map_outline',
      arguments: { mapId: imported.mapId },
    })
    assert.ok(!outlineRes.isError)
    assert.equal(outlineRes.structuredContent.nodeCount, 2)
    const leafId = outlineRes.structuredContent.branches[0].leafId
    await client.callTool({ name: 'tag_turn', arguments: { nodeId: leafId, add: ['已采纳'] } })
    const webNode = await rpc('map.turn', { id: leafId })
    assert.deepEqual(webNode.tags, ['已采纳'])
  } finally {
    await client.close()
  }

  // 5. Standalone mcp.info and agent.jobs work cleanly.
  assert.deepEqual(await rpc('agent.jobs', { mapId: imported.mapId }), [])
  assert.equal(info.mode, 'web')
  assert.equal(info.tools.length, 11)
})

test('local and Orca histories deduplicate in both orders without merging other branches', async (t) => {
  const { dataDir, codexId, cleanup } = makeEnvFixture(t)
  const db = new Store(dataDir)
  t.after(() => {
    db.close()
    cleanup()
  })
  const local = new LocalHistory(db)
  const address = randomUUID()
  const orca = new History(
    db,
    async (method) => {
      if (method === 'workspace.readContext') return { workspaceId: 'w' }
      if (method === 'workspace.list') return { workspaces: [] }
      return { sessions: [{ sessionId: codexId, agent: 'codex', hostId: 'local', workspaceId: 'w' }] }
    },
    async (method) => {
      if (method === 'show') return { orcaSessionId: address }
      if (method === 'list')
        return { agents: [{ orcaSessionId: address, agent: 'codex', worktreeId: 'w' }] }
      return { ...(await readLocal('codex', codexId)), agent: 'codex', orcaSessionId: address }
    },
  )
  const commit = async (history, mapId, live = false, parentId = null) => {
    const row = (await history.list({ live })).sessions.find((s) => s.id === (live ? address : codexId))
    const { token } = await history.preview({ key: row.key })
    return history.commit({ mapId, parentId, token, start: 0, end: 0 })
  }
  for (const [first, second] of [
    [local, orca],
    [orca, local],
  ]) {
    const mapId = db.create('共享历史').id
    const one = await commit(first, mapId)
    const two = await commit(second, mapId)
    assert.equal(two.added, 0)
    assert.equal(two.id, one.id)
    assert.equal((await commit(orca, mapId, true)).added, 0)
    assert.equal((await commit(local, mapId, false, one.id)).added, 1)
    assert.equal((await commit(orca, mapId, false, one.id)).added, 0)
    assert.equal(db.graph(mapId).nodes.length, 2)
  }
  const legacy = db.create('旧版地址').id
  await commit(orca, legacy, true)
  assert.equal((await commit(orca, legacy)).added, 0)
  assert.equal((await commit(local, legacy)).added, 0)
})

test('workspace discovery and filtering precede the 200-session limit', async (t) => {
  const { codexId, cleanup } = makeEnvFixture(t)
  t.after(cleanup)
  const dir = join(process.env.CODEX_HOME, 'sessions')
  const future = new Date(Date.now() + 60000)
  for (let i = 0; i < 201; i++) {
    const file = join(dir, 'rollout-bulk-' + randomUUID() + '.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/recent' } }))
    utimesSync(file, future, future)
  }
  const history = new LocalHistory({ importedSources: () => new Set() })
  const [all, old, recent] = await Promise.all([
    history.list(),
    history.list({ workspaceId: '/work/climate-lab' }),
    history.list({ workspaceId: '/work/recent' }),
  ])
  assert.equal(all.sessions.length, 200)
  assert.ok(all.truncated && all.workspaces.some((w) => w.id === '/work/climate-lab'))
  assert.deepEqual(
    old.sessions.map((s) => s.id),
    [codexId],
  )
  assert.equal(old.truncated, false)
  assert.equal(recent.sessions.length, 200)
  assert.equal(recent.truncated, true)
  assert.equal((await history.preview({ key: old.sessions[0].key })).turns.length, 1)
})

test('catalog previews honor the selected file across accounts, workspaces and rescans', async (t) => {
  const { root, cleanup, codexId, claudeId, dshId } = makeEnvFixture(t)
  t.after(cleanup)
  const history = new LocalHistory({ importedSources: () => new Set() })
  const original = await history.list()
  const rows = (catalog, id) => catalog.sessions.find((s) => s.id === id)
  const write = (dir, name, events, compressed = false) => {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    const bytes = Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n')
    writeFileSync(file, compressed ? zstdCompressSync(bytes) : bytes)
    const future = new Date(Date.now() + 60000)
    utimesSync(file, future, future)
    return file
  }
  const codex = write(join(root, '.codex', 'sessions'), 'rollout-new-' + codexId + '.jsonl', [
    { type: 'session_meta', payload: { cwd: '/work/climate-lab' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '新问题' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: '新回答' } },
  ])
  const claude = write(join(root, '.claude', 'projects', 'other'), claudeId + '.jsonl', [
    { type: 'user', message: { content: '新问题' } },
    { type: 'assistant', message: { content: '新回答' } },
  ])
  const dsh = write(
    join(process.env.DSH_HOME, 'sessions', 'zzz', dshId),
    'session.jsonl.zstd',
    [
      { seq: 1, type: 'user/message', data: { content: '新问题' } },
      { seq: 2, type: 'assistant/message', data: { message: { content: '新回答' } } },
    ],
    true,
  )
  const catalog = await history.list()
  for (const [id, file] of [
    [codexId, codex],
    [claudeId, claude],
    [dshId, dsh],
  ]) {
    const { key, title, agent } = rows(catalog, id)
    assert.equal(title, '新问题')
    assert.notEqual(key, rows(original, id).key)
    assert.ok(!JSON.stringify(catalog).includes(JSON.stringify(file).slice(1, -1)))
    const preview = await history.preview({ key })
    assert.deepEqual(preview.turns, [{ question: '新问题', answer: '新回答' }])
    const prior = await history.preview({ key: rows(original, id).key })
    assert.notEqual(prior.turns[0].question, '新问题')
    await assert.rejects(readLocal(agent, id), /未找到可安全读取/)
    writeFileSync(file, 'changed')
    await assert.rejects(history.preview({ key }), /刷新列表/)
    rmSync(file)
    await assert.rejects(history.preview({ key }), /刷新列表/)
  }
})

test('concurrent catalog filters share bounded scans, reuse DSH readers and invalidate changed logs', async (t) => {
  const { cleanup, dshId } = makeEnvFixture(t)
  t.after(cleanup)
  const history = new LocalHistory({ importedSources: () => new Set() })
  const ids = Array.from({ length: 36 }, () => randomUUID())
  const writeSession = (id, title) => {
    const dir = join(process.env.DSH_HOME, 'sessions', 'bulk', id)
    mkdirSync(dir, { recursive: true })
    const line = JSON.stringify({ seq: 1, type: 'user/message', data: { content: title } })
    writeFileSync(join(dir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(line)))
  }
  for (const id of ids) writeSession(id, '会话 ' + id)
  const readers = new Set()
  let active = 0,
    peak = 0
  const scan = SessionLogReader.prototype.scan
  const spy = t.mock.method(SessionLogReader.prototype, 'scan', async function (...args) {
    readers.add(this)
    peak = Math.max(peak, ++active)
    try {
      return await scan.apply(this, args)
    } finally {
      active--
    }
  })
  const [all, scoped] = await Promise.all([history.list(), history.list({ workspaceId: 'bulk' })])
  assert.equal(scoped.sessions.length, ids.length)
  assert.ok(all.sessions.some((s) => s.id === dshId))
  assert.equal(spy.mock.callCount(), ids.length + 1)
  assert.equal(readers.size, 1)
  assert.ok(peak <= 12)
  await history.list()
  assert.equal(spy.mock.callCount(), ids.length + 1)
  writeSession(ids[0], '改写后的标题')
  const updated = await history.list()
  assert.equal(updated.sessions.find((s) => s.id === ids[0]).title, '改写后的标题')
  assert.equal(spy.mock.callCount(), ids.length + 2)
  assert.equal(readers.size, 1)
  process.env.DSH_HOME = join(process.env.DSH_HOME, 'another-profile')
  writeSession(ids[0], '另一个目录中的同名会话')
  const switched = await history.list({ workspaceId: 'bulk' })
  assert.equal(switched.sessions.length, 1)
  assert.equal(switched.sessions[0].title, '另一个目录中的同名会话')
  assert.equal(readers.size, 2)
  history.clear()
})
