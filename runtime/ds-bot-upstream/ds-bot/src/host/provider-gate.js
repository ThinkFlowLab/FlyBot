// Adaptive per-provider concurrency and priority gate on `llm/stream`.
//
// Healthy providers run unbounded (`limit = Infinity`) with zero artificial cap.
// Only when a provider exhibits concrete congestion under concurrent load (TIMEOUT,
// RATE_LIMIT, SERVER/overload, or TRANSPORT while >=2 streams overlap) does its
// concurrency window tighten (AIMD) and prioritize interactive user DMs ahead of
// group fan-out, restart-resumed turns, and background auxiliary calls. Cold
// restart-resumed turns also pace one at a time per provider so startup recovery
// never reproduces a multi-Bot thundering herd.
import { SOURCE_KIND } from './constants.js'
import { isContextOnlySource } from './context-messages.js'
import { isOverloadFailure, normalizeFailureCode } from './overload.js'
import { rootOf, serviceOf, unwrapService } from './services.js'

const DEFAULT_RECOVERY_WINDOW_MS = 60_000
const CONGESTION_CODES = new Set(['TIMEOUT', 'RATE_LIMIT', 'SERVER', 'TRANSPORT'])
// Preserve active entries, queued waiters, and learned congestion windows across
// in-place plugin reloads without mutating DSH services.
const GATE_STORES_KEY = Symbol.for('ds-bot:provider-gate-stores')
const gateStores = () => (globalThis[GATE_STORES_KEY] ??= new WeakMap())

// Prefer the application root context so all plugin fibers share one gate store.
// Under Cordis strict inject (DSH 0.2.3+) reading `ctx.root` throws, so fall back
// to the unwrapped `llm` service object (Cordis wraps each read in a fresh proxy,
// so unwrapping preserves identity across in-place plugin reloads). The final
// `ctx` fallback is only for synthetic test stubs with no `llm` service.
function storeKeyOf(ctx) {
  const root = rootOf(ctx)
  if (root !== undefined) return root
  const llm = unwrapService(serviceOf(ctx, 'llm'))
  if (llm !== undefined && typeof llm === 'object' && llm !== null) return llm
  return typeof ctx === 'object' && ctx !== null ? ctx : undefined
}

function storeOf(ctx) {
  const key = storeKeyOf(ctx)
  if (key === undefined) return { providers: new Map(), nextSeq: 0, activeRt: undefined, lastRecoveryWindowMs: DEFAULT_RECOVERY_WINDOW_MS }
  const stores = gateStores()
  let store = stores.get(key)
  if (store === undefined) {
    store = { providers: new Map(), nextSeq: 0, activeRt: undefined, lastRecoveryWindowMs: DEFAULT_RECOVERY_WINDOW_MS }
    stores.set(key, store)
  }
  return store
}

function congestionKind(failure) {
  if (failure === undefined || failure === null) return undefined
  const code = failure.code === 'PI_AI_ERROR' && isOverloadFailure(failure)
    ? 'SERVER'
    : normalizeFailureCode(failure)
  if (!CONGESTION_CODES.has(code)) return undefined
  return code === 'TIMEOUT' ? 'timeout' : 'overload'
}

const isResumeSource = source => source?.kind === SOURCE_KIND
  && (source.resumed === true || source.role === 'resume')

function currentTurnUserSources(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const session = serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
  if (session === undefined || typeof session.eventAt !== 'function' || !Number.isInteger(session.seq)) return undefined
  const sources = []
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq)
    if (ev?.type === 'turn/start') return sources
    if (ev?.type === 'turn/end') return undefined
    if (ev?.type === 'user/message') {
      const source = ev.data?.source ?? ev.data?.message?.source
      if (!isContextOnlySource(source)) sources.push(source)
    }
  }
  return undefined
}

function isResumeOpeningRequest(rt, options, logicalSessionId) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const since = messages.findLastIndex(msg => msg?.role === 'assistant' || msg?.role === 'tool') + 1
  const turnUsers = messages.slice(since).filter(msg => msg?.role === 'user' && !isContextOnlySource(msg.source))
  if (turnUsers.length === 0) return false
  // Prefer the current open turn's consumed inputs from the live session so an unanswered
  // user prompt from a silently-interrupted earlier turn never masks a restart continuation,
  // while fresh user input arriving in the recovery turn still bypasses resume pacing.
  const currentSources = currentTurnUserSources(rt, logicalSessionId)
  if (currentSources !== undefined && currentSources.length > 0) {
    return currentSources.every(isResumeSource)
  }
  // Fallback when no live session event log is attached: the latest waking user message must
  // be a restart continuation (a fresh user message after it disqualifies resume pacing).
  return isResumeSource(turnUsers.at(-1)?.source)
}

function classifyRequest(rt, options) {
  const logicalSessionId = rt.originalSessionId?.(options) ?? options?.sessionId
  const isAux = options?.purpose !== undefined || rt.ownRequest?.(options) === true
  const isResume = !isAux && isResumeOpeningRequest(rt, options, logicalSessionId)
  if (isAux || isResume) return { priority: 2, isResume, logicalSessionId }
  const isInteractiveDm = typeof logicalSessionId === 'string' && logicalSessionId !== ''
    && rt.chatOwners?.has(logicalSessionId) === true
    && rt.taskOwners?.has(logicalSessionId) !== true
    && rt.groupOwners?.has(logicalSessionId) !== true
  return { priority: isInteractiveDm ? 0 : 1, isResume: false, logicalSessionId }
}

function abortedChunk(message = 'Request aborted') {
  return {
    type: 'finish',
    reason: {
      kind: 'aborted',
      failure: { code: 'ABORTED', message },
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const store = storeOf(ctx)
  store.activeRt = rt
  const configuredWindow = rt.config?.providerGateRecoveryMs
  if (Number.isFinite(configuredWindow) && configuredWindow > 0) {
    store.lastRecoveryWindowMs = configuredWindow
  }
  const { providers } = store

  const recoveryWindowMs = () => {
    const configured = store.activeRt?.config?.providerGateRecoveryMs
    if (Number.isFinite(configured) && configured > 0) {
      store.lastRecoveryWindowMs = configured
      return configured
    }
    return store.lastRecoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS
  }

  const stateOf = (provider) => {
    let state = providers.get(provider)
    if (state === undefined) {
      state = {
        provider,
        limit: Infinity,
        inFlight: 0,
        resumeInFlight: 0,
        cleanStreak: 0,
        lastCongestedAt: 0,
        congestedEpoch: 0,
        active: new Set(),
        queue: [],
      }
      providers.set(provider, state)
    }
    return state
  }

  const maybeRecoverIdle = (state) => {
    if (Number.isFinite(state.limit)
      && state.inFlight === 0
      && state.queue.length === 0
      && state.lastCongestedAt > 0
      && Date.now() - state.lastCongestedAt >= recoveryWindowMs()) {
      state.limit = Infinity
      state.cleanStreak = 0
      state.lastCongestedAt = 0
    }
  }

  const canAdmit = (state, isResume) => {
    if (state.inFlight >= state.limit) return false
    if (isResume && state.resumeInFlight >= 1) return false
    return true
  }

  const admitEntry = (state, isResume) => {
    state.inFlight += 1
    if (isResume) state.resumeInFlight += 1
    const entry = {
      isResume,
      epoch: state.congestedEpoch,
      peakConcurrency: state.inFlight,
    }
    state.active.add(entry)
    for (const active of state.active) {
      if (state.inFlight > active.peakConcurrency) active.peakConcurrency = state.inFlight
    }
    return entry
  }

  const drain = (state) => {
    maybeRecoverIdle(state)
    while (state.queue.length > 0) {
      let pickedIndex = -1
      for (let i = 0; i < state.queue.length; i += 1) {
        const candidate = state.queue[i]
        if (!canAdmit(state, candidate.isResume)) continue
        if (pickedIndex === -1) {
          pickedIndex = i
          continue
        }
        const best = state.queue[pickedIndex]
        if (candidate.priority < best.priority || (candidate.priority === best.priority && candidate.seq < best.seq)) {
          pickedIndex = i
        }
      }
      if (pickedIndex === -1) break
      const [waiter] = state.queue.splice(pickedIndex, 1)
      waiter.cleanup()
      if (waiter.signal?.aborted) {
        waiter.resolve(undefined)
        continue
      }
      const entry = admitEntry(state, waiter.isResume)
      waiter.slot.entry = entry
      waiter.resolve(entry)
    }
  }

  const acquire = (state, { priority, isResume }, signal, slot) => {
    maybeRecoverIdle(state)
    if (signal?.aborted) return Promise.resolve(undefined)
    if (canAdmit(state, isResume)) {
      const entry = admitEntry(state, isResume)
      slot.entry = entry
      return Promise.resolve(entry)
    }
    return new Promise((resolve) => {
      const waiter = {
        priority,
        isResume,
        seq: ++store.nextSeq,
        signal,
        slot,
        resolve,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      }
      function onAbort() {
        const idx = state.queue.indexOf(waiter)
        if (idx !== -1) state.queue.splice(idx, 1)
        waiter.cleanup()
        resolve(undefined)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      state.queue.push(waiter)
    })
  }

  const recordSuccess = (state) => {
    if (!Number.isFinite(state.limit)) return
    state.cleanStreak += 1
    if (state.cleanStreak >= Math.max(2, state.limit)) {
      state.limit += 1
      state.cleanStreak = 0
    }
  }

  const recordFailure = (state, entry, failure) => {
    const kind = congestionKind(failure)
    if (kind === undefined || entry.peakConcurrency < 2) return
    state.lastCongestedAt = Date.now()
    state.cleanStreak = 0
    if (entry.epoch < state.congestedEpoch && (kind !== 'timeout' || state.limit <= 1)) return
    const previous = state.limit
    const base = Number.isFinite(state.limit) ? Math.min(state.limit, entry.peakConcurrency) : entry.peakConcurrency
    const nextLimit = kind === 'timeout' ? 1 : Math.max(1, Math.floor(base / 2))
    state.congestedEpoch += 1
    state.limit = Number.isFinite(state.limit) ? Math.min(state.limit, nextLimit) : nextLimit
    if (state.limit !== previous) {
      store.activeRt?.warn?.(
        'ds-bot: provider %s showed %s under concurrency %d; pacing concurrent streams to %d until healthy',
        state.provider,
        kind,
        entry.peakConcurrency,
        state.limit,
      )
    }
  }

  const nextWithAbort = (iterator, signal) => {
    if (signal === undefined) {
      return iterator.next().then(result => ({ aborted: false, result }))
    }
    if (signal.aborted) return Promise.resolve({ aborted: true })
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve({ aborted: true })
      signal.addEventListener('abort', onAbort, { once: true })
      iterator.next().then(
        (result) => {
          signal.removeEventListener('abort', onAbort)
          resolve({ aborted: false, result })
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  ctx.on?.('llm/stream', function gateSharedProvider(options, next) {
    const provider = typeof options?.provider === 'string' ? options.provider.trim() : ''
    if (provider === '' || rt.isLocalAgentRoute?.(provider) === true) return next()
    // Follow only the turn's own AbortSignal so in-place plugin reloads never abort
    // live DSH turns that the replacement runtime adopts.
    const signal = options.signal
    const state = stateOf(provider)
    const classification = classifyRequest(rt, options)

    return (async function* gatedStream() {
      if (signal?.aborted) {
        yield abortedChunk('Request aborted before provider dispatch')
        return
      }
      const slot = { entry: undefined }
      let iterator
      let completed = false
      let recorded = false
      try {
        await acquire(state, classification, signal, slot)
        const entry = slot.entry
        if (entry === undefined || signal?.aborted) {
          yield abortedChunk('Request aborted while waiting for provider capacity')
          return
        }
        store.activeRt?.noteProviderStreamDispatch?.(classification.logicalSessionId)
        const inner = next()
        iterator = inner[Symbol.asyncIterator]()
        while (true) {
          const step = await nextWithAbort(iterator, signal)
          if (step.aborted) {
            yield abortedChunk('Request aborted')
            return
          }
          const { done, value } = step.result
          if (done) {
            completed = true
            if (!recorded) {
              recorded = true
              recordSuccess(state)
            }
            return
          }
          if (value?.type === 'finish' && !recorded) {
            recorded = true
            const kind = value.reason?.kind
            if (kind === 'error') {
              recordFailure(state, entry, value.reason?.failure)
            } else if (kind === 'stop' || kind === 'tool-calls' || kind === 'max-tokens') {
              recordSuccess(state)
            }
          }
          yield value
        }
      } catch (error) {
        if (!signal?.aborted && !recorded && slot.entry !== undefined) {
          recorded = true
          recordFailure(state, slot.entry, error?.failure ?? error)
        }
        throw error
      } finally {
        if (!completed && iterator !== undefined) {
          // Do not await an abandoned stream's return: a hung transport read can leave
          // generator teardown pending past cancellation, which would leak this slot.
          try {
            void Promise.resolve(iterator.return?.(undefined)).catch(() => {})
          } catch {}
        }
        if (slot.entry !== undefined) {
          const entry = slot.entry
          slot.entry = undefined
          state.active.delete(entry)
          state.inFlight = Math.max(0, state.inFlight - 1)
          if (entry.isResume) state.resumeInFlight = Math.max(0, state.resumeInFlight - 1)
          drain(state)
        }
      }
    })()
  })

  const providerGateSnapshot = () => {
    const out = {}
    for (const [provider, state] of providers) {
      maybeRecoverIdle(state)
      out[provider] = {
        limit: state.limit,
        inFlight: state.inFlight,
        resumeInFlight: state.resumeInFlight,
        queued: state.queue.length,
        cleanStreak: state.cleanStreak,
      }
    }
    return out
  }

  ctx.effect?.(() => () => {
    // Keep active entries, queued waiters, and congestion limits intact in the host store so
    // an in-place plugin reload hands off seamlessly without bursting queued streams.
    if (store.activeRt === rt) store.activeRt = undefined
  }, 'ds-bot: provider concurrency gate')

  Object.assign(rt, { providerGateSnapshot })
}
