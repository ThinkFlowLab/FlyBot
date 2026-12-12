// Shared fs spy/injection harness for the crash-durability tests
// (core-state-durability.test.js, im-cursor-durability.test.js).
// Patches the same module objects the modules under test import, then refreshes
// the builtin ESM named exports so `import { open } from 'node:fs/promises'` in
// files.js sees the patched function (the established pattern of
// atomic-write-flush.test.js and store.test.js).
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const EIO = () => Object.assign(new Error('injected io error'), { code: 'EIO' })

// Node's test runner executes multiple t.after() hooks in FIFO registration order.
// Keep all teardown in a single t.after() so disposers run first, fs spies restore
// second, and temp directories are removed last. Every phase runs inside
// try/finally: a disposer that throws must never leak the global fs hooks or skip
// the temp cleanup behind it, and the first failure is rethrown after everything
// ran so the test still reports it.
export function createCleanup(t) {
  const disposers = []
  const spies = []
  const dirs = []
  t.after(async () => {
    let firstError
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try { await disposers[i]() } catch (error) { firstError ??= error }
    }
    for (let i = spies.length - 1; i >= 0; i -= 1) {
      try { spies[i]() } catch (error) { firstError ??= error }
    }
    for (let i = dirs.length - 1; i >= 0; i -= 1) {
      try { rmSync(dirs[i], { recursive: true, force: true, maxRetries: 5 }) } catch (error) { firstError ??= error }
    }
    if (firstError !== undefined) throw firstError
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

let cachedFhProto = null
async function getFileHandleProto(dir) {
  if (cachedFhProto !== null) return cachedFhProto
  const probe = join(dir, `.fh-probe-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const fh = await fsp.open(probe, 'w')
  cachedFhProto = Object.getPrototypeOf(fh)
  await fh.close()
  rmSync(probe, { force: true })
  return cachedFhProto
}

// Records file-system events and offers injection points:
//  - `onDirSync(fn)`: runs inside FileHandle.sync when the handle is open on any
//    path (the async syncDir path of store.js / im runtime writes).
//  - `onSyncOpen(path, flags)`: may throw for sync fs.openSync calls (the
//    syncDirSync path of phone.js / cloud-auth.js / handoffs.js).
//  - `onWriteFileSync(path)`: runs AFTER the real writeFileSync, so the temp
//    file genuinely exists when the hook throws (pre-publish failure cleanup
//    tests verify the leftover removal honestly).
//  - `onRenameSync(src, dst)`: runs BEFORE the real renameSync (publish-failure
//    injection with the temp file already on disk).
//  - `onRename(src, dst)`: runs AFTER the real async rename resolved (the exact
//    post-publish race window: the file is at its target, nothing else ran).
//  - `onStat(path)`: may throw for async fsp.stat and FileHandle.stat calls
//    (temp-stat failure tests) — store.js stamps the published file through
//    `fh.stat()` on a handle of the temp file.
// Sync directory flushes are recorded with their resolved path as `fsyncSync`
// events, so tests assert the real fsyncSync call, not just the directory open.
export async function spyFs(cleanup, probeDir) {
  const events = []
  const fhProto = await getFileHandleProto(probeDir)
  const handlePaths = new WeakMap()
  const fdPaths = new Map()

  const origOpen = fsp.open
  const origRename = fsp.rename
  const origWriteFile = fsp.writeFile
  const origStat = fsp.stat
  const origFhSync = fhProto.sync
  const origFhStat = fhProto.stat
  const origFhWriteFile = fhProto.writeFile
  const origOpenSync = fs.openSync
  const origCloseSync = fs.closeSync
  const origWriteFileSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = fs.fsyncSync
  const origMkdirSync = fs.mkdirSync

  const hooks = {
    dirSync: null,
    syncOpen: null,
    writeFileSync: null,
    renameSync: null,
    rename: null,
    stat: null,
    mkdirSync: null,
  }

  fsp.open = async (path, flags, mode) => {
    const fh = await origOpen(path, flags, mode)
    handlePaths.set(fh, String(path))
    return fh
  }
  fsp.rename = async (src, dst) => {
    const result = await origRename(src, dst)
    // Record completion AFTER origRename finishes so ordering assertions compare
    // against a genuinely completed atomic publish, before the post-rename hook.
    events.push({ op: 'rename', src: String(src), dst: String(dst) })
    if (hooks.rename !== null) await hooks.rename(String(src), String(dst))
    return result
  }
  fsp.writeFile = async (path, data, options) => {
    events.push({
      op: 'writeFile',
      path: String(path),
      flush: typeof options === 'object' && options?.flush === true,
      body: typeof data === 'string' ? data : (Buffer.isBuffer(data) ? data.toString('utf8') : undefined),
    })
    return origWriteFile(path, data, options)
  }
  fhProto.writeFile = async function (data, options) {
    const path = handlePaths.get(this)
    events.push({
      op: 'writeFile',
      path,
      flush: typeof options === 'object' && options?.flush === true,
      body: typeof data === 'string' ? data : (Buffer.isBuffer(data) ? data.toString('utf8') : undefined),
    })
    return origFhWriteFile.call(this, data, options)
  }
  fsp.stat = async (path, options) => {
    if (hooks.stat !== null) hooks.stat(String(path))
    return origStat(path, options)
  }
  fhProto.stat = async function (...args) {
    const path = handlePaths.get(this)
    if (hooks.stat !== null && path !== undefined) hooks.stat(path)
    return origFhStat.apply(this, args)
  }
  fhProto.sync = async function (...args) {
    const path = handlePaths.get(this)
    if (hooks.dirSync !== null && path !== undefined) await hooks.dirSync(path)
    const result = await origFhSync.apply(this, args)
    // Record completion AFTER origFhSync succeeds so ordering assertions prove
    // the real OS fsync finished before subsequent writes begin.
    events.push({ op: 'fsync', path })
    return result
  }
  fs.openSync = function (path, flags, mode) {
    const p = String(path)
    if (hooks.syncOpen !== null) hooks.syncOpen(p, flags)
    const fd = origOpenSync.call(this, path, flags, mode)
    fdPaths.set(fd, p)
    events.push({ op: 'openSync', path: p, flags })
    return fd
  }
  fs.closeSync = function (fd) {
    fdPaths.delete(fd)
    return origCloseSync.call(this, fd)
  }
  fs.writeFileSync = function (path, data, options) {
    const p = String(path)
    const result = origWriteFileSync.call(this, path, data, options)
    events.push({
      op: 'writeFileSync',
      path: p,
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
      mode: typeof options === 'object' ? options?.mode : undefined,
    })
    // The hook runs after the real write on purpose: a pre-publish failure
    // injected here leaves the temp file genuinely on disk, so cleanup tests
    // prove the leftover is removed instead of passing vacuously on a file
    // that never existed.
    if (hooks.writeFileSync !== null) hooks.writeFileSync(p)
    return result
  }
  fs.renameSync = function (src, dst) {
    if (hooks.renameSync !== null) hooks.renameSync(String(src), String(dst))
    events.push({ op: 'renameSync', src: String(src), dst: String(dst) })
    return origRenameSync.call(this, src, dst)
  }
  fs.fsyncSync = function (fd) {
    const result = origFsyncSync.call(this, fd)
    events.push({ op: 'fsyncSync', fd, path: fdPaths.get(fd) })
    return result
  }
  fs.mkdirSync = function (path, options) {
    if (hooks.mkdirSync !== null) return hooks.mkdirSync(String(path), options, origMkdirSync)
    return origMkdirSync.call(this, path, options)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fhProto.sync = origFhSync
    fhProto.stat = origFhStat
    fhProto.writeFile = origFhWriteFile
    fsp.open = origOpen
    fsp.rename = origRename
    fsp.writeFile = origWriteFile
    fsp.stat = origStat
    fs.openSync = origOpenSync
    fs.closeSync = origCloseSync
    fs.writeFileSync = origWriteFileSync
    fs.renameSync = origRenameSync
    fs.fsyncSync = origFsyncSync
    fs.mkdirSync = origMkdirSync
    syncBuiltinESMExports()
  })
  return {
    events,
    clear: () => { events.length = 0 },
    setOnDirSync: fn => { hooks.dirSync = fn },
    setOnSyncOpen: fn => { hooks.syncOpen = fn },
    setOnWriteFileSync: fn => { hooks.writeFileSync = fn },
    setOnRenameSync: fn => { hooks.renameSync = fn },
    setOnRename: fn => { hooks.rename = fn },
    setOnStat: fn => { hooks.stat = fn },
    setOnMkdirSync: fn => { hooks.mkdirSync = fn },
  }
}

// The order of durable publication for the synchronous small-file writers
// (phone.json, cloud-auth.json, handoff-results): the temp write flushes its
// bytes, the atomic rename publishes, then the directory fsync covers the
// rename's entry. The flushed-write and atomic-rename legs hold on every
// platform; the directory fsync is POSIX-only (syncDirSync is a documented
// no-op on Windows), so its assertions are the caller's win32-gated part.
export function assertPublishOrder(events, { tmpSuffix, target, dir, syncOp }) {
  const writeIdx = events.findIndex(e => e.op === 'writeFileSync' && e.path.endsWith(tmpSuffix))
  assert.ok(writeIdx !== -1, `a flushed temp write for ${target} must happen (writeFileSync on *${tmpSuffix})`)
  assert.equal(events[writeIdx].flush, true, 'the temp write flushes its bytes before the rename publishes them')
  const renameIdx = events.findIndex((e, i) => i > writeIdx && e.op === 'renameSync' && e.dst === target)
  assert.ok(renameIdx !== -1, `the temp file must be atomically renamed onto ${target}`)
  let dirOpenIdx = -1
  let dirFsyncIdx = -1
  if (process.platform !== 'win32') {
    dirOpenIdx = events.findIndex((e, i) => i > renameIdx && e.op === 'openSync' && e.path === dir && syncOp(e))
    assert.ok(dirOpenIdx !== -1, `the directory ${dir} must be opened for an fsync after the rename`)
    dirFsyncIdx = events.findIndex((e, i) => i > renameIdx && e.op === 'fsyncSync' && e.path === dir)
    assert.ok(dirFsyncIdx !== -1, `the directory ${dir} must be fsynced (a real fsyncSync call) after the rename`)
  }
  return { writeIdx, renameIdx, dirOpenIdx, dirFsyncIdx }
}

export async function settle(check, timeout = 4000, label = 'condition') {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(check(), `timed out waiting for ${label}`)
}

// POSIX-only durability-injection tests skip on Windows, where directory fsync
// is a documented platform no-op: the injected failure can never fire there.
// The cross-platform legs of the same behaviors (flushed writes, atomic
// renames, disconnects) stay covered by the unskipped tests.
export const skipOnWindows = process.platform === 'win32' ? 'directory fsync is a documented no-op on Windows' : false
