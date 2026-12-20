// Models. Every Bot runs on one model of its own, fixed when it is created and changed
// only in its settings or by a Main Bot. The team's first Main Bot has none until the
// user picks one in its chat. The Session keeps the selection durably.
import { BlockAssembler, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { ALWAYS_AUX_RETRY_MAX, ALWAYS_RETRY_MAX } from './constants.js'
import { normalize, splitRef } from './text.js'
import { serviceOf } from './services.js'
import { isPrefixReusableCompaction, markPrefixReusableCompaction } from './cache-prefix.js'
import { isMissingSessionError, ownChatSessions, taskOfSession } from './threads.js'
import { isOverloadFailure } from './turns.js'
import { INPUT_CONTENT_BLOCKED, normalizeFailureCode, offEffortRefusalOf, REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID } from './overload.js'
import { displayNameOf } from './provider-presets.js'

const CATALOG_TTL_MS = 10_000
// Populated catalogs are already invalidated via dropCatalog() on settings, credential,
// and adapter mutations; keep a 60s TTL while keeping all-failed catalogs & reasoningCache at 10s.
const CATALOG_OK_TTL_MS = 60_000
const ROUTE_WAIT_MS = 30_000
// Providers register one by one at every start; a provider that was added or removed
// re-applies the team's models once after the registrations settle (#1937).
const ADAPTERS_SYNC_MS = 100
// The DeepSeek account's sign-in grant (dsh-deepseek-account-platform).
const ACCOUNT_RECORD = 'deepseek-account-platform/default'
const MALFORMED_TOOL_CODES = new Set(['MALFORMED_RESPONSE', 'INVALID_TOOL_ARGUMENTS'])
const TRANSIENT_LLM_CODES = new Set(['TRANSPORT', 'TIMEOUT', ...MALFORMED_TOOL_CODES])
const MALFORMED_RETRIES = 2
const SCHEDULED_REQUEST_RETRIES = 2
const GROUP_OVERLOAD_RETRIES = 3
const GROUP_OVERLOAD_BACKOFF = { initialDelayMs: 10_000, maxDelayMs: 120_000, jitterRatio: 0.2 }
const GROUP_OVERLOAD_CODES = new Set(['SERVER', 'RATE_LIMIT', 'TRANSPORT', 'TIMEOUT'])
// A stream that stalled silently for at least this long before timing out gets at most
// one clean retry (after provider-gate narrows concurrency) instead of burning DSH's
// 5 retries + 3 group retries (~45 minutes of silent "thinking").
const DEFAULT_STREAM_STALL_THRESHOLD_MS = 60_000
const STALL_TIMEOUT_MAX_RETRIES = 1
// Fatal or deterministic failures that must never spin under `retryPolicy.mode === 'always'`.
const NON_RETRYABLE_ALWAYS_CODES = new Set([
  'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID',
  'INVALID_REQUEST', 'CONTENT_POLICY', 'CONTENT_REFUSED', INPUT_CONTENT_BLOCKED, 'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_REQUEST_TOO_LARGE', REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID,
  'NO_ADAPTER', 'UNKNOWN_MODEL', 'HOSTED_ENGINE_ROUTE',
  'ABORTED', 'CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION', 'UNSUPPORTED_REASONING_EFFORT', 'INVALID_CONFIG',
  'NO_CREDENTIAL_STORE', 'INVALID_REPLAY_STATE', 'IMAGE_OFFLOAD_REQUIRED',
  'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA',
  'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR', 'LOCAL_AGENT_SESSION_LOST',
  'TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT',
])
// pi-ai's Google adapters end a Gemini stream that stops on a malformed tool call or response
// with exactly one of these errors, which dsh-llm-pi-ai classifies as PI_AI_ERROR. It is the
// same transient failure. Up to pi-ai 1.6.0 MALFORMED_RESPONSE throws "Unhandled stop reason";
// 1.6.1 reports it like the other two.
const GEMINI_MALFORMED = new Set([
  'Provider stopped with: MALFORMED_FUNCTION_CALL',
  'Provider stopped with: UNEXPECTED_TOOL_CALL',
  'Provider stopped with: MALFORMED_RESPONSE',
  'Unhandled stop reason: MALFORMED_RESPONSE',
])

function failureCode(failure) {
  const code = failure?.code
  if (typeof code !== 'string' || code === '') return code
  if (code === 'PI_AI_ERROR' && GEMINI_MALFORMED.has(failure?.message)) return 'MALFORMED_RESPONSE'
  if (code === 'PI_AI_ERROR' && isOverloadFailure(failure)) return 'SERVER'
  return normalizeFailureCode(failure)
}

// Whether a stored off-refusal record's settings fingerprint still matches the route's
// current configuration. The fingerprint is the provider's EFFECTIVE settings value —
// read at the namespace and path the llm directory names for the route — with every
// `compat` block stripped. Two deliberate choices:
// - The effective layer, not the raw user/base layers: the recovery's own adaptive
//   compat write materializes a `models` array into the user layer, which changes the
//   raw layers without changing anything the wire sees — the effective view already
//   held those entries, and its only real delta is the compat block itself.
// - `compat` stripped: those switches are exactly what the recovery writes, so counting
//   them would invalidate the record the moment it is justified (#4057).
// Endpoint, protocol, model lists and declared levels all change what the wire can
// carry and DO invalidate. Returns:
// - `undefined` when settings (or the provider directory) are transiently unreadable,
//   so callers conservatively keep any existing refusal record instead of wiping it;
// - `null` when settings are readable but do not describe this route;
// - a canonical JSON string otherwise (#4057 review).
function refusalFingerprint(ctx, provider, described) {
  if (!Array.isArray(described) || ctx.llm === undefined) return undefined
  if (typeof ctx.llm.listConfigurableProviders !== 'function') return null
  let providers
  try {
    providers = ctx.llm.listConfigurableProviders()
  } catch {
    return undefined
  }
  if (!Array.isArray(providers)) return undefined
  const entry = providers.find(item => item?.provider === provider)
  if (entry === undefined || typeof entry.settingsNs !== 'string') return null
  const section = described.find(item => item?.ns === entry.settingsNs)
  if (section === undefined) return null
  const path = Array.isArray(entry.settingsPath) ? entry.settingsPath : []
  let value = section?.value
  for (const key of path) value = value?.[key]
  if (value === undefined) return null
  const stripCompat = (input) => {
    if (Array.isArray(input)) return input.map(stripCompat)
    if (input !== null && typeof input === 'object') {
      const out = {}
      for (const key of Object.keys(input).sort()) {
        if (key === 'compat') continue
        out[key] = stripCompat(input[key])
      }
      return out
    }
    return input
  }
  return JSON.stringify({ ns: entry.settingsNs, value: stripCompat(value) })
}

function chunkHasOutput(chunk) {
  if (chunk == null || typeof chunk !== 'object') return false
  if (chunk.type === 'tool-call-delta') return true
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') return true
  if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') return true
  if (chunk.type === 'block-end' && (chunk.block?.type === 'tool-call' || (chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && chunk.block.text !== ''))) return true
  return false
}

// dsh-llm-retry already spends the policy's budget on a failure under its own code.
function dshRetries(policy, code) {
  return policy?.mode === 'always' || (policy?.mode === 'normal' && Array.isArray(policy.retryableCodes) && policy.retryableCodes.includes(code))
}

function retryPolicyOf(ctx, provider) {
  try {
    const resolved = serviceOf(ctx, 'llm')?.providerRetryPolicy?.(provider)
    if (resolved !== undefined) return resolved
  } catch {}
  return resolveRetryPolicy(undefined, 'ds-bot')
}

function retryDelayMs(policy, failure, retry, backoff, random) {
  const initialDelayMs = backoff?.initialDelayMs ?? policy.initialDelayMs
  const maxDelayMs = backoff?.maxDelayMs ?? policy.maxDelayMs
  const jitterRatio = backoff?.jitterRatio ?? policy.jitterRatio
  const providerAfter = failure?.providerRetryAfterMs
  if (providerAfter !== undefined && Number.isFinite(providerAfter) && providerAfter > 0) {
    if (providerAfter <= maxDelayMs) return providerAfter
    if (policy.mode === 'normal') return undefined
  }
  const exponential = Math.min(initialDelayMs * 2 ** Math.min(retry - 1, 1024), maxDelayMs)
  const jitter = 1 - jitterRatio + 2 * jitterRatio * random()
  return Math.min(exponential * jitter, maxDelayMs)
}

function waitRetryDelay(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortedAssembler(failure) {
  const assembler = new BlockAssembler()
  assembler.push({ type: 'finish', reason: { kind: 'aborted', failure: failure ?? { code: 'ABORTED', message: 'aborted' } } })
  return assembler
}

function canRetryPolicy(policy, code, retry) {
  if (policy?.mode !== 'normal' && policy?.mode !== 'always') return false
  if (NON_RETRYABLE_ALWAYS_CODES.has(code)) return false
  if (MALFORMED_TOOL_CODES.has(code)) return retry <= (policy.mode === 'normal' ? Math.min(MALFORMED_RETRIES, policy.maxRetries) : MALFORMED_RETRIES)
  if (policy.mode === 'always') return retry <= ALWAYS_AUX_RETRY_MAX
  if (policy.mode !== 'normal') return false
  return Array.isArray(policy.retryableCodes) && policy.retryableCodes.includes(code) && retry <= policy.maxRetries
}

// Auxiliary calls (memory, learning, handoff, steward, OCR, side chats, browser_task)
// bypass the agent loop's `agent/request-error` hook, so `dsh-llm-retry` never sees
// their transport, stream-idle or malformed-response failures. Retry those transient codes on the same
// route with the provider's own retry policy, discarding partial chunks from failed attempts.
export async function assembleLlmStream(ctx, options, { signal, backoff, random = Math.random } = {}) {
  const service = serviceOf(ctx, 'llm')
  if (service === undefined) throw Object.assign(new Error('DS Bot is shutting down'), { code: 'ABORTED', failure: { code: 'ABORTED', message: 'DS Bot is shutting down' } })
  const fused = options.signal && signal ? AbortSignal.any([options.signal, signal]) : (options.signal ?? signal)
  const request = fused === options.signal ? options : { ...options, signal: fused }
  if (request !== options && isPrefixReusableCompaction(options)) markPrefixReusableCompaction(request)
  for (let retry = 1; ; retry += 1) {
    const assembler = new BlockAssembler()
    let thrown
    try {
      for await (const chunk of service.stream(request)) assembler.push(chunk)
    } catch (error) {
      thrown = error
    }
    if (thrown !== undefined) {
      const failure = thrown?.failure ?? { code: thrown?.code, message: thrown?.message || String(thrown) }
      const code = failureCode(failure) ?? thrown?.code
      if (fused?.aborted || !TRANSIENT_LLM_CODES.has(code)) throw thrown
      const policy = retryPolicyOf(ctx, options.provider)
      if (!canRetryPolicy(policy, code, retry)) throw thrown
      const delayMs = retryDelayMs(policy, failure, retry, backoff, random)
      if (delayMs === undefined) throw thrown
      if (!await waitRetryDelay(delayMs, fused)) throw fused?.reason ?? thrown
      continue
    }
    const finish = assembler.finish
    if (finish.kind !== 'error' || fused?.aborted) return assembler
    const failure = finish.failure
    const code = failureCode(failure)
    if (!TRANSIENT_LLM_CODES.has(code)) return assembler
    const policy = retryPolicyOf(ctx, options.provider)
    if (!canRetryPolicy(policy, code, retry)) return assembler
    const delayMs = retryDelayMs(policy, failure, retry, backoff, random)
    if (delayMs === undefined) return assembler
    if (!await waitRetryDelay(delayMs, fused)) return abortedAssembler({ code: 'ABORTED', message: failure?.message ?? 'aborted' })
  }
}

export function install(rt) {
  const { ctx, state } = rt
  const lifetime = new AbortController()

  const malformedRetries = new WeakMap()
  const alwaysRetries = new WeakMap()
  const groupRetries = new WeakMap()
  const stallTimeoutRetries = new WeakMap()
  const singleToolRetries = new WeakMap()
  const scheduledTurns = new WeakMap()
  const effortSteps = new Map()
  const effortReplays = new Map()
  const effortReplayDiscards = new Map()
  const holdEffortReplayDiscard = (messageId) => {
    if (messageId === undefined) return () => {}
    effortReplayDiscards.set(messageId, (effortReplayDiscards.get(messageId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (effortReplayDiscards.get(messageId) ?? 0) - 1
      if (remaining > 0) effortReplayDiscards.set(messageId, remaining)
      else effortReplayDiscards.delete(messageId)
    }
  }
  rt.isEffortReplayDiscard = messageId => messageId !== undefined && effortReplayDiscards.has(messageId)

  // Selection write generations, counted in-memory per Session: every selection
  // recorded through this module advances the Session's counter. The off recovery
  // compares the counter across its asynchronous wait — a user re-asserting any level
  // (including the byte-identical default, which no equality check can see) while the
  // recovery waited owns the Session, and the recovery must not overwrite that pick
  // (#4057 review). The counter lives outside the persisted witness records: the
  // recovery's own continuation never survives a restart either, so durability would
  // buy nothing and the witness shape stays what it was.
  let selectionWrites = 0
  const sessionWriteGenerations = new Map()
  const advanceWriteGeneration = (sessionId) => {
    const next = ++selectionWrites
    sessionWriteGenerations.set(sessionId, next)
    return next
  }
  const writeGenerationOf = sessionId => sessionWriteGenerations.get(sessionId) ?? 0

  // Routes (provider/model keys) whose wire-level `off` refusal is proven durably.
  // The error recovery heals one Session, but the Bot settings still say `off`: the
  // startup model sync and every fresh part would write it straight back and die on the
  // exact same 400 again. The record suppresses `off` for the route everywhere a
  // desired effort is resolved, until the user explicitly picks a level again or the
  // route configuration the refusal was proven against changes (#4057 review).
  let effortEdits = 0
  const describedSettings = () => {
    try { return ctx.get?.('settings')?.describe?.({ redactSecrets: true }) } catch { return undefined }
  }
  const noteOffRefusal = (provider, model, { adaptive = false } = {}) => {
    if (readOnly()) return
    const ref = `${provider}/${model}`
    state.effortRefusals ??= {}
    const prior = state.effortRefusals[ref]
    const fingerprint = refusalFingerprint(ctx, provider, describedSettings())
    state.effortRefusals[ref] = {
      at: Date.now(),
      adaptive: adaptive === true || prior?.adaptive === true,
      fingerprint: fingerprint === undefined ? (prior?.fingerprint ?? null) : fingerprint,
    }
  }
  // The recorded refusal of `off` on one route, or undefined when the settings it was
  // proven against no longer match — a changed endpoint, protocol, model list or level
  // declaration makes the old evidence worthless, and the level deserves one fresh
  // attempt. Compat blocks never count: they are what the recovery itself writes.
  // When settings are transiently unreadable (`undefined`), conservatively keep the
  // existing record rather than deleting durable evidence (#4057 review).
  const offRefusalOf = (provider, model) => {
    const ref = `${provider}/${model}`
    const record = state.effortRefusals?.[ref]
    if (record === undefined) return undefined
    const fingerprint = refusalFingerprint(ctx, provider, describedSettings())
    if (fingerprint === undefined) return record
    if ((record.fingerprint ?? null) !== fingerprint) {
      delete state.effortRefusals[ref]
      return undefined
    }
    return record
  }
  rt.offRefusalOf = offRefusalOf
  // An explicit user pick of any thinking level for the route (the Bot's settings,
  // which is the only surface Bot sessions take levels from) retires the refusal
  // record: the user owns the level choice, and a later genuine refusal re-records
  // itself on the next failure.
  rt.noteUserEffortEdit = (ref) => {
    effortEdits += 1
    const route = splitRef(ref)
    if (route === undefined || state.effortRefusals === undefined) return
    delete state.effortRefusals[`${route.provider}/${route.model}`]
  }

  function releaseEffortReplay(replay) {
    if (effortReplays.get(replay.agent.id) === replay) effortReplays.delete(replay.agent.id)
    replay.signal?.removeEventListener('abort', replay.onAbort)
  }

  function finishEffortReplay(replay, { messageId, messageIds, failure, awaitFlush = false } = {}) {
    const { agent, turn } = replay
    if (effortReplays.get(agent.id) !== replay) return false
    const messages = [...replay.pending.values()].filter(({ message }) =>
      (messageIds === undefined || messageIds.has(message.id)) && (messageId === undefined || message.id === messageId))
    if (messages.length === 0) return false
    for (const { message } of messages) replay.pending.delete(message.id)
    if (replay.pending.size === 0) releaseEffortReplay(replay)
    let removed = false
    for (const { message } of messages) {
      const releaseDiscard = holdEffortReplayDiscard(message?.id)
      try { removed = agent.inbox.remove(message.id) || removed } catch (error) {
        if (!lifetime.signal.aborted) rt.warn('ds-bot: removing cancelled recovery input in %s failed: %s', agent.id, error)
      } finally {
        releaseDiscard()
      }
    }
    const settle = error => {
      try {
        rt.settleEffortReplay?.(agent.id, turn, messages.map(({ message }) => message.source), error)
      } catch (settlementError) {
        if (!lifetime.signal.aborted) rt.warn('ds-bot: settling cancelled recovery input in %s failed: %s', agent.id, settlementError)
      }
      return true
    }
    if (removed || awaitFlush) {
      const flushed = Promise.resolve().then(() => serviceOf(ctx, 'sessions')?.flush?.(agent.session))
      void flushed.catch(error => {
        if (!lifetime.signal.aborted) rt.warn('ds-bot: flushing cancelled recovery input in %s failed: %s', agent.id, error)
      })
      if (awaitFlush) return flushed.then(() => settle(failure), error => {
        settle(error)
        throw error
      })
    }
    return settle(failure)
  }

  function activeEffortBatch(replay) {
    const { agent, batch } = replay
    return batch !== undefined && agent.status === 'running' && rt.live?.get(agent.id)?.turn === batch.turn ? batch : undefined
  }

  rt.effortReplayTurn = sessionId => effortReplays.get(sessionId)?.turn
  rt.canStopEffortReplay = (sessionId, turn) => {
    const replay = effortReplays.get(sessionId)
    if (replay === undefined) return false
    const batch = activeEffortBatch(replay)
    if (batch !== undefined && (turn === replay.turn || turn === batch.turn)) {
      for (const id of replay.pending.keys()) if (batch.messages.has(id)) return true
    }
    return turn === replay.turn && rt.live?.get(sessionId)?.turn === undefined
      && [...replay.agent.inbox.nextStep, ...replay.agent.inbox.nextTurn].some(message => replay.pending.has(message.id))
  }
  rt.cancelEffortReplay = (sessionId, { turn, exchangeId } = {}) => {
    const replay = effortReplays.get(sessionId)
    if (replay === undefined) return false
    const batch = activeEffortBatch(replay)
    if (turn !== undefined && turn !== replay.turn && turn !== batch?.turn) return false
    const { agent } = replay
    const messages = [...replay.pending.values()].map(input => input.message)
      .filter(message => exchangeId === undefined || message.source?.exchangeId === exchangeId)
    const claimed = new Set(messages.filter(message => batch?.messages.has(message.id)).map(message => message.id))
    let restored = false
    if (claimed.size > 0) {
      // The replacement has not admitted these inputs. Abort it without clearing the
      // queue, then re-park the other inputs from the same batch at their old boundaries.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      rt.live.get(sessionId).switched = true
      const pending = new Set([...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(message => message.id))
      for (const message of [...batch.messages.values()].reverse()) {
        if (!claimed.has(message.id) && !pending.has(message.id)) {
          agent.inbox.prepend(batch.nextStep.has(message.id) ? 'next-step' : 'next-turn', message)
          restored = true
        }
      }
    }
    const stopped = new Set(claimed)
    // Own these discard notifications so the waiter settles at the barrier.
    try {
      for (const message of messages) {
        if (claimed.has(message.id)) continue
        replay.removing = message.id
        const releaseDiscard = holdEffortReplayDiscard(message?.id)
        try {
          if (agent.inbox.remove(message.id)) stopped.add(message.id)
        } finally {
          releaseDiscard()
        }
      }
    } finally {
      replay.removing = undefined
    }
    if (stopped.size === 0) return false
    const completion = finishEffortReplay(replay, { messageIds: stopped, awaitFlush: restored || stopped.size > claimed.size })
    // Any other recovered inputs now belong to the ordinary queue, without a wake.
    if (claimed.size > 0) releaseEffortReplay(replay)
    // Disposal listeners initiate cancellation synchronously. Stop callers await
    // the original completion and can still observe a storage failure.
    void Promise.resolve(completion).catch(() => {})
    return completion
  }
  // O(1) tracker of whether any streaming attempt in the current step per sessionId
  // emitted visible text or tool-call chunks, avoiding deprecated O(N) `snapshotEvents()`
  // scans. Never reset on `agent/assistant-stream` `start` for the same (turn, step), so
  // DSH's internal short retry cannot wipe partial output recorded on an earlier attempt.
  const stepOutput = new Map()
  const stepAttemptActivity = new Map()
  const stepProducedOutput = (agent, turn, step) => {
    const entry = agent?.id === undefined ? undefined : stepOutput.get(agent.id)
    return entry !== undefined && entry.turn === turn && entry.step === step && entry.hasOutput === true
  }
  const attemptSilenceMs = (agent, turn, step) => {
    const entry = agent?.id === undefined ? undefined : stepAttemptActivity.get(agent.id)
    if (entry === undefined || entry.turn !== turn || entry.step !== step) return 0
    return Math.max(0, Date.now() - (entry.lastChunkAt ?? entry.startedAt))
  }
  const noteProviderStreamDispatch = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const entry = stepAttemptActivity.get(sessionId)
    if (entry !== undefined && entry.lastChunkAt === undefined) entry.startedAt = Date.now()
  }
  const streamStallThresholdMs = () => {
    const configured = rt.config?.streamStallThresholdMs
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_STREAM_STALL_THRESHOLD_MS
  }
  const stepBudget = (map, agent, turn, step) => {
    let retries = map.get(agent)
    if (retries?.turn !== turn || retries?.step !== step) {
      retries = { turn, step, count: 0 }
      map.set(agent, retries)
    }
    return retries
  }
  ctx.on?.('agent/pre-step', async ({ agent, turn, step, signal, messages, modelSelection }, next) => {
    if (agent?.id !== undefined) {
      stepOutput.delete(agent.id)
      stepAttemptActivity.delete(agent.id)
      effortSteps.delete(agent.id)
    }
    const decision = await next()
    if (decision?.kind === 'enter' && !signal?.aborted && modelSelection?.reasoningEffort !== undefined && rt.isBotSession?.(agent.id)) {
      // Replay inbox messages, not the context and attachment projections built by the hooks.
      const accepted = new Set(decision.messages.map(message => message.id))
      effortSteps.set(agent.id, { turn, step, selection: modelSelection, messages: (messages ?? []).filter(message => accepted.has(message.id)), signal })
    }
    if (step === 1 && signal !== undefined && rt.chatOwners?.has(agent.id) && !rt.taskOwners?.has(agent.id)
      && decision?.kind === 'enter' && decision.messages.some(message => message.source.kind === 'schedule')) {
      scheduledTurns.set(signal, { retries: 0 })
    }
    return decision
  }, { prepend: true })
  ctx.on?.('agent/assistant-stream', ({ agent, frame } = {}) => {
    const id = agent?.id
    if (id === undefined || frame === undefined) return
    if (frame.type === 'start') {
      stepAttemptActivity.set(id, { turn: frame.turn, step: frame.step, startedAt: Date.now(), lastChunkAt: undefined })
      const current = stepOutput.get(id)
      if (current === undefined || current.turn !== frame.turn || current.step !== frame.step) {
        stepOutput.set(id, { turn: frame.turn, step: frame.step, hasOutput: false })
      }
      return
    }
    if (frame.type === 'chunk') {
      const activity = stepAttemptActivity.get(id)
      if (activity !== undefined && activity.turn === frame.turn && activity.step === frame.step) {
        if (frame.chunk?.type !== 'finish' && frame.chunk?.type !== 'usage') {
          activity.lastChunkAt = Date.now()
        }
      }
      if (!chunkHasOutput(frame.chunk)) return
      const current = stepOutput.get(id)
      if (current !== undefined) current.hasOutput = true
      else stepOutput.set(id, { turn: frame.turn, step: frame.step, hasOutput: true })
    }
  })
  ctx.on?.('session/event', (session, event) => {
    if (event?.type === 'model/selection' && session?.id !== undefined) {
      advanceWriteGeneration(session.id)
    }
    const replay = effortReplays.get(session?.id)
    if (event?.type === 'turn/start' && replay !== undefined && event.data.turn !== replay.turn) {
      // DSH opens the turn before claiming the inbox. Record bucket identity here;
      // agent/inbox/claimed supplies the complete batch, including non-replay input.
      replay.batch = { turn: event.data.turn, nextStep: new Set(replay.agent.inbox.nextStep.map(message => message.id)), messages: new Map() }
    }
    if (event?.type === 'user/message') {
      const attempt = effortSteps.get(session?.id)
      if (attempt !== undefined) attempt.admitted = true
      const messageId = event.data?.id ?? event.data?.message?.id
      replay?.batch?.messages.delete(messageId)
      if (replay?.pending.delete(messageId) && replay.pending.size === 0) releaseEffortReplay(replay)
    }
    if (event?.type === 'turn/end' && session?.id !== undefined) {
      stepOutput.delete(session.id)
      stepAttemptActivity.delete(session.id)
      effortSteps.delete(session.id)
      if (replay !== undefined && event.data?.turn !== replay.turn && rt.live?.get(session.id)?.switched === true) {
        // A part switch already owns the input claimed by its turn.
        for (const [id, input] of replay.pending) if (input.claimedTurn === event.data.turn) replay.pending.delete(id)
        if (replay.pending.size === 0) releaseEffortReplay(replay)
      }
    }
  })
  ctx.on?.('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!Number.isSafeInteger(turn)) return
    const replay = effortReplays.get(agent.id)
    if (replay?.batch?.turn === turn) replay.batch.messages.set(message.id, message)
    const input = replay?.pending.get(message.id)
    if (input !== undefined) input.claimedTurn = turn
  })
  ctx.on?.('agent/inbox/discarded', ({ agent, message }) => {
    const replay = effortReplays.get(agent.id)
    if (replay?.pending.has(message.id) && replay.removing !== message.id && !rt.isMovingInboxMessage?.(message.id)) {
      const releaseDiscard = holdEffortReplayDiscard(message.id)
      queueMicrotask(releaseDiscard)
      finishEffortReplay(replay, { messageId: message.id })
    }
  })
  ctx.on?.('agent/error', ({ agent, turn, step, error }) => {
    if (readOnly()) return
    const id = agent?.id
    if (id === undefined) return
    const attempt = effortSteps.get(id)
    if (attempt === undefined) return
    // An explicit effort the adapter refuses by name, or the wire-level 'off' refusal:
    // a config-declared `off` is omission-on-the-wire, which an adaptive-only model
    // (claude-opus-5-5) or a strict gateway rejects as a plain 400 rather than as
    // UNSUPPORTED_REASONING_EFFORT. That 400 is the only proof the level cannot run,
    // so the same recovery clears it instead of failing every later turn (#4057).
    // Nearly every 400 normalizes to INVALID_REQUEST, so the wire-level match is kept
    // narrow: the message must accuse the request-level thinking/reasoning parameter
    // itself. A 400 that names a tool schema parameter (even one called `effort`) or
    // historical messages[...] thinking blocks is never effort evidence — dropping the
    // level for it would silently rewrite a healthy user selection and heal nothing.
    const failure = error?.failure ?? error
    const code = failureCode(failure)
    const evidence = offEffortRefusalOf(failure)
    const effortRejected = code === 'UNSUPPORTED_REASONING_EFFORT'
      || (code === 'INVALID_REQUEST' && attempt.selection?.reasoningEffort === 'off' && evidence.refusal)
    if (!effortRejected) return
    if (attempt.turn !== turn || attempt.step !== step || attempt.signal?.aborted || !rt.isBotSession?.(id)) return
    effortSteps.delete(id)
    const current = agent.model.current()
    if (current === undefined || !sameSelection(current, attempt.selection)) return
    const route = { provider: current.provider, model: current.model }
    // The wire-level 'off' refusal is proven against `off` alone, and an unset effort
    // is omission-on-the-wire again on a pi-ai route without a profile level —
    // byte-for-byte the request that just failed. The clear below still has to happen
    // synchronously (this event precedes turn/end, whose Session publication cannot be
    // re-entered), so stepping up to a positive level is the continuation's first job,
    // before anything reruns the input (#4057).
    const offWireRefusal = code === 'INVALID_REQUEST' && attempt.selection?.reasoningEffort === 'off'
    // An endpoint that itself demands adaptive thinking cannot serve ANY positive level
    // in the budget wire shape either — the step-up would re-ask the exact shape it
    // just refused. Declaring the adaptive compat on the route's model entry first is
    // what makes the positive level real (#4057 review).
    const compatWrite = offWireRefusal && evidence.adaptive && typeof rt.enableAdaptiveCompat === 'function'
      ? Promise.resolve(rt.enableAdaptiveCompat(route.provider, route.model)).then(written => written === true, (error) => {
          rt.warn('ds-bot: the adaptive thinking compat of %s/%s could not be written: %s', route.provider, route.model, error)
          return false
        })
      : undefined
    // `off` is proven dead on this route by either shape of refusal: the wire-level 400
    // the endpoint answers it with, and the client-side UNSUPPORTED_REASONING_EFFORT a
    // catalog `off: null` declaration raises before the request even leaves. When no
    // adaptive compat write is required, record it synchronously; when an adaptive
    // compat write IS required, defer recording until `compatReady` actually succeeds
    // so a failed write never persists an `effortRefusals` record that lets `desiredEffort`
    // force budget-shaped step-up after restart (#4057 review).
    if (attempt.selection?.reasoningEffort === 'off' && compatWrite === undefined) {
      noteOffRefusal(route.provider, route.model, { adaptive: evidence.adaptive })
    }
    const entry = rt.live?.get(id)
    const unadmitted = attempt.admitted ? [] : attempt.messages
    const replay = step === 1 && entry?.turn === turn && unadmitted.length > 0 && !effortReplays.has(id)
      ? { agent, turn, signal: attempt.signal, pending: new Map(unadmitted.map(message => [message.id, { message }])) }
      : undefined
    try {
      // This event precedes turn/end, whose Session publication cannot be re-entered.
      // Clearing the explicit effort also removes the condition for another repair.
      agent.model.select(route)
      if (unadmitted.length > 0) rt.restoreStepInput(agent, unadmitted)
      recordSelection(id, route)
      sessionSelections.set(id, route)
      // Keep the delivery and group waiter bound to the replayed input.
      if (replay !== undefined) {
        replay.onAbort = () => queueMicrotask(() => finishEffortReplay(replay))
        replay.signal?.addEventListener('abort', replay.onAbort, { once: true })
        effortReplays.set(id, replay)
        entry.switched = true
      }
    } catch (error) {
      rt.warn('ds-bot: could not clear the reasoning effort for %s: %s', id, error)
      return
    }
    // The selection generation right after the clear: any later select — a user pick
    // in the Bot's settings, a direct DSH model picker write, or another sync write —
    // advances it, and the step-up below must then not overwrite what the user chose
    // while the recovery waited.
    const generationAfterClear = writeGenerationOf(id)
    const effortEditsBeforeWait = effortEdits
    void (async () => {
      // A wire-level 'off' refusal heals only by asking a positive level: the cleared
      // selection and `off` reach the wire the same way (omission) wherever no profile
      // level stands in. The compat write comes first — on an adaptive-only endpoint a
      // positive level in the budget wire shape fails the same way — then the step-up
      // to the first positive level the model declares, so the retry and later user
      // turns never repeat the byte-for-byte rejected request. The named refusal keeps
      // the plain clear: there the level itself was rejected by name and the provider
      // default is the documented landing.
      if (offWireRefusal && !readOnly()) {
        try {
          const compatReady = compatWrite === undefined ? true : await compatWrite
          if (!compatReady) {
            rt.warn('ds-bot: the positive thinking level for %s could not be made wire-compatible; keeping the cleared selection', id)
          } else {
            if (compatWrite !== undefined && effortEdits === effortEditsBeforeWait) {
              noteOffRefusal(route.provider, route.model, { adaptive: evidence.adaptive })
            }
            const reasoning = await reasoningOf(`${route.provider}/${route.model}`)
            const positive = reasoning?.efforts?.find(effort => effort.id !== 'off')?.id
            const live = agent.model.current()
            const writeGeneration = writeGenerationOf(id)
            // The user re-asserting any level while the recovery waited (even the
            // byte-identical default, which no equality check can see) owns the Session;
            // stepping up over that pick would silently undo it (#4057 review).
            if (positive !== undefined && live !== undefined && sameSelection(live, route) && writeGeneration === generationAfterClear) {
              agent.model.select({ ...route, reasoningEffort: positive })
              recordSelection(id, { ...route, reasoningEffort: positive })
              sessionSelections.set(id, { ...route, reasoningEffort: positive })
            }
          }
        } catch (error) {
          rt.warn('ds-bot: could not step %s up from the refused off thinking level: %s', id, error)
        }
      }
      try {
        await serviceOf(ctx, 'sessions')?.flush?.(agent.session)
        await rt.save()
      } catch (error) {
        rt.warn('ds-bot: could not flush the reasoning effort recovery for %s: %s', id, error)
      }
      // Once input has been admitted or tools have run, leave turn replay to Retry.
      if (replay === undefined) return
      await agent.whenIdle()
      if (effortReplays.get(id) !== replay) return
      if (attempt.signal?.aborted || readOnly() || lifetime.signal.aborted || !rt.isBotSession?.(id)) {
        finishEffortReplay(replay)
        return
      }
      const pending = new Set([...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(message => message.id))
      if (![...replay.pending.keys()].some(messageId => pending.has(messageId))) {
        finishEffortReplay(replay)
        return
      }
      rt.redriveInbox(agent)
      await agent.whenIdle()
      finishEffortReplay(replay, { failure: error.failure ?? error })
    })().catch(recoveryError => {
      if (replay !== undefined) finishEffortReplay(replay, { failure: error.failure ?? error })
      rt.warn('ds-bot: could not resume %s after clearing the reasoning effort: %s', id, recoveryError)
    })
  })
  serviceOf(ctx, 'systemPrompt')?.context?.({
    name: 'ds-bot:single-tool-retry',
    order: 0,
    required: true,
    text: ({ agent, signal }) => {
      if (agent === undefined || signal === undefined || signal.aborted || singleToolRetries.get(signal) !== agent.id) return ''
      singleToolRetries.delete(signal)
      return 'For this response only, call at most one tool. If you need more than one tool, wait for the result before calling another.'
    },
  })
  // A retry after malformed tool-call arguments (often parallel calls fused into one) asks for
  // one tool call, whoever decided the retry.
  const askOneTool = (agent, signal, failure) => {
    if (signal !== undefined && (failure.code === 'INVALID_TOOL_ARGUMENTS' || (failure.code === 'MALFORMED_RESPONSE' && failure.message?.startsWith('Tool call "')))) {
      singleToolRetries.set(signal, agent.id)
    }
  }
  ctx.on?.('agent/request-error', async (payload, next) => {
    const { agent, turn, step, signal, failure } = payload
    const code = failureCode(failure)
    // LOCAL_AGENT_QUOTA only surfaces after LocalAgentAdapter has exhausted every
    // healthy same-engine sibling account (or after partial output already streamed);
    // never let a DSH retry policy spin on an exhausted pool.
    if (!signal?.aborted && (code === INPUT_CONTENT_BLOCKED || code === 'UNSUPPORTED_REASONING_EFFORT' || code === 'LOCAL_AGENT_QUOTA') && rt.isBotSession(agent.id)) return undefined
    const policy = payload.retryPolicy ?? retryPolicyOf(ctx, payload.provider)
    const hadOutputBeforeNext = stepProducedOutput(agent, turn, step)
    const silentMs = code === 'TIMEOUT' ? attemptSilenceMs(agent, turn, step) : 0
    if (code === 'TIMEOUT' && !signal?.aborted && rt.isBotSession(agent.id) && silentMs >= streamStallThresholdMs()) {
      const stalls = stepBudget(stallTimeoutRetries, agent, turn, step)
      if (stalls.count >= STALL_TIMEOUT_MAX_RETRIES) {
        rt.warn?.(`Stopping repeated stream-stall timeout retries for ${agent.id} after ${stalls.count} retry (turn ${turn}, step ${step}, silent ${silentMs}ms)`)
        return undefined
      }
      stalls.count += 1
    }
    // DSH's `retryPolicy.mode === 'always'` ignores both retryableCodes and maxRetries,
    // which turns fatal quota/auth errors or persistent provider failures into an endless
    // loop. Short-circuit fatal codes and cap transient retries per step for Bot sessions,
    // while handling `MALFORMED_RESPONSE` / `INVALID_TOOL_ARGUMENTS` directly below so its
    // independent cap and `singleToolRetries` hint always stay active.
    let decided
    const totalRetries = stepBudget(alwaysRetries, agent, turn, step)
    if (!signal?.aborted && rt.isBotSession(agent.id) && policy?.mode === 'always') {
      if (NON_RETRYABLE_ALWAYS_CODES.has(code)) return undefined
      if (MALFORMED_TOOL_CODES.has(code)) {
        decided = undefined
      } else {
        if (totalRetries.count >= ALWAYS_RETRY_MAX) {
          rt.warn(`Stopping retry loop for ${agent.id} after ${totalRetries.count} attempts (turn ${turn}, step ${step}, code ${code ?? 'UNKNOWN'})`)
          return undefined
        }
        totalRetries.count += 1
        decided = await next()
      }
    } else if (failure?.code === 'INVALID_REQUEST' && code === 'SERVER' && rt.isBotSession(agent.id)) {
      // Let DSH record the MaaS retry against the same step budget as any
      // other server error. Preserve the adapter's original failure on exit.
      if (signal?.aborted || hadOutputBeforeNext || policy?.mode !== 'normal'
        || dshRetries(policy, failure.code) || !dshRetries(policy, code)) return next()
      payload.failure = { ...failure, code }
      try {
        decided = await next()
        if (decided?.kind === 'retry') totalRetries.count += 1
        return decided
      } finally {
        payload.failure = failure
      }
    } else {
      decided = await next()
      if (decided?.kind === 'retry' && rt.isBotSession(agent.id)) totalRetries.count += 1
    }
    // Let the provider retry first. Resume only the failed request, not the entire
    // occurrence: earlier steps may already have run tools with side effects.
    const scheduled = signal === undefined ? undefined : scheduledTurns.get(signal)
    if (scheduled !== undefined && decided === undefined && !signal.aborted && policy?.mode !== 'always'
      && (code === 'TRANSPORT' || code === 'SERVER') && scheduled.retries < SCHEDULED_REQUEST_RETRIES
      && totalRetries.count < ALWAYS_RETRY_MAX) {
      const delay = retryDelayMs(policy, failure, scheduled.retries + 1, rt.config?.llmRetryBackoff, Math.random)
      if (delay === undefined) return undefined
      scheduled.retries += 1
      totalRetries.count += 1
      return await waitRetryDelay(delay, AbortSignal.any([signal, lifetime.signal])) ? { kind: 'retry' } : undefined
    }
    // Group turns retry transient provider overload with longer bounded waits (10s -> 120s)
    // after DSH's own short normal-mode retry budget runs out (#2555). Skip local-agent
    // routes, disabled retry policies, and any step that already emitted output or tool
    // calls on any attempt so nothing is duplicated.
    if (decided === undefined && signal !== undefined && !signal.aborted
      && rt.groupOwners?.has(agent.id) && !rt.isLocalAgentRoute?.(payload.provider)
      && policy?.mode === 'normal' && (policy.maxRetries ?? 1) > 0
      && GROUP_OVERLOAD_CODES.has(code) && totalRetries.count < ALWAYS_RETRY_MAX
      // A user who unchecks the normalized code (pi-ai overload maps to SERVER, so
      // unchecking SERVER rules it out too) excludes it from DSH's own short retry;
      // the group fallback must not treat that exclusion as budget exhaustion.
      && (!Array.isArray(policy.retryableCodes) || policy.retryableCodes.includes(code))
      && !hadOutputBeforeNext && !stepProducedOutput(agent, turn, step)) {
      const retries = stepBudget(groupRetries, agent, turn, step)
      if (retries.count < GROUP_OVERLOAD_RETRIES) {
        // The retry count is bounded, so a user's small llmRetryBackoff pacing stays
        // honored; but its small maxDelayMs must not cap the Retry-After window —
        // providerAfter > maxDelayMs makes retryDelayMs return undefined and the group
        // overload retry would be silently skipped. The window is the long backstop
        // this fallback exists for, so it never shrinks below GROUP_OVERLOAD_BACKOFF's.
        const hostBackoff = rt.config?.llmRetryBackoff
        const backoff = hostBackoff === undefined ? GROUP_OVERLOAD_BACKOFF : {
          ...GROUP_OVERLOAD_BACKOFF,
          ...hostBackoff,
          maxDelayMs: Math.max(hostBackoff.maxDelayMs ?? 0, GROUP_OVERLOAD_BACKOFF.maxDelayMs),
        }
        const delay = retryDelayMs(policy, failure, retries.count + 1, backoff, Math.random)
        if (delay === undefined) return undefined
        retries.count += 1
        totalRetries.count += 1
        rt.touchRoomTurn?.(agent.id)
        rt.warn?.(`Retrying overloaded group request for ${agent.id} (turn ${turn}, step ${step}, code ${code}, retry ${retries.count}/${GROUP_OVERLOAD_RETRIES}, wait ${Math.round(delay)}ms)`)
        const waited = await waitRetryDelay(delay, AbortSignal.any([signal, lifetime.signal]))
        if (!waited) return undefined
        rt.touchRoomTurn?.(agent.id)
        return { kind: 'retry' }
      }
    }
    if (!MALFORMED_TOOL_CODES.has(code) || signal?.aborted || !rt.isBotSession(agent.id)) return decided
    // A retry policy may name MALFORMED_RESPONSE (DSH 0.2.2-rc.5 offers it as a choice), so
    // dsh-llm-retry may retry first.
    if (decided !== undefined) {
      if (decided.kind === 'retry') askOneTool(agent, signal, failure)
      return decided
    }
    let retries = malformedRetries.get(agent)
    if (retries?.turn !== turn || retries?.step !== step) {
      retries = { turn, step, count: 0 }
      malformedRetries.set(agent, retries)
    }
    // One retry budget: the DS Bot budget does not follow a DSH budget already spent on this
    // failure, a Gemini stop's PI_AI_ERROR or a MALFORMED_RESPONSE that a normal policy names.
    if (code !== failure.code && policy?.mode !== 'always' && dshRetries(policy, failure.code)) return undefined
    if (code === failure.code && policy?.mode === 'normal' && dshRetries(policy, code)) return undefined
    if (!canRetryPolicy(policy, code, retries.count + 1)) return undefined
    retries.count += 1
    rt.warn(`Retrying malformed model response for ${agent.id} (turn ${turn}, step ${step}, retry ${retries.count}/${MALFORMED_RETRIES})`)
    if (!await waitRetryDelay(250, signal)) return undefined
    askOneTool(agent, signal, failure)
    return { kind: 'retry' }
  }, { prepend: true })

  let closing = false
  let modelsSynced = null
  // A model service that cannot be read means the host is going away.
  const llm = () => closing ? undefined : serviceOf(ctx, 'llm')
  const readOnly = () => rt.readOnly?.() !== undefined
  const storeLoaded = () => rt.hasLoaded === undefined || rt.hasLoaded() === true
  let catalogCache = { at: 0, value: [] }
  let catalogPending
  let previewPending
  let catalogPreview
  let catalogReads = 0
  let keptRead = 0
  let droppedAt = 0
  // Routes DSH serves that cannot answer a request at all — a hosted loop engine
  // publishes one so its Sessions can be prompted. Once one refuses with
  // HOSTED_ENGINE_ROUTE it is remembered with the models its provider served then,
  // and nothing chooses it again until that provider serves different models.
  const refused = new Map()
  const answerable = entries => (refused.size === 0 ? entries : entries.filter(entry => !refused.has(entry.ref)))
  // The models a ref's provider serves, as a string to compare; undefined when it
  // cannot be listed, e.g. the provider is not registered.
  async function servedModels(ref) {
    const service = llm()
    if (service === undefined) return undefined
    try { return JSON.stringify(await service.listModels(splitRef(ref).provider)) } catch { return undefined }
  }
  // An adapter update may have replaced a refused placeholder with a real route, which
  // serves other models; the same models again are the same route, still refused.
  async function forgetChangedRefusals() {
    for (const [ref, served] of refused) {
      const now = await servedModels(ref)
      if (now !== undefined && now !== served) refused.delete(ref)
    }
  }
  // A model's thinking levels, resolved once and kept for a short while: they change
  // only with the provider, which also drops the catalog cache.
  const reasoningCache = new Map()
  let syncedKey
  const dropCatalog = () => {
    droppedAt = ++catalogReads
    catalogCache = { at: 0, value: [] }
    catalogPending = undefined
    previewPending = undefined
    catalogPreview = undefined
    reasoningCache.clear()
  }
  // A key set or a sign-in may be the user's fix for a Bot's failed turn (turns.js); a
  // key removed or a sign-out is not. A provider added or removed changes whether a
  // Session's selection names a real adapter, so the team's models are applied again:
  // once after the burst of registrations a start makes, not once per registration,
  // and without a timer that keeps running (#1937).
  let adaptersSyncTimer
  const syncAfterAdapters = () => {
    if (closing || readOnly() || !storeLoaded()) return
    if (adaptersSyncTimer !== undefined) clearTimeout(adaptersSyncTimer)
    adaptersSyncTimer = setTimeout(() => {
      adaptersSyncTimer = undefined
      if (closing || readOnly() || !storeLoaded()) return
      void syncModels().catch(error => rt.warn('ds-bot: models after a provider change not applied: %s', error))
    }, ADAPTERS_SYNC_MS)
    adaptersSyncTimer.unref?.()
  }
  ctx.on?.('llm/adapters-updated', async () => {
    dropCatalog()
    rt.contextRuntime?.clearWindowCache?.()
    if (typeof rt.contextRuntime?.reconcileLearnedCeilings === 'function') {
      rt.contextRuntime.reconcileLearnedCeilings({ adaptersUpdated: true })
    } else {
      rt.contextRuntime?.clearLearnedCeiling?.()
    }
    syncedKey = undefined
    await forgetChangedRefusals()
    syncAfterAdapters()
  })
  ctx.on?.('credentials/reference-updated', async (ref) => {
    dropCatalog()
    if (await inPlace(credentials => credentials.describe(ref))) rt.unblockBots?.({ ref })
  })
  // A sign-in writes the account's record. A sign-out removes it, and so does a token
  // the provider refused, while the turn that failed on it still runs. Other plugins'
  // records (an OAuth token refresh) say nothing about the account.
  ctx.on?.('credentials/record-updated', async (key) => {
    dropCatalog()
    if (String(key) !== ACCOUNT_RECORD) return
    if (await inPlace(credentials => credentials.describeRecord(key))) rt.unblockBots?.({ signedIn: true })
  })
  ctx.on?.('settings/document-updated', (ns) => {
    dropCatalog()
    if (ns === undefined || ns === 'llm-pi-ai' || ns === 'llm-deepseek' || String(ns).startsWith('llm-')) {
      rt.contextRuntime?.clearWindowCache?.()
      if (typeof rt.contextRuntime?.reconcileLearnedCeilings === 'function') {
        rt.contextRuntime.reconcileLearnedCeilings({ namespace: ns })
      } else {
        rt.contextRuntime?.clearLearnedCeiling?.()
      }
    }
  })

  // Whether a credential is there after a change. One that cannot be read counts as
  // there, so a fix is not missed.
  async function inPlace(describe) {
    const credentials = ctx.get?.('credentials')
    if (credentials === undefined) return true
    try { return (await describe(credentials))?.configured !== false } catch { return true }
  }

  function workspaceModels(ref, scope) {
    if (scope === undefined || rt.localAgentWorkspaceModels === undefined) return undefined
    const route = splitRef(ref)
    if (route === undefined) return undefined
    scope.models ??= new Map()
    if (!scope.models.has(ref)) scope.models.set(ref, rt.localAgentWorkspaceModels(route.provider, route.model, scope.cwd, { discoverDefault: scope.discoverDefault }))
    return scope.models.get(ref)
  }
  rt.workspaceModels = workspaceModels

  // The thinking levels a model serves: `{efforts: [{id, name, description?}],
  // defaultEffort?}`, or undefined when it has none or the provider cannot say.
  async function reasoningOf(ref, scope) {
    const scoped = workspaceModels(ref, scope)
    if (scoped !== undefined) return (await scoped).find(entry => entry.id === splitRef(ref).model)?.reasoning
    const now = Date.now()
    const cached = reasoningCache.get(ref)
    if (cached !== undefined && now - cached.at < CATALOG_TTL_MS) return cached.value
    const route = splitRef(ref)
    const service = llm()
    if (service === undefined) return undefined
    const generation = droppedAt
    const info = route === undefined ? undefined : await service.resolveModelInfo?.(route.provider, route.model).catch(() => undefined)
    const value = info?.reasoning === undefined ? undefined : {
      efforts: (info.reasoning.efforts ?? []).map(effort => ({ id: effort.id, name: effort.name ?? effort.id, ...(effort.description ? { description: effort.description } : {}) })),
      ...(info.reasoning.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort }),
    }
    if (generation !== droppedAt || llm() === undefined) return value
    const at = Date.now()
    for (const [key, entry] of reasoningCache) {
      if (at - entry.at >= CATALOG_TTL_MS) reasoningCache.delete(key)
    }
    reasoningCache.set(ref, { at, value })
    return value
  }

  // A provider's model list can change in DSH settings without any event, so a picker
  // that is about to be used asks for a `fresh` one. Entries for models a Bot uses
  // also carry their `reasoning`, so the picker can offer thinking levels.
  const catalog = async options => (await listedCatalog(options)).entries
  const catalogReady = () => {
    const hasEntries = catalogCache.value.length > 0
    if (!hasEntries && !(catalogCache.failed?.size > 0)) return false
    return Date.now() - catalogCache.at < (hasEntries ? CATALOG_OK_TTL_MS : CATALOG_TTL_MS)
  }
  const keptCatalog = () => ({ entries: answerable(catalogCache.value), failed: catalogCache.failed ?? new Set() })

  // Fresh picker reads keep their own listing. Normal reads, including startup
  // model sync and the state warmup, can share one complete read.
  async function listedCatalog({ fresh = false, localReasoning = true } = {}) {
    if (fresh || !localReasoning) return readCatalog(localReasoning)
    if (catalogReady()) return keptCatalog()
    if (catalogPending === undefined) {
      const pending = readCatalog(true).finally(() => {
        if (catalogPending === pending) catalogPending = undefined
      })
      catalogPending = pending
    }
    return catalogPending
  }

  const visibleCatalog = () => catalogPreview ?? catalogCache.value
  async function prepareStateCatalog() {
    if (catalogReady()) return
    // Only a cold state needs a preview. A complete catalog stays visible
    // during refresh and the preview never counts as a full cache hit.
    while (catalogCache.at === 0 && llm() !== undefined) {
      const generation = droppedAt
      if (previewPending === undefined) {
        const pending = readCatalog(false).then(({ entries }) => {
          if (generation === droppedAt && catalogCache.at === 0 && llm() !== undefined) catalogPreview = entries
        }).catch(error => {
          if (previewPending === pending) previewPending = undefined
          throw error
        })
        previewPending = pending
      }
      await previewPending
      if (generation === droppedAt) break
    }
    if (!catalogReady() && catalogPending === undefined && llm() !== undefined) {
      void listedCatalog().catch(error => rt.warn?.('ds-bot: model catalog warmup failed: %s', error))
    }
  }

  // A failed provider listing is unknown, which is different from serving no models.
  async function readCatalog(localReasoning) {
    // The host is gone: the last answer stands, and no service is read again.
    const service = llm()
    if (service === undefined) return keptCatalog()
    const read = ++catalogReads
    const entries = []
    const failed = new Set()
    for (const provider of service.listProviders()) {
      // A local-agent route owned by another adapter is not offered by DS Bot.
      if (rt.isLocalAgentRoute?.(provider.id) && rt.isLocalAgentAvailable?.(provider.id) === false) continue
      let models = []
      try { models = await service.listModels(provider.id) } catch (error) {
        failed.add(provider.id)
        rt.warn?.('ds-bot: models of %s not listed: %s', provider.id, error)
        continue
      }
      const rawProviderName = typeof provider.name === 'string' ? provider.name.trim() : ''
      const providerName = displayNameOf(provider.id, rawProviderName === '' ? provider.id : rawProviderName)
      for (const model of models) {
        entries.push({
          ref: `${provider.id}/${model.id}`,
          provider: provider.id,
          providerName,
          id: model.id,
          name: model.name ?? model.id,
          ...(model.inputModalities ? { input: [...model.inputModalities] } : {}),
        })
      }
    }
    // The host was disposed while the models were listed: keep the answer, skip the
    // work that would read other services.
    if (llm() === undefined) return { entries: answerable(entries), failed }
    // DSH serves a provider's models whether or not its key is set; without one, every
    // turn on them fails.
    const missing = await rt.missingKeys?.([...new Set(entries.map(entry => entry.provider))]) ?? new Set()
    for (const entry of entries) if (missing.has(entry.provider)) entry.needsKey = true
    // A key can arrive without an event (an environment variable at the next start), so
    // a provider listed with its key again lifts what its missing key blocked.
    rt.unblockBots?.({ keyed: new Set(entries.filter(entry => !entry.needsKey).map(entry => entry.provider)) })
    const used = new Set(Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel].filter(Boolean)))
    if (!localReasoning) {
      for (const ref of used) if (isLocal(ref)) used.delete(ref)
    }
    await Promise.all(entries.filter(entry => used.has(entry.ref)).map(async (entry) => {
      const reasoning = await reasoningOf(entry.ref)
      if (reasoning !== undefined) entry.reasoning = reasoning
    }))
    if (llm() === undefined) return keptCatalog()
    if (localReasoning && read < keptRead && keptRead > droppedAt) return keptCatalog()
    if (read < droppedAt) {
      const live = new Set(llm()?.listProviders().map(provider => provider.id))
      return {
        entries: answerable(entries.filter(entry => live.has(entry.provider))),
        failed: new Set([...failed].filter(id => live.has(id))),
      }
    }
    if (localReasoning) {
      keptRead = read
      catalogCache = { at: Date.now(), value: entries, failed }
      catalogPreview = undefined
      previewPending = undefined
    }
    return { entries: answerable(entries), failed }
  }

  // The profile default model of DSH as set, served or not, and able to answer.
  const defaultRef = () => {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (!selection?.provider || !selection?.model) return undefined
    const ref = `${selection.provider}/${selection.model}`
    return refused.has(ref) ? undefined : ref
  }
  // A model whose provider has no key fails every turn, so no Bot is given one unasked.
  const keyed = entries => entries.filter(entry => entry.needsKey !== true)
  const isLocal = ref => rt.isLocalAgentRef?.(ref) === true
  // Matches DSH's attachment admission (commands.js): a model rejects images only when
  // its resolved `inputModalities` is defined and omits 'image'. When `listModels` omits
  // `inputModalities`, confirm via `resolveModelInfo` before picking the route for a room.
  const acceptsImagesListed = entry => entry !== undefined && (entry.input === undefined || entry.input.includes('image'))
  async function acceptsImages(entry) {
    if (!acceptsImagesListed(entry)) return false
    if (entry.input !== undefined) return true
    const service = llm()
    if (typeof service?.resolveModelInfo !== 'function') return true
    try {
      const info = await service.resolveModelInfo(entry.provider, entry.id)
      return info?.inputModalities === undefined || info.inputModalities.includes('image')
    } catch {
      return true
    }
  }
  async function firstImageCapable(entries) {
    for (const entry of entries) {
      if (await acceptsImages(entry)) return entry.ref
    }
    return undefined
  }
  // Nor is a Bot given a local agent unasked: what it runs on changes only in its settings.
  const usableOf = entries => keyed(entries).filter(entry => !isLocal(entry.ref))
  // By the catalog as last listed, without waiting for a fresh one.
  const isUsable = ref => keyed(visibleCatalog()).some(entry => entry.ref === ref)
  // The profile default model of DSH, when it is served and usable; else the first
  // usable model; else none.
  function pickDefault(entries) {
    const usable = usableOf(entries)
    const ref = defaultRef()
    // Neither a refused route nor one that fails for a missing key is picked.
    const list = answerable(usable)
    return list.find(entry => entry.ref === ref)?.ref ?? list[0]?.ref
  }
  const defaultModel = async () => pickDefault(await catalog())

  // The model a create that names none starts on: the team's pick while the catalog
  // still serves it, else the DSH default. A create fixes the ref then, so a later
  // change of either default leaves the Bot alone.
  const pickBotDefault = (entries) => {
    const preferred = state.prefs.defaultBotModel
    return !isLocal(preferred) && entries.some(entry => entry.ref === preferred) ? preferred : pickDefault(entries)
  }
  const defaultBotModel = async () => pickBotDefault(await catalog())

  // A local agent's model, by its full ref only, so a short name never moves a Bot onto
  // a CLI. Its CLI is asked only when DS Bot does not know the model yet.
  async function resolveLocalModel(ref, scope) {
    const { provider, model } = splitRef(ref)
    if (rt.isLocalAgentAvailable?.(provider) === false) throw new Error(`Model ${ref} is not available: its local agent route is not registered`)
    const service = llm()
    if (service === undefined) throw new Error('DS Bot is shutting down')
    const scoped = workspaceModels(ref, scope)
    const known = scoped === undefined ? await service.listModels(provider).catch(() => []) : await scoped
    const probed = scoped === undefined && !known.some(entry => entry.id === model)
    const served = probed ? await rt.localAgentModels(provider) : known
    if (served.some(entry => entry.id === model)) {
      if (probed) dropCatalog()
      return ref
    }
    if (scoped !== undefined && scope?.prepareListingCheck) (await scope.prepareListingCheck())()
    const available = scoped === undefined ? '' : ` Available models: ${served.map(entry => `${provider}/${entry.id}`).join(', ') || 'none'}`
    throw new Error(`Model ${ref} is not available.${available}`)
  }

  // A full `provider/model` ref, or a model id or name that only one provider serves.
  async function resolveModel(text, scope) {
    const wanted = String(text ?? '').trim()
    if (isLocal(wanted)) return resolveLocalModel(wanted, scope)
    const entries = (await catalog({ fresh: true })).filter(entry => !isLocal(entry.ref))
    const exact = entries.find(entry => entry.ref === wanted)
    if (exact) return exact.ref
    const key = normalize(wanted)
    const named = entries.filter(entry => normalize(entry.id) === key || normalize(entry.name) === key)
    if (named.length === 1) return named[0].ref
    const known = entries.map(entry => entry.ref).join(', ') || 'none'
    throw new Error(named.length > 1
      ? `Model ${wanted} is served by more than one provider; use one of ${named.map(entry => entry.ref).join(', ')}`
      : `Model ${wanted} is not available. Available models: ${known}`)
  }

  // A Bot with no model yet waits for the user to pick one and changes nothing. A
  // model that is no longer served falls back to the last one it ran on, then the
  // default; a fallback is never one that needs a key, nor a local agent. A local
  // agent that is gone stays the Bot's: its turn fails with the repair card. So does
  // a model whose provider could not be listed: a failed request says nothing about
  // what the provider serves.
  async function desiredModel(bot) {
    if (!bot.model) return undefined
    if (isLocal(bot.model)) return bot.model
    const { entries, failed } = await listedCatalog()
    if (entries.some(entry => entry.ref === bot.model)) return bot.model
    if (failed.has(splitRef(bot.model)?.provider) && !refused.has(bot.model)) return bot.model
    return usableOf(entries).some(entry => entry.ref === bot.appliedModel) ? bot.appliedModel : pickDefault(entries)
  }

  // The thinking level a Bot asked for, when the model it runs on serves it; else the
  // model's own default applies. A level the model does not have is ignored, never
  // sent: an explicit effort a provider does not know is a hard refusal there. A level
  // the ROUTE refused on the wire is not sent again either: the error recovery clears
  // it on the live Session, but without this suppression the startup sync and every
  // fresh part would write `off` right back and die on the exact same 400 (#4057). The
  // replacement is the first positive level the model declares — the same level the
  // recovery steps up to — or, when the model declares none, the provider default.
  async function desiredEffort(bot, ref, scope = { cwd: bot.workDir }) {
    if (bot.effort === undefined || ref === undefined) return undefined
    const reasoning = await reasoningOf(ref, scope)
    if (!reasoning?.efforts?.some(effort => effort.id === bot.effort)) return undefined
    if (bot.effort !== 'off') return bot.effort
    const route = splitRef(ref)
    if (route === undefined || offRefusalOf(route.provider, route.model) === undefined) return bot.effort
    return reasoning.efforts.find(effort => effort.id !== 'off')?.id
  }

  // A thinking level id, or a name only one level of the model has, like resolveModel.
  async function resolveEffort(ref, text, scope) {
    const wanted = String(text ?? '').trim()
    if (wanted === '') return undefined
    const reasoning = await reasoningOf(ref, scope)
    const efforts = reasoning?.efforts ?? []
    if (efforts.length === 0) throw new Error(`Model ${ref} has no thinking levels`)
    const key = normalize(wanted)
    const named = efforts.filter(effort => normalize(effort.id) === key || normalize(effort.name) === key)
    if (named.length === 1) return named[0].id
    if (isLocal(ref) && scope?.prepareListingCheck) (await scope.prepareListingCheck())()
    throw new Error(`Thinking level ${wanted} is not available for ${ref}. Available: ${efforts.map(effort => effort.name).join(', ')}`)
  }

  // The profile default model's thinking level, when the model a Bot starts on
  // serves it. A level the model does not know is ignored, like an inherited
  // `bot.effort` — the model's own default applies instead.
  async function defaultEffort(ref, scope) {
    const wanted = ctx.get?.('agentDefaultModel')?.currentSelection?.()?.reasoningEffort
    if (ref === undefined || wanted === undefined) return undefined
    return resolveEffort(ref, wanted, scope).catch(() => undefined)
  }

  // DSH's selectModel also saves the selection as the profile default model, in the
  // background. A Bot's model is its own, so the user's default is written back after
  // it. Selections run one at a time and wait for the write-back: profile writes land in
  // submission order, so the next one reads the user's default, not a Bot's.
  let selecting = Promise.resolve()
  // Recheck group Sessions after every restart: Bot-level applied fields cannot
  // prove that an older group Session received the member's thinking level.
  const sessionSelections = new Map()
  const selectedSessions = new Set()

  // Cold Sessions avoid replay only when the checkpoint and our durable selection
  // agree. A composer change lost before a crash flushed the checkpoint remains
  // undetectable without a DSH freshness witness.
  const LISTING_TTL_MS = 15_000
  let listing
  let listingInFlight
  let listingEpoch = 0
  let witnessesPruned = false
  async function listedSessions({ fresh = false } = {}) {
    if (!fresh && listing !== undefined && Date.now() - listing.at < LISTING_TTL_MS) return listing.records
    if (!fresh && listingInFlight !== undefined) return listingInFlight
    const query = serviceOf(ctx, 'sessionQuery')
    if (query?.listSessions === undefined) return undefined
    const epoch = fresh ? (listingEpoch += 1) : listingEpoch
    if (fresh) listingInFlight = undefined
    const job = (async () => {
      const records = new Map()
      for (const record of await query.listSessions()) records.set(record.header.id, record)
      let pruned = false
      for (const id of Object.keys(state.sessionModelSelections ?? {})) {
        if (records.has(id)) continue
        delete state.sessionModelSelections[id]
        pruned = true
      }
      witnessesPruned = true
      if (pruned && !readOnly()) await rt.save()
      if (listingEpoch === epoch) listing = { at: Date.now(), records }
      return records
    })()
    if (!fresh) {
      let guarded
      guarded = job.finally(() => {
        if (listingInFlight === guarded) listingInFlight = undefined
      })
      listingInFlight = guarded
      return guarded
    }
    return job
  }

  // The selection a stored Session runs on, or undefined when this start can only learn
  // it by resuming the Session. A live Session is left to the call: the composer's own
  // model picker can move it at any time, and loading it costs nothing.
  async function recordedSelection(sessionId) {
    try {
      if (ctx.sessions?.get?.(sessionId) !== undefined || serviceOf(ctx, 'agents')?.get?.(sessionId) !== undefined) return undefined
      const record = (await listedSessions())?.get(sessionId)
      if (record === undefined || !record.persisted || record.live) return undefined
      if (ctx.sessions?.get?.(sessionId) !== undefined || serviceOf(ctx, 'agents')?.get?.(sessionId) !== undefined) return undefined
      // DSH 0.3.0 moved zero-I/O projection reads onto `sessionProjections.getProjectionsFromCache`;
      // fall back to 0.2.2's `sessionProjectionCache.cachedSnapshot` when absent.
      const projections = serviceOf(ctx, 'sessionProjections')
      const cache = serviceOf(ctx, 'sessionProjectionCache')
      let cached
      try {
        cached = typeof projections?.getProjectionsFromCache === 'function'
          ? projections.getProjectionsFromCache(record.header, ['modelSelection'])
          : (typeof cache?.cachedSnapshot === 'function' ? cache.cachedSnapshot(record.header, ['modelSelection']) : undefined)
      } catch {
        cached = undefined
      }
      const selection = cached?.values?.modelSelection
      if (selection !== undefined) return selection?.next ?? selection?.pending ?? selection?.lastUsed ?? undefined
      if (typeof rt.observeSession === 'function') {
        const selection = await rt.observeSession(sessionId, observed => observed.projections?.values?.modelSelection, { projectionMode: 'all' })
        if (selection !== undefined) return selection?.next ?? selection?.pending ?? selection?.lastUsed ?? undefined
      }
      return undefined
    } catch (error) {
      rt.warn?.('ds-bot: the model selection %s runs on was not read: %s', sessionId, error)
      return undefined
    }
  }

  async function sessionModelScope(sessionId, fallback, ref) {
    if (!isLocal(ref)) return fallback
    const cliCwd = rt.localAgentSessionCwd?.(sessionId, splitRef(ref).provider)
    const live = serviceOf(ctx, 'agents')?.get?.(sessionId)?.session ?? serviceOf(ctx, 'sessions')?.get?.(sessionId)
    const cwd = cliCwd ?? (live === undefined ? undefined : rt.sessionFolder?.(live) ?? live.header?.cwd)
      ?? (await listedSessions().catch(() => undefined))?.get(sessionId)?.header?.cwd
    return cwd === undefined || cwd === fallback.cwd ? fallback : { cwd }
  }

  async function botSessionRoute(bot, ref, sessionId, fallback, destination, fixedFolder = false) {
    const modelScope = await sessionModelScope(sessionId, fallback, ref)
    if (destination !== undefined && modelScope.cwd !== destination.cwd) {
      const models = workspaceModels(ref, modelScope)
      const route = splitRef(ref)
      if (models !== undefined && !(await models).some(entry => entry.id === route.model)) {
        // A fixed task has no folder handoff to apply the new selection. Record
        // the model without importing thinking levels from the destination.
        return fixedFolder ? { route, modelScope: destination } : undefined
      }
    }
    const effort = await desiredEffort(bot, ref, modelScope)
    return { route: { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }, modelScope }
  }

  function withSessionModelScope(provider, model, scope, select) {
    const scoped = workspaceModels(`${provider}/${model}`, scope)
    return scoped === undefined ? select() : rt.withLocalAgentWorkspaceModels(provider, scoped, select)
  }

  async function needsEffortReset(sessionId, ref, modelScope) {
    if (!isLocal(ref)) return false
    const agent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    let current = agent?.model?.current?.()
    if (current === undefined) {
      const session = agent?.session ?? serviceOf(ctx, 'sessions')?.get?.(sessionId)
      const attached = session === undefined ? undefined
        : serviceOf(ctx, 'sessionProjections')?.snapshot?.(session, ['modelSelection'])?.values?.modelSelection
      current = attached?.next ?? attached?.pending ?? attached?.lastUsed ?? await recordedSelection(sessionId)
    }
    if (current?.reasoningEffort === undefined) return false
    const reasoning = await reasoningOf(ref, modelScope)
    return !reasoning?.efforts?.some(effort => effort.id === current.reasoningEffort)
  }

  // Select a Bot Session's model directly through the documented Agent model API
  // (`agent.model.select`), mirroring DSH's `sessionController.selectModel` validation
  // without calling `agentDefaultModel.saveSelection` — so a Bot's model never writes
  // through to the user's profile default model or races with Cordis HMR writes (#606).
  // Returns `undefined` when the host does not expose `agent.model.select` / `resolveCallConfig`,
  // letting `selectSessionModel` fall back to `sessionController.selectModel`.
  async function selectOnAgent(sessionId, route) {
    const service = llm()
    if (typeof service?.resolveCallConfig !== 'function') return undefined
    advanceWriteGeneration(sessionId)
    const run = async () => {
      const agent = typeof rt.resolveAgent === 'function'
        ? await rt.resolveAgent(sessionId)
        : serviceOf(ctx, 'agents')?.get?.(sessionId)
      if (typeof agent?.model?.select !== 'function') return undefined
      if (!service.listProviders().some(entry => entry.id === route.provider)) {
        throw Object.assign(new Error('Select an available model before sending a message.'), { code: 'session/model-unavailable', provider: route.provider, model: route.model })
      }
      let models
      try {
        models = await service.listModels(route.provider)
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: 'session/model-unavailable', provider: route.provider, model: route.model })
      }
      if (!Array.isArray(models) || !models.some(entry => entry.id === route.model)) {
        throw Object.assign(new Error('Select an available model before sending a message.'), { code: 'session/model-unavailable', provider: route.provider, model: route.model })
      }
      const selected = {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      }
      try {
        await service.resolveCallConfig(selected)
      } catch (error) {
        if (typeof error?.code === 'string' && error.code.startsWith('session/')) throw error
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: 'session/model-unavailable', provider: route.provider, model: route.model })
      }
      if (llm() === undefined || readOnly()) return { selected: { ...selected } }
      advanceWriteGeneration(sessionId)
      agent.model.select(selected)
      const sessions = serviceOf(ctx, 'sessions')
      if (agent.session !== undefined && typeof sessions?.flush === 'function') {
        await sessions.flush(agent.session)
      }
      return { selected: { ...selected } }
    }
    return typeof rt.withSessionLease === 'function' ? rt.withSessionLease(sessionId, run) : run()
  }

  function selectSessionModel(sessionId, { provider, model, reasoningEffort }, { force = false, modelScope } = {}) {
    if (readOnly()) return Promise.resolve()
    const run = selecting.then(async () => {
      if (llm() === undefined || readOnly()) return
      const route = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      if (!force) {
        const witnessed = state.sessionModelSelections?.[sessionId]
        const requested = witnessed?.requested ?? witnessed
        const resolved = witnessed?.resolved ?? witnessed
        if (requested !== undefined && sameSelection(requested, route)) {
          const recorded = selectedSessions.has(sessionId) ? undefined : await recordedSelection(sessionId)
          if (recorded !== undefined && (sameSelection(recorded, resolved) || sameSelection(recorded, route))) {
            sessionSelections.set(sessionId, route)
            // Even a byte-identical re-assertion is someone's explicit pick — counting
            // it is what keeps an in-flight off recovery from overwriting the level the
            // user just chose again (#4057 review).
            advanceWriteGeneration(sessionId)
            return { selected: route }
          }
        } else if (!witnessesPruned && Object.keys(state.sessionModelSelections ?? {}).length > 0) {
          // Prune stale durable witnesses once per host lifetime without repeating full
          // persistence listings on every subsequent model switch or fresh Session.
          await listedSessions().catch(() => undefined)
        }
      }
      const defaults = ctx.get?.('agentDefaultModel')
      const before = defaults?.currentSelection?.()
      selectedSessions.add(sessionId)
      let direct = false
      const select = async () => {
        try {
          advanceWriteGeneration(sessionId)
          const applied = await selectOnAgent(sessionId, route)
          if (applied !== undefined) {
            direct = true
            return applied
          }
          if (llm() === undefined || readOnly()) return { selected: route }
          return await ctx.sessionController.selectModel({
            sessionId, provider, model,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          })
        } catch (error) {
          if (rt.isCorruptSessionError?.(error)) {
            throw await rt.decorateCorruptSessionError(sessionId, error)
          }
          throw error
        }
      }
      // DSH validates the model and level again inside selectModel / selectOnAgent.
      const result = await withSessionModelScope(provider, model, modelScope, select)
      if (llm() === undefined || readOnly()) return result
      const saved = result?.selected ?? route
      recordSelection(sessionId, route, saved)
      if (!direct && before?.provider && before?.model && !sameSelection(before, saved)) {
        await defaults.saveSelection(before).catch(error => rt.warn('ds-bot: the default model was not restored: %s', error))
      }
      await rt.save().catch(error => rt.warn?.('ds-bot: the model selection of %s was not saved: %s', sessionId, error))
      if (llm() === undefined) return result
      sessionSelections.set(sessionId, { provider, model, reasoningEffort })
      return result
    })
    selecting = run.catch(() => {})
    return run
  }

  const sameSelection = (a, b) => a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort

  function recordSelection(sessionId, requested, resolved = requested) {
    state.sessionModelSelections ??= {}
    state.sessionModelSelections[sessionId] = { requested: { ...requested }, resolved: { ...resolved } }
    advanceWriteGeneration(sessionId)
  }

  // The Sessions that still owe their model selection, and whether the next try must
  // write one even when its record looks applied. Recorded per Session, so a retry
  // rewrites only what failed instead of forcing every part and group Session of the Bot
  // (#2002 review). A `force` that failed stays forced: the Session may still name the
  // provider that is gone while the Bot's record matches (#1937).
  // sessionId -> { botId, force }
  const sessionRetry = new Map()
  const noteSessionRetry = (botId, sessionId, force) => {
    const prior = sessionRetry.get(sessionId)
    sessionRetry.set(sessionId, { botId, force: force === true || prior?.force === true })
  }
  // A plain look that finds the record already matching did not rewrite the Session, so
  // it settles a forced record only when it was itself forced (#2002 review).
  const settleSessionRetry = (sessionId, force) => {
    const record = sessionRetry.get(sessionId)
    if (record === undefined) return
    if (record.force === true && force !== true) return
    sessionRetry.delete(sessionId)
  }
  const clearBotRetries = (botId) => {
    for (const [sessionId, record] of sessionRetry) if (record.botId === botId) sessionRetry.delete(sessionId)
  }
  const botHasRetry = (botId) => {
    for (const record of sessionRetry.values()) if (record.botId === botId) return true
    return false
  }
  const forcedSessionsOf = (botId) => {
    const forced = new Set()
    for (const [sessionId, record] of sessionRetry) if (record.botId === botId && record.force === true) forced.add(sessionId)
    return forced
  }
  // A Session the Bot no longer keeps — a group it left, a part moved on to a fresh one —
  // owes nothing, so its record goes (#2002 review).
  const pruneSessionRetries = (botId, held) => {
    for (const [sessionId, record] of sessionRetry) if (record.botId === botId && !held.has(sessionId)) sessionRetry.delete(sessionId)
  }
  const pruneOrphanBotRetries = () => {
    for (const [sessionId, record] of sessionRetry) if (state.bots?.[record.botId] === undefined) sessionRetry.delete(sessionId)
  }

  async function syncBotRooms(botId) {
    for (const room of Object.values(state.rooms ?? {})) {
      if (room.members?.includes(botId)) await selectRoomSession(rt.sessionOfRoom?.(room) ?? room.sessionId ?? room.id, room)
    }
  }

  // `force` re-selects even when the record says it is applied: the composer's own
  // model picker can move the Session without telling this plugin. `forceSessions` does
  // the same for the named Sessions only, which is how a retry touches nothing else
  // (#2002 review).
  async function applyModel(bot, { force = false, forceSessions, syncGroups = true, modelScope = { cwd: bot.workDir }, movingFolder = false } = {}) {
    if (llm() === undefined || readOnly()) return undefined
    const ref = await desiredModel(bot)
    if (ref === undefined) {
      if (syncGroups) await syncBotRooms(bot.id)
      return ref
    }
    const currentChat = rt.chatOf?.(bot.id) ?? bot.sessionId ?? bot.id
    const destination = movingFolder ? modelScope : undefined
    const foreground = await botSessionRoute(bot, ref, currentChat, modelScope, destination)
    const effort = foreground?.route.reasoningEffort
    if (llm() === undefined || readOnly()) return
    const ownChanged = force || bot.appliedModel !== ref || (bot.appliedEffort ?? undefined) !== effort
    const own = ownChatSessions(bot)
    const groups = rt.groupSessionsOf(bot.id)
    // A Session of a group this Bot left, or a part moved on to a fresh one, owes nothing.
    pruneSessionRetries(bot.id, new Set([...own, ...groups]))
    const forced = sessionId => force === true || forceSessions?.has(sessionId) === true || sessionRetry.get(sessionId)?.force === true
    // A Session owes its write when the Bot record changed, a retry/force names it, or
    // its last applied selection in this process differs from the desired route (e.g. a
    // background part succeeded on a fallback while another part failed before
    // `appliedModel` updated, and the preferred provider then returned).
    const owesWrite = (sessionId, route) => {
      if (ownChanged || forced(sessionId) || sessionRetry.has(sessionId)) return true
      const witnessed = state.sessionModelSelections?.[sessionId]
      const applied = sessionSelections.get(sessionId) ?? (witnessed?.requested ?? witnessed)
      return applied !== undefined && !sameSelection(applied, route)
    }
    // A Bot's model is the model of every part of its own chat, the background ones
    // included: a part left on the old route would keep answering with the old model
    // while the settings show the new one. A part that cannot take it fails the change,
    // but the other parts are still written before the failure is reported: stopping at
    // the first one would leave the later parts unapplied with nothing recorded to retry
    // them once another pass has advanced the Bot's record (#2002 review).
    let currentMissed = foreground === undefined
    let healedCurrent = false
    let failure
    const mayHeal = (force || forceSessions !== undefined) && (
      (bot.sessionMissing !== undefined && own.includes(bot.sessionMissing))
      || own.some(id => goneParts.has(id))
      || groups.some(id => goneParts.has(id))
    )
    if (mayHeal) {
      const records = await listedSessions({ fresh: true }).catch(() => undefined)
      if (llm() === undefined || readOnly()) return ref
      if (records !== undefined) {
        if (bot.sessionMissing !== undefined && records.has(bot.sessionMissing)) {
          delete bot.sessionMissing
          healedCurrent = true
        }
        for (const sessionId of [...own, ...groups]) {
          if (goneParts.has(sessionId) && records.has(sessionId)) goneParts.delete(sessionId)
        }
      }
    }
    for (const sessionId of own) {
      // A Session the library no longer holds cannot take a model, and retrying it
      // would repeat the same not-found on every sync. The Bot keeps the marker so the
      // client can offer a new Session, and a fresh part that replaces the lost one
      // takes the model as usual (#1929).
      if (bot.sessionMissing === sessionId || goneParts.has(sessionId)) {
        sessionRetry.delete(sessionId)
        if (sessionId === currentChat && foreground !== undefined && owesWrite(sessionId, foreground.route)) currentMissed = true
        continue
      }
      let sessionForced = forced(sessionId)
      try {
        const task = taskOfSession(bot, sessionId)
        const roomId = rt.taskOwners?.get(sessionId)?.roomId ?? task?.roomId
        const fallback = task?.workDir !== undefined ? { cwd: task.workDir ?? undefined }
          : roomId === undefined ? modelScope : { cwd: rt.workDirOf?.({ botId: bot.id, roomId }) }
        const fixedFolder = destination !== undefined && (task?.workDir !== undefined || roomId !== undefined)
          && (fallback.cwd ?? rt.teamFolder?.()) !== destination.cwd
        const picked = sessionId === currentChat ? foreground : await botSessionRoute(bot, ref, sessionId, fallback, destination, fixedFolder)
        if (picked === undefined) continue
        sessionForced ||= await needsEffortReset(sessionId, ref, picked.modelScope)
        if (!sessionForced && !owesWrite(sessionId, picked.route)) continue
        await selectSessionModel(sessionId, picked.route, { force: sessionForced, modelScope: picked.modelScope })
        if (llm() === undefined || readOnly()) return
        settleSessionRetry(sessionId, sessionForced)
      } catch (error) {
        if (isMissingSessionError(error)) {
          sessionRetry.delete(sessionId)
          if (sessionId === currentChat) {
            bot.sessionMissing = sessionId
            currentMissed = true
            rt.warn('ds-bot: the Session of %s is gone; a new session can replace it: %s', bot.name, sessionId)
            if (!readOnly()) await rt.save().catch(() => {})
          } else {
            goneParts.add(sessionId)
            rt.warn('ds-bot: a task Session of %s is gone; its model cannot be applied: %s', bot.name, sessionId)
          }
          continue
        }
        noteSessionRetry(bot.id, sessionId, sessionForced)
        failure ??= error
      }
    }
    // Every group this Bot is in carries the same model on its member Session. One that
    // cannot take it keeps its own record, so the Bot's retry looks done only when every
    // Session it wrote did succeed (#1937, #2002 review).
    for (const sessionId of groups) {
      if (goneParts.has(sessionId)) {
        sessionRetry.delete(sessionId)
        continue
      }
      let sessionForced = forced(sessionId)
      try {
        const owner = rt.groupOwners?.get(sessionId)
        const fallback = owner === undefined ? modelScope : { cwd: rt.workDirOf?.(owner) }
        const picked = await botSessionRoute(bot, ref, sessionId, fallback, destination)
        if (picked === undefined) continue
        sessionForced ||= await needsEffortReset(sessionId, ref, picked.modelScope)
        const applied = sessionSelections.get(sessionId)
        if (!sessionForced && applied !== undefined && sameSelection(applied, picked.route)) { settleSessionRetry(sessionId, false); continue }
        await selectSessionModel(sessionId, picked.route, { force: sessionForced, modelScope: picked.modelScope })
        if (llm() === undefined || readOnly()) return
        settleSessionRetry(sessionId, sessionForced)
      } catch (error) {
        if (isMissingSessionError(error)) {
          sessionRetry.delete(sessionId)
          goneParts.add(sessionId)
          rt.warn('ds-bot: group member Session %s for %s no longer exists; stopped retrying model selection: %s', sessionId, bot.name, error)
          continue
        }
        noteSessionRetry(bot.id, sessionId, sessionForced)
        rt.warn('ds-bot: model for %s in a group not applied: %s', bot.name, error)
      }
    }
    if (failure !== undefined) throw failure
    if (llm() === undefined || readOnly()) return ref
    if (ownChanged && !currentMissed) {
      bot.appliedModel = ref
      if (effort === undefined) delete bot.appliedEffort
      else bot.appliedEffort = effort
      await rt.save()
    } else if (healedCurrent) {
      await rt.save()
    }
    if (healedCurrent && bot.sessionMissing === undefined && bot.blocked === undefined && !readOnly()) {
      await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
    }
    if (ownChanged && syncGroups) await syncBotRooms(bot.id)
    return ref
  }

  // A group's own Session never asks the model (groups.js synthesizes its relay step),
  // but DSH resolves the Session's selection before every step and rejects image uploads
  // (MODEL_DOES_NOT_SUPPORT_IMAGES) when that selection declares text-only input. Keep
  // the group Session on an image-capable route when one is available so members with
  // vision (or OCR) can still receive pictures even when the team default is text-only.
  async function roomModel(sessionId, room = rt.roomOf?.(sessionId)) {
    const entries = await catalog()
    const fallback = pickBotDefault(entries)
    const byRef = new Map(entries.map(entry => [entry.ref, entry]))
    if (fallback !== undefined && await acceptsImages(byRef.get(fallback))) return fallback
    const memberRefs = (room?.members ?? []).map(id => state.bots?.[id]?.model ?? state.bots?.[id]?.appliedModel).filter(Boolean)
    const usable = answerable(usableOf(entries))
    const usableByRef = new Map(usable.map(entry => [entry.ref, entry]))
    const memberUsable = await firstImageCapable(memberRefs.map(ref => usableByRef.get(ref)).filter(Boolean))
    if (memberUsable !== undefined) return memberUsable
    const anyUsable = await firstImageCapable(usable)
    if (anyUsable !== undefined) return anyUsable
    const local = answerable(keyed(entries).filter(entry => isLocal(entry.ref)))
    const localByRef = new Map(local.map(entry => [entry.ref, entry]))
    const memberLocal = await firstImageCapable(memberRefs.map(ref => localByRef.get(ref)).filter(Boolean))
    if (memberLocal !== undefined) return memberLocal
    const anyLocal = await firstImageCapable(local)
    if (anyLocal !== undefined) return anyLocal
    return fallback
  }

  // The Sessions whose selection failed. The models may not change again, so the next
  // sync tries them once more instead of waiting for a change that never comes.
  // Sessions that are permanently gone (`session/not-found`) are dropped from retries
  // and logged once instead of spamming diagnostics on every sync tick (#2265).
  const roomRetry = new Map()
  const missingRoomSessions = new Set()
  // Active task or group member Sessions (not the foreground chat) whose Session is gone:
  // their model cannot be applied again this run, and they do not set `bot.sessionMissing`.
  const goneParts = new Set()
  async function selectRoomSession(sessionId, room = rt.roomOf?.(sessionId), { force = false } = {}) {
    if (readOnly()) return
    if (missingRoomSessions.has(sessionId)) {
      if (!force) {
        roomRetry.delete(sessionId)
        return
      }
      missingRoomSessions.delete(sessionId)
    }
    const forced = force === true || roomRetry.get(sessionId) === true
    try {
      const ref = await roomModel(sessionId, room)
      if (ref === undefined) return
      const route = splitRef(ref)
      const applied = sessionSelections.get(sessionId)
      if (!forced && applied !== undefined && sameSelection(applied, route)) { roomRetry.delete(sessionId); return }
      const modelScope = await sessionModelScope(sessionId, { cwd: room?.workDir }, ref)
      await selectSessionModel(sessionId, route, { force: forced, modelScope })
      if (llm() === undefined || readOnly()) return
      roomRetry.delete(sessionId)
    } catch (error) {
      if (isMissingSessionError(error)) {
        roomRetry.delete(sessionId)
        missingRoomSessions.add(sessionId)
        rt.warn('ds-bot: group Session %s no longer exists; stopped retrying model selection: %s', sessionId, error)
        return
      }
      roomRetry.set(sessionId, forced)
      rt.warn('ds-bot: model for the group Session %s not applied: %s', sessionId, error)
    }
  }
  async function syncRoomSessions() {
    const rooms = Object.values(state.rooms ?? {})
    const current = new Set(rooms.map(room => rt.sessionOfRoom(room)))
    // A deleted group, or one moved on to a fresh part, no longer needs its old Session.
    for (const sessionId of roomRetry.keys()) if (!current.has(sessionId)) roomRetry.delete(sessionId)
    for (const sessionId of missingRoomSessions) if (!current.has(sessionId)) missingRoomSessions.delete(sessionId)
    for (const room of rooms) await selectRoomSession(rt.sessionOfRoom(room), room)
  }

  // A provider may register after the plugin starts; a greeting waits for its Bot's
  // model instead of failing with "no adapter registered".
  async function waitForModel(bot, ms = ROUTE_WAIT_MS) {
    const deadline = Date.now() + ms
    for (;;) {
      if (!bot.model) return undefined
      const served = new Set((await catalog({ fresh: true })).map(entry => entry.ref))
      if (llm() === undefined) return undefined
      if (served.has(bot.model) || Date.now() >= deadline) return desiredModel(bot)
      await new Promise((resolve) => {
        const timer = setTimeout(done, Math.min(2000, deadline - Date.now()))
        const off = ctx.on?.('llm/adapters-updated', done)
        function done() { clearTimeout(timer); off?.(); resolve() }
      })
    }
  }

  // Sequential, and again whenever the answerable models change (a refused route is
  // not one of them): a provider that registers late still gets its Bots' models selected.
  // A Session recorded as failed is retried on the next trigger even when the models are
  // the same, as every state refresh finds them.
  const HEAL_POLL_MS = 10_000
  let lastHealCheckAt = 0
  let healCheckPending = false
  let retryQueued = false
  const hasMissingSessions = () => Object.values(state.bots ?? {}).some(bot => bot.sessionMissing !== undefined)
    || goneParts.size > 0
    || missingRoomSessions.size > 0
  const healDue = () => hasMissingSessions() && !healCheckPending && (lastHealCheckAt === 0 || Date.now() - lastHealCheckAt >= HEAL_POLL_MS)
  const syncModels = () => {
    if (readOnly()) return modelsSynced ?? Promise.resolve()
    const key = JSON.stringify([
      answerable(catalogCache.value).map(entry => entry.ref),
      [...(catalogCache.failed ?? [])].sort(),
    ])
    if (key !== syncedKey) {
      syncedKey = key
      retryQueued = false
      modelsSynced = modelsSynced?.then(syncAll, syncAll) ?? syncAll()
    } else if (roomRetry.size > 0 || sessionRetry.size > 0 || healDue()) {
      if (!retryQueued) {
        retryQueued = true
        const run = () => { retryQueued = false; return syncRetry() }
        modelsSynced = modelsSynced?.then(run, run) ?? run()
      }
    }
    return modelsSynced
  }
  // Nothing awaits a sync (bootstrap starts one and drops the promise), so a failure
  // here, such as a catalog that cannot be read, is logged; the retry record stays.
  const syncRooms = () => syncRoomSessions().catch(error => rt.warn('ds-bot: models of the groups not applied: %s', error))
  // A marker is stale once the Session is back in the library (a restored archive) or
  // the Bot keeps that part nowhere: a later sync may apply a model to it again. A
  // Session that is still gone keeps its marker, so it is not tried on every sync.
  async function healMissingSessions({ force = false } = {}) {
    const healedBots = new Set()
    const healedParts = new Map()
    if (readOnly()) return { healedBots, healedParts }
    const bots = Object.values(state.bots ?? {})
    const lost = bots.filter(bot => bot.sessionMissing !== undefined)
    if (lost.length === 0 && goneParts.size === 0 && missingRoomSessions.size === 0) {
      return { healedBots, healedParts }
    }
    if (!force && (healCheckPending || (lastHealCheckAt !== 0 && Date.now() - lastHealCheckAt < HEAL_POLL_MS))) {
      return { healedBots, healedParts }
    }
    healCheckPending = true
    let records
    try {
      records = await listedSessions({ fresh: true }).catch(() => undefined)
    } finally {
      healCheckPending = false
      lastHealCheckAt = Date.now()
    }
    let changed = false
    for (const bot of lost) {
      const owned = ownChatSessions(bot).includes(bot.sessionMissing)
      if (owned && !(records?.has(bot.sessionMissing) ?? false)) continue
      delete bot.sessionMissing
      changed = true
      if (owned) healedBots.add(bot.id)
    }
    if (goneParts.size > 0) {
      const ownerOf = new Map()
      for (const bot of bots) {
        for (const sessionId of ownChatSessions(bot)) ownerOf.set(sessionId, bot.id)
        for (const sessionId of rt.groupSessionsOf?.(bot.id) ?? []) ownerOf.set(sessionId, bot.id)
      }
      for (const sessionId of goneParts) {
        const botId = ownerOf.get(sessionId)
        if (botId === undefined) {
          goneParts.delete(sessionId)
          continue
        }
        if (!(records?.has(sessionId) ?? false)) continue
        goneParts.delete(sessionId)
        let set = healedParts.get(botId)
        if (set === undefined) { set = new Set(); healedParts.set(botId, set) }
        set.add(sessionId)
      }
    }
    if (missingRoomSessions.size > 0 && records !== undefined) {
      for (const sessionId of missingRoomSessions) {
        if (!records.has(sessionId)) continue
        missingRoomSessions.delete(sessionId)
        roomRetry.set(sessionId, true)
      }
    }
    if (changed && !readOnly()) await rt.save().catch(() => {})
    return { healedBots, healedParts }
  }
  // A recorded failure is retried at the next trigger — a provider change, or the Bot's
  // next turn. Every recorded Session is written, forced or not: a Session with a record
  // owes its write even when the Bot's record already looks applied, because another
  // pass may have advanced it meanwhile (#2002 review). Only the Sessions recorded as
  // forced are written with `force`, so a retry rewrites nothing else of the Bot. Each
  // Session's record is cleared by its own successful write, inside applyModel.
  const retryBot = (bot, { syncGroups = false } = {}) => applyModel(bot, { syncGroups, forceSessions: forcedSessionsOf(bot.id) })
    .catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
  async function syncAll() {
    if (readOnly()) return
    pruneOrphanBotRetries()
    const { healedBots, healedParts } = await healMissingSessions({ force: true }).catch(() => ({ healedBots: new Set(), healedParts: new Map() }))
    for (const bot of Object.values(state.bots)) {
      const botHealed = healedBots.has(bot.id)
      const partForced = healedParts.get(bot.id)
      const forceSessions = partForced === undefined
        ? forcedSessionsOf(bot.id)
        : new Set([...forcedSessionsOf(bot.id), ...partForced])
      await applyModel(bot, { force: botHealed, forceSessions, syncGroups: false })
        .catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
      if (botHealed && bot.sessionMissing === undefined && bot.blocked === undefined && !readOnly()) {
        await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
      }
    }
    await syncRooms()
  }
  // Only what failed or just healed is tried again; a Bot or group that is now applied costs nothing.
  async function syncRetry() {
    if (readOnly()) return
    const { healedBots, healedParts } = await healMissingSessions().catch(() => ({ healedBots: new Set(), healedParts: new Map() }))
    const botIds = new Set([
      ...[...sessionRetry.values()].map(record => record.botId),
      ...healedBots,
      ...healedParts.keys(),
    ])
    for (const botId of botIds) {
      const bot = state.bots?.[botId]
      if (bot === undefined) {
        clearBotRetries(botId)
        continue
      }
      const botHealed = healedBots.has(bot.id)
      const partForced = healedParts.get(bot.id)
      const forceSessions = partForced === undefined
        ? forcedSessionsOf(bot.id)
        : new Set([...forcedSessionsOf(bot.id), ...partForced])
      await applyModel(bot, { force: botHealed, forceSessions, syncGroups: false })
        .catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
      if (botHealed && bot.sessionMissing === undefined && bot.blocked === undefined && !readOnly()) {
        await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
      }
    }
    await syncRooms()
  }

  // A Bot's turn can only start on a Session DSH can reach, so its start is a good
  // moment for the one retry a recorded failure is waiting for (#1937). No record, no
  // work: a team whose models are applied never pays for this.
  async function retryModel(botId) {
    if (readOnly() || botId === undefined || !botHasRetry(botId)) return
    const bot = state.bots?.[botId]
    if (bot === undefined) {
      clearBotRetries(botId)
      return
    }
    await retryBot(bot, { syncGroups: true })
  }

  // A turn refused before its request left — no adapter for the Session's provider, or
  // a model DSH no longer serves — names the Session whose own selection is wrong. That
  // Session is rewritten even when the Bot's record already looks applied; the other
  // Sessions of the Bot are left alone (#1937, #2002 review).
  async function reapplyModel(bot, sessionId) {
    if (readOnly() || bot === undefined || llm() === undefined) return
    if (sessionId === undefined) return applyModel(bot, { force: true })
    goneParts.delete(sessionId)
    if (bot.sessionMissing === sessionId) {
      delete bot.sessionMissing
      await rt.save().catch(() => {})
    }
    return applyModel(bot, { forceSessions: new Set([sessionId]) })
  }

  // A route that refused a request for not being a model endpoint: it stays out of
  // the catalog from now on, the Bots pinned to it move to what they would be given
  // today, and each of them re-selects even when its record looks applied (`force`):
  // its Session may still be on the route, or on another Bot's route in a group.
  async function routeRefused(ref, bot) {
    if (readOnly()) return
    const served = await servedModels(ref)
    if (!refused.has(ref)) {
      refused.set(ref, served)
      rt.warn('ds-bot: %s is not a model endpoint, so it is not chosen again', ref)
      const entries = await catalog()
      const pinned = Object.values(state.bots).filter(other => other.model === ref || other.appliedModel === ref)
      for (const other of pinned) {
        if (other.model === ref) other.model = pickDefault(entries)
        if (other.appliedModel === ref) delete other.appliedModel
      }
      await rt.save()
      for (const other of pinned) {
        if (other !== bot) await applyModel(other, { force: true }).catch(error => rt.warn('ds-bot: model for %s not applied: %s', other.name, error))
      }
    }
    if (bot !== undefined) await applyModel(bot, { force: true })
  }

  const forgetSessionModelRuntime = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    rt.cancelEffortReplay(sessionId)
    stepOutput.delete(sessionId)
    stepAttemptActivity.delete(sessionId)
    effortSteps.delete(sessionId)
    sessionWriteGenerations.delete(sessionId)
    sessionSelections.delete(sessionId)
    selectedSessions.delete(sessionId)
    sessionRetry.delete(sessionId)
    roomRetry.delete(sessionId)
    missingRoomSessions.delete(sessionId)
    goneParts.delete(sessionId)
  }
  const forgetSessionModel = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    forgetSessionModelRuntime(sessionId)
    if (state.sessionModelSelections !== undefined) delete state.sessionModelSelections[sessionId]
  }
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id === undefined) return
    if (effortReplays.get(id)?.agent === agent) rt.cancelEffortReplay(id)
    stepOutput.delete(id)
    stepAttemptActivity.delete(id)
    effortSteps.delete(id)
    sessionSelections.delete(id)
    selectedSessions.delete(id)
  })
  rt.onSessionReleased?.(forgetSessionModelRuntime)

  ctx.effect?.(() => () => {
    closing = true
    lifetime.abort()
    for (const replay of effortReplays.values()) finishEffortReplay(replay)
    effortReplayDiscards.clear()
    if (adaptersSyncTimer !== undefined) {
      clearTimeout(adaptersSyncTimer)
      adaptersSyncTimer = undefined
    }
    stepOutput.clear()
    stepAttemptActivity.clear()
    listingEpoch += 1
    listing = undefined
    listingInFlight = undefined
    reasoningCache.clear()
    sessionSelections.clear()
    selectedSessions.clear()
    sessionRetry.clear()
    roomRetry.clear()
    missingRoomSessions.clear()
    goneParts.clear()
    refused.clear()
  }, 'ds-bot: auxiliary llm retry')
  const assembleLlm = options => assembleLlmStream(ctx, options, { signal: lifetime.signal, backoff: rt.config?.llmRetryBackoff })

  Object.assign(rt, {
    // Work that starts while the host runs can ask whether the host is still there.
    hostClosing: () => llm() === undefined,
    catalog, prepareStateCatalog, cachedCatalog: () => answerable(visibleCatalog()), cachedDefault: () => pickDefault(visibleCatalog()),
    defaultRef, defaultModel, defaultBotModel, defaultEffort, isUsable, resolveModel, desiredModel, reasoningOf, resolveEffort, desiredEffort,
    sessionModelScope, withSessionModelScope, selectSessionModel, applyModel, selectRoomSession, syncRoomSessions, waitForModel, syncModels, retryModel, reapplyModel, routeRefused, dropCatalog, assembleLlm, forgetSessionModel, noteProviderStreamDispatch,
  })
}
