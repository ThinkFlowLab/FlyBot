import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { open, rename, stat, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

function assertFilePath(filePath, fnName) {
  if (typeof filePath !== 'string' && !(filePath instanceof URL) && !Buffer.isBuffer(filePath)) {
    throw new TypeError(`${fnName} requires a path string, Buffer, or URL`)
  }
}

function normalizeFlushOptions(options) {
  if (options === undefined || options === null) return { flush: true }
  if (typeof options === 'string') return { encoding: options, flush: true }
  if (typeof options === 'object') return { ...options, flush: true }
  if (typeof options === 'function') {
    throw new TypeError('The "options" argument must be of type object or string. Received function')
  }
  // Preserve Node's native ERR_INVALID_ARG_TYPE for invalid primitive options.
  return options
}

/**
 * Writes `data` to `path` and flushes the file's content/metadata to disk
 * (`fsync` / `FlushFileBuffers`) before closing. Pair with `replaceFile` so a
 * crash or power loss after rename cannot leave a zero-length file behind (#2238).
 *
 * This flushes file contents only; it does not flush parent directory entries.
 * Callers that need crash-consistent create/rename/unlink visibility (such as
 * WAL barriers or exclusive link publication) must also call `syncDir` on the
 * containing directory.
 */
export async function writeFileFlushed(path, data, options) {
  assertFilePath(path, 'writeFileFlushed')
  const opts = normalizeFlushOptions(options)
  return await writeFile(path, data, opts)
}

/**
 * Synchronously writes `data` to `path` and flushes the file's content/metadata
 * to disk before closing. Strings are converted to a Buffer first because Node
 * 22/24's UTF-8 string fast path (`binding.writeFileUtf8`) skips `fsyncSync` even
 * when `flush: true`.
 *
 * Like `writeFileFlushed`, this flushes file contents only and does not flush
 * parent directory entries (see `syncDir`).
 */
export function writeFileFlushedSync(path, data, options) {
  assertFilePath(path, 'writeFileFlushedSync')
  const opts = normalizeFlushOptions(options)
  if (typeof opts !== 'object' || opts === null) return writeFileSync(path, data, opts)
  const encoding = opts.encoding ?? 'utf8'
  const payload = typeof data === 'string' ? Buffer.from(data, encoding) : data
  return writeFileSync(path, payload, opts)
}

/**
 * On Windows (libuv `FILE_FLAG_BACKUP_SEMANTICS`), opening a directory handle can
 * succeed with `stat.size === 0`; reject directories explicitly as EISDIR before
 * reading, writing, syncing, or treating `postSize === priorSize === 0` as clean.
 */
export function assertNotDirectory(st, filePath, op = 'open') {
  if (st?.isDirectory?.()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, ${op} '${filePath}'`), { code: 'EISDIR' })
  }
}

/**
 * On Windows, libuv opens `'r+'` without `FILE_FLAG_BACKUP_SEMANTICS`, so
 * opening a directory fails with `EPERM`/`EACCES` instead of `EISDIR`. Re-stat
 * only on those errors so directory collisions normalize to `EISDIR` while real
 * regular-file permission errors stay untouched.
 */
export async function assertOpenErrorNotDirectory(error, filePath, op = 'open') {
  if (error?.code === 'EPERM' || error?.code === 'EACCES') {
    const st = await stat(filePath).catch(() => undefined)
    assertNotDirectory(st, filePath, op)
  }
}

/**
 * Opens an existing file at `filePath` and calls `fsync` on it before closing.
 * Uses `'r+'` first because Windows `FlushFileBuffers` requires write access;
 * on POSIX, falls back to `'r'` if the file is read-only.
 */
export async function syncFile(filePath) {
  assertFilePath(filePath, 'syncFile')
  let fh
  try {
    fh = await open(filePath, 'r+')
  } catch (error) {
    await assertOpenErrorNotDirectory(error, filePath)
    if (process.platform === 'win32' || (error?.code !== 'EACCES' && error?.code !== 'EPERM' && error?.code !== 'EROFS')) {
      throw error
    }
    fh = await open(filePath, 'r')
  }
  try {
    assertNotDirectory(await fh.stat(), filePath)
    await fh.sync()
  } finally {
    await fh.close().catch(() => {})
  }
}

// Only codes that genuinely mean "this platform/filesystem cannot fsync a
// directory" degrade quietly. `EROFS` is NOT one of them: when it surfaces here
// the volume turned read-only with the flush still owed, so durability is lost
// and the caller must know. `EBADF` is not either: it means the descriptor is
// invalid, a bug in the caller, never a platform limitation.
const DIR_SYNC_UNSUPPORTED = new Set(['EINVAL', 'EISDIR', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])

/**
 * Flushes directory-entry metadata for `dirPath` so recent creates, renames,
 * links, and unlinks in that directory survive power loss.
 *
 * Platform durability limit: on POSIX (macOS, Linux), opening a directory
 * read-only and calling `fsync(2)` persists directory entries. Genuine
 * unsupported-fsync codes (`EINVAL`, `EISDIR`, `ENOTSUP`, `EOPNOTSUPP`,
 * `ENOSYS`) are tolerated while real permission and I/O errors (`EACCES`,
 * `EPERM`, `EIO`, `ENOENT`, ...) and durability-losing or caller-bug codes
 * (`EROFS`, `EBADF`) propagate. On Windows, Node's `fs.open`
 * cannot open directories with `O_RDONLY` for `FlushFileBuffers` (failing with
 * `EISDIR`/`EPERM`/`EACCES`), so `syncDir` returns early as a no-op and
 * durability on Windows is limited to file-data flushes (`writeFileFlushed`,
 * `writeFileFlushedSync`, `syncFile`).
 */
export async function syncDir(dirPath) {
  assertFilePath(dirPath, 'syncDir')
  if (process.platform === 'win32') return
  let fh
  try {
    fh = await open(dirPath, 'r')
  } catch (error) {
    if (DIR_SYNC_UNSUPPORTED.has(error?.code)) return
    throw error
  }
  try {
    await fh.sync()
  } catch (error) {
    if (DIR_SYNC_UNSUPPORTED.has(error?.code)) return
    throw error
  } finally {
    await fh.close().catch(() => {})
  }
}

/**
 * Synchronous counterpart of `syncDir`, for writers that publish with `linkSync`/
 * `renameSync` on the JS thread. Same POSIX semantics: real permission and I/O
 * errors (`EACCES`, `EPERM`, `EIO`, `ENOENT`, ...) propagate so the caller knows
 * its publication is not crash-durable — `EROFS` (the volume can no longer
 * accept the owed flush) and `EBADF` (invalid descriptor, a caller bug) included —
 * while platforms that cannot fsync a directory (`EINVAL`, `EISDIR`, `ENOTSUP`,
 * `EOPNOTSUPP`, `ENOSYS`) degrade to the file-data flush alone. No-op on Windows,
 * exactly like `syncDir`.
 */
export function syncDirSync(dirPath) {
  assertFilePath(dirPath, 'syncDirSync')
  if (process.platform === 'win32') return
  let fd
  try {
    fd = openSync(dirPath, 'r')
  } catch (error) {
    if (DIR_SYNC_UNSUPPORTED.has(error?.code)) return
    throw error
  }
  try {
    fsyncSync(fd)
  } catch (error) {
    if (DIR_SYNC_UNSUPPORTED.has(error?.code)) return
    throw error
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

// On Windows a file cannot be replaced while another program has it open: another DSH
// reading the team's state, the search indexer, a virus scanner, a sync client. Those
// readers let go within moments.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const TRIES = 6
const WAIT_MS = 40
const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4))

/**
 * Moves `temp` over `path`, trying again for a moment while Windows reports `path` busy.
 * `check` runs before every attempt (including the first) and throws to stop, as when the
 * lock that allows the write was lost in the meantime. `onReplaced` runs immediately
 * after rename succeeds and is never retried as Windows contention.
 *
 * When `sync: true`, `check()`, `renameSync()`, and `onReplaced()` run back-to-back on
 * the JS thread with zero microtask or libuv threadpool yield between them so no
 * same-process lock loss/reclaim or state mutation can interleave before rename(2) or
 * between rename(2) and the in-memory commit. On filesystems that support neither
 * hardlinks nor `RENAME_NOREPLACE`, callers relying on this fallback for exclusive
 * creation pair a single-host write lease + `.import.lock` with a zero-yield `check()`
 * that re-validates both the lease and strict target absence (`ENOENT`) immediately
 * before `renameSync()`.
 */
export async function replaceFile(temp, path, check = () => {}, { sync = false, onReplaced } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    check()
    if (sync) {
      let result
      try {
        result = renameSync(temp, path)
      } catch (error) {
        if (process.platform !== 'win32' || attempt >= TRIES || !BUSY.has(error?.code)) throw error
        // Real filesystem contention must clear even while tests freeze application timers.
        await delay(WAIT_MS * attempt)
        continue
      }
      onReplaced?.()
      return result
    }
    let result
    try {
      result = await rename(temp, path)
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= TRIES || !BUSY.has(error?.code)) throw error
      // Real filesystem contention must clear even while tests freeze application timers.
      await delay(WAIT_MS * attempt)
      continue
    }
    onReplaced?.()
    return result
  }
}

// Keep synchronous waits short: the host cannot handle other work until they finish.
export function replaceFileSync(temp, path) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return renameSync(temp, path)
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 5 || !BUSY.has(error?.code)) throw error
      Atomics.wait(SYNC_WAIT, 0, 0, 20 * attempt)
    }
  }
}
