// DS Bot cloud account sign-in on the computer host.
// Supports both local loopback OAuth 2.0 + PKCE (with optional manual callback URL paste)
// and remote/NAS/Docker device authorization flow (cloud-hosted callback + PKCE polling).
// Refresh tokens live in DS Bot's secret store (scope: [], never readable by Bots);
// cloud-auth.json holds only non-sensitive profile metadata and issuer URL.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { replaceFileSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { DEFAULT_CLOUD_AUTH_ISSUER, normalizeStrictIssuer } from '../shared/cloud-auth-issuer.js'
import { preferredCallbackLang, sendOAuthCallbackPage } from './oauth-callback-page.js'

export { DEFAULT_CLOUD_AUTH_ISSUER, normalizeStrictIssuer }
export const CLOUD_AUTH_PROVIDERS = Object.freeze(['google', 'github', 'zhihu'])

const FILE = 'cloud-auth.json'
const REFRESH_SECRET = 'CLOUD_AUTH_REFRESH_TOKEN'
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const SIGNIN_TIMEOUT_MS = 5 * 60_000
const DEVICE_TIMEOUT_MIN_MS = 60_000
const DEVICE_TIMEOUT_MAX_MS = 30 * 60_000
const DEVICE_POLL_DEFAULT_MS = 3_000
const DEVICE_POLL_MAX_BACKOFF_MS = 10_000
const DEVICE_POLL_MAX_RETRY_AFTER_MS = 60_000
const DEVICE_SLOW_DOWN_STEP_MS = 5_000
const TOKEN_REFRESH_MARGIN_MS = 60_000
const PROVIDERS_CACHE_MS = 60_000
const FETCH_TIMEOUT_MS = 15_000
const MAX_CALLBACK_URL_LENGTH = 4096
const MAX_VERIFICATION_URI_LENGTH = 2048
const USER_CODE_PRINTABLE_RE = /^[\x21-\x7e ]{1,64}$/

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

function validateVerificationUri(raw, base) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_VERIFICATION_URI_LENGTH) return null
  let parsed
  let baseUrl
  try {
    parsed = new URL(trimmed)
    baseUrl = new URL(base)
  } catch {
    return null
  }
  if (parsed.origin !== baseUrl.origin) return null
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return null
  if (parsed.pathname !== '/v1/device/verify') return null
  if (!(parsed.searchParams.get('id') ?? '').trim()) return null
  return parsed.toString()
}

function validateUserCode(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  return USER_CODE_PRINTABLE_RE.test(trimmed) ? trimmed : ''
}

function parseManualCallbackUrl(rawUrl, expectedRedirectUri) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (trimmed === '' || trimmed.length > MAX_CALLBACK_URL_LENGTH) return null
  let parsed
  let expected
  try {
    parsed = new URL(trimmed)
    expected = new URL(expectedRedirectUri)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null
  if (parsed.port !== expected.port || parsed.pathname !== '/callback') return null
  return {
    returnedState: parsed.searchParams.get('state') ?? '',
    returnedError: parsed.searchParams.get('error'),
    returnedCode: parsed.searchParams.get('code') ?? '',
  }
}

function localizeCallbackOutcome({ ok, title, body }, lang) {
  if (lang !== 'zh') return { ok, title, body }
  if (ok) {
    return { ok: true, title: '已登录 DS Bot', body: '你可以关闭此标签页并返回 DS Bot。' }
  }
  if (title === 'Sign-in could not be verified') {
    return { ok: false, title: '无法验证本次登录', body: '请返回 DS Bot 重新发起登录。' }
  }
  if (title === 'Sign-in not completed') {
    return {
      ok: false,
      title: '未完成登录',
      body: body === 'This sign-in attempt was cancelled.' ? '本次登录已取消，可返回 DS Bot 重试。' : '你可以关闭此标签页并返回 DS Bot。',
    }
  }
  return {
    ok: false,
    title: '登录失败',
    body: body === 'You can close this tab and return to DS Bot.' ? '你可以关闭此标签页并返回 DS Bot。' : '请返回 DS Bot 重试。',
  }
}

export function install(rt, { env = process.env, fetchFn, devicePollIntervalMs } = {}) {
  const path = join(rt.home, FILE)
  const request = (url, init) => {
    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
    return (fetchFn ?? rt.cloudAuthFetch ?? fetch)(url, { ...init, signal })
  }

  let data
  let accessToken = null
  let accessIssuer = null
  let accessExpiresAt = 0
  let refreshInFlight = null
  // Bumped whenever the session is replaced (signed in or out): a refresh already on
  // the wire carries the old session, and its answer must not overwrite the new one.
  let sessionGen = 0
  // Bumped on every new sign-in, cancel, sign-out, or teardown so an in-flight callback
  // or device poll from an older attempt can never commit after cancellation.
  let authEpoch = 0
  let startAbort = null
  let pending = null
  let lastError = null
  let sessionExpired = false
  let providersCache = { at: 0, issuer: '', items: null, reachable: true }
  // Single-file serialization for CLOUD_AUTH_REFRESH_TOKEN mutations so overlapping
  // sign-in / refresh / cancel / sign-out calls can never clobber or leak credentials.
  let secretOpTail = Promise.resolve()

  const withSecretLock = (fn) => {
    const run = secretOpTail.then(fn, fn)
    secretOpTail = run.then(() => {}, () => {})
    return run
  }

  const issuer = () => normalizeIssuer(rt.config?.cloudAuthIssuer ?? env.DS_BOT_CLOUD_AUTH_URL ?? data?.issuer)
  const deviceLabel = () => {
    const custom = typeof env.DS_BOT_DEVICE_LABEL === 'string' ? env.DS_BOT_DEVICE_LABEL.trim().slice(0, 80) : ''
    return custom || hostname()
  }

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
    // Unique random suffix: a leftover temp from a dead process is never
    // truncated/reused, so the 0600 create-mode always applies to a freshly
    // created file.
    const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      // Flushed before the rename publishes it: after a crash or power loss, a
      // renamed cloud-auth.json whose bytes never reached the disk can come back
      // empty (#2238). The temp write carries mode 0o600, and rename(2) preserves
      // it, so the published file keeps its private permissions.
      writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
      chmodSync(temp, 0o600)
      replaceFileSync(temp, path)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch {}
      throw error
    }
    // The rename is already published atomically, so a directory-fsync failure
    // cannot un-publish it and the sign-in/out must still report success: it only
    // means the change may roll back after a power loss before the next write
    // flushes the directory. Warn instead of failing an operation that already
    // landed as the truth on disk.
    try {
      syncDirSync(rt.home)
    } catch (error) {
      rt.warn?.('ds-bot: cloud-auth.json is written but its directory could not be flushed, so a power loss before the next write may lose this change: %s', error)
    }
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

  const revokeRefreshTokenBestEffort = (base, refreshToken) => {
    if (!refreshToken) return
    void request(`${base}/v1/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    }).catch(() => {})
  }

  const abortStart = () => {
    if (!startAbort) return
    const current = startAbort
    startAbort = null
    try { current.abort() } catch { /* already aborted */ }
  }

  const closePending = () => {
    if (!pending) return
    const current = pending
    pending = null
    clearTimeout(current.timer)
    if (current.pollTimer) clearTimeout(current.pollTimer)
    if (current.abortController) {
      try { current.abortController.abort() } catch { /* already aborted */ }
    }
    if (current.listener) {
      try { current.listener.close() } catch { /* already closed */ }
    }
  }

  // The phone link reconnects only when the session itself changes (signed in, signed
  // out, expired): a reconnect drops every phone on the Relay. A sign-in that is
  // started, cancelled or fails changes only what the settings page shows.
  const notifyChanged = () => {
    rt.phoneOnCloudAuthChanged?.()
    rt.notifyLive?.()
  }
  const notifyView = () => rt.notifyLive?.()

  const applyIssuedSession = async (base, json, expectedEpoch) => {
    if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') {
      throw new Error('Token exchange failed')
    }
    if (expectedEpoch !== authEpoch) {
      revokeRefreshTokenBestEffort(base, json.refresh_token)
      return { applied: false, touched: false }
    }
    return withSecretLock(async () => {
      if (expectedEpoch !== authEpoch) {
        revokeRefreshTokenBestEffort(base, json.refresh_token)
        return { applied: false, touched: false }
      }
      const prevRefresh = await readRefreshToken().catch(() => undefined)
      await writeRefreshToken(json.refresh_token)
      if (expectedEpoch !== authEpoch) {
        if (prevRefresh !== undefined) await writeRefreshToken(prevRefresh).catch(() => {})
        else await deleteRefreshToken().catch(() => {})
        revokeRefreshTokenBestEffort(base, json.refresh_token)
        return { applied: false, touched: false }
      }
      accessToken = json.access_token
      sessionGen += 1
      accessIssuer = base
      const ttlSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 900
      accessExpiresAt = Date.now() + ttlSec * 1000
      sessionExpired = false
      lastError = null
      read()
      data.issuer = base
      data.user = json.user ?? null
      data.updatedAt = Date.now()
      write()
      notifyChanged()
      return { applied: true, touched: true }
    })
  }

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
      if (gen !== sessionGen) {
        if (res.ok && typeof json?.refresh_token === 'string') {
          revokeRefreshTokenBestEffort(base, json.refresh_token)
        }
        return undefined
      }
      if (!res.ok) {
        if (res.status === 400 || res.status === 401) {
          await withSecretLock(async () => {
            if (gen !== sessionGen) return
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
          })
        }
        return undefined
      }
      if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') {
        return undefined
      }
      return withSecretLock(async () => {
        if (gen !== sessionGen) {
          revokeRefreshTokenBestEffort(base, json.refresh_token)
          return undefined
        }
        const prevRefresh = await readRefreshToken().catch(() => undefined)
        await writeRefreshToken(json.refresh_token)
        if (gen !== sessionGen) {
          if (prevRefresh !== undefined) await writeRefreshToken(prevRefresh).catch(() => {})
          else await deleteRefreshToken().catch(() => {})
          revokeRefreshTokenBestEffort(base, json.refresh_token)
          return undefined
        }
        accessToken = json.access_token
        accessIssuer = base
        const ttlSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 900
        accessExpiresAt = Date.now() + ttlSec * 1000
        sessionExpired = false
        lastError = null
        if (json.user && typeof json.user === 'object') {
          read()
          data.issuer = base
          data.user = json.user
          data.updatedAt = Date.now()
          write()
        }
        return accessToken
      })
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
      pending: pending
        ? {
          mode: pending.mode,
          provider: pending.provider,
          authorizeUrl: pending.authorizeUrl,
          startedAt: pending.startedAt,
          ...(pending.userCode ? { userCode: pending.userCode } : {}),
          ...(pending.manualCallback ? { manualCallback: true } : {}),
        }
        : null,
      ...(lastError ? { error: lastError } : {}),
    }
  }

  const finishLoopbackCallback = async (expectedPending, { returnedState, returnedCode, returnedError }) => {
    if (!pending || pending !== expectedPending || !constantEqual(returnedState, expectedPending.state)) {
      return { ok: false, status: 400, title: 'Sign-in could not be verified', body: 'Return to DS Bot and try signing in again.' }
    }

    const { base, redirectUri, codeVerifier, epoch } = expectedPending
    closePending()

    if (returnedError) {
      if (epoch === authEpoch) {
        lastError = returnedError === 'access_denied' ? 'Sign-in was cancelled.' : 'Sign-in failed. Please try again.'
        notifyView()
      }
      return { ok: false, status: 200, title: 'Sign-in not completed', body: 'You can close this tab and return to DS Bot.' }
    }

    if (!returnedCode) {
      if (epoch === authEpoch) {
        lastError = 'Missing authorization code.'
        notifyView()
      }
      return { ok: false, status: 400, title: 'Sign-in failed', body: 'You can close this tab and return to DS Bot.' }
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
          device_label: deviceLabel(),
        }),
      })
      const json = await tokenRes.json().catch(() => null)
      if (!tokenRes.ok || typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') {
        throw new Error('Token exchange failed')
      }
      const outcome = await applyIssuedSession(base, json, epoch)
      sessionTouched = outcome.touched
      if (!outcome.applied) {
        return { ok: false, status: 400, title: 'Sign-in not completed', body: 'This sign-in attempt was cancelled.' }
      }
      return { ok: true, status: 200, title: 'Signed in to DS Bot', body: 'You can close this tab and return to DS Bot.' }
    } catch {
      if (epoch === authEpoch) {
        lastError = 'Could not finish signing in. Check your network and try again.'
        if (sessionTouched) notifyChanged()
        else notifyView()
      }
      return { ok: false, status: 500, title: 'Sign-in failed', body: 'Return to DS Bot and try again.' }
    }
  }

  const startLoopbackSignIn = async (provider, { base, epoch, manualCallback = false }) => {
    const state = randomBytes(24).toString('base64url')
    const codeVerifier = randomBytes(48).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')

    let current = null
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

        const outcome = await finishLoopbackCallback(current, {
          returnedState: parsed.searchParams.get('state') ?? '',
          returnedError: parsed.searchParams.get('error'),
          returnedCode: parsed.searchParams.get('code') ?? '',
        })
        const lang = preferredCallbackLang(req.headers['accept-language'])
        const localized = localizeCallbackOutcome(outcome, lang)
        sendOAuthCallbackPage(res, {
          status: outcome.status,
          ok: localized.ok,
          title: localized.title,
          body: localized.body,
          lang,
          closeConnection: true,
        })
      })()
    })

    await new Promise((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(0, '127.0.0.1', () => {
        listener.off('error', reject)
        resolve()
      })
    })
    if (epoch !== authEpoch) {
      try { listener.close() } catch { /* already closed */ }
      return rt.cloudAuthView()
    }

    const { port } = listener.address()
    const redirectUri = `http://127.0.0.1:${port}/callback`
    const authorize = new URL(`${base}/v1/oauth/${provider}/start`)
    authorize.searchParams.set('client_type', 'desktop')
    authorize.searchParams.set('redirect_uri', redirectUri)
    authorize.searchParams.set('code_challenge', codeChallenge)
    authorize.searchParams.set('code_challenge_method', 'S256')
    authorize.searchParams.set('client_state', state)

    const timer = setTimeout(() => {
      if (pending === current) {
        closePending()
        lastError = 'Sign-in timed out. Try again.'
        notifyView()
      }
    }, SIGNIN_TIMEOUT_MS)
    timer.unref?.()

    current = {
      mode: 'loopback',
      epoch,
      provider,
      base,
      state,
      codeVerifier,
      listener,
      redirectUri,
      authorizeUrl: authorize.toString(),
      manualCallback: Boolean(manualCallback),
      startedAt: Date.now(),
      timer,
    }
    pending = current
    notifyView()
    return { ...rt.cloudAuthView(), authorizeUrl: pending.authorizeUrl }
  }

  const scheduleDevicePoll = (current, delayMs) => {
    if (pending !== current || current.epoch !== authEpoch) return
    current.pollTimer = setTimeout(() => {
      current.pollTimer = null
      void pollDeviceOnce(current)
    }, delayMs)
    current.pollTimer.unref?.()
  }

  const pollDeviceOnce = async (current) => {
    if (pending !== current || current.epoch !== authEpoch) return
    let res
    let json = null
    try {
      res = await request(`${current.base}/v1/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        signal: current.abortController.signal,
        body: JSON.stringify({
          grant_type: DEVICE_GRANT_TYPE,
          device_code: current.deviceCode,
          code_verifier: current.codeVerifier,
          device_label: deviceLabel(),
        }),
      })
      json = await res.json().catch(() => null)
    } catch {
      if (pending !== current || current.epoch !== authEpoch) return
      current.errorBackoffMs = Math.min(
        Math.max(current.errorBackoffMs * 2, current.pollIntervalMs * 2),
        DEVICE_POLL_MAX_BACKOFF_MS,
      )
      scheduleDevicePoll(current, current.errorBackoffMs)
      return
    }

    if (pending !== current || current.epoch !== authEpoch) {
      if (res.ok && typeof json?.refresh_token === 'string') {
        revokeRefreshTokenBestEffort(current.base, json.refresh_token)
      }
      return
    }

    if (res.ok && typeof json?.access_token === 'string' && typeof json?.refresh_token === 'string') {
      closePending()
      let sessionTouched = false
      try {
        const outcome = await applyIssuedSession(current.base, json, current.epoch)
        sessionTouched = outcome.touched
      } catch {
        if (current.epoch === authEpoch) {
          lastError = 'Could not finish signing in. Check your network and try again.'
          if (sessionTouched) notifyChanged()
          else notifyView()
        }
      }
      return
    }

    const errCode = typeof json?.error === 'string' ? json.error : ''
    if (errCode === 'authorization_pending') {
      current.errorBackoffMs = 0
      scheduleDevicePoll(current, current.pollIntervalMs)
      return
    }
    if (errCode === 'slow_down') {
      current.errorBackoffMs = 0
      current.pollIntervalMs = Math.min(current.pollIntervalMs + DEVICE_SLOW_DOWN_STEP_MS, DEVICE_POLL_MAX_RETRY_AFTER_MS)
      scheduleDevicePoll(current, current.pollIntervalMs)
      return
    }
    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('retry-after'))
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(Math.max(retryAfterSec * 1000, current.pollIntervalMs), DEVICE_POLL_MAX_RETRY_AFTER_MS)
        : Math.min(Math.max(current.pollIntervalMs * 2, current.basePollIntervalMs), DEVICE_POLL_MAX_RETRY_AFTER_MS)
      scheduleDevicePoll(current, waitMs)
      return
    }
    if (errCode === 'access_denied') {
      closePending()
      lastError = 'Sign-in was cancelled.'
      notifyView()
      return
    }
    if (errCode === 'expired_token') {
      closePending()
      lastError = 'Sign-in timed out. Try again.'
      notifyView()
      return
    }
    if (res.status >= 500 && errCode !== 'device_flow_unavailable') {
      current.errorBackoffMs = Math.min(
        Math.max(current.errorBackoffMs * 2, current.pollIntervalMs * 2),
        DEVICE_POLL_MAX_BACKOFF_MS,
      )
      scheduleDevicePoll(current, current.errorBackoffMs)
      return
    }

    closePending()
    lastError = 'Sign-in failed. Please try again.'
    notifyView()
  }

  const startDeviceSignIn = async (provider, { base, epoch }) => {
    const codeVerifier = randomBytes(48).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const controller = new AbortController()
    startAbort = controller

    let res
    let json = null
    try {
      res = await request(`${base}/v1/device/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          provider,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          device_label: deviceLabel(),
        }),
      })
      json = await res.json().catch(() => null)
    } catch {
      if (startAbort === controller) startAbort = null
      if (epoch !== authEpoch) return rt.cloudAuthView()
      lastError = 'Could not reach the authentication server. Check your network and try again.'
      notifyView()
      throw invalid('Could not reach the authentication server. Check your network and try again.')
    }
    if (startAbort === controller) startAbort = null
    if (epoch !== authEpoch) return rt.cloudAuthView()

    if (!res.ok) {
      const errCode = typeof json?.error === 'string' ? json.error : ''
      if (errCode === 'provider_unavailable') {
        throw invalid('This sign-in provider is not available.')
      }
      const unsupported = (res.status === 404 && errCode !== 'provider_unavailable')
        || res.status === 405
        || res.status === 501
        || (res.status === 503 && errCode === 'device_flow_unavailable')
      if (unsupported) {
        return startLoopbackSignIn(provider, { base, epoch, manualCallback: true })
      }
      throw invalid('Could not start remote sign-in. Try again.')
    }

    const deviceCode = typeof json?.device_code === 'string' ? json.device_code.trim() : ''
    const userCode = validateUserCode(json?.user_code)
    const verificationUri = validateVerificationUri(json?.verification_uri, base)
    if (!deviceCode || !userCode || !verificationUri) {
      throw invalid('Authentication server returned an invalid sign-in response.')
    }

    const rawExpiresSec = Number(json?.expires_in)
    const timeoutMs = Number.isFinite(rawExpiresSec) && rawExpiresSec > 0
      ? Math.min(Math.max(rawExpiresSec * 1000, DEVICE_TIMEOUT_MIN_MS), DEVICE_TIMEOUT_MAX_MS)
      : SIGNIN_TIMEOUT_MS
    const serverIntervalMs = Number.isFinite(Number(json?.interval)) && Number(json.interval) > 0
      ? Number(json.interval) * 1000
      : DEVICE_POLL_DEFAULT_MS
    const basePollIntervalMs = typeof devicePollIntervalMs === 'number' && Number.isFinite(devicePollIntervalMs) && devicePollIntervalMs > 0
      ? devicePollIntervalMs
      : Math.max(serverIntervalMs, 1000)

    const pollAbort = new AbortController()
    let current = null
    const timer = setTimeout(() => {
      if (pending === current) {
        closePending()
        lastError = 'Sign-in timed out. Try again.'
        notifyView()
      }
    }, timeoutMs)
    timer.unref?.()

    current = {
      mode: 'device',
      epoch,
      provider,
      base,
      deviceCode,
      userCode,
      codeVerifier,
      authorizeUrl: verificationUri,
      basePollIntervalMs,
      pollIntervalMs: basePollIntervalMs,
      errorBackoffMs: 0,
      abortController: pollAbort,
      pollTimer: null,
      startedAt: Date.now(),
      timer,
    }
    pending = current
    notifyView()
    scheduleDevicePoll(current, basePollIntervalMs)
    return { ...rt.cloudAuthView(), authorizeUrl: pending.authorizeUrl }
  }

  const shouldUseDeviceFlow = (body) => {
    const requestedMode = typeof body?.mode === 'string' ? body.mode.trim().toLowerCase() : ''
    if (requestedMode === 'device') return true
    if (requestedMode === 'loopback') return false
    const envMode = typeof env.DS_BOT_CLOUD_AUTH_MODE === 'string' ? env.DS_BOT_CLOUD_AUTH_MODE.trim().toLowerCase() : ''
    if (envMode === 'device') return true
    if (envMode === 'loopback') return false
    return body?.remote === true
  }

  const startSignIn = async (providerId, body = {}) => {
    const provider = String(providerId ?? '').trim().toLowerCase()
    if (!CLOUD_AUTH_PROVIDERS.includes(provider)) {
      throw invalid(`Unsupported sign-in provider: ${provider}`)
    }
    authEpoch += 1
    const epoch = authEpoch
    abortStart()
    closePending()
    lastError = null
    sessionExpired = false

    const base = issuer()
    if (shouldUseDeviceFlow(body)) {
      return startDeviceSignIn(provider, { base, epoch })
    }
    return startLoopbackSignIn(provider, { base, epoch, manualCallback: false })
  }

  const completeManualCallback = async (rawCallbackUrl) => {
    if (!pending || pending.mode !== 'loopback') {
      throw invalid('No browser callback sign-in is currently pending.')
    }
    const parsed = parseManualCallbackUrl(rawCallbackUrl, pending.redirectUri)
    if (!parsed || !constantEqual(parsed.returnedState, pending.state)) {
      throw invalid('This link does not match the current sign-in attempt. Copy the full callback URL from your browser and try again.')
    }
    if (!parsed.returnedError && !parsed.returnedCode) {
      throw invalid('This link is missing the authorization code. Copy the full callback URL from your browser and try again.')
    }
    await finishLoopbackCallback(pending, parsed)
    return rt.cloudAuthView()
  }

  const signOut = async () => {
    authEpoch += 1
    sessionGen += 1
    abortStart()
    closePending()
    const base = issuer()
    accessToken = null
    accessIssuer = null
    accessExpiresAt = 0
    sessionExpired = false
    lastError = null
    const refreshToken = await withSecretLock(async () => {
      const existing = await readRefreshToken().catch(() => undefined)
      await deleteRefreshToken()
      read()
      delete data.user
      write()
      return existing
    })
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
        return startSignIn(body?.provider, body)
      case 'cloud-auth-complete':
        return completeManualCallback(body?.callbackUrl)
      case 'cloud-auth-cancel':
        authEpoch += 1
        abortStart()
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

  rt.ctx.effect(() => () => {
    authEpoch += 1
    abortStart()
    closePending()
  }, 'ds-bot: cloud auth')
}

export function cloudAuthRoutes(rt) {
  const forward = (endpoint) => ({
    readOnly: endpoint === 'cloud-auth-status',
    handler: async ({ body }) => await rt.cloudAuthEndpoint(endpoint, body),
  })
  return {
    'cloud-auth-status': forward('cloud-auth-status'),
    'cloud-auth-start': forward('cloud-auth-start'),
    'cloud-auth-complete': forward('cloud-auth-complete'),
    'cloud-auth-cancel': forward('cloud-auth-cancel'),
    'cloud-auth-signout': forward('cloud-auth-signout'),
  }
}
