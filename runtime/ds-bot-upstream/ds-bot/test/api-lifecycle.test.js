// Lifecycle regression tests for the external API gateway: disposing (or
// disabling) while a start is still in flight must never leak a listening
// server or a stale api-endpoint.json, a redundant reconcile must never
// re-bind a healthy server, and disposing mid-rebind must never start a
// second server. Uses a minimal rt stub instead of the full createRuntime
// harness so rt.load(), listen() and close() can be held open at exact
// points — the race windows are invisible to a fully-loaded harness.
//
// Fidelity note for the listen gate: a real node:http server starts binding
// synchronously inside listen(), and close() cancels that pending bind — a
// closed server NEVER binds afterwards. The gate models exactly this
// observable contract: a gated listen completes normally when released, but
// is dropped entirely once close() was called, so a closed server can never
// re-bind the way the old mock (realListen replayed after close) did.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { install } from '../src/host/api/index.js'
import { createApiRoutes } from '../src/host/api/routes.js'
import { fakeContext } from './fake-ctx.js'

const ENDPOINT_FILE = 'api-endpoint.json'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// macrotask flushes only — never a wall-clock sleep. One setImmediate turn
// drains every chained microtask; two cover a real bind completing.
async function flush(turns = 2) {
  for (let at = 0; at < turns; at++) await new Promise((resolve) => setImmediate(resolve))
}

function probePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function canBind(port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, '127.0.0.1')
  })
}

async function disposeContext(ctx) {
  const results = await ctx.dispose()
  const failures = results.filter(r => r.status === 'rejected')
  assert.deepEqual(failures, [], 'effect cleanup must not reject')
}

// Tracks every server the gateway creates and — when armed — holds listen()
// or close() open at the exact race window. Per server it records whether
// 'listening' ever fired (everListening), whether close() was invoked, and
// the live node state remains available on record.server.
function createServerControl({ holdListen = false, holdClose = false } = {}) {
  const records = []
  const pendingListens = []
  const pendingCloses = []
  const firstListen = deferred()
  const firstClose = deferred()
  // The gate models ONE held-open listen/close: once released, later calls
  // pass straight through so a regression surfaces as an assertion failure
  // instead of a gate artifact deadlocking the test.
  let listenReleased = false
  let closeReleased = false
  const factory = (handler) => {
    const server = createServer(handler)
    const record = { server, everListening: false, closeInvoked: false }
    records.push(record)
    server.on('listening', () => { record.everListening = true })
    const realListen = server.listen.bind(server)
    server.listen = (...args) => {
      firstListen.resolve()
      if (!holdListen || listenReleased) return realListen(...args)
      pendingListens.push({ record, start: () => realListen(...args) })
      return server
    }
    const realClose = server.close.bind(server)
    server.close = (callback) => {
      record.closeInvoked = true
      firstClose.resolve()
      if (!holdClose || closeReleased) return realClose(callback)
      pendingCloses.push(() => realClose(callback))
      return server
    }
    return server
  }
  return {
    records,
    createServer: factory,
    listenInvoked: firstListen.promise,
    closeInvoked: firstClose.promise,
    // A gated listen is replayed ONLY when the server was never closed: a
    // real server's close() synchronously cancels its pending bind, so the
    // listen of an already-closed server is dropped here instead of binding.
    releaseListen() {
      listenReleased = true
      for (const pending of pendingListens.splice(0)) {
        if (!pending.record.closeInvoked) pending.start()
      }
    },
    releaseClose() {
      closeReleased = true
      for (const start of pendingCloses.splice(0)) start()
    },
  }
}

// Minimal rt: the api modules only read rt.home / rt.ctx / rt.state / rt.readOnly
// at construction and rt.refresh per request; everything else is optional chaining.
function createApiHarness({ config, holdListen = false, holdClose = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-lifecycle-'))
  if (config) writeFileSync(join(home, 'api-config.json'), JSON.stringify(config))
  const ctx = fakeContext()
  const loadGate = deferred()
  const rt = {
    home,
    ctx,
    state: { bots: {}, rooms: {}, exchanges: [], exchangeTurns: {}, revision: 1 },
    readOnly: () => undefined,
    refresh: async () => {},
    load: () => loadGate.promise,
    onSaved: () => {},
  }
  const servers = createServerControl({ holdListen, holdClose })
  return {
    home,
    ctx,
    rt,
    servers,
    endpointPath: join(home, ENDPOINT_FILE),
    gates: { load: loadGate },
    deps: { createServer: servers.createServer },
    stop: async () => {
      servers.releaseListen()
      servers.releaseClose()
      await disposeContext(ctx)
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('dispose while rt.load() is pending never starts the server', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 } })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  // rt.load() is still pending, so the initial reconcile has not even been
  // queued. Disposing now must be terminal: nothing may start afterwards.
  await disposeContext(h.ctx)
  h.gates.load.resolve()
  // The post-load reconcile and every chained continuation are pure
  // microtasks — two macrotask turns drain them without any wall-clock sleep.
  await flush()

  assert.equal(h.servers.records.length, 0, 'no server may be created after dispose')
  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must never be written after dispose')
  assert.equal(h.rt.apiView().status, 'off')
})

test('dispose while listen() is in flight closes the half-bound server', async (t) => {
  const port = await probePort()
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port }, holdListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  // Wait until startServerLocked is genuinely inside listen() — the race window.
  await h.servers.listenInvoked
  assert.equal(h.servers.records.length, 1)
  const record = h.servers.records[0]

  // Dispose must cancel the suspended bind and settle WITHOUT waiting for the
  // listen to complete: the gate is still closed here, so awaiting the
  // disposal deadlocks the test unless the cancellation path is prompt.
  await disposeContext(h.ctx)
  // The in-flight server must already have been closed when dispose settles —
  // deterministic proof that no post-dispose close window exists.
  assert.equal(record.closeInvoked, true, 'dispose must close the in-flight server before settling')
  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must not exist after dispose')

  // Only now is the suspended listen released. A closed server never binds in
  // a real node:http server, and the harness drops the replayed listen the
  // same way — unless production regressed and never closed it, in which case
  // the replay binds and everListening flips true.
  h.servers.releaseListen()
  await flush()

  assert.equal(record.everListening, false, 'the abandoned server must never bind after dispose')
  assert.equal(record.server.listening, false)
  assert.equal(await canBind(port), true, 'the port must be free immediately after dispose settles')
})

test('disable while startServer is in flight leaves nothing listening', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 }, holdListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  await h.servers.listenInvoked

  // Toggle the API off while the enable-start is still inside listen(). The
  // awaiting caller must only observe completion once nothing is listening.
  const disabling = h.rt.apiEndpoint('api-set', { enabled: false })
  h.servers.releaseListen()
  const view = await disabling
  await flush()

  assert.equal(view.enabled, false)
  assert.equal(view.status, 'off', `expected off, got ${view.status} (${view.error ?? 'no error'})`)
  assert.equal(existsSync(h.endpointPath), false, 'disabling must remove api-endpoint.json')
  assert.equal(h.servers.records.length, 1, 'disabling must not create another server')
  assert.equal(h.servers.records[0].server.listening, false, 'the abandoned server must be closed')
})

test('enable → dispose → re-check: endpoint file and port are clean in the normal path', async (t) => {
  const h = createApiHarness({ config: { enabled: false, host: '127.0.0.1', port: 0 } })
  t.after(h.stop)

  install(h.rt, h.deps)
  h.gates.load.resolve()
  // Port 0 keeps parallel test runs collision-free; boundPort reports the pick.
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  assert.equal(view.status, 'running')
  assert.ok(view.boundPort > 0, `expected a real bound port, got ${view.boundPort}`)
  assert.equal(existsSync(h.endpointPath), true)
  const record = h.servers.records[0]

  await disposeContext(h.ctx)
  assert.equal(existsSync(h.endpointPath), false)
  assert.equal(record.closeInvoked, true)
  assert.equal(record.server.listening, false, 'the server must be closed when dispose settles')
})

test('dispose while stopServerLocked() is in flight never starts a second server', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 }, holdClose: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  const running = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  assert.equal(running.status, 'running')
  assert.equal(h.servers.records.length, 1)

  // Rebinding to a new port closes the running server first; the close gate
  // holds stopServerLocked open at exactly the point where disposal used to be
  // overwritten by the pending start.
  const targetPort = await probePort()
  const rebinding = h.rt.apiEndpoint('api-set', { port: targetPort })
  await h.servers.closeInvoked

  // Dispose lands in the stop→start gap: no start step is in flight, so the
  // cancel handle is a no-op and only the post-stop re-check can prevent the
  // rebind. When the close is released, the reconcile must observe `disposed`
  // and return instead of binding the target port.
  const disposing = disposeContext(h.ctx)
  h.servers.releaseClose()
  await disposing
  await rebinding
  await flush()

  assert.equal(h.servers.records.length, 1, 'no second server may be created once disposal intervened')
  assert.equal(h.servers.records[0].server.listening, false, 'the original server stays closed')
  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must not be rewritten after dispose')
})

test('back-to-back startup reconciles and an unrelated config change bind exactly once', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 }, holdListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  // Mirror the real startup sequence: a store sync fires reconcile #1, then
  // the load continuation queues reconcile #2 behind it — while #1 is still
  // suspended inside listen(). A generation fence would invalidate #1's bind
  // and force a second server onto a fresh port; the desired-state fence must
  // adopt #1's and let #2 recognize it as its own.
  h.rt.onApiStoreSync()
  h.gates.load.resolve()
  await h.servers.listenInvoked

  // An unrelated (non-bind) config change mid-listen must not cause a rebind
  // either: openaiCompat never enters the bind parameters.
  const updating = h.rt.apiEndpoint('api-set', { openaiCompat: true })
  h.servers.releaseListen()
  const view = await updating
  await flush()

  assert.equal(h.servers.records.length, 1, 'redundant reconciles must adopt, not re-bind')
  const record = h.servers.records[0]
  assert.equal(record.everListening, true)
  assert.equal(record.closeInvoked, false, 'the adopted server must never have been closed')
  assert.equal(view.status, 'running')
  assert.equal(view.openaiCompat, true)
  assert.ok(view.boundPort > 0)
  assert.ok(view.openaiUrl?.endsWith('/compat/openai/v1'), `unexpected openaiUrl: ${view.openaiUrl}`)
  assert.equal(existsSync(h.endpointPath), true, 'the adopted server writes api-endpoint.json')
})

async function waitUntil(predicate, { timeoutMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return true
}

test('startup sweeps pre-existing orphaned api-uploads without touching symlinks or subdirectories', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 } })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  const uploadsDir = join(h.home, 'api-uploads')
  mkdirSync(uploadsDir, { recursive: true })
  const orphanA = join(uploadsDir, 'upl_prior_run_a')
  const orphanB = join(uploadsDir, 'upl_prior_run_b')
  writeFileSync(orphanA, Buffer.from('stale upload A'))
  writeFileSync(orphanB, Buffer.from('stale upload B'))

  const nestedDir = join(uploadsDir, 'nested')
  mkdirSync(nestedDir, { recursive: true })
  const nestedFile = join(nestedDir, 'keep.bin')
  writeFileSync(nestedFile, Buffer.from('keep subdirectory intact'))

  const externalTarget = join(h.home, 'external-sentinel.txt')
  writeFileSync(externalTarget, 'do-not-delete')
  const linkPath = join(uploadsDir, 'upl_symlink')
  let createdSymlink = false
  try {
    symlinkSync(externalTarget, linkPath)
    createdSymlink = true
  } catch {
    // Platforms without symlink privileges still exercise file & subdirectory safety.
  }

  install(h.rt, h.deps)
  await flush(4)
  assert.equal(existsSync(orphanA), true, 'startup sweep must wait for rt.load() before touching disk')
  assert.equal(existsSync(orphanB), true)

  h.gates.load.resolve()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  assert.equal(view.status, 'running')

  const swept = await waitUntil(() => !existsSync(orphanA) && !existsSync(orphanB))
  assert.equal(swept, true, 'pre-existing orphaned upload files must be removed after startup')
  assert.equal(existsSync(nestedFile), true, 'subdirectories inside api-uploads must not be removed')
  assert.equal(readFileSync(externalTarget, 'utf8'), 'do-not-delete', 'symlink target outside api-uploads must stay intact')
  if (createdSymlink) {
    assert.equal(existsSync(linkPath), true, 'symlinks inside api-uploads must not be followed or unlinked')
  }
})

test('concurrent fresh uploads during startup sweep are preserved and readable', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-sweep-race-'))
  const uploadsDir = join(home, 'api-uploads')
  mkdirSync(uploadsDir, { recursive: true })
  const orphanNames = []
  for (let i = 0; i < 40; i += 1) {
    const name = `upl_orphan_${String(i).padStart(2, '0')}`
    orphanNames.push(name)
    writeFileSync(join(uploadsDir, name), Buffer.alloc(1024, i))
  }

  const loadedPayloads = []
  const bot = { id: 'b1', name: 'Chief', private: false }
  const rt = {
    home,
    ctx: {},
    state: { bots: { b1: bot }, rooms: {}, exchanges: [], exchangeTurns: {}, revision: 1 },
    readOnly: () => undefined,
    botOf: (id) => (id === 'b1' ? bot : undefined),
    chatOf: () => undefined,
    isMain: () => true,
  }
  const runs = {
    startBotRun: async ({ attachments }) => {
      for (const att of attachments) {
        loadedPayloads.push({ id: att.id, bytes: await att.load() })
      }
      return { run: { runId: 'run_1', target: { kind: 'bot', id: 'b1', name: 'Chief' }, status: 'running' }, replayed: false }
    },
  }
  const principal = {
    keyId: 'tok_race',
    hasScope: () => true,
    assertBotAccess: () => ({ ok: true }),
    canAccessBot: () => true,
  }

  // Starts the async startup sweep immediately in the background.
  const routes = createApiRoutes(rt, { auth: {}, runs, sseClients: new Set() })
  t.after(async () => {
    await routes.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const stageNow = async (payload, name) => {
    const req = Readable.from([payload])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/octet-stream', 'x-filename': name }
    let status = 0
    let body = ''
    const res = {
      writeHead(code) { status = code },
      end(chunk) { if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk) },
    }
    await routes.handleV1(req, res, new URL('http://127.0.0.1/v1/uploads'), principal, {})
    assert.equal(status, 201, `expected 201 for ${name}, got ${status}: ${body}`)
    return JSON.parse(body)
  }

  // Stage 3 fresh uploads in the exact same tick while the startup sweep is in flight.
  const freshInputs = [
    { name: 'fresh-0.bin', payload: Buffer.from('fresh upload payload zero') },
    { name: 'fresh-1.bin', payload: Buffer.from('fresh upload payload one') },
    { name: 'fresh-2.bin', payload: Buffer.from('fresh upload payload two') },
  ]
  const staged = await Promise.all(freshInputs.map(({ name, payload }) => stageNow(payload, name)))
  await flush(4)

  const remaining = new Set(readdirSync(uploadsDir))
  for (const orphan of orphanNames) {
    assert.equal(remaining.has(orphan), false, `orphan ${orphan} must be swept`)
  }
  assert.equal(remaining.size, freshInputs.length, 'only the newly staged uploads should remain')
  for (let i = 0; i < staged.length; i += 1) {
    const filePath = join(uploadsDir, staged[i].uploadId)
    assert.equal(existsSync(filePath), true, `fresh upload ${staged[i].uploadId} must survive startup sweep`)
    assert.deepEqual(readFileSync(filePath), freshInputs[i].payload)
  }

  // Verify every concurrently staged upload is still consumable through sendToBot().
  await routes.service.sendToBot(principal, 'b1', {
    text: 'consume staged uploads',
    attachments: staged.map(({ uploadId }) => ({ uploadId })),
  })
  assert.equal(loadedPayloads.length, freshInputs.length)
  for (let i = 0; i < freshInputs.length; i += 1) {
    assert.equal(loadedPayloads[i].id, staged[i].uploadId)
    assert.deepEqual(loadedPayloads[i].bytes, freshInputs[i].payload)
  }

  await routes.dispose()
  assert.deepEqual(readdirSync(uploadsDir), [], 'dispose must clean up all live staged uploads')
})

test('missing api-uploads directory on startup causes zero errors and allows subsequent uploads', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 } })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  const uploadsDir = join(h.home, 'api-uploads')
  assert.equal(existsSync(uploadsDir), false)

  install(h.rt, h.deps)
  h.gates.load.resolve()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  await flush(4)

  assert.equal(view.status, 'running')
  assert.equal(view.error, undefined)
  assert.equal(existsSync(uploadsDir), false, 'startup sweep must not create api-uploads when absent')

  const { token } = await h.rt.apiEndpoint('api-token-create', { name: 'upload-test', scopes: ['message'] })
  const res = await fetch(`${view.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-filename': 'hello.txt',
    },
    body: Buffer.from('hello after clean start'),
  })
  assert.equal(res.status, 201)
  const uploaded = await res.json()
  assert.equal(existsSync(join(uploadsDir, uploaded.uploadId)), true)

  await disposeContext(h.ctx)
  assert.equal(existsSync(join(uploadsDir, uploaded.uploadId)), false)
})

test('read-only host skips startup api-uploads sweep until it takes over write ownership', async (t) => {
  const h = createApiHarness({ config: { enabled: false, host: '127.0.0.1', port: 0 } })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  let readOnlyReason = 'open in another dsh'
  const adoptedListeners = new Set()
  h.rt.readOnly = () => readOnlyReason
  h.rt.onAdopted = (fn) => {
    adoptedListeners.add(fn)
    return () => adoptedListeners.delete(fn)
  }

  const uploadsDir = join(h.home, 'api-uploads')
  mkdirSync(uploadsDir, { recursive: true })
  const liveWriterUpload = join(uploadsDir, 'upl_live_writer')
  writeFileSync(liveWriterUpload, Buffer.from('writer owns this'))

  install(h.rt, h.deps)
  h.gates.load.resolve()
  await flush(6)
  assert.equal(existsSync(liveWriterUpload), true, 'read-only host must never delete another writer upload')

  // Simulate lock takeover after the prior writer exited.
  readOnlyReason = undefined
  for (const fn of adoptedListeners) fn()

  const swept = await waitUntil(() => !existsSync(liveWriterUpload))
  assert.equal(swept, true, 'taking over write ownership must sweep orphaned uploads')
})
