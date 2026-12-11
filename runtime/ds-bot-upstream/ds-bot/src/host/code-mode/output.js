import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_SHARED_TEXT_BUDGET = 65536
export const DEFAULT_TOOL_ECHO_BUDGET = 32768
export const ECHO_MIN_BYTES = 1024
export const MAX_OUTPUT_ITEMS = 1024
export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024
export const MAX_SESSION_LOG_BYTES = 64 * 1024 * 1024

function sanitizeSegment(value, fallback = 'default') {
  const clean = String(value ?? '').replace(/[^a-zA-Z0-9._-]/g, '_')
  return clean || fallback
}

function sha1Hex(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function clampUtf8Head(buf, maxBytes) {
  let i = Math.min(Math.max(0, Math.floor(maxBytes)), buf.length)
  if (i >= buf.length) return buf.length
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1
  return i
}

function clampUtf8Tail(buf, minIndex) {
  let j = Math.max(0, Math.min(buf.length, Math.floor(minIndex)))
  while (j < buf.length && (buf[j] & 0xc0) === 0x80) j += 1
  return j
}

export function cutHeadTailUtf8(text, budgetBytes, pointer) {
  const str = String(text ?? '')
  const buf = Buffer.from(str, 'utf8')
  const totalBytes = buf.length
  const budget = Math.max(0, Math.floor(budgetBytes))
  if (totalBytes <= budget) return str
  if (budget === 0) return ''

  let cutBytes = totalBytes
  let headEnd = 0
  let tailStart = totalBytes
  let notice = ''

  for (let pass = 0; pass < 4; pass += 1) {
    notice = `[... ${cutBytes} bytes cut from the middle of ${totalBytes} bytes; full output: ${pointer}]`
    const noticeBytes = Buffer.byteLength(notice, 'utf8')
    const sepBytes = 4 // '\n\n' before and after notice
    if (budget <= noticeBytes + sepBytes) {
      if (budget >= noticeBytes) return notice
      const noticeBuf = Buffer.from(notice, 'utf8')
      return noticeBuf.subarray(0, clampUtf8Head(noticeBuf, budget)).toString('utf8')
    }
    const keepBytes = budget - noticeBytes - sepBytes
    const headBudget = Math.floor(keepBytes / 2)
    const tailBudget = keepBytes - headBudget
    headEnd = clampUtf8Head(buf, headBudget)
    tailStart = clampUtf8Tail(buf, totalBytes - tailBudget)
    if (headEnd > tailStart) tailStart = headEnd
    const nextCut = tailStart - headEnd
    if (nextCut === cutBytes) break
    cutBytes = nextCut
  }

  notice = `[... ${cutBytes} bytes cut from the middle of ${totalBytes} bytes; full output: ${pointer}]`
  const head = headEnd > 0 ? buf.subarray(0, headEnd).toString('utf8') : ''
  const tail = tailStart < totalBytes ? buf.subarray(tailStart).toString('utf8') : ''
  if (head && tail) return `${head}\n\n${notice}\n\n${tail}`
  if (head) return `${head}\n\n${notice}`
  if (tail) return `${notice}\n\n${tail}`
  return notice
}

export function formatExecuteValue(value) {
  if (!value || typeof value !== 'object') return String(value ?? '')
  const headerParts = [`exit ${value.exitCode ?? 'null'}`]
  if (value.signal) headerParts.push(`signal=${value.signal}`)
  if (value.timedOut) headerParts.push('timedOut=true')
  if (value.jobId) headerParts.push(`jobId=${value.jobId}`)
  if (value.cwd) headerParts.push(`cwd=${value.cwd}`)
  const header = headerParts.join(' ')
  const output = typeof value.output === 'string' ? value.output : ''
  const stderr = typeof value.stderr === 'string' ? value.stderr : ''
  if (output && stderr) return `${header}\n${output}\n[stderr]\n${stderr}`
  if (stderr) return `${header}\n[stderr]\n${stderr}`
  return `${header}\n${output}`
}

function collectStrings(value, out, seen) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen)
  } else {
    for (const entry of Object.values(value)) collectStrings(entry, out, seen)
  }
}

function safeJsonEncode(value, pretty = false) {
  const seen = new WeakSet()
  try {
    const encoded = JSON.stringify(
      value,
      (_key, item) => {
        if (typeof item === 'bigint') return item.toString()
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]'
          seen.add(item)
        }
        return item
      },
      pretty ? 2 : undefined,
    )
    return encoded ?? String(value)
  } catch {
    return String(value)
  }
}

export class ScriptOutputLedger {
  constructor({
    logDir,
    sessionId = 'session',
    callId = 'call',
    sharedTextBudget = DEFAULT_SHARED_TEXT_BUDGET,
    toolEchoBudget = DEFAULT_TOOL_ECHO_BUDGET,
    redact = text => text,
    maxSessionLogBytes = MAX_SESSION_LOG_BYTES,
  } = {}) {
    this.sharedTextBudget = Math.max(0, Math.floor(sharedTextBudget))
    this.toolEchoBudget = Math.max(0, Math.floor(toolEchoBudget))
    this.redact = typeof redact === 'function' ? redact : text => text
    this.maxSessionLogBytes = Math.max(0, Math.floor(maxSessionLogBytes))

    const safeSession = sanitizeSegment(sessionId, 'session')
    const safeCall = sanitizeSegment(callId, 'call')
    this.sessionLogDir = logDir ? join(logDir, safeSession) : null
    this.logPath = this.sessionLogDir ? join(this.sessionLogDir, `${safeCall}.log`) : null
    this.hasLog = false
    this.closed = false

    this.echoIndex = new Map()
    this.resultSeq = 0
    this.textCalls = 0
    this.textAfterCap = 0
    this.modelTextBytes = 0
    this.modelOutputCut = false
    this.unfilteredEchoBytes = 0
    this.totalOutputItems = 0
    this.totalOutputBytes = 0
    this.buffered = []
  }

  writeLogSection(header, body) {
    if (!this.logPath || !this.sessionLogDir) return
    if (!existsSync(this.sessionLogDir)) mkdirSync(this.sessionLogDir, { recursive: true })
    const safeHeader = this.redact(header)
    const safeBody = this.redact(body)
    const chunk = `## ${safeHeader}\n${safeBody}\n\n`
    appendFileSync(this.logPath, chunk, 'utf8')
    this.hasLog = true
    this.evictSessionLogs()
  }

  evictSessionLogs() {
    if (!this.sessionLogDir || !existsSync(this.sessionLogDir)) return
    let names
    try {
      names = readdirSync(this.sessionLogDir)
    } catch {
      return
    }
    const files = []
    let totalBytes = 0
    for (const name of names) {
      if (!name.endsWith('.log')) continue
      const fullPath = join(this.sessionLogDir, name)
      try {
        const info = statSync(fullPath)
        if (!info.isFile()) continue
        totalBytes += info.size
        const isActive = !this.closed && fullPath === this.logPath
        if (!isActive) files.push({ fullPath, size: info.size, mtimeMs: info.mtimeMs })
      } catch {
        // Ignore vanished files.
      }
    }
    if (totalBytes <= this.maxSessionLogBytes) return
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const file of files) {
      if (totalBytes <= this.maxSessionLogBytes) break
      try {
        unlinkSync(file.fullPath)
        totalBytes -= file.size
      } catch {
        // Ignore deletion race.
      }
    }
  }

  indexString(rawStr, handle) {
    const redacted = this.redact(rawStr)
    const bytes = Buffer.byteLength(redacted, 'utf8')
    if (bytes < ECHO_MIN_BYTES || bytes > MAX_OUTPUT_BYTES) return false
    const sha1 = sha1Hex(redacted)
    const key = `${bytes}:${sha1}`
    if (!this.echoIndex.has(key)) {
      this.echoIndex.set(key, { bytes, sha1, handle, budgetBytes: this.toolEchoBudget })
    }
    return true
  }

  recordNestedResult({ handle, toolName, label = '', value, readMeta } = {}) {
    const resolvedHandle = handle || `r${++this.resultSeq}`

    if (toolName === 'read') {
      const text = typeof value === 'string' ? value : ''
      const filePath = readMeta?.path || label || 'file'
      const lineCount = readMeta?.lineCount ?? (text ? text.split('\n').length : 0)
      const bytes = readMeta?.bytes ?? Buffer.byteLength(text, 'utf8')
      const heading = `${resolvedHandle} read${label ? ` ${label}` : ''} (${formatByteSize(bytes)})`
      this.writeLogSection(heading, `Read ${filePath}: ${lineCount} lines (${formatByteSize(bytes)}); file holds the bytes`)
      return { handle: resolvedHandle, indexed: 0, logPath: this.hasLog ? this.logPath : null }
    }

    const rawBody = typeof value === 'string' ? value : safeJsonEncode(value, true)
    const redactedBody = this.redact(rawBody)
    const bodyBytes = Buffer.byteLength(redactedBody, 'utf8')
    const heading = `${resolvedHandle} ${toolName}${label ? ` ${label}` : ''} (${formatByteSize(bodyBytes)})`
    this.writeLogSection(heading, redactedBody)

    const strings = []
    collectStrings(value, strings, new Set())
    let indexed = 0
    for (const candidate of strings) {
      if (this.indexString(candidate, resolvedHandle)) indexed += 1
    }
    if (value && typeof value === 'object' && 'exitCode' in value && typeof value.output === 'string') {
      if (this.indexString(formatExecuteValue(value), resolvedHandle)) indexed += 1
    }

    return { handle: resolvedHandle, indexed, logPath: this.hasLog ? this.logPath : null }
  }

  applyEchoCheckToString(str) {
    const redacted = this.redact(str)
    const bytes = Buffer.byteLength(redacted, 'utf8')
    if (bytes < ECHO_MIN_BYTES || bytes > MAX_OUTPUT_BYTES) return redacted
    const key = `${bytes}:${sha1Hex(redacted)}`
    const match = this.echoIndex.get(key)
    if (!match) return redacted
    if (bytes > match.budgetBytes) {
      const pointer = `## ${match.handle} in ${this.logPath ?? 'log'}`
      return cutHeadTailUtf8(redacted, match.budgetBytes, pointer)
    }
    this.unfilteredEchoBytes += bytes
    return redacted
  }

  applyEchoCheckDeep(value, seen = new WeakSet()) {
    if (typeof value === 'string') return this.applyEchoCheckToString(value)
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    if (Array.isArray(value)) return value.map(item => this.applyEchoCheckDeep(item, seen))
    const cloned = {}
    for (const [key, item] of Object.entries(value)) {
      cloned[key] = this.applyEchoCheckDeep(item, seen)
    }
    return cloned
  }

  formatTextValue(value, render, checkEcho) {
    if (render === 'execute') {
      const target = checkEcho ? this.applyEchoCheckDeep(value) : value
      return this.redact(formatExecuteValue(target))
    }
    if (typeof value === 'string') {
      return checkEcho ? this.applyEchoCheckToString(value) : this.redact(value)
    }
    const target = checkEcho ? this.applyEchoCheckDeep(value) : value
    return this.redact(safeJsonEncode(target, false))
  }

  admitText({ value, render } = {}) {
    this.textCalls += 1
    const textOrdinal = this.textCalls
    const fullOriginal = this.formatTextValue(value, render, false)

    if (this.modelOutputCut) {
      this.writeLogSection(`text ${textOrdinal}`, fullOriginal)
      this.textAfterCap += 1
      return { delivered: false, textOrdinal, logPath: this.hasLog ? this.logPath : null }
    }

    let rendered = this.formatTextValue(value, render, true)
    let renderedBytes = Buffer.byteLength(rendered, 'utf8')
    const remaining = Math.max(0, this.sharedTextBudget - this.modelTextBytes)

    if (renderedBytes > remaining) {
      this.writeLogSection(`text ${textOrdinal}`, fullOriginal)
      this.modelOutputCut = true
      const pointer = `## text ${textOrdinal} in ${this.logPath ?? 'log'}`
      rendered = remaining > 0
        ? cutHeadTailUtf8(rendered, remaining, pointer)
        : `[... ${renderedBytes} bytes cut from the middle of ${renderedBytes} bytes; full output: ${pointer}]`
      renderedBytes = Buffer.byteLength(rendered, 'utf8')
    }

    if (this.totalOutputItems >= MAX_OUTPUT_ITEMS || this.totalOutputBytes + renderedBytes > MAX_OUTPUT_BYTES) {
      this.writeLogSection(`text ${textOrdinal}`, fullOriginal)
      this.modelOutputCut = true
      this.textAfterCap += 1
      return { delivered: false, textOrdinal, reason: 'output-cap', logPath: this.hasLog ? this.logPath : null }
    }

    this.modelTextBytes += renderedBytes
    this.totalOutputItems += 1
    this.totalOutputBytes += renderedBytes
    const entry = { type: 'text', text: rendered }
    this.buffered.push(entry)
    return { delivered: true, entry }
  }

  admitImage(imageBlock) {
    if (!imageBlock || typeof imageBlock !== 'object' || !imageBlock.source) {
      return { delivered: false, reason: 'invalid-image' }
    }
    const estimatedBytes = typeof imageBlock.source?.data === 'string'
      ? Buffer.byteLength(imageBlock.source.data, 'utf8')
      : (typeof imageBlock.source?.bytes === 'number' ? imageBlock.source.bytes : 1024)
    if (this.totalOutputItems >= MAX_OUTPUT_ITEMS || this.totalOutputBytes + estimatedBytes > MAX_OUTPUT_BYTES) {
      return { delivered: false, reason: 'output-cap' }
    }
    const entry = {
      type: 'image',
      source: imageBlock.source,
      ...(imageBlock.path ? { path: imageBlock.path } : {}),
    }
    this.totalOutputItems += 1
    this.totalOutputBytes += estimatedBytes
    this.buffered.push(entry)
    return { delivered: true, entry }
  }

  admitNotify(message) {
    const text = this.redact(typeof message === 'string' ? message : safeJsonEncode(message, false))
    const bytes = Buffer.byteLength(text, 'utf8')
    if (this.totalOutputItems >= MAX_OUTPUT_ITEMS || this.totalOutputBytes + bytes > MAX_OUTPUT_BYTES) {
      return { delivered: false, reason: 'output-cap' }
    }
    const entry = { type: 'notify', text }
    this.totalOutputItems += 1
    this.totalOutputBytes += bytes
    this.buffered.push(entry)
    return { delivered: true, entry }
  }

  recordOverflowError(errorText) {
    const redacted = this.redact(String(errorText ?? ''))
    if (Buffer.byteLength(redacted, 'utf8') <= this.toolEchoBudget) return redacted
    this.writeLogSection('error', redacted)
    return cutHeadTailUtf8(redacted, this.toolEchoBudget, `## error in ${this.logPath ?? 'log'}`)
  }

  formatClosingLine({
    status = 'completed',
    elapsedMs = 0,
    dispatchedCalls = 0,
    settledCalls = 0,
    lastSettled = null,
    inFlightCalls = 0,
  } = {}) {
    const seconds = `${(Math.max(0, elapsedMs) / 1000).toFixed(1)} s`
    const logPart = this.hasLog && this.logPath ? `log: ${this.logPath}` : 'no log'

    if (status === 'completed') {
      const parts = [
        'Script completed',
        seconds,
        `${dispatchedCalls} ${dispatchedCalls === 1 ? 'call' : 'calls'}`,
      ]
      if (this.unfilteredEchoBytes > 0) {
        parts.push(`${(this.unfilteredEchoBytes / 1024).toFixed(1)} KiB passed through unfiltered`)
      }
      if (this.textAfterCap > 0) {
        parts.push(`${this.textAfterCap} text() after budget in log`)
      }
      parts.push(logPart)
      return `[${parts.join(' · ')}]`
    }

    const heading = status === 'cancelled' ? 'Script cancelled' : 'Script failed'
    const parts = [heading, seconds]
    if (lastSettled) {
      const detail = lastSettled.label ? `${lastSettled.toolName} ${lastSettled.label}` : lastSettled.toolName
      parts.push(`after call ${lastSettled.ordinal} (${detail})`)
    } else if (dispatchedCalls > 0) {
      parts.push(`${settledCalls}/${dispatchedCalls} calls`)
    } else {
      parts.push('0 calls')
    }
    if (inFlightCalls > 0) {
      parts.push(`${inFlightCalls} ${inFlightCalls === 1 ? 'call' : 'calls'} in flight`)
    }
    parts.push(logPart)
    return `[${parts.join(' · ')}]`
  }

  formatProgressLine({
    elapsedMs = 0,
    dispatchedCalls = 0,
    settledCalls = 0,
    inFlightCalls = 0,
    toolCallId = '',
  } = {}) {
    const seconds = `${(Math.max(0, elapsedMs) / 1000).toFixed(1)} s`
    const parts = [
      toolCallId ? `Script running (${toolCallId})` : 'Script running',
      seconds,
      `${settledCalls}/${dispatchedCalls} calls`,
    ]
    if (inFlightCalls > 0) parts.push(`${inFlightCalls} in flight`)
    if (this.hasLog && this.logPath) parts.push(`log: ${this.logPath}`)
    return `[${parts.join(' · ')}]`
  }

  drainBufferedBlocks() {
    if (this.buffered.length === 0) return []
    const items = this.buffered
    this.buffered = []
    const blocks = []
    let pendingText = []

    const flushText = () => {
      if (pendingText.length === 0) return
      blocks.push({ type: 'text', text: pendingText.join('\n') })
      pendingText = []
    }

    for (const item of items) {
      if (item.type === 'image') {
        flushText()
        blocks.push({ type: 'image', source: item.source, ...(item.path ? { path: item.path } : {}) })
      } else {
        pendingText.push(item.text)
      }
    }
    flushText()
    return blocks
  }

  close() {
    this.closed = true
    this.echoIndex.clear()
    this.evictSessionLogs()
  }
}
