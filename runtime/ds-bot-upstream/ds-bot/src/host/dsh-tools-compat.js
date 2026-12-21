// Dual-version compatibility helper for DSH tool execution lookup.
// DSH 0.2.2 exposes `ctx.tools.executable(name, agent, toolSet)` (and `get()`).
// DSH 0.2.3 snapshots each model step's tool definitions onto `exec.definition` and
// revalidates at dispatch start that the live registry still offers that exact object:
// top-level calls (`exec.parent === undefined`, even though `rootCallId` is set on every
// execution) resolve against the selected root via `ctx.tools.get(name, agent)`. Nested
// PTC calls (`exec.parent !== undefined`) resolve against `ctx.tools.registered(name, agent)`
// when runtime-visible (note: `registered` is currently a private `ToolsService` helper,
// not part of the public `ToolRegistry` surface; if absent, falling back to `get()` yields
// `undefined` and safely defers to `next()`).
// Callers bypassing `next()` must neither fall back to live lookups when `exec.definition`
// is absent nor run a stale `exec.definition` after replacement/unload.

export function isModernToolRegistry(tools) {
  return (typeof tools?.getAll === 'function' || typeof tools?.registered === 'function')
    && typeof tools?.schemas !== 'function'
    && typeof tools?.executable !== 'function'
}

// DSH 0.3.0 execution-host wrappers attach `.origin` pointing to the underlying
// ToolDefinition. Follow `.origin` (bounded against cycles) when matching live vs captured.
export function unwrapToolOrigin(def) {
  let current = def
  for (let depth = 0; depth < 8 && current && typeof current === 'object' && current.origin && typeof current.origin === 'object'; depth += 1) {
    if (current.origin === current) break
    current = current.origin
  }
  return current
}

export function sameToolDefinition(a, b) {
  if (a === undefined || b === undefined) return false
  return a === b || unwrapToolOrigin(a) === unwrapToolOrigin(b)
}

export function resolveExecutionDefinition(tools, exec) {
  const hasCaptured = exec !== null && typeof exec === 'object' && Object.hasOwn(exec, 'definition')
  if (hasCaptured || isModernToolRegistry(tools)) {
    const captured = exec?.definition
    if (captured === undefined) return undefined
    const name = exec?.name
    if (typeof name === 'string' && name !== '') {
      const isNested = exec.parent !== undefined
      const lookup = isNested && typeof tools?.registered === 'function'
        ? () => tools.registered(name, exec.agent)
        : typeof tools?.get === 'function'
          ? () => tools.get(name, exec.agent)
          : undefined
      if (lookup !== undefined) {
        let live
        try {
          live = lookup()
        } catch {
          return undefined
        }
        if (!sameToolDefinition(live, captured)) return undefined
      }
    }
    return captured
  }
  const name = exec?.name
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') return tools.executable(name, exec.agent, exec.toolSet)
  return tools?.get?.(name, exec.agent, exec.toolSet)
}

// Check whether a named tool is currently executable for `exec.agent` across DSH 0.2.2 and 0.2.3.
// On 0.2.2, `tools.executable(name, agent, toolSet)` honors agent masking and per-step `toolSet`.
// On 0.2.3 (`executable` removed):
// - Direct calls (`exec.parent === undefined`) check the selected root via `tools.get(name, agent)`
//   AND honor `exec.toolStep.declares(live)` when a `ToolStep` snapshot is attached, so tools added
//   or replaced after step capture are not admitted in the same step.
// - Nested PTC calls (`exec.parent !== undefined`) have no public `ToolStep` API for pinned program
//   bindings yet; they fall back to the runtime-visible private `tools.registered(name, agent)` when
//   present and fail closed (`undefined`) otherwise.
// Registry or snapshot lookup errors fail closed (`undefined`).
export function lookupExecutableTool(tools, name, exec) {
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') {
    try {
      return tools.executable(name, exec?.agent, exec?.toolSet)
    } catch {
      return undefined
    }
  }
  if (exec?.parent !== undefined) {
    if (typeof tools?.registered !== 'function') return undefined
    try {
      return tools.registered(name, exec?.agent)
    } catch {
      return undefined
    }
  }
  if (typeof tools?.get !== 'function') return undefined
  let live
  try {
    live = tools.get(name, exec?.agent)
  } catch {
    return undefined
  }
  if (live === undefined) return undefined
  const step = exec?.toolStep
  if (step !== undefined) {
    if (typeof step?.declares !== 'function') return undefined
    try {
      if (!step.declares(live)) return undefined
    } catch {
      return undefined
    }
  }
  return live
}
