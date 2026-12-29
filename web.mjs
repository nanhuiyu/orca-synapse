import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createLocalRpc } from './plugin/src/local-rpc.mjs'

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const MAX_BODY_BYTES = 2 * 1024 * 1024

const STATIC_ASSETS = new Map([
  ['/', { file: here('plugin/src/panel.html'), type: 'text/html; charset=utf-8', html: true }],
  ['/index.html', { file: here('plugin/src/panel.html'), type: 'text/html; charset=utf-8', html: true }],
  ['/panel.html', { file: here('plugin/src/panel.html'), type: 'text/html; charset=utf-8', html: true }],
  ['/panel.css', { file: here('plugin/src/panel.css'), type: 'text/css; charset=utf-8' }],
  ['/panel.js', { file: here('plugin/src/panel.js'), type: 'text/javascript; charset=utf-8' }],
  ['/graph.js', { file: here('plugin/src/graph.js'), type: 'text/javascript; charset=utf-8' }],
  ['/markdown.js', { file: here('plugin/src/markdown.js'), type: 'text/javascript; charset=utf-8' }],
  [
    '/history-panel.js',
    { file: here('plugin/src/history-panel.js'), type: 'text/javascript; charset=utf-8' },
  ],
])

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ba = Buffer.from(a),
    bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (status, message) => {
      if (done) return
      done = true
      const err = Error(message)
      err.status = status
      rejectBody(err)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(413, '请求体超过 2 MiB 上限')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        const raw = Buffer.concat(chunks, size).toString('utf8')
        resolveBody(raw ? JSON.parse(raw) : {})
      } catch {
        const err = Error('无效的 JSON 请求体')
        err.status = 400
        rejectBody(err)
      }
    })
    req.on('error', (err) => fail(400, err.message))
  })
}

export async function startWebServer({
  port = 4789,
  strictPort = false,
  dataDir = process.env.SYNAPSE_HOME,
  localReader,
} = {}) {
  const rpc = createLocalRpc({ mode: 'web', dataDir, localReader })
  const { store, history } = rpc
  const token = randomBytes(32).toString('hex')

  let actualPort = 0
  const allowedHosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`])
  const allowedOrigins = () =>
    new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`])

  const sendJson = (res, status, data) => {
    const body = JSON.stringify(data)
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body)
  }

  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host || ''
      if (!allowedHosts().has(host)) {
        sendJson(res, 403, { ok: false, error: '非法 Host 请求头' })
        return
      }

      const url = new URL(req.url || '/', `http://${host}`)
      if (req.method === 'GET' || req.method === 'HEAD') {
        const asset = STATIC_ASSETS.get(url.pathname)
        if (!asset) {
          sendJson(res, 404, { ok: false, error: 'Not Found' })
          return
        }
        let body = await readFile(asset.file, 'utf8')
        if (asset.html) {
          body = body.replace(
            '<meta charset="utf-8" />',
            `<meta charset="utf-8" />\n    <meta name="synapse-token" content="${token}" />`,
          )
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': asset.type,
          'Cache-Control': 'no-store',
        })
        res.end(req.method === 'HEAD' ? undefined : body)
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/rpc') {
        const origin = req.headers.origin
        if (origin && !allowedOrigins().has(origin)) {
          sendJson(res, 403, { ok: false, error: '拒绝跨源请求' })
          return
        }
        if (!safeEqual(String(req.headers['x-synapse-token'] || ''), token)) {
          sendJson(res, 403, { ok: false, error: '缺少或无效的本机会话令牌，请刷新页面' })
          return
        }
        const payload = await readJsonBody(req)
        try {
          const result = await rpc.request(payload?.method, payload?.input)
          sendJson(res, 200, { ok: true, result })
        } catch (err) {
          sendJson(res, err?.status === 404 ? 404 : 400, {
            ok: false,
            error: err?.message || String(err),
          })
        }
        return
      }

      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
    } catch (err) {
      sendJson(res, err?.status || 500, { ok: false, error: err?.message || '内部错误' })
    }
  })

  const listenOn = (p) =>
    new Promise((resolveListen, rejectListen) => {
      const onErr = (err) => {
        server.off('listening', onOk)
        rejectListen(err)
      }
      const onOk = () => {
        server.off('error', onErr)
        resolveListen(server.address().port)
      }
      server.once('error', onErr)
      server.once('listening', onOk)
      server.listen(p, '127.0.0.1')
    })

  try {
    actualPort = await listenOn(port).catch((err) => {
      if (err?.code === 'EADDRINUSE' && !strictPort && port !== 0) return listenOn(0)
      throw err
    })
  } catch (err) {
    rpc.close()
    throw err
  }

  const baseUrl = `http://127.0.0.1:${actualPort}`
  return {
    port: actualPort,
    url: baseUrl,
    token,
    dbPath: store.dbPath,
    store,
    history,
    close() {
      rpc.close()
      return new Promise((done) => {
        server.close(() => done())
        server.closeAllConnections?.()
      })
    },
  }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true })
    } else if (process.platform === 'darwin') {
      execFile('open', [url])
    } else {
      execFile('xdg-open', [url])
    }
  } catch {}
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2)
  const portFlag = argv.indexOf('--port')
  const rawPort = portFlag >= 0 ? argv[portFlag + 1] : process.env.SYNAPSE_PORT
  const strictPort = rawPort !== undefined
  const port = strictPort ? Number(rawPort) : 4789
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('无效端口号:', rawPort)
    process.exit(1)
  }
  const noOpen = argv.includes('--no-open')
  const instance = await startWebServer({ port, strictPort })
  console.log('Synapse Web 工作台已启动：', instance.url)
  console.log('共享数据库：', instance.dbPath)
  console.log('仅监听本机 127.0.0.1，按 Ctrl+C 停止。')
  console.log('提示：也可使用浏览器应用模式独立小窗打开：chrome --app=' + instance.url)
  if (!noOpen) openBrowser(instance.url)
  const shutdown = async () => {
    await instance.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
