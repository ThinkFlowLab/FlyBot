// Shared bounded stage execution and timing formatter for host dispatch paths
// (`delivery.js` and `dsh-adapter.js`). Keeps stage timeout errors, late-rejection
// containment, and monotonic elapsed-time reporting in a single leaf module.

const STAGE_TIMING_KEYS = ['leaseMs', 'capabilitiesMs', 'resolveAgentMs', 'injectMs', 'flushMs']
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.:/-]{1,80}$/

export function positiveTimeoutMs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.max(1, n) : fallback
}

export function safeDispatchErrorCode(error) {
  const rawCode = typeof error?.code === 'string' ? error.code.trim() : ''
  if (rawCode !== '' && SAFE_ERROR_CODE_RE.test(rawCode)) return rawCode
  const rawName = typeof error?.name === 'string' ? error.name.trim() : ''
  if (rawName !== '' && SAFE_ERROR_CODE_RE.test(rawName)) return rawName
  return 'Error'
}

export function dispatchStageTimeout(stage, sessionId, timeoutMs) {
  return Object.assign(
    new Error(`Dispatch ${stage} for ${sessionId} did not finish within ${timeoutMs}ms`),
    { code: 'coordination/dispatch-timeout', stage, sessionId, timeoutMs },
  )
}

export function formatDispatchTimings(timings = {}) {
  return STAGE_TIMING_KEYS
    .map((key) => {
      const value = timings[key]
      return `${key}=${typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 'n/a'}`
    })
    .join(' ')
}

/**
 * Bound an async dispatch stage by `timeoutMs` without leaking unhandled rejections.
 *
 * `work` may be either a zero-argument thunk or an existing Promise/value.
 */
export function boundedDispatchStage(work, stage, sessionId, timeoutMs, options = {}) {
  const startedAt = performance.now()
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt))
  const {
    onTimeout,
    onLateRejection,
    onLateSettle,
    onComplete,
  } = options

  let workPromise
  if (typeof work === 'function') {
    try {
      workPromise = Promise.resolve(work())
    } catch (error) {
      try { onComplete?.({ stage, sessionId, elapsedMs: elapsed(), timedOut: false }) } catch {}
      return Promise.reject(error)
    }
  } else {
    workPromise = Promise.resolve(work)
  }

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return workPromise.then(
      (value) => {
        try { onComplete?.({ stage, sessionId, elapsedMs: elapsed(), timedOut: false }) } catch {}
        return value
      },
      (error) => {
        try { onComplete?.({ stage, sessionId, elapsedMs: elapsed(), timedOut: false }) } catch {}
        throw error
      },
    )
  }

  let settled = false
  let timedOut = false
  let timer
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      timedOut = true
      const elapsedMs = elapsed()
      try { onTimeout?.({ stage, sessionId, timeoutMs, elapsedMs }) } catch {}
      try { onComplete?.({ stage, sessionId, elapsedMs, timedOut: true }) } catch {}
      reject(dispatchStageTimeout(stage, sessionId, timeoutMs))
    }, timeoutMs)

    workPromise.then(
      (value) => {
        if (settled) {
          if (timedOut) {
            try { onLateSettle?.({ stage, sessionId, timeoutMs, elapsedMs: elapsed(), rejected: false, value }) } catch {}
          }
          return
        }
        settled = true
        clearTimeout(timer)
        try { onComplete?.({ stage, sessionId, elapsedMs: elapsed(), timedOut: false }) } catch {}
        resolve(value)
      },
      (error) => {
        if (settled) {
          if (timedOut) {
            const elapsedMs = elapsed()
            try { onLateRejection?.(error, { stage, sessionId, timeoutMs, elapsedMs }) } catch {}
            try { onLateSettle?.({ stage, sessionId, timeoutMs, elapsedMs, rejected: true }) } catch {}
          }
          return
        }
        settled = true
        clearTimeout(timer)
        try { onComplete?.({ stage, sessionId, elapsedMs: elapsed(), timedOut: false }) } catch {}
        reject(error)
      },
    )
  })
}
