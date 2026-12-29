import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createLocalRpc } from '../plugin/src/local-rpc.mjs'

test('local RPC closes storage once and refuses further calls', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'synapse-rpc-'))
  const rpc = createLocalRpc({ mode: 'vscode', dataDir })
  t.after(() => {
    rpc.close()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const close = t.mock.method(rpc.store, 'close')
  const clear = t.mock.method(rpc.history, 'clear')
  assert.deepEqual(await rpc.request('map.list'), [])
  await assert.rejects(rpc.request('map.list', new Date()), /input/)
  rpc.close()
  rpc.close()
  assert.equal(close.mock.callCount(), 1)
  assert.equal(clear.mock.callCount(), 1)
  await assert.rejects(rpc.request('map.list'), /已关闭/)
})

test('VS Code extension bridge serves JSON-lines RPC over stdio and exits cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-vsc-bridge-'))
  const bridgePath = fileURLToPath(new URL('../vscode-extension/bridge.mjs', import.meta.url))
  const proc = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, SYNAPSE_HOME: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const pending = new Map()
  const exited = new Promise((done) =>
    proc.once('close', (code) => {
      for (const entry of pending.values()) entry.reject(Error('Bridge exited: ' + code))
      pending.clear()
      done(code)
    }),
  )
  let seq = 0
  rl.on('line', (line) => {
    if (!line.trim()) return
    const reply = JSON.parse(line)
    const entry = pending.get(reply.id)
    if (!entry) return
    pending.delete(reply.id)
    if (reply.ok) entry.resolve(reply.result)
    else entry.reject(Error(reply.error))
  })
  const rpc = (method, input = {}) =>
    new Promise((resolveReq, rejectReq) => {
      const id = ++seq
      pending.set(id, { resolve: resolveReq, reject: rejectReq })
      proc.stdin.write(JSON.stringify({ id, method, input }) + '\n')
    })

  t.after(async () => {
    proc.stdin.end()
    const code = await exited
    rl.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    assert.equal(code, 0)
  })

  proc.stdin.write('null\n')
  for (const value of [null, [], 1, 'bad', false]) {
    await assert.rejects(rpc('map.list', value), /input/)
  }
  await assert.rejects(rpc('constructor'), /未知接口/)
  const map = await rpc('map.create', { title: 'IDE 扩展测试' })
  const node = await rpc('map.add', { mapId: map.id, question: 'VS Code 提问', answer: '测试回答' })
  const tagged = await rpc('map.tag', { id: node.id, add: ['待验证'] })
  assert.deepEqual(tagged.tags, ['待验证'])
  const info = await rpc('mcp.info')
  assert.equal(info.mode, 'vscode')
  assert.equal(info.tools.length, 11)
  assert.ok(info.dbPath.endsWith('maps.sqlite'))
  assert.deepEqual(JSON.parse(info.configJson).mcpServers.synapse.env, { SYNAPSE_HOME: dir })
  const { map: snapshot } = await rpc('map.read', { mapId: map.id })
  const removed = await rpc('map.removeNode', { id: node.id, cascade: false, expectedRev: snapshot.rev })
  assert.equal(removed.removed, 1)
  await assert.rejects(() => rpc('unknown.method'), /未知接口/)
})
