'use strict'
// Zero-dependency DOM-only Markdown renderer. Never touches innerHTML.
function createMarkdownRenderer({ onCopy, onOpenLink } = {}) {
  function safeUrl(raw) {
    const trimmed = String(raw || '').trim()
    if (!trimmed) return null
    try {
      const parsed = new URL(trimmed)
      if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return parsed.href
    } catch {}
    return null
  }

  function isWordChar(ch) {
    return !!ch && /[A-Za-z0-9_]/.test(ch)
  }

  function findMatchingLink(text, start) {
    let depth = 0
    let closeBracket = -1
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === '\\') {
        i++
        continue
      }
      if (text[i] === '[') depth++
      else if (text[i] === ']') {
        if (depth === 0) {
          closeBracket = i
          break
        }
        depth--
      }
    }
    if (closeBracket < 0 || text[closeBracket + 1] !== '(') return null
    let parenDepth = 0
    let closeParen = -1
    for (let i = closeBracket + 2; i < text.length; i++) {
      if (text[i] === '\\') {
        i++
        continue
      }
      if (text[i] === '(') parenDepth++
      else if (text[i] === ')') {
        if (parenDepth === 0) {
          closeParen = i
          break
        }
        parenDepth--
      } else if (text[i] === '\n') return null
    }
    if (closeParen < 0) return null
    return {
      label: text.slice(start + 1, closeBracket),
      url: text.slice(closeBracket + 2, closeParen),
      end: closeParen + 1,
    }
  }

  function findDelimited(text, start, marker, allowWordBoundary = true) {
    const len = marker.length
    if (!text.startsWith(marker, start)) return -1
    if (text[start + len] === ' ' || text[start + len] === '\t') return -1
    if (!allowWordBoundary && isWordChar(text[start - 1])) return -1
    for (let i = start + len; i <= text.length - len; i++) {
      if (text[i] === '\\') {
        i++
        continue
      }
      if (text[i] === '`') {
        let ticks = 0
        while (text[i + ticks] === '`') ticks++
        const end = text.indexOf('`'.repeat(ticks), i + ticks)
        if (end >= 0) i = end + ticks - 1
        continue
      }
      if (
        text.startsWith(marker, i) &&
        i > start + len &&
        text[i - 1] !== ' ' &&
        text[i - 1] !== '\t' &&
        (allowWordBoundary || !isWordChar(text[i + len]))
      ) {
        return i
      }
    }
    return -1
  }

  function appendInline(parent, text, depth = 0, inLink = false) {
    if (!text) return
    if (depth > 6) {
      parent.append(document.createTextNode(text))
      return
    }
    let buf = ''
    const flush = () => {
      if (buf) {
        parent.append(document.createTextNode(buf))
        buf = ''
      }
    }
    let i = 0
    while (i < text.length) {
      const ch = text[i]
      if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(text[i + 1])) {
        buf += text[i + 1]
        i += 2
        continue
      }
      if (ch === '`') {
        let ticks = 0
        while (text[i + ticks] === '`') ticks++
        const fence = '`'.repeat(ticks)
        let close = text.indexOf(fence, i + ticks)
        while (close >= 0 && (text[close - 1] === '`' || text[close + ticks] === '`')) {
          close = text.indexOf(fence, close + 1)
        }
        if (close >= 0) {
          flush()
          let inner = text.slice(i + ticks, close)
          if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim()) {
            inner = inner.slice(1, -1)
          }
          const code = document.createElement('code')
          code.textContent = inner
          parent.append(code)
          i = close + ticks
          continue
        }
      }
      if (ch === '[' && !inLink) {
        const match = findMatchingLink(text, i)
        if (match) {
          const href = safeUrl(match.url)
          if (href) {
            flush()
            const a = document.createElement('a')
            a.href = href
            a.title = href
            a.target = '_blank'
            a.rel = 'noopener noreferrer'
            if (onOpenLink) {
              a.onclick = (e) => {
                e.preventDefault()
                onOpenLink(href)
              }
            }
            appendInline(a, match.label || href, depth + 1, true)
            parent.append(a)
            i = match.end
            continue
          }
        }
      }
      if (text.startsWith('~~', i)) {
        const end = findDelimited(text, i, '~~')
        if (end >= 0) {
          flush()
          const del = document.createElement('del')
          appendInline(del, text.slice(i + 2, end), depth + 1, inLink)
          parent.append(del)
          i = end + 2
          continue
        }
      }
      if (text.startsWith('***', i)) {
        const end = findDelimited(text, i, '***')
        if (end >= 0) {
          flush()
          const strong = document.createElement('strong')
          const em = document.createElement('em')
          appendInline(em, text.slice(i + 3, end), depth + 1, inLink)
          strong.append(em)
          parent.append(strong)
          i = end + 3
          continue
        }
      }
      if (text.startsWith('**', i) || text.startsWith('__', i)) {
        const marker = text.slice(i, i + 2)
        const end = findDelimited(text, i, marker, marker === '**')
        if (end >= 0) {
          flush()
          const strong = document.createElement('strong')
          appendInline(strong, text.slice(i + 2, end), depth + 1, inLink)
          parent.append(strong)
          i = end + 2
          continue
        }
      }
      if ((ch === '*' || ch === '_') && text[i + 1] !== ch) {
        const end = findDelimited(text, i, ch, ch === '*')
        if (end >= 0) {
          flush()
          const em = document.createElement('em')
          appendInline(em, text.slice(i + 1, end), depth + 1, inLink)
          parent.append(em)
          i = end + 1
          continue
        }
      }
      buf += ch
      i++
    }
    flush()
  }

  function splitTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    const cells = []
    let cur = ''
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
        cur += '|'
        i++
      } else if (trimmed[i] === '|') {
        cells.push(cur.trim())
        cur = ''
      } else {
        cur += trimmed[i]
      }
    }
    cells.push(cur.trim())
    return cells
  }

  function parseTableAlign(line) {
    if (!line || !line.includes('|') || !line.includes('-')) return null
    const cells = splitTableRow(line)
    if (!cells.length) return null
    const aligns = []
    for (const c of cells) {
      if (!/^:?-{3,}:?$/.test(c)) return null
      aligns.push(c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left')
    }
    return aligns
  }

  const fenceStart = (line) => line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
  const headingLine = (line) => line.match(/^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*$/)
  const hrLine = (line) => /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)
  const ulLine = (line) => line.match(/^ {0,3}[-*+]\s+(.*)$/)
  const olLine = (line) => line.match(/^ {0,3}(\d+)\.\s+(.*)$/)
  const quoteLine = (line) => /^ {0,3}>/.test(line)

  function isBlockStart(lines, idx) {
    const line = lines[idx]
    if (!line.trim()) return true
    if (fenceStart(line) || headingLine(line) || hrLine(line) || quoteLine(line)) return true
    if (ulLine(line) || olLine(line)) return true
    if (line.includes('|') && parseTableAlign(lines[idx + 1])) return true
    return false
  }

  function renderBlocks(parent, lines, blockDepth = 0) {
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) {
        i++
        continue
      }

      // Fenced code block
      const fence = fenceStart(line)
      if (fence) {
        const markerChar = fence[1][0]
        const markerLen = fence[1].length
        const lang = fence[2].trim().split(/\s+/)[0] || ''
        const closeRe = new RegExp(`^ {0,3}${markerChar}{${markerLen},}\\s*$`)
        const body = []
        i++
        while (i < lines.length && !closeRe.test(lines[i])) {
          body.push(lines[i])
          i++
        }
        if (i < lines.length) i++
        const rawCode = body.join('\n')
        const box = document.createElement('div')
        box.className = 'md-code'
        const bar = document.createElement('div')
        bar.className = 'md-code-bar'
        const label = document.createElement('span')
        label.className = 'md-lang'
        label.textContent = lang || 'text'
        const copyBtn = document.createElement('button')
        copyBtn.type = 'button'
        copyBtn.className = 'md-copy'
        copyBtn.textContent = '复制'
        copyBtn.onclick = () => {
          if (onCopy) onCopy(rawCode, copyBtn)
        }
        bar.append(label, copyBtn)
        const pre = document.createElement('pre')
        const code = document.createElement('code')
        code.textContent = rawCode
        pre.append(code)
        box.append(bar, pre)
        parent.append(box)
        continue
      }

      // Heading
      const h = headingLine(line)
      if (h) {
        const level = h[1].length
        const el = document.createElement('h' + Math.min(6, level + 2))
        el.className = 'md-h md-h' + level
        appendInline(el, (h[2] || '').trim())
        parent.append(el)
        i++
        continue
      }

      // Horizontal rule
      if (hrLine(line)) {
        const hr = document.createElement('hr')
        hr.className = 'md-hr'
        parent.append(hr)
        i++
        continue
      }

      // Blockquote
      if (quoteLine(line)) {
        const quoted = []
        while (i < lines.length && quoteLine(lines[i])) {
          quoted.push(lines[i].replace(/^ {0,3}>\s?/, ''))
          i++
        }
        const bq = document.createElement('blockquote')
        if (blockDepth < 4) renderBlocks(bq, quoted, blockDepth + 1)
        else {
          const p = document.createElement('p')
          appendInline(p, quoted.join('\n'))
          bq.append(p)
        }
        parent.append(bq)
        continue
      }

      // GFM pipe table
      const aligns = line.includes('|') ? parseTableAlign(lines[i + 1]) : null
      const headers = aligns ? splitTableRow(line) : null
      if (aligns && headers.length === aligns.length) {
        i += 2
        const rows = []
        while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !fenceStart(lines[i])) {
          rows.push(splitTableRow(lines[i]))
          i++
        }
        const wrap = document.createElement('div')
        wrap.className = 'md-table-wrap'
        const table = document.createElement('table')
        const thead = document.createElement('thead')
        const headTr = document.createElement('tr')
        for (let c = 0; c < aligns.length; c++) {
          const th = document.createElement('th')
          th.style.textAlign = aligns[c]
          appendInline(th, headers[c] || '')
          headTr.append(th)
        }
        thead.append(headTr)
        table.append(thead)
        if (rows.length) {
          const tbody = document.createElement('tbody')
          for (const row of rows) {
            const tr = document.createElement('tr')
            for (let c = 0; c < aligns.length; c++) {
              const td = document.createElement('td')
              td.style.textAlign = aligns[c]
              appendInline(td, row[c] || '')
              tr.append(td)
            }
            tbody.append(tr)
          }
          table.append(tbody)
        }
        wrap.append(table)
        parent.append(wrap)
        continue
      }

      // Unordered / ordered list
      const ul = ulLine(line)
      const ol = !ul && olLine(line)
      if (ul || ol) {
        const list = document.createElement(ul ? 'ul' : 'ol')
        if (ol && ol[1] !== '1') list.start = Number(ol[1])
        const matcher = ul ? ulLine : olLine
        while (i < lines.length) {
          const m = matcher(lines[i])
          if (!m) break
          const itemLines = [ul ? m[1] : m[2]]
          i++
          while (
            i < lines.length &&
            lines[i].trim() &&
            !isBlockStart(lines, i) &&
            /^(?: {2,}|\t)/.test(lines[i])
          ) {
            itemLines.push(lines[i].trim())
            i++
          }
          const li = document.createElement('li')
          let target = li
          let first = itemLines[0]
          if (ul) {
            const task = first.match(/^\[([ xX])\]\s+(.*)$/)
            if (task) {
              li.className = 'md-task'
              const box = document.createElement('input')
              box.type = 'checkbox'
              box.disabled = true
              box.checked = task[1].toLowerCase() === 'x'
              target = document.createElement('span')
              li.append(box, target)
              first = task[2]
            }
          }
          itemLines[0] = first
          itemLines.forEach((part, idx) => {
            if (idx > 0) target.append(document.createElement('br'))
            appendInline(target, part)
          })
          list.append(li)
        }
        parent.append(list)
        continue
      }

      // Paragraph (preserve soft line breaks inside a paragraph)
      const paraLines = [line]
      i++
      while (i < lines.length && !isBlockStart(lines, i)) {
        paraLines.push(lines[i])
        i++
      }
      const p = document.createElement('p')
      paraLines.forEach((part, idx) => {
        if (idx > 0) p.append(document.createElement('br'))
        appendInline(p, part)
      })
      parent.append(p)
    }
  }

  return function renderMarkdown(source) {
    const frag = document.createDocumentFragment()
    const normalized = String(source ?? '').replace(/\r\n?/g, '\n')
    renderBlocks(frag, normalized.split('\n'))
    return frag
  }
}
