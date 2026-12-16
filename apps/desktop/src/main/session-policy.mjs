/**
 * Content-Security-Policy and permission rules for the renderer. Applied to the
 * engine's own origin only; the local Grafana frame keeps its own headers.
 */
import { isEngineOrigin } from './navigation.mjs'

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // Inline styles: React style props and the HTML file preview.
  "style-src 'self' 'unsafe-inline'",
  // Notes may embed remote images; file previews are blob: URLs.
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // The console's release check.
  "connect-src 'self' https://api.github.com",
  // blob: file previews, http://127.0.0.1 the opt-in local Grafana.
  "frame-src 'self' blob: http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

// The console copies text to the clipboard and needs nothing else.
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write'])

export function applySessionPolicy(targetSession, getEngineOrigin) {
  const allowed = (permission, url) => ALLOWED_PERMISSIONS.has(permission) && isEngineOrigin(url, getEngineOrigin())
  targetSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowed(permission, details?.requestingUrl))
  })
  targetSession.setPermissionCheckHandler((contents, permission, requestingOrigin) => allowed(permission, requestingOrigin))
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    if (!isEngineOrigin(details.url, getEngineOrigin())) return callback({})
    callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CONTENT_SECURITY_POLICY] },
    })
  })
}
