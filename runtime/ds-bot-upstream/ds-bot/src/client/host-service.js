// Safe Cordis service member access across DSH versions.
//
// A Cordis `Service` instance is wrapped in a traceable proxy whose `get` trap redirects
// `service.<prop>` to `ctx['<service>.<prop>']` whenever `<service>.<prop>` is registered in
// `ctx.reflect.props`. Reading `ctx.get('uiSession')?.sessionStatus` therefore throws
// `cannot get property "uiSession.sessionStatus" without inject` on DSH hosts where
// `uiSession.sessionStatus` is its own dotted service, even though `ctx.get('uiSession')`
// itself bypasses inject. Conversely, declaring `uiSession.sessionStatus` in top-level
// `inject` would prevent `ds-bot` from activating on DSH hosts where `sessionStatus` is a
// plain property on `uiSession` (such as 0.2.2-rc.5).

const EMPTY_SESSION_STATUS = new Map()
const EMPTY_PENDING_INTERACTIONS = new Map()

function mergeSessionStatusAndPending(statusMap, pendingMap) {
  if (!pendingMap || pendingMap.size === 0) return statusMap ?? EMPTY_SESSION_STATUS
  const base = statusMap ?? EMPTY_SESSION_STATUS
  const merged = new Map(base)
  for (const [sessionId, entry] of pendingMap) {
    const interaction = entry?.pendingInteraction ?? (entry?.kind ? entry : undefined)
    if (interaction === undefined) continue
    const existing = merged.get(sessionId)
    merged.set(sessionId, { ...(existing ?? { running: false }), pendingInteraction: interaction })
  }
  return merged
}

export function hasContextProperty(ctx, name) {
  const props = ctx?.reflect?.props
  return Boolean(props && Object.prototype.hasOwnProperty.call(props, name))
}

export function readServiceMember(ctx, serviceName, propName) {
  const dotted = `${serviceName}.${propName}`
  const direct = ctx?.get?.(dotted)
  if (direct !== undefined) return direct
  if (hasContextProperty(ctx, dotted)) return undefined
  return ctx?.get?.(serviceName)?.[propName]
}

export function callServiceMethod(ctx, serviceName, methodName, ...args) {
  const dotted = `${serviceName}.${methodName}`
  const direct = ctx?.get?.(dotted)
  if (typeof direct === 'function') return direct(...args)
  if (hasContextProperty(ctx, dotted)) return undefined
  const service = ctx?.get?.(serviceName)
  return typeof service?.[methodName] === 'function' ? service[methodName](...args) : undefined
}

// Reactive `HostObservable` bridge for `uiSession.sessionStatus` (plus DSH 0.3.0's
// split `uiSession.pendingInteractions`). Reading `ctx.uiSession` directly enforces the
// top-level `uiSession` inject declaration. Supports both DSH layouts: plain properties
// on `uiSession` (0.2.2-rc.5) and split dotted Cordis services (`'uiSession.sessionStatus'`,
// `'uiSession.pendingInteractions'` in 0.2.3-alpha.2+ / 0.3.0), subscribing through child
// `ctx.inject` fibers so hosts without them never block.
export function createSessionStatusSource(ctx) {
  const uiSession = ctx.uiSession
  const listeners = new Set()
  const pendingListeners = new Set()
  let disposed = false
  let active = null
  let unsubActive = null
  let dottedSource = null
  let fallbackSource = null
  let activePending = null
  let unsubPending = null
  let dottedPending = null
  let fallbackPending = null
  let cachedStatusRef
  let cachedPendingRef
  let cachedMerged = EMPTY_SESSION_STATUS

  const emit = () => {
    if (disposed) return
    for (const listener of Array.from(listeners)) {
      try { listener() } catch {}
    }
  }
  const emitPending = () => {
    if (disposed) return
    for (const listener of Array.from(pendingListeners)) {
      try { listener() } catch {}
    }
    emit()
  }

  const rebind = () => {
    if (disposed) return
    const next = dottedSource ?? fallbackSource ?? null
    if (next === active) return
    unsubActive?.()
    unsubActive = null
    active = next
    if (active && typeof active.subscribe === 'function') {
      unsubActive = active.subscribe(emit)
    }
    emit()
  }

  const rebindPending = () => {
    if (disposed) return
    const next = dottedPending ?? fallbackPending ?? null
    if (next === activePending) return
    unsubPending?.()
    unsubPending = null
    activePending = next
    if (activePending && typeof activePending.subscribe === 'function') {
      unsubPending = activePending.subscribe(emitPending)
    }
    emitPending()
  }

  const dottedFiber = typeof ctx.inject === 'function'
    ? ctx.inject(['uiSession.sessionStatus'], (scope) => {
      scope.effect(() => {
        if (disposed) return () => {}
        const status = scope['uiSession.sessionStatus']
        dottedSource = status && typeof status.getSnapshot === 'function' ? status : null
        rebind()
        return () => {
          dottedSource = null
          rebind()
        }
      }, 'ds-bot: uiSession.sessionStatus')
    })
    : null

  const pendingFiber = typeof ctx.inject === 'function'
    ? ctx.inject(['uiSession.pendingInteractions'], (scope) => {
      scope.effect(() => {
        if (disposed) return () => {}
        const pending = scope['uiSession.pendingInteractions']
        dottedPending = pending && typeof pending.getSnapshot === 'function' ? pending : null
        rebindPending()
        return () => {
          dottedPending = null
          rebindPending()
        }
      }, 'ds-bot: uiSession.pendingInteractions')
    })
    : null

  if (!hasContextProperty(ctx, 'uiSession.sessionStatus')) {
    const direct = uiSession?.sessionStatus
    if (direct && typeof direct.getSnapshot === 'function') {
      fallbackSource = direct
      rebind()
    }
  }
  if (!hasContextProperty(ctx, 'uiSession.pendingInteractions')) {
    const directPending = uiSession?.pendingInteractions
    if (directPending && typeof directPending.getSnapshot === 'function') {
      fallbackPending = directPending
      rebindPending()
    }
  }

  const getMergedSnapshot = () => {
    if (disposed) return EMPTY_SESSION_STATUS
    const statusMap = active?.getSnapshot?.() ?? EMPTY_SESSION_STATUS
    const pendingMap = activePending?.getSnapshot?.() ?? EMPTY_PENDING_INTERACTIONS
    if (statusMap === cachedStatusRef && pendingMap === cachedPendingRef) return cachedMerged
    cachedStatusRef = statusMap
    cachedPendingRef = pendingMap
    cachedMerged = mergeSessionStatusAndPending(statusMap, pendingMap)
    return cachedMerged
  }

  return {
    hasActiveSource: () => !disposed && (active !== null || activePending !== null),
    source: {
      getSnapshot: getMergedSnapshot,
      subscribe: (listener) => {
        if (disposed) return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    pendingInteractions: {
      getSnapshot: () => (disposed ? EMPTY_PENDING_INTERACTIONS : activePending?.getSnapshot?.() ?? EMPTY_PENDING_INTERACTIONS),
      subscribe: (listener) => {
        if (disposed) return () => {}
        pendingListeners.add(listener)
        return () => { pendingListeners.delete(listener) }
      },
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubActive?.()
      unsubActive = null
      active = null
      dottedSource = null
      fallbackSource = null
      unsubPending?.()
      unsubPending = null
      activePending = null
      dottedPending = null
      fallbackPending = null
      cachedStatusRef = undefined
      cachedPendingRef = undefined
      cachedMerged = EMPTY_SESSION_STATUS
      listeners.clear()
      pendingListeners.clear()
      dottedFiber?.dispose?.()
      pendingFiber?.dispose?.()
    },
  }
}
