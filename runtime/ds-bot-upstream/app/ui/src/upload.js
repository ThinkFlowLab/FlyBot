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
      try { body = JSON.parse(xhr.responseText || '{}') } catch { body = null }
      if (xhr.status === 404 || xhr.status === 405) {
        finish(() => reject(Object.assign(new Error(`HTTP ${xhr.status}`), { code: 'bot/upload-unavailable', status: xhr.status })))
        return
      }
      if (xhr.status >= 200 && xhr.status < 300 && body?.ok === true && body.value?.id) {
        onProgress?.(100)
        finish(() => resolve(body.value))
        return
      }
      const msg = body?.error?.message || `HTTP ${xhr.status}`
      const code = body?.error?.code || 'bot/error'
      finish(() => reject(Object.assign(new Error(msg), { code, status: xhr.status })))
    }
    xhr.onerror = () => {
      finish(() => reject(Object.assign(new Error('Upload failed'), { code: 'bot/network' })))
    }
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
