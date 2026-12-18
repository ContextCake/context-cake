import fs from 'node:fs'
import path from 'node:path'
import { channel } from 'node:diagnostics_channel'
import { fileURLToPath } from 'node:url'
import { readCliVersion } from '../cli/version.mjs'
import { queueWeeklyRetrieval, readWeeklyMetricsPolicy } from './weekly-retrieval.mjs'
import { pathToFileURL } from 'node:url'
import { createTelemetry } from './telemetry.mjs'
const [entry, configPath, ...args] = process.argv.slice(2)
const telemetry = createTelemetry({ configPath, role: 'mcp' })
process.argv = [process.execPath, entry, ...args]
process.once('exit', () => telemetry.close())
const here = path.dirname(fileURLToPath(import.meta.url))
if (fs.existsSync(path.join(here, '..', '..', 'app.asar'))) {
  const policy = readWeeklyMetricsPolicy(path.join(here, '..', '..', 'app.asar', 'package.json'))
  const version = readCliVersion(path.join(here, '..', 'cli'))
  channel('contextcake:successful-retrieval').subscribe(() => {
    queueWeeklyRetrieval({ directory: path.dirname(configPath), version, policy })
  })
}
await import(pathToFileURL(path.resolve(entry)).href)
