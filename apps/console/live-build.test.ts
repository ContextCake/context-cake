// What each build ships. Runs a real Vite build in memory, so it fails if the
// live-only swap in vite.config.ts stops matching the imports it replaces.
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import demoFiles from './src/generated/demo-files.json'

const root = fileURLToPath(new URL('.', import.meta.url))
// Paths that exist only in the demo snapshot.
const markers = Object.keys(demoFiles.files)

async function bundle(mode: string): Promise<string> {
  const result = await build({ root, mode, logLevel: 'silent', build: { write: false } })
  const outputs = (Array.isArray(result) ? result : [result]) as { output: { type: string; code?: string }[] }[]
  return outputs.flatMap((r) => r.output.map((chunk) => chunk.code ?? '')).join('\n')
}

describe('demo data', () => {
  it('ships in the Web Demo build and not in the live build', async () => {
    expect(markers.length).toBeGreaterThan(0)
    const demo = await bundle('production')
    const live = await bundle('live')
    expect(markers.filter((m) => !demo.includes(m))).toEqual([])
    expect(markers.filter((m) => live.includes(m))).toEqual([])
  }, 60_000)
})
