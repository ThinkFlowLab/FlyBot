import { freePriority } from './surface.js'

const navigationEntry = entries => entries.find(entry => entry.store && typeof entry.inject === 'function')

// Reuse the replaced header's public navigation face and store: activating a
// Conversation target alone does not change its persisted View selection.
export function headerNavigation(entries, face) {
  const source = navigationEntry(entries)
  return {
    ...(source ? { store: source.store } : {}),
    inject: (...args) => {
      const navigation = source?.inject(...args) ?? {}
      const own = face()
      return { ...navigation, ...own, hooks: { ...navigation.hooks, ...own.hooks } }
    },
  }
}

const DEFAULT_WINDOW_MS = 1000
const DEFAULT_MAX_REGISTRATIONS = 10

export function installHeaderNavigation(slots, face, component, priority, {
  windowMs = DEFAULT_WINDOW_MS,
  maxRegistrations = DEFAULT_MAX_REGISTRATIONS,
  now = () => Date.now(),
  warn = message => console.warn(message),
} = {}) {
  const name = 'conversation.session.header'
  let source
  let dispose
  let disposed = false
  let refreshing = false
  let pending = false
  let tripped = false
  const timestamps = []

  const refresh = () => {
    if (disposed || tripped) return
    if (refreshing) { pending = true; return }
    refreshing = true
    try {
      for (;;) {
        pending = false
        if (disposed || tripped) return
        const entries = slots.entries(name).filter(entry => entry.component !== component)
        const next = navigationEntry(entries)
        if (dispose && source === next) return
        if (dispose) {
          const t = now()
          while (timestamps.length > 0 && t - timestamps[0] >= windowMs) timestamps.shift()
          if (timestamps.length >= maxRegistrations) {
            tripped = true
            warn(`ds-bot: header navigation slot "${name}" exceeded ${maxRegistrations} re-registrations in ${windowMs}ms; circuit breaker tripped`)
            return
          }
          timestamps.push(t)
        }
        const previous = dispose
        dispose = undefined
        source = next
        previous?.()
        dispose = slots.register({ name, priority: freePriority(entries, { priority }), ...headerNavigation(entries, face) }, component)
        if (!pending) return
      }
    } finally {
      refreshing = false
      pending = false
    }
  }
  // Slot declaration precedes the owner's registration. Follow that arrival,
  // and later host reloads, without treating our own registration as a source.
  const unsubscribe = slots.subscribe(name, refresh)
  try { refresh() } catch (error) { disposed = true; unsubscribe(); throw error }
  return () => {
    disposed = true
    tripped = false
    refreshing = false
    pending = false
    source = undefined
    timestamps.length = 0
    unsubscribe()
    const current = dispose
    dispose = undefined
    current?.()
  }
}
