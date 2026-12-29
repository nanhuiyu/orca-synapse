'use strict'
const vscode = require('vscode')
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const readline = require('node:readline')

class SynapseBridge {
  constructor(getConfig) {
    this.getConfig = getConfig
    this.connection = null
    this.seq = 0
  }
  ensureStarted() {
    if (this.connection) return this.connection
    const { nodePath, synapseHome, serverRoot } = this.getConfig()
    const bridgePath = path.join(serverRoot, 'vscode-extension', 'bridge.mjs')
    const env = { ...process.env }
    if (synapseHome) env.SYNAPSE_HOME = synapseHome
    const proc = spawn(nodePath || 'node', [bridgePath], {
      cwd: serverRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    // A previous process may still emit close/error after a configuration change.
    const pending = new Map()
    let diagnostics = ''
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-2048)
    })
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      if (!line.trim()) return
      let reply
      try {
        reply = JSON.parse(line)
      } catch {
        return
      }
      const entry = pending.get(reply.id)
      if (!entry) return
      pending.delete(reply.id)
      clearTimeout(entry.timer)
      if (reply.ok) entry.resolve(reply.result)
      else entry.reject(new Error(reply.error || 'Synapse bridge error'))
    })
    const stop = (reason, kill = true) => {
      if (this.connection?.proc !== proc) return
      this.connection = null
      rl.close()
      const detail = diagnostics.trim()
      const error = new Error(reason + (detail ? '\n' + detail : ''))
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(error)
      }
      pending.clear()
      if (kill && !proc.killed && proc.exitCode === null) proc.kill()
    }
    const pipeError = (err) => stop('Synapse 桥接通信失败：' + err.message)
    proc.stdin.on('error', pipeError)
    proc.stderr.on('error', pipeError)
    rl.on('error', pipeError)
    proc.on('error', (err) => stop('无法启动 Synapse Node 桥接（需要 Node >= 22.19）：' + err.message))
    proc.on('close', (code, signal) =>
      stop(
        `Synapse 桥接进程已退出（${signal || 'code ' + code}），请检查 synapse.nodePath 和 Node >= 22.19。`,
        false,
      ),
    )
    this.connection = { proc, pending, stop, pipeError }
    return this.connection
  }
  request(method, input = {}, timeoutMs = 20000) {
    const { proc, pending, pipeError } = this.ensureStarted()
    return new Promise((resolveReq, rejectReq) => {
      const id = ++this.seq
      const line = JSON.stringify({ id, method, input }) + '\n'
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectReq(new Error('Synapse 桥接请求超时'))
      }, timeoutMs)
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer })
      try {
        proc.stdin.write(line, (err) => {
          if (err) pipeError(err)
        })
      } catch (err) {
        pipeError(err)
      }
    })
  }
  dispose() {
    this.connection?.stop('Synapse 桥接已关闭')
  }
}

function isDarkTheme(kind) {
  return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast
}

function isSafeExternalUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    return ['http:', 'https:', 'mailto:'].includes(u.protocol)
  } catch {
    return false
  }
}

let activeBridge = null

function activate(context) {
  const getConfig = () => {
    const cfg = vscode.workspace.getConfiguration('synapse')
    // Both the VSIX and the checkout keep this file in <runtime>/vscode-extension.
    const serverRoot = path.resolve(cfg.get('serverRoot') || path.join(__dirname, '..'))
    const home = cfg.get('synapseHome') || process.env.SYNAPSE_HOME
    return {
      nodePath: cfg.get('nodePath') || 'node',
      synapseHome: home ? path.resolve(serverRoot, home) : '',
      serverRoot,
    }
  }
  const bridge = (activeBridge = new SynapseBridge(getConfig))
  let currentView = null

  let revision = 0
  function renderView(webviewView) {
    revision++
    const { serverRoot } = getConfig()
    const panelDir = path.join(serverRoot, 'plugin', 'src')
    let html
    try {
      html = fs.readFileSync(path.join(panelDir, 'panel.html'), 'utf8')
      for (const file of ['panel.css', 'graph.js', 'markdown.js', 'history-panel.js', 'panel.js']) {
        fs.accessSync(path.join(panelDir, file), fs.constants.R_OK)
      }
      fs.accessSync(path.join(serverRoot, 'vscode-extension', 'bridge.mjs'), fs.constants.R_OK)
    } catch {
      webviewView.webview.options = { enableScripts: false, localResourceRoots: [] }
      webviewView.webview.html = `<!doctype html><html lang="zh-CN"><head>
          <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
          </head><body><h2>无法加载 Synapse 侧栏</h2>
          <p>请清空设置中的 <code>synapse.serverRoot</code>，恢复使用扩展自带的文件。
          如需使用源码，请将它指向完整的 orca-synapse 仓库根目录。修改设置后侧栏会自动重新加载。</p>
          <p>如果默认设置下仍无法加载，请重新安装完整的 VSIX。</p></body></html>`
      return
    }
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(panelDir)],
    }
    const nonce = crypto.randomBytes(16).toString('base64')
    const uriOf = (name) => webviewView.webview.asWebviewUri(vscode.Uri.file(path.join(panelDir, name)))
    const csp = [
      "default-src 'none'",
      `style-src ${webviewView.webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webviewView.webview.cspSource} data:`,
      `font-src ${webviewView.webview.cspSource}`,
    ].join('; ')
    webviewView.webview.html = html
      .replace(
        '<meta charset="utf-8" />',
        () =>
          `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`,
      )
      .replace('href="panel.css"', () => `href="${uriOf('panel.css')}"`)
      .replace(
        /src="(graph|markdown|history-panel|panel)\.js"/g,
        (_, name) => `nonce="${nonce}" src="${uriOf(name + '.js')}"`,
      )
  }

  const provider = {
    resolveWebviewView(webviewView) {
      currentView = webviewView
      const postTheme = () =>
        webviewView.webview.postMessage({
          type: 'theme',
          dark: isDarkTheme(vscode.window.activeColorTheme.kind),
        })
      const themeSub = vscode.window.onDidChangeActiveColorTheme(postTheme)
      webviewView.onDidDispose(() => {
        themeSub.dispose()
        messageSub.dispose()
        if (currentView === webviewView) currentView = null
      })

      const messageSub = webviewView.webview.onDidReceiveMessage(async (msg) => {
        if (currentView !== webviewView || !msg || typeof msg !== 'object') return
        if (msg.type === 'ready') return postTheme()
        if (msg.type === 'open-external' && isSafeExternalUrl(msg.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url))
          return
        }
        if (msg.type === 'rpc') {
          const version = revision
          const reply = (payload) => {
            if (currentView === webviewView && version === revision)
              return webviewView.webview.postMessage({ type: 'rpc-reply', id: msg.id, ...payload })
          }
          try {
            const timeoutMs = ['orca.preview', 'history.list'].includes(msg.method) ? 65000 : 20000
            const result = await bridge.request(msg.method, msg.input ?? {}, timeoutMs)
            return reply({ ok: true, result })
          } catch (err) {
            return reply({
              ok: false,
              error: err?.message || String(err),
            })
          }
        }
      })
      renderView(webviewView)
    },
  }

  async function copyConfig(native) {
    const { nodePath, serverRoot, synapseHome } = getConfig()
    const server = {
      command: nodePath,
      args: [path.join(serverRoot, 'server.mjs')],
      ...(synapseHome ? { env: { SYNAPSE_HOME: synapseHome } } : {}),
    }
    const cfg = native
      ? { servers: { synapse: { type: 'stdio', ...server } } }
      : { mcpServers: { synapse: server } }
    await vscode.env.clipboard.writeText(JSON.stringify(cfg, null, 2))
    vscode.window.showInformationMessage(
      native ? '已复制 VS Code 的 mcp.json 配置。' : '已复制 Synapse MCP 配置 JSON 到剪贴板。',
    )
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        !['synapse.nodePath', 'synapse.synapseHome', 'synapse.serverRoot'].some((key) =>
          event.affectsConfiguration(key),
        )
      )
        return
      bridge.dispose()
      if (currentView) renderView(currentView)
    }),
    vscode.window.registerWebviewViewProvider('synapse.mapView', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('synapse.openMap', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.synapse-sidebar')
    }),
    vscode.commands.registerCommand('synapse.refresh', () => {
      currentView?.webview.postMessage({ type: 'refresh' })
    }),
    vscode.commands.registerCommand('synapse.copyMcpConfig', () => copyConfig(false)),
    vscode.commands.registerCommand('synapse.copyVscodeMcpConfig', () => copyConfig(true)),
    { dispose: () => bridge.dispose() },
  )
}

function deactivate() {
  activeBridge?.dispose()
  activeBridge = null
}

module.exports = { activate, deactivate }
