import { chromium } from 'playwright-core'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import activate, { deactivate } from '../plugin/src/worker.mjs'
import { Store } from '../plugin/src/store.mjs'
import { History } from '../plugin/src/history.mjs'
import { SessionSync } from '../plugin/src/sync.mjs'
import { fakeHost } from './agent-fixture.mjs'
import { startWebServer } from '../web.mjs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const dir = (process.env.SYNAPSE_HOME = mkdtempSync(join(tmpdir(), 'synapse-panel-')))
const api = {}
activate({ panels: { handle: (name, fn) => (api[name] = fn) } })
const db = new Store(dir)

const codexNative = randomUUID(),
  codexOrca = randomUUID()
const dshNative = randomUUID(),
  dshOrca = randomUUID()
const agyNative = randomUUID(),
  agyOrca = randomUUID()
const brokenNative = randomUUID()
let listCalls = 0

const agyTurns = [
  { kind: 'message', role: 'user', text: '文献对比的核心维度有哪些？' },
  { kind: 'message', role: 'assistant', text: '研究对象、数据尺度、控制变量与误差来源。' },
]
const mockCli = async (action, ...args) => {
  if (action === 'worktree.show') return { worktree: { id: 'ws-main', address: 'id:ws-main' } }
  if (action === 'list')
    return {
      agents: [
        {
          orcaSessionId: agyOrca,
          worktreeId: 'ws-main',
          agent: 'antigravity',
          state: 'done',
          title: '文献阅读与整理（当前对话）',
          updatedAt: Date.now(),
        },
      ],
      truncated: false,
    }
  if (action === 'show') {
    if (args[0] === codexNative) return { orcaSessionId: codexOrca }
    if (args[0] === dshNative) return { orcaSessionId: dshOrca }
    if (args[0] === agyNative) return { orcaSessionId: agyOrca }
  }
  if (action === 'read') {
    if (args[0] === 'orca_session_id:' + codexOrca)
      return {
        orcaSessionId: codexOrca,
        agent: 'codex',
        limited: true,
        entries: [
          { kind: 'message', role: 'user', text: '如何接入智能体会话历史？' },
          {
            kind: 'message',
            role: 'assistant',
            text: '声明 history:read 并调用 agent.listSessions。',
          },
        ],
      }
    if (args[0] === 'orca_session_id:' + dshOrca)
      return {
        orcaSessionId: dshOrca,
        agent: 'dsh',
        entries: [
          { kind: 'message', role: 'user', text: '地表温度反演如何消除云层干扰？' },
          { kind: 'message', role: 'assistant', text: '先做云掩膜过滤，再对晴空影像做归一化比较。' },
          {
            kind: 'message',
            role: 'user',
            text: '> ' + '上一轮的引用。'.repeat(24) + '\n\n需要哪些辅助气象数据？',
          },
          { kind: 'message', role: 'assistant', text: '建议配合近地面气温、风速与相对湿度观测。' },
        ],
      }
    if (args[0] === 'orca_session_id:' + agyOrca)
      return {
        orcaSessionId: agyOrca,
        agent: 'antigravity',
        state: 'done',
        entries: [...agyTurns],
      }
  }
  throw Error('unexpected cli ' + action)
}

const history = new History(
  db,
  async (method, params) => {
    if (method === 'workspace.readContext')
      return { workspaceId: 'ws-main', displayName: 'demo-workspace' }
    if (method === 'workspace.list')
      return {
        workspaces: [
          { id: 'ws-main', name: 'demo-workspace', project: 'demo-workspace', hostId: 'local' },
          { id: 'ws-lab', name: '热岛实验', project: 'climate', hostId: 'local' },
        ],
      }
    if (method === 'agent.listSessions') {
      const all = [
        {
          sessionId: codexNative,
          agent: 'codex',
          title: listCalls++ >= 2 ? 'Synapse 插件开发（已刷新）' : 'Synapse 插件开发',
          workspaceId: 'ws-main',
          hostId: 'local',
          branch: 'main',
          updatedAt: Date.now() - 60000,
          messageCount: 12,
          running: false,
        },
        {
          sessionId: dshNative,
          agent: 'dsh',
          title: '新建会话',
          workspaceId: 'ws-lab',
          hostId: 'local',
          branch: 'exp-1',
          updatedAt: Date.now() - 3600000,
          messageCount: 8,
          running: false,
        },
        {
          sessionId: agyNative,
          agent: 'antigravity',
          title: '文献阅读与整理',
          workspaceId: 'ws-main',
          hostId: 'local',
          branch: null,
          updatedAt: Date.now() - 7200000,
          messageCount: 4,
          running: false,
        },
        {
          sessionId: brokenNative,
          agent: 'antigravity',
          title: '文献阅读与整理',
          workspaceId: 'ws-lab',
          hostId: 'local',
          branch: null,
          updatedAt: Date.now() - 10800000,
          messageCount: 11,
          running: false,
        },
      ]
      return {
        sessions: params?.workspaceId ? all.filter((s) => s.workspaceId === params.workspaceId) : all,
        truncated: false,
      }
    }
    throw Error('unexpected host ' + method)
  },
  mockCli,
  async (agent, id) => {
    if (agent === 'codex' && id === codexNative)
      return {
        limited: false,
        entries: [
          { kind: 'message', role: 'user', text: '历史记录超出 100 条怎么办？' },
          { kind: 'message', role: 'assistant', text: '由用户显式点击读取该会话的本机日志补全。' },
          { kind: 'message', role: 'user', text: '如何接入智能体会话历史？' },
          { kind: 'message', role: 'assistant', text: '声明 history:read 并调用 agent.listSessions。' },
        ],
      }
    if (agent === 'antigravity' && id === brokenNative)
      return {
        entries: [
          { kind: 'message', role: 'user', text: '本机恢复的问题' },
          { kind: 'message', role: 'assistant', text: '本机恢复的回答' },
        ],
      }
    throw Error('no local log')
  },
)
const sessionSync = new SessionSync(db, mockCli, { pollMs: 60000 })
api['sync.list'] = (p) => sessionSync.list(p.mapId)
api['sync.bind'] = (p) => sessionSync.bind(p)
api['sync.now'] = (p) => sessionSync.syncNow(p)
api['sync.toggle'] = (p) => sessionSync.toggle(p)
api['sync.unbind'] = (p) => sessionSync.unbind(p)
api['history.list'] = (p) => history.list(p)
api['orca.preview'] = (p) => history.preview(p)
api['orca.full'] = (p) => history.full(p)
api['orca.import'] = (p) => history.commit(p)
api['orca.release'] = (p) => {
  for (const t of p.tokens || []) history.previews.delete(t)
  return true
}

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || 'chrome',
  headless: true,
})
try {
  const page = await browser.newPage({ viewport: { width: 400, height: 730 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.exposeFunction('invoke', (name, input) => api[name](input))
  await page.addInitScript(() => {
    window.orca = { plugin: { request: window.invoke } }
  })
  await page.goto(new URL('../plugin/src/panel.html', import.meta.url).href)
  const click = (s) => page.locator(s).first().click()

  // 1. From empty state (0 maps), import opens history directly without forcing map creation.
  assert.match(await page.locator('#empty p').textContent(), /Orca/)
  await click('#beginImport')
  await page.waitForSelector('.hist-entry')
  assert.equal(await page.locator('.hist-entry').count(), 2)

  // Switch to all workspaces to browse cross-workspace sessions.
  await page.locator('select[aria-label="工作区"]').selectOption('')
  await page.waitForSelector('.hist-entry:nth-child(4)')
  assert.equal(await page.locator('.hist-entry').count(), 4)

  // Select two sessions, capture browse screenshot, then verify 清空选择 disables itself.
  await page.locator('.hist-entry input').nth(0).check()
  await page.locator('.hist-entry input').nth(1).check()
  await page.screenshot({ path: 'artifacts/history-browse.png' })
  await page.getByText('清空选择', { exact: true }).click()
  assert.equal(await page.getByText('清空选择', { exact: true }).isDisabled(), true)
  assert.equal(await page.getByText('请选择会话', { exact: true }).isDisabled(), true)

  // Check refresh updates stale chosen metadata, then preview 3 sessions (including 1 failing) concurrently.
  await page.locator('.hist-entry input').nth(0).check()
  await page.getByText('刷新', { exact: true }).click()
  await page.getByText('Synapse 插件开发（已刷新）').waitFor()
  await page.locator('.hist-entry input').nth(1).check()
  await page.locator('.hist-entry input').nth(3).check()
  await page.getByText('预览所选 · 3', { exact: true }).click()
  await page.waitForSelector('.hist-card:nth-child(3)')
  // Local recovery enables import even when Orca cannot resolve the chat.
  await page.locator('.hist-card').nth(2).getByText('Orca 未提供匹配的聊天正文').waitFor()
  assert.equal(await page.locator('.hist-bottom .primary').isDisabled(), true)
  const recovered = page.locator('.hist-card').nth(2)
  const metadata = await recovered.locator('.hist-meta').textContent()
  assert.match(metadata, /Antigravity.*目录 11 条消息/)
  assert.ok(metadata.includes(brokenNative.slice(-8)))
  await recovered.getByText('改读此会话的本机日志').click()
  await recovered.getByText('本机日志 · 1 轮可导入').waitFor()
  assert.equal(await page.locator('.hist-bottom .primary').isDisabled(), false)
  await page.locator('.hist-card').nth(2).getByText('移出', { exact: true }).click()
  assert.equal(await page.locator('.hist-card').count(), 2)
  await page.getByText('2 个会话', { exact: true }).waitFor()
  assert.equal(await page.locator('.hist-bottom .primary').isDisabled(), false)

  // Trigger local log fallback on the limited Codex session, then expand a turn to test orca.full.
  await page.getByText('仅含最近 100 条记录', { exact: false }).waitFor()
  await page.getByText('2. 需要哪些辅助气象数据？', { exact: true }).waitFor()
  await page.getByText('改读此会话的本机日志', { exact: true }).click()
  await page.getByText('本机日志 · 2 轮可导入').waitFor()
  await page.locator('.hist-card details summary').first().click()
  await page.getByText('由用户显式点击读取该会话的本机日志补全。').waitFor()

  // Verify invalid range disables commit with a clear hint, then restore valid range.
  await page.locator('.hist-card').first().locator('select[aria-label="起始"]').selectOption('1')
  await page.locator('.hist-card').first().locator('select[aria-label="结束"]').selectOption('0')
  await page.getByText('起始轮次不能晚于结束轮次，请调整范围。').waitFor()
  assert.equal(await page.locator('.hist-bottom .primary').isDisabled(), true)
  await page.locator('.hist-card').first().locator('select[aria-label="起始"]').selectOption('0')
  await page.locator('.hist-card').first().locator('select[aria-label="结束"]').selectOption('1')

  await page.locator('.hist-card').first().scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'artifacts/history-preview.png' })
  await page.locator('.hist-bottom .primary').click()
  await page.waitForSelector('article:nth-child(4)')
  assert.equal(db.list().length, 1)
  const quoted = page.locator('article').filter({ hasText: '需要哪些辅助气象数据？' })
  assert.equal(await quoted.locator('strong').textContent(), '需要哪些辅助气象数据？')
  await quoted.getByText('含引用').waitFor()
  await quoted.focus()
  await quoted.press('Enter')
  await page.locator('#body .question').waitFor()
  assert.equal(
    await page.locator('#body .question').textContent(),
    '> ' + '上一轮的引用。'.repeat(24) + '\n\n需要哪些辅助气象数据？',
  )
  await page.locator('#body .md').getByText('建议配合近地面气温、风速与相对湿度观测。').waitFor()
  await click('#close')

  // Re-open history to confirm imported badges appear, then close and remove temp map.
  await click('#import')
  await page.waitForSelector('.hist-entry')
  await page.getByText('已导入').first().waitFor()
  await click('#close')
  const importedTitle = db.list()[0].title
  await click('#remove')
  await page.fill('#body input', importedTitle)
  await page.locator('#body .danger').click()
  await page.waitForSelector('#begin')
  assert.equal(db.list().length, 0)

  // 2. Manual map creation, branching, fold, search, drag, agent follow-up, and node-level import.
  await click('#begin')
  await page.fill('#body input', '城市热岛研究')
  await click('#body .primary')
  await click('#close')
  await page.locator('#begin').getByText('添加第一条问答').waitFor()
  for (const selector of ['#begin', '#beginImport']) {
    const fits = await page.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth)
    assert.equal(fits, true, selector + ' should fit its label without clipping')
  }
  await click('#begin')
  await page.locator('textarea').first().fill('绿地如何影响城市夏季的地表温度？')
  await page
    .locator('textarea')
    .last()
    .fill('比较同一街区不同绿量下的温度变化，控制道路宽度和建筑朝向。')
  await click('#body .primary')
  await click('article')
  await page.getByText('＋ 添加手记', { exact: true }).click()
  await page.locator('textarea').first().fill('如何选取样本？')
  await page.locator('textarea').last().fill('按街区类型分层抽样。')
  await click('#body .primary')
  await page.waitForSelector('article:nth-child(2)')
  await click('#fit')
  await click('.fold')
  assert.equal(await page.locator('article').count(), 1)
  await click('.fold')
  await page.fill('#query', '分层')
  await click('#results button')
  await page.waitForSelector('.full')
  await click('#close')

  const mapId = db.list()[0].id
  const parentId = db.graph(mapId).nodes[0].id
  db.append({
    mapId,
    parentId,
    agent: 'Codex',
    question: '遥感数据能提供哪些证据？',
    answer: '优先比较同一天空条件下的地表温度与植被覆盖率。',
  })
  await click('#refresh')
  await page.waitForSelector('article:nth-child(3)')
  await click('#fit')
  await page.screenshot({ path: 'artifacts/sidebar.png' })

  await page.setViewportSize({ width: 900, height: 560 })
  await page.waitForTimeout(350)
  await click('#fit')
  const box = await page.locator('article').first().boundingBox()
  await page.mouse.move(box.x + 30, box.y + 26)
  await page.mouse.down()
  await page.mouse.move(box.x + 36, box.y + 32)
  await page.mouse.up()
  await page.waitForTimeout(150)
  assert.ok(db.graph(mapId).nodes[0].x !== null)
  await page.screenshot({ path: 'artifacts/preview.png' })

  const fake = fakeHost(db)
  let firstLookup = true
  const choiceCalls = []
  api['agent.choices'] = (p) => {
    choiceCalls.push(p)
    if (firstLookup) {
      firstLookup = false
      throw Error('Orca 找不到当前工作区')
    }
    return fake.runs.choices(p)
  }
  api['agent.prepare'] = (p) => fake.runs.prepare(p)
  api['agent.start'] = (p) => fake.runs.start(p)
  await click('article')
  await page.getByText('开新分支', { exact: true }).click()
  await page.getByText('Orca 找不到当前工作区').waitFor()
  assert.equal(choiceCalls.at(-1)?.parentId, undefined, 'opening branch must skip continuation checks')
  await page.getByText('重新读取 Agent 列表', { exact: true }).click()
  await page.locator('#body select').first().selectOption('dsh')
  await page.fill('#body textarea', '如何检验不同街区的差异？')
  await page.getByText('预览将发送的内容').click()
  await page.waitForSelector('#body details')
  await page.setViewportSize({ width: 390, height: 920 })
  await page.waitForTimeout(300)
  await page.locator('#body').evaluate((e) => {
    e.scrollTop = 0
  })
  await page.screenshot({ path: 'artifacts/agent-preview.png' })
  await page.locator('#body details summary').click()
  const preview = page.locator('#body .prompt-preview')
  await preview.locator('.md-h2').first().waitFor()
  assert.deepEqual(await preview.locator(':scope > .md-h2').allTextContents(), [
    '用户提问',
    '历史回答',
    '本次追问',
  ])
  assert.equal(await preview.locator('blockquote').count(), 2)
  assert.equal(
    await preview
      .locator(':scope > .md-h2')
      .first()
      .evaluate((el) => getComputedStyle(el).color),
    'rgb(0, 114, 105)',
  )
  await preview.scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'artifacts/agent-markdown.png' })
  await page.getByText('查看 Markdown 原文', { exact: true }).click()
  const rawPrompt = await page.locator('#body .preview .full').textContent()
  assert.ok(rawPrompt.endsWith('## 本次追问\n\n如何检验不同街区的差异？'))
  await page.getByText('查看排版', { exact: true }).click()
  await preview.waitFor()
  assert.equal(fake.prompt, null)
  await page.getByText('确认发送给 DeepSeek Harness').click()
  await page.waitForSelector('#jobs .job')
  assert.equal(fake.prompt, rawPrompt)
  await fake.runs.poll()
  await click('#refresh')
  await page.waitForSelector('article:nth-child(4)')
  await click('#jobs button')
  await page.getByText('问答详情 · DeepSeek Harness', { exact: true }).waitFor()
  await page.getByText('最终回答', { exact: true }).last().waitFor()
  assert.equal(db.graph(mapId).nodes.at(-1).agent, 'dsh')

  // Verify "继续追问" on this live tail node defaults to continuing in the original chat without launching.
  const origCli = fake.cli.bind(fake)
  const liveEntries = [
    { kind: 'message', role: 'user', text: rawPrompt },
    { kind: 'message', role: 'assistant', text: '最终回答' },
  ]
  fake.runs.command = async (op, ...args) => {
    if (op === 'read') {
      return {
        orcaSessionId: fake.session,
        kind: 'chat',
        agent: 'dsh',
        state: 'done',
        limited: false,
        entries: [...liveEntries],
      }
    }
    if (op === 'send') {
      const res = await origCli(op, ...args)
      liveEntries.push(
        { kind: 'message', role: 'user', text: args[2] },
        { kind: 'message', role: 'assistant', text: '原会话里的续聊回答' },
      )
      return res
    }
    return origCli(op, ...args)
  }
  const launchesBefore = fake.commands.filter((c) => c === 'launch').length
  await page.getByText('继续追问', { exact: true }).click()
  await page.locator('.agent-hint.live').waitFor()
  const modeSelect = page.locator('#body select').first()
  assert.equal(await modeSelect.inputValue(), 'continue')
  assert.equal(await page.getByLabel('继承范围 · 沿当前节点向上').isVisible(), false)
  // Toggling mode to branch reveals Agent & context depth selectors, toggling back hides them.
  await modeSelect.selectOption('branch')
  assert.equal(await page.getByLabel('继承范围 · 沿当前节点向上').isVisible(), true)
  await modeSelect.selectOption('continue')
  assert.equal(await page.getByLabel('继承范围 · 沿当前节点向上').isVisible(), false)
  await page.fill('#body textarea', '请在原会话里补充误差分析')
  await page.getByText('预览将发送的内容').click()
  await page.getByText('确认追加到原会话（DeepSeek Harness）').click()
  await page.waitForTimeout(100)
  assert.equal(
    fake.commands.filter((c) => c === 'launch').length,
    launchesBefore,
    'continuing in original chat must not launch a new session',
  )
  await fake.runs.poll()
  await click('#refresh')
  await page.waitForSelector('article:nth-child(5)')
  assert.equal(db.node(db.graph(mapId).nodes.at(-1).id).answer, '原会话里的续聊回答')
  // Opening "继续追问" on the now non-tail node (article #3) explains fallback and shows new-chat controls.
  await page.locator('article').nth(3).click()
  await page.getByText('继续追问', { exact: true }).click()
  await page.locator('.agent-hint:not(.live)').filter({ hasText: '最新一轮' }).waitFor()
  assert.equal(await page.getByLabel('继承范围 · 沿当前节点向上').isVisible(), true)
  await click('#close')
  await page.locator('article').nth(3).click()
  fake.runs.close()

  // Attach a historical session directly under the currently viewed node.
  await page.getByText('在此处接入 Orca 问答', { exact: true }).click()
  await page.waitForSelector('.hist-entry')
  await page.locator('.hist-entry input').nth(1).check()
  await page.getByText('预览所选 · 1', { exact: true }).click()
  await page.getByText('接入当前节点 · ').waitFor()
  assert.equal(await page.locator('select[aria-label="导入位置"]').isDisabled(), true)
  await page.locator('.hist-bottom .primary').click()
  await page.waitForSelector('article:nth-child(6)')
  assert.equal(db.graph(mapId).nodes.at(-1).parentId, db.graph(mapId).nodes[3].id)

  // 3. Test node edit, safe Markdown rendering, code-block copy, and single/subtree delete.
  await page.locator('article').nth(3).click()
  await page.getByText('编辑', { exact: true }).click()
  await page.locator('#body textarea').first().fill('如何校验采样方案与代码？')
  const mdSample = [
    '## 验证要点',
    '',
    '保留标识符 `orca_session_id` 与 **加粗结论**、*斜体说明*、~~废弃方案~~。',
    '',
    '- [x] 校验安全链接：[Orca 文档](https://api.onorca.dev/docs)',
    '- [ ] 拦截危险链接：[点击](javascript:alert(1)) 与原始标签 <img src=x onerror=alert(1)>',
    '',
    '| 指标 | 目标值 |',
    '| --- | ---: |',
    '| 样本量 | 120 |',
    '',
    '> 优先固定观测时段，避免天气混杂。',
    '',
    '```python',
    'def mean_temp(values):',
    '    return sum(values) / len(values)',
    '```',
  ].join('\n')
  await page.getByLabel('回答或笔记（可选）').fill(mdSample)
  await page.getByText('保存修改', { exact: true }).click()
  await page.locator('.md h4').getByText('验证要点').waitFor()
  // Ensure raw HTML & javascript: URLs are never injected as executable elements/links.
  assert.equal(await page.locator('.md img, .md script').count(), 0)
  assert.equal(await page.locator('.md a').count(), 1)
  assert.equal(await page.locator('.md a').getAttribute('href'), 'https://api.onorca.dev/docs')
  assert.equal(await page.locator('.md table tbody td').last().textContent(), '120')
  assert.equal(
    await page.locator('.md .md-code pre code').textContent(),
    'def mean_temp(values):\n    return sum(values) / len(values)',
  )
  await page.locator('.md .md-copy').click()
  await page.locator('.md .md-copy').getByText('已复制').waitFor()
  // Quick-tag from detail sheet, verify chip appears and search matches tags.
  await page.getByText('＋ 已采纳', { exact: true }).click()
  await page.getByText('已采纳 ×', { exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 820 })
  await page.waitForTimeout(200)
  await page.screenshot({ path: 'artifacts/detail-markdown.png' })

  // Test footer MCP status & config sheet.
  await click('#close')
  await page.locator('article .node-tags .chip-ok').getByText('已采纳').waitFor()
  const cardMetrics = await page
    .locator('article.has-tags')
    .first()
    .evaluate((card) => {
      const title = card.querySelector('strong')
      const tags = card.querySelector('.node-tags')
      return {
        width: card.offsetWidth,
        height: card.offsetHeight,
        titleFontSize: parseFloat(getComputedStyle(title).fontSize),
        tagsBottom: tags.offsetTop + tags.offsetHeight,
      }
    })
  assert.equal(cardMetrics.width, 300)
  assert.equal(cardMetrics.height, 180)
  assert.equal(cardMetrics.titleFontSize, 13)
  assert.ok(cardMetrics.tagsBottom <= cardMetrics.height - 6, 'tagged card content should not overflow')
  await page.fill('#query', '已采纳')
  await page.locator('#results button').getByText('如何校验采样方案与代码？').waitFor()
  await page.fill('#query', '')
  await click('#mcpInfo')
  await page.getByText('已注册工具（11 个）').waitFor()
  await page.getByText('get_map_outline', { exact: true }).waitFor()
  await page.screenshot({ path: 'artifacts/mcp-info.png' })
  await page.getByText('复制配置', { exact: true }).click()
  await page.getByText('已复制 MCP JSON 配置').waitFor()
  await click('#close')

  // Delete non-leaf node with reparenting first (node 3 has children -> children move up).
  await page.locator('article').nth(3).click()
  await page.getByText('删除', { exact: true }).click()
  await page.getByText('删除此节点及后续分支（共 3 个）', { exact: true }).waitFor()
  await page.getByText('仅删除此节点，子节点上移', { exact: true }).click()
  await page.waitForTimeout(150)
  assert.equal(db.graph(mapId).nodes.length, 5)

  // Delete a branch subtree via cascade on root's child after adding a leaf under it.
  const subParentId = db.graph(mapId).nodes[1].id
  db.append({ mapId, parentId: subParentId, question: '待删子叶', answer: '叶子内容', agent: '手记' })
  await click('#refresh')
  await page.waitForSelector('article:nth-child(6)')
  await page.locator(`article[data-id="${subParentId}"]`).click()
  await page.getByText('删除', { exact: true }).click()
  await page.getByText('删除此节点及后续分支（共 2 个）', { exact: true }).click()
  await page.waitForTimeout(150)
  assert.equal(db.graph(mapId).nodes.length, 4)

  // Test live Orca session binding & incremental sync via #syncBar.
  // The earlier Agent follow-up already auto-bound 1 session to this map.
  await page.locator('#syncBar').getByText('● 自动追更 · 1 个会话').waitFor()
  await page.locator('#syncBar').getByText('管理', { exact: true }).click()
  await page.getByText('已关联到此地图（1）').waitFor()
  await page.getByText('文献阅读与整理（当前对话）').waitFor()
  await page.screenshot({ path: 'artifacts/sync-dialog.png' })
  await page.getByText('关联并同步', { exact: true }).click()
  await page.waitForSelector('article:nth-child(5)')
  await page.locator('#syncBar').getByText('● 自动追更 · 2 个会话').waitFor()
  const syncedFirstId = db.graph(mapId).nodes.at(-1).id
  agyTurns.push(
    { kind: 'message', role: 'user', text: '后续新增的第二轮对话' },
    { kind: 'message', role: 'assistant', text: '增量同步到末节点后面。' },
  )
  await page.locator('#syncBar').getByText('管理', { exact: true }).click()
  const agyCard = page.locator('.sync-item').filter({ hasText: '文献阅读与整理（当前对话）' }).first()
  await agyCard.getByText('立即同步', { exact: true }).click()
  await page.waitForSelector('article:nth-child(6)')
  assert.equal(db.graph(mapId).nodes.at(-1).parentId, syncedFirstId)
  while ((await page.getByText('解绑', { exact: true }).count()) > 0) {
    await page.getByText('解绑', { exact: true }).first().click()
    await page.waitForTimeout(100)
  }
  await click('#close')
  await page.locator('#syncBar').getByText('关联当前会话').waitFor()
  assert.equal(db.graph(mapId).nodes.length, 6)

  await click('#remove')
  await page.fill('#body input', '城市热岛研究')
  await click('#body .danger')
  await page.waitForSelector('#begin')
  assert.equal(db.list().length, 0)
  assert.deepEqual(errors, [])

  // 4. Standalone local Web workbench mode (real HTTP + CSRF token + deep-link + local history, no window.orca).
  const webRoot = mkdtempSync(join(tmpdir(), 'synapse-web-ui-'))
  const prevCodex = process.env.CODEX_HOME
  const prevClaude = process.env.CLAUDE_CONFIG_DIR
  const prevDsh = process.env.DSH_HOME
  const prevAppData = process.env.APPDATA
  const prevXdg = process.env.XDG_CONFIG_HOME
  const prevHome = process.env.HOME
  const prevProfile = process.env.USERPROFILE
  process.env.HOME = process.env.USERPROFILE = webRoot
  process.env.CODEX_HOME = join(webRoot, 'codex')
  process.env.CLAUDE_CONFIG_DIR = join(webRoot, 'claude')
  process.env.DSH_HOME = join(webRoot, 'dsh')
  process.env.APPDATA = join(webRoot, 'appdata')
  process.env.XDG_CONFIG_HOME = join(webRoot, 'appdata')
  const localCodexId = randomUUID()
  const localCodexDir = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '29')
  mkdirSync(localCodexDir, { recursive: true })
  writeFileSync(
    join(localCodexDir, `rollout-2026-12-29T12-00-00-${localCodexId}.jsonl`),
    [
      JSON.stringify({ type: 'session_meta', payload: { id: localCodexId, cwd: '/demo/standalone' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: '独立网页模式测试问题' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: '来自本机 Codex 日志的回答' },
      }),
    ].join('\n') + '\n',
  )
  const webServer = await startWebServer({ port: 0, dataDir: join(webRoot, 'db') })
  try {
    const seedMap = webServer.store.create('独立工作台图')
    const seedNode = webServer.store.append({
      mapId: seedMap.id,
      agent: 'codex',
      question: '深链接打开节点',
      answer: '直接定位到 **Web 工作台** 节点。',
      tags: ['已采纳', 'review needed', 'one,two', '甲，乙'],
    })
    const webPage = await browser.newPage({ viewport: { width: 900, height: 640 } })
    webPage.setDefaultTimeout(5000)
    const webErrors = []
    webPage.on('pageerror', (e) => webErrors.push(e.message))
    await webPage.goto(`${webServer.url}/?map=${seedMap.id}&node=${seedNode.id}`)
    assert.match(await webPage.locator('#empty p').textContent(), /从本机导入会话/)
    assert.ok(await webPage.locator('#reset').isVisible())
    await webPage.getByText('问答详情 · Codex', { exact: true }).waitFor()
    await webPage.locator('.md strong').getByText('Web 工作台').waitFor()
    assert.equal(await webPage.getByText('继续追问', { exact: true }).count(), 0)
    assert.equal(await webPage.getByText('开新分支', { exact: true }).count(), 0)
    await webPage.getByText('编辑', { exact: true }).click()
    const tagEditor = webPage.getByLabel('标签（每行一个，最多 8 个）')
    assert.equal(await tagEditor.inputValue(), '已采纳\nreview needed\none,two\n甲，乙')
    await tagEditor.fill((await tagEditor.inputValue()) + '\n新增；标签')
    await webPage.getByText('保存修改', { exact: true }).click()
    await webPage.getByText('新增；标签 ×', { exact: true }).waitFor()
    assert.deepEqual(webServer.store.node(seedNode.id).tags, [
      '已采纳',
      'review needed',
      'one,two',
      '甲，乙',
      '新增；标签',
    ])
    await webPage.locator('#close').click()
    // A second window should see both layout writes through the idle refresh path.
    const observer = await browser.newPage({ viewport: { width: 900, height: 640 } })
    observer.setDefaultTimeout(5000)
    observer.on('pageerror', (e) => webErrors.push(e.message))
    await observer.clock.install()
    await observer.goto(webServer.url + '/?map=' + seedMap.id)
    const initialPosition = await observer.locator('article').evaluate((el) => el.style.transform)
    const observePosition = async (expected) => {
      await observer.clock.fastForward(4000)
      await observer.waitForFunction(
        (value) => document.querySelector('article')?.style.transform === value,
        expected,
      )
    }
    const cardBox = await webPage.locator('article').boundingBox()
    const action = (method) =>
      webPage.waitForResponse(
        (res) => res.url().endsWith('/api/rpc') && res.request().postDataJSON().method === method,
      )
    const moved = action('map.move')
    await webPage.mouse.move(cardBox.x + 40, cardBox.y + 30)
    await webPage.mouse.down()
    await webPage.mouse.move(cardBox.x + 70, cardBox.y + 50, { steps: 3 })
    await webPage.mouse.up()
    assert.ok((await moved).ok())
    assert.ok(Number.isFinite(webServer.store.graph(seedMap.id).nodes[0].x))
    const movedPosition = await webPage.locator('article').evaluate((el) => el.style.transform)
    assert.notEqual(movedPosition, initialPosition)
    await observePosition(movedPosition)
    const reset = action('map.reset')
    await webPage.locator('#reset').click()
    assert.ok((await reset).ok())
    assert.equal(webServer.store.graph(seedMap.id).nodes[0].x, null)
    await observePosition(initialPosition)
    await webPage.locator('#import').click()
    await webPage.getByText('本机会话日志（Codex / Claude Code / DeepSeek Harness）').waitFor()
    await webPage.locator('.hist-entry input').first().check()
    await webPage.getByText('预览所选 · 1', { exact: true }).click()
    await webPage.locator('.hist-card .hist-meta').filter({ hasText: 'Codex' }).waitFor()
    await webPage.getByText('本机日志 · 1 轮可导入').waitFor()
    await webPage.locator('.hist-bottom .primary').click()
    await webPage.waitForSelector('article:nth-child(2)')
    assert.equal(webServer.store.graph(seedMap.id).nodes.length, 2)
    await webPage.locator('article').nth(1).press('Enter')
    await webPage.getByText('编辑', { exact: true }).click()
    await webPage.getByText('修改仅更新本机地图，不会改动原会话。', { exact: true }).waitFor()
    assert.doesNotMatch(await webPage.locator('#body').innerText(), /Orca/)
    const other = new Store(join(webRoot, 'db'))
    try {
      const imported = other.graph(seedMap.id).nodes[1]
      const draft = webPage.locator('#body textarea').first()
      await draft.fill('未保存的修改')
      other.update({ id: imported.id, answer: '其他客户端更新', tags: ['保留原标签'] })
      const save = action('map.edit')
      await webPage.getByText('保存修改', { exact: true }).click()
      const patch = (await save).request().postDataJSON().input
      assert.deepEqual(Object.keys(patch).sort(), ['expectedVersion', 'id', 'question'])
      await webPage.locator('#toast').filter({ hasText: '节点已被其他客户端修改' }).waitFor()
      assert.equal(await draft.inputValue(), '未保存的修改')
      assert.equal(other.node(imported.id).answer, '其他客户端更新')
      assert.deepEqual(other.node(imported.id).tags, ['保留原标签'])
      const child = other.append({ mapId: seedMap.id, parentId: seedNode.id, question: '已有子节点' })
      await webPage.reload()
      await webPage.getByText('删除', { exact: true }).click()
      const remove = webPage.getByText('删除此节点及后续分支（共 2 个）', { exact: true })
      await remove.waitFor()
      const added = other.append({ mapId: seedMap.id, parentId: child.id, question: '并发新增' })
      await remove.click()
      await webPage.locator('#toast').filter({ hasText: '未删除任何节点' }).waitFor()
      assert.equal(other.node(added.id).parentId, child.id)
      assert.equal(other.graph(seedMap.id).nodes.length, 4)
      // Keep the surviving node outside the focused viewport to verify recentering.
      other.move(imported.id, 9000, 9000)
      await observer.goto(webServer.url + '/?map=' + seedMap.id + '&node=' + seedNode.id)
      await observer.getByText('聚焦此分支', { exact: true }).click()
      assert.equal(await observer.locator('#count').textContent(), '3 / 4 个节点')
      other.removeNode({ id: seedNode.id, cascade: true, expectedRev: other.map(seedMap.id).rev })
      await observer.clock.fastForward(4000)
      await observer.getByText('1 / 1 个节点', { exact: true }).waitFor()
      assert.equal(await observer.locator('#focus').textContent(), '聚焦')
      assert.ok(await observer.locator('#focus').isDisabled())
      assert.equal(await observer.locator('article.chosen').count(), 0)
      assert.equal(await observer.locator('article').getAttribute('data-id'), imported.id)
      const card = await observer.locator('article').boundingBox()
      const viewport = await observer.locator('#canvas').boundingBox()
      assert.ok(card.x >= viewport.x && card.x + card.width <= viewport.x + viewport.width)
      assert.ok(card.y >= viewport.y && card.y + card.height <= viewport.y + viewport.height)
      await observer.close()
    } finally {
      other.close()
    }
    assert.deepEqual(webErrors, [])
    await webPage.close()
  } finally {
    await webServer.close()
    for (const [k, v] of [
      ['CODEX_HOME', prevCodex],
      ['CLAUDE_CONFIG_DIR', prevClaude],
      ['DSH_HOME', prevDsh],
      ['APPDATA', prevAppData],
      ['XDG_CONFIG_HOME', prevXdg],
      ['HOME', prevHome],
      ['USERPROFILE', prevProfile],
    ]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(webRoot, { recursive: true, force: true, maxRetries: 3 })
  }
  // 5. VS Code / Cursor Webview transport test backed by real vscode-extension/bridge.mjs child process.
  const vscDir = mkdtempSync(join(tmpdir(), 'synapse-vsc-ui-'))
  const bridgeProc = spawn(
    process.execPath,
    [fileURLToPath(new URL('../vscode-extension/bridge.mjs', import.meta.url))],
    {
      env: { ...process.env, SYNAPSE_HOME: vscDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  const bridgeRl = createInterface({ input: bridgeProc.stdout, crlfDelay: Infinity })
  const bridgePending = new Map()
  let bridgeSeq = 0
  bridgeRl.on('line', (line) => {
    if (!line.trim()) return
    const reply = JSON.parse(line)
    const entry = bridgePending.get(reply.id)
    if (!entry) return
    bridgePending.delete(reply.id)
    if (reply.ok) entry.resolve(reply.result)
    else entry.reject(Error(reply.error))
  })
  const callBridge = (method, input = {}) =>
    new Promise((resolveReq, rejectReq) => {
      const id = ++bridgeSeq
      bridgePending.set(id, { resolve: resolveReq, reject: rejectReq })
      bridgeProc.stdin.write(JSON.stringify({ id, method, input }) + '\n')
    })
  try {
    const vscPage = await browser.newPage({ viewport: { width: 420, height: 700 } })
    vscPage.setDefaultTimeout(5000)
    const vscErrors = []
    vscPage.on('pageerror', (e) => vscErrors.push(e.message))
    await vscPage.exposeFunction('vscBridge', (method, input) => callBridge(method, input))
    await vscPage.addInitScript(() => {
      window.__vscExternal = []
      window.__readyThemes = []
      window.acquireVsCodeApi = () => {
        document.body.classList.add('vscode-high-contrast', 'vscode-high-contrast-light')
        return {
          postMessage(msg) {
            if (msg.type === 'ready') {
              window.__readyThemes.push(document.documentElement.classList.contains('dark'))
              window.postMessage({ type: 'theme', dark: true }, '*')
              return
            }
            if (msg.type === 'open-external') {
              window.__vscExternal.push(msg.url)
              return
            }
            if (msg.type === 'rpc') {
              window.vscBridge(msg.method, msg.input).then(
                (result) => window.postMessage({ type: 'rpc-reply', id: msg.id, ok: true, result }, '*'),
                (err) =>
                  window.postMessage(
                    { type: 'rpc-reply', id: msg.id, ok: false, error: err.message },
                    '*',
                  ),
              )
            }
          },
        }
      }
    })
    await vscPage.goto(new URL('../plugin/src/panel.html', import.meta.url).href)
    await vscPage.waitForSelector('html.dark')
    await vscPage.evaluate(() => {
      const defaults = document.createElement('style')
      defaults.textContent = 'body { padding: 0 20px }'
      document.head.prepend(defaults)
    })
    assert.equal(await vscPage.locator('#canvas').evaluate((c) => c.clientWidth), 420)
    assert.match(await vscPage.locator('#empty p').textContent(), /从本机导入会话/)
    assert.deepEqual(await vscPage.evaluate(() => window.__readyThemes), [false])
    assert.equal(await vscPage.locator('html').evaluate((el) => el.classList.contains('dark')), true)
    await vscPage.locator('#begin').click()
    await vscPage.fill('#body input', 'VS Code 侧栏测试')
    await vscPage.locator('#body .primary').click()
    await vscPage.locator('textarea').first().fill('IDE 扩展连通测试')
    await vscPage.locator('textarea').last().fill('参考 [文档](https://example.com/synapse)')
    await vscPage.locator('#body .primary').click()
    await vscPage.locator('article').first().click()
    await vscPage.locator('.md a').click()
    assert.deepEqual(await vscPage.evaluate(() => window.__vscExternal), ['https://example.com/synapse'])
    await vscPage.getByText('编辑', { exact: true }).click()
    await vscPage.getByLabel('标签（每行一个，最多 8 个）').fill('已采纳')
    await vscPage.getByText('保存修改', { exact: true }).click()
    await vscPage.getByText('已采纳 ×', { exact: true }).waitFor()
    await vscPage.locator('#close').click()
    const { id: mapId } = await callBridge('map.create', { title: '离线笔记 · 设计讨论' })
    const root = await callBridge('map.add', {
      mapId,
      question: '如何设计离线笔记？',
      answer:
        '优先保证**离线可用**，再考虑跨设备同步。\n\n- 用 SQLite 存储笔记\n- 用全文索引搜索正文\n- 同步时检测版本冲突',
      tags: ['设计'],
    })
    for (const [question, answer] of [
      ['如何快速搜索正文？', '用 FTS5 为标题和正文建立全文索引。'],
      ['如何处理同步冲突？', '保留两个版本，让用户选择合并方式。'],
    ])
      await callBridge('map.add', { mapId, parentId: root.id, question, answer })
    await vscPage.locator('#refresh').click()
    await vscPage.setViewportSize({ width: 297, height: 699 })
    await vscPage.locator('#maps').selectOption(mapId)
    await vscPage.locator('article').nth(2).waitFor()
    await vscPage.locator('#toast').waitFor({ state: 'hidden' })
    await vscPage.screenshot({ path: 'artifacts/vscode-map-narrow.png' })
    await vscPage.setViewportSize({ width: 420, height: 700 })
    await vscPage.locator('#fit').click()
    await vscPage.screenshot({ path: 'artifacts/vscode-map.png' })
    await vscPage.setViewportSize({ width: 600, height: 700 })
    await vscPage.locator('#fit').click()
    await vscPage.screenshot({ path: 'artifacts/vscode-map-wide.png' })
    await vscPage.locator(`article[data-id="${root.id}"]`).click()
    await vscPage.locator('.md strong').getByText('离线可用').waitFor()
    await vscPage.screenshot({ path: 'artifacts/vscode-detail.png' })
    assert.deepEqual(vscErrors, [])
    await vscPage.close()
  } finally {
    const exited = new Promise((done) => bridgeProc.once('exit', () => done()))
    bridgeProc.stdin.end()
    await exited
    bridgeRl.close()
    rmSync(vscDir, { recursive: true, force: true, maxRetries: 5 })
  }

  console.log('Panel smoke passed')
} finally {
  sessionSync.close()
  db.close()
  await browser.close()
  deactivate()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
