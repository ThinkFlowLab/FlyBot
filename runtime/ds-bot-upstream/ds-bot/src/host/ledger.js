// The ledger: what is said in a conversation between Bots, kept by DS Bot itself. Each
// conversation has one book, a file that is only ever appended to, one record per line,
// oldest first. A record is written to its book before anything reads or delivers it; a
// change to it (delivered, answered) is a record of its own, so no line is rewritten.
//
//   <home>/ledger/<book>.jsonl
//
// A book is read whole the first time it is used and then kept in memory, so the
// readers that draw a conversation can stay synchronous. Writes go out in order, one
// queue per book. A window that only reads the team follows the file another host
// writes: it reads a book again when the file has grown.
import { closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { link, mkdir, open as openFile, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertNotDirectory, assertOpenErrorNotDirectory, replaceFile, syncDir, syncDirSync, syncFile, writeFileFlushed, writeFileFlushedSync } from './files.js'
import { pidAlive } from './home-lock.js'
import { searchTextFor } from './search-text.js'

const SEARCH_MAX = 20
const MAX_BOOKS = 32
const MAX_BYTES = 32 * 1024 * 1024
const LEDGER_CONCURRENCY = 8
// `bookFile()` hashes non-plain book ids into 32-char lowercase hex stems; directory-scan
// `preload()` skips those stems so it never caches a file under its hash instead of its real id.
const HASHED_BOOK_STEM = /^[0-9a-f]{32}$/

async function eachLimited(items, limit, work) {
  if (items.length === 0) return
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

// Kernel-atomic non-overwriting file creation for first-time ledger book imports:
// writes the complete book to a unique temp file, then hardlinks it into place so
// neither sync `open()` nor async `openAsync()` can ever clobber an existing book
// or an in-flight `append()`. Falls back to a recoverable exclusive `.import.lock`
// + atomic rename only on filesystems where hardlinks are unsupported.
// Returns `'created'` if this call created `target`, `'exists'` if `target` already
// exists on disk, or `'contended'` if another live importer currently holds the lock
// while `target` does not yet exist.
const LINK_UNSUPPORTED = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'])
const IMPORT_LOCK_STALE_MS = 30_000
const IMPORT_LOCK_ASYNC_RETRIES = 5
const IMPORT_LOCK_RETRY_MS = 20
// Tracks `.import.lock` tokens currently held by this process so a concurrent
// sync `open()` racing with an in-flight `openAsync()` recognizes live ownership
// rather than treating its own pid as a crashed process.
/** @type {Map<string, Set<string>>} */
const activeImportLocks = new Map()

function trackImportLock(lock, token) {
  let set = activeImportLocks.get(lock)
  if (set === undefined) {
    set = new Set()
    activeImportLocks.set(lock, set)
  }
  set.add(token)
}
function untrackImportLock(lock, token) {
  const set = activeImportLocks.get(lock)
  if (set === undefined) return
  set.delete(token)
  if (set.size === 0) activeImportLocks.delete(lock)
}
function hasOtherActiveImportLock(lock, ownToken) {
  const set = activeImportLocks.get(lock)
  if (set === undefined) return false
  for (const token of set) if (token !== ownToken) return true
  return false
}

function classifyImportLock(lock, raw, mtimeMs, ownToken, now = Date.now()) {
  const mtimeAge = Number.isFinite(mtimeMs) ? now - mtimeMs : Infinity
  let holder = null
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object') holder = parsed
    } catch { /* corrupt or partial */ }
  }
  if (holder === null) {
    if (hasOtherActiveImportLock(lock, ownToken)) return 'live'
    return mtimeAge >= IMPORT_LOCK_STALE_MS ? 'stale' : 'live'
  }
  if (typeof holder.token === 'string' && holder.token !== ownToken && activeImportLocks.get(lock)?.has(holder.token)) return 'live'
  const holderTimeAge = Number.isFinite(holder.time) ? now - holder.time : -Infinity
  const age = Math.max(mtimeAge, holderTimeAge)
  if (holder.host === hostname()) {
    if (holder.pid === process.pid) return 'stale'
    if (!pidAlive(holder.pid)) return 'stale'
    return age >= IMPORT_LOCK_STALE_MS ? 'stale' : 'live'
  }
  return age >= IMPORT_LOCK_STALE_MS ? 'stale' : 'live'
}

function tryClearStaleImportLockSync(lock, ownToken) {
  let raw
  let mtimeMs
  try {
    raw = readFileSync(lock, 'utf8')
    mtimeMs = statSync(lock).mtimeMs
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  if (classifyImportLock(lock, raw, mtimeMs, ownToken) !== 'stale') return false
  try {
    if (readFileSync(lock, 'utf8') !== raw) return false
    unlinkSync(lock)
    return true
  } catch (error) {
    return error?.code === 'ENOENT'
  }
}

async function tryClearStaleImportLockAsync(lock, ownToken) {
  let raw
  let mtimeMs
  try {
    raw = await readFile(lock, 'utf8')
    mtimeMs = (await stat(lock)).mtimeMs
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  if (classifyImportLock(lock, raw, mtimeMs, ownToken) !== 'stale') return false
  try {
    if (await readFile(lock, 'utf8') !== raw) return false
    await unlink(lock)
    return true
  } catch (error) {
    return error?.code === 'ENOENT'
  }
}

function targetExistsSync(target) {
  try {
    statSync(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function targetExistsAsync(target) {
  try {
    await stat(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function createExclusiveSync(target, text, check = () => {}, { onPublished, onSyncDir } = {}) {
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const syncParent = onSyncDir ?? syncDirSync
  try {
    // Flushed before the link/rename publishes it: after a crash or power loss, a
    // published file whose data never reached the disk can come back empty (#2238).
    // `writeFileFlushedSync` converts the string to a Buffer first because Node 22/24's
    // UTF-8 string fast path (`binding.writeFileUtf8`) silently skips `fsyncSync` even
    // when `flush: true` is passed.
    writeFileFlushedSync(temp, text, 'utf8')
    check()
    try {
      linkSync(temp, target)
    } catch (error) {
      if (error?.code === 'EEXIST') return 'exists'
      if (!LINK_UNSUPPORTED.has(error?.code)) throw error
      check()
      // On filesystems without hardlink support (and without RENAME_NOREPLACE),
      // serialize via a recoverable exclusive lock file + single-host write lease
      // re-validation (`check()`) + strict target-absence check immediately before
      // atomic rename so readers never observe an empty or half-written target.
      const lock = `${target}.import.lock`
      const token = randomUUID()
      const lockBody = JSON.stringify({ pid: process.pid, host: hostname(), time: Date.now(), token })
      let locked = false
      trackImportLock(lock, token)
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          check()
          try {
            writeFileSync(lock, lockBody, { flag: 'wx' })
            locked = true
            break
          } catch (wxError) {
            if (wxError?.code !== 'EEXIST') throw wxError
            if (targetExistsSync(target)) return 'exists'
            if (!tryClearStaleImportLockSync(lock, token)) {
              return targetExistsSync(target) ? 'exists' : 'contended'
            }
          }
        }
        if (!locked) return targetExistsSync(target) ? 'exists' : 'contended'
        check()
        if (targetExistsSync(target)) return 'exists'
        renameSync(temp, target)
        onPublished?.()
        syncParent(dirname(target))
        return 'created'
      } finally {
        if (locked) {
          try {
            if (readFileSync(lock, 'utf8') === lockBody) unlinkSync(lock)
          } catch {}
        }
        untrackImportLock(lock, token)
      }
    }
    // The link is a new directory entry: record publication immediately so even if the
    // directory fsync below fails, the owed barrier is never lost. Runs outside the link
    // catch so an EPERM from directory fsync is never misread as missing hardlink support.
    onPublished?.()
    syncParent(dirname(target))
    return 'created'
  } finally {
    try { unlinkSync(temp) } catch {}
  }
}

async function createExclusiveAsync(target, text, check = () => {}, { onPublished, onSyncDir } = {}) {
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const syncParent = onSyncDir ?? syncDir
  try {
    // Flushed before the link/rename publishes it, as in `createExclusiveSync`.
    await writeFileFlushed(temp, text, 'utf8')
    check()
    try {
      await link(temp, target)
    } catch (error) {
      if (error?.code === 'EEXIST') return 'exists'
      if (!LINK_UNSUPPORTED.has(error?.code)) throw error
      check()
      const lock = `${target}.import.lock`
      const token = randomUUID()
      const lockBody = JSON.stringify({ pid: process.pid, host: hostname(), time: Date.now(), token })
      let locked = false
      trackImportLock(lock, token)
      try {
        for (let attempt = 0; attempt < IMPORT_LOCK_ASYNC_RETRIES; attempt += 1) {
          check()
          try {
            await writeFile(lock, lockBody, { flag: 'wx' })
            locked = true
            break
          } catch (wxError) {
            if (wxError?.code !== 'EEXIST') throw wxError
            if (await targetExistsAsync(target)) return 'exists'
            if (await tryClearStaleImportLockAsync(lock, token)) continue
            if (attempt + 1 < IMPORT_LOCK_ASYNC_RETRIES) {
              await delay(IMPORT_LOCK_RETRY_MS * (attempt + 1))
            }
          }
        }
        if (!locked) return (await targetExistsAsync(target)) ? 'exists' : 'contended'
        check()
        if (await targetExistsAsync(target)) return 'exists'
        // On filesystems lacking both hardlink and RENAME_NOREPLACE, the single-host
        // write lease + `.import.lock` + zero-yield `publishGuard` (re-validating the
        // lease and strict `ENOENT` immediately before `renameSync`) form the exclusivity
        // boundary; `onPublished` runs in the same zero-yield turn right after renameSync.
        const publishGuard = () => {
          check()
          if (targetExistsSync(target)) {
            const existsError = new Error('ds-bot: ledger import target already exists')
            existsError.code = 'ETARGETEXISTS'
            throw existsError
          }
        }
        try {
          await replaceFile(temp, target, publishGuard, { sync: true, onReplaced: onPublished })
        } catch (publishError) {
          if (publishError?.code === 'ETARGETEXISTS') return 'exists'
          throw publishError
        }
        await syncParent(dirname(target))
        return 'created'
      } finally {
        if (locked) {
          const current = await readFile(lock, 'utf8').catch(() => '')
          if (current === lockBody) await unlink(lock).catch(() => {})
        }
        untrackImportLock(lock, token)
      }
    }
    // A new directory entry needs publication accounting before directory fsync; outside
    // the link catch so an EPERM from directory fsync is never misread as missing hardlink support.
    onPublished?.()
    await syncParent(dirname(target))
    return 'created'
  } finally {
    await unlink(temp).catch(() => {})
  }
}

// A file name for a book: readable when the id is plain, hashed when it is not.
// The parent directory of every entry `mkdir(dir, { recursive: true })` creates, from
// the deepest (`dirname(dir)`) up to the parent of the first created directory. Each of
// these directories must fsync before the chain it created is crash-durable: syncing the
// parent of `created` alone leaves the entries between it and `dir` unpublished.
const mkdirChainOf = (dir, created) => {
  const chain = []
  let current = dir
  for (;;) {
    if (current === created) {
      chain.push(dirname(created))
      break
    }
    const parent = dirname(current)
    chain.push(parent)
    if (parent === current) break
    current = parent
  }
  return chain
}

export const bookFile = (book) => {
  const safe = /^[\w-]{1,160}$/.test(book) ? book : createHash('sha256').update(String(book)).digest('hex').slice(0, 32)
  return `${safe}.jsonl`
}

// Records oldest first. A line cut by an interruption is not a record.
export const parseBook = (text) => {
  const records = []
  for (const row of String(text ?? '').split('\n')) {
    if (row === '') continue
    try {
      const record = JSON.parse(row)
      if (record !== null && typeof record === 'object') records.push(record)
    } catch { /* half-written */ }
  }
  return records
}

export function install(rt) {
  const dir = join(rt.home, 'ledger')
  const pathOf = book => join(dir, bookFile(book))
  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const writes = () => rt.readOnly?.() === undefined && (!leaseAware() || rt.teamWriteLease() !== undefined)
  const assertWriteLease = (lease, context) => {
    if (leaseAware()) {
      rt.assertTeamWriteLease(lease, context)
      return
    }
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }

  /** @type {Map<string, { records: object[], bySeq: Map<number, object>, size: number, bytes: number, ino: number, dev: number, readOnly: boolean, torn: boolean, view?: object, pendingImport?: string, pendingImportSet?: Set<object> }>} */
  const books = new Map()
  let totalBytes = 0
  /** @type {Map<string, Promise<unknown>>} */
  const writing = new Map()
  // The last write of each book as it went, failure included, for a caller that must not
  // go on when its record is not on disk.
  /** @type {Map<string, Promise<unknown>>} */
  const lastWrite = new Map()
  /** @type {Map<string, number>} */
  const dropGen = new Map()
  // Per-book generation of the latest queued/in-flight `drop()`. Keyed by generation so
  // repeated `drop()` calls never clear the flag prematurely while a newer drop is still
  // waiting to unlink the file.
  /** @type {Map<string, number>} */
  const dropInFlightGen = new Map()
  const isDropInFlight = book => dropInFlightGen.has(book)

  // Unified sync/async directory-creation durability protocol. Every directory created by
  // `mkdir(dir, { recursive: true })` is a directory entry in its parent, and even a
  // pre-existing `dir` on first use does not assume `dirname(dir)` was already synced.
  // Missing ancestors + `dirname(dir)` are pre-registered BEFORE `mkdir`/`mkdirSync` runs
  // so a concurrent sync import racing an in-flight async `mkdir` always sees the owed
  // parent chain even when `mkdirSync` returns `undefined`.
  let dirConfirmed = false
  let needInitialDirSync = true
  let mkdirDebtSeq = 0
  /** @type {Map<string, number>} */
  const mkdirDebt = new Map()
  const oweMkdirParent = (parent) => {
    mkdirDebtSeq += 1
    mkdirDebt.set(parent, mkdirDebtSeq)
  }
  const prepareMkdirDebt = () => {
    const missingParents = []
    let cur = dir
    for (;;) {
      let exists = false
      try {
        statSync(cur)
        exists = true
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          const parent = dirname(cur)
          if (parent !== cur) missingParents.push(parent)
          break
        }
      }
      if (exists) break
      const parent = dirname(cur)
      if (parent === cur) break
      missingParents.push(parent)
      cur = parent
    }
    if (missingParents.length > 0) {
      dirConfirmed = false
      needInitialDirSync = true
      for (let i = missingParents.length - 1; i >= 0; i -= 1) oweMkdirParent(missingParents[i])
    } else if (!dirConfirmed) {
      oweMkdirParent(dirname(dir))
    }
  }
  const collectMkdirDebt = (created) => {
    if (created === undefined) return
    dirConfirmed = false
    needInitialDirSync = true
    const chain = mkdirChainOf(dir, created)
    for (let i = chain.length - 1; i >= 0; i -= 1) oweMkdirParent(chain[i])
  }
  // On partial mkdir failure, keep every directory that actually exists on disk (or
  // cannot be confirmed absent) so any created child entry stays owed for retry, and
  // drop only entries that were never created yet.
  const pruneNonExistentMkdirDebt = () => {
    for (const parent of mkdirDebt.keys()) {
      try {
        const st = statSync(parent)
        if (!st.isDirectory()) mkdirDebt.delete(parent)
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') mkdirDebt.delete(parent)
      }
    }
  }
  const sortedMkdirDebt = () => [...mkdirDebt.keys()].sort((a, b) => a.length - b.length)
  // Fsyncs each owed parent shallowest-first and clears it only if no newer debt arrived
  // while the fsync was in flight.
  const payMkdirDebt = async () => {
    for (const parent of sortedMkdirDebt()) {
      const captured = mkdirDebt.get(parent)
      if (captured === undefined) continue
      await syncDir(parent)
      if (mkdirDebt.get(parent) === captured) mkdirDebt.delete(parent)
    }
  }
  const payMkdirDebtSync = () => {
    for (const parent of sortedMkdirDebt()) {
      const captured = mkdirDebt.get(parent)
      if (captured === undefined) continue
      syncDirSync(parent)
      if (mkdirDebt.get(parent) === captured) mkdirDebt.delete(parent)
    }
  }
  const mkdirDurableSync = () => {
    prepareMkdirDebt()
    let created
    try {
      created = mkdirSync(dir, { recursive: true })
    } catch (error) {
      pruneNonExistentMkdirDebt()
      throw error
    }
    collectMkdirDebt(created)
    payMkdirDebtSync()
    if (mkdirDebt.size === 0) dirConfirmed = true
  }
  const mkdirDurable = async () => {
    prepareMkdirDebt()
    let created
    try {
      created = await mkdir(dir, { recursive: true })
    } catch (error) {
      pruneNonExistentMkdirDebt()
      throw error
    }
    collectMkdirDebt(created)
    await payMkdirDebt()
    if (mkdirDebt.size === 0) dirConfirmed = true
  }

  // Durability accounting for entries inside the ledger directory. `publishGen` counts
  // every publication or unlink of a book file (creation by append, import link/rename,
  // rewrite rename, drop unlink, or an observed foreign creation) and `dirSyncedGen`
  // counts what a completed directory fsync could cover.
  let publishGen = 0
  let dirSyncedGen = 0
  const notePublish = () => { publishGen += 1 }
  const syncLedgerDir = async () => {
    const captured = publishGen
    await syncDir(dir)
    if (captured > dirSyncedGen) dirSyncedGen = captured
    needInitialDirSync = false
  }
  const syncLedgerDirSync = () => {
    const captured = publishGen
    syncDirSync(dir)
    if (captured > dirSyncedGen) dirSyncedGen = captured
    needInitialDirSync = false
  }
  const dirSyncOwed = () => publishGen > dirSyncedGen
  const ensureDirSync = async () => {
    await payMkdirDebt()
    if (!dirSyncOwed()) return
    for (let round = 0; round < 4; round += 1) {
      await syncLedgerDir()
      if (!dirSyncOwed()) return
    }
    await syncLedgerDir()
  }

  // Instance-level per-book durability state table, completely independent of the LRU
  // `books` cache and the `writing`/`lastWrite` queues, scoped to `dropGen`.
  /** @type {Map<string, { gen: number, targetSize: number }>} */
  const pendingRepair = new Map()
  let fileSyncDebtSeq = 0
  /** @type {Map<string, { gen: number, seq: number }>} */
  const pendingFileSync = new Map()
  /** @type {Map<string, { gen: number, publishGen: number }>} */
  const pendingDirSync = new Map()
  /** @type {Map<string, { gen: number, objects: WeakSet<object> }>} */
  const pendingRecords = new Map()
  /** @type {Map<string, { gen: number, entries: Array<{ objects: WeakSet<object>, count: number, fingerprint: string, hasTransform: boolean }> }>} */
  const pendingMerges = new Map()
  /** @type {Map<string, { gen: number, error: unknown }>} */
  const pendingDropFailure = new Map()

  const markRepairPending = (book, gen, targetSize) => {
    if ((dropGen.get(book) ?? 0) !== gen) return
    const prev = pendingRepair.get(book)
    const nextSize = prev !== undefined && prev.gen === gen ? Math.min(prev.targetSize, targetSize) : targetSize
    pendingRepair.set(book, { gen, targetSize: nextSize })
  }
  const markFileSyncPending = (book, gen) => {
    if ((dropGen.get(book) ?? 0) !== gen) return
    fileSyncDebtSeq += 1
    pendingFileSync.set(book, { gen, seq: fileSyncDebtSeq })
  }
  const markDirSyncPending = (book, gen) => {
    if ((dropGen.get(book) ?? 0) !== gen) return
    pendingDirSync.set(book, { gen, publishGen })
  }
  const markPendingRecord = (book, gen, record) => {
    if ((dropGen.get(book) ?? 0) !== gen) return
    if (record === null || typeof record !== 'object') return
    let slot = pendingRecords.get(book)
    if (slot === undefined || slot.gen !== gen) {
      slot = { gen, objects: new WeakSet() }
      pendingRecords.set(book, slot)
    }
    slot.objects.add(record)
  }
  const hasPendingRecord = (book, gen, record) => {
    if (record === null || typeof record !== 'object') return false
    const slot = pendingRecords.get(book)
    return slot !== undefined && slot.gen === gen && slot.objects.has(record)
  }
  const clearPendingRecord = (book, gen, record) => {
    if (record === null || typeof record !== 'object') return
    const slot = pendingRecords.get(book)
    if (slot !== undefined && slot.gen === gen) slot.objects.delete(record)
  }
  const fingerprintRecords = records => createHash('sha256').update(records.map(r => JSON.stringify(r)).join('\n')).digest('hex')
  const addPendingMerge = (book, gen, idlessRecords, hasTransform) => {
    if ((dropGen.get(book) ?? 0) !== gen || idlessRecords.length === 0) return null
    const cred = {
      objects: new WeakSet(idlessRecords),
      count: idlessRecords.length,
      fingerprint: fingerprintRecords(idlessRecords),
      hasTransform,
    }
    let slot = pendingMerges.get(book)
    if (slot === undefined || slot.gen !== gen) {
      slot = { gen, entries: [] }
      pendingMerges.set(book, slot)
    }
    slot.entries.push(cred)
    return cred
  }
  const matchPendingMerge = (book, gen, idlessRecords, hasTransform) => {
    if (idlessRecords.length === 0) return null
    const slot = pendingMerges.get(book)
    if (slot === undefined || slot.gen !== gen || slot.entries.length === 0) return null
    let fp
    for (const cred of slot.entries) {
      if (cred.hasTransform !== hasTransform || cred.count !== idlessRecords.length) continue
      if (idlessRecords.every(r => cred.objects.has(r))) return cred
      if (fp === undefined) fp = fingerprintRecords(idlessRecords)
      if (cred.fingerprint === fp) return cred
    }
    return null
  }
  const removePendingMerge = (book, gen, cred) => {
    if (cred === null) return
    const slot = pendingMerges.get(book)
    if (slot === undefined || slot.gen !== gen) return
    const at = slot.entries.indexOf(cred)
    if (at >= 0) slot.entries.splice(at, 1)
    if (slot.entries.length === 0) pendingMerges.delete(book)
  }
  const clearBookWriteDebtForRewrite = (book, gen) => {
    const rep = pendingRepair.get(book)
    if (rep !== undefined && rep.gen === gen) pendingRepair.delete(book)
    const fsync = pendingFileSync.get(book)
    if (fsync !== undefined && fsync.gen === gen) pendingFileSync.delete(book)
  }
  const clearBookDurabilityForDrop = (book) => {
    pendingRepair.delete(book)
    pendingFileSync.delete(book)
    pendingDirSync.delete(book)
    pendingRecords.delete(book)
    pendingMerges.delete(book)
    pendingDropFailure.delete(book)
  }
  const hasBookDurabilityDebt = (book) => {
    const gen = dropGen.get(book) ?? 0
    const dropFail = pendingDropFailure.get(book)
    if (dropFail !== undefined && dropFail.gen === gen) return true
    const rep = pendingRepair.get(book)
    if (rep !== undefined && rep.gen === gen) return true
    const fsync = pendingFileSync.get(book)
    if (fsync !== undefined && fsync.gen === gen) return true
    const dirPending = pendingDirSync.get(book)
    if (dirPending !== undefined && dirPending.gen === gen && dirPending.publishGen > dirSyncedGen) return true
    return mkdirDebt.size > 0 || dirSyncOwed()
  }

  const settlePendingDrop = async (book, lease) => {
    const dropFail = pendingDropFailure.get(book)
    if (dropFail === undefined) return
    const gen = dropGen.get(book) ?? 0
    if (dropFail.gen !== gen) {
      pendingDropFailure.delete(book)
      return
    }
    assertWriteLease(lease, `ledger:${book}`)
    let removed = false
    try {
      await unlink(pathOf(book))
      removed = true
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        pendingDropFailure.set(book, { gen, error })
        throw error
      }
    }
    if (pendingDropFailure.get(book) === dropFail) pendingDropFailure.delete(book)
    if (removed) {
      notePublish()
      markDirSyncPending(book, gen)
      await ensureDirSync()
    }
  }

  const payPendingRepair = async (book, lease) => {
    const pending = pendingRepair.get(book)
    if (pending === undefined) return
    if ((dropGen.get(book) ?? 0) !== pending.gen) {
      pendingRepair.delete(book)
      return
    }
    assertWriteLease(lease, `ledger:${book}`)
    let fh
    try {
      fh = await openFile(pathOf(book), 'r+')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (pendingRepair.get(book) === pending) pendingRepair.delete(book)
        return
      }
      await assertOpenErrorNotDirectory(error, pathOf(book))
      throw error
    }
    try {
      const st = await fh.stat()
      assertNotDirectory(st, pathOf(book))
      if (st.size > pending.targetSize) {
        assertWriteLease(lease, `ledger:${book}`)
        await fh.truncate(pending.targetSize)
      }
      await fh.sync()
      if (pendingRepair.get(book) === pending) {
        pendingRepair.delete(book)
        const cached = books.get(book)
        if (cached !== undefined && !cached.readOnly && (dropGen.get(book) ?? 0) === pending.gen) {
          const repairedSize = Math.min(st.size, pending.targetSize)
          const delta = repairedSize - cached.bytes
          cached.size = repairedSize
          cached.bytes = repairedSize
          if (books.get(book) === cached) totalBytes += delta
          if (repairedSize === 0) {
            cached.torn = false
          } else {
            const last = Buffer.alloc(1)
            const { bytesRead } = await fh.read(last, 0, 1, repairedSize - 1)
            cached.torn = bytesRead === 1 && last[0] !== 0x0a
          }
        }
      }
    } finally {
      await fh.close().catch(() => {})
    }
  }

  const payPendingFileSync = async (book) => {
    const pending = pendingFileSync.get(book)
    if (pending === undefined) return
    if ((dropGen.get(book) ?? 0) !== pending.gen) {
      pendingFileSync.delete(book)
      return
    }
    await syncFile(pathOf(book))
    if (pendingFileSync.get(book) === pending) pendingFileSync.delete(book)
  }

  const confirmBookDurability = async (book, lease) => {
    const gen = dropGen.get(book) ?? 0
    const dropFail = pendingDropFailure.get(book)
    if (dropFail !== undefined) {
      if (dropFail.gen !== gen) pendingDropFailure.delete(book)
      else throw dropFail.error
    }
    await payPendingRepair(book, lease)
    await payPendingFileSync(book)
    if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
    const dirPending = pendingDirSync.get(book)
    if (dirPending !== undefined && (dirPending.gen !== (dropGen.get(book) ?? 0) || dirSyncedGen >= dirPending.publishGen)) {
      pendingDirSync.delete(book)
    }
  }

  // Serializes durability confirmation (especially disk-mutating `payPendingRepair`
  // truncation) onto the per-book write queue so `flush()`, `written()`, and empty
  // `mergeRecords()` can never race `fh.truncate()` against a concurrent write.
  // Does not overwrite `lastWrite` so `written()` keeps observing the real last write.
  const enqueueBookDurability = (book, explicitLease, check) => {
    const prev = writing.get(book)
    if (prev === undefined && !hasBookDurabilityDebt(book)) return Promise.resolve()
    const lease = explicitLease !== undefined ? explicitLease : (leaseAware() ? rt.teamWriteLease() : undefined)
    const barrierRun = (prev ?? Promise.resolve()).then(async () => {
      if (check !== undefined && !check()) return
      await confirmBookDurability(book, lease)
    })
    const barrierCurrent = barrierRun.catch(() => {}).finally(() => {
      if (writing.get(book) === barrierCurrent) {
        writing.delete(book)
        evict()
      }
    })
    writing.set(book, barrierCurrent)
    return barrierRun
  }

  const queueConfirmBarrier = (book, lease) => {
    const confirmRun = (writing.get(book) ?? Promise.resolve()).then(async () => {
      assertWriteLease(lease, `ledger:${book}`)
      await confirmBookDurability(book, lease)
    })
    const confirmCurrent = confirmRun.catch((error) => {
      rt.warn('ds-bot: durability barrier for %s was not confirmed: %s', book, error?.message ?? error)
    }).finally(() => {
      if (writing.get(book) === confirmCurrent) {
        writing.delete(book)
        evict()
      }
      if (lastWrite.get(book) === confirmRun) lastWrite.delete(book)
    })
    lastWrite.set(book, confirmRun)
    writing.set(book, confirmCurrent)
  }
  // While a whole-book rewrite (prepend/mergeRecords) is queued, every record `append`
  // or `prepend` adds to memory after that rewrite's call time lands in the rewrite's
  // exclusion set. A rewrite covers exactly what was already on disk or queued before it:
  // its write step reads the live memory minus its exclusions, so a later record is never
  // written twice, and a record an earlier rewrite transformed is matched by position in
  // memory rather than by an object identity the transform may have replaced.
  /** @type {Map<string, Set<Set<object>>>} */
  const activeRewrites = new Map()
  const noteAdded = (book, records) => {
    const set = activeRewrites.get(book)
    if (set === undefined) return
    for (const excluded of set) for (const record of records) excluded.add(record)
  }
  const trackRewrite = (book) => {
    const excluded = new Set()
    let set = activeRewrites.get(book)
    if (set === undefined) {
      set = new Set()
      activeRewrites.set(book, set)
    }
    set.add(excluded)
    const untrack = () => {
      set.delete(excluded)
      if (set.size === 0 && activeRewrites.get(book) === set) activeRewrites.delete(book)
    }
    return { excluded, untrack }
  }
  /** @type {Map<string, (book: string) => object[] | undefined>} */
  const importers = new Map()
  /** @type {Map<string, Promise<object>>} */
  const opening = new Map()
  // Records currently held in memory that have not yet been confirmed written to disk
  // (in-flight appends/prepends, read-only mutations, or unpersisted legacy imports).
  const unpersisted = new WeakSet()
  /** @type {Map<string, number>} */
  const persistedGen = new Map()
  const bumpPersistedGen = (book) => {
    persistedGen.set(book, (persistedGen.get(book) ?? 0) + 1)
  }
  const clearImportedUnpersisted = (entry) => {
    if (!Array.isArray(entry.importedRecords)) return
    for (const item of entry.importedRecords) unpersisted.delete(item)
    entry.importedRecords = undefined
  }
  let disposed = false

  const evict = (keepBook) => {
    if (books.size <= MAX_BOOKS && totalBytes <= MAX_BYTES) return
    for (const [key, entry] of books) {
      if (books.size <= MAX_BOOKS && totalBytes <= MAX_BYTES) break
      if (key === keepBook || writing.has(key)) continue
      books.delete(key)
      totalBytes -= entry.bytes
    }
  }
  const touch = (book, entry) => {
    books.delete(book)
    books.set(book, entry)
  }
  const setBook = (book, entry) => {
    const prev = books.get(book)
    if (prev !== undefined) totalBytes -= prev.bytes
    books.delete(book)
    books.set(book, entry)
    totalBytes += entry.bytes
    evict(book)
  }

  const index = (records) => {
    const bySeq = new Map()
    for (const record of records) if (Number.isInteger(record.seq)) bySeq.set(record.seq, record)
    return bySeq
  }
  // What range and anchorAt look up, built on first use. An append adds to it; anything
  // else that changes the records drops it.
  const note = (view, record, at) => {
    if (Number.isInteger(record.seq)) {
      if (record.seq <= view.last) view.ascending = false
      view.first = Math.min(view.first, record.seq)
      view.last = Math.max(view.last, record.seq)
    }
    if (record.event === 'anchor') {
      if (!view.anchors.has(record.id)) view.anchors.set(record.id, { at, index: view.anchorEntries.length })
      view.anchorEntries.push({ at, id: record.id, from: record.from })
    }
  }
  const viewOf = (entry) => {
    if (entry.view !== undefined) return entry.view
    const view = { ascending: true, first: Infinity, last: -Infinity, anchors: new Map(), anchorEntries: [] }
    entry.records.forEach((record, at) => note(view, record, at))
    entry.view = view
    return view
  }
  const statOf = (book) => {
    try {
      const s = statSync(pathOf(book))
      if (s.isDirectory?.()) return undefined
      return { size: s.size, ino: s.ino, dev: s.dev }
    } catch {
      return undefined
    }
  }
  // Strict async stat: ONLY `ENOENT` means the book file does not exist. Any real I/O
  // or permission error (`EIO`, `EACCES`, `ENOTDIR`, ...) propagates so writers never
  // mistake a failed stat for an empty/absent book.
  const statOfStrictAsync = async (book) => {
    try {
      const s = await stat(pathOf(book))
      assertNotDirectory(s, pathOf(book), 'stat')
      return { size: s.size, ino: s.ino, dev: s.dev }
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }
  const readBookStrictAsync = async (book) => {
    let fh
    try {
      fh = await openFile(pathOf(book), 'r')
      const st = await fh.stat()
      assertNotDirectory(st, pathOf(book))
      const buf = await fh.readFile()
      const text = buf.toString('utf8')
      return {
        records: parseBook(text),
        size: buf.length,
        ino: st.ino,
        dev: st.dev,
        torn: buf.length > 0 && buf[buf.length - 1] !== 0x0a,
      }
    } finally {
      await fh?.close().catch(() => {})
    }
  }
  // What statOf/statOfStrictAsync report while a drop is queued or in flight: nothing.
  // The unlink rides the same write queue everything else serializes on, so a file a drop
  // is about to remove is invisible to readers and writers alike, and the next append
  // starts from a clean empty book instead of reusing pre-drop records or size.
  const statOfLive = (book) => (isDropInFlight(book) ? undefined : statOf(book))
  const statOfLiveStrictAsync = async (book) => {
    if (isDropInFlight(book)) return undefined
    const live = await statOfStrictAsync(book)
    return isDropInFlight(book) ? undefined : live
  }

  // The first use of a book reads it. A book that does not exist yet starts from what
  // an importer finds of its conversation from before the ledger (writing hosts only).
  function open(book) {
    const known = books.get(book)
    const canWrite = writes()
    // A copy read while another host wrote is stale once this host writes.
    if (known !== undefined && canWrite && !known.readOnly) {
      touch(book, known)
      evict(book)
      return known
    }
    // While a drop() for this book is still queued/in-flight, never read the doomed
    // pre-drop file off disk: return a clean empty book for the new generation.
    if (isDropInFlight(book)) {
      const fresh = {
        records: [],
        bySeq: new Map(),
        size: -1,
        bytes: 0,
        ino: 0,
        dev: 0,
        readOnly: !canWrite,
        torn: false,
      }
      if (canWrite) setBook(book, fresh)
      return fresh
    }
    const stat = !canWrite ? statOfLive(book) : undefined
    if (known !== undefined && !canWrite) {
      const currentSize = stat?.size ?? -1
      const sameFile = stat !== undefined && stat.ino !== 0 && stat.ino === known.ino && stat.dev === known.dev
      if ((stat === undefined && known.size === -1) || (!known.torn && sameFile && currentSize === known.size)) {
        touch(book, known)
        evict(book)
        return known
      }
      // Incremental read-only tail: when the same file grew and ended cleanly, read only the appended bytes.
      if (sameFile && currentSize > known.size && known.size > 0 && !known.torn) {
        let fd
        let validTail = false
        try {
          fd = openSync(pathOf(book), 'r')
          const fdStat = fstatSync(fd)
          if (!fdStat.isDirectory?.() && fdStat.ino !== 0 && fdStat.ino === known.ino && fdStat.dev === known.dev && fdStat.size >= known.size) {
            const length = fdStat.size - known.size
            if (length === 0) {
              validTail = true
            } else {
              const tailBuf = Buffer.alloc(length)
              let offset = 0
              while (offset < length) {
                const bytesRead = readSync(fd, tailBuf, offset, length - offset, known.size + offset)
                if (bytesRead === 0) break
                offset += bytesRead
              }
              const chunk = tailBuf.subarray(0, offset)
              const tailText = chunk.toString('utf8')
              const added = parseBook(tailText)
              for (const record of added) {
                known.records.push(record)
                if (Number.isInteger(record.seq)) known.bySeq.set(record.seq, record)
                if (known.view !== undefined) note(known.view, record, known.records.length - 1)
              }
              known.size += offset
              known.bytes += offset
              totalBytes += offset
              if (offset > 0 && chunk[offset - 1] !== 0x0a) known.torn = true
              validTail = true
            }
          }
        } catch {
          // Fall back to a full read below.
        } finally {
          if (fd !== undefined) try { closeSync(fd) } catch {}
        }
        if (validTail) {
          touch(book, known)
          evict(book)
          return known
        }
      }
    }
    let buf
    let text
    let size = -1
    let ino = 0
    let dev = 0
    let fd
    try {
      fd = openSync(pathOf(book), 'r')
      const fileStat = fstatSync(fd)
      assertNotDirectory(fileStat, pathOf(book))
      ino = fileStat.ino
      dev = fileStat.dev
      buf = readFileSync(fd)
      size = buf.length
      text = buf.toString('utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') rt.warn('ds-bot: ledger %s could not be read: %s', book, error?.message ?? error)
    } finally {
      if (fd !== undefined) try { closeSync(fd) } catch {}
    }
    let records = text === undefined ? [] : parseBook(text)
    let pendingImport
    let pendingImportSet
    let skipCache = false
    if (text === undefined) {
      const prefix = book.slice(0, book.indexOf('-') + 1)
      const imported = importers.get(prefix)?.(book)
      if (imported !== undefined && imported.length > 0) {
        records = imported
        if (canWrite) {
          const payload = records.map(record => `${JSON.stringify(record)}\n`).join('')
          let outcome = 'failed'
          try {
            const lease = leaseAware() ? rt.teamWriteLease() : undefined
            const checkLease = () => assertWriteLease(lease, `ledger:${book}`)
            checkLease()
            mkdirDurableSync()
            checkLease()
            outcome = createExclusiveSync(pathOf(book), payload, checkLease, {
              onPublished: notePublish,
              onSyncDir: syncLedgerDirSync,
            })
          } catch (error) {
            rt.warn('ds-bot: ledger %s could not be started from earlier messages: %s', book, error?.message ?? error)
          }
          if (outcome === 'created') {
            const writtenStat = statOf(book)
            size = writtenStat?.size ?? -1
            ino = writtenStat?.ino ?? 0
            dev = writtenStat?.dev ?? 0
          } else if (outcome === 'exists') {
            // Another path created the book concurrently; discard temp import and
            // read the canonical on-disk book file instead. The foreign creation is a
            // publication this host never confirmed: it joins the owed generations and
            // the directory barrier is paid here, synchronously, before the records are
            // trusted.
            notePublish()
            try {
              syncLedgerDirSync()
            } catch (barrierError) {
              rt.warn('ds-bot: ledger %s directory barrier could not be confirmed: %s', book, barrierError?.message ?? barrierError)
            }
            let rereadFd
            try {
              rereadFd = openSync(pathOf(book), 'r')
              const rereadStat = fstatSync(rereadFd)
              assertNotDirectory(rereadStat, pathOf(book))
              ino = rereadStat.ino
              dev = rereadStat.dev
              buf = readFileSync(rereadFd)
              size = buf.length
              text = buf.toString('utf8')
              records = parseBook(text)
            } catch (rereadError) {
              if (rereadError?.code !== 'ENOENT') rt.warn('ds-bot: ledger %s could not be read: %s', book, rereadError?.message ?? rereadError)
              // Never overwrite awaiting legacy history with [] or cache an empty writable entry.
              pendingImport = payload
              pendingImportSet = new Set(records)
              skipCache = true
            } finally {
              if (rereadFd !== undefined) try { closeSync(rereadFd) } catch {}
            }
          } else {
            // Lock contention or failed write while target is still missing: keep the
            // imported records in memory for this call without caching an unpersisted
            // writable entry, and require writers to publish the import before appending.
            pendingImport = payload
            pendingImportSet = new Set(records)
            skipCache = true
          }
        }
      }
    }
    if (text === undefined && records.length > 0 && (!canWrite || pendingImport !== undefined)) {
      for (const record of records) unpersisted.add(record)
    }
    // An interruption can leave the last line without its end; the next record starts on a
    // line of its own, or it would join the cut one and be lost with it.
    const entry = {
      records,
      bySeq: index(records),
      size,
      bytes: Math.max(size, 0),
      ino,
      dev,
      readOnly: !canWrite,
      torn: buf !== undefined && buf.length > 0 && buf[buf.length - 1] !== 0x0a,
      ...(pendingImport === undefined ? {} : { pendingImport, pendingImportSet, importedRecords: [...records] }),
    }
    if (!skipCache) setBook(book, entry)
    return entry
  }

  const emptyEntry = () => ({ records: [], bySeq: new Map(), size: -1, bytes: 0, ino: 0, dev: 0, readOnly: !writes(), torn: false })

  // Non-blocking counterpart to `open(book)`: single-flight per book, racing safely
  // with sync `open()`, `append()`, `prepend()`, `mergeRecords()`, and `drop()`.
  async function openAsync(book) {
    if (disposed) return emptyEntry()
    const known = books.get(book)
    const canWrite = writes()
    if (known !== undefined && canWrite && !known.readOnly) {
      touch(book, known)
      evict(book)
      return known
    }
    const inflight = opening.get(book)
    if (inflight !== undefined) return inflight
    const gen = dropGen.get(book) ?? 0
    const job = (async () => {
      const currentKnown = books.get(book)
      const writableNow = writes()
      if (currentKnown !== undefined && writableNow && !currentKnown.readOnly) {
        touch(book, currentKnown)
        evict(book)
        return currentKnown
      }
      if (isDropInFlight(book)) {
        const fresh = emptyEntry()
        if (writableNow && books.get(book) === undefined && (dropGen.get(book) ?? 0) === gen) {
          setBook(book, fresh)
        }
        return fresh
      }
      let fileStat
      if (!writableNow) {
        try {
          fileStat = await statOfLiveStrictAsync(book)
        } catch {
          // Non-ENOENT stat error falls through to full read below, which warns safely.
        }
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      if (currentKnown !== undefined && !writableNow && !writes() && books.get(book) === currentKnown) {
        const currentSize = fileStat?.size ?? -1
        const sameFile = fileStat !== undefined && fileStat.ino !== 0 && fileStat.ino === currentKnown.ino && fileStat.dev === currentKnown.dev
        if ((fileStat === undefined && currentKnown.size === -1) || (!currentKnown.torn && sameFile && currentSize === currentKnown.size)) {
          touch(book, currentKnown)
          evict(book)
          return currentKnown
        }
        if (sameFile && currentSize > currentKnown.size && currentKnown.size > 0 && !currentKnown.torn) {
          let fh
          let validTail = false
          try {
            fh = await openFile(pathOf(book), 'r')
            const fdStat = await fh.stat()
            if (!disposed && !writes() && (dropGen.get(book) ?? 0) === gen && books.get(book) === currentKnown
              && !currentKnown.torn
              && !fdStat.isDirectory?.()
              && fdStat.ino !== 0 && fdStat.ino === currentKnown.ino && fdStat.dev === currentKnown.dev && fdStat.size >= currentKnown.size) {
              const baseSize = currentKnown.size
              const baseCount = currentKnown.records.length
              const baseRecords = currentKnown.records
              const length = fdStat.size - baseSize
              if (length === 0) {
                validTail = true
              } else {
                const tailBuf = Buffer.alloc(length)
                let offset = 0
                while (offset < length) {
                  const { bytesRead } = await fh.read(tailBuf, offset, length - offset, baseSize + offset)
                  if (bytesRead === 0) break
                  offset += bytesRead
                }
                if (offset > 0
                  && !disposed && !writes() && (dropGen.get(book) ?? 0) === gen
                  && books.get(book) === currentKnown
                  && currentKnown.size === baseSize
                  && currentKnown.records === baseRecords
                  && currentKnown.records.length === baseCount
                  && currentKnown.ino === fdStat.ino
                  && currentKnown.dev === fdStat.dev
                  && !currentKnown.torn) {
                  const chunk = tailBuf.subarray(0, offset)
                  const added = parseBook(chunk.toString('utf8'))
                  for (const record of added) {
                    currentKnown.records.push(record)
                    if (Number.isInteger(record.seq)) currentKnown.bySeq.set(record.seq, record)
                    if (currentKnown.view !== undefined) note(currentKnown.view, record, currentKnown.records.length - 1)
                  }
                  currentKnown.size += offset
                  currentKnown.bytes += offset
                  totalBytes += offset
                  if (chunk[offset - 1] !== 0x0a) currentKnown.torn = true
                  validTail = true
                } else if (!disposed && !writes() && (dropGen.get(book) ?? 0) === gen
                  && books.get(book) === currentKnown
                  && currentKnown.ino === fdStat.ino
                  && currentKnown.dev === fdStat.dev
                  && currentKnown.size >= fdStat.size
                  && !currentKnown.torn) {
                  // A concurrent sync open() already tail-read at least up to fdStat.size;
                  // discard our stale tail buffer and reuse the up-to-date cache entry.
                  validTail = true
                }
              }
            }
          } catch {
            // Fall back to a full async read below.
          } finally {
            await fh?.close().catch(() => {})
          }
          if (validTail) {
            if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
            if (!writes() && books.get(book) === currentKnown) {
              touch(book, currentKnown)
              evict(book)
              return currentKnown
            }
            // Host transitioned to writable or cache entry was replaced/evicted while
            // closing the tail handle: fall through to a fresh full read below instead
            // of returning the stale read-only entry.
          }
        }
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      if (isDropInFlight(book)) {
        const fresh = emptyEntry()
        if (writes() && books.get(book) === undefined && (dropGen.get(book) ?? 0) === gen) {
          setBook(book, fresh)
        }
        return fresh
      }
      const fullWritable = writes()
      const preFullKnown = books.get(book)
      if (preFullKnown !== undefined && fullWritable && !preFullKnown.readOnly) {
        touch(book, preFullKnown)
        evict(book)
        return preFullKnown
      }
      const preFullSize = preFullKnown?.size ?? -1
      const preFullCount = preFullKnown?.records.length ?? 0
      const preFullRecords = preFullKnown?.records
      const preFullWriting = writing.get(book)
      let buf
      let text
      let size = -1
      let ino = 0
      let dev = 0
      let fh
      try {
        fh = await openFile(pathOf(book), 'r')
        const st = await fh.stat()
        assertNotDirectory(st, pathOf(book))
        ino = st.ino
        dev = st.dev
        buf = await fh.readFile()
        size = buf.length
        text = buf.toString('utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: ledger %s could not be read: %s', book, error?.message ?? error)
      } finally {
        await fh?.close().catch(() => {})
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen || isDropInFlight(book)) return emptyEntry()
      // If a synchronous open/append/prepend/mergeRecords populated or mutated this book
      // (including in-place tail growth on the same cache entry) while we read, keep the
      // live entry — unless a read-only→writable transition invalidated it.
      const racedFull = (live) => {
        if (live === undefined) return false
        if (live !== preFullKnown) return true
        if (live.size !== preFullSize || live.records !== preFullRecords || live.records.length !== preFullCount) return true
        return false
      }
      const liveFallback = (live) => {
        if (live !== undefined) {
          const canWriteNow = writes()
          if (canWriteNow && !live.readOnly) return live
          if (!canWriteNow && live.readOnly && writes() === fullWritable) return live
        }
        return open(book)
      }
      const raced = books.get(book)
      if (racedFull(raced) || writing.get(book) !== preFullWriting || writes() !== fullWritable) {
        return liveFallback(raced)
      }
      let records = text === undefined ? [] : parseBook(text)
      let ranImport = false
      let importAborted = false
      let importQueuedBehind = false
      if (text === undefined) {
        const prefix = book.slice(0, book.indexOf('-') + 1)
        const imported = importers.get(prefix)?.(book)
        if (imported !== undefined && imported.length > 0) {
          records = imported
          if (fullWritable) {
            ranImport = true
            const importLease = leaseAware() ? rt.teamWriteLease() : undefined
            const payload = records.map(record => `${JSON.stringify(record)}\n`).join('')
            const importRun = (writing.get(book) ?? Promise.resolve()).then(async () => {
              const guard = () => {
                if (disposed || (dropGen.get(book) ?? 0) !== gen || !writes() || racedFull(books.get(book))) {
                  const err = new Error('ds-bot: ledger import superseded')
                  err.code = 'ESUPERSEDED'
                  throw err
                }
                assertWriteLease(importLease, `ledger:${book}`)
              }
              if (disposed || (dropGen.get(book) ?? 0) !== gen || !writes() || racedFull(books.get(book))) {
                importAborted = true
                return
              }
              // Strict stat: only ENOENT means the file is absent. A real I/O error
              // aborts the import instead of assuming the file does not exist.
              if (await statOfLiveStrictAsync(book) !== undefined) {
                if (!isDropInFlight(book)) notePublish()
                importAborted = true
                return
              }
              if (disposed || (dropGen.get(book) ?? 0) !== gen || !writes() || racedFull(books.get(book))) {
                importAborted = true
                return
              }
              guard()
              await mkdirDurable()
              guard()
              if (mkdirDebt.size > 0 || dirSyncOwed()) {
                await ensureDirSync()
                guard()
              }
              try {
                const outcome = await createExclusiveAsync(pathOf(book), payload, guard, {
                  onPublished: notePublish,
                  onSyncDir: syncLedgerDir,
                })
                if (outcome !== 'created') {
                  if (outcome === 'exists') notePublish()
                  importAborted = true
                  return
                }
              } catch (writeError) {
                if (writeError?.code === 'ESUPERSEDED' || writeError?.code === 'ELOCKLOST' || writeError?.code === 'bot/read-only') {
                  importAborted = true
                  return
                }
                throw writeError
              }
              const writtenStat = await statOfStrictAsync(book)
              size = writtenStat?.size ?? -1
              ino = writtenStat?.ino ?? 0
              dev = writtenStat?.dev ?? 0
            })
            const current = importRun.catch((error) => {
              importAborted = true
              rt.warn('ds-bot: ledger %s could not be started from earlier messages: %s', book, error?.message ?? error)
            }).finally(() => {
              if (writing.get(book) === current) {
                writing.delete(book)
                evict()
              } else {
                importQueuedBehind = true
              }
            })
            writing.set(book, current)
            await current
          }
        }
      }
      if (disposed || (dropGen.get(book) ?? 0) !== gen) return emptyEntry()
      const latest = books.get(book)
      const writeRaced = ranImport
        ? (importAborted || importQueuedBehind || writing.get(book) !== undefined)
        : (writing.get(book) !== preFullWriting)
      if (racedFull(latest) || writeRaced || writes() !== fullWritable) {
        return liveFallback(latest)
      }
      if (text === undefined && !fullWritable && records.length > 0) {
        for (const record of records) unpersisted.add(record)
      }
      const entry = {
        records,
        bySeq: index(records),
        size,
        bytes: Math.max(size, 0),
        ino,
        dev,
        readOnly: !fullWritable,
        torn: buf !== undefined && buf.length > 0 && buf[buf.length - 1] !== 0x0a,
      }
      setBook(book, entry)
      return entry
    })().finally(() => {
      if (opening.get(book) === job) opening.delete(book)
    })
    opening.set(book, job)
    return job
  }

  async function preload(bookNames) {
    if (disposed) return 0
    let names
    if (bookNames === undefined) {
      try {
        const entries = await readdir(dir)
        // Skip 32-char lowercase hex hashed stems during directory discovery so we never
        // create phantom hash-keyed cache entries that duplicate real books (callers with
        // non-plain book ids can still pass them explicitly in `bookNames`).
        names = entries
          .filter(name => name.endsWith('.jsonl'))
          .map(name => name.slice(0, -6))
          .filter(stem => !HASHED_BOOK_STEM.test(stem))
          .slice(0, MAX_BOOKS)
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: ledger directory could not be read: %s', error?.message ?? error)
        return 0
      }
    } else {
      names = [...new Set((Array.isArray(bookNames) ? bookNames : [bookNames]).filter(name => typeof name === 'string' && name !== ''))].slice(0, MAX_BOOKS)
    }
    if (disposed || names.length === 0) return 0
    let loadedCount = 0
    await eachLimited(names, LEDGER_CONCURRENCY, async (book) => {
      if (disposed) return
      const entry = await openAsync(book)
      if (entry.size >= 0 || entry.records.length > 0) loadedCount += 1
    })
    return loadedCount
  }

  // Appends a record: in memory at once, on disk in order.
  // Retry contract: if an append rejects after its bytes were written (e.g. fsync or
  // dir-sync failed), pass the exact same `record` object reference to retry without
  // duplicating the line (`pendingRecords` deduplicates by object identity).
  function append(book, record) {
    const entry = open(book)
    const canWrite = writes()
    if (entry.pendingImport !== undefined && books.get(book) !== entry && canWrite) {
      setBook(book, entry)
    }
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    const gen = dropGen.get(book) ?? 0
    // A record whose append wrote its complete line but whose file fsync or post-create
    // directory fsync failed keeps its memory and a dedupe credential in `pendingRecords`
    // (independent of the LRU cache). Resending that same record object never appends a
    // second copy — it only pays the owed file/dir barriers and clears the credential.
    const resend = hasPendingRecord(book, gen, record)
    if (!resend) {
      unpersisted.add(record)
      entry.records.push(record)
      noteAdded(book, [record])
      if (Number.isInteger(record.seq)) entry.bySeq.set(record.seq, record)
      if (entry.view !== undefined) note(entry.view, record, entry.records.length - 1)
    }
    if (!canWrite && !useLease) return record
    if (resend) {
      const confirmRun = (writing.get(book) ?? Promise.resolve()).then(async () => {
        if ((dropGen.get(book) ?? 0) !== gen) return
        assertWriteLease(lease, `ledger:${book}`)
        await mkdirDurable()
        assertWriteLease(lease, `ledger:${book}`)
        await confirmBookDurability(book, lease)
        clearPendingRecord(book, gen, record)
        unpersisted.delete(record)
        bumpPersistedGen(book)
      })
      const confirmCurrent = confirmRun.catch((error) => {
        rt.warn('ds-bot: a record of %s was not confirmed: %s', book, error?.message ?? error)
      }).finally(() => {
        if (writing.get(book) === confirmCurrent) {
          writing.delete(book)
          evict()
        }
        if (lastWrite.get(book) === confirmRun) lastWrite.delete(book)
      })
      lastWrite.set(book, confirmRun)
      writing.set(book, confirmCurrent)
      evict(book)
      return record
    }
    let addedBytes = 0
    let touchedDisk = false
    let repairedClean = false
    let repairedSize = -1
    let landed = false
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      if ((dropGen.get(book) ?? 0) !== gen) return
      assertWriteLease(lease, `ledger:${book}`)
      await settlePendingDrop(book, lease)
      assertWriteLease(lease, `ledger:${book}`)
      if (entry.pendingImport !== undefined) {
        await mkdirDurable()
        assertWriteLease(lease, `ledger:${book}`)
        const outcome = await createExclusiveAsync(
          pathOf(book),
          entry.pendingImport,
          () => assertWriteLease(lease, `ledger:${book}`),
          { onPublished: notePublish, onSyncDir: syncLedgerDir },
        )
        if (outcome === 'contended') {
          const err = new Error(`ds-bot: ledger ${book} import is still in progress`)
          err.code = 'EBUSY'
          throw err
        }
        if (outcome === 'exists') {
          // Another writer won creation: discard loser's speculative import snapshot,
          // confirm the foreign publication's directory barrier, re-read the winner
          // from disk, and preserve only locally queued writes after the winner.
          notePublish()
          markDirSyncPending(book, gen)
          await ensureDirSync()
          assertWriteLease(lease, `ledger:${book}`)
          const winner = await readBookStrictAsync(book)
          const loserSet = entry.pendingImportSet ?? new Set()
          const localKept = entry.records.filter(item => !loserSet.has(item))
          const rebuilt = winner.records.concat(localKept)
          const delta = winner.size - entry.bytes
          entry.records = rebuilt
          entry.bySeq = index(rebuilt)
          entry.view = undefined
          entry.size = winner.size
          entry.bytes = winner.size
          entry.ino = winner.ino
          entry.dev = winner.dev
          entry.torn = winner.torn
          if (books.get(book) === entry) totalBytes += delta
        } else {
          const st = await statOfStrictAsync(book)
          if (st !== undefined) {
            const delta = st.size - entry.bytes
            entry.size = st.size
            entry.bytes = st.size
            entry.ino = st.ino
            entry.dev = st.dev
            if (books.get(book) === entry) totalBytes += delta
          }
        }
        entry.pendingImport = undefined
        entry.pendingImportSet = undefined
        clearImportedUnpersisted(entry)
      }
      await mkdirDurable()
      assertWriteLease(lease, `ledger:${book}`)
      // Pay any outstanding repair, file fsync, or directory barrier before opening
      // the book for a new append, then re-verify the write lease before mutating disk.
      await confirmBookDurability(book, lease)
      assertWriteLease(lease, `ledger:${book}`)
      if ((dropGen.get(book) ?? 0) !== gen) return

      // Single-FileHandle append: open existing ('r+') or atomically create ('wx+').
      // Only ENOENT triggers creation; EIO/EACCES/EISDIR propagate directly so a failed
      // open/stat can never be mistaken for an empty file and truncate an existing book.
      const filePath = pathOf(book)
      let fh
      let createdFile = false
      try {
        fh = await openFile(filePath, 'r+')
      } catch (openError) {
        if (openError?.code !== 'ENOENT') {
          await assertOpenErrorNotDirectory(openError, filePath)
          throw openError
        }
        try {
          fh = await openFile(filePath, 'wx+')
          createdFile = true
          notePublish()
          markDirSyncPending(book, gen)
        } catch (createError) {
          if (createError?.code !== 'EEXIST') {
            await assertOpenErrorNotDirectory(createError, filePath)
            throw createError
          }
          notePublish()
          markDirSyncPending(book, gen)
          try {
            fh = await openFile(filePath, 'r+')
          } catch (retryError) {
            await assertOpenErrorNotDirectory(retryError, filePath)
            throw retryError
          }
        }
      }
      try {
        const preStat = await fh.stat()
        assertNotDirectory(preStat, filePath)
        const priorSize = preStat.size
        // Re-check lease and drop generation after open/stat awaits, before mutating bytes.
        assertWriteLease(lease, `ledger:${book}`)
        if ((dropGen.get(book) ?? 0) !== gen) return
        let prefixNewline = false
        if (priorSize > 0 && (entry.torn || priorSize !== entry.size)) {
          const lastByte = Buffer.alloc(1)
          const { bytesRead } = await fh.read(lastByte, 0, 1, priorSize - 1)
          prefixNewline = bytesRead === 1 && lastByte[0] !== 0x0a
        }
        const line = `${prefixNewline ? '\n' : ''}${JSON.stringify(record)}\n`
        const lineBuf = Buffer.from(line, 'utf8')
        addedBytes = lineBuf.length
        touchedDisk = true
        try {
          let written = 0
          while (written < lineBuf.length) {
            const { bytesWritten } = await fh.write(lineBuf, written, lineBuf.length - written, priorSize + written)
            if (bytesWritten === 0) throw Object.assign(new Error('ds-bot: short write while appending ledger record'), { code: 'EIO' })
            written += bytesWritten
          }
          await fh.sync()
        } catch (writeError) {
          // Inspect what actually landed on THIS SAME FileHandle.
          let inspected = false
          let postSize = -1
          try {
            const postStat = await fh.stat()
            postSize = postStat.size
            inspected = true
          } catch (statError) {
            rt.warn('ds-bot: ledger %s could not inspect file after append failure: %s', book, statError?.message ?? statError)
          }
          if (inspected && postSize >= priorSize + lineBuf.length) {
            let tailMatches = false
            try {
              const tail = Buffer.alloc(lineBuf.length)
              let offset = 0
              while (offset < lineBuf.length) {
                const { bytesRead } = await fh.read(tail, offset, lineBuf.length - offset, priorSize + offset)
                if (bytesRead === 0) break
                offset += bytesRead
              }
              tailMatches = offset === lineBuf.length && tail.equals(lineBuf)
            } catch { /* unreadable: cannot verify complete line */ }
            if (tailMatches) {
              // Complete line landed on disk; only fh.sync() failed. Keep memory, record
              // fileSyncPending + identity credential in the LRU-independent state table.
              markFileSyncPending(book, gen)
              markPendingRecord(book, gen, record)
              entry.torn = false
              const delta = postSize - entry.bytes
              entry.size = postSize
              entry.bytes = postSize
              entry.ino = preStat.ino
              entry.dev = preStat.dev
              if (books.get(book) === entry) totalBytes += delta
              landed = true
              throw writeError
            }
          }
          // Nothing landed, or partial bytes landed: repair on the SAME FileHandle back
          // to `priorSize` and fsync. If repair itself fails, mark `pendingRepair` so no
          // subsequent append can blindly write behind an unrepaired partial line.
          if (inspected && postSize === priorSize) {
            repairedClean = true
            repairedSize = priorSize
          } else {
            try {
              await fh.truncate(priorSize)
              await fh.sync()
              repairedClean = true
              repairedSize = priorSize
            } catch (repairError) {
              markRepairPending(book, gen, priorSize)
              rt.warn('ds-bot: ledger %s could not be repaired after a partial write: %s', book, repairError?.message ?? repairError)
            }
          }
          throw writeError
        }
        entry.torn = false
        const finalSize = priorSize + addedBytes
        const delta = finalSize - entry.bytes
        entry.size = finalSize
        entry.bytes = finalSize
        entry.ino = preStat.ino
        entry.dev = preStat.dev
        if (books.get(book) === entry) totalBytes += delta
        landed = true
      } finally {
        await fh.close().catch(() => {})
      }
      // The complete line is flushed to disk now. If this append created the file (or
      // initial directory confirmation is owed), record the publication and pay the
      // directory barrier; if directory fsync fails, keep the record in memory AND keep
      // its identity credential in `pendingRecords` so a resend only pays the barrier.
      if (createdFile || needInitialDirSync) {
        needInitialDirSync = false
        if (!createdFile) {
          notePublish()
          markDirSyncPending(book, gen)
        }
      }
      if (mkdirDebt.size > 0 || dirSyncOwed()) {
        markPendingRecord(book, gen, record)
        await ensureDirSync()
        clearPendingRecord(book, gen, record)
        const dirPending = pendingDirSync.get(book)
        if (dirPending !== undefined && dirSyncedGen >= dirPending.publishGen) pendingDirSync.delete(book)
      }
      unpersisted.delete(record)
      bumpPersistedGen(book)
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: a record of %s was not written: %s', book, error?.message ?? error)
      if (landed) return
      if (books.get(book) !== entry) return
      // Replace the array reference on rollback so incremental readers (`delivery.js`) can
      // detect mutations in O(1) via reference identity.
      entry.records = entry.records.filter(item => item !== record)
      entry.view = undefined
      if (Number.isInteger(record.seq) && entry.bySeq.get(record.seq) === record) entry.bySeq = index(entry.records)
      if (touchedDisk) {
        if (repairedClean) {
          entry.size = repairedSize
          if (repairedSize >= 0) {
            totalBytes += repairedSize - entry.bytes
            entry.bytes = repairedSize
          }
        } else {
          entry.torn = true
          entry.size = -1
        }
      } else if (error?.code === 'EISDIR') {
        entry.size = -1
      }
    }).finally(() => {
      if (writing.get(book) === current) {
        writing.delete(book)
        if (entry.pendingImport !== undefined && books.get(book) === entry) {
          books.delete(book)
          totalBytes -= entry.bytes
        }
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
    evict(book)
    return record
  }

  // Everything appended so far is on disk — and crash-durable: before flush confirms
  // anything, every owed repair, file fsync, drop error, and directory barrier is paid
  // in sequence on the book's write queue so repair truncation never races new writes.
  const flush = async (book) => {
    if (book !== undefined) {
      await enqueueBookDurability(book)
      return
    }
    const tracked = new Set([
      ...writing.keys(),
      ...pendingRepair.keys(),
      ...pendingFileSync.keys(),
      ...pendingDirSync.keys(),
      ...pendingDropFailure.keys(),
    ])
    await Promise.all(Array.from(tracked, b => enqueueBookDurability(b)))
    if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
  }

  // Prepends earlier records before what the book already holds, once, oldest first.
  function prepend(book, records) {
    const entry = open(book)
    const canWrite = writes()
    if (entry.pendingImport !== undefined && books.get(book) !== entry && canWrite) {
      setBook(book, entry)
    }
    const added = []
    const seen = new Set()
    for (const record of records) {
      if (!Number.isInteger(record?.seq) || entry.bySeq.has(record.seq) || seen.has(record.seq)) continue
      seen.add(record.seq)
      added.push(record)
    }
    if (added.length === 0) {
      if (canWrite && hasBookDurabilityDebt(book)) {
        const lease = leaseAware() ? rt.teamWriteLease() : undefined
        queueConfirmBarrier(book, lease)
      }
      return 0
    }
    added.sort((a, b) => a.seq - b.seq)
    for (const record of added) unpersisted.add(record)
    noteAdded(book, added)
    entry.records = added.concat(entry.records)
    entry.view = undefined
    for (const record of added) entry.bySeq.set(record.seq, record)
    const useLease = leaseAware()
    if (rt.readOnly?.() !== undefined || (!canWrite && !useLease)) return added.length
    const lease = useLease ? rt.teamWriteLease() : undefined
    const gen = dropGen.get(book) ?? 0
    const { excluded, untrack } = trackRewrite(book)
    let activeAdded = added
    let wasTorn = false
    let deltaBytes = 0
    let touchedDisk = false
    let landed = false
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      try {
        if ((dropGen.get(book) ?? 0) !== gen) return
        assertWriteLease(lease, `ledger:${book}`)
        await settlePendingDrop(book, lease)
        assertWriteLease(lease, `ledger:${book}`)
        if (entry.pendingImport !== undefined) {
          await mkdirDurable()
          assertWriteLease(lease, `ledger:${book}`)
          const outcome = await createExclusiveAsync(
            pathOf(book),
            entry.pendingImport,
            () => assertWriteLease(lease, `ledger:${book}`),
            { onPublished: notePublish, onSyncDir: syncLedgerDir },
          )
          if (outcome === 'contended') {
            const err = new Error(`ds-bot: ledger ${book} import is still in progress`)
            err.code = 'EBUSY'
            throw err
          }
          if (outcome === 'exists') {
            // Another writer won creation: discard loser's speculative import, confirm
            // the foreign directory barrier, re-read the winner from disk, and recompute
            // this prepend against the winner so we never overwrite it with stale data.
            notePublish()
            markDirSyncPending(book, gen)
            await ensureDirSync()
            assertWriteLease(lease, `ledger:${book}`)
            const winner = await readBookStrictAsync(book)
            const loserSet = entry.pendingImportSet ?? new Set()
            const prevAddedSet = new Set(activeAdded)
            const otherLocal = entry.records.filter(item => !loserSet.has(item) && !prevAddedSet.has(item))
            const winnerBySeq = index(winner.records)
            const recomputed = []
            const seenRecomputed = new Set()
            for (const rec of records) {
              if (!Number.isInteger(rec?.seq) || winnerBySeq.has(rec.seq) || seenRecomputed.has(rec.seq)) continue
              seenRecomputed.add(rec.seq)
              recomputed.push(rec)
            }
            recomputed.sort((a, b) => a.seq - b.seq)
            for (const rec of recomputed) unpersisted.add(rec)
            activeAdded = recomputed
            const rebuilt = recomputed.concat(winner.records, otherLocal)
            const delta = winner.size - entry.bytes
            entry.records = rebuilt
            entry.bySeq = index(rebuilt)
            entry.view = undefined
            entry.size = winner.size
            entry.bytes = winner.size
            entry.ino = winner.ino
            entry.dev = winner.dev
            entry.torn = winner.torn
            if (books.get(book) === entry) totalBytes += delta
            entry.pendingImport = undefined
            entry.pendingImportSet = undefined
            clearImportedUnpersisted(entry)
            if (recomputed.length === 0) {
              landed = true
              await confirmBookDurability(book, lease)
              bumpPersistedGen(book)
              return
            }
          } else {
            entry.pendingImport = undefined
            entry.pendingImportSet = undefined
            clearImportedUnpersisted(entry)
          }
        }
        wasTorn = entry.torn
        const snapshotRecords = entry.records.filter(record => !excluded.has(record))
        for (const rec of snapshotRecords) {
          if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) {
            throw new TypeError('ds-bot: ledger prepend requires plain record objects')
          }
        }
        const snapshot = snapshotRecords.map(record => `${JSON.stringify(record)}\n`).join('')
        const nextBytes = Buffer.byteLength(snapshot)
        await mkdirDurable()
        assertWriteLease(lease, `ledger:${book}`)
        await ensureDirSync()
        assertWriteLease(lease, `ledger:${book}`)
        if ((dropGen.get(book) ?? 0) !== gen) return
        const temp = `${pathOf(book)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
        const onReplaced = () => {
          notePublish()
          markDirSyncPending(book, gen)
          clearBookWriteDebtForRewrite(book, gen)
          landed = true
          touchedDisk = true
          entry.torn = false
          deltaBytes = nextBytes - entry.bytes
          if (books.get(book) === entry) totalBytes += deltaBytes
          entry.size = nextBytes
          entry.bytes = nextBytes
        }
        try {
          await writeFileFlushed(temp, snapshot, 'utf8')
          assertWriteLease(lease, `ledger:${book}`)
          await replaceFile(temp, pathOf(book), () => assertWriteLease(lease, `ledger:${book}`), { sync: useLease, onReplaced })
          if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
          const dirPending = pendingDirSync.get(book)
          if (dirPending !== undefined && dirSyncedGen >= dirPending.publishGen) pendingDirSync.delete(book)
        } catch (error) {
          await unlink(temp).catch(() => {})
          throw error
        }
        for (const record of activeAdded) unpersisted.delete(record)
        bumpPersistedGen(book)
      } finally {
        untrack()
      }
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: earlier records of %s were not written: %s', book, error?.message ?? error)
      if (landed) return
      if (books.get(book) !== entry) return
      const dropped = new Set(activeAdded)
      entry.records = entry.records.filter(record => !dropped.has(record))
      entry.view = undefined
      entry.bySeq = index(entry.records)
      if (wasTorn) entry.torn = true
      if (touchedDisk) entry.size = -1
      const rolledBytes = Math.max(0, entry.bytes - deltaBytes)
      totalBytes += rolledBytes - entry.bytes
      entry.bytes = rolledBytes
    }).finally(() => {
      if (writing.get(book) === current) {
        writing.delete(book)
        if (entry.pendingImport !== undefined && books.get(book) === entry) {
          books.delete(book)
          totalBytes -= entry.bytes
        }
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
    evict(book)
    return added.length
  }

  // Durably merges legacy records (e.g. from state.exchanges) ahead of any newer records
  // in `book`, deduplicating by record.id. Returns true only when every incoming record
  // is confirmed on disk (either already present on an existing book file or atomically
  // written); returns false on write failure, read-only transition, or concurrent drop(book).
  async function mergeRecords(book, incoming, transform) {
    if (!writes()) return false
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    const leaseOk = () => {
      try {
        assertWriteLease(lease, `ledger:${book}`)
        return true
      } catch {
        return false
      }
    }
    if (!leaseOk()) return false
    const list = Array.isArray(incoming) ? incoming.filter(record => record !== null && typeof record === 'object' && !Array.isArray(record)) : []
    const gen = dropGen.get(book) ?? 0
    if (list.length === 0 && transform === undefined) {
      if (!hasBookDurabilityDebt(book) && !writing.has(book)) return true
      try {
        await enqueueBookDurability(book, lease, () => leaseOk() && (dropGen.get(book) ?? 0) === gen)
      } catch {
        return false
      }
      return leaseOk() && (dropGen.get(book) ?? 0) === gen
    }
    const { excluded, untrack } = trackRewrite(book)
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      try {
        if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
        try {
          await settlePendingDrop(book, lease)
        } catch {
          return false
        }
        if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
        let diskText
        try {
          diskText = await readFile(pathOf(book), 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
        const existingOnDisk = diskText !== undefined
        let liveAtRead = books.get(book)
        if ((liveAtRead === undefined || liveAtRead.readOnly) && diskText !== undefined) {
          const seededRecords = parseBook(diskText)
          const seededStat = statOf(book)
          const seeded = {
            records: seededRecords,
            bySeq: index(seededRecords),
            size: seededStat?.size ?? Buffer.byteLength(diskText),
            bytes: seededStat?.size ?? Buffer.byteLength(diskText),
            ino: seededStat?.ino ?? 0,
            dev: seededStat?.dev ?? 0,
            readOnly: false,
            torn: diskText.length > 0 && !diskText.endsWith('\n'),
          }
          setBook(book, seeded)
          liveAtRead = seeded
        }
        const confirmWithoutWriting = async () => {
          try {
            await confirmBookDurability(book, lease)
          } catch {
            return false
          }
          return leaseOk() && (dropGen.get(book) ?? 0) === gen
        }
        for (let retries = 0; ; retries += 1) {
          const useMemory = liveAtRead !== undefined && !liveAtRead.readOnly
          const current = useMemory ? liveAtRead.records.filter(record => !excluded.has(record)) : []
          const existingIds = new Set()
          for (const record of current) {
            if (record?.event === undefined && typeof record?.id === 'string' && record.id !== '') {
              existingIds.add(record.id)
            }
          }
          const deduped = []
          const seenIncoming = new Map()
          const idlessIncoming = []
          for (const record of list) {
            if (typeof record.id === 'string' && record.id !== '') {
              if (existingIds.has(record.id)) continue
              const prevAt = seenIncoming.get(record.id)
              if (prevAt !== undefined) deduped[prevAt] = record
              else {
                seenIncoming.set(record.id, deduped.length)
                deduped.push(record)
              }
            } else {
              deduped.push(record)
              idlessIncoming.push(record)
            }
          }
          // Recognize a retry of an already-published id-less merge whose post-rename
          // directory barrier failed: pay the owed barrier instead of writing duplicates.
          if (existingOnDisk && idlessIncoming.length > 0 && deduped.length === idlessIncoming.length) {
            const matchedCred = matchPendingMerge(book, gen, idlessIncoming, transform !== undefined)
            if (matchedCred !== null) {
              const ok = await confirmWithoutWriting()
              if (ok) removePendingMerge(book, gen, matchedCred)
              return ok
            }
          }
          if (existingOnDisk && deduped.length === 0 && transform === undefined) return await confirmWithoutWriting()
          const combined = deduped.length > 0 ? deduped.concat(current) : current
          const merged = transform === undefined ? combined : combined.map(transform)
          // Validate EVERY record before serializing or touching disk: a transform
          // returning undefined/null/primitive/array must fail cleanly before rename.
          for (const record of merged) {
            if (record === null || typeof record !== 'object' || Array.isArray(record)) {
              throw new TypeError('ds-bot: ledger merge transform must return plain record objects')
            }
          }
          if (existingOnDisk && deduped.length === 0 && merged.every((record, i) => record === current[i])) return await confirmWithoutWriting()
          if (merged.length === 0) return await confirmWithoutWriting()
          const snapshot = merged.map(record => `${JSON.stringify(record)}\n`).join('')
          const nextBytes = Buffer.byteLength(snapshot)
          await mkdirDurable()
          if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
          try {
            await ensureDirSync()
          } catch {
            return false
          }
          if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
          const temp = `${pathOf(book)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
          // Build the committed record array and `bySeq` index inside `guard()` BEFORE
          // `renameSync` executes. `commitMemory` (the `onReplaced` callback) then runs
          // ONLY zero-throw pointer assignments and publication accounting, so it can
          // never throw after rename(2) has already published the new file.
          let prepared = null
          const guard = () => {
            const superseded = () => {
              const error = new Error('ds-bot: ledger merge superseded')
              error.code = 'ESUPERSEDED'
              throw error
            }
            if ((dropGen.get(book) ?? 0) !== gen) superseded()
            assertWriteLease(lease, `ledger:${book}`)
            const liveNow = books.get(book)
            if (liveAtRead !== undefined && liveNow !== liveAtRead) superseded()
            if (liveAtRead === undefined && liveNow !== undefined) {
              const error = new Error('ds-bot: ledger merge must re-read its coverage')
              error.code = 'EREMERGE'
              throw error
            }
            if (liveNow !== undefined && !liveNow.readOnly) {
              const next = []
              let coveredAt = 0
              let inserted = false
              for (const record of liveNow.records) {
                if (excluded.has(record)) {
                  next.push(record)
                  continue
                }
                if (coveredAt >= current.length || record !== current[coveredAt]) continue
                if (!inserted) {
                  inserted = true
                  for (const item of merged) next.push(item)
                }
                coveredAt += 1
              }
              if (!inserted) {
                const rest = merged.slice()
                for (const record of next) rest.push(record)
                next.length = 0
                for (const record of rest) next.push(record)
              }
              prepared = {
                mode: 'update',
                live: liveNow,
                records: next,
                bySeq: index(next),
                size: nextBytes,
                bytes: nextBytes,
              }
            } else {
              prepared = {
                mode: 'create',
                entry: {
                  records: merged,
                  bySeq: index(merged),
                  size: nextBytes,
                  bytes: nextBytes,
                  ino: 0,
                  dev: 0,
                  readOnly: false,
                  torn: false,
                },
              }
            }
          }
          const commitMemory = () => {
            notePublish()
            markDirSyncPending(book, gen)
            clearBookWriteDebtForRewrite(book, gen)
            for (const record of merged) unpersisted.delete(record)
            bumpPersistedGen(book)
            if (prepared.mode === 'update') {
              const live = prepared.live
              totalBytes += prepared.bytes - live.bytes
              live.records = prepared.records
              live.bySeq = prepared.bySeq
              live.view = undefined
              live.size = prepared.size
              live.bytes = prepared.bytes
              live.torn = false
              touch(book, live)
            } else {
              const prev = books.get(book)
              if (prev !== undefined) totalBytes -= prev.bytes
              books.delete(book)
              books.set(book, prepared.entry)
              totalBytes += prepared.entry.bytes
            }
          }
          let mergeCred = null
          try {
            await writeFileFlushed(temp, snapshot, 'utf8')
            if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) {
              await unlink(temp).catch(() => {})
              return false
            }
            await replaceFile(temp, pathOf(book), guard, { sync: true, onReplaced: commitMemory })
            evict(book)
            if (idlessIncoming.length > 0) {
              mergeCred = addPendingMerge(book, gen, idlessIncoming, transform !== undefined)
            }
            if (mkdirDebt.size > 0 || dirSyncOwed()) await ensureDirSync()
            const dirPending = pendingDirSync.get(book)
            if (dirPending !== undefined && dirSyncedGen >= dirPending.publishGen) pendingDirSync.delete(book)
            if (!leaseOk() || (dropGen.get(book) ?? 0) !== gen) return false
            removePendingMerge(book, gen, mergeCred)
          } catch (error) {
            if (error?.code === 'EREMERGE' && retries < 2) {
              await unlink(temp).catch(() => {})
              const liveNow = books.get(book)
              if (liveNow === undefined || liveNow.readOnly || liveNow.pendingImport !== undefined) return false
              liveAtRead = liveNow
              continue
            }
            await unlink(temp).catch(() => {})
            if (error?.code === 'ESUPERSEDED' || error?.code === 'EREMERGE' || error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only') return false
            throw error
          }
          return true
        }
      } finally {
        untrack()
      }
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: legacy records of %s were not migrated: %s', book, error?.message ?? error)
    }).finally(() => {
      if (writing.get(book) === current) {
        writing.delete(book)
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
    try {
      return await run
    } catch {
      return false
    }
  }

  function drop(book) {
    const nextGen = (dropGen.get(book) ?? 0) + 1
    dropGen.set(book, nextGen)
    persistedGen.delete(book)
    clearBookDurabilityForDrop(book)
    const prev = books.get(book)
    if (prev !== undefined) {
      books.delete(book)
      totalBytes -= prev.bytes
    }
    lastWrite.delete(book)
    if (!writes()) return
    dropInFlightGen.set(book, nextGen)
    const lease = leaseAware() ? rt.teamWriteLease() : undefined
    let removed = false
    const run = (writing.get(book) ?? Promise.resolve()).then(async () => {
      assertWriteLease(lease, `ledger:${book}`)
      try {
        await unlink(pathOf(book))
        removed = true
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (removed) {
        notePublish()
        markDirSyncPending(book, nextGen)
        await ensureDirSync()
        const dirPending = pendingDirSync.get(book)
        if (dirPending !== undefined && dirSyncedGen >= dirPending.publishGen) pendingDirSync.delete(book)
      }
    })
    const current = run.catch((error) => {
      rt.warn('ds-bot: ledger %s could not be removed: %s', book, error?.message ?? error)
      if (!removed && (dropGen.get(book) ?? 0) === nextGen) {
        // Unlink (or lease check) itself failed — keep the real error so `flush()` and
        // `written()` propagate it instead of silently swallowing non-ENOENT failures.
        pendingDropFailure.set(book, { gen: nextGen, error })
      }
    }).finally(() => {
      if (dropInFlightGen.get(book) === nextGen) dropInFlightGen.delete(book)
      if (writing.get(book) === current) {
        writing.delete(book)
        evict()
      }
      if (lastWrite.get(book) === run) lastWrite.delete(book)
    })
    lastWrite.set(book, run)
    writing.set(book, current)
  }

  const ledger = {
    open,
    openAsync,
    preload,
    hasBook: book => books.has(book) || statOfLive(book) !== undefined,
    append,
    prepend,
    mergeRecords,
    flush,
    // Rejects when the last record of the book did not reach the disk — or when any
    // owed repair, file fsync, drop error, or directory barrier cannot be confirmed.
    // Callers may hold the returned promise across an `await` (e.g. `cancelWrites`)
    // before awaiting it, so attach a no-op observer to prevent spurious
    // `unhandledRejection` while keeping the rejection intact for consumers.
    written: (book) => {
      const tail = lastWrite.get(book)
      const done = tail === undefined
        ? enqueueBookDurability(book)
        : tail.then(() => enqueueBookDurability(book))
      done.catch(() => {})
      return done
    },
    // True only when `record` is present in `book` and confirmed persisted on disk.
    isPersisted: (book, record) => {
      if (!record || typeof record !== 'object') return false
      // A known-unpersisted record (queued append, rolled-back append, read-only append,
      // pending import) answers from memory without opening the book or checking the lease.
      if (unpersisted.has(record)) return false
      const entry = open(book)
      if (entry.pendingImport !== undefined) return false
      if (Number.isInteger(record.seq)) return entry.bySeq.get(record.seq) === record
      return entry.records.includes(record)
    },
    // Reuses one `open(book)` result (which resolves the current write-lease/lock state and
    // the entry's `pendingImport` state) for a single synchronous scan. Each returned check
    // is O(1) in-memory (`unpersisted` WeakSet plus the same `bySeq`/`records` identity
    // comparison as `isPersisted`) and never opens the book or stats the lock again.
    // Do not carry the returned predicate across an `await`: appends and settlements can
    // change persistence in the next synchronous frame.
    persistedSnapshot: (book) => {
      const entry = open(book)
      const importable = entry.pendingImport === undefined
      return (record) => {
        if (!importable || !record || typeof record !== 'object' || unpersisted.has(record)) return false
        if (Number.isInteger(record.seq)) return entry.bySeq.get(record.seq) === record
        return entry.records.includes(record)
      }
    },
    persistedGen: book => persistedGen.get(book) ?? 0,
    drop,
    records: book => open(book).records,
    record: (book, seq) => open(book).bySeq.get(seq),
    after: (book, since) => (since === undefined ? [...open(book).records] : ledger.range(book, Math.floor(since) + 1)),
    range: (book, from, to) => {
      const entry = open(book)
      const view = viewOf(entry)
      const start = Math.max(Math.ceil(from), view.first)
      const end = to === undefined ? view.last : Math.min(to, view.last)
      // Walking the seqs finds the same records in the same order only while each seq is
      // there once and in order; a sparse book is quicker to scan.
      if (!view.ascending || end - start > entry.records.length) {
        return entry.records.filter(record => Number.isInteger(record.seq) && record.seq >= from && (to === undefined || record.seq <= to))
      }
      const rows = []
      for (let seq = start; seq <= end; seq += 1) {
        const record = entry.bySeq.get(seq)
        if (record !== undefined) rows.push(record)
      }
      return rows
    },
    // Where the anchor record with this id is in records(book), or -1.
    anchorAt: (book, id) => viewOf(open(book)).anchors.get(id)?.at ?? -1,
    // The `from` seq of the next anchor after `anchor` (or after `from` when unanchored), or undefined.
    nextAnchor: (book, from, anchor) => {
      const view = viewOf(open(book))
      if (anchor !== undefined) {
        const hit = view.anchors.get(anchor)
        if (hit !== undefined) {
          const next = view.anchorEntries[hit.index + 1]
          return next?.from
        }
      }
      let min
      for (const entry of view.anchorEntries) {
        if (entry.from > from && (min === undefined || entry.from < min)) min = entry.from
      }
      return min
    },
    firstSeq: (book) => {
      const first = viewOf(open(book)).first
      return first === Infinity ? undefined : first
    },
    lastSeq: (book) => {
      const last = viewOf(open(book)).last
      return last > 0 ? last : 0
    },
    hasAnchor: book => viewOf(open(book)).anchorEntries.length > 0,
    // Newest first: every word has to be in the record's text. Accepts either a `pick`
    // function or `{ pick, filter, limit }`; checks `filter` before lowercasing and stops
    // as soon as `limit` hits are collected from the tail.
    search: (book, query, pickOrOptions) => {
      const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      if (words.length === 0) return []
      const pick = typeof pickOrOptions === 'function' ? pickOrOptions : (pickOrOptions?.pick ?? (record => record.text))
      const filter = typeof pickOrOptions === 'object' && typeof pickOrOptions?.filter === 'function' ? pickOrOptions.filter : undefined
      const limit = typeof pickOrOptions === 'object' && Number.isInteger(pickOrOptions?.limit) && pickOrOptions.limit > 0 ? pickOrOptions.limit : SEARCH_MAX
      const records = open(book).records
      const lower = searchTextFor(records)
      const hits = []
      for (let at = records.length - 1; at >= 0; at -= 1) {
        const record = records[at]
        if (filter !== undefined && !filter(record)) continue
        const text = pick(record)
        if (typeof text !== 'string' || text === '') continue
        const value = lower(at, text)
        if (words.every(word => value.includes(word))) {
          hits.push(record)
          if (hits.length === limit) break
        }
      }
      return hits
    },
    // How a kind of book is started from what was kept before the ledger: `prefix`
    // is the start of its name, up to and with the first "-".
    importer: (prefix, read) => { importers.set(prefix, read) },
    // Exposed for diagnostics/tests.
    cachedBooks: () => books.size,
    cachedBytes: () => totalBytes,
  }
  rt.ledger = ledger
  // What is still on its way to disk lands before the plugin goes.
  rt.ctx?.effect?.(() => () => {
    disposed = true
    return Promise.allSettled([flush(), ...opening.values()]).finally(() => {
      books.clear()
      opening.clear()
      totalBytes = 0
    })
  }, 'ds-bot: ledger')
}
