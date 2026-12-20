// Session pool: owns DS Bot-created and resumed DSH AgentHandles so dormant
// Bot, group, background-task, and DSH Agent Sessions unload cleanly from V8
// memory after an idle grace window (and immediately when archived), then
// resume transparently from disk on next use. Also provides zero-wakeup
// cold-read and live-only lookup helpers so metadata/history reads never
// hydrate dormant Sessions into RAM.
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { SESSION_IDLE_SWEEP_MS, SESSION_IDLE_UNLOAD_MS } from './constants.js'
import { rootOf, serviceOf, unwrapService } from './services.js'

const DSH_AGENT_PKG = '@deepseek-ai/dsh-agent'
const DSH_FORK_PKGS = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session/fork']
const ARCHIVED_IDLE_WAIT_MS = 10_000
const OWNED_HANDLES = Symbol.for('ds-bot:session-pool-handles')
const ACTIVE_FOLLOWERS = Symbol.for('ds-bot:session-pool-followers')
const CANCELLING_ACTIVATIONS = Symbol.for('ds-bot:session-pool-cancelling')
const RESUMING_ACTIVATIONS = Symbol.for('ds-bot:session-pool-resuming')
// Owned live AgentHandles and active follow counts persist across in-place plugin
// hot reloads in process-global WeakMaps keyed by a host object that outlives the
// plugin fiber, so neither the DSH root context nor any service is ever mutated
// (a strict Cordis proxy would refuse — or silently swallow — such writes).
const SHARED_POOL_MAPS = Symbol.for('ds-bot:session-pool-shared')
const sharedPoolMaps = () => (globalThis[SHARED_POOL_MAPS] ??= new WeakMap())

function patchMethod(target, method, buildWrapper, restores) {
  if (target === undefined || target === null) return
  const original = target[method]
  if (typeof original !== 'function') return
  const hadOwn = Object.hasOwn(target, method)
  const origDesc = hadOwn ? Object.getOwnPropertyDescriptor(target, method) : undefined
  const wrapped = buildWrapper(original)
  target[method] = wrapped
  restores.push(() => {
    if (target[method] !== wrapped) return
    if (hadOwn && origDesc !== undefined) Object.defineProperty(target, method, origDesc)
    else delete target[method]
  })
}

// The stable host object that keys cross-reload shared state: the application root
// context when DSH exposes it (0.2.2), else the unwrapped DSH `sessionController`
// or `agents` service — both survive in-place plugin reloads — else the context
// itself (synthetic test stubs, where state simply does not cross fibers).
// Reading `ctx.root` goes through `rootOf` because Cordis strict inject (DSH
// 0.2.3+) throws `cannot get property "root" without inject` on that read alone.
function sharedHostOf(ctx) {
  const root = rootOf(ctx)
  if (root !== undefined) return root
  return unwrapService(serviceOf(ctx, 'sessionController'))
    ?? unwrapService(serviceOf(ctx, 'agents'))
    ?? ctx
}

function sharedRootMap(ctx, key) {
  const host = sharedHostOf(ctx)
  if (host === undefined || host === null) return new Map()
  const perHost = sharedPoolMaps()
  let keyed = perHost.get(host)
  if (keyed === undefined) {
    keyed = new Map()
    perHost.set(host, keyed)
  }
  let map = keyed.get(key)
  if (!(map instanceof Map)) {
    map = new Map()
    keyed.set(key, map)
  }
  return map
}

function toSessionRemoteError(error, sessionId) {
  if (error instanceof RemoteError) return error
  if (error?.code === 'session/subagent-owned') {
    return new RemoteError('session/agent-busy', error.message, { reason: 'use subagent delivery for this child session' })
  }
  const code = typeof error?.code === 'string' && error.code.includes('/') ? error.code : 'gateway/internal'
  const details = typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}
  return new RemoteError(code, error?.message ?? String(error), details)
}

function routeLabel(route, other) {
  return route.provider === other.provider ? route.model : `${route.provider}/${route.model}`
}

// Fallback parity with `@deepseek-ai/dsh-agent`'s 0.2.2 `installModelSelection`
// when the package is not directly importable in minimal or isolated plugin hosts.
function fallbackInstallModelSelection(agentCtx) {
  return agentCtx.on('agent/pre-step', async ({ agent, messages, signal, step, modelSelection }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
    if (typeof modelSelection?.provider !== 'string' || typeof modelSelection?.model !== 'string') return decision
    const previous = agent.session.requestHeader()?.config
    if (previous === undefined || (modelSelection.provider === previous.provider && modelSelection.model === previous.model)) {
      return decision
    }
    const from = routeLabel(previous, modelSelection)
    const to = routeLabel(modelSelection, previous)
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]` }],
          source: {
            kind: 'model-selection',
            form: 'notice',
            summary: boundContextSummary(`${from} → ${to}`),
          },
        }),
      ],
    }
  }, { prepend: true })
}

const selectionOf = (value) => {
  if (typeof value?.provider !== 'string' || value.provider === '' || typeof value?.model !== 'string' || value.model === '') return undefined
  return {
    provider: value.provider,
    model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
  }
}

const sameSelection = (left, right) => left?.provider === right?.provider
  && left?.model === right?.model
  && left?.reasoningEffort === right?.reasoningEffort

const selectionOfHeader = (header) => {
  const selected = selectionOf(header?.config)
  if (selected === undefined) return undefined
  if (header?.adapterDefaults?.reasoningEffort === true) delete selected.reasoningEffort
  return selected
}

// DSH before 0.2.2 owns Session model routing in `ApiSessionAgentController`'s
// mutable selection hook, not in the loop's durable `agent.model` API. SessionPool
// bypasses that controller when it owns a resume, so the resumed Agent's initial
// options must carry the Session's recorded route: without it the loop falls back
// to the profile default even though the conversation header names another model.
function recordedModelSelection(projection, events) {
  const projected = selectionOf(projection?.next) ?? selectionOf(projection?.pending) ?? selectionOf(projection?.lastUsed)
  if (projected !== undefined) return projected
  let lastUsed
  let pending
  for (const event of events ?? []) {
    if (event?.type === 'model/selection') pending = selectionOf(event.data) ?? pending
    if (event?.type !== 'request/header') continue
    lastUsed = selectionOfHeader(event.data?.header) ?? lastUsed
    if (sameSelection(pending, lastUsed)) pending = undefined
  }
  return pending ?? lastUsed
}

// Parity with DSH's omitted-atSeq fork boundary: latest completed turn plus any
// trailing non-turn, non-append standalone events before the next turn begins.
function latestCompletedPrefixBoundary(events) {
  const lastTurnEnd = events.findLast(event => event?.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

export function install(rt) {
  const { ctx, state, config = {} } = rt

  // Owned live AgentHandles persisted in shared host-keyed maps so a hot-reloaded
  // DS Bot runtime adopts every surviving handle and continues managing idle unloads.
  const owned = sharedRootMap(ctx, OWNED_HANDLES)
  // Last observed activity timestamp (`ms`) for each live Session.
  const lastActiveAt = new Map()
  // Single-flight in-progress resumes (`sessionId -> { promise, controller }`).
  // This map is host-shared for the same reason as `cancelling`: DSH publishes a
  // temporary registry entry before `agent/created` finishes, and a hot-reloaded
  // replacement runtime must still treat that entry as unready instead of handing
  // it out from the shared registry fast path.
  const resuming = sharedRootMap(ctx, RESUMING_ACTIVATIONS)
  // Cancelled activations whose temporary registry entry may still be rolling back.
  // This map is host-shared because the old runtime's in-flight activation is the
  // owner that must finish rollback even across an in-place plugin reload.
  const cancelling = sharedRootMap(ctx, CANCELLING_ACTIVATIONS)
  // In-progress disposals (`sessionId -> Promise<boolean>`); `resolveAgent` awaits
  // these before checking live/resuming so disposal never races with activation.
  const disposing = new Map()
  // Short-lived refcounted leases preventing idle eviction across multi-await
  // caller sequences (e.g. `ensureCapabilities` -> `resolveAgent` -> `prompt`).
  const leases = new Map()
  // Refcounted active UI `sessionController.follow` streams per team Session,
  // persisted in shared host-keyed maps so streams surviving an in-place hot reload
  // keep protecting the viewed chat until they actually close.
  const activeFollowers = sharedRootMap(ctx, ACTIVE_FOLLOWERS)
  // Sessions currently undergoing non-archived idle unloading (so capabilities,
  // learning, and computer-use preserve per-session state while clearing on real dispose).
  const idleUnloading = new Set()
  // Sessions currently in teardown (both idle unload and archived disposal), set
  // synchronously before `releaseSession` so `syncScopedTools` never re-scopes them.
  const tearingDown = new Set()
  // Deduplicates async disposal tasks queued for archived Sessions.
  const archivedDisposing = new Set()
  // Marks Sessions currently queried by `hasBlockingHostActivity` so `parts.js`'s
  // archive-undo guard ignores SessionPool's own idle activity checks.
  const checkingIdleActivity = new Set()

  let stopped = false
  let sweeping = false
  let unloadedCount = 0
  let resumedCount = 0
  let installModelSelectionPromise
  let buildForkSeedPromise

  const idleUnloadMs = config.idleUnloadMs === false
    ? 0
    : (typeof config.idleUnloadMs === 'number' && Number.isFinite(config.idleUnloadMs) && config.idleUnloadMs >= 0
        ? config.idleUnloadMs
        : SESSION_IDLE_UNLOAD_MS)
  const sweepIntervalMs = typeof config.sessionIdleSweepMs === 'number' && Number.isFinite(config.sessionIdleSweepMs) && config.sessionIdleSweepMs >= 10
    ? config.sessionIdleSweepMs
    : SESSION_IDLE_SWEEP_MS

  const service = name => serviceOf(ctx, name)
  // Bind Agent ownership through the application root so in-place plugin hot reloads
  // do not abort running Bot turns; explicit `handle.dispose()` still unfollows the
  // shared registry cleanly on idle/archive unload. `rootOf(ctx)` resolves Cordis
  // 4.2+'s `Context.root` (`Symbol.for('cordis.root')`) and older hosts' `ctx.root`
  // without triggering strict string-property inject guards.
  const ownerAgents = () => {
    const root = rootOf(ctx) ?? ctx
    return serviceOf(root, 'agents')
  }

  const hasFactory = (agents) => {
    if (agents === undefined || typeof agents.create !== 'function' || typeof agents.resume !== 'function') return false
    if (typeof agents.requireFactory === 'function') {
      try {
        agents.requireFactory()
        return true
      } catch {
        return false
      }
    }
    return true
  }

  const canOwnAgents = () => {
    const agents = ownerAgents()
    return hasFactory(agents)
      && typeof agents.get === 'function'
      && typeof service('sessionQuery')?.observeSession === 'function'
      && typeof service('agentDefaultModel')?.currentSelection === 'function'
  }

  const runWithoutInitiator = (agents, fn) => (
    typeof agents?.withoutInitiator === 'function' ? agents.withoutInitiator(fn) : fn()
  )

  async function importOptional(specifier) {
    const loader = service('loader')
    if (typeof loader?.import === 'function') {
      try {
        const mod = await loader.import(specifier)
        return loader.unwrapExports?.(mod) ?? mod
      } catch {}
    }
    try {
      return await import(specifier)
    } catch {
      return undefined
    }
  }

  function loadInstallModelSelection() {
    if (installModelSelectionPromise === undefined) {
      installModelSelectionPromise = importOptional(DSH_AGENT_PKG).then(mod => (
        typeof mod?.installModelSelection === 'function' ? mod.installModelSelection : fallbackInstallModelSelection
      ))
    }
    return installModelSelectionPromise
  }

  function loadBuildForkSeed() {
    if (buildForkSeedPromise === undefined) {
      buildForkSeedPromise = (async () => {
        for (const pkg of DSH_FORK_PKGS) {
          const mod = await importOptional(pkg)
          if (typeof mod?.buildForkSeed === 'function') return mod.buildForkSeed
        }
        return undefined
      })()
    }
    return buildForkSeedPromise
  }

  function agentOptions(recorded) {
    const defaults = service('agentDefaultModel')
    return {
      get provider() { return recorded?.provider ?? defaults.currentSelection().provider },
      get model() { return recorded?.model ?? defaults.currentSelection().model },
      get reasoningEffort() {
        return recorded === undefined ? defaults.currentSelection().reasoningEffort : recorded.reasoningEffort
      },
    }
  }

  // The modern loop owns `agent.model` and passes the captured selection on
  // `agent/pre-step`. Legacy hosts (0.2.1) instead require the SessionController's
  // two-argument mutable-selection hook. SessionPool must not call that hook
  // without the controller-owned selection reference: when the controller's
  // agent owner is available, ask it to install and cache the authoritative
  // selection for this live Agent; otherwise keep the recorded initial options
  // above rather than installing an incompatible hook.
  const installLoopModelSelection = (installSelection, agentCtx, agent) => {
    if (installSelection.length < 2
      && typeof agent?.model?.current === 'function'
      && typeof agent?.model?.select === 'function') {
      return installSelection(agentCtx)
    }
    const owner = unwrapService(service('sessionController'))?.agents
    if (typeof owner?.selectionFor !== 'function') return undefined
    try {
      return owner.selectionFor(agent)
    } catch (error) {
      rt.warn?.('ds-bot: legacy Session model selection for %s was not installed: %s', agent?.id ?? 'unknown', error)
      return undefined
    }
  }

  async function composeAgent(presetId, { fallbackSessionId } = {}) {
    const installSelection = await loadInstallModelSelection()
    const presets = service('agentPresets')
    if (presets === undefined) {
      return {
        setup: (agentCtx, agent) => { installLoopModelSelection(installSelection, agentCtx, agent) },
      }
    }
    const resolve = async id => presets.resolve(id)
    const fallback = async (reason, originalError) => {
      const fallbackId = fallbackSessionId === undefined
        ? undefined
        : await rt.resolveOwnedPreset?.(fallbackSessionId, presetId, { reason })
      if (fallbackId === undefined || fallbackId === presetId) {
        if (originalError !== undefined) throw originalError
        return undefined
      }
      return resolve(fallbackId)
    }
    let resolved
    try {
      resolved = await resolve(presetId)
    } catch (error) {
      if (error?.code !== 'agent-preset/not-found') throw error
      resolved = await fallback('it is not available in this DeepSeek Harness', error)
    }
    if (resolved?.broken !== undefined) {
      resolved = await fallback(resolved.broken) ?? resolved
    }
    const resolvedId = resolved.id
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx, agent) => {
        installLoopModelSelection(installSelection, agentCtx, agent)
        await presets.mount(agentCtx, resolvedId)
      },
    }
  }

  const touchSession = (sessionId, at = Date.now()) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    lastActiveAt.set(sessionId, at)
  }

  // Adopt any surviving live AgentHandles carried across an in-place plugin reload,
  // pruning entries whose Agent already left the registry.
  const initialAgents = ownerAgents()
  if (typeof initialAgents?.get === 'function') {
    const now = Date.now()
    for (const [id, handle] of Array.from(owned.entries())) {
      if (initialAgents.get(id) !== handle.agent) owned.delete(id)
      else touchSession(id, now)
    }
  }

  const isArchivedSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const archivedIds = ctx.workspaceRegistry?.archivedSessionIds
    return Array.isArray(archivedIds) && archivedIds.includes(sessionId)
  }

  const releaseLease = (sessionId) => {
    const next = (leases.get(sessionId) ?? 1) - 1
    if (next <= 0) leases.delete(sessionId)
    else leases.set(sessionId, next)
    touchSession(sessionId)
    if (next <= 0 && !stopped && owned.has(sessionId) && isArchivedSession(sessionId)) {
      scheduleArchivedDispose(sessionId)
    }
  }

  function withSessionLease(sessionId, fn) {
    if (typeof sessionId !== 'string' || sessionId === '') return fn()
    touchSession(sessionId)
    leases.set(sessionId, (leases.get(sessionId) ?? 0) + 1)
    let result
    try {
      result = fn()
    } catch (error) {
      releaseLease(sessionId)
      throw error
    }
    return Promise.resolve(result).finally(() => releaseLease(sessionId))
  }

  // Synchronous non-waking lookup of a currently live Agent.
  const liveAgent = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return ownerAgents()?.get?.(sessionId)
  }

  const hasRealAgentRegistry = () => {
    const agents = ownerAgents()
    return typeof agents?.get === 'function' && typeof agents?.resume === 'function'
  }

  // Non-waking live lookup in real DSH hosts (`AgentRegistry` mounted), with
  // fallback to `rt.resolveAgent` only for minimal unit-test stubs that omit
  // a real `AgentRegistry` and mock `rt.resolveAgent` or `sessionController.resolveAgent`.
  const resolveLiveAgent = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(undefined)
    const live = liveAgent(sessionId)
    if (live !== undefined) return Promise.resolve(live)
    if (hasRealAgentRegistry()) return Promise.resolve(undefined)
    return rt.resolveAgent(sessionId).catch(() => undefined)
  }

  // Cold-safe observation with guaranteed disposal so prepared caches stay bounded.
  async function observeSession(sessionId, reader, options) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const query = service('sessionQuery')
    if (typeof query?.observeSession !== 'function') return undefined
    let observation
    try {
      observation = await query.observeSession(sessionId, options)
    } catch {
      return undefined
    }
    try {
      return await reader(observation)
    } finally {
      try { observation?.[Symbol.dispose]?.() } catch {}
    }
  }

  // Cold-safe synchronous Session inspection without creating or publishing an Agent.
  // Returns `{ ok: true, value }` when inspected, or `undefined` if `sessionQuery`
  // is unavailable (so callers can fall back cleanly in synthetic test harnesses).
  async function inspectSession(sessionId, read, signal) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const live = service('sessions')?.get?.(sessionId) ?? liveAgent(sessionId)?.session
    if (live !== undefined) return { ok: true, value: read(live) }
    const query = service('sessionQuery')
    if (typeof query?.inspectSession !== 'function') return undefined
    const value = await query.inspectSession(sessionId, read, signal)
    return { ok: true, value }
  }

  // Cold-safe Session header read: live memory -> persistence.stat (header only,
  // zero log replay) -> cold observation -> synthetic test fallback.
  async function readSessionHeader(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const live = service('sessions')?.get?.(sessionId) ?? liveAgent(sessionId)?.session
    if (live?.header !== undefined) return live.header
    const persistence = service('sessionPersistence')
    if (typeof persistence?.stat === 'function') {
      try {
        const snapshot = await persistence.stat(sessionId)
        if (snapshot?.header !== undefined) return snapshot.header
      } catch {}
    }
    const observed = await observeSession(sessionId, obs => obs.header, { projectionMode: 'none' })
    if (observed !== undefined) return observed
    if (!hasRealAgentRegistry()) {
      return (await rt.resolveAgent(sessionId).catch(() => undefined))?.session?.header
    }
    return undefined
  }

  // Cold-safe next-seq (`session.seq`) read: live memory -> cold observation
  // (`cursor + 1`, no projections) -> synthetic test fallback.
  async function readSessionSeq(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const live = service('sessions')?.get?.(sessionId) ?? liveAgent(sessionId)?.session
    if (typeof live?.seq === 'number') return live.seq
    const observed = await observeSession(sessionId, obs => (typeof obs.cursor === 'number' ? obs.cursor + 1 : undefined), { projectionMode: 'none' })
    if (typeof observed === 'number') return observed
    if (!hasRealAgentRegistry()) {
      const fallback = (await rt.resolveAgent(sessionId).catch(() => undefined))?.session?.seq
      if (typeof fallback === 'number') return fallback
    }
    return undefined
  }

  // Cold-safe working folder lookup preserving DSH's `workingDirectory` projection
  // without waking a dormant Agent.
  async function readSessionFolder(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const live = service('sessions')?.get?.(sessionId) ?? liveAgent(sessionId)?.session
    if (live !== undefined) return rt.sessionFolder?.(live)
    const observed = await observeSession(sessionId, observation => ({
      header: observation.header,
      hasWorkingDirectory: Object.hasOwn(observation.projections?.values ?? {}, 'workingDirectory'),
      workingDirectory: observation.projections?.values?.workingDirectory,
    }), { projectionMode: 'all' })
    const liveAfter = service('sessions')?.get?.(sessionId) ?? liveAgent(sessionId)?.session
    if (liveAfter !== undefined) return rt.sessionFolder?.(liveAfter)
    if (observed?.header !== undefined) {
      return rt.sessionFolder?.(
        { id: sessionId, header: observed.header },
        observed.hasWorkingDirectory ? { workingDirectory: observed.workingDirectory } : undefined,
      )
    }
    // Cold-observation failures fall back; sessionFolder failures must stay visible.
    let inspected
    let failed = false
    let failure
    try {
      inspected = await inspectSession(sessionId, (session) => {
        try {
          return rt.sessionFolder?.(session)
        } catch (error) {
          failed = true
          failure = error
          return undefined
        }
      })
    } catch {}
    if (failed) throw failure
    if (inspected?.ok) return inspected.value
    const header = await readSessionHeader(sessionId)
    return rt.sessionFolder?.(header !== undefined ? { id: sessionId, header } : { id: sessionId })
  }

  const liveInboxSnapshot = (agent) => ({
    live: true,
    agent,
    status: agent.status,
    header: agent.session?.header,
    inboxPresent: true,
    nextStep: agent.inbox?.nextStep ?? [],
    nextTurn: agent.inbox?.nextTurn ?? [],
  })

  // Cold-safe inbox read: live Agent inbox fast-path, else durable `inbox`
  // projection via `sessionQuery.observeSession` (with post-await live re-check),
  // else synthetic test fallback.
  async function readSessionInbox(sessionId, { includeEvents = false, allowHydration = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const live = liveAgent(sessionId)
    if (live !== undefined) return liveInboxSnapshot(live)
    const observed = await observeSession(sessionId, (obs) => {
      const liveSession = obs.source === 'live' ? service('sessions')?.get?.(sessionId) : undefined
      return {
        live: obs.source === 'live',
        source: obs.source,
        agent: undefined,
        ...(liveSession !== undefined ? { session: liveSession } : {}),
        status: 'idle',
        header: obs.header,
        ...(includeEvents ? { events: [...obs.events] } : {}),
        inboxPresent: obs.projections?.values?.inbox !== undefined,
        nextStep: obs.projections?.values?.inbox?.['next-step'] ?? [],
        nextTurn: obs.projections?.values?.inbox?.['next-turn'] ?? [],
      }
    }, { projectionMode: 'all' })
    const liveAfter = liveAgent(sessionId)
    if (liveAfter !== undefined) return liveInboxSnapshot(liveAfter)
    if (observed !== undefined) return observed
    if (allowHydration && !hasRealAgentRegistry()) {
      const fallback = await rt.resolveAgent(sessionId).catch(() => undefined)
      if (fallback !== undefined) return liveInboxSnapshot(fallback)
    }
    return undefined
  }

  const assertActiveContext = () => {
    if (stopped || ctx.fiber?.uid === null || ctx.sessionController === undefined) {
      throw Object.assign(new Error('Plugin context is inactive'), { code: 'plugin/disposed' })
    }
  }

  const throwIfActivationCancelled = (signal, sessionId) => {
    if (!signal?.aborted) return
    throw signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error(`Session activation for ${sessionId} was cancelled`), { code: 'session/activation-cancelled', sessionId })
  }

  const REGISTRY_EXIT_WAIT_TIMEOUT_MS = 5_000
  const REGISTRY_EXIT_POLL_MS = 50
  const sleepUnref = ms => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
  const sleepBounded = ms => new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
  const activationStuckError = sessionId => Object.assign(
    new Error(`Session activation for ${sessionId} is stuck inside session initialization; restart the host before using this Session again`),
    { code: 'session/activation-stuck', sessionId, restartRequired: true },
  )
  const settleActivationWaiters = (entry, outcome) => {
    if (entry.waiterSettled === true) return
    entry.waiterSettled = true
    if (outcome?.error !== undefined) entry.rejectWaiters?.(outcome.error)
    else entry.resolveWaiters?.(outcome?.agent)
  }
  const ensureActivationWaiterPromise = (entry) => {
    if (entry.waiterPromise === undefined) {
      entry.waiterSettled = false
      entry.waiterPromise = new Promise((resolve, reject) => {
        entry.resolveWaiters = resolve
        entry.rejectWaiters = reject
      })
      void entry.promise.then(
        agent => settleActivationWaiters(entry, { agent }),
        error => settleActivationWaiters(entry, { error }),
      )
    }
    return entry.waiterPromise
  }
  const registryExitWait = async (sessionId, stale, deadline) => {
    for (;;) {
      const agents = ownerAgents()
      if (agents?.get?.(sessionId) !== stale) return true
      if (Date.now() >= deadline) {
        rt.warn?.('ds-bot: timed out waiting for cancelled session activation %s to leave the agent registry', sessionId)
        return false
      }
      await sleepBounded(REGISTRY_EXIT_POLL_MS)
    }
  }

  const trackCancelledActivation = (sessionId, entry) => {
    const existing = cancelling.get(sessionId)
    if (existing !== undefined) return existing
    const cancellation = {
      staleAgent: ownerAgents()?.get?.(sessionId),
      promise: undefined,
      stuck: false,
    }
    const clearIfCurrent = () => {
      if (cancelling.get(sessionId) === cancellation) cancelling.delete(sessionId)
    }
    const watchUntilCleanup = () => {
      void (async () => {
        const settled = await entry.promise.then(
          agent => ({ agent }),
          error => ({ error }),
        )
        if (settled.agent !== undefined) return
        const stale = cancellation.staleAgent ?? ownerAgents()?.get?.(sessionId)
        if (stale === undefined) return
        while (ownerAgents()?.get?.(sessionId) === stale) await sleepUnref(250)
      })().finally(clearIfCurrent)
    }
    cancellation.promise = (async () => {
      const deadline = Date.now() + REGISTRY_EXIT_WAIT_TIMEOUT_MS
      let rollbackTimer
      const settled = await Promise.race([
        entry.promise.then(
          agent => ({ agent }),
          error => ({ error }),
        ),
        new Promise((resolve) => {
          rollbackTimer = setTimeout(() => resolve({ timeout: true }), Math.max(1, deadline - Date.now()))
        }),
      ]).finally(() => clearTimeout(rollbackTimer))
      if (settled.timeout === true) {
        cancellation.stuck = true
        rt.warn?.('ds-bot: cancelled session activation %s did not finish rolling back within %dms', sessionId, REGISTRY_EXIT_WAIT_TIMEOUT_MS)
        watchUntilCleanup()
        return { stuck: true }
      }
      // A resume that won the race with cancellation is ready and may be reused;
      // a failed/cancelled one must first leave the exact temporary registry entry.
      if (settled.agent !== undefined) return { stuck: false }
      const stale = cancellation.staleAgent ?? ownerAgents()?.get?.(sessionId)
      if (stale === undefined) return { stuck: false }
      const removed = await registryExitWait(sessionId, stale, deadline)
      if (removed) return { stuck: false }
      cancellation.stuck = true
      watchUntilCleanup()
      return { stuck: true }
    })()
    cancellation.promise.then((outcome) => {
      if (outcome?.stuck !== true) clearIfCurrent()
    }, clearIfCurrent)
    cancelling.set(sessionId, cancellation)
    return cancellation
  }

  async function resumeOwnedAgent(sessionId, { signal, markResumeStarted } = {}) {
    const agents = ownerAgents()
    const query = service('sessionQuery')
    const attached = service('sessions')?.get?.(sessionId)
    if (attached?.header?.origin === 'subagent') {
      throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
    }
    let observation
    try {
      observation = await query.observeSession(sessionId)
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
      }
      throw error
    }
    try {
      assertActiveContext()
      if (observation.header?.id !== sessionId || observation.header?.cwd === undefined) {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
      }
      if (observation.header?.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
      throwIfActivationCancelled(signal, sessionId)
      const presetId = observation.projections?.values?.agentPreset ?? undefined
      const recordedSelection = recordedModelSelection(observation.projections?.values?.modelSelection, observation.events)
      const composition = await composeAgent(presetId, { fallbackSessionId: sessionId })
      throwIfActivationCancelled(signal, sessionId)
      assertActiveContext()
      if (isArchivedSession(sessionId)) {
        throw Object.assign(new Error(`session "${sessionId}" is no longer resumable`), { code: 'session/not-found', archived: true })
      }
      if (disposing.has(sessionId)) {
        throw Object.assign(new Error(`session "${sessionId}" is currently disposing`), { code: 'session/disposing' })
      }
      const published = service('sessions')?.get?.(sessionId)
      if (published?.header?.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
      throwIfActivationCancelled(signal, sessionId)
      markResumeStarted?.()
      const handle = await runWithoutInitiator(agents, () => agents.resume({
        resumeSessionId: sessionId,
        agentOptions: agentOptions(recordedSelection),
        setup: composition.setup,
        ...(signal !== undefined ? { signal } : {}),
      }))
      // Always record the live handle in the shared host-keyed map even if this
      // runtime stopped mid-resume, so the replacement runtime never loses it.
      owned.set(sessionId, handle)
      resumedCount += 1
      if (!stopped) touchSession(sessionId)
      try {
        assertActiveContext()
      } catch (error) {
        if (error?.code === 'plugin/disposed') return handle.agent
        throw error
      }
      return handle.agent
    } catch (error) {
      if (error?.code === 'plugin/disposed' || error?.code === 'session/not-found' || error?.code === 'session/disposing' || error?.code === 'session/subagent-owned') {
        throw error
      }
      throwIfActivationCancelled(signal, sessionId)
      // Match DSH's `ApiSessionAgentController`: any concurrent activation that
      // already published the Agent wins over a race error (`SessionAlreadyOwnedError`
      // or registry entry conflict). A cancelled activation is never adopted from
      // this fast path: it may still be DSH's temporary pre-rollback entry.
      const raced = agents.get(sessionId)
      if (raced !== undefined) {
        if (raced.session?.header?.origin === 'subagent') {
          throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
        }
        if (!stopped) touchSession(sessionId)
        return raced
      }
      const racedSession = service('sessions')?.get?.(sessionId)
      if (racedSession?.header?.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
      if (error?.name === 'SessionAlreadyOwnedError') {
        throw Object.assign(new Error(error.message), { code: 'session/writer-held' })
      }
      throw error
    } finally {
      try { observation?.[Symbol.dispose]?.() } catch {}
    }
  }

  async function resolveAgentInner(sessionId, options = {}) {
    assertActiveContext()
    const activationTimeoutMs = Number(options.activationTimeoutMs)
    const bounded = Number.isFinite(activationTimeoutMs) && activationTimeoutMs > 0
    const activationDeadline = bounded ? Date.now() + activationTimeoutMs : undefined
    const waitBounded = async (promise) => {
      if (!bounded) return promise
      const remainingMs = Math.max(1, activationDeadline - Date.now())
      let timer
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(
              new Error(`Session activation for ${sessionId} did not finish within ${activationTimeoutMs}ms`),
              { code: 'session/activation-timeout', sessionId, timeoutMs: activationTimeoutMs },
            ))
          }, remainingMs)
        }),
      ]).finally(() => clearTimeout(timer))
    }

    for (;;) {
      while (disposing.has(sessionId)) {
        await disposing.get(sessionId)
      }
      assertActiveContext()
      if (!canOwnAgents()) {
        const resolved = await ctx.sessionController.resolveAgent(sessionId)
        if ('error' in resolved) {
          throw Object.assign(new Error(resolved.error?.message ?? 'Session unavailable'), { code: resolved.error?.code })
        }
        touchSession(sessionId)
        rt.hideBotUnusedTools?.(resolved.agent)
        return resolved.agent
      }

      const rollback = cancelling.get(sessionId)
      if (rollback !== undefined) {
        if (rollback.stuck === true) throw activationStuckError(sessionId)
        // `rollback.promise` is itself bounded: after the cancellation grace a stuck
        // Session stays isolated instead of re-entering the registry fast path or
        // making every caller wait for the full activation timeout again.
        const outcome = await rollback.promise
        if (rollback.stuck === true || outcome?.stuck === true) throw activationStuckError(sessionId)
        continue
      }

      const agents = ownerAgents()
      const pendingBeforeLookup = resuming.get(sessionId)
      const live = agents.get(sessionId)
      // DSH publishes a temporary registry entry before `agent/created` finishes.
      // While our single-flight is in progress or rolling back, that entry is not
      // known-ready and must never be handed to a delivery path.
      if (live !== undefined && pendingBeforeLookup === undefined) {
        if (live.session?.header?.origin === 'subagent') {
          throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
        }
        touchSession(sessionId)
        rt.hideBotUnusedTools?.(live)
        return live
      }

      let pending = pendingBeforeLookup
      if (pending === undefined) {
        const controller = new AbortController()
        const entry = { controller, startedAt: Date.now(), resumeStarted: false }
        entry.promise = resumeOwnedAgent(sessionId, {
          signal: controller.signal,
          markResumeStarted: () => { entry.resumeStarted = true },
        }).finally(() => {
          clearTimeout(entry.cancelTimer)
          if (resuming.get(sessionId) === entry) resuming.delete(sessionId)
        })
        pending = entry
        ensureActivationWaiterPromise(entry)
        resuming.set(sessionId, entry)
      }
      const activationCancelTimeoutMs = Number(options.activationCancelTimeoutMs)
      if (Number.isFinite(activationCancelTimeoutMs) && activationCancelTimeoutMs > 0) {
        const deadline = pending.startedAt + activationCancelTimeoutMs
        if (pending.cancelTimer === undefined || pending.cancelDeadline === undefined || deadline < pending.cancelDeadline) {
          clearTimeout(pending.cancelTimer)
          pending.cancelDeadline = deadline
          pending.cancelTimer = setTimeout(() => {
            const error = Object.assign(
              new Error(`Session activation for ${sessionId} did not finish within ${activationCancelTimeoutMs}ms`),
              { code: 'session/activation-timeout', sessionId, timeoutMs: activationCancelTimeoutMs },
            )
            pending.controller.abort(error)
            // Before DSH's write-open phase cancellation cannot leave a temporary
            // registry entry behind: the stale attempt is abandoned and a retry may
            // start immediately. Once `agents.resume` has started, the temporary
            // entry stays isolated until initialization either becomes ready or rolls back.
            if (pending.resumeStarted === true) {
              const cancellation = trackCancelledActivation(sessionId, pending)
              void cancellation.promise.then((outcome) => {
                if (outcome?.stuck === true) settleActivationWaiters(pending, { error: activationStuckError(sessionId) })
              }, () => settleActivationWaiters(pending, { error: activationStuckError(sessionId) }))
            } else {
              settleActivationWaiters(pending, { error })
            }
            if (resuming.get(sessionId) === pending) resuming.delete(sessionId)
          }, Math.max(1, deadline - Date.now()))
        }
      }
      let agent
      try {
        agent = await waitBounded(ensureActivationWaiterPromise(pending))
      } catch (error) {
        if (error?.code === 'session/disposing' && !stopped) {
          if (bounded && Date.now() >= activationDeadline) {
            throw Object.assign(
              new Error(`Session activation for ${sessionId} did not finish within ${activationTimeoutMs}ms`),
              { code: 'session/activation-timeout', sessionId, timeoutMs: activationTimeoutMs },
            )
          }
          continue
        }
        throw error
      }
      assertActiveContext()
      touchSession(sessionId)
      rt.hideBotUnusedTools?.(agent)
      return agent
    }
  }

  async function createManagedSession(request = {}) {
    assertActiveContext()
    const { workspaceId, cwd, agentPreset } = request
    if (!canOwnAgents()) {
      return ctx.sessionController.create(request)
    }
    let workspace
    if (workspaceId !== undefined) {
      workspace = ctx.workspaceRegistry?.get?.(workspaceId)
      if (workspace === undefined) {
        throw Object.assign(new Error(`workspace "${workspaceId}" not found`), { code: 'workspace/not-found' })
      }
    }
    const targetCwd = workspace?.path ?? cwd
    if (typeof targetCwd !== 'string' || targetCwd === '') {
      return ctx.sessionController.create(request)
    }
    await mkdir(targetCwd, { recursive: true })
    assertActiveContext()
    const composition = await composeAgent(agentPreset)
    assertActiveContext()
    const agents = ownerAgents()
    const sessionId = `session-${randomUUID()}`
    const handle = await runWithoutInitiator(agents, () => agents.create({
      sessionId,
      agentOptions: agentOptions(),
      meta: {
        cwd: targetCwd,
        ...(composition.agentPreset !== undefined ? { agentPreset: composition.agentPreset } : {}),
      },
      setup: composition.setup,
    }))
    // Materialize the JSONL header on disk before allowing idle eviction so
    // an empty Session that unloads before its first message remains resumable.
    try {
      await service('sessions')?.flush?.(handle.agent.session)
    } catch (error) {
      await handle.dispose().catch(() => {})
      throw error
    }
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(sessionId)
      } catch (error) {
        await handle.dispose().catch(() => {})
        throw new RemoteError(
          'session/workspace-attach-failed',
          `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId, workspaceId: workspace.id },
        )
      }
    }
    owned.set(sessionId, handle)
    if (!stopped) touchSession(sessionId)
    assertActiveContext()
    return {
      sessionId,
      ...(composition.agentPreset !== undefined ? { agentPreset: composition.agentPreset } : {}),
    }
  }

  async function forkWorkspace(sourceHeader) {
    const workspaces = ctx.workspaceRegistry?.list?.() ?? []
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(sourceHeader.id))
    if (direct !== undefined || sourceHeader.origin !== 'subagent') return direct
    const query = service('sessionQuery')
    if (typeof query?.traceSession !== 'function') return undefined
    const lineage = await query.traceSession(sourceHeader.id)
    for (const ancestor of lineage.ancestors ?? []) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }

  async function resolveAgent(sessionId, options = {}) {
    try {
      const agent = await resolveAgentInner(sessionId, options)
      rt.clearCorruptSession?.(sessionId)
      return agent
    } catch (error) {
      if (rt.isCorruptSessionError?.(error)) {
        throw await rt.decorateCorruptSessionError(sessionId, error)
      }
      throw error
    }
  }

  async function forkManagedSession(request = {}) {
    assertActiveContext()
    const { sessionId: fromSessionId, atSeq, allowMigration } = request
    const buildForkSeed = await loadBuildForkSeed()
    if (!canOwnAgents() || buildForkSeed === undefined) {
      const controller = service('sessionController')
      if (typeof controller?.fork !== 'function') {
        throw new RemoteError('session/fork-unavailable', 'Session fork is not available on this host')
      }
      return controller.fork(request)
    }
    if (allowMigration === false && service('sessions')?.get?.(fromSessionId) === undefined) {
      const stored = await service('sessionPersistence')?.stat?.(fromSessionId)
      if (stored?.formatStatus === 'migration-required' && service('sessions')?.get?.(fromSessionId) === undefined) {
        throw new RemoteError('session/migration-required', 'Open the source Session to complete migration before forking', {
          sessionId: fromSessionId,
        })
      }
    }
    assertActiveContext()
    const query = service('sessionQuery')
    let source
    try {
      source = await query.observeSession(fromSessionId)
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${fromSessionId}" not found`, { sessionId: fromSessionId })
      }
      throw error
    }
    try {
      assertActiveContext()
      const boundary = atSeq ?? latestCompletedPrefixBoundary(source.events)
      if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
        throw new RemoteError(
          'session/fork-unavailable',
          atSeq === undefined
            ? `session "${fromSessionId}" has no completed turn to fork from`
            : `event ${String(atSeq)} does not exist in session "${fromSessionId}"`,
          { sessionId: fromSessionId },
        )
      }
      const seed = buildForkSeed(source.events, boundary)
      const workspace = await forkWorkspace(source.header)
      assertActiveContext()
      // Derive the forked child's initial route solely from the seeded event prefix
      // written to the child so historical forks never inherit a provider chosen after `atSeq`.
      const recordedSelection = recordedModelSelection(undefined, seed)
      const composition = await composeAgent(source.projections?.values?.agentPreset ?? undefined, { fallbackSessionId: fromSessionId })
      assertActiveContext()
      const agents = ownerAgents()
      const childId = `session-${randomUUID()}`
      const handle = await runWithoutInitiator(agents, () => agents.create({
        sessionId: childId,
        seed,
        inheritedEventCount: boundary + 1,
        meta: {
          ...(source.header?.cwd !== undefined ? { cwd: source.header.cwd } : {}),
          isSeeded: true,
          ...(composition.agentPreset !== undefined ? { agentPreset: composition.agentPreset } : {}),
        },
        agentOptions: agentOptions(recordedSelection),
        setup: composition.setup,
      }))
      try {
        // The inherited prefix replays every `agent-preset/selected` the source logged
        // over the child header, so a composition that fell back past the source's dead
        // pick would project right back onto it: after an idle unload the fork could no
        // longer reopen (only owning team Sessions resolve past a dead preset). Record
        // the mounted composition as the child's own selection event — DSH's existing
        // preset-selection mechanism — whenever the replayed projection disagrees.
        if (composition.agentPreset !== undefined
          && service('agentPresets')?.presetForSession?.(handle.agent.session) !== composition.agentPreset) {
          handle.agent.session.append?.('agent-preset/selected', { agentPreset: composition.agentPreset })
        }
        await service('sessions')?.flush?.(handle.agent.session)
      } catch (error) {
        await handle.dispose().catch(() => {})
        throw error
      }
      if (workspace !== undefined) {
        try {
          await workspace.attachSession(childId)
        } catch (error) {
          await handle.dispose().catch(() => {})
          throw new RemoteError(
            'session/workspace-attach-failed',
            `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${String(error)}`,
            { sessionId: childId, workspaceId: workspace.id },
          )
        }
      }
      owned.set(childId, handle)
      if (!stopped) touchSession(childId)
      assertActiveContext()
      return { sessionId: childId }
    } finally {
      try { source?.[Symbol.dispose]?.() } catch {}
    }
  }

  function isSessionBusySync(sessionId, agent) {
    if (agent === undefined) return true
    if (agent.status !== 'idle') return true
    if ((agent.inbox?.nextStep?.length ?? 0) > 0 || (agent.inbox?.nextTurn?.length ?? 0) > 0) return true
    if (rt.live?.get?.(sessionId)?.turn !== undefined) return true
    if (rt.hasActiveSessionClaim?.(sessionId) === true) return true
    if ((rt.unreadOf?.(sessionId)?.length ?? 0) > 0) return true
    if (rt.hasPendingApproval?.(sessionId) === true || rt.waitsForApproval?.(sessionId) === true) return true
    if (state?.switching?.[sessionId] !== undefined || rt.isSwitchingPart?.(sessionId) === true || rt.isCheckingContext?.(sessionId) === true || rt.isHandingOff?.(sessionId) === true) return true
    if (rt.hasSubagents?.(sessionId) === true) return true
    if (typeof rt.runningJobs === 'function' && rt.runningJobs(sessionId).length > 0) return true
    const taskOwner = rt.taskOwners?.get?.(sessionId)
    if (taskOwner !== undefined) {
      const bot = rt.botOf?.(taskOwner.botId)
      const task = bot?.tasks?.find?.(item => item?.id === taskOwner.taskId)
      if (task !== undefined && ['running', 'waiting_work', 'waiting_approval'].includes(task.status)) return true
    }
    const roomId = rt.roomOf?.(sessionId)?.id ?? rt.groupOwners?.get?.(sessionId)?.roomId
    if (roomId !== undefined) {
      if (rt.roomActive?.(roomId) === true) return true
      if (rt.roomProgress !== undefined) {
        for (const round of rt.roomProgress.values()) {
          if (round?.roomId === roomId) return true
        }
      }
    }
    const botId = rt.selfOf?.(sessionId)
    if (rt.isComputerBusy?.(botId, sessionId) === true) return true
    return false
  }

  async function hasBlockingHostActivity(sessionId) {
    if (typeof ctx.waterfall !== 'function') return false
    checkingIdleActivity.add(sessionId)
    try {
      const entries = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      // Dormant enabled schedules resume transparently when due and must not pin idle Sessions in RAM.
      if (Array.isArray(entries) && entries.some(entry => entry?.kind !== 'schedule')) return true
      const inbox = await readSessionInbox(sessionId)
      return (inbox?.nextStep?.length ?? 0) > 0 || (inbox?.nextTurn?.length ?? 0) > 0
    } catch {
      // Fail closed on unexpected activity query errors so active work is never cut short.
      return true
    } finally {
      checkingIdleActivity.delete(sessionId)
    }
  }

  // Capture a cold list summary (`agentAvailable: false, running: false`) right
  // before disposing a non-archived Session so re-emitting `api-session/added`
  // immediately restores the row and its projections after DSH's `session/disposed`
  // -> `api-session/removed` broadcast.
  function buildColdSummary(session) {
    if (session === undefined || session === null) return undefined
    const controllerTarget = unwrapService(ctx.sessionController)
    if (typeof controllerTarget?.listState?.summaryFor === 'function') {
      try {
        const liveSummary = controllerTarget.listState.summaryFor(session)
        return { ...liveSummary, agentAvailable: false, running: false }
      } catch {}
    }
    const header = session.header
    if (header === undefined || header === null) return undefined
    return {
      sessionId: session.id,
      updatedAt: header.createdAt ?? Date.now(),
      agentAvailable: false,
      formatStatus: 'current',
      running: false,
      blank: false,
      ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
      ...(header.createdAt !== undefined ? { createdAt: header.createdAt } : {}),
      ...(header.origin !== undefined ? { origin: header.origin } : {}),
      ...(header.parentSession !== undefined ? { parentSessionId: header.parentSession } : {}),
      ...(header.delegationDepth !== undefined ? { delegationDepth: header.delegationDepth } : {}),
    }
  }

  function canDisposeSync(sessionId, handle, { archived, force, allowFollowed, graceMs }) {
    if (stopped || owned.get(sessionId) !== handle) return false
    if (disposing.has(sessionId) || resuming.has(sessionId) || cancelling.has(sessionId) || (leases.get(sessionId) ?? 0) > 0) return false
    const agents = ownerAgents()
    if (agents?.get?.(sessionId) !== handle.agent) {
      owned.delete(sessionId)
      lastActiveAt.delete(sessionId)
      return false
    }
    if (archived) {
      return handle.agent?.status === 'idle'
    }
    if (isSessionBusySync(sessionId, handle.agent)) return false
    // Actively viewed UI sessions stay warm even under `forceIds` unless explicitly
    // overridden (`allowFollowed: true`), preventing `api-session/removed` from
    // locking a resident client Session instance.
    if (!allowFollowed && (activeFollowers.get(sessionId) ?? 0) > 0) return false
    if (!force && Date.now() - (lastActiveAt.get(sessionId) ?? 0) < graceMs) return false
    // Respect a warm local-agent CLI session's bounded idle keepalive (45m) during
    // periodic sweeps so unfollowed tabs do not cold-restart the CLI after 5m;
    // once the adapter's own timer closes the CLI (or on archive/force eviction),
    // the Session unloads normally.
    if (!force && graceMs > 0 && rt.hasWarmLocalAgentSession?.(sessionId) === true) return false
    return true
  }

  async function disposeOwned(sessionId, handle, { archived = false, force = false, allowFollowed = false, graceMs = idleUnloadMs } = {}) {
    const opts = { archived, force, allowFollowed, graceMs }
    if (!canDisposeSync(sessionId, handle, opts)) return false
    if (!archived) {
      if (await hasBlockingHostActivity(sessionId)) return false
      if (!canDisposeSync(sessionId, handle, opts)) return false
      // Flush all buffered events to disk BEFORE committing eviction so disk errors
      // abort the unload safely and no new message can slip into a post-commit await.
      const sessions = service('sessions')
      if (typeof sessions?.flush === 'function') {
        try {
          const flushed = await sessions.flush(handle.agent.session)
          if (flushed === false) {
            rt.warn?.('ds-bot: flushing Session %s before idle unload was not confirmed; keeping live', sessionId)
            return false
          }
        } catch (error) {
          rt.warn?.('ds-bot: flushing Session %s before idle unload failed; keeping live: %s', sessionId, error)
          return false
        }
      }
      // Final synchronous re-check after all awaits before starting `handle.dispose()`.
      if (!canDisposeSync(sessionId, handle, opts)) return false
    }

    const coldSummary = archived ? undefined : buildColdSummary(handle.agent.session)

    // Remove from `owned` and publish `disposing` synchronously IMMEDIATELY before
    // calling `handle.dispose()` with zero intervening awaits, so any concurrent
    // `resolveAgent(sessionId)` awaits teardown completion instead of racing.
    owned.delete(sessionId)
    lastActiveAt.delete(sessionId)
    tearingDown.add(sessionId)
    if (!archived) idleUnloading.add(sessionId)
    const disposePromise = (async () => {
      try {
        rt.releaseSession?.(sessionId, { reason: archived ? 'archived' : 'idle-unload', force: true })
        await rt.awaitSessionRelease?.(sessionId)
        await handle.dispose()
        unloadedCount += 1
        if (!archived && coldSummary !== undefined && !stopped
          && ownerAgents()?.get?.(sessionId) === undefined
          && service('sessions')?.get?.(sessionId) === undefined) {
          const controllerTarget = unwrapService(ctx.sessionController)
          const emitter = controllerTarget?.ctx ?? rootOf(ctx) ?? ctx
          emitter?.emit?.('api-session/added', coldSummary)
        }
        return true
      } catch (error) {
        rt.warn?.('ds-bot: unloading Session %s failed: %s', sessionId, error)
        if (ownerAgents()?.get?.(sessionId) === handle.agent) {
          owned.set(sessionId, handle)
          if (!stopped) touchSession(sessionId)
        }
        return false
      } finally {
        tearingDown.delete(sessionId)
        if (!archived) idleUnloading.delete(sessionId)
        if (disposing.get(sessionId) === disposePromise) disposing.delete(sessionId)
      }
    })()
    disposing.set(sessionId, disposePromise)
    return disposePromise
  }

  async function evictIdleSessions({ forceIds, allowFollowed = false, idleUnloadMs: graceOverride } = {}) {
    if (stopped) return { evicted: [] }
    const forceSet = forceIds === undefined ? undefined : new Set(forceIds)
    const graceMs = typeof graceOverride === 'number' && Number.isFinite(graceOverride) && graceOverride >= 0
      ? graceOverride
      : idleUnloadMs
    const evicted = []
    for (const [sessionId, handle] of Array.from(owned.entries())) {
      if (stopped) break
      const force = forceSet?.has(sessionId) === true
      if (forceSet !== undefined && !force) continue
      const archived = isArchivedSession(sessionId)
      if (await disposeOwned(sessionId, handle, { archived, force, allowFollowed, graceMs })) {
        evicted.push(sessionId)
      }
    }
    return { evicted }
  }

  async function runSweep() {
    if (stopped || sweeping || idleUnloadMs <= 0 || owned.size === 0) return
    sweeping = true
    try {
      await evictIdleSessions()
    } catch (error) {
      rt.warn?.('ds-bot: idle session sweep failed: %s', error)
    } finally {
      sweeping = false
    }
  }

  const isTeamSession = (sessionId) => typeof sessionId === 'string'
    && sessionId !== ''
    && (owned.has(sessionId)
      || rt.isBotSession?.(sessionId) === true
      || rt.taskOwners?.has(sessionId) === true
      || rt.pastOwners?.has(sessionId) === true
      || rt.roomOf?.(sessionId) !== undefined
      || rt.agentOf?.(sessionId) !== undefined)

  function scheduleArchivedDispose(sessionId) {
    if (stopped || typeof sessionId !== 'string' || !owned.has(sessionId) || archivedDisposing.has(sessionId)) return
    archivedDisposing.add(sessionId)
    // Explicitly yield out of `workspaceRegistry`'s `workspace/session-archived`
    // parallel callback so disposal teardown never runs inside the registry lock.
    void (async () => {
      try {
        await Promise.resolve()
        if (stopped) return
        const current = owned.get(sessionId)
        if (current === undefined) return
        if (current.agent?.status === 'running' && typeof current.agent.whenIdle === 'function') {
          let timer
          await Promise.race([
            Promise.resolve(current.agent.whenIdle()).catch(() => {}),
            new Promise((resolve) => {
              timer = setTimeout(resolve, ARCHIVED_IDLE_WAIT_MS)
              timer.unref?.()
            }),
          ]).finally(() => clearTimeout(timer))
        }
        if (stopped || !isArchivedSession(sessionId)) return
        const latest = owned.get(sessionId)
        if (latest !== undefined) await disposeOwned(sessionId, latest, { archived: true, allowFollowed: true })
      } finally {
        archivedDisposing.delete(sessionId)
      }
    })().catch(error => rt.warn?.('ds-bot: unloading archived Session %s failed: %s', sessionId, error))
  }

  ctx.on?.('session/event', (session) => {
    const id = session?.id
    if (typeof id === 'string' && (owned.has(id) || lastActiveAt.has(id))) touchSession(id)
  })

  ctx.on?.('agent/status', ({ agent }) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string') return
    touchSession(id)
    if (agent?.status === 'idle' && owned.has(id) && isArchivedSession(id)) {
      scheduleArchivedDispose(id)
    }
  })

  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string') return
    if (owned.get(id)?.agent === agent) owned.delete(id)
    lastActiveAt.delete(id)
  })

  ctx.on?.('workspace/session-archived', ({ sessionId }) => {
    scheduleArchivedDispose(sessionId)
  })

  ctx.effect?.(() => {
    const restores = []
    const controllerTarget = unwrapService(ctx.sessionController)
    if (controllerTarget !== undefined && controllerTarget !== null) {
      // Single chokepoint for all DSH-internal team Session activations:
      // Typert lookups (`@` file refs), HTTP file uploads, `commands.*`,
      // `follow` background promotions, `dsh-schedule`, and `cot-translation`.
      const internalAgents = controllerTarget.agents
      const hasInternalAgents = internalAgents !== undefined && internalAgents !== null
        && typeof internalAgents.resolveAgent === 'function'

      const resolveTeamAgentResult = async (sessionId) => {
        try {
          return { agent: await resolveAgent(sessionId) }
        } catch (error) {
          return { error: toSessionRemoteError(error, sessionId) }
        }
      }

      if (hasInternalAgents) {
        patchMethod(internalAgents, 'resolveAgent', (original) => async function (sessionId, ...rest) {
          if (typeof sessionId === 'string' && sessionId !== '' && canOwnAgents()) {
            await rt.load?.().catch(() => {})
            if (isTeamSession(sessionId)) return resolveTeamAgentResult(sessionId)
          }
          return original.call(this, sessionId, ...rest)
        }, restores)

        patchMethod(internalAgents, 'resolveObservedAgent', (original) => async function (observation, ...rest) {
          const sessionId = observation?.header?.id
          if (typeof sessionId === 'string' && sessionId !== '' && canOwnAgents()) {
            await rt.load?.().catch(() => {})
            if (isTeamSession(sessionId)) return resolveTeamAgentResult(sessionId)
          }
          return original.call(this, observation, ...rest)
        }, restores)
      } else {
        patchMethod(controllerTarget, 'resolveAgent', (original) => async function (sessionId, ...rest) {
          if (typeof sessionId === 'string' && sessionId !== '' && canOwnAgents()) {
            await rt.load?.().catch(() => {})
            if (isTeamSession(sessionId)) return resolveTeamAgentResult(sessionId)
          }
          return original.call(this, sessionId, ...rest)
        }, restores)
      }

      // Hold a SessionPool lease across user command mutations so an aggressive
      // idle sweep never interleaves with prompt admission, model switches, queue
      // edits, or renames. When `internalAgents` is absent (minimal mocks), also
      // wake via `resolveAgent` without swallowing failures.
      for (const method of ['prompt', 'selectModel', 'updateQueue', 'rename']) {
        patchMethod(controllerTarget, method, (original) => async function (request, ...rest) {
          const sessionId = request?.sessionId
          if (typeof sessionId === 'string' && sessionId !== '') {
            await rt.load?.().catch(() => {})
            if (isTeamSession(sessionId)) {
              return withSessionLease(sessionId, async () => {
                if (!hasInternalAgents && canOwnAgents()) await resolveAgent(sessionId)
                return original.call(this, request, ...rest)
              })
            }
          }
          return original.call(this, request, ...rest)
        }, restores)
      }

      // Route UI / RPC forks of team Sessions through `forkManagedSession` so
      // forked child Sessions also carry owned handles in SessionPool.
      patchMethod(controllerTarget, 'fork', (original) => async function (request, ...rest) {
        const sessionId = request?.sessionId
        if (typeof sessionId === 'string' && sessionId !== '' && canOwnAgents()) {
          await rt.load?.().catch(() => {})
          if (isTeamSession(sessionId)) {
            return forkManagedSession(request)
          }
        }
        return original.call(this, request, ...rest)
      }, restores)

      // Track active UI `follow` streams so viewed chats stay warm while open and
      // archived history views never activate an Agent.
      patchMethod(controllerTarget, 'follow', (original) => async function* (request, signal) {
        const sessionId = request?.address?.kind === 'session' ? request.address.sessionId : undefined
        if (typeof sessionId === 'string' && sessionId !== '') {
          await rt.load?.().catch(() => {})
        }
        if (!isTeamSession(sessionId)) {
          yield* original.call(this, request, signal)
          return
        }
        activeFollowers.set(sessionId, (activeFollowers.get(sessionId) ?? 0) + 1)
        touchSession(sessionId)
        const archived = isArchivedSession(sessionId)
        const promoteExplicitly = !hasInternalAgents && request?.activate === true && canOwnAgents() && !archived
        const stripActivate = request?.activate === true && (archived || promoteExplicitly)
        const forwarded = stripActivate ? { ...request, activate: false } : request
        let promoted = false
        try {
          for await (const frame of original.call(this, forwarded, signal)) {
            if (!promoted && promoteExplicitly && !signal?.aborted) {
              promoted = true
              void resolveAgent(sessionId).catch((error) => {
                ctx.emit?.('api-session/error', sessionId, error?.message ?? String(error))
              })
            }
            yield frame
          }
        } finally {
          const next = (activeFollowers.get(sessionId) ?? 1) - 1
          if (next <= 0) activeFollowers.delete(sessionId)
          else activeFollowers.set(sessionId, next)
          touchSession(sessionId)
        }
      }, restores)
    }

    const timer = idleUnloadMs > 0
      ? runWithoutInitiator(ownerAgents(), () => {
          const handle = setInterval(() => { void runSweep() }, sweepIntervalMs)
          handle.unref?.()
          return handle
        })
      : undefined
    return () => {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      for (const restore of restores.reverse()) restore()
      // Keep live AgentHandles and active follow counts in the shared host-keyed
      // maps across in-place plugin hot reloads so the replacement runtime adopts
      // handles and keeps viewed chats protected until their follow streams close.
      lastActiveAt.clear()
      for (const entry of resuming.values()) {
        clearTimeout(entry.cancelTimer)
        entry.cancelTimer = undefined
        entry.cancelDeadline = undefined
      }
      // In-progress activations stay visible to the replacement runtime through
      // the host-shared map; their cancel timers are runtime-local and may be
      // re-armed by the next resolver. Cancelling entries stay owned by the old
      // themselves when the temporary registry entry has actually rolled back.
      disposing.clear()
      leases.clear()
      idleUnloading.clear()
      tearingDown.clear()
      archivedDisposing.clear()
      checkingIdleActivity.clear()
    }
  }, 'ds-bot: session pool')

  const sessionPoolStats = () => ({
    owned: owned.size,
    ownedIds: [...owned.keys()],
    liveAgents: ownerAgents()?.list?.()?.length ?? 0,
    liveSessions: service('sessions')?.list?.()?.length ?? 0,
    activeFollowers: activeFollowers.size,
    activeLeases: leases.size,
    // Which Sessions hold a lease: a test that waits on its own kickoffs can name them instead of
    // failing on unrelated background work that happens to hold one.
    activeLeaseIds: [...leases.keys()],
    unloadedCount,
    resumedCount,
    idleUnloadMs,
  })

  Object.assign(rt, {
    resolveAgent,
    liveAgent,
    resolveLiveAgent,
    readSessionHeader,
    readSessionSeq,
    readSessionFolder,
    readSessionInbox,
    observeSession,
    inspectSession,
    createManagedSession,
    forkManagedSession,
    touchSession,
    withSessionLease,
    evictIdleSessions,
    isIdleUnloading: id => idleUnloading.has(id),
    isSessionDisposing: id => tearingDown.has(id) || disposing.has(id) || idleUnloading.has(id),
    isCheckingIdleActivity: id => checkingIdleActivity.has(id),
    sessionPoolStats,
  })
}
