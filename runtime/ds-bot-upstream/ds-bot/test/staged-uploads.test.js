import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { createStagedUploads } from '../src/host/staged-uploads.js'
import { fileChunks } from '../src/shared/file-chunks.js'

const STAGED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

function decodeBase64(raw, maxBytes, { allowEmpty = true } = {}) {
  if (typeof raw !== 'string') return { invalid: true }
  if (raw === '') return allowEmpty ? { bytes: Buffer.alloc(0) } : { invalid: true }
  const bytes = Buffer.from(raw, 'base64')
  if (bytes.length > maxBytes) return { tooLarge: true }
  return { bytes }
}

function makeHarness() {
  const staged = new Map()
  const stagedFiles = new Map()
  const uploads = createStagedUploads({
    staged,
    stagedFiles,
    stagedTypes: STAGED_TYPES,
    uploadFileMax: 4 * 1024 * 1024,
    maxImageBytesOf: () => 2 * 1024 * 1024,
    sanitizeFileName: (name) => String(name ?? '').trim().replace(/[\\/\0]/g, '_'),
    decodeCanonicalBase64: decodeBase64,
    hasFileUploads: () => true,
    pruneStaged: () => {},
    sweepStaged: () => {},
  })
  return { staged, stagedFiles, uploads }
}

test('streaming disk-backed file upload writes chunks to disk, streams back out, and cleans up', async t => {
  const { stagedFiles, uploads } = makeHarness()
  t.after(() => uploads.dispose())

  const part1 = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 7) & 0xff)
  const part2 = Uint8Array.from({ length: 123_456 }, (_, i) => (i * 13 + 3) & 0xff)
  const total = part1.byteLength + part2.byteLength

  const started = await uploads.start(
    { kind: 'file', name: 'report.pdf', size: total },
    { deviceId: 'dev-a', binary: part1 },
  )
  assert.equal(started.ok, true)
  assert.equal(started.value.done, false)
  assert.equal(started.value.offset, part1.byteLength)

  // Another device cannot append to dev-a's upload.
  const hijacked = await uploads.chunk(
    { uploadId: started.value.uploadId, offset: part1.byteLength, final: true },
    { deviceId: 'dev-b', binary: part2 },
  )
  assert.equal(hijacked.ok, false)
  assert.equal(hijacked.error.code, 'bot/forbidden')

  // Wrong offset returns bot/conflict with expectedOffset.
  const badOffset = await uploads.chunk(
    { uploadId: started.value.uploadId, offset: 0 },
    { deviceId: 'dev-a', binary: part2 },
  )
  assert.equal(badOffset.ok, false)
  assert.equal(badOffset.error.code, 'bot/conflict')
  assert.equal(badOffset.error.details.expectedOffset, part1.byteLength)

  const finished = await uploads.chunk(
    { uploadId: started.value.uploadId, offset: part1.byteLength, final: true },
    { deviceId: 'dev-a', binary: part2 },
  )
  assert.equal(finished.ok, true)
  assert.equal(finished.value.done, true)
  assert.equal(finished.value.size, total)

  const entry = stagedFiles.get(finished.value.id)
  assert.ok(entry !== undefined)
  assert.equal(entry.bytes, undefined, 'disk-backed file must not buffer full bytes in RAM')
  assert.ok(typeof entry.path === 'string' && existsSync(entry.path))
  assert.equal(typeof entry.stream, 'function')

  const streamed = []
  for await (const chunk of entry.stream(new AbortController().signal)) {
    streamed.push(Buffer.from(chunk))
  }
  const reconstructed = Buffer.concat(streamed)
  assert.equal(reconstructed.length, total)
  assert.deepEqual(reconstructed.subarray(0, part1.byteLength), Buffer.from(part1))
  assert.deepEqual(reconstructed.subarray(part1.byteLength), Buffer.from(part2))

  // Abort cleans up the staged file immediately.
  const aborted = await uploads.abort({ id: finished.value.id }, { deviceId: 'dev-a' })
  assert.equal(aborted.ok, true)
  assert.equal(aborted.value.aborted, true)
  assert.equal(stagedFiles.has(finished.value.id), false)
})

test('1-RTT fast path stages small image and file in a single start call', async t => {
  const { staged, stagedFiles, uploads } = makeHarness()
  t.after(() => uploads.dispose())

  const imgBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const img = await uploads.start(
    { kind: 'image', mediaType: 'image/png', name: 'shot.png', size: imgBytes.byteLength, final: true },
    { deviceId: 'dev-1', binary: imgBytes },
  )
  assert.equal(img.ok, true)
  assert.equal(img.value.done, true)
  assert.equal(staged.get(img.value.id)?.data, Buffer.from(imgBytes).toString('base64'))

  const txtBytes = new TextEncoder().encode('hello world')
  const file = await uploads.start(
    { kind: 'file', name: 'note.txt', size: txtBytes.byteLength, final: true },
    { deviceId: 'dev-1', binary: txtBytes },
  )
  assert.equal(file.ok, true)
  assert.equal(file.value.done, true)
  assert.deepEqual(stagedFiles.get(file.value.id)?.bytes, Buffer.from(txtBytes))
})

test('multi-chunk disk-backed image loads lazily into base64 and cleans up on dispose', async t => {
  const { staged, uploads } = makeHarness()
  t.after(() => uploads.dispose())

  const a = Uint8Array.from({ length: 100_000 }, (_, i) => i & 0xff)
  const b = Uint8Array.from({ length: 50_000 }, (_, i) => (i + 7) & 0xff)
  const started = await uploads.start(
    { kind: 'image', mediaType: 'image/jpeg', name: 'photo.jpg', size: a.byteLength + b.byteLength },
    { deviceId: 'dev-1', binary: a },
  )
  assert.equal(started.ok, true)
  const done = await uploads.chunk(
    { uploadId: started.value.uploadId, offset: a.byteLength, final: true },
    { deviceId: 'dev-1', binary: b },
  )
  assert.equal(done.ok, true)
  const entry = staged.get(done.value.id)
  assert.equal(entry.data, undefined)
  assert.ok(typeof entry.path === 'string' && existsSync(entry.path))
  const loaded = await uploads.loadStagedImage(entry)
  assert.equal(loaded, Buffer.concat([Buffer.from(a), Buffer.from(b)]).toString('base64'))
})

test('fileChunks pipelines binary chunks in order and reports progress without base64', async () => {
  const total = 1024 * 1024 + 321
  const source = Uint8Array.from({ length: total }, (_, i) => (i * 29 + 5) & 0xff)
  const chunkSize = 256 * 1024
  let maxConcurrent = 0
  let inFlight = 0
  const progress = []

  const callBinary = async (_endpoint, payload) => {
    assert.equal(payload.binary, true)
    inFlight += 1
    if (inFlight > maxConcurrent) maxConcurrent = inFlight
    await new Promise(resolve => setTimeout(resolve, 10))
    inFlight -= 1
    const offset = payload.offset
    const end = Math.min(total, offset + chunkSize)
    return {
      value: {
        name: 'data.bin',
        mime: 'application/octet-stream',
        size: total,
        version: 'v1',
        nextOffset: end,
        done: end === total,
      },
      binary: source.subarray(offset, end),
    }
  }

  const out = []
  for await (const part of fileChunks(() => { throw new Error('should use callBinary') }, { attachmentId: 'a1' }, {
    callBinary,
    pipeline: 2,
    onProgress: (loaded, size) => progress.push([loaded, size]),
  })) {
    out.push(part.data)
  }

  const joined = Buffer.concat(out.map(c => Buffer.from(c)))
  assert.deepEqual(joined, Buffer.from(source))
  assert.equal(maxConcurrent, 2, 'should keep 2 chunks in flight to hide relay RTT')
  assert.deepEqual(progress.at(-1), [total, total])
})

test('concurrent start burst respects STAGE_MAX_IN_FLIGHT and abort during chunk never commits ghost entry', async t => {
  const { stagedFiles, uploads } = makeHarness()
  t.after(() => uploads.dispose())

  // 10 simultaneous starts must admit at most 6 in-flight uploads (no TOCTOU bypass).
  const firstChunk = Uint8Array.from({ length: 16 * 1024 }, (_, i) => i & 0xff)
  const starts = await Promise.all(Array.from({ length: 10 }, (_, idx) =>
    uploads.start({ kind: 'file', name: `f-${idx}.bin`, size: 64 * 1024 }, { deviceId: 'dev-burst', binary: firstChunk }),
  ))
  const admitted = starts.filter(r => r.ok)
  const rejected = starts.filter(r => !r.ok)
  assert.equal(admitted.length, 6)
  assert.equal(rejected.length, 4)
  assert.ok(rejected.every(r => r.error.code === 'bot/busy'))

  // Abort racing with final chunk must never leave a ghost staged entry.
  const target = admitted[0].value.uploadId
  const remaining = Uint8Array.from({ length: 48 * 1024 }, (_, i) => (i * 3) & 0xff)
  const [chunkRes, abortRes] = await Promise.all([
    uploads.chunk({ uploadId: target, offset: firstChunk.byteLength, final: true }, { deviceId: 'dev-burst', binary: remaining }),
    uploads.abort({ uploadId: target }, { deviceId: 'dev-burst' }),
  ])
  assert.equal(abortRes.ok, true)
  if (chunkRes.ok) {
    // If chunk won before abort ran, staged entry exists and its file on disk must exist.
    const entry = stagedFiles.get(chunkRes.value.id)
    assert.ok(entry !== undefined && existsSync(entry.path))
  } else {
    assert.equal(chunkRes.error.code, 'bot/stale')
    assert.equal(stagedFiles.size, 0)
  }
})

test('fileChunks aborts prefetched chunks when consumer breaks early', async () => {
  const total = 1024 * 1024
  const chunkSize = 256 * 1024
  const abortedOffsets = []
  const callBinary = async (_endpoint, payload, _bin, opts) => {
    const offset = payload.offset
    if (offset === 0) {
      return {
        value: { name: 'a.bin', mime: 'application/octet-stream', size: total, version: 'v1', nextOffset: chunkSize, done: false },
        binary: new Uint8Array(chunkSize),
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve({
          value: { name: 'a.bin', mime: 'application/octet-stream', size: total, version: 'v1', nextOffset: Math.min(total, offset + chunkSize), done: offset + chunkSize >= total },
          binary: new Uint8Array(Math.min(chunkSize, total - offset)),
        })
      }, 200)
      opts?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        abortedOffsets.push(offset)
        reject(new Error('aborted'))
      }, { once: true })
    })
  }

  for await (const part of fileChunks(() => { throw new Error('unused') }, { attachmentId: 'a1' }, { callBinary, pipeline: 2 })) {
    assert.equal(part.nextOffset, chunkSize)
    break
  }
  // Breaking after chunk 0 should not leak prefetched chunks (none started yet after first yield, or aborted if started).
  assert.equal(abortedOffsets.length, 0)

  // Now break after chunk 1 while chunk 2 & 3 are prefetched.
  let seen = 0
  for await (const part of fileChunks(() => { throw new Error('unused') }, { attachmentId: 'a1' }, { callBinary, pipeline: 2 })) {
    assert.ok(part.data.byteLength > 0)
    seen += 1
    if (seen === 2) break
  }
  assert.ok(abortedOffsets.length >= 1, `expected prefetched chunks to be aborted on early break, got ${JSON.stringify(abortedOffsets)}`)
})
