// Built-in X connector supporting:
//   1. Headless Grok CLI (`mode: 'cli'`) — auto-installed, SpaceXSI sign-in, 3 public read tools.
//   2. X Platform API Bearer Token (`mode: 'api'`) — 1-token read-only public API v2, 3 tools.
//   3. X Platform OAuth 2.0 PKCE (`mode: 'oauth'`) — full user-context API v2 with automatic
//      token refresh, native Read-only toggle, and up to 14 read/write/timeline/DM tools.
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from '../../tools.js'
import { preferredCallbackLang, sendOAuthCallbackPage } from '../../oauth-callback-page.js'
import { refreshSearchDirs } from '../../local-agents/discover.js'
import {
  X_ACCESS_SECRET,
  X_AUTHORIZE_URL,
  X_BEARER_SECRET,
  X_CLIENT_SECRET,
  X_CONSOLE_URL,
  X_CORE_SCOPES,
  X_OAUTH_CALLBACK_PORT,
  X_REFRESH_SECRET,
  bookmarkPostViaApi,
  buildXAuthorizeUrl,
  createPkcePair,
  deleteTweetViaApi,
  exchangeXAuthCode,
  getBookmarksViaApi,
  getDmsViaApi,
  getHomeTimelineViaApi,
  getMeViaApi,
  getMentionsViaApi,
  getThreadViaApi,
  getUserViaApi,
  likePostViaApi,
  postTweetViaApi,
  refreshXAccessToken,
  repostViaApi,
  revokeXOAuthToken,
  scopesForOAuth,
  searchPostsViaApi,
  sendDmViaApi,
  validateBearerToken,
  validateClientId,
  validateClientSecret,
  verifyXApiToken,
} from './api.js'
import { installGrokCli, startGrokLogin } from './installer.js'
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  MIN_GROK_SOCKET_VERSION,
  buildGetThreadQuery,
  buildGetUserQuery,
  buildSearchPostsQuery,
  probeGrokCli,
  runGrokHeadless,
  validateCommandPath,
  validateModelName,
} from './runner.js'

const MAX_CONCURRENT_QUERIES = 3
const OAUTH_PENDING_TIMEOUT_MS = 10 * 60_000
const REFRESH_SKEW_MS = 60_000

export const X_PUBLIC_TOOL_NAMES = ['x_search_posts', 'x_get_user', 'x_get_thread']
export const X_TOOL_NAMES = [
  'x_search_posts',
  'x_get_user',
  'x_get_thread',
  'x_get_me',
  'x_get_home_timeline',
  'x_get_mentions',
  'x_get_bookmarks',
  'x_get_dms',
  'x_post_tweet',
  'x_delete_tweet',
  'x_like_post',
  'x_repost',
  'x_bookmark_post',
  'x_send_dm',
]

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value.trim() : ''
}

// Single wording for every socket-isolation failure, shared by connect(),
// currentState(), the sign-in completion probes, and query execution, so the
// Settings row and errors always name the same actionable update path.
function socketIsolationErrorMessage(version) {
  const found = typeof version === 'string' && version.trim() !== '' ? ` (found ${version.trim()})` : ''
  return `The X connector needs Grok CLI ${MIN_GROK_SOCKET_VERSION} or newer${found} to keep its sign-in session isolated from the shared leader socket. Update or reinstall Grok CLI, then connect again.`
}

function timingSafeTextEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function formatPosts(data, meta) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push(summary)
  const posts = Array.isArray(safe.posts) ? safe.posts.filter(isObject) : []
  if (posts.length > 0) {
    lines.push('')
    for (const post of posts) {
      const handleRaw = stringOrEmpty(post.handle)
      const handle = handleRaw ? `@${handleRaw.replace(/^@+/, '')}` : ''
      const authorRaw = stringOrEmpty(post.author)
      const author = authorRaw && handle && authorRaw !== handle ? `${authorRaw} (${handle})` : (handle || authorRaw || 'Unknown')
      const head = [author, stringOrEmpty(post.date)].filter(Boolean).join(' · ')
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const tail = [stringOrEmpty(post.metrics), stringOrEmpty(post.url)].filter(Boolean).join(' | ')
      lines.push(`- ${head}: ${body}${tail ? `\n  ${tail}` : ''}`)
    }
  } else if (!summary) {
    lines.push(`No matching public X posts found for "${meta?.query || meta?.handles?.join(', ') || ''}".`)
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(url => `- ${url}`))
  }
  return lines.join('\n').trim()
}

function formatUser(data, meta) {
  const safe = isObject(data) ? data : {}
  const handle = `@${(stringOrEmpty(safe.handle) || meta?.handle || '').replace(/^@+/, '')}`
  const name = stringOrEmpty(safe.name)
  const title = name ? `${name} (${handle})` : handle
  const lines = [title]
  const id = stringOrEmpty(safe.id)
  if (id) lines.push(`ID: ${id}`)
  const url = stringOrEmpty(safe.url)
  if (url) lines.push(`URL: ${url}`)
  const bio = stringOrEmpty(safe.bio)
  if (bio) lines.push(`Bio: ${bio}`)
  const stats = [
    stringOrEmpty(safe.followers) ? `Followers: ${stringOrEmpty(safe.followers)}` : '',
    stringOrEmpty(safe.following) ? `Following: ${stringOrEmpty(safe.following)}` : '',
    stringOrEmpty(safe.postsCount) ? `Posts: ${stringOrEmpty(safe.postsCount)}` : '',
    safe.verified === true ? 'Verified' : '',
  ].filter(Boolean)
  if (stats.length > 0) lines.push(stats.join(' · '))
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push('', summary)
  const posts = Array.isArray(safe.recent_posts) ? safe.recent_posts.filter(isObject) : []
  if (posts.length > 0) {
    lines.push('', 'Recent posts:')
    for (const post of posts) {
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const metaParts = [stringOrEmpty(post.date), stringOrEmpty(post.url)].filter(Boolean).join(' | ')
      lines.push(`- ${body}${metaParts ? `\n  ${metaParts}` : ''}`)
    }
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(u => `- ${u}`))
  }
  return lines.join('\n').trim()
}

function formatThread(data, meta) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const handleRaw = stringOrEmpty(safe.handle)
  const author = stringOrEmpty(safe.author) || (handleRaw ? `@${handleRaw.replace(/^@+/, '')}` : '')
  if (author) lines.push(`Thread by ${author}`)
  lines.push(`URL: ${stringOrEmpty(safe.url) || meta?.url || ''}`)
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push('', summary)
  const posts = Array.isArray(safe.posts) ? safe.posts.filter(isObject) : []
  if (posts.length > 0) {
    lines.push('', 'Posts:')
    posts.forEach((post, index) => {
      const pHandleRaw = stringOrEmpty(post.handle)
      const handle = pHandleRaw ? `@${pHandleRaw.replace(/^@+/, '')}` : ''
      const pAuthor = stringOrEmpty(post.author)
      const who = pAuthor && handle && pAuthor !== handle ? `${pAuthor} (${handle})` : (handle || pAuthor || `#${index + 1}`)
      const head = [who, stringOrEmpty(post.date)].filter(Boolean).join(' · ')
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const postUrl = stringOrEmpty(post.url)
      lines.push(`${index + 1}. ${head}: ${body}${postUrl ? `\n   ${postUrl}` : ''}`)
    })
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(u => `- ${u}`))
  }
  return lines.join('\n').trim()
}

function formatDms(data) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push(summary)
  const messages = Array.isArray(safe.messages) ? safe.messages.filter(isObject) : []
  if (messages.length > 0) {
    lines.push('')
    for (const msg of messages) {
      const handle = stringOrEmpty(msg.senderHandle) ? `@${stringOrEmpty(msg.senderHandle)}` : ''
      const who = stringOrEmpty(msg.senderName) && handle
        ? `${stringOrEmpty(msg.senderName)} (${handle})`
        : (handle || stringOrEmpty(msg.senderName) || msg.senderId || 'Unknown')
      const head = [who, stringOrEmpty(msg.date)].filter(Boolean).join(' · ')
      const body = String(msg.text ?? '').replace(/\s+/g, ' ').trim()
      const conv = stringOrEmpty(msg.conversationId) ? ` [conversation ${stringOrEmpty(msg.conversationId)}]` : ''
      lines.push(`- ${head}${conv}: ${body}`)
    }
  }
  return lines.join('\n').trim()
}

function resolveCallbackPort(config) {
  if (Number.isInteger(config?.oauthCallbackPort) && config.oauthCallbackPort >= 0 && config.oauthCallbackPort <= 65535) {
    return config.oauthCallbackPort
  }
  const rawEnv = process.env.DS_BOT_X_OAUTH_CALLBACK_PORT
  if (rawEnv !== undefined && /^\d+$/.test(rawEnv.trim())) {
    const parsed = Number(rawEnv.trim())
    if (parsed >= 0 && parsed <= 65535) return parsed
  }
  return X_OAUTH_CALLBACK_PORT
}

export function install(rt, host) {
  const { state } = rt
  const config = rt.config?.xConnector ?? {}
  // The connector's own dedicated Grok CLI namespace: persistent, owned
  // exclusively by this connector, and isolated from the user's personal
  // ~/.grok. auth.json inside it is written only by the connector's device
  // sign-in flow; personal CLI credentials are never probed, read, copied,
  // or executed with.
  const grokHome = typeof rt.home === 'string' && rt.home !== ''
    ? join(rt.home, 'connectors', 'x', 'grok')
    : undefined
  const probeFn = config.probe ?? probeGrokCli
  const runFn = config.run ?? runGrokHeadless
  const installFn = config.install ?? installGrokCli
  const loginFn = config.login ?? startGrokLogin
  const verifyApiFn = config.verifyApi ?? verifyXApiToken
  const apiSearchFn = config.apiSearch ?? searchPostsViaApi
  const apiUserFn = config.apiUser ?? getUserViaApi
  const apiThreadFn = config.apiThread ?? getThreadViaApi
  const apiMeFn = config.apiMe ?? getMeViaApi
  const apiHomeFn = config.apiHome ?? getHomeTimelineViaApi
  const apiMentionsFn = config.apiMentions ?? getMentionsViaApi
  const apiBookmarksFn = config.apiBookmarks ?? getBookmarksViaApi
  const apiDmsFn = config.apiDms ?? getDmsViaApi
  const apiPostFn = config.apiPost ?? postTweetViaApi
  const apiDeleteFn = config.apiDelete ?? deleteTweetViaApi
  const apiLikeFn = config.apiLike ?? likePostViaApi
  const apiRepostFn = config.apiRepost ?? repostViaApi
  const apiBookmarkFn = config.apiBookmark ?? bookmarkPostViaApi
  const apiSendDmFn = config.apiSendDm ?? sendDmViaApi
  const exchangeOAuthFn = config.exchangeOAuth ?? exchangeXAuthCode
  const refreshOAuthFn = config.refreshOAuth ?? refreshXAccessToken
  const revokeOAuthFn = config.revokeOAuth ?? revokeXOAuthToken
  const authorizeUrl = config.authorizeUrl ?? X_AUTHORIZE_URL
  const callbackPortConfig = resolveCallbackPort(config)
  const apiBase = config.apiBase
  const apiFetch = config.fetch
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_QUERY_TIMEOUT_MS
  const maxConcurrent = Number.isInteger(config.maxConcurrent) && config.maxConcurrent > 0
    ? config.maxConcurrent
    : MAX_CONCURRENT_QUERIES

  let disposed = false
  let lifecycleEpoch = 0
  let probeEpoch = 0
  let setupEpoch = 0
  let disposeController = new AbortController()
  let lastProbe = null
  let probeInFlight = null
  let activeSetup = null
  let setupError = null
  let apiTokenFailed = false
  let apiAuthError = null
  let failedApiTokenValue = null
  let oauthTokenFailed = false
  let oauthAuthError = null
  let refreshInFlight = null
  let refreshInFlightEpoch = -1
  let revokedAuthMtime = null
  let activeQueries = 0
  const waiters = []
  const activeRuns = new Set()
  const closingServers = new Map()
  const mountedTools = new Set()

  const readSecret = (name) => {
    const val = host.secrets?.value?.(name)
    return typeof val === 'string' && val.trim() !== '' ? val.trim() : null
  }

  const saved = () => state.connectors?.x
  const isEnabled = () => saved()?.enabled === true
  const modeOf = () => {
    const raw = saved()?.mode
    if (raw === 'api' || raw === 'oauth') return raw
    return 'cli'
  }
  const readApiToken = () => readSecret(X_BEARER_SECRET)
  const readOAuthAccessToken = () => readSecret(X_ACCESS_SECRET)
  const readOAuthRefreshToken = () => readSecret(X_REFRESH_SECRET)
  const readOAuthClientSecret = () => readSecret(X_CLIENT_SECRET)
  const isReadOnlyMode = () => saved()?.readOnly === true
  const envClientId = () => {
    const raw = config.oauthClientId ?? process.env.DS_BOT_X_OAUTH_CLIENT_ID
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : ''
  }
  const clientIdOf = () => {
    const raw = saved()?.clientId
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
    return envClientId()
  }
  const scopesOf = () => {
    const raw = saved()?.scopes
    if (Array.isArray(raw) && raw.length > 0) return raw
    return X_CORE_SCOPES
  }
  const modelOf = () => {
    const raw = saved()?.model
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }
  const commandOf = () => {
    const raw = saved()?.command
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }
  const redirectUriOf = (port = callbackPortConfig || X_OAUTH_CALLBACK_PORT) => `http://127.0.0.1:${port}/callback`

  const closeServerSafe = (server, { force = false } = {}) => {
    if (!server) return Promise.resolve()
    const existing = closingServers.get(server)
    if (existing) {
      if (force) {
        try { server.closeIdleConnections?.() } catch {}
        try { server.closeAllConnections?.() } catch {}
      }
      return existing
    }
    const p = new Promise((resolve) => {
      try {
        server.close(() => resolve())
        try { server.closeIdleConnections?.() } catch {}
        if (force) {
          try { server.closeAllConnections?.() } catch {}
        }
      } catch {
        resolve()
      }
    }).finally(() => { closingServers.delete(server) })
    closingServers.set(server, p)
    return p
  }

  const drainClosingServers = async ({ force = false } = {}) => {
    if (closingServers.size === 0) return
    if (force) {
      for (const server of closingServers.keys()) {
        try { server.closeIdleConnections?.() } catch {}
        try { server.closeAllConnections?.() } catch {}
      }
    }
    await Promise.allSettled([...closingServers.values()])
  }

  const abortSetup = ({ force = false } = {}) => {
    setupEpoch += 1
    const current = activeSetup
    activeSetup = null
    if (current) {
      if (current.timer) clearTimeout(current.timer)
      try { current.cancelLogin?.() } catch {}
      try { current.controller?.abort(new Error('X connector setup was canceled.')) } catch {}
      if (current.server) void closeServerSafe(current.server, { force })
    }
  }

  const track = (promise) => {
    const p = Promise.resolve(promise)
    activeRuns.add(p)
    const done = () => activeRuns.delete(p)
    p.then(done, done)
    return p
  }

  async function acquireSlot(signal) {
    if (signal?.aborted) {
      throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
    }
    if (activeQueries < maxConcurrent) {
      activeQueries += 1
      return
    }
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' }))
      }
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          activeQueries += 1
          resolve()
        },
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(entry)
    })
  }

  function releaseSlot() {
    activeQueries = Math.max(0, activeQueries - 1)
    const next = waiters.shift()
    if (next) next.resolve()
  }

  function applyRevokedAuthGuard(probe) {
    if (!probe?.installed) return probe
    if (probe.signedIn && revokedAuthMtime !== null && probe.authMtimeMs !== undefined && probe.authMtimeMs === revokedAuthMtime) {
      return {
        ...probe,
        signedIn: false,
        error: 'Grok CLI session expired or is not signed in. Sign in again to reconnect X.',
      }
    }
    if (probe.signedIn && (revokedAuthMtime === null || probe.authMtimeMs !== revokedAuthMtime)) {
      revokedAuthMtime = null
    }
    return probe
  }

  async function refreshProbe({ force = false } = {}) {
    if (disposed) return lastProbe
    if (!force && probeInFlight) return probeInFlight
    const myLifecycle = lifecycleEpoch
    const myProbe = ++probeEpoch
    const myCommand = commandOf()
    const signal = disposeController.signal
    const task = (async () => {
      let next
      try {
        next = await track(probeFn({ command: myCommand, grokHome, signal }))
      } catch (error) {
        if (error?.code === 'x/aborted' || signal.aborted || disposed) return lastProbe
        throw error
      }
      if (!disposed && !signal.aborted && myLifecycle === lifecycleEpoch && myProbe === probeEpoch) {
        lastProbe = { ...applyRevokedAuthGuard(next), command: myCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      return lastProbe
    })().finally(() => {
      if (probeInFlight === task) probeInFlight = null
    })
    probeInFlight = task
    return task
  }

  function currentState() {
    if (activeSetup !== null) return { state: 'connecting' }
    if (!isEnabled()) {
      if (setupError !== null) return { state: 'error', error: setupError }
      return { state: 'off' }
    }
    const mode = modeOf()
    if (mode === 'oauth') {
      const access = readOAuthAccessToken()
      const refresh = readOAuthRefreshToken()
      if (!access && !refresh) {
        return {
          state: 'needs-sign-in',
          error: oauthAuthError || 'X sign-in session expired or is missing. Sign in again to reconnect X.',
        }
      }
      if (oauthTokenFailed) {
        return {
          state: 'needs-sign-in',
          error: oauthAuthError || 'X sign-in session expired or was revoked. Sign in again.',
        }
      }
      return { state: 'ready' }
    }
    if (mode === 'api') {
      const token = readApiToken()
      if (!token) {
        return {
          state: 'needs-sign-in',
          error: apiAuthError || 'X Platform API Bearer Token is missing. Reconnect X to continue.',
        }
      }
      if (apiTokenFailed && failedApiTokenValue === token) {
        return {
          state: 'needs-sign-in',
          error: apiAuthError || 'X Platform API rejected the Bearer Token. Update your token and reconnect.',
        }
      }
      if (apiTokenFailed && failedApiTokenValue !== token) {
        apiTokenFailed = false
        apiAuthError = null
        failedApiTokenValue = null
      }
      return { state: 'ready' }
    }
    if (lastProbe === null) return { state: 'connecting' }
    if (!lastProbe.installed) {
      return {
        state: 'error',
        error: lastProbe.error || 'Grok CLI is not installed.',
      }
    }
    // Fail closed on downgrade or connector-set pointing at an old/unknown
    // binary: signing in through the shared leader socket would interleave
    // connector and personal CLI sessions, so X stays in error with no tools
    // mounted and no waiting requests settled, whatever auth.json holds.
    if (lastProbe.socketIsolated === false) {
      return {
        state: 'error',
        error: socketIsolationErrorMessage(lastProbe.version),
      }
    }
    if (!lastProbe.signedIn) {
      return {
        state: 'needs-sign-in',
        error: lastProbe.error || 'Grok CLI is not signed in.',
      }
    }
    return { state: 'ready' }
  }

  const isReady = () => currentState().state === 'ready'

  async function savePatch(patch) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const next = { ...state.connectors?.x, ...patch }
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k]
    }
    state.connectors = { ...state.connectors, x: next }
    await rt.save()
  }

  async function deleteSecrets(names) {
    for (const name of names) {
      if (host.secrets?.value?.(name) !== undefined || modeOf() === 'api' || modeOf() === 'oauth') {
        await host.secrets?.deleteSecret?.(name).catch(() => {})
      }
    }
  }

  async function resolveOAuthAccessToken({ forceRefresh = false } = {}) {
    await host.secrets?.load?.()
    const myLifecycle = lifecycleEpoch
    const access = readOAuthAccessToken()
    const refresh = readOAuthRefreshToken()
    const expiresAt = Number(saved()?.tokenExpiresAt ?? 0)
    const needsRefresh = forceRefresh || !access || (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt - Date.now() <= REFRESH_SKEW_MS)

    if (!needsRefresh && access) return access
    if (!refresh) {
      if (!forceRefresh && access) return access
      if (!disposed && myLifecycle === lifecycleEpoch && isEnabled() && modeOf() === 'oauth') {
        oauthTokenFailed = true
        oauthAuthError = 'X sign-in session expired. Sign in again.'
        syncTools()
        rt.notifyLive?.()
      }
      throw Object.assign(new Error('X sign-in session expired. Sign in again.'), { code: 'x/needs-sign-in' })
    }
    if (rt.readOnly() !== undefined) {
      if (!forceRefresh && access) return access
      throw Object.assign(new Error('X access token expired in a read-only window; open the main window to refresh.'), { code: 'x/failed' })
    }
    if (refreshInFlight && refreshInFlightEpoch === myLifecycle) {
      return refreshInFlight
    }
    const clientId = clientIdOf()
    if (!clientId) {
      throw Object.assign(new Error('X OAuth Client ID is missing. Sign in again.'), { code: 'x/needs-sign-in' })
    }
    const clientSecret = readOAuthClientSecret() ?? undefined
    const task = (async () => {
      try {
        // The shared single-flight refresh must outlive its first caller:
        // binding it to the first caller's signal would cancel the refresh for
        // every concurrent waiter when that one caller aborts, so it binds to
        // the connector lifecycle signal instead.
        const refreshed = await track(refreshOAuthFn({
          refreshToken: refresh,
          clientId,
          clientSecret,
          apiBase,
          fetchImpl: apiFetch,
          signal: disposeController.signal,
        }))
        if (disposed || myLifecycle !== lifecycleEpoch || !isEnabled() || modeOf() !== 'oauth') {
          throw Object.assign(new Error('X connector session changed during token refresh.'), { code: 'x/aborted' })
        }
        await host.secrets.writeSecret(X_ACCESS_SECRET, refreshed.accessToken, 'X OAuth access token')
        if (refreshed.refreshToken) {
          await host.secrets.writeSecret(X_REFRESH_SECRET, refreshed.refreshToken, 'X OAuth refresh token')
        }
        const nextScopes = refreshed.scopes.length > 0 ? refreshed.scopes : saved()?.scopes
        await savePatch({
          tokenExpiresAt: refreshed.expiresAt,
          ...(nextScopes ? { scopes: nextScopes } : {}),
        })
        oauthTokenFailed = false
        oauthAuthError = null
        syncTools()
        rt.notifyLive?.()
        return refreshed.accessToken
      } catch (error) {
        if (error?.code === 'x/needs-sign-in' && !disposed && myLifecycle === lifecycleEpoch && isEnabled() && modeOf() === 'oauth') {
          oauthTokenFailed = true
          oauthAuthError = error.message
          syncTools()
          rt.notifyLive?.()
        }
        throw error
      }
    })().finally(() => {
      if (refreshInFlight === task) {
        refreshInFlight = null
        refreshInFlightEpoch = -1
      }
    })
    refreshInFlight = task
    refreshInFlightEpoch = myLifecycle
    return task
  }

  async function resolveAuthenticatedUserId(token, signal) {
    const existing = stringOrEmpty(saved()?.userId)
    if (existing) return existing
    const me = await track(apiMeFn({ token, apiBase, fetchImpl: apiFetch, signal }))
    const userId = stringOrEmpty(me?.data?.id)
    if (!userId) throw new Error('Could not determine the signed-in X user ID.')
    if (!disposed && rt.readOnly() === undefined && isEnabled() && modeOf() === 'oauth') {
      await savePatch({
        userId,
        ...(me?.data?.handle ? { account: `@${me.data.handle}` } : {}),
      }).catch(() => {})
    }
    return userId
  }

  async function executeWithOAuthRetry(runWithToken, combined, { write = false } = {}) {
    if (write && isReadOnlyMode()) {
      throw new Error('X is set to read-only. Turn off Read-only in Settings → Connectors → X to allow posting or engagement.')
    }
    const token = await resolveOAuthAccessToken({ signal: combined })
    try {
      return await track(runWithToken(token, combined))
    } catch (error) {
      if (error?.code === 'x/needs-sign-in' && readOAuthRefreshToken() && rt.readOnly() === undefined) {
        const refreshed = await resolveOAuthAccessToken({ forceRefresh: true, signal: combined })
        return await track(runWithToken(refreshed, combined))
      }
      if (error?.code === 'x/needs-sign-in' && !disposed && isEnabled() && modeOf() === 'oauth') {
        oauthTokenFailed = true
        oauthAuthError = error.message
        syncTools()
        rt.notifyLive?.()
      }
      throw error
    }
  }

  async function executeQuery(exec, { buildCliQuery, runApiQuery, oauthOnly = false, write = false }, formatter) {
    await rt.load()
    const self = rt.selfOf(exec.agent?.id)
    const bot = rt.botOf(self)
    if (!bot) return 'Only Bots on the team can use X connector tools.'
    if (disposed || !isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
    if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
    if (write && isReadOnlyMode()) {
      return 'X is set to read-only. Ask the user to turn off Read-only in Settings → Connectors → X.'
    }

    const mode = modeOf()
    if (oauthOnly && mode !== 'oauth') {
      return 'This X tool requires an X Platform OAuth 2.0 connection. Ask the user to connect X with OAuth 2.0 in Settings → Connectors.'
    }

    const combined = exec.signal
      ? AbortSignal.any([disposeController.signal, exec.signal])
      : disposeController.signal

    if (mode === 'oauth') {
      await acquireSlot(combined)
      try {
        if (disposed || combined.aborted) {
          throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
        }
        if (!isEnabled() || modeOf() !== 'oauth') return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
        if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
        const result = await executeWithOAuthRetry(runApiQuery, combined, { write })
        return formatter(result.data, result.meta)
      } catch (error) {
        throw new Error(host.reason(error))
      } finally {
        releaseSlot()
      }
    }

    if (mode === 'api') {
      await host.secrets?.load?.()
      const token = readApiToken()
      if (!token) {
        syncTools()
        rt.notifyLive?.()
        return 'X Platform API Bearer Token is missing. Ask the user to reconnect X in Settings → Connectors.'
      }
      await acquireSlot(combined)
      try {
        if (disposed || combined.aborted) {
          throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
        }
        if (!isEnabled() || modeOf() !== 'api') return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
        if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
        const result = await track(runApiQuery(token, combined))
        return formatter(result.data, result.meta)
      } catch (error) {
        if (error?.code === 'x/needs-sign-in' && !disposed && isEnabled() && modeOf() === 'api') {
          apiTokenFailed = true
          apiAuthError = error.message
          failedApiTokenValue = token
          syncTools()
          rt.notifyLive?.()
        }
        throw new Error(host.reason(error))
      } finally {
        releaseSlot()
      }
    }

    const currentCommand = commandOf()
    // A cached probe with socketIsolated: false is never reused: an in-place
    // CLI upgrade must be re-probed instead of staying stuck on the stale
    // isolation failure, and a stale downgrade must never reach the runner.
    const probe = (lastProbe?.installed && lastProbe?.signedIn && lastProbe.socketIsolated !== false && lastProbe.command === currentCommand)
      ? lastProbe
      : await refreshProbe({ force: true })
    if (disposed || combined.aborted) {
      throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
    }
    if (!isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
    if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
    if (!probe?.installed) return 'Grok CLI is not installed on this computer. Ask the user to connect X in Settings → Connectors to install it automatically.'
    if (probe.socketIsolated === false) return `The X connector needs Grok CLI ${MIN_GROK_SOCKET_VERSION} or newer to keep its sign-in session isolated. Ask the user to update Grok CLI in Settings → Connectors.`
    if (!probe.signedIn) return 'Grok CLI is not signed in. Ask the user to sign in to X in Settings → Connectors.'

    const built = buildCliQuery()
    await acquireSlot(combined)
    try {
      if (disposed || combined.aborted) {
        throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
      }
      if (!isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
      if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
      const result = await track(runFn({
        executable: probe.executable,
        version: probe.version,
        prompt: built.prompt,
        schema: built.schema,
        model: modelOf(),
        timeoutMs,
        grokHome,
        signal: combined,
      }))
      return formatter(result.data, built.meta)
    } catch (error) {
      if (error?.code === 'x/needs-sign-in' && !disposed && isEnabled() && lastProbe === probe) {
        if (probe.authMtimeMs !== undefined) revokedAuthMtime = probe.authMtimeMs
        lastProbe = { ...probe, signedIn: false, error: error.message, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      } else if (/ENOENT/i.test(String(error?.message ?? '')) && !disposed && isEnabled() && lastProbe === probe) {
        lastProbe = null
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(host.reason(error))
    } finally {
      releaseSlot()
    }
  }

  const toolEntries = [
    {
      name: 'x_search_posts',
      publicRead: true,
      requiredScope: 'tweet.read',
      write: false,
      tool: defineTool({
        name: 'x_search_posts',
        description: 'Search public X (Twitter) posts. Supports keyword/topic queries, target handles, excluded handles, and YYYY-MM-DD date filters.',
        parameters: {
          query: { type: 'string', description: 'Keywords or topic to search on X' },
          handles: { type: 'array', items: { type: 'string' }, description: 'Only include posts from these X handles (without @, max 20)' },
          excluded_handles: { type: 'array', items: { type: 'string' }, description: 'Exclude posts from these X handles (mutually exclusive with handles, max 20)' },
          from_date: { type: 'string', description: 'Start date (inclusive), YYYY-MM-DD' },
          to_date: { type: 'string', description: 'End date (inclusive), YYYY-MM-DD' },
          limit: { type: 'number', description: 'Max posts to return (1-30, default 10)' },
          sort: { type: 'string', enum: ['latest', 'top'], description: 'Sort order: "latest" (default) or "top"' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              buildCliQuery: () => buildSearchPostsQuery({
                query: args.query,
                handles: args.handles,
                excludedHandles: args.excluded_handles,
                fromDate: args.from_date,
                toDate: args.to_date,
                limit: args.limit,
                sort: args.sort,
              }),
              runApiQuery: (token, signal) => apiSearchFn({
                token,
                query: args.query,
                handles: args.handles,
                excludedHandles: args.excluded_handles,
                fromDate: args.from_date,
                toDate: args.to_date,
                limit: args.limit,
                sort: args.sort,
                apiBase,
                fetchImpl: apiFetch,
                signal,
              }),
            },
            formatPosts,
          )
        },
      }),
    },
    {
      name: 'x_get_user',
      publicRead: true,
      requiredScope: 'users.read',
      write: false,
      tool: defineTool({
        name: 'x_get_user',
        description: 'Look up a public X (Twitter) profile and optionally their recent public posts.',
        parameters: {
          handle: { type: 'string', required: true, description: 'X username (with or without leading @)' },
          include_recent_posts: { type: 'boolean', description: 'Include recent public posts (default true)' },
          limit: { type: 'number', description: 'Number of recent posts to include (1-30, default 5)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              buildCliQuery: () => buildGetUserQuery({
                handle: args.handle,
                includeRecentPosts: args.include_recent_posts !== false,
                limit: args.limit,
              }),
              runApiQuery: (token, signal) => apiUserFn({
                token,
                handle: args.handle,
                includeRecentPosts: args.include_recent_posts !== false,
                limit: args.limit,
                apiBase,
                fetchImpl: apiFetch,
                signal,
              }),
            },
            formatUser,
          )
        },
      }),
    },
    {
      name: 'x_get_thread',
      publicRead: true,
      requiredScope: 'tweet.read',
      write: false,
      tool: defineTool({
        name: 'x_get_thread',
        description: 'Fetch a public X (Twitter) post and its thread/replies by URL or status ID.',
        parameters: {
          url_or_id: { type: 'string', required: true, description: 'x.com status URL or numeric post ID' },
          max_replies: { type: 'number', description: 'Max thread posts or replies to return (1-30, default 15)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              buildCliQuery: () => buildGetThreadQuery({
                urlOrId: args.url_or_id,
                maxReplies: args.max_replies,
              }),
              runApiQuery: (token, signal) => apiThreadFn({
                token,
                urlOrId: args.url_or_id,
                maxReplies: args.max_replies,
                apiBase,
                fetchImpl: apiFetch,
                signal,
              }),
            },
            formatThread,
          )
        },
      }),
    },
    {
      name: 'x_get_me',
      publicRead: false,
      requiredScope: 'users.read',
      write: false,
      tool: defineTool({
        name: 'x_get_me',
        description: 'Get the profile details of the currently signed-in X account.',
        parameters: {},
        output,
        async execute(_args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              runApiQuery: (token, signal) => apiMeFn({ token, apiBase, fetchImpl: apiFetch, signal }),
            },
            formatUser,
          )
        },
      }),
    },
    {
      name: 'x_get_home_timeline',
      publicRead: false,
      requiredScope: 'tweet.read',
      write: false,
      tool: defineTool({
        name: 'x_get_home_timeline',
        description: 'Read recent posts from the signed-in X account home timeline (accounts you follow).',
        parameters: {
          limit: { type: 'number', description: 'Max posts to return (1-30, default 10)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              runApiQuery: async (token, signal) => {
                const userId = await resolveAuthenticatedUserId(token, signal)
                return apiHomeFn({ token, userId, limit: args.limit, apiBase, fetchImpl: apiFetch, signal })
              },
            },
            formatPosts,
          )
        },
      }),
    },
    {
      name: 'x_get_mentions',
      publicRead: false,
      requiredScope: 'tweet.read',
      write: false,
      tool: defineTool({
        name: 'x_get_mentions',
        description: 'Read recent X posts that mention the signed-in account.',
        parameters: {
          limit: { type: 'number', description: 'Max mentions to return (1-30, default 10)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              runApiQuery: async (token, signal) => {
                const userId = await resolveAuthenticatedUserId(token, signal)
                return apiMentionsFn({ token, userId, limit: args.limit, apiBase, fetchImpl: apiFetch, signal })
              },
            },
            formatPosts,
          )
        },
      }),
    },
    {
      name: 'x_get_bookmarks',
      publicRead: false,
      requiredScope: 'bookmark.read',
      write: false,
      tool: defineTool({
        name: 'x_get_bookmarks',
        description: 'Read bookmarked X posts for the signed-in account.',
        parameters: {
          limit: { type: 'number', description: 'Max bookmarks to return (1-30, default 10)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              runApiQuery: async (token, signal) => {
                const userId = await resolveAuthenticatedUserId(token, signal)
                return apiBookmarksFn({ token, userId, limit: args.limit, apiBase, fetchImpl: apiFetch, signal })
              },
            },
            formatPosts,
          )
        },
      }),
    },
    {
      name: 'x_get_dms',
      publicRead: false,
      requiredScope: 'dm.read',
      write: false,
      tool: defineTool({
        name: 'x_get_dms',
        description: 'Read recent X direct messages for the signed-in account.',
        parameters: {
          limit: { type: 'number', description: 'Max messages to return (1-30, default 15)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              runApiQuery: (token, signal) => apiDmsFn({ token, limit: args.limit, apiBase, fetchImpl: apiFetch, signal }),
            },
            formatDms,
          )
        },
      }),
    },
    {
      name: 'x_post_tweet',
      publicRead: false,
      requiredScope: 'tweet.write',
      write: true,
      tool: defineTool({
        name: 'x_post_tweet',
        description: 'Publish a new X post, reply to an existing post, or quote a post as the signed-in account.',
        parameters: {
          text: { type: 'string', required: true, description: 'Post text content' },
          reply_to_id: { type: 'string', description: 'Optional post URL or status ID to reply to' },
          quote_tweet_id: { type: 'string', description: 'Optional post URL or status ID to quote' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              write: true,
              runApiQuery: (token, signal) => apiPostFn({
                token,
                text: args.text,
                replyToId: args.reply_to_id,
                quoteTweetId: args.quote_tweet_id,
                handle: saved()?.account ?? '',
                apiBase,
                fetchImpl: apiFetch,
                signal,
              }),
            },
            (data) => `Published X post (${data.id}): ${data.url}\n${data.text}`,
          )
        },
      }),
    },
    {
      name: 'x_delete_tweet',
      publicRead: false,
      requiredScope: 'tweet.write',
      write: true,
      tool: defineTool({
        name: 'x_delete_tweet',
        description: 'Delete a post authored by the signed-in X account by URL or status ID.',
        parameters: {
          url_or_id: { type: 'string', required: true, description: 'x.com status URL or numeric post ID' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              write: true,
              runApiQuery: (token, signal) => apiDeleteFn({
                token,
                urlOrId: args.url_or_id,
                apiBase,
                fetchImpl: apiFetch,
                signal,
              }),
            },
            (data) => (data.deleted ? `Deleted X post ${data.id}.` : `X post ${data.id} was not deleted.`),
          )
        },
      }),
    },
    {
      name: 'x_like_post',
      publicRead: false,
      requiredScope: 'like.write',
      write: true,
      tool: defineTool({
        name: 'x_like_post',
        description: 'Like or unlike an X post by URL or status ID.',
        parameters: {
          url_or_id: { type: 'string', required: true, description: 'x.com status URL or numeric post ID' },
          unlike: { type: 'boolean', description: 'Set true to remove the like (default false)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              write: true,
              runApiQuery: async (token, signal) => {
                const userId = await resolveAuthenticatedUserId(token, signal)
                return apiLikeFn({ token, userId, urlOrId: args.url_or_id, unlike: args.unlike === true, apiBase, fetchImpl: apiFetch, signal })
              },
            },
            (data) => (data.liked ? `Liked X post ${data.id} (${data.url}).` : `Removed like on X post ${data.id}.`),
          )
        },
      }),
    },
    {
      name: 'x_repost',
      publicRead: false,
      requiredScope: 'tweet.write',
      write: true,
      tool: defineTool({
        name: 'x_repost',
        description: 'Repost (retweet) or undo a repost of an X post by URL or status ID.',
        parameters: {
          url_or_id: { type: 'string', required: true, description: 'x.com status URL or numeric post ID' },
          undo: { type: 'boolean', description: 'Set true to undo the repost (default false)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              write: true,
              runApiQuery: async (token, signal) => {
                const userId = await resolveAuthenticatedUserId(token, signal)
                return apiRepostFn({ token, userId, urlOrId: args.url_or_id, undo: args.undo === true, apiBase, fetchImpl: apiFetch, signal })
              },
            },
            (data) => (data.reposted ? `Reposted X post ${data.id} (${data.url}).` : `Undid repost of X post ${data.id}.`),
          )
        },
      }),
    },
    {
      name: 'x_bookmark_post',
      publicRead: false,
      requiredScope: 'bookmark.write',
      write: true,
      tool: defineTool({
        name: 'x_bookmark_post',
        description: 'Bookmark or remove a bookmark on an X post by URL or status ID.',
        parameters: {
          url_or_id: { type: 'string', required: true, description: 'x.com status URL or numeric post ID' },
          remove: { type: 'boolean', description: 'Set true to remove the bookmark (default false)' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              write: true,
              runApiQuery: async (token, signal) => {
                const userId = await resolveAuthenticatedUserId(token, signal)
                return apiBookmarkFn({ token, userId, urlOrId: args.url_or_id, remove: args.remove === true, apiBase, fetchImpl: apiFetch, signal })
              },
            },
            (data) => (data.bookmarked ? `Bookmarked X post ${data.id} (${data.url}).` : `Removed bookmark for X post ${data.id}.`),
          )
        },
      }),
    },
    {
      name: 'x_send_dm',
      publicRead: false,
      requiredScope: 'dm.write',
      write: true,
      tool: defineTool({
        name: 'x_send_dm',
        description: 'Send a direct message on X to a user by @handle or numeric user ID.',
        parameters: {
          recipient: { type: 'string', required: true, description: 'Recipient X @handle or numeric user ID' },
          text: { type: 'string', required: true, description: 'Direct message text' },
        },
        output,
        async execute(args, exec) {
          return executeQuery(
            exec,
            {
              oauthOnly: true,
              write: true,
              runApiQuery: (token, signal) => apiSendDmFn({
                token,
                recipient: args.recipient,
                text: args.text,
                apiBase,
                fetchImpl: apiFetch,
                signal,
              }),
            },
            (data) => `Sent X DM to ${data.recipient} (event ${data.dmEventId}, conversation ${data.dmConversationId}).`,
          )
        },
      }),
    },
  ]

  const toolByName = new Map(toolEntries.map(entry => [entry.name, entry]))

  function activeToolNames() {
    if (disposed || !isReady()) return []
    const mode = modeOf()
    if (mode !== 'oauth') return [...X_PUBLIC_TOOL_NAMES]
    const granted = new Set(scopesOf())
    const readOnly = isReadOnlyMode()
    return toolEntries
      .filter(entry => (!entry.write || !readOnly) && granted.has(entry.requiredScope))
      .map(entry => entry.name)
  }

  function syncTools() {
    const desired = new Set(activeToolNames())
    for (const name of [...mountedTools]) {
      if (!desired.has(name)) {
        mountedTools.delete(name)
        rt.removeTeamTool?.(name)
      }
    }
    for (const name of desired) {
      if (!mountedTools.has(name)) {
        mountedTools.add(name)
        rt.addTeamTool?.(toolByName.get(name).tool)
      }
    }
  }

  function rowFor(entry) {
    const { state: s, error } = currentState()
    const mode = modeOf()
    const cli = lastProbe === null
      ? { installed: null, version: null, signedIn: null }
      : { installed: lastProbe.installed, version: lastProbe.version, signedIn: lastProbe.signedIn }
    const account = s !== 'ready'
      ? null
      : mode === 'oauth'
        ? (saved()?.account || 'X Account')
        : mode === 'api'
          ? (saved()?.account || 'X Platform API')
          : (cli.version ? `Grok CLI ${cli.version.replace(/^grok\s+/i, '')}` : 'Grok CLI')
    const liveTools = s === 'ready' ? activeToolNames().length : 0
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      mode,
      consoleUrl: X_CONSOLE_URL,
      redirectUri: activeSetup?.redirectUri || redirectUriOf(),
      clientId: clientIdOf(),
      hasClientSecret: Boolean(readOAuthClientSecret()),
      includeDms: saved()?.includeDms === true,
      scopes: mode === 'oauth' ? scopesOf() : [],
      ...(mode === 'oauth' && s === 'ready' ? { readOnly: isReadOnlyMode() } : {}),
      bridged: true,
      state: s,
      ...(error !== undefined ? { error } : {}),
      ...(activeSetup?.pending ? { pending: activeSetup.pending } : {}),
      account,
      offFor: saved()?.offFor ?? [],
      tools: liveTools,
      cli: {
        ...cli,
        model: modelOf() ?? '',
        command: commandOf() ?? '',
        ...(activeSetup?.kind === 'installing' || activeSetup?.kind === 'signing-in' ? {
          setup: {
            phase: activeSetup.phase,
            ...(activeSetup.version ? { version: activeSetup.version } : {}),
            ...(typeof activeSetup.progress === 'number' ? { progress: activeSetup.progress } : {}),
            ...(activeSetup.downloadedBytes > 0 ? { downloadedBytes: activeSetup.downloadedBytes } : {}),
            ...(activeSetup.totalBytes ? { totalBytes: activeSetup.totalBytes } : {}),
          },
        } : {}),
      },
    }
  }

  function validateSettings(body) {
    const patch = {}
    if (body.model !== undefined) {
      patch.model = validateModelName(body.model)
    }
    if (body.command !== undefined) {
      patch.command = validateCommandPath(body.command)
    }
    if (body.readOnly !== undefined) {
      patch.readOnly = body.readOnly === true
    }
    if (Array.isArray(body.offFor)) {
      patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
    }
    return patch
  }

  async function finishConnected({ probe, settings, nextCommand, myLifecycle }) {
    revokedAuthMtime = null
    setupError = null
    apiTokenFailed = false
    apiAuthError = null
    failedApiTokenValue = null
    oauthTokenFailed = false
    oauthAuthError = null
    await deleteSecrets([X_BEARER_SECRET, X_ACCESS_SECRET, X_REFRESH_SECRET, X_CLIENT_SECRET])
    await savePatch({
      ...settings,
      mode: 'cli',
      account: undefined,
      userId: undefined,
      scopes: undefined,
      tokenExpiresAt: undefined,
      enabled: true,
      connectedAt: Date.now(),
    })
    if (disposed || myLifecycle !== lifecycleEpoch) return
    lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
    syncTools()
    rt.notifyLive?.()
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function completeOAuthExchange(pending, code) {
    if (pending.exchanging) {
      throw Object.assign(new Error('X sign-in is already completing.'), { code: 'x/duplicate-exchange' })
    }
    pending.exchanging = true
    const myLifecycle = pending.myLifecycle
    const mySetupId = pending.id
    try {
      const tokens = await track(exchangeOAuthFn({
        code,
        codeVerifier: pending.verifier,
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
        redirectUri: pending.redirectUri,
        apiBase,
        fetchImpl: apiFetch,
        signal: disposeController.signal,
      }))
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== mySetupId) {
        throw Object.assign(new Error('X sign-in was canceled.'), { code: 'x/aborted' })
      }
      const verified = await track(verifyApiFn({
        token: tokens.accessToken,
        apiBase,
        fetchImpl: apiFetch,
        signal: disposeController.signal,
      }))
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== mySetupId) {
        throw Object.assign(new Error('X sign-in was canceled.'), { code: 'x/aborted' })
      }
      if (!host.secrets?.writeSecret) throw new Error('Secret storage is unavailable.')
      await host.secrets.writeSecret(X_ACCESS_SECRET, tokens.accessToken, 'X OAuth access token')
      if (tokens.refreshToken) {
        await host.secrets.writeSecret(X_REFRESH_SECRET, tokens.refreshToken, 'X OAuth refresh token')
      } else {
        await host.secrets.deleteSecret?.(X_REFRESH_SECRET).catch(() => {})
      }
      if (pending.clientSecret) {
        await host.secrets.writeSecret(X_CLIENT_SECRET, pending.clientSecret, 'X OAuth client secret')
      } else if (pending.clearClientSecret) {
        await host.secrets.deleteSecret?.(X_CLIENT_SECRET).catch(() => {})
      }
      if (host.secrets?.value?.(X_BEARER_SECRET) !== undefined) {
        await host.secrets.deleteSecret?.(X_BEARER_SECRET).catch(() => {})
      }
      if (disposed || myLifecycle !== lifecycleEpoch) {
        if (!disposed && !isEnabled()) {
          await deleteSecrets([X_ACCESS_SECRET, X_REFRESH_SECRET, X_CLIENT_SECRET])
        }
        return
      }
      const grantedScopes = tokens.scopes.length > 0 ? tokens.scopes : scopesForOAuth(pending.includeDms)
      abortSetup({ force: false })
      setupError = null
      apiTokenFailed = false
      apiAuthError = null
      failedApiTokenValue = null
      oauthTokenFailed = false
      oauthAuthError = null
      revokedAuthMtime = null
      lastProbe = null
      await savePatch({
        ...pending.settings,
        mode: 'oauth',
        clientId: pending.clientId,
        includeDms: pending.includeDms === true,
        account: verified.account || 'X Account',
        userId: verified.userId,
        scopes: grantedScopes,
        tokenExpiresAt: tokens.expiresAt,
        readOnly: pending.settings?.readOnly ?? saved()?.readOnly === true,
        enabled: true,
        connectedAt: Date.now(),
      })
      if (disposed || myLifecycle !== lifecycleEpoch) return
      syncTools()
      rt.notifyLive?.()
      if (!disposed && isReady() && rt.readOnly?.() === undefined) {
        await host.settleRequests?.('x')
      }
    } catch (error) {
      pending.exchanging = false
      throw error
    }
  }

  async function startOAuthBrowserFlow({ clientId, clientSecret, clearClientSecret = false, includeDms = false, settings, myLifecycle }) {
    abortSetup({ force: true })
    await drainClosingServers({ force: true })
    setupError = null
    probeEpoch += 1
    probeInFlight = null
    const setupId = ++setupEpoch
    const stateParam = randomBytes(24).toString('base64url')
    const { verifier, challenge } = createPkcePair()

    let boundPort = callbackPortConfig
    const server = createServer((req, res) => {
      const lang = preferredCallbackLang(req.headers['accept-language'])
      const zh = lang === 'zh'
      const reply = (statusCode, title, body, ok) => {
        sendOAuthCallbackPage(res, { status: statusCode, ok, title, body, lang, closeConnection: true })
      }
      if (req.method !== 'GET') {
        reply(405, zh ? '请求方式不支持' : 'Method not allowed', zh ? '仅接受 GET 回调请求。' : 'Only GET callbacks are accepted.', false)
        return
      }
      const hostHeader = String(req.headers?.host ?? '').toLowerCase()
      const expectedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`])
      if (!expectedHosts.has(hostHeader)) {
        reply(403, zh ? '主机校验失败' : 'Invalid host', zh ? '回调主机不匹配。' : 'Unexpected callback host.', false)
        return
      }
      let parsed
      try {
        parsed = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`)
      } catch {
        reply(400, zh ? '无效请求' : 'Invalid request', zh ? '无法解析回调链接。' : 'Could not parse callback URL.', false)
        return
      }
      if (parsed.pathname !== '/callback') {
        reply(404, zh ? '页面不存在' : 'Not found', zh ? '请返回 DS Bot。' : 'Return to DS Bot.', false)
        return
      }
      const current = activeSetup
      if (!current || current.id !== setupId || current.kind !== 'oauth') {
        reply(410, zh ? '登录已过期' : 'Sign-in expired', zh ? '请在 DS Bot 中重新发起 X 登录。' : 'Start X sign-in again in DS Bot.', false)
        return
      }
      const returnedError = parsed.searchParams.get('error')
      if (returnedError) {
        const desc = parsed.searchParams.get('error_description') || returnedError
        abortSetup({ force: false })
        setupError = `X sign-in failed: ${desc}`
        rt.notifyLive?.()
        reply(400, zh ? '已取消 X 登录' : 'X sign-in canceled', desc, false)
        return
      }
      const returnedState = parsed.searchParams.get('state') ?? ''
      if (!timingSafeTextEqual(returnedState, current.stateParam)) {
        reply(400, zh ? '状态校验失败' : 'State mismatch', zh ? '此登录回调与当前会话不匹配，请返回 DS Bot 重试。' : 'This sign-in response does not match the active session. Try again in DS Bot.', false)
        return
      }
      const code = (parsed.searchParams.get('code') ?? '').trim()
      if (!code) {
        reply(400, zh ? '缺少授权码' : 'Missing authorization code', zh ? 'X 未返回授权码。' : 'No authorization code was returned by X.', false)
        return
      }
      void completeOAuthExchange(current, code).then(
        () => {
          reply(200, zh ? '已连接 X' : 'Connected to X', zh ? '你可以关闭此标签页并返回 DS Bot。' : 'You can close this tab and return to DS Bot.', true)
        },
        (error) => {
          // A duplicated or refreshed browser callback hits the already-in-flight
          // exchange as a benign race: the original completion must keep going.
          if (error?.code === 'x/duplicate-exchange') {
            reply(409, zh ? '正在完成登录' : 'Sign-in already completing', zh ? '本次登录已在处理中，请返回 DS Bot。' : 'This sign-in is already finishing. Return to DS Bot.', true)
            return
          }
          if (activeSetup?.id === setupId) {
            abortSetup({ force: false })
            setupError = error?.message || 'Could not finish X OAuth sign-in.'
            rt.notifyLive?.()
          }
          reply(500, zh ? 'X 登录失败' : 'X sign-in failed', error?.message || (zh ? '无法完成登录，请返回 DS Bot 重试。' : 'Could not complete sign-in. Return to DS Bot and try again.'), false)
        },
      )
    })

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening)
        reject(new Error(`Could not listen on local X OAuth callback port ${callbackPortConfig}: ${err?.message ?? String(err)}`))
      }
      const onListening = () => {
        server.off('error', onError)
        const addr = server.address()
        if (addr && typeof addr === 'object') boundPort = addr.port
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(callbackPortConfig, '127.0.0.1')
    })

    if (disposed || myLifecycle !== lifecycleEpoch) {
      await closeServerSafe(server, { force: true })
      throw Object.assign(new Error('X connector connect was canceled.'), { code: 'x/aborted' })
    }

    const redirectUri = redirectUriOf(boundPort)
    const url = buildXAuthorizeUrl({
      clientId,
      redirectUri,
      state: stateParam,
      codeChallenge: challenge,
      includeDms,
      authorizeUrl,
    })

    const timer = setTimeout(() => {
      if (activeSetup?.id === setupId) {
        abortSetup({ force: true })
        setupError = 'X sign-in timed out. Try again.'
        rt.notifyLive?.()
      }
    }, OAUTH_PENDING_TIMEOUT_MS)
    timer.unref?.()

    activeSetup = {
      id: setupId,
      kind: 'oauth',
      myLifecycle,
      clientId,
      clientSecret,
      clearClientSecret,
      includeDms,
      settings,
      stateParam,
      verifier,
      redirectUri,
      server,
      timer,
      exchanging: false,
      pending: { kind: 'browser', url },
    }
    rt.notifyLive?.()
  }

  async function completeOAuthCode(rawInput) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const current = activeSetup
    if (!current || current.kind !== 'oauth') {
      throw new Error('Start X OAuth sign-in first.')
    }
    const input = String(rawInput ?? '').trim()
    if (!input) throw new Error('Paste the address you landed on.')
    let code = input
    if (/^https?:\/\//i.test(input)) {
      let parsed
      try { parsed = new URL(input) } catch { throw new Error('Paste the full callback address from your browser.') }
      const returnedError = parsed.searchParams.get('error')
      if (returnedError) {
        const desc = parsed.searchParams.get('error_description') || returnedError
        abortSetup({ force: true })
        setupError = `X sign-in failed: ${desc}`
        rt.notifyLive?.()
        throw new Error(setupError)
      }
      const stateParam = parsed.searchParams.get('state') ?? ''
      if (!timingSafeTextEqual(stateParam, current.stateParam)) {
        throw new Error('This address is not from this sign-in attempt (state mismatch). Copy the whole address again.')
      }
      code = (parsed.searchParams.get('code') ?? '').trim()
    }
    if (!code) throw new Error('The address has no code')
    await completeOAuthExchange(current, code)
  }

  async function beginDeviceLogin({ executable, version, settings, nextCommand, setupId, controller, myLifecycle }) {
    const combined = AbortSignal.any([disposeController.signal, controller.signal])
    activeSetup = {
      id: setupId,
      kind: 'signing-in',
      phase: 'signing-in',
      version: version ?? null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    let login
    try {
      login = await track(loginFn({ executable, version, grokHome, signal: combined }))
    } catch (error) {
      if (activeSetup?.id === setupId) activeSetup = null
      rt.notifyLive?.()
      throw error
    }

    if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) {
      try { login.cancel?.() } catch {}
      return
    }

    if (login.alreadySignedIn === true) {
      const fresh = applyRevokedAuthGuard(await track(probeFn({ command: nextCommand, grokHome, signal: combined })))
      if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      activeSetup = null
      if (fresh.installed && fresh.signedIn && fresh.socketIsolated !== false) {
        await finishConnected({ probe: fresh, settings, nextCommand, myLifecycle })
      } else {
        lastProbe = { ...fresh, command: nextCommand, checkedAt: Date.now() }
        // Fail closed on a downgraded or mis-pointed CLI even mid-sign-in:
        // the credentials exist but the shared leader socket can never be used.
        setupError = fresh.socketIsolated === false
          ? socketIsolationErrorMessage(fresh.version)
          : (fresh.error || 'Grok CLI sign-in did not complete. Try again.')
        syncTools()
        rt.notifyLive?.()
      }
      return
    }

    activeSetup = {
      id: setupId,
      kind: 'signing-in',
      phase: 'signing-in',
      version: version ?? null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: login.cancel,
      pending: {
        kind: 'device',
        userCode: login.userCode,
        verificationUri: login.verificationUri,
        verificationUriComplete: login.verificationUriComplete,
      },
    }
    rt.notifyLive?.()

    void track((async () => {
      const outcome = await login.done
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      if (outcome?.canceled) {
        activeSetup = null
        rt.notifyLive?.()
        return
      }
      if (!outcome?.ok) {
        activeSetup = null
        const detail = String(outcome?.stderr ?? '').trim().split('\n').filter(Boolean).pop()
        setupError = detail || 'Grok CLI sign-in failed. Try again.'
        rt.notifyLive?.()
        return
      }
      revokedAuthMtime = null
      let postProbe
      try {
        postProbe = applyRevokedAuthGuard(await probeFn({ command: nextCommand, grokHome, signal: disposeController.signal }))
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        if (!disposed && myLifecycle === lifecycleEpoch) {
          setupError = error?.message || 'Grok CLI sign-in verification failed.'
          rt.notifyLive?.()
        }
        return
      }
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      activeSetup = null
      if (postProbe.installed && postProbe.signedIn && postProbe.socketIsolated !== false) {
        await finishConnected({ probe: postProbe, settings, nextCommand, myLifecycle })
      } else {
        lastProbe = { ...postProbe, command: nextCommand, checkedAt: Date.now() }
        // Fail closed on a downgraded or mis-pointed CLI even mid-sign-in:
        // the credentials exist but the shared leader socket can never be used.
        setupError = postProbe.socketIsolated === false
          ? socketIsolationErrorMessage(postProbe.version)
          : (postProbe.error || 'Grok CLI sign-in did not complete. Try again.')
        syncTools()
        rt.notifyLive?.()
      }
    })().catch((error) => {
      if (activeSetup?.id === setupId) activeSetup = null
      if (!disposed && myLifecycle === lifecycleEpoch) {
        setupError = error?.message || 'Grok CLI sign-in failed.'
        rt.notifyLive?.()
      }
    }))
  }

  async function connect(body = {}) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const requestedMode = body.mode === 'oauth' || (typeof body.clientId === 'string' && body.clientId.trim() !== '')
      ? 'oauth'
      : body.mode === 'api' || typeof body.bearerToken === 'string' || typeof body.token === 'string'
        ? 'api'
        : 'cli'
    const settings = validateSettings(body)

    if (requestedMode === 'oauth') {
      await host.secrets?.load?.()
      const clientId = validateClientId(body.clientId ?? clientIdOf())
      const hasSecretInput = body.clientSecret !== undefined
      const providedSecret = validateClientSecret(body.clientSecret)
      const keepStoredSecret = !hasSecretInput && clientId === saved()?.clientId
      const clientSecret = providedSecret ?? (keepStoredSecret ? (readOAuthClientSecret() ?? undefined) : undefined)
      const clearClientSecret = (hasSecretInput && providedSecret === undefined) || (!keepStoredSecret && providedSecret === undefined)
      const includeDms = body.includeDms !== undefined ? body.includeDms === true : saved()?.includeDms === true
      const myLifecycle = lifecycleEpoch
      await startOAuthBrowserFlow({
        clientId,
        clientSecret,
        clearClientSecret,
        includeDms,
        settings,
        myLifecycle,
      })
      return
    }

    if (requestedMode === 'api') {
      const token = validateBearerToken(body.bearerToken ?? body.token)
      abortSetup({ force: true })
      setupError = null
      probeEpoch += 1
      probeInFlight = null
      const myLifecycle = lifecycleEpoch
      const signal = disposeController.signal
      const verified = await track(verifyApiFn({ token, apiBase, fetchImpl: apiFetch, signal }))
      if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
        throw Object.assign(new Error('X connector connect was canceled.'), { code: 'x/aborted' })
      }
      if (!host.secrets?.writeSecret) {
        throw new Error('Secret storage is unavailable.')
      }
      await host.secrets.writeSecret(X_BEARER_SECRET, token, 'X Platform API connector')
      if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
        if (!disposed && !isEnabled()) {
          await host.secrets.deleteSecret?.(X_BEARER_SECRET).catch(() => {})
        }
        return
      }
      await deleteSecrets([X_ACCESS_SECRET, X_REFRESH_SECRET, X_CLIENT_SECRET])
      apiTokenFailed = false
      apiAuthError = null
      failedApiTokenValue = null
      oauthTokenFailed = false
      oauthAuthError = null
      revokedAuthMtime = null
      lastProbe = null
      await savePatch({
        ...settings,
        mode: 'api',
        account: verified.account || 'X Platform API',
        userId: verified.userId,
        scopes: undefined,
        tokenExpiresAt: undefined,
        enabled: true,
        connectedAt: Date.now(),
      })
      if (disposed || myLifecycle !== lifecycleEpoch) return
      syncTools()
      rt.notifyLive?.()
      if (!disposed && isReady() && rt.readOnly?.() === undefined) {
        await host.settleRequests?.('x')
      }
      return
    }

    const wantsManagedInstall = body.install === true
    if (wantsManagedInstall) settings.command = undefined
    if (activeSetup !== null && activeSetup.kind !== 'oauth') return
    if (activeSetup?.kind === 'oauth') abortSetup({ force: true })
    setupError = null
    probeEpoch += 1
    probeInFlight = null
    const prevCommand = commandOf()
    const wasEnabled = isEnabled()
    const nextCommand = Object.hasOwn(settings, 'command') ? settings.command : prevCommand
    const myLifecycle = lifecycleEpoch
    const signal = disposeController.signal
    const rawProbe = await track(probeFn({ command: nextCommand, grokHome, signal }))
    if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
      throw Object.assign(new Error('X connector connect was canceled.'), { code: 'x/aborted' })
    }
    const probe = applyRevokedAuthGuard(rawProbe)
    const shouldWriteProbeOnFailure = !wasEnabled || nextCommand === prevCommand

    // A Grok CLI that cannot isolate its leader socket is never signed in for
    // the connector, whatever its credential file says: connecting through the
    // shared ~/.grok/leader.sock would interleave with the personal CLI. Fail
    // closed with an actionable error instead of installing or signing in.
    if (probe.installed && probe.socketIsolated === false) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(socketIsolationErrorMessage(probe.version))
    }

    if (probe.installed && probe.signedIn) {
      await finishConnected({ probe, settings, nextCommand, myLifecycle })
      return
    }

    if (probe.installed && !probe.signedIn) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
      }
      const setupId = ++setupEpoch
      const controller = new AbortController()
      await beginDeviceLogin({
        executable: probe.executable,
        version: probe.version,
        settings,
        nextCommand,
        setupId,
        controller,
        myLifecycle,
      })
      return
    }

    if (nextCommand !== undefined && !wantsManagedInstall) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(probe.error || `Grok CLI (${nextCommand}) was not found.`)
    }

    if (wantsManagedInstall && prevCommand !== undefined) {
      await savePatch({ command: undefined })
    }
    if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
      throw Object.assign(new Error('X connector connect was canceled.'), { code: 'x/aborted' })
    }

    const setupId = ++setupEpoch
    const controller = new AbortController()
    const combined = AbortSignal.any([disposeController.signal, controller.signal])
    activeSetup = {
      id: setupId,
      kind: 'installing',
      phase: 'downloading',
      version: null,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    void track((async () => {
      try {
        const installed = await installFn({
          signal: combined,
          onProgress: (info) => {
            if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
            activeSetup = {
              ...activeSetup,
              phase: info?.phase ?? activeSetup.phase,
              version: info?.version ?? activeSetup.version,
              progress: typeof info?.percent === 'number' ? info.percent : activeSetup.progress,
              downloadedBytes: info?.downloadedBytes ?? activeSetup.downloadedBytes,
              totalBytes: info?.totalBytes ?? activeSetup.totalBytes,
            }
            rt.notifyLive?.()
          },
        })
        if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
        if (probeFn === probeGrokCli) {
          await refreshSearchDirs({ force: true }).catch(() => {})
        }
        let postRaw = await probeFn({ command: undefined, grokHome, signal: combined })
        if (!postRaw?.installed && installed?.executable) {
          postRaw = await probeFn({ command: installed.executable, grokHome, signal: combined })
        }
        if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
        const postProbe = applyRevokedAuthGuard(postRaw)
        lastProbe = { ...postProbe, command: undefined, checkedAt: Date.now() }
        if (!postProbe.installed) {
          activeSetup = null
          setupError = postProbe.error || 'Grok CLI installed, but could not be verified.'
          syncTools()
          rt.notifyLive?.()
          return
        }
        // Fail closed when the freshly installed or discovered CLI cannot
        // isolate its leader socket: never connect through the shared leader,
        // and never start a device sign-in the runner would reject anyway.
        if (postProbe.socketIsolated === false) {
          activeSetup = null
          setupError = socketIsolationErrorMessage(postProbe.version ?? installed?.version)
          syncTools()
          rt.notifyLive?.()
          return
        }
        if (postProbe.signedIn) {
          activeSetup = null
          await finishConnected({ probe: postProbe, settings, nextCommand: undefined, myLifecycle })
          return
        }
        await beginDeviceLogin({
          executable: postProbe.executable,
          version: postProbe.version ?? installed?.version,
          settings,
          nextCommand: undefined,
          setupId,
          controller,
          myLifecycle,
        })
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        if (!disposed && !combined.aborted && error?.code !== 'x/aborted' && myLifecycle === lifecycleEpoch) {
          setupError = error?.message || 'Could not install Grok CLI.'
          rt.notifyLive?.()
        }
      }
    })())
  }

  async function cancel() {
    abortSetup({ force: true })
    setupError = null
    rt.notifyLive?.()
  }

  async function disconnect() {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    lifecycleEpoch += 1
    probeEpoch += 1
    abortSetup({ force: true })
    setupError = null
    apiTokenFailed = false
    apiAuthError = null
    failedApiTokenValue = null
    oauthTokenFailed = false
    oauthAuthError = null
    revokedAuthMtime = null
    disposeController.abort(new Error('X connector disconnected'))
    disposeController = new AbortController()
    lastProbe = null
    probeInFlight = null

    await host.secrets?.load?.()
    const priorRefresh = readOAuthRefreshToken()
    const priorAccess = readOAuthAccessToken()
    const priorClientSecret = readOAuthClientSecret()
    const priorClientId = clientIdOf()

    await deleteSecrets([X_BEARER_SECRET, X_ACCESS_SECRET, X_REFRESH_SECRET, X_CLIENT_SECRET])

    // The connector-owned Grok credential namespace is wiped on disconnect,
    // the same way the API/OAuth modes wipe their tokens: reconnecting
    // requires an explicit sign-in again and never quietly reuses stale
    // credentials.
    if (grokHome !== undefined) {
      await rm(grokHome, { recursive: true, force: true }).catch(() => {})
    }

    if (state.connectors?.x !== undefined) {
      const kept = {}
      if (modelOf() !== undefined) kept.model = modelOf()
      if (commandOf() !== undefined) kept.command = commandOf()
      if (modeOf() === 'api' || modeOf() === 'oauth') kept.mode = modeOf()
      if (saved()?.clientId) kept.clientId = saved().clientId
      if (saved()?.includeDms === true) kept.includeDms = true
      if (saved()?.readOnly === true) kept.readOnly = true
      if (Object.keys(kept).length > 0) {
        state.connectors = { ...state.connectors, x: { ...kept, enabled: false } }
      } else {
        delete state.connectors.x
      }
      await rt.save()
    }
    syncTools()
    rt.notifyLive?.()

    if (priorClientId && (priorRefresh || priorAccess)) {
      void Promise.allSettled([
        priorRefresh ? revokeOAuthFn({ token: priorRefresh, tokenTypeHint: 'refresh_token', clientId: priorClientId, clientSecret: priorClientSecret ?? undefined, apiBase, fetchImpl: apiFetch }) : null,
        priorAccess ? revokeOAuthFn({ token: priorAccess, tokenTypeHint: 'access_token', clientId: priorClientId, clientSecret: priorClientSecret ?? undefined, apiBase, fetchImpl: apiFetch }) : null,
      ])
    }
  }

  async function retry() {
    if (disposed) return
    setupError = null
    const mode = modeOf()
    if (mode === 'oauth') {
      const myLifecycle = lifecycleEpoch
      try {
        const token = await resolveOAuthAccessToken({ forceRefresh: oauthTokenFailed || !readOAuthAccessToken(), signal: disposeController.signal })
        if (disposed || myLifecycle !== lifecycleEpoch) return
        const verified = await track(verifyApiFn({ token, apiBase, fetchImpl: apiFetch, signal: disposeController.signal }))
        if (disposed || myLifecycle !== lifecycleEpoch) return
        oauthTokenFailed = false
        oauthAuthError = null
        if (verified?.account && saved()?.account !== verified.account && rt.readOnly?.() === undefined) {
          await savePatch({ account: verified.account, ...(verified.userId ? { userId: verified.userId } : {}) })
        }
        syncTools()
        rt.notifyLive?.()
        if (!disposed && isReady() && rt.readOnly?.() === undefined) {
          await host.settleRequests?.('x')
        }
      } catch (error) {
        if (disposed || myLifecycle !== lifecycleEpoch) return
        if (error?.code === 'x/needs-sign-in') {
          oauthTokenFailed = true
          oauthAuthError = error.message
        }
        syncTools()
        rt.notifyLive?.()
      }
      return
    }
    if (mode === 'api') {
      await host.secrets?.load?.()
      const token = readApiToken()
      if (!token) {
        syncTools()
        rt.notifyLive?.()
        return
      }
      const myLifecycle = lifecycleEpoch
      try {
        const verified = await track(verifyApiFn({ token, apiBase, fetchImpl: apiFetch, signal: disposeController.signal }))
        if (disposed || myLifecycle !== lifecycleEpoch) return
        apiTokenFailed = false
        apiAuthError = null
        failedApiTokenValue = null
        if (verified?.account && saved()?.account !== verified.account && rt.readOnly?.() === undefined) {
          await savePatch({ account: verified.account })
        }
        if (disposed || myLifecycle !== lifecycleEpoch) return
        syncTools()
        rt.notifyLive?.()
        if (!disposed && isReady() && rt.readOnly?.() === undefined) {
          await host.settleRequests?.('x')
        }
      } catch (error) {
        if (disposed || myLifecycle !== lifecycleEpoch) return
        if (error?.code === 'x/needs-sign-in') {
          apiTokenFailed = true
          apiAuthError = error.message
          failedApiTokenValue = token
        }
        syncTools()
        rt.notifyLive?.()
      }
      return
    }
    await refreshProbe({ force: true })
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function set(body = {}) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const patch = validateSettings(body)
    const commandChanged = Object.hasOwn(patch, 'command') && patch.command !== commandOf()
    if (commandChanged) {
      lifecycleEpoch += 1
      probeEpoch += 1
      abortSetup({ force: true })
      setupError = null
      revokedAuthMtime = null
      lastProbe = null
      probeInFlight = null
      syncTools()
    }
    await savePatch(patch)
    if (Object.hasOwn(patch, 'readOnly')) {
      syncTools()
      rt.notifyLive?.()
    }
    if (commandChanged && isEnabled() && modeOf() === 'cli' && !disposed) {
      await refreshProbe({ force: true })
      if (!disposed && isReady() && rt.readOnly?.() === undefined) {
        await host.settleRequests?.('x')
      }
    }
    rt.reapplyToolMasks?.()
  }

  async function sync(force = false) {
    if (disposed) return
    if (!isEnabled()) {
      syncTools()
      return
    }
    const mode = modeOf()
    if (mode === 'api' || mode === 'oauth') {
      await host.secrets?.load?.()
      const prevCount = mountedTools.size
      syncTools()
      if (prevCount !== mountedTools.size) rt.notifyLive?.()
      if (!disposed && isReady() && rt.readOnly?.() === undefined) {
        await host.settleRequests?.('x')
      }
      return
    }
    if (!force && lastProbe !== null && lastProbe.command === commandOf()) {
      syncTools()
      return
    }
    await refreshProbe({ force })
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function dispose() {
    disposed = true
    lifecycleEpoch += 1
    probeEpoch += 1
    abortSetup({ force: true })
    disposeController.abort(new Error('X connector is closed'))
    for (const name of [...mountedTools]) {
      mountedTools.delete(name)
      rt.removeTeamTool?.(name)
    }
    await drainClosingServers({ force: true })
    if (activeRuns.size > 0) {
      await Promise.allSettled(activeRuns)
    }
  }

  return {
    rowFor,
    currentState,
    isEnabled,
    isReady,
    activeToolNames,
    connect,
    completeOAuthCode,
    cancel,
    disconnect,
    retry,
    set,
    sync,
    refreshProbe,
    dispose,
    _internals: { tools: toolEntries.map(e => e.tool), getLastProbe: () => lastProbe },
  }
}
