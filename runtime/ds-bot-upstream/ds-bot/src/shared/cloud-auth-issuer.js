// Pure issuer and relay-trust helpers shared across host cloud-auth and phone link.
// Kept in ds-bot/src/shared/ so phone.js has no direct host/cloud-auth.js dependency
// and both host and tests share one strict URL/trust policy.

export const DEFAULT_CLOUD_AUTH_ISSUER = 'https://auth.dsbot.app'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname ?? '').toLowerCase())
}

export function normalizeStrictIssuer(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return null
  const isHttps = parsed.protocol === 'https:'
  const isLoopback = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)
  return isHttps || isLoopback ? parsed.origin : null
}

export function canSendCloudTokenToRelay(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''))
    if (parsed.username !== '' || parsed.password !== '') return false
    if (parsed.protocol === 'wss:') return parsed.host.length > 0
    if (parsed.protocol === 'ws:') return isLoopbackHostname(parsed.hostname)
    return false
  } catch {
    return false
  }
}

export function relayHttpOrigin(rawUrl) {
  if (!canSendCloudTokenToRelay(rawUrl)) return null
  try {
    const parsed = new URL(String(rawUrl ?? ''))
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    return parsed.origin
  } catch {
    return null
  }
}

export function relayAuthInfoUrl(rawUrl) {
  if (!canSendCloudTokenToRelay(rawUrl)) return null
  try {
    const parsed = new URL(String(rawUrl ?? ''))
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    parsed.pathname = parsed.pathname.replace(/\/v1\/link\/?$/, '') + '/v1/auth-info'
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

export function isOfficialRelayUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''))
    if (parsed.protocol !== 'wss:' || parsed.username !== '' || parsed.password !== '') return false
    if (parsed.hostname.toLowerCase() !== 'relay.dsbot.app') return false
    if (parsed.port !== '' && parsed.port !== '443') return false
    return parsed.pathname === '/v1/link' || parsed.pathname === '/v1/link/'
  } catch {
    return false
  }
}

/**
 * Verifies that `relayWsUrl` is authorized to receive a Bearer JWT minted by `authIssuer`.
 * Prevents a malicious third-party relay from spoofing `/v1/auth-info` with
 * `authIssuer: "https://auth.dsbot.app"` (or another issuer) to steal the user's JWT.
 *
 * Trusted pairs:
 * 1. Official issuer (`https://auth.dsbot.app`) + official relay (`wss://relay.dsbot.app/v1/link`)
 * 2. Both endpoints on loopback (`127.0.0.1` / `localhost` / `[::1]`) for local dev/tests
 * 3. Exact same origin (`relayHttpOrigin === normalizedIssuer`) for single-origin self-hosting
 * 4. Relay origin explicitly listed in `trustedRelayOrigins` (advertised by the issuer itself)
 */
export function isRelayTrustedForIssuer(relayWsUrl, authIssuer, trustedRelayOrigins = []) {
  const normalizedIssuer = normalizeStrictIssuer(authIssuer)
  const relayOrigin = relayHttpOrigin(relayWsUrl)
  if (!normalizedIssuer || !relayOrigin) return false

  if (normalizedIssuer === DEFAULT_CLOUD_AUTH_ISSUER) {
    if (isOfficialRelayUrl(relayWsUrl)) return true
  } else {
    const relayParsed = new URL(relayOrigin)
    const issuerParsed = new URL(normalizedIssuer)
    if (isLoopbackHostname(relayParsed.hostname) && isLoopbackHostname(issuerParsed.hostname)) {
      return true
    }
    if (relayOrigin === normalizedIssuer) return true
  }

  if (Array.isArray(trustedRelayOrigins) && trustedRelayOrigins.length > 0) {
    for (const entry of trustedRelayOrigins) {
      const normalized = normalizeStrictIssuer(entry)
      if (normalized && normalized === relayOrigin) return true
    }
  }
  return false
}
