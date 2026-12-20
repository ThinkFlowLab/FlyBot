// Crash-durability contract tests for the ledger (Sprint #10, track S10-4).
// These tests spy on the real filesystem layer and assert ordering contracts:
//
//   1. createExclusiveSync/Async: the temp file's fsync completes before the
//      link/rename publishes it, and a directory fsync completes after publishing.
//      The sync path must hand writeFileSync a Buffer because Node 22/24's UTF-8
//      string fast path (`binding.writeFileUtf8`) silently skips fsyncSync even
//      when `flush: true` is passed.
//   2. append(): the line write fsyncs before the write resolves, so what
//      flush()/written() confirm has actually reached the disk.
//   3. Whole-book rewrites (prepend/mergeRecords): temp fsync before rename,
//      directory fsync after rename.
//   4. syncDir/syncDirSync: EACCES/EPERM propagate on POSIX, unsupported-fsync
//      platforms degrade safely, Windows is a no-op.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { install, bookFile, parseBook } from '../src/host/ledger.js'
import { syncDir, syncDirRequiredSync, syncDirSync, syncFile, writeFileFlushedSync } from '../src/host/files.js'

const cjsFs = createRequire(import.meta.url)('node:fs')

// Node's test runner executes multiple t.after() hooks in FIFO registration order.
// Keep all teardown in a single t.after() so fs spies restore before the temp
// directories are removed.
function createCleanup(t) {
  const spies = []
  const dirs = []
  t.after(() => {
    for (let i = spies.length - 1; i >= 0; i -= 1) spies[i]()
    for (let i = dirs.length - 1; i >= 0; i -= 1) rmSync(dirs[i], { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    restore: fn => { spies.push(fn) },
    dir: prefix => {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
  }
}

const host = (t, cleanup, { home, readOnly } = {}) => {
  const warnings = []
  const rt = { home: home ?? cleanup.dir('ds-bot-ledger-dur-'), readOnly: () => readOnly?.(), warn: (...args) => warnings.push(args) }
  install(rt)
  return { rt, warnings, file: book => join(rt.home, 'ledger', bookFile(book)), dir: join(rt.home, 'ledger') }
}

let cachedFhProto = null
async function fileHandleProto(dir) {
  if (cachedFhProto !== null) return cachedFhProto
  const probe = join(dir, `.fh-probe-${process.pid}`)
  const fh = await fsp.open(probe, 'w')
  cachedFhProto = Object.getPrototypeOf(fh)
  await fh.close()
  rmSync(probe, { force: true })
  return cachedFhProto
}

// Spies on the real fs layer (no fake filesystem): every operation passes through,
// and events record the order in which writes, fsyncs, links, renames, and directory
// fsyncs actually complete. Keyed by FileHandle object and by fd because Node 22/24
// reuse raw fds quickly.
async function spyFs(cleanup, probeDir, { onSync, onOpen, onWrite, onStat, onTruncate, onMkdir, onUnlink } = {}) {
  const events = []
  const fhProto = await fileHandleProto(probeDir)
  const handlePaths = new WeakMap()
  const fdPaths = new Map()

  const origOpen = fsp.open
  const origWriteFile = fsp.writeFile
  const origAppendFile = fsp.appendFile
  const origRename = fsp.rename
  const origLink = fsp.link
  const origMkdir = fsp.mkdir
  const origUnlink = fsp.unlink
  const origOpenSync = cjsFs.openSync
  const origCloseSync = cjsFs.closeSync
  const origFsyncSync = cjsFs.fsyncSync
  const origWriteFileSync = cjsFs.writeFileSync
  const origRenameSync = cjsFs.renameSync
  const origLinkSync = cjsFs.linkSync
  const origFhSync = fhProto.sync
  const origFhWrite = fhProto.write
  const origFhStat = fhProto.stat
  const origFhTruncate = fhProto.truncate

  fsp.open = async (path, flags, mode) => {
    const p = String(path)
    events.push({ op: 'open', path: p, flags })
    const fh = onOpen !== undefined
      ? await onOpen({ path: p, flags, mode, origOpen: () => origOpen(path, flags, mode) })
      : await origOpen(path, flags, mode)
    handlePaths.set(fh, p)
    const origClose = fh.close
    if (typeof origClose === 'function') {
      fh.close = async function (...args) {
        handlePaths.delete(this)
        return origClose.apply(this, args)
      }
    }
    return fh
  }
  fhProto.write = async function (buffer, offset, length, position) {
    const path = handlePaths.get(this)
    events.push({ op: 'fh:write', path, offset: position, length })
    if (onWrite !== undefined) {
      return await onWrite({
        path,
        handle: this,
        buffer,
        offset,
        length,
        position,
        origWrite: (b = buffer, o = offset, l = length, pos = position) => origFhWrite.call(this, b, o, l, pos),
      })
    }
    return origFhWrite.call(this, buffer, offset, length, position)
  }
  fhProto.stat = async function (...args) {
    const path = handlePaths.get(this)
    events.push({ op: 'fh:stat', path })
    if (onStat !== undefined) {
      return await onStat({ path, handle: this, origStat: () => origFhStat.apply(this, args) })
    }
    return origFhStat.apply(this, args)
  }
  fhProto.truncate = async function (len) {
    const path = handlePaths.get(this)
    events.push({ op: 'fh:truncate', path, len })
    if (onTruncate !== undefined) {
      return await onTruncate({ path, handle: this, len, origTruncate: (n = len) => origFhTruncate.call(this, n) })
    }
    return origFhTruncate.call(this, len)
  }
  fhProto.sync = async function (...args) {
    const path = handlePaths.get(this)
    events.push({ op: 'sync:start', path })
    try {
      const result = onSync !== undefined
        ? await onSync({ path, handle: this, origSync: () => origFhSync.apply(this, args) })
        : await origFhSync.apply(this, args)
      events.push({ op: 'sync:done', path })
      return result
    } catch (error) {
      events.push({ op: 'sync:error', path, code: error?.code })
      throw error
    }
  }
  fsp.mkdir = async (path, options) => {
    const p = String(path)
    events.push({ op: 'mkdir', path: p })
    const result = onMkdir !== undefined
      ? await onMkdir({ path: p, options, origMkdir: () => origMkdir(path, options) })
      : await origMkdir(path, options)
    events.push({ op: 'mkdir:done', path: p, created: result })
    return result
  }
  fsp.unlink = async (path) => {
    const p = String(path)
    events.push({ op: 'unlink', path: p })
    const result = onUnlink !== undefined
      ? await onUnlink({ path: p, origUnlink: () => origUnlink(path) })
      : await origUnlink(path)
    events.push({ op: 'unlink:done', path: p })
    return result
  }
  fsp.writeFile = async (path, data, options) => {
    const p = String(path)
    events.push({
      op: 'writeFile',
      path: p,
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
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
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
    })
    const result = await origAppendFile(path, data, options)
    events.push({ op: 'appendFile:done', path: p })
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
  cjsFs.writeFileSync = function (path, data, options) {
    events.push({
      op: 'writeFileSync',
      path: String(path),
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
    })
    return origWriteFileSync.call(this, path, data, options)
  }
  cjsFs.openSync = function (path, flags, mode) {
    const fd = origOpenSync.call(this, path, flags, mode)
    fdPaths.set(fd, String(path))
    events.push({ op: 'openSync', path: String(path), flags, fd })
    return fd
  }
  cjsFs.closeSync = function (fd) {
    fdPaths.delete(fd)
    return origCloseSync.call(this, fd)
  }
  cjsFs.fsyncSync = function (fd) {
    const result = origFsyncSync.call(this, fd)
    events.push({ op: 'fsyncSync:done', path: fdPaths.get(fd), fd })
    return result
  }
  cjsFs.renameSync = function (src, dst) {
    events.push({ op: 'renameSync', src: String(src), dst: String(dst) })
    return origRenameSync.call(this, src, dst)
  }
  cjsFs.linkSync = function (src, dst) {
    events.push({ op: 'linkSync', src: String(src), dst: String(dst) })
    return origLinkSync.call(this, src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fhProto.sync = origFhSync
    fhProto.write = origFhWrite
    fhProto.stat = origFhStat
    fhProto.truncate = origFhTruncate
    fsp.open = origOpen
    fsp.mkdir = origMkdir
    fsp.unlink = origUnlink
    fsp.writeFile = origWriteFile
    fsp.appendFile = origAppendFile
    fsp.rename = origRename
    fsp.link = origLink
    cjsFs.writeFileSync = origWriteFileSync
    cjsFs.openSync = origOpenSync
    cjsFs.closeSync = origCloseSync
    cjsFs.fsyncSync = origFsyncSync
    cjsFs.renameSync = origRenameSync
    cjsFs.linkSync = origLinkSync
    syncBuiltinESMExports()
  })
  return { events, clear: () => { events.length = 0 } }
}

function findIndexAfter(events, startIdx, predicate) {
  for (let i = startIdx + 1; i < events.length; i += 1) {
    if (predicate(events[i])) return i
  }
  return -1
}

test('sync import createExclusiveSync: temp write is a flushed Buffer, fsyncSync precedes linkSync, directory fsyncSync follows it', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('pair-', () => [{ seq: 1, id: 'imp-1', text: 'from before' }])

  const spy = await spyFs(cleanup, rt.home)
  assert.deepEqual(rt.ledger.records('pair-r1').map(record => record.id), ['imp-1'])

  const target = file('pair-r1')
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFileSync for the import')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write must pass flush: true')
  assert.equal(spy.events[writeIdx].isBuffer, true, 'the temp write must hand writeFileSync a Buffer: Node 22/24 writeFileUtf8 skips fsyncSync for strings even with flush: true')
  const fsyncIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'fsyncSync:done')
  const linkIdx = spy.events.findIndex(e => e.op === 'linkSync' && e.dst === target)
  assert.ok(fsyncIdx > writeIdx && linkIdx > fsyncIdx, 'fsyncSync of the temp file must complete before linkSync publishes the book')
  const dirFsyncIdx = findIndexAfter(spy.events, linkIdx, e => e.op === 'fsyncSync:done' && e.path === dir)
  assert.ok(dirFsyncIdx > linkIdx, 'the ledger directory must be fsynced after linkSync publishes the book')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.id), ['imp-1'])
})

test('async import createExclusiveAsync: temp FileHandle.sync precedes link, directory fsync follows it', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'from before' }])

  const spy = await spyFs(cleanup, rt.home)
  const entry = await rt.ledger.openAsync('legacy-r1')
  assert.deepEqual(entry.records.map(record => record.text), ['from before'])

  const target = file('legacy-r1')
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFile for the import')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write must pass flush: true')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const writeDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'writeFile:done' && e.path === spy.events[writeIdx].path)
  const linkIdx = spy.events.findIndex(e => e.op === 'link' && e.dst === target)
  assert.ok(syncDoneIdx > writeIdx && syncDoneIdx < writeDoneIdx, 'FileHandle.sync() must complete before the flushed writeFile resolves')
  assert.ok(linkIdx > syncDoneIdx, 'the temp file fsync must complete before link publishes the book')
  const dirSyncIdx = findIndexAfter(spy.events, linkIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > linkIdx, 'the ledger directory must be fsynced after link publishes the book')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.text), ['from before'])
})

test('append: every line write fsyncs via a single FileHandle before resolving, and creating the book fsyncs its directory', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const h = host(t, cleanup)
  const { rt, file, dir } = h
  const home = rt.home
  const target = file('group-r1')

  const spy = await spyFs(cleanup, rt.home)
  rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  await rt.ledger.written('group-r1')

  const createOpenIdx = spy.events.findIndex(e => e.op === 'open' && e.path === target && e.flags === 'wx+')
  assert.ok(createOpenIdx >= 0, 'expected atomic wx+ open when creating a new book')
  const writeIdx = findIndexAfter(spy.events, createOpenIdx, e => e.op === 'fh:write' && e.path === target)
  assert.ok(writeIdx > createOpenIdx, 'expected FileHandle.write on the opened book handle')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done' && e.path === target)
  assert.ok(syncDoneIdx > writeIdx, 'FileHandle.sync() must complete after writing the line, before written() resolves')

  // The first append creates the book file itself: the ledger directory must fsync
  // after the file fsync, and the parent directory must fsync the ledger/ entry before it.
  const homeSyncIdx = spy.events.findIndex(e => e.op === 'sync:done' && e.path === home)
  const dirSyncIdx = findIndexAfter(spy.events, syncDoneIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(homeSyncIdx >= 0 && homeSyncIdx < createOpenIdx, 'the parent directory must fsync the ledger/ entry before creating the book file')
  assert.ok(dirSyncIdx > syncDoneIdx, 'the ledger directory must fsync after the append creates and syncs the book file')

  // A second append to the existing file opens r+, writes and fsyncs the data, and
  // needs no extra directory fsync (no new directory entry).
  spy.clear()
  rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await rt.ledger.written('group-r1')
  const secondOpenIdx = spy.events.findIndex(e => e.op === 'open' && e.path === target && e.flags === 'r+')
  assert.ok(secondOpenIdx >= 0, 'expected r+ open when appending to an existing book')
  const secondWriteIdx = findIndexAfter(spy.events, secondOpenIdx, e => e.op === 'fh:write' && e.path === target)
  const secondSyncIdx = findIndexAfter(spy.events, secondWriteIdx, e => e.op === 'sync:done' && e.path === target)
  assert.ok(secondWriteIdx > secondOpenIdx && secondSyncIdx > secondWriteIdx, 'every append must fsync before resolving, not only the first')
  assert.equal(spy.events.some(e => e.op === 'sync:done' && e.path === dir), false, 'appending to an existing file must not pay a directory fsync')

  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 2])
})

test('prepend rewrite: temp FileHandle.sync precedes rename, directory fsync follows rename', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  await rt.ledger.flush('group-r1')

  const target = file('group-r1')
  const spy = await spyFs(cleanup, rt.home)
  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 1)
  await rt.ledger.flush('group-r1')

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFile for the rewrite')
  assert.equal(spy.events[writeIdx].flush, true, 'the rewrite temp write must pass flush: true')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const renameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === target)
  const renameDoneIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'rename:done' && e.dst === target)
  assert.ok(syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the temp FileHandle.sync() must complete before the rename publishes the rewrite')
  const dirSyncIdx = findIndexAfter(spy.events, renameDoneIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(renameDoneIdx > renameIdx && dirSyncIdx > renameDoneIdx, 'the ledger directory must fsync after the rename before flush() resolves')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 3])
})

test('mergeRecords rewrite: temp FileHandle.sync precedes rename, directory fsync follows rename before true returns', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'secret' })
  await rt.ledger.flush('pair-a-b')

  const target = file('pair-a-b')
  const spy = await spyFs(cleanup, rt.home)
  const merged = await rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, text: 'scrubbed' }))
  assert.equal(merged, true)

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFile for the merge rewrite')
  assert.equal(spy.events[writeIdx].flush, true, 'the merge temp write must pass flush: true')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  // mergeRecords publishes with replaceFile's synchronous rename (sync: true) so the
  // memory commit rides the rename atomically.
  const renameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === target)
  assert.ok(syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the temp FileHandle.sync() must complete before the rename publishes the merge')
  const dirSyncIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > renameIdx, 'the ledger directory must fsync after the rename before mergeRecords confirms durability with true')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.text), ['scrubbed'])
})

test('the import fallback rename path fsyncs the directory after publishing (link unsupported)', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'fallback import' }])

  const spy = await spyFs(cleanup, rt.home)
  const origLink = fsp.link
  fsp.link = async () => {
    throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.link = origLink
    syncBuiltinESMExports()
  })

  const entry = await rt.ledger.openAsync('legacy-r2')
  assert.deepEqual(entry.records.map(record => record.text), ['fallback import'])

  const target = file('legacy-r2')
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  // The fallback publishes with replaceFile's synchronous rename (sync: true) so the
  // re-validation of the target's absence rides the same zero-yield window as the rename.
  const renameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === target)
  assert.ok(writeIdx >= 0 && syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the fallback rename path must still fsync the temp file before publishing')
  const dirSyncIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > renameIdx, 'the fallback rename path must fsync the ledger directory after publishing')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.text), ['fallback import'])
})

// When the append lands but the directory fsync of its new file entry fails, the write
// must still reject (durability is unconfirmed) while memory keeps the record: rolling
// it back would diverge memory from disk and a resend would write the line twice.
test('append keeps memory consistent with disk when the directory fsync after the create fails', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-r1')

  let failDirSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the write must reject while the new file entry is not confirmed durable')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === dir && e.code === 'EIO'), 'the directory fsync was attempted')
  assert.deepEqual(rt.ledger.records('group-r1').map(record => record.seq), [1], 'memory must keep the record that is on disk')

  // A resend dedupes by nothing (append has no dedupe), so the contract is proven by
  // what is on disk after the retry: exactly one copy of the line.
  failDirSync = false
  await rt.ledger.flush('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1], 'the line must not be written twice')
})

test('prepend keeps memory consistent with disk when the directory fsync after the rename fails', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  await rt.ledger.flush('group-r1')
  const target = file('group-r1')

  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 1)
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the rewrite must reject while the rename entry is not confirmed durable')
  assert.deepEqual(rt.ledger.records('group-r1').map(record => record.seq), [1, 3], 'memory must keep the rewrite that is on disk')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 3], 'the rename published the rewrite')

  // A retry dedupes by seq: the rewrite converges instead of doubling, and once the
  // directory fsync succeeds the write resolves.
  failDirSync = false
  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 0, 'the prepended seq is already there')
  await rt.ledger.flush('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 3], 'no record may be written twice')
})

test('writeFileFlushedSync converts strings to a Buffer and completes fsyncSync before returning', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-wffs-')
  const spy = await spyFs(cleanup, dir)
  const target = join(dir, 'out.txt')
  writeFileFlushedSync(target, 'a string payload', 'utf8')

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path === target)
  assert.ok(writeIdx >= 0)
  assert.equal(spy.events[writeIdx].isBuffer, true, 'string input must reach writeFileSync as a Buffer so Node 22/24 cannot skip fsyncSync')
  assert.equal(spy.events[writeIdx].flush, true)
  const fsyncIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'fsyncSync:done')
  assert.ok(fsyncIdx > writeIdx, 'fsyncSync must actually run for the write')
  assert.equal(readFileSync(target, 'utf8'), 'a string payload')
})

test('syncDirSync propagates real errors, tolerates unsupported-fsync platforms, and is a no-op on Windows', (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-sds-')

  // Real success path on POSIX; a no-op on Windows.
  syncDirSync(dir)

  if (process.platform !== 'win32') {
    // A missing directory is a real error and must propagate.
    assert.throws(() => syncDirSync(join(dir, 'missing')), { code: 'ENOENT' })

    // Fault injection: openSync failing with EACCES/EPERM must propagate, as must EROFS
    // (the volume can no longer accept the owed flush — durability is lost, not absent)
    // and EBADF (an invalid descriptor is a caller bug, never a platform limitation),
    // while platforms that cannot fsync a directory (EINVAL/ENOSYS/ENOTSUP/EOPNOTSUPP/
    // EISDIR) degrade to the file-data flush alone.
    const origOpenSync = cjsFs.openSync
    for (const code of ['EACCES', 'EPERM', 'EROFS', 'EBADF']) {
      cjsFs.openSync = function () { throw Object.assign(new Error('denied'), { code }) }
      syncBuiltinESMExports()
      assert.throws(() => syncDirSync(dir), { code }, `${code} from open must propagate`)
    }
    for (const code of ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']) {
      cjsFs.openSync = function () { throw Object.assign(new Error('unsupported'), { code }) }
      syncBuiltinESMExports()
      syncDirSync(dir) // must not throw
    }
    cjsFs.openSync = origOpenSync
    syncBuiltinESMExports()

    // The same split applies when the failure surfaces at fsync time instead of open.
    const origFsyncSync = cjsFs.fsyncSync
    for (const code of ['EROFS', 'EBADF', 'EIO']) {
      cjsFs.fsyncSync = function () { throw Object.assign(new Error('failing fsync'), { code }) }
      syncBuiltinESMExports()
      assert.throws(() => syncDirSync(dir), { code }, `${code} from fsync must propagate`)
    }
    cjsFs.fsyncSync = origFsyncSync
    syncBuiltinESMExports()

    // Unsupported codes at fsync time are tolerated.
    const origFsyncSyncForDegrade = cjsFs.fsyncSync
    cjsFs.fsyncSync = function () { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) }
    syncBuiltinESMExports()
    syncDirSync(dir) // must not throw
    cjsFs.fsyncSync = origFsyncSyncForDegrade
    syncBuiltinESMExports()
  }

  // Windows: directory fsync cannot be implemented, so the helper is a no-op even for
  // paths that do not exist — it must never throw or even attempt the open.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    syncDirSync(join(dir, 'missing-on-purpose'))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('syncDirRequiredSync codes real errors and unsupported-fsync platforms as EDURABILITY, and only degrades on Windows', (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-sdrs-')

  // The success path proves durability and returns true on POSIX; on Windows
  // the documented degradation returns false without throwing.
  assert.equal(syncDirRequiredSync(dir), process.platform !== 'win32')

  if (process.platform !== 'win32') {
    // A real open failure (ENOENT here) is an EDURABILITY-coded barrier
    // failure — never a naked ENOENT a caller could mistake for an ordinary
    // lookup miss.
    assert.throws(
      () => syncDirRequiredSync(join(dir, 'missing')),
      (error) => error?.code === 'EDURABILITY' && error?.durable === false && error?.cause?.code === 'ENOENT',
      'a real error is wrapped into the EDURABILITY barrier failure with its cause kept',
    )

    // A POSIX filesystem that cannot even attempt the fsync (EINVAL) is the
    // one divergence from the lenient helper: tolerated there, a failure of
    // the strict barrier here.
    const origOpenSync = cjsFs.openSync
    cjsFs.openSync = function () { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) }
    syncBuiltinESMExports()
    assert.throws(
      () => syncDirRequiredSync(dir),
      (error) => error?.code === 'EDURABILITY' && error?.durable === false,
      'an unfsyncable directory fails the strict barrier instead of passing degraded',
    )
    cjsFs.openSync = origOpenSync
    syncBuiltinESMExports()

    // A real fsync failure propagates wrapped as well.
    const origFsyncSync = cjsFs.fsyncSync
    cjsFs.fsyncSync = function () { throw Object.assign(new Error('failing fsync'), { code: 'EIO' }) }
    syncBuiltinESMExports()
    assert.throws(
      () => syncDirRequiredSync(dir),
      (error) => error?.code === 'EDURABILITY' && error?.durable === false && error?.cause?.code === 'EIO',
      'EIO from the fsync itself is an EDURABILITY barrier failure with its cause kept',
    )
    cjsFs.fsyncSync = origFsyncSync
    syncBuiltinESMExports()
  }

  // Windows: the barrier degrades to the documented no-op exactly like the
  // lenient helper — false, never a throw, even for paths that do not exist.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    assert.equal(syncDirRequiredSync(join(dir, 'missing-on-purpose')), false)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('async syncDir propagates real errors, tolerates unsupported-fsync platforms, and is a no-op on Windows', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-sd-')

  await syncDir(dir)

  if (process.platform !== 'win32') {
    await assert.rejects(syncDir(join(dir, 'missing')), { code: 'ENOENT' })

    const origOpen = fsp.open
    for (const code of ['EACCES', 'EPERM', 'EROFS', 'EBADF']) {
      fsp.open = async () => { throw Object.assign(new Error('denied'), { code }) }
      syncBuiltinESMExports()
      await assert.rejects(syncDir(dir), { code }, `${code} from open must propagate`)
    }
    for (const code of ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']) {
      fsp.open = async () => { throw Object.assign(new Error('unsupported'), { code }) }
      syncBuiltinESMExports()
      await syncDir(dir) // must not throw
    }
    fsp.open = origOpen
    syncBuiltinESMExports()

    // Failures at fsync time follow the same split: real errors (EIO, and EROFS/EBADF
    // which mean lost durability or a caller bug) propagate; unsupported tolerated.
    const probe = join(dir, '.fh-proto-probe')
    const fh = await fsp.open(probe, 'w')
    const proto = Object.getPrototypeOf(fh)
    await fh.close()
    rmSync(probe, { force: true })
    const origSync = proto.sync
    for (const code of ['EIO', 'EROFS', 'EBADF']) {
      proto.sync = async function () { throw Object.assign(new Error('failing fsync'), { code }) }
      await assert.rejects(syncDir(dir), { code }, `${code} from FileHandle.sync must propagate`)
    }
    proto.sync = async function () { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) }
    await syncDir(dir) // must not throw
    proto.sync = origSync
  }

  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    await syncDir(join(dir, 'missing-on-purpose'))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

// ---------------------------------------------------------------------------
// Fault-injection contracts (Sprint #11, track S11-2 R1): real filesystem, real
// spies — no fake filesystem. Each test injects one failure into one fsync and
// asserts the durability barrier behavior around it.

// The mkdir chain barrier is instance-level: when creating the ledger directory
// cannot be confirmed durable, a write to another book must not publish into it
// either, and the write's retry completes once the barrier can be paid.
test('a failed mkdir chain fsync blocks writes to every book until it is paid', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const home = rt.home
  const target = file('group-r1')

  let failHomeSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failHomeSync && path === home) {
        throw Object.assign(new Error('simulated parent dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // The first append creates the ledger directory: the parent fsync of its entry
  // fails, so the write must not touch the disk at all — the record rolls back.
  rt.ledger.append('group-r1', { seq: 1, id: 'w1', text: 'one' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the write must fail while the mkdir chain is unconfirmed')
  assert.deepEqual(rt.ledger.records('group-r1'), [], 'nothing published, so memory holds nothing')
  assert.equal(existsSync(target), false, 'no bytes may be written while the directory chain is unconfirmed')

  // A different book must not bypass the unpaid barrier either.
  rt.ledger.append('group-r2', { seq: 1, id: 'w2', text: 'two' })
  await assert.rejects(rt.ledger.written('group-r2'), { code: 'EIO' }, 'the barrier is instance-level, not per-book')
  assert.equal(existsSync(file('group-r2')), false)

  // Once the parent fsync can complete, the very same writes go through on retry.
  failHomeSync = false
  rt.ledger.append('group-r1', { seq: 1, id: 'w1', text: 'one' })
  rt.ledger.append('group-r2', { seq: 1, id: 'w2', text: 'two' })
  await rt.ledger.written('group-r1')
  await rt.ledger.written('group-r2')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.id), ['w1'])
  assert.deepEqual(parseBook(readFileSync(file('group-r2'), 'utf8')).map(record => record.id), ['w2'])
})

// Real pre-syscall FileHandle.sync() failure: the complete line lands in the file
// via FileHandle.write(), then FileHandle.sync() throws EIO BEFORE reaching the OS.
// Memory keeps the record (rolling back would write it twice), and resending the same
// record object re-confirms via syncFile + syncDir without writing a second copy.
test('an append whose FileHandle.sync() fails before flushing re-confirms on resend without writing twice', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-r1')

  let failFileSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failFileSync && path === target) {
        // Throw BEFORE origSync() executes so the real fsync never ran.
        throw Object.assign(new Error('simulated pre-syscall fh.sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const record = { seq: 1, text: 'one' }
  rt.ledger.append('group-r1', record)
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the write must reject while FileHandle.sync() fails')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === target && e.code === 'EIO'))
  assert.equal(spy.events.some(e => e.op === 'sync:done' && e.path === target), false, 'real fsync must not have completed before the injected failure')
  assert.deepEqual(rt.ledger.records('group-r1').map(row => row.seq), [1], 'memory keeps the record that is fully on disk')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1], 'the complete line is in the file')

  // While fileSyncPending is unpaid, flush() and written() must ALSO reject.
  await assert.rejects(rt.ledger.flush('group-r1'), { code: 'EIO' }, 'flush() must enforce pendingFileSync')
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'written() must enforce pendingFileSync')

  // The resend dedupes by the record's identity: it runs syncFile + syncDir and writes nothing.
  failFileSync = false
  spy.clear()
  rt.ledger.append('group-r1', record)
  await rt.ledger.written('group-r1')
  assert.equal(spy.events.some(e => e.op === 'fh:write' && e.path === target), false, 'resend must not write a second copy')
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === target), 'resend must complete syncFile on the book')
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === dir), 'resend must complete syncDir on the ledger directory')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1], 'the line must not be written twice')
  assert.deepEqual(rt.ledger.records('group-r1').map(row => row.seq), [1], 'memory must not hold the record twice')

  // A later append writes behind it normally.
  rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1, 2])
})

// A partially written line is cut back on the SAME FileHandle to what the file held
// before the append, and fsynced, so the resend starts clean instead of building on torn bytes.
test('a partially written append truncates and fsyncs the same FileHandle back to its pre-write length', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('group-r1')

  rt.ledger.append('group-r1', { seq: 1, text: 'kept' })
  await rt.ledger.written('group-r1')
  const preSize = readFileSync(target).length

  let sabotage = true
  const spy = await spyFs(cleanup, rt.home, {
    onWrite: async ({ path, buffer, offset, position, origWrite }) => {
      if (sabotage && path === target) {
        sabotage = false
        await origWrite(buffer, offset, 6, position)
        throw Object.assign(new Error('simulated partial write'), { code: 'EIO' })
      }
      return origWrite()
    },
  })

  rt.ledger.append('group-r1', { seq: 2, text: 'lost' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' })
  const truncIdx = spy.events.findIndex(e => e.op === 'fh:truncate' && e.path === target && e.len === preSize)
  const repairSyncIdx = findIndexAfter(spy.events, truncIdx, e => e.op === 'sync:done' && e.path === target)
  assert.ok(truncIdx >= 0 && repairSyncIdx > truncIdx, 'partial write must truncate to priorSize and fsync on the same FileHandle')
  assert.equal(readFileSync(target).length, preSize, 'the partial bytes are cut back to the pre-write length')
  assert.deepEqual(rt.ledger.records('group-r1').map(row => row.seq), [1], 'memory holds only what the disk has')

  rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1, 2], 'the resend writes cleanly behind the repaired tail')
})

// A directory-barrier failure after a merge rewrite is a write failure: the merge
// returns false, memory stays consistent with the published file, and the retry
// rewrites (idempotently) once the barrier can be paid.
test('mergeRecords returns false while the post-rename directory barrier is unpaid, true after retry', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'secret' })
  await rt.ledger.flush('pair-a-b')
  const target = file('pair-a-b')

  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const scrub = record => ({ ...record, text: record.text.replaceAll('secret', '[redacted]') })
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], scrub), false, 'the merge must report failure while the rename entry is unconfirmed')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(row => row.text), ['[redacted]'], 'memory stays consistent with the published rewrite')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.text), ['[redacted]'], 'the rename did publish')

  failDirSync = false
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], scrub), true, 'the retry confirms once the barrier is payable')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.text), ['[redacted]'], 'the retry does not double or re-scrub anything')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(row => row.text), ['[redacted]'])
})

// A dedupe short-circuit still reports durable records: it must pay the owed
// directory barrier first, and the wait for that payment is a window in which a
// drop() removes the book — the merge must then report failure, not success.
test('mergeRecords re-validates drop and lease after the directory barrier wait', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'one' })
  await rt.ledger.flush('pair-a-b')
  const target = file('pair-a-b')

  // Pause exactly one ledger-directory fsync so the merge sits inside the barrier wait.
  let pausedSync = null
  let releaseSync
  const gate = new Promise(resolve => { releaseSync = resolve })
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (pausedSync === null && path === dir) {
        pausedSync = path
        await gate
      }
      return origSync()
    },
  })

  const merging = rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, marked: true }))
  while (pausedSync === null) await delay(1)
  // The rewrite is published; its directory fsync is in flight. Dropping the book now
  // must win the race: the merge cannot confirm records of a dropped generation.
  rt.ledger.drop('pair-a-b')
  releaseSync()
  assert.equal(await merging, false, 'the merge must not report success after a concurrent drop()')
  await rt.ledger.flush('pair-a-b')
  assert.equal(existsSync(target), false, 'the dropped book file is gone')
})

// Import publication on filesystems without hardlinks: an EPERM raised by the
// directory fsync after publishing is a durability failure, never a sign that
// hardlinks are unsupported — no fallback lock file may appear.
test('a directory sync EPERM after import publication never triggers the hardlink fallback', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'from before' }])
  const target = file('legacy-r9')

  let failDirSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated dir sync EPERM'), { code: 'EPERM' })
      }
      return origSync()
    },
  })

  const entry = await rt.ledger.openAsync('legacy-r9')
  assert.equal(existsSync(`${target}.import.lock`), false, 'no fallback lock file may appear: EPERM from the directory fsync is not a missing-hardlink signal')
  assert.equal(spy.events.some(e => e.op === 'link' && e.dst === target), true, 'the hardlink itself was attempted and is the publication path')
  assert.equal(spy.events.some(e => e.op === 'linkSync' && e.dst === target), false)
  assert.equal(entry.records.length, 1, 'the recovery read what the hardlink published')
  failDirSync = false
})

// The EEXIST import race: while this host's import is linking its file, another
// writer publishes the book. The import observes the foreign publication, and
// confirmations must first pay the barrier it owes before reporting success.
test('an import losing the publication race pays the foreign entry barrier before written() succeeds', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('pair-r1')
  rt.ledger.importer('pair-', () => [{ seq: 1, id: 'mine', text: 'ours' }])

  // The foreign writer publishes the book exactly while this import links its own.
  const origLink = fsp.link
  let raced = false
  fsp.link = async (src, dst) => {
    if (!raced && String(dst) === target) {
      raced = true
      mkdirSync(dir, { recursive: true })
      writeFileSync(target, `${JSON.stringify({ seq: 1, id: 'foreign', text: 'theirs' })}\n`)
    }
    return origLink(src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.link = origLink
    syncBuiltinESMExports()
  })

  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const entry = await rt.ledger.openAsync('pair-r1')
  assert.deepEqual(entry.records.map(row => row.id), ['foreign'], 'the import observes the foreign book, not its own payload')
  assert.equal(readFileSync(target, 'utf8').includes('mine'), false, 'the foreign publication is never overwritten')

  // The foreign publication was never confirmed by anyone: written() must not succeed
  // while the barrier it owes cannot be paid.
  rt.ledger.append('pair-r1', { seq: 2, id: 'ours-2', text: 'appended' })
  await assert.rejects(rt.ledger.written('pair-r1'), { code: 'EIO' }, 'written() must not succeed before the owed barrier is paid')

  failDirSync = false
  rt.ledger.append('pair-r1', { seq: 2, id: 'ours-2', text: 'appended' })
  rt.ledger.append('pair-r1', { seq: 3, id: 'ours-3', text: 'again' })
  await rt.ledger.written('pair-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.id), ['foreign', 'ours-2', 'ours-3'])
})

// A dedupe-only merge (every incoming record already on disk) reports success only
// after the owed barrier is paid; while it cannot be paid, it reports failure.
test('a dedupe short-circuit merge pays the owed directory barrier before returning true', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'on disk' })
  await rt.ledger.flush('pair-a-b')

  // Owe a barrier: a first rewrite publishes its rename and then fails the directory fsync.
  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, v: 1 })), false, 'the rewrite reports failure while its barrier is unpaid')

  // While the barrier is unpaid even a merge that publishes nothing cannot say true.
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [{ seq: 1, id: 'c1', text: 'on disk' }]), false, 'dedupe short-circuit must not report success while the barrier is owed')
  failDirSync = false
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [{ seq: 1, id: 'c1', text: 'on disk' }]), true, 'once the barrier is payable the dedupe confirms')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(row => [row.id, row.v]), [['c1', 1]], 'the dedupe wrote nothing and kept the first rewrite')
})

// Very large books must survive the rewrite path: array construction uses loops,
// never spread argument lists, so 150k records do not throw RangeError.
test('a large merge rewrite builds its arrays without spread RangeError', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('pair-a-b')

  const count = 150_000
  const legacy = []
  for (let i = 1; i <= count; i += 1) legacy.push({ seq: i, id: `c${i}`, text: 'x' })
  const merged = await rt.ledger.mergeRecords('pair-a-b', legacy)
  assert.equal(merged, true)
  await rt.ledger.flush('pair-a-b')
  assert.equal(rt.ledger.records('pair-a-b').length, count)
  assert.equal(parseBook(readFileSync(target, 'utf8')).length, count)

  // A second merge over the same large book exercises the positional commit walk.
  const scrub = record => (record.seq === count ? { ...record, text: 'last' } : record)
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], scrub), true)
  assert.equal(rt.ledger.records('pair-a-b').length, count)
  assert.equal(rt.ledger.record('pair-a-b', count).text, 'last')
}, { timeout: 120_000 })

// ---------------------------------------------------------------------------
// R2 deterministic barrier & fault-injection contracts (Sprint #11, S11-2 R2)

// ① append open/stat EIO must NEVER mistake the error for ENOENT or truncate(0) an existing book.
test('R2-1: append stat/open EIO never truncates or wipes an existing book', async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('group-r1')
  rt.ledger.append('group-r1', { seq: 1, id: 'keep-1', text: 'precious history' })
  await rt.ledger.flush('group-r1')
  const beforeBytes = readFileSync(target, 'utf8')

  let failStat = true
  const spy = await spyFs(cleanup, rt.home, {
    onStat: async ({ path, origStat }) => {
      if (failStat && path === target) {
        throw Object.assign(new Error('simulated fh.stat EIO'), { code: 'EIO' })
      }
      return origStat()
    },
  })

  rt.ledger.append('group-r1', { seq: 2, id: 'fail-2', text: 'blocked' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' })
  assert.equal(spy.events.some(e => e.op === 'fh:truncate' && e.path === target), false, 'fh.stat EIO must never trigger truncate')
  assert.equal(readFileSync(target, 'utf8'), beforeBytes, 'existing ledger file must remain completely untouched')
  assert.deepEqual(rt.ledger.records('group-r1').map(r => r.id), ['keep-1'])

  // Also verify open('r+') EIO never falls through to wx+ creation or truncate.
  failStat = false
  spy.clear()
  let failOpen = true
  const origOpen = fsp.open
  fsp.open = async (path, flags, mode) => {
    if (failOpen && String(path) === target && flags === 'r+') {
      throw Object.assign(new Error('simulated open EIO'), { code: 'EIO' })
    }
    return origOpen(path, flags, mode)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.open = origOpen
    syncBuiltinESMExports()
  })

  rt.ledger.append('group-r1', { seq: 2, id: 'fail-open', text: 'blocked' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' })
  assert.equal(readFileSync(target, 'utf8'), beforeBytes, 'open EIO must never touch existing ledger bytes')

  failOpen = false
  rt.ledger.append('group-r1', { seq: 2, id: 'ok-2', text: 'after recovery' })
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.id), ['keep-1', 'ok-2'])
})

// Partial write repair failure marks `repairPending`, refuses blind appends until repair succeeds.
test('R2-1b: failed partial-write repair sets repairPending and blocks further appends until repaired', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('group-r1')
  rt.ledger.append('group-r1', { seq: 1, text: 'clean-1' })
  await rt.ledger.written('group-r1')
  const cleanSize = readFileSync(target).length

  let sabotageWrite = true
  let failTruncate = true
  await spyFs(cleanup, rt.home, {
    onWrite: async ({ path, buffer, offset, position, origWrite }) => {
      if (sabotageWrite && path === target) {
        sabotageWrite = false
        await origWrite(buffer, offset, 5, position)
        throw Object.assign(new Error('partial write EIO'), { code: 'EIO' })
      }
      return origWrite()
    },
    onTruncate: async ({ path, origTruncate }) => {
      if (failTruncate && path === target) {
        throw Object.assign(new Error('repair truncate EIO'), { code: 'EIO' })
      }
      return origTruncate()
    },
  })

  rt.ledger.append('group-r1', { seq: 2, text: 'torn' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' })
  assert.equal(readFileSync(target).length, cleanSize + 5, 'partial bytes still sit on disk while repair failed')

  // While repairPending is unresolved, flush() AND new appends must fail without writing more bytes.
  await assert.rejects(rt.ledger.flush('group-r1'), { code: 'EIO' })
  rt.ledger.append('group-r1', { seq: 2, text: 'should-not-blindly-append' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' })
  assert.equal(readFileSync(target).length, cleanSize + 5, 'must not blindly append behind unrepaired partial bytes')

  // Once truncate can succeed, flush() repairs the tail cleanly and the next append succeeds.
  failTruncate = false
  await rt.ledger.flush('group-r1')
  assert.equal(readFileSync(target).length, cleanSize, 'flush() repaired the file back to cleanSize')

  rt.ledger.append('group-r1', { seq: 2, text: 'clean-2' })
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.text), ['clean-1', 'clean-2'])
})

// ② Async mkdir in flight while sync import B enters mkdirDurableSync: B must synchronously
// fsync the parent directory (`home`) before publishing even though `mkdirSync` returns undefined.
test('R2-2: sync import racing an in-flight async mkdir synchronously fsyncs parent dir before publishing', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const home = rt.home
  rt.ledger.importer('pair-', () => [{ seq: 1, id: 'sync-b', text: 'from sync import' }])

  let enteredMkdir
  let releaseMkdir
  const atMkdir = new Promise(resolve => { enteredMkdir = resolve })
  const mkdirGate = new Promise(resolve => { releaseMkdir = resolve })
  let paused = false

  const spy = await spyFs(cleanup, rt.home, {
    onMkdir: async ({ path, origMkdir }) => {
      if (!paused && path === dir) {
        paused = true
        // Let the kernel actually create `dir` on disk, then pause BEFORE returning to JS
        // so sync import's mkdirSync() observes `dir` already existing and returns undefined.
        const created = await origMkdir()
        enteredMkdir()
        await mkdirGate
        return created
      }
      return origMkdir()
    },
  })

  // Book A starts async append -> initiates mkdirDurable() -> paused after dir exists on disk.
  rt.ledger.append('group-a', { seq: 1, text: 'async-a' })
  await atMkdir

  // While Book A's async mkdir has not returned yet, Book B runs synchronous import.
  const bRecords = rt.ledger.records('pair-b')
  assert.deepEqual(bRecords.map(r => r.id), ['sync-b'])

  const bTarget = file('pair-b')
  const bLinkIdx = spy.events.findIndex(e => e.op === 'linkSync' && e.dst === bTarget)
  const homeSyncIdx = spy.events.findIndex(e => e.op === 'fsyncSync:done' && e.path === home)
  const dirSyncIdx = findIndexAfter(spy.events, bLinkIdx, e => e.op === 'fsyncSync:done' && e.path === dir)
  assert.ok(bLinkIdx >= 0, 'sync import published book B')
  assert.ok(homeSyncIdx >= 0 && homeSyncIdx < bLinkIdx, 'sync import must fsync parent dir (home) synchronously BEFORE publishing book B even when mkdirSync returned undefined')
  assert.ok(dirSyncIdx > bLinkIdx, 'sync import must fsync ledger dir after publishing book B')

  releaseMkdir()
  await rt.ledger.flush()
  assert.deepEqual(parseBook(readFileSync(file('group-a'), 'utf8')).map(r => r.text), ['async-a'])
  assert.deepEqual(parseBook(readFileSync(bTarget, 'utf8')).map(r => r.id), ['sync-b'])
})

// ③ LRU cache eviction (>32 books) after fh.sync() failure: resend still dedupes and pays
// syncFile + syncDir, and flush()/written() still enforce the durability debt after eviction.
test('R2-3: fileSyncPending and resend dedupe survive LRU cache eviction', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-hot')

  let failTargetSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failTargetSync && path === target) {
        throw Object.assign(new Error('pre-syscall target sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const rec = { seq: 1, id: 'hot-1', text: 'must not duplicate after eviction' }
  rt.ledger.append('group-hot', rec)
  await assert.rejects(rt.ledger.written('group-hot'), { code: 'EIO' })
  assert.equal(parseBook(readFileSync(target, 'utf8')).length, 1)

  // Open 40 other books to evict `group-hot` out of the 32-entry LRU cache.
  for (let i = 0; i < 40; i += 1) {
    rt.ledger.open(`group-evict-${i}`)
  }
  assert.equal(rt.ledger.cachedBooks() <= 32, true)

  // Even after eviction, flush() and written() must STILL reject while target sync fails.
  await assert.rejects(rt.ledger.flush('group-hot'), { code: 'EIO' })
  await assert.rejects(rt.ledger.written('group-hot'), { code: 'EIO' })

  // Clear fault and resend the SAME record object: must NOT write twice, MUST pay syncFile + syncDir.
  failTargetSync = false
  spy.clear()
  rt.ledger.append('group-hot', rec)
  await rt.ledger.written('group-hot')

  assert.equal(spy.events.some(e => e.op === 'fh:write' && e.path === target), false, 'evicted resend must not append a second copy')
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === target), 'evicted resend must run syncFile')
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === dir), 'evicted resend must run syncDir')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.id), ['hot-1'])
  assert.deepEqual(rt.ledger.records('group-hot').map(r => r.id), ['hot-1'])
})

// ④ First-time book creation where file fsync succeeds and ONLY dir fsync fails:
// resending the same record object only pays the directory barrier and never writes twice.
test('R2-4: first-create dir sync failure records dedupe credential so resending the same record never doubles it', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-first')

  let failDirSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('first-create dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const record = { seq: 1, id: 'first-1', text: 'created once' }
  rt.ledger.append('group-first', record)
  await assert.rejects(rt.ledger.written('group-first'), { code: 'EIO' })
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === target), 'file fsync succeeded')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === dir), 'only dir fsync failed')

  // Evict from LRU too to verify credential is independent of cache.
  for (let i = 0; i < 40; i += 1) rt.ledger.open(`group-fill-${i}`)

  failDirSync = false
  spy.clear()
  rt.ledger.append('group-first', record)
  await rt.ledger.written('group-first')

  assert.equal(spy.events.some(e => e.op === 'fh:write' && e.path === target), false, 'resend after dir-only failure must not write a second copy')
  assert.ok(spy.events.some(e => e.op === 'sync:done' && e.path === dir), 'resend must complete the owed dir fsync')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.id), ['first-1'])
  assert.deepEqual(rt.ledger.records('group-first').map(r => r.id), ['first-1'])
})

// ⑤ drop(book); append(book, B) immediately does not mix old pre-drop records,
// creates a fresh file, and fsyncs the directory; double drop does not clear dropInFlightGen early.
test('R2-5: drop(book) followed immediately by append(book, B) isolates generations and fsyncs the new file entry', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-gen')

  rt.ledger.append('group-gen', { seq: 1, id: 'old-A', text: 'before drop' })
  await rt.ledger.flush('group-gen')

  const spy = await spyFs(cleanup, rt.home)
  // Drop and synchronously append B while drop's unlink is still queued!
  rt.ledger.drop('group-gen')
  rt.ledger.append('group-gen', { seq: 1, id: 'new-B', text: 'after drop' })
  // Memory immediately reflects only the new generation (never mixes old-A).
  assert.deepEqual(rt.ledger.records('group-gen').map(r => r.id), ['new-B'])
  await rt.ledger.flush('group-gen')

  assert.deepEqual(rt.ledger.records('group-gen').map(r => r.id), ['new-B'])
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.id), ['new-B'])

  const unlinkIdx = spy.events.findIndex(e => e.op === 'unlink:done' && e.path === target)
  const createIdx = findIndexAfter(spy.events, unlinkIdx, e => e.op === 'open' && e.path === target && e.flags === 'wx+')
  const dirSyncAfterCreateIdx = findIndexAfter(spy.events, createIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(unlinkIdx >= 0, 'drop unlinked the old book file')
  assert.ok(createIdx > unlinkIdx, 'append after drop created a fresh file via wx+')
  assert.ok(dirSyncAfterCreateIdx > createIdx, 'recreating the book after drop must fsync the ledger directory')
})

// Double drop() must not clear dropInFlightGen when the first unlink finishes while the second is queued.
test('R2-5b: repeated drop() tracks per-generation dropInFlightGen and propagates non-ENOENT unlink errors', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-ddrop')
  rt.ledger.append('group-ddrop', { seq: 1, id: 'a', text: 'one' })
  await rt.ledger.flush('group-ddrop')

  // Verify drop() syncs directory on unlink and propagates non-ENOENT unlink errors.
  let failUnlink = true
  const spy = await spyFs(cleanup, rt.home, {
    onUnlink: async ({ path, origUnlink }) => {
      if (failUnlink && path === target) {
        throw Object.assign(new Error('simulated unlink EACCES'), { code: 'EACCES' })
      }
      return origUnlink()
    },
  })

  rt.ledger.drop('group-ddrop')
  await assert.rejects(rt.ledger.flush('group-ddrop'), { code: 'EACCES' }, 'drop() must not silently swallow non-ENOENT unlink failures')

  failUnlink = false
  spy.clear()
  rt.ledger.drop('group-ddrop')
  await rt.ledger.flush('group-ddrop')
  const unlinkDoneIdx = spy.events.findIndex(e => e.op === 'unlink:done' && e.path === target)
  const dirSyncIdx = findIndexAfter(spy.events, unlinkDoneIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(unlinkDoneIdx >= 0 && dirSyncIdx > unlinkDoneIdx, 'drop() must fsync the ledger directory after unlinking the book')
  assert.equal(existsSync(target), false)
})

// ⑥ Losing the write lease while awaiting ensureDirSync() must reject append and leave disk untouched.
test('R2-6: losing the write lease during ensureDirSync() wait rejects append without modifying disk', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const warnings = []
  let activeLease = { epoch: 1 }
  const home = cleanup.dir('ds-bot-lease-dirsync-')
  const rt = {
    home,
    readOnly: () => (activeLease === undefined ? 'read-only' : undefined),
    teamWriteLease: () => activeLease,
    assertTeamWriteLease: (lease, context) => {
      if (lease === undefined || activeLease !== lease) {
        throw Object.assign(new Error(`lease lost (${context})`), { code: 'ELOCKLOST' })
      }
    },
    warn: (...args) => warnings.push(args),
  }
  install(rt)
  const dir = join(home, 'ledger')
  const target = join(dir, bookFile('group-lease'))

  // Seed a first book, then create an unpaid directory barrier via a failed dir sync on another book.
  rt.ledger.append('group-lease', { seq: 1, text: 'seeded' })
  await rt.ledger.flush('group-lease')
  const beforeDisk = readFileSync(target, 'utf8')

  let failOtherDirSync = true
  let revokeDuringBarrier = false
  await spyFs(cleanup, home, {
    onSync: async ({ path, origSync }) => {
      if (failOtherDirSync && path === dir) {
        throw Object.assign(new Error('owe dir sync'), { code: 'EIO' })
      }
      if (revokeDuringBarrier && path === dir) {
        revokeDuringBarrier = false
        // Lose lease while append('group-lease') is awaiting ensureDirSync().
        activeLease = undefined
      }
      return origSync()
    },
  })

  // Create an owed dir barrier on a sibling book.
  rt.ledger.append('group-other', { seq: 1, text: 'owes dir sync' })
  await assert.rejects(rt.ledger.written('group-other'), { code: 'EIO' })

  failOtherDirSync = false
  revokeDuringBarrier = true
  rt.ledger.append('group-lease', { seq: 2, text: 'must-not-land' })
  await assert.rejects(rt.ledger.written('group-lease'), { code: 'ELOCKLOST' }, 'append must re-assert write lease after ensureDirSync()')
  assert.equal(readFileSync(target, 'utf8'), beforeDisk, 'disk file must remain untouched after mid-wait lease loss')
  assert.deepEqual(rt.ledger.records('group-lease').map(r => r.seq), [1], 'memory rolled back cleanly')
})

// ⑦ mergeRecords transform returning undefined/invalid value must fail BEFORE rename and leave old file intact.
test('R2-7: mergeRecords transform returning undefined fails before rename without harming existing file', async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('pair-a-b')
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'intact' })
  await rt.ledger.flush('pair-a-b')
  const beforeDisk = readFileSync(target, 'utf8')

  const spy = await spyFs(cleanup, rt.home)
  const ok = await rt.ledger.mergeRecords('pair-a-b', [], () => undefined)
  assert.equal(ok, false, 'mergeRecords must reject invalid transform outputs')
  assert.equal(spy.events.some(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === target), false, 'must fail before rename ever runs')
  assert.equal(readFileSync(target, 'utf8'), beforeDisk, 'existing book file must be completely intact')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(r => r.text), ['intact'])
})

// ⑧ pendingImport encountering EEXIST must discard loser snapshot, re-read winner from disk,
// pay directory barrier, and recompute append / prepend against winner without overwriting winner.
test('R2-8: pendingImport encountering EEXIST discards loser snapshot and recomputes append and prepend against winner', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  // Part A: prepend after pendingImport loses race to foreign winner.
  {
    const cleanup = createCleanup(t)
    const { rt, file, dir } = host(t, cleanup)
    const target = file('pair-p1')
    rt.ledger.importer('pair-', () => [{ seq: 2, id: 'loser-import', text: 'stale loser' }])

    // Cause sync open() import to fail once (simulated transient EBUSY on linkSync) so
    // `entry.pendingImport` is left pending for the upcoming prepend().
    const origLinkSync = cjsFs.linkSync
    let failFirstSyncLink = true
    cjsFs.linkSync = function (src, dst) {
      if (failFirstSyncLink && String(dst) === target) {
        failFirstSyncLink = false
        throw Object.assign(new Error('transient sync link failure'), { code: 'EIO' })
      }
      return origLinkSync.call(this, src, dst)
    }
    syncBuiltinESMExports()
    cleanup.restore(() => {
      cjsFs.linkSync = origLinkSync
      syncBuiltinESMExports()
    })

    // Before prepend runs async pendingImport, another writer wins and creates the winner file.
    const origLink = fsp.link
    let injectWinner = true
    fsp.link = async (src, dst) => {
      if (injectWinner && String(dst) === target) {
        injectWinner = false
        mkdirSync(dir, { recursive: true })
        writeFileSync(target, [
          JSON.stringify({ seq: 2, id: 'winner-2', text: 'canonical winner' }),
          JSON.stringify({ seq: 3, id: 'winner-3', text: 'canonical winner 3' }),
        ].join('\n') + '\n')
      }
      return origLink(src, dst)
    }
    syncBuiltinESMExports()
    cleanup.restore(() => {
      fsp.link = origLink
      syncBuiltinESMExports()
    })

    assert.equal(rt.ledger.prepend('pair-p1', [{ seq: 1, id: 'prep-1', text: 'earlier' }]), 1)
    await rt.ledger.flush('pair-p1')

    const onDisk = parseBook(readFileSync(target, 'utf8')).map(r => r.id)
    const inMem = rt.ledger.records('pair-p1').map(r => r.id)
    assert.deepEqual(onDisk, ['prep-1', 'winner-2', 'winner-3'], 'prepend must recompute against winner and never overwrite winner with loser snapshot')
    assert.deepEqual(inMem, ['prep-1', 'winner-2', 'winner-3'], 'memory must match winner + prepended record')
    assert.equal(readFileSync(target, 'utf8').includes('loser-import'), false)
  }

  // Part B: append after pendingImport loses race to foreign winner.
  {
    const cleanup = createCleanup(t)
    const { rt, file, dir } = host(t, cleanup)
    const target = file('pair-a1')
    rt.ledger.importer('pair-', () => [{ seq: 1, id: 'loser-import', text: 'stale loser' }])

    const origLinkSync = cjsFs.linkSync
    let failFirstSyncLink = true
    cjsFs.linkSync = function (src, dst) {
      if (failFirstSyncLink && String(dst) === target) {
        failFirstSyncLink = false
        throw Object.assign(new Error('transient sync link failure'), { code: 'EIO' })
      }
      return origLinkSync.call(this, src, dst)
    }
    syncBuiltinESMExports()
    cleanup.restore(() => {
      cjsFs.linkSync = origLinkSync
      syncBuiltinESMExports()
    })

    const origLink = fsp.link
    let injectWinner = true
    fsp.link = async (src, dst) => {
      if (injectWinner && String(dst) === target) {
        injectWinner = false
        mkdirSync(dir, { recursive: true })
        writeFileSync(target, `${JSON.stringify({ seq: 1, id: 'winner-1', text: 'canonical winner' })}\n`)
      }
      return origLink(src, dst)
    }
    syncBuiltinESMExports()
    cleanup.restore(() => {
      fsp.link = origLink
      syncBuiltinESMExports()
    })

    rt.ledger.append('pair-a1', { seq: 2, id: 'app-2', text: 'appended' })
    await rt.ledger.flush('pair-a1')

    assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.id), ['winner-1', 'app-2'])
    assert.deepEqual(rt.ledger.records('pair-a1').map(r => r.id), ['winner-1', 'app-2'])
  }
})

// P2-8: empty mergeRecords(book, []) and 0-return prepend() enforce unpaid file/dir barriers;
// id-less mergeRecords retries after dir sync failure dedupe by credential without doubling.
test('R2-P2-8: empty mergeRecords and 0-return prepend enforce barriers, and id-less mergeRecords retry does not double', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('pair-p28')

  let failFileSync = true
  let failDirSync = false
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failFileSync && path === target) {
        throw Object.assign(new Error('pending file sync EIO'), { code: 'EIO' })
      }
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('pending dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  rt.ledger.append('pair-p28', { seq: 1, text: 'unconfirmed-file' })
  await assert.rejects(rt.ledger.written('pair-p28'), { code: 'EIO' })

  // Empty mergeRecords(book, []) must NOT return true while fileSyncPending is unpaid.
  assert.equal(await rt.ledger.mergeRecords('pair-p28', []), false)
  // 0-return prepend() must queue barrier confirmation so written() rejects while unpaid.
  assert.equal(rt.ledger.prepend('pair-p28', [{ seq: 1, text: 'already-present' }]), 0)
  await assert.rejects(rt.ledger.written('pair-p28'), { code: 'EIO' })

  failFileSync = false
  assert.equal(await rt.ledger.mergeRecords('pair-p28', []), true)
  assert.equal(rt.ledger.prepend('pair-p28', [{ seq: 1, text: 'already-present' }]), 0)
  await rt.ledger.written('pair-p28')

  // Id-less mergeRecords: rename succeeds, dir sync fails -> retry with fresh equivalent
  // objects must dedupe by content fingerprint and NOT write a duplicate copy.
  failDirSync = true
  assert.equal(await rt.ledger.mergeRecords('pair-p28', [{ seq: 0, text: 'idless-legacy' }]), false)
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.text), ['idless-legacy', 'unconfirmed-file'])

  // Retry while dir sync still fails -> returns false and STILL does not duplicate.
  assert.equal(await rt.ledger.mergeRecords('pair-p28', [{ seq: 0, text: 'idless-legacy' }]), false)
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.text), ['idless-legacy', 'unconfirmed-file'])

  // Once dir sync succeeds -> retry confirms with true and still holds exactly one copy.
  failDirSync = false
  assert.equal(await rt.ledger.mergeRecords('pair-p28', [{ seq: 0, text: 'idless-legacy' }]), true)
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(r => r.text), ['idless-legacy', 'unconfirmed-file'])
  assert.deepEqual(rt.ledger.records('pair-p28').map(r => r.text), ['idless-legacy', 'unconfirmed-file'])
})

// R3-P1-1: flush(book), flush(), written(book), and empty mergeRecords(book, []) must
// serialize payPendingRepair onto the book's write queue so a delayed fh.truncate() can
// never race ahead of or land after a concurrent append() and chop off confirmed bytes.
test('R3-P1-1: flush/written/empty-merge serialize pendingRepair truncation with concurrent append', async (t) => {
  const cases = [
    { name: 'flush(book)', trigger: (rt, book) => rt.ledger.flush(book) },
    { name: 'flush()', trigger: (rt) => rt.ledger.flush() },
    { name: 'written(book)', trigger: (rt, book) => rt.ledger.written(book) },
    { name: 'mergeRecords(book, [])', trigger: (rt, book) => rt.ledger.mergeRecords(book, []) },
  ]

  for (const scenario of cases) {
    const cleanup = createCleanup(t)
    const { rt, file } = host(t, cleanup)
    const book = `group-repair-race-${scenario.name.replace(/[^a-z0-9]/gi, '')}`
    const target = file(book)

    rt.ledger.append(book, { seq: 1, id: 'r1', text: 'first' })
    await rt.ledger.flush(book)

    let failWriteOnce = true
    let failTruncateOnce = true
    let gateNextTruncate = false
    let enteredTruncate
    let releaseTruncate
    const atTruncate = new Promise(resolve => { enteredTruncate = resolve })
    const truncateGate = new Promise(resolve => { releaseTruncate = resolve })
    let appendWriteWhileTruncating = false
    let truncating = false

    await spyFs(cleanup, rt.home, {
      onWrite: async ({ path, buffer, offset, position, origWrite }) => {
        if (path === target && truncating) appendWriteWhileTruncating = true
        if (failWriteOnce && path === target) {
          failWriteOnce = false
          // Write a torn partial prefix, then fail so ledger tries to repair-truncate.
          await origWrite(buffer, offset, 5, position)
          throw Object.assign(new Error('partial write EIO'), { code: 'EIO' })
        }
        return origWrite()
      },
      onTruncate: async ({ path, origTruncate }) => {
        if (failTruncateOnce && path === target) {
          failTruncateOnce = false
          throw Object.assign(new Error('initial repair truncate EIO'), { code: 'EIO' })
        }
        if (gateNextTruncate && path === target) {
          gateNextTruncate = false
          truncating = true
          enteredTruncate()
          await truncateGate
          const res = await origTruncate()
          truncating = false
          return res
        }
        return origTruncate()
      },
    })

    // Step 1: partial write + failed inline truncate leaves `pendingRepair` registered.
    rt.ledger.append(book, { seq: 2, id: 'r2-failed', text: 'torn' })
    await assert.rejects(rt.ledger.written(book), { code: 'EIO' })

    // Step 2: start durability confirmation and pause right inside `fh.truncate()`.
    gateNextTruncate = true
    const confirmPromise = scenario.trigger(rt, book)
    await atTruncate

    // Step 3: while `fh.truncate()` is paused in flight, queue a new append `r3`.
    // Because repair is serialized on the book's write queue, `r3` must NOT write
    // until repair truncation has finished and committed.
    rt.ledger.append(book, { seq: 2, id: 'r3', text: 'must-survive' })
    const writtenR3 = rt.ledger.written(book)
    await delay(25)
    assert.equal(appendWriteWhileTruncating, false, `${scenario.name}: concurrent append must not write while repair truncate is in flight`)

    // Step 4: release the repair truncate; both confirmation and r3 must finish cleanly
    // with r1 + r3 intact on disk and in memory.
    releaseTruncate()
    const confirmResult = await confirmPromise
    if (scenario.name === 'mergeRecords(book, [])') assert.equal(confirmResult, true)
    await writtenR3

    const diskIds = parseBook(readFileSync(target, 'utf8')).map(r => r.id)
    const memIds = rt.ledger.records(book).map(r => r.id)
    assert.deepEqual(diskIds, ['r1', 'r3'], `${scenario.name}: r3 must survive on disk`)
    assert.deepEqual(memIds, ['r1', 'r3'], `${scenario.name}: memory must match disk`)
  }
})

test('append() rejects directory handles as EISDIR without writing or reporting clean size 0 (Windows semantics)', async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const book = 'group-win-dir'
  const target = file(book)
  mkdirSync(target, { recursive: true })

  let writeAttempted = false
  let closed = false
  const origOpen = fsp.open
  fsp.open = async (p, flags, ...rest) => {
    if (p === target && flags === 'r+') {
      // Simulate Windows libuv FILE_FLAG_BACKUP_SEMANTICS succeeding on a directory with size 0.
      return {
        async stat() {
          return { size: 0, ino: 0, dev: 0, isDirectory: () => true }
        },
        async write() {
          writeAttempted = true
          throw Object.assign(new Error('invalid handle write'), { code: 'EINVAL' })
        },
        async close() {
          closed = true
        },
      }
    }
    return origOpen(p, flags, ...rest)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.open = origOpen
    syncBuiltinESMExports()
  })

  rt.ledger.append(book, { seq: 1, text: 'cannot land' })
  await assert.rejects(rt.ledger.written(book), { code: 'EISDIR' })
  assert.equal(writeAttempted, false, 'append must reject a directory handle before calling fh.write')
  assert.equal(closed, true, 'directory FileHandle must be closed in finally')
  assert.deepEqual(rt.ledger.records(book), [], 'failed append must roll back record from memory')
  assert.equal(rt.ledger.open(book).size, -1, 'failed append on a directory must keep entry.size at -1')
})

test('syncFile() rejects directory handles as EISDIR without calling fh.sync() (Windows/POSIX fallback)', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-syncfile-dir-')
  let syncAttempted = false
  let closed = 0
  let mode = 'r+-handle'
  const origOpen = fsp.open
  fsp.open = async (p, flags, ...rest) => {
    if (p === dir) {
      if (mode === 'r+-handle' && flags === 'r+') {
        return {
          async stat() { return { size: 0, ino: 0, dev: 0, isDirectory: () => true } },
          async sync() { syncAttempted = true },
          async close() { closed += 1 },
        }
      }
      if (mode === 'r+-eperm' && flags === 'r+') {
        throw Object.assign(new Error('access denied on dir'), { code: 'EPERM' })
      }
      if (mode === 'rofs-fallback') {
        if (flags === 'r+') throw Object.assign(new Error('read-only fs'), { code: 'EROFS' })
        if (flags === 'r') {
          return {
            async stat() { return { size: 0, ino: 0, dev: 0, isDirectory: () => true } },
            async sync() { syncAttempted = true },
            async close() { closed += 1 },
          }
        }
      }
    }
    return origOpen(p, flags, ...rest)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.open = origOpen
    syncBuiltinESMExports()
  })

  await assert.rejects(syncFile(dir), { code: 'EISDIR' })
  assert.equal(closed, 1, 'r+ directory FileHandle must be closed in finally')

  mode = 'r+-eperm'
  await assert.rejects(syncFile(dir), { code: 'EISDIR' })

  if (process.platform !== 'win32') {
    mode = 'rofs-fallback'
    await assert.rejects(syncFile(dir), { code: 'EISDIR' })
    assert.equal(closed, 2, 'POSIX read-only fallback directory FileHandle must be closed in finally')
  }
  assert.equal(syncAttempted, false, 'syncFile must reject a directory handle before calling fh.sync')
})

test('append() normalizes Windows r+ EPERM on a directory to EISDIR, preserves real file EPERM, and passes unmocked', async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)

  // 1. Unmocked pre-existing directory: cold append fails with EISDIR and keeps entry.size === -1.
  const coldBook = 'group-real-dir-cold'
  mkdirSync(file(coldBook), { recursive: true })
  rt.ledger.append(coldBook, { seq: 1, text: 'blocked' })
  await assert.rejects(rt.ledger.written(coldBook), { code: 'EISDIR' })
  assert.deepEqual(rt.ledger.records(coldBook), [])
  assert.equal(rt.ledger.open(coldBook).size, -1)

  // 2. Unmocked cached non-empty book replaced by directory: resets entry.size to -1 and keeps prior record.
  const swapBook = 'group-real-dir-swap'
  rt.ledger.append(swapBook, { seq: 1, text: 'kept' })
  await rt.ledger.written(swapBook)
  assert.ok(rt.ledger.open(swapBook).size > 0)
  rmSync(file(swapBook))
  mkdirSync(file(swapBook))
  rt.ledger.append(swapBook, { seq: 2, text: 'blocked' })
  await assert.rejects(rt.ledger.written(swapBook), { code: 'EISDIR' })
  assert.deepEqual(rt.ledger.records(swapBook).map(r => r.text), ['kept'])
  assert.equal(rt.ledger.open(swapBook).size, -1)

  // 3. Simulated Windows libuv r+ EPERM: directory (incl. cached size > 0) normalizes to EISDIR; real file keeps EPERM.
  const swapEpermBook = 'group-win-eperm-dir-swap'
  rt.ledger.append(swapEpermBook, { seq: 1, text: 'cached' })
  await rt.ledger.written(swapEpermBook)
  assert.ok(rt.ledger.open(swapEpermBook).size > 0)
  rmSync(file(swapEpermBook))
  mkdirSync(file(swapEpermBook))

  const regularBook = 'group-real-file-eperm'
  rt.ledger.append(regularBook, { seq: 1, text: 'ok' })
  await rt.ledger.written(regularBook)
  const regularSize = rt.ledger.open(regularBook).size
  assert.ok(regularSize > 0)

  const dirTarget = file(swapEpermBook)
  const fileTarget = file(regularBook)
  const origOpen = fsp.open
  fsp.open = async (p, flags, ...rest) => {
    if (flags === 'r+' && (p === dirTarget || p === fileTarget)) {
      throw Object.assign(new Error('simulated EPERM'), { code: 'EPERM' })
    }
    return origOpen(p, flags, ...rest)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.open = origOpen
    syncBuiltinESMExports()
  })

  rt.ledger.append(swapEpermBook, { seq: 2, text: 'dir-eperm' })
  await assert.rejects(rt.ledger.written(swapEpermBook), { code: 'EISDIR' })
  assert.deepEqual(rt.ledger.records(swapEpermBook).map(r => r.text), ['cached'])
  assert.equal(rt.ledger.open(swapEpermBook).size, -1, 'Windows r+ EPERM on directory must normalize to EISDIR and reset entry.size')

  rt.ledger.append(regularBook, { seq: 2, text: 'file-eperm' })
  await assert.rejects(rt.ledger.written(regularBook), { code: 'EPERM' })
  assert.equal(rt.ledger.open(regularBook).size, regularSize, 'real regular-file EPERM must preserve cached entry.size')
})
