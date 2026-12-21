import { createPublicKey, verify as cryptoVerify, type JsonWebKey, type KeyObject } from 'node:crypto'

export type AuthMode = 'off' | 'optional' | 'required'

export interface AccountAuthConfig {
  mode: AuthMode
  issuer?: string
  audience?: string
  jwksUrl?: string
  /** Static Ed25519 public key(s) as JWK JSON, JWKS JSON, or PEM string. */
  publicKey?: string
  jwksCacheTtlMs?: number
  jwksRefreshMinIntervalMs?: number
  clockSkewSec?: number
  fetchFn?: typeof fetch
}

export type AccountVerifyResult =
  | { ok: true; accountId?: string }
  | { ok: false; code: 'ACCOUNT_AUTH_REQUIRED' | 'ACCOUNT_AUTH_EXPIRED' | 'ACCOUNT_AUTH_INVALID'; message: string }

interface CachedKey {
  kid?: string
  key: KeyObject
}

const DEFAULT_AUDIENCE = 'dsbot-cloud'
const DEFAULT_JWKS_TTL_MS = 5 * 60_000
const DEFAULT_JWKS_REFRESH_MIN_INTERVAL_MS = 10_000
const UNKNOWN_KID_TTL_MS = 60_000
const MAX_UNKNOWN_KIDS = 1024
const JWKS_FETCH_TIMEOUT_MS = 8_000
const MAX_TOKEN_CHARS = 4096

export function parseAuthMode(raw: string | undefined): AuthMode {
  const normalized = (raw ?? '').trim().toLowerCase()
  if (normalized === 'required') return 'required'
  if (normalized === 'optional') return 'optional'
  return 'off'
}

export function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.toLowerCase()
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '[::1]' || bare === '::1'
}

export function normalizeAuthOrigin(rawIssuer: string | undefined): string | undefined {
  if (typeof rawIssuer !== 'string' || rawIssuer.trim() === '') return undefined
  try {
    const parsed = new URL(rawIssuer.trim())
    if (parsed.username !== '' || parsed.password !== '') return undefined
    const isHttps = parsed.protocol === 'https:'
    const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)
    if (!isHttps && !isLoopbackHttp) return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export function normalizeSecureHttpUrl(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return undefined
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return undefined
    const isHttps = parsed.protocol === 'https:'
    const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)
    if (!isHttps && !isLoopbackHttp) return undefined
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

function decodeBase64Url(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('Invalid base64url')
  return Buffer.from(segment, 'base64url')
}

function importStaticKeys(raw: string): CachedKey[] {
  const trimmed = raw.trim()
  if (trimmed === '') return []
  if (trimmed.startsWith('-----BEGIN ')) {
    const key = createPublicKey(trimmed)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Static public key must be Ed25519')
    return [{ key }]
  }
  const parsed = JSON.parse(trimmed) as { keys?: JsonWebKey[] } | JsonWebKey | JsonWebKey[]
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { keys?: JsonWebKey[] }).keys)
      ? (parsed as { keys: JsonWebKey[] }).keys
      : [parsed as JsonWebKey]
  return importJwkList(list)
}

function importJwkList(list: unknown[], options: { skipInvalid?: boolean } = {}): CachedKey[] {
  const keys: CachedKey[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const jwk = item as Record<string, unknown>
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') continue
    const publicOnly: JsonWebKey = { kty: 'OKP', crv: 'Ed25519', x: jwk.x }
    try {
      const key = createPublicKey({ key: publicOnly, format: 'jwk' })
      keys.push({ kid: typeof jwk.kid === 'string' && jwk.kid !== '' ? jwk.kid : undefined, key })
    } catch (error) {
      // Static keys are local misconfiguration and must fail loudly. Remote JWKS
      // entries are untrusted input: one corrupt entry must not discard the valid keys.
      if (!options.skipInvalid) throw error
    }
  }
  return keys
}

export class AccountAuthenticator {
  readonly mode: AuthMode
  readonly issuer?: string
  readonly authOrigin?: string
  private readonly audience: string
  private readonly jwksUrl?: string
  private readonly staticKeys: CachedKey[]
  private readonly jwksTtlMs: number
  private readonly jwksRefreshMinIntervalMs: number
  private readonly clockSkewSec: number
  private readonly fetchFn: typeof fetch
  private cachedKeys: CachedKey[] = []
  private cacheExpiresAt = 0
  private lastFetchAt = 0
  private readonly unknownKids = new Map<string, number>()
  private lastFetchOk = false
  private inFlight?: Promise<{ keys: CachedKey[]; ok: boolean }>

  constructor(config: AccountAuthConfig) {
    this.mode = config.mode
    if (config.issuer !== undefined && config.issuer.trim() !== '') {
      const normalized = normalizeSecureHttpUrl(config.issuer)
      if (normalized === undefined) {
        throw new Error('DSBOT_LINK_AUTH_ISSUER must be an https:// URL (or loopback http:// for local testing)')
      }
      this.issuer = normalized
      this.authOrigin = normalizeAuthOrigin(normalized)
    }
    if (config.jwksUrl !== undefined && config.jwksUrl.trim() !== '') {
      const normalizedJwks = normalizeSecureHttpUrl(config.jwksUrl)
      if (normalizedJwks === undefined) {
        throw new Error('DSBOT_LINK_AUTH_JWKS_URL must be an https:// URL (or loopback http:// for local testing)')
      }
      this.jwksUrl = normalizedJwks
    } else if (this.issuer !== undefined) {
      this.jwksUrl = `${this.issuer}/.well-known/jwks.json`
    }
    this.audience = config.audience?.trim() || DEFAULT_AUDIENCE
    this.staticKeys = config.publicKey ? importStaticKeys(config.publicKey) : []
    this.jwksTtlMs = config.jwksCacheTtlMs ?? DEFAULT_JWKS_TTL_MS
    this.jwksRefreshMinIntervalMs = config.jwksRefreshMinIntervalMs ?? DEFAULT_JWKS_REFRESH_MIN_INTERVAL_MS
    this.clockSkewSec = config.clockSkewSec ?? 30
    this.fetchFn = config.fetchFn ?? fetch
    if (this.mode !== 'off' && this.staticKeys.length === 0 && this.jwksUrl === undefined) {
      throw new Error('Relay account auth requires DSBOT_LINK_AUTH_PUBLIC_KEY, DSBOT_LINK_AUTH_JWKS_URL, or DSBOT_LINK_AUTH_ISSUER')
    }
  }

  info(): { authMode: AuthMode; authIssuer?: string } {
    return {
      authMode: this.mode,
      ...(this.issuer !== undefined ? { authIssuer: this.issuer } : {}),
    }
  }

  async verify(token: string | undefined, nowSec = Math.floor(Date.now() / 1000)): Promise<AccountVerifyResult> {
    if (this.mode === 'off') return { ok: true }
    const raw = typeof token === 'string' ? token.trim() : ''
    if (raw === '') {
      if (this.mode === 'optional') return { ok: true }
      return {
        ok: false,
        code: 'ACCOUNT_AUTH_REQUIRED',
        message: 'Sign in with your DS Bot account to use this Relay Server.',
      }
    }
    if (raw.length > MAX_TOKEN_CHARS) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    const parts = raw.split('.')
    if (parts.length !== 3) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    let header: Record<string, unknown>
    let payload: Record<string, unknown>
    let signature: Buffer
    try {
      header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8')) as Record<string, unknown>
      payload = JSON.parse(decodeBase64Url(parts[1]).toString('utf8')) as Record<string, unknown>
      signature = decodeBase64Url(parts[2])
    } catch {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    // JSON arrays are objects too: a top-level array is never a valid JWT header or payload.
    if (!header || typeof header !== 'object' || Array.isArray(header)
      || header.alg !== 'EdDSA'
      || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    const kid = typeof header.kid === 'string' && header.kid !== '' ? header.kid : undefined
    const signingData = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
    const first = await this.keysFor(kid, false)
    let verified = verifyWithAny(signingData, signature, first.keys, kid)
    if (!verified && this.jwksUrl !== undefined && !first.fetched && !this.isUnknownKid(kid)) {
      const retry = await this.keysFor(kid, true)
      if (retry.fetched) verified = verifyWithAny(signingData, signature, retry.keys, kid)
    }
    if (!verified) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token signature is invalid.' }
    }

    if (typeof payload.sub !== 'string' || payload.sub.trim() === '') {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token subject is missing.' }
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token expiry is missing.' }
    }
    if (nowSec - this.clockSkewSec >= payload.exp) {
      return { ok: false, code: 'ACCOUNT_AUTH_EXPIRED', message: 'Account session expired. Refreshing sign-in.' }
    }
    if (payload.nbf !== undefined
      && (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || nowSec + this.clockSkewSec < payload.nbf)) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is not valid yet.' }
    }
    if (this.issuer !== undefined && payload.iss !== this.issuer) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token issuer does not match this Server.' }
    }
    const aud = payload.aud
    const audMatch = Array.isArray(aud) ? aud.includes(this.audience) : aud === this.audience
    if (!audMatch) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token audience is invalid.' }
    }

    return { ok: true, accountId: payload.sub }
  }

  private isUnknownKid(kid: string | undefined): boolean {
    if (kid === undefined) return false
    const expiresAt = this.unknownKids.get(kid)
    if (expiresAt === undefined) return false
    if (Date.now() >= expiresAt) {
      this.unknownKids.delete(kid)
      return false
    }
    return true
  }

  private markUnknownKid(kid: string | undefined): void {
    if (kid === undefined) return
    const now = Date.now()
    if (this.unknownKids.size >= MAX_UNKNOWN_KIDS) {
      for (const [entry, exp] of this.unknownKids) {
        if (now >= exp) this.unknownKids.delete(entry)
      }
      if (this.unknownKids.size >= MAX_UNKNOWN_KIDS) this.unknownKids.clear()
    }
    this.unknownKids.set(kid, now + UNKNOWN_KID_TTL_MS)
  }

  private async keysFor(kid: string | undefined, forceRefresh: boolean): Promise<{ keys: CachedKey[]; fetched: boolean }> {
    const now = Date.now()
    const hasStaticMatch = this.staticKeys.length > 0 && (kid === undefined || this.staticKeys.some(k => k.kid === undefined || k.kid === kid))
    if (hasStaticMatch && !forceRefresh) return { keys: this.staticKeys, fetched: false }
    if (this.jwksUrl === undefined) return { keys: this.staticKeys, fetched: false }

    const cacheValid = this.cachedKeys.length > 0 && now < this.cacheExpiresAt
    const cacheHasKid = kid === undefined || this.cachedKeys.some(k => k.kid === undefined || k.kid === kid)
    if (!forceRefresh && cacheValid && cacheHasKid) {
      return { keys: [...this.staticKeys, ...this.cachedKeys], fetched: false }
    }
    // Negative cache stops repeated unknown kids from forcing upstream JWKS fetches.
    if (!forceRefresh && cacheValid && this.isUnknownKid(kid)) {
      return { keys: [...this.staticKeys, ...this.cachedKeys], fetched: false }
    }
    // Concurrent callers join the single in-flight fetch BEFORE the cooldown check:
    // lastFetchAt is stamped the moment a fetch starts, so checking the cooldown first
    // would turn concurrent callers away with stale keys during cold start and key rotation.
    if (this.inFlight === undefined) {
      // Unconditionally throttle ALL upstream JWKS fetches (including unknown-kid misses)
      // once at least one fetch has been attempted within the cooldown window.
      // Only a successful fetch proves a kid absent; a failed fetch must not negatively cache it.
      if (this.lastFetchAt > 0 && now - this.lastFetchAt < this.jwksRefreshMinIntervalMs) {
        if (cacheValid && !cacheHasKid && this.lastFetchOk) this.markUnknownKid(kid)
        return { keys: [...this.staticKeys, ...this.cachedKeys], fetched: false }
      }
      this.lastFetchAt = now
      this.inFlight = this.fetchJwks()
        .then((keys) => {
          const ok = keys.length > 0
          if (ok) {
            this.cachedKeys = keys
            this.cacheExpiresAt = Date.now() + this.jwksTtlMs
            for (const entry of keys) {
              if (entry.kid !== undefined) this.unknownKids.delete(entry.kid)
            }
          }
          this.lastFetchOk = ok
          return { keys: this.cachedKeys, ok }
        })
        .catch(() => {
          this.lastFetchOk = false
          return { keys: this.cachedKeys, ok: false }
        })
        .finally(() => { this.inFlight = undefined })
    }
    const result = await this.inFlight
    if (result.ok && kid !== undefined && !result.keys.some(k => k.kid === kid) && !this.staticKeys.some(k => k.kid === kid)) {
      this.markUnknownKid(kid)
    }
    // `fetched` means an upstream fetch was attempted in this call, even when it failed:
    // verify() must not fire a duplicate retry fetch within a single request.
    return { keys: [...this.staticKeys, ...result.keys], fetched: true }
  }

  private async fetchJwks(): Promise<CachedKey[]> {
    const res = await this.fetchFn(this.jwksUrl!, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return []
    const json = await res.json() as { keys?: unknown[] }
    if (!json || !Array.isArray(json.keys)) return []
    return importJwkList(json.keys, { skipInvalid: true })
  }
}

function verifyWithAny(signingData: Buffer, signature: Buffer, keys: CachedKey[], kid: string | undefined): boolean {
  const candidates = kid !== undefined
    ? keys.filter(entry => entry.kid === kid || entry.kid === undefined)
    : keys
  for (const entry of candidates) {
    try {
      if (cryptoVerify(null, signingData, entry.key, signature)) return true
    } catch { /* try next key */ }
  }
  return false
}
