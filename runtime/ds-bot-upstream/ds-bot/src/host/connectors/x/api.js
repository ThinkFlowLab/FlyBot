// Official X Platform API v2 client (`https://api.x.com/2`) and OAuth 2.0 PKCE
// helper for the built-in X connector. Supports both App-Only Bearer Tokens
// (read-only public data) and User OAuth 2.0 PKCE with `offline.access` auto-
// refresh (full read/write timelines, bookmarks, posting, engagement, and DMs).
// All credentials stay strictly in DS Bot's encrypted Secrets vault (`scope: []`),
// every request is pinned to `api.x.com` / `api.twitter.com`, and redirects are
// refused so credentials never leak.
import { createHash, randomBytes } from 'node:crypto'
import {
  DEFAULT_LIMIT,
  MAX_QUERY_LENGTH,
  clampLimit,
  normalizeHandle,
  normalizeHandleList,
  normalizePostTarget,
  validateDateRange,
} from './runner.js'

export const DEFAULT_X_API_BASE = 'https://api.x.com/2'
export const X_AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize'
export const X_CONSOLE_URL = 'https://console.x.com'
export const X_OAUTH_CALLBACK_PORT = 56122

export const X_BEARER_SECRET = 'CONNECTOR_X_BEARER_TOKEN'
export const X_ACCESS_SECRET = 'CONNECTOR_X_ACCESS_TOKEN'
export const X_REFRESH_SECRET = 'CONNECTOR_X_REFRESH_TOKEN'
export const X_CLIENT_SECRET = 'CONNECTOR_X_CLIENT_SECRET'

export const X_CORE_SCOPES = [
  'tweet.read',
  'tweet.write',
  'users.read',
  'like.read',
  'like.write',
  'bookmark.read',
  'bookmark.write',
  'follows.read',
  'offline.access',
]
export const X_DM_SCOPES = ['dm.read', 'dm.write']

const ALLOWED_API_HOSTS = new Set(['api.x.com', 'api.twitter.com'])
const API_TIMEOUT_MS = 20_000
const REVOKE_TIMEOUT_MS = 5_000
const MAX_API_BODY_BYTES = 2 * 1024 * 1024
const MAX_TOKEN_LENGTH = 4096
const MAX_TWEET_TEXT_LENGTH = 25_000
const MAX_DM_TEXT_LENGTH = 10_000
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/
const NUMERIC_ID_RE = /^\d{1,30}$/
const TERMINAL_OAUTH_ERRORS = new Set(['invalid_grant', 'invalid_token', 'access_denied', 'invalid_client', 'unauthorized_client'])

export function isPinnedXApiBase(raw) {
  if (typeof raw !== 'string' || raw.includes('\\')) return false
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  return ALLOWED_API_HOSTS.has(parsed.hostname.toLowerCase())
}

export function validateBearerToken(raw) {
  if (typeof raw !== 'string') throw new Error('Paste your X Platform API Bearer Token first.')
  let token = raw.trim()
  if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, '').trim()
  if (token === '') throw new Error('Paste your X Platform API Bearer Token first.')
  if (token.length > MAX_TOKEN_LENGTH || !PRINTABLE_ASCII_RE.test(token)) {
    throw new Error('Invalid X Platform API Bearer Token.')
  }
  return token
}

export function validateClientId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (id === '') throw new Error('Enter your X OAuth 2.0 Client ID.')
  if (id.length > 512 || !PRINTABLE_ASCII_RE.test(id)) {
    throw new Error('Invalid X OAuth 2.0 Client ID.')
  }
  return id
}

export function validateClientSecret(raw) {
  if (raw === undefined || raw === null) return undefined
  const secret = String(raw).trim()
  if (secret === '') return undefined
  if (secret.length > MAX_TOKEN_LENGTH || !PRINTABLE_ASCII_RE.test(secret)) {
    throw new Error('Invalid X OAuth 2.0 Client Secret.')
  }
  return secret
}

export function parseScopeList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(s => String(s ?? '').trim()).filter(Boolean))]
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.trim().split(/\s+/).filter(Boolean))]
  }
  return []
}

export function scopesForOAuth(includeDms = false) {
  return includeDms ? [...X_CORE_SCOPES, ...X_DM_SCOPES] : [...X_CORE_SCOPES]
}

export function createPkcePair() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

export function buildXAuthorizeUrl({ clientId, redirectUri, state, codeChallenge, includeDms = false, authorizeUrl = X_AUTHORIZE_URL } = {}) {
  const safeClientId = validateClientId(clientId)
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: safeClientId,
    redirect_uri: String(redirectUri),
    scope: scopesForOAuth(includeDms).join(' '),
    state: String(state),
    code_challenge: String(codeChallenge),
    code_challenge_method: 'S256',
  })
  return `${authorizeUrl}?${params.toString()}`
}

function resolveApiBase(override) {
  if (typeof override === 'string' && override.trim() !== '') {
    const trimmed = override.trim().replace(/\/+$/, '')
    if (!isPinnedXApiBase(trimmed)) {
      throw new Error('X Platform API base URL must stay on api.x.com.')
    }
    return trimmed
  }
  return DEFAULT_X_API_BASE
}

function extractApiErrorDetail(payload, fallbackText = '') {
  if (payload && typeof payload === 'object') {
    if (typeof payload.error_description === 'string' && payload.error_description.trim() !== '') {
      return payload.error_description.trim()
    }
    if (typeof payload.detail === 'string' && payload.detail.trim() !== '') return payload.detail.trim()
    if (Array.isArray(payload.errors)) {
      for (const entry of payload.errors) {
        if (typeof entry?.message === 'string' && entry.message.trim() !== '') return entry.message.trim()
        if (typeof entry?.detail === 'string' && entry.detail.trim() !== '') return entry.detail.trim()
      }
    }
    if (typeof payload.title === 'string' && payload.title.trim() !== '') return payload.title.trim()
    if (typeof payload.error === 'string' && payload.error.trim() !== '') return payload.error.trim()
  }
  return String(fallbackText ?? '').trim().slice(0, 240)
}

function classifyXApiHttpError(status, payload, rawText, { oauthTokenFlow = false } = {}) {
  const detail = extractApiErrorDetail(payload, rawText).slice(0, 240)
  const oauthError = typeof payload?.error === 'string' ? payload.error.trim().toLowerCase() : ''
  if (oauthTokenFlow && (status === 401 || TERMINAL_OAUTH_ERRORS.has(oauthError))) {
    return Object.assign(
      new Error(`X sign-in session expired or was revoked${detail ? `: ${detail}` : '. Sign in again.'}`),
      { code: 'x/needs-sign-in', status, oauthError },
    )
  }
  if (status === 401) {
    return Object.assign(
      new Error('X Platform API rejected the credentials. Sign in or update your token and reconnect.'),
      { code: 'x/needs-sign-in', status },
    )
  }
  if (status === 402) {
    return Object.assign(
      new Error(`X Platform API credits exhausted or billing required${detail ? `: ${detail}` : '.'}`),
      { code: 'x/quota', status },
    )
  }
  if (status === 403) {
    return Object.assign(
      new Error(`X Platform API refused the request${detail ? `: ${detail}` : '.'}`),
      { code: 'x/forbidden', status },
    )
  }
  if (status === 429) {
    return Object.assign(
      new Error(`X Platform API rate limit exceeded${detail ? `: ${detail}` : '. Try again shortly.'}`),
      { code: 'x/quota', status },
    )
  }
  return Object.assign(
    new Error(`X Platform API failed (HTTP ${status})${detail ? `: ${detail}` : '.'}`),
    { code: 'x/failed', status },
  )
}

async function readBoundedText(response, maxBytes = MAX_API_BODY_BYTES) {
  const headerLen = Number(response.headers?.get?.('content-length') ?? 0)
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    try { await response.body?.cancel?.() } catch {}
    throw Object.assign(new Error('X Platform API response exceeded the maximum size limit.'), { code: 'x/overflow' })
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('X Platform API response exceeded the maximum size limit.'), { code: 'x/overflow' })
    }
    return text
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch {}
        throw Object.assign(new Error('X Platform API response exceeded the maximum size limit.'), { code: 'x/overflow' })
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function xApiRequest(pathAndQuery, {
  method = 'GET',
  token,
  headers: extraHeaders,
  jsonBody,
  formBody,
  apiBase,
  fetchImpl = fetch,
  signal,
  timeoutMs = API_TIMEOUT_MS,
  allowStatus = null,
  oauthTokenFlow = false,
} = {}) {
  const base = resolveApiBase(apiBase)
  const url = `${base}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`
  if (!isPinnedXApiBase(url)) {
    throw new Error('X Platform API URL must stay on api.x.com.')
  }
  const headers = {
    accept: 'application/json',
    'user-agent': 'ds-bot-x-connector/1.0',
    ...extraHeaders,
  }
  if (token !== undefined) {
    const safeToken = validateBearerToken(token)
    headers.authorization = `Bearer ${safeToken}`
  }
  let body
  if (jsonBody !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(jsonBody)
  } else if (formBody !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = formBody instanceof URLSearchParams ? formBody.toString() : String(formBody)
  }
  const timer = AbortSignal.timeout(timeoutMs)
  const reqSignal = signal ? AbortSignal.any([signal, timer]) : timer
  let response
  try {
    response = await fetchImpl(url, {
      method,
      redirect: 'manual',
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: reqSignal,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
    }
    if (timer.aborted || error?.name === 'TimeoutError') {
      throw Object.assign(new Error('X Platform API request timed out.'), { code: 'x/timeout' })
    }
    throw Object.assign(new Error(`Could not reach X Platform API: ${error?.message ?? String(error)}`), { code: 'x/failed' })
  }

  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel?.() } catch {}
    throw Object.assign(new Error('Refused unexpected redirect from X Platform API.'), { code: 'x/failed' })
  }

  const rawText = await readBoundedText(response)
  let payload = null
  if (rawText.trim() !== '') {
    try { payload = JSON.parse(rawText) } catch { payload = null }
  }

  if (allowStatus && allowStatus.has(response.status)) {
    return { status: response.status, ok: response.ok, payload, rawText }
  }
  if (!response.ok) {
    throw classifyXApiHttpError(response.status, payload, rawText, { oauthTokenFlow })
  }
  return { status: response.status, ok: true, payload: payload ?? {}, rawText }
}

function basicAuthHeader(clientId, clientSecret) {
  const encoded = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`, 'utf8').toString('base64')
  return `Basic ${encoded}`
}

function normalizeOAuthTokenPayload(payload) {
  const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : ''
  if (accessToken === '') {
    throw Object.assign(new Error('X OAuth token response did not include an access token.'), { code: 'x/failed' })
  }
  const refreshToken = typeof payload?.refresh_token === 'string' && payload.refresh_token.trim() !== ''
    ? payload.refresh_token.trim()
    : undefined
  const expiresIn = Number(payload?.expires_in)
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : Date.now() + 7200 * 1000
  const scopes = parseScopeList(payload?.scope)
  return { accessToken, refreshToken, expiresAt, scopes }
}

export async function exchangeXAuthCode({
  code,
  codeVerifier,
  clientId,
  clientSecret,
  redirectUri,
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const safeClientId = validateClientId(clientId)
  const safeSecret = validateClientSecret(clientSecret)
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(code ?? '').trim(),
    redirect_uri: String(redirectUri ?? ''),
    code_verifier: String(codeVerifier ?? ''),
    client_id: safeClientId,
  })
  const headers = safeSecret ? { authorization: basicAuthHeader(safeClientId, safeSecret) } : undefined
  const res = await xApiRequest('/oauth2/token', {
    method: 'POST',
    headers,
    formBody: form,
    apiBase,
    fetchImpl,
    signal,
    oauthTokenFlow: true,
  })
  return normalizeOAuthTokenPayload(res.payload)
}

export async function refreshXAccessToken({
  refreshToken,
  clientId,
  clientSecret,
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const safeClientId = validateClientId(clientId)
  const safeSecret = validateClientSecret(clientSecret)
  const safeRefresh = validateBearerToken(refreshToken)
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: safeRefresh,
    client_id: safeClientId,
  })
  const headers = safeSecret ? { authorization: basicAuthHeader(safeClientId, safeSecret) } : undefined
  const res = await xApiRequest('/oauth2/token', {
    method: 'POST',
    headers,
    formBody: form,
    apiBase,
    fetchImpl,
    signal,
    oauthTokenFlow: true,
  })
  return normalizeOAuthTokenPayload(res.payload)
}

export async function revokeXOAuthToken({
  token,
  tokenTypeHint,
  clientId,
  clientSecret,
  apiBase,
  fetchImpl = fetch,
} = {}) {
  if (!token || !clientId) return false
  try {
    const safeClientId = validateClientId(clientId)
    const safeSecret = validateClientSecret(clientSecret)
    const form = new URLSearchParams({
      token: String(token),
      client_id: safeClientId,
      ...(tokenTypeHint ? { token_type_hint: String(tokenTypeHint) } : {}),
    })
    const headers = safeSecret ? { authorization: basicAuthHeader(safeClientId, safeSecret) } : undefined
    await xApiRequest('/oauth2/revoke', {
      method: 'POST',
      headers,
      formBody: form,
      apiBase,
      fetchImpl,
      timeoutMs: REVOKE_TIMEOUT_MS,
    })
    return true
  } catch {
    return false
  }
}

function formatMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return ''
  const parts = []
  if (Number.isFinite(metrics.like_count)) parts.push(`${metrics.like_count} likes`)
  if (Number.isFinite(metrics.retweet_count)) parts.push(`${metrics.retweet_count} reposts`)
  if (Number.isFinite(metrics.reply_count)) parts.push(`${metrics.reply_count} replies`)
  return parts.join(' · ')
}

function formatCount(value) {
  return Number.isFinite(value) ? Number(value).toLocaleString('en-US') : ''
}

function formatIsoDate(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const match = raw.match(/^\d{4}-\d{2}-\d{2}/)
  return match ? match[0] : raw.trim()
}

function usersById(includes) {
  const map = new Map()
  for (const user of Array.isArray(includes?.users) ? includes.users : []) {
    if (user && typeof user.id === 'string') map.set(user.id, user)
  }
  return map
}

function mapTweet(tweet, usersMap, fallbackHandle = '') {
  const authorObj = tweet?.author_id ? usersMap.get(tweet.author_id) : null
  const handle = String(authorObj?.username || fallbackHandle || '').replace(/^@+/, '')
  const author = String(authorObj?.name || '').trim()
  const id = String(tweet?.id ?? '').trim()
  const url = id ? (handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`) : ''
  return {
    id,
    author,
    handle,
    text: String(tweet?.text ?? '').trim(),
    url,
    date: formatIsoDate(tweet?.created_at),
    metrics: formatMetrics(tweet?.public_metrics),
  }
}

function normalizeUserId(raw) {
  const id = String(raw ?? '').trim()
  if (!NUMERIC_ID_RE.test(id)) throw new Error('A valid numeric X user ID is required.')
  return id
}

function normalizeTweetIdInput(raw, fieldName = 'post') {
  const target = normalizePostTarget(raw)
  if (!NUMERIC_ID_RE.test(target.id)) throw new Error(`Invalid ${fieldName} ID.`)
  return target
}

export async function verifyXApiToken({ token, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeToken = validateBearerToken(token)
  // Try /users/me first (succeeds for OAuth 2.0 user tokens and identifies @username + userId;
  // App-Only Bearer Tokens receive HTTP 403 and fall through to /users/by/username/X).
  const me = await xApiRequest('/users/me?user.fields=username,name', {
    token: safeToken,
    apiBase,
    fetchImpl,
    signal,
    allowStatus: new Set([403]),
  })
  if (me.ok && typeof me.payload?.data?.username === 'string' && me.payload.data.username.trim() !== '') {
    return {
      ok: true,
      account: `@${me.payload.data.username.trim()}`,
      userId: typeof me.payload.data.id === 'string' ? me.payload.data.id : undefined,
      authType: 'oauth2-user',
    }
  }
  const appCheck = await xApiRequest('/users/by/username/X?user.fields=username', {
    token: safeToken,
    apiBase,
    fetchImpl,
    signal,
  })
  if (!appCheck.ok || !appCheck.payload?.data?.id) {
    throw Object.assign(new Error('X Platform API verification returned an unexpected response.'), { code: 'x/failed' })
  }
  return { ok: true, account: 'X Platform API', authType: 'app-bearer' }
}

export async function getMeViaApi({ token, apiBase, fetchImpl = fetch, signal } = {}) {
  const params = new URLSearchParams({
    'user.fields': 'name,username,description,public_metrics,verified,created_at',
  })
  const res = await xApiRequest(`/users/me?${params.toString()}`, { token, apiBase, fetchImpl, signal })
  const user = res.payload?.data
  if (!user || typeof user.id !== 'string') {
    throw Object.assign(new Error('X Platform API did not return the authenticated user profile.'), { code: 'x/failed' })
  }
  const handle = String(user.username ?? '').trim()
  const profileUrl = handle ? `https://x.com/${handle}` : 'https://x.com'
  return {
    data: {
      id: user.id,
      handle,
      name: String(user.name ?? ''),
      bio: String(user.description ?? ''),
      followers: formatCount(user.public_metrics?.followers_count),
      following: formatCount(user.public_metrics?.following_count),
      postsCount: formatCount(user.public_metrics?.tweet_count),
      verified: user.verified === true,
      url: profileUrl,
      recent_posts: [],
      citations: [profileUrl],
    },
    meta: { userId: user.id, handle },
  }
}

export async function searchPostsViaApi({
  token,
  query,
  handles,
  excludedHandles,
  fromDate,
  toDate,
  limit = DEFAULT_LIMIT,
  sort = 'latest',
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const cleanQuery = String(query ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (cleanQuery.length > MAX_QUERY_LENGTH) {
    throw new Error(`Query exceeds maximum length of ${MAX_QUERY_LENGTH} characters.`)
  }
  const cleanHandles = normalizeHandleList(handles, 'handles')
  const cleanExcluded = normalizeHandleList(excludedHandles, 'excluded_handles')
  if (cleanHandles.length > 0 && cleanExcluded.length > 0) {
    throw new Error('handles and excluded_handles cannot be used together.')
  }
  if (cleanQuery === '' && cleanHandles.length === 0) {
    throw new Error('Provide a search query or at least one X handle.')
  }
  const dates = validateDateRange(fromDate, toDate)
  const safeLimit = clampLimit(limit, DEFAULT_LIMIT)
  const safeSort = sort === 'top' ? 'top' : 'latest'

  const exprParts = []
  if (cleanQuery !== '') exprParts.push(cleanQuery)
  if (cleanHandles.length === 1) exprParts.push(`from:${cleanHandles[0]}`)
  else if (cleanHandles.length > 1) exprParts.push(`(${cleanHandles.map(h => `from:${h}`).join(' OR ')})`)
  for (const h of cleanExcluded) exprParts.push(`-from:${h}`)

  const params = new URLSearchParams({
    query: exprParts.join(' '),
    max_results: String(Math.max(10, Math.min(30, safeLimit))),
    sort_order: safeSort === 'top' ? 'relevancy' : 'recency',
    'tweet.fields': 'created_at,public_metrics,author_id,conversation_id',
    expansions: 'author_id',
    'user.fields': 'name,username,verified',
  })
  if (dates.fromDate) params.set('start_time', `${dates.fromDate}T00:00:00Z`)
  if (dates.toDate) params.set('end_time', `${dates.toDate}T23:59:59Z`)

  const res = await xApiRequest(`/tweets/search/recent?${params.toString()}`, { token, apiBase, fetchImpl, signal })
  const usersMap = usersById(res.payload?.includes)
  const rawTweets = Array.isArray(res.payload?.data) ? res.payload.data.slice(0, safeLimit) : []
  const posts = rawTweets.map(tweet => mapTweet(tweet, usersMap))
  const citations = posts.map(p => p.url).filter(Boolean)
  const summary = posts.length > 0
    ? `Found ${posts.length} public X post${posts.length === 1 ? '' : 's'} via X Platform API.`
    : `No matching recent public X posts found for "${cleanQuery || cleanHandles.join(', ')}".`
  return {
    data: { summary, posts, citations },
    meta: { query: cleanQuery, handles: cleanHandles, limit: safeLimit, sort: safeSort },
  }
}

export async function getUserViaApi({
  token,
  handle,
  includeRecentPosts = true,
  limit = 5,
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const cleanHandle = normalizeHandle(handle)
  const safeLimit = clampLimit(limit, 5)
  const userParams = new URLSearchParams({
    'user.fields': 'name,username,description,public_metrics,verified,created_at',
  })
  const userRes = await xApiRequest(`/users/by/username/${encodeURIComponent(cleanHandle)}?${userParams.toString()}`, {
    token,
    apiBase,
    fetchImpl,
    signal,
  })
  const user = userRes.payload?.data
  if (!user || typeof user.id !== 'string') {
    const detail = extractApiErrorDetail(userRes.payload)
    return {
      data: {
        handle: cleanHandle,
        url: `https://x.com/${cleanHandle}`,
        summary: detail || `No public X profile found for @${cleanHandle}.`,
        recent_posts: [],
        citations: [],
      },
      meta: { handle: cleanHandle },
    }
  }

  let recentPosts = []
  if (includeRecentPosts) {
    const tweetParams = new URLSearchParams({
      max_results: String(Math.max(5, Math.min(30, safeLimit))),
      'tweet.fields': 'created_at,public_metrics',
    })
    const tweetsRes = await xApiRequest(`/users/${encodeURIComponent(user.id)}/tweets?${tweetParams.toString()}`, {
      token,
      apiBase,
      fetchImpl,
      signal,
      allowStatus: new Set([403]),
    })
    if (tweetsRes.ok && Array.isArray(tweetsRes.payload?.data)) {
      const usersMap = new Map([[user.id, user]])
      recentPosts = tweetsRes.payload.data.slice(0, safeLimit).map(t => mapTweet(t, usersMap, user.username))
    }
  }

  const profileUrl = `https://x.com/${user.username || cleanHandle}`
  const citations = [profileUrl, ...recentPosts.map(p => p.url).filter(Boolean)]
  return {
    data: {
      id: user.id,
      handle: user.username || cleanHandle,
      name: String(user.name ?? ''),
      bio: String(user.description ?? ''),
      followers: formatCount(user.public_metrics?.followers_count),
      following: formatCount(user.public_metrics?.following_count),
      verified: user.verified === true,
      url: profileUrl,
      summary: '',
      recent_posts: recentPosts,
      citations,
    },
    meta: { handle: cleanHandle },
  }
}

export async function getThreadViaApi({
  token,
  urlOrId,
  maxReplies = 15,
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const target = normalizeTweetIdInput(urlOrId, 'post')
  const safeMax = clampLimit(maxReplies, 15)
  const postParams = new URLSearchParams({
    'tweet.fields': 'created_at,public_metrics,author_id,conversation_id',
    expansions: 'author_id',
    'user.fields': 'name,username,verified',
  })
  const rootRes = await xApiRequest(`/tweets/${encodeURIComponent(target.id)}?${postParams.toString()}`, {
    token,
    apiBase,
    fetchImpl,
    signal,
  })
  const root = rootRes.payload?.data
  if (!root || typeof root.id !== 'string') {
    const detail = extractApiErrorDetail(rootRes.payload)
    return {
      data: {
        url: target.url,
        summary: detail || `Post ${target.id} was not found or is not public.`,
        posts: [],
        citations: [],
      },
      meta: target,
    }
  }

  const rootUsers = usersById(rootRes.payload?.includes)
  const rootMapped = mapTweet(root, rootUsers, target.handle ?? '')
  const posts = [rootMapped]
  const seenIds = new Set([root.id])
  let note = ''

  if (safeMax > 1) {
    const convId = String(root.conversation_id || root.id)
    const replyParams = new URLSearchParams({
      query: `conversation_id:${convId}`,
      max_results: String(Math.max(10, Math.min(30, safeMax))),
      'tweet.fields': 'created_at,public_metrics,author_id',
      expansions: 'author_id',
      'user.fields': 'name,username',
    })
    const repliesRes = await xApiRequest(`/tweets/search/recent?${replyParams.toString()}`, {
      token,
      apiBase,
      fetchImpl,
      signal,
      allowStatus: new Set([400, 403]),
    })
    if (repliesRes.ok && Array.isArray(repliesRes.payload?.data)) {
      const replyUsers = usersById(repliesRes.payload?.includes)
      const chronological = [...repliesRes.payload.data].reverse()
      for (const item of chronological) {
        if (!item?.id || seenIds.has(item.id)) continue
        seenIds.add(item.id)
        posts.push(mapTweet(item, replyUsers))
        if (posts.length >= safeMax) break
      }
    } else if (!repliesRes.ok) {
      note = 'Replies could not be fetched via recent search (the conversation may be older than 7 days).'
    }
  }

  const citations = posts.map(p => p.url).filter(Boolean)
  return {
    data: {
      author: rootMapped.author,
      handle: rootMapped.handle,
      url: rootMapped.url || target.url,
      summary: note,
      posts,
      citations,
    },
    meta: target,
  }
}

async function fetchUserTimeline({
  path,
  token,
  limit = DEFAULT_LIMIT,
  minResults = 5,
  emptyLabel,
  foundLabel,
  apiBase,
  fetchImpl = fetch,
  signal,
}) {
  const safeLimit = clampLimit(limit, DEFAULT_LIMIT)
  const params = new URLSearchParams({
    max_results: String(Math.max(minResults, Math.min(30, safeLimit))),
    'tweet.fields': 'created_at,public_metrics,author_id,conversation_id',
    expansions: 'author_id',
    'user.fields': 'name,username,verified',
  })
  const res = await xApiRequest(`${path}?${params.toString()}`, { token, apiBase, fetchImpl, signal })
  const usersMap = usersById(res.payload?.includes)
  const rawTweets = Array.isArray(res.payload?.data) ? res.payload.data.slice(0, safeLimit) : []
  const posts = rawTweets.map(tweet => mapTweet(tweet, usersMap))
  const citations = posts.map(p => p.url).filter(Boolean)
  const summary = posts.length > 0
    ? `${foundLabel} (${posts.length} post${posts.length === 1 ? '' : 's'}).`
    : emptyLabel
  return { data: { summary, posts, citations }, meta: { limit: safeLimit } }
}

export async function getHomeTimelineViaApi({ token, userId, limit = DEFAULT_LIMIT, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeId = normalizeUserId(userId)
  return fetchUserTimeline({
    path: `/users/${encodeURIComponent(safeId)}/timelines/reverse_chronological`,
    token,
    limit,
    minResults: 5,
    foundLabel: 'Home timeline',
    emptyLabel: 'No recent posts in your home timeline.',
    apiBase,
    fetchImpl,
    signal,
  })
}

export async function getMentionsViaApi({ token, userId, limit = DEFAULT_LIMIT, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeId = normalizeUserId(userId)
  return fetchUserTimeline({
    path: `/users/${encodeURIComponent(safeId)}/mentions`,
    token,
    limit,
    minResults: 5,
    foundLabel: 'Recent mentions',
    emptyLabel: 'No recent mentions found.',
    apiBase,
    fetchImpl,
    signal,
  })
}

export async function getBookmarksViaApi({ token, userId, limit = DEFAULT_LIMIT, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeId = normalizeUserId(userId)
  return fetchUserTimeline({
    path: `/users/${encodeURIComponent(safeId)}/bookmarks`,
    token,
    limit,
    minResults: 5,
    foundLabel: 'Bookmarked posts',
    emptyLabel: 'No bookmarks found.',
    apiBase,
    fetchImpl,
    signal,
  })
}

export async function getDmsViaApi({ token, limit = 15, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeLimit = clampLimit(limit, 15)
  const params = new URLSearchParams({
    max_results: String(Math.max(1, Math.min(30, safeLimit))),
    'dm_event.fields': 'id,text,sender_id,created_at,dm_conversation_id,event_type',
    expansions: 'sender_id',
    'user.fields': 'name,username',
  })
  const res = await xApiRequest(`/dm_events?${params.toString()}`, { token, apiBase, fetchImpl, signal })
  const usersMap = usersById(res.payload?.includes)
  const events = Array.isArray(res.payload?.data) ? res.payload.data.slice(0, safeLimit) : []
  const messages = events.map((ev) => {
    const sender = ev?.sender_id ? usersMap.get(ev.sender_id) : null
    return {
      id: String(ev?.id ?? ''),
      conversationId: String(ev?.dm_conversation_id ?? ''),
      senderHandle: String(sender?.username ?? '').replace(/^@+/, ''),
      senderName: String(sender?.name ?? ''),
      senderId: String(ev?.sender_id ?? ''),
      text: String(ev?.text ?? '').trim(),
      date: formatIsoDate(ev?.created_at),
    }
  })
  const summary = messages.length > 0
    ? `Fetched ${messages.length} direct message${messages.length === 1 ? '' : 's'}.`
    : 'No recent direct messages found.'
  return { data: { summary, messages }, meta: { limit: safeLimit } }
}

export async function postTweetViaApi({
  token,
  text,
  replyToId,
  quoteTweetId,
  handle = '',
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const cleanText = String(text ?? '').trim()
  if (cleanText === '') throw new Error('Post text cannot be empty.')
  if (cleanText.length > MAX_TWEET_TEXT_LENGTH) {
    throw new Error(`Post text exceeds maximum length of ${MAX_TWEET_TEXT_LENGTH} characters.`)
  }
  const body = { text: cleanText }
  if (replyToId !== undefined && String(replyToId).trim() !== '') {
    const replyTarget = normalizeTweetIdInput(replyToId, 'reply_to_id')
    body.reply = { in_reply_to_tweet_id: replyTarget.id }
  }
  if (quoteTweetId !== undefined && String(quoteTweetId).trim() !== '') {
    const quoteTarget = normalizeTweetIdInput(quoteTweetId, 'quote_tweet_id')
    body.quote_tweet_id = quoteTarget.id
  }
  const res = await xApiRequest('/tweets', { method: 'POST', token, jsonBody: body, apiBase, fetchImpl, signal })
  const id = String(res.payload?.data?.id ?? '').trim()
  if (!id) throw Object.assign(new Error('X Platform API did not return a created post ID.'), { code: 'x/failed' })
  const cleanHandle = String(handle ?? '').replace(/^@+/, '').trim()
  const url = cleanHandle ? `https://x.com/${cleanHandle}/status/${id}` : `https://x.com/i/web/status/${id}`
  return {
    data: { id, text: String(res.payload?.data?.text ?? cleanText), url },
    meta: { id },
  }
}

export async function deleteTweetViaApi({ token, urlOrId, apiBase, fetchImpl = fetch, signal } = {}) {
  const target = normalizeTweetIdInput(urlOrId, 'post')
  const res = await xApiRequest(`/tweets/${encodeURIComponent(target.id)}`, {
    method: 'DELETE',
    token,
    apiBase,
    fetchImpl,
    signal,
  })
  return {
    data: { id: target.id, deleted: res.payload?.data?.deleted !== false },
    meta: target,
  }
}

export async function likePostViaApi({ token, userId, urlOrId, unlike = false, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeId = normalizeUserId(userId)
  const target = normalizeTweetIdInput(urlOrId, 'post')
  if (unlike) {
    const res = await xApiRequest(`/users/${encodeURIComponent(safeId)}/likes/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
      token,
      apiBase,
      fetchImpl,
      signal,
    })
    return { data: { id: target.id, url: target.url, liked: res.payload?.data?.liked === true }, meta: target }
  }
  const res = await xApiRequest(`/users/${encodeURIComponent(safeId)}/likes`, {
    method: 'POST',
    token,
    jsonBody: { tweet_id: target.id },
    apiBase,
    fetchImpl,
    signal,
  })
  return { data: { id: target.id, url: target.url, liked: res.payload?.data?.liked !== false }, meta: target }
}

export async function repostViaApi({ token, userId, urlOrId, undo = false, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeId = normalizeUserId(userId)
  const target = normalizeTweetIdInput(urlOrId, 'post')
  if (undo) {
    const res = await xApiRequest(`/users/${encodeURIComponent(safeId)}/retweets/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
      token,
      apiBase,
      fetchImpl,
      signal,
    })
    return { data: { id: target.id, url: target.url, reposted: res.payload?.data?.retweeted === true }, meta: target }
  }
  const res = await xApiRequest(`/users/${encodeURIComponent(safeId)}/retweets`, {
    method: 'POST',
    token,
    jsonBody: { tweet_id: target.id },
    apiBase,
    fetchImpl,
    signal,
  })
  return { data: { id: target.id, url: target.url, reposted: res.payload?.data?.retweeted !== false }, meta: target }
}

export async function bookmarkPostViaApi({ token, userId, urlOrId, remove = false, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeId = normalizeUserId(userId)
  const target = normalizeTweetIdInput(urlOrId, 'post')
  if (remove) {
    const res = await xApiRequest(`/users/${encodeURIComponent(safeId)}/bookmarks/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
      token,
      apiBase,
      fetchImpl,
      signal,
    })
    return { data: { id: target.id, url: target.url, bookmarked: res.payload?.data?.bookmarked === true }, meta: target }
  }
  const res = await xApiRequest(`/users/${encodeURIComponent(safeId)}/bookmarks`, {
    method: 'POST',
    token,
    jsonBody: { tweet_id: target.id },
    apiBase,
    fetchImpl,
    signal,
  })
  return { data: { id: target.id, url: target.url, bookmarked: res.payload?.data?.bookmarked !== false }, meta: target }
}

export async function sendDmViaApi({ token, recipient, text, apiBase, fetchImpl = fetch, signal } = {}) {
  const rawRecipient = String(recipient ?? '').trim()
  if (rawRecipient === '') throw new Error('Specify a recipient X handle or numeric user ID.')
  const cleanText = String(text ?? '').trim()
  if (cleanText === '') throw new Error('Direct message text cannot be empty.')
  if (cleanText.length > MAX_DM_TEXT_LENGTH) {
    throw new Error(`Direct message exceeds maximum length of ${MAX_DM_TEXT_LENGTH} characters.`)
  }
  let participantId = rawRecipient
  let recipientLabel = rawRecipient
  if (!NUMERIC_ID_RE.test(rawRecipient)) {
    const handle = normalizeHandle(rawRecipient)
    const userRes = await xApiRequest(`/users/by/username/${encodeURIComponent(handle)}?user.fields=username`, {
      token,
      apiBase,
      fetchImpl,
      signal,
    })
    const resolvedId = userRes.payload?.data?.id
    if (typeof resolvedId !== 'string' || !NUMERIC_ID_RE.test(resolvedId)) {
      throw new Error(`Could not find X user @${handle}.`)
    }
    participantId = resolvedId
    recipientLabel = `@${userRes.payload.data.username || handle}`
  }
  const res = await xApiRequest(`/dm_conversations/with/${encodeURIComponent(participantId)}/messages`, {
    method: 'POST',
    token,
    jsonBody: { text: cleanText },
    apiBase,
    fetchImpl,
    signal,
  })
  const dmEventId = String(res.payload?.data?.dm_event_id ?? '').trim()
  const dmConversationId = String(res.payload?.data?.dm_conversation_id ?? '').trim()
  if (!dmEventId) {
    throw Object.assign(new Error('X Platform API did not return a direct message ID.'), { code: 'x/failed' })
  }
  return {
    data: { dmEventId, dmConversationId, recipient: recipientLabel, text: cleanText },
    meta: { participantId, recipient: recipientLabel },
  }
}
