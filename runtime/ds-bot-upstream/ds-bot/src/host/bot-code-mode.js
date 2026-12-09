import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'

// Track native fallback disposers across plugin reloads without mutating DSH services.
const FALLBACKS_KEY = Symbol.for('ds-bot:code-mode-fallbacks')
const fallbackMap = () => (globalThis[FALLBACKS_KEY] ??= new WeakMap())

export function installBotCodeMode(rt, { ctx: scopeCtx = rt.ctx, plugin, config }) {
  const scopes = new Map()
  const disposedAgents = new WeakSet()
  const releasedAgents = new WeakSet()
  const fallbackKeys = new Map()
  const fallbacks = fallbackMap()

  const clearFallback = (key, dispose = true, sessionId) => {
    if (sessionId !== undefined && fallbackKeys.get(sessionId)?.key === key) fallbackKeys.delete(sessionId)
    const entry = fallbacks.get(key)
    if (entry === undefined) return
    fallbacks.delete(key)
    if (!dispose) return
    try {
      if (scopeCtx.tools.selectExecutor(key) === entry.executor) {
        return entry.dispose()
      }
    } catch { /* executor already unavailable or replaced */ }
    // Even if another executor replaced ours, still dispose our own fallback fiber.
    try {
      const done = entry.fiber?.dispose?.()
      return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
    } catch {}
  }

  // DSH's tools.setExecutor() leaves a disposed scope fail-closed (record.executor = undefined)
  // rather than falling back to the root executor. Re-mount a native executor on the Agent's own
  // context so live Sessions keep working after losing Bot ownership or after plugin/PTC unload.
  const restoreNative = async (id, agent, key) => {
    if (agent === undefined || key === undefined || disposedAgents.has(agent) || releasedAgents.has(agent)) return
    if (typeof plugin.createFallbackExecutor !== 'function' || typeof agent.ctx?.plugin !== 'function') return
    if (agent.ctx.fiber?.disposed === true) return
    try {
      scopeCtx.tools.selectExecutor(key)
      return
    } catch { /* expected: scope is currently unavailable and needs a native fallback */ }
    try {
      let fiber
      fiber = agent.ctx.plugin({
        name: 'ds-bot-code-mode-fallback',
        inject: ['tools'],
        apply(child) {
          if (scopes.get(id)?.agent === agent || disposedAgents.has(agent) || releasedAgents.has(agent)) {
            void fiber?.dispose?.().catch?.(() => {})
            return
          }
          const executor = plugin.createFallbackExecutor(child)
          const disposeExecutor = child.tools.setExecutor(executor)
          fallbackKeys.set(id, { agent, key })
          fallbacks.set(key, {
            executor,
            fiber,
            dispose: () => {
              // Dispose the tools.setExecutor() effect synchronously so a same-tick re-scope succeeds.
              disposeExecutor?.()
              try {
                const done = fiber?.dispose?.()
                return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
              } catch {}
            },
          })
        },
      })
      await fiber
    } catch { /* Agent context is already disposing or replaced */ }
  }

  const releaseEntry = async (id, held, { restore }) => {
    if (scopes.get(id) === held) scopes.delete(id)
    try {
      await held.scope.dispose()
    } catch (error) {
      rt.warn?.('ds-bot: disposing code-mode scope for %s failed: %s', id, error)
    }
    if (restore && scopes.get(id)?.agent !== held.agent) await restoreNative(id, held.agent, held.key)
  }

  const scopeCodeMode = agent => {
    const id = agent?.session?.id
    if (id === undefined) return
    const held = scopes.get(id)
    if (!rt.isBotSession(id)) {
      return held === undefined ? undefined : releaseEntry(id, held, { restore: true })
    }
    if (held?.agent === agent) return
    if (held !== undefined) void releaseEntry(id, held, { restore: true })
    const key = scopeOf(agent.ctx)
    if (key === undefined) throw new Error('DS Bot code-mode requires an Agent registration scope')
    releasedAgents.delete(agent)
    clearFallback(key, true)
    const scope = createScope(scopeCtx, key)
    const filterTools = tools => {
      const hidden = rt.hiddenToolsFor?.(id)
      return hidden === undefined || hidden.size === 0 ? tools : tools.filter(tool => !hidden.has(tool.name))
    }
    const filterConnectorTools = tools => {
      const prefixes = rt.connectorOffFor?.(rt.selfOf?.(id)) ?? []
      return prefixes.length === 0 ? tools : tools.filter(tool => !prefixes.some(prefix => prefix && tool.name.startsWith(prefix)))
    }
    try {
      plugin.apply(scope.ctx, config, { filterTools: tools => filterConnectorTools(filterTools(tools)), filterConnectorTools })
      scopes.set(id, { agent, key, scope })
    } catch (error) {
      void Promise.resolve().then(() => scope.dispose()).catch(disposeError => {
        rt.warn?.('ds-bot: disposing failed code-mode scope for %s failed: %s', id, disposeError)
      })
      throw error
    }
  }

  rt.scopeCodeMode = scopeCodeMode

  const sync = () => {
    for (const agent of scopeCtx.get('agents')?.list() ?? []) {
      try {
        scopeCodeMode(agent)
      } catch (error) {
        rt.warn?.('ds-bot: scoping code-mode for %s failed: %s', agent?.session?.id, error)
      }
    }
  }
  const offSaved = rt.onSaved(sync)
  const offReleased = rt.onSessionReleased?.((id, { agent } = {}) => {
    const held = scopes.get(id)
    const trackedFallback = fallbackKeys.get(id)
    const targetAgent = agent ?? held?.agent ?? trackedFallback?.agent
    if (targetAgent !== undefined) releasedAgents.add(targetAgent)
    const tasks = []
    if (held !== undefined && (agent === undefined || held.agent === agent)) {
      tasks.push(releaseEntry(id, held, { restore: false }))
    }
    const key = held?.key ?? trackedFallback?.key ?? (targetAgent?.ctx === undefined ? undefined : scopeOf(targetAgent.ctx))
    // Archived Agents stay alive in DSH without firing `agent/disposed`, so actively dispose
    // any mounted native fallback fiber instead of dropping its only disposer.
    if (key !== undefined) {
      const fallbackTask = clearFallback(key, true, id)
      if (fallbackTask !== undefined) tasks.push(fallbackTask)
    }
    return tasks.length > 0 ? Promise.all(tasks).then(() => {}) : undefined
  })
  const offUnarchiving = rt.onSessionUnarchiving?.(async (id, { agent } = {}) => {
    const targetAgent = agent ?? scopeCtx.get?.('agents')?.get?.(id) ?? scopeCtx.agents?.get?.(id)
    if (targetAgent === undefined) return
    releasedAgents.delete(targetAgent)
    if (disposedAgents.has(targetAgent) || rt.isBotSession?.(id)) return
    // Idempotent even across plugin hot-reloads: `restoreNative` returns immediately when
    // `tools.selectExecutor(key)` already resolves, and remounts a native fallback when
    // an earlier code-mode scope teardown left the live Agent's executor slot fail-closed.
    const key = targetAgent.ctx === undefined ? undefined : scopeOf(targetAgent.ctx)
    if (key !== undefined) await restoreNative(id, targetAgent, key)
  })
  scopeCtx.on('agent/disposed', ({ agent }) => {
    if (agent !== undefined) {
      disposedAgents.add(agent)
      releasedAgents.delete(agent)
    }
    const id = agent?.session?.id
    if (id !== undefined) {
      const held = scopes.get(id)
      if (held !== undefined && held.agent === agent) {
        void releaseEntry(id, held, { restore: false })
      }
      if (fallbackKeys.get(id)?.agent === agent) fallbackKeys.delete(id)
    }
    const key = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (key !== undefined) clearFallback(key, false, id)
  })
  scopeCtx.effect(() => async () => {
    offSaved()
    offReleased?.()
    offUnarchiving?.()
    fallbackKeys.clear()
    if (rt.scopeCodeMode === scopeCodeMode) rt.scopeCodeMode = undefined
    const entries = [...scopes.entries()]
    await Promise.all(entries.map(([id, held]) => releaseEntry(id, held, { restore: true })))
  }, 'ds-bot: code-mode scopes')
  sync()
}
