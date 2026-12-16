export const DEFAULT_FOREGROUND_WAIT_MS = 250_000
export const DEFAULT_MAX_COMPLETED_RUNS = 64

const KILL_GRACE_MS = 5_000

function sleepUnref(ms) {
  return new Promise(resolveSleep => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
  })
}

function activeElapsedMs(run, now = Date.now()) {
  const end = run.finishedAt ?? now
  const activePause = run.pausedAt !== null ? Math.max(0, end - run.pausedAt) : 0
  return Math.max(0, end - run.startedAt - run.totalPausedMs - activePause)
}

function buildProgressLine(run) {
  const elapsedMs = activeElapsedMs(run)
  const snapshot = typeof run.getProgressStats === 'function' ? run.getProgressStats() : null
  const dispatchedCalls = snapshot?.dispatchedCalls ?? run.dispatchedCalls
  const settledCalls = snapshot?.settledCalls ?? run.settledCalls
  const inFlightCalls = snapshot?.inFlightCalls ?? run.inFlightCalls
  if (run.ledger && typeof run.ledger.formatProgressLine === 'function') {
    return run.ledger.formatProgressLine({
      elapsedMs,
      dispatchedCalls,
      settledCalls,
      inFlightCalls,
      toolCallId: run.toolCallId,
    })
  }
  return `[Script running (${run.toolCallId}) · ${(elapsedMs / 1000).toFixed(1)} s · ${settledCalls}/${dispatchedCalls} calls]`
}

function formatErrorValue(error, ledger) {
  if (error === undefined || error === null) return undefined
  const message = error instanceof Error ? error.message : String(error)
  return ledger && typeof ledger.recordOverflowError === 'function'
    ? ledger.recordOverflowError(message)
    : message
}

function waitWithApprovalPause(run, waitMs, signal) {
  if (run.status !== 'running') return Promise.resolve('done')
  if (signal?.aborted) return Promise.resolve('aborted')

  return new Promise(resolveWait => {
    let remainingMs = Math.max(0, Math.floor(waitMs))
    let timer = null
    let segmentStartedAt = null
    let settled = false

    const finish = outcome => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      run.pauseListeners.delete(onPauseState)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolveWait(outcome)
    }

    const armTimer = () => {
      if (settled || timer !== null) return
      if (remainingMs <= 0) {
        finish('timeout')
        return
      }
      segmentStartedAt = Date.now()
      timer = setTimeout(() => {
        timer = null
        finish('timeout')
      }, remainingMs)
      timer.unref?.()
    }

    const disarmTimer = () => {
      if (timer === null) return
      clearTimeout(timer)
      timer = null
      if (segmentStartedAt !== null) {
        remainingMs = Math.max(0, remainingMs - (Date.now() - segmentStartedAt))
        segmentStartedAt = null
      }
    }

    const onPauseState = state => {
      if (state === 'pause') disarmTimer()
      else if (state === 'resume') armTimer()
    }

    const onAbort = () => finish('aborted')

    run.pauseListeners.add(onPauseState)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    void run.donePromise.then(() => finish('done'))

    if (run.pauseDepth === 0) armTimer()
  })
}

export class ScriptRunManager {
  constructor({
    foregroundWaitMs = DEFAULT_FOREGROUND_WAIT_MS,
    maxCompletedRuns = DEFAULT_MAX_COMPLETED_RUNS,
    onBackgroundComplete,
    onNotify,
  } = {}) {
    this.foregroundWaitMs = Math.max(0, Math.floor(foregroundWaitMs))
    this.maxCompletedRuns = Number.isFinite(maxCompletedRuns) && maxCompletedRuns >= 0
      ? Math.floor(maxCompletedRuns)
      : DEFAULT_MAX_COMPLETED_RUNS
    this.onBackgroundComplete = onBackgroundComplete
    this.onNotify = onNotify
    this.runs = new Map()
  }

  runKey(sessionId, toolCallId) {
    return `${sessionId}:${toolCallId}`
  }

  touchRun(run) {
    if (!run || this.runs.get(run.key) !== run) return
    this.runs.delete(run.key)
    this.runs.set(run.key, run)
  }

  pruneCompletedRuns() {
    let completedCount = 0
    for (const run of this.runs.values()) {
      if (run.status !== 'running' && run.consumed) completedCount += 1
    }
    if (completedCount <= this.maxCompletedRuns) return
    let toEvict = completedCount - this.maxCompletedRuns
    for (const [key, run] of this.runs.entries()) {
      if (toEvict <= 0) break
      if (run.status === 'running' || !run.consumed) continue
      run.ledger?.close?.()
      if (run.ledger) run.ledger.buffered = []
      this.runs.delete(key)
      toEvict -= 1
    }
  }

  markRunConsumed(run) {
    if (!run) return
    run.consumed = true
    this.touchRun(run)
    this.pruneCompletedRuns()
  }

  resolveRun(sessionId, toolCallId) {
    const exact = this.runs.get(this.runKey(sessionId, toolCallId))
    if (exact) {
      this.touchRun(exact)
      return exact
    }
    const matches = []
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && run.toolCallId.startsWith(toolCallId)) {
        matches.push(run)
      }
    }
    if (matches.length === 1) {
      this.touchRun(matches[0])
      return matches[0]
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous script ID prefix "${toolCallId}" matches ${matches.map(r => r.toolCallId).join(', ')}`)
    }
    throw new Error(`Unknown script run "${toolCallId}"`)
  }

  snapshotTerminal(run) {
    const blocks = run.ledger ? run.ledger.drainBufferedBlocks() : []
    const logPath = run.ledger?.hasLog ? run.ledger.logPath : null
    return {
      status: run.status,
      toolCallId: run.toolCallId,
      blocks,
      closingLine: run.closingLine,
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(run.statementAt !== undefined && run.statementAt !== null ? { statementAt: run.statementAt } : {}),
      logPath,
    }
  }

  snapshotRunning(run) {
    const blocks = run.ledger ? run.ledger.drainBufferedBlocks() : []
    const logPath = run.ledger?.hasLog ? run.ledger.logPath : null
    return {
      status: 'running',
      toolCallId: run.toolCallId,
      blocks,
      progressLine: buildProgressLine(run),
      logPath,
    }
  }

  finalizeRun(run, terminal) {
    if (run.finishedAt !== null) return
    const now = Date.now()
    if (run.pausedAt !== null) {
      run.totalPausedMs += Math.max(0, now - run.pausedAt)
      run.pausedAt = null
      run.pauseDepth = 0
    }
    run.finishedAt = now
    run.status = terminal.status
    run.error = terminal.error !== undefined ? formatErrorValue(terminal.error, run.ledger) : undefined
    run.statementAt = terminal.statementAt ?? null
    run.dispatchedCalls = terminal.dispatchedCalls ?? run.dispatchedCalls
    run.settledCalls = terminal.settledCalls ?? run.settledCalls
    run.lastSettled = terminal.lastSettled ?? run.lastSettled
    run.inFlightCalls = terminal.inFlightCalls ?? 0

    const elapsedMs = activeElapsedMs(run, now)
    run.closingLine = run.ledger
      ? run.ledger.formatClosingLine({
          status: run.status,
          elapsedMs,
          dispatchedCalls: run.dispatchedCalls,
          settledCalls: run.settledCalls,
          lastSettled: run.lastSettled,
          inFlightCalls: run.inFlightCalls,
        })
      : `[Script ${run.status} · ${(elapsedMs / 1000).toFixed(1)} s · no log]`

    run.ledger?.close?.()
    run.resolveDone()
  }

  async startRun({
    sessionId,
    toolCallId,
    startInBackground = false,
    executeFn,
    ledger,
    signal,
    getProgressStats,
  }) {
    if (typeof executeFn !== 'function') throw new TypeError('startRun requires an executeFn function')
    const key = this.runKey(sessionId, toolCallId)

    let resolveDone
    const donePromise = new Promise(r => {
      resolveDone = r
    })

    const run = {
      key,
      sessionId,
      toolCallId,
      ledger: ledger ?? null,
      controller: new AbortController(),
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      pausedAt: null,
      pauseDepth: 0,
      totalPausedMs: 0,
      error: undefined,
      statementAt: null,
      dispatchedCalls: 0,
      settledCalls: 0,
      lastSettled: null,
      inFlightCalls: 0,
      closingLine: null,
      activeWaiters: 0,
      donePromise,
      resolveDone,
      pauseListeners: new Set(),
      notifiedBackgroundComplete: false,
      consumed: false,
      disposed: false,
      killRequested: false,
      getProgressStats: typeof getProgressStats === 'function' ? getProgressStats : null,
      notify: null,
    }

    const pauseTimer = () => {
      run.pauseDepth += 1
      if (run.pauseDepth === 1) {
        run.pausedAt = Date.now()
        for (const listener of run.pauseListeners) listener('pause')
      }
    }

    const resumeTimer = () => {
      if (run.pauseDepth === 0) return
      run.pauseDepth -= 1
      if (run.pauseDepth === 0 && run.pausedAt !== null) {
        run.totalPausedMs += Math.max(0, Date.now() - run.pausedAt)
        run.pausedAt = null
        for (const listener of run.pauseListeners) listener('resume')
      }
    }

    const notify = message => {
      const admitted = run.ledger?.admitNotify?.(message)
      if (admitted && !admitted.delivered && admitted.reason === 'output-cap') {
        return admitted
      }
      if (run.activeWaiters === 0 && !run.disposed) {
        try {
          this.onNotify?.({ sessionId, toolCallId, message })
        } catch {
          // Isolate notification callback errors from script execution.
        }
      }
      return admitted
    }
    run.notify = notify

    this.runs.set(key, run)

    let resolveStarted
    const startedPromise = new Promise(r => {
      resolveStarted = r
    })

    const runExecution = async () => {
      let summary
      try {
        const executionPromise = executeFn({
          runSignal: run.controller.signal,
          pauseTimer,
          resumeTimer,
          notify,
        })
        resolveStarted()
        summary = await executionPromise
      } catch (error) {
        resolveStarted()
        const cancelled = run.killRequested || run.controller.signal.aborted
        summary = {
          status: cancelled ? 'cancelled' : 'failed',
          error: cancelled ? undefined : error,
        }
      }

      const resolvedStatus = run.killRequested
        ? 'cancelled'
        : (summary?.status ?? (run.controller.signal.aborted ? 'cancelled' : 'completed'))

      this.finalizeRun(run, {
        status: resolvedStatus,
        error: summary?.error,
        statementAt: summary?.statementAt,
        dispatchedCalls: summary?.dispatchedCalls,
        settledCalls: summary?.settledCalls,
        lastSettled: summary?.lastSettled,
        inFlightCalls: summary?.inFlightCalls,
      })

      if (run.activeWaiters === 0 && !run.notifiedBackgroundComplete && !run.disposed && typeof this.onBackgroundComplete === 'function') {
        run.notifiedBackgroundComplete = true
        const blocks = run.ledger ? run.ledger.drainBufferedBlocks() : []
        const logPath = run.ledger?.hasLog ? run.ledger.logPath : null
        try {
          this.onBackgroundComplete({
            sessionId,
            toolCallId,
            status: run.status,
            blocks,
            closingLine: run.closingLine,
            ...(run.error !== undefined ? { error: run.error } : {}),
            logPath,
          })
        } catch {
          // Isolate completion callback errors.
        }
        this.markRunConsumed(run)
      }
    }

    if (!startInBackground) {
      run.activeWaiters += 1
    }

    void runExecution()

    if (startInBackground) {
      await startedPromise
      return this.snapshotRunning(run)
    }

    const onCallerAbort = () => {
      if (run.status === 'running') run.controller.abort(signal.reason)
    }
    if (signal) {
      if (signal.aborted) onCallerAbort()
      else signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    try {
      const outcome = await waitWithApprovalPause(run, this.foregroundWaitMs, signal)
      if (outcome === 'aborted' && run.status === 'running') {
        await Promise.race([run.donePromise, sleepUnref(KILL_GRACE_MS)])
        if (run.status === 'running') {
          this.finalizeRun(run, { status: 'cancelled' })
        }
      }
    } finally {
      if (signal) signal.removeEventListener('abort', onCallerAbort)
      run.activeWaiters = Math.max(0, run.activeWaiters - 1)
    }

    if (run.status !== 'running') {
      run.notifiedBackgroundComplete = true
      const snapshot = this.snapshotTerminal(run)
      this.markRunConsumed(run)
      return snapshot
    }
    return this.snapshotRunning(run)
  }

  notify(sessionId, toolCallId, message) {
    const run = this.resolveRun(sessionId, toolCallId)
    return run.notify?.(message)
  }

  async waitForScript({
    sessionId,
    toolCallId,
    action = 'wait',
    waitMs = this.foregroundWaitMs,
    signal,
  }) {
    const run = this.resolveRun(sessionId, toolCallId)

    if (action === 'status') {
      if (run.status === 'running') return this.snapshotRunning(run)
      run.notifiedBackgroundComplete = true
      const snapshot = this.snapshotTerminal(run)
      this.markRunConsumed(run)
      return snapshot
    }

    if (action === 'wait') {
      if (run.status === 'running') {
        run.activeWaiters += 1
        try {
          await waitWithApprovalPause(run, waitMs, signal)
        } finally {
          run.activeWaiters = Math.max(0, run.activeWaiters - 1)
        }
      }
      if (run.status !== 'running') {
        run.notifiedBackgroundComplete = true
        const snapshot = this.snapshotTerminal(run)
        this.markRunConsumed(run)
        return snapshot
      }
      return this.snapshotRunning(run)
    }

    if (action === 'kill') {
      if (run.status === 'running') {
        run.killRequested = true
        run.activeWaiters += 1
        try {
          run.controller.abort(new Error('Script cancelled by kill'))
          await Promise.race([run.donePromise, sleepUnref(KILL_GRACE_MS)])
          if (run.status === 'running') {
            this.finalizeRun(run, { status: 'cancelled' })
          }
        } finally {
          run.activeWaiters = Math.max(0, run.activeWaiters - 1)
        }
      }
      run.notifiedBackgroundComplete = true
      const snapshot = this.snapshotTerminal(run)
      this.markRunConsumed(run)
      return snapshot
    }

    throw new Error(`Unsupported wait_for_script action "${action}"`)
  }

  hasRunning(sessionId) {
    for (const run of this.runs.values()) {
      if ((sessionId === undefined || run.sessionId === sessionId) && run.status === 'running') {
        return true
      }
    }
    return false
  }

  listRuns(sessionId) {
    const list = []
    for (const run of this.runs.values()) {
      if (sessionId !== undefined && run.sessionId !== sessionId) continue
      list.push({
        sessionId: run.sessionId,
        toolCallId: run.toolCallId,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        logPath: run.ledger?.hasLog ? run.ledger.logPath : null,
      })
    }
    return list
  }

  disposeSession(sessionId) {
    for (const [key, run] of this.runs.entries()) {
      if (run.sessionId !== sessionId) continue
      run.disposed = true
      run.notifiedBackgroundComplete = true
      if (run.status === 'running') {
        run.killRequested = true
        run.controller.abort(new Error('Session disposed'))
      }
      run.ledger?.close?.()
      this.runs.delete(key)
    }
  }

  disposeAll() {
    for (const run of this.runs.values()) {
      run.disposed = true
      run.notifiedBackgroundComplete = true
      if (run.status === 'running') {
        run.killRequested = true
        run.controller.abort(new Error('Manager disposed'))
      }
      run.ledger?.close?.()
    }
    this.runs.clear()
  }
}
