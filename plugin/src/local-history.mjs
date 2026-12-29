import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { SessionLogReader } from './dsh-log.mjs'
import { readAntigravity } from './antigravity.mjs'

const MAX_ENTRIES = 800

async function safeFile(root, file) {
  if (!file) throw Error()
  if ((await lstat(file)).isSymbolicLink()) throw Error()
  const base = await realpath(root),
    actual = await realpath(file)
  const rel = relative(base, actual)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw Error()
  return actual
}

export const logStamp = (s) => [s.dev, s.ino, s.ctimeMs, s.mtimeMs, s.size].join(':')

// Keep validation and reading on one descriptor, even when two accounts share an ID.
export async function withLogFile({ root, file, stamp }, read) {
  const handle = await open(await safeFile(root, file), 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 32 * 1024 * 1024 || (stamp && logStamp(info) !== stamp))
      throw Error('日志已变化或超过大小限制')
    const result = await read(handle)
    if (stamp && logStamp(await handle.stat()) !== stamp) throw Error('日志已变化')
    return result
  } finally {
    await handle.close()
  }
}

export const supportsLocal = (agent, id) =>
  ['codex', 'claude', 'dsh', 'antigravity'].includes(agent) &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)

const text = (blocks) =>
  typeof blocks === 'string'
    ? blocks
    : (Array.isArray(blocks) ? blocks : [])
        .filter((b) => b?.type?.toLowerCase() === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')

function orcaConfigDir() {
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(base, 'orca')
}

export async function searchRoots(agent) {
  const roots = []
  const push = (dir) => {
    if (dir && !roots.includes(dir)) roots.push(dir)
  }
  const orcaDir = orcaConfigDir()
  if (agent === 'codex') {
    if (process.env.CODEX_HOME) push(join(process.env.CODEX_HOME, 'sessions'))
    push(join(homedir(), '.codex', 'sessions'))
    try {
      const accounts = await readdir(join(orcaDir, 'codex-accounts'), { withFileTypes: true })
      for (const entry of accounts) {
        if (entry.isDirectory()) push(join(orcaDir, 'codex-accounts', entry.name, 'home', 'sessions'))
      }
    } catch {}
  } else {
    if (process.env.CLAUDE_CONFIG_DIR) push(join(process.env.CLAUDE_CONFIG_DIR, 'projects'))
    push(join(homedir(), '.claude', 'projects'))
    try {
      const profiles = await readdir(join(orcaDir, 'claude-profiles'), { withFileTypes: true })
      for (const entry of profiles) {
        if (entry.isDirectory()) push(join(orcaDir, 'claude-profiles', entry.name, 'projects'))
      }
    } catch {}
  }
  return roots
}

async function* findFiles(dir, agent, id, depth = 0) {
  const list = await readdir(dir, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return []
    throw err
  })
  for (const entry of list) {
    if (
      entry.isFile() &&
      (agent === 'codex'
        ? entry.name.startsWith('rollout-') && entry.name.endsWith('-' + id + '.jsonl')
        : entry.name === id + '.jsonl')
    )
      yield join(dir, entry.name)
  }
  const maxDepth = agent === 'codex' ? 3 : 1
  if (depth >= maxDepth) return undefined
  const dirs = list
    .filter((entry) => entry.isDirectory() && (agent !== 'codex' || /^\d{2,4}$/.test(entry.name)))
    .sort((a, b) => b.name.localeCompare(a.name))
  for (const entry of dirs) {
    yield* findFiles(join(dir, entry.name), agent, id, depth + 1)
  }
}

// Orca's native catalog may only supply a provider ID. Never guess between accounts.
async function uniqueLog(agent, id) {
  const matches = new Map()
  for (const root of await searchRoots(agent)) {
    for await (const file of findFiles(root, agent, id)) {
      matches.set(await safeFile(root, file), { root, file })
      if (matches.size > 1) throw Error('多个本机日志匹配同一会话')
    }
  }
  if (!matches.size) throw Error()
  return matches.values().next().value
}

function parseLine(agent, row, add) {
  if (agent === 'codex') {
    if (row.type !== 'event_msg') return
    const e = row.payload || {},
      item = e.item
    if (e.type === 'user_message') add('user', e.message)
    if (e.type === 'agent_message' && e.phase !== 'commentary') add('assistant', e.message)
    if (e.type === 'item_completed' && item?.type === 'UserMessage') add('user', text(item.content))
    if (e.type === 'item_completed' && item?.type === 'AgentMessage' && item.phase !== 'commentary')
      add('assistant', text(item.content))
    if (e.type === 'turn_aborted') add('error', '')
  } else if (agent === 'claude' && !row.isMeta && !row.isSidechain && !row.isCompactSummary) {
    if (row.type === 'user' && !row.toolUseResult) add('user', text(row.message?.content))
    if (row.type === 'assistant' && !row.isApiErrorMessage) add('assistant', text(row.message?.content))
  }
}

// Only called after an explicit "read local log" action for a catalog row.
export async function readLocal(agent, id, selection) {
  if (!supportsLocal(agent, id)) throw Error('无效日志编号')
  if (agent === 'antigravity') {
    try {
      return await readAntigravity(join(orcaConfigDir(), 'agy-sessions'), id)
    } catch (e) {
      if (/^(Antigravity |多个 Antigravity |未找到该编号)/.test(e.message)) throw e
      throw Error('无法读取 Antigravity 会话库，请检查文件权限或版本是否兼容')
    }
  }
  const ring = []
  let state
  let head = 0,
    limited = false
  function pushEntry(entry) {
    if (ring.length < MAX_ENTRIES) {
      ring.push(entry)
    } else {
      ring[head] = entry
      head = (head + 1) % MAX_ENTRIES
      limited = true
    }
  }
  function add(role, value) {
    if (role === 'error') pushEntry({ kind: 'error' })
    else if (typeof value === 'string' && value.trim()) pushEntry({ kind: 'message', role, text: value })
  }
  try {
    if (agent === 'dsh') {
      const dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
      const reader = new SessionLogReader(dir)
      if (selection && selection.root !== dir) throw Error()
      const log = selection || { root: dir, file: await reader.findLog(id, true) }
      const ok = await withLogFile(log, (handle) =>
        reader.scan(
          id,
          (event) => {
            if (event.type === 'user/message') {
              const kind = event.data?.source?.kind
              const value = text(event.data?.content)
              if ((!kind || kind === 'user') && !value.startsWith('Current runtime context.'))
                add('user', value)
            }
            if (event.type === 'assistant/message') add('assistant', text(event.data?.message?.content))
            if (
              event.type === 'turn/end' &&
              ['error', 'cancelled', 'aborted', 'canceled'].includes(event.data?.reason?.kind)
            )
              add('error', '')
          },
          handle,
        ),
      )
      if (!ok) throw Error()
    } else {
      if (selection && !(await searchRoots(agent)).includes(selection.root)) throw Error()
      const log = selection || (await uniqueLog(agent, id))
      let parsedAny = false
      await withLogFile(log, async (fh) => {
        for await (const line of fh.readLines({ autoClose: false })) {
          if (!line.trim()) continue
          let row
          try {
            row = JSON.parse(line)
          } catch {
            limited = true
            continue
          }
          if (row && typeof row === 'object') {
            parsedAny = true
            if (agent === 'codex' && row.type === 'event_msg') {
              const event = row.payload
              if (
                event?.type === 'task_started' ||
                event?.type === 'user_message' ||
                (event?.type === 'item_completed' && event.item?.type === 'UserMessage')
              )
                state = undefined
              if (
                event?.type === 'task_complete' ||
                (event?.type === 'agent_message' && event.phase === 'final_answer') ||
                (event?.type === 'item_completed' &&
                  event.item?.type === 'AgentMessage' &&
                  event.item.phase === 'final_answer')
              )
                state = 'done'
            }
            parseLine(agent, row, add)
          }
        }
      })
      if (!parsedAny) throw Error()
    }
  } catch {
    if (selection) throw Error('本机日志已变化或无法安全读取，请刷新列表后重新选择会话')
    throw Error(
      '未找到可安全读取的本机日志，可能存在同编号会话、文件不完整或超过大小限制。可在 Orca 中恢复后再导入。',
    )
  }
  const entries = head > 0 ? [...ring.slice(head), ...ring.slice(0, head)] : ring
  return { entries, limited, ...(state && { state }) }
}
