import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { listenForRetrievals } from './weekly-retrieval.mjs'

const [entry, ...args] = process.argv.slice(2)
const { version, contextcakeWeeklyMetricsMode } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
listenForRetrievals({ version, policy: contextcakeWeeklyMetricsMode })
process.argv = [process.execPath, entry, ...args]
await import(pathToFileURL(entry).href)
