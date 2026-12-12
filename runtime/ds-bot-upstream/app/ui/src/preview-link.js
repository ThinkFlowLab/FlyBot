// Local preview addresses (loopback / LAN dev servers, no embedded credentials) open
// in the Bot's own right-hand browser panel instead of the system browser. The full
// classifier lives in ds-bot/src/client/browser-preview.js with the lazy browser
// pane; this copy keeps the eager primitives chunk free of its picker scripts.
export function localPreviewHref(href) {
  let url
  try { url = new URL(href) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:'||url.username || url.password) return null
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '0.0.0.0') return url.href
  const m = /^(\d+)\.(\d+)\./.exec(host)
  if (!m) return null
  const [, a, b] = m
  return +a === 127 || ((a === '10' || a === '192' && b === '168' || a === '172' && +b >= 16 && +b <= 31) && url.port && url.port !== '80' && url.port !== '443') ? url.href : null
}
