/**
 * What an unhandled rejection on the main process does. Before boot finishes it
 * is fatal (nothing usable exists yet); afterwards it is logged and the app
 * stays open. No Electron imports, so `node --test` covers it.
 */
export function createRejectionHandler({ isBooted, fatal, log }) {
  return (reason) => {
    if (reason?.code === 'EPIPE') return
    if (!isBooted()) return fatal(reason)
    log(`unhandled rejection: ${reason?.stack ?? String(reason)}`)
  }
}
