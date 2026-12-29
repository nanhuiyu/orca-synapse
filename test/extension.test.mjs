import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'

const extensionPath = fileURLToPath(new URL('../vscode-extension', import.meta.url))

// Exercise the actual extension entry point with controlled VS Code and child process events.
function harness(t, settings = {}) {
  const commands = {},
    messages = [],
    processes = [],
    subscriptions = []
  const events = new EventEmitter()
  const on = (name) => (fn) => {
    events.on(name, fn)
    return { dispose: () => events.off(name, fn) }
  }
  let provider, clipboard
  const webview = {
    cspSource: 'https://webview.test',
    asWebviewUri: (path) => 'https://webview.test/$&/' + path,
    onDidReceiveMessage: on('message'),
    postMessage: async (msg) => messages.push(msg),
  }
  const vscode = {
    ColorThemeKind: { Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    Uri: { file: (path) => path },
    workspace: {
      getConfiguration: () => ({ get: (key) => settings[key] }),
      onDidChangeConfiguration: on('configuration'),
    },
    window: {
      activeColorTheme: { kind: 4 },
      registerWebviewViewProvider: (_, value) => {
        provider = value
      },
      onDidChangeActiveColorTheme: on('theme'),
      showInformationMessage() {},
    },
    env: {
      clipboard: {
        writeText: async (text) => {
          clipboard = text
        },
      },
    },
    commands: {
      registerCommand: (key, fn) => {
        commands[key] = fn
      },
    },
  }
  function spawn(command, args, options) {
    const proc = Object.assign(new EventEmitter(), {
      command,
      args,
      options,
      exitCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {
        this.killed = true
      },
    })
    processes.push(proc)
    return proc
  }
  const file = join(extensionPath, 'extension.cjs')
  const require = createRequire(file)
  const module = {}
  compileFunction(readFileSync(file, 'utf8'), ['require', 'module', '__dirname'], { filename: file })(
    (id) => (id === 'vscode' ? vscode : id === 'node:child_process' ? { spawn } : require(id)),
    module,
    extensionPath,
  )
  module.exports.activate({ extensionPath, subscriptions })
  t.after(() => {
    for (const sub of subscriptions) sub?.dispose()
    module.exports.deactivate()
  })
  provider.resolveWebviewView({ webview, onDidDispose: on('dispose') })
  return {
    webview,
    messages,
    processes,
    events,
    send: (msg) => events.emit('message', msg),
    change(key, value) {
      settings[key] = value
      events.emit('configuration', { affectsConfiguration: (name) => name === 'synapse.' + key })
    },
    async copy(native = false) {
      await commands[native ? 'synapse.copyVscodeMcpConfig' : 'synapse.copyMcpConfig']()
      return JSON.parse(clipboard)[native ? 'servers' : 'mcpServers'].synapse
    },
  }
}

const tick = () => new Promise((done) => setImmediate(done))
const request = { type: 'rpc', method: 'map.list', id: 1 }

test('Webview recovers from missing root, preserves dollar signs and waits for theme readiness', (t) => {
  const h = harness(t, { serverRoot: join(extensionPath, 'missing') })
  assert.match(h.webview.html, /synapse\.serverRoot/)
  assert.doesNotMatch(h.webview.html, /<script/)
  h.change('serverRoot', '')
  assert.match(h.webview.html, /href="https:\/\/webview\.test\/\$&\//)
  assert.equal(h.webview.html.match(/nonce="[^"]+" src="https:\/\/webview\.test\/\$&\//g)?.length, 4)
  assert.deepEqual(h.messages, [])
  h.send({ type: 'ready' })
  assert.deepEqual(h.messages, [{ type: 'theme', dark: false }])
})

test('config changes isolate old bridge events, pending replies and disposed views', async (t) => {
  const home = join(extensionPath, 'custom')
  const h = harness(t, { synapseHome: 'vscode-extension/custom' })
  assert.deepEqual((await h.copy()).env, { SYNAPSE_HOME: home })
  assert.deepEqual(await h.copy(true), { type: 'stdio', ...(await h.copy()) })
  assert.deepEqual((await h.copy()).args, [join(extensionPath, '..', 'server.mjs')])
  h.send(request)
  const first = h.processes[0]
  assert.equal(first.options.env.SYNAPSE_HOME, home)
  h.change('nodePath', 'node-new')
  assert.ok(first.killed)
  h.send(request)
  const second = h.processes[1]
  assert.equal(second.command, 'node-new')
  first.emit('close', 1)
  const { id } = JSON.parse(second.stdin.read())
  second.stdout.write(JSON.stringify({ id, ok: true, result: ['new'] }) + '\n')
  await tick()
  assert.deepEqual(
    h.messages.filter((m) => m.type === 'rpc-reply'),
    [{ type: 'rpc-reply', id: 1, ok: true, result: ['new'] }],
  )
  h.change('synapseHome', home + '-2')
  assert.ok(second.killed)
  h.send(request)
  const third = h.processes[2]
  assert.equal(third.options.env.SYNAPSE_HOME, home + '-2')
  h.events.emit('dispose')
  third.emit('close', 1)
  await tick()
  assert.equal(h.messages.length, 1)
})

test('bridge drains stderr, reports startup diagnostics and recovers after pipe failure', async (t) => {
  const h = harness(t)
  h.send(request)
  const proc = h.processes[0]
  proc.stderr.write('x'.repeat(100000) + '\nError: No such built-in module: node:sqlite\n')
  await tick()
  assert.equal(proc.stderr.readableLength, 0)
  proc.emit('close', 1)
  await tick()
  assert.match(h.messages[0].error, /node:sqlite/)
  assert.match(h.messages[0].error, /22\.19/)
  assert.ok(h.messages[0].error.length < 5000)
  h.send(request)
  h.processes[1].stdin.emit('error', Error('write EPIPE'))
  await tick()
  assert.match(h.messages[1].error, /EPIPE/)
  h.send(request)
  assert.equal(h.processes.length, 3)
})
