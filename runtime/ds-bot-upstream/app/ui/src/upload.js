import { t } from '../../../ds-bot/src/client/i18n.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'

const GATEWAY_TRANSPORT_CODES = new Set(['gateway/internal', 'gateway/timeout', 'gateway/unavailable'])
const DEFAULT_STALL_TIMEOUT_MS = 30_000
// After the request body is completely transmitted, allow the host's 120s file staging budget plus margin.
const DEFAULT_RESPONSE_TIMEOUT_MS = 125_000

/**
 * Uploads one raw binary attachment to `POST api/bot/upload` with real XHR upload progress,
 * stall-timeout protection, and AbortSignal support, avoiding base64-in-JSON memory expansion
 * for large files.
 * @param {Blob|File} file
 * @param {{ isImage?: boolean, mediaType?: string, name?: string, sessionId?: string, idempotencyKey?: string, onProgress?: (pct: number) => void, signal?: AbortSignal, stallTimeoutMs?: number, responseTimeoutMs?: number }} [options]
 * @returns {Promise<{ id: string }>}
 */
export function uploadAttachment(file, { isImage = false, mediaType = '', name = '', sessionId = '', idempotencyKey = '', onProgress, signal, stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS, responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS } = {}) {
  const makeAbort = () => {
    const err = new Error('Upload aborted')
    err.name = 'AbortError'
    return err
  }
  if (signal?.aborted) return Promise.reject(makeAbort())
  if (typeof globalThis.XMLHttpRequest !== 'function') {
    return Promise.reject(Object.assign(new Error('Binary upload unavailable'), { code: 'bot/upload-unavailable' }))
  }
  const effectiveStallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : DEFAULT_STALL_TIMEOUT_MS
  const effectiveResponseMs = Number.isFinite(responseTimeoutMs) && responseTimeoutMs > 0
    ? Math.max(responseTimeoutMs, effectiveStallMs)
    : Math.max(DEFAULT_RESPONSE_TIMEOUT_MS, effectiveStallMs)
  return new Promise((resolve, reject) => {
    const xhr = new globalThis.XMLHttpRequest()
    let settled = false
    let stallTimer = null
    let lastLoaded = -1
    let bodySent = false
    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
    }
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearStallTimer()
      signal?.removeEventListener?.('abort', onAbort)
      fn()
    }
    const rejectTimeout = () => {
      finish(() => {
        try { xhr.abort() } catch { /* ignore */ }
        reject(Object.assign(new Error(t('Lost connection while waiting for a response.')), {
          code: 'bot/network',
          transport: true,
          timeout: true,
          phase: DELIVERY_PHASE.NOT_DELIVERED,
        }))
      })
    }
    const armStallTimer = (ms = effectiveStallMs) => {
      clearStallTimer()
      stallTimer = setTimeout(rejectTimeout, ms)
      stallTimer?.unref?.()
    }
    const onAbort = () => {
      finish(() => {
        try { xhr.abort() } catch { /* ignore */ }
        reject(makeAbort())
      })
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    xhr.open('POST', 'api/bot/upload', true)
    xhr.setRequestHeader('X-Upload-Kind', isImage ? 'image' : 'file')
    if (name) xhr.setRequestHeader('X-File-Name', encodeURIComponent(name))
    const contentType = mediaType || file?.type || 'application/octet-stream'
    xhr.setRequestHeader('X-Media-Type', contentType)
    if (sessionId) xhr.setRequestHeader('X-Session-Id', sessionId)
    if (idempotencyKey) xhr.setRequestHeader('X-Upload-Idempotency-Key', idempotencyKey)
    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (settled) return
        if (Number.isFinite(event.loaded) && event.loaded > lastLoaded) {
          lastLoaded = event.loaded
          if (!bodySent) armStallTimer(effectiveStallMs)
        }
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.max(5, Math.min(95, Math.round((event.loaded / event.total) * 95)))
          onProgress?.(pct)
        }
      }
      xhr.upload.onload = () => {
        if (settled || bodySent) return
        bodySent = true
        armStallTimer(effectiveResponseMs)
      }
    }
    xhr.onload = () => {
      let body = null
      const rawText = typeof xhr.responseText === 'string' ? xhr.responseText : ''
      if (rawText.trim() !== '') {
        try {
          const parsed = JSON.parse(rawText)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
        } catch {
          body = null
        }
      }
      if (xhr.status === 404 || xhr.status === 405) {
        finish(() => reject(Object.assign(new Error(`HTTP ${xhr.status}`), { code: 'bot/upload-unavailable', status: xhr.status })))
        return
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (body?.ok === true && typeof body.value?.id === 'string' && body.value.id !== '') {
          onProgress?.(100)
          finish(() => resolve(body.value))
          return
        }
        const hasStructuredError = body?.ok === false
          && body?.error !== null
          && typeof body?.error === 'object'
          && !Array.isArray(body.error)
          && typeof body.error.code === 'string'
          && body.error.code !== ''
        if (!hasStructuredError) {
          // A truncated or malformed HTTP 2xx body means the transfer/response broke in flight;
          // upload runs before `send`, so delivery phase remains `not-delivered`.
          finish(() => reject(Object.assign(new Error(t('Lost connection while waiting for a response.')), {
            code: 'bot/network',
            status: xhr.status,
            transport: true,
            phase: DELIVERY_PHASE.NOT_DELIVERED,
          })))
          return
        }
        const code = body.error.code
        const msg = body.error.message || `HTTP ${xhr.status}`
        const transport = GATEWAY_TRANSPORT_CODES.has(code)
        finish(() => reject(Object.assign(new Error(msg), {
          code,
          status: xhr.status,
          ...(transport ? { transport: true } : {}),
          phase: DELIVERY_PHASE.NOT_DELIVERED,
        })))
        return
      }
      const msg = body?.error?.message || `HTTP ${xhr.status}`
      const code = body?.error?.code || (xhr.status >= 500 || xhr.status === 408 ? `HTTP_${xhr.status}` : 'bot/error')
      const transport = xhr.status >= 500 || xhr.status === 408 || GATEWAY_TRANSPORT_CODES.has(code)
      finish(() => reject(Object.assign(new Error(msg), {
        code,
        status: xhr.status,
        ...(transport ? { transport: true } : {}),
        phase: DELIVERY_PHASE.NOT_DELIVERED,
      })))
    }
    const rejectNetwork = () => {
      finish(() => reject(Object.assign(new Error('Upload failed'), {
        code: 'bot/network',
        transport: true,
        phase: DELIVERY_PHASE.NOT_DELIVERED,
      })))
    }
    xhr.onerror = rejectNetwork
    xhr.ontimeout = rejectTimeout
    xhr.onabort = () => {
      // Only treat as intentional AbortError when the caller's signal was aborted; an unsolicited
      // browser/OS XHR abort (e.g. sleep/wake or dropped connection) is a retryable transport error.
      if (signal?.aborted) {
        finish(() => reject(makeAbort()))
      } else {
        rejectNetwork()
      }
    }
    armStallTimer()
    try {
      xhr.send(file)
    } catch (err) {
      finish(() => reject(err))
    }
  })
}
