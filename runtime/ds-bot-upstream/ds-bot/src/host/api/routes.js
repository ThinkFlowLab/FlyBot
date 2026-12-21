// External API /v1/* service handlers and HTTP + SSE route dispatcher.
// Exported `service` methods are shared verbatim by REST routes, MCP (/mcp), and OpenAI compat.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openTasksOf } from '../tasks.js'
import { API_ACTOR } from '../roster.js'
import { AvatarValidationError, mimeOf } from '../avatar.js'
import { cleanText } from '../diagnostics.js'
import { createSseEnder, createSseLeaseManager, destroyResponseAndSocket } from './sse-leases.js'

const PKG = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))

export const JSON_BODY_LIMIT = 2 * 1024 * 1024 // 2 MiB
export const UPLOAD_BODY_LIMIT = 32 * 1024 * 1024 // 32 MiB
// Base64 expands raw bytes by 4/3; allow enough JSON headroom for 32 MiB of
// decoded attachments plus message metadata while still bounding raw requests.
export const MULTIMODAL_JSON_BODY_LIMIT = Math.ceil((UPLOAD_BODY_LIMIT * 4) / 3) + JSON_BODY_LIMIT
// Aggregate in-flight request body memory cap across all concurrent connections
// so many parallel multimodal requests cannot amplify heap usage unboundedly.
export const INFLIGHT_BODY_BYTES_LIMIT = 128 * 1024 * 1024 // 128 MiB
let inFlightBodyBytes = 0
// Introspection for budget accounting verification: the aggregate bytes of
// request bodies and inline attachments currently in flight. It must return
// to its baseline after every request settles — success or failure alike.
export const inFlightBodyBytesNow = () => inFlightBodyBytes
const UPLOAD_TTL_MS = 30 * 60_000
const UPLOADS_PER_TOKEN = 20
const UPLOAD_BYTES_PER_TOKEN = 128 * 1024 * 1024
const GLOBAL_STREAM_BUFFER = 500
const SSE_KEEPALIVE_MS = 20_000
// A stalled slow consumer must never grow the kernel/app write buffer without
// bound: past 2 MiB of unsent bytes the SSE stream is torn down instead.
const SSE_BACKPRESSURE_LIMIT = 2 * 1024 * 1024
// During Last-Event-ID replay, pause for 'drain' once the response requests
// backpressure or buffers this many bytes so healthy >2 MiB replays make
// progress instead of tripping SSE_BACKPRESSURE_LIMIT in one synchronous tick.
const SSE_REPLAY_PAUSE_BYTES = 256 * 1024
const SSE_REPLAY_DRAIN_TIMEOUT_MS = 15_000
// After a teardown end(), a stalled/half-open socket gets SSE_DESTROY_GRACE_MS
// (sse-leases.js) to flush and close before the response is destroyed —
// guaranteeing revoked streams actually disconnect instead of lingering
// half-open forever.
const BOT_FIELDS = new Set(['name', 'role', 'instructions', 'color', 'avatar', 'model', 'effort'])
const GROUP_FIELDS = new Set(['name', 'notice', 'mode', 'members', 'add', 'remove', 'avatar'])

function safeFields(body, allowed) {
  for (const field of Object.keys(body)) {
    if (!allowed.has(field)) throw httpError(400, 'api/invalid-field', `Field "${field}" cannot be changed through the API`)
  }
  return { ...body }
}

export const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
export const MAX_ATTACHMENTS_PER_MESSAGE = UPLOADS_PER_TOKEN

const DEFAULT_EXT_FOR_MIME = new Map([
  ['image/png', 'image.png'],
  ['image/jpeg', 'image.jpg'],
  ['image/webp', 'image.webp'],
  ['image/gif', 'image.gif'],
])

function cleanAttachmentName(raw, fallback = 'attachment.bin') {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .replace(/[/\\]/g, '_')
    .slice(0, 120)
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

function attachmentFingerprint(name, bytes) {
  return createHash('sha256')
    .update(`${Buffer.byteLength(name)}:${name}\0`)
    .update(bytes)
    .digest('hex')
    .slice(0, 32)
}

// Strict base64 / data-URL decoder shared by /v1/uploads JSON, inline message
// attachments, MCP tools, and the OpenAI compatibility layer. Never fetches
// remote URLs (SSRF guard) and checks decoded length before allocating buffers.
export function decodeBase64Payload(raw, { requireDataUrl = false, maxBytes = UPLOAD_BODY_LIMIT } = {}) {
  if (typeof raw !== 'string') {
    throw httpError(400, 'api/invalid-attachment', 'Attachment data must be a base64 string or data URL')
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw httpError(400, 'api/invalid-attachment', 'Attachment data cannot be empty')
  }
  let payload = trimmed
  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(',')
    if (comma === -1) {
      throw httpError(400, 'api/invalid-attachment', 'Data URL must include a comma before its base64 payload')
    }
    const header = trimmed.slice('data:'.length, comma)
    const params = header.split(';').slice(1).map(part => part.trim().toLowerCase())
    if (!params.includes('base64')) {
      throw httpError(400, 'api/invalid-attachment', 'Data URL must be base64 encoded')
    }
    payload = trimmed.slice(comma + 1)
  } else if (requireDataUrl) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      throw httpError(400, 'api/invalid-attachment', 'Remote image URLs are not fetched by the API; pass a base64 data URL instead')
    }
    throw httpError(400, 'api/invalid-attachment', 'Image URL must be a base64 data URL (data:image/...;base64,...)')
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw httpError(400, 'api/invalid-attachment', 'Remote URLs are not fetched by the API; upload via POST /v1/uploads or pass base64 data')
  }

  const clean = payload.replace(/\s+/g, '')
  if (clean === '' || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw httpError(400, 'api/invalid-attachment', 'Attachment data is not valid base64')
  }
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const decodedBytes = (clean.length / 4) * 3 - pad
  if (decodedBytes <= 0) {
    throw httpError(400, 'api/invalid-attachment', 'Attachment data cannot be empty')
  }
  if (decodedBytes > maxBytes) {
    throw httpError(413, 'api/payload-too-large', `Attachment exceeds limit of ${maxBytes} bytes`)
  }
  return Buffer.from(clean, 'base64')
}

function validateCursor(cursor) {
  if (cursor === undefined) return cursor
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)
    || !Number.isSafeInteger(cursor.part) || cursor.part < 0
    || Object.keys(cursor).some(key => !['part', 'beforeSeq'].includes(key))
    || (cursor.beforeSeq !== undefined && (!Number.isSafeInteger(cursor.beforeSeq) || cursor.beforeSeq < 0))) {
    throw httpError(400, 'api/invalid', 'cursor must contain a non-negative integer part and optional beforeSeq')
  }
  return cursor
}

function parseCursor(raw) {
  if (raw === null) return undefined
  try { return validateCursor(JSON.parse(raw)) } catch {
    throw httpError(400, 'api/invalid', 'Invalid cursor')
  }
}

function decodePath(value) {
  try { return decodeURIComponent(value) } catch {
    throw httpError(400, 'api/invalid', 'Invalid path escape')
  }
}

const monthKey = (ms = Date.now()) => {
  const date = new Date(ms)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

export function httpError(status, code, message, details = {}) {
  return Object.assign(new Error(message), { status, code, details })
}

// External-facing error-message sanitization, shared by the REST gateway, the
// MCP surface, and the Run coordinator. Domain error codes stay actable, but
// their messages must never leak host internals: internal I/O failures whose
// text is written for the local operator (corrupt-session guidance names
// absolute session-log paths and repair shell commands; read-only diagnostics
// name the host data path, hostname, and lock-holder PID) map to fixed public
// messages, and every other message is scrubbed of absolute host filesystem
// paths, file URIs, and credential-shaped strings by the diagnostics cleaner —
// the exact same treatment the host's own error log applies before anything is
// shown.
const FIXED_PUBLIC_MESSAGES = new Map([
  ['session/log_unreadable', 'Internal server error'],
  ['bot/read-only', 'Host is read-only'],
])

export function sanitizeErrorMessage(code, message) {
  const fixed = FIXED_PUBLIC_MESSAGES.get(code)
  if (fixed !== undefined) return fixed
  const text = typeof message === 'string' && message !== '' ? message : 'Internal server error'
  return cleanText(text)
}

// A stored Run error object with its message scrubbed for external readers.
// Fields like `status` or `requestId` pass through untouched; an error that
// never carried a string message does not gain one.
export function sanitizeRunError(error) {
  if (error === null || typeof error !== 'object') return error ?? null
  if (typeof error.message !== 'string' || error.message === '') return { ...error }
  return { ...error, message: sanitizeErrorMessage(error.code, error.message) }
}

// RFC 6266 Content-Disposition for file downloads, safe for ANY filename.
// node:http rejects header values containing code points above U+00FF or control
// characters (ERR_INVALID_CHAR), so a non-ASCII name must never reach writeHead:
// the ASCII `filename="..."` fallback replaces every non-printable-ASCII byte,
// while the RFC 5987 `filename*=UTF-8''...` parameter carries the exact name
// percent-encoded. Control characters are replaced with '_' first so header
// injection is impossible, and lone UTF-16 surrogates are repaired with
// toWellFormed() so encodeURIComponent can never throw URIError.
export function contentDispositionAttachment(name) {
  const cleaned = String(name ?? 'file')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '_')
    .toWellFormed()
  const fallback = cleaned.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const safeFallback = fallback.trim() === '' ? 'file' : fallback
  const encoded = encodeURIComponent(cleaned)
    .replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${safeFallback}"; filename*=UTF-8''${encoded}`
}

// A mime value travels into the content-type header verbatim, so the same
// header-validation rule applies: anything that is not printable ASCII (or not
// a string at all) falls back to a safe binary type instead of crashing the
// response with ERR_INVALID_CHAR.
function safeMimeType(mime) {
  if (typeof mime !== 'string' || mime.trim() === '' || /[^\x20-\x7e]/.test(mime)) {
    return 'application/octet-stream'
  }
  return mime
}

// Shared no-op 'error' absorber: keeps late EPIPE/ECONNRESET events on torn-down
// SSE responses from surfacing as unhandled 'error' events that crash the host.
function noopErrorListener() {}

async function avatarMutation(change) {
  try {
    return await change()
  } catch (error) {
    if (error instanceof AvatarValidationError) throw httpError(400, 'api/invalid-avatar', error.message)
    throw error
  }
}

export function assertPrincipalCurrent(principal) {
  if (!principal) return
  const tokenErr = principal.currentError?.()
  if (tokenErr) throw httpError(tokenErr.status, tokenErr.code, tokenErr.message)
  if (principal.isCurrent?.() === false) {
    throw httpError(403, 'api/token-changed', 'Token authorization changed')
  }
}

export function createRequestAbortSignal(req, res) {
  const controller = new AbortController()
  const abort = () => {
    if (!controller.signal.aborted) controller.abort()
  }
  const socket = res?.socket ?? res?.connection ?? req?.socket ?? req?.connection ?? null
  if (res?.destroyed || socket?.destroyed === true || req?.aborted === true
    || (req?.destroyed === true && req?.readableEnded !== true && req?.complete !== true)) {
    abort()
    return { signal: controller.signal, cleanup: () => {} }
  }
  const onResClose = () => {
    if (!res?.writableEnded) abort()
  }
  res?.on?.('close', onResClose)
  req?.on?.('aborted', abort)
  // The shared connection socket is the one disconnect signal that exists for
  // every response shape — including pipelined responses that never emit their
  // own close on some Node versions — so dispatch aborts on real disconnects
  // regardless of when (or whether) the response itself reports one.
  socket?.on?.('close', abort)
  return {
    signal: controller.signal,
    cleanup: () => {
      res?.removeListener?.('close', onResClose)
      req?.removeListener?.('aborted', abort)
      socket?.removeListener?.('close', abort)
    },
  }
}

export function createSsePacer(res, { isDead, onCleanup, isCurrent, onUnauthorized, onDestroy, req } = {}) {
  const queue = []
  let replaying = false
  let collectingReplay = false
  let liveQueuedBytes = 0
  let waitingDrain = false
  let drainListener = null
  let drainTimer = null

  const clearDrainWait = () => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer)
      drainTimer = null
    }
    if (drainListener !== null) {
      res.removeListener?.('drain', drainListener)
      drainListener = null
    }
    waitingDrain = false
  }

  const reset = () => {
    clearDrainWait()
    queue.length = 0
    liveQueuedBytes = 0
    replaying = false
    collectingReplay = false
  }

  const destroySlow = () => {
    reset()
    onCleanup()
    // A wedged connection is torn down completely — response AND socket — so
    // even a pipelined response that was never attached cannot be flushed
    // behind its predecessor once that predecessor finishes.
    destroyResponseAndSocket(res, req)
    // The socket is destroyed NOW, not after a grace window: any resource
    // accounting tied to the connection (the SSE lease) ends here even when
    // no 'close' event ever follows the destroy.
    try { onDestroy?.() } catch { /* accounting must never throw into teardown */ }
  }

  const writeRaw = (chunk) => {
    if (isDead()) { onCleanup(); return false }
    try {
      res.write(chunk)
    } catch {
      onCleanup()
      return false
    }
    if ((res.writableLength ?? 0) > SSE_BACKPRESSURE_LIMIT) {
      destroySlow()
      return false
    }
    return true
  }

  const pump = () => {
    if (waitingDrain) return
    while (queue.length > 0) {
      if (isDead()) { reset(); onCleanup(); return }
      if (isCurrent?.() === false) { reset(); onUnauthorized(); return }
      const item = queue.shift()
      if (item.live) liveQueuedBytes = Math.max(0, liveQueuedBytes - item.bytes)
      if (item.canSend && !item.canSend()) continue
      let ok = true
      try {
        ok = res.write(item.chunk) !== false
      } catch {
        reset()
        onCleanup()
        return
      }
      if (item.afterWrite) {
        item.afterWrite()
        if (isDead()) { reset(); return }
      }
      const needsDrain = !ok || (res.writableLength ?? 0) >= SSE_REPLAY_PAUSE_BYTES
      if (needsDrain) {
        if (typeof res.once === 'function') {
          waitingDrain = true
          const onDrain = () => {
            clearDrainWait()
            pump()
          }
          drainListener = onDrain
          drainTimer = setTimeout(() => {
            destroySlow()
          }, SSE_REPLAY_DRAIN_TIMEOUT_MS)
          drainTimer.unref?.()
          res.once('drain', onDrain)
          return
        }
        if ((res.writableLength ?? 0) > SSE_BACKPRESSURE_LIMIT) {
          destroySlow()
          return
        }
      }
    }
    replaying = false
  }

  const enqueue = (chunk, { afterWrite, canSend } = {}) => {
    if (isDead()) { onCleanup(); return false }
    if (isCurrent?.() === false) { onUnauthorized(); return false }
    if (canSend && !canSend()) return false
    if (replaying) {
      const bytes = Buffer.byteLength(chunk)
      const live = !collectingReplay
      if (live) {
        liveQueuedBytes += bytes
        if (liveQueuedBytes > SSE_BACKPRESSURE_LIMIT) {
          destroySlow()
          return false
        }
      }
      queue.push({ chunk, bytes, live, afterWrite, canSend })
      if (!collectingReplay && !waitingDrain) pump()
      return true
    }
    const ok = writeRaw(chunk)
    if (ok && afterWrite) afterWrite()
    return ok
  }

  return {
    beginReplay: () => {
      if (isDead()) return
      replaying = true
      collectingReplay = true
    },
    endReplay: () => {
      collectingReplay = false
      if (!replaying) return
      pump()
    },
    enqueue,
    writeRaw,
    isReplaying: () => replaying,
    reset,
  }
}

export function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

export function sendError(res, error, extraHeaders = {}) {
  const status = Number.isInteger(error?.status) ? error.status
    : error?.code === 'bot/not-found' || error?.code === 'room/not-found' || error?.code === 'memory/no-match' ? 404
    : error?.code === 'bot/read-only' ? 503
    : error?.code === 'bot/invalid' ? 400
    : error?.code === 'bot/forbidden' || error?.code === 'bot/refused' || error?.code === 'memory/refused' ? 403
    : error?.code === 'bot/stale' ? 409
    : 500
  // Only intentional domain errors may name themselves on the wire. An
  // unexpected internal failure (a Node runtime error like ERR_INVALID_CHAR,
  // ENOENT, EACCES, ...) carries no explicit HTTP status and no 'domain/code'
  // shape, so it must surface as a generic 'api/internal-error' rather than
  // leaking host internals to API clients. Domain errors keep their code even
  // when they derive or carry a non-500 status; every 500 uses the generic
  // message because a domain-shaped code can still wrap a lower-layer OS failure.
  const code = typeof error?.code === 'string' && (Number.isInteger(error?.status) || error.code.includes('/'))
    ? error.code
    : 'api/internal-error'
  const internal = status === 500
  const message = internal ? 'Internal server error' : sanitizeErrorMessage(code, error?.message)
  const details = !internal && error?.details && typeof error.details === 'object' ? error.details : {}
  const headers = { ...extraHeaders }
  if (status === 429 && Number.isFinite(details.retryAfterMs)) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(details.retryAfterMs / 1_000)))
  }
  sendJson(res, status, { error: { code, message, details } }, headers)
}

export async function readBodyBuffer(req, maxBytes, { budgetLimit = INFLIGHT_BODY_BYTES_LIMIT } = {}) {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw httpError(413, 'api/payload-too-large', `Request body exceeds limit of ${maxBytes} bytes`)
  }
  const reserve = Number.isFinite(declared) && declared > 0 ? Math.floor(declared) : 0
  if (reserve > 0 && inFlightBodyBytes + reserve > budgetLimit) {
    throw httpError(429, 'api/payload-budget-exceeded', 'Too many large request bodies in flight; retry shortly', { retryAfterMs: 1_000 })
  }
  let accounted = reserve
  inFlightBodyBytes += reserve
  const chunks = []
  let total = 0
  try {
    for await (const chunk of req) {
      total += chunk.length
      if (total > maxBytes) {
        throw httpError(413, 'api/payload-too-large', `Request body exceeds limit of ${maxBytes} bytes`)
      }
      const extra = Math.max(0, total - accounted)
      if (extra > 0) {
        if (inFlightBodyBytes + extra > budgetLimit) {
          throw httpError(429, 'api/payload-budget-exceeded', 'Too many large request bodies in flight; retry shortly', { retryAfterMs: 1_000 })
        }
        inFlightBodyBytes += extra
        accounted += extra
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } finally {
    inFlightBodyBytes = Math.max(0, inFlightBodyBytes - accounted)
  }
}

export async function readJsonBody(req, maxBytes = JSON_BODY_LIMIT) {
  const buf = await readBodyBuffer(req, maxBytes)
  if (buf.length === 0) return {}
  try {
    const parsed = JSON.parse(buf.toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw httpError(400, 'api/invalid-json', 'Request body must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error?.status) throw error
    throw httpError(400, 'api/invalid-json', 'Malformed JSON request body')
  }
}

// Stable deterministic id for a memory entry so PATCH/DELETE /memory/:entryId works cleanly.
function memoryEntryId(scope, topic, text) {
  return `mem_${createHash('sha256').update(`${scope}\0${topic ?? ''}\0${text}`).digest('hex').slice(0, 16)}`
}

function normalizeMemoryEntries(view, wantedScope) {
  const list = Array.isArray(view?.entries) ? view.entries : []
  return list
    .filter(entry => !wantedScope || entry.scope === wantedScope)
    .map(entry => ({
      id: memoryEntryId(entry.scope, entry.topic ?? null, entry.text),
      scope: entry.scope,
      topic: entry.topic ?? null,
      text: entry.text,
      pinned: entry.pinned === true,
      ...(entry.added ? { added: entry.added } : {}),
    }))
}

export function createApiRoutes(rt, { auth, runs, sseClients, sseLeases } = {}) {
  sseLeases ??= createSseLeaseManager()
  const { state } = rt
  const uploadsDir = join(rt.home, 'api-uploads')
  const uploads = new Map() // uploadId -> { id, path, name, mime, size, tokenId, createdAt }
  const pendingUploads = new Map() // uploadId -> { tokenId, size }
  // In-flight upload write + cleanup promises, so dispose() can wait for every
  // staged temp file to be fully written (or fully removed on failure) before
  // shutdown returns — never leaving orphan files mid-write on disk.
  const activeUploadOps = new Set()
  let uploadsDirReady = null
  let disposed = false
  const dedupeEvents = new Map()
  const globalBuffer = [] // { id, event, data, targetKind, targetId }
  let globalSeq = 0
  const globalSubscribers = new Set()

  const writes = () => rt.readOnly?.() === undefined

  let startupLoadSettled = typeof rt.load !== 'function'
  let orphanSweepDone = false
  let orphanSweepInFlight = null

  // Sweep orphaned staged upload files left in <rt.home>/api-uploads/ by prior
  // runs or crashes. Gated on rt.load() + writes() so a read-only window never
  // removes a live writer's uploads, and awaited by ensureUploadsDir() so a
  // concurrent POST /v1/uploads can never race with the sweep.
  function sweepOrphanUploads() {
    if (orphanSweepDone || disposed || !writes()) return Promise.resolve()
    if (orphanSweepInFlight !== null) return orphanSweepInFlight
    const op = (async () => {
      try {
        if (disposed || !writes()) return
        let dirStat
        try {
          dirStat = await lstat(uploadsDir)
        } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') orphanSweepDone = true
          return
        }
        if (!dirStat.isDirectory()) {
          orphanSweepDone = true
          return
        }
        let entries
        try {
          entries = await readdir(uploadsDir)
        } catch (error) {
          if (error?.code === 'ENOENT') orphanSweepDone = true
          return
        }
        if (disposed || !writes()) return
        for (const name of entries) {
          if (disposed || !writes()) return
          if (uploads.has(name) || pendingUploads.has(name)) continue
          const entryPath = join(uploadsDir, name)
          try {
            const entryStat = await lstat(entryPath)
            if (!entryStat.isFile()) continue
            if (disposed || !writes()) return
            if (uploads.has(name) || pendingUploads.has(name)) continue
            await rm(entryPath, { force: true })
          } catch {
            // Best-effort: skip unreadable, locked, or vanished entries.
          }
        }
        orphanSweepDone = true
      } catch {
        // Best-effort: startup cleanup must never emit unhandled rejections.
      }
    })()
    orphanSweepInFlight = op
    activeUploadOps.add(op)
    const untrack = () => {
      activeUploadOps.delete(op)
      if (orphanSweepInFlight === op) orphanSweepInFlight = null
    }
    op.then(untrack, untrack)
    return op
  }

  const ensureUploadsDir = async () => {
    await sweepOrphanUploads()
    if (disposed || !writes()) return
    if (uploadsDirReady === null) {
      uploadsDirReady = mkdir(uploadsDir, { recursive: true }).catch((error) => {
        uploadsDirReady = null
        throw error
      })
    }
    return uploadsDirReady
  }

  const offAdopted = typeof rt.onAdopted === 'function'
    ? rt.onAdopted(() => {
      if (startupLoadSettled && !disposed && !orphanSweepDone && writes()) void sweepOrphanUploads()
    })
    : null

  if (typeof rt.load === 'function') {
    void Promise.resolve()
      .then(() => (disposed ? undefined : rt.load()))
      .then(() => {
        if (disposed) return
        startupLoadSettled = true
        void sweepOrphanUploads()
      }, () => {})
  } else {
    void sweepOrphanUploads()
  }

  // Clean up expired temporary uploads periodically.
  const uploadCleaner = setInterval(() => {
    if (startupLoadSettled && !orphanSweepDone && !disposed && writes()) {
      void sweepOrphanUploads()
    }
    const cutoff = Date.now() - UPLOAD_TTL_MS
    for (const [id, entry] of uploads) {
      if (entry.createdAt < cutoff && !(entry.inFlight > 0)) {
        uploads.delete(id)
        void rm(entry.path, { force: true }).catch(() => {})
      }
    }
  }, 5 * 60_000)
  uploadCleaner.unref?.()

  function emitGlobal(event, data) {
    globalSeq += 1
    const id = `ev_${globalSeq}`
    const safeData = data && typeof data === 'object' && data.error !== undefined && data.error !== null
      ? { ...data, error: sanitizeRunError(data.error) }
      : data
    const targetKind = safeData?.target?.kind ?? (safeData?.botId ? 'bot' : safeData?.roomId ? 'group' : null)
    const targetId = safeData?.target?.id ?? safeData?.botId ?? safeData?.roomId ?? null
    const record = { id, event, data: safeData, targetKind, targetId }
    globalBuffer.push(record)
    if (globalBuffer.length > GLOBAL_STREAM_BUFFER) globalBuffer.shift()
    for (const sub of globalSubscribers) {
      try { sub(record) } catch { /* isolate */ }
    }
  }
  rt.apiEmitGlobal = emitGlobal

  // Bridge live feed notices and room updates into the global API SSE stream on demand
  // so idle hosts keep zero active feed taps.
  let offFeed = null
  const syncFeedTap = () => {
    if (globalSubscribers.size > 0 && offFeed === null) {
      offFeed = rt.feedTap?.((event, data) => {
        if (event === 'notice' && data) {
          emitGlobal(`notice.${data.kind ?? 'info'}`, {
            botId: data.botId ?? null,
            roomId: data.roomId ?? null,
            name: data.name ?? null,
            text: data.text ?? '',
            time: data.time ?? Date.now(),
          })
        } else if (event === 'room' && data?.roomId) {
          emitGlobal('group.updated', { roomId: data.roomId })
        }
      }) ?? null
    } else if (globalSubscribers.size === 0 && offFeed !== null) {
      offFeed()
      offFeed = null
    }
  }

  async function checkModelEngine(patch, currentEngine) {
    if (patch.model === undefined) return
    const model = patch.model === null || patch.model === '' ? null : await rt.resolveModel(patch.model)
    if ((model === null ? 'model' : rt.engineOf(model)) !== currentEngine) {
      throw httpError(400, 'api/invalid-field', 'Field "model" cannot change the Bot engine through the API')
    }
    patch.model = model
  }

  function requireScope(principal, scope) {
    if (!principal.hasScope(scope)) {
      throw httpError(403, 'api/scope-required', `This endpoint requires the "${scope}" scope`)
    }
  }

  function botSummary(bot) {
    const sid = rt.chatOf(bot.id)
    const tasks = rt.taskViewOf?.(bot) ?? []
    const activeTasks = tasks.filter(task => task.status === 'running' || task.status === 'waiting_approval' || task.status === 'waiting_work')
    const busy = (sid !== undefined && rt.live.get(sid)?.turn !== undefined) || activeTasks.length > 0
    return {
      id: bot.id,
      name: bot.name,
      role: bot.role ?? '',
      isMain: rt.isMain(bot.id),
      private: bot.private === true,
      engine: rt.localAgentBadge?.(bot.model ?? bot.appliedModel) ?? 'dsh',
      model: bot.model ?? bot.appliedModel ?? rt.cachedDefault?.() ?? null,
      busy,
      activeTaskCount: activeTasks.length,
      sessionId: sid ?? null,
    }
  }

  function groupSummary(room, principal) {
    const visibleMembers = (room.members ?? []).filter(id => {
      const bot = rt.botOf(id)
      return bot !== undefined && (bot.private !== true || principal.canAccessBot(id))
    })
    const busy = rt.roomActive?.(room.id) === true || (rt.roomWorkView?.()[room.id] ?? []).length > 0
    return {
      id: room.id,
      name: room.name,
      members: visibleMembers.map(id => ({ id, name: rt.botOf(id)?.name ?? id })),
      adminId: room.admin ?? null,
      mode: room.mode ?? 'everyone',
      workDir: room.workDir ?? null,
      goal: room.goal ? { id: room.goal.id, status: room.goal.status, title: room.goal.title ?? '' } : null,
      busy,
    }
  }

  function releaseAttachments(list) {
    if (!Array.isArray(list)) return
    for (const attachment of list) attachment.release?.()
  }

  function resolveAttachments(principal, rawAttachments, { imagesOnly = false } = {}) {
    if (rawAttachments === undefined || rawAttachments === null) return []
    if (!Array.isArray(rawAttachments)) {
      throw httpError(400, 'api/invalid-attachment', 'attachments must be an array')
    }
    if (rawAttachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw httpError(400, 'api/invalid-attachment', `A message may include at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments`)
    }
    const resolved = []
    const seenUploads = new Set()
    let total = 0
    try {
      for (const item of rawAttachments) {
        if (typeof item === 'string' || (item !== null && typeof item === 'object' && !Array.isArray(item) && item.uploadId !== undefined)) {
          if (typeof item === 'object' && (item.data !== undefined || item.url !== undefined)) {
            throw httpError(400, 'api/invalid-attachment', 'Attachment cannot specify both uploadId and inline data')
          }
          const uploadId = typeof item === 'string' ? item : String(item.uploadId ?? '')
          if (seenUploads.has(uploadId)) continue
          const staged = uploads.get(uploadId)
          const invalid = () => httpError(400, 'api/invalid-attachment', `Unknown or expired uploadId "${uploadId}"`)
          if (staged === undefined || staged.tokenId !== principal.keyId) throw invalid()
          const detectedMime = IMAGE_MIMES.has(staged.mime) ? staged.mime : undefined
          if (imagesOnly && detectedMime === undefined) {
            throw httpError(400, 'api/invalid-attachment', 'Unsupported image format; expected PNG, JPEG, WebP, or GIF')
          }
          total += staged.size
          if (total > UPLOAD_BODY_LIMIT) {
            throw httpError(413, 'api/payload-too-large', 'Message attachments exceed the 32 MiB total limit')
          }
          seenUploads.add(uploadId)
          staged.inFlight = (staged.inFlight ?? 0) + 1
          let released = false
          const release = () => {
            if (released) return
            released = true
            staged.inFlight = Math.max(0, (staged.inFlight ?? 1) - 1)
          }
          // Save only metadata until the Run has acquired its slot and is ready to send.
          const load = async signal => {
            if (uploads.get(uploadId) !== staged) throw invalid()
            try {
              return await readFile(staged.path, { signal })
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error
              uploads.delete(uploadId)
              throw invalid()
            }
          }
          resolved.push({
            id: uploadId,
            fingerprint: staged.fingerprint ?? uploadId,
            name: staged.name,
            mime: detectedMime,
            load,
            release,
            markConsumed: () => {
              if (uploads.get(uploadId) === staged) staged.consumedAt = Date.now()
            },
          })
          continue
        }

        if (item !== null && typeof item === 'object' && !Array.isArray(item) && (item.data !== undefined || item.url !== undefined)) {
          if (item.data !== undefined && item.url !== undefined) {
            throw httpError(400, 'api/invalid-attachment', 'Attachment cannot specify both data and url')
          }
          const remaining = UPLOAD_BODY_LIMIT - total
          if (remaining <= 0) {
            throw httpError(413, 'api/payload-too-large', 'Message attachments exceed the 32 MiB total limit')
          }
          let bytes = item.url !== undefined
            ? decodeBase64Payload(item.url, { requireDataUrl: true, maxBytes: remaining })
            : decodeBase64Payload(item.data, { requireDataUrl: false, maxBytes: remaining })
          const detectedMime = mimeOf(bytes)
          if (imagesOnly && detectedMime === undefined) {
            throw httpError(400, 'api/invalid-attachment', 'Unsupported image format; expected PNG, JPEG, WebP, or GIF')
          }
          total += bytes.length
          if (total > UPLOAD_BODY_LIMIT) {
            throw httpError(413, 'api/payload-too-large', 'Message attachments exceed the 32 MiB total limit')
          }
          if (inFlightBodyBytes + bytes.length > INFLIGHT_BODY_BYTES_LIMIT) {
            throw httpError(429, 'api/payload-budget-exceeded', 'Too many large request bodies in flight; retry shortly', { retryAfterMs: 1_000 })
          }
          const byteLen = bytes.length
          inFlightBodyBytes += byteLen
          let released = false
          const release = () => {
            if (released) return
            released = true
            bytes = null
            inFlightBodyBytes = Math.max(0, inFlightBodyBytes - byteLen)
          }
          const name = cleanAttachmentName(item.name, DEFAULT_EXT_FOR_MIME.get(detectedMime) ?? 'attachment.bin')
          const fingerprint = attachmentFingerprint(name, bytes)
          const id = `inline_${fingerprint}`
          resolved.push({
            id,
            fingerprint,
            name,
            mime: detectedMime,
            load: async () => {
              if (bytes === null) throw httpError(409, 'api/cancelled', 'Attachment already released')
              return bytes
            },
            release,
          })
          continue
        }

        throw httpError(400, 'api/invalid-attachment', 'Each attachment must provide an uploadId or inline base64 data')
      }
      return resolved
    } catch (error) {
      releaseAttachments(resolved)
      throw error
    }
  }

  function assertBotAccess(principal, id) {
    const access = principal.assertBotAccess(id)
    if (!access.ok) throw httpError(access.status, access.code, access.message)
  }

  function assertRoomAccess(principal, id) {
    const access = principal.assertRoomAccess(id)
    if (!access.ok) throw httpError(access.status, access.code, access.message)
  }

  // Resolve a Bot by ID or exact name (within the caller's authorized scope).
  function findAuthorizedBot(principal, ref) {
    const direct = rt.botOf(ref)
    if (direct !== undefined) {
      assertBotAccess(principal, direct.id)
      return direct
    }
    const named = Object.values(state.bots).find(bot => bot.name === ref && principal.canAccessBot(bot.id))
    if (named !== undefined) return named
    throw httpError(404, 'bot/not-found', 'Bot not found')
  }

  function findAuthorizedGroup(principal, ref) {
    const direct = rt.roomOf(ref)
    if (direct !== undefined) {
      const access = principal.assertRoomAccess(direct.id)
      if (!access.ok) throw httpError(access.status, access.code, access.message)
      return direct
    }
    const named = Object.values(state.rooms).find(room => room.name === ref && principal.canAccessRoom(room.id))
    if (named !== undefined) return named
    throw httpError(404, 'room/not-found', 'Group not found')
  }

  // Shared business service used by REST, MCP, and OpenAI compat layers.
  const service = {
    health(principal) {
      const cursor = rt.noticeCursor?.() ?? {}
      return {
        ok: true,
        apiVersion: 'v1',
        pluginVersion: PKG.version,
        holdsLock: rt.readOnly?.() === undefined,
        boot: cursor.boot ?? null,
        tokenId: principal.keyId,
        uptimeSec: Math.round(process.uptime()),
      }
    },

    capabilities(principal) {
      return {
        apiVersion: 'v1',
        pluginVersion: PKG.version,
        capabilities: [
          'bots',
          'groups',
          'runs',
          'runs.chat',
          'runs.task',
          'runs.sse',
          'runs.waiting_human',
          'uploads',
          'files',
          'memory',
          'events.stream',
          'events.ingest',
          'mcp.streamable_http',
          ...(auth.getConfig().openaiCompat ? ['compat.openai'] : []),
        ],
        token: {
          keyId: principal.keyId,
          name: principal.name,
          scopes: principal.scopes,
          targetScope: principal.targetScope,
        },
      }
    },

    listBots(principal) {
      requireScope(principal, 'read')
      const bots = Object.values(state.bots)
        .filter(bot => principal.canAccessBot(bot.id))
        .map(bot => ({
          ...botSummary(bot),
          capabilities: Array.isArray(bot.capabilities) ? [...bot.capabilities] : [],
          packs: Array.isArray(bot.packs) ? [...bot.packs] : [],
        }))
      return { bots }
    },

    getBot(principal, botId) {
      requireScope(principal, 'read')
      const bot = findAuthorizedBot(principal, botId)
      const sid = rt.chatOf(bot.id)
      const approvalRoomId = (entry) => {
        if (typeof entry?.roomId === 'string' && entry.roomId !== '') return entry.roomId
        const raw = entry?.id === undefined ? undefined : rt.approvalById?.(entry.id)
        if (typeof raw?.roomId === 'string' && raw.roomId !== '') return raw.roomId
        const ownerSid = entry?.ownerSessionId ?? raw?.ownerSessionId ?? entry?.sessionId
        for (const candidateSid of [ownerSid, entry?.sessionId]) {
          if (typeof candidateSid !== 'string' || candidateSid === '') continue
          const roomId = rt.groupOwners?.get?.(candidateSid)?.roomId
            ?? rt.taskOwners?.get?.(candidateSid)?.roomId
            ?? rt.pastOwners?.get?.(candidateSid)?.roomId
            ?? rt.own?.(state.switching, candidateSid)?.roomId
          if (typeof roomId === 'string' && roomId !== '') return roomId
        }
        return undefined
      }
      const approvals = (rt.approvalsView?.() ?? []).filter((entry) => {
        if (entry.botId !== bot.id) return false
        const roomId = approvalRoomId(entry)
        if (roomId !== undefined) return principal.canAccessRoom?.(roomId) === true
        return true
      })
      const approvalSummary = (entry) => {
        const roomId = approvalRoomId(entry)
        const sessionId = entry.ownerSessionId ?? entry.sessionId
        const reason = typeof entry.reason !== 'string' || entry.reason === '' ? entry.reason
          : typeof rt.redactGroupVaultScope === 'function'
            ? rt.redactGroupVaultScope({ sessionId, botId: entry.botId, roomId }, entry.reason)
            : (rt.redactGroupVault?.(sessionId, entry.reason) ?? entry.reason)
        return `${entry.tool}: ${reason}`
      }
      const pendingActions = []
      for (const a of approvals) {
        pendingActions.push({ kind: 'approval', actionId: a.id, sessionId: a.sessionId, summary: approvalSummary(a) })
      }
      if (sid && rt.own(state.questions, sid)) {
        const q = state.questions[sid]
        pendingActions.push({ kind: 'question', actionId: q.id, sessionId: sid, summary: String(q.question ?? q.title ?? '') })
      }
      if (sid && rt.own(state.views, sid)) {
        const v = state.views[sid]
        pendingActions.push({ kind: 'view', actionId: v.id, sessionId: sid, summary: String(v.title ?? '') })
      }
      if (sid && rt.own(state.secretRequests, sid)) {
        const s = state.secretRequests[sid]
        pendingActions.push({ kind: 'secret', actionId: String(s.id ?? s.name ?? sid), sessionId: sid, summary: String(s.name ?? '') })
      }
      return {
        ...botSummary(bot),
        capabilities: Array.isArray(bot.capabilities) ? [...bot.capabilities] : [],
        packs: Array.isArray(bot.packs) ? [...bot.packs] : [],
        ...(principal.hasScope('team:manage') ? { instructions: bot.instructions ?? '' } : {}),
        tasks: rt.taskViewOf?.(bot) ?? [],
        pendingActions,
      }
    },

    listGroups(principal) {
      requireScope(principal, 'read')
      const groups = Object.values(state.rooms)
        .filter(room => principal.canAccessRoom(room.id))
        .map(room => groupSummary(room, principal))
      return { groups }
    },

    getGroup(principal, groupId) {
      requireScope(principal, 'read')
      const room = findAuthorizedGroup(principal, groupId)
      const working = rt.roomWorkView?.()[room.id] ?? []
      return {
        ...groupSummary(room, principal),
        notice: room.notice ?? '',
        working,
        tasks: openTasksOf(room),
        todos: Array.isArray(room.todos) ? room.todos : [],
      }
    },

    async sendToBot(principal, botId, body, { idempotencyKey, signal, imagesOnly = false, acquireStreamLease } = {}) {
      requireScope(principal, 'message')
      const bot = findAuthorizedBot(principal, botId)
      if (signal?.aborted) throw httpError(499, 'api/client-closed', 'Client closed request')
      assertPrincipalCurrent(principal)
      const attachments = resolveAttachments(principal, body.attachments, { imagesOnly })
      let run
      let replayed
      try {
        if (attachments.length > 0) await auth?.reloadTokensAsync?.()
        if (signal?.aborted) throw httpError(499, 'api/client-closed', 'Client closed request')
        assertPrincipalCurrent(principal)
        assertBotAccess(principal, bot.id)
        const mode = body.mode === 'task' ? 'task' : 'chat'
        ;({ run, replayed } = await runs.startBotRun({
          principal,
          bot,
          text: body.text ?? '',
          mode,
          title: body.title,
          attachments,
          idempotencyKey,
          signal,
          acquireStreamLease,
        }))
      } finally {
        releaseAttachments(attachments)
      }
      const waitSec = Number(body.wait ?? body.waitSeconds ?? 0)
      if (!replayed && waitSec > 0) {
        const finalRun = await runs.waitForRun(run.runId, waitSec, { principal, signal })
        return { run: finalRun, replayed }
      }
      await auth?.reloadTokensAsync?.()
      assertPrincipalCurrent(principal)
      assertBotAccess(principal, bot.id)
      return { run, replayed }
    },

    async sendToGroup(principal, groupId, body, { idempotencyKey, signal, imagesOnly = false, acquireStreamLease } = {}) {
      requireScope(principal, 'message')
      const room = findAuthorizedGroup(principal, groupId)
      if (signal?.aborted) throw httpError(499, 'api/client-closed', 'Client closed request')
      assertPrincipalCurrent(principal)
      const attachments = resolveAttachments(principal, body.attachments, { imagesOnly })
      let handedToRuns = false
      let run
      let replayed
      try {
        if (attachments.length > 0) await auth?.reloadTokensAsync?.()
        if (signal?.aborted) throw httpError(499, 'api/client-closed', 'Client closed request')
        assertPrincipalCurrent(principal)
        assertRoomAccess(principal, room.id)
        handedToRuns = true
        ;({ run, replayed } = await runs.startGroupRun({
          principal,
          room,
          text: body.text ?? '',
          mentions: Array.isArray(body.mentions) ? body.mentions : [],
          attachments,
          idempotencyKey,
          signal,
          acquireStreamLease,
        }))
      } catch (error) {
        if (!handedToRuns) releaseAttachments(attachments)
        throw error
      }
      const waitSec = Number(body.wait ?? body.waitSeconds ?? 0)
      if (!replayed && waitSec > 0) {
        const finalRun = await runs.waitForRun(run.runId, waitSec, { principal, signal })
        return { run: finalRun, replayed }
      }
      await auth?.reloadTokensAsync?.()
      assertPrincipalCurrent(principal)
      assertRoomAccess(principal, room.id)
      return { run, replayed }
    },

    listRuns(principal, query = {}) {
      requireScope(principal, 'read')
      return { runs: runs.listRunsForPrincipal(principal, query) }
    },

    getRun(principal, runId) {
      requireScope(principal, 'read')
      const found = runs.getRunForPrincipal(runId, principal)
      if (!found.ok) throw httpError(found.status, found.code, found.message)
      return found.run
    },

    async cancelRun(principal, runId) {
      requireScope(principal, 'message')
      const result = await runs.cancelRun(runId, principal)
      if (!result.ok) throw httpError(result.status, result.code, result.message)
      return result.run
    },

    async respondRun(principal, runId, body) {
      requireScope(principal, 'card:respond')
      const result = await runs.respondToRun(runId, principal, body)
      if (!result.ok) throw httpError(result.status, result.code, result.message)
      return result.run
    },

    async readBotHistory(principal, botId, { cursor, limit } = {}) {
      requireScope(principal, 'read')
      const bot = findAuthorizedBot(principal, botId)
      const page = await rt.chatPage(bot.id, validateCursor(cursor), false)
      const cap = Math.max(1, Math.min(200, Number(limit) || 60))
      const items = (page.items ?? []).slice(-cap).map(item => {
        const out = { ...item }
        const sessionId = item.sessionId ?? rt.chatOf(bot.id)
        if (Array.isArray(item.imageRefs) && item.imageRefs.length > 0) {
          const images = item.imageRefs
            .filter(ref => typeof ref?.attachmentId === 'string' && ref.attachmentId !== '')
            .map(ref => ({
              fileRef: runs.registerFile({
                kind: 'image',
                sessionId,
                botId: bot.id,
                attachmentId: ref.attachmentId,
                name: ref.name || 'image',
                mime: ref.mime || 'image/png',
              }),
              name: ref.name || 'image',
              mime: ref.mime || 'image/png',
            }))
          if (images.length > 0) out.files = [...(out.files ?? []), ...images]
        }
        if (Array.isArray(item.fileRefs) && item.fileRefs.length > 0) {
          const attached = item.fileRefs
            .filter(ref => typeof ref?.attachmentId === 'string' && ref.attachmentId !== '')
            .map(ref => ({
              fileRef: runs.registerFile({
                kind: 'attachment',
                sessionId,
                botId: bot.id,
                attachmentId: ref.attachmentId,
                name: ref.name || 'file',
                mime: ref.mime || 'application/octet-stream',
              }),
              name: ref.name || 'file',
              mime: ref.mime || 'application/octet-stream',
            }))
          if (attached.length > 0) out.files = [...(out.files ?? []), ...attached]
        }
        return out
      })
      return { botId: bot.id, items, cursor: page.cursor ?? null }
    },

    async readGroupHistory(principal, groupId, { cursor, limit } = {}) {
      requireScope(principal, 'read')
      const room = findAuthorizedGroup(principal, groupId)
      const page = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: validateCursor(cursor) })
      const cap = Math.max(1, Math.min(200, Number(limit) || 60))
      const items = (page.items ?? []).slice(-cap).map(item => {
        let out = item
        const ensureCopy = () => {
          if (out === item) out = { ...item }
          return out
        }
        const sessionId = item.sessionId ?? room.id
        if (Array.isArray(item.imageRefs) && item.imageRefs.length > 0) {
          const images = item.imageRefs
            .filter(ref => typeof ref?.attachmentId === 'string' && ref.attachmentId !== '')
            .map(ref => ({
              fileRef: runs.registerFile({
                kind: 'image',
                sessionId,
                roomId: room.id,
                attachmentId: ref.attachmentId,
                name: ref.name || 'image',
                mime: ref.mime || 'image/png',
              }),
              name: ref.name || 'image',
              mime: ref.mime || 'image/png',
            }))
          if (images.length > 0) {
            const copy = ensureCopy()
            copy.files = [...(copy.files ?? []), ...images]
          }
        }
        if (Array.isArray(item.fileRefs) && item.fileRefs.length > 0) {
          const attached = item.fileRefs
            .filter(ref => typeof ref?.attachmentId === 'string' && ref.attachmentId !== '')
            .map(ref => ({
              fileRef: runs.registerFile({
                kind: 'attachment',
                sessionId,
                roomId: room.id,
                attachmentId: ref.attachmentId,
                name: ref.name || 'file',
                mime: ref.mime || 'application/octet-stream',
              }),
              name: ref.name || 'file',
              mime: ref.mime || 'application/octet-stream',
            }))
          if (attached.length > 0) {
            const copy = ensureCopy()
            copy.files = [...(copy.files ?? []), ...attached]
          }
        }
        const file = item.whole?.file
        if (typeof file?.attachmentId === 'string') {
          const fileRef = runs.registerFile({
            kind: 'attachment', roomId: room.id, sessionId: room.id, attachmentId: file.attachmentId, mime: 'text/plain',
          })
          ensureCopy().whole = { ...item.whole, fileRef }
        }
        return out
      })
      return {
        groupId: room.id,
        items,
        cursor: page.cursor ?? null,
        running: page.running === true,
        speaking: page.speaking ?? null,
      }
    },

    async readFile(principal, fileRef) {
      requireScope(principal, 'read')
      assertPrincipalCurrent(principal)
      const desc = runs.getFileDescriptor(fileRef)
      if (desc === undefined) throw httpError(404, 'file/not-found', 'File not found')
      // Enforce authorization against the owning Bot or group before reading bytes.
      if (desc.botId !== undefined) {
        assertBotAccess(principal, desc.botId)
      } else if (desc.roomId !== undefined) {
        assertRoomAccess(principal, desc.roomId)
      } else {
        throw httpError(404, 'file/not-found', 'File not found')
      }

      let bytes
      let mime = desc.mime ?? 'application/octet-stream'
      let name = desc.name ?? 'file'
      if (desc.kind === 'image') {
        const img = await rt.mobileEndpoint('image', { sessionId: desc.sessionId, attachmentId: desc.attachmentId })
        bytes = Buffer.from(img.data, 'base64')
        mime = img.mime || mime
      } else if (desc.kind === 'presented') {
        const dl = await rt.mobileEndpoint('file-download', { sessionId: desc.sessionId, seq: desc.seq, index: desc.index })
        bytes = Buffer.from(dl.bytes, 'base64')
        mime = dl.mime || mime
        name = dl.name || name
      } else if (desc.kind === 'attachment') {
        const dl = await rt.mobileEndpoint('file-download', { sessionId: desc.sessionId, attachmentId: desc.attachmentId })
        bytes = Buffer.from(dl.bytes, 'base64')
        mime = dl.mime || mime
        name = dl.name || name
      } else {
        throw httpError(404, 'file/not-found', 'File not found')
      }

      await auth?.reloadTokensAsync?.()
      assertPrincipalCurrent(principal)
      if (desc.botId !== undefined) assertBotAccess(principal, desc.botId)
      else if (desc.roomId !== undefined) assertRoomAccess(principal, desc.roomId)

      const sniffedImageMime = mimeOf(bytes)
      const resolvedMime = safeMimeType(sniffedImageMime ?? mime)
      return { bytes, mime: resolvedMime, sniffedImageMime: sniffedImageMime ?? null, name }
    },

    async readMemory(principal, { kind, targetId, q, scope }) {
      requireScope(principal, 'memory:read')
      if (rt.memoryEnabled === false) return { entries: [], enabled: false }
      let body
      let defaultScope
      if (kind === 'bot') {
        const bot = findAuthorizedBot(principal, targetId)
        body = { botId: bot.id }
        defaultScope = scope || 'own'
      } else if (kind === 'group') {
        const room = findAuthorizedGroup(principal, targetId)
        body = { roomId: room.id }
        defaultScope = scope || 'group'
      } else {
        // Team memory: pick any authorized Bot to view the shared team scope.
        const anyBot = Object.values(state.bots).find(bot => principal.canAccessBot(bot.id))
        if (anyBot === undefined) return { entries: [] }
        body = { botId: anyBot.id }
        defaultScope = 'team'
      }
      const view = await rt.memoryEndpoint('memory-view', body)
      let entries = normalizeMemoryEntries(view, defaultScope === 'all' ? undefined : defaultScope)
      if (typeof q === 'string' && q.trim() !== '') {
        const needle = q.trim().toLowerCase()
        entries = entries.filter(entry =>
          entry.text.toLowerCase().includes(needle)
          || (entry.topic && entry.topic.toLowerCase().includes(needle)))
      }
      return { entries }
    },

    async addMemory(principal, { kind, targetId, text, topic, scope }) {
      requireScope(principal, 'memory:write')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      let target
      let resolvedScope
      if (kind === 'bot') {
        const bot = findAuthorizedBot(principal, targetId)
        target = { botId: bot.id }
        resolvedScope = scope === 'team' ? 'team' : 'own'
      } else if (kind === 'group') {
        const room = findAuthorizedGroup(principal, targetId)
        target = { roomId: room.id }
        resolvedScope = scope === 'team' ? 'team' : 'group'
      } else {
        const anyBot = Object.values(state.bots).find(bot => principal.canAccessBot(bot.id))
        if (anyBot === undefined) throw httpError(403, 'api/target-forbidden', 'No authorized Bot available for team memory')
        target = { botId: anyBot.id }
        resolvedScope = 'team'
      }
      const view = await rt.memoryAdd({ ...target, scope: resolvedScope, topic, text })
      const entries = normalizeMemoryEntries(view, resolvedScope)
      const created = entries.find(entry => entry.text === String(text ?? '').trim() && (entry.topic ?? null) === (topic ?? null)) ?? entries.at(-1)
      return { entry: created ?? null, entries }
    },

    async editMemory(principal, { kind, targetId, entryId, text, scope }) {
      requireScope(principal, 'memory:write')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const { entries } = await service.readMemory(principal, { kind, targetId, scope: scope || 'all' })
      const match = entries.find(entry => entry.id === entryId)
      if (match === undefined) throw httpError(404, 'memory/not-found', 'Memory entry not found')
      const target = kind === 'group'
        ? { roomId: findAuthorizedGroup(principal, targetId).id }
        : kind === 'bot'
          ? { botId: findAuthorizedBot(principal, targetId).id }
          : { botId: Object.values(state.bots).find(bot => principal.canAccessBot(bot.id))?.id }
      const view = await rt.memoryEdit({ ...target, scope: match.scope, topic: match.topic, text: match.text, next: text })
      const updated = normalizeMemoryEntries(view, match.scope)
      return {
        entry: updated.find(entry => entry.text === String(text ?? '').trim() && entry.topic === match.topic) ?? null,
      }
    },

    async deleteMemory(principal, { kind, targetId, entryId, scope }) {
      requireScope(principal, 'memory:write')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const { entries } = await service.readMemory(principal, { kind, targetId, scope: scope || 'all' })
      const match = entries.find(entry => entry.id === entryId)
      if (match === undefined) throw httpError(404, 'memory/not-found', 'Memory entry not found')
      const target = kind === 'group'
        ? { roomId: findAuthorizedGroup(principal, targetId).id }
        : kind === 'bot'
          ? { botId: findAuthorizedBot(principal, targetId).id }
          : { botId: Object.values(state.bots).find(bot => principal.canAccessBot(bot.id))?.id }
      await rt.memoryEndpoint('memory-forget', { ...target, scope: match.scope, topic: match.topic, text: match.text })
      return { deleted: true, id: entryId }
    },

    async ingestEvent(principal, body, { idempotencyKey } = {}) {
      requireScope(principal, 'event:ingest')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      if (!body || typeof body !== 'object') throw httpError(400, 'api/invalid', 'Event body must be a JSON object')

      const source = String(body.source ?? body.sourceId ?? `api:${principal.keyId}`).trim().slice(0, 80)
      const type = String(body.type ?? body.eventType ?? 'external.event').trim().slice(0, 120)
      const title = String(body.title ?? '').trim().slice(0, 200)
      const summary = String(body.summary ?? title).trim().slice(0, 500)
      const eventId = String(body.eventId ?? idempotencyKey ?? '').trim().slice(0, 200)
      const threadKey = String(body.threadKey ?? '').trim().slice(0, 160)
      const dryRun = body.dryRun === true

      if (summary === '' && body.payload === undefined && !body.body) {
        throw httpError(400, 'api/invalid', 'Event requires title, summary, body, or payload')
      }

      // Authorize explicit target if provided; private Bots always 404 when unauthorized.
      let privateBotId
      let target = null
      const rawTarget = body.target
      if (rawTarget && typeof rawTarget === 'object') {
        if (rawTarget.kind === 'bot' && rawTarget.id) {
          const bot = findAuthorizedBot(principal, String(rawTarget.id))
          if (bot.private === true) privateBotId = bot.id
          target = { kind: 'bot', id: bot.id }
        } else if ((rawTarget.kind === 'group' || rawTarget.kind === 'room') && rawTarget.id) {
          const room = findAuthorizedGroup(principal, String(rawTarget.id))
          target = { kind: 'group', id: room.id }
        }
      } else if (typeof body.botId === 'string' && body.botId !== '') {
        const bot = findAuthorizedBot(principal, body.botId)
        if (bot.private === true) privateBotId = bot.id
        target = { kind: 'bot', id: bot.id }
      } else if (typeof body.roomId === 'string' && body.roomId !== '') {
        const room = findAuthorizedGroup(principal, body.roomId)
        target = { kind: 'group', id: room.id }
      }

      // If the v0.4.0 event-driven router is installed on this host, delegate directly to it.
      if (typeof rt.eventsIngest === 'function') {
        const delegated = await rt.eventsIngest({
          ...body,
          sourceId: source,
          sourceName: principal.name,
          eventType: type,
          eventId: eventId || undefined,
          threadKey,
          summary,
          dryRun,
          ...(target?.kind === 'bot' ? { botId: target.id } : {}),
          ...(target?.kind === 'group' ? { roomId: target.id } : {}),
        }, { keyId: principal.keyId, tokenName: principal.name, principal })
        return {
          ledgerEventId: delegated?.event?.id ?? delegated?.ledgerEventId ?? null,
          status: delegated?.status ?? (dryRun ? 'dry_run' : 'accepted'),
          matchedSubscriptions: delegated?.matchedSubscriptions ?? [],
        }
      }

      // Standalone ledger persistence (exact compatible schema with v0.4.0 event ledger).
      const now = Date.now()
      const book = privateBotId
        ? `events-priv-${privateBotId}-${monthKey(now)}`
        : `events-${monthKey(now)}`
      const dedupeKey = eventId !== '' ? JSON.stringify([principal.keyId, book, source, eventId]) : ''
      if (dedupeKey !== '' && dedupeEvents.has(dedupeKey)) {
        return {
          ledgerEventId: dedupeEvents.get(dedupeKey),
          status: 'duplicate',
          matchedSubscriptions: [],
        }
      }

      if (dedupeKey !== '') {
        const prior = rt.ledger.records(book).find(r => r?.recordKind === 'event' && r.dedupeKey === dedupeKey)
        if (prior !== undefined) {
          dedupeEvents.set(dedupeKey, prior.id)
          return { ledgerEventId: prior.id, status: 'duplicate', matchedSubscriptions: [] }
        }
      }

      const ledgerEventId = `ev_${randomBytes(6).toString('hex')}`
      const record = {
        recordKind: 'event',
        seq: rt.ledger.lastSeq(book) + 1,
        id: ledgerEventId,
        time: now,
        source: { kind: 'api', id: source, name: principal.name, tokenId: principal.keyId },
        trust: 'external_untrusted',
        threadKey,
        entityKey: threadKey || eventId || ledgerEventId,
        eventType: type,
        dedupeKey,
        title,
        summary,
        body: typeof body.body === 'string' ? body.body : (body.payload !== undefined ? JSON.stringify(body.payload) : ''),
        ...(body.payload !== undefined ? { payload: body.payload } : {}),
        ...(target ? { target } : {}),
        ...(privateBotId ? { privateBotId } : {}),
        dryRun,
      }
      rt.ledger.append(book, record)
      await rt.ledger.written(book)
      if (dedupeKey !== '') {
        dedupeEvents.set(dedupeKey, ledgerEventId)
        while (dedupeEvents.size > 4_000) dedupeEvents.delete(dedupeEvents.keys().next().value)
      }
      emitGlobal('external.event', {
        ledgerEventId,
        source,
        type,
        title,
        summary,
        target,
        dryRun,
      })
      return {
        ledgerEventId,
        status: dryRun ? 'dry_run' : 'accepted',
        matchedSubscriptions: [],
      }
    },

    async createBot(principal, body) {
      requireScope(principal, 'team:manage')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const patch = safeFields(body, BOT_FIELDS)
      await checkModelEngine(patch, 'model')
      await rt.bootstrap()
      const bot = await avatarMutation(() => rt.createBot(patch, API_ACTOR))
      return botSummary(bot)
    },

    async updateBot(principal, botId, body) {
      requireScope(principal, 'team:manage')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const bot = findAuthorizedBot(principal, botId)
      const patch = safeFields(body, BOT_FIELDS)
      await checkModelEngine(patch, rt.engineOfBot(bot) ?? 'model')
      const checkAccess = () => assertBotAccess(principal, bot.id)
      const updated = await avatarMutation(() => rt.updateBot(bot.id, patch, API_ACTOR, undefined, checkAccess))
      return botSummary(updated)
    },

    async createGroup(principal, body) {
      requireScope(principal, 'team:manage')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const members = Array.isArray(body.members) ? body.members.map(String) : []
      for (const memberId of members) {
        const bot = findAuthorizedBot(principal, memberId)
        if (bot.private === true) throw httpError(403, 'api/forbidden', 'Private Bots cannot join groups')
      }
      const room = await avatarMutation(() => rt.createRoom({
        members,
        name: body.name,
        avatar: body.avatar,
        section: body.section,
        sectionId: body.sectionId,
        ...(typeof body.admin === 'string' ? { admin: body.admin } : {}),
      }))
      return groupSummary(room, principal)
    },

    async updateGroup(principal, groupId, body) {
      requireScope(principal, 'team:manage')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const room = findAuthorizedGroup(principal, groupId)
      const patch = safeFields(body, GROUP_FIELDS)
      for (const field of ['members', 'add', 'remove']) {
        if (patch[field] === undefined) continue
        if (!Array.isArray(patch[field]) || patch[field].some(id => typeof id !== 'string' || id.trim() === '')) {
          throw httpError(400, 'api/invalid-field', `Field "${field}" must be an array of Bot IDs`)
        }
        patch[field] = patch[field].map(id => {
          const bot = findAuthorizedBot(principal, id)
          if (field !== 'remove' && bot.private === true) throw httpError(403, 'api/forbidden', 'Private Bots cannot join groups')
          return bot.id
        })
      }
      if (patch.members !== undefined) {
        patch.members = [...new Set([...patch.members, ...(room.members ?? []).filter(id => !principal.canAccessBot(id))])]
      }
      const { room: updated } = await avatarMutation(() => rt.updateRoom(room.id, patch, API_ACTOR))
      return groupSummary(updated, principal)
    },

    async controlGroupGoal(principal, groupId, body) {
      requireScope(principal, 'team:manage')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
      const room = findAuthorizedGroup(principal, groupId)
      const fields = body.action === 'draft' ? ['action', 'text'] : ['action', 'goalId', ...(body.action === 'pause' ? ['stopWork'] : [])]
      const patch = safeFields(body, new Set(fields))
      if (!['draft', 'pause', 'resume', 'stop', 'clear'].includes(patch.action)
        || (patch.action === 'draft' ? typeof patch.text !== 'string' || !patch.text.trim() : typeof patch.goalId !== 'string' || !patch.goalId.trim())
        || (patch.stopWork !== undefined && typeof patch.stopWork !== 'boolean')) {
        throw httpError(400, 'api/invalid', 'Invalid goal action, text, goalId, or stopWork')
      }
      if (body.action === 'draft' && typeof body.text === 'string') {
        // The token holder's words are no owner's words: the draft travels
        // tagged 'api' through the relay into the group ledger, so the memory
        // review's external filter treats it like any API input (viaOf's tag).
        const res = await rt.goalDraft(room.id, body.text, { via: 'api' })
        if (res?.error) throw httpError(400, res.code ?? 'bot/refused', res.error)
      } else {
        // Thread `{ via: 'api' }` on goalControl too so API `resume` relays carry the
        // external channel marker in the group ledger and never trigger memory review
        // as if the owner had posted in the group.
        const res = await rt.goalControl(room.id, patch, { via: 'api' })
        if (res?.error) throw httpError(400, res.code ?? 'bot/refused', res.error)
      }
      return groupSummary(rt.roomOf(room.id), principal)
    },
  }

  function canAccessTarget(principal, target) {
    if (!principal || !target) return true
    if (target.kind === 'bot') return principal.canAccessBot?.(target.id) !== false
    if (target.kind === 'group') return principal.canAccessRoom?.(target.id) !== false
    return true
  }

  function openSse(res, req, principal, { isAuthorized, lease: leaseOption } = {}) {
    const closers = new Set()
    let offTokenChange
    let offSaved
    let expiryTimer
    let cleaned = false
    // The connection lease is acquired BEFORE the SSE headers go out: an
    // over-limit request must fail as an ordinary JSON error response, never
    // as an SSE stream that is torn down one frame later.
    let lease = leaseOption ?? null
    if (lease === null || typeof lease.bind !== 'function') {
      const acquired = sseLeases.acquire()
      if (!acquired.ok) throw httpError(acquired.status, acquired.code, acquired.message, acquired.details)
      lease = acquired.lease
    }
    // Bind response AND request: a pipelined response may never emit its own
    // close on some Node versions, while the request (and the shared socket
    // behind it) always reports the connection's real end.
    lease.bind(res, req)
    try {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
    } catch (error) {
      // Headers never went out, so the socket lifecycle events that normally
      // release the lease may never fire either.
      lease.release()
      throw error
    }
    // A quiet stream (a run without events yet) must still complete its SSE
    // handshake immediately: without an explicit flush the headers would only
    // ride out with the first event or the 20 s keepalive.
    res.flushHeaders?.()
    const dead = () => cleaned || res.writableEnded || res.destroyed === true
    const authorized = () => principal?.isCurrent?.() !== false && (isAuthorized ? isAuthorized() : true)
    let pacer
    const keepalive = setInterval(() => {
      if (!authorized()) { client.close(); return }
      if (pacer.isReplaying()) return
      pacer.writeRaw(': keepalive\n\n')
    }, SSE_KEEPALIVE_MS)
    keepalive.unref?.()
    // Teardown runs in two phases. stopProducers() fires the instant the
    // stream stops producing (end, eviction, disconnect): the pacer queue is
    // dropped, timers die, the run/event producers unsubscribe, and the
    // client leaves the shutdown set. The connection-lifecycle listeners —
    // token revocation, scope/privacy changes, expiry — must survive end()
    // for exactly as long as already-committed frames can still flush: a
    // token revoked while the terminal frame is buffered behind a pipelined
    // predecessor (or mid-flush on a slow socket) must still reach
    // client.close(), whose terminate() then destroys the response and its
    // socket so zero frames ever reach the revoked client. Only the
    // response's real end — finish, close, destroy, or the lease release
    // that always accompanies connection death — runs teardown(), which
    // detaches those listeners. lease.onRelease is the catch-all trigger:
    // the lease is bound to every connection-death signal including the
    // pipelined shapes whose response object never emits close by itself.
    let tornDown = false
    const teardown = () => {
      if (tornDown) return
      tornDown = true
      if (expiryTimer !== undefined) {
        clearTimeout(expiryTimer)
        expiryTimer = undefined
      }
      offTokenChange?.()
      offTokenChange = undefined
      offSaved?.()
      offSaved = undefined
      res.removeListener?.('finish', teardown)
      res.removeListener?.('close', teardown)
      res.removeListener?.('error', cleanup)
      // A half-closed socket can still emit 'error' (EPIPE/ECONNRESET) after the
      // stream is torn down; without a listener that would crash the host with an
      // unhandled 'error' event. Absorb it until the response object dies.
      res.on?.('error', noopErrorListener)
    }
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      pacer?.reset()
      clearInterval(keepalive)
      sseClients.delete(client)
      for (const close of closers) {
        try { close() } catch { /* one failing closer must not leak the rest */ }
      }
      closers.clear()
      // When the response is already gone the revocation and expiry window is
      // closed for good, so the lifecycle listeners and expiry timer detach
      // immediately instead of waiting for a finish/close/lease-release that
      // can never come again.
      if (res.writableFinished === true || res.destroyed === true || res.closed === true) teardown()
    }
    // Every closing path of this stream — normal completion, replay
    // exhaustion, subscription failure, revocation, shutdown — goes through
    // this ender so a stalled socket is always destroyed after the grace
    // window and its lease evicted, never leaking behind a zombie connection.
    const ender = createSseEnder({ res, req, lease, isCurrent: authorized })
    const client = {
      res,
      close: () => {
        pacer.reset()
        // terminate() runs even when the stream already ended: its bytes may
        // still be unsent (queued behind a pipelined predecessor or flushing
        // on a slow socket), and eviction must retract them instead of
        // letting them reach a revoked or expired client. The ender decides —
        // graceful end for a live attached stream, outright destroy whenever
        // committed frames are still retractable.
        if (!res.writableEnded && !ender.isPreFlush()) {
          pacer.writeRaw('event: shutdown\ndata: {"reason":"server_shutdown"}\n\n')
        }
        ender.terminate()
        cleanup()
      },
    }
    pacer = createSsePacer(res, {
      isDead: dead,
      onCleanup: cleanup,
      isCurrent: authorized,
      onUnauthorized: () => client.close(),
      onDestroy: () => sseLeases.evict(lease),
      req,
    })
    const writeEvent = (event, data, id, opts) => {
      if (!authorized()) { client.close(); return }
      if (dead()) { cleanup(); return }
      if (opts?.canSend && !opts.canSend()) return
      const lines = []
      if (id !== undefined) lines.push(`id: ${id}`)
      lines.push(`event: ${event}`)
      lines.push(`data: ${JSON.stringify(data)}`)
      pacer.enqueue(`${lines.join('\n')}\n\n`, opts)
    }
    sseClients.add(client)
    offTokenChange = auth?.onTokenChange?.(() => {
      if (!authorized()) client.close()
    })
    if (isAuthorized) {
      offSaved = rt.onSaved?.(() => {
        if (!authorized()) client.close()
      })
    }
    const scheduleExpiry = () => {
      if (typeof principal?.expiresAt !== 'number' || !Number.isFinite(principal.expiresAt)) return
      const remaining = principal.expiresAt - Date.now()
      if (remaining <= 0) {
        client.close()
        return
      }
      const delayMs = Math.min(2_147_483_647, remaining)
      expiryTimer = setTimeout(() => {
        expiryTimer = undefined
        if (!authorized()) client.close()
        else if (!tornDown) scheduleExpiry()
      }, delayMs)
      expiryTimer.unref?.()
    }
    scheduleExpiry()
    // The lifecycle listeners are registered last, once every teardown piece
    // exists: finish/close end the revocation window when the response really
    // dies, and the lease release — bound to every connection-death signal,
    // including the pipelined shapes whose response object never emits close
    // by itself — is the catch-all that also covers a lease released before
    // this stream even opened (the hook fires synchronously in that case).
    res.once?.('finish', teardown)
    res.once?.('close', teardown)
    lease.onRelease?.(() => {
      cleanup()
      teardown()
    })
    if (!cleaned && !authorized()) {
      client.close()
    } else if (!cleaned) {
      // No req close listener here: a consumed POST body closes the request
      // stream on healthy connections (verified on Node 22/24), so it is not
      // a disconnect signal. Every real teardown — res close, socket close,
      // premature request death, abort — reaches cleanup through the lease's
      // onRelease hook, which is bound to exactly those signals.
      res.on?.('error', cleanup)
    }
    return {
      writeEvent,
      beginReplay: pacer.beginReplay,
      endReplay: pacer.endReplay,
      cleanup,
      ender,
      // Ends the stream only after every already queued frame has flushed:
      // enqueuing the end through the pacer keeps it behind replay frames
      // still waiting on drain instead of truncating them.
      endWhenFlushed: () => {
        if (dead()) { cleanup(); return }
        pacer.enqueue('', {
          afterWrite: () => {
            ender.end()
            cleanup()
          },
        })
      },
      onClose: (fn) => {
        if (cleaned) { fn(); return }
        closers.add(fn)
      },
    }
  }

  async function handleUpload(req, res, principal) {
    requireScope(principal, 'message')
    if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
    const checkCapacity = (size = 0) => {
      let count = 0
      let total = 0
      const now = Date.now()
      const consumed = []
      for (const [id, entry] of uploads) {
        if (now - entry.createdAt >= UPLOAD_TTL_MS && !(entry.inFlight > 0)) {
          uploads.delete(id)
          void rm(entry.path, { force: true }).catch(() => {})
        } else if (entry.tokenId === principal.keyId) {
          count += 1
          total += entry.size
          if (entry.consumedAt !== undefined && !(entry.inFlight > 0)) consumed.push(entry)
        }
      }
      for (const entry of pendingUploads.values()) {
        if (entry.tokenId === principal.keyId) {
          count += 1
          total += entry.size
        }
      }
      // Reclaim oldest already-dispatched uploads before enforcing per-token
      // staging budgets so normal multi-message CLI/REST usage never hits the
      // 20-upload cap, while unused uploads stay strictly bounded.
      if ((count >= UPLOADS_PER_TOKEN || total + size > UPLOAD_BYTES_PER_TOKEN) && consumed.length > 0) {
        consumed.sort((a, b) => a.consumedAt - b.consumedAt)
        for (const entry of consumed) {
          if (count < UPLOADS_PER_TOKEN && total + size <= UPLOAD_BYTES_PER_TOKEN) break
          uploads.delete(entry.id)
          void rm(entry.path, { force: true }).catch(() => {})
          count -= 1
          total -= entry.size
        }
      }
      if (count >= UPLOADS_PER_TOKEN) throw httpError(429, 'api/upload-limit', 'A token may stage at most 20 live uploads', { retryAfterMs: UPLOAD_TTL_MS })
      if (total + size > UPLOAD_BYTES_PER_TOKEN) throw httpError(413, 'api/upload-limit', 'A token may stage at most 128 MiB of live uploads')
    }
    checkCapacity()
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    let name = 'upload.bin'
    let bytes

    if (contentType.includes('application/json')) {
      const body = await readJsonBody(req, MULTIMODAL_JSON_BODY_LIMIT)
      if (typeof body.data !== 'string' || body.data.trim() === '') {
        throw httpError(400, 'api/invalid', 'Base64 data is required')
      }
      name = cleanAttachmentName(body.name, 'upload.bin')
      bytes = decodeBase64Payload(body.data, { maxBytes: UPLOAD_BODY_LIMIT })
    } else {
      bytes = await readBodyBuffer(req, UPLOAD_BODY_LIMIT)
      if (bytes.length === 0) throw httpError(400, 'api/invalid', 'Empty upload body')
      let headerName = String(req.headers['x-filename'] ?? 'upload.bin')
      if (typeof req.headers['x-filename-utf8'] === 'string' && req.headers['x-filename-utf8'].trim() !== '') {
        headerName = decodePath(req.headers['x-filename-utf8'].trim())
      }
      name = cleanAttachmentName(headerName, 'upload.bin')
    }

    await auth?.reloadTokensAsync?.()
    assertPrincipalCurrent(principal)
    if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
    checkCapacity(bytes.length)
    const mime = mimeOf(bytes) ?? 'application/octet-stream'
    const fingerprint = attachmentFingerprint(name, bytes)
    const uploadId = `upl_${randomBytes(8).toString('hex')}`
    const filePath = join(uploadsDir, uploadId)
    pendingUploads.set(uploadId, { tokenId: principal.keyId, size: bytes.length })
    // The write + any failure cleanup is one tracked op: dispose() awaits the
    // whole set so shutdown never returns while a temp upload file is still
    // being written or deleted.
    const assertCanStage = () => {
      if (disposed) throw httpError(503, 'api/shutting-down', 'API server is shutting down')
      if (!writes()) throw httpError(503, 'bot/read-only', 'Host is read-only')
    }
    const op = (async () => {
      let writeAttempted = false
      try {
        assertCanStage()
        await ensureUploadsDir()
        assertCanStage()
        try {
          writeAttempted = true
          await writeFile(filePath, bytes, { mode: 0o600, flag: 'wx' })
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          uploadsDirReady = null
          assertCanStage()
          await ensureUploadsDir()
          assertCanStage()
          writeAttempted = true
          await writeFile(filePath, bytes, { mode: 0o600, flag: 'wx' })
        }
        assertCanStage()
        uploads.set(uploadId, { id: uploadId, fingerprint, path: filePath, name, mime, size: bytes.length, tokenId: principal.keyId, createdAt: Date.now() })
      } catch (error) {
        // EEXIST means the file was never created by us (flag 'wx'): deleting
        // someone else's file would be wrong, so only clean up our own writes.
        // The removal is awaited inside the op so dispose() covers it too.
        if (writeAttempted && error?.code !== 'EEXIST') await rm(filePath, { force: true }).catch(() => {})
        throw error
      } finally {
        pendingUploads.delete(uploadId)
      }
    })()
    activeUploadOps.add(op)
    const untrack = () => { activeUploadOps.delete(op) }
    op.then(untrack, untrack)
    await op
    sendJson(res, 201, { uploadId, name, mime, size: bytes.length })
  }

  async function handleFileDownload(res, principal, fileRef) {
    const { bytes, mime, name } = await service.readFile(principal, fileRef)
    res.writeHead(200, {
      'content-type': safeMimeType(mime),
      'content-length': bytes.length,
      'content-disposition': contentDispositionAttachment(name),
      'cache-control': 'no-store',
    })
    res.end(bytes)
  }

  function streamRunSse(req, res, runId, principal, target, { lease } = {}) {
    const lastEventId = req.headers['last-event-id'] ? String(req.headers['last-event-id']) : undefined
    const isAuthorized = () => canAccessTarget(principal, target)
    const { writeEvent, beginReplay, endReplay, cleanup, endWhenFlushed, ender, onClose } = openSse(res, req, principal, { isAuthorized, lease })
    if (res.writableEnded) return
    // Normal completion, replay exhaustion, and subscription failure all end
    // through the same ender: the grace-timer eviction after end() is what
    // guarantees a non-reading client's zombie socket cannot hold the lease.
    const endSafely = () => ender.end()
    let terminalEnqueued = false
    beginReplay()
    let unsub
    try {
      unsub = runs.subscribeRun(runId, (entry) => {
        const terminal = entry.event === 'run.completed' || entry.event === 'run.failed' || entry.event === 'run.stopped'
        if (terminal) terminalEnqueued = true
        writeEvent(entry.event, entry.data, entry.id, terminal ? {
          afterWrite: () => {
            endSafely()
            cleanup()
          },
        } : undefined)
      }, { lastEventId })
    } catch (error) {
      // A subscription failure after the headers went out must end the stream
      // cleanly so the connection lease follows the closing socket instead of
      // leaking behind an open but never-producing response.
      endSafely()
      cleanup()
      throw error
    }
    if (unsub === null) {
      endSafely()
      cleanup()
      return
    }
    onClose(unsub)
    endReplay()
    // A run that is already terminal will never produce another event. When
    // its terminal frame was replayed the stream ends right behind it; when
    // the client's cursor already sits at or past that frame the replay above
    // sends nothing at all, so the stream must end gracefully here instead of
    // hanging the connection (and its lease) open on keepalives forever. The
    // end travels through the pacer so drain-paused replay frames flush first.
    if (!terminalEnqueued && !res.writableEnded) {
      const latest = runs.getRunForPrincipal?.(runId, principal)
      const status = latest?.ok === true ? latest.run?.status : undefined
      if (status === 'completed' || status === 'failed' || status === 'stopped') {
        endWhenFlushed()
      }
    }
  }

  function streamGlobalEvents(req, res, principal, url) {
    requireScope(principal, 'read')
    const filterBot = url.searchParams.get('botId')
    const filterGroup = url.searchParams.get('groupId')
    const typesParam = url.searchParams.get('types')
    const filterTypes = typesParam ? new Set(typesParam.split(',').map(s => s.trim()).filter(Boolean)) : null
    const lastEventId = req.headers['last-event-id'] ? String(req.headers['last-event-id']) : null

    // Side-effect-free validation happens BEFORE the SSE connection lease is
    // acquired: an explicit filter target that does not exist or is outside
    // the token's authorization must fail as a plain JSON 404/403 — never as
    // a 429 at full capacity, and never as a stream that opens and closes.
    if (filterBot) {
      const access = principal.assertBotAccess?.(filterBot) ?? { ok: true }
      if (!access.ok) throw httpError(access.status, access.code, access.message)
    }
    if (filterGroup) {
      const access = principal.assertRoomAccess?.(filterGroup) ?? { ok: true }
      if (!access.ok) throw httpError(access.status, access.code, access.message)
    }

    const visible = (record) => {
      if (filterTypes && !filterTypes.has(record.event)) return false
      if (record.targetKind === 'bot' && record.targetId) {
        if (!principal.canAccessBot(record.targetId)) return false
        if (filterBot && record.targetId !== filterBot) return false
        if (filterGroup) return false
      } else if (record.targetKind === 'group' && record.targetId) {
        if (!principal.canAccessRoom(record.targetId)) return false
        if (filterGroup && record.targetId !== filterGroup) return false
        if (filterBot) return false
      } else if (filterBot || filterGroup || principal.targetScope !== 'all_public') {
        return false
      }
      return true
    }

    const isAuthorized = (filterBot || filterGroup)
      ? () => (!filterBot || principal.canAccessBot?.(filterBot) !== false)
        && (!filterGroup || principal.canAccessRoom?.(filterGroup) !== false)
      : undefined

    const { writeEvent, beginReplay, endReplay, onClose } = openSse(res, req, principal, { isAuthorized })
    if (res.writableEnded) return
    beginReplay()
    writeEvent('hello', { apiVersion: 'v1', revision: state.revision })
    if (lastEventId) {
      const idx = globalBuffer.findIndex(item => item.id === lastEventId)
      if (idx >= 0) {
        for (let i = idx + 1; i < globalBuffer.length; i += 1) {
          const record = globalBuffer[i]
          if (visible(record)) writeEvent(record.event, record.data, record.id, { canSend: () => visible(record) })
        }
      }
    }
    const listener = (record) => {
      if (visible(record)) writeEvent(record.event, record.data, record.id, { canSend: () => visible(record) })
    }
    globalSubscribers.add(listener)
    onClose(() => { globalSubscribers.delete(listener); syncFeedTap() })
    syncFeedTap()
    endReplay()
  }

  async function handleV1(req, res, url, principal, audit) {
    const method = req.method
    const path = url.pathname
    const segments = path.split('/').filter(Boolean) // ['v1', ...]
    if (segments[0] !== 'v1') return false

    const resource = segments[1]
    const id = segments[2] ? decodePath(segments[2]) : undefined
    const sub = segments[3]
    const subId = segments[4] ? decodePath(segments[4]) : undefined

    // Meta
    if (method === 'GET' && resource === 'health' && segments.length === 2) {
      sendJson(res, 200, service.health(principal))
      return true
    }
    if (method === 'GET' && resource === 'capabilities' && segments.length === 2) {
      sendJson(res, 200, service.capabilities(principal))
      return true
    }

    // Bots
    if (resource === 'bots') {
      if (method === 'GET' && segments.length === 2) {
        sendJson(res, 200, service.listBots(principal))
        return true
      }
      if (method === 'POST' && segments.length === 2) {
        const body = await readJsonBody(req)
        const bot = await service.createBot(principal, body)
        audit.targetKind = 'bot'
        audit.targetId = bot.id
        audit.targetName = bot.name
        sendJson(res, 201, bot)
        return true
      }
      if (method === 'GET' && segments.length === 3) {
        const bot = service.getBot(principal, id)
        audit.targetKind = 'bot'
        audit.targetId = bot.id
        audit.targetName = bot.name
        sendJson(res, 200, bot)
        return true
      }
      if (method === 'PATCH' && segments.length === 3) {
        const body = await readJsonBody(req)
        const bot = await service.updateBot(principal, id, body)
        audit.targetKind = 'bot'
        audit.targetId = bot.id
        audit.targetName = bot.name
        sendJson(res, 200, bot)
        return true
      }
      if (method === 'DELETE' && segments.length === 3) {
        throw httpError(405, 'api/method-not-allowed', 'Deleting Bots is only permitted on the computer')
      }
      if (sub === 'messages' && segments.length === 4) {
        if (method === 'GET') {
          const cursor = parseCursor(url.searchParams.get('cursor'))
          const data = await service.readBotHistory(principal, id, { cursor, limit: url.searchParams.get('limit') })
          audit.targetKind = 'bot'
          audit.targetId = data.botId
          sendJson(res, 200, data)
          return true
        }
        if (method === 'POST') {
          requireScope(principal, 'message')
          const body = await readJsonBody(req, MULTIMODAL_JSON_BODY_LIMIT)
          const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined
          const wantsStream = body.stream === true || String(req.headers.accept ?? '').includes('text/event-stream')
          const abort = createRequestAbortSignal(req, res)
          // A streaming answer occupies its SSE connection slot from before
          // the run starts. The lease is acquired inside the service — after
          // every side-effect-free validation (scope, target existence,
          // target authorization, input shape) has already passed, so a
          // 400/403/404 always wins over a 429 and a doomed request never
          // consumes a slot — and it is bound to the connection lifecycle at
          // once, so a client disconnecting during dispatch frees the slot
          // immediately instead of when the dispatch returns.
          let streamLease = null
          const acquireStreamLease = wantsStream
            ? () => {
              const acquired = sseLeases.acquire()
              if (!acquired.ok) throw httpError(acquired.status, acquired.code, acquired.message, acquired.details)
              streamLease = acquired.lease
              streamLease.bind(res, req, abort.signal)
            }
            : undefined
          let run
          try {
            ({ run } = await service.sendToBot(principal, id, wantsStream ? { ...body, wait: 0 } : body, { idempotencyKey, signal: abort.signal, acquireStreamLease }))
          } catch (error) {
            // The stream never opened, so its socket lifecycle cannot free
            // the slot; release is idempotent and ownership-aware.
            streamLease?.release()
            throw error
          } finally {
            abort.cleanup()
          }
          audit.targetKind = 'bot'
          audit.targetId = run.target.id
          audit.targetName = run.target.name
          audit.runId = run.runId
          if (wantsStream) {
            // The lease may already be gone: a disconnect during dispatch
            // released it together with the response, or a server drain
            // force-freed it. Either way this response must never become a
            // stream — exit cleanly without SSE headers or a subscription.
            if (streamLease == null || streamLease.released() || res.writableEnded || res.destroyed === true) {
              streamLease?.release()
              return true
            }
            streamRunSse(req, res, run.runId, principal, run.target, { lease: streamLease })
            return true
          }
          const done = run.status === 'completed' || run.status === 'failed' || run.status === 'stopped'
          sendJson(res, done ? 200 : 202, run)
          return true
        }
      }
      if (sub === 'memory') {
        if (method === 'GET' && segments.length === 4) {
          const data = await service.readMemory(principal, { kind: 'bot', targetId: id, q: url.searchParams.get('q'), scope: url.searchParams.get('scope') })
          audit.targetKind = 'bot'
          audit.targetId = id
          sendJson(res, 200, data)
          return true
        }
        if (method === 'POST' && segments.length === 4) {
          const body = await readJsonBody(req)
          const data = await service.addMemory(principal, { kind: 'bot', targetId: id, text: body.text, topic: body.topic, scope: body.scope })
          audit.targetKind = 'bot'
          audit.targetId = id
          sendJson(res, 201, data)
          return true
        }
        if (method === 'PATCH' && segments.length === 5) {
          const body = await readJsonBody(req)
          const data = await service.editMemory(principal, { kind: 'bot', targetId: id, entryId: subId, text: body.text, scope: body.scope })
          audit.targetKind = 'bot'
          audit.targetId = id
          sendJson(res, 200, data)
          return true
        }
        if (method === 'DELETE' && segments.length === 5) {
          const data = await service.deleteMemory(principal, { kind: 'bot', targetId: id, entryId: subId })
          audit.targetKind = 'bot'
          audit.targetId = id
          sendJson(res, 200, data)
          return true
        }
      }
    }

    // Groups
    if (resource === 'groups') {
      if (method === 'GET' && segments.length === 2) {
        sendJson(res, 200, service.listGroups(principal))
        return true
      }
      if (method === 'POST' && segments.length === 2) {
        const body = await readJsonBody(req)
        const group = await service.createGroup(principal, body)
        audit.targetKind = 'group'
        audit.targetId = group.id
        audit.targetName = group.name
        sendJson(res, 201, group)
        return true
      }
      if (method === 'GET' && segments.length === 3) {
        const group = service.getGroup(principal, id)
        audit.targetKind = 'group'
        audit.targetId = group.id
        audit.targetName = group.name
        sendJson(res, 200, group)
        return true
      }
      if (method === 'PATCH' && segments.length === 3) {
        const body = await readJsonBody(req)
        const group = await service.updateGroup(principal, id, body)
        audit.targetKind = 'group'
        audit.targetId = group.id
        audit.targetName = group.name
        sendJson(res, 200, group)
        return true
      }
      if (sub === 'messages' && segments.length === 4) {
        if (method === 'GET') {
          const cursor = parseCursor(url.searchParams.get('cursor'))
          const data = await service.readGroupHistory(principal, id, { cursor, limit: url.searchParams.get('limit') })
          audit.targetKind = 'group'
          audit.targetId = data.groupId
          sendJson(res, 200, data)
          return true
        }
        if (method === 'POST') {
          requireScope(principal, 'message')
          const body = await readJsonBody(req, MULTIMODAL_JSON_BODY_LIMIT)
          const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined
          const wantsStream = body.stream === true || String(req.headers.accept ?? '').includes('text/event-stream')
          const abort = createRequestAbortSignal(req, res)
          // Same lease discipline as the Bot endpoint: the slot is acquired
          // inside the service after every side-effect-free validation, bound
          // to the connection lifecycle at once, and released the instant the
          // connection dies — even mid-dispatch.
          let streamLease = null
          const acquireStreamLease = wantsStream
            ? () => {
              const acquired = sseLeases.acquire()
              if (!acquired.ok) throw httpError(acquired.status, acquired.code, acquired.message, acquired.details)
              streamLease = acquired.lease
              streamLease.bind(res, req, abort.signal)
            }
            : undefined
          let run
          try {
            ({ run } = await service.sendToGroup(principal, id, wantsStream ? { ...body, wait: 0 } : body, { idempotencyKey, signal: abort.signal, acquireStreamLease }))
          } catch (error) {
            streamLease?.release()
            throw error
          } finally {
            abort.cleanup()
          }
          audit.targetKind = 'group'
          audit.targetId = run.target.id
          audit.targetName = run.target.name
          audit.runId = run.runId
          if (wantsStream) {
            if (streamLease == null || streamLease.released() || res.writableEnded || res.destroyed === true) {
              streamLease?.release()
              return true
            }
            streamRunSse(req, res, run.runId, principal, run.target, { lease: streamLease })
            return true
          }
          const done = run.status === 'completed' || run.status === 'failed' || run.status === 'stopped'
          sendJson(res, done ? 200 : 202, run)
          return true
        }
      }
      if (sub === 'goal' && method === 'POST' && segments.length === 4) {
        const body = await readJsonBody(req)
        const group = await service.controlGroupGoal(principal, id, body)
        audit.targetKind = 'group'
        audit.targetId = group.id
        sendJson(res, 200, group)
        return true
      }
      if (sub === 'memory') {
        if (method === 'GET' && segments.length === 4) {
          const data = await service.readMemory(principal, { kind: 'group', targetId: id, q: url.searchParams.get('q'), scope: url.searchParams.get('scope') })
          audit.targetKind = 'group'
          audit.targetId = id
          sendJson(res, 200, data)
          return true
        }
        if (method === 'POST' && segments.length === 4) {
          const body = await readJsonBody(req)
          const data = await service.addMemory(principal, { kind: 'group', targetId: id, text: body.text, topic: body.topic, scope: body.scope })
          audit.targetKind = 'group'
          audit.targetId = id
          sendJson(res, 201, data)
          return true
        }
        if (method === 'PATCH' && segments.length === 5) {
          const body = await readJsonBody(req)
          const data = await service.editMemory(principal, { kind: 'group', targetId: id, entryId: subId, text: body.text, scope: body.scope })
          audit.targetKind = 'group'
          audit.targetId = id
          sendJson(res, 200, data)
          return true
        }
        if (method === 'DELETE' && segments.length === 5) {
          const data = await service.deleteMemory(principal, { kind: 'group', targetId: id, entryId: subId })
          audit.targetKind = 'group'
          audit.targetId = id
          sendJson(res, 200, data)
          return true
        }
      }
    }

    // Team memory
    if (resource === 'team' && id === 'memory') {
      if (method === 'GET' && segments.length === 3) {
        sendJson(res, 200, await service.readMemory(principal, { kind: 'team', q: url.searchParams.get('q'), scope: 'team' }))
        return true
      }
      if (method === 'POST' && segments.length === 3) {
        const body = await readJsonBody(req)
        sendJson(res, 201, await service.addMemory(principal, { kind: 'team', text: body.text, topic: body.topic, scope: 'team' }))
        return true
      }
      if (method === 'PATCH' && segments.length === 4) {
        const body = await readJsonBody(req)
        sendJson(res, 200, await service.editMemory(principal, { kind: 'team', entryId: sub, text: body.text, scope: 'team' }))
        return true
      }
      if (method === 'DELETE' && segments.length === 4) {
        sendJson(res, 200, await service.deleteMemory(principal, { kind: 'team', entryId: sub, scope: 'team' }))
        return true
      }
    }

    // Runs
    if (resource === 'runs') {
      if (method === 'GET' && segments.length === 2) {
        sendJson(res, 200, service.listRuns(principal, {
          limit: url.searchParams.get('limit'),
          targetId: url.searchParams.get('targetId'),
          status: url.searchParams.get('status'),
        }))
        return true
      }
      if (method === 'GET' && segments.length === 3) {
        const run = service.getRun(principal, id)
        audit.runId = run.runId
        sendJson(res, 200, run)
        return true
      }
      if (method === 'GET' && sub === 'events' && segments.length === 4) {
        const run = service.getRun(principal, id)
        audit.runId = run.runId
        streamRunSse(req, res, run.runId, principal, run.target)
        return true
      }
      if (method === 'POST' && sub === 'cancel' && segments.length === 4) {
        const run = await service.cancelRun(principal, id)
        audit.runId = run.runId
        sendJson(res, 200, run)
        return true
      }
      if (method === 'POST' && sub === 'respond' && segments.length === 4) {
        const body = await readJsonBody(req)
        const run = await service.respondRun(principal, id, body)
        audit.runId = run.runId
        sendJson(res, 200, run)
        return true
      }
    }

    // Uploads & Files
    if (resource === 'uploads' && method === 'POST' && segments.length === 2) {
      await handleUpload(req, res, principal)
      return true
    }
    if (resource === 'files' && method === 'GET' && segments.length === 3) {
      await handleFileDownload(res, principal, id)
      return true
    }

    // Events stream & external event ingest
    if (resource === 'events') {
      if (method === 'GET' && id === 'stream' && segments.length === 3) {
        streamGlobalEvents(req, res, principal, url)
        return true
      }
      if (method === 'POST' && segments.length === 2) {
        const body = await readJsonBody(req)
        const idempotencyKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined
        const result = await service.ingestEvent(principal, body, { idempotencyKey })
        sendJson(res, result.status === 'duplicate' ? 200 : 202, result)
        return true
      }
    }

    return false
  }

  async function dispose() {
    disposed = true
    clearInterval(uploadCleaner)
    offAdopted?.()
    offFeed?.()
    globalSubscribers.clear()
    // Never return while an upload write (or its failure cleanup) is still in
    // flight: that would leave orphan temp files mid-write on disk.
    // Snapshot the set: ops can only shrink after `disposed = true`.
    await Promise.allSettled(activeUploadOps)
    const paths = []
    for (const entry of uploads.values()) paths.push(entry.path)
    uploads.clear()
    pendingUploads.clear()
    await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => {})))
  }

  // Introspection for attachment lifecycle verification: staged uploads with
  // their in-flight reference counts. A staged upload's inFlight must return
  // to zero once every message that referenced it has settled — a rejection
  // (including the SSE capacity 429) releases its references exactly like a
  // success does.
  function uploadsSnapshot() {
    return [...uploads.values()].map(entry => ({ id: entry.id, inFlight: entry.inFlight ?? 0 }))
  }

  return { service, handleV1, dispose, uploadsSnapshot }
}
