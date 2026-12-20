import { spawn, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROTOCOL_VERSION,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
} from './protocol.js'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const WORKER_SCRIPT = join(import.meta.dirname, 'sandbox-worker.mjs')

function enclosingNodeModules(filePath) {
  let dir = dirname(filePath)
  const marker = `${sep}node_modules`
  const idx = dir.lastIndexOf(marker)
  if (idx !== -1) return dir.slice(0, idx + marker.length)
  return dir
}

function workerReadAllowArgs() {
  const dirs = new Set([DS_BOT_ROOT])
  try {
    dirs.add(realpathSync(DS_BOT_ROOT))
  } catch {}
  for (const specifier of ['quickjs-emscripten-core', '@jitl/quickjs-ng-wasmfile-release-sync']) {
    try {
      const resolved = fileURLToPath(import.meta.resolve(specifier))
      dirs.add(enclosingNodeModules(resolved))
      dirs.add(enclosingNodeModules(realpathSync(resolved)))
    } catch {}
  }
  return [...dirs].map(dir => `--allow-fs-read=${dir}`)
}

export const DEFAULT_GLOBAL_HELD_BYTES = 512 * 1024 * 1024
const DEFAULT_DRY_RUN_TIMEOUT_MS = 500
const DEFAULT_DRY_RUN_HEAP_BYTES = 32 * 1024 * 1024
const DEFAULT_DRY_RUN_MAX_CALLS = 128

const ALLOWED_ENV_EXACT = new Set([
  'TZ',
  'LANG',
  'LANGUAGE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
])

let cachedPermissionSupport = null

export function minimalWorkerEnv(sourceEnv = process.env, versions = process.versions) {
  const out = {}
  if (sourceEnv && typeof sourceEnv === 'object') {
    for (const key of Object.keys(sourceEnv)) {
      if (!ALLOWED_ENV_EXACT.has(key) && !key.startsWith('LC_')) continue
      const val = sourceEnv[key]
      if (typeof val === 'string') out[key] = val
    }
  }
  // On macOS/Windows desktop app the Host is the Electron binary run as Node;
  // mirror browser/script-runner.js so worker spawns never open a second app instance.
  if (versions?.electron) out.ELECTRON_RUN_AS_NODE = '1'
  return out
}

export function probePermissionFlag() {
  if (cachedPermissionSupport !== null) return cachedPermissionSupport
  try {
    const res = spawnSync(
      process.execPath,
      ['--permission', ...workerReadAllowArgs(), '-e', ''],
      {
        env: minimalWorkerEnv(),
        stdio: 'ignore',
        timeout: 5000,
      },
    )
    cachedPermissionSupport = res.status === 0 && !res.error
  } catch {
    cachedPermissionSupport = false
  }
  return cachedPermissionSupport
}

function writeFrameToStream(stream, header, buffers = []) {
  if (!stream || stream.destroyed || !stream.writable) return false
  const parts = encodeFrame(header, buffers)
  if (parts.length <= 2) {
    stream.write(Buffer.concat(parts))
    return true
  }
  for (let i = 0; i < parts.length; i++) {
    stream.write(parts[i])
  }
  return true
}

function unpackToolResult(raw) {
  if (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'value' in raw &&
    (typeof raw.isExecuteResult === 'boolean' || typeof raw.isError === 'boolean')
  ) {
    return {
      value: raw.value,
      isError: Boolean(raw.isError),
      isExecuteResult: Boolean(raw.isExecuteResult),
    }
  }
  return {
    value: raw,
    isError: false,
    isExecuteResult: false,
  }
}

function measureLiftedBytes(lifted) {
  let total = Buffer.byteLength(JSON.stringify(lifted.skeleton ?? null), 'utf8')
  for (let i = 0; i < lifted.buffers.length; i++) {
    total += lifted.buffers[i].length
  }
  return total
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatGlobalMemoryError(projected, limit, heldElsewhere) {
  return `Global script memory limit exceeded (${formatBytes(projected)} > ${formatBytes(limit)}; held elsewhere: ${formatBytes(heldElsewhere)}). Filter or slice large outputs instead of holding them across concurrent scripts.`
}

function normalizeWorkerBindings(bindings) {
  if (!bindings) return []
  const items = bindings instanceof Map ? [...bindings.values()] : (Array.isArray(bindings) ? bindings : [])
  const out = []
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue
    const path = Array.isArray(entry.path) && entry.path.length > 0
      ? entry.path.map(String)
      : (typeof entry.dotPath === 'string' && entry.dotPath.length > 0 ? entry.dotPath.split('.') : null)
    if (!path || path.length === 0) continue
    const toolName = typeof entry.toolName === 'string' && entry.toolName.length > 0
      ? entry.toolName
      : path.join('.')
    out.push({ path, toolName })
  }
  return out
}

class WorkerHandle {
  constructor(child) {
    this.child = child
    this.alive = true
    this.heldBytes = 0
    this.stderrTail = ''
    this.onFrame = null
    this.onProtocolError = null
    this.onExit = null

    this.reader = createFrameReader({
      onFrame: frame => {
        if (this.onFrame) this.onFrame(frame)
      },
      onError: err => {
        if (this.onProtocolError) this.onProtocolError(err)
      },
    })

    child.stdout.on('data', chunk => {
      this.reader.push(chunk)
    })

    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4096)
    })

    child.stdin.on('error', () => {})

    child.on('exit', (code, sig) => {
      this.alive = false
      if (this.onExit) this.onExit(code, sig)
    })

    child.on('error', err => {
      this.alive = false
      if (this.onProtocolError) this.onProtocolError(err)
    })
  }

  send(header, buffers = []) {
    if (!this.alive) return false
    try {
      return writeFrameToStream(this.child.stdin, header, buffers)
    } catch {
      return false
    }
  }

  ref() {
    this.child.ref?.()
    this.child.stdin?.ref?.()
    this.child.stdout?.ref?.()
    this.child.stderr?.ref?.()
  }

  unref() {
    this.child.unref?.()
    this.child.stdin?.unref?.()
    this.child.stdout?.unref?.()
    this.child.stderr?.unref?.()
  }

  kill(signal = 'SIGKILL') {
    this.alive = false
    this.heldBytes = 0
    this.onFrame = null
    this.onProtocolError = null
    this.onExit = null
    try {
      this.child.kill(signal)
    } catch {}
  }
}

function spawnWorker(readyTimeoutMs = 15_000) {
  const args = probePermissionFlag()
    ? ['--permission', ...workerReadAllowArgs(), WORKER_SCRIPT]
    : [WORKER_SCRIPT]

  const child = spawn(process.execPath, args, {
    env: minimalWorkerEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const worker = new WorkerHandle(child)

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      worker.kill('SIGKILL')
      rejectPromise(new Error('Sandbox worker timed out waiting for ready frame'))
    }, readyTimeoutMs)
    timer.unref()

    const cleanup = () => {
      clearTimeout(timer)
      worker.onFrame = null
      worker.onProtocolError = null
      worker.onExit = null
    }

    worker.onFrame = frame => {
      if (settled) return
      if (frame.type !== 'ready') {
        settled = true
        cleanup()
        worker.kill('SIGKILL')
        rejectPromise(new Error(`Unexpected initial worker frame: ${frame.type}`))
        return
      }
      if (frame.protocolVersion !== PROTOCOL_VERSION) {
        settled = true
        cleanup()
        worker.kill('SIGKILL')
        rejectPromise(new Error(`Protocol version mismatch: expected ${PROTOCOL_VERSION}, got ${frame.protocolVersion}`))
        return
      }
      settled = true
      cleanup()
      resolvePromise(worker)
    }

    worker.onProtocolError = err => {
      if (settled) return
      settled = true
      cleanup()
      worker.kill('SIGKILL')
      rejectPromise(err)
    }

    worker.onExit = (code, sig) => {
      if (settled) return
      settled = true
      cleanup()
      const detail = worker.stderrTail.trim()
      const suffix = detail ? `: ${detail}` : ''
      rejectPromise(new Error(`Sandbox worker exited before ready (code=${code}, signal=${sig})${suffix}`))
    }
  })
}

export class ScriptWorkerPool {
  constructor({
    idleTtlMs = 30_000,
    graceMs = 500,
    maxGlobalHeldBytes = DEFAULT_GLOBAL_HELD_BYTES,
  } = {}) {
    this._idleTtlMs = idleTtlMs
    this._graceMs = graceMs
    this._maxGlobalHeldBytes = Number.isFinite(maxGlobalHeldBytes) && maxGlobalHeldBytes > 0
      ? maxGlobalHeldBytes
      : DEFAULT_GLOBAL_HELD_BYTES
    this._idle = null
    this._active = new Set()
    this._disposed = false
  }

  get totalHeldBytes() {
    let sum = 0
    for (const worker of this._active) {
      if (worker.alive) sum += worker.heldBytes
    }
    return sum
  }

  _heldElsewhere(excludeWorker) {
    let sum = 0
    for (const worker of this._active) {
      if (worker !== excludeWorker && worker.alive) {
        sum += worker.heldBytes
      }
    }
    return sum
  }

  _takeIdle() {
    if (!this._idle) return null
    const { worker, timer } = this._idle
    this._idle = null
    clearTimeout(timer)
    worker.heldBytes = 0
    worker.onExit = null
    worker.onProtocolError = null
    worker.onFrame = null
    if (!worker.alive) {
      worker.kill('SIGKILL')
      return null
    }
    worker.ref()
    return worker
  }

  _parkIdle(worker) {
    worker.heldBytes = 0
    if (this._disposed || !worker.alive || this._idle !== null) {
      worker.kill('SIGKILL')
      return
    }
    worker.onFrame = null
    worker.onProtocolError = null
    const timer = setTimeout(() => {
      if (this._idle?.worker === worker) {
        this._idle = null
        worker.kill('SIGKILL')
      }
    }, this._idleTtlMs)
    timer.unref()

    worker.onExit = () => {
      if (this._idle?.worker === worker) {
        clearTimeout(timer)
        this._idle = null
      }
    }
    worker.unref()
    this._idle = { worker, timer }
  }

  run({
    code,
    inputs,
    bindings,
    limits,
    signal,
    scriptOrigin = 'script.js',
    onToolCall,
    onText,
    onImage,
    onNotify,
  }) {
    let resolveStarted
    const started = new Promise(r => { resolveStarted = r })
    let startedResolved = false
    const markStarted = () => {
      if (startedResolved) return
      startedResolved = true
      resolveStarted()
    }

    const result = new Promise(resolveResult => {
      if (this._disposed) {
        markStarted()
        resolveResult({
          status: 'failed',
          error: { origin: 'runtime', message: 'ScriptWorkerPool has been disposed' },
          inFlightCount: 0,
        })
        return
      }

      if (signal?.aborted) {
        markStarted()
        resolveResult({ status: 'cancelled', inFlightCount: 0 })
        return
      }

      let worker = null
      let finished = false
      let cancelled = false
      let killTimer = null
      const inFlight = new Set()
      const runAbort = new AbortController()

      const cleanupListeners = () => {
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (signal) signal.removeEventListener('abort', handleAbort)
      }

      const finish = (outcome, recycle) => {
        if (finished) return
        finished = true
        cleanupListeners()
        markStarted()
        if (!runAbort.signal.aborted) runAbort.abort()

        if (worker) {
          worker.heldBytes = 0
          this._active.delete(worker)
          if (recycle && !this._disposed && worker.alive) {
            this._parkIdle(worker)
          } else {
            worker.kill('SIGKILL')
          }
          worker = null
        }
        resolveResult(outcome)
      }

      const handleAbort = () => {
        if (finished) return
        cancelled = true
        if (!runAbort.signal.aborted) runAbort.abort(signal?.reason)
        if (!worker) return
        worker.send({ type: 'cancel' })
        killTimer = setTimeout(() => {
          if (!finished && worker) {
            worker.kill('SIGKILL')
            finish({ status: 'cancelled', inFlightCount: inFlight.size }, false)
          }
        }, this._graceMs)
        killTimer.unref()
      }

      if (signal) signal.addEventListener('abort', handleAbort, { once: true })

      const acquire = async () => {
        const pooled = this._takeIdle()
        if (pooled) return pooled
        return spawnWorker()
      }

      acquire().then(acquired => {
        if (finished || cancelled || this._disposed) {
          acquired.kill('SIGKILL')
          finish({ status: cancelled ? 'cancelled' : 'failed', inFlightCount: 0 }, false)
          return
        }

        worker = acquired
        worker.heldBytes = 0
        this._active.add(worker)

        worker.onFrame = frame => {
          if (finished) return

          if (frame.type === 'started') {
            markStarted()
            return
          }

          const failFromCallback = err => {
            finish({
              status: 'failed',
              error: {
                origin: 'runtime',
                message: err instanceof Error ? err.message : String(err ?? 'Output callback failed'),
              },
              inFlightCount: inFlight.size,
            }, false)
          }

          if (frame.type === 'text') {
            try {
              onText?.({ value: frame.value, ...(frame.render ? { render: frame.render } : {}) })
            } catch (err) {
              failFromCallback(err)
            }
            return
          }

          if (frame.type === 'image') {
            try {
              onImage?.(frame.value)
            } catch (err) {
              failFromCallback(err)
            }
            return
          }

          if (frame.type === 'notify') {
            try {
              onNotify?.(frame.message)
            } catch (err) {
              failFromCallback(err)
            }
            return
          }

          if (frame.type === 'tool_call') {
            const callId = frame.id
            inFlight.add(callId)
            const runTool = async () => {
              if (typeof onToolCall !== 'function') {
                throw new Error(`No onToolCall handler configured for ${frame.toolName}`)
              }
              return onToolCall({
                id: callId,
                toolName: frame.toolName,
                path: frame.path,
                input: frame.input,
                signal: runAbort.signal,
              })
            }

            runTool().then(
              rawRes => {
                if (finished || !worker) return
                inFlight.delete(callId)
                const { value, isError, isExecuteResult } = unpackToolResult(rawRes)
                let lifted
                try {
                  lifted = liftStringSlots(value)
                } catch (err) {
                  const heldElsewhere = this._heldElsewhere(worker)
                  worker.send({
                    type: 'tool_result',
                    id: callId,
                    isError: true,
                    heldElsewhere,
                    value: `Tool result is not serializable: ${err.message}`,
                  })
                  return
                }
                const payloadBytes = measureLiftedBytes(lifted)
                const heldElsewhere = this._heldElsewhere(worker)
                const projected = heldElsewhere + worker.heldBytes + payloadBytes
                if (projected > this._maxGlobalHeldBytes) {
                  worker.send({
                    type: 'tool_result',
                    id: callId,
                    isError: true,
                    heldElsewhere,
                    value: formatGlobalMemoryError(projected, this._maxGlobalHeldBytes, heldElsewhere),
                  })
                  return
                }
                worker.heldBytes += payloadBytes
                const header = {
                  type: 'tool_result',
                  id: callId,
                  isError,
                  isExecuteResult,
                  heldElsewhere,
                  slotTarget: 'value',
                  value: lifted.skeleton,
                }
                if (lifted.slots.length > 0) header.slots = lifted.slots
                worker.send(header, lifted.buffers)
              },
              err => {
                if (finished || !worker) return
                inFlight.delete(callId)
                const errMsg = err instanceof Error ? err.message : String(err)
                const lifted = liftStringSlots(errMsg)
                const payloadBytes = measureLiftedBytes(lifted)
                const heldElsewhere = this._heldElsewhere(worker)
                const projected = heldElsewhere + worker.heldBytes + payloadBytes
                if (projected > this._maxGlobalHeldBytes) {
                  worker.send({
                    type: 'tool_result',
                    id: callId,
                    isError: true,
                    heldElsewhere,
                    value: formatGlobalMemoryError(projected, this._maxGlobalHeldBytes, heldElsewhere),
                  })
                  return
                }
                worker.heldBytes += payloadBytes
                const header = {
                  type: 'tool_result',
                  id: callId,
                  isError: true,
                  heldElsewhere,
                  slotTarget: 'value',
                  value: lifted.skeleton,
                }
                if (lifted.slots.length > 0) header.slots = lifted.slots
                worker.send(header, lifted.buffers)
              },
            )
            return
          }

          if (frame.type === 'done') {
            const out = {
              status: 'completed',
              inFlightCount: inFlight.size,
            }
            if (frame.hasReturn) out.returnValue = frame.returnValue
            if (frame.settled) out.settled = frame.settled
            finish(out, true)
            return
          }

          if (frame.type === 'exit') {
            const out = {
              status: 'exited',
              inFlightCount: inFlight.size,
            }
            if (frame.settled) out.settled = frame.settled
            finish(out, false)
            return
          }

          if (frame.type === 'error') {
            const err = frame.error || { origin: 'runtime', message: 'Unknown sandbox error' }
            const isCancelled = cancelled || (err.origin === 'interrupted' && Boolean(signal?.aborted))
            const out = {
              status: isCancelled ? 'cancelled' : 'failed',
              error: err,
              inFlightCount: inFlight.size,
            }
            if (err.settled) out.settled = err.settled
            finish(out, false)
          }
        }

        worker.onProtocolError = err => {
          if (finished) return
          if (cancelled) {
            finish({ status: 'cancelled', inFlightCount: inFlight.size }, false)
          } else {
            finish({
              status: 'failed',
              error: { origin: 'runtime', message: err?.message || 'Sandbox IPC error' },
              inFlightCount: inFlight.size,
            }, false)
          }
        }

        worker.onExit = (code, sig) => {
          if (finished) return
          if (cancelled) {
            finish({ status: 'cancelled', inFlightCount: inFlight.size }, false)
          } else {
            const detail = worker?.stderrTail?.trim()
            const suffix = detail ? `: ${detail}` : ''
            finish({
              status: 'failed',
              error: {
                origin: 'runtime',
                message: `Sandbox worker crashed (code=${code}, signal=${sig})${suffix}`,
              },
              inFlightCount: inFlight.size,
            }, false)
          }
        }

        let liftedInputs
        try {
          liftedInputs = liftStringSlots(inputs ?? {})
        } catch (err) {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: `Failed to serialize inputs: ${err.message}` },
            inFlightCount: 0,
          }, true)
          return
        }

        const inputBytes = measureLiftedBytes(liftedInputs)
        const heldElsewhere = this._heldElsewhere(worker)
        const projected = heldElsewhere + worker.heldBytes + inputBytes
        if (projected > this._maxGlobalHeldBytes) {
          finish({
            status: 'failed',
            error: {
              origin: 'memory',
              message: formatGlobalMemoryError(projected, this._maxGlobalHeldBytes, heldElsewhere),
            },
            inFlightCount: 0,
          }, true)
          return
        }
        worker.heldBytes += inputBytes

        const evalHeader = {
          type: 'eval',
          code: String(code ?? ''),
          bindings: normalizeWorkerBindings(bindings),
          limits: limits && typeof limits === 'object' ? limits : {},
          scriptOrigin,
          heldElsewhere,
          slotTarget: 'inputs',
          inputs: liftedInputs.skeleton,
        }
        if (liftedInputs.slots.length > 0) evalHeader.slots = liftedInputs.slots

        if (!worker.send(evalHeader, liftedInputs.buffers)) {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: 'Failed to write eval frame to sandbox worker' },
            inFlightCount: 0,
          }, false)
        }
      }, err => {
        if (cancelled) {
          finish({ status: 'cancelled', inFlightCount: 0 }, false)
        } else {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: err?.message || 'Failed to spawn sandbox worker' },
            inFlightCount: 0,
          }, false)
        }
      })
    })

    return { started, result }
  }

  runDryRun({
    code,
    inputs,
    bindings,
    timeoutMs = DEFAULT_DRY_RUN_TIMEOUT_MS,
    signal,
    scriptOrigin = 'script.js',
    limits,
  } = {}) {
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_DRY_RUN_TIMEOUT_MS

    return new Promise(resolveResult => {
      if (this._disposed) {
        resolveResult({
          ok: false,
          truncated: true,
          reason: 'disposed',
          recordedCalls: [],
          unboundCalls: [],
        })
        return
      }

      if (signal?.aborted) {
        resolveResult({
          ok: false,
          truncated: true,
          reason: 'cancelled',
          recordedCalls: [],
          unboundCalls: [],
        })
        return
      }

      let worker = null
      let finished = false
      let cancelled = false
      let hardTimer = null
      let killTimer = null

      const cleanupTimers = () => {
        if (hardTimer) {
          clearTimeout(hardTimer)
          hardTimer = null
        }
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (signal) signal.removeEventListener('abort', handleAbort)
      }

      const finish = (outcome, recycle) => {
        if (finished) return
        finished = true
        cleanupTimers()
        if (worker) {
          worker.heldBytes = 0
          this._active.delete(worker)
          if (recycle && !this._disposed && worker.alive) {
            this._parkIdle(worker)
          } else {
            worker.kill('SIGKILL')
          }
          worker = null
        }
        resolveResult(outcome)
      }

      const handleAbort = () => {
        if (finished) return
        cancelled = true
        if (!worker) return
        worker.send({ type: 'cancel' })
        killTimer = setTimeout(() => {
          if (!finished && worker) {
            worker.kill('SIGKILL')
            finish({
              ok: false,
              truncated: true,
              reason: 'cancelled',
              recordedCalls: [],
              unboundCalls: [],
            }, false)
          }
        }, this._graceMs)
        killTimer.unref()
      }

      if (signal) signal.addEventListener('abort', handleAbort, { once: true })

      const acquire = async () => {
        const pooled = this._takeIdle()
        if (pooled) return pooled
        return spawnWorker()
      }

      acquire().then(acquired => {
        if (finished || cancelled || this._disposed) {
          acquired.kill('SIGKILL')
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'disposed',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
          return
        }

        worker = acquired
        worker.heldBytes = 0
        this._active.add(worker)

        const hostTimeoutMs = Math.max(effectiveTimeoutMs + this._graceMs, 1000)
        hardTimer = setTimeout(() => {
          if (!finished) {
            finish({
              ok: false,
              truncated: true,
              reason: 'timeout',
              recordedCalls: [],
              unboundCalls: [],
            }, false)
          }
        }, hostTimeoutMs)
        hardTimer.unref()

        worker.onFrame = frame => {
          if (finished) return
          if (frame.type === 'dry_run_result') {
            const recycle = frame.reason !== 'memory' && frame.reason !== 'busy'
            const out = {
              ok: Boolean(frame.ok),
              truncated: Boolean(frame.truncated),
              recordedCalls: Array.isArray(frame.recordedCalls) ? frame.recordedCalls : [],
              unboundCalls: Array.isArray(frame.unboundCalls) ? frame.unboundCalls : [],
            }
            if (typeof frame.reason === 'string') out.reason = frame.reason
            if (typeof frame.error === 'string') out.error = frame.error
            finish(out, recycle)
            return
          }
          if (frame.type === 'error') {
            finish({
              ok: false,
              truncated: true,
              reason: 'runtime',
              error: frame.error?.message || 'Dry-run sandbox error',
              recordedCalls: [],
              unboundCalls: [],
            }, false)
          }
        }

        worker.onProtocolError = err => {
          if (finished) return
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'runtime',
            error: err?.message || 'Dry-run IPC error',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
        }

        worker.onExit = () => {
          if (finished) return
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'runtime',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
        }

        let liftedInputs
        try {
          liftedInputs = liftStringSlots(inputs ?? {})
        } catch (err) {
          finish({
            ok: false,
            truncated: true,
            reason: 'error',
            error: `Failed to serialize inputs: ${err.message}`,
            recordedCalls: [],
            unboundCalls: [],
          }, true)
          return
        }

        const dryLimits = {
          heapBytes: DEFAULT_DRY_RUN_HEAP_BYTES,
          maxRecordedCalls: DEFAULT_DRY_RUN_MAX_CALLS,
          ...(limits && typeof limits === 'object' ? limits : {}),
        }

        const dryHeader = {
          type: 'dry_run',
          code: String(code ?? ''),
          bindings: normalizeWorkerBindings(bindings),
          timeoutMs: effectiveTimeoutMs,
          limits: dryLimits,
          scriptOrigin,
          slotTarget: 'inputs',
          inputs: liftedInputs.skeleton,
        }
        if (liftedInputs.slots.length > 0) dryHeader.slots = liftedInputs.slots

        if (!worker.send(dryHeader, liftedInputs.buffers)) {
          finish({
            ok: false,
            truncated: true,
            reason: 'runtime',
            error: 'Failed to write dry_run frame to sandbox worker',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
        }
      }, err => {
        finish({
          ok: false,
          truncated: true,
          reason: cancelled ? 'cancelled' : 'runtime',
          error: err?.message || 'Failed to spawn sandbox worker',
          recordedCalls: [],
          unboundCalls: [],
        }, false)
      })
    })
  }

  dispose() {
    this._disposed = true
    if (this._idle) {
      clearTimeout(this._idle.timer)
      this._idle.worker.kill('SIGKILL')
      this._idle = null
    }
    for (const worker of this._active) {
      worker.heldBytes = 0
      worker.kill('SIGKILL')
    }
    this._active.clear()
  }
}
