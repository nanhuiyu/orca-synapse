import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const source = JSON.parse(await readFile(join(repo, 'vscode-extension/package.json'), 'utf8'))
const archive = join(repo, 'artifacts', source.name + '-' + source.version + '.vsix')
const files = unzipSync(await readFile(archive))
const text = (name) => Buffer.from(files[name]).toString('utf8')
const manifest = JSON.parse(text('extension/package.json'))
assert.ok(manifest.publisher && manifest.publisher === source.publisher)
assert.equal(manifest.version, source.version)
assert.ok(files['extension/' + manifest.main.replace(/^\.\//, '')])
assert.ok(files['extension/' + manifest.contributes.viewsContainers.activitybar[0].icon])
const license = await readFile(join(repo, 'LICENSE'), 'utf8')
assert.equal(manifest.license, 'MIT')
assert.equal(await readFile(join(repo, 'plugin/LICENSE'), 'utf8'), license)
assert.equal(text('extension/LICENSE.txt'), license)
const upstream = await readFile(join(repo, 'THIRD_PARTY_NOTICES.md'), 'utf8')
assert.match(upstream, /liangmianya\/dsh-synapse/)
assert.match(upstream, /MIT License\r?\n\r?\nCopyright \(c\) 2026\r?\n/)
assert.ok(text('extension/THIRD_PARTY_NOTICES.md').startsWith(upstream))
assert.match(text('extension/THIRD_PARTY_NOTICES.md'), /@modelcontextprotocol\/sdk/)
assert.match(text('extension/THIRD_PARTY_NOTICES.md'), /## zod /)

// Exercise the actual archive outside the checkout, including spaces and '$' in the path.
const temp = await mkdtemp(join(tmpdir(), 'synapse VSIX $&-'))
const root = join(temp, 'extension')
const home = join(temp, 'data')
try {
  for (const [name, data] of Object.entries(files)) {
    assert.doesNotMatch(name, /node_modules|\.local\.json|\.sqlite|\.test\.|\.orca\/|\.env$/)
    const content = text(name).replaceAll('\\', '/')
    for (const dir of [repo, homedir()]) {
      if (dir.length > 3)
        assert.ok(!content.includes(dir.replaceAll('\\', '/')), 'Local path in ' + name)
    }
    if (!name.startsWith('extension/')) continue
    const dest = resolve(temp, name)
    assert.ok(dest.startsWith(root + sep))
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, data)
  }
  const proc = spawn(process.execPath, [join(root, 'vscode-extension/bridge.mjs')], {
    cwd: temp,
    env: { ...process.env, NODE_PATH: '', SYNAPSE_HOME: home },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 20000,
  })
  const exited = once(proc, 'close')
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let seq = 0
  async function rpc(method, input = {}) {
    const id = ++seq
    proc.stdin.write(JSON.stringify({ id, method, input }) + '\n')
    const line = await lines.next()
    assert.ok(!line.done, 'Packaged bridge exited before replying')
    const reply = JSON.parse(line.value)
    assert.equal(reply.id, id)
    assert.ok(reply.ok, reply.error)
    return reply.result
  }
  try {
    const info = await rpc('mcp.info')
    const config = JSON.parse(info.configJson).mcpServers.synapse
    assert.deepEqual(config.args, [join(root, 'server.mjs')])
    assert.deepEqual(config.env, { SYNAPSE_HOME: home })
    const map = await rpc('map.create', { title: 'VSIX smoke' })
    const client = new Client({ name: 'vsix-smoke', version: '1' })
    const transport = new StdioClientTransport({ ...config, cwd: temp })
    try {
      await client.connect(transport, { timeout: 10000 })
      const result = await client.callTool({
        name: 'add_turn',
        arguments: { mapId: map.id, question: 'VSIX question', requestId: 'retry-after-edit' },
      })
      assert.ok(!result.isError, result.content[0]?.text)
      const turn = await rpc('map.turn', { id: result.structuredContent.id })
      assert.equal(turn.question, 'VSIX question')
      const readLayout = async () => {
        const result = await client.callTool({ name: 'get_map', arguments: { mapId: map.id } })
        assert.ok(!result.isError, result.content[0]?.text)
        return result.structuredContent
      }
      const before = await readLayout()
      await rpc('map.move', { id: turn.id, x: 42, y: -18 })
      const moved = await readLayout()
      assert.equal(moved.map.rev, before.map.rev)
      assert.equal(moved.map.layoutRev, before.map.layoutRev + 1)
      assert.deepEqual([moved.nodes[0].x, moved.nodes[0].y], [42, -18])
      await rpc('map.reset', { mapId: map.id })
      const reset = await readLayout()
      assert.equal(reset.map.layoutRev, moved.map.layoutRev + 1)
      assert.equal(reset.nodes[0].x, null)
      const edited = await rpc('map.edit', {
        id: turn.id,
        expectedVersion: turn.version,
        answer: 'Saved in sidebar',
      })
      assert.notEqual(edited.version, turn.version)
      const retry = await client.callTool({
        name: 'add_turn',
        arguments: { mapId: map.id, question: 'VSIX question', requestId: 'retry-after-edit' },
      })
      assert.equal(retry.structuredContent.id, turn.id)
      assert.equal(retry.structuredContent.duplicate, true)
      const stale = await client.callTool({
        name: 'update_turn',
        arguments: { nodeId: turn.id, expectedVersion: turn.version, answer: 'Old draft' },
      })
      assert.equal(stale.isError, true)
      assert.equal((await rpc('map.turn', { id: turn.id })).answer, edited.answer)
      assert.equal((await client.listTools()).tools.length, 11)
      assert.equal(client.getServerCapabilities().resources, undefined)
    } finally {
      await client.close()
    }
  } finally {
    proc.stdin.end()
    const [code] = await exited
    assert.equal(code, 0)
  }
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
console.log('VSIX smoke passed: standalone sidebar bridge, shared database and MCP tools')
