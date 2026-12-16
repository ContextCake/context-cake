// Process, renderer and packaging safeguards. The config checks read the files
// directly: each one fails if the safeguard is removed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { createRejectionHandler } from '../src/main/process-errors.mjs'
import { applySessionPolicy, CONTENT_SECURITY_POLICY } from '../src/main/session-policy.mjs'

const read = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
const main = read('../src/main/main.mjs')

test('an unhandled rejection is fatal during boot and only logged afterwards', () => {
  let booted = false
  const fatal = []
  const logged = []
  const handle = createRejectionHandler({ isBooted: () => booted, fatal: (e) => fatal.push(e), log: (m) => logged.push(m) })
  handle(new Error('boot'))
  assert.equal(fatal.length, 1)
  booted = true
  handle(new Error('later'))
  assert.equal(fatal.length, 1)
  assert.match(logged[0], /later/)
  handle(Object.assign(new Error('pipe'), { code: 'EPIPE' }))
  assert.equal(logged.length, 1)
})

test('main wires the rejection handler and catches every local stack start', () => {
  assert.doesNotMatch(main, /process\.on\('unhandledRejection', handleFatal\)/)
  assert.match(main, /process\.on\('unhandledRejection', createRejectionHandler\(/)
  const starts = main.match(/localGrafana\.start\([^)]*\)(\.catch)?/g)
  assert.equal(starts.length, 3)
  assert.ok(starts.every((call) => call.endsWith('.catch')), starts.join(', '))
})

function fakeSession(origin) {
  const handlers = {}
  applySessionPolicy({
    setPermissionRequestHandler: (fn) => { handlers.request = fn },
    setPermissionCheckHandler: (fn) => { handlers.check = fn },
    webRequest: { onHeadersReceived: (fn) => { handlers.headers = fn } },
  }, () => origin)
  return handlers
}

test('only clipboard writes from the engine origin are permitted', () => {
  const { request, check } = fakeSession('http://127.0.0.1:5000')
  const ask = (permission, requestingUrl) => {
    let answer
    request(null, permission, (value) => { answer = value }, { requestingUrl })
    return answer
  }
  assert.equal(ask('clipboard-sanitized-write', 'http://127.0.0.1:5000/console/'), true)
  assert.equal(ask('clipboard-sanitized-write', 'http://127.0.0.1:6000/'), false)
  for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read', 'openExternal']) {
    assert.equal(ask(permission, 'http://127.0.0.1:5000/console/'), false, permission)
    assert.equal(check(null, permission, 'http://127.0.0.1:5000/'), false, permission)
  }
})

test('the CSP is added to engine responses only', () => {
  const { headers } = fakeSession('http://127.0.0.1:5000')
  const respond = (url) => {
    let answer
    headers({ url, responseHeaders: { 'content-type': ['text/html'] } }, (value) => { answer = value })
    return answer
  }
  assert.deepEqual(respond('http://127.0.0.1:5000/console/').responseHeaders['Content-Security-Policy'], [CONTENT_SECURITY_POLICY])
  assert.deepEqual(respond('http://127.0.0.1:6000/d/dashboard'), {})
  assert.match(CONTENT_SECURITY_POLICY, /script-src 'self';/)
  assert.match(main, /applySessionPolicy\(session\.defaultSession/)
})

test('packaged builds switch off unused Electron features', () => {
  const config = read('../electron-builder.yml')
  for (const [fuse, value] of Object.entries({
    runAsNode: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
  })) {
    assert.match(config, new RegExp(`^  ${fuse}: ${value}$`, 'm'), fuse)
  }
})

test('the hardened runtime does not allow unsigned executable memory', () => {
  const plist = read('../build/entitlements.mac.plist')
  assert.match(plist, /<key>com\.apple\.security\.cs\.allow-jit<\/key>/)
  assert.doesNotMatch(plist, /<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>/)
})

test('CI runs the engine crash and relaunch smokes', () => {
  const ci = read('../../../.github/workflows/ci.yml')
  assert.match(ci, /run: npm run smoke:crash$/m)
  assert.match(ci, /run: npm run smoke:relaunch$/m)
})
