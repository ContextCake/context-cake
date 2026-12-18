import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  npmRetrievalAsset,
  prepareWeeklyRetrieval,
  reportWeeklyRetrieval,
  weeklyRetrievalNotice,
} from '../src/observability/weekly-retrieval.mjs'

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'contextcake-weekly-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('only a fresh desktop config is enrolled, and enrollment survives relaunch', (t) => {
  const existing = fixture(t)
  fs.writeFileSync(path.join(existing, 'settings.json'), '{"anonymousMetrics":false}')
  assert.equal(prepareWeeklyRetrieval(existing), false)
  const fresh = fixture(t)
  assert.equal(prepareWeeklyRetrieval(fresh), true)
  fs.writeFileSync(path.join(fresh, 'manifest.json'), '{}')
  assert.equal(prepareWeeklyRetrieval(fresh), true)
  assert.equal(weeklyRetrievalNotice(false).defaultId, 1)
  assert.equal(weeklyRetrievalNotice(true).defaultId, 0)
})

test('notice and current preference gate reporting, with one attempt per UTC week', async (t) => {
  const directory = fixture(t)
  const settings = path.join(directory, 'settings.json')
  const calls = []
  const asset = npmRetrievalAsset({ platform: 'linux', arch: 'x64' })
  const version = '1.2.3'
  const sunday = Date.parse('2026-12-20T23:59:59Z')
  const monday = Date.parse('2026-12-21T00:00:00Z')
  const report = (time, policy) => reportWeeklyRetrieval({
    directory, version, asset, time, policy,
    fetchImpl: async (url, options) => {
      calls.push(url)
      assert.equal(options.body, undefined)
      throw new Error('ambiguous delivery')
    },
  })
  fs.writeFileSync(settings, '{"anonymousMetrics":true}')
  await report(sunday)
  fs.writeFileSync(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":false}')
  await report(sunday)
  fs.writeFileSync(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":true}')
  await report(sunday, 'opt-out')
  fs.writeFileSync(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":true,"weeklyMetricsConsent":"default"}')
  await report(sunday, 'opt-in')
  assert.deepEqual(calls, [])

  await report(sunday, 'opt-out')
  fs.writeFileSync(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":true,"weeklyMetricsConsent":"explicit"}')
  await Promise.all([report(sunday), report(sunday), report(sunday)])
  await report(monday)
  assert.deepEqual(calls, Array(2).fill(
    'https://github.com/ContextCake/context-cake/releases/download/app-v1.2.3/weekly-retrieval-npm-linux-x64.txt',
  ))
  fs.writeFileSync(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":false}')
  await report(monday + 7 * 24 * 60 * 60 * 1000)
  assert.equal(calls.length, 2)
})
