import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  MAX_TOOL_RESULT_BYTES,
  adaptToolResult,
  callLabel,
  normalizeToolInput,
  readAllSlices,
} from './adapters.js'

export const MAX_CONCURRENT_DISPATCH = 8

export const READ_ONLY_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'working_directory',
  'web_fetch',
  'web_search',
  'read_own_chat',
  'read_group_chat',
  'list_bots',
  'bot_recall',
  'recall',
])

export const MUTATING_FILE_TOOLS = new Set(['write', 'edit', 'apply_patch'])

const PATCH_PATH_HEADER_RE = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm

function createAbortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Tool dispatch aborted')
  err.name = 'AbortError'
  return err
}

function canonicalizePath(targetPath, cwd) {
  const resolved = resolve(cwd || process.cwd(), targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    const tail = []
    let current = resolved
    while (true) {
      const parent = dirname(current)
      if (parent === current) return resolved
      tail.unshift(basename(current))
      current = parent
      try {
        return join(realpathSync(current), ...tail)
      } catch {
        // Continue walking toward the nearest existing ancestor.
      }
    }
  }
}

export function extractMutatedPaths(toolName, args, cwd = process.cwd()) {
  if (!MUTATING_FILE_TOOLS.has(toolName)) return []
  const rawPaths = []
  if (toolName === 'write' || toolName === 'edit') {
    const filePath = args?.path ?? args?.file_path
    if (typeof filePath === 'string' && filePath.trim()) rawPaths.push(filePath.trim())
  } else if (toolName === 'apply_patch') {
    const patchText = typeof args === 'string' ? args : args?.input
    if (typeof patchText === 'string') {
      for (const match of patchText.matchAll(PATCH_PATH_HEADER_RE)) {
        const candidate = match[1]?.trim()
        if (candidate) rawPaths.push(candidate)
      }
    }
  }
  const canonical = new Set()
  for (const rawPath of rawPaths) {
    canonical.add(canonicalizePath(rawPath, cwd))
  }
  return [...canonical].sort()
}

function measureValueBytes(value) {
  if (value === undefined || value === null) return 0
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  const serialized = JSON.stringify(value)
  return serialized ? Buffer.byteLength(serialized, 'utf8') : 0
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createAbortError(signal))
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(createAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(error)
      },
    )
  })
}

export class NestedToolDispatcher {
  constructor({
    runTool,
    cwd = process.cwd(),
    maxConcurrency = MAX_CONCURRENT_DISPATCH,
    onDispatchStart,
    onDispatchEnd,
    onApprovalWaitStart,
    onApprovalWaitEnd,
    redactSecrets,
  }) {
    if (typeof runTool !== 'function') throw new TypeError('NestedToolDispatcher requires a runTool function')
    this.runTool = runTool
    this.cwd = cwd
    this.maxConcurrency = Math.max(1, Math.floor(maxConcurrency))
    this.onDispatchStart = onDispatchStart
    this.onDispatchEnd = onDispatchEnd
    this.onApprovalWaitStart = onApprovalWaitStart
    this.onApprovalWaitEnd = onApprovalWaitEnd
    this.redactSecrets = typeof redactSecrets === 'function' ? redactSecrets : null
    this.fileWrites = new Map()
    this.activeSlots = 0
    this.slotWaiters = []
    this.dispatchedCount = 0
    this.settledCount = 0
    this.inFlightCount = 0
    this.lastSettled = null
    this.ordinalSeq = 0
  }

  stats() {
    return {
      dispatchedCalls: this.dispatchedCount,
      settledCalls: this.settledCount,
      inFlightCalls: this.inFlightCount,
      lastSettled: this.lastSettled ? { ...this.lastSettled } : null,
    }
  }

  acquireSlot(signal) {
    if (signal?.aborted) return Promise.reject(createAbortError(signal))
    if (this.activeSlots < this.maxConcurrency) {
      this.activeSlots += 1
      return Promise.resolve()
    }
    return new Promise((resolveSlot, rejectSlot) => {
      const waiter = { resolve: resolveSlot, reject: rejectSlot, cleanup: null }
      if (signal) {
        const onAbort = () => {
          const idx = this.slotWaiters.indexOf(waiter)
          if (idx !== -1) this.slotWaiters.splice(idx, 1)
          rejectSlot(createAbortError(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      this.slotWaiters.push(waiter)
    })
  }

  releaseSlot() {
    this.activeSlots = Math.max(0, this.activeSlots - 1)
    while (this.activeSlots < this.maxConcurrency && this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift()
      next.cleanup?.()
      this.activeSlots += 1
      next.resolve()
    }
  }

  async acquireFileBarrier(paths, signal) {
    if (paths.length === 0) return () => {}
    if (signal?.aborted) throw createAbortError(signal)

    const predecessors = []
    const seen = new Set()
    for (const filePath of paths) {
      const prev = this.fileWrites.get(filePath)
      if (prev && !seen.has(prev)) {
        seen.add(prev)
        predecessors.push(prev)
      }
    }

    let releaseMine
    const mine = new Promise(resolveBarrier => {
      releaseMine = resolveBarrier
    })
    // Register before awaiting predecessors so concurrent writers chain in arrival order.
    for (const filePath of paths) {
      this.fileWrites.set(filePath, mine)
    }

    let released = false
    const release = () => {
      if (released) return
      released = true
      for (const filePath of paths) {
        if (this.fileWrites.get(filePath) === mine) this.fileWrites.delete(filePath)
      }
      releaseMine()
    }

    if (predecessors.length > 0) {
      const allPrev = Promise.allSettled(predecessors)
      try {
        await awaitWithSignal(allPrev, signal)
      } catch (error) {
        // Keep downstream writers blocked until predecessors finish even if this waiter aborted.
        void allPrev.finally(release)
        throw error
      }
    }

    return release
  }

  async dispatch({ id, toolName, input, signal } = {}) {
    if (signal?.aborted) throw createAbortError(signal)

    const { toolArgs, meta } = normalizeToolInput(toolName, input)
    const label = callLabel(toolName, toolArgs)
    const ordinal = ++this.ordinalSeq
    const callId = id ?? `ptc_${ordinal}`
    const mutatedPaths = MUTATING_FILE_TOOLS.has(toolName)
      ? extractMutatedPaths(toolName, toolArgs, this.cwd)
      : []

    this.dispatchedCount += 1
    this.inFlightCount += 1
    this.onDispatchStart?.({ callId, ordinal, toolName, args: toolArgs, label })

    let releaseBarrier = null
    let slotAcquired = false
    let adapted = null
    let readMeta = null
    let dispatchError = null

    try {
      releaseBarrier = await this.acquireFileBarrier(mutatedPaths, signal)
      await this.acquireSlot(signal)
      slotAcquired = true

      const invokeRaw = execArgs => this.runTool({
        callId,
        toolName,
        args: execArgs,
        signal,
        onApprovalWaitStart: this.onApprovalWaitStart,
        onApprovalWaitEnd: this.onApprovalWaitEnd,
      })

      const rawResult = toolName === 'read' && meta.autoPaginate
        ? await readAllSlices(invokeRaw, toolArgs, meta)
        : await invokeRaw(toolArgs)

      adapted = adaptToolResult(toolName, toolArgs, rawResult, meta)
      const bytes = measureValueBytes(adapted.value)
      if (bytes > MAX_TOOL_RESULT_BYTES) {
        const limitMiB = Math.round(MAX_TOOL_RESULT_BYTES / (1024 * 1024))
        throw new Error(`Tool "${toolName}" result (${bytes} bytes) exceeds the ${limitMiB} MiB script limit.`)
      }

      if (toolName === 'read') {
        const text = typeof adapted.value === 'string' ? adapted.value : ''
        const lineCount = Array.isArray(rawResult?.value?.lines)
          ? rawResult.value.lines.length
          : (text ? text.split('\n').length : 0)
        readMeta = {
          path: rawResult?.value?.path ?? toolArgs?.path ?? toolArgs?.file_path ?? '',
          lineCount,
          bytes: Buffer.byteLength(text, 'utf8'),
        }
      }

      return {
        callId,
        ordinal,
        toolName,
        label,
        value: adapted.value,
        isExecuteResult: adapted.isExecuteResult,
        imageBlocks: adapted.imageBlocks,
        ...(readMeta ? { readMeta } : {}),
      }
    } catch (error) {
      dispatchError = error
      if (this.redactSecrets && error instanceof Error && typeof error.message === 'string') {
        error.message = this.redactSecrets(error.message)
      }
      throw error
    } finally {
      if (slotAcquired) this.releaseSlot()
      if (releaseBarrier) releaseBarrier()
      this.inFlightCount -= 1
      this.settledCount += 1
      this.lastSettled = { ordinal, toolName, label }
      this.onDispatchEnd?.({
        callId,
        ordinal,
        toolName,
        label,
        ok: dispatchError === null,
        ...(dispatchError ? { error: dispatchError } : {}),
        ...(adapted ? { adapted } : {}),
        ...(readMeta ? { readMeta } : {}),
      })
    }
  }
}
