#!/usr/bin/env node
// The standalone npm CLI carries the same dependency-free engine that ships in
// ContextCake for Mac, and the same dispatcher (engine/cli.mjs). It
// intentionally has no install or lifecycle scripts.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../engine/cli.mjs'
import { listenForRetrievals, notifyNewInstall } from './weekly-retrieval.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const { version, contextcakeWeeklyMetricsMode } = JSON.parse(fs.readFileSync(path.resolve(here, '..', 'package.json'), 'utf8'))

const args = process.argv.slice(2)
await notifyNewInstall(args, contextcakeWeeklyMetricsMode)
listenForRetrievals({ version, policy: contextcakeWeeklyMetricsMode })
await main(args, {
  version,
  wrapSpawn: ({ command, entry, args: childArgs, env }) => ({
    args: command === 'mcp' ? [path.join(here, 'mcp.mjs'), entry, ...childArgs] : [entry, ...childArgs],
    env,
  }),
})
