import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { after } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { SessionReferenceResolver } from '@deepseek-ai/dsh-session-reference'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

export const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

export const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

const SETTLE_TIMEOUT_FLOOR_MS = process.platform === 'win32' ? 20_000 : 10_000

export const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + Math.max(ms, SETTLE_TIMEOUT_FLOOR_MS)
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

export const withTimeout = async (promise, ms = 6000, label = 'operation timed out') => {
  const budget = Math.max(ms, SETTLE_TIMEOUT_FLOOR_MS)
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        assert.fail(typeof label === 'function' ? label() : label)
      } catch (err) {
        reject(err)
      }
    }, budget)
    // Keep the deadline timer ref'd until `finally { clearTimeout(timer) }`: on Node 22,
    // awaiting a promise backed only by unref'd production retry timers drains the event loop
    // early with "Promise resolution is still pending but the event loop has already resolved".
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

export const ioTimeoutSignal = (ms = 5000) =>
  AbortSignal.timeout(Math.max(ms, process.platform === 'win32' ? 15_000 : ms))

// Atomic writers stage every durable file under a throwaway name and then rename or
// hardlink it into place. Nothing durable ever lives at a staging name, so a crash
// snapshot may freely drop one that vanishes mid-copy: it was either never committed
// or its committed replacement is copied at the target name instead.
//   ds-bot store/ledger/home-lock/phone: `<target>.<pid>.<random>.tmp`
//   ds-bot home-lock staging:            `<target>.tmp.<pid>.<uuid>`
//   ds-bot kill-list cache staging:      `<cachePath>.tmp-<pid>`
//   dsh session-persistence-jsonl:       `<finalPath>.<hex>.tmp`, `session.migration.<token>.jsonl.tmp`
//   dsh storage-json:                    `.<uuid>.tmp`, batch delete `<key>.json.deleting`
//   dsh mkdir staging (win32):           `.dsh-mkdir-XXXXXX` directories
export const isTransientStagingName = name =>
  name.endsWith('.tmp') ||
  name.includes('.tmp.') ||
  name.includes('.tmp-') ||
  name.endsWith('.deleting') ||
  name.startsWith('.dsh-mkdir-')

// How long a copy retries a NON-staging entry that vanishes or locks mid-operation.
// ENOENT: POSIX renames atomically replace their target, so a durable file never
// disappears through replacement; a short window still bridges delete-plus-recreate
// or unlink-then-rename sequences before concluding the file was truly deleted.
// EPERM/EBUSY: Windows transiently locks entries mid-rename, so allow real disk time.
export const SNAPSHOT_ENOENT_RETRY_MS = 150
export const SNAPSHOT_BUSY_RETRY_MS = 2000
// Brief blocking backoff between retries. `Atomics.wait` parks ONLY this thread: it
// never runs this host's microtasks, libuv callbacks, or timers (notably the jsonl
// persistence LIVE_WRITE_BATCH_MAX_DELAY_MS flush), so no in-memory event can commit
// mid-copy, while libuv C++ worker threads and child processes still finish their
// in-flight syscalls — exactly what a real SIGKILL interrupts. Same pattern as
// ds-bot/src/host/files.js's synchronous rename retry.
export const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4))
// Windows lock errors a rename-in-progress or indexer can raise transiently. EACCES
// only counts as a lock error on Windows: on POSIX it is a real permission failure
// that must surface loudly instead of being retried.
export const isSnapshotBusyError = code =>
  code === 'EPERM' || code === 'EBUSY' || (process.platform === 'win32' && code === 'EACCES')

// Recursive crash-snapshot copy of a LIVE tree whose background writers keep staging,
// renaming, and deleting entries while the copy runs. Unlike `fs.cpSync` — which fails
// the whole copy when any entry disappears between its readdir and stat/copy steps —
// entries that vanish or sit mid-rename are retried or skipped exactly as a real
// SIGKILL snapshot would capture them:
// - staging files (`*.tmp*`/`.dsh-mkdir-*`/`*.deleting`) carry no committed state and
//   are skipped the instant they vanish or lock, since their content either never
//   committed or already landed at the rename target, which is copied on its own;
// - durable files deleted outright are skipped only after a short retry window, so an
//   entry caught inside a delete-plus-recreate or unlink-then-rename gap is still
//   captured instead of silently dropped;
// - durable files that stay locked past the busy window make the copy fail loudly
//   rather than silently corrupt the snapshot.
// No graceful shutdown or write quiescing ever happens: the copy races live writers
// exactly like an immediate SIGKILL, and per-file timing smears are crash-consistent
// states the host must survive anyway. EVERY step is synchronous on purpose —
// yielding to the event loop even once would let un-awaited flush timers commit
// in-memory events mid-copy and invalidate the instantaneous-crash guarantee.
// Returns `{ copied, skipped }` entry counts. `fsOps` can inject alternate fs
// primitives so tests script exact fault sequences.
export const copyCrashSnapshotTree = (srcRoot, destRoot, {
  fsOps = {},
  now = Date.now,
  wait = ms => Atomics.wait(SYNC_WAIT, 0, 0, ms),
} = {}) => {
  const ops = {
    lstatSync: fsOps.lstatSync ?? lstatSync,
    readdirSync: fsOps.readdirSync ?? readdirSync,
    mkdirSync: fsOps.mkdirSync ?? mkdirSync,
    readlinkSync: fsOps.readlinkSync ?? readlinkSync,
    symlinkSync: fsOps.symlinkSync ?? symlinkSync,
    copyFileSync: fsOps.copyFileSync ?? copyFileSync,
  }
  const stats = { copied: 0, skipped: 0 }
  const copyEntry = (src, dest, name, inTransient) => {
    // Entries inside a transient staging tree are themselves transient: when their
    // `.dsh-mkdir-*` parent vanishes they all vanish together, and none of them may
    // burn the durable-entry retry window on their way out.
    const transient = inTransient || isTransientStagingName(name)
    const enoentDeadline = now() + SNAPSHOT_ENOENT_RETRY_MS
    const busyDeadline = now() + SNAPSHOT_BUSY_RETRY_MS
    for (;;) {
      let children
      try {
        const st = ops.lstatSync(src)
        if (st.isDirectory()) {
          // Read before creating: when the whole transient directory vanishes between
          // the parent's readdir and this step, copying it must skip WITHOUT leaving
          // an empty ghost directory behind in the snapshot.
          const entries = ops.readdirSync(src)
          ops.mkdirSync(dest, { recursive: true })
          children = entries.map(entry => [join(src, entry), join(dest, entry), entry])
        } else if (st.isSymbolicLink()) {
          // Verbatim, matching fs.cpSync's default handling of symlinks.
          ops.symlinkSync(ops.readlinkSync(src), dest)
        } else if (st.isFile()) {
          ops.copyFileSync(src, dest)
        } else {
          // Sockets/FIFOs/devices carry no durable state a crash snapshot could use.
          stats.skipped += 1
          return
        }
      } catch (error) {
        const code = error?.code
        if (code === 'ENOENT') {
          if (transient || now() >= enoentDeadline) {
            stats.skipped += 1
            return
          }
        } else if (isSnapshotBusyError(code)) {
          if (transient) {
            stats.skipped += 1
            return
          }
          if (now() >= busyDeadline) throw error
        } else {
          throw error
        }
        wait(5)
        continue
      }
      stats.copied += 1
      // Recurse outside this directory's retry try/catch: a child entry's failure is
      // never misread as a reason to retry the parent directory itself.
      if (children) {
        for (const [childSrc, childDest, entry] of children) copyEntry(childSrc, childDest, entry, transient)
      }
      return
    }
  }
  for (const entry of ops.readdirSync(srcRoot)) {
    copyEntry(join(srcRoot, entry), join(destRoot, entry), entry, false)
  }
  return stats
}

export async function createRealDshWebHost(t, {
  baseDir: existingBaseDir,
  holdStreamFor,
  onStream,
  withSessionReferences = false,
  withJobs = false,
} = {}) {
  const baseDir = existingBaseDir ?? mkdtempSync(join(tmpdir(), 'ds-bot-3035-'))
  if (!existingBaseDir) tempDirs.push(baseDir)
  const home = join(baseDir, 'bot-home')
  const dshDir = join(baseDir, 'dsh')
  const teamDir = join(baseDir, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(dshDir, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(dshDir, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)
  if (withSessionReferences) await root.plugin(SessionReferenceResolver)

  const holdGate = Promise.withResolvers()
  const holdStarted = Promise.withResolvers()
  let heldOnce = false

  class DurabilityTestAdapter extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'm1', name: 'm1', inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } }]
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } }
    }
    async *stream(options) {
      await onStream?.(options)
      const userTexts = options.messages.filter(m => m.role === 'user').map(textOf)
      const lastText = userTexts.at(-1) ?? ''
      if (holdStreamFor && !heldOnce && userTexts.some(t => t.includes(holdStreamFor))) {
        heldOnce = true
        holdStarted.resolve(options.sessionId)
        await new Promise((resolve) => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          holdGate.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
      }
      const reply = `Ack: ${lastText.slice(0, 64)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['durability-test'], new DurabilityTestAdapter())
  await mountAgentLoopTestHarness(root)
  if (withJobs) {
    await root.plugin(LocalJobRegistry)
    await root.plugin(toolJobs)
  }

  const defaultSelection = { provider: 'durability-test', model: 'm1' }
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ ...defaultSelection }),
    saveSelection: async (next) => { Object.assign(defaultSelection, next) },
  })

  const routes = new Map()
  root.provide('connection', {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
      },
    },
    listen: () => () => {},
  })

  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: {
      maxImageBytes: 5_000_000,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 20_000_000,
      maxImagePixels: 16_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png', 'image/jpeg'],
    },
    admitPromptContent: async content => content,
  })

  const uploadedFiles = new Map()
  const boundReceipts = new Set()
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    uploadStream: async ({ sessionId, name, data }) => {
      const chunks = []
      for await (const chunk of data) chunks.push(Buffer.from(chunk))
      const receiptId = `rcpt-${randomUUID()}`
      uploadedFiles.set(receiptId, { sessionId, name, bytes: Buffer.concat(chunks) })
      return { receiptId }
    },
    resolve: (agent, receiptId) => {
      const entry = uploadedFiles.get(receiptId)
      if (!entry || entry.sessionId !== agent.id || boundReceipts.has(receiptId)) return undefined
      return { type: 'file', attachment: { attachmentId: `att-${receiptId}`, name: entry.name, bytes: entry.bytes.length } }
    },
    bindPrompt: (_agent, receiptIds) => {
      let committed = false
      return {
        commit() {
          committed = true
          for (const id of receiptIds) boundReceipts.add(id)
        },
        [Symbol.dispose]() {
          if (!committed) return
        },
      }
    },
  })
  root.provide('skills', { register: () => () => {} })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController)

  await (root.workspaceRegistry.resolveByPath(teamDir) ?? root.workspaceRegistry.create(teamDir, 'DS Bot'))

  let rt
  const plugin = {
    name: 'ds-bot-durability-test',
    inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection', ...(withJobs ? ['jobs'] : [])],
    apply(ctx) {
      rt = createRuntime(ctx, { home, memory: false })
    },
  }
  const fiber = root.plugin(plugin)
  await settle(() => rt !== undefined && routes.has('/api/bot'), 5000, 'ds-bot /api/bot route did not mount')

  const postBot = async (endpoint, payload) => {
    const route = routes.get('/api/bot')
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return { status: response.status, body: await response.json() }
  }

  const uploadBinary = async ({ sessionId, name, bytes }) => {
    const route = routes.get('/api/bot/upload')
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot/upload', {
      method: 'POST',
      headers: {
        'x-upload-kind': 'file',
        'x-file-name': encodeURIComponent(name),
        'x-session-id': sessionId,
        'content-type': 'application/octet-stream',
      },
      body: bytes,
    }))
    return { status: response.status, body: await response.json() }
  }

  // Copies on-disk state immediately without running graceful host shutdown/flush,
  // faithfully simulating an immediate SIGKILL right after HTTP 200.
  const snapshotCrashDisk = () => {
    const crashDir = mkdtempSync(join(tmpdir(), 'ds-bot-3035-crash-'))
    tempDirs.push(crashDir)
    copyCrashSnapshotTree(baseDir, crashDir)
    rmSync(join(crashDir, 'bot-home', 'state.lock'), { force: true })
    return crashDir
  }

  let disposePromise
  const dispose = () => (disposePromise ??= (async () => {
    holdGate.resolve()
    try { await fiber?.dispose?.() } catch {}
    try { await root.stop() } catch {}
  })())
  t.after(dispose)

  return {
    root,
    rt,
    routes,
    fiber,
    baseDir,
    home,
    dshDir,
    postBot,
    uploadBinary,
    snapshotCrashDisk,
    holdGate,
    holdStarted,
    uploadedFiles,
    dispose,
  }
}

export async function readAllHistoryEvents(host, sessionId) {
  const events = []
  let beforeSeq
  for (;;) {
    const page = await host.root.sessionController.page({
      address: { kind: 'session', sessionId },
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      maxMessages: 50,
    }, ioTimeoutSignal(5000))
    const batch = (page.records ?? []).map(r => r.event)
    events.unshift(...batch)
    if (!page.hasMore || batch.length === 0) break
    beforeSeq = batch[0].seq
  }
  return events
}

export async function openSseReader(route, url, signal) {
  const response = await route.fetch(new Request(url, { method: 'GET', signal }))
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const dec = new TextDecoder()
  const events = []
  let buf = ''
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        for (;;) {
          const idx = buf.indexOf('\n\n')
          if (idx < 0) break
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          let evName = ''
          let dataStr = ''
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim()
          }
          if (evName && dataStr) {
            try { events.push({ event: evName, data: JSON.parse(dataStr) }) } catch {}
          }
        }
      }
    } catch { /* aborted */ }
  })()
  return { events, close: async () => { try { await reader.cancel() } catch {}; await pump } }
}

// Helper that pauses a real ledger disk write for one target `rpcId` while keeping the
// in-memory row visible to `range()` / `records()`, mirroring a slow disk append mid-drain.
export function interceptRoomLedgerWrite(rt, roomId, targetRpcId) {
  const book = `group-${roomId}`
  const origAppend = rt.ledger.append
  const origWritten = rt.ledger.written
  const origIsPersisted = rt.ledger.isPersisted
  const origRange = rt.ledger.range
  const origRecords = rt.ledger.records
  const origHasBook = rt.ledger.hasBook

  const pausedEntered = Promise.withResolvers()
  const releaseGate = Promise.withResolvers()
  let pausedRecord
  let pausedWritePromise
  let failWriteError

  rt.ledger.append = (b, record) => {
    if (b === book && record?.rpcId === targetRpcId && record?.session !== true && pausedRecord === undefined) {
      pausedRecord = record
      pausedWritePromise = releaseGate.promise.then(async () => {
        if (failWriteError !== undefined) {
          pausedRecord = undefined
          throw failWriteError
        }
        const rec = pausedRecord
        pausedRecord = undefined
        origAppend(b, rec)
        await origWritten(b)
      })
      pausedEntered.resolve(record)
      return record
    }
    return origAppend(b, record)
  }
  rt.ledger.written = (b) => {
    if (b === book && pausedRecord !== undefined && pausedWritePromise !== undefined) return pausedWritePromise
    return origWritten(b)
  }
  rt.ledger.isPersisted = (b, record) => {
    if (b === book && pausedRecord !== undefined && record === pausedRecord) return false
    return origIsPersisted(b, record)
  }
  rt.ledger.hasBook = (b) => {
    if (b === book && pausedRecord !== undefined) return true
    return origHasBook(b)
  }
  rt.ledger.records = (b) => {
    const base = origRecords(b)
    if (b === book && pausedRecord !== undefined && !base.includes(pausedRecord)) {
      return [...base, pausedRecord]
    }
    return base
  }
  rt.ledger.range = (b, from, to) => {
    const base = origRange(b, from, to)
    if (
      b === book
      && pausedRecord !== undefined
      && !base.includes(pausedRecord)
      && Number.isInteger(pausedRecord.seq)
      && (from === undefined || pausedRecord.seq >= from)
      && (to === undefined || pausedRecord.seq <= to)
    ) {
      return [...base, pausedRecord].sort((a, b2) => a.seq - b2.seq)
    }
    return base
  }

  const restore = () => {
    rt.ledger.append = origAppend
    rt.ledger.written = origWritten
    rt.ledger.isPersisted = origIsPersisted
    rt.ledger.range = origRange
    rt.ledger.records = origRecords
    rt.ledger.hasBook = origHasBook
  }

  return {
    pausedEntered: pausedEntered.promise,
    release: () => releaseGate.resolve(),
    failWith: (err) => { failWriteError = err; releaseGate.resolve() },
    restore,
  }
}

// Composable dispatcher over `fsPromises.open` so ledger append hooks and session write
// blockers can overlap and restore in any order without clobbering one another.
const activeFsOpenHooks = new Set()
let realFsPromisesOpen = null

export function addFsOpenHook(hook) {
  if (realFsPromisesOpen === null) {
    const baseOpen = fsPromises.open
    realFsPromisesOpen = baseOpen
    fsPromises.open = async function (path, flags, ...rest) {
      const hooks = [...activeFsOpenHooks]
      let index = 0
      const next = (p = path, f = flags, r = rest) => {
        if (index < hooks.length) {
          const fn = hooks[index++]
          return fn(p, f, r, next)
        }
        return baseOpen.call(this, p, f, ...r)
      }
      return next()
    }
    syncBuiltinESMExports()
  }
  activeFsOpenHooks.add(hook)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    activeFsOpenHooks.delete(hook)
    if (activeFsOpenHooks.size === 0 && realFsPromisesOpen !== null) {
      fsPromises.open = realFsPromisesOpen
      realFsPromisesOpen = null
      syncBuiltinESMExports()
    }
  }
}

// Composable dispatcher over `fsPromises.writeFile` so per-test state.json write fault hooks
// can overlap and restore in any order (including node:test FIFO `t.after`) without leaking.
const activeFsWriteFileHooks = new Set()
let realFsPromisesWriteFile = null

export function addFsWriteFileHook(hook) {
  if (realFsPromisesWriteFile === null) {
    const baseWriteFile = fsPromises.writeFile
    realFsPromisesWriteFile = baseWriteFile
    fsPromises.writeFile = async function (path, data, ...rest) {
      const hooks = [...activeFsWriteFileHooks]
      let index = 0
      const next = (p = path, d = data, r = rest) => {
        if (index < hooks.length) {
          const fn = hooks[index++]
          return fn(p, d, r, next)
        }
        return baseWriteFile.call(this, p, d, ...r)
      }
      return next()
    }
    syncBuiltinESMExports()
  }
  activeFsWriteFileHooks.add(hook)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    activeFsWriteFileHooks.delete(hook)
    if (activeFsWriteFileHooks.size === 0 && realFsPromisesWriteFile !== null) {
      fsPromises.writeFile = realFsPromisesWriteFile
      realFsPromisesWriteFile = null
      syncBuiltinESMExports()
    }
  }
}

// Helper that intercepts real `ledger.js` single-FileHandle appends (`openFile('r+'|'wx+')` -> `fh.write`)
// while leaving all non-ledger `fsPromises.open` calls untouched. `handler(path, data, proceed)`
// preserves the `(path, data)` interception contract used before #3489 migrated ledger appends off `appendFile`.
export function installLedgerAppendHook(initialHandler) {
  let handler = initialHandler
  const removeHook = addFsOpenHook(async (path, flags, _rest, next) => {
    const fh = await next()
    if ((flags === 'r+' || flags === 'wx+') && typeof path === 'string' && path.endsWith('.jsonl')) {
      const realWrite = fh.write.bind(fh)
      fh.write = async function (buffer, offset = 0, length = buffer.length, position) {
        const text = Buffer.isBuffer(buffer)
          ? buffer.subarray(offset, offset + length).toString('utf8')
          : String(buffer)
        const active = handler
        if (typeof active === 'function') {
          return await active(path, text, () => realWrite(buffer, offset, length, position))
        }
        return await realWrite(buffer, offset, length, position)
      }
    }
    return fh
  })
  let restored = false
  return {
    set(nextHandler) { handler = nextHandler },
    restore() {
      if (restored) return
      restored = true
      handler = undefined
      removeHook()
    },
  }
}

export const defaultUseRealEacces = () =>
  process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

// Denies disk writes to a single DSH session directory/log while keeping reads working.
// On non-root POSIX, uses real `chmodSync`; on Windows (or root), rejects non-read
// `fsPromises.open` calls for that session under `<dshDir>/sessions` with `EACCES` so
// BOTH explicit `sessions.flush()` and JsonlSessionHandle's background 200ms drain timer
// fail at the storage layer without leaking bytes to disk.
export function blockSessionDiskWrites(dshDir, sessionId, { useRealEacces = defaultUseRealEacces() } = {}) {
  const sessionsRoot = resolve(join(dshDir, 'sessions'))
  const blocked = new Map()
  let removeOpenHook
  let active = true

  if (useRealEacces) {
    for (const rel of readdirSync(sessionsRoot, { recursive: true })) {
      if (!String(rel).split(/[\\/]/).some(part => part.includes(sessionId))) continue
      const full = join(sessionsRoot, rel)
      const st = lstatSync(full)
      if (!st.isFile() && !st.isDirectory()) continue
      const mode = st.mode & 0o777
      blocked.set(full, mode)
      chmodSync(full, mode & ~0o222)
    }
    assert.ok(blocked.size > 0, `session path for ${sessionId} must exist on disk before chmod`)
  } else {
    removeOpenHook = addFsOpenHook(async (path, flags, _rest, next) => {
      if (active && flags !== undefined && flags !== 'r' && flags !== fsConstants.O_RDONLY && typeof path === 'string') {
        const rel = relative(sessionsRoot, resolve(path))
        if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && rel.split(/[\\/]/).some(part => part.includes(sessionId))) {
          throw Object.assign(new Error(`simulated session EACCES for ${sessionId}`), { code: 'EACCES' })
        }
      }
      return next()
    })
  }

  return {
    get active() { return active },
    restoreSnapshotModes(snapshotDir, baseDir) {
      for (const [p, mode] of blocked) {
        try { chmodSync(join(snapshotDir, relative(baseDir, p)), mode) } catch {}
      }
    },
    unblock() {
      if (!active) return
      active = false
      for (const [p, mode] of blocked) {
        try { chmodSync(p, mode) } catch {}
      }
      blocked.clear()
      removeOpenHook?.()
      removeOpenHook = undefined
    },
  }
}

export function reconstructedDiskInbox(events) {
  const boxes = { 'next-turn': [], 'next-step': [] }
  for (const ev of events) {
    const d = ev?.data
    if (ev?.type === 'agent/inbox/spliced' && boxes[d?.target]) {
      boxes[d.target].splice(d.start, d.removedCount ?? 0, ...(d.inserted ?? []))
    }
  }
  return Object.values(boxes).flat()
}

export async function setupActiveGroupForR6(t, onStream, hostOpts = {}) {
  const opener = `OPEN-R6-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: opener, onStream, ...hostOpts })
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR6', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R6Durability', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  t.after(() => host.holdGate.resolve())
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: opener })).body,
    { ok: true, value: true },
  )
  await host.holdStarted.promise
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => agent.session.snapshotEvents().some(ev => ev.type === 'tool/result'), 5000, 'initial relay result')
  await agent.whenIdle()
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.save()
  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round)
  return { host, room, sid, agent, round, chief, writer }
}

export function replayDiskInboxMessages(events) {
  const lanes = { 'next-turn': [], 'next-step': [] }
  for (const ev of events ?? []) {
    if (ev?.type === 'agent/inbox/spliced' && lanes[ev.data?.target]) {
      lanes[ev.data.target].splice(ev.data.start, ev.data.removedCount ?? 0, ...(ev.data.inserted ?? []))
    }
  }
  return [...lanes['next-step'], ...lanes['next-turn']]
}
