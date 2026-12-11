export const PROTOCOL_VERSION = 1
export const SLOT_BYTES = 16384
export const MAX_HEADER_BYTES = 32 * 1024 * 1024
export const MAX_SLOTS_BYTES = 32 * 1024 * 1024
export const MAX_INFLIGHT_CALLS = 128
export const MAX_INFLIGHT_INPUT_BYTES = 1024 * 1024
export const DEFAULT_HEAP_BYTES = 128 * 1024 * 1024
export const DEFAULT_STACK_BYTES = 1024 * 1024
export const DEFAULT_CPU_MS = 30_000
export const MAX_TIMER_DELAY_MS = 86_400_000
export const MAX_TIMERS = 256
export const IMAGE_DATA_PLACEHOLDER = '[image data omitted; pass this image block to image() to view it]'

const hasOwn = Object.prototype.hasOwnProperty

function isPlainImageBlock(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && value.type === 'image'
}

export function omitImageData(value) {
  const seen = new WeakMap()

  function walk(node) {
    if (node === null || typeof node !== 'object') return node
    if (seen.has(node)) return seen.get(node)

    if (Array.isArray(node)) {
      const out = []
      seen.set(node, out)
      for (let i = 0; i < node.length; i++) out.push(walk(node[i]))
      return out
    }

    if (node instanceof Error) return node

    const out = {}
    seen.set(node, out)
    const imageBlock = isPlainImageBlock(node)

    for (const key of Object.keys(node)) {
      const val = node[key]
      if (imageBlock && key === 'data' && typeof val === 'string') {
        out[key] = IMAGE_DATA_PLACEHOLDER
      } else if (imageBlock && key === 'source' && val !== null && typeof val === 'object' && !Array.isArray(val)) {
        const src = {}
        for (const sk of Object.keys(val)) {
          src[sk] = sk === 'data' && typeof val[sk] === 'string' ? IMAGE_DATA_PLACEHOLDER : walk(val[sk])
        }
        out[key] = src
      } else {
        out[key] = walk(val)
      }
    }
    return out
  }

  return walk(value)
}

function serializeValue(value, slotBytes, slots, buffers) {
  const ancestors = new Set()

  function walk(node, path, key) {
    if (node === null) return null

    const type = typeof node
    if (type === 'bigint') throw new TypeError('Cannot serialize BigInt value')
    if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined
    if (type === 'boolean') return node
    if (type === 'number') return Number.isFinite(node) ? node : null

    if (type === 'string') {
      if (slotBytes !== null && node.length * 3 >= slotBytes) {
        const bytes = Buffer.byteLength(node, 'utf8')
        if (bytes >= slotBytes) {
          const buf = Buffer.from(node, 'utf8')
          slots.push({ path: path.slice(), bytes: buf.length })
          buffers.push(buf)
          return null
        }
      }
      return node
    }

    if (ancestors.has(node)) throw new TypeError('Cannot serialize circular structure')
    ancestors.add(node)
    try {
      if (typeof node.toJSON === 'function') {
        const converted = node.toJSON(key)
        if (converted !== node) return walk(converted, path, key)
      }

      if (node instanceof Error) {
        const errObj = {
          name: typeof node.name === 'string' ? node.name : 'Error',
          message: typeof node.message === 'string' ? node.message : String(node.message ?? ''),
        }
        return walk(errObj, path, key)
      }

      if (Array.isArray(node)) {
        const out = []
        for (let i = 0; i < node.length; i++) {
          path.push(i)
          const item = walk(node[i], path, String(i))
          path.pop()
          out.push(item === undefined ? null : item)
        }
        return out
      }

      const out = {}
      const keys = Object.keys(node)
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        path.push(k)
        const prop = walk(node[k], path, k)
        path.pop()
        if (prop !== undefined) {
          Object.defineProperty(out, k, {
            value: prop,
            writable: true,
            enumerable: true,
            configurable: true,
          })
        }
      }
      return out
    } finally {
      ancestors.delete(node)
    }
  }

  return walk(value, [], '')
}

export function sanitizeForWire(value) {
  return serializeValue(value, null, null, null)
}

export function liftStringSlots(value, slotBytes = SLOT_BYTES) {
  const threshold = Number.isFinite(slotBytes) && slotBytes > 0 ? slotBytes : SLOT_BYTES
  const slots = []
  const buffers = []
  const skeleton = serializeValue(value, threshold, slots, buffers)
  return { skeleton, slots, buffers }
}

export function restoreStringSlots(skeleton, slots, buffers) {
  if (!slots || slots.length === 0) return skeleton
  if (!Array.isArray(buffers) || buffers.length !== slots.length) {
    throw new RangeError(`Slot buffer count mismatch: expected ${slots.length}, got ${buffers?.length ?? 0}`)
  }

  let root = skeleton
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]
    const str = buffers[i].toString('utf8')
    const path = slot.path
    if (!Array.isArray(path) || path.length === 0) {
      root = str
      continue
    }

    let cursor = root
    for (let j = 0; j < path.length - 1; j++) {
      const seg = path[j]
      if (cursor === null || typeof cursor !== 'object') {
        throw new TypeError(`Invalid slot path at segment ${j}: parent is not an object`)
      }
      if (!Array.isArray(cursor) && !hasOwn.call(cursor, seg)) {
        throw new TypeError(`Invalid slot path: missing own property "${String(seg)}"`)
      }
      cursor = cursor[seg]
    }

    if (cursor === null || typeof cursor !== 'object') {
      throw new TypeError('Invalid slot path: target container is not an object')
    }
    const leaf = path[path.length - 1]
    if (Array.isArray(cursor)) {
      cursor[leaf] = str
    } else {
      Object.defineProperty(cursor, leaf, {
        value: str,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
  }

  return root
}

export function encodeFrame(header, buffers = []) {
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
  if (headerBuf.length === 0 || headerBuf.length > MAX_HEADER_BYTES) {
    throw new RangeError(`Frame header size out of bounds: ${headerBuf.length} bytes`)
  }
  const lenBuf = Buffer.allocUnsafe(4)
  lenBuf.writeUInt32LE(headerBuf.length, 0)
  return buffers.length > 0 ? [lenBuf, headerBuf, ...buffers] : [lenBuf, headerBuf]
}

function validateSlots(rawSlots, maxSlotsBytes) {
  if (rawSlots === undefined) return { slots: [], totalBytes: 0 }
  if (!Array.isArray(rawSlots)) throw new TypeError('Frame header.slots must be an array')

  let totalBytes = 0
  for (let i = 0; i < rawSlots.length; i++) {
    const slot = rawSlots[i]
    if (slot === null || typeof slot !== 'object') throw new TypeError(`Invalid slot entry at index ${i}`)
    if (!Number.isSafeInteger(slot.bytes) || slot.bytes < 0) {
      throw new RangeError(`Invalid slot byte length at index ${i}`)
    }
    if (!Array.isArray(slot.path)) throw new TypeError(`Invalid slot path at index ${i}`)
    for (let j = 0; j < slot.path.length; j++) {
      const seg = slot.path[j]
      const validStr = typeof seg === 'string'
      const validIdx = typeof seg === 'number' && Number.isSafeInteger(seg) && seg >= 0
      if (!validStr && !validIdx) throw new TypeError(`Invalid slot path segment at [${i}][${j}]`)
    }
    totalBytes += slot.bytes
    if (totalBytes > maxSlotsBytes) {
      throw new RangeError(`Total slot bytes ${totalBytes} exceeds limit ${maxSlotsBytes}`)
    }
  }
  return { slots: rawSlots, totalBytes }
}

function resolveSlotTarget(header) {
  if (typeof header.slotTarget === 'string' && header.slotTarget.length > 0) return header.slotTarget
  if (hasOwn.call(header, 'payload')) return 'payload'
  if (hasOwn.call(header, 'value')) return 'value'
  if (hasOwn.call(header, 'content')) return 'content'
  return null
}

export function createFrameReader({
  maxHeaderBytes = MAX_HEADER_BYTES,
  maxSlotsBytes = MAX_SLOTS_BYTES,
  onFrame,
  onError,
} = {}) {
  let chunks = []
  let headOffset = 0
  let buffered = 0
  let state = 'len'
  let headerLen = 0
  let currentHeader = null
  let currentSlots = []
  let currentSlotIndex = 0
  let currentSlotBuffers = []
  let failed = false

  function consume(size) {
    if (size === 0) return Buffer.alloc(0)
    const first = chunks[0]
    const firstAvail = first.length - headOffset
    if (firstAvail >= size) {
      const slice = first.subarray(headOffset, headOffset + size)
      headOffset += size
      buffered -= size
      if (headOffset === first.length) {
        chunks.shift()
        headOffset = 0
      }
      return slice
    }

    const out = Buffer.allocUnsafe(size)
    let written = 0
    while (written < size) {
      const buf = chunks[0]
      const avail = buf.length - headOffset
      const take = Math.min(avail, size - written)
      buf.copy(out, written, headOffset, headOffset + take)
      written += take
      headOffset += take
      buffered -= take
      if (headOffset === buf.length) {
        chunks.shift()
        headOffset = 0
      }
    }
    return out
  }

  function fail(err) {
    if (failed) return
    failed = true
    chunks = []
    headOffset = 0
    buffered = 0
    if (typeof onError === 'function') onError(err)
  }

  function emitCurrentFrame() {
    const header = currentHeader
    const slots = currentSlots
    const slotBuffers = currentSlotBuffers

    state = 'len'
    headerLen = 0
    currentHeader = null
    currentSlots = []
    currentSlotIndex = 0
    currentSlotBuffers = []

    if (slots.length > 0) {
      const targetKey = resolveSlotTarget(header)
      if (targetKey !== null) {
        header[targetKey] = restoreStringSlots(header[targetKey], slots, slotBuffers)
      }
    }
    if (typeof onFrame === 'function') onFrame(header)
  }

  function drain() {
    while (!failed) {
      if (state === 'len') {
        if (buffered < 4) return
        const lenBuf = consume(4)
        headerLen = lenBuf.readUInt32LE(0)
        if (headerLen === 0 || headerLen > maxHeaderBytes) {
          fail(new RangeError(`Frame header length ${headerLen} exceeds limit ${maxHeaderBytes}`))
          return
        }
        state = 'header'
      }

      if (state === 'header') {
        if (buffered < headerLen) return
        const headerBuf = consume(headerLen)
        let parsed
        try {
          parsed = JSON.parse(headerBuf.toString('utf8'))
        } catch (err) {
          fail(new SyntaxError(`Malformed frame header JSON: ${err.message}`))
          return
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(new TypeError('Frame header must be a JSON object'))
          return
        }

        let validated
        try {
          validated = validateSlots(parsed.slots, maxSlotsBytes)
        } catch (err) {
          fail(err)
          return
        }

        currentHeader = parsed
        currentSlots = validated.slots
        currentSlotIndex = 0
        currentSlotBuffers = []

        if (currentSlots.length === 0) {
          try {
            emitCurrentFrame()
          } catch (err) {
            fail(err)
            return
          }
          continue
        }
        state = 'slots'
      }

      if (state === 'slots') {
        while (currentSlotIndex < currentSlots.length) {
          const needed = currentSlots[currentSlotIndex].bytes
          if (buffered < needed) return
          currentSlotBuffers.push(consume(needed))
          currentSlotIndex++
        }
        try {
          emitCurrentFrame()
        } catch (err) {
          fail(err)
          return
        }
      }
    }
  }

  return {
    push(chunk) {
      if (failed || !chunk || chunk.length === 0) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.length === 0) return
      chunks.push(buf)
      buffered += buf.length
      drain()
    },
    reset() {
      chunks = []
      headOffset = 0
      buffered = 0
      state = 'len'
      headerLen = 0
      currentHeader = null
      currentSlots = []
      currentSlotIndex = 0
      currentSlotBuffers = []
      failed = false
    },
  }
}
