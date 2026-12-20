import assert from 'node:assert/strict'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { clearTimeout as realClearTimeout, setTimeout as realTimeout } from 'node:timers'
import { removeFileWithRetry, replaceFile, replaceFileSync } from '../src/host/files.js'
import { busyRename } from './busy-rename.js'

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-files-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

test('a synchronous replacement retries a busy Windows file', (t) => {
  const dir = folder(t)
  const path = join(dir, 'state.json')
  writeFileSync(path, 'old')
  writeFileSync(`${path}.tmp`, 'new')
  const attempts = busyRename(t, dir)
  replaceFileSync(`${path}.tmp`, path)
  assert.equal(attempts(), 2)
  assert.equal(readFileSync(path, 'utf8'), 'new')
})

test('a synchronous replacement reports a missing file without waiting', (t) => {
  const dir = folder(t)
  const attempts = busyRename(t, dir, 0)
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out')
  assert.throws(() => replaceFileSync(join(dir, 'missing.tmp'), join(dir, 'state.json')), { code: 'ENOENT' })
  assert.equal(attempts(), 1)
  assert.equal(wait.mock.callCount(), 0)
})

test('a synchronous replacement gives up with the busy error after five attempts', (t) => {
  const dir = folder(t)
  const error = Object.assign(new Error('still open'), { code: 'EBUSY' })
  const attempts = busyRename(t, dir, Infinity, error)
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out')
  assert.throws(() => replaceFileSync(join(dir, 'state.tmp'), join(dir, 'state.json')), thrown => thrown === error)
  assert.equal(attempts(), 5)
  assert.deepEqual(wait.mock.calls.map(call => call.arguments[3]), [20, 40, 60, 80])
})

test('replaces a file that another program holds open for a moment', { skip: process.platform !== 'win32' && 'only Windows refuses it' }, async (t) => {
  const dir = folder(t)
  const path = join(dir, 'state.json')
  writeFileSync(path, 'old')
  writeFileSync(`${path}.tmp`, 'new')
  const reader = openSync(path, 'r')
  setTimeout(() => { closeSync(reader) }, 60)
  await replaceFile(`${path}.tmp`, path)
  assert.equal(readFileSync(path, 'utf8'), 'new')
})

test('stops trying when the check before a new try throws, and leaves the file as it was', { skip: process.platform !== 'win32' && 'only Windows refuses it' }, async (t) => {
  const dir = folder(t)
  const path = join(dir, 'state.json')
  writeFileSync(path, 'old')
  writeFileSync(`${path}.tmp`, 'new')
  const reader = openSync(path, 'r')
  const lost = new Error('lost the lock')
  try {
    await assert.rejects(replaceFile(`${path}.tmp`, path, () => { throw lost }), lost)
  } finally {
    closeSync(reader)
  }
  assert.equal(readFileSync(path, 'utf8'), 'old')
})

test('gives up at once on an error that waiting does not fix', async (t) => {
  const dir = folder(t)
  const wait = t.mock.method(globalThis, 'setTimeout')
  await assert.rejects(replaceFile(join(dir, 'missing.tmp'), join(dir, 'state.json')), { code: 'ENOENT' })
  assert.equal(wait.mock.callCount(), 0)
})

test('a Windows file retry finishes while the application clock is frozen', async (t) => {
  const dir = folder(t)
  const path = join(dir, 'state.json')
  writeFileSync(path, 'old')
  writeFileSync(`${path}.tmp`, 'new')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const rename = fsp.rename
  let attempts = 0
  let deadline
  Object.defineProperty(process, 'platform', { value: 'win32' })
  fsp.rename = async (...args) => {
    attempts += 1
    if (attempts === 1) throw Object.assign(new Error('file is busy'), { code: 'EPERM' })
    return rename(...args)
  }
  syncBuiltinESMExports()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = replaceFile(`${path}.tmp`, path)
    const finished = await Promise.race([
      pending.then(() => true),
      new Promise(resolve => { deadline = realTimeout(resolve, 1000, false) }),
    ])
    // Release the old implementation too, so a regression fails instead of hanging.
    t.mock.timers.runAll()
    await pending
    assert.equal(finished, true, 'the real filesystem must not wait for a mock timer tick')
    assert.equal(attempts, 2)
    assert.equal(readFileSync(path, 'utf8'), 'new')
  } finally {
    realClearTimeout(deadline)
    t.mock.timers.reset()
    fsp.rename = rename
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  }
})

test('replaceFile aborts immediately when signal is already aborted or aborts during Windows busy retry', async (t) => {
  const dir = folder(t)
  const path = join(dir, 'state.json')
  writeFileSync(path, 'old')
  writeFileSync(`${path}.tmp`, 'new')

  // 1. Pre-aborted signal fails before any check or rename attempt.
  const preAborted = new AbortController()
  preAborted.abort()
  let checkCalls = 0
  await assert.rejects(
    replaceFile(`${path}.tmp`, path, () => { checkCalls += 1 }, {
      signal: preAborted.signal,
      onAbort: () => Object.assign(new Error('cancelled before replace'), { code: 'bot/refused' }),
    }),
    err => err?.code === 'bot/refused' && /cancelled before replace/.test(err.message),
  )
  assert.equal(checkCalls, 0)
  assert.equal(readFileSync(path, 'utf8'), 'old')

  // 2. Abort during Windows EBUSY retry backoff stops immediately without a second attempt (async mode).
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const origRename = fsp.rename
  let attempts = 0
  const retryAbort = new AbortController()
  Object.defineProperty(process, 'platform', { value: 'win32' })
  fsp.rename = async () => {
    attempts += 1
    setTimeout(() => retryAbort.abort(), 10)
    throw Object.assign(new Error('file busy'), { code: 'EBUSY' })
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(
      replaceFile(`${path}.tmp`, path, () => {}, {
        signal: retryAbort.signal,
        onAbort: () => Object.assign(new Error('cancelled during retry'), { code: 'bot/refused' }),
      }),
      err => err?.code === 'bot/refused' && /cancelled during retry/.test(err.message),
    )
    assert.equal(attempts, 1, 'aborting during retry delay must prevent further rename attempts')
    assert.equal(readFileSync(path, 'utf8'), 'old')
  } finally {
    fsp.rename = origRename
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  }

  // 3. Same retry abort in sync:true mode (used with team write lease).
  const syncAbort = new AbortController()
  const syncAttempts = busyRename(t, dir, Infinity, Object.assign(new Error('file busy sync'), { code: 'EBUSY' }))
  setTimeout(() => syncAbort.abort(), 10)
  await assert.rejects(
    replaceFile(`${path}.tmp`, path, () => {}, {
      sync: true,
      signal: syncAbort.signal,
      onAbort: () => Object.assign(new Error('cancelled sync retry'), { code: 'bot/refused' }),
    }),
    err => err?.code === 'bot/refused' && /cancelled sync retry/.test(err.message),
  )
  assert.equal(syncAttempts(), 1, 'sync mode retry abort must stop after first busy attempt')
  assert.equal(readFileSync(path, 'utf8'), 'old')
})

test('removeFileWithRetry retries transient Windows EBUSY unlink failures and ignores ENOENT', async (t) => {
  const dir = folder(t)
  const tempPath = join(dir, 'temp.tmp')
  writeFileSync(tempPath, 'temp')

  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  t.after(() => { Object.defineProperty(process, 'platform', platform) })

  let calls = 0
  await removeFileWithRetry(tempPath, {
    unlinkFn: async (target) => {
      calls += 1
      if (calls <= 2) throw Object.assign(new Error('EBUSY unlink'), { code: 'EBUSY' })
      await fsp.unlink(target)
    },
  })
  assert.equal(calls, 3, 'removeFileWithRetry must retry transient Windows EBUSY unlink errors until removed')
  await assert.rejects(fsp.stat(tempPath), err => err?.code === 'ENOENT')

  // Missing file succeeds cleanly without retrying.
  let missingCalls = 0
  await removeFileWithRetry(tempPath, {
    unlinkFn: async (target) => {
      missingCalls += 1
      await fsp.unlink(target)
    },
  })
  assert.equal(missingCalls, 1)
})
