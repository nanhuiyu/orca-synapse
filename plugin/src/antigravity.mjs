import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const utf8 = new TextDecoder('utf-8', { fatal: true })

// Decode only the requested fields of a format-0 step. Do not search arbitrary
// nested strings: they include tool output, internal metadata and task notices.
function fields(bytes, wanted) {
  const found = new Map()
  let pos = 0
  const invalid = () => {
    throw Error('Antigravity 消息格式不完整或不受支持')
  }
  function integer() {
    let n = 0
    for (let i = 0; i < 10 && pos < bytes.length; i++) {
      const b = bytes[pos++]
      n += (b & 127) * 2 ** (7 * i)
      if (b < 128) return n
    }
    invalid()
  }
  while (pos < bytes.length) {
    const tag = integer()
    if (tag < 8 || tag > 0xffffffff) invalid()
    const key = tag >>> 3,
      wire = tag & 7
    let value
    if (wire === 0) value = integer()
    else {
      const len = wire === 2 ? integer() : wire === 1 ? 8 : wire === 5 ? 4 : -1
      if (len < 0 || len > bytes.length - pos) invalid()
      if (wire === 2) value = bytes.subarray(pos, pos + len)
      pos += len
    }
    if (wanted.includes(key)) found.set(key, value)
  }
  return found
}

function visibleText(row) {
  const user = row.step_type === 14
  const payload = fields(row.step_payload, [1, 4, 19, 20])
  const body = payload.get(user ? 19 : 20)
  if (payload.get(1) !== row.step_type || payload.get(4) !== 3 || !(body instanceof Uint8Array))
    throw Error('Antigravity 消息与会话记录不匹配')
  const data = fields(body, user ? [2] : [1, 7, 8])
  // A planner response with tool calls is progress, not a final answer.
  if (!user && data.has(7)) return ''
  const raw = user ? data.get(2) : (data.get(1) ?? data.get(8))
  if (!(raw instanceof Uint8Array)) return ''
  let text = utf8.decode(raw).trim()
  if (user && text.startsWith('[Conversation context carried over from an earlier agent')) {
    const marker =
      /^\[End of prior conversation context\. Respond to the user[’']s message below\.\]\s*/m.exec(text)
    text = marker ? text.slice(marker.index + marker[0].length).trim() : ''
  }
  return text
}

async function directory(path) {
  const info = await lstat(path).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  return info?.isDirectory() && !info.isSymbolicLink()
}

// Only resolve the UUID supplied by Orca's local catalog. Never match by title.
export async function readAntigravity(root, id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('无效日志编号')
  let path
  if (await directory(root)) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-f0-9]{32}$/i.test(entry.name)) continue
      const dir = join(root, entry.name, 'conversations')
      if (!(await directory(dir))) continue
      const candidate = join(dir, id.toLowerCase() + '.db')
      const info = await lstat(candidate).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (!info) continue
      if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024 * 1024)
        throw Error('Antigravity 会话文件无效或超过 256 MiB')
      if (path) throw Error('多个 Antigravity 数据库匹配同一编号，无法确定来源')
      path = candidate
    }
  }
  if (!path) throw Error('未找到该编号的 Orca 本机 Antigravity 会话数据库，请在原工作区恢复会话后重试')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    const meta = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all()
    if (meta.length !== 1 || meta[0].cascade_id?.toLowerCase() !== id.toLowerCase())
      throw Error('Antigravity 数据库中的会话编号不匹配')
    const query = db.prepare(`SELECT step_type, status, step_format,
        CASE WHEN length(step_payload) <= 4194304 THEN step_payload END AS step_payload
      FROM steps WHERE step_type IN (14, 15) ORDER BY idx DESC LIMIT 801`)
    const entries = []
    let limited = false,
      count = 0,
      size = 0
    for (const row of query.iterate()) {
      size += row.step_payload?.byteLength ?? 0
      if (++count > 800 || size > 32 * 1024 * 1024) {
        limited = true
        break
      }
      if (row.step_format !== 0 || !row.step_payload)
        throw Error('Antigravity 消息格式不受支持或单条记录超过 4 MiB')
      const text = row.status === 3 ? visibleText(row) : ''
      if (text)
        entries.push({ kind: 'message', role: row.step_type === 14 ? 'user' : 'assistant', text })
      else if (row.step_type === 14 || row.status !== 3) entries.push({ kind: 'error' })
    }
    return { entries: entries.reverse(), limited }
  } finally {
    db.close()
  }
}
