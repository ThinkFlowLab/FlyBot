// Byte-budgeted refcounted LRU cache for decoded attachment image previews,
// plus blob URL creation/revocation helpers for full-size lightbox images.
const MIB = 1024 * 1024
const IMAGE_CACHE_MIN_BYTES = 32 * MIB
const IMAGE_CACHE_DEFAULT_BYTES = 64 * MIB
const IMAGE_CACHE_MAX_BYTES = 128 * MIB

/**
 * Derives the preview image cache byte budget from device memory (`navigator.deviceMemory`),
 * scaling between 32 MiB and 128 MiB with a 64 MiB fallback when unavailable.
 */
export function computeImageCacheBudgetBytes(deviceMemory = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined) {
  if (!Number.isFinite(deviceMemory) || deviceMemory <= 0) return IMAGE_CACHE_DEFAULT_BYTES
  const scaled = Math.round(deviceMemory * 16) * MIB
  return Math.max(IMAGE_CACHE_MIN_BYTES, Math.min(IMAGE_CACHE_MAX_BYTES, scaled))
}

export function decodeBase64ToBytes(base64) {
  if (typeof base64 !== 'string' || base64 === '') return new Uint8Array(0)
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  }
  if (typeof globalThis.Buffer === 'function') {
    const buf = globalThis.Buffer.from(base64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  return new Uint8Array(0)
}

export function buildImageUrl(mime, base64, { blob: preferBlob = false, createObjectURL } = {}) {
  const createUrl = preferBlob
    ? (createObjectURL ?? (typeof URL?.createObjectURL === 'function' ? value => URL.createObjectURL(value) : null))
    : null
  if (preferBlob && typeof Blob === 'function' && createUrl) {
    try {
      const bytes = decodeBase64ToBytes(base64)
      const blob = new Blob([bytes], { type: mime })
      return { url: createUrl(blob), bytes: Math.max(1, bytes.byteLength), isBlob: true }
    } catch { /* fall through to data URL when Blob/createObjectURL is unavailable across realms */ }
  }
  const url = `data:${mime};base64,${base64}`
  return { url, bytes: Math.max(1, url.length), isBlob: false }
}

export function revokeBlobUrl(url, revokeObjectURL) {
  if (typeof url !== 'string' || !url.startsWith('blob:')) return
  const revoke = revokeObjectURL ?? (typeof URL?.revokeObjectURL === 'function' ? value => URL.revokeObjectURL(value) : null)
  if (typeof revoke !== 'function') return
  try { revoke(url) } catch { /* already revoked */ }
}

/**
 * Byte-budgeted refcounted LRU cache for decoded preview images.
 * Evicted blob URLs are revoked immediately when unreferenced, or deferred until their
 * last mounted consumer releases them; evicted keys transparently reload on next access.
 */
export function createImageCache({ maxBytes = computeImageCacheBudgetBytes(), revokeObjectURL } = {}) {
  const entries = new Map()
  const byUrl = new Map()
  // Map<url, Map<key, entry>> so multiple keys sharing one URL keep independent deferred ownership.
  const deferred = new Map()
  let totalBytes = 0

  const touch = (k, e) => { entries.delete(k); entries.set(k, e) }
  const addDeferred = (entry) => {
    let bucket = deferred.get(entry.url)
    if (!bucket) { bucket = new Map(); deferred.set(entry.url, bucket) }
    bucket.set(entry.key, entry)
  }
  const getDeferred = (url, key) => deferred.get(url)?.get(key) ?? null
  const anyDeferredForUrl = (url) => {
    const bucket = deferred.get(url)
    if (!bucket || bucket.size === 0) return null
    return bucket.values().next().value ?? null
  }
  const removeDeferred = (entry) => {
    const bucket = deferred.get(entry.url)
    if (!bucket || bucket.get(entry.key) !== entry) return
    bucket.delete(entry.key)
    if (bucket.size === 0) deferred.delete(entry.url)
  }
  const findLiveByUrl = (url) => {
    for (const candidate of entries.values()) {
      if (candidate.url === url) return candidate
    }
    return null
  }
  const revokeEntry = (entry) => {
    if (!entry.isBlob) return
    if (byUrl.has(entry.url) || deferred.has(entry.url)) return
    revokeBlobUrl(entry.url, revokeObjectURL)
  }

  const retire = (entry) => {
    entry.evicted = true
    if (byUrl.get(entry.url) === entry) {
      const replacement = findLiveByUrl(entry.url)
      if (replacement) byUrl.set(entry.url, replacement)
      else byUrl.delete(entry.url)
    }
    if (entry.refs <= 0) {
      revokeEntry(entry)
    } else {
      addDeferred(entry)
    }
  }

  const evictIfNeeded = (protectKey) => {
    while (totalBytes > maxBytes && entries.size > 1) {
      let victimKey
      for (const key of entries.keys()) {
        if (key !== protectKey) { victimKey = key; break }
      }
      if (victimKey === undefined) break
      const victim = entries.get(victimKey)
      entries.delete(victimKey)
      totalBytes -= victim.bytes
      retire(victim)
    }
  }

  const acquireEntry = (entry) => {
    entry.refs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      entry.refs = Math.max(0, entry.refs - 1)
      if (entry.evicted && entry.refs === 0) {
        removeDeferred(entry)
        revokeEntry(entry)
      }
    }
  }

  return {
    get maxBytes() { return maxBytes },
    get totalBytes() { return totalBytes },
    get size() { return entries.size },
    has(key) { return entries.has(key) },
    peek(key) { return entries.get(key)?.url ?? null },
    peekRev(key, url = null) {
      const entry = entries.get(key)
      if (url !== null) {
        if (entry && entry.url === url) return entry.rev ?? null
        return getDeferred(url, key)?.rev ?? null
      }
      return entry?.rev ?? null
    },
    get(key) {
      const entry = entries.get(key)
      if (!entry) return null
      touch(key, entry)
      return entry.url
    },
    set(key, { url, bytes, isBlob = false, rev = null }) {
      const cost = Math.max(1, Number.isFinite(bytes) ? bytes : 1)
      const nextRev = typeof rev === 'string' && rev !== '' ? rev : null
      const existing = entries.get(key)
      if (existing && existing.url === url) {
        totalBytes += cost - existing.bytes
        existing.bytes = cost
        existing.isBlob = isBlob
        existing.rev = nextRev
        existing.evicted = false
        removeDeferred(existing)
        touch(key, existing)
        byUrl.set(url, existing)
        evictIfNeeded(key)
        return existing.url
      }
      if (existing) {
        entries.delete(key)
        totalBytes -= existing.bytes
        retire(existing)
      }
      const revived = getDeferred(url, key)
      let entry
      if (revived) {
        removeDeferred(revived)
        revived.bytes = cost
        revived.isBlob = isBlob
        revived.rev = nextRev
        revived.evicted = false
        entry = revived
      } else {
        entry = { key, url, bytes: cost, isBlob, rev: nextRev, refs: 0, evicted: false }
      }
      entries.set(key, entry)
      byUrl.set(url, entry)
      totalBytes += cost
      evictIfNeeded(key)
      return entry.url
    },
    tryAcquire(key, url) {
      if (!key || typeof url !== 'string' || url === '') return null
      const entry = entries.get(key)
      if (entry && entry.url === url) {
        touch(key, entry)
        return acquireEntry(entry)
      }
      const pending = getDeferred(url, key)
      return pending ? acquireEntry(pending) : null
    },
    acquire(key, url) {
      return this.tryAcquire(key, url) ?? this.acquireUrl(url)
    },
    acquireUrl(url) {
      if (typeof url !== 'string' || url === '') return () => {}
      const entry = byUrl.get(url) ?? anyDeferredForUrl(url)
      return entry ? acquireEntry(entry) : () => {}
    },
    delete(key) {
      const entry = entries.get(key)
      if (!entry) return false
      entries.delete(key)
      totalBytes -= entry.bytes
      retire(entry)
      return true
    },
    clear() {
      const stale = [...entries.values()]
      entries.clear()
      totalBytes = 0
      for (const entry of stale) retire(entry)
    },
  }
}

export const previewImageCache = createImageCache()

const DEFAULT_IMAGE_SIZE_CACHE_MAX = 512
const validDims = (w, h) => Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0

/**
 * Bounded LRU cache remembering intrinsic `{ width, height }` for loaded transcript images
 * so virtualized remounts reserve the exact rendered box before decode completes.
 */
export function createImageSizeCache({ maxEntries = DEFAULT_IMAGE_SIZE_CACHE_MAX } = {}) {
  const entries = new Map()
  return {
    get size() { return entries.size },
    peek(key) { return key ? (entries.get(key) ?? null) : null },
    get(key) {
      if (!key) return null
      const value = entries.get(key)
      if (!value) return null
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    set(key, width, height) {
      if (!key || !validDims(width, height)) return null
      const dims = { width: Math.round(width), height: Math.round(height) }
      if (entries.has(key)) entries.delete(key)
      entries.set(key, dims)
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      return dims
    },
    delete(key) { if (key) entries.delete(key) },
    clear() { entries.clear() },
  }
}

export const imageSizeCache = createImageSizeCache()

export const isInlineImageUrl = (url) => typeof url === 'string' && (url.startsWith('data:') || url.startsWith('blob:'))

/**
 * Computes an inline `{ width, aspectRatio }` style that reserves an image's exact
 * rendered box before decode even when author CSS specifies `width: auto; height: auto`.
 * Avoids `%` inside `width` so shrink-to-fit `<button>` / flex parents resolve a
 * definite intrinsic width; responsive clamping comes from author `max-width`.
 */
export function reservedImageStyle(dims, maxHeightCss, maxWidthCss) {
  if (!dims || !validDims(dims.width, dims.height)) return undefined
  const ratio = dims.width / dims.height
  const limits = [`${dims.width}px`]
  if (maxWidthCss) limits.push(maxWidthCss)
  if (maxHeightCss) limits.push(`calc((${maxHeightCss}) * ${ratio})`)
  const width = limits.length > 1 ? `min(${limits.join(', ')})` : limits[0]
  return { width, aspectRatio: `${dims.width} / ${dims.height}` }
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB']
export function fileSizeText(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) { value /= 1024; unit += 1 }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${SIZE_UNITS[unit]}`
}
