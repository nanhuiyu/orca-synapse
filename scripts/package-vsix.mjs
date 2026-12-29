import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createVSIX } from '@vscode/vsce'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (file) => readFile(join(root, file), 'utf8')
const manifest = JSON.parse(await read('vscode-extension/package.json'))
if (manifest.version !== JSON.parse(await read('package.json')).version)
  throw Error('Extension and server versions must match')
const output = join(root, 'artifacts', manifest.name + '-' + manifest.version + '.vsix')

// Stage only the files the sidebar and MCP server use. In particular, never ship
// generated Orca manifests, local paths, session data or the source node_modules.
const files = [
  'LICENSE',
  'CHANGELOG.md',
  'vscode-extension/extension.cjs',
  'vscode-extension/bridge.mjs',
  ...[
    'graph.js',
    'history-panel.js',
    'markdown.js',
    'panel.css',
    'panel.html',
    'panel.js',
    'dsh-log.mjs',
    'antigravity.mjs',
    'import.mjs',
    'local-catalog.mjs',
    'local-history.mjs',
    'local-rpc.mjs',
    'mcp-meta.mjs',
    'store.mjs',
  ].map((file) => 'plugin/src/' + file),
]

async function notices(inputs) {
  const packages = new Set()
  for (const file of Object.keys(inputs)) {
    const match = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)
    if (match) packages.add(match[1])
  }
  const sections = [await read('THIRD_PARTY_NOTICES.md')]
  for (const dir of [...packages].sort()) {
    const pkg = JSON.parse(await read(dir + '/package.json'))
    const license = await read(dir + '/LICENSE')
    sections.push('## ' + pkg.name + ' ' + pkg.version + '\n\n' + license.trim())
  }
  return sections.join('\n\n') + '\n'
}

const stage = await mkdtemp(join(tmpdir(), 'synapse-package-'))
try {
  async function copy(src, dest = src) {
    const target = join(stage, dest)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(root, src), target)
  }
  for (const file of files) await copy(file)
  await copy('vscode-extension/README.md', 'README.md')
  await copy('vscode-extension/media/synapse.svg', 'media/synapse.svg')
  manifest.main = './vscode-extension/extension.cjs'
  manifest.files = [...files, 'media/synapse.svg', 'server.mjs', 'THIRD_PARTY_NOTICES.md']
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')

  // Keep asset-relative import.meta.url in the shared modules. Bundle only npm
  // dependencies so the installed server needs no npm install or network access.
  const { metafile, outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ['server.mjs'],
    write: false,
    bundle: true,
    external: ['./plugin/src/*'],
    platform: 'node',
    format: 'esm',
    target: 'node22.19',
    minify: true,
    metafile: true,
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  })
  await writeFile(join(stage, 'server.mjs'), outputFiles[0].contents)
  await writeFile(join(stage, 'THIRD_PARTY_NOTICES.md'), await notices(metafile.inputs))
  await mkdir(dirname(output), { recursive: true })
  await createVSIX({
    cwd: stage,
    packagePath: output,
    dependencies: false,
    allowMissingRepository: true,
  })
  console.log('Created', output)
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 4 })
}
