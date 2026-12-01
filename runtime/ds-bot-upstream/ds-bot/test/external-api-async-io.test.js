import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { createApiRoutes, UPLOAD_BODY_LIMIT } from '../src/host/api/routes.js'

function authHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-async-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const auth = createApiAuth({ home, botOf: () => undefined, roomOf: () => undefined })
  return { home, auth }
}

function auditLines(home) {
  try {
    return readFileSync(join(home, 'api-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch {
    return []
  }
}

test('audit records are serialized in order across concurrent flushes', async t => {
  const { home, auth } = authHarness(t)
  const total = 40
  await Promise.all(Array.from({ length: total }, (_, i) => auth.recordAudit({
    method: 'GET', path: `/v1/order/${i}`, status: 200, tokenId: 'tok', durationMs: i,
  })))
  await auth.flushAudit()
  const lines = auditLines(home)
  assert.equal(lines.length, total)
  for (let i = 0; i < total; i += 1) {
    assert.equal(lines[i].path, `/v1/order/${i}`, 'audit lines keep strict recording order')
  }
  await auth.dispose()
})

test('readAudit never observes a partially written batch and paginates newest first', async t => {
  const { home, auth } = authHarness(t)
  for (let i = 0; i < 7; i += 1) {
    auth.recordAudit({ method: 'POST', path: `/v1/item/${i}`, status: 201, tokenId: 'tok' })
  }
  // readAudit is queued behind the pending writes, so it must see all 7 lines.
  const view = await auth.readAudit({ limit: 3 })
  assert.equal(view.total, 7)
  assert.equal(view.entries.length, 3)
  assert.equal(view.entries[0].path, '/v1/item/6', 'newest first')
  assert.equal(view.entries[2].path, '/v1/item/4')
  const older = await auth.readAudit({ limit: 3, offset: 3 })
  assert.equal(older.entries[0].path, '/v1/item/3')
  assert.equal(older.entries.length, 3)
  const rest = await auth.readAudit({ limit: 3, offset: 6 })
  assert.equal(rest.entries.length, 1)
  assert.equal(rest.entries[0].path, '/v1/item/0')
  assert.equal(auditLines(home).length, 7)
  await auth.dispose()
})

test('clearAudit drops queued lines and deletes the file', async t => {
  const { home, auth } = authHarness(t)
  auth.recordAudit({ method: 'GET', path: '/v1/before', status: 200 })
  await auth.flushAudit()
  assert.equal(auditLines(home).length, 1)
  auth.recordAudit({ method: 'GET', path: '/v1/queued', status: 200 })
  assert.equal(await auth.clearAudit(), true)
  assert.equal(auditLines(home).length, 0)
  const view = await auth.readAudit()
  assert.equal(view.total, 0)
  assert.deepEqual(view.entries, [])
  // The writer keeps working after a clear.
  auth.recordAudit({ method: 'GET', path: '/v1/after', status: 200 })
  await auth.flushAudit()
  assert.equal(auditLines(home).length, 1)
  assert.equal(auditLines(home)[0].path, '/v1/after')
  await auth.dispose()
})

test('the audit writer recovers after the audit file is removed externally', async t => {
  const { home, auth } = authHarness(t)
  auth.recordAudit({ method: 'GET', path: '/v1/one', status: 200 })
  await auth.flushAudit()
  rmSync(join(home, 'api-audit.jsonl'), { force: true })
  auth.recordAudit({ method: 'GET', path: '/v1/two', status: 200 })
  await auth.flushAudit()
  const lines = auditLines(home)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].path, '/v1/two')
  await auth.dispose()
})

function uploadHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-async-up-'))
  const routes = createApiRoutes({ home, ctx: {}, state: {} }, { auth: {}, runs: {}, sseClients: new Set() })
  t.after(() => { routes.dispose(); rmSync(home, { recursive: true, force: true }) })
  const upload = (keyId, bytes, { headers = {} } = {}) => {
    const req = Readable.from([bytes])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/octet-stream', ...headers }
    let body = ''
    const res = {
      writeHead(status) { this.status = status },
      write(value) { body += value },
      end(value) { if (typeof value === 'string') body += value },
    }
    const done = routes.handleV1(req, res, new URL('http://localhost/v1/uploads'), { keyId, hasScope: () => true }, {})
      .then(() => ({ status: res.status, body: body ? JSON.parse(body) : null }))
    return done
  }
  return { home, routes, upload }
}

test('concurrent uploads stay consistent and count against the byte budget', async t => {
  const { upload } = uploadHarness(t)
  // 5 MiB of slow-streamed chunks in flight at once for the same token.
  const chunk = Buffer.alloc(1024 * 1024, 7)
  const many = Array.from({ length: 5 }, () => upload('same', chunk))
  const results = await Promise.all(many)
  assert.ok(results.every(result => result.status === 201), JSON.stringify(results.map(r => r.status)))
  const ids = new Set(results.map(result => result.body.uploadId))
  assert.equal(ids.size, 5, 'every concurrent upload gets its own staging file')
  // 4 × 32 MiB fill the 128 MiB budget exactly; the next upload must be rejected.
  const big = Buffer.alloc(UPLOAD_BODY_LIMIT)
  for (let i = 0; i < 4; i += 1) assert.equal((await upload('budget', big)).status, 201)
  await assert.rejects(() => upload('budget', big), error => error.status === 413)
})

test('a failed async upload write leaves no staged file behind and the error propagates', async t => {
  const { home, upload } = uploadHarness(t)
  // Replace the uploads directory with a regular file so the async staging write
  // cannot create its target: the failure must surface to the caller, not hang
  // or swallow, and must not leave partial staging state behind.
  rmSync(join(home, 'api-uploads'), { recursive: true, force: true })
  writeFileSync(join(home, 'api-uploads'), 'blocked')
  let failure
  try {
    await upload('victim', Buffer.from('payload'))
  } catch (error) {
    failure = error
  }
  assert.ok(['ENOTDIR', 'EEXIST'].includes(failure?.code), `the write failure propagates to the caller, got ${failure?.code}`)
  // The blockade leaves nothing staged behind, and uploads recover once the disk does.
  rmSync(join(home, 'api-uploads'), { force: true })
  assert.equal((await upload('victim', Buffer.from('payload'))).status, 201, 'uploads recover once the disk does')
  assert.equal(readdirSync(join(home, 'api-uploads')).length, 1)
})

test('upload mime sniffing and byte integrity survive the async write path', async t => {
  const { home, upload } = uploadHarness(t)
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(2048, 3),
  ])
  const result = await upload('img', png)
  assert.equal(result.status, 201)
  assert.equal(result.body.mime, 'image/png')
  assert.equal(result.body.size, png.length)
  const onDisk = readFileSync(join(home, 'api-uploads', result.body.uploadId))
  assert.deepEqual(onDisk, png, 'staged bytes are bit-identical')
})

test('resolving an attachment whose staged file vanished reports invalid-attachment', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-async-resolve-'))
  const rt = { home, ctx: {}, state: {}, botOf: id => ({ id, name: id }) }
  const runs = { startBotRun: async () => ({ run: { runId: 'r' }, replayed: false }) }
  const routes = createApiRoutes(rt, { auth: {}, runs, sseClients: new Set() })
  t.after(() => { routes.dispose(); rmSync(home, { recursive: true, force: true }) })
  const req = Readable.from([Buffer.from('vanishing')])
  req.method = 'POST'
  req.headers = { 'content-type': 'application/octet-stream' }
  let body = ''
  const res = {
    writeHead(status) { this.status = status },
    write(value) { body += value },
    end(value) { if (typeof value === 'string') body += value },
  }
  await routes.handleV1(req, res, new URL('http://localhost/v1/uploads'), { keyId: 'k', hasScope: () => true }, {})
  const { uploadId } = JSON.parse(body)
  assert.equal(res.status, 201)
  // Remove the staged file externally, then try to attach it to a message.
  rmSync(join(home, 'api-uploads', uploadId), { force: true })
  const principal = {
    keyId: 'k',
    hasScope: () => true,
    canAccessBot: () => true,
    assertBotAccess: id => ({ ok: true, bot: { id } }),
  }
  let failure
  try {
    await routes.service.sendToBot(principal, 'b1', { text: 'hi', attachments: [{ uploadId }] })
  } catch (error) {
    failure = error
  }
  assert.equal(failure?.code, 'api/invalid-attachment')
  assert.equal(failure?.status, 400)
})

function tokenHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-tokenrace-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const auth = createApiAuth({ home, botOf: () => undefined, roomOf: () => undefined })
  const created = auth.createToken({ name: 'Race', scopes: ['read', 'message'], targetScope: 'all_public' })
  const req = () => ({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` }, url: '/v1/health',
    socket: { remoteAddress: 'race-address' },
  })
  return { home, auth, created, req }
}

test('concurrent revokeToken + lastUsedAt persistence never resurrects a revoked token on disk', async t => {
  const { home, auth, created, req } = tokenHarness(t)
  // Authenticate once: this records in-memory usage and queues a fire-and-forget
  // async usage write. Revoking synchronously during (or around) that write used
  // to race the async token-file rewrite; the single-sync-writer + usage-sidecar
  // design makes resurrection impossible by construction.
  assert.equal((await auth.authenticate(req())).ok, true)
  auth.revokeToken(created.meta.keyId)
  await auth.flushUsage()
  await auth.flushUsage()
  const disk = JSON.parse(readFileSync(join(home, 'api-tokens.json'), 'utf8'))
  const entry = disk.find(item => item.keyId === created.meta.keyId)
  assert.ok(entry, 'token entry still exists')
  assert.equal(entry.revoked, true, 'revocation is never clobbered by a usage write')
  assert.ok(Number.isFinite(entry.revokedAt))
  // Usage lives in its own sidecar file, never in a second writer of api-tokens.json.
  assert.equal((await auth.authenticate(req())).status, 401, 'revoked token stays unusable')
  await auth.dispose()
})

test('clearAudit racing with recordAudit preserves post-clear entries', async t => {
  const { home, auth } = authHarness(t)
  auth.recordAudit({ method: 'GET', path: '/v1/pre-clear', status: 200 })
  const cleared = auth.clearAudit()
  auth.recordAudit({ method: 'GET', path: '/v1/post-clear', status: 200 })
  assert.equal(await cleared, true)
  await auth.flushAudit()
  const lines = auditLines(home)
  assert.deepEqual(lines.map(line => line.path), ['/v1/post-clear'],
    'pre-clear entries are dropped, post-clear entries survive the rm')
  await auth.dispose()
})

test('audit pending memory is bounded even when the disk write stalls', async t => {
  const { home, auth } = authHarness(t)
  // Flood far beyond the 5k cap in one synchronous burst; the pending array is
  // capped (oldest dropped) and the file rotation keeps the newest lines.
  const total = 6_000
  for (let i = 0; i < total; i += 1) {
    auth.recordAudit({ method: 'GET', path: `/v1/flood/${i}`, status: 200 })
  }
  await auth.flushAudit()
  const lines = auditLines(home)
  assert.ok(lines.length <= 5_000, `bounded, got ${lines.length}`)
  assert.ok(lines.some(line => line.path === `/v1/flood/${total - 1}`), 'newest entries survive')
  assert.equal(lines.some(line => line.path === '/v1/flood/0'), false, 'oldest entries are dropped on overflow')
  await auth.dispose()
})

test('recordAudit after clearAudit is visible to the very first readAudit and survives dispose', async t => {
  const { home, auth } = authHarness(t)
  // Reproduces the post-clear ordering race in one synchronous tick: the stale
  // pre-clear drain is still queued when recordAudit runs after clearAudit().
  // The fresh-epoch drain must be chained into the serial queue right there, so
  // any readAudit/flushAudit/dispose enqueued afterwards strictly waits for the
  // post-clear entries to hit disk (not just for the stale drain's exit).
  auth.recordAudit({ method: 'GET', path: '/v1/pre-clear', status: 200 })
  const cleared = auth.clearAudit()
  auth.recordAudit({ method: 'GET', path: '/v1/post-clear', status: 200 })
  const view = await auth.readAudit()
  assert.equal(await cleared, true)
  assert.equal(view.total, 1, 'the first readAudit already sees the post-clear entry')
  assert.equal(view.entries[0]?.path, '/v1/post-clear')
  // dispose() must leave the post-clear entry written on disk, not pending.
  await auth.dispose()
  const lines = auditLines(home)
  assert.deepEqual(lines.map(line => line.path), ['/v1/post-clear'],
    'dispose leaves the post-clear audit entries written on disk')
})

test('flushAudit chained right after a post-clear recordAudit waits for the write', async t => {
  const { home, auth } = authHarness(t)
  auth.recordAudit({ method: 'GET', path: '/v1/pre', status: 200 })
  auth.clearAudit()
  auth.recordAudit({ method: 'GET', path: '/v1/post', status: 200 })
  await auth.flushAudit()
  assert.deepEqual(auditLines(home).map(line => line.path), ['/v1/post'])
  await auth.dispose()
})

test('dispose awaits in-flight upload writes so no orphan temp file is left mid-write', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-async-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const routes = createApiRoutes({ home, ctx: {}, state: {} }, { auth: {}, runs: {}, sseClients: new Set() })
  const chunk = Buffer.alloc(UPLOAD_BODY_LIMIT - 4096, 9)
  const req = Readable.from([chunk])
  req.method = 'POST'
  req.headers = { 'content-type': 'application/octet-stream' }
  let body = ''
  const res = {
    writeHead(status) { this.status = status },
    write(value) { body += value },
    end(value) { if (typeof value === 'string') body += value },
  }
  let uploadSettled = false
  const uploadP = routes.handleV1(req, res, new URL('http://localhost/v1/uploads'), { keyId: 'k', hasScope: () => true }, {})
    .then(() => { uploadSettled = true }, () => { uploadSettled = true })
  // Wait until the staging write has actually started: the temp file appears on
  // disk as soon as writeFile opens it, while 8 MiB of copy keeps the op busy.
  const dir = join(home, 'api-uploads')
  const staged = () => { try { return readdirSync(dir).length } catch { return 0 } }
  for (let i = 0; i < 200 && staged() === 0; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(staged() > 0, 'the staging write actually started before dispose runs')
  const disposeP = routes.dispose()
  assert.equal(uploadSettled, false, 'upload write is still in flight when dispose starts')
  await disposeP
  assert.equal(uploadSettled, true, 'dispose only resolves after the in-flight upload op settled')
  await uploadP
  assert.deepEqual(readdirSync(dir), [], 'no orphan temp upload file remains on disk')
})

test('queued usage and audit writes abort before touching disk if host becomes read-only', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-ro-tail-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let readOnlyReason
  const auth = createApiAuth({
    home,
    readOnly: () => readOnlyReason,
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  const tok1 = auth.createToken({ name: 'ReadOnlyTail1', scopes: ['read'], targetScope: 'all_public' })
  const tok2 = auth.createToken({ name: 'ReadOnlyTail2', scopes: ['read'], targetScope: 'all_public' })
  const makeReq = token => ({
    headers: { host: 'localhost', authorization: `Bearer ${token}` },
    url: '/v1/health',
    socket: { remoteAddress: 'ro-test' },
  })
  // Queue an audit entry while writable, then immediately flip to read-only before the drain runs.
  auth.recordAudit({ method: 'GET', path: '/v1/should-not-write', status: 200, tokenId: tok1.meta.keyId })
  readOnlyReason = 'locked by another host'
  await auth.flushAudit()
  assert.deepEqual(auditLines(home), [], 'read-only transition prevents pending audit flush from writing')

  // Queue usage writes while writable and flip read-only before the second queued usage write commits:
  // use two tokens so tok1 starts writing on usageQueue while tok2 is queued behind it.
  readOnlyReason = undefined
  const res1 = await auth.authenticate(makeReq(tok1.token))
  assert.equal(res1.ok, true)
  await auth.flushUsage()
  const beforeUsage = JSON.parse(readFileSync(join(home, 'api-token-usage.json'), 'utf8'))
  assert.ok(Number.isFinite(beforeUsage[tok1.meta.keyId]))
  // Start authenticating tok2, and flip read-only synchronously on the exact readOnly() call
  // right after persistUsageAsync() checks writes() to enqueue writeUsageNow().
  let checks = 0
  const auth2 = createApiAuth({
    home,
    readOnly: () => {
      checks += 1
      // First call is persistUsageAsync() enqueue gate (writable); all later calls
      // inside writeUsageNow()/writeJsonFileAtomicAsync() see read-only.
      return checks > 1 ? 'locked before usage write' : undefined
    },
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  const res2 = await auth2.authenticate(makeReq(tok2.token))
  assert.equal(res2.ok, true)
  await auth2.flushUsage()
  const afterUsage = JSON.parse(readFileSync(join(home, 'api-token-usage.json'), 'utf8'))
  assert.equal(afterUsage[tok2.meta.keyId], undefined, 'queued usage write aborts before overwriting sidecar after read-only flip')
  await auth.dispose()
  await auth2.dispose()
})

test('revoking token or restricting target during async resolveAttachments blocks dispatch', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-att-toctou-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  const rooms = { r1: { id: 'r1', name: 'Ops', members: ['b1'] } }
  let saveGate = null
  const rt = {
    home,
    ctx: {
      get: (name) => name === 'attachments' ? {
        saveFile: async ({ name: fileName }) => {
          if (saveGate) await saveGate
          return { id: 'saved', name: fileName }
        },
      } : undefined,
    },
    state: { bots, rooms },
    botOf: id => bots[id],
    roomOf: id => rooms[id],
  }
  const auth = createApiAuth(rt)
  let botDispatches = 0
  let groupDispatches = 0
  const runs = {
    startBotRun: async () => { botDispatches += 1; return { run: { runId: 'r_bot', target: { kind: 'bot', id: 'b1' }, status: 'running' }, replayed: false } },
    startGroupRun: async () => { groupDispatches += 1; return { run: { runId: 'r_grp', target: { kind: 'group', id: 'r1' }, status: 'running' }, replayed: false } },
  }
  const routes = createApiRoutes(rt, { auth, runs, sseClients: new Set() })
  t.after(async () => { await routes.dispose(); await auth.dispose() })

  const stageUpload = async (principal) => {
    const req = Readable.from([Buffer.from('attachment payload')])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/octet-stream' }
    let body = ''
    const res = {
      writeHead(status) { this.status = status },
      write(value) { body += value },
      end(value) { if (typeof value === 'string') body += value },
    }
    await routes.handleV1(req, res, new URL('http://localhost/v1/uploads'), principal, {})
    assert.equal(res.status, 201)
    return JSON.parse(body).uploadId
  }

  // Case 1: Token revoked while resolveAttachments is awaiting disk/attachment store.
  const tok1 = auth.createToken({ name: 'RevokeMidResolve', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p1 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok1.token}` }, socket: { remoteAddress: 'local' } })).token
  const upload1 = await stageUpload(p1)
  const gate1 = Promise.withResolvers()
  saveGate = gate1.promise
  const send1 = routes.service.sendToBot(p1, 'b1', { text: 'hello', attachments: [{ uploadId: upload1 }] })
  await new Promise(resolve => setTimeout(resolve, 20))
  auth.revokeToken(tok1.meta.keyId)
  gate1.resolve()
  await assert.rejects(() => send1, error => error.status === 401 && error.code === 'api/unauthorized')
  assert.equal(botDispatches, 0, 'revoked token must not start bot run after attachment resolution')

  // Case 2: Target access restricted (group removed from token) mid-resolve.
  const tok2 = auth.createToken({ name: 'RestrictGroup', scopes: ['read', 'message'], targetScope: 'selected', roomIds: ['r1'] })
  const p2 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok2.token}` }, socket: { remoteAddress: 'local' } })).token
  const upload2 = await stageUpload(p2)
  const gate2 = Promise.withResolvers()
  saveGate = gate2.promise
  const send2 = routes.service.sendToGroup(p2, 'r1', { text: 'hello group', attachments: [{ uploadId: upload2 }] })
  await new Promise(resolve => setTimeout(resolve, 20))
  auth.updateToken(tok2.meta.keyId, { roomIds: [] })
  gate2.resolve()
  await assert.rejects(() => send2, error => error.status === 403 && error.code === 'api/token-changed')
  assert.equal(groupDispatches, 0, 'restricted token must not start group run after attachment resolution')

  // Case 3: Bot dynamically turned private mid-resolve.
  const tok3 = auth.createToken({ name: 'FlipPrivate', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p3 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok3.token}` }, socket: { remoteAddress: 'local' } })).token
  const upload3 = await stageUpload(p3)
  const gate3 = Promise.withResolvers()
  saveGate = gate3.promise
  const send3 = routes.service.sendToBot(p3, 'b1', { text: 'hello private', attachments: [{ uploadId: upload3 }] })
  await new Promise(resolve => setTimeout(resolve, 20))
  bots.b1.private = true
  gate3.resolve()
  await assert.rejects(() => send3, error => error.status === 404 && error.code === 'bot/not-found')
  assert.equal(botDispatches, 0, 'newly-private bot must not start run after attachment resolution')
})

test('cross-process api-tokens.json revocation/scope shrink is enforced during resolveAttachments, uploads, and downloads without any watcher', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-xproc-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  let saveGate = null
  let downloadGate = null
  const rt = {
    home,
    ctx: {
      get: (name) => name === 'attachments' ? {
        saveFile: async ({ name: fileName }) => {
          if (saveGate) await saveGate
          return { id: 'saved', name: fileName }
        },
      } : undefined,
    },
    state: { bots, rooms: {} },
    botOf: id => bots[id],
    roomOf: () => undefined,
    mobileEndpoint: async () => {
      if (downloadGate) await downloadGate
      return { data: Buffer.from('SECRET_IMAGE_BYTES').toString('base64'), mime: 'image/png' }
    },
  }
  const auth = createApiAuth(rt)
  let dispatches = 0
  const runs = {
    startBotRun: async () => { dispatches += 1; return { run: { runId: 'r1', target: { kind: 'bot', id: 'b1' }, status: 'running' }, replayed: false } },
    getFileDescriptor: (ref) => ref === 'f1' ? { kind: 'image', sessionId: 'b1', botId: 'b1', attachmentId: 'a1', name: 'pic.png', mime: 'image/png' } : undefined,
  }
  const routes = createApiRoutes(rt, { auth, runs, sseClients: new Set() })
  t.after(async () => { await routes.dispose(); await auth.dispose() })

  const tokensPath = join(home, 'api-tokens.json')
  const editTokensOnDisk = (mutate) => {
    const list = JSON.parse(readFileSync(tokensPath, 'utf8'))
    mutate(list)
    writeFileSync(tokensPath, JSON.stringify(list, null, 2))
  }

  // 1. resolveAttachments: external disk revocation with ZERO onTokenChange listeners.
  const tok1 = auth.createToken({ name: 'XProcAttach', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p1 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok1.token}` }, socket: { remoteAddress: 'local' } })).token
  const stageReq = Readable.from([Buffer.from('payload')])
  stageReq.method = 'POST'
  stageReq.headers = { 'content-type': 'application/octet-stream' }
  let stageBody = ''
  const stageRes = { writeHead(s) { this.status = s }, write(v) { stageBody += v }, end(v) { if (v) stageBody += v } }
  await routes.handleV1(stageReq, stageRes, new URL('http://localhost/v1/uploads'), p1, {})
  const { uploadId } = JSON.parse(stageBody)

  const gate1 = Promise.withResolvers()
  saveGate = gate1.promise
  const sendP = routes.service.sendToBot(p1, 'b1', { text: 'hi', attachments: [{ uploadId }] })
  await new Promise(resolve => setTimeout(resolve, 20))
  editTokensOnDisk(list => { list.find(e => e.keyId === tok1.meta.keyId).revoked = true })
  gate1.resolve()
  await assert.rejects(() => sendP, error => error.status === 401 && error.code === 'api/unauthorized')
  assert.equal(dispatches, 0, 'cross-process revoke blocks dispatch after resolveAttachments')

  // 2. handleUpload: external disk revocation mid-body read prevents writing to api-uploads.
  const tok2 = auth.createToken({ name: 'XProcUpload', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p2 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok2.token}` }, socket: { remoteAddress: 'local' } })).token
  const uploadBefore = readdirSync(join(home, 'api-uploads')).length
  const slowReq = new Readable({
    read() {},
  })
  slowReq.method = 'POST'
  slowReq.headers = { 'content-type': 'application/octet-stream' }
  const upRes = { writeHead(s) { this.status = s }, write() {}, end() {} }
  const upP = routes.handleV1(slowReq, upRes, new URL('http://localhost/v1/uploads'), p2, {})
  slowReq.push(Buffer.from('part-1'))
  editTokensOnDisk(list => { list.find(e => e.keyId === tok2.meta.keyId).revoked = true })
  slowReq.push(null)
  await assert.rejects(() => upP, error => error.status === 401 && error.code === 'api/unauthorized')
  assert.equal(readdirSync(join(home, 'api-uploads')).length, uploadBefore, 'no upload file written after cross-process revoke')

  // 3. handleFileDownload: external disk scope shrink mid-read blocks returning file bytes.
  const tok3 = auth.createToken({ name: 'XProcDownload', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p3 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok3.token}` }, socket: { remoteAddress: 'local' } })).token
  const gate3 = Promise.withResolvers()
  downloadGate = gate3.promise
  let dlEnded = false
  const dlRes = { writeHead(s) { this.status = s }, end() { dlEnded = true } }
  const dlP = routes.handleV1({ method: 'GET', headers: {} }, dlRes, new URL('http://localhost/v1/files/f1'), p3, {})
  await new Promise(resolve => setTimeout(resolve, 20))
  editTokensOnDisk(list => { list.find(e => e.keyId === tok3.meta.keyId).scopes = ['message'] })
  gate3.resolve()
  await assert.rejects(() => dlP, error => error.status === 403 && error.code === 'api/token-changed')
  assert.equal(dlEnded, false, 'file bytes never sent after cross-process scope shrinkage')
})

test('read-only tail-write guards abort audit rotation, ENOENT retry, and upload staging without writing to disk', async t => {
  // 1. rotateAuditAsync aborts after reading audit log if host turns read-only before temp write/rename.
  const rotHome = mkdtempSync(join(tmpdir(), 'dsb-api-ro-rot-'))
  t.after(() => rmSync(rotHome, { recursive: true, force: true }))
  const initialLines = Array.from({ length: 5_050 }, (_, i) => JSON.stringify({ time: i, path: `/v1/seed/${i}`, status: 200 }))
  const sentinelPath = join(rotHome, 'api-audit.jsonl')
  writeFileSync(sentinelPath, `${initialLines.join('\n')}\n`)
  // Sequence of writes() checks for 200 queued lines in one batch:
  //   1..200: recordAudit() enqueue checks (writable)
  //   201: writePendingAudits loop check (writable)
  //   202: writePendingAudits post-mkdir check (writable)
  //   203: writePendingAudits pre-rotate check (writable)
  //   204: rotateAuditAsync entry check (writable -> starts readFile)
  //   205+: rotateAuditAsync post-readFile / writeJsonFileAtomicAsync checks -> READ-ONLY!
  let rotChecks = 0
  const rotAuth = createApiAuth({
    home: rotHome,
    readOnly: () => {
      rotChecks += 1
      return rotChecks >= 205 ? 'lost lock during rotation' : undefined
    },
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  for (let i = 0; i < 200; i += 1) {
    rotAuth.recordAudit({ method: 'GET', path: `/v1/trigger/${i}`, status: 200 })
  }
  await rotAuth.flushAudit()
  const afterRot = readFileSync(sentinelPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(afterRot.length, 5_250, 'rotation aborted after lock loss instead of overwriting audit file')
  assert.equal(JSON.parse(afterRot[0]).path, '/v1/seed/0', 'original audit lines untouched by aborted rotation')
  assert.equal(readdirSync(rotHome).some(name => name.endsWith('.tmp')), false, 'no temp file stranded after read-only rotation abort')
  await rotAuth.dispose()

  // 2. writePendingAudits ENOENT retry path aborts if host turns read-only before mkdir/retry.
  const enoentHome = mkdtempSync(join(tmpdir(), 'dsb-api-ro-enoent-'))
  t.after(() => rmSync(enoentHome, { recursive: true, force: true }))
  let enoentReadOnly
  let enoentChecks = 0
  const enoentAuth = createApiAuth({
    home: enoentHome,
    readOnly: () => {
      if (enoentReadOnly === 'flip-on-retry') {
        enoentChecks += 1
        // 1: recordAudit, 2: loop start, 3: post-ensureHomeDir (auditDirReady=true),
        // 4+: ENOENT catch guard -> flip read-only before recreating directory!
        return enoentChecks >= 4 ? 'lost lock before ENOENT retry' : undefined
      }
      return enoentReadOnly
    },
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  enoentAuth.recordAudit({ method: 'GET', path: '/v1/prime-dir', status: 200 })
  await enoentAuth.flushAudit()
  // Remove the directory so appendFile fails with ENOENT while auditDirReady is still true.
  rmSync(enoentHome, { recursive: true, force: true })
  enoentReadOnly = 'flip-on-retry'
  enoentAuth.recordAudit({ method: 'GET', path: '/v1/should-not-recreate', status: 200 })
  await enoentAuth.flushAudit()
  assert.equal(auditLines(enoentHome).length, 0, 'ENOENT retry does not write audit file after turning read-only')
  await enoentAuth.dispose()

  // 3. handleUpload aborts without writing to api-uploads if host turns read-only mid-request.
  const upHome = mkdtempSync(join(tmpdir(), 'dsb-api-ro-up-'))
  t.after(() => rmSync(upHome, { recursive: true, force: true }))
  let upReadOnly
  const upRoutes = createApiRoutes(
    { home: upHome, ctx: {}, state: {}, readOnly: () => upReadOnly },
    { auth: {}, runs: {}, sseClients: new Set() },
  )
  t.after(() => upRoutes.dispose())
  const slowReq = new Readable({ read() {} })
  slowReq.method = 'POST'
  slowReq.headers = { 'content-type': 'application/octet-stream' }
  const upRes = { writeHead(s) { this.status = s }, write() {}, end() {} }
  const upP = upRoutes.handleV1(slowReq, upRes, new URL('http://localhost/v1/uploads'), { keyId: 'k', hasScope: () => true }, {})
  slowReq.push(Buffer.from('chunk'))
  upReadOnly = 'lost lock mid-upload'
  slowReq.push(null)
  await assert.rejects(() => upP, error => error.status === 503 && error.code === 'bot/read-only')
  assert.deepEqual(readdirSync(upHome), [], 'read-only flip mid-upload creates neither api-uploads dir nor staged file')
})

test('writer takeover merges api-token-usage.json so former host usage timestamps are preserved', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-takeover-usage-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Host A starts writable and creates two tokens.
  const authA = createApiAuth({ home, botOf: () => undefined, roomOf: () => undefined })
  const tokA = authA.createToken({ name: 'TokenA', scopes: ['read'], targetScope: 'all_public' })
  const tokB = authA.createToken({ name: 'TokenB', scopes: ['read'], targetScope: 'all_public' })

  // Host B starts read-only before Host A uses tokA.
  let bReadOnly = 'locked by Host A'
  const authB = createApiAuth({ home, readOnly: () => bReadOnly, botOf: () => undefined, roomOf: () => undefined })

  const reqOf = token => ({
    headers: { host: 'localhost', authorization: `Bearer ${token}` },
    url: '/v1/health',
    socket: { remoteAddress: 'takeover-test' },
  })

  // Host A serves tokA and flushes its usage sidecar, then shuts down.
  assert.equal((await authA.authenticate(reqOf(tokA.token))).ok, true)
  await authA.flushUsage()
  const usageFromA = JSON.parse(readFileSync(join(home, 'api-token-usage.json'), 'utf8'))
  assert.ok(Number.isFinite(usageFromA[tokA.meta.keyId]), 'Host A persisted tokA usage timestamp')
  await authA.dispose()

  // Host B takes over state.lock and serves tokB WITHOUT calling listTokens() first.
  bReadOnly = undefined
  assert.equal((await authB.authenticate(reqOf(tokB.token))).ok, true)
  await authB.flushUsage()

  const usageAfterB = JSON.parse(readFileSync(join(home, 'api-token-usage.json'), 'utf8'))
  assert.equal(usageAfterB[tokA.meta.keyId], usageFromA[tokA.meta.keyId], 'Host B preserves Host A timestamp for tokA')
  assert.ok(Number.isFinite(usageAfterB[tokB.meta.keyId]), 'Host B persisted its own timestamp for tokB')
  await authB.dispose()
})
