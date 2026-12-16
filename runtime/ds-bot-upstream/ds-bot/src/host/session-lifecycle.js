// Unified runtime cleanup for archived and retired Sessions.
// DSH's session controller does not dispose live Agents when a Session is archived, so
// `agent/disposed` never fires during the process lifetime. Modules that attach per-session
// state, scoped tools, or Cordis child fibers subscribe via `rt.onSessionReleased` so
// archived segments, retired tasks, and removed chats release their runtime footprint at once.
import { serviceOf } from './services.js'

export function install(rt) {
  const { ctx } = rt
  const listeners = new Set()
  const unarchivingListeners = new Set()
  const pendingReleases = new Map()
  let disposed = false

  const isActiveOwner = (sessionId) => (
    rt.chatOwners?.has(sessionId) === true
    || rt.groupOwners?.has(sessionId) === true
    || rt.roomOwners?.has(sessionId) === true
    || rt.agentOf?.(sessionId) !== undefined
  )

  const liveAgentOf = (sessionId) => serviceOf(ctx, 'agents')?.get?.(sessionId)

  function onSessionReleased(listener) {
    if (disposed || typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function onSessionUnarchiving(listener) {
    if (disposed || typeof listener !== 'function') return () => {}
    unarchivingListeners.add(listener)
    return () => { unarchivingListeners.delete(listener) }
  }

  function awaitSessionRelease(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve()
    return pendingReleases.get(sessionId) ?? Promise.resolve()
  }

  function releaseSession(sessionId, { reason = 'released', force = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    if (!force && isActiveOwner(sessionId)) return false
    if (listeners.size === 0) return false
    const agent = liveAgentOf(sessionId)
    const pending = []
    for (const listener of Array.from(listeners)) {
      try {
        const result = listener(sessionId, { agent, reason })
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          pending.push(Promise.resolve(result).catch(error => {
            rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
          }))
        }
      } catch (error) {
        rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
      }
    }
    if (pending.length > 0) {
      const previous = pendingReleases.get(sessionId)
      const joined = Promise.all(previous === undefined ? pending : [previous, ...pending]).then(() => {})
      pendingReleases.set(sessionId, joined)
      joined.finally(() => {
        if (pendingReleases.get(sessionId) === joined) pendingReleases.delete(sessionId)
      })
    }
    return true
  }

  ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    // Per DSH's workspace contract, `workspace/session-archived` runs inside the registry's
    // serialized write queue: admit/start cleanup and record its completion promise in
    // `pendingReleases` so `workspace/session-unarchiving` drains it before reactivation.
    releaseSession(sessionId, { reason: 'archived' })
  })

  ctx.on?.('workspace/session-unarchiving', async ({ sessionId } = {}) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    while (pendingReleases.has(sessionId)) {
      await pendingReleases.get(sessionId)
    }
    if (disposed) return
    const agent = liveAgentOf(sessionId)
    const tasks = []
    for (const listener of Array.from(unarchivingListeners)) {
      try {
        const result = listener(sessionId, { agent })
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          tasks.push(Promise.resolve(result).catch(error => {
            rt.warn?.('ds-bot: session unarchiving hook for %s failed: %s', sessionId, error)
          }))
        }
      } catch (error) {
        rt.warn?.('ds-bot: session unarchiving hook for %s failed: %s', sessionId, error)
      }
    }
    if (tasks.length > 0) await Promise.all(tasks)
  })

  ctx.effect?.(() => () => {
    disposed = true
    listeners.clear()
    unarchivingListeners.clear()
    pendingReleases.clear()
  }, 'ds-bot: session lifecycle')

  Object.assign(rt, { onSessionReleased, onSessionUnarchiving, releaseSession, awaitSessionRelease })
}
