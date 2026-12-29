// Explicit opt-in integration test. Only touches its newly created map.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import cli from '../plugin/src/cli-path.mjs'
const key = 'local.synapse-map'
const orca = (...args) => {
  const response = JSON.parse(
    execFileSync(cli, ['plugin', ...args, '--json'], { encoding: 'utf8', windowsHide: true }),
  )
  assert.ok(response.ok)
  return response.result
}
const rpc = (method, data = {}) =>
  orca('dev', 'request', key, method, '--data', JSON.stringify(data)).result
const mcp = JSON.parse(readFileSync('plugin/orca-plugin.json')).contributes.mcpServers[0]
const client = new Client({ name: 'synapse-integration-test', version: '1' })
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, result.content[0].text)
  return result.structuredContent
}
const title = '地图联调 · ' + randomUUID().slice(0, 8)
const entry = rpc('map.create', { title })
const mapId = entry.id
const ids = new Set()
try {
  await client.connect(new StdioClientTransport(mcp))
  const root = await call('add_turn', {
    mapId,
    question: '怎样比较两个方案？',
    answer: '固定同一组输入，分别记录质量、耗时与成本。',
    agent: 'Codex',
  })
  ids.add(root.id)
  const child = rpc('map.add', {
    mapId,
    parentId: root.id,
    question: '如何判断回答质量？',
    answer: '先列出验收条件，再独立评分。',
  })
  ids.add(child.id)
  const path = await call('get_branch_context', { nodeId: child.id })
  assert.deepEqual(
    path.turns.map((n) => n.id),
    [root.id, child.id],
  )
  assert.equal(rpc('map.read', { mapId }).nodes.length, 2)
  mkdirSync('artifacts', { recursive: true })
  // Allow one panel refresh cycle for an already open sidebar.
  await new Promise((resolve) => setTimeout(resolve, 5300))
  const shot = orca('shot', key, '--panel', 'map', '--width', '390', '--out', 'artifacts/orca-live.png')
  assert.deepEqual(shot.errors, [])
  console.log('Verified live worker → MCP → worker. Screenshot:', shot.path)
} finally {
  await client.close()
  const { map, nodes } = rpc('map.read', { mapId })
  if (map.title === title && nodes.every((n) => ids.has(n.id)))
    rpc('map.remove', { mapId, title, rev: map.rev })
  else throw Error('Test map was modified externally, not removed')
}
