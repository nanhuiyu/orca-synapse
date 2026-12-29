import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdirSync } from 'node:fs'

const MAX_NODES = 400
const MAX_TAGS = 8
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const originFor = (mapId, key) => (key.startsWith('mcp:') ? 'mcp:' : 'orca:') + digest([mapId, key])
const requestHash = ({ parentId, question, answer, agent }, tags) =>
  digest([parentId, question, answer, agent, tags])

function normalizeTurn(turn) {
  return {
    question: field(turn.question, 16000, '问题'),
    answer: turn.answer === '' ? '' : field(turn.answer, 64000, '回答'),
    agent: field(turn.agent, 48, '来源'),
  }
}

export function field(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max)
    throw Error(label + '需为 1–' + max + ' 个字符')
  return value.trim()
}

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) throw Error('标签需为字符串数组')
  const out = []
  const seen = new Set()
  for (const raw of tags) {
    if (typeof raw !== 'string') throw Error('标签需为 1–24 个字符')
    const clean = raw.replace(/\s+/g, ' ').trim()
    if (!clean || clean.includes('\0') || clean.length > 24) throw Error('单个标签需为 1–24 个字符')
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  if (out.length > MAX_TAGS) throw Error('单个节点最多 8 个标签')
  return out
}

const oneLine = (text, max) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

export class Store {
  constructor(dir = process.env.SYNAPSE_HOME || join(homedir(), '.synapse-local')) {
    const resolvedDir = resolve(dir)
    mkdirSync(resolvedDir, { recursive: true, mode: 0o700 })
    this.dbPath = join(resolvedDir, 'maps.sqlite')
    const db = (this.db = new DatabaseSync(this.dbPath))
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS maps (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, updated INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY, mapId TEXT NOT NULL REFERENCES maps(id), parentId TEXT,
        question TEXT NOT NULL, answer TEXT NOT NULL, agent TEXT NOT NULL, created INTEGER NOT NULL,
        origin TEXT UNIQUE, UNIQUE(mapId,id),
        FOREIGN KEY(mapId,parentId) REFERENCES nodes(mapId,id)
      );
      CREATE INDEX IF NOT EXISTS by_map ON nodes(mapId);
      CREATE TABLE IF NOT EXISTS positions(
        id TEXT PRIMARY KEY REFERENCES nodes(id), x REAL NOT NULL, y REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS layout_revisions(
        mapId TEXT PRIMARY KEY REFERENCES maps(id) ON DELETE CASCADE, rev INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_tags(
        nodeId TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        tag TEXT NOT NULL, PRIMARY KEY(nodeId,tag)
      );
      CREATE INDEX IF NOT EXISTS by_tag ON node_tags(tag);
      CREATE TABLE IF NOT EXISTS imported_sessions(
        mapId TEXT NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
        source TEXT NOT NULL, PRIMARY KEY(mapId,source)
      );
      CREATE TABLE IF NOT EXISTS import_links(
        mapId TEXT NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
        provider TEXT NOT NULL, address TEXT NOT NULL,
        PRIMARY KEY(mapId,provider,address)
      );
      CREATE TABLE IF NOT EXISTS mcp_requests(
        origin TEXT PRIMARY KEY, mapId TEXT NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
        nodeId TEXT REFERENCES nodes(id) ON DELETE SET NULL, payloadHash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS requests_by_node ON mcp_requests(nodeId);
      CREATE INDEX IF NOT EXISTS requests_by_map ON mcp_requests(mapId);`)
    // Preserve retry keys still attached to nodes created by previous versions.
    const legacy = db.prepare(`SELECT * FROM nodes n WHERE origin GLOB 'mcp:*'
      AND NOT EXISTS (SELECT 1 FROM mcp_requests r WHERE r.origin=n.origin)`)
    if (legacy.get())
      this.transaction(() => {
        const save = db.prepare('INSERT INTO mcp_requests VALUES(?,?,?,?)')
        for (const row of legacy.iterate())
          save.run(row.origin, row.mapId, row.id, requestHash(row, this.tagsOf(row.id)))
      })
  }
  close() {
    this.db.close()
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
  tagsOf(nodeId) {
    return this.db
      .prepare('SELECT tag FROM node_tags WHERE nodeId=? ORDER BY rowid')
      .all(nodeId)
      .map((r) => r.tag)
  }
  tagsMap(mapId) {
    const rows = this.db
      .prepare(
        `SELECT t.nodeId,t.tag FROM node_tags t
        JOIN nodes n ON n.id=t.nodeId WHERE n.mapId=? ORDER BY t.rowid`,
      )
      .all(mapId)
    const map = new Map()
    for (const r of rows) {
      if (!map.has(r.nodeId)) map.set(r.nodeId, [])
      map.get(r.nodeId).push(r.tag)
    }
    return map
  }
  writeTags(nodeId, tags) {
    this.db.prepare('DELETE FROM node_tags WHERE nodeId=?').run(nodeId)
    const insertTag = this.db.prepare('INSERT INTO node_tags(nodeId,tag) VALUES(?,?)')
    for (const tag of tags) insertTag.run(nodeId, tag)
  }
  list() {
    return this.db
      .prepare(
        `SELECT m.*,coalesce(l.rev,0) AS layoutRev,count(n.id) AS count FROM maps m
      LEFT JOIN layout_revisions l ON l.mapId=m.id
      LEFT JOIN nodes n ON n.mapId=m.id GROUP BY m.id ORDER BY m.updated DESC,m.rowid DESC`,
      )
      .all()
  }
  create(title) {
    const id = randomUUID()
    this.db
      .prepare('INSERT INTO maps(id,title,updated) VALUES(?,?,?)')
      .run(id, field(title, 80, '地图名称'), Date.now())
    return this.map(id)
  }
  map(id) {
    const m = this.db
      .prepare(
        `SELECT m.*,coalesce(l.rev,0) AS layoutRev FROM maps m
      LEFT JOIN layout_revisions l ON l.mapId=m.id WHERE m.id=?`,
      )
      .get(id)
    if (!m) throw Error('找不到地图')
    return m
  }
  removeMap({ mapId, title, rev }) {
    return this.transaction(() => {
      const map = this.map(mapId)
      if (map.title !== title || map.rev !== rev) throw Error('名称不匹配或地图已更新，请刷新后重试')
      this.clearPositions(mapId)
      this.db.prepare('DELETE FROM nodes WHERE mapId=?').run(mapId)
      this.db.prepare('DELETE FROM maps WHERE id=?').run(mapId)
      return true
    })
  }
  graph(mapId) {
    const map = this.map(mapId)
    const tagMap = this.tagsMap(mapId)
    const nodes = this.db
      .prepare(
        `SELECT n.id,parentId,agent,created, coalesce(origin LIKE 'orca:%',0) AS imported,
      substr(question,1,90) AS question,substr(answer,1,96) AS answer,x,y FROM nodes n
      LEFT JOIN positions p ON p.id=n.id WHERE mapId=? ORDER BY n.rowid`,
      )
      .all(mapId)
      .map((n) => ({ ...n, tags: tagMap.get(n.id) || [] }))
    return { map, nodes }
  }
  outline(mapId) {
    const map = this.map(mapId)
    const tagMap = this.tagsMap(mapId)
    const rows = this.db
      .prepare(
        `SELECT id,parentId,agent,substr(question,1,120) AS question,substr(answer,1,160) AS answer
        FROM nodes WHERE mapId=? ORDER BY rowid`,
      )
      .all(mapId)
    const byId = new Map(rows.map((r) => [r.id, r]))
    const childCount = new Map()
    for (const r of rows) {
      if (r.parentId && byId.has(r.parentId))
        childCount.set(r.parentId, (childCount.get(r.parentId) || 0) + 1)
    }
    const memo = new Map()
    const infoOf = (id) => {
      if (memo.has(id)) return memo.get(id)
      const path = []
      const seen = new Set()
      let cur = id
      while (cur && byId.has(cur) && !seen.has(cur) && !memo.has(cur)) {
        seen.add(cur)
        path.push(cur)
        cur = byId.get(cur).parentId
      }
      let base = cur && memo.has(cur) ? memo.get(cur) : null
      for (let i = path.length - 1; i >= 0; i--) {
        const nid = path[i]
        const res = base ? { depth: base.depth + 1, rootId: base.rootId } : { depth: 0, rootId: nid }
        memo.set(nid, res)
        base = res
      }
      return memo.get(id)
    }
    const tagSummary = new Map()
    const rootIds = []
    const nodes = []
    const branches = []
    for (const r of rows) {
      const { depth, rootId } = infoOf(r.id)
      const kids = childCount.get(r.id) || 0
      const isLeaf = kids === 0
      const tags = tagMap.get(r.id) || []
      for (const t of tags) tagSummary.set(t, (tagSummary.get(t) || 0) + 1)
      if (depth === 0) rootIds.push(r.id)
      nodes.push({
        id: r.id,
        parentId: r.parentId,
        depth,
        childCount: kids,
        isLeaf,
        agent: r.agent,
        tags,
        title: oneLine(r.question, 72),
      })
      if (isLeaf) {
        branches.push({
          leafId: r.id,
          rootId,
          depth,
          agent: r.agent,
          tags,
          question: oneLine(r.question, 90),
          answerPreview: oneLine(r.answer, 110),
        })
      }
    }
    return {
      map,
      nodeCount: rows.length,
      rootIds,
      leafCount: branches.length,
      tagSummary: Object.fromEntries(tagSummary),
      nodes,
      branches,
    }
  }
  node(id) {
    const n = this.db
      .prepare(
        "SELECT id,mapId,parentId,agent,question,answer,created,coalesce(origin LIKE 'orca:%',0) AS imported FROM nodes WHERE id=?",
      )
      .get(id)
    if (!n) throw Error('找不到节点')
    const tags = this.tagsOf(id)
    // A snapshot of just this node, independent of writes in other branches.
    const version = digest([n.id, n.parentId, n.question, n.answer, tags])
    return { ...n, tags, version }
  }
  append({ mapId, parentId = null, question, answer = '', agent = 'MCP', requestId, tags }) {
    const cleanTags = tags === undefined ? [] : normalizeTags(tags)
    const key = requestId === undefined ? null : 'mcp:' + field(requestId, 128, '请求编号')
    const origin = key && originFor(mapId, key)
    const turn = normalizeTurn({ question, answer, agent })
    const payloadHash = key && requestHash({ parentId, ...turn }, cleanTags)
    return this.transaction(() => {
      // Check the original request before looking up an old, possibly deleted parent.
      if (origin) {
        const prior = this.db.prepare('SELECT * FROM mcp_requests WHERE origin=?').get(origin)
        if (prior) {
          if (prior.payloadHash !== payloadHash) throw Error('同一请求编号不能用于不同内容')
          if (!prior.nodeId) throw Error('此请求对应的节点已删除，新增节点请使用新的请求编号')
          const node = this.node(prior.nodeId)
          return { id: node.id, mapId, parentId: node.parentId, duplicate: true }
        }
      }
      const saved = this.insert(mapId, parentId, turn, key)
      if (!saved.duplicate && cleanTags.length) this.writeTags(saved.id, cleanTags)
      if (origin)
        this.db
          .prepare('INSERT INTO mcp_requests VALUES(?,?,?,?)')
          .run(origin, mapId, saved.id, payloadHash)
      return saved
    })
  }
  edit(input) {
    if (!input.expectedVersion) throw Error('缺少节点版本，请刷新后重新编辑')
    return this.update(input)
  }
  update({ id, question, answer, tags, expectedVersion }) {
    if (question === undefined && answer === undefined && tags === undefined)
      throw Error('请至少提供问题、回答或标签之一')
    const cleanTags = tags === undefined ? null : normalizeTags(tags)
    return this.transaction(() => {
      const existing = this.node(id)
      if (expectedVersion !== undefined && existing.version !== expectedVersion)
        throw Error('节点已被其他客户端修改，请保留草稿并重新打开节点核对')
      const q = question === undefined ? existing.question : field(question, 16000, '问题')
      const a =
        answer === undefined ? existing.answer : answer === '' ? '' : field(answer, 64000, '回答')
      const textChanged = q !== existing.question || a !== existing.answer
      const tagsChanged =
        cleanTags !== null && JSON.stringify(cleanTags) !== JSON.stringify(existing.tags)
      if (!textChanged && !tagsChanged) return existing
      if (textChanged) {
        this.db.prepare('UPDATE nodes SET question=?,answer=?,origin=NULL WHERE id=?').run(q, a, id)
      }
      if (tagsChanged) this.writeTags(id, cleanTags)
      this.db.prepare('UPDATE maps SET updated=?,rev=rev+1 WHERE id=?').run(Date.now(), existing.mapId)
      return this.node(id)
    })
  }
  setTags({ id, tags, add, remove }) {
    if (tags === undefined && add === undefined && remove === undefined)
      throw Error('请提供 tags、add 或 remove')
    return this.transaction(() => {
      const existing = this.node(id)
      let next
      if (tags !== undefined) {
        next = normalizeTags(tags)
      } else {
        const drop = new Set(
          (Array.isArray(remove) ? remove : []).map((t) => String(t).replace(/\s+/g, ' ').trim()),
        )
        const base = existing.tags.filter((t) => !drop.has(t))
        const toAdd = add === undefined ? [] : normalizeTags(add)
        next = normalizeTags([...base, ...toAdd])
      }
      if (JSON.stringify(next) === JSON.stringify(existing.tags)) return existing
      this.writeTags(id, next)
      this.db.prepare('UPDATE maps SET updated=?,rev=rev+1 WHERE id=?').run(Date.now(), existing.mapId)
      return this.node(id)
    })
  }
  removeNode({ id, cascade = false, expectedRev }) {
    return this.transaction(() => {
      const existing = this.node(id)
      if (this.map(existing.mapId).rev !== expectedRev)
        throw Error('地图已更新，未删除任何节点。请刷新后重新确认删除范围')
      const deletedIds = [existing.id]
      if (cascade) {
        const rows = this.db.prepare('SELECT id,parentId FROM nodes WHERE mapId=?').all(existing.mapId)
        const children = new Map()
        for (const r of rows) {
          if (!children.has(r.parentId)) children.set(r.parentId, [])
          children.get(r.parentId).push(r.id)
        }
        const seen = new Set(deletedIds)
        for (let i = 0; i < deletedIds.length; i++) {
          for (const kid of children.get(deletedIds[i]) || []) {
            if (!seen.has(kid)) {
              seen.add(kid)
              deletedIds.push(kid)
            }
          }
        }
      } else {
        this.db
          .prepare('UPDATE nodes SET parentId=?,origin=NULL WHERE mapId=? AND parentId=?')
          .run(existing.parentId, existing.mapId, existing.id)
      }
      const marks = deletedIds.map(() => '?').join(',')
      this.db.prepare(`DELETE FROM positions WHERE id IN (${marks})`).run(...deletedIds)
      this.db.prepare(`DELETE FROM nodes WHERE id IN (${marks})`).run(...deletedIds)
      if (
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs'").get()
      ) {
        this.db
          .prepare(
            `UPDATE agent_runs SET state='failed',note='父节点已删除，未自动接回'
            WHERE parentId IN (${marks}) AND state IN ('launching','sending','waiting')`,
          )
          .run(...deletedIds)
        this.db
          .prepare(`UPDATE agent_runs SET nodeId=NULL WHERE nodeId IN (${marks})`)
          .run(...deletedIds)
      }
      this.db.prepare('UPDATE maps SET updated=?,rev=rev+1 WHERE id=?').run(Date.now(), existing.mapId)
      return { removed: deletedIds.length, mapId: existing.mapId, fallbackId: existing.parentId }
    })
  }
  insert(mapId, parentId, turn, key, aliases = []) {
    this.map(mapId)
    const { question, answer, agent } = normalizeTurn(turn)
    if (parentId !== null && this.node(parentId).mapId !== mapId) throw Error('父节点属于另一张地图')
    const origins = key ? [key, ...aliases].map((k) => originFor(mapId, k)) : []
    for (const origin of origins) {
      const prev = this.db.prepare('SELECT * FROM nodes WHERE origin=?').get(origin)
      if (prev) {
        if (
          prev.parentId !== parentId ||
          prev.question !== question ||
          prev.answer !== answer ||
          prev.agent !== agent
        )
          throw Error('同一请求编号不能用于不同内容')
        return { id: prev.id, mapId, parentId, duplicate: true }
      }
    }
    if (this.db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE mapId=?').get(mapId).n >= MAX_NODES)
      throw Error('单张地图最多 400 个节点，请新建地图')
    const id = randomUUID(),
      now = Date.now()
    this.db
      .prepare('INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?)')
      .run(id, mapId, parentId, question, answer, agent, now, origins[0] ?? null)
    this.db.prepare('UPDATE maps SET updated=?,rev=rev+1 WHERE id=?').run(now, mapId)
    return { id, mapId, parentId, duplicate: false }
  }
  importTurns(mapId, sessionId, turns, parentId = null) {
    return this.importBatch({ mapId, parentId }, [{ sessionId, turns }])
  }
  importedSources() {
    return new Set(
      this.db
        .prepare('SELECT DISTINCT source FROM imported_sessions')
        .all()
        .map((r) => r.source),
    )
  }
  importBatch({ mapId, title, parentId = null }, groups) {
    if (!groups.length || groups.some((g) => !g.turns.length)) throw Error('没有选中问答')
    return this.transaction(() => {
      if (!mapId) {
        if (parentId) throw Error('新地图不能引用已有父节点')
        mapId = this.create(title).id
      }
      let added = 0,
        id
      const mark = this.db.prepare('INSERT OR IGNORE INTO imported_sessions VALUES(?,?)')
      for (const { sessionId, provider, turns, sources = [] } of groups) {
        // Only link IDs explicitly resolved by Orca, never by text similarity.
        if (provider && provider !== sessionId)
          this.db
            .prepare('INSERT OR IGNORE INTO import_links VALUES(?,?,?)')
            .run(mapId, provider, sessionId)
        const links = this.db
          .prepare(
            'SELECT provider,address FROM import_links WHERE mapId=? AND (provider=? OR address=?)',
          )
          .all(mapId, provider || sessionId, sessionId)
        const identities = new Set([provider || sessionId, sessionId])
        for (const link of links) {
          identities.add(link.provider)
          identities.add(link.address)
        }
        id = parentId
        for (const turn of turns) {
          const [key, ...aliases] = [...identities].map((identity) =>
            JSON.stringify(['orca', identity, id, turn.question, turn.answer]),
          )
          const saved = this.insert(mapId, id, turn, key, aliases)
          if (!saved.duplicate) added++
          id = saved.id
        }
        for (const source of sources) mark.run(mapId, source)
      }
      return { added, id, mapId }
    })
  }
  // Layout changes wake idle views without changing content order or invalidating deletion previews.
  bumpLayout(mapId) {
    this.db
      .prepare(
        `INSERT INTO layout_revisions(mapId,rev) VALUES(?,1)
      ON CONFLICT(mapId) DO UPDATE SET rev=rev+1`,
      )
      .run(mapId)
  }
  move(id, x, y) {
    if (![x, y].every((v) => Number.isFinite(v) && Math.abs(v) <= 200000)) throw Error('无效坐标')
    this.transaction(() => {
      const { mapId } = this.node(id)
      const result = this.db
        .prepare(
          `INSERT INTO positions(id,x,y) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET x=excluded.x,y=excluded.y
        WHERE positions.x<>excluded.x OR positions.y<>excluded.y`,
        )
        .run(id, x, y)
      if (result.changes) this.bumpLayout(mapId)
    })
  }
  clearPositions(mapId) {
    return this.db
      .prepare('DELETE FROM positions WHERE id IN (SELECT id FROM nodes WHERE mapId=?)')
      .run(mapId).changes
  }
  reset(mapId) {
    this.transaction(() => {
      if (this.clearPositions(mapId)) this.bumpLayout(mapId)
    })
  }
  search(mapId, query, offset = 0) {
    this.map(mapId)
    const q = field(query, 120, '搜索词')
    const tagMap = this.tagsMap(mapId)
    return this.db
      .prepare(
        `SELECT id,parentId,agent,substr(question,1,160) question,substr(answer,1,200) answer
      FROM nodes WHERE mapId=? AND (
        instr(lower(question),lower(?))
        OR instr(lower(answer),lower(?))
        OR EXISTS (SELECT 1 FROM node_tags t WHERE t.nodeId=nodes.id AND instr(lower(t.tag),lower(?)))
      )
      ORDER BY rowid DESC LIMIT 25 OFFSET ?`,
      )
      .all(mapId, q, q, q, offset)
      .map((n) => ({ ...n, tags: tagMap.get(n.id) || [] }))
  }
  context(id, limit = 12) {
    const turns = []
    let size = 0
    while (id && turns.length < limit) {
      const n = this.node(id)
      const chars = n.question.length + n.answer.length
      if (turns.length && size + chars > 80000) break
      size += chars
      turns.unshift(n)
      id = n.parentId
    }
    return { turns, olderNodeId: id }
  }
}
