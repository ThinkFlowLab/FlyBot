// Local loopback HTTP relay for the xAI subscription provider (`xai-plan`).
// DSH connects to `http://127.0.0.1:<port>/v1` with a per-launch random bearer
// secret; real xAI OAuth tokens never leave the host process.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const DEFAULT_XAI_API_BASE = 'https://api.x.ai/v1'
const MAX_BODY_BYTES = 32 * 1024 * 1024
const ALLOWED_ROUTES = new Set(['GET /v1/models', 'POST /v1/responses', 'POST /v1/chat/completions'])
const FORWARDED_ID_HEADERS = ['x-session-id', 'x-session-affinity', 'x-client-request-id']
const FORWARDED_MEDIA_HEADERS = ['accept', 'content-type']
const VALID_ID_HEADER = /^[\x21-\x7E]{1,256}$/
const VALID_MEDIA_HEADER = /^[\x20-\x7E]{1,256}$/
const VALID_RETRY_AFTER = /^[\x20-\x7E]{1,64}$/

export function isPinnedXaiUrl(raw, allowedOrigin = 'https://api.x.ai') {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('\\')) return false
  let parsed
  try { parsed = new URL(trimmed) } catch { return false }
  if (parsed.username !== '' || parsed.password !== '') return false
  if (allowedOrigin) {
    let expected
    try { expected = new URL(allowedOrigin) } catch { return false }
    if (parsed.origin !== expected.origin) return false
  } else if (parsed.protocol !== 'https:') {
    return false
  }
  return true
}

function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function jsonError(res, status, code, message, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return
  const payload = JSON.stringify({ error: { code, message } })
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function readBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    const fail = (err) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > limitBytes) {
        req.pause()
        fail(Object.assign(new Error('Request body exceeds limit.'), { status: 413, code: 'xai_plan_payload_too_large' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', fail)
    req.on('aborted', () => fail(Object.assign(new Error('Client aborted.'), { status: 499, code: 'xai_plan_aborted' })))
  })
}

export function createXaiPlanRelay({
  getAccessToken,
  onSuccess,
  upstreamBase = DEFAULT_XAI_API_BASE,
  allowedOrigin = 'https://api.x.ai',
  fetchFn = fetch,
  userAgent = 'ds-bot-xai-plan/1.0',
  maxBodyBytes = MAX_BODY_BYTES,
} = {}) {
  if (typeof getAccessToken !== 'function') throw new Error('getAccessToken is required')
  const normalizedBase = String(upstreamBase ?? DEFAULT_XAI_API_BASE).trim().replace(/\/+$/, '')
  if (!isPinnedXaiUrl(normalizedBase, allowedOrigin)) {
    throw new Error('xAI upstream URL must stay on the pinned origin.')
  }
  const secret = randomBytes(32).toString('hex')
  const expectedAuth = `Bearer ${secret}`
  const expectedPrefix = normalizedBase
  const inFlight = new Set()
  let expectedHost = ''
  let listening = null
  let closed = false

  const server = createServer(async (req, res) => {
    const hostHeader = String(req.headers.host ?? '').trim()
    if (!expectedHost || !constantEqual(hostHeader, expectedHost)) {
      return jsonError(res, 403, 'xai_plan_invalid_host', 'Invalid Host header.', { connection: 'close' })
    }
    const authHeader = String(req.headers.authorization ?? '')
    if (!constantEqual(authHeader, expectedAuth)) {
      return jsonError(res, 401, 'xai_plan_unauthorized', 'Invalid local relay credential.', { connection: 'close' })
    }

    const method = String(req.method ?? 'GET').toUpperCase()
    let pathname
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      return jsonError(res, 400, 'xai_plan_bad_request', 'Invalid request URL.', { connection: 'close' })
    }
    const routeKey = `${method} ${pathname}`
    if (!ALLOWED_ROUTES.has(routeKey)) {
      return jsonError(res, 404, 'xai_plan_not_found', 'Unsupported xAI relay endpoint.')
    }

    let bodyBytes
    if (method === 'POST') {
      try {
        bodyBytes = await readBody(req, maxBodyBytes)
      } catch (error) {
        if (error?.status === 499) return
        const status = error?.status ?? 400
        return jsonError(
          res,
          status,
          error?.code ?? 'xai_plan_bad_request',
          error?.message ?? 'Invalid request body.',
          status === 413 ? { connection: 'close' } : {},
        )
      }
    }

    const controller = new AbortController()
    inFlight.add(controller)
    const onClose = () => { if (!res.writableFinished) controller.abort() }
    res.once('close', onClose)

    const upstreamPath = pathname.replace(/^\/v1/, '')
    const upstreamUrl = `${expectedPrefix}${upstreamPath}`

    const forwardHeaders = (token) => {
      const headers = {
        authorization: `Bearer ${token}`,
        'user-agent': userAgent,
      }
      for (const name of FORWARDED_MEDIA_HEADERS) {
        const raw = req.headers[name]
        const value = typeof raw === 'string' ? raw.trim() : ''
        if (value !== '' && VALID_MEDIA_HEADER.test(value)) headers[name] = value
      }
      for (const name of FORWARDED_ID_HEADERS) {
        const raw = req.headers[name]
        const value = typeof raw === 'string' ? raw.trim() : ''
        if (value !== '' && VALID_ID_HEADER.test(value)) headers[name] = value
      }
      if (method === 'POST' && !headers['content-type']) {
        headers['content-type'] = 'application/json'
      }
      return headers
    }

    const sendUpstream = async (token) => fetchFn(upstreamUrl, {
      method,
      headers: forwardHeaders(token),
      ...(method === 'POST' ? { body: bodyBytes } : {}),
      redirect: 'manual',
      signal: controller.signal,
    })

    try {
      let token
      try {
        token = await getAccessToken({ forceRefresh: false, signal: controller.signal })
      } catch (error) {
        const state = error?.state ?? 'temporarily-unavailable'
        const status = state === 'temporarily-unavailable' ? 503 : 401
        return jsonError(res, status, `xai_plan_${state.replace(/-/g, '_')}`, error?.message ?? 'xAI plan sign-in required.')
      }

      let upstream = await sendUpstream(token)
      if (upstream.status === 401) {
        await upstream.body?.cancel?.().catch(() => {})
        let refreshed
        try {
          refreshed = await getAccessToken({ forceRefresh: true, failedToken: token, signal: controller.signal })
        } catch (error) {
          const state = error?.state ?? 'temporarily-unavailable'
          const status = state === 'temporarily-unavailable' ? 503 : 401
          return jsonError(res, status, `xai_plan_${state.replace(/-/g, '_')}`, error?.message ?? 'xAI plan session expired. Sign in again.')
        }
        if (refreshed) {
          upstream = await sendUpstream(refreshed)
        }
      }

      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel?.().catch(() => {})
        return jsonError(res, 502, 'xai_plan_redirect_refused', 'Upstream xAI redirect refused.')
      }

      if (upstream.ok) {
        try { onSuccess?.() } catch {}
      }

      const outHeaders = { 'cache-control': 'no-store' }
      const contentType = upstream.headers?.get?.('content-type')
      if (contentType) outHeaders['content-type'] = contentType
      const retryAfter = upstream.headers?.get?.('retry-after')
      if (retryAfter && VALID_RETRY_AFTER.test(retryAfter.trim())) outHeaders['retry-after'] = retryAfter.trim()
      res.writeHead(upstream.status, outHeaders)
      res.flushHeaders?.()

      if (upstream.body) {
        const nodeStream = typeof upstream.body.getReader === 'function'
          ? Readable.fromWeb(upstream.body)
          : upstream.body
        await pipeline(nodeStream, res).catch(() => {})
      } else {
        const text = await upstream.text?.().catch(() => '')
        res.end(text ?? '')
      }
    } catch {
      if (controller.signal.aborted) return
      jsonError(res, 502, 'xai_plan_upstream_error', 'Could not reach xAI upstream service.')
    } finally {
      res.off('close', onClose)
      inFlight.delete(controller)
    }
  })

  async function listen() {
    if (closed) throw new Error('xAI plan relay is closed.')
    if (listening) return listening
    listening = new Promise((resolve, reject) => {
      const onError = (error) => {
        listening = null
        reject(error)
      }
      server.once('error', onError)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError)
        const addr = server.address()
        expectedHost = `127.0.0.1:${addr.port}`
        resolve({ baseURL: `http://${expectedHost}/v1`, secret, port: addr.port })
      })
    })
    return listening
  }

  async function close() {
    if (closed) return
    closed = true
    for (const ctrl of inFlight) ctrl.abort()
    inFlight.clear()
    try { server.closeAllConnections?.() } catch {}
    await new Promise(resolve => server.close(() => resolve()))
  }

  return { listen, close, secret }
}
