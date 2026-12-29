import { createInterface } from 'node:readline'
import { createLocalRpc } from '../plugin/src/local-rpc.mjs'

const rpc = createLocalRpc({ mode: 'vscode' })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg?.id === undefined) return
  const { id, method, input } = msg
  try {
    const result = await rpc.request(method, input)
    send({ id, ok: true, result })
  } catch (err) {
    send({ id, ok: false, error: err?.message || String(err) })
  }
})

function shutdown() {
  rpc.close()
  process.exit(0)
}
rl.once('close', shutdown)
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
