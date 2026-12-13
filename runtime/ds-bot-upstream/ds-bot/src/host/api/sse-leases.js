// Shared active-SSE-connection lease manager for the external API gateway.
// One manager instance is shared by every SSE transport of one API server
// (/v1/runs/:id/events, /v1/events/stream, streaming POST message endpoints,
// and the OpenAI-compatible streaming adapter), so a burst of concurrent
// streams on any one transport cannot exhaust sockets, memory, or listeners.
// The MCP endpoints intentionally take no lease: /mcp answers plain POST
// request/response cycles (Streamable HTTP without server-initiated SSE
// streams), so they never hold a connection open beyond one response.
export const DEFAULT_MAX_SSE_CONNECTIONS = 64
// Upper sanity bound for configured values: each lease is one live socket, so
// anything beyond this is a configuration mistake, not a real capacity target.
export const MAX_SSE_CONNECTIONS_LIMIT = 4096
// After a server-initiated teardown end(), a stalled socket gets this long to
// flush and close before it is destroyed. The lease MUST be evicted at the
// same instant even when the platform never emits 'close' afterwards, or a
// zombie socket would keep occupying the capped connection slot forever.
export const SSE_DESTROY_GRACE_MS = 1_500
const SSE_LIMIT_RETRY_AFTER_MS = 1_000

// An invalid configured limit must never crash the API server at startup:
// anything outside the legal integer range falls back to the default and is
// surfaced through the host's warn channel instead of throwing.
function validateLimit(value, warn) {
  if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_SSE_CONNECTIONS_LIMIT) {
    return value
  }
  if (value !== undefined && typeof warn === 'function') {
    warn(`ds-bot: ignoring invalid maxSseConnections value; using default ${DEFAULT_MAX_SSE_CONNECTIONS}`)
  }
  return DEFAULT_MAX_SSE_CONNECTIONS
}

// The lease's release follows everything that can end the connection for this
// response. The socket object is the only reliable cross-platform disconnect
// signal: on Node 22 a pipelined response never emits its own 'close' and its
// `socket` property stays null forever, while the shared connection socket —
// reachable through the REQUEST even before the response is attached — always
// closes exactly once when the connection dies. The request's own lifecycle is
// filtered by `readableEnded`: a POST request stream closes right after its
// body is consumed (healthy, connection alive), so only a premature request
// death counts as a disconnect.
export function createSseLeaseManager({ maxSseConnections = DEFAULT_MAX_SSE_CONNECTIONS, warn } = {}) {
  const limit = validateLimit(maxSseConnections, warn)
  const outstanding = new Set()

  function acquire() {
    if (outstanding.size >= limit) {
      return {
        ok: false,
        status: 429,
        code: 'api/sse-connection-limit',
        message: `Too many active SSE connections (limit ${limit}); close a stream or retry shortly`,
        details: { retryAfterMs: SSE_LIMIT_RETRY_AFTER_MS, limit, active: outstanding.size },
      }
    }
    // `self` exists from the start because bind() can release synchronously
    // (an already-dead response) before the acquire call frame has finished
    // assembling the public lease object.
    const self = { release: null, bind: null, released: () => released, onRelease: null }
    let released = false
    let detach = null
    let bound = false
    let releaseHooks = []

    const release = () => {
      if (released) return
      released = true
      detach?.()
      detach = null
      outstanding.delete(self)
      // Stream-level teardown hooks fire synchronously with the release, in
      // registration order. They are the ONE teardown signal every stream can
      // rely on: it is driven by exactly the same lifecycle events that free
      // the connection slot, so a disconnect shape that releases the lease
      // (e.g. a pipelined response on Node 22, whose response object never
      // emits close of its own) tears the stream down with it instead of
      // leaking subscriptions, token listeners, and client handles.
      const hooks = releaseHooks
      releaseHooks = []
      for (const hook of hooks) {
        try { hook() } catch { /* teardown must never break the release path */ }
      }
    }

    // Registers a teardown hook fired exactly once when the lease releases —
    // or immediately when the lease is already released. Hooks survive
    // re-binding and are never dropped by a manual release.
    const onRelease = (hook) => {
      if (typeof hook !== 'function') return
      if (released) {
        try { hook() } catch { /* same isolation as a release-time hook */ }
        return
      }
      releaseHooks.push(hook)
    }

    // Binds release to the connection's real end signals. Both 'finish' and
    // 'close' on the response are needed: Node ≥ 19 does not guarantee 'close'
    // after a clean finish on a keep-alive socket, while only 'close' fires
    // for a premature disconnect of an attached response. The first bind wins:
    // re-binding the same lease (for example when the stream opens after the
    // dispatch that the lease already covered) must not stack listeners.
    const bind = (res, req, signal) => {
      if (released || res == null || bound) return
      // A response that is already finished or destroyed — for example a
      // client that disconnected while the run was still launching — can
      // never emit the lifecycle events below, so the lease ends here. The
      // same goes for a dead connection socket, a prematurely destroyed
      // request, or an already-aborted dispatch signal.
      const socket = res.socket ?? res.connection ?? req?.socket ?? req?.connection ?? null
      const reqDiedPrematurely = req != null
        && (req.destroyed === true || req.closed === true)
        && req.readableEnded !== true
      if (res.writableEnded === true || res.destroyed === true || res.closed === true
        || socket?.destroyed === true || reqDiedPrematurely || signal?.aborted === true) {
        release()
        return
      }
      bound = true
      const listeners = []
      const listen = (emitter, event, fn) => {
        if (typeof emitter?.once !== 'function') return
        if (listeners.some(([e, ev, f]) => e === emitter && ev === event && f === fn)) return
        emitter.once(event, fn)
        listeners.push([emitter, event, fn])
      }
      listen(res, 'finish', release)
      listen(res, 'close', release)
      if (socket && socket !== res) listen(socket, 'close', release)
      // A pipelined response may never emit its own close on some Node
      // versions, but its request always does when the connection dies. The
      // readableEnded filter keeps a healthy POST — whose request stream
      // closes right after the body is consumed — from ending the lease.
      if (req && req !== res) {
        listen(req, 'close', () => {
          if (req.readableEnded !== true) release()
        })
      }
      if (typeof signal?.addEventListener === 'function' && !signal.aborted) {
        const onAbort = () => release()
        signal.addEventListener('abort', onAbort, { once: true })
        listeners.push([signal, 'abort', onAbort])
      }
      detach = () => {
        for (const [emitter, event, fn] of listeners) {
          emitter.removeListener?.(event, fn)
          emitter.removeEventListener?.(event, fn)
        }
        listeners.length = 0
      }
    }

    self.release = release
    self.bind = bind
    self.onRelease = onRelease
    outstanding.add(self)
    return { ok: true, lease: self }
  }

  // Evicts the lease of a torn-down stream whose socket is about to be (or
  // has just been) destroyed after the teardown grace window. Idempotent and
  // independent from the socket's own events: when the destroy path delivers
  // 'close' normally this is a no-op, and when it does not, the slot is still
  // freed instead of leaking behind a zombie half-open socket.
  function evict(lease) {
    lease?.release()
  }

  // Force-frees every lease still outstanding when the API server stops or
  // restarts: the listener sockets are being closed at the same time, so no
  // lease may survive into the next server generation. Production teardown
  // itself stays with the per-stream close() paths, and every lease's own
  // release stays idempotent afterwards.
  function drain() {
    for (const lease of Array.from(outstanding)) lease.release()
  }

  return {
    limit,
    activeCount: () => outstanding.size,
    acquire,
    evict,
    drain,
  }
}

// Force-destroys a response AND the underlying connection socket. Destroying
// the response alone is not enough: for a pipelined response that was never
// attached to the socket, res.destroy() does not stop Node from flushing the
// already buffered status line and frames once the preceding response on the
// same connection finishes. Because HTTP pipelining shares one connection,
// the only way to guarantee an evicted stream's bytes never reach the client
// is to destroy the socket itself — collateral damage to other pipelined
// responses on the same connection is inherent to the protocol.
export function destroyResponseAndSocket(res, req) {
  try { res.destroy?.() } catch { /* already gone */ }
  const socket = res.socket ?? res.connection ?? req?.socket ?? req?.connection ?? null
  if (socket && socket !== res) {
    try { socket.destroy?.() } catch { /* already gone */ }
  }
}

// The single teardown discipline for every SSE closing path — normal stream
// completion, replay exhaustion, subscription failure, token revocation,
// expiry, and server shutdown. end() writes the final bytes and then waits
// for finish/close; if the socket stalls (a client that never reads), the
// grace timer destroys the response and its socket and frees the lease, so a
// zombie connection can never occupy its slot forever. terminate() is the
// eviction variant: when the response is still queued behind another pipelined
// response (never attached to the socket) the grace window is pointless —
// none of its bytes can flush anyway — so the connection is destroyed at once
// instead of letting the evicted stream's buffered frames flush later.
export function createSseEnder({ res, req, lease, isCurrent, graceMs = SSE_DESTROY_GRACE_MS } = {}) {
  let fallback = null
  let watchingAttach = false
  let ended = false
  let checkingAttach = false
  const pipelinedUnattached = () => (res.socket ?? res.connection ?? null) === null
    && (req?.socket ?? req?.connection ?? null) !== null
  const isPreFlush = () => checkingAttach || pipelinedUnattached()
  const onSocketAttach = () => {
    watchingAttach = false
    // Node emits 'socket' synchronously inside ServerResponse.assignSocket()
    // right BEFORE _flush() writes queued pipelined bytes onto the socket.
    // Re-check authorization here so a token that expired (even before its
    // expiry timer callback fires) or was revoked never flushes queued bytes
    // when the preceding pipelined response finishes. `checkingAttach` stays
    // true across `isCurrent()` so a re-entrant revocation callback triggered
    // by a synchronous token-file reload destroys the socket directly instead
    // of writing a shutdown/[DONE] frame (whose res.write() would itself flush
    // queued bytes onto the newly assigned socket).
    if (typeof isCurrent === 'function') {
      checkingAttach = true
      let allowed = true
      try {
        allowed = isCurrent()
      } finally {
        checkingAttach = false
      }
      if (!allowed) {
        cancel()
        destroyResponseAndSocket(res, req)
        lease?.release()
        return
      }
    }
    if (ended) arm()
  }
  const cancel = () => {
    if (fallback !== null) {
      clearTimeout(fallback)
      fallback = null
    }
    if (watchingAttach) {
      watchingAttach = false
      res.removeListener?.('socket', onSocketAttach)
    }
  }
  const arm = () => {
    if (fallback !== null) return
    if (res.writableFinished === true || res.destroyed === true || res.closed === true) return
    fallback = setTimeout(() => {
      fallback = null
      destroyResponseAndSocket(res, req)
      // The connection slot must die with the socket even when the platform
      // never emits 'close' for a destroyed response, or zombie half-open
      // connections would bypass the cap indefinitely.
      lease?.release()
    }, graceMs)
    fallback.unref?.()
    res.once?.('finish', cancel)
    res.once?.('close', cancel)
  }
  // A response queued behind another pipelined response is attached to the
  // shared socket only once its predecessor finishes. Node performs the
  // attachment inside ServerResponse.assignSocket — which emits a 'socket'
  // event on the response on every supported Node version (verified on Node
  // 22 and 24) — and only THEN can queued bytes flush or stall. Watching
  // 'socket' lets us re-check authorization before _flush() and arm the grace
  // timer at the exact attachment instant.
  const watchAttach = () => {
    if (watchingAttach || fallback !== null) return
    if (res.writableFinished === true || res.destroyed === true || res.closed === true) return
    if ((res.socket ?? res.connection ?? null) !== null) {
      if (typeof isCurrent === 'function' && !isCurrent()) {
        cancel()
        destroyResponseAndSocket(res, req)
        lease?.release()
        return
      }
      if (ended) arm()
      return
    }
    watchingAttach = true
    res.once?.('socket', onSocketAttach)
  }
  if (pipelinedUnattached()) {
    watchAttach()
    res.once?.('finish', cancel)
    res.once?.('close', cancel)
    lease?.onRelease?.(cancel)
  }
  const end = () => {
    ended = true
    if (!res.writableEnded) {
      try { res.end() } catch { /* half-closed socket */ }
    }
    // A genuinely pipelined response (never attached to the socket) cannot
    // stall on the client yet — its bytes simply wait behind the preceding
    // response — so the grace timer starts only when the response actually
    // attaches. An attached (or socket-less synthetic) response arms at once.
    if (pipelinedUnattached()) watchAttach()
    else arm()
  }
  const terminate = () => {
    // Eviction must guarantee that no already-committed frame ever reaches
    // the evicted client. Two shapes can still flush buffered bytes after
    // end(): a response queued behind a pipelined predecessor (its bytes sit
    // in the output queue and flush the instant the predecessor finishes),
    // and an attached response that ended but has not finished flushing.
    // Both are destroyed outright — grace would only deliver the evicted
    // stream's bytes. A live attached stream still ends gracefully so its
    // final shutdown frame can flush inside the grace window.
    if (res.writableFinished === true || res.destroyed === true || res.closed === true) return
    const endedUnflushed = res.writableEnded === true && res.writableFinished !== true
    if (checkingAttach || pipelinedUnattached() || endedUnflushed) {
      cancel()
      destroyResponseAndSocket(res, req)
      lease?.release()
      return
    }
    end()
  }
  return { end, terminate, cancel, isPreFlush }
}
