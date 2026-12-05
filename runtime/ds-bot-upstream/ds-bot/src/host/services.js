// Reading an injected service directly throws once the host that provided it is
// disposed; get() returns undefined instead. Work the host started (a model listing, a
// greeting waiting for its model) can still be running at that point, so it reads the
// service through here and stops quietly when the host is gone.
export function serviceOf(ctx, name) {
  try {
    const found = ctx.get?.(name)
    if (found !== undefined) return found
  } catch { /* a disposed context may refuse the lookup itself */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

const CORDIS_ROOT = Symbol.for('cordis.root')
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

// In Cordis 4.2 (DSH 0.2.3+), the application root is exposed via the public symbol
// `Context.root` (`Symbol.for('cordis.root')`), while reading the legacy string property
// `ctx.root` throws `cannot get property "root" without inject` synchronously.
// Check the symbol key first (never hits the string-property inject guard), then fall
// back to guarded `ctx.root` for Cordis <= 4.1 hosts and synthetic test doubles.
export function rootOf(ctx) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    const symRoot = ctx[CORDIS_ROOT]
    if (symRoot !== null && typeof symRoot === 'object') return symRoot
  } catch { /* fall through to legacy string lookup */ }
  try {
    const root = ctx.root
    return root !== null && typeof root === 'object' ? root : undefined
  } catch {
    return undefined
  }
}

// Cordis returns a fresh traceable Proxy on every read of a tracked Service,
// so keying a WeakMap by the raw proxy misses on the next read or plugin reload.
// Unwrapping via `Symbol.for('cordis.original')` yields the stable underlying
// service object without adding a runtime dependency on `@deepseek-ai/cordis`.
export function unwrapService(service) {
  if (service === null || typeof service !== 'object') return service
  try {
    return service[CORDIS_ORIGINAL] ?? service
  } catch {
    return service
  }
}
