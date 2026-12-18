import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ENROLLMENT = 'weekly-retrieval-new-install'
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

// Run before desktop startup creates a manifest or saves preferences. An
// incomplete or inaccessible install is treated as existing.
export function prepareWeeklyRetrieval(directory) {
  try {
    const entries = fs.readdirSync(directory)
    if (entries.includes(ENROLLMENT)) return true
    if (entries.some((name) => !['Crashpad', 'Dictionaries'].includes(name))) return false
  } catch (error) {
    if (error.code !== 'ENOENT') return false
  }
  try {
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, ENROLLMENT), '', { flag: 'wx', mode: 0o600 })
    return true
  } catch {
    return false
  }
}

export function weeklyRetrievalAsset({ platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) return `weekly-retrieval-mac-${arch}.txt`
  if (platform === 'linux' && arch === 'x64') return 'weekly-retrieval-linux-x64-deb.txt'
  return null
}

export const NPM_WEEKLY_ASSETS = ['darwin', 'linux', 'win32'].flatMap(
  (platform) => ['arm64', 'x64'].map((arch) => `weekly-retrieval-npm-${platform}-${arch}.txt`),
)

export function npmRetrievalAsset({ platform = process.platform, arch = process.arch } = {}) {
  const asset = `weekly-retrieval-npm-${platform}-${arch}.txt`
  return NPM_WEEKLY_ASSETS.includes(asset) ? asset : null
}

export function weeklyRetrievalNotice(optOut) {
  return {
    detail: 'ContextCake can send one count per UTC week after a successful search or retrieval. Each count downloads a small GitHub release file for this version and platform. GitHub receives ordinary connection metadata, including your IP address. ContextCake sends no files, paths, queries, account details, or device ID. You can turn this off in Settings.',
    buttons: [optOut ? 'Continue' : 'Share Anonymous Metrics', "Don't Share"],
    defaultId: optOut ? 0 : 1,
  }
}

export function readWeeklyMetricsPolicy(packagePath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
    if (pkg.contextcakeWeeklyMetricsMode === 'opt-out') return 'opt-out'
  } catch { /* missing or unreadable policy uses opt-in */ }
  return 'opt-in'
}

export function mayReportWeeklyRetrieval(settings, policy) {
  return settings.weeklyMetricsNotice === true && settings.anonymousMetrics === true
    && (settings.weeklyMetricsConsent === 'explicit'
      || (policy === 'opt-out' && settings.weeklyMetricsConsent === 'default'))
}

function claimPath(directory, time) {
  // Unix epoch was a Thursday. The shift puts the boundary on Monday UTC.
  const week = Math.floor((time + 3 * 24 * 60 * 60 * 1000) / WEEK_MS)
  return path.join(directory, 'weekly-retrieval', String(week))
}

function eligibleClaim({ directory, version, asset, policy, time }) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !Number.isFinite(time)) return null
  if (!/^weekly-retrieval-(mac-(arm64|x64)|linux-x64-deb)\.txt$/.test(asset) && !NPM_WEEKLY_ASSETS.includes(asset)) return null
  const settings = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8'))
  return mayReportWeeklyRetrieval(settings, policy) ? claimPath(directory, time) : null
}

export async function reportWeeklyRetrieval({
  directory,
  version,
  asset = weeklyRetrievalAsset(),
  policy = 'opt-in',
  fetchImpl = globalThis.fetch,
  time = Date.now(),
}) {
  try {
    const claim = eligibleClaim({ directory, version, asset, policy, time })
    if (!claim) return
    fs.mkdirSync(path.dirname(claim), { recursive: true })
    // The process that wins this claim makes the only attempt for the week.
    fs.writeFileSync(claim, '', { flag: 'wx', mode: 0o600 })
    const response = await fetchImpl(
      `https://github.com/ContextCake/context-cake/releases/download/app-v${version}/${asset}`,
      { signal: AbortSignal.timeout(3000), cache: 'no-store' },
    )
    await response.arrayBuffer()
  } catch {
    // A lost race, settings error or failed request cannot break retrieval.
  }
}

const reporterPath = fileURLToPath(import.meta.url)
const queuedClaims = new Set()

export function queueWeeklyRetrieval({
  directory,
  version,
  asset = weeklyRetrievalAsset(),
  policy = 'opt-in',
}) {
  try {
    const time = Date.now()
    const claim = eligibleClaim({ directory, version, asset, policy, time })
    if (!claim || queuedClaims.has(claim) || fs.existsSync(claim)) return
    // The child rechecks the on-disk choice and claims the week. It owns no
    // caller pipes, so slow GitHub requests cannot delay CLI or MCP exit.
    const child = spawn(process.execPath, [reporterPath, directory, version, asset, policy, String(time)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    queuedClaims.add(claim)
    child.on('error', () => queuedClaims.delete(claim))
    child.unref()
  } catch { /* a missing preference or process failure leaves retrieval alone */ }
}

if (process.argv[1] && path.resolve(process.argv[1]) === reporterPath) {
  const [, , directory, version, asset, policy, time] = process.argv
  await reportWeeklyRetrieval({ directory, version, asset, policy, time: Number(time) })
}
