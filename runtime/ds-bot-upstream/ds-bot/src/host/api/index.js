// External Unified API Gateway (v0.4.0):
//   - Self-hosted node:http server in the lock-holding host process (default OFF, 127.0.0.1:17830)
//   - Writes <home>/api-endpoint.json (0600, no secrets) for local CLI/MCP auto-discovery
//   - Unified Bearer Token auth, scopes, target whitelist, private-Bot isolation, audit log
//   - Serves /v1/* REST + SSE, /mcp Streamable HTTP, and opt-in /compat/openai/v1/*
//   - Read-only hosts never listen; taking over state.lock automatically reconciles and starts it.
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { ALL_SCOPES, createApiAuth, isLoopbackHost } from './auth.js'
import { createMcpHandler } from './mcp.js'
import { createOpenAiHandler } from './openai.js'
import { createApiRoutes, httpError, sendError } from './routes.js'
import { createRunCoordinator } from './runs.js'
import { createSseLeaseManager } from './sse-leases.js'

const ENDPOINT_FILE = 'api-endpoint.json'

function writeEndpointAtomic(path, data) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(temp, 0o600) } catch { /* windows */ }
  renameSync(temp, path)
}

export function install(rt, deps = {}) {
  const { ctx } = rt
  const endpointPath = join(rt.home, ENDPOINT_FILE)
  const instanceId = randomBytes(6).toString('hex')
  const sseClients = new Set()
  const createHttpServer = deps.createServer ?? createServer

  const auth = createApiAuth(rt)
  const runs = createRunCoordinator(rt, auth)
  // One lease manager per gateway instance, shared by every SSE transport so
  // the cap counts ALL active SSE connections of this server together. An
  // invalid configured cap never blocks startup: it falls back to the default
  // with a warning instead.
  const sseLeases = createSseLeaseManager({ maxSseConnections: deps.maxSseConnections, warn: rt.warn })
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  const mcp = createMcpHandler({ auth, service: routes.service })
  const openai = createOpenAiHandler({ auth, service: routes.service, runs, sseClients, sseLeases, onStateChange: rt.onSaved })

  let server = null
  let boundHost = null
  let boundPort = null
  let lastError = null
  let startedAt = null
  // Lifecycle state machine: every start/stop/dispose transition is serialized
  // through `lifecycle` so a stop can never run concurrently with an in-flight
  // start. Supersession is fenced by DESIRED STATE, not by a generation counter:
  // a start re-reads the live config before binding and again before adopting,
  // so a redundant reconcile recognizes the adopted server as its own and leaves
  // it untouched instead of tearing down and re-binding the same port.
  // `disposed` is terminal — once set, no transition ever starts the server
  // again.
  let lifecycle = Promise.resolve()
  let disposed = false
  // The currently binding server and its cancel handle, if any. Cancelling
  // abandons the listen continuation immediately AND closes the socket so the
  // port is released even when listen never settles.
  let inFlightStart = null

  function removeOwnEndpointFile() {
    try {
      const current = JSON.parse(readFileSync(endpointPath, 'utf8'))
      if (current?.pid === process.pid && current?.instanceId === instanceId) {
        unlinkSync(endpointPath)
      }
    } catch { /* absent or unreadable */ }
  }

  function writeOwnEndpointFile(host, port) {
    const displayHost = host.includes(':') ? `[${host}]` : host
    const baseUrl = `http://${displayHost}:${port}`
    writeEndpointAtomic(endpointPath, {
      version: 1,
      pid: process.pid,
      instanceId,
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      startedAt,
    })
  }

  async function onRequest(req, res) {
    const started = Date.now()
    const audit = {
      method: req.method,
      path: '',
      tokenId: null,
      tokenName: null,
      status: 0,
    }
    const finishAudit = () => {
      audit.status = res.statusCode || 500
      audit.durationMs = Date.now() - started
      auth.recordAudit(audit)
    }
    res.once('finish', finishAudit)

    try {
      let url
      try {
        url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      } catch {
        throw httpError(400, 'api/invalid-request-url', 'Malformed request URL or Host header')
      }
      audit.path = url.pathname
      await rt.refresh()
      const check = await auth.authenticate(req)
      if (!check.ok) {
        sendError(res, httpError(check.status, check.code, check.message, check.details))
        return
      }
      const principal = check.token
      audit.tokenId = principal.keyId
      audit.tokenName = principal.name

      const rate = auth.checkRateLimit(principal)
      if (!rate.ok) {
        sendError(res, httpError(rate.status, rate.code, rate.message, rate.details))
        return
      }

      if (await routes.handleV1(req, res, url, principal, audit)) return
      if (await mcp.handleMcp(req, res, url, principal, audit)) return
      if (await openai.handleOpenAi(req, res, url, principal, audit)) return

      sendError(res, httpError(404, 'api/not-found', `Unknown API route: ${req.method} ${url.pathname}`))
    } catch (error) {
      if (!res.headersSent) {
        sendError(res, error)
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }

  function closeQuietly(target) {
    return new Promise((resolve) => {
      try {
        target.closeAllConnections?.()
        target.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  // INTERNAL — only runs inside a serialized lifecycle step, never directly.
  async function stopServerLocked() {
    runs.detachListeners()
    for (const client of Array.from(sseClients)) client.close()
    sseClients.clear()
    // The sockets behind the just-closed streams are torn down by the server
    // close below; their connection leases must not survive into the next
    // server generation even when a stalled socket never reports its close.
    sseLeases.drain()
    const running = server
    server = null
    boundHost = null
    boundPort = null
    startedAt = null
    removeOwnEndpointFile()
    if (running === null) return
    await closeQuietly(running)
  }

  // INTERNAL — only runs inside a serialized lifecycle step. Binds, then fences
  // the adoption against the DESIRED state read live after the bind: the server
  // is adopted when the current config still wants exactly this bind. Any drift
  // while listen was in flight — disposal, cancellation, read-only takeover, or
  // a host/port change (including a disable) — abandons the temporary server
  // instead, so it never serves a state the user already left behind and never
  // writes api-endpoint.json for it.
  async function startServerLocked(host, port) {
    const nextServer = createHttpServer((req, res) => {
      void onRequest(req, res)
    })
    let cancelResolve
    const cancelPromise = new Promise((resolve) => { cancelResolve = resolve })
    const token = {
      cancelled: false,
      cancel() {
        token.cancelled = true
        cancelResolve()
      },
    }
    inFlightStart = token
    try {
      // Settles on either outcome instead of rejecting so the cancellation
      // race below can never leave an unhandled rejection behind.
      const listenOutcome = new Promise((resolve) => {
        const onError = (error) => {
          nextServer.removeListener('listening', onListening)
          resolve({ status: 'error', error })
        }
        const onListening = () => {
          nextServer.removeListener('error', onError)
          resolve({ status: 'listening' })
        }
        nextServer.once('error', onError)
        nextServer.once('listening', onListening)
        nextServer.listen(port, host)
      })
      const outcome = await Promise.race([
        listenOutcome,
        cancelPromise.then(() => ({ status: 'cancelled' })),
      ])
      const addr = outcome.status === 'listening' ? nextServer.address() : null
      const actualPort = typeof addr === 'object' && addr !== null ? addr.port : null
      const latest = auth.reloadConfig()
      const gone = disposed || token.cancelled || rt.readOnly?.() !== undefined
      if (gone || !latest.enabled) {
        await closeQuietly(nextServer)
        return
      }
      if (outcome.status !== 'listening') {
        // A bind failure is worth reporting only when the desired state is
        // still exactly this bind; a superseding transition owns its own error.
        if (outcome.status === 'error' && latest.host === host && latest.port === port) throw outcome.error
        await closeQuietly(nextServer)
        return
      }
      if (latest.host !== host || (latest.port !== 0 && latest.port !== actualPort)) {
        await closeQuietly(nextServer)
        return
      }
      server = nextServer
      boundHost = host
      boundPort = actualPort
      lastError = null
      startedAt = new Date().toISOString()
      runs.attachListeners()
      writeOwnEndpointFile(host, actualPort)
    } finally {
      if (inFlightStart === token) inFlightStart = null
    }
  }

  // Serializes one lifecycle transition behind every already-queued one. The
  // returned promise settles only after this transition (and everything before
  // it) has finished.
  function enqueue(step) {
    lifecycle = lifecycle.then(step).catch(() => {})
    return lifecycle
  }

  function reconcile() {
    if (disposed) return lifecycle
    return enqueue(async () => {
      if (disposed) return
      const cfg = auth.reloadConfig()
      const readOnly = rt.readOnly?.() !== undefined
      if (!cfg.enabled || readOnly) {
        await stopServerLocked()
        if (!cfg.enabled) lastError = null
        return
      }
      const sameBind = server !== null && boundHost === cfg.host && (cfg.port === 0 || boundPort === cfg.port)
      if (sameBind) return
      await stopServerLocked()
      // The stop awaited, so disposal, a read-only takeover, or another queued
      // reconcile's config write may have landed meanwhile. Re-read everything
      // instead of binding a stale — or already terminal — target.
      if (disposed || rt.readOnly?.() !== undefined) return
      const latest = auth.reloadConfig()
      if (!latest.enabled) return
      try {
        await startServerLocked(latest.host, latest.port)
      } catch (error) {
        lastError = error?.code === 'EADDRINUSE'
          ? `Port ${latest.port} on ${latest.host} is already in use`
          : (error?.message ?? String(error))
        rt.warn?.('ds-bot: external API server could not bind %s:%s: %s', latest.host, latest.port, lastError)
      }
    })
  }

  // Terminal transition: marks the instance dead, abandons any in-flight bind
  // (cancelling settles the listen race at once even when listen itself hangs),
  // then queues the teardown behind everything already in flight. Because the
  // start step awaits the abandoned server's close — and close() cancels even a
  // suspended bind in a real node:http server — the returned promise settles
  // only after the port is released and api-endpoint.json is gone. No
  // continuation can restart the server afterwards: every post-await fence
  // re-checks `disposed` before anything starts again.
  function disposeInstance() {
    if (disposed) return lifecycle
    disposed = true
    inFlightStart?.cancel()
    return enqueue(async () => {
      await stopServerLocked()
    })
  }

  function apiView() {
    const cfg = auth.getConfig()
    const readOnly = rt.readOnly?.()
    const running = server !== null && boundPort !== null
    const displayHost = (boundHost ?? cfg.host).includes(':') ? `[${boundHost ?? cfg.host}]` : (boundHost ?? cfg.host)
    const activePort = running ? boundPort : cfg.port
    const baseUrl = running ? `http://${displayHost}:${activePort}` : null
    return {
      enabled: cfg.enabled,
      host: cfg.host,
      port: cfg.port,
      boundPort: running ? boundPort : null,
      openaiCompat: cfg.openaiCompat,
      lanExposed: !isLoopbackHost(cfg.host),
      status: readOnly !== undefined ? 'readonly' : running ? 'running' : cfg.enabled && lastError ? 'error' : 'off',
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(lastError ? { error: lastError } : {}),
      baseUrl,
      mcpUrl: baseUrl ? `${baseUrl}/mcp` : null,
      openaiUrl: baseUrl && cfg.openaiCompat ? `${baseUrl}/compat/openai/v1` : null,
      endpointPath,
      scopes: ALL_SCOPES,
      tokens: auth.listTokens(),
    }
  }

  async function apiEndpoint(endpoint, body = {}) {
    switch (endpoint) {
      case 'api-set': {
        auth.updateConfig(body)
        await reconcile()
        return apiView()
      }
      case 'api-token-create': {
        const created = auth.createToken(body)
        return { ...created, view: apiView() }
      }
      case 'api-token-update': {
        const meta = auth.updateToken(body.keyId, body)
        return { meta, view: apiView() }
      }
      case 'api-token-revoke': {
        auth.revokeToken(body.keyId)
        return { view: apiView() }
      }
      case 'api-audit': {
        return auth.readAudit({ limit: body.limit, offset: body.offset })
      }
      case 'api-audit-clear': {
        await auth.clearAudit()
        return { entries: [], total: 0 }
      }
      default:
        throw Object.assign(new Error(`Unknown API management endpoint: ${endpoint}`), { code: 'bot/not-found' })
    }
  }

  // Reconcile on startup and whenever state.lock ownership changes (read-only takeover).
  rt.onApiStoreSync = () => { void reconcile() }
  rt.apiView = apiView
  rt.apiViaView = () => runs.apiViaView()
  rt.apiEndpoint = apiEndpoint
  rt.apiReconcile = reconcile

  const onProcessExit = () => removeOwnEndpointFile()
  process.once('exit', onProcessExit)

  ctx.effect(() => {
    void rt.load().then(() => reconcile(), () => {})
    return async () => {
      process.removeListener('exit', onProcessExit)
      runs.dispose()
      // Stop accepting/serving first so closing SSE streams emit their final
      // audit entries, then drain upload temp-file cleanup and pending
      // audit/usage writes before the host tears down. disposeInstance drains
      // the serialized lifecycle queue, so an in-flight start/listen always
      // settles before the teardown completes.
      await disposeInstance()
      await routes.dispose()
      await auth.dispose()
    }
  }, 'ds-bot: external API gateway')
}
