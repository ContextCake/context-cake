import fs from 'node:fs'
import path from 'node:path'
import { channel } from 'node:diagnostics_channel'
import { createInterface } from 'node:readline/promises'
import { resolvePaths } from '../engine/platform-paths.mjs'
import { npmRetrievalAsset, queueWeeklyRetrieval } from './retrieval-reporter.mjs'

export function listenForRetrievals({ version, policy }) {
  if (process.env.CONTEXTCAKE_NO_METRICS === '1' || process.env.CI) return
  const directory = path.join(resolvePaths().config, 'npm-weekly-retrieval')
  channel('contextcake:successful-retrieval').subscribe(() => {
    queueWeeklyRetrieval({ directory, version, policy, asset: npmRetrievalAsset() })
  })
}

export async function notifyNewInstall(args, policy) {
  if (args[0] !== 'init' || args.length !== 1 || !process.stdin.isTTY || !process.stderr.isTTY
    || process.env.CONTEXTCAKE_MANIFEST || process.env.CONTEXTCAKE_NO_METRICS === '1'
    || process.env.CI || !npmRetrievalAsset()) return

  const { config, manifest } = resolvePaths()
  if (fs.existsSync(config) || fs.existsSync(manifest)) return
  const directory = path.join(config, 'npm-weekly-retrieval')
  const optOut = policy === 'opt-out'
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  const controller = new AbortController()
  prompt.once('close', () => controller.abort())
  try {
    const answer = await prompt.question(
      'ContextCake can count one successful retrieval per UTC week. It downloads a small GitHub release file for this version and platform. '
      + 'GitHub receives standard connection metadata, including your IP address. No queries, paths, content, or device ID are sent. '
      + 'Set CONTEXTCAKE_NO_METRICS=1 to disable.\nShare usage metrics? ' + (optOut ? '[Y/n] ' : '[y/N] '),
      { signal: controller.signal },
    )
    const value = answer.trim().toLowerCase()
    const explicit = value === 'y' || value === 'yes'
    const enabled = explicit || (value === '' && optOut)
    const weeklyMetricsConsent = explicit ? 'explicit' : enabled ? 'default' : 'declined'
    // Exclusive creation preserves any existing preference and fails closed if
    // another setup created the configuration while the notice was open.
    fs.mkdirSync(path.dirname(config), { recursive: true })
    fs.mkdirSync(config)
    fs.mkdirSync(directory)
    fs.writeFileSync(path.join(directory, 'settings.json'),
      JSON.stringify({ weeklyMetricsNotice: true, anonymousMetrics: enabled, weeklyMetricsConsent }), { flag: 'wx', mode: 0o600 })
  } catch {
    // Interrupted or unwritable setup still lets the CLI initialize normally.
  } finally {
    prompt.close()
  }
}
