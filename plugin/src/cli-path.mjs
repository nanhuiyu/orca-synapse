import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

let localCli = null
try {
  const file = fileURLToPath(new URL('./cli-path.local.json', import.meta.url))
  if (existsSync(file)) localCli = JSON.parse(readFileSync(file, 'utf8')).cli || null
} catch {}

export default process.env.ORCA_CLI_COMMAND ||
  localCli ||
  (process.platform === 'linux' ? 'orca-ide' : 'orca')
