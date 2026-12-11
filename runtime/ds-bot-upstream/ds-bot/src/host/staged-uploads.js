// Disk-backed streaming upload staging for remote and local clients.
// Large files and photos stream directly into 0600 temp files in bounded chunks so
// Host RAM stays O(1) (~256 KiB) even for 64 MiB uploads, with strict per-upload,
// concurrency, TTL, ownership, and total disk-quota guards.
import { randomUUID } from 'node:crypto'
import { createReadStream, rmSync } from 'node:fs'
import { mkdir, open, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const STAGE_CHUNK_BYTES = 256 * 1024
export const STAGE_CHUNK_MAX_BYTES = 512 * 1024
export const STAGE_UPLOAD_IDLE_MS = 10 * 60_000
export const STAGE_MAX_IN_FLIGHT = 6
export const STAGE_DISK_QUOTA_BYTES = 128 * 1024 * 1024

export function createStagedUploads({
  staged,
  stagedFiles,
  stagedTypes,
  uploadFileMax,
  maxImageBytesOf,
  sanitizeFileName,
  decodeCanonicalBase64,
  hasFileUploads,
  pruneStaged,
  sweepStaged,
  onEvictFile,
} = {}) {
  const dir = join(tmpdir(), `ds-bot-staged-${process.pid}-${randomUUID().slice(0, 8)}`)
  let dirReady = null
  const inFlight = new Map()
  let disposed = false

  const ensureDir = async () => {
    if (disposed) throw Object.assign(new Error('Uploads are closed'), { code: 'bot/unavailable' })
    if (dirReady === null) {
      dirReady = mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
        dirReady = null
        throw error
      })
    }
    await dirReady
  }

  const safeUnlink = (filePath) => {
    if (typeof filePath !== 'string' || filePath === '') return
    void unlink(filePath).catch(() => {})
  }

  /** Loops FileHandle.write until every byte in `buf` lands on disk (defends against short writes). */
  const writeAll = async (handle, buf, position, guard) => {
    let written = 0
    while (written < buf.length) {
      if (guard()) return false
      const { bytesWritten } = await handle.write(buf, written, buf.length - written, position + written)
      if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
        throw new Error('Short write while staging upload')
      }
      written += bytesWritten
    }
    return true
  }

  const closeUpload = async (entry, removeFile = true) => {
    if (removeFile) entry.aborted = true
    inFlight.delete(entry.uploadId)
    if (entry.inflightOp !== null) {
      try { await entry.inflightOp } catch { /* ignore */ }
    }
    const handle = entry.handle
    entry.handle = null
    if (handle !== null) {
      try { await handle.close() } catch { /* ignore */ }
    }
    if (removeFile) safeUnlink(entry.path)
  }

  const totalDiskBytes = () => {
    let total = 0
    for (const entry of inFlight.values()) total += Math.max(entry.offset, entry.reservedBytes ?? 0)
    for (const entry of staged.values()) if (entry.path) total += entry.byteLength ?? 0
    for (const entry of stagedFiles.values()) if (entry.path) total += entry.byteLength ?? 0
    return total
  }

  const sweep = (now = Date.now()) => {
    sweepStaged(now)
    for (const entry of Array.from(inFlight.values())) {
      if (entry.updatedAt < now - STAGE_UPLOAD_IDLE_MS) {
        void closeUpload(entry, true)
      }
    }
  }

  const resolveOwner = (meta) => (typeof meta?.deviceId === 'string' && meta.deviceId !== '' ? meta.deviceId : 'local')

  const ownerMatches = (entry, ownerId) => entry.ownerId === ownerId

  const sizeLabel = (maxBytes) => (maxBytes >= 1024 * 1024
    ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`
    : `${Math.max(1, Math.round(maxBytes / 1024))} KB`)

  const extractChunkBytes = (body, meta, maxBytes) => {
    if (meta?.binary instanceof Uint8Array) {
      if (meta.binary.byteLength > STAGE_CHUNK_MAX_BYTES) {
        return { error: { code: 'bot/invalid', message: 'Upload chunk exceeds maximum chunk size' } }
      }
      if (meta.binary.byteLength > maxBytes) {
        return { error: { code: 'bot/refused', message: `This file is too large to send (max ${sizeLabel(maxBytes)})` } }
      }
      return { bytes: Buffer.from(meta.binary.buffer, meta.binary.byteOffset, meta.binary.byteLength) }
    }
    if (body?.data === undefined) return { bytes: null }
    if (typeof body.data !== 'string') {
      return { error: { code: 'bot/invalid', message: 'Invalid upload chunk data' } }
    }
    const decoded = decodeCanonicalBase64(body.data, Math.min(maxBytes, STAGE_CHUNK_MAX_BYTES), { allowEmpty: true })
    if (decoded.tooLarge) {
      return { error: { code: 'bot/refused', message: `This file is too large to send (max ${sizeLabel(maxBytes)})` } }
    }
    if (decoded.invalid) {
      return { error: { code: 'bot/invalid', message: 'Invalid upload chunk data' } }
    }
    return { bytes: decoded.bytes }
  }

  const evictDiskStagedForQuota = (neededBytes, now, ownerId, allowCrossOwner = true) => {
    sweep(now)
    const pickOldest = (sameOwnerOnly) => {
      let oldestMap = null
      let oldestKey = null
      let oldestAt = Infinity
      for (const [id, entry] of staged) {
        if (entry.path && (!sameOwnerOnly || entry.ownerId === ownerId) && entry.at < oldestAt) {
          oldestAt = entry.at
          oldestMap = staged
          oldestKey = id
        }
      }
      for (const [id, entry] of stagedFiles) {
        if (entry.path && (!sameOwnerOnly || entry.ownerId === ownerId) && entry.at < oldestAt) {
          oldestAt = entry.at
          oldestMap = stagedFiles
          oldestKey = id
        }
      }
      return oldestMap !== null && oldestKey !== null ? { map: oldestMap, key: oldestKey } : null
    }
    while (totalDiskBytes() + neededBytes > STAGE_DISK_QUOTA_BYTES) {
      const target = pickOldest(true) ?? (allowCrossOwner ? pickOldest(false) : null)
      if (target === null) return false
      const victim = target.map.get(target.key)
      target.map.delete(target.key)
      onEvictFile?.(victim)
      safeUnlink(victim?.path)
    }
    return true
  }

  const commitStagedEntry = ({ kind, name, mediaType, path, bytes, size, ownerId, now }) => {
    const id = randomUUID()
    if (kind === 'image') {
      if (bytes !== undefined) {
        const data = bytes.toString('base64')
        pruneStaged(staged, data.length, now)
        staged.set(id, { mediaType, data, byteLength: data.length, ...(name ? { name } : {}), at: now, ownerId })
      } else {
        pruneStaged(staged, 0, now)
        staged.set(id, {
          mediaType,
          path,
          byteLength: size,
          ...(name ? { name } : {}),
          at: now,
          ownerId,
          dispose: () => safeUnlink(path),
        })
      }
      return id
    }
    if (bytes !== undefined) {
      pruneStaged(stagedFiles, bytes.length, now)
      stagedFiles.set(id, { name, bytes, byteLength: bytes.length, at: now, ownerId })
    } else {
      pruneStaged(stagedFiles, 0, now)
      stagedFiles.set(id, {
        name,
        path,
        byteLength: size,
        at: now,
        ownerId,
        stream: (signal) => createReadStream(path, { highWaterMark: STAGE_CHUNK_BYTES, signal }),
        dispose: () => safeUnlink(path),
      })
    }
    return id
  }

  const finalizeUpload = async (entry, now = Date.now()) => {
    if (disposed || entry.aborted || inFlight.get(entry.uploadId) !== entry) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/stale', message: 'Upload expired or not found. Send it again.', details: {} } }
    }
    if (entry.expectedSize !== undefined && entry.offset !== entry.expectedSize) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/invalid', message: 'Uploaded size did not match expected size', details: {} } }
    }
    if (entry.kind === 'image' && entry.offset === 0) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/invalid', message: 'This is not a photo DS Bot can send', details: {} } }
    }
    inFlight.delete(entry.uploadId)
    await closeUpload(entry, false)
    if (disposed || entry.aborted) {
      safeUnlink(entry.path)
      return { ok: false, error: { code: 'bot/stale', message: 'Upload expired or not found. Send it again.', details: {} } }
    }
    const id = commitStagedEntry({
      kind: entry.kind,
      name: entry.name,
      mediaType: entry.mediaType,
      path: entry.path,
      size: entry.offset,
      ownerId: entry.ownerId,
      now,
    })
    return { ok: true, value: { id, done: true, offset: entry.offset, size: entry.offset } }
  }

  async function start(body = {}, meta = {}) {
    const now = Date.now()
    sweep(now)
    const kind = body.kind === 'image' ? 'image' : body.kind === 'file' ? 'file' : ''
    if (kind === '') {
      return { ok: false, error: { code: 'bot/invalid', message: 'Upload kind must be image or file', details: {} } }
    }
    if (kind === 'file' && !hasFileUploads()) {
      return { ok: false, error: { code: 'bot/refused', message: 'File uploads are not available on this host', details: {} } }
    }
    const name = body.name === undefined ? '' : sanitizeFileName(body.name)
    if (kind === 'file' && name === '') {
      return { ok: false, error: { code: 'bot/invalid', message: 'This is not a file DS Bot can send', details: {} } }
    }
    const mediaType = String(body.mediaType ?? '').split(';')[0].trim().toLowerCase()
    if (kind === 'image' && !stagedTypes.has(mediaType)) {
      return { ok: false, error: { code: 'bot/invalid', message: 'This is not a photo DS Bot can send', details: {} } }
    }
    const maxBytes = kind === 'image' ? maxImageBytesOf() : uploadFileMax
    let expectedSize
    if (body.size !== undefined) {
      if (!Number.isSafeInteger(body.size) || body.size < 0) {
        return { ok: false, error: { code: 'bot/invalid', message: 'Invalid upload size', details: {} } }
      }
      if (body.size > maxBytes) {
        return { ok: false, error: { code: 'bot/refused', message: `This file is too large to send (max ${sizeLabel(maxBytes)})`, details: {} } }
      }
      expectedSize = body.size
    }

    const extracted = extractChunkBytes(body, meta, maxBytes)
    if (extracted.error) {
      return { ok: false, error: { ...extracted.error, details: {} } }
    }
    const initialBytes = extracted.bytes
    const ownerId = resolveOwner(meta)

    // 1-RTT fast path: single-chunk upload finishes immediately without creating an upload session.
    if (body.final === true) {
      const bytes = initialBytes ?? Buffer.alloc(0)
      if (expectedSize !== undefined && bytes.length !== expectedSize) {
        return { ok: false, error: { code: 'bot/invalid', message: 'Uploaded size did not match expected size', details: {} } }
      }
      if (kind === 'image' && bytes.length === 0) {
        return { ok: false, error: { code: 'bot/invalid', message: 'This is not a photo DS Bot can send', details: {} } }
      }
      const id = commitStagedEntry({ kind, name, mediaType, bytes, size: bytes.length, ownerId, now })
      return { ok: true, value: { id, done: true, offset: bytes.length, size: bytes.length } }
    }

    if (disposed) {
      return { ok: false, error: { code: 'bot/unavailable', message: 'Uploads are closed', details: {} } }
    }
    if (inFlight.size >= STAGE_MAX_IN_FLIGHT) {
      return { ok: false, error: { code: 'bot/busy', message: 'Too many uploads in progress. Try again in a moment.', details: {} } }
    }
    const firstLen = initialBytes?.length ?? 0
    if (expectedSize !== undefined && firstLen > expectedSize) {
      return { ok: false, error: { code: 'bot/invalid', message: 'Upload chunk exceeds expected size', details: {} } }
    }
    const reserveBytes = Math.max(firstLen, expectedSize ?? 0)
    // Require actual payload bytes before evicting another device's staged uploads so
    // a zero-byte `start` cannot grief other devices' pending attachments.
    if (!evictDiskStagedForQuota(reserveBytes, now, ownerId, firstLen > 0)) {
      return { ok: false, error: { code: 'bot/refused', message: 'Host upload buffer is full. Try again after pending sends finish.', details: {} } }
    }

    // Reserve the concurrency slot and disk quota synchronously before any await.
    const uploadId = randomUUID()
    const filePath = join(dir, `${uploadId}.bin`)
    const entry = {
      uploadId,
      kind,
      name,
      mediaType,
      expectedSize,
      reservedBytes: reserveBytes,
      maxBytes,
      path: filePath,
      handle: null,
      offset: 0,
      ownerId,
      createdAt: now,
      updatedAt: now,
      busy: true,
      aborted: false,
      inflightOp: null,
    }
    inFlight.set(uploadId, entry)

    const op = (async () => {
      await ensureDir()
      if (disposed || entry.aborted) return
      const handle = await open(filePath, 'wx', 0o600)
      entry.handle = handle
      if (disposed || entry.aborted) return
      if (firstLen > 0) {
        const ok = await writeAll(handle, initialBytes, 0, () => disposed || entry.aborted)
        if (ok) entry.offset = firstLen
      }
    })()
    entry.inflightOp = op.catch(() => {})
    try {
      await op
    } catch (error) {
      entry.inflightOp = null
      entry.busy = false
      await closeUpload(entry, true)
      throw error
    } finally {
      entry.inflightOp = null
      entry.busy = false
    }
    if (disposed || entry.aborted || inFlight.get(uploadId) !== entry) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/stale', message: 'Upload expired or not found. Send it again.', details: {} } }
    }
    return { ok: true, value: { uploadId, offset: entry.offset, chunkBytes: STAGE_CHUNK_BYTES, maxBytes, done: false } }
  }

  async function chunk(body = {}, meta = {}) {
    const now = Date.now()
    sweep(now)
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : ''
    const entry = inFlight.get(uploadId)
    if (entry === undefined) {
      return { ok: false, error: { code: 'bot/stale', message: 'Upload expired or not found. Send it again.', details: {} } }
    }
    const ownerId = resolveOwner(meta)
    if (!ownerMatches(entry, ownerId)) {
      return { ok: false, error: { code: 'bot/forbidden', message: 'Upload belongs to another device', details: {} } }
    }
    if (entry.busy) {
      return { ok: false, error: { code: 'bot/conflict', message: 'Upload chunk arrived out of order', details: { expectedOffset: entry.offset } } }
    }
    const offset = body.offset
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return { ok: false, error: { code: 'bot/invalid', message: 'Invalid upload offset', details: {} } }
    }
    if (offset !== entry.offset) {
      return { ok: false, error: { code: 'bot/conflict', message: 'Upload offset mismatch', details: { expectedOffset: entry.offset } } }
    }
    const extracted = extractChunkBytes(body, meta, entry.maxBytes)
    if (extracted.error) {
      return { ok: false, error: { ...extracted.error, details: {} } }
    }
    const bytes = extracted.bytes ?? Buffer.alloc(0)
    if (bytes.length === 0 && body.final !== true) {
      return { ok: false, error: { code: 'bot/invalid', message: 'Empty upload chunk', details: {} } }
    }
    const nextOffset = entry.offset + bytes.length
    if (nextOffset > entry.maxBytes || (entry.expectedSize !== undefined && nextOffset > entry.expectedSize)) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/refused', message: `This file is too large to send (max ${sizeLabel(entry.maxBytes)})`, details: {} } }
    }
    const additionalQuota = Math.max(0, nextOffset - Math.max(entry.offset, entry.reservedBytes ?? 0))
    if (additionalQuota > 0 && !evictDiskStagedForQuota(additionalQuota, now, ownerId, true)) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/refused', message: 'Host upload buffer is full. Try again after pending sends finish.', details: {} } }
    }

    entry.busy = true
    const writeOp = (async () => {
      if (bytes.length > 0) {
        if (entry.handle === null || entry.aborted || disposed) return
        const ok = await writeAll(entry.handle, bytes, entry.offset, () => disposed || entry.aborted)
        if (!ok) return
        entry.offset = nextOffset
        if (entry.offset > (entry.reservedBytes ?? 0)) entry.reservedBytes = entry.offset
      }
      entry.updatedAt = now
    })()
    entry.inflightOp = writeOp.catch(() => {})
    try {
      await writeOp
    } catch (error) {
      entry.inflightOp = null
      entry.busy = false
      await closeUpload(entry, true)
      throw error
    } finally {
      entry.inflightOp = null
      entry.busy = false
    }

    if (disposed || entry.aborted || inFlight.get(uploadId) !== entry) {
      await closeUpload(entry, true)
      return { ok: false, error: { code: 'bot/stale', message: 'Upload expired or not found. Send it again.', details: {} } }
    }
    if (body.final === true) {
      return finalizeUpload(entry, now)
    }
    return { ok: true, value: { uploadId, offset: entry.offset, done: false } }
  }

  async function finish(body = {}, meta = {}) {
    const now = Date.now()
    sweep(now)
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : ''
    const entry = inFlight.get(uploadId)
    if (entry === undefined) {
      return { ok: false, error: { code: 'bot/stale', message: 'Upload expired or not found. Send it again.', details: {} } }
    }
    const ownerId = resolveOwner(meta)
    if (!ownerMatches(entry, ownerId)) {
      return { ok: false, error: { code: 'bot/forbidden', message: 'Upload belongs to another device', details: {} } }
    }
    if (entry.busy) {
      return { ok: false, error: { code: 'bot/conflict', message: 'Upload is still receiving a chunk', details: { expectedOffset: entry.offset } } }
    }
    return finalizeUpload(entry, now)
  }

  async function abort(body = {}, meta = {}) {
    const ownerId = resolveOwner(meta)
    if (typeof body.uploadId === 'string' && body.uploadId !== '') {
      const entry = inFlight.get(body.uploadId)
      if (entry !== undefined && ownerMatches(entry, ownerId)) {
        await closeUpload(entry, true)
        return { ok: true, value: { aborted: true } }
      }
    }
    if (typeof body.id === 'string' && body.id !== '') {
      const img = staged.get(body.id)
      if (img !== undefined && ownerMatches(img, ownerId)) {
        staged.delete(body.id)
        img.dispose?.()
        return { ok: true, value: { aborted: true } }
      }
      const file = stagedFiles.get(body.id)
      if (file !== undefined && ownerMatches(file, ownerId)) {
        stagedFiles.delete(body.id)
        file.dispose?.()
        return { ok: true, value: { aborted: true } }
      }
    }
    return { ok: true, value: { aborted: false } }
  }

  /** Materializes a disk-backed staged image into base64 only at the moment `send` submits it. */
  async function loadStagedImage(entry) {
    if (typeof entry.data === 'string') return entry.data
    if (typeof entry.path === 'string') {
      const buf = await readFile(entry.path)
      return buf.toString('base64')
    }
    throw Object.assign(new Error('A photo did not arrive. Send it again.'), { code: 'bot/stale' })
  }

  async function dispose() {
    disposed = true
    for (const entry of Array.from(inFlight.values())) {
      await closeUpload(entry, true)
    }
    for (const entry of staged.values()) entry.dispose?.()
    for (const entry of stagedFiles.values()) entry.dispose?.()
    if (dirReady !== null) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  function disposeSync() {
    disposed = true
    for (const entry of inFlight.values()) {
      void entry.handle?.close?.().catch(() => {})
      entry.handle = null
    }
    inFlight.clear()
    if (dirReady !== null) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  return {
    start,
    chunk,
    finish,
    abort,
    sweep,
    loadStagedImage,
    ownerMatches,
    resolveOwner,
    dispose,
    disposeSync,
  }
}
