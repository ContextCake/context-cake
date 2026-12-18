import { useEffect, useMemo, useRef, useState } from 'react'
import { useThemeMode } from '../theme-mode'
import { checkForUpdate, isUpdateCheckEnabled, setUpdateCheckEnabled, type UpdateInfo } from '../update'
import { apiFetch } from '../api'
import type { IndexingActivity, Mode } from '../api'
import { C, css, MONO } from '../theme'
import { AccountPanel } from './AccountPanel'
import { IndexingSettings } from './IndexingSettings'
import { IntegrationsPanel } from './IntegrationsPanel'
import { AccountIcon, ConnectionsIcon, IndexingIcon, PrivacyIcon, SettingsIcon } from './icons'
import { ShortcutsReference } from './ShortcutsReference'
import { ThemePicker } from './ThemePicker'
import { Button, SegmentedControl } from './ui'
import { desktopDataPaths, fileManagerName, isApplePlatform, thisDevice } from '../platform'
import { onCascadeDisplayModeChange, readCascadeDisplayMode, resetCascadeLocalPreferences, writeCascadeDisplayMode, type CascadeDisplayMode } from '../cascade-preferences'

export type SettingsPane = 'general' | 'indexing' | 'integrations' | 'account' | 'privacy'

const DOCUMENTATION_URL = 'https://contextcake.com/docs/reference/updates-and-privacy/'
const VALID_PANES = new Set<SettingsPane>(['general', 'indexing', 'integrations', 'account', 'privacy'])

function describeUpdateStatus(status: UpdateStatus): string {
  switch (status.state) {
    case 'unsupported': return 'Updates are unavailable in development builds.'
    case 'idle': return 'No check has run yet this session.'
    case 'checking': return 'Checking for updates…'
    case 'not-available': return 'You’re up to date.'
    case 'downloading': return status.percent
      ? `Downloading ${status.version ? `v${status.version} ` : ''}(${status.percent}%)…`
      : 'Update found — starting download…'
    case 'downloaded': return `${status.version ? `v${status.version} ` : 'The update '}is ready to install.`
    // A .deb install: the package manager owns updates, so the app only links.
    case 'available': return `${status.version ? `v${status.version}` : 'A new version'} is available. Download the new package and install it with your package manager.`
    case 'error': return status.error ? `Could not check for updates: ${status.error}` : 'Could not check for updates.'
    default: return ''
  }
}

/**
 * "Check for Updates" / "Update Now". Desktop drives the native autoUpdater
 * through window.__CC_DESKTOP.updates (see apps/desktop/src/main/updater.mjs);
 * there is nothing to install in a browser, so live mode instead offers a
 * manual GitHub-releases check with a link out, and demo mode gets nothing —
 * matching UpdatePill's existing per-mode gating.
 */
/**
 * The last few engine events (pass outcomes, retries, control actions) —
 * the in-app tail of what engine.log records on disk, so a browser-served
 * console can self-diagnose without filesystem access. Live mode only;
 * fetched on demand, never polled.
 */
const ENGINE_EVENTS_NOTE = 'The engine’s recent pass outcomes, retries and control actions.'
function EngineEvents({ appMode }: { appMode: Mode }) {
  const [events, setEvents] = useState<IndexingActivity['events'] | null>(null)
  const [note, setNote] = useState(ENGINE_EVENTS_NOTE)
  const refresh = async () => {
    try {
      const res = await apiFetch('/api/indexing/activity')
      if (!res.ok) { setNote('This engine does not report indexing activity.'); return }
      const parsed = (await res.json()) as IndexingActivity
      setEvents(parsed.events.slice(-12).reverse())
      // A refresh that worked clears whatever the last failure said: an
      // "engine could not be reached" line above a list of engine events is
      // the page contradicting itself.
      setNote(parsed.events.length === 0 ? 'No engine events yet this session.' : ENGINE_EVENTS_NOTE)
    } catch {
      setNote('The engine could not be reached.')
    }
  }
  if (appMode !== 'live') return null
  return (
    <div className="cc-settings-row" style={css('align-items:flex-start;')}>
      <div style={css('min-width:0;')}>
        <strong>Recent engine events</strong>
        <span>{note}</span>
        {events && events.length > 0 && (
          <ul style={css(`margin:8px 0 0; padding:0; list-style:none; display:flex; flex-direction:column; gap:3px; font-family:${MONO}; font-size:10.5px; line-height:1.5; color:${C.caption};`)}>
            {events.map((e) => (
              <li key={`${e.at}-${e.line}`} style={css('overflow-wrap:anywhere;')}>
                {new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} {e.line}
              </li>
            ))}
          </ul>
        )}
      </div>
      <Button type="button" variant="secondary" onClick={() => void refresh()}>{events ? 'Refresh' : 'Show'}</Button>
    </div>
  )
}

function UpdateControl({ appMode }: { appMode: Mode }) {
  const bridge = window.__CC_DESKTOP?.updates
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [webChecking, setWebChecking] = useState(false)
  const [webChecked, setWebChecked] = useState(false)
  const [webInfo, setWebInfo] = useState<UpdateInfo | null>(null)

  useEffect(() => {
    if (!bridge) return
    let active = true
    bridge.getStatus().then((value) => { if (active) setStatus(value) }).catch(() => {})
    const unsubscribe = bridge.onStatus((value) => { if (active) setStatus(value) })
    return () => { active = false; unsubscribe() }
  }, [bridge])

  if (bridge) {
    const state = status?.state ?? 'idle'
    const busy = state === 'checking' || state === 'downloading'
    return (
      <div className="cc-settings-row">
        <div><strong>Updates</strong><span>{status ? describeUpdateStatus(status) : 'Loading…'}</span></div>
        <div style={css('display:flex; gap:8px;')}>
          {status?.state === 'available' && (
            <a href={status.url} target="_blank" rel="noreferrer">Download update</a>
          )}
          {state === 'downloaded' ? (
            <Button type="button" variant="primary" onClick={() => void bridge.install()}>Update Now</Button>
          ) : state !== 'unsupported' && (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void bridge.check()}>
              {state === 'checking' ? 'Checking…' : 'Check for Updates'}
            </Button>
          )}
        </div>
      </div>
    )
  }

  if (appMode !== 'live') return null

  const runWebCheck = async () => {
    setWebChecking(true)
    try {
      setWebInfo(await checkForUpdate(__APP_VERSION__, { force: true }))
      setWebChecked(true)
    } finally {
      setWebChecking(false)
    }
  }

  return (
    <div className="cc-settings-row">
      <div>
        <strong>Updates</strong>
        <span>{!webChecked ? 'Check GitHub for a newer ContextCake release.' : webInfo ? `A new version (v${webInfo.latest}) is available.` : 'You’re on the latest version.'}</span>
      </div>
      <div style={css('display:flex; align-items:center; gap:8px;')}>
        {webInfo && <a href={webInfo.url} target="_blank" rel="noreferrer">View release</a>}
        <Button type="button" variant="secondary" disabled={webChecking} onClick={() => void runWebCheck()}>
          {webChecking ? 'Checking…' : 'Check for Updates'}
        </Button>
      </div>
    </div>
  )
}

type CliToolStatus = 'loading' | 'installed' | 'missing' | 'stale' | 'conflict' | 'blocked' | 'development'

// Older apps report no linkPath; they only ever linked into /usr/local/bin.
const DEFAULT_CLI_LINK = '/usr/local/bin/contextcake'

function describeCliStatus(status: CliToolStatus, linkPath: string = DEFAULT_CLI_LINK): string {
  const linkDir = linkPath.slice(0, linkPath.lastIndexOf('/'))
  switch (status) {
    case 'loading': return 'Checking the contextcake command…'
    case 'installed': return `The contextcake command is installed in ${linkDir}.`
    case 'missing': return `Adds the contextcake command to ${linkDir} for terminals and agent harnesses.`
    case 'stale': return 'The installed contextcake command points at another copy of ContextCake. Reinstall to fix it.'
    case 'conflict': return `Another program owns ${linkPath}, and ContextCake will not replace it.`
    case 'blocked': return 'ContextCake is running from the disk image or a quarantine location. Move it to Applications, reopen it, then install.'
    case 'development': return 'Command-line tool installation is available in packaged builds.'
  }
}

/**
 * "Install Command Line Tool" beside the app's other lifecycle controls — the
 * same IPC the ContextCake menu item and the Connect Agent dialog already use
 * (window.__CC_DESKTOP.cli). Desktop only; hidden in browsers like the
 * config-folder row. The refusal states (blocked/conflict/permissions) get
 * their native dialogs from the main process (cli-install.mjs), so this row
 * only reports status and outcomes.
 */
function CliControl() {
  const bridge = window.__CC_DESKTOP?.cli
  const [status, setStatus] = useState<CliToolStatus>('loading')
  const [linkPath, setLinkPath] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const statusRequest = useRef(0)

  useEffect(() => {
    if (!bridge) return
    let active = true
    // An older preload may not define getStatus at all, in which case the CALL
    // throws synchronously — before any promise exists to reject. There is no
    // error boundary in this app, so a throw out of an effect unmounts the
    // whole React root: a blank Settings window rather than a missing row.
    // try/catch is what actually covers that; a bare .catch() does not.
    const refresh = async () => {
      const current = ++statusRequest.current
      try {
        const result = await bridge.getStatus()
        if (active && current === statusRequest.current) {
          setStatus(result?.status ?? 'missing')
          setLinkPath(result?.linkPath)
        }
      } catch {
        if (active && current === statusRequest.current) setStatus('missing')
      }
    }
    const onFocus = () => { void refresh() }
    void refresh()
    window.addEventListener('focus', onFocus)
    return () => { active = false; window.removeEventListener('focus', onFocus) }
  }, [bridge])

  if (!bridge) return null

  const install = async () => {
    if (busy) return
    setBusy(true)
    statusRequest.current += 1
    setNotice(null)
    try {
      const result = await bridge.install()
      statusRequest.current += 1
      if (result) {
        setStatus(result.status)
        setNotice(result.message || null)
      }
    } catch {
      setNotice(`ContextCake could not start the installer. Use ${isApplePlatform() ? 'ContextCake' : 'Help'} → Install Command Line Tool… and try again.`)
    } finally {
      setBusy(false)
    }
  }

  const canInstall = status === 'missing' || status === 'stale'
  return (
    <div className="cc-settings-row">
      <div><strong>Command-line tool</strong><span>{notice ?? describeCliStatus(status, linkPath)}</span></div>
      {canInstall && (
        <Button type="button" variant="secondary" disabled={busy} onClick={() => void install()}>
          {busy ? 'Installing…' : status === 'stale' ? 'Reinstall' : 'Install'}
        </Button>
      )}
    </div>
  )
}

function focusables(root: HTMLElement | null) {
  return Array.from(root?.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])') ?? [])
}

export function SettingsView({ appMode, onClose, onIndexingChange, surface = 'overlay' }: {
  appMode: Mode
  onClose?: () => void
  onIndexingChange?: () => void
  surface?: 'window' | 'overlay'
}) {
  const desktop = Boolean(window.__CC_DESKTOP)
  const requestedInitial = window.__CC_DESKTOP?.uiState?.initial.settingsPane
  const [pane, setPaneState] = useState<SettingsPane>(VALID_PANES.has(requestedInitial as SettingsPane) ? requestedInitial as SettingsPane : 'general')
  const [updatesEnabled, setUpdatesEnabled] = useState(() => isUpdateCheckEnabled(appMode))
  const [metricsEnabled, setMetricsEnabled] = useState<boolean | null>(null)
  const [writeFailed, setWriteFailed] = useState(false)
  const [revealError, setRevealError] = useState<string | null>(null)
  const [logsError, setLogsError] = useState<string | null>(null)
  const [cascadeDisplay, setCascadeDisplay] = useState<CascadeDisplayMode>(readCascadeDisplayMode)
  const rootRef = useRef<HTMLDivElement>(null)
  const { preference: theme, density, setPreference: setTheme, setDensity, transparency, systemReducedTransparency, setTransparency, saveFailed } = useThemeMode()
  // Appearance writes and this view's own toggles hit the same file for the same
  // reasons, so they get one notice rather than two competing ones.
  const settingsUnsaved = saveFailed || writeFailed
  const accountsAvailable = window.__CC_DESKTOP?.authState?.available === true && Boolean(window.__CC_AUTH)
  const integrationsAvailable = Boolean(window.__CC_INTEGRATIONS)

  const panes = useMemo(() => [
    { id: 'general' as const, label: 'General', icon: SettingsIcon, show: true },
    { id: 'indexing' as const, label: 'Indexing', icon: IndexingIcon, show: appMode === 'live' },
    { id: 'integrations' as const, label: 'Connections', icon: ConnectionsIcon, show: integrationsAvailable },
    { id: 'account' as const, label: 'Account', icon: AccountIcon, show: accountsAvailable },
    { id: 'privacy' as const, label: 'Privacy', icon: PrivacyIcon, show: true },
  ].filter((item) => item.show), [accountsAvailable, appMode, integrationsAvailable])

  const setPane = (next: SettingsPane) => {
    if (!panes.some((item) => item.id === next)) return
    setPaneState(next)
  }

  useEffect(() => {
    if (panes.some((item) => item.id === pane)) return
    setPaneState('general')
  }, [pane, panes])

  // A requested pane also arrives through preload on first mount, before
  // the lazy Settings bundle can subscribe to native pane-change events.
  useEffect(() => {
    if (panes.some((item) => item.id === pane)) window.__CC_DESKTOP?.uiState?.set({ settingsPane: pane }).catch(() => {})
  }, [pane, panes])

  useEffect(() => window.__CC_DESKTOP?.windows?.onSettingsPane((next) => {
    if (VALID_PANES.has(next)) setPane(next)
  }), [panes])

  useEffect(() => {
    let active = true
    const preferences = window.__CC_DESKTOP?.preferences
    preferences?.get().then((value) => {
      if (!active) return
      setMetricsEnabled(value.anonymousMetrics)
      setUpdatesEnabled(value.updateCheck)
    }).catch(() => { if (active) setMetricsEnabled(false) })
    const unsubscribe = preferences?.onChanged((value) => {
      if (!active) return
      setMetricsEnabled(value.anonymousMetrics)
      setUpdatesEnabled(value.updateCheck)
    })
    return () => { active = false; unsubscribe?.() }
  }, [])

  useEffect(() => onCascadeDisplayModeChange(setCascadeDisplay), [])

  const changeCascadeDisplay = async (next: CascadeDisplayMode) => {
    setCascadeDisplay(next)
    try {
      await writeCascadeDisplayMode(next)
      setWriteFailed(false)
    } catch {
      setWriteFailed(true)
    }
  }

  useEffect(() => {
    if (surface !== 'overlay') return
    const root = rootRef.current
    focusables(root)[0]?.focus()
    const onKey = (event: KeyboardEvent) => {
      // The shell's own Escape handler (App.tsx) already closes Settings and
      // calls preventDefault() when settingsOpen — without this check, both
      // handlers ran on every Escape press (confirmed in real Chrome), so
      // onClose() fired twice and the focus-restore hook had to be made
      // idempotent to tolerate it (see useOpenerFocus.ts).
      if (event.defaultPrevented) return
      if (event.key === 'Escape') { event.preventDefault(); onClose?.(); return }
      if (event.key !== 'Tab') return
      const items = focusables(root)
      if (!items.length) return
      const position = items.indexOf(document.activeElement as HTMLElement)
      const next = event.shiftKey ? (position - 1 + items.length) % items.length : (position + 1) % items.length
      event.preventDefault()
      items[next]?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, surface])

  // A rejected `preferences.set` means the Mac app could not write the choice to
  // disk. It does NOT mean the choice was ignored: the main process applied it
  // and keeps serving it, so snapping the switch back would show a state the app
  // is not in — the user would read "off" while updates are genuinely off, and
  // turn it off again. Hold the new value and report the part that actually
  // failed, which is that it will not survive a restart.
  const toggleUpdates = async () => {
    const next = !updatesEnabled
    setUpdatesEnabled(next)
    if (!window.__CC_DESKTOP?.preferences) { setUpdateCheckEnabled(next); return }
    try {
      setUpdatesEnabled((await window.__CC_DESKTOP.preferences.set({ updateCheck: next })).updateCheck)
      setWriteFailed(false)
    } catch { setWriteFailed(true) }
  }

  const toggleMetrics = async () => {
    if (!window.__CC_DESKTOP?.preferences || metricsEnabled === null) return
    setMetricsEnabled(!metricsEnabled)
    try {
      setMetricsEnabled((await window.__CC_DESKTOP.preferences.set({ anonymousMetrics: !metricsEnabled })).anonymousMetrics)
      setWriteFailed(false)
    } catch { setWriteFailed(true) }
  }

  const indexingChanged = () => {
    onIndexingChange?.()
    if (surface === 'window') window.__CC_DESKTOP?.data?.requestReload().catch(() => {})
  }

  // Desktop only, and absent rather than disabled on the web — same doctrine
  // as Reveal in Finder for layer files (src/reveal.ts).
  //
  // Gated on the window's ROLE, not just on the bridge being present. One
  // preload serves both windows, so these three functions exist in the main
  // window too — but their IPC channels are `['settings']`-only, so a click
  // there would answer "Untrusted IPC sender", and for Reset that error would
  // raise the "could not be saved" banner while nothing had been reset. The
  // main window never renders this overlay today; this keeps that an
  // implementation detail rather than the only thing holding the row shut.
  const isSettingsWindow = window.__CC_DESKTOP?.windowRole === 'settings'
  const canRevealConfig = isSettingsWindow && typeof window.__CC_DESKTOP?.revealConfigDir === 'function'
  const canRevealLogs = isSettingsWindow && typeof window.__CC_DESKTOP?.revealLogs === 'function'
  const settingsFile = isSettingsWindow ? window.__CC_DESKTOP?.settingsFile : undefined
  const [exportNote, setExportNote] = useState<string | null>(null)
  const [resetBusy, setResetBusy] = useState(false)

  const exportSettings = async () => {
    if (!settingsFile) return
    try {
      const result = await settingsFile.export()
      if (result.ok) setExportNote(result.path ? `Saved to ${result.path}.` : 'Settings exported.')
      else if (!result.canceled) setExportNote(result.error ?? 'The settings could not be exported.')
    } catch (e) {
      setExportNote(e instanceof Error ? e.message : String(e))
    }
  }

  // The confirmation dialog is native and lives in the main process; a
  // rejected invoke means the reset applied but could not be written, which
  // is exactly what the unsaved-settings banner exists to say. The new
  // preference values arrive through preferences.onChanged like any other
  // change, so there is nothing to re-read here.
  const resetSettingsFile = async () => {
    if (!settingsFile || resetBusy) return
    setResetBusy(true)
    try {
      const result = await settingsFile.reset()
      if (result.ok) {
        resetCascadeLocalPreferences()
        setWriteFailed(false)
      }
    } catch {
      setWriteFailed(true)
    } finally {
      setResetBusy(false)
    }
  }
  const showConfigFolder = async () => {
    const bridge = window.__CC_DESKTOP?.revealConfigDir
    if (!bridge) return
    try {
      const result = await bridge()
      setRevealError(result?.ok ? null : result?.error ?? 'The folder could not be shown.')
    } catch (e) {
      setRevealError(e instanceof Error ? e.message : String(e))
    }
  }
  const showEngineLog = async () => {
    const bridge = window.__CC_DESKTOP?.revealLogs
    if (!bridge) return
    try {
      const result = await bridge()
      setLogsError(result?.ok ? null : result?.error ?? 'The log could not be shown.')
    } catch (e) {
      setLogsError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div ref={rootRef} className="cc-settings-screen" role={surface === 'overlay' ? 'dialog' : undefined} aria-modal={surface === 'overlay' || undefined} aria-label="ContextCake Settings" data-surface={surface}>
      <header className="cc-settings-toolbar">
        {surface === 'overlay' && <button type="button" className="cc-settings-back" onClick={onClose} aria-label="Close Settings">Close</button>}
        <nav className="cc-settings-nav" aria-label="Settings panes">
          {panes.map(({ id, label, icon: PaneIcon }) => (
            <button key={id} type="button" aria-current={pane === id ? 'page' : undefined} onClick={() => setPane(id)}><PaneIcon size={20} /><span>{label}</span></button>
          ))}
        </nav>
      </header>

      <main className="cc-settings-content">
        <div className="cc-settings-column">
          {pane === 'general' && <>
            <header className="cc-settings-header"><h1>General</h1><span>Adjust how ContextCake looks and behaves.</span></header>
            {settingsUnsaved && <div role="status" style={css(`display:flex; gap:10px; padding:10px 14px; margin-bottom:14px; border:1px solid ${C.amberStroke}; border-radius:var(--cc-radius-md); background:${C.amberFill}; font-size:12px; color:${C.amberText};`)}>
              <span aria-hidden="true">⚠</span>
              <span style={css('flex:1 1 auto; min-width:0; overflow-wrap:anywhere;')}>
                These settings are in effect but could not be saved to {thisDevice()}, so they will
                revert when ContextCake restarts. Check that the disk is not full and that
                ContextCake can write to its configuration folder.
              </span>
            </div>}
            <section className="cc-settings-section" aria-labelledby="cc-settings-appearance">
              <h2 id="cc-settings-appearance">Appearance</h2>
              <div className="cc-settings-group">
                <div className="cc-settings-row"><div><strong>Appearance</strong><span>{desktop ? `System follows the current appearance of ${thisDevice()}.` : 'System follows your browser and operating system.'}</span></div><SegmentedControl label="Appearance" value={theme} onChange={setTheme} options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} /></div>
                <div className="cc-settings-row cc-settings-row--stacked"><div><strong>Theme</strong><span>Every theme has a light and a dark half; Appearance picks which one you see. Layer colors keep their roles — blue for company, green for team, amber for personal.</span></div><ThemePicker /></div>
                <div className="cc-settings-row"><div><strong>Density</strong><span>Comfortable gives controls more room. Compact fits more knowledge on screen.</span></div><SegmentedControl label="Density" value={density} onChange={setDensity} options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]} /></div>
                <div className="cc-settings-row"><div><strong>Cascade view</strong><span>Grouped is the default and keeps large folders condensed. Compact and Cards show concepts individually.</span></div><SegmentedControl label="Cascade view" value={cascadeDisplay} onChange={changeCascadeDisplay} options={[{ value: 'grouped', label: 'Grouped' }, { value: 'compact', label: 'Compact' }, { value: 'cards', label: 'Cards' }]} /></div>
                {desktop && <div className="cc-settings-row"><div><strong>Reduce transparency</strong><span>Turns off the translucent sidebar material. System follows Accessibility on {thisDevice()}, which is currently {systemReducedTransparency ? 'on' : 'off'}.</span></div><SegmentedControl label="Reduce transparency" value={transparency} onChange={setTransparency} options={[{ value: 'system', label: 'System' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]} /></div>}
              </div>
            </section>
            <section className="cc-settings-section" aria-labelledby="cc-settings-application">
              <h2 id="cc-settings-application">Application</h2>
              <div className="cc-settings-group">
                <div className="cc-settings-row"><div><strong>Automatic update checks</strong><span>{desktop ? 'Check for new desktop releases automatically.' : 'Check GitHub for new ContextCake releases.'}</span></div><label className="cc-switch"><input type="checkbox" checked={updatesEnabled} onChange={toggleUpdates} aria-label="Check for updates automatically" /><span aria-hidden="true" /></label></div>
                <div className="cc-settings-row"><div><strong>Installed version</strong><span>The version of ContextCake currently running.</span></div><span className="cc-settings-value">{window.__CC_DESKTOP?.version || __APP_VERSION__}</span></div>
                <UpdateControl appMode={appMode} />
                <CliControl />
                {canRevealConfig && <div className="cc-settings-row"><div><strong>Configuration folder</strong><span>{revealError ?? `Settings and the source list live in ${desktopDataPaths().config}.`}</span></div><Button type="button" variant="secondary" onClick={() => void showConfigFolder()}>Show in {fileManagerName()}</Button></div>}
                {canRevealLogs && <div className="cc-settings-row"><div><strong>Engine log</strong><span>{logsError ?? `What the engine was doing, including each indexing pass — useful in a bug report. Lives in ${desktopDataPaths().logs}.`}</span></div><Button type="button" variant="secondary" onClick={() => void showEngineLog()}>Show in {fileManagerName()}</Button></div>}
                <EngineEvents appMode={appMode} />
                {settingsFile && <div className="cc-settings-row"><div><strong>Export settings</strong><span>{exportNote ?? `Save a copy of ContextCake’s settings file from ${thisDevice()} — useful in a bug report. Never includes credentials, hidden Cascade nodes, or your documents.`}</span></div><Button type="button" variant="secondary" onClick={() => void exportSettings()}>Export…</Button></div>}
                {settingsFile && <div className="cc-settings-row"><div><strong>Reset settings</strong><span>Return appearance, update, navigation, and Cascade view settings on {thisDevice()} to their defaults. Sources, knowledge, window position, and privacy choices are not affected.</span></div><Button type="button" variant="secondary" disabled={resetBusy} onClick={() => void resetSettingsFile()}>{resetBusy ? 'Resetting…' : 'Reset…'}</Button></div>}
              </div>
            </section>
            <ShortcutsReference appMode={appMode} />
          </>}

          {pane === 'indexing' && <><header className="cc-settings-header"><h1>Indexing</h1><span>Global limits for how much ContextCake reads from every source.</span></header><IndexingSettings onChanged={indexingChanged} /></>}
          {pane === 'integrations' && <><header className="cc-settings-header"><h1>Connections</h1><span>Connect accounts so ContextCake can read private sources.</span></header><IntegrationsPanel /></>}
          {pane === 'account' && accountsAvailable && <><header className="cc-settings-header"><h1>Account</h1><span>Optional sync for preferences and safe source metadata across Macs.</span></header><AccountPanel /></>}

          {pane === 'privacy' && <>
            <header className="cc-settings-header"><h1>Privacy</h1><span>What stays local and what leaves {thisDevice()}.</span></header>
            <section className="cc-settings-section" aria-labelledby="cc-settings-metrics">
              <h2 id="cc-settings-metrics">Anonymous metrics</h2>
              <div className="cc-settings-group">
                {desktop ? <div className="cc-settings-row"><div><strong>Share anonymous usage metrics</strong><span>New installs can send one count per week after a successful search or retrieval. Earlier installs use a one-time successful-open count. Each count downloads a small release file for the app version and platform. GitHub receives ordinary request metadata such as the network address used to connect. It excludes files, paths, prompts, document content, account details, credentials, and device identifiers.</span></div><label className="cc-switch"><input type="checkbox" checked={metricsEnabled === true} disabled={metricsEnabled === null} onChange={toggleMetrics} aria-label="Share anonymous usage metrics" /><span aria-hidden="true" /></label></div> : <div className="cc-settings-row"><div><strong>Desktop metrics are not active</strong><span>The browser and demo surfaces do not send ContextCake desktop usage metrics.</span></div></div>}
              </div>
            </section>
            <section className="cc-settings-section" aria-labelledby="cc-settings-local-first">
              <h2 id="cc-settings-local-first">Local-first operation</h2>
              <div className="cc-settings-group"><div className="cc-settings-row"><div><strong>Your context stays on {thisDevice()}</strong><span>Local engine work does not upload your files, paths, prompts, commands, or document content. Signing in is optional and only syncs approved preferences and sanitized source metadata.</span></div></div></div>
              <a className="cc-settings-doc-link" href={DOCUMENTATION_URL} target="_blank" rel="noreferrer">Read Updates &amp; Privacy documentation</a>
            </section>
          </>}
        </div>
      </main>
    </div>
  )
}
