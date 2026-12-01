// Pure, zero-dependency fail-all diagnostics and repair planner for DSH v4 session logs.
//
// Operates strictly on persisted `session.v4.jsonl[.zstd]` buffers using Node built-ins
// (`node:zlib`, `node:fs`, `node:util`), without patching or importing DSH internals.
// Shared by the offline `ds-bot repair-session` CLI (which additionally gates every write
// through `@deepseek-ai/dsh-session-format-catalog`) and host-side read-only diagnostics.
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import * as zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50
const DICT_ID_BYTES = [0, 1, 2, 4]
const EVENT_FRAME_MAX_BYTES = 64 * 1024
const EVENT_FRAME_MAX_LINES = 256
const DELIVERY_ACCEPTED = 'session-log-deepseek/delivery-accepted'

const HEADER_REQUIRED_KEYS = ['type', 'version', 'id', 'createdAt', 'isSeeded', 'delegationDepth']
const HEADER_OPTIONAL_KEYS = ['cwd', 'parentSession', 'origin', 'agentPreset']
const HEADER_ALLOWED_KEYS = new Set([...HEADER_REQUIRED_KEYS, ...HEADER_OPTIONAL_KEYS])

const SURFACE_TYPES = new Set([
  'system/message',
  'user/message',
  'developer/message',
  'assistant/message',
  'tool/result',
])
const STEP_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'assistant/attempt',
])
const MOVE_FORBIDDEN_TYPES = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'session/end-seed',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'assistant/message',
  'assistant/attempt',
  'system/message',
  'developer/message',
  'tool/call',
  'request/header',
  'request/context',
  'tool/ptc-dispatch-start',
  'tool/ptc-dispatch',
  'llm/retry',
  'llm/retry-started',
])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)
}

/**
 * Detect DSH persistence / format corruption errors across live Error instances
 * and serialized RemoteError payloads.
 */
export function isCorruptSessionError(error) {
  if (error === undefined || error === null) return false
  if (error.name === 'SessionPersistenceCorruptionError' || error.name === 'SessionFormatError') return true
  if (error.code === 'session/log_unreadable') return true
  const message = String(error?.message ?? error)
  return /\bis corrupt\b|\bcorrupt session log\b|\bcorrupt Zstandard session log\b|\bSessionFormatError\b|\btool\/result is outside an open turn\b|\btool\/result does not match an open turn and step\b|\bhas seq gap\b/i.test(message)
}

/**
 * Extract the `(raw log: <path>)` annotation DSH includes on persistence corruption errors.
 */
export function extractRawLogPath(error) {
  const message = String(error?.message ?? error ?? '')
  const match = /\(raw log:\s*([^)\r\n]+)\)/.exec(message)
  const path = match?.[1]?.trim()
  return path && path.length > 0 ? path : undefined
}

// Node 22's zlib.zstdDecompressSync stops after the first concatenated frame and
// does not reject truncated frames, so split and validate RFC 8878 frame bounds
// explicitly before decompressing each frame.
function nextZstdFrame(bytes, start) {
  if (start + 4 > bytes.length) {
    throw new Error(`Truncated Zstandard frame header at byte ${start}.`)
  }
  const magic = bytes.readUInt32LE(start)
  if (((magic & ZSTD_SKIPPABLE_MASK) >>> 0) === ZSTD_SKIPPABLE_MAGIC) {
    if (start + 8 > bytes.length) {
      throw new Error(`Truncated Zstandard skippable frame at byte ${start}.`)
    }
    const end = start + 8 + bytes.readUInt32LE(start + 4)
    if (end > bytes.length) {
      throw new Error(`Truncated Zstandard skippable frame at byte ${start}.`)
    }
    return { skippable: true, end }
  }
  if (magic !== ZSTD_MAGIC) {
    throw new Error(`Invalid Zstandard frame magic at byte ${start}.`)
  }
  if (start + 5 > bytes.length) {
    throw new Error(`Truncated Zstandard frame descriptor at byte ${start}.`)
  }
  const descriptor = bytes[start + 4]
  if ((descriptor & 0x08) !== 0) {
    throw new Error(`Invalid Zstandard reserved header bit at byte ${start}.`)
  }
  const fcsFlag = (descriptor >>> 6) & 0x03
  const singleSegment = (descriptor & 0x20) !== 0
  const hasChecksum = (descriptor & 0x04) !== 0
  const dictIdBytes = DICT_ID_BYTES[descriptor & 0x03]
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag)
  let offset = start + 5 + (singleSegment ? 0 : 1) + dictIdBytes + fcsBytes
  if (offset > bytes.length) {
    throw new Error(`Truncated Zstandard frame header at byte ${start}.`)
  }
  for (;;) {
    if (offset + 3 > bytes.length) {
      throw new Error(`Truncated Zstandard block header at byte ${offset}.`)
    }
    const blockHeader = bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
    const lastBlock = (blockHeader & 0x01) === 1
    const blockType = (blockHeader >>> 1) & 0x03
    const blockSize = blockHeader >>> 3
    if (blockType === 3) {
      throw new Error(`Invalid Zstandard reserved block type at byte ${offset}.`)
    }
    const payloadSize = blockType === 1 ? 1 : blockSize
    offset += 3 + payloadSize
    if (offset > bytes.length) {
      throw new Error(`Truncated Zstandard block payload at byte ${offset - payloadSize}.`)
    }
    if (lastBlock) break
  }
  if (hasChecksum) {
    offset += 4
    if (offset > bytes.length) {
      throw new Error(`Truncated Zstandard frame checksum at byte ${start}.`)
    }
  }
  return { skippable: false, end: offset }
}

function splitZstdFrames(bytes) {
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.length === 0) throw new Error('Session log is empty.')
  const frames = []
  let offset = 0
  while (offset < view.length) {
    const { skippable, end } = nextZstdFrame(view, offset)
    if (!skippable) frames.push(view.subarray(offset, end))
    offset = end
  }
  return frames
}

export function decompressZstdFrames(bytes) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const frames = splitZstdFrames(bytes)
  return Buffer.concat(frames.map(frame => zlib.zstdDecompressSync(frame)))
}

export function isZstdBuffer(bytes) {
  if (!bytes || bytes.length < 4) return false
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = view.readUInt32LE(0)
  return magic === ZSTD_MAGIC || (((magic & ZSTD_SKIPPABLE_MASK) >>> 0) === ZSTD_SKIPPABLE_MAGIC)
}

/**
 * Decode physical `sourceEventSeqs` (expanding `[start, end]` runs) into a flat array.
 * Returns `{ values, error }` so callers can collect fail-all diagnostics without stopping.
 */
export function decodeSeqRanges(value, maxSeq) {
  if (!Array.isArray(value)) return { error: 'sourceEventSeqs must be an array' }
  const output = []
  let hasRange = false
  for (const entry of value) {
    if (!Array.isArray(entry)) {
      if (!isNonNegSafeInt(entry)) return { error: 'sourceEventSeqs member must be a non-negative integer' }
      output.push(entry)
      continue
    }
    if (entry.length !== 2) return { error: 'sourceEventSeqs range must be a [start, end] pair' }
    const [start, end] = entry
    if (!isNonNegSafeInt(start) || !isNonNegSafeInt(end) || start > end) {
      return { error: 'sourceEventSeqs range bounds are invalid' }
    }
    if (maxSeq !== undefined && (end >= maxSeq || end - start + 1 > maxSeq - output.length)) {
      return { error: 'sourceEventSeqs range exceeds its event seq' }
    }
    for (let current = start; current <= end; current += 1) output.push(current)
    hasRange = true
  }
  if (output.length === 0) return { error: 'sourceEventSeqs must be non-empty when present' }
  const seen = new Set()
  for (const seq of output) {
    if ((maxSeq !== undefined && seq >= maxSeq) || seen.has(seq)) {
      return { error: 'sourceEventSeqs must contain unique earlier seqs' }
    }
    seen.add(seq)
  }
  if (hasRange && output.some((seq, index) => index > 0 && seq <= output[index - 1])) {
    return { error: 'sourceEventSeqs ranges must be strictly increasing' }
  }
  return { values: output }
}

/**
 * Encode flat `sourceEventSeqs` using DSH's physical range compression:
 * strictly increasing runs of length >= 3 become `[start, end]`.
 */
export function encodeSeqRanges(values) {
  if (values.some((value, index) => index > 0 && value <= values[index - 1])) return [...values]
  const output = []
  for (let index = 0; index < values.length;) {
    const start = values[index]
    let end = start
    while (index + 1 < values.length && values[index + 1] === end + 1) {
      index += 1
      end += 1
    }
    output.push(end - start >= 2 ? [start, end] : start)
    if (end - start === 1) output.push(end)
    index += 1
  }
  return output
}

function decodePhysicalEventRow(raw, rowIndex, issues) {
  if (!isPlainObject(raw)) {
    issues.push({ code: 'row-invalid', seq: rowIndex, type: 'unknown', message: `event row ${rowIndex} must be a JSON object` })
    return { seq: rowIndex, type: 'unknown', time: 0, data: null }
  }
  if (typeof raw.type !== 'string' || !isNonNegSafeInt(raw.seq) || !isSafeInt(raw.time) || !Object.hasOwn(raw, 'data')) {
    issues.push({
      code: 'row-envelope-invalid',
      seq: isNonNegSafeInt(raw.seq) ? raw.seq : rowIndex,
      type: typeof raw.type === 'string' ? raw.type : 'unknown',
      message: `event row ${rowIndex} lacks required envelope fields`,
    })
  }
  if (raw.sourceEventSeqs === undefined) return raw
  const decoded = decodeSeqRanges(raw.sourceEventSeqs, isNonNegSafeInt(raw.seq) ? raw.seq : undefined)
  if (decoded.error !== undefined) {
    issues.push({
      code: 'source-event-seqs-invalid',
      seq: isNonNegSafeInt(raw.seq) ? raw.seq : rowIndex,
      type: typeof raw.type === 'string' ? raw.type : 'unknown',
      message: decoded.error,
    })
    return raw
  }
  return { ...raw, sourceEventSeqs: decoded.values }
}

function encodePhysicalEventRow(event) {
  if (event.sourceEventSeqs === undefined) return event
  return { ...event, sourceEventSeqs: encodeSeqRanges(event.sourceEventSeqs) }
}

/**
 * Parse a `.jsonl.zstd` or plain `.jsonl` session log buffer into its header,
 * raw header text, logical events, and any frame/envelope issues.
 */
export function parseSessionLogBuffer(buffer, { compressed } = {}) {
  const view = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  if (view.length === 0) throw new Error('Session log is empty.')
  const isCompressed = compressed ?? isZstdBuffer(view)
  const frameIssues = []
  let headerLineBuffer
  const eventBuffers = []
  let frameCount = 0

  if (isCompressed) {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
    }
    const frames = splitZstdFrames(view)
    frameCount = frames.length
    if (frames.length === 0) throw new Error('Session log contains no data frames.')
    headerLineBuffer = zlib.zstdDecompressSync(frames[0])
    const firstNewline = headerLineBuffer.indexOf(0x0a)
    if (firstNewline === -1) {
      throw new Error('Corrupt Zstandard session log: first frame is not newline-terminated.')
    }
    if (firstNewline !== headerLineBuffer.length - 1) {
      frameIssues.push({
        code: 'zstd-header-frame-multi-line',
        seq: -1,
        type: 'session',
        message: 'first Zstandard frame must contain only the single header line',
      })
      eventBuffers.push(headerLineBuffer.subarray(firstNewline + 1))
      headerLineBuffer = headerLineBuffer.subarray(0, firstNewline + 1)
    }
    for (let i = 1; i < frames.length; i += 1) {
      const plain = zlib.zstdDecompressSync(frames[i])
      if (plain.length > 0) eventBuffers.push(plain)
    }
  } else {
    const firstNewline = view.indexOf(0x0a)
    if (firstNewline === -1) throw new Error('Session log is missing a newline-terminated header.')
    headerLineBuffer = view.subarray(0, firstNewline + 1)
    if (firstNewline + 1 < view.length) eventBuffers.push(view.subarray(firstNewline + 1))
  }

  const decoder = new TextDecoder('utf-8', { fatal: true })
  const rawHeader = decoder.decode(headerLineBuffer.subarray(0, -1))
  let header
  try {
    header = JSON.parse(rawHeader)
  } catch {
    throw new Error('Corrupt session log: header line is not valid JSON.')
  }
  if (!isPlainObject(header) || header.type !== 'session') {
    throw new Error('Corrupt session log: first line is not a session header.')
  }

  const events = []
  let carry = ''
  for (const chunk of eventBuffers) {
    const text = carry + decoder.decode(chunk, { stream: true })
    const parts = text.split('\n')
    carry = parts.pop() ?? ''
    for (const line of parts) {
      if (line.length === 0) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        throw new Error(`Corrupt session log: unparsable JSON at event row ${events.length}.`)
      }
      events.push(decodePhysicalEventRow(parsed, events.length, frameIssues))
    }
  }
  carry += decoder.decode()
  if (carry.length > 0) {
    throw new Error('Session log ends with an incomplete record.')
  }

  return { header, rawHeader, events, compressed: isCompressed, frameCount, frameIssues }
}

/**
 * Serialize header + encoded physical rows into a multi-frame checksummed Zstandard
 * stream (Frame 0 = header line only; subsequent frames chunked by bytes and line count)
 * or plain JSONL.
 */
export function serializeSessionLogRows(rawHeader, rows, { compressed = true } = {}) {
  const headerBuf = Buffer.from(`${rawHeader}\n`, 'utf8')
  if (!compressed) {
    return Buffer.concat([headerBuf, ...rows.map(row => Buffer.from(`${JSON.stringify(row)}\n`, 'utf8'))])
  }
  if (typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const compress = buf => zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
  const frames = [compress(headerBuf)]
  let chunkLines = []
  let chunkBytes = 0
  const flush = () => {
    if (chunkLines.length === 0) return
    frames.push(compress(Buffer.from(chunkLines.join(''), 'utf8')))
    chunkLines = []
    chunkBytes = 0
  }
  for (const row of rows) {
    const line = `${JSON.stringify(row)}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (chunkLines.length > 0 && (chunkBytes + lineBytes > EVENT_FRAME_MAX_BYTES || chunkLines.length >= EVENT_FRAME_MAX_LINES)) {
      flush()
    }
    chunkLines.push(line)
    chunkBytes += lineBytes
  }
  flush()
  return Buffer.concat(frames)
}

export function serializeSessionLogBuffer(header, events, { compressed = true } = {}) {
  return serializeSessionLogRows(
    JSON.stringify(header),
    events.map(encodePhysicalEventRow),
    { compressed },
  )
}

function checkNotStartedRepair(event, data, message, callId) {
  const error = data.error
  if (!isPlainObject(error) || error.name !== 'ToolNotStartedError' || error.code !== 'TOOL_NOT_STARTED'
    || message.isError !== true || event.sourceEventSeqs !== undefined) {
    return false
  }
  const id = message.id
  if (typeof id !== 'string' || id.length === 0) return false
  if (id.startsWith(`forked-tool-result-${callId}-`)) return true
  const prefix = `interrupted-tool-result-${callId}-`
  if (!id.startsWith(prefix)) return false
  const suffix = id.slice(prefix.length)
  if (!/^(0|[1-9]\d*)$/.test(suffix) || !Number.isSafeInteger(Number(suffix))) return false
  const content = message.content
  return Array.isArray(content) && content.length === 1 && isPlainObject(content[0])
    && content[0].type === 'text'
    && content[0].text === 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.'
}

function checkForkResultId(event) {
  if (event.type !== 'tool/result' || !isPlainObject(event.data)) return undefined
  const { error, message } = event.data
  if (!isPlainObject(error) || error.code !== 'TOOL_NOT_STARTED'
    || !isPlainObject(message) || typeof message.id !== 'string'
    || !message.id.startsWith('forked-tool-result-')) return undefined
  const callId = isPlainObject(message.source) ? message.source.callId : undefined
  if (typeof callId !== 'string') return 'invalid V4 not-started fork result'
  const prefix = `forked-tool-result-${callId}-`
  if (!message.id.startsWith(prefix)) return 'invalid V4 not-started fork result'
  const suffix = message.id.slice(prefix.length)
  if (!/^(0|[1-9]\d*)$/.test(suffix)) return 'invalid V4 not-started fork result'
  const sequence = Number(suffix)
  const replacement = isPlainObject(event.surfaceOp) && event.surfaceOp.op === 'replace'
  if (replacement) {
    if (sequence >= event.seq || !Array.isArray(event.sourceEventSeqs)
      || event.sourceEventSeqs.length !== 1 || event.sourceEventSeqs[0] !== sequence) {
      return 'invalid V4 not-started fork result replacement seq'
    }
  } else if (sequence !== event.seq || event.sourceEventSeqs !== undefined || event.surfaceOp !== 'append') {
    return 'invalid V4 not-started fork result append seq'
  }
  return undefined
}

/**
 * Fail-all structural and lifecycle diagnostic validator for DSH v4 session logs.
 * Collects every violation across the full log instead of stopping at the first error.
 */
export function diagnoseV4Log(header, events, { frameIssues = [] } = {}) {
  const violations = [...frameIssues]
  const add = (code, seq, type, message) => {
    violations.push({ code, seq, type, message })
  }

  if (!isPlainObject(header) || header.type !== 'session' || header.version !== 4) {
    add('header-invalid', -1, 'session', `expected format v4 header, got version ${String(header?.version)}`)
    return { valid: false, violations }
  }
  for (const key of HEADER_REQUIRED_KEYS) {
    if (!Object.hasOwn(header, key)) add('header-missing-field', -1, 'session', `header lacks required field ${key}`)
  }
  for (const key of Object.keys(header)) {
    if (!HEADER_ALLOWED_KEYS.has(key)) add('header-unexpected-field', -1, 'session', `header has unexpected field ${key}`)
  }
  if (typeof header.id !== 'string' || header.id.length === 0) {
    add('header-invalid-id', -1, 'session', 'header id must be a nonempty string')
  }
  if (!isNonNegSafeInt(header.createdAt)) add('header-invalid-createdAt', -1, 'session', 'header createdAt must be a non-negative integer')
  if (!isNonNegSafeInt(header.delegationDepth)) add('header-invalid-delegationDepth', -1, 'session', 'header delegationDepth must be a non-negative integer')
  if (typeof header.isSeeded !== 'boolean') add('header-invalid-isSeeded', -1, 'session', 'header isSeeded must be boolean')

  // Build seq lookup so lifecycle & reference checks still run fail-all even if seq gaps exist.
  const eventBySeq = new Map()
  let lastInheritedMarker
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!isPlainObject(event) || typeof event.type !== 'string') {
      add('row-invalid', index, 'unknown', `row ${index} is not a valid event object`)
      continue
    }
    if (event.seq !== index) {
      add('seq-gap', isNonNegSafeInt(event.seq) ? event.seq : index, event.type, `row ${index} has seq gap (expected ${index}, got ${String(event.seq)})`)
    }
    if (isNonNegSafeInt(event.seq)) {
      if (eventBySeq.has(event.seq)) {
        add('seq-duplicate', event.seq, event.type, `duplicate seq ${event.seq}`)
      } else {
        eventBySeq.set(event.seq, event)
      }
    }
    if (event.type === 'session/end-seed' && isPlainObject(event.data) && event.data.inherited === true) {
      lastInheritedMarker = event.seq
    }
  }
  if (header.isSeeded && lastInheritedMarker === undefined) {
    add('seed-marker-missing', -1, 'session', 'seeded format v4 session lacks an inherited session/end-seed marker')
  }
  if (!header.isSeeded && lastInheritedMarker !== undefined) {
    add('seed-marker-unexpected', lastInheritedMarker, 'session/end-seed', 'unseeded format v4 session contains an inherited session/end-seed marker')
  }

  const orphanCompactions = new Set()
  let openCompactionStart
  for (const event of events) {
    if (event?.type === 'compaction/start') openCompactionStart = event.seq
    else if (event?.type === 'compaction/end') openCompactionStart = undefined
    else if (event?.type === 'session/end-seed') {
      if (openCompactionStart !== undefined) orphanCompactions.add(openCompactionStart)
      openCompactionStart = undefined
    }
  }

  const inheritedCut = lastInheritedMarker ?? 0
  let turn = null
  let step = null
  let nextTurn = 1
  let nextStep = 1
  let provider
  const surface = []
  let protectedHead
  let compaction
  const tools = new Map()
  const dispatches = new Map()
  const retries = []
  const startedRetries = new Set()
  const commands = new Set()
  const catalogChildIds = new Set()
  const catalogChildNames = new Set()

  const foldSurface = (event) => {
    if (!SURFACE_TYPES.has(event.type)) return
    if (event.type === 'system/message' && surface.length > 0 && protectedHead === undefined) {
      add('surface-system-head', event.seq, event.type, 'system/message requires a protected first surface head')
    }
    if (event.surfaceOp === 'append') {
      if (event.type === 'system/message' && surface.length === 0) protectedHead = event.seq
      surface.push(event.seq)
      return
    }
    if (!isPlainObject(event.surfaceOp) || event.surfaceOp.op !== 'replace') {
      add('surface-op-invalid', event.seq, event.type, `${event.type} has invalid surfaceOp`)
      return
    }
    const { startSeq, endSeq } = event.surfaceOp
    if (!isNonNegSafeInt(startSeq) || startSeq >= event.seq || !isNonNegSafeInt(endSeq) || endSeq >= event.seq) {
      add('surface-replace-range', event.seq, event.type, `${event.type} replacement range must name earlier events`)
      return
    }
    const first = surface.indexOf(startSeq)
    const last = surface.indexOf(endSeq)
    if (first < 0 || last < first) {
      add('surface-replace-range', event.seq, event.type, `${event.type} replacement range [${startSeq}, ${endSeq}] is not on the current surface`)
      return
    }
    const removed = surface.slice(first, last + 1)
    const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    if (removed.some(seq => !sources.includes(seq))) {
      add('surface-replace-sources', event.seq, event.type, 'replacement sourceEventSeqs omit a shadowed surface node')
    }
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      if (event.type !== 'system/message' || removed.length !== 1) {
        add('surface-replace-protected-head', event.seq, event.type, 'surface replacement cannot shadow the protected system head')
      } else {
        protectedHead = event.seq
      }
    }
    surface.splice(first, removed.length, event.seq)
  }

  const checkCompactionSpan = (event, data) => {
    const range = data.shadowedRange
    const seqs = data.shadowedSeqs
    if (!isPlainObject(range) || !Array.isArray(seqs)) {
      add('compaction-span', event.seq, event.type, `${event.type} requires shadowedRange and shadowedSeqs`)
      return
    }
    const start = surface.indexOf(range.start)
    const end = surface.indexOf(range.end)
    if (start < 0 || end < start || !isDeepStrictEqual(surface.slice(start, end + 1), seqs)) {
      add('compaction-span', event.seq, event.type, `${event.type} shadowedSeqs do not name an exact current surface span`)
    }
    if (protectedHead !== undefined && seqs.includes(protectedHead)) {
      add('compaction-protected-head', event.seq, event.type, 'compaction cannot shadow the protected system head')
    }
  }

  for (const event of events) {
    if (!isPlainObject(event) || typeof event.type !== 'string') continue
    const data = event.data

    if (event.sourceEventSeqs !== undefined) {
      if (!Array.isArray(event.sourceEventSeqs) || event.sourceEventSeqs.length === 0) {
        add('source-event-seqs-invalid', event.seq, event.type, 'sourceEventSeqs must be a non-empty array')
      } else {
        const seen = new Set()
        for (const sourceSeq of event.sourceEventSeqs) {
          if (!isNonNegSafeInt(sourceSeq) || sourceSeq >= event.seq || seen.has(sourceSeq)) {
            add('source-event-seqs-invalid', event.seq, event.type, `sourceEventSeqs contains invalid or duplicate seq ${String(sourceSeq)}`)
            break
          }
          seen.add(sourceSeq)
        }
      }
    }

    if (event.type === DELIVERY_ACCEPTED && isPlainObject(data)) {
      const ver = data.sessionFormatVersion === undefined ? 0 : data.sessionFormatVersion
      if (ver === 4) {
        if (!isNonNegSafeInt(data.throughSeq) || data.throughSeq >= event.seq) {
          add('delivery-through-seq', event.seq, event.type, 'delivery throughSeq must precede its marker')
        }
        if (event.seq >= inheritedCut && data.sessionId !== header.id) {
          add('delivery-session-id', event.seq, event.type, 'current-generation delivery marker names the wrong Session')
        }
      }
    }

    if (event.type === 'subagent/catalog' && event.seq >= inheritedCut && isPlainObject(data)) {
      if (typeof data.childId === 'string') {
        if (catalogChildIds.has(data.childId)) add('catalog-duplicate-child', event.seq, event.type, `duplicate catalog child ${data.childId}`)
        catalogChildIds.add(data.childId)
      }
      if (typeof data.name === 'string') {
        if (catalogChildNames.has(data.name)) add('catalog-duplicate-name', event.seq, event.type, `duplicate catalog child name ${data.name}`)
        catalogChildNames.add(data.name)
      }
    }

    if (event.type === 'image/offload') {
      if (!isPlainObject(data) || !Array.isArray(data.targets) || data.targets.length === 0) {
        add('image-offload-invalid', event.seq, event.type, 'image/offload requires nonempty targets')
      } else {
        const seenTargets = new Set()
        const surfaceSet = new Set(surface)
        for (const target of data.targets) {
          if (!isPlainObject(target) || !isNonNegSafeInt(target.seq) || !Array.isArray(target.imageIndexes) || target.imageIndexes.length === 0) {
            add('image-offload-invalid', event.seq, event.type, 'image/offload target is malformed')
            continue
          }
          if (seenTargets.has(target.seq)) {
            add('image-offload-duplicate', event.seq, event.type, `image/offload duplicate target seq ${target.seq}`)
          }
          seenTargets.add(target.seq)
          if (!surfaceSet.has(target.seq)) {
            add('image-offload-not-on-surface', event.seq, event.type, `image/offload target seq ${target.seq} is not a current surface node`)
          } else {
            const targetEvent = eventBySeq.get(target.seq)
            if (targetEvent?.type !== 'user/message' && targetEvent?.type !== 'tool/result') {
              add('image-offload-target-type', event.seq, event.type, `image/offload target seq ${target.seq} must be user/message or tool/result`)
            }
          }
        }
      }
    }

    const forkError = checkForkResultId(event)
    if (forkError !== undefined) add('fork-result-invalid', event.seq, event.type, forkError)

    if (!isPlainObject(data)) {
      foldSurface(event)
      continue
    }

    if (STEP_EVENT_TYPES.has(event.type)) {
      if (turn === null || step === null || data.turn !== turn || data.step !== step) {
        add('step-mismatch', event.seq, event.type, `${event.type} does not match an open turn and step`)
      }
    }
    if (event.type.startsWith('turn/') && compaction !== undefined && !orphanCompactions.has(compaction.seq)) {
      add('turn-crosses-compaction', event.seq, event.type, `${event.type} crosses an open compaction`)
    }

    foldSurface(event)

    switch (event.type) {
      case 'turn/start':
        if (turn !== null || data.turn !== nextTurn) {
          add('turn-start-invalid', event.seq, event.type, `turn/start does not open expected turn ${nextTurn}`)
        }
        turn = typeof data.turn === 'number' ? data.turn : nextTurn
        nextStep = 1
        tools.clear()
        break
      case 'turn/end':
        if (turn === null || data.turn !== turn || step !== null) {
          add('turn-end-invalid', event.seq, event.type, 'turn/end does not match the open turn with no open step')
        }
        if (tools.size !== 0) {
          add('unresolved-tool-call', event.seq, event.type, `turn/end leaves unresolved tool call ${String(tools.keys().next().value)}`)
          tools.clear()
        }
        turn = null
        nextTurn += 1
        break
      case 'step/start':
        if (turn === null || data.turn !== turn || step !== null || data.step !== nextStep) {
          add('step-start-invalid', event.seq, event.type, 'step/start does not match the open turn and next step')
        }
        step = typeof data.step === 'number' ? data.step : nextStep
        break
      case 'step/end':
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          add('step-end-invalid', event.seq, event.type, 'step/end does not match an open turn and step')
        }
        if (tools.size !== 0) {
          add('unresolved-tool-call', event.seq, event.type, `step/end leaves unresolved tool call ${String(tools.keys().next().value)}`)
          tools.clear()
        }
        step = null
        nextStep += 1
        break
      case 'assistant/message': {
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          add('step-mismatch', event.seq, event.type, 'assistant/message does not match an open turn and step')
        }
        const content = isPlainObject(data.message) && Array.isArray(data.message.content) ? data.message.content : []
        for (const block of content) {
          if (!isPlainObject(block) || block.type !== 'tool-call') continue
          if (typeof block.id !== 'string' || block.id.length === 0) {
            add('tool-call-id-invalid', event.seq, event.type, 'assistant/message tool-call lacks id')
            continue
          }
          if (tools.has(block.id)) {
            add('tool-call-repeat', event.seq, event.type, `assistant/message repeats advertised tool call ${block.id}`)
          }
          tools.set(block.id, { name: block.name, arguments: block.arguments, started: false })
        }
        break
      }
      case 'tool/call': {
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          add('step-mismatch', event.seq, event.type, 'tool/call does not match an open turn and step')
        }
        const id = data.callId
        const pending = typeof id === 'string' ? tools.get(id) : undefined
        if (pending === undefined) {
          add('tool-lifecycle', event.seq, event.type, `tool/call ${String(id)} has no advertised tool lifecycle`)
        } else if (pending.started || pending.name !== data.name || pending.arguments !== data.arguments) {
          add('tool-lifecycle', event.seq, event.type, `tool/call ${id} does not match one advertised tool call`)
        } else {
          pending.started = true
        }
        break
      }
      case 'tool/result': {
        if (event.surfaceOp !== 'append') {
          if (turn === null) {
            add('tool-result-outside-turn', event.seq, event.type, 'tool/result is outside an open turn')
          }
          break
        }
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          add('tool-result-outside-step', event.seq, event.type, 'tool/result does not match an open turn and step')
          break
        }
        const message = isPlainObject(data.message) ? data.message : undefined
        const id = message?.toolCallId
        const pending = typeof id === 'string' ? tools.get(id) : undefined
        if (pending === undefined) {
          add('tool-result-unadvertised', event.seq, event.type, `tool/result ${String(id)} has no advertised tool lifecycle`)
        } else {
          if (!pending.started && !checkNotStartedRepair(event, data, message, id)) {
            add('tool-result-not-started', event.seq, event.type, `tool/result ${id} is not the exact TOOL_NOT_STARTED repair`)
          }
          tools.delete(id)
        }
        break
      }
      case 'developer/message': {
        if (data.headerSeq !== undefined) {
          const src = isNonNegSafeInt(data.headerSeq) && data.headerSeq < event.seq ? eventBySeq.get(data.headerSeq) : undefined
          if (src?.type !== 'request/header') {
            add('developer-header-seq', event.seq, event.type, 'developer/message headerSeq must reference an earlier request/header')
          }
        }
        break
      }
      case 'request/header':
        if (turn === null) add('outside-turn', event.seq, event.type, 'request/header is outside an open turn')
        if (isPlainObject(data.header) && isPlainObject(data.header.config)) {
          provider = data.header.config.provider
        }
        break
      case 'request/context':
        if (turn === null) add('outside-turn', event.seq, event.type, 'request/context is outside an open turn')
        break
      case 'tool/ptc-dispatch-start':
      case 'tool/ptc-dispatch': {
        if (turn === null) add('outside-turn', event.seq, event.type, `${event.type} is outside an open turn`)
        const id = data.subCallId
        const root = data.rootCallId
        const parent = data.parentCallId
        const existing = typeof id === 'string' ? dispatches.get(id) : undefined
        if (existing !== undefined && existing.data.rootCallId !== root) {
          add('ptc-dispatch', event.seq, event.type, 'PTC dispatch changes its rootCallId')
        }
        if (parent !== root && dispatches.get(parent)?.data?.rootCallId !== root) {
          add('ptc-dispatch', event.seq, event.type, 'PTC parentCallId does not belong to rootCallId')
        }
        if (event.type === 'tool/ptc-dispatch-start') {
          if (existing !== undefined) add('ptc-dispatch', event.seq, event.type, 'PTC dispatch repeats subCallId')
          else if (typeof id === 'string') dispatches.set(id, { data, settled: false })
        } else if (existing === undefined || existing.settled) {
          add('ptc-dispatch', event.seq, event.type, 'PTC dispatch has no unique start')
        } else {
          existing.settled = true
        }
        break
      }
      case 'llm/retry':
      case 'llm/retry-started': {
        const id = data.retryId
        const attempt = data.retry
        if (event.type === 'llm/retry-started') {
          const scheduled = retries.find(item => item.retryId === id && item.retry === attempt)
          if (scheduled === undefined || scheduled.turn !== data.turn || scheduled.step !== data.step) {
            add('llm-retry', event.seq, event.type, 'llm/retry-started pairs no prior scheduled attempt')
          } else {
            const key = JSON.stringify([id, attempt])
            if (startedRetries.has(key)) add('llm-retry', event.seq, event.type, 'llm/retry-started repeats one scheduled attempt')
            startedRetries.add(key)
          }
        } else {
          if (turn === null || data.turn !== turn || data.step !== (step ?? nextStep - 1) || data.provider !== provider) {
            add('llm-retry', event.seq, event.type, 'llm/retry does not match the current turn, step, and provider')
          }
          retries.push(data)
        }
        break
      }
      case 'session/title':
      case 'session/title-llm-request': {
        const refs = Array.isArray(data.messageSeqs) ? data.messageSeqs : null
        if (event.type === 'session/title') {
          if (!isPlainObject(data.source)) {
            add('title-source-invalid', event.seq, event.type, `session/title ${event.seq} source requires an object`)
          } else if (refs !== null && (refs.length === 0) !== (data.source.kind === 'user')) {
            add('title-manual-message-seqs', event.seq, event.type, `session/title ${event.seq} messageSeqs must be empty exactly for a user title`)
          }
        }
        if (refs === null) {
          add('title-message-seqs', event.seq, event.type, `${event.type} requires messageSeqs array`)
        } else {
          const seen = new Set()
          for (const seq of refs) {
            const src = isNonNegSafeInt(seq) && seq < event.seq ? eventBySeq.get(seq) : undefined
            if (seen.has(seq) || src?.type !== 'user/message' || src?.data?.source?.kind !== 'user') {
              add('title-message-seqs', event.seq, event.type, `${event.type} messageSeqs must cite distinct earlier human user/message events`)
              break
            }
            seen.add(seq)
          }
        }
        break
      }
      case 'command/run':
        if (typeof data.commandId === 'string') {
          if (commands.has(data.commandId)) add('command-duplicate', event.seq, event.type, `command/run repeats commandId ${data.commandId}`)
          commands.add(data.commandId)
        }
        break
      case 'command/done':
        if (!commands.has(data.commandId)) add('command-missing', event.seq, event.type, 'command/done has no prior command/run')
        if (data.sourceEventSeq !== undefined) {
          const src = isNonNegSafeInt(data.sourceEventSeq) && data.sourceEventSeq < event.seq ? eventBySeq.get(data.sourceEventSeq) : undefined
          if (data.kind !== 'success' || src === undefined || src.type === 'command/run' || src.type === 'command/done') {
            add('command-source-seq', event.seq, event.type, 'command/done has invalid sourceEventSeq')
          }
        }
        break
      case 'compaction/prune':
        checkCompactionSpan(event, data)
        break
      case 'compaction/start':
        if (compaction !== undefined) add('compaction-overlap', event.seq, event.type, 'compaction/start overlaps an open compaction')
        if ((data.turn === null ? null : data.turn) !== turn) add('compaction-turn', event.seq, event.type, 'compaction/start does not match the open turn')
        compaction = { id: data.compactionId, command: data.sourceCommandId, turn: data.turn ?? null, seq: event.seq, summarized: false }
        break
      case 'compaction/summary':
        checkCompactionSpan(event, data)
        if (compaction === undefined || compaction.id !== data.compactionId || compaction.command !== data.sourceCommandId) {
          add('compaction-unmatched', event.seq, event.type, 'compaction/summary has no matching compaction/start')
        } else if (compaction.turn !== turn) {
          add('compaction-turn', event.seq, event.type, 'compaction/summary does not match the open turn')
        } else if (compaction.summarized) {
          add('compaction-repeat', event.seq, event.type, 'compaction/summary repeats')
        } else {
          compaction.summarized = true
        }
        break
      case 'compaction/end':
        if (compaction === undefined || compaction.id !== data.compactionId || compaction.command !== data.sourceCommandId) {
          add('compaction-unmatched', event.seq, event.type, 'compaction/end has no matching compaction/start')
        } else {
          if (compaction.turn !== turn || data.turn !== compaction.turn) {
            add('compaction-turn', event.seq, event.type, 'compaction/end does not match its owner turn')
          }
          if (data.error === undefined && !compaction.summarized) {
            add('compaction-missing-summary', event.seq, event.type, 'successful compaction/end requires one summary')
          }
          compaction = undefined
        }
        break
      case 'user/message':
        if (event.surfaceOp !== 'append' && data.source?.kind === 'compact-checkpoint') {
          if (compaction === undefined || compaction.id !== data.source.compactionId || compaction.command !== data.source.sourceCommandId) {
            add('compaction-checkpoint', event.seq, event.type, 'compaction checkpoint has no matching compaction/start')
          }
        }
        break
      case 'session/end-seed':
        compaction = undefined
        break
    }
  }

  return { valid: violations.length === 0, violations }
}

function offloadImagesInContent(blocks, indexSet, counter) {
  let changed = false
  const next = blocks.map((block) => {
    if (!isPlainObject(block)) return block
    if (block.type === 'image') {
      const idx = counter.value
      counter.value += 1
      if (indexSet.has(idx) && block.offloaded !== true) {
        changed = true
        return { ...block, offloaded: true }
      }
      return block
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const child = offloadImagesInContent(block.content, indexSet, counter)
      if (child !== block.content) {
        changed = true
        return { ...block, content: child }
      }
    }
    return block
  })
  return changed ? next : blocks
}

export function deriveVisibleMessages(events) {
  const surface = []
  const messages = new Map()
  for (const event of events) {
    if (SURFACE_TYPES.has(event.type)) {
      const rawMessage = event.type === 'user/message' ? event.data : event.data?.message
      if (event.surfaceOp === 'append') {
        surface.push(event.seq)
        messages.set(event.seq, rawMessage)
      } else if (isPlainObject(event.surfaceOp) && event.surfaceOp.op === 'replace') {
        const first = surface.indexOf(event.surfaceOp.startSeq)
        const last = surface.indexOf(event.surfaceOp.endSeq)
        if (first < 0 || last < first) throw new Error(`deriveVisibleMessages: replacement at seq ${event.seq} is off-surface`)
        surface.splice(first, last - first + 1, event.seq)
        messages.set(event.seq, rawMessage)
      }
    } else if (event.type === 'image/offload' && Array.isArray(event.data?.targets)) {
      for (const target of event.data.targets) {
        if (!isPlainObject(target) || !isNonNegSafeInt(target.seq) || !Array.isArray(target.imageIndexes)) continue
        const current = messages.get(target.seq)
        if (!isPlainObject(current) || !Array.isArray(current.content)) continue
        const counter = { value: 0 }
        const indexSet = new Set(target.imageIndexes)
        const content = offloadImagesInContent(current.content, indexSet, counter)
        if (content !== current.content) messages.set(target.seq, { ...current, content })
      }
    }
  }
  return surface.map(seq => messages.get(seq))
}

function structuralReferencedSeqs(event) {
  const refs = []
  if (Array.isArray(event.sourceEventSeqs)) {
    for (const seq of event.sourceEventSeqs) if (isNonNegSafeInt(seq)) refs.push(seq)
  }
  if (isPlainObject(event.surfaceOp) && event.surfaceOp.op === 'replace') {
    if (isNonNegSafeInt(event.surfaceOp.startSeq)) refs.push(event.surfaceOp.startSeq)
    if (isNonNegSafeInt(event.surfaceOp.endSeq)) refs.push(event.surfaceOp.endSeq)
  }
  const data = event.data
  if (!isPlainObject(data)) return refs
  switch (event.type) {
    case 'compaction/prune':
    case 'compaction/summary':
      if (isPlainObject(data.shadowedRange)) {
        if (isNonNegSafeInt(data.shadowedRange.start)) refs.push(data.shadowedRange.start)
        if (isNonNegSafeInt(data.shadowedRange.end)) refs.push(data.shadowedRange.end)
      }
      if (Array.isArray(data.shadowedSeqs)) {
        for (const seq of data.shadowedSeqs) if (isNonNegSafeInt(seq)) refs.push(seq)
      }
      break
    case 'command/done':
      if (isNonNegSafeInt(data.sourceEventSeq)) refs.push(data.sourceEventSeq)
      break
    case 'developer/message':
      if (isNonNegSafeInt(data.headerSeq)) refs.push(data.headerSeq)
      break
    case 'session/title':
    case 'session/title-llm-request':
      if (Array.isArray(data.messageSeqs)) {
        for (const seq of data.messageSeqs) if (isNonNegSafeInt(seq)) refs.push(seq)
      }
      break
    case 'image/offload':
      if (Array.isArray(data.targets)) {
        for (const target of data.targets) {
          if (isPlainObject(target) && isNonNegSafeInt(target.seq)) refs.push(target.seq)
        }
      }
      break
  }
  return refs
}

function remapEvent(event, newSeq, mapping, survivingOldSeqs, movedPrefixChanges) {
  const mapRef = (oldSeq, label) => {
    if (!isNonNegSafeInt(oldSeq)) throw new Error(`${label} is not a non-negative integer`)
    const mapped = mapping.get(oldSeq)
    if (mapped === undefined) throw new Error(`${label} references unmapped seq ${oldSeq}`)
    if (mapped >= newSeq) throw new Error(`${label} mapped seq ${mapped} does not precede ${newSeq}`)
    return mapped
  }
  const mapList = (list, label) => {
    if (!Array.isArray(list)) throw new Error(`${label} must be an array`)
    return list.map(value => mapRef(value, label))
  }

  let data = event.data
  if (isPlainObject(data)) {
    switch (event.type) {
      case 'compaction/prune':
      case 'compaction/summary': {
        const range = data.shadowedRange
        data = {
          ...data,
          ...(isPlainObject(range)
            ? { shadowedRange: { ...range, start: mapRef(range.start, `${event.type} shadowedRange.start`), end: mapRef(range.end, `${event.type} shadowedRange.end`) } }
            : {}),
          ...(Array.isArray(data.shadowedSeqs)
            ? { shadowedSeqs: mapList(data.shadowedSeqs, `${event.type} shadowedSeqs`) }
            : {}),
        }
        break
      }
      case 'command/done':
        if (data.sourceEventSeq !== undefined) {
          data = { ...data, sourceEventSeq: mapRef(data.sourceEventSeq, 'command/done sourceEventSeq') }
        }
        break
      case 'developer/message':
        if (data.headerSeq !== undefined) {
          data = { ...data, headerSeq: mapRef(data.headerSeq, 'developer/message headerSeq') }
        }
        break
      case 'session/title':
      case 'session/title-llm-request':
        if (Array.isArray(data.messageSeqs)) {
          data = { ...data, messageSeqs: mapList(data.messageSeqs, `${event.type} messageSeqs`) }
        }
        break
      case 'image/offload':
        if (Array.isArray(data.targets)) {
          data = {
            ...data,
            targets: data.targets.map(target => (isPlainObject(target)
              ? { ...target, seq: mapRef(target.seq, 'image/offload target.seq') }
              : target)),
          }
        }
        break
      case DELIVERY_ACCEPTED: {
        const ver = data.sessionFormatVersion === undefined ? 0 : data.sessionFormatVersion
        if (ver === 4 && isNonNegSafeInt(data.throughSeq)) {
          if (movedPrefixChanges?.has(data.throughSeq)) {
            throw new Error('Cannot preserve a session-log delivery watermark inside a repaired block.')
          }
          let mapped = mapping.get(data.throughSeq)
          if (mapped === undefined && Array.isArray(survivingOldSeqs)) {
            // `throughSeq` is a monotonic prefix watermark: if the exact watermark seq was
            // dropped as an orphan, clamp to the nearest earlier surviving seq.
            for (let i = survivingOldSeqs.length - 1; i >= 0; i -= 1) {
              const candidateOld = survivingOldSeqs[i]
              if (candidateOld < data.throughSeq) {
                const candidateNew = mapping.get(candidateOld)
                if (candidateNew !== undefined && candidateNew < newSeq) {
                  mapped = candidateNew
                  break
                }
              }
            }
          }
          if (mapped === undefined || mapped >= newSeq) {
            throw new Error(`delivery-accepted throughSeq ${data.throughSeq} cannot be remapped before ${newSeq}`)
          }
          data = { ...data, throughSeq: mapped }
        }
        break
      }
      case 'tool/result': {
        const error = data.error
        const message = data.message
        if (isPlainObject(error) && error.code === 'TOOL_NOT_STARTED'
          && isPlainObject(message) && typeof message.id === 'string'
          && isPlainObject(message.source) && typeof message.source.callId === 'string') {
          const prefix = `forked-tool-result-${message.source.callId}-`
          if (message.id.startsWith(prefix)) {
            const suffix = message.id.slice(prefix.length)
            if (/^(0|[1-9]\d*)$/.test(suffix)) {
              const replacement = isPlainObject(event.surfaceOp) && event.surfaceOp.op === 'replace'
              const nextSuffix = replacement
                ? mapRef(Number(suffix), 'forked-tool-result replacement id')
                : newSeq
              data = { ...data, message: { ...message, id: `${prefix}${nextSuffix}` } }
            }
          }
        }
        break
      }
    }
  }

  const next = { ...event, seq: newSeq, data }
  if (event.sourceEventSeqs !== undefined) {
    next.sourceEventSeqs = mapList(event.sourceEventSeqs, `${event.type} sourceEventSeqs`)
  }
  if (isPlainObject(event.surfaceOp) && event.surfaceOp.op === 'replace') {
    next.surfaceOp = {
      ...event.surfaceOp,
      startSeq: mapRef(event.surfaceOp.startSeq, `${event.type} surfaceOp.startSeq`),
      endSeq: mapRef(event.surfaceOp.endSeq, `${event.type} surfaceOp.endSeq`),
    }
  }
  return next
}

function remapSequence(orderedEvents, movedPrefixChanges) {
  const mapping = new Map()
  const survivingOldSeqs = []
  for (let i = 0; i < orderedEvents.length; i += 1) {
    const oldSeq = orderedEvents[i].seq
    mapping.set(oldSeq, i)
    survivingOldSeqs.push(oldSeq)
  }
  return orderedEvents.map((event, newSeq) => remapEvent(event, newSeq, mapping, survivingOldSeqs, movedPrefixChanges))
}

function isPairedPrune(pruneEvent, resultEvent) {
  if (pruneEvent?.type !== 'compaction/prune' || resultEvent?.type !== 'tool/result') return false
  if (!isPlainObject(resultEvent.surfaceOp) || resultEvent.surfaceOp.op !== 'replace') return false
  const { startSeq, endSeq } = resultEvent.surfaceOp
  if (startSeq !== endSeq) return false
  const range = pruneEvent.data?.shadowedRange
  const seqs = pruneEvent.data?.shadowedSeqs
  return isPlainObject(range) && range.start === startSeq && range.end === endSeq
    && Array.isArray(seqs) && seqs.length === 1 && seqs[0] === startSeq
}

function isSafeToMoveInsideTurnEnd(event) {
  if (MOVE_FORBIDDEN_TYPES.has(event.type)) return false
  if (event.type === 'tool/result') return isPlainObject(event.surfaceOp) && event.surfaceOp.op === 'replace'
  if (SURFACE_TYPES.has(event.type)) return false
  return true
}

/**
 * Class A repair (#2469 / #2649): move out-of-turn `tool/result` replacements (and their
 * transitive prerequisite closure: paired `compaction/prune`, targeting `image/offload`,
 * and referenced inter-turn records) directly ahead of their preceding `turn/end`
 * without crossing any `session/end-seed` boundary. Unrelated inter-turn records stay in order.
 */
function applyMoveReplacementsBeforeTurnEnd(events) {
  const ordered = [...events]
  const prefixChanges = new Set()
  let movedBlocks = 0
  let movedCount = 0

  for (let i = 0; i < ordered.length; i += 1) {
    const ev = ordered[i]
    if (ev.type !== 'turn/end') continue

    let windowEnd = i + 1
    while (windowEnd < ordered.length
      && ordered[windowEnd].type !== 'turn/start'
      && ordered[windowEnd].type !== 'session/end-seed') {
      windowEnd += 1
    }

    const moveSet = new Set()
    for (let j = i + 1; j < windowEnd; j += 1) {
      const candidate = ordered[j]
      if (candidate.type === 'tool/result' && isPlainObject(candidate.surfaceOp) && candidate.surfaceOp.op === 'replace') {
        moveSet.add(j)
        if (j - 1 > i && isPairedPrune(ordered[j - 1], candidate)) {
          moveSet.add(j - 1)
        }
      }
    }
    if (moveSet.size === 0) continue

    const windowIndexBySeq = new Map()
    for (let j = i + 1; j < windowEnd; j += 1) {
      windowIndexBySeq.set(ordered[j].seq, j)
    }

    // Transitive prerequisite closure inside `(i, windowEnd)`.
    let changed = true
    while (changed) {
      changed = false
      for (const idx of Array.from(moveSet)) {
        const item = ordered[idx]
        for (const refSeq of structuralReferencedSeqs(item)) {
          const refIdx = windowIndexBySeq.get(refSeq)
          if (refIdx !== undefined && refIdx < idx && !moveSet.has(refIdx)) {
            moveSet.add(refIdx)
            changed = true
          }
        }
        if (isPlainObject(item.surfaceOp) && item.surfaceOp.op === 'replace') {
          const shadowed = new Set(Array.isArray(item.sourceEventSeqs) ? item.sourceEventSeqs : [item.surfaceOp.startSeq, item.surfaceOp.endSeq])
          for (let k = i + 1; k < idx; k += 1) {
            if (moveSet.has(k)) continue
            const earlier = ordered[k]
            if (earlier.type === 'image/offload' && Array.isArray(earlier.data?.targets)
              && earlier.data.targets.some(t => isPlainObject(t) && shadowed.has(t.seq))) {
              moveSet.add(k)
              changed = true
            } else if (earlier.type === 'compaction/prune' && Array.isArray(earlier.data?.shadowedSeqs)
              && earlier.data.shadowedSeqs.some(seq => shadowed.has(seq))) {
              moveSet.add(k)
              changed = true
            }
          }
        }
      }
    }

    let safe = true
    for (const idx of moveSet) {
      if (!isSafeToMoveInsideTurnEnd(ordered[idx])) {
        safe = false
        break
      }
    }
    if (!safe) continue

    const moved = []
    const stayed = []
    let maxMovedIdx = i
    for (let j = i + 1; j < windowEnd; j += 1) {
      if (moveSet.has(j)) {
        moved.push(ordered[j])
        maxMovedIdx = j
      } else {
        stayed.push(ordered[j])
      }
    }
    // Any prefix ending strictly before the last moved event had its membership altered.
    for (let j = i; j < maxMovedIdx; j += 1) {
      prefixChanges.add(ordered[j].seq)
    }

    ordered.splice(i, windowEnd - i, ...moved, ordered[i], ...stayed)
    movedBlocks += 1
    movedCount += moved.length
    i = windowEnd - 1
  }

  return { ordered, movedBlocks, movedCount, prefixChanges }
}

/**
 * Class B repair (#2666): drop orphan out-of-turn / out-of-step / unadvertised `tool/result`
 * records (and any exclusively dependent `compaction/prune`, replacement `tool/result`, or
 * empty `image/offload`), strip dropped orphan seqs from later `image/offload` targets and
 * `compaction/summary` / `compact-checkpoint` spans, and fail closed if any other surviving
 * event structurally references a dropped seq.
 */
function applyDropOrphanToolResults(events) {
  const dropIndices = new Set()
  let turn = null
  let step = null
  const tools = new Map()

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    const data = isPlainObject(ev.data) ? ev.data : {}
    if (ev.type === 'turn/start') {
      turn = data.turn ?? null
      step = null
      tools.clear()
    } else if (ev.type === 'turn/end') {
      turn = null
      step = null
      tools.clear()
    } else if (ev.type === 'step/start') {
      step = data.step ?? null
    } else if (ev.type === 'step/end') {
      step = null
      tools.clear()
    } else if (ev.type === 'assistant/message') {
      const content = isPlainObject(data.message) && Array.isArray(data.message.content) ? data.message.content : []
      for (const block of content) {
        if (isPlainObject(block) && block.type === 'tool-call' && typeof block.id === 'string') {
          tools.set(block.id, true)
        }
      }
    } else if (ev.type === 'tool/result') {
      if (ev.surfaceOp !== 'append') {
        if (turn === null) {
          dropIndices.add(i)
          if (i > 0 && isPairedPrune(events[i - 1], ev)) dropIndices.add(i - 1)
        }
      } else {
        const callId = isPlainObject(data.message) ? data.message.toolCallId : undefined
        const matchesStep = turn !== null && step !== null && data.turn === turn && data.step === step
        if (!matchesStep || typeof callId !== 'string' || !tools.has(callId)) {
          dropIndices.add(i)
        } else {
          tools.delete(callId)
        }
      }
    }
  }

  if (dropIndices.size === 0) return { surviving: events, droppedCount: 0, droppedOrphanToolResults: 0 }

  const droppedOrphanToolResults = [...dropIndices].filter(idx => events[idx].type === 'tool/result').length
  const droppedSeqs = new Set([...dropIndices].map(idx => events[idx].seq))

  // Transitively drop replacements (and their paired compaction/prune) that only rewrite a
  // dropped orphan tool/result.
  let expanded = true
  while (expanded) {
    expanded = false
    for (let i = 0; i < events.length; i += 1) {
      if (dropIndices.has(i)) continue
      const ev = events[i]
      if (ev.type === 'tool/result' && isPlainObject(ev.surfaceOp) && ev.surfaceOp.op === 'replace'
        && ev.surfaceOp.startSeq === ev.surfaceOp.endSeq && droppedSeqs.has(ev.surfaceOp.startSeq)) {
        dropIndices.add(i)
        droppedSeqs.add(ev.seq)
        if (i > 0 && !dropIndices.has(i - 1) && isPairedPrune(events[i - 1], ev)) {
          dropIndices.add(i - 1)
          droppedSeqs.add(events[i - 1].seq)
        }
        expanded = true
      } else if (ev.type === 'compaction/prune' && Array.isArray(ev.data?.shadowedSeqs)
        && ev.data.shadowedSeqs.length > 0 && ev.data.shadowedSeqs.every(seq => droppedSeqs.has(seq))) {
        dropIndices.add(i)
        droppedSeqs.add(ev.seq)
        expanded = true
      }
    }
  }

  // Track the original surface so compaction spans (`compaction/summary` and
  // `compact-checkpoint` replacements) that spanned across dropped orphans can be
  // tightened to their exact surviving surface endpoints.
  const origSurface = []
  const rewritten = []
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    let next = ev

    if (!dropIndices.has(i)) {
      if (ev.type === 'image/offload' && Array.isArray(ev.data?.targets)) {
        const keptTargets = ev.data.targets.filter(t => !isPlainObject(t) || !droppedSeqs.has(t.seq))
        if (keptTargets.length === 0) {
          dropIndices.add(i)
          droppedSeqs.add(ev.seq)
          continue
        }
        if (keptTargets.length !== ev.data.targets.length) {
          next = { ...ev, data: { ...ev.data, targets: keptTargets } }
        }
      } else if ((ev.type === 'compaction/summary' || ev.type === 'compaction/prune')
        && Array.isArray(ev.data?.shadowedSeqs)
        && ev.data.shadowedSeqs.some(seq => droppedSeqs.has(seq))) {
        const keptSeqs = ev.data.shadowedSeqs.filter(seq => !droppedSeqs.has(seq))
        if (keptSeqs.length === 0) {
          return {
            surviving: events,
            droppedCount: 0,
            droppedOrphanToolResults: 0,
            refusedReason: `${ev.type} at seq ${ev.seq} only shadowed dropped orphan events`,
          }
        }
        next = {
          ...ev,
          data: {
            ...ev.data,
            shadowedRange: { start: keptSeqs[0], end: keptSeqs[keptSeqs.length - 1] },
            shadowedSeqs: keptSeqs,
          },
        }
      } else if (ev.type === 'user/message' && isPlainObject(ev.surfaceOp) && ev.surfaceOp.op === 'replace'
        && ev.data?.source?.kind === 'compact-checkpoint'
        && Array.isArray(ev.sourceEventSeqs)
        && ev.sourceEventSeqs.some(seq => droppedSeqs.has(seq))) {
        const first = origSurface.indexOf(ev.surfaceOp.startSeq)
        const last = origSurface.indexOf(ev.surfaceOp.endSeq)
        if (first < 0 || last < first) {
          return {
            surviving: events,
            droppedCount: 0,
            droppedOrphanToolResults: 0,
            refusedReason: `compact-checkpoint at seq ${ev.seq} does not match an active surface range`,
          }
        }
        const survivingSpan = origSurface.slice(first, last + 1).filter(seq => !droppedSeqs.has(seq))
        const keptSources = ev.sourceEventSeqs.filter(seq => !droppedSeqs.has(seq))
        if (survivingSpan.length === 0 || keptSources.length === 0) {
          return {
            surviving: events,
            droppedCount: 0,
            droppedOrphanToolResults: 0,
            refusedReason: `compact-checkpoint at seq ${ev.seq} would have an empty replacement span`,
          }
        }
        next = {
          ...ev,
          surfaceOp: {
            ...ev.surfaceOp,
            startSeq: survivingSpan[0],
            endSeq: survivingSpan[survivingSpan.length - 1],
          },
          sourceEventSeqs: keptSources,
        }
      }
    }

    // Advance original surface mirror after computing pre-op spans.
    if (SURFACE_TYPES.has(ev.type)) {
      if (ev.surfaceOp === 'append') {
        origSurface.push(ev.seq)
      } else if (isPlainObject(ev.surfaceOp) && ev.surfaceOp.op === 'replace') {
        const first = origSurface.indexOf(ev.surfaceOp.startSeq)
        const last = origSurface.indexOf(ev.surfaceOp.endSeq)
        if (first >= 0 && last >= first) origSurface.splice(first, last - first + 1, ev.seq)
      }
    }

    if (!dropIndices.has(i)) {
      const refs = structuralReferencedSeqs(next)
      const hit = refs.find(seq => droppedSeqs.has(seq))
      if (hit !== undefined) {
        return {
          surviving: events,
          droppedCount: 0,
          droppedOrphanToolResults: 0,
          refusedReason: `surviving event ${next.type} at seq ${next.seq} references orphan seq ${hit}`,
        }
      }
      rewritten.push(next)
    }
  }

  return {
    surviving: rewritten,
    droppedCount: dropIndices.size,
    droppedOrphanToolResults,
  }
}

/**
 * Inspect and plan a strictly verified repair for one parsed V4 session log.
 * Never mutates caller input arrays or event objects.
 */
export function planSessionLogRepair(header, events, { frameIssues = [] } = {}) {
  const initial = diagnoseV4Log(header, events, { frameIssues })
  if (initial.valid) {
    return {
      status: 'ok',
      repaired: false,
      violations: [],
      events,
      movedBlocks: 0,
      movedCount: 0,
      droppedCount: 0,
      droppedOrphanToolResults: 0,
      seqGapFixed: false,
    }
  }

  if (initial.violations.some(v => v.code.startsWith('header-') || v.code === 'row-invalid' || v.code === 'row-envelope-invalid')) {
    return {
      status: 'unrepairable',
      repaired: false,
      violations: initial.violations,
      reason: 'session header or event envelope is invalid for format v4',
    }
  }

  let working = events
  let seqGapFixed = false
  const hasSeqGap = initial.violations.some(v => v.code === 'seq-gap' || v.code === 'seq-duplicate')
  if (hasSeqGap) {
    let strictlyIncreasing = true
    for (let i = 0; i < working.length; i += 1) {
      if (!isNonNegSafeInt(working[i]?.seq) || (i > 0 && working[i].seq <= working[i - 1].seq)) {
        strictlyIncreasing = false
        break
      }
    }
    if (!strictlyIncreasing) {
      return {
        status: 'unrepairable',
        repaired: false,
        violations: initial.violations,
        reason: 'event sequence numbers are not strictly increasing',
      }
    }
    try {
      working = remapSequence(working)
      seqGapFixed = true
    } catch (error) {
      return {
        status: 'unrepairable',
        repaired: false,
        violations: initial.violations,
        reason: `seq gap cannot be safely renumbered: ${error?.message ?? error}`,
      }
    }
  }

  const afterGapCheck = diagnoseV4Log(header, working)
  if (afterGapCheck.valid) {
    return {
      status: 'repairable',
      repaired: true,
      strategy: seqGapFixed ? 'renumber-seq-gap' : 'reframe-zstd',
      violations: initial.violations,
      events: working,
      movedBlocks: 0,
      movedCount: 0,
      droppedCount: 0,
      droppedOrphanToolResults: 0,
      seqGapFixed,
      eventCountBefore: events.length,
      eventCountAfter: working.length,
    }
  }

  // Class A: move out-of-turn tool/result replacement blocks ahead of their preceding turn/end.
  let originalMessages
  if (!seqGapFixed) {
    try {
      originalMessages = deriveVisibleMessages(working)
    } catch {
      originalMessages = undefined
    }
  }

  const moved = applyMoveReplacementsBeforeTurnEnd(working)
  let candidate = working
  const movedBlocks = moved.movedBlocks
  const movedCount = moved.movedCount
  if (movedCount > 0) {
    try {
      candidate = remapSequence(moved.ordered, moved.prefixChanges)
    } catch (error) {
      return {
        status: 'unrepairable',
        repaired: false,
        violations: initial.violations,
        reason: `remapping moved replacement block failed: ${error?.message ?? error}`,
      }
    }
    const afterMoveCheck = diagnoseV4Log(header, candidate)
    if (afterMoveCheck.valid) {
      if (!seqGapFixed && originalMessages !== undefined) {
        let repairedMessages
        try {
          repairedMessages = deriveVisibleMessages(candidate)
        } catch (error) {
          return {
            status: 'unrepairable',
            repaired: false,
            violations: initial.violations,
            reason: `repaired messages could not be derived: ${error?.message ?? error}`,
          }
        }
        if (!isDeepStrictEqual(originalMessages, repairedMessages)) {
          return {
            status: 'unrepairable',
            repaired: false,
            violations: initial.violations,
            reason: 'moving replacement blocks altered derived model-visible messages',
          }
        }
      }
      return {
        status: 'repairable',
        repaired: true,
        strategy: seqGapFixed ? 'renumber-and-move-replacements' : 'move-replacements-before-turn-end',
        violations: initial.violations,
        events: candidate,
        movedBlocks,
        movedCount,
        droppedCount: 0,
        droppedOrphanToolResults: 0,
        seqGapFixed,
        eventCountBefore: events.length,
        eventCountAfter: candidate.length,
      }
    }
  }

  // Class B: drop remaining orphan out-of-turn / out-of-step tool/result rows (#2666).
  const dropped = applyDropOrphanToolResults(candidate)
  if (dropped.droppedCount > 0) {
    let finalEvents
    try {
      finalEvents = remapSequence(dropped.surviving)
    } catch (error) {
      return {
        status: 'unrepairable',
        repaired: false,
        violations: initial.violations,
        reason: `remapping after dropping orphan tool/result rows failed: ${error?.message ?? error}`,
      }
    }
    const afterDropCheck = diagnoseV4Log(header, finalEvents)
    if (afterDropCheck.valid) {
      return {
        status: 'repairable',
        repaired: true,
        strategy: movedCount > 0 ? 'move-replacements-and-drop-orphans' : 'drop-orphan-tool-results',
        violations: initial.violations,
        events: finalEvents,
        movedBlocks,
        movedCount,
        droppedCount: dropped.droppedCount,
        droppedOrphanToolResults: dropped.droppedOrphanToolResults,
        seqGapFixed,
        eventCountBefore: events.length,
        eventCountAfter: finalEvents.length,
      }
    }
    return {
      status: 'unrepairable',
      repaired: false,
      violations: afterDropCheck.violations,
      reason: `remaining violations after repair attempt: ${afterDropCheck.violations[0]?.message ?? 'unknown'}`,
    }
  }

  return {
    status: 'unrepairable',
    repaired: false,
    violations: afterGapCheck.violations,
    reason: dropped.refusedReason ?? afterGapCheck.violations[0]?.message ?? 'corrupt session log cannot be safely repaired',
  }
}

/**
 * Summarize fail-all violations concisely by code for host warnings and CLI output.
 */
export function summarizeViolations(violations = []) {
  if (!Array.isArray(violations) || violations.length === 0) return 'none'
  const counts = new Map()
  for (const v of violations) {
    const key = v?.code || 'unknown'
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts.entries()].map(([code, count]) => `${count}x ${code}`).join(', ')
}

/**
 * Read-only fail-all inspection of a persisted v4 session log file on disk.
 * Never modifies the file or any sibling files.
 */
export async function inspectSessionLogFile(logPath) {
  let originalBytes
  try {
    originalBytes = await readFile(logPath)
  } catch (error) {
    return {
      status: 'read-error',
      repaired: false,
      logPath,
      reason: error?.message ?? String(error),
      violations: [],
    }
  }
  let parsed
  try {
    parsed = parseSessionLogBuffer(originalBytes)
  } catch (error) {
    const message = error?.message ?? String(error)
    return {
      status: 'parse-error',
      repaired: false,
      logPath,
      reason: message,
      violations: [{ code: 'parse-error', seq: -1, type: 'session', message }],
    }
  }
  if (parsed.header.version !== 4) {
    return {
      status: 'unsupported-version',
      repaired: false,
      logPath,
      version: parsed.header.version,
      sessionId: parsed.header.id,
      violations: [],
      reason: `Session repair only supports v4 logs (got v${String(parsed.header.version)}).`,
    }
  }
  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  return {
    ...plan,
    logPath,
    compressed: parsed.compressed,
    sessionId: parsed.header.id,
    header: parsed.header,
    rawHeader: parsed.rawHeader,
    eventCount: parsed.events.length,
  }
}
