// DS Bot cloud account sign-in on the computer host.
// Uses system-browser OAuth 2.0 + PKCE with a loopback callback server.
// Refresh tokens live in DS Bot's secret store (scope: [], never readable by Bots);
// cloud-auth.json holds only non-sensitive profile metadata and issuer URL.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CLOUD_AUTH_ISSUER, normalizeStrictIssuer } from '../shared/cloud-auth-issuer.js'

export { DEFAULT_CLOUD_AUTH_ISSUER, normalizeStrictIssuer }
export const CLOUD_AUTH_PROVIDERS = Object.freeze(['google', 'github', 'zhihu'])

const FILE = 'cloud-auth.json'
const REFRESH_SECRET = 'CLOUD_AUTH_REFRESH_TOKEN'
const SIGNIN_TIMEOUT_MS = 5 * 60_000
const TOKEN_REFRESH_MARGIN_MS = 60_000
const PROVIDERS_CACHE_MS = 60_000
const FETCH_TIMEOUT_MS = 15_000

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function normalizeIssuer(raw) {
  return normalizeStrictIssuer(raw) ?? DEFAULT_CLOUD_AUTH_ISSUER
}

function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function callbackHtml({ ok, title, body }) {
  const accent = ok ? '#00c972' : '#e02135'
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #fcfcfc; color: #141414; }
  @media (prefers-color-scheme: dark) { body { background: #141414; color: #f2f2f2; } .card { background: #1d1d1d; border-color: rgba(255,255,255,.1); } .sub { color: rgba(242,242,242,.64); } }
  .card { max-width: 380px; margin: 24px; padding: 24px; border-radius: 14px; border: 1px solid rgba(20,20,20,.1); background: #fff; text-align: center; }
  .dot { width: 12px; height: 12px; border-radius: 50%; background: ${accent}; margin: 0 auto 14px; }
  h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
  .sub { margin: 0; font-size: 13px; line-height: 1.5; color: rgba(20,20,20,.64); }
</style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>${title}</h1>
    <p class="sub">${body}</p>
  </div>
</body>
</html>`
}

export function install(rt, { env = process.env, fetchFn } = {}) {
  const path = join(rt.home, FILE)
  const request = (url, init) => (fetchFn ?? rt.cloudAuthFetch ?? fetch)(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })

  let data
  let accessToken = null
  let accessIssuer = null
  let accessExpiresAt = 0
  let refreshInFlight = null
  // Bumped whenever the session is replaced (signed in or out): a refresh already on
  // the wire carries the old session, and its answer must not overwrite the new one.
  let sessionGen = 0
  let pending = null
  let lastError = null
  let sessionExpired = false
  let providersCache = { at: 0, issuer: '', items: null, reachable: true }

  const issuer = () => normalizeIssuer(rt.config?.cloudAuthIssuer ?? env.DS_BOT_CLOUD_AUTH_URL ?? data?.issuer)

  const read = () => {
    if (data !== undefined) return data
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      data = {}
    }
    return data
  }

  const write = () => {
    mkdirSync(rt.home, { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, path)
  }

  const readRefreshToken = async () => {
    await rt.loadSecrets?.()
    return rt.secretValue?.(REFRESH_SECRET)
  }

  const writeRefreshToken = async (value) => {
    await rt.loadSecrets?.()
    const exists = rt.secretValue?.(REFRESH_SECRET) !== undefined
    await rt.secretEndpoint('secret-set', {
      name: REFRESH_SECRET,
      value,
      purpose: 'DS Bot account session',
      ...(exists ? {} : { scope: [] }),
    })
  }

  const deleteRefreshToken = async () => {
    await rt.loadSecrets?.()
    if (rt.secretValue?.(REFRESH_SECRET) !== undefined) {
      await rt.secretEndpoint('secret-delete', { name: REFRESH_SECRET }).catch(() => {})
    }
  }

  const closePending = () => {
    if (!pending) return
    const current = pending
    pending = null
    clearTimeout(current.timer)
    try { current.listener.close() } catch { /* already closed */ }
  }

  // The phone link reconnects only when the session itself changes (signed in, signed
  // out, expired): a reconnect drops every phone on the Relay. A sign-in that is
  // started, cancelled or fails changes only what the settings page shows.
  const notifyChanged = () => {
    rt.phoneOnCloudAuthChanged?.()
    rt.notifyLive?.()
  }
  const notifyView = () => rt.notifyLive?.()

  const fetchProviders = async (force = false) => {
    const base = issuer()
    const now = Date.now()
    if (!force && providersCache.issuer === base && providersCache.items !== null && now - providersCache.at < PROVIDERS_CACHE_MS) {
      return providersCache
    }
    try {
      const res = await request(`${base}/v1/providers`, { headers: { accept: 'application/json' } })
      if (res.ok) {
        const json = await res.json()
        const items = Array.isArray(json?.providers)
          ? json.providers
            .filter(entry => entry && typeof entry.id === 'string' && CLOUD_AUTH_PROVIDERS.includes(entry.id))
            .map(entry => ({ id: entry.id, label: typeof entry.label === 'string' && entry.label ? entry.label : entry.id }))
          : []
        providersCache = { at: now, issuer: base, items, reachable: true }
        return providersCache
      }
    } catch { /* fall back gracefully when offline */ }
    providersCache = {
      at: now,
      issuer: base,
      items: providersCache.items ?? CLOUD_AUTH_PROVIDERS.map(id => ({ id, label: id === 'github' ? 'GitHub' : id === 'zhihu' ? 'Zhihu' : 'Google' })),
      reachable: false,
    }
    return providersCache
  }

  const refreshAccessToken = async () => {
    if (refreshInFlight !== null) return refreshInFlight
    refreshInFlight = (async () => {
      const gen = sessionGen
      const refreshToken = await readRefreshToken()
      if (!refreshToken) return undefined
      const base = issuer()
      const res = await request(`${base}/v1/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      })
      const json = await res.json().catch(() => null)
      if (gen !== sessionGen) return undefined
      if (!res.ok) {
        if (res.status === 400 || res.status === 401) {
          accessToken = null
          accessIssuer = null
          accessExpiresAt = 0
          sessionExpired = true
          lastError = 'Your DS Bot session expired. Sign in again.'
          await deleteRefreshToken()
          read()
          delete data.user
          write()
          notifyChanged()
        }
        return undefined
      }
      if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') {
        return undefined
      }
      accessToken = json.access_token
      accessIssuer = base
      const ttlSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 900
      accessExpiresAt = Date.now() + ttlSec * 1000
      sessionExpired = false
      lastError = null
      await writeRefreshToken(json.refresh_token)
      if (gen !== sessionGen) return undefined
      if (json.user && typeof json.user === 'object') {
        read()
        data.issuer = base
        data.user = json.user
        data.updatedAt = Date.now()
        write()
      }
      return accessToken
    })().finally(() => {
      refreshInFlight = null
    })
    return refreshInFlight
  }

  rt.cloudAuthToken = async ({ forceRefresh = false, issuer: expectedIssuer } = {}) => {
    read()
    const base = issuer()
    if (expectedIssuer !== undefined) {
      const normalizedExpected = normalizeStrictIssuer(expectedIssuer)
      if (normalizedExpected === null || normalizedExpected !== base) return undefined
    }
    if (!forceRefresh && accessToken && accessIssuer === base && Date.now() + TOKEN_REFRESH_MARGIN_MS < accessExpiresAt) {
      return accessToken
    }
    try {
      return await refreshAccessToken()
    } catch {
      return undefined
    }
  }

  rt.cloudAuthView = () => {
    read()
    const base = issuer()
    const user = data.user && typeof data.user === 'object' ? data.user : null
    const cached = providersCache.issuer === base && providersCache.items !== null
    const providers = cached ? providersCache.items : null
    return {
      issuer: base,
      signedIn: user !== null && !sessionExpired,
      sessionExpired,
      user,
      providers,
      providersReachable: cached ? providersCache.reachable : true,
      pending: pending ? { provider: pending.provider, authorizeUrl: pending.authorizeUrl, startedAt: pending.startedAt } : null,
      ...(lastError ? { error: lastError } : {}),
    }
  }

  const startSignIn = async (providerId) => {
    const provider = String(providerId ?? '').trim().toLowerCase()
    if (!CLOUD_AUTH_PROVIDERS.includes(provider)) {
      throw invalid(`Unsupported sign-in provider: ${provider}`)
    }
    closePending()
    lastError = null
    sessionExpired = false

    const base = issuer()
    const state = randomBytes(24).toString('base64url')
    const codeVerifier = randomBytes(48).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')

    const listener = createServer((req, res) => {
      void (async () => {
        if (req.method !== 'GET') {
          res.writeHead(405).end()
          return
        }
        let parsed
        try { parsed = new URL(req.url ?? '/', 'http://127.0.0.1') } catch {
          res.writeHead(400).end()
          return
        }
        if (parsed.pathname !== '/callback') {
          res.writeHead(404).end()
          return
        }
        const returnedState = parsed.searchParams.get('state') ?? ''
        const returnedError = parsed.searchParams.get('error')
        const returnedCode = parsed.searchParams.get('code') ?? ''

        if (!pending || pending.listener !== listener || !constantEqual(returnedState, state)) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            .end(callbackHtml({ ok: false, title: 'Sign-in could not be verified', body: 'Return to DS Bot and try signing in again.' }))
          return
        }

        const redirectUri = pending.redirectUri
        closePending()

        if (returnedError) {
          lastError = returnedError === 'access_denied' ? 'Sign-in was cancelled.' : 'Sign-in failed. Please try again.'
          notifyView()
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            .end(callbackHtml({ ok: false, title: 'Sign-in not completed', body: 'You can close this tab and return to DS Bot.' }))
          return
        }

        if (!returnedCode) {
          lastError = 'Missing authorization code.'
          notifyView()
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            .end(callbackHtml({ ok: false, title: 'Sign-in failed', body: 'You can close this tab and return to DS Bot.' }))
          return
        }

        let sessionTouched = false
        try {
          const tokenRes = await request(`${base}/v1/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              grant_type: 'authorization_code',
              code: returnedCode,
              redirect_uri: redirectUri,
              code_verifier: codeVerifier,
              device_label: hostname(),
            }),
          })
          const json = await tokenRes.json().catch(() => null)
          if (!tokenRes.ok || typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') {
            throw new Error('Token exchange failed')
          }
          sessionTouched = true
          accessToken = json.access_token
          sessionGen += 1
          accessIssuer = base
          const ttlSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 900
          accessExpiresAt = Date.now() + ttlSec * 1000
          sessionExpired = false
          lastError = null
          await writeRefreshToken(json.refresh_token)
          read()
          data.issuer = base
          data.user = json.user ?? null
          data.updatedAt = Date.now()
          write()
          notifyChanged()
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            .end(callbackHtml({ ok: true, title: 'Signed in to DS Bot', body: 'You can close this tab and return to DS Bot.' }))
        } catch {
          lastError = 'Could not finish signing in. Check your network and try again.'
          if (sessionTouched) notifyChanged()
          else notifyView()
          res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            .end(callbackHtml({ ok: false, title: 'Sign-in failed', body: 'Return to DS Bot and try again.' }))
        }
      })()
    })

    await new Promise((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(0, '127.0.0.1', () => {
        listener.off('error', reject)
        resolve()
      })
    })
    const { port } = listener.address()
    const redirectUri = `http://127.0.0.1:${port}/callback`
    const authorize = new URL(`${base}/v1/oauth/${provider}/start`)
    authorize.searchParams.set('client_type', 'desktop')
    authorize.searchParams.set('redirect_uri', redirectUri)
    authorize.searchParams.set('code_challenge', codeChallenge)
    authorize.searchParams.set('code_challenge_method', 'S256')
    authorize.searchParams.set('client_state', state)

    const timer = setTimeout(() => {
      if (pending?.listener === listener) {
        closePending()
        lastError = 'Sign-in timed out. Try again.'
        notifyView()
      }
    }, SIGNIN_TIMEOUT_MS)
    timer.unref?.()

    pending = {
      provider,
      listener,
      redirectUri,
      authorizeUrl: authorize.toString(),
      startedAt: Date.now(),
      timer,
    }
    notifyView()
    return { ...rt.cloudAuthView(), authorizeUrl: pending.authorizeUrl }
  }

  const signOut = async () => {
    sessionGen += 1
    closePending()
    const refreshToken = await readRefreshToken().catch(() => undefined)
    const base = issuer()
    accessToken = null
    accessIssuer = null
    accessExpiresAt = 0
    sessionExpired = false
    lastError = null
    await deleteRefreshToken()
    read()
    delete data.user
    write()
    if (refreshToken) {
      await request(`${base}/v1/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      }).catch(() => {})
    }
    notifyChanged()
    return rt.cloudAuthView()
  }

  rt.cloudAuthEndpoint = async (endpoint, body = {}) => {
    read()
    switch (endpoint) {
      case 'cloud-auth-status':
        await fetchProviders(body?.refresh === true)
        return rt.cloudAuthView()
      case 'cloud-auth-start':
        return startSignIn(body?.provider)
      case 'cloud-auth-cancel':
        closePending()
        lastError = null
        notifyView()
        return rt.cloudAuthView()
      case 'cloud-auth-signout':
        return signOut()
      default:
        throw invalid(`Unknown endpoint ${endpoint}`)
    }
  }

  rt.ctx.effect(() => () => closePending(), 'ds-bot: cloud auth')
}

export function cloudAuthRoutes(rt) {
  const forward = (endpoint) => ({
    readOnly: endpoint === 'cloud-auth-status',
    handler: async ({ body }) => await rt.cloudAuthEndpoint(endpoint, body),
  })
  return {
    'cloud-auth-status': forward('cloud-auth-status'),
    'cloud-auth-start': forward('cloud-auth-start'),
    'cloud-auth-cancel': forward('cloud-auth-cancel'),
    'cloud-auth-signout': forward('cloud-auth-signout'),
  }
}
