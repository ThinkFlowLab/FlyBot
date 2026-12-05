import { renameSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

// On Windows a file cannot be replaced while another program has it open: another DSH
// reading the team's state, the search indexer, a virus scanner, a sync client. Those
// readers let go within moments.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const TRIES = 6
const WAIT_MS = 40
const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4))

/**
 * Moves `temp` over `path`, trying again for a moment while Windows reports `path` busy.
 * `check` runs before each new try and throws to stop, as when the lock that allows the
 * write was lost in the meantime. When `sync: true`, `check()`, `renameSync()`, and
 * `onReplaced()` run back-to-back on the JS thread with zero microtask or libuv threadpool
 * yield between them so no same-process lock loss/reclaim or state mutation can interleave
 * before rename(2) or between rename(2) and the in-memory commit.
 */
export async function replaceFile(temp, path, check = () => {}, { sync = false, onReplaced } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      if (sync) {
        check()
        const result = renameSync(temp, path)
        onReplaced?.()
        return result
      }
      return await rename(temp, path)
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= TRIES || !BUSY.has(error?.code)) throw error
      // Real filesystem contention must clear even while tests freeze application timers.
      await delay(WAIT_MS * attempt)
      check()
    }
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
