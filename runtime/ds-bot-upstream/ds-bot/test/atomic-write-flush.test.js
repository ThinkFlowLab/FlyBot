// Regression tests for durable atomic writes (flush before rename / WAL unlink, #2238).
// Covers files.js helpers (writeFileFlushed, writeFileFlushedSync, syncFile, syncDir) and
// every critical host writer fixed in Track S8-10: secrets.js, api/auth.js, memory.js
// (+ memory-pending.js WAL), browser/session.js, learning.js, and secret-refs.js.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createApiAuth } from '../src/host/api/auth.js'
import { createSession } from '../src/host/browser/session.js'
import { syncDir, syncFile, writeFileFlushed, writeFileFlushedSync } from '../src/host/files.js'
import { PENDING_FILE, record as pendingRecord } from '../src/host/memory-pending.js'
import { createSecretRefs } from '../src/host/secret-refs.js'
import { fakeContext } from './fake-ctx.js'

const cjsFs = createRequire(import.meta.url)('node:fs')

let cachedFhProto = null
async function getFileHandleProto(dir) {
  if (cachedFhProto !== null) return cachedFhProto
  const probe = join(dir, `.fh-probe-${process.pid}`)
  const fh = await fsp.open(probe, 'w')
  cachedFhProto = Object.getPrototypeOf(fh)
  await fh.close()
  rmSync(probe, { force: true })
  return cachedFhProto
}

// Node's test runner executes multiple t.after() hooks in FIFO registration order.
// Keep all teardown in a single t.after() so disposers run first, fs spies restore
// second, and temp directories are removed last.
function createCleanup(t) {
  const disposers = []
  const spies = []
  const dirs = []
  t.after(async () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) await disposers[i]()
    for (let i = spies.length - 1; i >= 0; i -= 1) spies[i]()
    for (let i = dirs.length - 1; i >= 0; i -= 1) rmSync(dirs[i], { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    dispose: fn => { disposers.push(fn) },
    restore: fn => { spies.push(fn) },
    dir: prefix => {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
  }
}

async function spyFs(cleanup, probeDir, { onSync, onOpen } = {}) {
  const events = []
  const fhProto = await getFileHandleProto(probeDir)
  // Key by FileHandle object (not raw numeric fd) because in Node 22/24
  // FileHandle.close is an own instance property, so patching fhProto.close
  // misses closes and raw fd reuse would misattribute events to stale paths.
  const handlePaths = new WeakMap()

  const origOpen = fsp.open
  const origWriteFile = fsp.writeFile
  const origAppendFile = fsp.appendFile
  const origTruncate = fsp.truncate
  const origRename = fsp.rename
  const origLink = fsp.link
  const origUnlink = fsp.unlink
  const origWriteFileSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = cjsFs.fsyncSync
  const origFhSync = fhProto.sync
  const origFhDatasync = fhProto.datasync

  let fsyncSyncCalls = 0
  let syncHook = onSync ?? null
  let openHook = onOpen ?? null

  cjsFs.fsyncSync = function (...args) {
    const result = origFsyncSync.apply(this, args)
    fsyncSyncCalls += 1
    events.push({ op: 'fsyncSync:done' })
    return result
  }
  fsp.open = async (path, flags, mode) => {
    const p = String(path)
    events.push({ op: 'open', path: p, flags })
    const fh = openHook !== null
      ? await openHook({ path: p, flags, mode, origOpen: () => origOpen(path, flags, mode) })
      : await origOpen(path, flags, mode)
    handlePaths.set(fh, p)
    const origClose = fh.close
    if (typeof origClose === 'function') {
      fh.close = async function (...args) {
        handlePaths.delete(this)
        return origClose.apply(this, args)
      }
    }
    const origWrite = fh.write
    if (typeof origWrite === 'function') {
      fh.write = async function (buffer, offset, length, position) {
        events.push({ op: 'fh:write', path: p, offset: position, length })
        return origWrite.call(this, buffer, offset, length, position)
      }
    }
    return fh
  }
  fhProto.sync = async function (...args) {
    const fd = this.fd
    const path = handlePaths.get(this)
    events.push({ op: 'sync:start', fd, path })
    try {
      const result = syncHook !== null
        ? await syncHook({ fd, path, handle: this, origSync: () => origFhSync.apply(this, args) })
        : await origFhSync.apply(this, args)
      events.push({ op: 'sync:done', fd, path })
      return result
    } catch (error) {
      events.push({ op: 'sync:error', fd, path, code: error?.code })
      throw error
    }
  }
  if (typeof origFhDatasync === 'function') {
    fhProto.datasync = async function (...args) {
      const fd = this.fd
      const path = handlePaths.get(this)
      events.push({ op: 'datasync:start', fd, path })
      try {
        const result = await origFhDatasync.apply(this, args)
        events.push({ op: 'datasync:done', fd, path })
        return result
      } catch (error) {
        events.push({ op: 'datasync:error', fd, path, code: error?.code })
        throw error
      }
    }
  }
  fsp.writeFile = async (path, data, options) => {
    const p = String(path)
    events.push({
      op: 'writeFile',
      path: p,
      flush: typeof options === 'object' && options?.flush === true,
      mode: typeof options === 'object' ? options?.mode : undefined,
      flag: typeof options === 'object' ? options?.flag : undefined,
    })
    const result = await origWriteFile(path, data, options)
    events.push({ op: 'writeFile:done', path: p })
    return result
  }
  fsp.appendFile = async (path, data, options) => {
    const p = String(path)
    events.push({
      op: 'appendFile',
      path: p,
      flush: typeof options === 'object' && options?.flush === true,
    })
    const result = await origAppendFile(path, data, options)
    events.push({ op: 'appendFile:done', path: p })
    return result
  }
  fsp.truncate = async (path, len) => {
    const p = String(path)
    events.push({ op: 'truncate', path: p, len })
    const result = await origTruncate(path, len)
    events.push({ op: 'truncate:done', path: p, len })
    return result
  }
  fsp.rename = async (src, dst) => {
    events.push({ op: 'rename', src: String(src), dst: String(dst) })
    const result = await origRename(src, dst)
    events.push({ op: 'rename:done', src: String(src), dst: String(dst) })
    return result
  }
  fsp.link = async (src, dst) => {
    events.push({ op: 'link', src: String(src), dst: String(dst) })
    const result = await origLink(src, dst)
    events.push({ op: 'link:done', src: String(src), dst: String(dst) })
    return result
  }
  fsp.unlink = async (path) => {
    const p = String(path)
    events.push({ op: 'unlink', path: p })
    const result = await origUnlink(path)
    events.push({ op: 'unlink:done', path: p })
    return result
  }
  fs.writeFileSync = function (path, data, options) {
    events.push({
      op: 'writeFileSync',
      path: String(path),
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
      mode: typeof options === 'object' ? options?.mode : undefined,
      flag: typeof options === 'object' ? options?.flag : undefined,
    })
    return origWriteFileSync.call(this, path, data, options)
  }
  fs.renameSync = function (src, dst) {
    events.push({ op: 'renameSync', src: String(src), dst: String(dst) })
    return origRenameSync.call(this, src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fhProto.sync = origFhSync
    if (typeof origFhDatasync === 'function') fhProto.datasync = origFhDatasync
    cjsFs.fsyncSync = origFsyncSync
    fsp.open = origOpen
    fsp.writeFile = origWriteFile
    fsp.appendFile = origAppendFile
    fsp.truncate = origTruncate
    fsp.rename = origRename
    fsp.link = origLink
    fsp.unlink = origUnlink
    fs.writeFileSync = origWriteFileSync
    fs.renameSync = origRenameSync
    syncBuiltinESMExports()
  })
  return {
    events,
    fsyncSyncCount: () => fsyncSyncCalls,
    setOnSync: fn => { syncHook = fn },
    setOnOpen: fn => { openHook = fn },
    clear: () => { events.length = 0 },
  }
}

function findIndexAfter(events, startIdx, predicate) {
  for (let i = startIdx + 1; i < events.length; i += 1) {
    if (predicate(events[i])) return i
  }
  return -1
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writing', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 2 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('files.js writeFileFlushed forces flush: true, completes FileHandle.sync, rejects non-paths, and preserves option errors', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-flush-helper-')
  const p1 = join(dir, 'string-opt.txt')
  const p2 = join(dir, 'obj-opt.txt')
  const p3 = join(dir, 'no-opt.txt')
  const p4 = join(dir, 'null-opt.txt')

  const spy = await spyFs(cleanup, dir)
  const callerOpts = { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: false }
  await writeFileFlushed(p1, 'hello', 'utf8')
  await writeFileFlushed(p2, 'world', callerOpts)
  await writeFileFlushed(p3, Buffer.from('bytes'))
  await writeFileFlushed(p4, 'nullable', null)

  assert.equal(callerOpts.flush, false, 'caller options object must not be mutated')
  const writes = spy.events.filter(e => e.op === 'writeFile')
  assert.equal(writes.length, 4)
  assert.deepEqual(writes.map(w => w.flush), [true, true, true, true])
  assert.equal(writes[1].mode, 0o600)
  assert.equal(writes[1].flag, 'wx')
  const completedSyncs = spy.events.filter(e => e.op === 'sync:done')
  assert.equal(completedSyncs.length, 4, 'real FileHandle.sync() must complete on every flushed async write')
  assert.equal(readFileSync(p1, 'utf8'), 'hello')
  assert.equal(readFileSync(p2, 'utf8'), 'world')
  assert.equal(readFileSync(p3, 'utf8'), 'bytes')
  assert.equal(readFileSync(p4, 'utf8'), 'nullable')

  // Reject FileHandle and FileHandle-like objects so callers can never silently skip sync.
  const realHandle = await fsp.open(join(dir, 'handle-target.txt'), 'w')
  cleanup.dispose(() => realHandle.close().catch(() => {}))
  for (const badPath of [realHandle, { fd: 3 }, 3, null, undefined]) {
    await assert.rejects(() => writeFileFlushed(badPath, 'x'), TypeError)
    assert.throws(() => writeFileFlushedSync(badPath, 'x'), TypeError)
    await assert.rejects(() => syncFile(badPath), TypeError)
    await assert.rejects(() => syncDir(badPath), TypeError)
  }

  // Preserve Node's native ERR_INVALID_ARG_TYPE for invalid primitive options, and reject function options.
  for (const badOpt of [123, true, false, Symbol('bad')]) {
    await assert.rejects(() => writeFileFlushed(join(dir, 'bad-opt.txt'), 'x', badOpt), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => writeFileFlushedSync(join(dir, 'bad-opt.txt'), 'x', badOpt), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  await assert.rejects(() => writeFileFlushed(join(dir, 'fn-opt.txt'), 'x', () => {}), TypeError)
  assert.throws(() => writeFileFlushedSync(join(dir, 'fn-opt.txt'), 'x', () => {}), TypeError)
  assert.equal(existsSync(join(dir, 'bad-opt.txt')), false, 'invalid options must fail before creating the file')
  assert.equal(existsSync(join(dir, 'fn-opt.txt')), false, 'function options must fail before creating the file')
})

test('files.js writeFileFlushedSync converts strings to Buffers so Node actually executes fsyncSync', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-flush-sync-')
  const p1 = join(dir, 'str.txt')
  const p2 = join(dir, 'buf.bin')
  const spy = await spyFs(cleanup, dir)

  const callerOpts = { encoding: 'utf8', mode: 0o600 }
  writeFileFlushedSync(p1, 'hello-utf8-✓', callerOpts)
  writeFileFlushedSync(p2, Buffer.from('raw-bytes'), { flag: 'wx', mode: 0o600 })

  assert.equal('flush' in callerOpts, false, 'caller options object must not be mutated')
  const writes = spy.events.filter(e => e.op === 'writeFileSync')
  assert.equal(writes.length, 2)
  assert.deepEqual(writes.map(w => w.flush), [true, true])
  assert.deepEqual(writes.map(w => w.isBuffer), [true, true], 'strings must be encoded to Buffers to bypass Node writeFileUtf8 fast path')
  assert.equal(spy.fsyncSyncCount(), 2, 'real fs.fsyncSync() must execute for both string and Buffer writes')
  assert.equal(readFileSync(p1, 'utf8'), 'hello-utf8-✓')
  assert.equal(readFileSync(p2, 'utf8'), 'raw-bytes')
})

test('files.js syncFile and syncDir flush handles, tolerate unsupported dir fsync codes, and propagate EIO', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-sync-helpers-')
  const filePath = join(dir, 'data.txt')
  writeFileSync(filePath, 'payload')
  const spy = await spyFs(cleanup, dir)

  await syncFile(filePath)
  assert.ok(spy.events.some(e => e.op === 'open' && e.path === filePath && e.flags === 'r+'))
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === filePath))

  if (process.platform !== 'win32') {
    // POSIX read-only fallback when 'r+' fails with EACCES.
    const roPath = join(dir, 'readonly.txt')
    writeFileSync(roPath, 'ro')
    chmodSync(roPath, 0o444)
    cleanup.restore(() => { try { chmodSync(roPath, 0o644) } catch {} })
    spy.clear()
    await syncFile(roPath)
    assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === roPath))

    // syncDir completes FileHandle.sync() on POSIX.
    spy.clear()
    await syncDir(dir)
    assert.ok(spy.events.some(e => e.op === 'open' && e.path === dir && e.flags === 'r'))
    assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === dir))

    // syncDir ignores genuine unsupported-fsync codes on POSIX, but propagates real errors (including EROFS/EBADF).
    for (const code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
      spy.setOnSync(({ path }) => {
        if (path === dir) throw Object.assign(new Error(`unsupported ${code}`), { code })
      })
      await assert.doesNotReject(() => syncDir(dir), `syncDir should tolerate ${code} from fsync`)
    }
    spy.setOnSync(null)

    for (const code of ['EACCES', 'EPERM', 'EIO', 'EROFS', 'EBADF']) {
      spy.setOnSync(({ path }) => {
        if (path === dir) throw Object.assign(new Error(`sync error ${code}`), { code })
      })
      await assert.rejects(() => syncDir(dir), { code }, `syncDir must propagate ${code} from fsync on POSIX`)
    }
    spy.setOnSync(null)

    for (const code of ['EACCES', 'EPERM', 'EIO']) {
      spy.setOnOpen(({ path, origOpen }) => {
        if (path === dir) throw Object.assign(new Error(`open error ${code}`), { code })
        return origOpen()
      })
      await assert.rejects(() => syncDir(dir), { code }, `syncDir must propagate ${code} from open on POSIX`)
    }
    spy.setOnOpen(null)

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noPermDir = join(dir, 'no-perm')
      mkdirSync(noPermDir, { mode: 0o000 })
      cleanup.restore(() => { try { chmodSync(noPermDir, 0o700) } catch {} })
      await assert.rejects(() => syncDir(noPermDir), { code: 'EACCES' }, 'syncDir must propagate real POSIX EACCES on unreadable directory')
    }

    // Verify spyFs tracks paths by FileHandle instance so closing + fd reuse never misattributes paths.
    spy.clear()
    await syncFile(filePath)
    await writeFileFlushed(join(dir, 'fd-reuse-check.txt'), 'fresh-write', 'utf8')
    const writeSyncEvents = spy.events.filter((e, idx) => {
      const wfIdx = spy.events.findIndex(ev => ev.op === 'writeFile' && ev.path.endsWith('fd-reuse-check.txt'))
      return idx > wfIdx && e.op === 'sync:done'
    })
    assert.equal(writeSyncEvents.length, 1)
    assert.equal(writeSyncEvents[0].path, undefined, 'reused numeric fd from internal writeFile must not inherit stale closed FileHandle path')
  }

  // On win32, syncDir is a documented no-op.
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  cleanup.restore(() => { Object.defineProperty(process, 'platform', platformDesc) })
  spy.clear()
  await syncDir(dir)
  assert.equal(spy.events.filter(e => e.op === 'open' && e.path === dir).length, 0)
})

test('secrets.js completes FileHandle.sync before replacing secrets.json and survives reload', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-secrets-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())

  const secretPath = join(home, 'secrets.json')
  const value = `val-${randomBytes(8).toString('hex')}`
  const spy = await spyFs(cleanup, home)

  const res = await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'secret-set', payload: { name: 'TEST_TOKEN', value, purpose: 'durability check' } }),
  }))
  const body = await res.json()
  assert.equal(body.ok, true)

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${secretPath}.`) && e.path.endsWith('.tmp'))
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const renameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === secretPath)
  assert.ok(writeIdx >= 0, 'expected temp write for secrets.json')
  assert.ok(syncDoneIdx > writeIdx && syncDoneIdx < renameIdx, 'FileHandle.sync() must complete before replacing secrets.json')
  assert.equal(spy.events[writeIdx].flush, true, 'secrets.json temp write must pass flush: true')
  assert.equal(spy.events[writeIdx].mode, 0o600)

  // Real reload round-trip from disk.
  await ctx.dispose()
  const ctx2 = fakeContext()
  ctx2.sessions = { flush: async () => {} }
  ctx2.workspaceRegistry = { archiveSession: async () => {} }
  const rt2 = createRuntime(ctx2, { home })
  cleanup.dispose(() => ctx2.dispose())
  await rt2.loadSecrets()
  assert.equal(rt2.secretValue('TEST_TOKEN'), value)
})

test('api/auth.js flushes api-tokens.json, api-config.json, and api-token-usage.json before rename', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-apiauth-')
  const auth = createApiAuth({
    home,
    readOnly: () => undefined,
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  cleanup.dispose(() => auth.dispose())

  const spy = await spyFs(cleanup, home)
  const created = auth.createToken({ name: 'ci-token', scopes: ['read'] })
  auth.updateConfig({ enabled: true, port: 17831 })

  const tokensPath = join(home, 'api-tokens.json')
  const configPath = join(home, 'api-config.json')
  const tokenWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${tokensPath}.`) && e.path.endsWith('.tmp'))
  const tokenFsyncIdx = findIndexAfter(spy.events, tokenWriteIdx, e => e.op === 'fsyncSync:done')
  const tokenRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === tokensPath)
  assert.ok(tokenWriteIdx >= 0 && tokenFsyncIdx > tokenWriteIdx && tokenRenameIdx > tokenFsyncIdx, 'api-tokens.json must complete fsyncSync before renameSync')
  assert.equal(spy.events[tokenWriteIdx].flush, true)
  assert.equal(spy.events[tokenWriteIdx].isBuffer, true)

  const configWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${configPath}.`) && e.path.endsWith('.tmp'))
  const configFsyncIdx = findIndexAfter(spy.events, configWriteIdx, e => e.op === 'fsyncSync:done')
  const configRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === configPath)
  assert.ok(configWriteIdx >= 0 && configFsyncIdx > configWriteIdx && configRenameIdx > configFsyncIdx, 'api-config.json must complete fsyncSync before renameSync')
  assert.equal(spy.events[configWriteIdx].flush, true)
  assert.equal(spy.events[configWriteIdx].isBuffer, true)
  assert.ok(spy.fsyncSyncCount() >= 2, 'real fsyncSync must run for api-tokens.json and api-config.json')

  // Verify async usage sidecar write completes FileHandle.sync() before rename.
  const req = {
    headers: { authorization: `Bearer ${created.token}`, host: '127.0.0.1:17831' },
    url: '/v1/bots',
    socket: { remoteAddress: '127.0.0.1' },
  }
  const verified = await auth.authenticate(req)
  assert.equal(verified.ok, true)
  await auth.flushUsage()

  const usagePath = join(home, 'api-token-usage.json')
  const usageWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${usagePath}.`) && e.path.endsWith('.tmp'))
  const usageSyncDoneIdx = findIndexAfter(spy.events, usageWriteIdx, e => e.op === 'sync:done')
  const usageRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === usagePath)
  assert.ok(usageWriteIdx >= 0 && usageSyncDoneIdx > usageWriteIdx && usageRenameIdx > usageSyncDoneIdx, 'api-token-usage.json must complete FileHandle.sync() before rename')
  assert.equal(spy.events[usageWriteIdx].flush, true)

  // Real reload round-trip from disk.
  const reloaded = createApiAuth({
    home,
    readOnly: () => undefined,
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  cleanup.dispose(() => reloaded.dispose())
  assert.equal(reloaded.getConfig().port, 17831)
  const check = await reloaded.authenticate(req)
  assert.equal(check.ok, true)
})

test('memory.js completes file and dir sync barriers around pending.json, step writes, journal appends, and .seen cursor', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-memory-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const spy = await spyFs(cleanup, home)

  const reply = await tool('bot_remember', { text: 'Always flush before rename', topic: 'durability' }, 'b2')
  assert.match(reply, /Saved/i)

  const memoryDir = join(home, 'memory')
  const botDir = join(memoryDir, 'bots', 'b2')
  const pendingTarget = join(memoryDir, PENDING_FILE)
  const topicTarget = join(botDir, 'durability.md')
  const journalTarget = join(memoryDir, 'journal.jsonl')

  const pendingWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.pending.json.') && e.path.endsWith('.tmp'))
  const pendingSyncDoneIdx = findIndexAfter(spy.events, pendingWriteIdx, e => e.op === 'sync:done')
  const pendingRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === pendingTarget)
  const topicWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.durability.md.') && e.path.endsWith('.tmp'))
  const topicSyncDoneIdx = findIndexAfter(spy.events, topicWriteIdx, e => e.op === 'sync:done')
  const topicRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === topicTarget)
  const journalAppendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === journalTarget)
  const journalSyncDoneIdx = findIndexAfter(spy.events, journalAppendIdx, e => e.op === 'sync:done')
  const pendingUnlinkIdx = spy.events.findIndex(e => e.op === 'unlink' && e.path === pendingTarget)

  assert.ok(pendingWriteIdx >= 0 && pendingSyncDoneIdx > pendingWriteIdx && pendingRenameIdx > pendingSyncDoneIdx, 'pending.json temp FileHandle.sync() must complete before rename')
  assert.equal(spy.events[pendingWriteIdx].flush, true)

  assert.ok(topicWriteIdx >= 0 && topicSyncDoneIdx > topicWriteIdx && topicRenameIdx > topicSyncDoneIdx, 'memory file temp FileHandle.sync() must complete before rename')
  assert.equal(spy.events[topicWriteIdx].flush, true)

  assert.ok(journalAppendIdx > topicRenameIdx, 'journal append must follow step writes')
  assert.equal(spy.events[journalAppendIdx].flush, true)
  assert.ok(journalSyncDoneIdx > journalAppendIdx && pendingUnlinkIdx > journalSyncDoneIdx, 'journal FileHandle.sync() must complete before unlinking pending.json')
  assert.equal(existsSync(pendingTarget), false, 'pending.json must be unlinked after commit')

  if (process.platform !== 'win32') {
    const pendingDirSyncIdx = findIndexAfter(spy.events, pendingRenameIdx, e => e.op === 'sync:done' && e.path === memoryDir)
    assert.ok(pendingDirSyncIdx > pendingRenameIdx && pendingDirSyncIdx < topicWriteIdx, 'pending.json dir must sync after pending rename and before step writes')

    const stepDirSyncIdx = findIndexAfter(spy.events, topicRenameIdx, e => e.op === 'sync:done' && e.path === botDir)
    assert.ok(stepDirSyncIdx > topicRenameIdx && stepDirSyncIdx < journalAppendIdx, 'step dir must sync after step renames and before journal append')

    const preUnlinkDirSyncIdx = findIndexAfter(spy.events, journalSyncDoneIdx, e => e.op === 'sync:done' && e.path === memoryDir)
    assert.ok(preUnlinkDirSyncIdx > journalSyncDoneIdx && preUnlinkDirSyncIdx < pendingUnlinkIdx, 'journal/pending dir must sync after journal append and before pending.json unlink')

    const postUnlinkDirSyncIdx = findIndexAfter(spy.events, pendingUnlinkIdx, e => e.op === 'sync:done' && e.path === memoryDir)
    assert.ok(postUnlinkDirSyncIdx > pendingUnlinkIdx, 'pending.json dir must sync after unlinking pending.json')
  }

  // Trigger synchronous .seen write via freshMemoryView().
  const beforeSyncCount = spy.fsyncSyncCount()
  const view = rt.freshMemoryView('b2')
  assert.ok(view, 'freshMemoryView should return current memory view')
  const seenWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.includes('.seen.'))
  const seenFsyncIdx = findIndexAfter(spy.events, seenWriteIdx, e => e.op === 'fsyncSync:done')
  const seenRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst.endsWith('.seen'))
  assert.ok(seenWriteIdx >= 0 && seenFsyncIdx > seenWriteIdx && seenRenameIdx > seenFsyncIdx, '.seen cursor must complete fsyncSync before renameSync')
  assert.equal(spy.events[seenWriteIdx].flush, true)
  assert.equal(spy.events[seenWriteIdx].isBuffer, true)
  assert.ok(spy.fsyncSyncCount() > beforeSyncCount, '.seen sync write must invoke fsyncSync')

  // Real reload round-trip.
  await ctx.dispose()
  const ctx2 = fakeContext()
  const rt2 = createRuntime(ctx2, { home })
  cleanup.dispose(() => ctx2.dispose())
  const recalled = await rt2.teamTools.find(d => d.name === 'bot_recall').execute({ query: 'flush before rename' }, { agent: { id: 'b2' } })
  assert.match(recalled, /Always flush before rename/)
})

test('memory.js WAL recovery re-syncs an existing journal row after fsync EIO before clearing pending.json', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-journal-eio-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  // Drain startup recovery before arming fault injection.
  await tool('bot_recall', {}, 'b2')

  const memoryDir = join(home, 'memory')
  const pendingTarget = join(memoryDir, PENDING_FILE)
  const journalTarget = join(memoryDir, 'journal.jsonl')

  let failJournalAppendSync = true
  let failJournalSyncFile = true
  let inJournalAppend = false
  const spy = await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      // Inject EIO on the FileHandle.sync() that runs inside appendFile(journalTarget, ..., { flush: true }).
      if (failJournalAppendSync && inJournalAppend) {
        failJournalAppendSync = false
        throw Object.assign(new Error('simulated journal append EIO'), { code: 'EIO' })
      }
      // On recovery, journalRow calls syncFile(journalTarget) which opens via fsp.open(journalTarget, 'r+').
      if (failJournalSyncFile && path === journalTarget) {
        throw Object.assign(new Error('simulated journal recovery sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // Track when appendFile(journalTarget) is in flight so we fail that exact FileHandle.sync().
  const origAppend = fsp.appendFile
  fsp.appendFile = async (path, data, options) => {
    const isTarget = String(path) === journalTarget
    if (isTarget) inJournalAppend = true
    try {
      return await origAppend(path, data, options)
    } finally {
      if (isTarget) inJournalAppend = false
    }
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.appendFile = origAppend
    syncBuiltinESMExports()
  })

  // Step 1: initial write fails on journal FileHandle.sync() with EIO.
  await assert.rejects(
    () => tool('bot_remember', { text: 'Survive journal sync EIO', topic: 'resilience' }, 'b2'),
    error => /EIO|simulated journal append EIO/.test(String(error?.message ?? error)),
  )
  assert.equal(existsSync(pendingTarget), true, 'pending.json must stay on disk when journal sync fails')
  const cachedJournal = readFileSync(journalTarget, 'utf8')
  assert.match(cachedJournal, /Survive journal sync EIO/, 'journal row was written to page cache before fsync EIO')

  // Step 2: recovery while syncFile(journal.jsonl) STILL fails with EIO must NOT clear pending.json.
  spy.clear()
  const failedRecall = await tool('bot_recall', { query: 'Survive journal sync EIO' }, 'b2')
  assert.match(failedRecall, /simulated journal recovery sync EIO/)
  assert.ok(
    spy.events.some(e => e.op === 'sync:error' && e.path === journalTarget && e.code === 'EIO'),
    'WAL recovery must still invoke FileHandle.sync() on an already-readable journal row',
  )
  assert.equal(existsSync(pendingTarget), true, 'pending.json must remain when recovery syncFile still fails')
  assert.equal(spy.events.some(e => e.op === 'unlink' && e.path === pendingTarget), false)

  // Step 3: once sync succeeds, recovery rewrites the existing row bytes at their
  // offset and syncs journal.jsonl BEFORE unlinking pending.json without duplicating the row.
  failJournalSyncFile = false
  spy.clear()
  const okRecall = await tool('bot_recall', { query: 'Survive journal sync EIO' }, 'b2')
  assert.match(okRecall, /Survive journal sync EIO/)
  const rewriteIdx = spy.events.findIndex(e => e.op === 'fh:write' && e.path === journalTarget)
  const recoverySyncDoneIdx = findIndexAfter(spy.events, rewriteIdx, e => e.op === 'sync:done' && e.path === journalTarget)
  const unlinkPendingIdx = spy.events.findIndex(e => e.op === 'unlink' && e.path === pendingTarget)
  assert.ok(rewriteIdx >= 0, 'recovery must rewrite existing journal row bytes in place to re-dirty page cache on Linux')
  assert.ok(recoverySyncDoneIdx > rewriteIdx && unlinkPendingIdx > recoverySyncDoneIdx, 'journal rewrite + FileHandle.sync() must complete before unlinking pending.json')
  if (process.platform !== 'win32') {
    const dirSyncIdx = findIndexAfter(spy.events, recoverySyncDoneIdx, e => e.op === 'sync:done' && e.path === memoryDir)
    assert.ok(dirSyncIdx > recoverySyncDoneIdx && dirSyncIdx < unlinkPendingIdx, 'journal dir must sync before unlinking pending.json')
  }
  assert.equal(existsSync(pendingTarget), false, 'pending.json must be removed once journal sync succeeds')
  const rows = readFileSync(journalTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, 1, 'recovery must not write a duplicate journal row')
})

test('memory.js WAL non-zero truncate step flushes via FileHandle.sync before clearing pending.json (including size-matched replay)', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-truncate-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  await tool('bot_recall', {}, 'b2')

  const memoryDir = join(home, 'memory')
  const botDir = join(memoryDir, 'bots', 'b2')
  mkdirSync(botDir, { recursive: true })
  const retiredPath = join(botDir, 'retired.jsonl')
  const keepLine = `${JSON.stringify({ id: 'keep-1', line: '- Keep me' })}\n`
  const dropLine = `${JSON.stringify({ id: 'drop-2', line: '- Drop me' })}\n`
  writeFileSync(retiredPath, keepLine + dropLine, 'utf8')
  const targetOffset = Buffer.byteLength(keepLine, 'utf8')
  assert.ok(targetOffset > 0)

  const pendingTarget = join(memoryDir, PENDING_FILE)
  const journalTarget = join(memoryDir, 'journal.jsonl')
  writeFileSync(pendingTarget, JSON.stringify(pendingRecord({
    id: 'undo-truncate-1',
    time: '2026-12-06T00:00:00.000Z',
    op: 'undo',
    scope: 'bot:b2',
    steps: [{ action: 'truncate', path: 'bots/b2/retired.jsonl', offset: targetOffset }],
    row: { op: 'undo', scope: 'bot:b2', actor: 'user', actorName: 'user', batch: 'b1' },
  })))

  let failTruncateSync = true
  const spy = await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      if (failTruncateSync && path === retiredPath) {
        throw Object.assign(new Error('simulated truncate sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // Phase 1: truncate shrinks retired.jsonl to targetOffset, then fh.sync() fails with EIO -> pending.json stays.
  const firstReply = await tool('bot_recall', {}, 'b2')
  assert.match(firstReply, /simulated truncate sync EIO/)
  assert.equal(readFileSync(retiredPath, 'utf8'), keepLine, 'truncate updated file size to targetOffset')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === retiredPath && e.code === 'EIO'))
  assert.equal(existsSync(pendingTarget), true, 'pending.json must remain when truncate fh.sync() fails')
  assert.equal(existsSync(journalTarget), false, 'journal must not record row while truncate sync failed')

  // Phase 2: replay when file size ALREADY equals targetOffset must STILL call fh.sync() before journal & unlink.
  failTruncateSync = false
  spy.clear()
  const secondReply = await tool('bot_recall', {}, 'b2')
  assert.doesNotMatch(secondReply, /simulated truncate sync EIO/)
  const openIdx = spy.events.findIndex(e => e.op === 'open' && e.path === retiredPath && e.flags === 'r+')
  const syncDoneIdx = findIndexAfter(spy.events, openIdx, e => e.op === 'sync:done' && e.path === retiredPath)
  const journalAppendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === journalTarget)
  const unlinkPendingIdx = spy.events.findIndex(e => e.op === 'unlink' && e.path === pendingTarget)
  assert.ok(openIdx >= 0 && syncDoneIdx > openIdx, 'replay truncate must still open r+ and complete fh.sync() even when size already matches')
  assert.ok(journalAppendIdx > syncDoneIdx && unlinkPendingIdx > journalAppendIdx, 'truncate fh.sync() must complete before journal write and pending.json unlink')
  assert.equal(existsSync(pendingTarget), false, 'pending.json must be cleared after successful truncate sync and journal commit')
  assert.equal(readFileSync(retiredPath, 'utf8'), keepLine)
})

test('memory.js WAL recovery enforces pending.json + memoryDir durability barrier BEFORE executing step mutations', { skip: process.platform === 'win32' ? 'syncDir is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-wal-barrier-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  await tool('bot_recall', {}, 'b2')

  const memoryDir = join(home, 'memory')
  const pendingTarget = join(memoryDir, PENDING_FILE)
  const botDir = join(memoryDir, 'bots', 'b2')
  const topicTarget = join(botDir, 'walbarrier.md')
  const journalTarget = join(memoryDir, 'journal.jsonl')

  let failMemoryDirSync = true
  const spy = await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      if (failMemoryDirSync && path === memoryDir) {
        throw Object.assign(new Error('simulated pending publish syncDir EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // Phase 1: publish() renames pending.json into place, then syncDir(memoryDir) fails with EIO.
  await assert.rejects(
    () => tool('bot_remember', { text: 'Enforce WAL barrier before replay', topic: 'walbarrier' }, 'b2'),
    error => /EIO|simulated pending publish syncDir EIO/.test(String(error?.message ?? error)),
  )
  assert.equal(existsSync(pendingTarget), true, 'pending.json exists in page cache after publish syncDir EIO')
  assert.equal(existsSync(topicTarget), false, 'step target must not be written before pending.json dir sync succeeds')
  assert.equal(existsSync(journalTarget), false, 'journal must not be written before pending.json dir sync succeeds')

  const isMemoryMutation = (e) => {
    if (!['writeFile', 'rename', 'renameSync', 'appendFile', 'unlink', 'truncate'].includes(e.op)) return false
    const target = e.dst ?? e.path ?? ''
    return target === memoryDir || target.startsWith(`${memoryDir}/`) || target.startsWith(`${memoryDir}\\`)
  }

  // Phase 2: recovery while syncDir(memoryDir) STILL fails with EIO must sync pending.json, fail on memoryDir, and perform ZERO step mutations.
  spy.clear()
  const failedRecall = await tool('bot_recall', { query: 'Enforce WAL barrier' }, 'b2')
  assert.match(failedRecall, /simulated pending publish syncDir EIO/)
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === pendingTarget), 'recovery must sync pending.json file')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === memoryDir && e.code === 'EIO'), 'recovery must attempt syncDir(memoryDir)')
  assert.equal(spy.events.some(isMemoryMutation), false, 'recovery must not mutate any memory files while WAL barrier fails')
  assert.equal(existsSync(topicTarget), false)
  assert.equal(existsSync(pendingTarget), true)

  // Phase 3: once syncDir(memoryDir) succeeds, recovery syncs pending.json + memoryDir BEFORE any step write/rename/journal mutation.
  failMemoryDirSync = false
  spy.clear()
  const okRecall = await tool('bot_recall', { query: 'Enforce WAL barrier' }, 'b2')
  assert.match(okRecall, /Enforce WAL barrier before replay/)

  const pendingFileSyncIdx = spy.events.findIndex(e => e.op === 'sync:done' && e.path === pendingTarget)
  const pendingDirSyncIdx = findIndexAfter(spy.events, pendingFileSyncIdx, e => e.op === 'sync:done' && e.path === memoryDir)
  const firstMutationIdx = spy.events.findIndex(isMemoryMutation)
  assert.ok(pendingFileSyncIdx >= 0, 'recovery must complete syncFile(pending.json)')
  assert.ok(pendingDirSyncIdx > pendingFileSyncIdx, 'recovery must complete syncDir(memoryDir) after syncFile(pending.json)')
  assert.ok(firstMutationIdx > pendingDirSyncIdx, 'recovery must finish pending.json + memoryDir barrier strictly before any memory file mutation')
  assert.equal(existsSync(pendingTarget), false)
  assert.equal(existsSync(topicTarget), true)
})

test('memory.js publish() syncs both memory/ and its parent directory even when .seen created memory/ first', { skip: process.platform === 'win32' ? 'syncDir is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-publish-parent-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  // Pre-create memory/ (as freshMemoryView/.seen does) without syncing home.
  const memoryDir = join(home, 'memory')
  mkdirSync(memoryDir, { recursive: true })
  const pendingTarget = join(memoryDir, PENDING_FILE)
  const topicTarget = join(memoryDir, 'bots', 'b2', 'parentsync.md')

  const spy = await spyFs(cleanup, home)
  const reply = await tool('bot_remember', { text: 'Sync parent dir on normal publish', topic: 'parentsync' }, 'b2')
  assert.match(reply, /Saved/i)

  const pendingRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === pendingTarget)
  const topicRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === topicTarget)
  const memSyncIdx = findIndexAfter(spy.events, pendingRenameIdx, e => e.op === 'sync:done' && e.path === memoryDir)
  const parentSyncIdx = findIndexAfter(spy.events, pendingRenameIdx, e => e.op === 'sync:done' && e.path === home)
  assert.ok(pendingRenameIdx >= 0 && topicRenameIdx > pendingRenameIdx)
  assert.ok(memSyncIdx > pendingRenameIdx && memSyncIdx < topicRenameIdx, 'publish() must sync memory/ before applySteps()')
  assert.ok(parentSyncIdx > pendingRenameIdx && parentSyncIdx < topicRenameIdx, 'publish() must sync dirname(memory/) before applySteps() even when memory/ already existed')
  assert.equal(existsSync(pendingTarget), false)
})

test('memory.js WAL replay syncs all ancestor directories under memoryRoot even when mkdir returns undefined', { skip: process.platform === 'win32' ? 'syncDir is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-ancestors-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  await tool('bot_recall', {}, 'b2')

  const memoryDir = join(home, 'memory')
  const botsDir = join(memoryDir, 'bots')
  const botDir = join(botsDir, 'b2')
  const pendingTarget = join(memoryDir, PENDING_FILE)
  const journalTarget = join(memoryDir, 'journal.jsonl')

  let failBotsDirSync = true
  const spy = await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      if (failBotsDirSync && path === botsDir) {
        throw Object.assign(new Error('simulated bots ancestor syncDir EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // Phase 1: initial write creates memory/bots/b2, writes step files, and fails with EIO on syncDir(memory/bots).
  await assert.rejects(
    () => tool('bot_remember', { text: 'Sync every ancestor on replay', topic: 'ancestors' }, 'b2'),
    error => /EIO|simulated bots ancestor syncDir EIO/.test(String(error?.message ?? error)),
  )
  assert.equal(existsSync(botDir), true, 'memory/bots/b2 already exists in page cache so replay mkdir will return undefined')
  assert.equal(existsSync(pendingTarget), true, 'pending.json must remain when ancestor syncDir fails')
  assert.equal(existsSync(journalTarget), false, 'journal must not be written when ancestor syncDir fails')

  // Phase 2: replay while syncDir(memory/bots) STILL fails must STILL try syncDir(memory/bots) and refuse to clear pending.json.
  spy.clear()
  const failedRecall = await tool('bot_recall', { query: 'Sync every ancestor' }, 'b2')
  assert.match(failedRecall, /simulated bots ancestor syncDir EIO/)
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === botsDir && e.code === 'EIO'), 'replay must still sync memory/bots even though mkdir returned undefined')
  assert.equal(existsSync(pendingTarget), true)
  assert.equal(spy.events.some(e => e.op === 'unlink' && e.path === pendingTarget), false)

  // Phase 3: once syncDir(memory/bots) succeeds, replay syncs b2, bots, and memory BEFORE journal append and pending.json unlink.
  failBotsDirSync = false
  spy.clear()
  const okRecall = await tool('bot_recall', { query: 'Sync every ancestor' }, 'b2')
  assert.match(okRecall, /Sync every ancestor on replay/)

  const topicRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === join(botDir, 'ancestors.md'))
  const journalAppendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === journalTarget)
  const unlinkPendingIdx = spy.events.findIndex(e => e.op === 'unlink' && e.path === pendingTarget)
  const b2SyncIdx = findIndexAfter(spy.events, topicRenameIdx, e => e.op === 'sync:done' && e.path === botDir)
  const botsSyncIdx = findIndexAfter(spy.events, topicRenameIdx, e => e.op === 'sync:done' && e.path === botsDir)
  const memSyncIdx = findIndexAfter(spy.events, topicRenameIdx, e => e.op === 'sync:done' && e.path === memoryDir)
  assert.ok(topicRenameIdx >= 0 && journalAppendIdx > topicRenameIdx && unlinkPendingIdx > journalAppendIdx)
  assert.ok(b2SyncIdx > topicRenameIdx && b2SyncIdx < journalAppendIdx, 'replay must sync memory/bots/b2 before journal append')
  assert.ok(botsSyncIdx > topicRenameIdx && botsSyncIdx < journalAppendIdx, 'replay must sync memory/bots before journal append')
  assert.ok(memSyncIdx > topicRenameIdx && memSyncIdx < journalAppendIdx, 'replay must sync memory root before journal append')
  assert.equal(existsSync(pendingTarget), false)
})

test('memory.js journalRow syncs journal.torn and its directory BEFORE truncating a torn journal.jsonl', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-torn-journal-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const memoryDir = join(home, 'memory')
  mkdirSync(memoryDir, { recursive: true })
  const journalTarget = join(memoryDir, 'journal.jsonl')
  const tornTarget = join(memoryDir, 'journal.torn')
  const pendingTarget = join(memoryDir, PENDING_FILE)
  const validLine = `${JSON.stringify({ id: 'prev-1', time: '2026-12-06T00:00:00.000Z', op: 'add', scope: 'bot:b2' })}\n`
  const tornLine = '{"id":"half-written","op":"add","scope":"bot:b2"'
  writeFileSync(journalTarget, validLine + tornLine, 'utf8')

  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  await tool('bot_recall', {}, 'b2')

  let sawTornAppend = false
  let failTornDirSync = process.platform !== 'win32'
  const spy = await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      if (failTornDirSync && sawTornAppend && path === memoryDir) {
        failTornDirSync = false
        throw Object.assign(new Error('simulated torn dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })
  const origAppend = fsp.appendFile
  fsp.appendFile = async (path, data, options) => {
    const res = await origAppend(path, data, options)
    if (String(path) === tornTarget) sawTornAppend = true
    return res
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.appendFile = origAppend
    syncBuiltinESMExports()
  })

  if (process.platform !== 'win32') {
    // Phase 1: syncDir(dirname(torn)) fails with EIO -> journal.jsonl must NOT be truncated yet!
    await assert.rejects(
      () => tool('bot_remember', { text: 'Preserve torn line before truncate', topic: 'torntest' }, 'b2'),
      error => /EIO|simulated torn dir sync EIO/.test(String(error?.message ?? error)),
    )
    assert.equal(existsSync(tornTarget), true, 'journal.torn was written before syncDir failed')
    assert.equal(readFileSync(journalTarget, 'utf8'), validLine + tornLine, 'journal.jsonl must NOT be truncated when syncDir(dirname(torn)) fails')
    assert.equal(spy.events.some(e => e.op === 'truncate' && e.path === journalTarget), false)
    assert.equal(existsSync(pendingTarget), true)

    // Phase 2: recovery completes torn sync + dir sync BEFORE truncating journal.jsonl.
    spy.clear()
    const okRecall = await tool('bot_recall', { query: 'Preserve torn line' }, 'b2')
    assert.match(okRecall, /Preserve torn line before truncate/)
  } else {
    const reply = await tool('bot_remember', { text: 'Preserve torn line before truncate', topic: 'torntest' }, 'b2')
    assert.match(reply, /Saved/i)
  }

  const tornAppendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === tornTarget)
  const tornSyncDoneIdx = findIndexAfter(spy.events, tornAppendIdx, e => e.op === 'sync:done')
  const truncateIdx = spy.events.findIndex(e => e.op === 'truncate' && e.path === journalTarget)
  const journalAppendIdx = findIndexAfter(spy.events, truncateIdx, e => e.op === 'appendFile' && e.path === journalTarget)
  assert.ok(tornAppendIdx >= 0, 'expected appendFile on journal.torn')
  assert.equal(spy.events[tornAppendIdx].flush, true, 'journal.torn append must pass flush: true')
  assert.ok(tornSyncDoneIdx > tornAppendIdx && truncateIdx > tornSyncDoneIdx, 'journal.torn FileHandle.sync() must complete before truncating journal.jsonl')
  if (process.platform !== 'win32') {
    const tornDirSyncIdx = findIndexAfter(spy.events, tornSyncDoneIdx, e => e.op === 'sync:done' && e.path === memoryDir)
    assert.ok(tornDirSyncIdx > tornSyncDoneIdx && tornDirSyncIdx < truncateIdx, 'dirname(journal.torn) must sync after journal.torn flush and before truncating journal.jsonl')
  }
  assert.ok(journalAppendIdx > truncateIdx, 'new journal row must append after truncating torn tail')
  assert.match(readFileSync(tornTarget, 'utf8'), /half-written/)
  const finalRows = readFileSync(journalTarget, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(finalRows.length, 2)
  assert.equal(existsSync(pendingTarget), false)
})

test('browser/session.js completes FileHandle.sync on cookies.json temp file before rename on close', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-flush-cookies-')
  const cookieFile = join(dir, 'cookies.json')
  const page = new EventEmitter()
  let closed = false
  Object.assign(page, {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => 'https://example.test/',
    title: async () => 'Example',
    close: async () => { closed = true; page.emit('close') },
  })
  const context = new EventEmitter()
  context.pages = () => [page]
  context.cookies = async () => [{ name: 'sid', value: 'cookie-val', domain: 'example.test', path: '/', expires: 2_000_000_000 }]
  context.close = async () => {}

  const session = createSession({
    context, page, botId: 'b1', userDataDir: dir,
    cookieFile, downloadDir: async () => dir,
  })
  const spy = await spyFs(cleanup, dir)
  await session.close()

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${cookieFile}.`) && e.path.endsWith('.partial'))
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const renameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === cookieFile)
  assert.ok(writeIdx >= 0 && syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'cookies.json FileHandle.sync() must complete before rename')
  assert.equal(spy.events[writeIdx].flush, true)
  assert.equal(spy.events[writeIdx].flag, 'wx')
  assert.equal(spy.events[writeIdx].mode, 0o600)

  const parsed = JSON.parse(readFileSync(cookieFile, 'utf8'))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].name, 'sid')
  assert.equal(parsed[0].value, 'cookie-val')
})

test('learning.js completes FileHandle.sync for both learning/state.json and AGENTS.md before rename', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-learning-home-')
  const projectRaw = cleanup.dir('ds-bot-flush-learning-proj-')
  mkdirSync(join(projectRaw, '.git'))
  const folder = realpathSync(projectRaw)

  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const ownChat = [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this rule.' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  ]
  const replies = [
    JSON.stringify({ action: 'none', reason: 'no skill' }),
    JSON.stringify({ action: 'edit', edits: [{ op: 'add', after: '', text: '# Project\n- Flush before rename.', why: 'Repeated guidance.' }] }),
  ]

  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
      async* stream() {
        const text = replies.shift() ?? ''
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            seq: 12,
            requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }),
          },
        },
      }),
      selectModel: async () => {},
      page: async () => ({ records: ownChat, hasMore: false }),
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return origRegister(options) }

  const rt = createRuntime(ctx, {
    home,
    memoryReviewDelayMs: 60_000,
    learningTimes: { minTurnMs: 0, idleMs: 0, intervalMs: 0, tickMs: 100_000 },
  })
  cleanup.dispose(() => ctx.dispose())
  await rt.load()

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const spy = await spyFs(cleanup, home)
  ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await rt.learningRun()

  const learningPath = join(home, 'learning', 'state.json')
  const stateWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${learningPath}.`) && e.path.endsWith('.tmp'))
  const stateSyncDoneIdx = findIndexAfter(spy.events, stateWriteIdx, e => e.op === 'sync:done')
  const stateRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === learningPath)
  assert.ok(stateWriteIdx >= 0 && stateSyncDoneIdx > stateWriteIdx && stateRenameIdx > stateSyncDoneIdx, 'learning/state.json FileHandle.sync() must complete before rename')
  assert.equal(spy.events[stateWriteIdx].flush, true)

  const stateRes = await call('state')
  const proposal = stateRes.value.learning.b2[0]
  assert.ok(proposal, 'expected AGENTS.md proposal')

  const answer = await call('learning-answer', { id: proposal.id, approve: true })
  assert.equal(answer.value.applied, true)

  // learning.js keys and writes AGENTS.md by the folder canonicalized through
  // rt.real — the promises realpath, which on Windows goes through the native
  // binding (GetFinalPathNameByHandleW) and expands 8.3 aliases such as
  // `RUNNER~1` in os.tmpdir(), while fs.realpathSync uses the purely lexical JS
  // resolver and keeps them. Any path both sides derive the same way on POSIX
  // therefore still compares unequal on Windows when the test uses realpathSync.
  // Canonicalize the expectation through the same rt.real the host uses, so the
  // spy events match the exact byte string of the path that was written.
  const agentsPath = join(await rt.real(folder), 'AGENTS.md')
  const agentsWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${agentsPath}.`) && e.path.endsWith('.tmp'))
  const agentsSyncDoneIdx = findIndexAfter(spy.events, agentsWriteIdx, e => e.op === 'sync:done')
  const agentsRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === agentsPath)
  assert.ok(agentsWriteIdx >= 0 && agentsSyncDoneIdx > agentsWriteIdx && agentsRenameIdx > agentsSyncDoneIdx, 'AGENTS.md FileHandle.sync() must complete before rename')
  assert.equal(spy.events[agentsWriteIdx].flush, true)
  assert.equal(readFileSync(join(folder, 'AGENTS.md'), 'utf8'), '# Project\n- Flush before rename.\n')
})

test('secret-refs.js publishes .salt via flushed temp + exclusive link + syncDir, and flushes ref handles and sync shell files', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-flush-secretrefs-')
  const refs = createSecretRefs({ home, warn: () => {} })
  cleanup.dispose(() => refs.dispose())

  const spy = await spyFs(cleanup, home)
  const secretVal = `ref-val-${randomBytes(8).toString('hex')}`
  const handle = await refs.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'req-1', value: secretVal })

  const refsDir = join(home, 'secret-refs')
  const saltPath = join(refsDir, '.salt')
  const saltTempWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${saltPath}.`) && e.path.endsWith('.partial'))
  const saltSyncDoneIdx = findIndexAfter(spy.events, saltTempWriteIdx, e => e.op === 'sync:done')
  const saltLinkIdx = spy.events.findIndex(e => e.op === 'link' && e.dst === saltPath)
  assert.ok(saltTempWriteIdx >= 0 && saltSyncDoneIdx > saltTempWriteIdx && saltLinkIdx > saltSyncDoneIdx, '.salt temp FileHandle.sync() must complete before link')
  assert.equal(spy.events[saltTempWriteIdx].flush, true)
  assert.equal(spy.events[saltTempWriteIdx].flag, 'wx')
  assert.equal(spy.events[saltTempWriteIdx].mode, 0o600)
  if (process.platform !== 'win32') {
    const saltDirSyncIdx = findIndexAfter(spy.events, saltLinkIdx, e => e.op === 'sync:done' && e.path === refsDir)
    const homeDirSyncIdx = findIndexAfter(spy.events, saltLinkIdx, e => e.op === 'sync:done' && e.path === home)
    assert.ok(saltDirSyncIdx > saltLinkIdx, '.salt dir must sync after link')
    assert.ok(homeDirSyncIdx > saltLinkIdx, 'secret-refs parent dir must sync after link')
  }
  assert.equal(readdirSync(refsDir).some(name => name.endsWith('.partial')), false, '.salt temp file must be unlinked in finally')

  const refWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.json.') && e.path.endsWith('.partial'))
  const refSyncDoneIdx = findIndexAfter(spy.events, refWriteIdx, e => e.op === 'sync:done')
  const refRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst.startsWith(refsDir) && e.dst.endsWith('.json'))
  assert.ok(refWriteIdx >= 0 && refSyncDoneIdx > refWriteIdx && refRenameIdx > refSyncDoneIdx, 'secret-ref temp FileHandle.sync() must complete before rename')
  assert.equal(spy.events[refWriteIdx].flush, true)
  if (process.platform !== 'win32') {
    const saltDirSyncIdx = findIndexAfter(spy.events, saltLinkIdx, e => e.op === 'sync:done' && e.path === refsDir)
    const homeDirSyncIdx = findIndexAfter(spy.events, saltLinkIdx, e => e.op === 'sync:done' && e.path === home)
    assert.ok(saltDirSyncIdx < refWriteIdx && homeDirSyncIdx < refWriteIdx, '.salt dir and parent dir sync must finish before issuing ref')
  }

  // Real consume round-trip.
  const consumed = await refs.consumeRef(handle, { botId: 'b2' })
  assert.equal(consumed, secretVal)

  // Synchronous shell secret file write path.
  const beforeSyncCount = spy.fsyncSyncCount()
  const shellVal = `sh-val-${randomBytes(8).toString('hex')}`
  const shellPath = refs.ensureShellFileSync('b2', 'API_TOKEN', shellVal)
  const shellWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${shellPath}.`) && e.path.endsWith('.partial'))
  const shellFsyncIdx = findIndexAfter(spy.events, shellWriteIdx, e => e.op === 'fsyncSync:done')
  const shellRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === shellPath)
  assert.ok(shellWriteIdx >= 0 && shellFsyncIdx > shellWriteIdx && shellRenameIdx > shellFsyncIdx, 'sync shell secret file must complete fsyncSync before renameSync')
  assert.equal(spy.events[shellWriteIdx].flush, true)
  assert.equal(spy.events[shellWriteIdx].isBuffer, true)
  assert.equal(spy.events[shellWriteIdx].flag, 'wx')
  assert.equal(spy.events[shellWriteIdx].mode, 0o600)
  assert.ok(spy.fsyncSyncCount() > beforeSyncCount, 'sync shell secret file write must invoke fsyncSync')
  assert.equal(readFileSync(shellPath, 'utf8'), shellVal)
})

test('secret-refs.js .salt handles concurrent EEXIST race and EXDEV/ENOTSUP link fallback cleanly', async (t) => {
  const cleanup = createCleanup(t)

  // Case 1: concurrent creator wins the race (link throws EEXIST) -> adopts winning .salt and unlinks temp.
  const homeRace = cleanup.dir('ds-bot-salt-race-')
  const refsRace = createSecretRefs({ home: homeRace, warn: () => {} })
  cleanup.dispose(() => refsRace.dispose())
  const raceRefsDir = join(homeRace, 'secret-refs')
  const raceSaltPath = join(raceRefsDir, '.salt')
  const winnerSalt = randomBytes(32)

  const spy = await spyFs(cleanup, homeRace)
  const origLinkRace = fsp.link
  fsp.link = async (src, dst) => {
    if (String(dst) === raceSaltPath) {
      writeFileSync(raceSaltPath, winnerSalt, { mode: 0o600 })
      throw Object.assign(new Error('file exists'), { code: 'EEXIST' })
    }
    return origLinkRace(src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.link = origLinkRace
    syncBuiltinESMExports()
  })

  await refsRace.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'race-1', value: 'secret-a' })
  assert.deepEqual(readFileSync(raceSaltPath), winnerSalt, 'must adopt the winning concurrent .salt')
  assert.equal(readdirSync(raceRefsDir).some(name => name.endsWith('.partial')), false, 'losing temp file must be unlinked')
  const raceRefWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.json.') && e.path.endsWith('.partial'))
  const raceSaltFileSyncIdx = spy.events.findIndex(e => e.op === 'sync:done' && e.path === raceSaltPath)
  assert.ok(raceSaltFileSyncIdx >= 0 && raceSaltFileSyncIdx < raceRefWriteIdx, 'EEXIST adoption path must syncFile(.salt) before writing ref')
  if (process.platform !== 'win32') {
    const raceDirSyncIdx = findIndexAfter(spy.events, raceSaltFileSyncIdx, e => e.op === 'sync:done' && e.path === raceRefsDir)
    const raceParentSyncIdx = findIndexAfter(spy.events, raceSaltFileSyncIdx, e => e.op === 'sync:done' && e.path === homeRace)
    assert.ok(raceDirSyncIdx > raceSaltFileSyncIdx && raceDirSyncIdx < raceRefWriteIdx, 'EEXIST adoption path must syncDir(secret-refs) before writing ref')
    assert.ok(raceParentSyncIdx > raceSaltFileSyncIdx && raceParentSyncIdx < raceRefWriteIdx, 'EEXIST adoption path must syncDir(parent) before writing ref')
  }

  // Case 2: filesystem does not support hard links (ENOTSUP) -> falls back to flushed wx write + syncDir, unlinks temp.
  const homeFallback = cleanup.dir('ds-bot-salt-fallback-')
  const refsFallback = createSecretRefs({ home: homeFallback, warn: () => {} })
  cleanup.dispose(() => refsFallback.dispose())
  const fbRefsDir = join(homeFallback, 'secret-refs')
  const fbSaltPath = join(fbRefsDir, '.salt')

  fsp.link = async (src, dst) => {
    if (String(dst) === fbSaltPath) {
      throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
    }
    return origLinkRace(src, dst)
  }
  syncBuiltinESMExports()
  spy.clear()

  await refsFallback.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'fb-1', value: 'secret-b' })
  const fallbackWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path === fbSaltPath && e.flag === 'wx' && e.flush === true)
  const fallbackSyncIdx = findIndexAfter(spy.events, fallbackWriteIdx, e => e.op === 'sync:done')
  assert.ok(fallbackWriteIdx >= 0 && fallbackSyncIdx > fallbackWriteIdx, 'ENOTSUP fallback must run writeFileFlushed(wx) and complete FileHandle.sync()')
  if (process.platform !== 'win32') {
    const dirSyncIdx = findIndexAfter(spy.events, fallbackSyncIdx, e => e.op === 'sync:done' && e.path === fbRefsDir)
    assert.ok(dirSyncIdx > fallbackSyncIdx, 'ENOTSUP fallback must sync parent dir')
  }
  assert.equal(readFileSync(fbSaltPath).length, 32)
  assert.equal(readdirSync(fbRefsDir).some(name => name.endsWith('.partial')), false, 'temp file must be unlinked in finally even on link fallback')
})

test('secret-refs.js enforces .salt durability barrier on retry after link succeeds and syncDir returns EIO', { skip: process.platform === 'win32' ? 'syncDir is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-salt-eio-')
  const refs = createSecretRefs({ home, warn: () => {} })
  cleanup.dispose(() => refs.dispose())

  const refsDir = join(home, 'secret-refs')
  const saltPath = join(refsDir, '.salt')

  let failSaltDirSync = true
  const spy = await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      if (failSaltDirSync && path === refsDir) {
        throw Object.assign(new Error('simulated salt syncDir EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // Phase 1: link(temp, .salt) succeeds, then syncDir(secret-refs) fails with EIO -> no ref issued.
  await assert.rejects(
    () => refs.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'eio-1', value: 'secret-retry' }),
    { code: 'EIO' },
  )
  assert.equal(existsSync(saltPath), true, '.salt exists in page cache after link')
  assert.equal(readFileSync(saltPath).length, 32)
  assert.equal(readdirSync(refsDir).some(name => name.endsWith('.json')), false, 'no ref file may be written when .salt syncDir fails')
  assert.equal(readdirSync(refsDir).some(name => name.endsWith('.partial')), false, 'temp file must be cleaned up on syncDir failure')

  // Phase 2: retry while syncDir(secret-refs) STILL fails -> existing-.salt read path must still run syncFile + syncDir and fail without issuing a ref.
  spy.clear()
  await assert.rejects(
    () => refs.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'eio-1', value: 'secret-retry' }),
    { code: 'EIO' },
  )
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === saltPath), 'retry must run syncFile(.salt) even on existing-.salt path')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === refsDir && e.code === 'EIO'), 'retry must run syncDir(secret-refs) even on existing-.salt path')
  assert.equal(readdirSync(refsDir).some(name => name.endsWith('.json')), false, 'retry must not issue a ref while .salt syncDir still fails')

  // Phase 3: once syncDir succeeds, retry completes syncFile(.salt) + syncDir(secret-refs) + syncDir(home) BEFORE writing ref .json.
  failSaltDirSync = false
  spy.clear()
  const ref = await refs.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'eio-1', value: 'secret-retry' })

  const saltFileSyncIdx = spy.events.findIndex(e => e.op === 'sync:done' && e.path === saltPath)
  const saltDirSyncIdx = findIndexAfter(spy.events, saltFileSyncIdx, e => e.op === 'sync:done' && e.path === refsDir)
  const parentDirSyncIdx = findIndexAfter(spy.events, saltFileSyncIdx, e => e.op === 'sync:done' && e.path === home)
  const refWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.json.') && e.path.endsWith('.partial'))
  assert.ok(saltFileSyncIdx >= 0, 'retry must complete syncFile(.salt)')
  assert.ok(saltDirSyncIdx > saltFileSyncIdx && saltDirSyncIdx < refWriteIdx, 'retry must complete syncDir(secret-refs) before issuing ref')
  assert.ok(parentDirSyncIdx > saltFileSyncIdx && parentDirSyncIdx < refWriteIdx, 'retry must complete syncDir(parent) before issuing ref')

  const consumed = await refs.consumeRef(ref, { botId: 'b2' })
  assert.equal(consumed, 'secret-retry')
})
