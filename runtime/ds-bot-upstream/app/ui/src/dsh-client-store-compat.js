// Zero-dependency compatible implementation of `@deepseek-ai/dsh-client-store`
// (`createSnapshotStore`, `defineStore`, `notifySubscribers`, `shallowEqual`).
// Used as the seed module for third-party DSH Web plugins and aliased in Vite so
// `@deepseek-ai/dsh-client-ui-primitives` bundles cleanly without zustand/immer.

export function notifySubscribers(listeners, label, ...args) {
  for (const listener of [...listeners]) {
    try {
      listener(...args)
    } catch (error) {
      console.error(`${label} subscriber failed:`, error)
    }
  }
}

export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false
    for (const [k, v] of a) {
      if (!b.has(k) || !Object.is(v, b.get(k))) return false
    }
    return true
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false
    for (const v of a) {
      if (!b.has(v)) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) return false
  }
  return true
}

function cloneDraft(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(value)
    } catch {
      // Fall back to shallow copy for values containing functions or non-cloneable handles.
    }
  }
  if (Array.isArray(value)) return value.map(cloneDraft)
  if (value instanceof Map) return new Map(value)
  if (value instanceof Set) return new Set(value)
  const out = {}
  for (const [k, v] of Object.entries(value)) out[k] = cloneDraft(v)
  return out
}

function rafBatch(notify) {
  const schedule = typeof requestAnimationFrame === 'function'
    ? fn => requestAnimationFrame(() => fn())
    : fn => queueMicrotask(fn)
  let scheduled = false
  return () => {
    if (scheduled) return
    scheduled = true
    schedule(() => {
      scheduled = false
      notify()
    })
  }
}

export function createSnapshotStore(init, opts) {
  let state = init
  const listeners = new Set()
  const persistName = opts?.persist?.name

  if (persistName && typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(persistName)
      if (raw !== null) state = JSON.parse(raw)
    } catch (error) {
      console.error(`snapshot store '${persistName}' rehydration failed:`, error)
    }
  }

  const persist = () => {
    if (!persistName || typeof localStorage === 'undefined') return
    try {
      localStorage.setItem(persistName, JSON.stringify(state))
    } catch (error) {
      console.error(`snapshot store '${persistName}' persistence failed:`, error)
    }
  }

  const notifyNow = () => notifySubscribers(listeners, '[client-store]')
  const notify = opts?.flush === 'raf' ? rafBatch(notifyNow) : notifyNow

  const set = (next) => {
    if (Object.is(state, next)) return
    state = next
    persist()
    notify()
  }

  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    update: (mutator) => {
      const draft = cloneDraft(state)
      const returned = mutator(draft)
      state = returned === undefined ? draft : returned
      persist()
      notify()
    },
    set,
  }
}

export function defineStore(decl) {
  return {
    spec: decl,
    create(scopeKey) {
      const persistKey = decl.persist === undefined
        ? undefined
        : (scopeKey === undefined ? decl.persist : `${decl.persist}.${scopeKey}`)
      const store = createSnapshotStore(
        decl.init(),
        persistKey !== undefined ? { persist: { name: persistKey } } : undefined,
      )
      const actions = {}
      for (const key of Object.keys(decl.actions ?? {})) {
        const mutate = decl.actions[key]
        actions[key] = (...params) => {
          store.update((draft) => mutate(draft, ...params))
        }
      }
      return {
        actions,
        getSnapshot: () => store.getSnapshot(),
        subscribe: fn => store.subscribe(fn),
        store,
        clearPersisted: () => {
          if (persistKey === undefined || typeof localStorage === 'undefined') return
          try {
            localStorage.removeItem(persistKey)
          } catch { /* ignore */ }
        },
      }
    },
  }
}
