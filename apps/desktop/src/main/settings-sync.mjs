import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { PALETTE_ID } from './preferences.mjs'

// activeProfile is deliberately local-only: remote activity must never select
// a profile that can open machine-local paths or trusted executable sources.
const SYNC_FIELDS = ['theme', 'palette', 'density', 'updateCheck', 'profiles', 'sources']
const SCRUBBED = new Set(['execution', 'path', 'secret'])
const SECRET_KEY = /(?:^|_)(?:password|passwd|secret|token|api_?key|authorization|cookie|credential)(?:$|_)/i
const CONTEXT_KEY = /^(?:content|contents|body|document|documents|knowledge|markdown|payload|raw|resolved|sections|text)$/i
const CREDENTIAL_VALUE = /(?:^Bearer\s+|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bnpm_[A-Za-z0-9]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{20,}\b|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-[A-Za-z0-9_-]{20,}\b)/
const SECRET_ASSIGNMENT = /(?:^|[\s?&#:_'"-])(?:access[_-]?token|token|api[_-]?key|client[_-]?secret|private[_-]?key|secret|password|credential|authorization|signature|sig)\s*(?:=|:)/i
const EMAIL_DOMAIN = /[A-Z0-9.-]+\.[A-Z]{2,}\b/iy
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_SYNC_JSON = 1_000_000
const MAX_DECODE_PASSES = 8
const SOURCE_KEYS = new Set([
  'apiBase', 'args', 'auth', 'cache', 'command', 'credential', 'git', 'kind', 'keychain',
  'level', 'live', 'name', 'origin', 'path', 'paths', 'ref', 'repo', 'source', 'subdir', 'tokenEnv',
])
// Layer fields that stay on the Mac that set them: `auth` names a local
// credential, and `live`/`git` make a local folder a git write target. They are
// uploaded as scrub markers, and a pull never adds, changes or removes them.
// `apiBase` and `paths` do travel; a token is still only sent to the host it is
// bound to, and configuring a pending source confirms a non-default apiBase.
const MACHINE_LOCAL_SOURCE_FIELDS = { auth: 'secret', git: 'execution', live: 'execution' }
const CACHE_KEYS = new Set(['dir', 'ttlSeconds'])
const PROFILE_KEYS = new Set(['active', 'id', 'label', 'name', 'preferences', 'sources'])
const MANIFEST_PROFILE_KEYS = new Set(['label', 'layers', 'preferences'])
// Profile-level preferences are NAME-checked only (assertOnlyKeys), and
// `profiles` is a field every client already syncs, so a key added here is
// not dropped by an older client's SYNC_FIELDS — it makes that client's pull
// throw "unsupported profile preference field" and fail wholesale. Nothing
// writes a per-profile palette today; add it here only together with a
// consumer and a shape check. The top-level `palette` IS synced (SYNC_FIELDS)
// and shape-checked (PALETTE_ID) below.
const PROFILE_PREFERENCE_KEYS = new Set(['theme'])

function scrubMarker(kind) {
  return { __scrubbed: kind }
}

function isMarker(value) {
  return value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length === 1
    && SCRUBBED.has(value.__scrubbed)
}

function normalizedKey(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_')
}

function isSecretKey(key) {
  return SECRET_KEY.test(normalizedKey(key))
}

function assertAllowedKey(key) {
  if (FORBIDDEN_KEYS.has(key)) throw new Error('Settings sync rejected an unsafe object key.')
  if (containsAbsolutePath(key)) throw new Error('Settings sync rejected an absolute path in an object key.')
}

function isAbsolutePath(value) {
  return /^file:\/\//i.test(value)
    || /^~[^/\\]*[/\\]/.test(value)
    || path.posix.isAbsolute(value)
    || path.win32.isAbsolute(value)
}

function decodeUrlComponent(value) {
  let decoded = value
  for (let attempt = 0; attempt < MAX_DECODE_PASSES; attempt += 1) {
    const hasEncodedOctet = /%[0-9A-Fa-f]{2}/.test(decoded)
    if (!hasEncodedOctet) return decoded
    if (/%(?![0-9A-Fa-f]{2})/.test(decoded)) {
      throw new Error('Settings sync rejected a malformed encoded value.')
    }
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      throw new Error('Settings sync rejected a malformed encoded value.')
    }
  }
  if (/%[0-9A-Fa-f]{2}/.test(decoded)) throw new Error('Settings sync rejected an excessively encoded value.')
  return decoded
}

function containsAbsolutePath(value) {
  if (isAbsolutePath(value)) return true
  const decoded = decodeUrlComponent(value)
  if (decoded !== value && containsAbsolutePath(decoded)) return true
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      for (const candidate of [...url.searchParams.values(), url.hash.slice(1)]) {
        if (candidate && containsAbsolutePath(decodeUrlComponent(candidate))) return true
      }
      return false
    }
  } catch { /* not a standalone network URL */ }
  if (/file:\/\//i.test(value) || containsHomePath(value)) return true
  if (/(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/.test(value)) return true
  const withoutNetworkUrls = value.replace(/https?:\/\/[^\s"'<>]+/gi, '')
  return withoutNetworkUrls
    .split(/[\s=,;:()[\]{}]+/)
    .map((part) => part.replace(/^["']|["']$/g, ''))
    .some((part) => isAbsolutePath(part))
}

function containsUrlCredential(value) {
  const decoded = decodeUrlComponent(value)
  const variants = decoded === value ? [value] : [value, decoded]
  const candidates = variants.flatMap((variant) => [variant, ...(variant.match(/https?:\/\/[^\s"'<>]+/gi) ?? [])])
  for (const candidate of candidates) {
    let url
    try { url = new URL(candidate) } catch { continue }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue
    if (url.username || url.password) return true
    for (const key of url.searchParams.keys()) {
      const normalized = normalizedKey(key).toLowerCase()
      if (isSecretKey(key) || /^(?:auth|token|signature|sig)$/.test(normalized)) return true
    }
    if (SECRET_ASSIGNMENT.test(url.hash)) return true
  }
  return false
}

function assertOnlyKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`)
  for (const key of Object.keys(value)) {
    assertAllowedKey(key)
    if (!allowed.has(key)) throw new Error(`Settings sync rejected an unsupported ${label} field.`)
  }
}

function assertSettingsShape(settings) {
  if (settings.theme !== undefined && !['system', 'light', 'dark'].includes(settings.theme)) {
    throw new Error('Settings sync rejected an invalid theme.')
  }
  if (settings.palette !== undefined && !(typeof settings.palette === 'string' && PALETTE_ID.test(settings.palette))) {
    throw new Error('Settings sync rejected an invalid palette.')
  }
  if (settings.density !== undefined && !['comfortable', 'compact'].includes(settings.density)) {
    throw new Error('Settings sync rejected an invalid density.')
  }
  if (settings.updateCheck !== undefined && typeof settings.updateCheck !== 'boolean') {
    throw new Error('Settings sync rejected an invalid update preference.')
  }
  const assertSources = (sources) => {
    if (!Array.isArray(sources)) throw new Error('Settings sync rejected invalid source definitions.')
    for (const source of sources) {
      assertOnlyKeys(source, SOURCE_KEYS, 'source')
      if (source.cache !== undefined) assertOnlyKeys(source.cache, CACHE_KEYS, 'source cache')
    }
  }
  if (settings.sources !== undefined) assertSources(settings.sources)
  if (settings.profiles !== undefined) {
    if (Array.isArray(settings.profiles)) {
      for (const profile of settings.profiles) {
        assertOnlyKeys(profile, PROFILE_KEYS, 'profile')
        if (profile.preferences !== undefined) assertOnlyKeys(profile.preferences, PROFILE_PREFERENCE_KEYS, 'profile preference')
        if (profile.sources !== undefined && (!Array.isArray(profile.sources) || profile.sources.some((item) => typeof item !== 'string'))) {
          throw new Error('Settings sync rejected invalid profile source references.')
        }
      }
    } else {
      if (!settings.profiles || typeof settings.profiles !== 'object') {
        throw new Error('Settings sync rejected invalid profile definitions.')
      }
      for (const [name, profile] of Object.entries(settings.profiles)) {
        assertAllowedKey(name)
        assertOnlyKeys(profile, MANIFEST_PROFILE_KEYS, 'manifest profile')
        if (profile.preferences !== undefined) assertOnlyKeys(profile.preferences, PROFILE_PREFERENCE_KEYS, 'profile preference')
        assertSources(profile.layers)
      }
    }
  }
}

/** Scrub machine paths and indirect secret references at every nesting level. */
export function scrubSettings(value, key = '') {
  const normalized = key.toLowerCase()
  if (normalized === 'command' || normalized === 'args') return scrubMarker('execution')
  if (normalized === 'path' || normalized === 'dir') return scrubMarker('path')
  if (typeof value === 'string') {
    if (normalized === 'tokenenv' || value.toLowerCase().startsWith('keychain:')) {
      return scrubMarker('secret')
    }
    if (containsAbsolutePath(value)) return scrubMarker('path')
    return value
  }
  if (Array.isArray(value)) return value.map((entry) => scrubSettings(entry, key))
  if (!value || typeof value !== 'object') return value
  if (isMarker(value)) return value

  const out = {}
  for (const [childKey, childValue] of Object.entries(value)) {
    assertAllowedKey(childKey)
    out[childKey] = scrubSettings(childValue, childKey)
  }
  return out
}

function scrubMachineLocalFields(sources) {
  return sources.map((source) => {
    const out = { ...source }
    for (const [field, kind] of Object.entries(MACHINE_LOCAL_SOURCE_FIELDS)) {
      if (out[field] !== undefined && out[field] !== null) out[field] = scrubMarker(kind)
    }
    return out
  })
}

function scrubSourceLists(settings) {
  const out = { ...settings }
  if (out.sources !== undefined) out.sources = scrubMachineLocalFields(out.sources)
  if (out.profiles && !Array.isArray(out.profiles)) {
    out.profiles = Object.fromEntries(Object.entries(out.profiles).map(([name, profile]) => (
      [name, { ...profile, layers: scrubMachineLocalFields(profile.layers) }]
    )))
  }
  return out
}

function withLocalFields(source, local) {
  if (!local) return source
  const out = { ...source }
  for (const field of Object.keys(MACHINE_LOCAL_SOURCE_FIELDS)) {
    if (local[field] === undefined) delete out[field]
    else out[field] = local[field]
  }
  return out
}

/**
 * Turn pulled source metadata into what this Mac's manifest should hold.
 * Machine-local fields always come from the layer already here. A GitHub layer
 * already running here keeps running, against the apiBase it already uses.
 */
export function applyPulledSources(incoming, currentLayers = [], isRunnable = () => true) {
  const local = new Map((currentLayers ?? []).map((layer) => [layer?.name, layer]))
  const layers = []
  const pendingSources = []
  for (const source of incoming) {
    const existing = local.get(source?.name)
    const next = withLocalFields(source, existing)
    if (existing?.source === 'github' && next.source === 'github' && typeof next.repo === 'string') {
      if (existing.apiBase === undefined) delete next.apiBase
      else next.apiBase = existing.apiBase
      layers.push(next)
    } else if (isRunnable(next)) layers.push(next)
    else pendingSources.push(next)
  }
  return { layers, pendingSources }
}

/** The same preservation for the layers inside pulled profiles. */
export function applyPulledProfiles(incoming, currentProfiles = {}) {
  return Object.fromEntries(Object.entries(incoming).map(([name, profile]) => {
    if (!Array.isArray(profile?.layers)) return [name, profile]
    const local = new Map((currentProfiles?.[name]?.layers ?? []).map((layer) => [layer?.name, layer]))
    return [name, { ...profile, layers: profile.layers.map((layer) => withLocalFields(layer, local.get(layer?.name))) }]
  }))
}

/** Only approved settings metadata can enter the payload at all. */
export function selectSyncSettings(settings) {
  const selected = {}
  for (const field of SYNC_FIELDS) {
    if (settings && Object.hasOwn(settings, field) && settings[field] !== undefined) selected[field] = settings[field]
  }
  return selected
}

function dirtyTombstone(field) {
  if (field === 'profiles') return {}
  if (field === 'sources') return []
  return undefined
}

/** Keep scrubbed remote metadata available while overlaying local values. */
function overlayLocalValue(remote, local) {
  if (local === undefined) return remote
  if (Array.isArray(local)) {
    const remoteArray = Array.isArray(remote) ? remote : []
    const used = new Set()
    const combined = remoteArray.map((entry, index) => {
      const identity = entry && typeof entry === 'object' && (entry.name ?? entry.id)
      const localIndex = identity
        ? local.findIndex((candidate) => candidate && typeof candidate === 'object' && (candidate.name ?? candidate.id) === identity)
        : index < local.length ? index : -1
      if (localIndex < 0) return entry
      used.add(localIndex)
      return overlayLocalValue(entry, local[localIndex])
    })
    for (let index = 0; index < local.length; index += 1) {
      if (!used.has(index)) combined.push(local[index])
    }
    return combined
  }
  if (!local || typeof local !== 'object') return local
  if (isMarker(local)) return local
  const remoteObject = remote && typeof remote === 'object' && !Array.isArray(remote) && !isMarker(remote) ? remote : {}
  const out = { ...remoteObject }
  for (const [key, value] of Object.entries(local)) {
    assertAllowedKey(key)
    out[key] = overlayLocalValue(remoteObject[key], value)
  }
  return out
}

export function overlaySyncShadow(shadow, current, dirtyFields = []) {
  const ownerUserId = current?._sync?.ownerUserId
  const currentUserId = current?._sync?.currentUserId
  if (currentUserId && ownerUserId !== currentUserId) {
    return selectSyncSettings(current)
  }
  const combined = overlayLocalValue(selectSyncSettings(shadow), selectSyncSettings(current))
  for (const field of dirtyFields) {
    if (!SYNC_FIELDS.includes(field)) continue
    if (Object.hasOwn(current, field)) combined[field] = current[field]
    else {
      const tombstone = dirtyTombstone(field)
      if (tombstone === undefined) delete combined[field]
      else combined[field] = tombstone
    }
  }
  return combined
}

/** Combine locally runnable layers with synced metadata that still needs setup. */
export function combineManifestSources(
  layers = [],
  pendingSources = [],
  pendingOwnerUserId = null,
  currentUserId = null,
) {
  const ownedPendingSources = currentUserId && pendingOwnerUserId !== currentUserId
    ? []
    : pendingSources
  return overlayLocalValue(
    Array.isArray(ownedPendingSources) ? ownedPendingSources : [],
    Array.isArray(layers) ? layers : [],
  )
}

/** Include remotely derived profiles only for the account that pulled them. */
export function selectManifestProfiles(
  profiles,
  profilesOwnerUserId = null,
  currentUserId = null,
) {
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return undefined
  if (currentUserId && profilesOwnerUserId && profilesOwnerUserId !== currentUserId) return undefined
  return profiles
}

function isCredentialValue(text) {
  return CREDENTIAL_VALUE.test(text) || containsJwtShape(text)
}

// Same matches as /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/, in
// one pass: as a regex it rescanned a long token run from every "eyJ" after a
// dash. The first "eyJ" sits at a word boundary in the token run that ends at a
// dot; the last segment's token run needs a word character to end on.
function containsJwtShape(text) {
  const parts = text.split('.')
  for (let i = 0; i + 2 < parts.length; i += 1) {
    if (!/^eyJ[A-Za-z0-9_-]+$/.test(parts[i + 1]) || !/^[A-Za-z0-9_-]*\w/.test(parts[i + 2])) continue
    let start = parts[i].length
    while (start > 0 && /[A-Za-z0-9_-]/.test(parts[i][start - 1])) start -= 1
    for (let at = parts[i].indexOf('eyJ', start); at !== -1 && at + 3 < parts[i].length; at = parts[i].indexOf('eyJ', at + 1)) {
      if (at === start || parts[i][at - 1] === '-') return true
    }
  }
  return false
}

// Same matches as /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, which rescanned
// the local part from every word boundary inside it. A local part ends at an
// "@", so each "@" is checked once: a word boundary in the token run before it,
// then the domain from just after it.
function containsEmail(text) {
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at
    while (start > 0 && /[A-Za-z0-9._%+-]/.test(text[start - 1])) start -= 1
    let boundary = false
    for (let i = start; i < at && !boundary; i += 1) boundary = isWordChar(text[i - 1]) !== isWordChar(text[i])
    if (!boundary) continue
    EMAIL_DOMAIN.lastIndex = at + 1
    if (EMAIL_DOMAIN.test(text)) return true
  }
  return false
}

function isWordChar(ch) {
  return ch !== undefined && /\w/.test(ch)
}

// Same matches as /(?:^|[^A-Za-z0-9])~[^/\\\s]*[/\\]/, in one pass: every "~" in
// a run stops at the same first slash or whitespace, so a failed run is skipped.
function containsHomePath(text) {
  let at = text.indexOf('~')
  while (at !== -1) {
    if (at === 0 || !/[A-Za-z0-9]/.test(text[at - 1])) {
      let stop = at + 1
      while (stop < text.length && !/[/\\\s]/.test(text[stop])) stop += 1
      if (text[stop] === '/' || text[stop] === '\\') return true
      at = stop
    }
    at = text.indexOf('~', at + 1)
  }
  return false
}

/** Reject anything suspicious that survived deterministic scrubbing. */
export function assertSafeSyncPayload(value, key = '') {
  if (isMarker(value)) return
  if (isSecretKey(key)) throw new Error('Settings sync rejected a possible credential field.')
  if (CONTEXT_KEY.test(key)) throw new Error('Settings sync rejected context content.')
  if (typeof value === 'string') {
    const gitSshUrl = /^git@[\w.-]+:/.test(value)
    const decoded = decodeUrlComponent(value)
    if (isCredentialValue(value) || isCredentialValue(decoded)
      || SECRET_ASSIGNMENT.test(value) || SECRET_ASSIGNMENT.test(decoded)
      || containsUrlCredential(value) || (!gitSshUrl && (containsEmail(value) || containsEmail(decoded)))) {
      throw new Error('Settings sync rejected a possible credential, personal identifier, or context value.')
    }
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertSafeSyncPayload(entry, key)
    return
  }
  if (!value || typeof value !== 'object') return
  if (Object.hasOwn(value, '__scrubbed')) {
    throw new Error('Settings sync rejected a malformed scrub marker.')
  }
  for (const [childKey, childValue] of Object.entries(value)) {
    assertAllowedKey(childKey)
    if (CONTEXT_KEY.test(childKey)) {
      throw new Error('Settings sync rejected context content.')
    }
    assertSafeSyncPayload(childValue, childKey)
  }
}

/** Validate renderer-provided local metadata before writing any plaintext file. */
export function assertSafeLocalSettings(value, key = '') {
  if (typeof value === 'string') {
    if (key.toLowerCase() === 'tokenenv' && ENV_NAME.test(value)) return
    if (value.toLowerCase().startsWith('keychain:')) return
    const gitSshUrl = /^git@[\w.-]+:/.test(value)
    const decoded = decodeUrlComponent(value)
    if (isSecretKey(key) || CONTEXT_KEY.test(key)
      || isCredentialValue(value) || isCredentialValue(decoded)
      || SECRET_ASSIGNMENT.test(value) || SECRET_ASSIGNMENT.test(decoded)
      || containsUrlCredential(value) || (!gitSshUrl && (containsEmail(value) || containsEmail(decoded)))) {
      throw new Error('Local settings rejected a possible plaintext credential, personal identifier, or context value.')
    }
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertSafeLocalSettings(entry, key)
    return
  }
  if (!value || typeof value !== 'object') return
  if (isSecretKey(key) || CONTEXT_KEY.test(key)) {
    throw new Error('Local settings rejected a possible plaintext credential or context field.')
  }
  for (const [childKey, childValue] of Object.entries(value)) {
    assertAllowedKey(childKey)
    assertSafeLocalSettings(childValue, childKey)
  }
}

export function prepareSyncPayload(settings) {
  const selected = selectSyncSettings(settings)
  assertSettingsShape(selected)
  const payload = scrubSettings(scrubSourceLists(selected))
  assertSafeSyncPayload(payload)
  if (JSON.stringify(payload).length > MAX_SYNC_JSON) throw new Error('Settings sync payload is too large.')
  return payload
}

function entryIdentity(entry) {
  return entry && typeof entry === 'object' ? (entry.name ?? entry.id) : undefined
}

function mergeRemoteValue(local, remote) {
  if (isMarker(remote)) return local
  if (Array.isArray(remote)) {
    const localArray = Array.isArray(local) ? local : []
    const merged = remote.map((entry, index) => {
      const identity = entryIdentity(entry)
      const localEntry = identity
        ? localArray.find((candidate) => entryIdentity(candidate) === identity)
        : localArray[index]
      return mergeRemoteValue(localEntry, entry)
    })
    // Union by name, matching the push side (overlayLocalValue). A pull carries
    // the sources of whichever Mac last pushed, so treating the remote array as
    // the whole truth deletes every source this Mac added on its own — layers
    // and their paths, out of the manifest, silently. Named entries the remote
    // has never heard of are kept instead.
    //
    // The cost is bigger than "deletions don't propagate", and it is worth
    // stating exactly: a source deleted on another Mac comes back here, and
    // then travels. This Mac's next push re-uploads the resurrected entry, the
    // other Mac pulls it, and the delete is undone on the machine that made
    // it. While both Macs sync, a source cannot be deleted from either.
    // Distinguishing "never synced" from "deleted remotely" needs the
    // last-synced blob as a merge base (_sync.shadow, already stored) — the
    // three-way merge to build when deletions need to travel. Losing a local
    // source outright is still the worse of the two failures, so this is the
    // side to err on until then.
    const remoteIdentities = new Set(remote.map(entryIdentity).filter((identity) => typeof identity === 'string'))
    for (const entry of localArray) {
      const identity = entryIdentity(entry)
      // Unidentified entries (a profile's plain string source references) have
      // nothing to union on; those arrays stay remote-authoritative.
      if (typeof identity !== 'string' || remoteIdentities.has(identity)) continue
      merged.push(entry)
    }
    return merged
  }
  if (!remote || typeof remote !== 'object') return remote

  // Remote objects are complete snapshots. Missing nested keys represent
  // deletions; scrub markers explicitly preserve machine-local values.
  const out = {}
  const localObject = local && typeof local === 'object' && !Array.isArray(local) ? local : {}
  for (const [key, value] of Object.entries(remote)) {
    assertAllowedKey(key)
    const merged = mergeRemoteValue(localObject[key], value)
    if (merged !== undefined) out[key] = merged
  }
  return out
}

/** Remote metadata wins, except scrubbed machine-local values stay local. */
export function mergeSyncedSettings(local, remote) {
  const out = local && typeof local === 'object' && !Array.isArray(local) ? { ...local } : {}
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return mergeRemoteValue(local, remote)
  for (const [key, value] of Object.entries(remote)) {
    assertAllowedKey(key)
    const merged = mergeRemoteValue(out[key], value)
    if (merged === undefined) delete out[key]
    else out[key] = merged
  }
  return out
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
}

/**
 * Did settings.json move under us while we were on the network?
 *
 * `dirty`/`localUpdatedAt` only answer for account-synced fields. Everything
 * device-local — uiState, window geometry, reduced transparency, the metrics
 * choice — is written without touching either, so those three comparisons
 * alone reported "nothing changed" and the pre-network snapshot was written
 * back over the local change. `_sync.revision` is bumped by *every* write in
 * settings.mjs precisely so this check can see them.
 *
 * The one interleaving this cannot cover is a settings.mjs write whose I/O
 * completes between this comparison and the whole-file write below. That
 * window is a millisecond or two of synchronous code and closing it properly
 * means one writer for settings.json, not a wider check here.
 */
function changedSince(before, after) {
  // No bookkeeping on disk at all (a first run, or a file that has gone away)
  // is not evidence that anything moved — and treating it as such would make
  // the caller persist that empty file over real settings.
  if (!after?._sync) return false
  return after?._sync?.revision !== before?._sync?.revision
    || after?._sync?.localUpdatedAt !== before?._sync?.localUpdatedAt
    || after?._sync?.dirty !== before?._sync?.dirty
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  const { sources: _sources, profiles: _profiles, ...diskValue } = value
  fs.writeFileSync(temporary, `${JSON.stringify(diskValue, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temporary, file)
}

export function createSettingsSync({
  authManager,
  supabaseClient,
  localSettingsPath,
  getCurrentSettings,
  operationTimeoutMs = 15_000,
}) {
  const events = new EventEmitter()
  let state = { status: 'idle' }
  let operations = Promise.resolve()
  let networkTail = Promise.resolve()

  const setState = (next) => {
    state = next
    events.emit('status-changed', state)
  }

  async function requireSession() {
    const session = await authManager.getSession()
    if (!session?.user?.id) throw new Error('Sign in to sync settings.')
    return session
  }

  function enqueue(operation) {
    const start = () => networkTail.then(operation)
    const result = operations.then(start, start)
    operations = result.catch(() => {})
    return result
  }

  function withTimeout(operation) {
    const controller = new AbortController()
    const abortable = typeof operation?.abortSignal === 'function'
      ? operation.abortSignal(controller.signal)
      : operation
    const settled = Promise.resolve(abortable)
    networkTail = settled.catch(() => {})
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        controller.abort()
        reject(new Error('Settings sync timed out.'))
      }, operationTimeoutMs)
      settled.then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })
  }

  async function pushNow(settings) {
    setState({ status: 'syncing' })
    try {
      const session = await requireSession()
      const dirtyFields = settings?._sync?.dirtyFields ?? []
      const snapshot = overlaySyncShadow(settings?._sync?.shadow, {
        ...settings,
        _sync: { ...(settings?._sync ?? {}), currentUserId: session.user.id },
      }, dirtyFields)
      const blob = prepareSyncPayload(snapshot)
      const { data, error } = await withTimeout(supabaseClient
        .from('user_settings')
        .upsert({ user_id: session.user.id, blob }, { onConflict: 'user_id' })
        .select('updated_at')
        .single())
      if (error) throw error
      const updatedAt = data?.updated_at ?? null
      const current = readJson(localSettingsPath)
      const changedDuringPush = changedSince(settings, current)
      const persisted = changedDuringPush ? current : settings
      const next = {
        ...persisted,
        _sync: {
          ...(persisted?._sync ?? {}),
          dirty: changedDuringPush ? persisted?._sync?.dirty === true : false,
          dirtyFields: changedDuringPush ? (persisted?._sync?.dirtyFields ?? []) : [],
          ownerUserId: session.user.id,
          serverUpdatedAt: updatedAt,
          shadow: blob,
        },
      }
      writeJson(localSettingsPath, next)
      setState({ status: 'synced', updatedAt })
      return { settings: next, updatedAt, overwritten: false }
    } catch (err) {
      setState({ status: 'error', message: 'Settings could not sync. Local settings are unchanged.' })
      throw err
    }
  }

  async function pullNow(currentSettings) {
    setState({ status: 'syncing' })
    try {
      const session = await requireSession()
      const local = readJson(localSettingsPath)
      const current = currentSettings ?? local
      const { data, error } = await withTimeout(supabaseClient
        .from('user_settings')
        .select('blob, updated_at')
        .eq('user_id', session.user.id)
        .maybeSingle())
      if (error) throw error
      if (!data) {
        if (local?._sync?.ownerUserId === session.user.id && local?._sync?.dirty === true) return pushNow(current)
        setState({ status: 'idle' })
        return null
      }

      const remote = prepareSyncPayload(data.blob ?? {})
      const latestLocal = readJson(localSettingsPath)
      const changedDuringPull = changedSince(local, latestLocal)
      const effectiveLocal = changedDuringPull ? latestLocal : local
      const effectiveCurrent = changedDuringPull
        ? (getCurrentSettings?.() ?? { ...current, ...selectSyncSettings(latestLocal), _sync: latestLocal._sync })
        : current

      if (effectiveLocal?._sync?.ownerUserId === session.user.id && effectiveLocal?._sync?.dirty === true) {
        const mergedForPush = mergeSyncedSettings(effectiveCurrent, remote)
        for (const field of effectiveLocal._sync.dirtyFields ?? []) {
          if (Object.hasOwn(effectiveCurrent, field)) mergedForPush[field] = effectiveCurrent[field]
          else {
            const tombstone = dirtyTombstone(field)
            if (tombstone === undefined) delete mergedForPush[field]
            else mergedForPush[field] = tombstone
          }
        }
        mergedForPush._sync = { ...effectiveLocal._sync, shadow: remote }
        return pushNow(mergedForPush)
      }

      const localPayload = selectSyncSettings(effectiveCurrent)
      const merged = mergeSyncedSettings(effectiveCurrent, remote)
      merged._sync = {
        ...(merged._sync ?? {}),
        dirty: false,
        dirtyFields: [],
        ownerUserId: session.user.id,
        serverUpdatedAt: data.updated_at,
        shadow: remote,
      }
      const overwritten = Object.keys(localPayload).length > 0
        && !isDeepStrictEqual(localPayload, selectSyncSettings(merged))
      writeJson(localSettingsPath, merged)
      setState({ status: 'synced', updatedAt: data.updated_at, overwritten })
      return { settings: merged, updatedAt: data.updated_at, overwritten }
    } catch (err) {
      setState({ status: 'error', message: 'Settings could not sync. Local settings are unchanged.' })
      throw err
    }
  }

  return {
    push: (settings) => supabaseClient ? enqueue(() => pushNow(settings)) : null,
    pull: (currentSettings) => supabaseClient ? enqueue(() => pullNow(currentSettings)) : null,
    getState: () => state,
    on: events.on.bind(events),
    off: events.off.bind(events),
  }
}
