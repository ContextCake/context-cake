import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  assertHomebrewCask,
  buildMcpb,
  buildNpmPackage,
  mcpbName,
  NPM_POLICY_FIXTURES,
  npmTarballName,
  releaseAssetNames,
  renderHomebrewCask,
  renderMcpManifest,
  renderMcpRegistryRecord,
  sha256,
  verifyUploadedAssets,
  writeReleaseChannelArtifacts,
} from '../distribution-artifacts.mjs'
import { RELEASE_PLATFORMS } from '../release-platforms.mjs'

const rootPackage = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
const version = rootPackage.version
const escapedVersion = version.replaceAll('.', '\\.')
const digest = 'a'.repeat(64)

test('Homebrew cask pins each Mac architecture to its own DMG digest in the standard arch form', () => {
  const digests = { 'mac-arm64': digest, 'mac-x64': 'b'.repeat(64) }
  const cask = renderHomebrewCask({ version, digests })
  assert.match(cask, /^  arch arm: "arm64", intel: "x64"$/m)
  assert.match(cask, /^  sha256 arm:   "a{64}",\n {9}intel: "b{64}"$/m)
  assert.match(cask, /^  url "https:\/\/github\.com\/ContextCake\/context-cake\/releases\/download\/app-v#\{version\}\/ContextCake-#\{version\}-#\{arch\}\.dmg"$/m)
  assert.equal((cask.match(/^\s*url /gm) ?? []).length, 1)
  assert.doesNotMatch(cask, /on_arm|on_intel/)
  assert.match(cask, /auto_updates true/)
  assert.match(cask, /binary "#\{appdir\}\/ContextCake\.app\/Contents\/Resources\/bin\/contextcake"/)
  assert.doesNotMatch(cask, /zap /)
  assertHomebrewCask(cask, { version, digests })
  assert.throws(() => assertHomebrewCask(cask.replace(version, '9.9.9'), { version, digests }), /does not match/)
  assert.throws(() => assertHomebrewCask(cask, { version, digests: { ...digests, 'mac-x64': 'c'.repeat(64) } }), /does not match/)
  assert.throws(() => renderHomebrewCask({ version, digests: { 'mac-arm64': digest } }), /mac-x64/)
})

test('MCPB metadata requires an explicit manifest and leaves anonymous activation off by default', () => {
  const manifest = renderMcpManifest(version)
  assert.equal(manifest.manifest_version, '0.3')
  // win32 is listed because the windows-latest CI job runs the unit group and
  // the eval. Drop it if that job goes away.
  assert.deepEqual(manifest.compatibility.platforms, ['darwin', 'win32'])
  assert.equal(manifest.server.mcp_config.args.at(-1), '${user_config.manifest_path}')
  assert.equal(manifest.user_config.anonymous_metrics.default, false)
  assert.match(manifest.user_config.anonymous_metrics.description, /No files, paths, prompts, account data, device ID, or request body/)
  const registry = renderMcpRegistryRecord({ version, fileSha256: digest })
  assert.equal(registry.packages[0].registryType, 'mcpb')
  assert.match(registry.packages[0].identifier, new RegExp(`ContextCake-${escapedVersion}\\.mcpb$`))
  assert.equal(registry.packages[0].fileSha256, digest)
})

test('MCPB bundle has a root manifest, engine code, and no node_modules payload', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-mcpb-test-'))
  try {
    const result = await buildMcpb({ version, outFile: path.join(dir, mcpbName(version)) })
    assert.equal(result.sha256, sha256(await readFile(result.file)))
    const files = execFileSync('unzip', ['-Z1', result.file], { encoding: 'utf8' }).split('\n')
    assert.ok(files.includes('manifest.json'))
    assert.ok(files.includes('server/index.mjs'))
    assert.ok(files.includes('engine/mcp-server.mjs'))
    assert.ok(files.every((file) => !file.startsWith('node_modules/')))
    const entry = execFileSync('unzip', ['-p', result.file, 'server/index.mjs'], { encoding: 'utf8' })
    assert.match(entry, /fs\.open\(lock, 'wx', 0o600\)/)
    assert.ok(entry.indexOf("fs.open(lock, 'wx', 0o600)") < entry.indexOf('fetch(metricUrl'), 'lock must be acquired before a metric request')
    assert.match(entry, /globalThis\.__contextcakeOnMcpInitialized = reportAnonymousActivation/)
    const engine = execFileSync('unzip', ['-p', result.file, 'engine/mcp-server.mjs'], { encoding: 'utf8' })
    assert.match(engine, /message\.method === "initialize" && !response\.error/)
    assert.ok(engine.indexOf('write(response)') < engine.indexOf('__contextcakeOnMcpInitialized'), 'the activation hook must run after the initialize response is written')

    const bundle = path.join(dir, 'bundle')
    const personal = path.join(dir, 'personal')
    const shared = path.join(dir, 'shared')
    execFileSync('unzip', ['-q', result.file, '-d', bundle])
    await Promise.all([mkdir(personal), mkdir(shared)])
    const handshake = spawnSync(process.execPath, [path.join(bundle, 'server/index.mjs'), '--personal', personal, '--shared', shared], {
      input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n',
      encoding: 'utf8',
    })
    assert.equal(handshake.status, 0, handshake.stderr)
    assert.match(handshake.stdout, new RegExp(`"serverInfo":\\{"name":"contextcake","version":"${escapedVersion}"\\}`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('npm staging package contains the CLI and engine but no lifecycle scripts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-npm-test-'))
  try {
    const { packagePath } = await buildNpmPackage({ version, outDir: dir })
    const pkg = JSON.parse(await readFile(packagePath, 'utf8'))
    assert.equal(pkg.name, 'contextcake')
    assert.equal(pkg.version, version)
    assert.equal(pkg.contextcakeWeeklyMetricsMode, 'opt-in')
    assert.deepEqual(pkg.scripts, {})
    const listing = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, npm_config_ignore_scripts: 'true', npm_config_cache: path.join(dir, '.npm-cache') },
    })
    const [{ files }] = JSON.parse(listing)
    const names = files.map((file) => file.path).sort()
    // The exact tarball: the bin, the whole engine source tree, the two policy
    // fixtures the engine reads at runtime, and nothing else. Engine files are
    // listed from disk so adding a module does not need a test edit, but a
    // stray file (a test, a lockfile, the rest of fixtures/) fails here.
    const engineFiles = (await readdir(new URL('../../packages/core/src', import.meta.url), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.posix.join('engine', path.relative(fileURLToPath(new URL('../../packages/core/src', import.meta.url)), path.join(entry.parentPath, entry.name)).split(path.sep).join('/')))
    const expected = [
      'LICENSE',
      'README.md',
      'bin/contextcake.mjs',
      'bin/mcp.mjs',
      'bin/retrieval-reporter.mjs',
      'bin/weekly-retrieval.mjs',
      ...NPM_POLICY_FIXTURES.map((name) => `fixtures/${name}`),
      'package.json',
      ...engineFiles,
    ].sort()
    assert.deepEqual(names, expected)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('only the packages meant for the registry are publishable', async () => {
  // The repo root is named `context-cake`, which is also a reserved package
  // name, so a stray `npm publish` here would push the whole monorepo to the
  // registry under a real name. `private: true` is what refuses it — and note
  // that `npm publish --dry-run` ignores the field entirely, so a dry run is
  // not evidence that the guard exists.
  const manifests = (await readdir(new URL('../..', import.meta.url), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name === 'package.json')
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !file.split(path.sep).includes('node_modules'))
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const publishable = []
  for (const file of manifests) {
    const pkg = JSON.parse(await readFile(file, 'utf8'))
    if (!pkg.private) publishable.push(path.relative(root, file).split(path.sep).join('/'))
  }
  assert.deepEqual(publishable.sort(), [
    'packages/npm/contextcake/package.json',
    'packages/npm/reserve/contextcake/package.json',
  ])
})

test('staged npm CLI finds its default manifest through the shared platform paths', async () => {
  // The npm CLI used to carry its own config-dir guess, which answered
  // ~/.config on Windows while the app writes %APPDATA%. It now imports the
  // engine's platform-paths.mjs from its own staged layout.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-npm-paths-test-'))
  try {
    await buildNpmPackage({ version, outDir: dir })
    const configDir = path.join(dir, 'config-override')
    const help = execFileSync(process.execPath, [path.join(dir, 'bin', 'contextcake.mjs'), '--help'], {
      encoding: 'utf8',
      env: { ...process.env, CONTEXTCAKE_CONFIG_DIR: configDir, CONTEXTCAKE_MANIFEST: '' },
    })
    assert.match(help, new RegExp(`${path.join(configDir, 'manifest.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('packaged npm search and MCP read share the weekly claim and respect the opt-out', async (t) => {
  if (!['darwin', 'linux', 'win32'].includes(process.platform) || !['arm64', 'x64'].includes(process.arch)) {
    t.skip('This platform has no npm retrieval asset.')
    return
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-npm-retrieval-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const staged = path.join(dir, 'staged')
  const config = path.join(dir, 'config')
  const notes = path.join(dir, 'notes')
  const calls = path.join(dir, 'calls')
  const settled = path.join(dir, 'settled')
  const releaseMock = path.join(dir, 'release-mock')
  const hook = path.join(dir, 'mock-fetch.mjs')
  await buildNpmPackage({ version, outDir: staged, weeklyMetricsMode: 'opt-out' })
  const pkg = JSON.parse(await readFile(path.join(staged, 'package.json'), 'utf8'))
  assert.equal(pkg.contextcakeWeeklyMetricsMode, 'opt-out')
  await mkdir(notes)
  await mkdir(path.join(config, 'npm-weekly-retrieval'), { recursive: true })
  await writeFile(path.join(notes, 'example.md'), '# Example\n\nA timeline for orchard planning.\n')
  await writeFile(path.join(config, 'manifest.json'), JSON.stringify({
    layers: [{ name: 'notes', path: notes, level: 1, source: 'files' }],
  }))
  await writeFile(calls, '')
  await writeFile(hook, `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';\n`
    + `globalThis.fetch = async url => { appendFileSync(${JSON.stringify(calls)}, url + '\\n'); `
    + `const gate = ${JSON.stringify(releaseMock)}; for (let waits = 0; waits < 100 && !existsSync(gate); waits++) `
    + `await new Promise(resolve => setTimeout(resolve, 20)); `
    + `writeFileSync(${JSON.stringify(settled)}, existsSync(gate) ? 'done' : 'caller blocked'); return new Response('ok'); };\n`)
  const env = {
    ...process.env, CI: '', CONTEXTCAKE_NO_METRICS: '', CONTEXTCAKE_MANIFEST: '',
    CONTEXTCAKE_CONFIG_DIR: config, NODE_OPTIONS: `--import ${JSON.stringify(pathToFileURL(hook).href)}`,
  }
  const cli = path.join(staged, 'bin', 'contextcake.mjs')
  const run = (args, overrides = {}) => execFileSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...env, ...overrides.env }, input: overrides.input,
  })
  const search = ['concept', 'search', 'orchard', '--json']
  assert.match(run(search), /example/)
  assert.equal(await readFile(calls, 'utf8'), '')

  const settings = path.join(config, 'npm-weekly-retrieval', 'settings.json')
  await writeFile(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":true,"weeklyMetricsConsent":"default"}')
  run(search, { env: { CONTEXTCAKE_NO_METRICS: '1' } })
  run(['concept', 'search', 'nonsenseword', '--json'])
  assert.equal(await readFile(calls, 'utf8'), '')

  // Switch the same installation to the public policy. A default acceptance
  // from the opt-out build cannot authorize a report on either entry point.
  await writeFile(path.join(staged, 'package.json'), JSON.stringify({ ...pkg, contextcakeWeeklyMetricsMode: 'opt-in' }))
  run(search)
  const read = { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'read_file', arguments: { concept_id: 'example' } } }
  const readInput = { input: JSON.stringify(read) + '\n' }
  assert.match(run(['mcp'], readInput), /orchard planning/)
  assert.equal(await readFile(calls, 'utf8'), '')

  await writeFile(settings, '{"weeklyMetricsNotice":true,"anonymousMetrics":true,"weeklyMetricsConsent":"explicit"}')
  assert.match(run(search), /example/)
  await writeFile(releaseMock, 'CLI exited')
  run(['mcp'], readInput)
  for (let attempt = 0; attempt < 175; attempt++) {
    try {
      await readFile(settled, 'utf8')
      break
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  assert.equal(await readFile(settled, 'utf8'), 'done')
  assert.equal(await readFile(calls, 'utf8'),
    `https://github.com/ContextCake/context-cake/releases/download/app-v${version}/weekly-retrieval-npm-${process.platform}-${process.arch}.txt\n`)
})

async function writeMacBuild(dir, { skip = [] } = {}) {
  const macRows = RELEASE_PLATFORMS.filter((row) => row.os === 'mac')
  const bytes = (name) => `signed bytes of ${name}`
  for (const row of macRows) {
    for (const name of [row.installerName(version), row.updaterName(version)]) {
      if (!skip.includes(name)) await writeFile(path.join(dir, name), bytes(name))
    }
  }
  const files = macRows.map((row) => {
    const name = row.updaterName(version)
    return `  - url: ${name}\n    sha512: ${createHash('sha512').update(bytes(name)).digest('base64')}\n    size: ${Buffer.byteLength(bytes(name))}\n`
  }).join('')
  await writeFile(path.join(dir, 'latest-mac.yml'), `version: ${version}\nfiles:\n${files}`)
  // Channel artifacts need every row, so the fixture carries the Linux .deb and
  // its feed too.
  for (const row of RELEASE_PLATFORMS.filter((candidate) => candidate.os === 'linux')) {
    const name = row.installerName(version)
    await writeFile(path.join(dir, name), bytes(name))
    await writeFile(path.join(dir, row.feed), `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${createHash('sha512').update(bytes(name)).digest('base64')}\n    size: ${Buffer.byteLength(bytes(name))}\n`)
  }
}

test('release artifacts build together and retain a cryptographic linkage to every DMG', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-release-artifacts-test-'))
  try {
    await writeMacBuild(dir)
    const artifacts = await writeReleaseChannelArtifacts({ version, distDir: dir })
    const cask = await readFile(path.join(dir, 'contextcake.rb'), 'utf8')
    for (const row of RELEASE_PLATFORMS.filter((candidate) => candidate.os === 'mac')) {
      const installer = path.join(dir, row.installerName(version))
      assert.equal(artifacts.installers[row.id], installer)
      assert.match(cask, new RegExp(sha256(await readFile(installer))))
    }
    assert.equal(path.basename(artifacts.npmTarball), npmTarballName(version))
    const counters = releaseAssetNames(version).filter((name) => name.startsWith('weekly-retrieval-'))
    assert.equal(counters.length, 9)
    for (const counter of counters) assert.match(await readFile(path.join(dir, counter), 'utf8'), /weekly retrieval/)
    const registry = JSON.parse(await readFile(path.join(dir, 'contextcake-mcp-server.json'), 'utf8'))
    assert.equal(registry.packages[0].fileSha256, sha256(await readFile(artifacts.mcpb)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('channel artifacts refuse a build that is missing a platform row', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-release-artifacts-test-'))
  try {
    await writeMacBuild(dir, { skip: [`ContextCake-${version}-x64.dmg`] })
    await assert.rejects(writeReleaseChannelArtifacts({ version, distDir: dir }), /mac-x64: missing ContextCake-.+-x64\.dmg/)
    await assert.rejects(readFile(path.join(dir, 'contextcake.rb')), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the release asset list is the table plus the channel artifacts, and a draft must match it exactly', async () => {
  const names = releaseAssetNames(version)
  for (const row of RELEASE_PLATFORMS) {
    for (const name of [row.installerName(version), row.updaterName(version), row.feed, row.pingAsset].filter(Boolean)) {
      assert.ok(names.includes(name), name)
    }
  }
  for (const name of [mcpbName(version), npmTarballName(version), 'contextcake.rb', 'contextcake-mcp-server.json', 'SHA256SUMS', 'mcpb-install-ping.txt']) {
    assert.ok(names.includes(name), name)
  }
  assert.equal(new Set(names).size, names.length)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'contextcake-release-assets-test-'))
  try {
    for (const name of names) await writeFile(path.join(dir, name), `bytes of ${name}`)
    const uploaded = names.map((name) => ({ name, size: Buffer.byteLength(`bytes of ${name}`) }))
    assert.deepEqual(verifyUploadedAssets({ version, dist: dir, uploaded }), names)

    const withoutFeed = uploaded.filter((asset) => asset.name !== 'latest-mac.yml')
    assert.throws(() => verifyUploadedAssets({ version, dist: dir, uploaded: withoutFeed }), /not uploaded: latest-mac\.yml/)
    const truncated = uploaded.map((asset) => asset.name.endsWith('-x64.dmg') ? { ...asset, size: 1 } : asset)
    assert.throws(() => verifyUploadedAssets({ version, dist: dir, uploaded: truncated }), new RegExp(`ContextCake-${escapedVersion}-x64\\.dmg uploaded 1 bytes`))
    assert.throws(() => verifyUploadedAssets({ version, dist: dir, uploaded: [...uploaded, { name: 'stray.zip', size: 3 }] }), /unexpected asset: stray\.zip/)

    const json = path.join(dir, 'assets.json')
    await writeFile(json, JSON.stringify({ assets: withoutFeed }))
    const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'release-assets.mjs')
    const bad = spawnSync(process.execPath, [cli, '--version', version, '--dist', dir, '--verify-uploaded', json], { encoding: 'utf8' })
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /not uploaded: latest-mac\.yml/)
    const listed = execFileSync(process.execPath, [cli, '--version', version], { encoding: 'utf8' })
    assert.equal(listed, names.map((name) => `${name}\n`).join(''))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
