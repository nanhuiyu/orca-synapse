'use strict'
// Factory receiving explicit panel helpers and lifecycle hooks.
function createHistoryDialog({
  $,
  call,
  el,
  button,
  guard,
  notify,
  sheet,
  readableAgent,
  getCurrent,
  setDisposeImport,
  reveal,
}) {
  return async function importDialog(parent = null) {
    const root = sheet('导入会话')
    $('sheet').classList.add('importing')
    const wrapper = el('div', undefined, 'history')
    root.append(wrapper)
    const mapAtOpen = getCurrent()
    const chosen = new Map()
    const previews = new Map()
    let generation = 0,
      scope,
      live = false,
      agent = '',
      query = '',
      pageSize = 30,
      catalog
    function release(items) {
      const tokens = items.map((p) => p?.token).filter(Boolean)
      if (tokens.length) void call('orca.release', { tokens }).catch(() => {})
    }
    setDisposeImport(() => {
      generation++
      release([...previews.values()])
      previews.clear()
    })
    function replace(...items) {
      wrapper.replaceChildren(...items)
      root.scrollTop = 0
    }
    function dropdown(name, rows, value) {
      const select = el('select')
      select.setAttribute('aria-label', name)
      for (const [id, text] of rows) select.add(new Option(text, id, false, id === value))
      return select
    }
    function date(ms) {
      if (!ms) return '时间未知'
      return new Date(ms).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        year: 'numeric',
        hour12: false,
      })
    }
    async function load() {
      const seq = ++generation
      replace(el('p', '正在读取会话目录…'))
      try {
        const params = { live }
        if (scope !== undefined) params.workspaceId = scope
        const data = await call('history.list', params)
        if (seq !== generation || !wrapper.isConnected) return
        catalog = data
        for (const s of data.sessions) if (chosen.has(s.key)) chosen.set(s.key, s)
        if (!live) scope = data.scope
        pageSize = 30
        browse()
      } catch (e) {
        if (seq !== generation) return
        const actions = [el('p', e.message), button('重试', load)]
        if (catalog?.mode !== 'local') {
          actions.push(
            button(live ? '返回历史会话' : '查看当前会话', () => {
              live = !live
              return load()
            }),
          )
        }
        replace(...actions)
      }
    }
    function browse() {
      generation++
      wrapper.classList.add('browsing')
      const localOnly = catalog.mode === 'local'
      const tabs = el('div', undefined, 'row hist-tabs')
      if (localOnly) {
        tabs.append(el('div', '本机会话日志（Codex / Claude Code / DeepSeek Harness）', 'hist-meta'))
      } else {
        for (const [mode, name] of [
          [false, '智能体会话历史'],
          [true, '当前会话'],
        ]) {
          const tab = button(
            name,
            () => {
              live = mode
              agent = query = ''
              return load()
            },
            live === mode ? 'active' : '',
          )
          tab.setAttribute('aria-pressed', String(live === mode))
          tabs.append(tab)
        }
      }
      const options = el('div', undefined, 'row')
      const spaces = catalog.workspaces
      const workspace = dropdown(
        '工作区',
        [
          ['', '全部工作区'],
          ...spaces.map((w) => [w.id, (w.id === catalog.currentWorkspace ? '当前 · ' : '') + w.name]),
        ],
        catalog.scope,
      )
      workspace.disabled = live
      workspace.onchange = guard(() => {
        scope = workspace.value
        agent = query = ''
        return load()
      })
      const agents = [...new Set(catalog.sessions.map((s) => s.agent))].sort()
      if (!agents.includes(agent)) agent = ''
      const filter = dropdown(
        '智能体',
        [['', '全部 Agent'], ...agents.map((a) => [a, readableAgent(a)])],
        agent,
      )
      options.append(workspace, filter)
      const searchRow = el('div', undefined, 'row')
      const search = el('input')
      search.type = 'search'
      search.placeholder = '搜索标题、分支或编号'
      search.value = query
      search.setAttribute('aria-label', '搜索会话')
      const refreshButton = button('刷新', () => {
        for (const item of previews.values()) release([item])
        previews.clear()
        return load()
      })
      refreshButton.style.flex = 'none'
      searchRow.append(search, refreshButton)
      const count = el('div', undefined, 'hist-meta')
      const items = el('div', undefined, 'hist-items')
      const bottom = el('div', undefined, 'hist-bottom row')
      const next = button('预览所选', review, 'primary')
      const clear = el('button', '清空选择')
      clear.onclick = () => {
        chosen.clear()
        release([...previews.values()])
        previews.clear()
        renderList()
      }
      bottom.append(clear, next)
      function update() {
        next.disabled = !chosen.size
        clear.disabled = !chosen.size
        next.textContent = chosen.size ? '预览所选 · ' + chosen.size : '请选择会话'
      }
      function renderList() {
        const q = query.toLowerCase().trim()
        const rows = catalog.sessions.filter(
          (s) =>
            (!agent || s.agent === agent) &&
            [s.title, s.agent, s.id, s.branch, readableAgent(s.agent)]
              .join(' ')
              .toLowerCase()
              .includes(q),
        )
        count.textContent =
          rows.length +
          ' 个会话' +
          (catalog.truncated
            ? catalog.scope
              ? ' · 仅显示此工作区最近 200 条'
              : ' · 仅最近 200 条，可切换工作区查找'
            : ' · 按最近更新排序')
        items.replaceChildren()
        for (const s of rows.slice(0, pageSize)) {
          const row = el('label', undefined, 'hist-entry')
          const check = el('input')
          check.type = 'checkbox'
          check.checked = chosen.has(s.key)
          check.onchange = () => {
            if (check.checked) {
              if (chosen.size >= 8) {
                check.checked = false
                notify('每次最多选择 8 个会话')
                return
              }
              chosen.set(s.key, s)
            } else {
              chosen.delete(s.key)
              release([previews.get(s.key)])
              previews.delete(s.key)
            }
            update()
          }
          const info = el('div')
          const project = spaces.find((w) => w.id === s.workspaceId)?.name
          const tags = el('div', undefined, 'hist-tags')
          tags.append(el('span', readableAgent(s.agent), 'tag'), el('span', date(s.updatedAt)))
          const line = [
            !catalog.scope && project,
            s.branch,
            Number.isInteger(s.messageCount) && '目录 ' + s.messageCount + ' 条消息',
            s.running && '目录标记运行中',
            s.imported && '已导入',
            '#' + s.id.slice(-8),
          ].filter(Boolean)
          info.append(tags, el('strong', s.title))
          if (line.length) info.append(el('div', line.join(' · '), 'hist-meta'))
          info.title = s.title + ' · ' + s.id
          row.append(check, info)
          items.append(row)
        }
        if (!rows.length)
          items.append(el('p', query || agent ? '没有匹配的会话。' : '暂无会话，请切换工作区或来源。'))
        if (rows.length > pageSize)
          items.append(
            button('显示更多', () => {
              pageSize += 30
              renderList()
            }),
          )
        update()
      }
      search.oninput = () => {
        query = search.value
        pageSize = 30
        renderList()
      }
      filter.onchange = () => {
        agent = filter.value
        pageSize = 30
        renderList()
      }
      replace(tabs, searchRow, options, count, items, bottom)
      renderList()
    }
    async function review() {
      const seq = ++generation
      wrapper.classList.remove('browsing')
      const back = button('‹ 返回会话列表', browse)
      const countLabel = el('strong', chosen.size + ' 个会话')
      const heading = el('div', undefined, 'row')
      heading.append(back, countLabel)
      const container = el('div')
      const destination = el('div', undefined, 'hist-destination')
      const commit = el('button', '确认导入', 'primary')
      commit.onclick = guard(async () => {
        commit.disabled = true
        try {
          const selection = [...chosen.keys()].map((key) => {
            const { token, start, end } = previews.get(key)
            return { token, start, end }
          })
          const totalSelected = selection.reduce((sum, s) => sum + (s.end - s.start + 1), 0)
          const result = await call('orca.import', {
            selections: selection,
            mapId: target.value || null,
            title: name.value,
            parentId: parent?.id ?? null,
            autoSync: Boolean(autoSyncBox && !autoSyncWrap.hidden && autoSyncBox.checked),
          })
          previews.clear()
          if (wrapper.isConnected) await reveal(result)
          notify(
            result.added < totalSelected
              ? '已导入 ' + result.added + ' 个新节点，其余重复问答已跳过'
              : '已导入 ' + result.added + ' 个新节点',
          )
        } finally {
          if (commit.isConnected) update()
        }
      })
      const bottom = el('div', undefined, 'hist-bottom row')
      bottom.append(commit)
      commit.disabled = true
      replace(
        heading,
        el(
          'p',
          catalog?.mode === 'local'
            ? '仅预览选中的问答，直接从本机日志读取（最多保留近期 800 条消息事件）。'
            : '目录消息数包含单条发言，导入按完整问答计轮。默认读取 Orca 最近 100 条记录（含工具过程）。改读本机日志需单独点击。',
        ),
        container,
        destination,
        bottom,
      )
      const maps = await call('map.list')
      if (seq !== generation) return
      const target = dropdown(
        '导入位置',
        [['', '新建地图'], ...maps.map((m) => [m.id, '已有 · ' + m.title])],
        mapAtOpen || '',
      )
      const name = el('input')
      name.placeholder = '输入新地图名称'
      name.maxLength = 80
      name.setAttribute('aria-label', '新地图名称')
      if (chosen.size > 1) name.value = '会话合集 · ' + new Date().toLocaleDateString('zh-CN')
      const total = el('p')
      let autoSyncWrap, autoSyncBox
      if (catalog?.mode !== 'local') {
        autoSyncWrap = el('label', undefined, 'sync-check')
        autoSyncBox = el('input')
        autoSyncBox.type = 'checkbox'
        autoSyncBox.checked = live
        autoSyncWrap.append(autoSyncBox, el('span', '导入后持续自动同步新问答'))
      }
      if (parent) {
        target.value = mapAtOpen
        target.disabled = true
        destination.append(el('p', '接入当前节点 · ' + parent.question))
      }
      destination.append(
        el('strong', '导入位置'),
        target,
        name,
        ...(autoSyncWrap ? [autoSyncWrap] : []),
        total,
      )
      const loadingKeys = new Set()
      let nameEdited = false
      function syncDefaultTitle() {
        if (nameEdited) return
        if (chosen.size === 1) {
          const [onlyKey, onlySession] = chosen.entries().next().value
          const first = previews.get(onlyKey)
          name.value = (first?.title || onlySession.title || '').slice(0, 80)
        } else if (chosen.size > 1) {
          name.value = '会话合集 · ' + new Date().toLocaleDateString('zh-CN')
        }
      }
      function update() {
        let n = 0,
          invalid = false,
          badRange = false,
          anySyncable = false
        for (const key of chosen.keys()) {
          const p = previews.get(key)
          if (!p || !p.turns.length) {
            invalid = true
            continue
          }
          if (p.syncable) anySyncable = true
          if (p.start > p.end) {
            invalid = true
            badRange = true
            continue
          }
          n += p.end - p.start + 1
        }
        if (autoSyncWrap) autoSyncWrap.hidden = !anySyncable
        name.hidden = !!target.value
        total.textContent = badRange
          ? '起始轮次不能晚于结束轮次，请调整范围。'
          : '已选 ' + n + ' 轮。确认后完整问答会保存在本机，接入 Synapse 的 Agent 均可读取。'
        commit.disabled =
          loadingKeys.size > 0 ||
          invalid ||
          !n ||
          n > 400 ||
          (!target.value && (!name.value.trim() || !!parent))
        commit.textContent =
          n > 400
            ? '超过 400 轮，请缩小范围'
            : (target.value ? '确认导入' : '创建并导入') + ' · ' + n + ' 轮'
      }
      target.onchange = update
      name.oninput = () => {
        nameEdited = true
        update()
      }
      function cardHeader(s, titleText, card) {
        const head = el('div', undefined, 'hist-card-head')
        const remove = el('button', '移出')
        remove.title = '从本次导入中移出此会话'
        remove.onclick = () => {
          chosen.delete(s.key)
          loadingKeys.delete(s.key)
          release([previews.get(s.key)])
          previews.delete(s.key)
          card.remove()
          countLabel.textContent = chosen.size + ' 个会话'
          if (!chosen.size) {
            browse()
            return
          }
          syncDefaultTitle()
          update()
        }
        head.append(el('strong', titleText), remove)
        const meta = el(
          'div',
          [
            readableAgent(s.agent),
            date(s.updatedAt),
            '#' + s.id.slice(-8),
            Number.isInteger(s.messageCount) && '目录 ' + s.messageCount + ' 条消息',
          ]
            .filter(Boolean)
            .join(' · '),
          'hist-meta',
        )
        meta.title = '会话编号 ' + s.id
        const header = el('div')
        header.append(head, meta)
        return header
      }
      async function show(s, card, local = false) {
        loadingKeys.add(s.key)
        update()
        card.replaceChildren(cardHeader(s, s.title, card), el('p', '正在读取…'))
        let p = previews.get(s.key)
        if (p && p.validUntil < Date.now()) {
          release([p])
          previews.delete(s.key)
          p = null
        }
        const previous = p
        if (local) p = null
        try {
          if (!p) {
            p = await call('orca.preview', { key: s.key, local })
            if (seq !== generation || !chosen.has(s.key) || !card.isConnected) {
              release([p])
              return
            }
            p.start = 0
            p.end = p.turns.length - 1
            p.local = Boolean(local || p.local)
            if (local) release([previous])
            p.validUntil = Date.now() + 290000
            previews.set(s.key, p)
          }
          if (seq !== generation || !chosen.has(s.key) || !card.isConnected) return
          syncDefaultTitle()
          card.replaceChildren(cardHeader(s, p.title || s.title, card))
          const info = [
            p.local ? '本机日志' : 'Orca',
            p.turns.length + ' 轮可导入',
            p.skipped && '跳过 ' + p.skipped + ' 轮',
            p.limited && (p.local ? '仅含近期记录' : '仅含最近 100 条记录，较早的问答未显示'),
            p.working && '末轮可能仍在进行',
          ].filter(Boolean)
          card.append(el('p', info.join(' · ')))
          if (!p.turns.length)
            card.append(el('p', '没有可配对的完整问答。未完成、中断或正文被截断的轮次会跳过。'))
          if (p.turns.length) {
            const range = el('div', undefined, 'row')
            const selectors = ['起始', '结束'].map((label, i) => {
              const field = dropdown(
                label,
                p.turns.map((_, idx) => [String(idx), label + ' · 第 ' + (idx + 1) + ' 轮']),
                String(i ? p.end : p.start),
              )
              range.append(field)
              return field
            })
            const scroll = el('div', undefined, 'hist-turns')
            const turns = p.turns.map((t, i) => {
              const item = el('details', undefined, 'preview')
              const title = el('summary', i + 1 + '. ' + t.question)
              const snippet = el('p', t.answer),
                full = el('div', '加载中…', 'full')
              item.append(title, snippet, full)
              item.ontoggle = guard(async () => {
                if (!item.open || full.dataset.loaded) return
                const data = await call('orca.full', { token: p.token, index: i })
                full.textContent = data.question + '\n\n' + data.answer
                full.dataset.loaded = 'true'
                snippet.hidden = true
              })
              scroll.append(item)
              return item
            })
            const adjust = () => {
              p.start = selectors[0].selectedIndex
              p.end = selectors[1].selectedIndex
              turns.forEach((t, i) => t.classList.toggle('dim', i < p.start || i > p.end))
              update()
            }
            selectors.forEach((f) => (f.onchange = adjust))
            adjust()
            card.append(range, scroll)
          }
        } catch (e) {
          if (seq !== generation || !chosen.has(s.key) || !card.isConnected) return
          card.replaceChildren(cardHeader(s, s.title, card), el('p', '0 轮可导入 · ' + e.message))
          if (local && previous) {
            await show(s, card)
            if (seq === generation && chosen.has(s.key) && card.isConnected)
              card.append(el('p', e.message))
          } else if (local && s.local && catalog?.mode !== 'local') {
            card.append(button('重试读取本机日志', () => show(s, card, true)))
          } else if (!local && catalog?.mode !== 'local') {
            card.append(button('重试 Orca', () => show(s, card)))
          }
        } finally {
          loadingKeys.delete(s.key)
          if (seq !== generation || !chosen.has(s.key) || !card.isConnected) return
          if (
            catalog?.mode !== 'local' &&
            s.local &&
            !local &&
            !p?.local &&
            (!p || p.limited || p.skipped || !p.turns.length)
          ) {
            if (p?.limited) card.append(el('p', '如需更早的问答，可改读本机日志后重新选择导入范围。'))
            card.append(button('改读此会话的本机日志', () => show(s, card, true)))
          }
          update()
        }
      }
      const pendingCards = [...chosen.values()].map((s) => {
        const card = el('section', undefined, 'hist-card')
        card.append(cardHeader(s, s.title, card), el('p', '等待读取…'))
        container.append(card)
        return [s, card]
      })
      let cursor = 0
      async function worker() {
        while (cursor < pendingCards.length && seq === generation) {
          const [s, card] = pendingCards[cursor++]
          if (!chosen.has(s.key) || !card.isConnected) continue
          await show(s, card)
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, pendingCards.length) }, worker))
      if (seq !== generation) return
      syncDefaultTitle()
      update()
    }
    await load()
  }
}
