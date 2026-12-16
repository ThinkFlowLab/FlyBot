import { t } from '../../../ds-bot/src/client/i18n.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'

const GATEWAY_TRANSPORT_CODES = new Set(['gateway/internal', 'gateway/timeout', 'gateway/unavailable'])

/**
 * Uploads one raw binary attachment to `POST api/bot/upload` with real XHR upload progress
 * and AbortSignal support, avoiding base64-in-JSON memory expansion for large files.
 * @param {Blob|File} file
 * @param {{ isImage?: boolean, mediaType?: string, name?: string, sessionId?: string, onProgress?: (pct: number) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<{ id: string }>}
 */
export function uploadAttachment(file, { isImage = false, mediaType = '', name = '', sessionId = '', onProgress, signal } = {}) {
  const makeAbort = () => {
    const err = new Error('Upload aborted')
    err.name = 'AbortError'
    return err
  }
  if (signal?.aborted) return Promise.reject(makeAbort())
  if (typeof globalThis.XMLHttpRequest !== 'function') {
    return Promise.reject(Object.assign(new Error('Binary upload unavailable'), { code: 'bot/upload-unavailable' }))
  }
  return new Promise((resolve, reject) => {
    const xhr = new globalThis.XMLHttpRequest()
    let settled = false
    const finish = (fn) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      try { xhr.abort() } catch { /* ignore */ }
      finish(() => reject(makeAbort()))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    xhr.open('POST', 'api/bot/upload', true)
    xhr.setRequestHeader('X-Upload-Kind', isImage ? 'image' : 'file')
    if (name) xhr.setRequestHeader('X-File-Name', encodeURIComponent(name))
    const contentType = mediaType || file?.type || 'application/octet-stream'
    xhr.setRequestHeader('X-Media-Type', contentType)
    if (sessionId) xhr.setRequestHeader('X-Session-Id', sessionId)
    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (settled) return
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.max(5, Math.min(95, Math.round((event.loaded / event.total) * 95)))
          onProgress?.(pct)
        }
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
    xhr.ontimeout = rejectNetwork
    xhr.onabort = () => {
      finish(() => reject(makeAbort()))
    }
    try {
      xhr.send(file)
    } catch (err) {
      finish(() => reject(err))
    }
  })
}
