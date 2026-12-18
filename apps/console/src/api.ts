// Data source: the console's single seam to ContextCake data.
//
//   demo mode  — imports a bundle generated at build time by shelling out to the
//                real resolver (scripts/build-demo-data.mjs). Never hand-authored.
//   live mode  — same-origin HTTP against the playground server (/api/graph,
//                /api/resolve). Served under the playground's `/console/` mount.
//
// Live mode NEVER silently falls back to demo — an unreachable or malformed
// backend surfaces as a typed error the UI renders honestly (see store.tsx).
//
// The adapters at the bottom map the raw engine wire types (types.ts) onto the
// console's existing view model (data.ts), so views stay stable.

import demoBundleRaw from './generated/demo-cascade.json'
import type {
  ContextResolutionDecision, ConflictResolutionRecord, DemoBundle, DiscrepanciesResponse, DiscrepancyBatchRequest, DiscrepancyBatchResponse,
  DiscrepancyBatchResult, DiscrepancyDecisionRequest, DiscrepancyDetailResponse, DiscrepancyRecord,
  DiscrepancyRule, DiscrepancyRuleSuggestion, GraphConcept, GraphSummary, GraphSource, ResolveConflictRequest,
  ResolvedConcept, ResolvedSection, SearchHit, SearchOptions, SourceStatus, StatusSummary,
} from './types'
import type { Concept, ConceptSection, Conflict, Dissent, Source } from './data'
import type { LayerId } from './theme'
import { computeLevelBuckets, computeSourceBuckets, layerOf, type LevelBuckets } from './cascade-order'

// The level→lane mapping moved to cascade-order.ts so ranks and lanes derive
// from one list; ~12 call sites and the tests keep importing it from here.
export { computeLevelBuckets, computeSourceBuckets }
export type { LevelBuckets }

const demoBundle = demoBundleRaw as unknown as DemoBundle

export type Mode = 'demo' | 'live'
export type LiveErrorKind = 'unreachable' | 'bad-status' | 'bad-shape'

/** A typed failure from the live backend. The UI branches on `.kind`. */
export class LiveDataError extends Error {
  kind: LiveErrorKind
  status?: number
  /**
   * The engine's stable machine code (`ControlError.code`: `ORDER_INVALID`,
   * `REORDER_BLOCKED`, `LEVEL_INVALID`, `COVERAGE_INCOMPLETE`, …), when the
   * error body carried one. Branch on this, never on the wording of `message`.
   */
  code?: string
  constructor(kind: LiveErrorKind, message: string, status?: number, code?: string) {
    super(message)
    this.name = 'LiveDataError'
    this.kind = kind
    this.status = status
    this.code = code
  }
}

/** One row of the engine's answer to a reorder: the name and the level it now holds. */
export interface CascadeOrderResult { name: string; level: number }

/** Bulk resolve result: per-concept failures never sink the whole load. */
export interface ResolveAllResult {
  concepts: ResolvedConcept[]
  errors: { concept: string; error: string }[]
  /** Sources still being read — the result is partial until this clears. */
  indexing?: boolean
  indexingSources?: string[]
}

/** `signal` on a read lets the caller abandon it; the request deadline still applies. */
export interface DataSource {
  contextResolutionDecisions?(signal?: AbortSignal): Promise<ContextResolutionDecision[]>
  readonly mode: Mode
  graph(signal?: AbortSignal): Promise<GraphSummary>
  resolve(id: string): Promise<ResolvedConcept>
  /** Resolve every concept in one pass (one request / one sources-open in live mode). */
  resolveAll(signal?: AbortSignal): Promise<ResolveAllResult>
  listConcepts(): Promise<string[]>
  /**
   * The cheap progress/health poll. `null` means this backend has no
   * `/api/status` route (an engine older than the console) — callers fall back
   * to reading progress off the graph.
   */
  status(signal?: AbortSignal): Promise<StatusSummary | null>
  /**
   * Full-text search over section content (GET /api/search), for the
   * Knowledge search box. `null` means the same thing it means for `status()`
   * above: an engine too old to have the route. Demo mode never calls this —
   * it has no engine behind it — so `DemoSource` answers `null` unconditionally
   * rather than reading its own bundle.
   */
  search(query: string, limit?: number, options?: SearchOptions): Promise<SearchHit[] | null>
  conflictResolutions(signal?: AbortSignal): Promise<ConflictResolutionRecord[]>
  resolveConflict(request: ResolveConflictRequest): Promise<ConflictResolutionRecord>
  /**
   * The list the Discrepancy Center draws from — compact rows plus the
   * engine's summary in one round trip (`?fields=compact`). An engine too old
   * for the compact route ignores the parameter and answers full records
   * with no `summary`; the store notices (`summary` absent, no row marked
   * `compact`) and computes one locally. `null` means no discrepancies route
   * at all — the legacy resolve-all path.
   */
  discrepancies(signal?: AbortSignal): Promise<DiscrepanciesResponse | null>
  /**
   * One full record (`?id=`) for the row on screen — history, untruncated
   * values. `null` when it is no longer open (or the engine predates the
   * route, which answers the whole list; the record is picked out of it).
   */
  discrepancyDetail(id: string): Promise<DiscrepancyRecord | null>
  decideDiscrepancy(request: DiscrepancyDecisionRequest): Promise<ConflictResolutionRecord>
  /**
   * POST /api/discrepancy-decisions/batch — one lock, one projection, a
   * per-item result each. Against an engine without the route (404) the
   * decisions run one at a time through `decideDiscrepancy` and the answer
   * says so (`fallback: 'sequential'`); a dry run then checks nothing.
   */
  decideDiscrepancies(request: DiscrepancyBatchRequest): Promise<DiscrepancyBatchResponse>
  discrepancyRules(signal?: AbortSignal): Promise<{ rules: DiscrepancyRule[]; suggestions: DiscrepancyRuleSuggestion[] }>
  createDiscrepancyRule(suggestionId: string): Promise<DiscrepancyRule>
  patchDiscrepancyRule(id: string, changes: { mode?: 'recommend' | 'automatic'; enabled?: boolean }): Promise<DiscrepancyRule>
  promoteDiscrepancyRule(id: string, confirm: boolean): Promise<Record<string, unknown>>
  setDiscrepancyPriority(id: string, priority: string): Promise<void>
  /**
   * Rewrite the cascade order (PUT /api/sources/order): `order` is the
   * COMPLETE list of source names, index 0 wins. Levels are reassigned
   * server-side (a permutation of the existing ones where possible); nothing
   * re-indexes. Callers reload the graph afterwards — winners changed.
   * Rejects with a `LiveDataError` carrying the engine's `code`
   * (`ORDER_INVALID`, `REORDER_BLOCKED`, `MANIFEST_INVALID`).
   */
  reorderSources(order: string[]): Promise<CascadeOrderResult[]>
  /**
   * A scheduling hint: which layer is currently on screen (e.g. the Files
   * view scoped to one source), so the engine's indexing queue lets that
   * source claim the next free concurrency slot instead of waiting behind
   * layers the user isn't looking at. Fire-and-forget — never awaited, never
   * throws, and a no-op against an engine too old to have the route or in
   * demo mode where nothing indexes.
   */
  setActiveSource(name: string | null): void
  recordConceptOpen?(): void
  /**
   * The power-user activity feed (GET /api/indexing/activity): per-source
   * rate/ETA, pass history, warning samples, and the engine's event ring.
   * `null` against an engine too old to have the route, and in demo mode
   * (nothing indexes a finished snapshot). Fetched only while a surface that
   * renders it is open — never part of the steady-state poll.
   */
  indexingActivity?(): Promise<IndexingActivity | null>
  /** POST /api/indexing/<action>. Absent in demo mode — the UI hides the controls. */
  indexingControl?(action: IndexingControlAction, options?: { source?: string; full?: boolean }): Promise<boolean>
}

export type IndexingControlAction = 'pause' | 'resume' | 'cancel' | 'reindex'

export interface IndexingActivitySource {
  name: string
  level: number
  status: string
  phase: string
  paused: boolean
  loaded: number
  total: number | null
  passes: number
  rateDocsPerSec: number | null
  etaMs: number | null
  passStats: { carried: number; read: number; tokenized: number; removed: number } | null
  retries: number
  nextRetryAt: number | null
  error: string | null
  lastPasses: { startedAt: number; durationMs: number; outcome: string; concepts?: number; carried?: number; read?: number; error?: string }[]
  warnings: string[]
  skippedSamples: string[]
  unreadableSamples: string[]
  truncated: { cap: number } | null
}

export interface IndexingActivity {
  paused: string[]
  sources: IndexingActivitySource[]
  events: { at: number; line: string }[]
}

// ---- Transport --------------------------------------------------------------

/** Default deadline for engine API calls — no request may spin forever. */
export const API_TIMEOUT_MS = 60_000
/** The engine's per-request ceiling for POST /api/discrepancy-decisions/batch (413 past it); larger selections go over as consecutive batches. */
export const BATCH_LIMIT = 500

/**
 * fetch for the same-origin engine API. Inside the desktop app the preload
 * bridge retrieves a per-launch bearer token through trusted IPC; the local
 * service requires it on every /api route. In a browser this is a plain fetch.
 * All renderer code hitting /api/* must go through this.
 *
 * Every call carries an abort deadline (callers can pass their own `signal`
 * to tighten it) so a stalled backend surfaces as a typed error instead of an
 * eternal spinner — the setup wizard's "Resolving…" hang.
 */
let desktopTokenPromise: Promise<string> | null = null

/**
 * Deadline for the token IPC itself. This is not the same wait as the request:
 * `apiFetch` used to `await desktopToken()` with no bound at all, so a stalled
 * main-process reply hung every /api call forever — and because the promise is
 * memoized, one stall poisoned the whole session with no error and no retry.
 */
export const TOKEN_TIMEOUT_MS = 5_000

async function desktopToken(): Promise<string | undefined> {
  if (typeof window === 'undefined' || !window.__CC_DESKTOP) return undefined
  if (!desktopTokenPromise) {
    const request = window.__CC_DESKTOP.getApiToken()
    // Surfaced through the await below, never as an unhandled rejection when a
    // racing caller has already timed out and walked away from this promise.
    request.catch(() => {})
    desktopTokenPromise = request
  }
  const pending = desktopTokenPromise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const token = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DOMException(`The app did not hand over its API token within ${TOKEN_TIMEOUT_MS / 1000}s.`, 'TimeoutError')),
          TOKEN_TIMEOUT_MS,
        )
      }),
    ])
    // An empty token is a failed handover, not a token. Memoizing it would
    // send every remaining call of the session out unauthenticated — the
    // service 401s each one, and nothing ever asks the main process again.
    if (!token) throw new Error('The app handed over an empty API token.')
    return token
  } catch (error) {
    // Drop the memo so the next call asks again rather than inheriting the stall.
    if (desktopTokenPromise === pending) desktopTokenPromise = null
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const withSignal: RequestInit = { ...init, signal: init.signal ?? AbortSignal.timeout(API_TIMEOUT_MS) }
  const token = await desktopToken()
  if (!token) return fetch(path, withSignal)
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  return fetch(path, { ...withSignal, headers })
}

/** True when a fetch rejection came from the request deadline, not the network. */
export function isTimeout(e: unknown): boolean {
  const name = typeof e === 'object' && e !== null ? (e as { name?: unknown }).name : undefined
  return name === 'TimeoutError' || name === 'AbortError'
}

// ---- Mode selection --------------------------------------------------------

/**
 * demo unless explicitly live: `?mode=live`, or being served under the
 * playground's `/console/` static mount (same-origin `/api/*` available).
 */
export function selectMode(): Mode {
  // A live-only build ships no demo data, so there is nothing else to select.
  if (import.meta.env.MODE === 'live') return 'live'
  if (typeof window === 'undefined') return 'demo'
  const params = new URLSearchParams(window.location.search)
  const forced = params.get('mode')
  if (forced === 'live') return 'live'
  if (forced === 'demo') return 'demo'
  if (window.location.pathname.startsWith('/console')) return 'live'
  return 'demo'
}

// ---- Sources ---------------------------------------------------------------

class DemoSource implements DataSource {
  readonly mode = 'demo'
  private bundle: DemoBundle
  private resolutions: ConflictResolutionRecord[] = []
  constructor(bundle: DemoBundle) { this.bundle = bundle }
  async graph(): Promise<GraphSummary> { return this.bundle.graph }
  async resolve(id: string): Promise<ResolvedConcept> {
    const c = this.bundle.concepts.find((x) => x.id === id)
    if (!c) throw new LiveDataError('bad-status', `Unknown concept: ${id}`, 404)
    return c
  }
  async resolveAll(): Promise<ResolveAllResult> {
    return { concepts: this.bundle.concepts, errors: [] }
  }
  async listConcepts(): Promise<string[]> { return this.bundle.concepts.map((c) => c.id) }
  /**
   * The demo bundle is a finished snapshot: nothing indexes, and the generation
   * never moves. Answering honestly (rather than `null`) keeps the console's
   * generation-gated polling on one code path in both modes.
   */
  async status(): Promise<StatusSummary> {
    return {
      generation: 1,
      indexing: false,
      indexingSources: [],
      sources: this.bundle.graph.sources.map((s) => ({
        name: s.name, level: s.level, kind: s.kind, status: s.status === 'ok' ? 'ok' : s.status,
        phase: 'ready', loaded: s.conceptCount, total: s.conceptCount,
        conceptCount: s.conceptCount, refreshing: false, error: s.error ?? null,
      })),
    }
  }
  /** Demo mode is pure client-side substring filtering — no engine to search. */
  async search(): Promise<SearchHit[] | null> { return null }
  async conflictResolutions(): Promise<ConflictResolutionRecord[]> { return this.resolutions }
  async discrepancies(): Promise<DiscrepanciesResponse> {
    const buckets = computeSourceBuckets(this.bundle.graph.sources)
    const conflicts = adaptConflicts(this.bundle.concepts, this.resolutions, buckets)
    return {
      discrepancies: conflicts.map((conflict) => legacyConflictRecord(conflict)),
      coverageComplete: true, indexing: false, indexingSources: [], errors: [], generation: 1,
    }
  }
  async discrepancyDetail(id: string): Promise<DiscrepancyRecord | null> {
    return (await this.discrepancies()).discrepancies.find((item) => item.id === id) ?? null
  }
  async decideDiscrepancy(request: DiscrepancyDecisionRequest): Promise<ConflictResolutionRecord> {
    if (request.action !== 'choose_contribution' || !request.selectedSource) {
      const current = (await this.discrepancies()).discrepancies.find((item) => item.id === request.discrepancyId)
      if (!current) throw new LiveDataError('bad-status', 'This discrepancy is no longer open.', 409)
      const chosen = request.action === 'compose'
        ? { layer: current.effectiveSource ?? current.contributions[0].source, content: request.content ?? '', updated: new Date().toISOString() }
        : null
      const reason = request.action === 'acknowledge' ? 'You kept this scoped difference.'
        : request.action === 'rewrite_link' ? `You rewrote the link to ${request.newTarget ?? 'a new target'}.`
          : request.action === 'unlink' ? 'You removed the link.'
            : request.action === 'create_stub' ? `You created ${current.target ?? 'the target'} in ${request.layer ?? 'a layer'}.`
              : 'You wrote a reconciled answer.'
      const record: ConflictResolutionRecord = {
        schemaVersion: 2, id: `demo-${Date.now()}-${this.resolutions.length + 1}`,
        conflictId: current.legacyId ?? current.id, discrepancyId: current.id,
        conceptId: current.conceptId, title: current.conceptTitle, sectionKey: current.key,
        sectionHeading: current.label,
        contributions: current.contributions.map((item) => ({ layer: item.source, level: item.level, content: String(item.value), updated: item.updated })),
        chosen, method: 'manual', actor: 'local-user', decidedAt: new Date().toISOString(),
        action: request.action, reason,
        reasonCode: request.reasonCode, note: request.note,
        transactionState: request.action === 'acknowledge' ? 'not_required' : 'committed', writtenTargets: [],
      }
      this.resolutions.push(record)
      return record
    }
    const [, conceptId, sectionKey] = request.discrepancyId.split('::')
    return this.resolveConflict({ conceptId, sectionKey, selectedLayer: request.selectedSource, method: 'manual' })
  }
  /** The batch is the single-decision simulation in a loop; a dry run changes nothing and says every item would go through. */
  async decideDiscrepancies(request: DiscrepancyBatchRequest): Promise<DiscrepancyBatchResponse> {
    return runSequentially(request, (decision) => this.decideDiscrepancy(decision))
  }
  async discrepancyRules() { return { rules: [], suggestions: [] } }
  async createDiscrepancyRule(): Promise<DiscrepancyRule> { throw new LiveDataError('bad-status', 'Simulation rules reset on reload.', 405) }
  async patchDiscrepancyRule(): Promise<DiscrepancyRule> { throw new LiveDataError('bad-status', 'Automatic rules never run in simulation.', 405) }
  async promoteDiscrepancyRule(): Promise<Record<string, unknown>> { throw new LiveDataError('bad-status', 'Simulation cannot promote team rules.', 405) }
  async setDiscrepancyPriority(): Promise<void> { /* simulation-only local state is owned by the store */ }
  async reorderSources(): Promise<CascadeOrderResult[]> { throw new LiveDataError('bad-status', 'Demo data is read-only. Reordering the cascade needs the live engine.', 405) }
  setActiveSource(): void { /* the demo bundle is pre-resolved — nothing to schedule */ }
  async resolveConflict(request: ResolveConflictRequest): Promise<ConflictResolutionRecord> {
    const prior = request.resolutionId
      ? this.resolutions.find((item) => item.id === request.resolutionId)
      : undefined
    const concept = this.bundle.concepts.find((item) => item.id === request.conceptId)
    const section = concept?.sections.find((item) => item.key === request.sectionKey)
    if (!prior && (!concept || !section?.conflicts?.length)) throw new LiveDataError('bad-status', 'This conflict is no longer open.', 409)
    const levels = new Map(concept?.contributors.map((item) => [item.layer, item.level]) ?? [])
    const contributions = prior?.contributions ?? [
      { layer: section!.sourceLayer, level: levels.get(section!.sourceLayer), content: section!.content, updated: section!.sourceUpdated },
      ...section!.conflicts!.map((item) => ({ layer: item.layer, level: levels.get(item.layer), content: item.content, updated: item.updated })),
    ]
    const chosen = contributions.find((item) => item.layer === request.selectedLayer)
    if (!chosen) throw new LiveDataError('bad-status', 'That answer is no longer available.', 409)
    const reason = trivialConflictReason(contributions.map((item) => item.content))
    if (request.method === 'automatic' && (!reason || request.selectedLayer !== contributions[0].layer)) {
      throw new LiveDataError('bad-status', 'This conflict needs your judgment.', 409)
    }
    const record: ConflictResolutionRecord = {
      schemaVersion: 1,
      id: `demo-${Date.now()}-${this.resolutions.length + 1}`,
      conflictId: `${request.conceptId}::${request.sectionKey}`,
      conceptId: request.conceptId,
      title: String(prior?.title ?? concept?.frontmatter?.title ?? request.conceptId),
      sectionKey: request.sectionKey,
      // A headingless section still needs a durable label in the decision record.
      sectionHeading: prior?.sectionHeading ?? section!.heading ?? section!.key,
      contributions,
      chosen,
      method: request.method,
      reason: request.method === 'automatic' ? reason! : `You chose the ${request.selectedLayer} answer.`,
      actor: 'local-user',
      decidedAt: new Date().toISOString(),
      ...(prior ? { supersedes: prior.id } : {}),
    }
    this.resolutions.push(record)
    if (section) {
      section.content = chosen.content
      section.sourceLayer = chosen.layer
      section.sourceUpdated = chosen.updated
      delete section.conflicts
      delete section.fresherDissent
    }
    return record
  }
}

class LiveSource implements DataSource {
  readonly mode = 'live'
  async graph(signal?: AbortSignal): Promise<GraphSummary> { return this.get<GraphSummary>('/api/graph', signal) }
  async resolve(id: string, signal?: AbortSignal): Promise<ResolvedConcept> {
    return this.get<ResolvedConcept>(`/api/resolve?concept=${encodeURIComponent(id)}`, signal)
  }
  async resolveAll(signal?: AbortSignal): Promise<ResolveAllResult> {
    try {
      return await this.get<ResolveAllResult>('/api/resolve-all', signal)
    } catch (e) {
      // An older server without the bulk endpoint: fall back to per-concept
      // requests, bounded so we don't stampede it (each /api/resolve re-opens
      // every source server-side).
      if (!(e instanceof LiveDataError && e.kind === 'bad-status' && e.status === 404)) throw e
      const ids = await this.listConcepts(signal)
      const concepts: ResolvedConcept[] = []
      const errors: { concept: string; error: string }[] = []
      const POOL = 6
      let next = 0
      const worker = async () => {
        while (next < ids.length && !signal?.aborted) {
          const id = ids[next++]
          try {
            concepts.push(await this.resolve(id, signal))
          } catch (err) {
            errors.push({ concept: id, error: err instanceof Error ? err.message : String(err) })
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(POOL, ids.length) }, worker))
      return { concepts, errors }
    }
  }
  async listConcepts(signal?: AbortSignal): Promise<string[]> {
    const g = await this.graph(signal)
    return g.concepts.map((c) => c.id)
  }
  async status(signal?: AbortSignal): Promise<StatusSummary | null> {
    try {
      return await this.get<StatusSummary>('/api/status', signal)
    } catch (error) {
      // An engine older than this console has no cheap status route. Say so
      // (null) rather than throwing, so the store falls back to reading
      // progress off the graph instead of showing a permanent failure banner.
      if (error instanceof LiveDataError && error.kind === 'bad-status' && error.status === 404) return null
      throw error
    }
  }
  async contextResolutionDecisions(signal?: AbortSignal): Promise<ContextResolutionDecision[]> {
    try {
      const result = await this.get<{ decisions: ContextResolutionDecision[] }>('/api/context-resolutions', signal)
      if (!Array.isArray(result.decisions)) throw new LiveDataError('bad-shape', 'Context resolution history was incomplete.')
      return result.decisions
    }
    catch (error) {
      if (error instanceof LiveDataError && error.status === 404) return []
      throw error
    }
  }
  async search(query: string, limit = 20, options?: SearchOptions): Promise<SearchHit[] | null> {
    try {
      return (await this.get<{ hits: SearchHit[] }>(`/api/search?q=${encodeURIComponent(query)}&limit=${limit}${options?.source ? `&source=${encodeURIComponent(options.source)}` : ''}${options?.type ? `&type=${encodeURIComponent(options.type)}` : ''}`)).hits
    } catch (error) {
      // Same older-engine idiom as status() above: a 404 means this engine has
      // no /api/search route, and the caller falls back to the substring
      // filter. Any other failure (network, timeout, malformed body) is the
      // caller's problem too — it wraps this call and treats every rejection
      // the same way, so nothing here needs to distinguish them.
      if (error instanceof LiveDataError && error.kind === 'bad-status' && error.status === 404) return null
      throw error
    }
  }
  async conflictResolutions(signal?: AbortSignal): Promise<ConflictResolutionRecord[]> {
    try {
      return (await this.get<{ resolutions: ConflictResolutionRecord[] }>('/api/conflict-resolutions', signal)).resolutions
    } catch (error) {
      // Compatibility with an older read-only service: conflicts still render,
      // but no past decisions are invented.
      if (error instanceof LiveDataError && error.kind === 'bad-status' && error.status === 404) return []
      throw error
    }
  }
  async resolveConflict(request: ResolveConflictRequest): Promise<ConflictResolutionRecord> {
    const response = await this.request<{ resolution: ConflictResolutionRecord }>('/api/conflict-resolutions', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    return response.resolution
  }
  async discrepancies(signal?: AbortSignal): Promise<DiscrepanciesResponse | null> {
    // Compact rows carry everything the list, the grouping and a decision
    // need (id, revision, kind, status, candidates, ≤240-char previews) and
    // the summary rides in the same envelope. Full history and full values
    // arrive per row through discrepancyDetail(). An older engine ignores the
    // parameter and answers the old full-record shape, which the adapter
    // also understands — only a missing route (404) means "no discrepancies".
    try { return await this.get<DiscrepanciesResponse>('/api/discrepancies?fields=compact', signal) }
    catch (error) {
      if (error instanceof LiveDataError && error.kind === 'bad-status' && error.status === 404) return null
      throw error
    }
  }
  async discrepancyDetail(id: string): Promise<DiscrepancyRecord | null> {
    let body: DiscrepancyDetailResponse | DiscrepanciesResponse
    try {
      body = await this.get<DiscrepancyDetailResponse | DiscrepanciesResponse>(`/api/discrepancies?id=${encodeURIComponent(id)}`)
    } catch (error) {
      if (error instanceof LiveDataError && error.kind === 'bad-status' && error.status === 404) return null
      throw error
    }
    if ('discrepancy' in body) return body.discrepancy ?? null
    // An engine older than the `?id=` route ignores the parameter and answers
    // the whole list — full records, so the one we want is in there.
    if (Array.isArray((body as DiscrepanciesResponse).discrepancies)) {
      return (body as DiscrepanciesResponse).discrepancies.find((item) => item.id === id) ?? null
    }
    throw new LiveDataError('bad-shape', 'Malformed response from /api/discrepancies?id=')
  }
  async decideDiscrepancy(request: DiscrepancyDecisionRequest): Promise<ConflictResolutionRecord> {
    return (await this.request<{ decision: ConflictResolutionRecord }>('/api/discrepancy-decisions', {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(request),
    })).decision
  }
  async decideDiscrepancies(request: DiscrepancyBatchRequest): Promise<DiscrepancyBatchResponse> {
    // The route takes ≤500 decisions (413 BATCH_TOO_LARGE past that). A
    // group of 600 links is one action to the user, so it goes over as
    // consecutive batches whose answers are merged — results in input order,
    // counts summed, the last batch's suggestions (mined over the whole log,
    // so the freshest). Each batch is its own lock/projection; nothing spans
    // them, and a `stopOnError` failure in one leaves the rest unsent and
    // reported SKIPPED, exactly as the engine reports the tail of one batch.
    const chunks: DiscrepancyDecisionRequest[][] = []
    for (let i = 0; i < request.decisions.length; i += BATCH_LIMIT) chunks.push(request.decisions.slice(i, i + BATCH_LIMIT))
    if (chunks.length === 0) chunks.push([])
    const merged: DiscrepancyBatchResponse = { ok: true, applied: 0, failed: 0, notAttempted: 0, dryRun: request.dryRun === true, results: [], suggestions: [] }
    const suggestionsById = new Map<string, DiscrepancyRuleSuggestion>()
    let stopped: string | null = null // the reason the remaining chunks are not sent
    for (const [index, decisions] of chunks.entries()) {
      if (stopped) {
        for (const decision of decisions) merged.results.push({ discrepancyId: decision.discrepancyId, ok: false, status: 409, code: 'SKIPPED', error: stopped })
        merged.notAttempted = (merged.notAttempted ?? 0) + decisions.length
        continue
      }
      let answer: DiscrepancyBatchResponse
      try {
        answer = await this.request<DiscrepancyBatchResponse>('/api/discrepancy-decisions/batch', {
          method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ ...request, decisions }),
        })
      } catch (error) {
        // Only a MISSING route falls back to singles. A 405 (mutations off), a
        // 409 (coverage incomplete — the whole batch is refused while sources
        // index) or a 413 is an answer, not an absence.
        if (error instanceof LiveDataError && error.kind === 'bad-status' && error.status === 404 && index === 0) {
          // The engine predates the batch route: the whole request goes one at a time.
          return runSequentially(request, (decision) => this.decideDiscrepancy(decision))
        }
        // The first chunk's refusal is the request's refusal. A LATER chunk's
        // throw must not discard what the earlier ones already applied: the
        // partial answer comes back with the error attached and the rest of
        // the selection reported not attempted, so the caller still flips what
        // landed, refetches, and can say which batch failed and why.
        if (index === 0) throw error
        const message = error instanceof Error ? error.message : String(error)
        merged.error = {
          message, chunk: index + 1,
          ...(error instanceof LiveDataError && error.status !== undefined ? { status: error.status } : {}),
          ...(error instanceof LiveDataError && error.code ? { code: error.code } : {}),
        }
        stopped = `Not attempted: batch ${index + 1} of ${chunks.length} was refused (${message}). Resubmit the remaining decisions.`
        for (const decision of decisions) merged.results.push({ discrepancyId: decision.discrepancyId, ok: false, status: 409, code: 'SKIPPED', error: stopped })
        merged.notAttempted = (merged.notAttempted ?? 0) + decisions.length
        continue
      }
      merged.applied += answer.applied ?? 0
      merged.failed += answer.failed ?? 0
      merged.notAttempted = (merged.notAttempted ?? 0) + (answer.notAttempted ?? 0)
      merged.results.push(...(answer.results ?? []))
      // Suggestions are mined over the whole log after each batch, so later
      // chunks repeat earlier ones under the same ids: merge, don't replace.
      for (const suggestion of answer.suggestions ?? []) suggestionsById.set(suggestion.id, suggestion)
      if (answer.git) merged.git = answer.git
      // A write that could not be rolled back needs a person before anything
      // else is applied — the engine stops its own batch on it and so must the
      // next one; likewise a batch the engine did not finish (its time budget)
      // says nothing about whether the rest is safe to send.
      const halted = (answer.results ?? []).some((result) => result.code === 'RECOVERY_REQUIRED')
      if (halted) stopped = 'Not attempted: an earlier write in this batch requires recovery.'
      else if (request.stopOnError && (answer.failed ?? 0) > 0) stopped = 'Skipped: an earlier decision in this batch failed and stopOnError was set.'
    }
    merged.suggestions = [...suggestionsById.values()]
    merged.ok = merged.failed === 0 && (merged.notAttempted ?? 0) === 0 && !merged.error
    return merged
  }
  async discrepancyRules(signal?: AbortSignal): Promise<{ rules: DiscrepancyRule[]; suggestions: DiscrepancyRuleSuggestion[] }> {
    return this.get('/api/discrepancy-rules', signal)
  }
  async createDiscrepancyRule(suggestionId: string): Promise<DiscrepancyRule> {
    return (await this.request<{ rule: DiscrepancyRule }>('/api/discrepancy-rules', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ suggestionId }),
    })).rule
  }
  async patchDiscrepancyRule(id: string, changes: { mode?: 'recommend' | 'automatic'; enabled?: boolean }): Promise<DiscrepancyRule> {
    return (await this.request<{ rule: DiscrepancyRule }>(`/api/discrepancy-rules?id=${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(changes),
    })).rule
  }
  async promoteDiscrepancyRule(id: string, confirm: boolean): Promise<Record<string, unknown>> {
    return this.request('/api/discrepancy-rules/promote', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, confirm }),
    })
  }
  async setDiscrepancyPriority(id: string, priority: string): Promise<void> {
    await this.request(`/api/discrepancies?id=${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ priority }),
    })
  }
  async reorderSources(order: string[]): Promise<CascadeOrderResult[]> {
    const out = await this.request<{ ok: boolean; order: CascadeOrderResult[] }>('/api/sources/order', {
      method: 'PUT', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ order }),
    })
    return Array.isArray(out?.order) ? out.order : []
  }
  setActiveSource(name: string | null): void {
    // Best-effort: an older engine 404s this route, a stalled network drops
    // it. Either way the queue just falls back to arrival order, so nothing
    // here is worth surfacing to the user or retrying.
    void this.request('/api/active-source', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
    }).catch(() => {})
  }
  recordConceptOpen(): void {
    void this.request('/api/concept-opened', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }).catch(() => {})
  }
  async indexingActivity(): Promise<IndexingActivity | null> {
    try {
      return await this.get<IndexingActivity>('/api/indexing/activity')
    } catch (e) {
      // An engine too old for the route: the panel simply has no detail pane.
      if (e instanceof LiveDataError && e.kind === 'bad-status' && e.status === 404) return null
      throw e
    }
  }
  async indexingControl(action: IndexingControlAction, options: { source?: string; full?: boolean } = {}): Promise<boolean> {
    const body: Record<string, unknown> = {}
    if (options.source) body.source = options.source
    if (options.full) body.full = true
    const out = await this.request<{ ok: boolean }>(`/api/indexing/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return out?.ok === true
  }
  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>(path, {
      headers: { accept: 'application/json' },
      ...(signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]) } : {}),
    })
  }
  private async request<T>(path: string, init: RequestInit): Promise<T> {
    let res: Response
    try {
      res = await apiFetch(path, init)
    } catch (e) {
      throw new LiveDataError(
        'unreachable',
        isTimeout(e)
          ? `The ContextCake server took too long to respond (${path}). A source may be very large or unreachable.`
          : `Cannot reach the ContextCake server (${path}). Is the playground running?`,
      )
    }
    if (!res.ok) {
      let detail = ''
      let code: string | undefined
      try {
        const body = await res.clone().json() as { error?: unknown; code?: unknown }
        if (typeof body.error === 'string') detail = body.error
        if (typeof body.code === 'string') code = body.code
      } catch { /* keep the status fallback */ }
      throw new LiveDataError('bad-status', detail || `Server returned ${res.status} for ${path}`, res.status, code)
    }
    try {
      return (await res.json()) as T
    } catch {
      throw new LiveDataError('bad-shape', `Malformed response from ${path}`)
    }
  }
}

/**
 * The batch contract met one decision at a time — the demo simulation and the
 * fallback for an engine without the batch route. `stopOnError` is honored;
 * `dryRun` cannot be (there is nothing to pre-check against), so it answers
 * "would go through" for every item with no `wouldWrite` and flags the answer
 * `fallback` so the UI can say the preview is not real.
 */
export async function runSequentially(
  request: DiscrepancyBatchRequest,
  decide: (decision: DiscrepancyDecisionRequest) => Promise<ConflictResolutionRecord>,
): Promise<DiscrepancyBatchResponse> {
  const results: DiscrepancyBatchResult[] = []
  if (request.dryRun) {
    for (const decision of request.decisions) results.push({ discrepancyId: decision.discrepancyId, ok: true })
    return { ok: true, applied: 0, failed: 0, notAttempted: 0, dryRun: true, results, suggestions: [], fallback: 'sequential' }
  }
  let applied = 0
  let failed = 0
  let notAttempted = 0
  let stopped = false
  for (const decision of request.decisions) {
    if (stopped) {
      results.push({ discrepancyId: decision.discrepancyId, ok: false, status: 409, code: 'SKIPPED', error: 'Skipped: an earlier decision in this batch failed and stopOnError was set.' })
      notAttempted += 1
      continue
    }
    try {
      const record = await decide(decision)
      results.push({ discrepancyId: decision.discrepancyId, ok: true, decision: record, written: record.writtenTargets ?? [] })
      applied += 1
    } catch (error) {
      failed += 1
      results.push({
        discrepancyId: decision.discrepancyId, ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof LiveDataError && error.status !== undefined ? { status: error.status } : {}),
        ...(error instanceof LiveDataError && error.code ? { code: error.code } : {}),
      })
      if (request.stopOnError) stopped = true
    }
  }
  return { ok: failed === 0 && notAttempted === 0, applied, failed, notAttempted, dryRun: false, results, suggestions: [], fallback: 'sequential' }
}

export function createDataSource(mode: Mode = selectMode()): DataSource {
  return mode === 'live' ? new LiveSource() : new DemoSource(demoBundle)
}

// ---- Adapters: raw engine types → console view model -----------------------
//
// The rank-based level→lane mapping (`computeLevelBuckets`, `layerOf`) lives
// in cascade-order.ts. It must be computed once per resolve pass from every
// source in play (not per concept or per record) and threaded through every
// adapter below — computing it from a narrower slice would bucket the same
// source differently depending on what happened to touch it.

/**
 * `## Choice {#choice}` → `Choice`.
 *
 * Nullable on purpose: a plain note in a `files` layer — an Obsidian daily note
 * with no `#` line — resolves to a single section with `heading: null`. This
 * used to call `.replace` on it and take the whole page down with a TypeError.
 */
function headingText(heading: string | null | undefined): string {
  return (heading ?? '').replace(/^#+\s*/, '').replace(/\s*\{#.*\}\s*$/, '').trim()
}

/** A section always needs *some* name; the engine's key is the honest fallback. */
function sectionName(section: { heading: string | null; key: string }): string {
  return headingText(section.heading) || section.key
}

/** Order layers by precedence (personal → team → company) for chip display. */
function orderLayers(ids: LayerId[]): LayerId[] {
  const rank: Record<LayerId, number> = { personal: 0, team: 1, company: 2 }
  return [...new Set(ids)].sort((a, b) => rank[a] - rank[b])
}

/**
 * Layer name → precedence level, from the concept's own contributors. Every
 * `sections[].sourceLayer` and `conflicts[].layer` names a contributor, so
 * this lookup is total — and it keeps non-canonical layer names (e.g. a
 * live source named "acme-eng" at level 2) mapped to the right lane instead
 * of silently falling through to company.
 */
function contributorLevels(r: ResolvedConcept): Map<string, number> {
  return new Map(r.contributors.map((c) => [c.layer, c.level]))
}

/**
 * C-b day-granularity freshness: true only when both dates parse
 * (`new Date(v).getTime()` valid) and the dissent's calendar day
 * (`slice(0,10)`) is strictly after the winner's. A datetime on the same day
 * as a date-only value must not count as newer, and a missing or unparseable
 * date on either side is never treated as epoch 0.
 */
function newerAtDayGranularity(dissentUpdated: string | null, winnerUpdated: string | null): boolean {
  if (!dissentUpdated || !winnerUpdated) return false
  if (Number.isNaN(new Date(dissentUpdated).getTime()) || Number.isNaN(new Date(winnerUpdated).getTime())) return false
  const dissentDay = new Date(dissentUpdated.slice(0, 10)).getTime()
  const winnerDay = new Date(winnerUpdated.slice(0, 10)).getTime()
  if (Number.isNaN(dissentDay) || Number.isNaN(winnerDay)) return false
  return dissentDay > winnerDay
}

/** A resolved section → the console's ConceptSection (with provenance + dissent). */
function adaptSection(s: ResolvedSection, levels: Map<string, number>, buckets: LevelBuckets): ConceptSection {
  const winner = layerOf(s.sourceLayer, levels.get(s.sourceLayer) ?? 0, buckets)
  const dissents: Dissent[] = (s.conflicts ?? []).map((c) => ({
    layer: layerOf(c.layer, levels.get(c.layer) ?? 0, buckets),
    sourceLayer: c.layer,
    value: c.content,
    updated: c.updated,
  }))
  return {
    name: sectionName(s),
    key: s.key,
    winner,
    sourceLayer: s.sourceLayer,
    value: s.content,
    ...(s.contextResolution ? { contextResolution: s.contextResolution } : {}),
    updated: s.sourceUpdated,
    suppressed: s.suppressed === true,
    dissents,
    ...(s.fresherDissent === true ? { fresherDissent: true } : {}),
  }
}

/** A resolved concept → the console's Concept. `buckets` is the rank-based
 *  level→lane assignment for this resolve pass (see `computeLevelBuckets`). */
export function adaptConcept(r: ResolvedConcept, buckets: LevelBuckets): Concept {
  const levels = contributorLevels(r)
  const layerIds = orderLayers(r.contributors.map((c) => layerOf(c.layer, c.level, buckets)))
  const sections = r.sections.map((s) => adaptSection(s, levels, buckets))
  return {
    id: r.id,
    title: (r.frontmatter?.title as string) ?? r.id,
    type: (r.frontmatter?.type as string) ?? 'concept',
    layers: layerIds,
    conflict: sections.some((s) => (s.dissents?.length ?? 0) > 0),
    // The write path stamps auto-captured, unreviewed concepts with
    // `draft: true` in OKF frontmatter (write.mjs) — that is the only honest
    // draft signal. Owning a concept in a single layer does not make it draft.
    draft: r.frontmatter?.draft === true,
    sections,
    contributorLayers: r.contributors.map((c) => c.layer),
  }
}

/**
 * A graph summary row → a compact Concept the shell can render NOW, without
 * the corpus. Identity, lanes, draft-unknowable (graph rows carry no
 * frontmatter, so `draft` stays off) and the conflict signal are real;
 * sections stay empty until `attachConflictStubs` (below) or a full detail
 * load fills them. This is what lets the console bootstrap from /api/graph
 * alone instead of downloading a ~150MB resolve-all it renders a list from.
 */
export function adaptGraphConcept(row: GraphConcept, levelBySource: Map<string, number>, buckets: LevelBuckets): Concept {
  const layerIds = orderLayers(row.contributors.map((name) => layerOf(name, levelBySource.get(name) ?? 0, buckets)))
  return {
    id: row.id,
    title: row.title || row.id,
    type: row.type || 'concept',
    layers: layerIds,
    conflict: row.conflictCount > 0,
    sections: [],
    contributorLayers: row.contributors,
    detailLoaded: false,
  }
}

/**
 * Give a compact concept the sections its OPEN conflicts describe, so every
 * whole-corpus dissent surface — the canvas ghosts, the Files conflict
 * counts — keeps working without resolve-all. A discrepancy record carries
 * the same contributions a resolved section's `conflicts[]` would (winner
 * first via `effectiveSource`), which is exactly the slice of the corpus
 * those surfaces read. Non-conflicted sections are not represented — the
 * detail view loads the real document instead of rendering these.
 */
export function attachConflictStubs(concept: Concept, conflicts: Conflict[]): Concept {
  if (concept.detailLoaded !== false) return concept
  const open = conflicts.filter((c) => c.concept === concept.id && c.status === 'open' && c.contributions.length > 0)
  if (open.length === 0) return concept.sections.length === 0 ? concept : { ...concept, sections: [] }
  const sections = open.map((c) => {
    const effectiveName = c.effectiveSource ?? c.contributions[0].sourceLayer
    const winner = c.contributions.find((item) => item.sourceLayer === effectiveName) ?? c.contributions[0]
    const dissents = c.contributions.filter((item) => item !== winner).map((item) => ({
      layer: item.layer, sourceLayer: item.sourceLayer, value: item.value, updated: item.updated || null,
    }))
    return {
      name: c.section, key: c.sectionKey, winner: c.winner, value: winner.value,
      sourceLayer: winner.sourceLayer, updated: winner.updated || null, dissents,
      ...(c.contributions.some((item) => item.fresherDissent) ? { fresherDissent: true } : {}),
    }
  })
  return { ...concept, sections, conflict: true }
}

/** Phase names the engine reports, in the words a person would use for them. */
const PHASE_LABELS: Record<string, string> = {
  queued: 'Queued', scanning: 'Scanning', loading: 'Reading', cloning: 'Cloning',
  ready: 'Ready', error: 'Failed', paused: 'Paused',
}
export function phaseLabel(phase: string | undefined): string {
  return PHASE_LABELS[phase ?? ''] ?? 'Indexing'
}

const NUM = new Intl.NumberFormat()

/**
 * "Reading — 1,240 / 3,000". The counts are the honest thing to show while a
 * source has no concepts yet; a total the engine hasn't established yet reads
 * as a bare count rather than an invented denominator.
 */
export function progressLabel(p: { phase?: string; loaded?: number; total?: number | null } | undefined): string {
  if (!p) return 'Indexing'
  const noTotal = p.total == null || p.total <= 0
  // Walking the tree, nothing counted yet. "Scanning — 0" reads as a stalled
  // count rather than as the phase before counting begins.
  if (noTotal && !p.loaded) return phaseLabel(p.phase)
  const loaded = NUM.format(p.loaded ?? 0)
  return `${phaseLabel(p.phase)} — ${noTotal ? loaded : `${loaded} / ${NUM.format(p.total as number)}`}`
}

/** 0–100, or null when the engine has no denominator to divide by yet. */
export function progressPercent(p: { loaded?: number; total?: number | null } | undefined): number | null {
  if (!p || p.total == null || p.total <= 0) return null
  return Math.max(0, Math.min(100, Math.round(((p.loaded ?? 0) / p.total) * 100)))
}

/** Graph sources → the console's Source[] (coverage/focus/status derived honestly). */
export function adaptSources(g: GraphSummary): Source[] {
  // Over the sources that are in the cascade: a quarantined row's level (the
  // file's, whatever it says) must not shift the lanes of the real ones.
  const buckets = computeSourceBuckets(g.sources)
  return g.sources.map((s: GraphSource) => {
    const errored = s.status === 'error'
    // A remote source that can't reach its API doesn't throw — it answers with
    // nothing. The engine marks that 'degraded'; surfacing it as healthy would
    // put a green dot over an outage, which is the one thing this row is for.
    const degraded = s.status === 'degraded'
    // Still being read. This used to fall through to 'synced', so a vault
    // 15 seconds into its first index rendered as "synced · 0 concepts" — the
    // app claiming to be finished with work it had barely started.
    const indexing = s.status === 'indexing'
    const progress = s.indexing
      ? {
          phase: s.indexing.phase,
          loaded: s.indexing.loaded,
          total: s.indexing.total,
          refreshing: s.indexing.refreshing === true,
        }
      : undefined
    const count = `${s.conceptCount} concept${s.conceptCount === 1 ? '' : 's'}`
    // An MCP child that died after startup used to keep its green "serving"
    // dot: the adapter answers [] instead of throwing, so a dead server and an
    // empty graph produced the same row. "Serving" now requires evidence —
    // at least one concept actually served and no recorded failure.
    const status = errored
      ? 'error' as const
      : degraded
        ? 'degraded' as const
        : indexing
          ? 'indexing' as const
          : s.kind === 'mcp'
            ? (s.conceptCount > 0 && !s.error ? 'serving' as const : s.error ? 'degraded' as const : 'empty' as const)
            : 'synced' as const
    return {
      name: s.name,
      kind: s.kind === 'mcp' ? 'mcp' : 'okf-local',
      layer: layerOf(s.name, s.level, buckets),
      // A source contributing nothing shouldn't show a full bar, however it
      // got there — errored, degraded to empty, or genuinely empty. While it
      // indexes the bar tracks real progress instead of standing in for it.
      coverage: indexing
        ? (progressPercent(progress) ?? 0)
        : errored || s.conceptCount === 0 ? 0 : 100,
      focus: errored
        ? (s.error ?? 'unreachable')
        : indexing
          ? `${progressLabel(progress)} · ${s.kind}`
          : degraded
            ? `${count} · ${s.lastSuccessAt ? `as of ${s.lastSuccessAt} · ` : ''}${s.error ?? 'source unreachable'}`
            : status === 'empty'
              ? `${count} · ${s.kind} — nothing served yet`
              : `${count} · ${s.kind}${progress?.refreshing ? ' · refreshing' : ''}`,
      status,
      ...(progress ? { indexing: progress } : {}),
      // Management fields (Sources view): the raw engine kind plus health
      // timestamps ride along so remove/rename/sync can render honestly.
      sourceKind: s.kind,
      authAlias: s.authAlias ?? null,
      authState: s.authState ?? 'anonymous',
      level: s.level,
      conceptCount: s.conceptCount,
      origin: s.origin ?? null,
      error: s.error ?? null,
      ...(s.quarantined === true ? { quarantined: true } : {}),
      // The true count, which the capped message list is not: a source with 40
      // unreadable files sends 40 here and 10 messages.
      warnings: s.warnings ?? (s.warningMessages?.length ?? 0),
      warningMessages: s.warningMessages ?? [],
      lastSuccessAt: s.lastSuccessAt ?? null,
      lastErrorAt: s.lastErrorAt ?? null,
      ...(s.live === true ? { live: true } : {}),
    }
  })
}

/**
 * Fold a cheap /api/status pass into the source rows the views already hold.
 *
 * Progress rides on /api/graph too, but that route is only refetched when the
 * *content* moves — so without this a Sources row would sit on "Scanning" for
 * the whole of a fifteen-second index while the toolbar counted up beside it.
 * Same numbers, same rules, no extra request.
 *
 * Returns the original array when nothing moved, so an idle poll costs no
 * re-render.
 */
export function mergeSourceStatus(sources: Source[], rows: SourceStatus[]): Source[] {
  if (rows.length === 0) return sources
  const byName = new Map(rows.map((r) => [r.name, r]))
  let changed = false
  const next = sources.map((s) => {
    const row = byName.get(s.name)
    if (!row) return s
    // `=== true` to match adaptSources: the two paths write the same field on
    // the same row, and the identity check below only holds if they normalize
    // a missing flag the same way.
    const progress = { phase: row.phase, loaded: row.loaded, total: row.total, refreshing: row.refreshing === true }
    const indexing = row.status === 'indexing'
    const count = `${row.conceptCount} concept${row.conceptCount === 1 ? '' : 's'}`
    const status: Source['status'] = row.status === 'error'
      ? 'error'
      : row.status === 'degraded'
        ? 'degraded'
        : indexing
          ? 'indexing'
          : s.kind === 'mcp'
            ? (row.conceptCount > 0 && !row.error ? 'serving' : row.error ? 'degraded' : 'empty')
            : 'synced'
    const coverage = indexing
      ? (progressPercent(progress) ?? 0)
      : status === 'error' || row.conceptCount === 0 ? 0 : 100
    // A degraded row's focus carries health detail this route does not have;
    // leave that sentence to the graph rather than flattening it.
    const focus = status === 'error'
      ? (row.error ?? s.focus)
      : indexing
        ? `${progressLabel(progress)} · ${s.sourceKind}`
        : status === 'degraded'
          ? s.focus
          : status === 'empty'
            ? `${count} · ${s.sourceKind} — nothing served yet`
            : `${count} · ${s.sourceKind}${progress.refreshing ? ' · refreshing' : ''}`
    // The error text has to travel with the status it explains. Leaving it
    // behind rendered a row headed "error" with the detail block still hidden,
    // because that block is gated on `error` and this pass only moved `status`.
    const error = row.error ?? null
    // Warnings describe a snapshot. A row with none — first index, or a failed
    // one — has nothing they could be about, so they go rather than hang over
    // from the last good read.
    const hasSnapshot = row.status !== 'indexing' && row.status !== 'error'
    const warnings = hasSnapshot ? s.warnings : 0
    const warningMessages = hasSnapshot ? s.warningMessages : undefined
    const same = s.status === status && s.conceptCount === row.conceptCount
      && s.coverage === coverage && s.focus === focus
      && (s.error ?? null) === error
      && s.warnings === warnings && s.warningMessages === warningMessages
      && s.indexing?.phase === progress.phase && s.indexing?.loaded === progress.loaded
      && s.indexing?.total === progress.total && s.indexing?.refreshing === progress.refreshing
    if (same) return s
    changed = true
    // lastErrorAt/lastSuccessAt are deliberately untouched: /api/status carries
    // no health timestamps, and inventing one here would be a worse lie than a
    // stale one. A status flip moves the engine's generation, so the next
    // /api/graph fills them in.
    return { ...s, status, conceptCount: row.conceptCount, coverage, focus, error, warnings, warningMessages, indexing: progress }
  })
  return changed ? next : sources
}

/** Same conservative classifier the service enforces for the magic wand. */
export function trivialConflictReason(values: string[]): string | null {
  if (values.length < 2) return null
  const signatures = values.map((value) => {
    if (!value.trim() || /```|~~~|`|!?\[[^\]]*\]\(|<\/?[a-z][^>]*>|https?:\/\/|\|[^\n]*\|/i.test(value)) return null
    const tokens = value.normalize('NFKC').replace(/[*_~]/g, '').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu)
    return tokens?.length ? tokens.join('\u001f') : null
  })
  return signatures.some((value) => value === null) || new Set(signatures).size !== 1
    ? null
    : 'The answers use the same words in the same order; only formatting differs.'
}

/** Derive open conflicts plus resolved decisions retained by the local log.
 *  `buckets` is the rank-based level→lane assignment for this resolve pass
 *  (see `computeLevelBuckets`). */
export function adaptConflicts(concepts: ResolvedConcept[], resolutions: ConflictResolutionRecord[] = [], buckets: LevelBuckets): Conflict[] {
  const out: Conflict[] = []
  const historyByConflict = new Map<string, ConflictResolutionRecord[]>()
  for (const resolution of resolutions) {
    const history = historyByConflict.get(resolution.conflictId) ?? []
    history.push(resolution)
    historyByConflict.set(resolution.conflictId, history)
  }
  for (const c of concepts) {
    const title = (c.frontmatter?.title as string) ?? c.id
    const levels = contributorLevels(c)
    for (const s of c.sections) {
      if (!s.conflicts?.length) continue
      const winner = layerOf(s.sourceLayer, levels.get(s.sourceLayer) ?? 0, buckets)
      const id = `${c.id}::${s.key}`
      const history = historyByConflict.get(id) ?? []
      const contributions = [
        { layer: winner, sourceLayer: s.sourceLayer, value: s.content, updated: s.sourceUpdated ?? '' },
        ...s.conflicts.map((k) => ({
          layer: layerOf(k.layer, levels.get(k.layer) ?? 0, buckets),
          sourceLayer: k.layer,
          value: k.content,
          updated: k.updated ?? '',
          ...(s.fresherDissent === true && newerAtDayGranularity(k.updated, s.sourceUpdated)
            ? { fresherDissent: true }
            : {}),
        })),
      ]
      out.push({
        id,
        concept: c.id,
        sectionKey: s.key,
        section: sectionName(s),
        title: `${sectionName(s)} — ${title}`,
        // A conflict present in current resolver output is open even if an
        // older decision exists: a source changed after that decision.
        status: 'open',
        winner,
        contributions,
        safe: trivialConflictReason(contributions.map((item) => item.value)) !== null,
        history,
      })
    }
  }
  // Once source files agree, the resolver no longer emits a conflict. Keep it
  // visible from the durable record so “resolved” never means “forgotten”.
  for (const [id, history] of historyByConflict) {
    if (out.some((item) => item.id === id)) continue
    const latest = history[history.length - 1]
    const contributions = latest.contributions.map((item) => ({
      layer: layerOf(item.layer, item.level ?? (item.layer === 'personal' ? 3 : item.layer === 'team' ? 2 : 0), buckets),
      sourceLayer: item.layer,
      value: item.content,
      updated: item.updated ?? '',
    }))
    out.push({
      id,
      concept: latest.conceptId,
      sectionKey: latest.sectionKey,
      section: headingText(latest.sectionHeading),
      title: `${headingText(latest.sectionHeading)} — ${latest.title}`,
      status: 'resolved',
      winner: layerOf(latest.chosen?.layer ?? latest.contributions[0]?.layer ?? '', latest.chosen?.level ?? latest.contributions[0]?.level ?? 0, buckets),
      contributions,
      safe: false,
      history,
      effectiveSource: latest.chosen?.layer ?? latest.contributions[0]?.layer ?? null,
    })
  }
  return out
}

function legacyConflictRecord(conflict: Conflict): DiscrepancyRecord {
  // The simulation writes nothing, so the resolver keeps emitting the
  // conflict after an acknowledgement or a composed answer. The latest
  // recorded decision is what says where the row belongs; without this a
  // "Simulate acknowledging" flipped back to Needs review on the refetch a
  // moment later.
  const latest = conflict.history[conflict.history.length - 1]
  const status = conflict.status === 'resolved' ? 'resolved'
    : latest?.action === 'acknowledge' ? 'acknowledged'
      : latest?.action === 'compose' ? 'resolved'
        : 'needs_review'
  // `title` is "<section> — <concept title>"; the record wants the concept's own.
  const prefix = `${conflict.section} — `
  const conceptTitle = conflict.title.startsWith(prefix) ? conflict.title.slice(prefix.length) : conflict.title
  return {
    id: `section_content::${conflict.concept}::${conflict.sectionKey}`,
    legacyId: conflict.id,
    kind: 'section_content', originalKind: 'section_content',
    conceptId: conflict.concept, conceptTitle, conceptType: 'concept',
    key: conflict.sectionKey, label: conflict.section,
    revision: `${conflict.id}:${conflict.history.length}`,
    status,
    contributions: conflict.contributions.map((item, index) => ({
      source: item.sourceLayer, level: item.layer === 'personal' ? 3 : item.layer === 'team' ? 2 : 0,
      updated: item.updated || null, value: item.value, fingerprint: `${conflict.id}:${index}`, effective: index === 0,
    })),
    effectiveSource: conflict.contributions[0]?.sourceLayer ?? null,
    effectiveValue: conflict.contributions[0]?.value ?? '',
    winnerReason: `${conflict.contributions[0]?.sourceLayer ?? 'The selected source'} wins by configured layer precedence.`,
    owner: 'Unassigned', priority: 'unassigned', fresherDissent: conflict.contributions.some((item) => item.fresherDissent),
    freshness: { effectiveUpdated: conflict.contributions[0]?.updated ?? null, newestUpdated: conflict.contributions[0]?.updated ?? null, hasNewerDissent: conflict.contributions.some((item) => item.fresherDissent) },
    affectedLinks: [],
    sourceHealth: conflict.contributions.map((item) => ({ source: item.sourceLayer, status: 'ok', error: null })),
    history: conflict.history, matchingRules: [],
  }
}

/** Raw professional discrepancy records → the existing navigator view model.
 *  `buckets` is the rank-based level→lane assignment for this resolve pass
 *  (see `computeLevelBuckets`). */
export function adaptDiscrepancies(records: DiscrepancyRecord[], coverageComplete = true, buckets: LevelBuckets): Conflict[] {
  return records.map((record) => adaptDiscrepancy(record, coverageComplete, buckets))
}

/**
 * A compact row (`?fields=compact`) is told apart from a full record by the
 * marks the engine leaves on it: `compact: true`, or a preview flag on a
 * contribution. Either alone would do; both are checked so a record with no
 * contributions at all still classifies correctly.
 */
export function isCompactRecord(record: DiscrepancyRecord): boolean {
  return record.compact === true || record.contributions?.[0]?.truncated !== undefined
}

/** One raw record → one navigator row. `buckets` as for adaptDiscrepancies. */
export function adaptDiscrepancy(record: DiscrepancyRecord, coverageComplete = true, buckets: LevelBuckets): Conflict {
  // The raw contribution value carries its real type (the engine never
  // stringifies a list-typed frontmatter field before serving it) — check
  // it BEFORE the display value below coerces every non-string into JSON
  // text. `isList` rides with the discrepancy, not a contribution, because
  // the engine's own compose guard (service.mjs) rejects the action for the
  // whole field, not per-contributor. A compact row has already been
  // previewed to text and says what it was (`valueKind`).
  const isList = record.contributions.some((item) => Array.isArray(item.value) || item.valueKind === 'list')
  const contributions = record.contributions.map((item) => ({
    layer: layerOf(item.source, item.level, buckets), sourceLayer: item.source,
    value: typeof item.value === 'string' ? item.value : JSON.stringify(item.value, null, 2),
    updated: item.updated ?? '',
    ...(record.fresherDissent && !item.effective ? { fresherDissent: true } : {}),
    ...(item.truncated === true ? { truncated: true } : {}),
  }))
  const effective = record.contributions.find((item) => item.effective) ?? record.contributions[0]
  const compact = isCompactRecord(record)
  return {
    id: record.id, concept: record.conceptId, sectionKey: record.key,
    section: record.label, title: `${record.label} — ${record.conceptTitle}`,
    status: record.status === 'resolved' ? 'resolved' : 'open',
    winner: layerOf(effective?.source ?? '', effective?.level ?? 0, buckets),
    contributions, safe: false, history: record.history ?? [],
    kind: record.kind, discrepancyStatus: record.status, revision: record.revision,
    owner: record.owner, priority: record.priority, winnerReason: record.winnerReason,
    effectiveSource: record.effectiveSource, coverageComplete, sourceHealth: record.sourceHealth,
    matchingRules: record.matchingRules, ruleConflict: record.ruleConflict, target: record.target,
    affectedLinks: record.affectedLinks,
    conceptTitle: record.conceptTitle, conceptType: record.conceptType,
    ...(record.originalKind && record.originalKind !== record.kind ? { originalKind: record.originalKind } : {}),
    ...(isList ? { isList: true } : {}),
    ...(record.candidates ? { candidates: record.candidates } : {}),
    ...(record.bestCandidate !== undefined ? { bestCandidate: record.bestCandidate } : {}),
    ...(compact
      ? { detailLoaded: false, historyCount: record.historyCount ?? 0, latestDecision: record.latestDecision ?? null }
      : {}),
  }
}
