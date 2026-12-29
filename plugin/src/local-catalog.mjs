import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { SessionLogReader } from './dsh-log.mjs'
import { parseTranscript } from './import.mjs'
import { logStamp, readLocal, searchRoots, supportsLocal, withLogFile } from './local-history.mjs'

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const CODEX_FILE_RE = /^rollout-.*-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i
const CLAUDE_FILE_RE = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i
const DSH_LOG_RE = /^session(?:\.[\w-]+)*\.jsonl\.zstd$/
const HEAD_BYTES = 24 * 1024
const MAX_CATALOG = 200
// Keep the entire catalog below the DSH reader's 16 pending-read limit.
const SCAN_CONCURRENCY = 12

async function mapBounded(items, visit) {
  const results = new Array(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next++
      results[index] = await visit(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, SCAN_CONCURRENCY) }, worker))
  return results
}

const clean = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
const asTitle = (t) =>
  clean(t)
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, '')
const sourceKey = (agent, id) => JSON.stringify(['history', agent, id])

const blockText = (blocks) =>
  typeof blocks === 'string'
    ? blocks
    : (Array.isArray(blocks) ? blocks : [])
        .filter((b) => b?.type?.toLowerCase() === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')

function workspaceLabel(cwd, fallback) {
  if (typeof cwd === 'string' && cwd.trim()) {
    const normalized = cwd.replace(/[\\/]+$/, '')
    const base = basename(normalized)
    if (base) return { id: normalized, name: base }
  }
  if (fallback) {
    const cleaned = fallback.replace(/^[-_]+|[-_]+$/g, '')
    const parts = cleaned.split(/[-\\/]+/).filter(Boolean)
    return { id: fallback, name: parts.at(-1) || cleaned || fallback }
  }
  return { id: null, name: null }
}

async function readHeadLines(entry, maxBytes = HEAD_BYTES) {
  return withLogFile(entry, async (fh) => {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    if (!bytesRead) return []
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const lines = text.split(/\r?\n/)
    // If file exceeded maxBytes, drop potentially truncated trailing line.
    if (bytesRead === maxBytes && lines.length > 1) lines.pop()
    return lines
  })
}

async function collectCodexFiles(dir, out, depth = 0, root = dir) {
  let list
  try {
    list = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of list) {
    if (entry.isFile()) {
      const m = entry.name.match(CODEX_FILE_RE)
      if (m) out.push({ agent: 'codex', id: m[1].toLowerCase(), file: join(dir, entry.name), root })
    }
  }
  if (depth >= 3) return
  const dirs = list
    .filter((e) => e.isDirectory() && /^\d{2,4}$/.test(e.name))
    .sort((a, b) => b.name.localeCompare(a.name))
  for (const entry of dirs) {
    await collectCodexFiles(join(dir, entry.name), out, depth + 1, root)
  }
}

async function collectClaudeFiles(dir, out) {
  let projects
  try {
    projects = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue
    const projDir = join(dir, proj.name)
    let files
    try {
      files = await readdir(projDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of files) {
      if (!entry.isFile()) continue
      const m = entry.name.match(CLAUDE_FILE_RE)
      if (m)
        out.push({
          agent: 'claude',
          root: dir,
          id: m[1].toLowerCase(),
          file: join(projDir, entry.name),
          fallbackWs: proj.name,
        })
    }
  }
}

async function collectDshFiles(out) {
  const dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
  let workspaces
  try {
    workspaces = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsDir = join(dir, ws.name)
    let sessions
    try {
      sessions = await readdir(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sess of sessions) {
      if (!sess.isDirectory() || !UUID_RE.test(sess.name)) continue
      const sessDir = join(wsDir, sess.name)
      let files
      try {
        files = await readdir(sessDir, { withFileTypes: true })
      } catch {
        continue
      }
      const log = files.find((f) => f.isFile() && DSH_LOG_RE.test(f.name))
      if (log)
        out.push({
          agent: 'dsh',
          id: sess.name.toLowerCase(),
          file: join(sessDir, log.name),
          fallbackWs: ws.name,
          root: dir,
        })
    }
  }
}

async function inspectEntry(entry, reader) {
  let title = '',
    cwd = null,
    branch = null,
    messageCount = null

  try {
    if (entry.agent === 'codex') {
      const lines = await readHeadLines(entry)
      for (const line of lines) {
        if (!line.trim()) continue
        let row
        try {
          row = JSON.parse(line)
        } catch {
          continue
        }
        if (row.type === 'session_meta' && row.payload) {
          if (typeof row.payload.cwd === 'string') cwd = row.payload.cwd
          if (typeof row.payload.git?.branch === 'string') branch = row.payload.git.branch
        }
        if (row.type === 'event_msg' && row.payload && !title) {
          const e = row.payload
          if (e.type === 'user_message' && typeof e.message === 'string' && e.message.trim()) {
            title = e.message
          } else if (e.type === 'item_completed' && e.item?.type === 'UserMessage') {
            const q = blockText(e.item.content)
            if (q.trim()) title = q
          }
        }
        if (title && cwd) break
      }
    } else if (entry.agent === 'claude') {
      const lines = await readHeadLines(entry)
      for (const line of lines) {
        if (!line.trim()) continue
        let row
        try {
          row = JSON.parse(line)
        } catch {
          continue
        }
        if (!cwd && typeof row.cwd === 'string') cwd = row.cwd
        if (!branch && typeof row.gitBranch === 'string') branch = row.gitBranch
        if (
          !title &&
          row.type === 'user' &&
          !row.isMeta &&
          !row.isSidechain &&
          !row.isCompactSummary &&
          !row.toolUseResult
        ) {
          const q = blockText(row.message?.content)
          if (q.trim()) title = q
        }
        if (title && cwd) break
      }
    } else if (entry.agent === 'dsh') {
      let msgs = 0
      await withLogFile(entry, (handle) =>
        reader.scan(
          entry.id,
          (event) => {
            if (!cwd && typeof event.data?.cwd === 'string') cwd = event.data.cwd
            if (!branch && typeof event.data?.git?.branch === 'string') branch = event.data.git.branch
            if (event.type === 'user/message') {
              const kind = event.data?.source?.kind
              const q = blockText(event.data?.content)
              if ((!kind || kind === 'user') && q.trim() && !q.startsWith('Current runtime context.')) {
                msgs++
                if (!title) title = q
              }
            } else if (event.type === 'assistant/message') {
              if (blockText(event.data?.message?.content).trim()) msgs++
            }
          },
          handle,
        ),
      )
      if (msgs > 0) messageCount = msgs
    }
  } catch {
    return null
  }

  const ws = workspaceLabel(cwd, entry.fallbackWs)
  const rawTitle = clean(title)
  const isSynapse = /^\[Synapse [a-f0-9-]+\]/i.test(rawTitle)
  const display = isSynapse
    ? asTitle(rawTitle.split('本次追问').at(-1)) || 'Synapse 追问 · ' + entry.id.slice(-6)
    : rawTitle
      ? rawTitle.slice(0, 150)
      : '未命名会话 · ' + entry.id.slice(-6)
  const meta = {
    key: randomUUID(),
    selection: entry,
    id: entry.id,
    agent: entry.agent,
    title: display,
    untitled: !rawTitle || isSynapse,
    workspaceId: ws.id,
    workspaceName: ws.name,
    branch,
    messageCount,
    updatedAt: Math.round(entry.mtimeMs),
  }
  return meta
}

export class LocalHistory {
  constructor(store, local = readLocal) {
    this.store = store
    this.local = local
    this.catalog = new Map()
    this.previews = new Map()
    this.metaCache = new Map()
    this.dshReader = null
    this.pendingScan = null
  }
  clear() {
    this.catalog.clear()
    this.previews.clear()
    this.metaCache.clear()
    this.dshReader = null
  }
  prune() {
    for (const [key, p] of this.previews) if (p.expires <= Date.now()) this.previews.delete(key)
  }
  async scanCatalog() {
    const candidates = []
    const [codexRoots, claudeRoots] = await Promise.all([searchRoots('codex'), searchRoots('claude')])
    await mapBounded(
      [
        ...codexRoots.map((r) => () => collectCodexFiles(r, candidates)),
        ...claudeRoots.map((r) => () => collectClaudeFiles(r, candidates)),
        () => collectDshFiles(candidates),
      ],
      (collect) => collect(),
    )

    // Deduplicate identical (agent, id) across overlapping roots, keeping newest mtime.
    const byId = new Map()
    await mapBounded(candidates, async (c) => {
      try {
        const info = await stat(c.file)
        if (!info.isFile() || info.size === 0 || info.size > 32 * 1024 * 1024) return
        const k = c.agent + ':' + c.id
        const prev = byId.get(k)
        if (!prev || info.mtimeMs > prev.mtimeMs)
          byId.set(k, { ...c, mtimeMs: info.mtimeMs, stamp: logStamp(info) })
      } catch {}
    })

    const sorted = [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)
    // collectDshFiles uses a single sessions root per scan. Refresh if DSH_HOME changes.
    const root = sorted.find((entry) => entry.agent === 'dsh')?.root
    if (root && this.dshReader?.directory !== root) this.dshReader = new SessionLogReader(root)
    const reader = this.dshReader
    // Discover all workspaces before limiting results. In particular, Codex
    // records the workspace in the log header rather than the directory name.
    // Replace the cache per scan so stale entries cannot evict unchanged logs
    // during a workspace switch, including catalogs larger than 1,000 files.
    const nextCache = new Map()
    const metas = await mapBounded(sorted, async (entry) => {
      const key = JSON.stringify([entry.root, entry.file, entry.stamp])
      const meta = this.metaCache.get(key) ?? (await inspectEntry(entry, reader))
      if (meta) nextCache.set(key, meta)
      return meta
    })
    this.metaCache = nextCache
    return metas.filter(Boolean)
  }

  async list({ workspaceId = '' } = {}) {
    // Only share the filesystem snapshot. Filters and import badges belong to each request.
    this.pendingScan ??= this.scanCatalog().finally(() => {
      this.pendingScan = null
    })
    const metas = await this.pendingScan

    const wsMap = new Map()
    for (const m of metas) {
      if (m.workspaceId && !wsMap.has(m.workspaceId))
        wsMap.set(m.workspaceId, m.workspaceName || m.workspaceId)
    }
    const workspaces = [...wsMap.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))

    const imported = this.store.importedSources()
    const scope = workspaceId || ''
    const matches = scope ? metas.filter((m) => m.workspaceId === scope) : metas
    const sessions = []
    for (const m of matches.slice(0, MAX_CATALOG)) {
      const source = sourceKey(m.agent, m.id)
      const key = m.key
      const item = {
        key,
        source,
        id: m.id,
        agent: m.agent,
        title: m.title,
        untitled: m.untitled,
        workspaceId: m.workspaceId,
        live: false,
        updatedAt: m.updatedAt,
        branch: m.branch,
        messageCount: m.messageCount,
        running: false,
        imported: imported.has(source),
        local: supportsLocal(m.agent, m.id),
      }
      this.catalog.delete(key)
      this.catalog.set(key, { ...item, selection: m.selection })
      sessions.push(item)
    }
    while (this.catalog.size > 2000) this.catalog.delete(this.catalog.keys().next().value)
    return {
      mode: 'local',
      sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt),
      truncated: matches.length > MAX_CATALOG,
      workspaces,
      currentWorkspace: '',
      scope,
    }
  }
  async preview({ key }) {
    const item = this.catalog.get(key)
    if (!item) throw Error('列表已刷新，请重新选择会话')
    const { agent, id, source } = item
    const transcript = await this.local(agent, id, item.selection)
    const parsed = parseTranscript(transcript)
    const { turns } = parsed
    const token = randomUUID()
    this.prune()
    const bytes = Buffer.byteLength(JSON.stringify(turns))
    if (
      this.previews.size >= 32 ||
      [...this.previews.values()].reduce((n, p) => n + p.bytes, bytes) > 24 * 1024 * 1024
    )
      throw Error('预览缓存已满，请分批导入或关闭后重试')
    this.previews.set(token, {
      turns,
      sessionId: source,
      sources: [source],
      agent,
      expires: Date.now() + 300000,
      bytes,
    })
    const question = turns[0]?.question || ''
    const suggested = item.untitled ? question.split('本次追问\n').at(-1) : item.title
    return {
      token,
      title: asTitle(suggested) || asTitle(item.title),
      limited: parsed.limited,
      skipped: parsed.skipped,
      local: true,
      turns: turns.map((t) => ({ question: t.question.slice(0, 112), answer: t.answer.slice(0, 90) })),
    }
  }
  get(token) {
    this.prune()
    const p = this.previews.get(token)
    if (!p) throw Error('预览已过期，请返回列表重新预览')
    return p
  }
  full({ token, index }) {
    const { turns } = this.get(token)
    if (!Number.isInteger(index) || !turns[index]) throw Error('无效问答')
    return turns[index]
  }
  commit(payload) {
    const selections = payload.selections || [payload]
    if (!Array.isArray(selections) || !selections.length || selections.length > 8)
      throw Error('一次可导入 1–8 个会话')
    const seen = new Set()
    const groups = selections.map(({ token, start, end }) => {
      const { turns, sessionId, agent, sources } = this.get(token)
      if (seen.has(sessionId)) throw Error('同一会话只能选择一次')
      seen.add(sessionId)
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start > end ||
        end >= turns.length
      )
        throw Error('无效问答范围')
      return { sessionId, sources, turns: turns.slice(start, end + 1).map((t) => ({ ...t, agent })) }
    })
    const result = this.store.importBatch(payload, groups)
    for (const s of selections) this.previews.delete(s.token)
    return result
  }
}
