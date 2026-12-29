'use strict'
const $ = (id) => document.getElementById(id)
const isOrca = typeof window.orca?.plugin?.request === 'function'
const vscodeApi =
  !isOrca && typeof window.acquireVsCodeApi === 'function' ? window.acquireVsCodeApi() : null
const isVsCode = Boolean(vscodeApi)
const webToken = document.querySelector('meta[name="synapse-token"]')?.content || ''

const pendingHost = new Map()
let rpcSeq = 0
if (isVsCode) {
  const syncVscodeTheme = () => {
    const classes = document.body.classList
    const dark =
      !classes.contains('vscode-high-contrast-light') &&
      (classes.contains('vscode-dark') || classes.contains('vscode-high-contrast'))
    document.documentElement.classList.toggle('dark', dark)
  }
  syncVscodeTheme()
  window.addEventListener('message', (event) => {
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'rpc-reply' && pendingHost.has(msg.id)) {
      const entry = pendingHost.get(msg.id)
      pendingHost.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(Error(msg.error || '扩展通信失败'))
    } else if (msg.type === 'theme') {
      document.documentElement.classList.toggle('dark', Boolean(msg.dark))
    } else if (msg.type === 'refresh') {
      void guard(() => refresh())()
    }
  })
  vscodeApi.postMessage({ type: 'ready' })
} else if (!isOrca && window.matchMedia) {
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')
  const syncTheme = () => document.documentElement.classList.toggle('dark', darkQuery.matches)
  syncTheme()
  darkQuery.addEventListener?.('change', syncTheme)
}

async function call(key, input = {}) {
  if (isOrca) {
    return window.orca.plugin.request(key, input, {
      timeoutMs: [
        'agent.start',
        'agent.prepare',
        'history.list',
        'orca.preview',
        'sync.bind',
        'sync.now',
      ].includes(key)
        ? 65000
        : 20000,
    })
  }
  if (isVsCode) {
    const timeoutMs = ['orca.preview', 'history.list'].includes(key) ? 65000 : 20000
    return new Promise((resolveReq, rejectReq) => {
      const id = ++rpcSeq
      const timer = setTimeout(() => {
        pendingHost.delete(id)
        rejectReq(Error('扩展请求超时，请稍后重试'))
      }, timeoutMs)
      pendingHost.set(id, { resolve: resolveReq, reject: rejectReq, timer })
      vscodeApi.postMessage({ type: 'rpc', id, method: key, input })
    })
  }
  const timeoutMs = ['agent.start', 'orca.preview', 'history.list'].includes(key) ? 65000 : 20000
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch('/api/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Synapse-Token': webToken,
      },
      body: JSON.stringify({ method: key, input }),
      signal: controller.signal,
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok || !payload?.ok) {
      throw Error(payload?.error || '本机服务请求失败（HTTP ' + res.status + '）')
    }
    return payload.result
  } catch (err) {
    if (err?.name === 'AbortError') throw Error('请求超时，请稍后重试')
    throw err
  } finally {
    clearTimeout(timeout)
  }
}
const readableAgent = (value) =>
  ({ dsh: 'DeepSeek Harness', antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code' })[
    value
  ] || value
function tagClass(tag) {
  if (/^(?:已采纳|采纳|通过|确认|done|accepted)$/i.test(tag)) return 'chip chip-ok'
  if (/^(?:待验证|待定|存疑|待确认|todo|pending)$/i.test(tag)) return 'chip chip-warn'
  if (/^(?:否决|废弃|风险|rejected|dropped)$/i.test(tag)) return 'chip chip-no'
  return 'chip'
}
function parseTagInput(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.append(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } finally {
      ta.remove()
    }
    return ok
  }
}
const renderMarkdown = createMarkdownRenderer({
  onCopy: async (code, btn) => {
    const ok = await copyText(code)
    if (!ok) {
      notify('复制失败，请手动选择复制')
      return
    }
    btn.textContent = '已复制'
    clearTimeout(btn._copyTimer)
    btn._copyTimer = setTimeout(() => {
      if (btn.isConnected) btn.textContent = '复制'
    }, 1800)
  },
  onOpenLink: (url) => {
    if (window.orca?.shell?.openExternal) {
      void window.orca.shell.openExternal({ url }).catch(() => notify('无法打开外部链接'))
    } else if (isVsCode) {
      vscodeApi.postMessage({ type: 'open-external', url })
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  },
})
const el = (tag, text, cls) => {
  const e = document.createElement(tag)
  if (text !== undefined) e.textContent = text
  if (cls) e.className = cls
  return e
}
let timer
function notify(msg) {
  $('toast').textContent = msg
  $('toast').hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => ($('toast').hidden = true), 4200)
}
function guard(fn) {
  return async (...args) => {
    try {
      await fn(...args)
    } catch (e) {
      notify(e.message || String(e))
    }
  }
}
function button(text, fn, cls) {
  const b = el('button', text, cls)
  b.onclick = guard(async () => {
    b.disabled = true
    try {
      await fn()
    } finally {
      b.disabled = false
    }
  })
  return b
}
function input(label, type, value = '', max = 80) {
  const root = el('label', label),
    field = el(type)
  field.value = value
  field.maxLength = max
  root.append(field)
  $('body').append(root)
  return field
}
let disposeImport = null
function resetImport() {
  disposeImport?.()
  disposeImport = null
  $('sheet').classList.remove('importing')
}
const importDialog = createHistoryDialog({
  $,
  call,
  el,
  button,
  guard,
  notify,
  sheet,
  readableAgent,
  getCurrent: () => current,
  setDisposeImport: (fn) => {
    disposeImport = fn
  },
  reveal,
})
function sheet(title) {
  resetImport()
  $('sheet').hidden = false
  $('heading').textContent = title
  $('body').replaceChildren()
  $('body').scrollTop = 0
  return $('body')
}
function closeSheet() {
  resetImport()
  $('sheet').hidden = true
  $('body').replaceChildren()
}
$('close').onclick = closeSheet
let current = null,
  nodes = [],
  visible = [],
  focus = null,
  selected = null,
  revision = -1,
  layoutRevision = 0,
  generation = 0
let vertical = false
const collapsed = new Set(),
  camera = { x: 20, y: 24, k: 1 }
function transform() {
  $('world').style.transform = 'translate(' + camera.x + 'px,' + camera.y + 'px) scale(' + camera.k + ')'
  $('fit').textContent = Math.round(camera.k * 100) + '%'
}
function zoom(k, x = $('canvas').clientWidth / 2, y = $('canvas').clientHeight / 2) {
  k = Math.max(0.08, Math.min(2, k))
  camera.x = x - ((x - camera.x) * k) / camera.k
  camera.y = y - ((y - camera.y) * k) / camera.k
  camera.k = k
  transform()
}
function fit() {
  if (!visible.length) return
  const left = Math.min(...visible.map((n) => n.x)),
    right = Math.max(...visible.map((n) => n.x + CARD_WIDTH))
  const top = Math.min(...visible.map((n) => n.y)),
    bottom = Math.max(...visible.map((n) => n.y + CARD_HEIGHT))
  const w = $('canvas').clientWidth,
    h = $('canvas').clientHeight - 42
  camera.k = Math.max(0.08, Math.min(1, (w - 46) / (right - left), (h - 38) / (bottom - top)))
  camera.x = (w - (right + left) * camera.k) / 2
  camera.y = (h - (bottom + top) * camera.k) / 2
  transform()
}
function center(n) {
  camera.k = Math.max(0.8, Math.min(1, ($('canvas').clientWidth - 32) / CARD_WIDTH))
  camera.x = $('canvas').clientWidth / 2 - (n.x + CARD_WIDTH / 2) * camera.k
  camera.y = ($('canvas').clientHeight - 42) / 2 - (n.y + CARD_HEIGHT / 2) * camera.k
  transform()
}
function layout() {
  vertical = $('canvas').clientWidth < 620
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const rows = new Map()
  let nextRow = 0
  const children = new Map()
  for (const n of nodes) {
    if (!children.has(n.parentId)) children.set(n.parentId, [])
    children.get(n.parentId).push(n)
  }
  function place(node, depth) {
    const kids = children.get(node.id) || []
    for (const kid of kids) place(kid, depth + 1)
    const row = kids.length ? (rows.get(kids[0]) + rows.get(kids.at(-1))) / 2 : nextRow++
    rows.set(node, row)
    node.x ??= vertical ? row * (CARD_WIDTH + 38) : depth * (CARD_WIDTH + 72)
    node.y ??= vertical ? depth * (CARD_HEIGHT + 48) : row * (CARD_HEIGHT + 36)
  }
  for (const n of nodes) if (!byId.has(n.parentId)) place(n, 0)
}
function lines() {
  const byId = new Map(visible.map((n) => [n.id, n]))
  const paths = []
  for (const n of visible) {
    const parent = byId.get(n.parentId)
    if (!parent) continue
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('class', 'wire')
    const x = parent.x + CARD_WIDTH / 2,
      y = parent.y + CARD_HEIGHT
    const x2 = n.x + CARD_WIDTH / 2,
      mid = (y + n.y) / 2
    path.setAttribute(
      'd',
      vertical
        ? 'M ' + x + ' ' + y + ' C ' + x + ' ' + mid + ', ' + x2 + ' ' + mid + ', ' + x2 + ' ' + n.y
        : connectorPath(parent, n),
    )
    paths.push(path)
  }
  $('lines').replaceChildren(...paths)
}
function position(card, n) {
  card.style.transform = 'translate(' + n.x + 'px,' + n.y + 'px)'
}
function render() {
  const scope = conversationThreadScope(nodes, focus)
  const graph = conversationGraphView(scope ? nodes.filter((n) => scope.has(n.id)) : nodes, collapsed)
  visible = graph.cards
  $('focus').textContent = focus ? '全部' : '聚焦'
  $('focus').disabled = !selected && !focus
  $('focus').classList.toggle('active', !!focus)
  $('count').textContent = visible.length + ' / ' + nodes.length + ' 个节点'
  $('empty').hidden = nodes.length > 0
  $('remove').hidden = !current
  $('begin').textContent = current ? '添加第一条问答' : '新建地图'
  $('zoom').hidden = !nodes.length
  $('cards').replaceChildren()
  for (const n of visible) {
    const card = el('article')
    card.tabIndex = 0
    card.dataset.id = n.id
    card.classList.toggle('chosen', n.id === selected)
    position(card, n)
    const meta = el('div', undefined, 'meta')
    meta.append(
      el('span', readableAgent(n.agent), 'tag'),
      el('span', '#' + String(nodes.indexOf(n) + 1).padStart(2, '0')),
    )
    if (n.quoted) {
      meta.lastChild.before(el('span', '含引用'))
      card.title = '点击查看引用、提问和完整回答'
    }
    card.append(meta, el('strong', n.question), el('p', n.answer || '尚未记录回答'))
    if (n.tags?.length) {
      card.classList.add('has-tags')
      const strip = el('div', undefined, 'node-tags')
      for (const tag of n.tags.slice(0, 3)) strip.append(el('span', tag, tagClass(tag)))
      if (n.tags.length > 3) strip.append(el('span', '+' + (n.tags.length - 3), 'chip'))
      card.append(strip)
    }
    card.onkeydown = (e) => {
      if (e.target === card && e.key === 'Enter') guard(detail)(n)
    }
    if (graph.childCounts.get(n.id)) {
      const fold = button(
        collapsed.has(n.id) ? '＋' + graph.descendantCounts.get(n.id) : '−',
        () => {
          if (collapsed.has(n.id)) collapsed.delete(n.id)
          else collapsed.add(n.id)
          render()
        },
        'fold',
      )
      fold.title = collapsed.has(n.id) ? '展开后续问答' : '折叠后续问答'
      card.append(fold)
    }
    $('cards').append(card)
  }
  lines()
  transform()
}
let drag
const canvas = $('canvas')
canvas.onpointerdown = (e) => {
  if (e.button !== 0 || e.target.closest('button,#empty') || drag) return
  if (!$('sheet').hidden) {
    closeSheet()
    return
  }
  const card = e.target.closest('article')
  const node = card && nodes.find((n) => n.id === card.dataset.id)
  const obj = node || camera
  drag = {
    pointer: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    x: obj.x,
    y: obj.y,
    obj,
    card,
    node,
  }
  canvas.setPointerCapture(e.pointerId)
}
canvas.onpointermove = (e) => {
  if (!drag || drag.pointer !== e.pointerId) return
  const d = drag,
    dx = e.clientX - d.startX,
    dy = e.clientY - d.startY
  if (!d.moved && Math.hypot(dx, dy) < 4) return
  d.moved = true
  const scale = d.obj === camera ? 1 : camera.k
  d.obj.x = d.x + dx / scale
  d.obj.y = d.y + dy / scale
  if (d.obj !== camera) {
    position(d.card, d.obj)
    lines()
  } else transform()
}
canvas.onpointerup = guard(async (e) => {
  if (!drag || drag.pointer !== e.pointerId) return
  const d = drag
  drag = null
  if (!d.moved && d.node) return detail(d.node)
  if (d.obj === camera) return
  try {
    await call('map.move', { id: d.obj.id, x: d.obj.x, y: d.obj.y })
  } catch (err) {
    d.obj.x = d.x
    d.obj.y = d.y
    render()
    throw err
  }
})
canvas.onpointercancel = () => {
  if (drag) {
    drag.obj.x = drag.x
    drag.obj.y = drag.y
    drag = null
    render()
  }
}
canvas.onwheel = (e) => {
  e.preventDefault()
  if (!drag)
    zoom(
      camera.k * Math.exp(-e.deltaY * 0.0015),
      e.clientX,
      e.clientY - canvas.getBoundingClientRect().top,
    )
}
$('in').onclick = () => zoom(camera.k * 1.22)
$('out').onclick = () => zoom(camera.k / 1.22)
$('fit').onclick = fit
$('focus').onclick = () => {
  focus = focus ? null : selected
  render()
  fit()
}
$('reset').onclick = guard(async () => {
  if (current) {
    await call('map.reset', { mapId: current })
    await refresh(current, true)
  }
})
async function refresh(id = current, recenter = false, quiet = false) {
  const seq = ++generation
  const maps = await call('map.list')
  if (seq !== generation) return
  const next = maps.find((m) => m.id === id) || maps[0]
  const graph =
    next &&
    (!quiet || next.id !== current || next.rev !== revision || (next.layoutRev ?? 0) !== layoutRevision)
      ? await call('map.read', { mapId: next.id })
      : null
  if (seq !== generation || (quiet && (drag || !$('sheet').hidden))) return
  $('maps').replaceChildren(...maps.map((m) => new Option(m.title, m.id)))
  if (!maps.length) $('maps').add(new Option('暂无地图', ''))
  $('maps').value = next?.id || ''
  void guard(refreshJobs)(next?.id)
  if (isOrca) void guard(refreshSyncBar)(next?.id)
  if (!graph && next) return
  if (next?.id !== current) {
    collapsed.clear()
    focus = selected = null
    $('query').value = ''
    $('results').hidden = true
    recenter = true
  }
  current = next?.id || null
  nodes = graph?.nodes || []
  revision = graph?.map.rev ?? -1
  const nextLayoutRevision = graph?.map.layoutRev ?? 0
  const layoutChanged = nextLayoutRevision !== layoutRevision
  layoutRevision = nextLayoutRevision
  const ids = new Set(nodes.map((n) => n.id))
  if (focus && !ids.has(focus)) {
    focus = null
    recenter = true
  }
  if (selected && !ids.has(selected)) selected = null
  for (const id of collapsed) if (!ids.has(id)) collapsed.delete(id)
  layout()
  render()
  // Preserve the local zoom and pan unless a remote layout moved every card off screen.
  if (layoutChanged && visible.length && !recenter) {
    const w = canvas.clientWidth,
      h = canvas.clientHeight
    recenter = !visible.some((n) => {
      const x = camera.x + n.x * camera.k,
        y = camera.y + n.y * camera.k
      return x < w && x + CARD_WIDTH * camera.k > 0 && y < h && y + CARD_HEIGHT * camera.k > 0
    })
  }
  if (recenter) {
    fit()
    if (visible.length && camera.k < 0.5) center(visible[0])
  }
}
$('maps').onchange = guard(() => {
  closeSheet()
  return refresh($('maps').value)
})
$('refresh').onclick = guard(() => refresh())
function createMap(after) {
  const root = sheet('新建地图')
  const name = input('地图名称', 'input')
  name.placeholder = '例如：研究方案对比'
  root.append(
    el('p', '此处创建的地图对接入此服务的 Agent 可见。'),
    button(
      '创建地图',
      async () => {
        const m = await call('map.create', { title: name.value })
        closeSheet()
        await refresh(m.id)
        if (after) await after()
      },
      'primary',
    ),
  )
  name.focus()
}
$('newMap').onclick = () => createMap()
$('remove').onclick = () => {
  const mapId = current,
    rev = revision
  const title = $('maps').selectedOptions[0].textContent
  const root = sheet('删除共享地图')
  root.append(
    el(
      'p',
      '将永久删除「' + title + '」下的全部节点和布局。原会话不受影响，其他 Agent 已读到的内容无法撤回。',
    ),
  )
  const confirm = input('输入完整地图名称确认', 'input')
  root.append(
    button(
      '永久删除这张地图',
      async () => {
        await call('map.remove', { mapId, title: confirm.value, rev })
        closeSheet()
        await refresh(null, true)
      },
      'danger',
    ),
  )
}
$('begin').onclick = () => (current ? compose() : createMap(() => compose()))
$('beginImport').onclick = guard(() => importDialog())
$('add').onclick = () => compose()
function compose(parent = null) {
  if (!current) return createMap(() => compose())
  const mapId = parent?.mapId ?? current
  const root = sheet(parent ? '添加手记节点' : '新增根节点')
  if (parent) root.append(el('p', parent.question))
  const question = input('问题', 'textarea', '', 16000)
  question.rows = 3
  const answer = input('回答或笔记（可选）', 'textarea', '', 64000)
  answer.rows = 5
  root.append(
    button(
      '保存到地图',
      async () => {
        const saved = await call('map.add', {
          mapId,
          parentId: parent?.id ?? null,
          question: question.value,
          answer: answer.value,
        })
        await reveal(saved)
      },
      'primary',
    ),
  )
  question.focus()
}
function clearBranchFilters() {
  focus = null
  collapsed.clear()
}
async function reveal(saved) {
  closeSheet()
  clearBranchFilters()
  selected = saved.id
  await refresh(saved.mapId)
  const n = nodes.find((n) => n.id === selected)
  if (n) center(n)
}
function editNode(n) {
  const root = sheet('编辑节点 · ' + readableAgent(n.agent))
  if (n.imported) root.append(el('p', '修改仅更新本机地图，不会改动原会话。'))
  const question = input('问题', 'textarea', n.question, 16000)
  question.rows = 3
  const answer = input('回答或笔记（可选）', 'textarea', n.answer, 64000)
  answer.rows = 7
  const tags = input('标签（每行一个，最多 8 个）', 'textarea', (n.tags || []).join('\n'), 220)
  tags.rows = Math.min(8, Math.max(3, (n.tags?.length || 0) + 1))
  // Compare the actual input values (textareas normalize line endings).
  const initial = { question: question.value, answer: answer.value, tags: tags.value }
  tags.placeholder = '已采纳\n待验证\n核心结论'
  const actions = el('div', undefined, 'row')
  actions.append(
    button('取消', () => detail(n)),
    button(
      '保存修改',
      async () => {
        const patch = {}
        if (question.value !== initial.question) patch.question = question.value
        if (answer.value !== initial.answer) patch.answer = answer.value
        if (tags.value !== initial.tags) patch.tags = parseTagInput(tags.value)
        if (!Object.keys(patch).length) return detail(n)
        if (!n.version) throw Error('当前服务未提供节点版本，请更新服务后重新打开节点')
        const saved = await call('map.edit', { id: n.id, expectedVersion: n.version, ...patch })
        await refresh(saved.mapId)
        await detail(saved)
        notify('已保存节点修改')
      },
      'primary',
    ),
  )
  root.append(actions)
  question.focus()
}
function deleteNode(n) {
  const expectedRev = revision
  const scope = conversationThreadScope(nodes, n.id)
  const descCount = Math.max(0, (scope?.size || 1) - 1)
  const root = sheet(descCount ? '删除节点或分支' : '删除节点')
  const preview = n.question.length > 120 ? n.question.slice(0, 120) + '…' : n.question
  root.append(
    el(
      'p',
      descCount
        ? '该节点下方还有 ' + descCount + ' 个后续节点。请选择删除方式（原会话不受影响）。'
        : '将从此地图中永久删除该节点，操作无法撤销。原会话不受影响。',
    ),
    el('div', preview, 'preview'),
  )
  async function runRemove(cascade) {
    const result = await call('map.removeNode', { id: n.id, cascade, expectedRev })
    selected = result.fallbackId || null
    closeSheet()
    await refresh(result.mapId)
    if (selected) {
      const fallback = nodes.find((item) => item.id === selected)
      if (fallback) center(fallback)
    }
    notify(result.removed > 1 ? '已删除此分支（共 ' + result.removed + ' 个节点）' : '已删除该节点')
  }
  if (descCount) {
    root.append(
      button('删除此节点及后续分支（共 ' + (descCount + 1) + ' 个）', () => runRemove(true), 'danger'),
      button('仅删除此节点，子节点上移', () => runRemove(false)),
      button('取消', () => detail(n)),
    )
  } else {
    const actions = el('div', undefined, 'row')
    actions.append(
      button('取消', () => detail(n)),
      button('永久删除该节点', () => runRemove(false), 'danger'),
    )
    root.append(actions)
  }
}
async function detail(node) {
  selected = node.id
  render()
  const n = await call('map.turn', { id: node.id })
  if (selected !== node.id) return
  const root = sheet('问答详情 · ' + readableAgent(n.agent))
  const agentRow = isOrca
    ? (() => {
        const bar = el('div', undefined, 'row detail-actions')
        bar.append(
          button('继续追问', () => agentDialog(n, { mode: 'auto' }), 'primary'),
          button('开新分支', () => agentDialog(n, { mode: 'branch' }), 'branch-btn'),
        )
        return [bar]
      })()
    : []
  const row = el('div', undefined, 'row detail-actions')
  row.append(
    button('聚焦此分支', () => {
      closeSheet()
      focus = n.id
      render()
      fit()
    }),
    button('＋ 添加手记', () => compose(n), isOrca ? undefined : 'primary'),
  )
  const ops = el('div', undefined, 'row detail-actions')
  ops.append(
    button('编辑', () => editNode(n)),
    button('复制', async () => {
      const text = n.answer ? n.question + '\n\n' + n.answer : n.question
      notify((await copyText(text)) ? '已复制问答原文' : '复制失败，请手动选择复制')
    }),
    button('删除', () => deleteNode(n), 'subtle-danger'),
  )
  const tagBar = el('div', undefined, 'tag-bar')
  const currentTags = n.tags || []
  for (const tag of currentTags) {
    const chip = button(
      tag + ' ×',
      async () => {
        const updated = await call('map.tag', { id: n.id, remove: [tag] })
        await refresh(updated.mapId)
        await detail(updated)
      },
      tagClass(tag),
    )
    chip.title = '点击移除标签'
    tagBar.append(chip)
  }
  for (const preset of ['已采纳', '待验证', '否决']) {
    if (currentTags.includes(preset)) continue
    const addChip = button(
      '＋ ' + preset,
      async () => {
        const updated = await call('map.tag', { id: n.id, add: [preset] })
        await refresh(updated.mapId)
        await detail(updated)
      },
      'chip chip-add',
    )
    tagBar.append(addChip)
  }
  const answerEl = n.answer ? el('div', undefined, 'md') : el('p', '尚未记录回答')
  if (n.answer) answerEl.append(renderMarkdown(n.answer))
  const attachActions = isOrca
    ? (() => {
        const bar = el('div', undefined, 'row detail-actions')
        bar.append(
          button('在此处同步当前会话', () => syncDialog(n)),
          button('在此处接入 Orca 问答', () => importDialog(n)),
        )
        return [bar]
      })()
    : [button('在此处接入本机会话问答', () => importDialog(n))]
  root.append(
    ...agentRow,
    row,
    ops,
    el('div', n.question, 'full question'),
    tagBar,
    answerEl,
    ...attachActions,
  )
}
async function mcpInfoDialog() {
  const root = sheet('本机共享 · MCP 服务')
  const pending = el('p', '正在读取本机 MCP 配置…')
  root.append(pending)
  const info = await call('mcp.info')
  if (!pending.isConnected) return
  root.replaceChildren()
  const dbCard = el('section', undefined, 'mcp-card')
  const dbHead = el('div', undefined, 'mcp-head')
  dbHead.append(
    el('strong', '共享数据库'),
    button('复制路径', async () => {
      notify((await copyText(info.dbPath)) ? '已复制数据库路径' : '复制失败')
    }),
  )
  dbCard.append(dbHead, el('code', info.dbPath, 'mcp-path'))

  const cfgCard = el('section', undefined, 'mcp-card')
  const cfgHead = el('div', undefined, 'mcp-head')
  cfgHead.append(
    el('strong', '外部客户端 MCP 配置'),
    button(
      '复制配置',
      async () => {
        notify((await copyText(info.configJson)) ? '已复制 MCP JSON 配置' : '复制失败')
      },
      'primary',
    ),
  )
  const cfgPre = el('pre', undefined, 'mcp-pre')
  cfgPre.append(el('code', info.configJson))
  cfgCard.append(
    cfgHead,
    el(
      'p',
      (isOrca ? 'Orca 内已自动注册，无需重复添加。' : '') +
        '将以下配置合并到支持 mcpServers 的客户端，即可共享本机地图。',
    ),
    cfgPre,
  )

  const toolsCard = el('section', undefined, 'mcp-card')
  toolsCard.append(el('strong', '已注册工具（' + info.tools.length + ' 个）'))
  const toolList = el('div', undefined, 'mcp-tools')
  for (const t of info.tools) {
    const item = el('div', undefined, 'mcp-tool')
    const top = el('div', undefined, 'mcp-tool-top')
    top.append(
      el('code', t.name),
      el('span', t.mode, 'chip ' + (t.mode === '写' ? 'chip-warn' : 'chip-ok')),
    )
    item.append(top, el('div', t.desc, 'hist-meta'))
    toolList.append(item)
  }
  toolsCard.append(toolList)

  const promptCard = el('section', undefined, 'mcp-card')
  promptCard.append(el('strong', '常用协作提示词'))
  for (const p of info.prompts) {
    const box = el('div', undefined, 'preview mcp-prompt')
    const head = el('div', undefined, 'mcp-head')
    head.append(
      el('strong', p.title),
      button('复制', async () => {
        notify((await copyText(p.text)) ? '已复制提示词' : '复制失败')
      }),
    )
    box.append(head, el('p', p.text))
    promptCard.append(box)
  }
  root.append(dbCard, cfgCard, toolsCard, promptCard)
}
if (!isOrca) {
  $('empty').querySelector('p').textContent =
    '添加第一条问答，或从本机导入会话。已连接的 Agent 可通过 MCP 读写地图。'
}
$('mcpInfo').onclick = guard(() => mcpInfoDialog())
$('import').onclick = guard(() => importDialog())
let searchTimer
$('query').oninput = () => {
  clearTimeout(searchTimer)
  const query = $('query').value.trim(),
    mapId = current
  $('results').hidden = true
  if (!query || !mapId) return
  searchTimer = setTimeout(
    guard(async () => {
      const result = await call('map.search', { query, mapId, offset: 0 })
      if (query !== $('query').value.trim() || mapId !== current) return
      $('results').replaceChildren(
        ...result.map((n) =>
          button(n.question, async () => {
            $('query').value = ''
            $('results').hidden = true
            await reveal({ ...n, mapId })
            await detail(n)
          }),
        ),
      )
      if (!result.length) $('results').textContent = '未找到匹配问答'
      $('results').hidden = false
    }),
    200,
  )
}
window.onkeydown = (e) => {
  if (e.key === 'Escape') {
    closeSheet()
    $('results').hidden = true
  }
}
let resizeTimer
window.onresize = () => {
  clearTimeout(resizeTimer)
  resizeTimer = setTimeout(
    guard(async () => {
      if (!drag && current && vertical !== $('canvas').clientWidth < 620) await refresh(current, true)
    }),
    120,
  )
}

const refreshWhenIdle = guard(async () => {
  if (!document.hidden && !drag && $('sheet').hidden && !document.querySelector('select:active'))
    await refresh(current, false, true)
})
guard(async () => {
  const params = new URLSearchParams(window.location.search)
  const initialMap = params.get('map') || null
  const initialNode = params.get('node') || null
  await refresh(initialMap)
  if (initialNode) {
    const target = nodes.find((n) => n.id === initialNode)
    if (target) {
      center(target)
      await detail(target)
    }
  }
  setInterval(refreshWhenIdle, 4000)
})()

async function agentDialog(node, { mode = 'auto' } = {}) {
  const forceBranch = mode === 'branch'
  const root = sheet(forceBranch ? '开新分支 · 新建会话' : '继续追问')
  const pending = el(
    'p',
    forceBranch ? '正在读取当前工作区可用的 Agent…' : '正在检查可用 Agent 与原会话状态…',
  )
  root.append(pending)
  const retry = () => button('重新读取 Agent 列表', () => agentDialog(node, { mode }))
  let options
  try {
    options = await call('agent.choices', forceBranch ? {} : { parentId: node.id })
  } catch (error) {
    if (pending.isConnected) {
      pending.textContent = error.message || '读取 Agent 列表失败'
      root.append(retry())
    }
    return
  }
  if (!pending.isConnected) return
  pending.textContent = '工作区 · ' + options.workspace
  if (!options.agents.length) {
    pending.textContent = '当前工作区没有可用的 Agent，请检查 Orca 的 Agent 设置。'
    root.append(retry())
    return
  }
  const continuation = options.continuation || null
  const canContinue = !forceBranch && Boolean(continuation?.available)
  let modeSelect = null
  let continueHint = null
  if (canContinue) {
    modeSelect = input('发送方式', 'select')
    modeSelect.add(
      new Option(
        '在原会话继续（' +
          readableAgent(continuation.agent) +
          ' · #' +
          continuation.sessionId.slice(-8) +
          '）',
        'continue',
        true,
        true,
      ),
    )
    modeSelect.add(new Option('新建会话开分支（携带上下文）', 'branch'))
    continueHint = el(
      'div',
      '将直接追加到原聊天（#' +
        continuation.sessionId.slice(-8) +
        '），保留原对话完整上下文，无需重复发送历史问答。',
      'agent-hint live',
    )
    root.append(continueHint)
  } else if (!forceBranch && continuation?.reason) {
    root.append(el('div', continuation.reason, 'agent-hint'))
  }
  const branchControls = el('div')
  const preferredAgent =
    [continuation?.agent, node.agent].find((id) => id && options.agents.some((a) => a.id === id)) || null
  const choicesLabel = el('label', '新建 Orca 聊天')
  const choices = el('select')
  for (const a of options.agents)
    choices.add(new Option(a.name, a.id, false, preferredAgent ? a.id === preferredAgent : a.default))
  choicesLabel.append(choices)
  const depthLabel = el('label', '继承范围 · 沿当前节点向上')
  const depth = el('select')
  for (const n of [1, 3, 6, 12, 40])
    depth.add(new Option(n === 1 ? '仅当前节点' : '最近 ' + n + ' 轮', n, false, n === 6))
  depthLabel.append(depth)
  branchControls.append(choicesLabel, depthLabel)
  root.append(branchControls)
  const question = input(forceBranch ? '新分支的问题' : '你的追问', 'textarea', '', 4000)
  question.rows = 4
  const pre = el('div')
  const reset = () => pre.replaceChildren()
  const syncModeUi = () => {
    const isContinue = canContinue && modeSelect.value === 'continue'
    branchControls.hidden = isContinue
    if (continueHint) continueHint.hidden = !isContinue
    question.placeholder = isContinue
      ? '希望原会话里的 Agent 接着做什么？'
      : forceBranch
        ? '想从当前节点分叉探索什么？'
        : '希望这个 Agent 接着做什么？'
    reset()
  }
  if (modeSelect) modeSelect.onchange = syncModeUi
  choices.onchange = depth.onchange = question.oninput = reset
  syncModeUi()
  root.append(
    button(
      '预览将发送的内容',
      async () => {
        const selectedMode = canContinue ? modeSelect.value : 'branch'
        const selectedAgent = selectedMode === 'continue' ? continuation.agent : choices.value
        const req = {
          agent: selectedAgent,
          workspaceId: options.workspaceId,
          parentId: node.id,
          limit: Number(depth.value),
          question: question.value,
          mode: selectedMode,
        }
        const p = await call('agent.prepare', req)
        const currentMode = canContinue ? modeSelect.value : 'branch'
        const currentAgent = currentMode === 'continue' ? continuation.agent : choices.value
        if (
          !pre.isConnected ||
          req.question !== question.value ||
          req.agent !== currentAgent ||
          req.mode !== currentMode ||
          req.limit !== Number(depth.value)
        )
          return
        const isContinue = p.mode === 'continue'
        const text = el('details', undefined, 'preview')
        const formatted = el('div', undefined, 'md prompt-preview')
        const raw = el('div', p.prompt, 'full')
        raw.hidden = true
        const toggle = button('查看 Markdown 原文', () => {
          raw.hidden = !raw.hidden
          formatted.hidden = !raw.hidden
          toggle.textContent = raw.hidden ? '查看 Markdown 原文' : '查看排版'
        })
        text.ontoggle = () => {
          if (text.open && !formatted.hasChildNodes()) formatted.append(renderMarkdown(p.prompt))
        }
        text.append(
          el(
            'summary',
            isContinue
              ? p.agentName + ' · 原会话 #' + p.sessionId.slice(-8) + ' · 查看发送内容'
              : p.agentName + ' · ' + p.count + ' 轮 · 查看发送全文',
          ),
          toggle,
          formatted,
          raw,
        )
        const warning = el(
          'p',
          isContinue
            ? '将在原聊天（#' +
                p.sessionId.slice(-8) +
                '）直接追加本条追问，可能消耗额度并使用工作区权限。最终回答将自动写入共享地图。'
            : (p.omitted ? '已省略更早的轮次。' : '') +
                (p.truncated ? '当前节点超长，已截断。' : '') +
                '将在「' +
                p.workspace +
                '」新开聊天，可能消耗额度并使用工作区权限。最终回答将自动写入共享地图。',
        )
        const send = button(
          isContinue ? '确认追加到原会话（' + p.agentName + '）' : '确认发送给 ' + p.agentName,
          async () => {
            if (!pre.isConnected) return
            const status = el(
              'p',
              isContinue
                ? '正在向原会话（' + p.agentName + '）发送追问，请勿重复发送…'
                : '正在启动 ' + p.agentName + '，请勿重复发送…',
            )
            root.replaceChildren(status)
            try {
              await call('agent.start', { id: p.id })
              if (status.isConnected) closeSheet()
            } catch (err) {
              if (status.isConnected)
                status.textContent = isContinue
                  ? '请检查任务状态和 Orca 原聊天，避免重复发送。'
                  : '请检查任务状态和 Orca 新聊天，避免重复发送。'
              throw err
            } finally {
              await refreshJobs(current)
            }
          },
          'primary',
        )
        pre.replaceChildren(text, warning, send)
        send.scrollIntoView({ block: 'nearest' })
      },
      'primary',
    ),
    pre,
  )
  question.focus()
}
let jobSeq = 0,
  jobSignature = ''
async function refreshJobs(mapId) {
  const seq = ++jobSeq
  const list = $('jobs')
  const jobs = mapId ? await call('agent.jobs', { mapId }) : []
  if (seq !== jobSeq || (mapId && mapId !== current)) return
  const sig = JSON.stringify([mapId, jobs])
  if (sig === jobSignature) return
  jobSignature = sig
  list.hidden = !jobs.length
  list.replaceChildren()
  const labels = {
    launching: '启动中',
    sending: '发送中',
    waiting: '等待回答',
    done: '已接回',
    failed: '未接回',
  }
  for (const job of jobs) {
    const item = el('div', undefined, 'job')
    const line = el('div', undefined, 'row')
    const state = el('strong', readableAgent(job.agent) + ' · ' + labels[job.state])
    line.append(state)
    if (job.nodeId)
      line.append(
        button('查看', async () => {
          await reveal({ id: job.nodeId, mapId })
          const node = nodes.find((n) => n.id === job.nodeId)
          if (node) await detail(node)
        }),
      )
    if (job.state === 'waiting') {
      line.append(
        button('停止接回', () => {
          const root = sheet('停止自动接回')
          root.append(
            el('p', '原聊天会继续运行。停止后，本次回答不会再自动保存到地图。'),
            button(
              '确认停止接回',
              async () => {
                await call('agent.dismiss', { id: job.id })
                closeSheet()
                await refreshJobs(current)
              },
              'danger',
            ),
          )
        }),
      )
    } else if (['failed', 'done'].includes(job.state)) {
      line.append(
        button('×', async () => {
          await call('agent.dismiss', { id: job.id })
          await refreshJobs(current)
        }),
      )
    }
    item.append(line, el('div', job.question, 'job-question'))
    if (job.note) item.append(el('div', job.note, 'job-note'))
    list.append(item)
  }
}

let syncSeq = 0,
  syncSignature = ''
function shortTime(ms) {
  if (!ms) return ''
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
async function refreshSyncBar(mapId) {
  const bar = $('syncBar')
  if (!isOrca || !mapId) {
    syncSignature = ''
    bar.hidden = true
    bar.replaceChildren()
    return
  }
  const seq = ++syncSeq
  let bindings
  try {
    bindings = await call('sync.list', { mapId })
  } catch {
    return
  }
  if (seq !== syncSeq || mapId !== current) return
  const activeCount = bindings.filter((b) => b.autoSync).length
  const sig = JSON.stringify([mapId, bindings.length, activeCount])
  if (sig === syncSignature) return
  syncSignature = sig
  bar.hidden = false
  bar.replaceChildren()
  const status = el(
    'span',
    !bindings.length
      ? '未关联 Orca 对话'
      : activeCount
        ? '● 自动追更 · ' + bindings.length + ' 个会话'
        : '已关联 ' + bindings.length + ' 个会话（已暂停）',
    'sync-status' + (activeCount ? ' live' : ''),
  )
  if (!bindings.length) {
    bar.append(
      status,
      button('关联当前会话', () => syncDialog()),
    )
    return
  }
  const syncNowBtn = button('立即同步', async () => {
    syncNowBtn.disabled = true
    try {
      const res = await call('sync.now', { mapId })
      await refresh(mapId)
      if (res.added > 0 && res.id) {
        const target = nodes.find((n) => n.id === res.id)
        if (target) center(target)
      }
      if (res.errors?.length) {
        notify(
          (res.added ? '已同步 ' + res.added + ' 条新问答，' : '') +
            res.errors.length +
            ' 个会话读取失败，可在管理中查看',
        )
      } else if (res.added > 0) {
        notify('已同步 ' + res.added + ' 条新问答')
      } else if (res.working) {
        notify('已是最新，当前回复完成后将自动同步')
      } else {
        notify('所有已关联会话均为最新')
      }
    } finally {
      if (syncNowBtn.isConnected) syncNowBtn.disabled = false
    }
  })
  bar.append(
    status,
    syncNowBtn,
    button('管理', () => syncDialog()),
  )
}
async function syncDialog(parent = null) {
  if (!current) return createMap(() => syncDialog(parent))
  const mapId = parent?.mapId ?? current
  const root = sheet(parent ? '同步会话到此节点' : '会话同步 · 实时追更')
  let loadSeq = 0
  let autoEnabled = true
  async function load() {
    const seq = ++loadSeq
    root.replaceChildren(el('p', '正在读取当前工作区的 Orca 对话…'))
    const [bindings, liveResult] = await Promise.all([
      call('sync.list', { mapId }).catch(() => []),
      call('history.list', { live: true }).catch((error) => ({
        error: error.message || '读取活跃会话失败',
      })),
    ])
    if (seq !== loadSeq || !root.isConnected) return
    root.replaceChildren()
    if (parent) {
      root.append(
        el(
          'p',
          '新问答将作为分支追加到「' +
            (parent.question.length > 60 ? parent.question.slice(0, 60) + '…' : parent.question) +
            '」下方。',
        ),
      )
    } else {
      root.append(el('p', '仅同步你主动关联的会话；已同步内容保存在本机共享地图中。'))
    }
    const boundBySession = new Map(bindings.map((b) => [b.sessionId, b]))
    if (bindings.length) {
      const boundSec = el('section', undefined, 'sync-section')
      const head = el('div', undefined, 'sync-section-head')
      head.append(
        el('strong', '已关联到此地图（' + bindings.length + '）'),
        button('全部同步', async () => {
          const res = await call('sync.now', { mapId })
          await refresh(mapId)
          notify(
            res.added > 0
              ? '已同步 ' + res.added + ' 条新问答'
              : res.working
                ? '已是最新，进行中的轮次完成后将自动同步'
                : '已是最新',
          )
          await load()
        }),
      )
      boundSec.append(head)
      for (const b of bindings) {
        const card = el('div', undefined, 'sync-item')
        const tags = el('div', undefined, 'hist-tags')
        tags.append(
          el('span', readableAgent(b.agent), 'tag'),
          el('span', b.autoSync ? '自动追更中' : '已暂停', 'chip ' + (b.autoSync ? 'chip-ok' : '')),
          el('span', '#' + b.sessionId.slice(-8)),
        )
        const metaParts = [
          b.lastSyncedAt ? '上次同步 ' + shortTime(b.lastSyncedAt) : '',
          b.anchorParentId ? '挂载在分支下' : '挂载在根节点',
        ].filter(Boolean)
        const ops = el('div', undefined, 'row')
        ops.append(
          button('立即同步', async () => {
            const res = await call('sync.now', { bindingId: b.id })
            await refresh(mapId)
            notify(
              res.added > 0
                ? '已同步 ' + res.added + ' 条新问答'
                : res.working
                  ? '暂无已完成的新问答，当前回复完成后将自动同步'
                  : '已是最新',
            )
            await load()
          }),
          button(b.autoSync ? '暂停自动' : '开启自动', async () => {
            await call('sync.toggle', { id: b.id, autoSync: !b.autoSync })
            await refreshSyncBar(mapId)
            await load()
          }),
        )
        if (b.lastNodeId) {
          ops.append(
            button('定位末节点', async () => {
              await reveal({ id: b.lastNodeId, mapId })
            }),
          )
        }
        ops.append(
          button(
            '解绑',
            async () => {
              await call('sync.unbind', { id: b.id })
              notify('已解除会话关联（已导入节点保留）')
              await refreshSyncBar(mapId)
              await load()
            },
            'subtle-danger',
          ),
        )
        card.append(tags, el('strong', b.title))
        if (metaParts.length) card.append(el('div', metaParts.join(' · '), 'hist-meta'))
        if (b.note) card.append(el('div', b.note, 'sync-note'))
        card.append(ops)
        boundSec.append(card)
      }
      root.append(boundSec)
    }

    const liveSec = el('section', undefined, 'sync-section')
    const liveHead = el('div', undefined, 'sync-section-head')
    liveHead.append(
      el('strong', '当前工作区的活跃 Orca 对话'),
      button('刷新列表', () => load()),
    )
    const autoLabel = el('label', undefined, 'sync-check')
    const autoBox = el('input')
    autoBox.type = 'checkbox'
    autoBox.checked = autoEnabled
    autoBox.onchange = () => {
      autoEnabled = autoBox.checked
    }
    autoLabel.append(autoBox, el('span', '关联后持续自动同步新问答'))
    liveSec.append(liveHead, autoLabel)
    if (liveResult.error) {
      liveSec.append(el('p', liveResult.error))
    } else if (!liveResult.sessions?.length) {
      liveSec.append(el('p', '当前工作区暂无活跃 Orca 对话。你也可以通过「导入会话」选择历史记录。'))
    } else {
      for (const s of liveResult.sessions) {
        const card = el('div', undefined, 'sync-item')
        const tags = el('div', undefined, 'hist-tags')
        tags.append(
          el('span', readableAgent(s.agent), 'tag'),
          el('span', s.running ? '进行中' : '已完成', 'chip ' + (s.running ? 'chip-warn' : '')),
          el('span', '#' + s.id.slice(-8)),
        )
        const ops = el('div', undefined, 'row')
        const existing = boundBySession.get(s.id)
        if (existing) {
          ops.append(
            el('span', '已关联到此地图', 'chip chip-ok'),
            button('立即同步', async () => {
              const res = await call('sync.now', { bindingId: existing.id })
              await refresh(mapId)
              notify(
                res.added > 0
                  ? '已同步 ' + res.added + ' 条新问答'
                  : res.working
                    ? '已是最新，进行中的轮次完成后将自动同步'
                    : '已是最新',
              )
              await load()
            }),
          )
        } else {
          ops.append(
            button(
              parent ? '同步到此节点' : '关联并同步',
              async () => {
                const res = await call('sync.bind', {
                  mapId,
                  sessionId: s.id,
                  agent: s.agent,
                  title: s.title,
                  parentId: parent?.id ?? null,
                  autoSync: autoBox.checked,
                })
                await refresh(mapId)
                await refreshSyncBar(mapId)
                if (res.added > 0 && res.id) {
                  await reveal({ id: res.id, mapId })
                  notify(
                    '已同步 ' +
                      res.added +
                      ' 条新问答' +
                      (autoBox.checked ? '，后续新回复将自动追加' : ''),
                  )
                } else {
                  closeSheet()
                  notify(
                    res.working
                      ? '已关联会话，待本轮回答完成后将自动同步'
                      : '已关联会话，当前暂无可新增问答',
                  )
                }
              },
              'primary',
            ),
          )
        }
        card.append(tags, el('strong', s.title), ops)
        liveSec.append(card)
      }
    }
    root.append(liveSec)
  }
  await load()
}
