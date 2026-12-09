import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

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
const isTransientStagingName = name =>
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
const SNAPSHOT_ENOENT_RETRY_MS = 150
const SNAPSHOT_BUSY_RETRY_MS = 2000
// Brief blocking backoff between retries. `Atomics.wait` parks ONLY this thread: it
// never runs this host's microtasks, libuv callbacks, or timers (notably the jsonl
// persistence LIVE_WRITE_BATCH_MAX_DELAY_MS flush), so no in-memory event can commit
// mid-copy, while libuv C++ worker threads and child processes still finish their
// in-flight syscalls — exactly what a real SIGKILL interrupts. Same pattern as
// ds-bot/src/host/files.js's synchronous rename retry.
const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4))
// Windows lock errors a rename-in-progress or indexer can raise transiently. EACCES
// only counts as a lock error on Windows: on POSIX it is a real permission failure
// that must surface loudly instead of being retried.
const isSnapshotBusyError = code =>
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
const copyCrashSnapshotTree = (srcRoot, destRoot, {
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

async function createRealDshWebHost(t, {
  baseDir: existingBaseDir,
  holdStreamFor,
  onStream,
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
      onStream?.(options)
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
  await root.plugin(SessionController, { nativeOpen: false })

  await (root.workspaceRegistry.resolveByPath(teamDir) ?? root.workspaceRegistry.create(teamDir, 'DS Bot'))

  let rt
  const plugin = {
    name: 'ds-bot-durability-test',
    inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection'],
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

  t.after(async () => {
    holdGate.resolve()
    try { await fiber?.dispose?.() } catch {}
    try { await root.stop() } catch {}
  })

  return {
    root,
    rt,
    baseDir,
    home,
    dshDir,
    postBot,
    uploadBinary,
    snapshotCrashDisk,
    holdGate,
    holdStarted,
    uploadedFiles,
  }
}

async function readAllHistoryEvents(host, sessionId) {
  const events = []
  let beforeSeq
  for (;;) {
    const page = await host.root.sessionController.page({
      address: { kind: 'session', sessionId },
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      maxMessages: 50,
    }, AbortSignal.timeout(5000))
    const batch = (page.records ?? []).map(r => r.event)
    events.unshift(...batch)
    if (!page.hasMore || batch.length === 0) break
    beforeSeq = batch[0].seq
  }
  return events
}

// Scripts exact fs fault sequences for the deterministic #3202 tests: every listed
// operation throws the injected error on the first `times` calls (default: forever)
// whose source path matches, then falls through to the real fs. Call counts per
// op+path expose retry behavior directly, so nothing here depends on timing.
const realSnapshotFsOps = { lstatSync, readdirSync, mkdirSync, readlinkSync, symlinkSync, copyFileSync }

const makeFaultySnapshotFs = faults => {
  const counts = new Map()
  const scripted = faults.map(fault => ({ ...fault, remaining: fault.times ?? Infinity }))
  const wrap = (op, real) => (...args) => {
    const key = `${op}:${String(args[0])}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    for (const fault of scripted) {
      if (fault.op === op && fault.remaining > 0 && args[0] === fault.path) {
        fault.remaining -= 1
        throw Object.assign(new Error(`${fault.code} (injected)`), { code: fault.code })
      }
    }
    return real(...args)
  }
  const fsOps = {}
  for (const [op, real] of Object.entries(realSnapshotFsOps)) {
    if (faults.some(fault => fault.op === op)) fsOps[op] = wrap(op, real)
  }
  return { fsOps, counts }
}

test('Issue #3202: crash snapshot copy retries and skips deterministic injected fs faults exactly as scripted', async (t) => {
  const makeTree = files => {
    const src = mkdtempSync(join(tmpdir(), 'ds-bot-3202-unit-'))
    tempDirs.push(src)
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(src, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    return src
  }
  const makeDest = () => {
    const dest = mkdtempSync(join(tmpdir(), 'ds-bot-3202-unit-crash-'))
    tempDirs.push(dest)
    return dest
  }
  const copyWith = (src, dest, faults) => {
    const { fsOps, counts } = makeFaultySnapshotFs(faults)
    let fakeNow = 0
    const stats = copyCrashSnapshotTree(src, dest, {
      fsOps,
      now: () => fakeNow,
      wait: ms => { fakeNow += ms },
    })
    return { stats, counts }
  }
  const countOf = (counts, op, path) => counts.get(`${op}:${String(path)}`) ?? 0

  await t.test('staging entries that vanish mid-copy are skipped instantly without retries', () => {
    const src = makeTree({
      'bot-home/durable.json': '{"durable":true}\n',
      'bot-home/state.json.123.w1.tmp': 'aborted write',
      'bot-home/state.json.456.w2.tmp': 'aborted write',
    })
    const dest = makeDest()
    const lstatVictim = join(src, 'bot-home', 'state.json.123.w1.tmp')
    const copyVictim = join(src, 'bot-home', 'state.json.456.w2.tmp')
    // Vanishing between the parent's readdir and the copy's lstat or copyFile step.
    const { stats, counts } = copyWith(src, dest, [
      { op: 'lstatSync', path: lstatVictim, code: 'ENOENT', times: 1 },
      { op: 'copyFileSync', path: copyVictim, code: 'ENOENT', times: 1 },
    ])
    assert.equal(stats.skipped, 2)
    // Transient entries never burn retry budget: exactly one attempt each.
    assert.equal(countOf(counts, 'lstatSync', lstatVictim), 1)
    assert.equal(countOf(counts, 'copyFileSync', copyVictim), 1)
    assert.equal(existsSync(join(dest, 'bot-home', 'state.json.123.w1.tmp')), false)
    assert.equal(existsSync(join(dest, 'bot-home', 'state.json.456.w2.tmp')), false)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })

  await t.test('non-staging entries inside a vanishing staging directory inherit its transience', () => {
    const src = makeTree({
      'bot-home/durable.json': '{"durable":true}\n',
      '.dsh-mkdir-x1y2/payload.txt': 'mid-flight payload',
    })
    const dest = makeDest()
    const payload = join(src, '.dsh-mkdir-x1y2', 'payload.txt')
    const { stats, counts } = copyWith(src, dest, [
      { op: 'lstatSync', path: payload, code: 'ENOENT', times: Infinity },
    ])
    assert.equal(stats.skipped, 1)
    // payload.txt is not itself a staging name; only the propagated transience of its
    // `.dsh-mkdir-*` parent keeps it from burning the 150ms ENOENT retry window, so a
    // single lstat must settle it. Without propagation it would retry ~30 times.
    assert.equal(countOf(counts, 'lstatSync', payload), 1)
    assert.equal(existsSync(join(dest, '.dsh-mkdir-x1y2', 'payload.txt')), false)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })

  await t.test('a durable file vanishing transiently is retried and still copied intact', () => {
    const src = makeTree({ 'bot-home/durable.json': '{"durable":true}\n' })
    const dest = makeDest()
    const durable = join(src, 'bot-home', 'durable.json')
    // A delete-plus-recreate or unlink-then-rename gap: ENOENT on two stat attempts,
    // then the file is back, and its copy step hits one last ENOENT before succeeding.
    const { stats, counts } = copyWith(src, dest, [
      { op: 'lstatSync', path: durable, code: 'ENOENT', times: 2 },
      { op: 'copyFileSync', path: durable, code: 'ENOENT', times: 1 },
    ])
    assert.equal(stats.skipped, 0)
    // copyFile failing once restarts the whole entry chain with a fresh lstat — the
    // recreated file may differ from what the first stat saw — so lstat runs 4 times.
    assert.equal(countOf(counts, 'lstatSync', durable), 4)
    assert.equal(countOf(counts, 'copyFileSync', durable), 2)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })

  await t.test('a durable file deleted for good is skipped after the retry window instead of throwing', () => {
    const src = makeTree({ 'bot-home/gone.json': '{"gone":true}\n' })
    const dest = makeDest()
    const gone = join(src, 'bot-home', 'gone.json')
    const { stats } = copyWith(src, dest, [
      { op: 'lstatSync', path: gone, code: 'ENOENT', times: Infinity },
    ])
    assert.equal(stats.skipped, 1)
    assert.equal(existsSync(join(dest, 'bot-home', 'gone.json')), false)
  })

  await t.test('transient EPERM/EBUSY locks on durable files recover on retry', () => {
    const src = makeTree({
      'bot-home/eperm.json': '{"lock":"eperm"}\n',
      'bot-home/ebusy.json': '{"lock":"ebusy"}\n',
    })
    const dest = makeDest()
    const eperm = join(src, 'bot-home', 'eperm.json')
    const ebusy = join(src, 'bot-home', 'ebusy.json')
    const { stats, counts } = copyWith(src, dest, [
      { op: 'copyFileSync', path: eperm, code: 'EPERM', times: 2 },
      { op: 'copyFileSync', path: ebusy, code: 'EBUSY', times: 1 },
    ])
    assert.equal(stats.skipped, 0)
    assert.equal(countOf(counts, 'copyFileSync', eperm), 3)
    assert.equal(countOf(counts, 'copyFileSync', ebusy), 2)
    assert.equal(readFileSync(join(dest, 'bot-home', 'eperm.json'), 'utf8'), '{"lock":"eperm"}\n')
    assert.equal(readFileSync(join(dest, 'bot-home', 'ebusy.json'), 'utf8'), '{"lock":"ebusy"}\n')
  })

  await t.test('EACCES is a transient lock error only on Windows; on POSIX it fails loudly', () => {
    const src = makeTree({ 'bot-home/eacces.json': '{"lock":"eacces"}\n' })
    const dest = makeDest()
    const target = join(src, 'bot-home', 'eacces.json')
    if (process.platform === 'win32') {
      const { stats, counts } = copyWith(src, dest, [
        { op: 'copyFileSync', path: target, code: 'EACCES', times: 2 },
      ])
      assert.equal(stats.skipped, 0)
      assert.equal(countOf(counts, 'copyFileSync', target), 3)
      assert.equal(readFileSync(join(dest, 'bot-home', 'eacces.json'), 'utf8'), '{"lock":"eacces"}\n')
    } else {
      assert.throws(
        () => copyWith(src, dest, [{ op: 'copyFileSync', path: target, code: 'EACCES', times: Infinity }]),
        error => error?.code === 'EACCES',
      )
    }
  })

  await t.test('a durable file locked past the busy deadline fails loudly instead of corrupting the snapshot', () => {
    const src = makeTree({ 'bot-home/stuck.json': '{"stuck":true}\n' })
    const dest = makeDest()
    const stuck = join(src, 'bot-home', 'stuck.json')
    assert.throws(
      () => copyWith(src, dest, [{ op: 'copyFileSync', path: stuck, code: 'EBUSY', times: Infinity }]),
      error => error?.code === 'EBUSY',
    )
  })

  await t.test('a transient staging directory vanishing before readdir leaves no empty ghost directory', () => {
    const src = makeTree({
      'bot-home/durable.json': '{"durable":true}\n',
      '.dsh-mkdir-zz99/payload.txt': 'mid-flight payload',
    })
    const dest = makeDest()
    const stagingDir = join(src, '.dsh-mkdir-zz99')
    // The whole `.dsh-mkdir-*` tree is removed between the parent's readdir and the
    // copy's own readdir: it must skip WITHOUT leaving an empty ghost directory behind.
    const { stats, counts } = copyWith(src, dest, [
      { op: 'readdirSync', path: stagingDir, code: 'ENOENT', times: Infinity },
    ])
    assert.equal(stats.skipped, 1)
    // The transient directory never burns retry budget either: exactly one readdir.
    assert.equal(countOf(counts, 'readdirSync', stagingDir), 1)
    assert.equal(existsSync(join(dest, '.dsh-mkdir-zz99')), false)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })
})

// Churn-worker source for the live #3202 stress test. Runs inside a real worker
// thread with synchronous file operations hammering the tree WHILE the main thread's
// synchronous copy passes run — the same parallelism a SIGKILL snapshot faces in
// production, where libuv worker threads and child processes finish in-flight
// syscalls with no regard for the copying thread. Plain string concatenation so no
// nested template literals are needed. Errors that are inherent to racing a live
// tree (ENOENT everywhere, plus Windows file locks) are tolerated and retried on the
// next iteration; anything else ends the worker with a nonzero exit code after
// reporting it.
const churnWorkerSource = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const path = require('node:path')

const stop = new Int32Array(workerData.stopBuffer)
const tolerated = (code) =>
  code === 'ENOENT' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'ENOTEMPTY'))
const forceUnlink = (p) => {
  try { fs.unlinkSync(p) } catch (error) { if (!tolerated(error?.code)) throw error }
}
const forceRm = (p) => {
  try { fs.rmSync(p, { recursive: true, force: true }) } catch (error) { if (!tolerated(error?.code)) throw error }
}
const { role, src, index } = workerData
const tag = 'w' + index + '-'
let counter = 0

try {
  parentPort.postMessage({ type: 'ready' })
  while (Atomics.load(stop, 0) === 0) {
    counter += 1
    const n = String(counter)
    try {
      if (role === 'abort-stage') {
        // Aborted write: stage a temp file, then delete it without ever committing.
        const tmp = path.join(src, 'bot-home', 'state.json.' + process.pid + '.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, 'never committed')
        forceUnlink(tmp)
      } else if (role === 'atomic-churn') {
        // store.js/ledger.js pattern: a generation whose beginning matches its end is
        // staged under a unique temp name and atomically renamed into place.
        const generation = '{"version":' + n + ',"pad":"' + 'x'.repeat(40) + '","end":' + n + '}'
        const tmp = path.join(src, 'bot-home', 'churned-state.json.' + process.pid + '.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, generation)
        try { fs.renameSync(tmp, path.join(src, 'bot-home', 'churned-state.json')) } catch (error) {
          if (!tolerated(error?.code)) throw error
          forceUnlink(tmp)
        }
      } else if (role === 'gap-churn') {
        // unlink-then-rename replacement gap on a durable file.
        const tmp = path.join(src, 'bot-home', 'gap-state.json.' + process.pid + '.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, workerData.gapContent)
        forceUnlink(path.join(src, 'bot-home', 'gap-state.json'))
        try { fs.renameSync(tmp, path.join(src, 'bot-home', 'gap-state.json')) } catch (error) {
          if (!tolerated(error?.code)) throw error
          forceUnlink(tmp)
        }
      } else if (role === 'jsonl-stage') {
        // dsh-session-persistence-jsonl materialization staging inside a session dir.
        const dir = path.join(src, 'dsh', 'sessions', 'proj')
        const tmp = path.join(dir, 'sess-0.jsonl.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, '{"type":"header"}' + '\n')
        forceUnlink(tmp)
      } else if (role === 'staging-dir') {
        // Staging-directory churn, then SQLite sidecar deletion as a checkpoint ends.
        const dir = path.join(src, 'dsh', 'coordination')
        const staging = path.join(dir, '.dsh-mkdir-' + tag + n)
        try { fs.mkdirSync(staging) } catch (error) { if (!tolerated(error?.code)) throw error }
        try { fs.writeFileSync(path.join(staging, 'payload.bin'), 'partial') } catch (error) { if (!tolerated(error?.code)) throw error }
        forceRm(staging)
        const wal = path.join(dir, 'team-' + tag + '.db-wal')
        try { fs.writeFileSync(wal, Buffer.alloc(128, 7)) } catch (error) { if (!tolerated(error?.code)) throw error }
        forceUnlink(wal)
      } else if (role === 'kill-list-cache') {
        // kill-list.js pattern: the cache is staged as a .tmp-<pid> file and atomically replaced.
        const tmp = path.join(src, 'bot-home', 'kill-cache.json.tmp-' + process.pid + '-' + tag + n)
        fs.writeFileSync(tmp, workerData.killCacheContent)
        try { fs.renameSync(tmp, path.join(src, 'bot-home', 'kill-cache.json')) } catch (error) {
          if (!tolerated(error?.code)) throw error
          forceUnlink(tmp)
        }
      } else if (role === 'batch-delete') {
        // dsh-storage-json batch delete: the victim is renamed to a .deleting file and unlinked.
        const victim = path.join(src, 'dsh', 'coordination', 'victim-' + tag + n + '.json')
        fs.writeFileSync(victim, '{"victim":' + n + '}')
        const deleting = victim + '.deleting'
        try { fs.renameSync(victim, deleting) } catch (error) { if (!tolerated(error?.code)) throw error }
        forceUnlink(deleting)
        forceUnlink(victim)
      } else {
        throw new Error('unknown churn role: ' + role)
      }
    } catch (error) {
      if (!tolerated(error?.code)) throw error
    }
  }
} catch (error) {
  process.exitCode = 1
  parentPort.postMessage({ type: 'error', message: role + ': ' + String(error?.stack ?? error) })
}
`

test('Issue #3202: crash snapshot copy survives real worker-thread file churn and preserves committed files', async () => {
  // Seeds a bot-home-shaped tree, then copies it in several fully synchronous passes
  // while REAL worker threads hammer it with the exact atomic-write patterns
  // store.js/ledger.js/kill-list.js/dsh use: temp files staged, renamed into place,
  // or unlinked mid-flight, `.deleting` batch deletes, staging directories churned,
  // and one durable file constantly replaced through an unlink-then-rename gap.
  // Every copy pass must finish without throwing, every committed file must survive
  // byte-for-byte, and atomically replaced files must always decode as one complete
  // generation. Nothing here asserts a single-pass skip count: whether any given pass
  // catches an entry mid-flight is inherently nondeterministic, while correctness is not.
  const src = mkdtempSync(join(tmpdir(), 'ds-bot-3202-live-'))
  tempDirs.push(src)
  const committed = new Map()
  const seed = (rel, content) => {
    const abs = join(src, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
    committed.set(rel, content)
  }
  seed('bot-home/state.json', JSON.stringify({ version: 1, bots: [{ id: 'main' }] }) + '\n')
  for (let i = 0; i < 40; i += 1) seed(`bot-home/notes/seg-${i}.md`, `note ${i} ${'n'.repeat(200)}\n`)
  for (let i = 0; i < 3; i += 1) {
    const lines = Array.from({ length: 30 }, (_, k) => JSON.stringify({ seq: k, type: 'user/message', text: `s${i}-${k} ` + 'x'.repeat(60) })).join('\n') + '\n'
    seed(`dsh/sessions/proj/sess-${i}.jsonl`, lines)
  }
  seed('team/readme.md', 'team workspace\n')
  mkdirSync(join(src, 'dsh', 'coordination'), { recursive: true })

  // Atomically replaced every iteration: any captured version must be complete and
  // self-consistent (never missing, never truncated, never half of two versions).
  const churnedRel = 'bot-home/churned-state.json'
  const churnedContent = version => `{"version":${version},"pad":"${'x'.repeat(40)}","end":${version}}`
  writeFileSync(join(src, churnedRel), '{"version":0,"pad":"' + 'x'.repeat(40) + '","end":0}')

  // Replaced through a non-atomic unlink-then-rename gap: a snapshot either captures
  // one complete generation or legitimately misses the file mid-gap (crash-consistent),
  // but it must never throw and never capture a partial file.
  const gapRel = 'bot-home/gap-state.json'
  const gapContent = JSON.stringify({ durable: true, payload: 'g'.repeat(200) })
  writeFileSync(join(src, gapRel), gapContent)

  // Atomically replaced kill-list cache with constant content: every capture of it
  // must be exact, proving copies never return partial or interleaved bytes.
  const killCacheRel = 'bot-home/kill-cache.json'
  const killCacheContent = JSON.stringify({ source: 'test', rules: ['a', 'b'], pad: 'k'.repeat(120) })
  writeFileSync(join(src, killCacheRel), killCacheContent)

  const roles = ['abort-stage', 'atomic-churn', 'gap-churn', 'jsonl-stage', 'staging-dir', 'kill-list-cache', 'batch-delete', 'abort-stage', 'staging-dir']
  const stopBuffer = new SharedArrayBuffer(4)
  const stopFlag = new Int32Array(stopBuffer)
  const workers = []
  const exits = []
  const workerErrors = []
  const stopWorkers = async () => {
    Atomics.store(stopFlag, 0, 1)
    let timer
    const allExited = Promise.all(exits)
    const timedOut = await Promise.race([
      allExited.then(() => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(true), 5000) }),
    ])
    clearTimeout(timer)
    if (timedOut) {
      await Promise.allSettled(workers.map(w => w.terminate()))
    }
    return { codes: await allExited, timedOut }
  }

  let stopResult
  try {
    const readiness = []
    roles.forEach((role, index) => {
      const worker = new Worker(churnWorkerSource, {
        eval: true,
        workerData: { role, src, index, stopBuffer, gapContent, killCacheContent },
      })
      workers.push(worker)
      exits.push(new Promise(resolve => worker.once('exit', resolve)))
      worker.on('error', error => workerErrors.push(`${role}: ${error?.message ?? error}`))
      worker.on('message', message => { if (message?.type === 'error') workerErrors.push(message.message) })
      readiness.push(new Promise((resolve, reject) => {
        const cleanup = () => {
          worker.off('message', onMessage)
          worker.off('error', onError)
          worker.off('exit', onExit)
        }
        const onMessage = message => {
          if (message?.type === 'ready') {
            cleanup()
            resolve()
          }
        }
        const onError = error => {
          cleanup()
          reject(new Error(`churn worker ${role} errored before ready: ${error?.message ?? error}`))
        }
        const onExit = code => {
          cleanup()
          reject(new Error(`churn worker ${role} exited before ready (code ${code})`))
        }
        worker.on('message', onMessage)
        worker.on('error', onError)
        worker.on('exit', onExit)
      }))
    })
    // Copy passes only count once the churn is actually running in every thread.
    await Promise.all(readiness)

    for (let pass = 0; pass < 5; pass += 1) {
      const crashDir = mkdtempSync(join(tmpdir(), 'ds-bot-3202-crash-'))
      tempDirs.push(crashDir)
      copyCrashSnapshotTree(src, crashDir)

      // Every committed file survives this pass byte-for-byte.
      for (const [rel, content] of committed) {
        assert.equal(
          readFileSync(join(crashDir, rel), 'utf8'),
          content,
          `pass ${pass}: committed file ${rel} must survive the churned crash snapshot byte-for-byte`,
        )
      }
      // The atomically replaced file is present and decodes as one complete generation.
      const churnedRaw = readFileSync(join(crashDir, churnedRel), 'utf8')
      const churnedSnap = JSON.parse(churnedRaw)
      assert.equal(typeof churnedSnap.version, 'number')
      assert.equal(churnedSnap.end, churnedSnap.version, `pass ${pass}: atomically replaced file must decode as one complete generation`)
      assert.equal(churnedRaw, churnedContent(churnedSnap.version), `pass ${pass}: atomically replaced file must be one exact generation, byte-for-byte`)
      // The kill-list cache replacement is atomic over constant content: exact bytes.
      assert.equal(readFileSync(join(crashDir, killCacheRel), 'utf8'), killCacheContent, `pass ${pass}: atomically replaced constant file must match exactly`)
      // The gap-replaced file is either absent (captured inside its unlink-rename gap,
      // exactly what a real SIGKILL could persist) or holds one complete generation.
      try {
        assert.equal(readFileSync(join(crashDir, gapRel), 'utf8'), gapContent)
      } catch (error) {
        assert.equal(error?.code, 'ENOENT', `pass ${pass}: gap-replaced file may only be absent, never partial or corrupt`)
      }
    }
    stopResult = await stopWorkers()
  } finally {
    if (!stopResult) await stopWorkers()
  }
  assert.deepEqual(workerErrors, [], `churn workers must not fail: ${workerErrors.join('; ')}`)
  assert.equal(stopResult.timedOut, false, `churn workers timed out on shutdown: ${stopResult.codes.join(',')}`)
  assert.deepEqual(stopResult.codes, stopResult.codes.map(() => 0), `churn workers must exit cleanly: ${stopResult.codes.join(',')}`)
})

test('Issue #3035: confirmed normal Web DM send survives immediate crash right after HTTP 200 and deduplicates retry', async (t) => {
  const uniqueBody = `NORMAL-DM-${randomUUID()}-` + 'x'.repeat(1830)
  assert.ok(Buffer.byteLength(uniqueBody, 'utf8') >= 1875)

  const host1 = await createRealDshWebHost(t, { holdStreamFor: uniqueBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  assert.equal(state1.status, 200)
  assert.equal(state1.body.ok, true)
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  const requestId = `web-dm-normal-${randomUUID()}`
  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    requestId,
    text: uniqueBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  // Capture disk IMMEDIATELY after HTTP 200 while host1 is still mid-turn (before dispose/shutdown).
  const crashDir = host1.snapshotCrashDisk()

  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  assert.equal(state2.body.ok, true)
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, chief.sessionId)

  const eventsAfterRestart = await readAllHistoryEvents(host2, chief2.sessionId)
  const matches = eventsAfterRestart.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === uniqueBody)
  assert.equal(matches.length, 1, 'confirmed Web DM message must already be persisted on disk when HTTP 200 returns')
  assert.equal(matches[0].data?.source?.rpcId, requestId)

  // Re-sending with the same requestId after restart must succeed idempotently with zero duplication.
  const retry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId,
    text: uniqueBody,
  })
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.body, { ok: true, value: true })
  const eventsAfterRetry = await readAllHistoryEvents(host2, chief2.sessionId)
  const matchesAfterRetry = eventsAfterRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === uniqueBody)
  assert.equal(matchesAfterRetry.length, 1, 'retrying with the same requestId must not duplicate the message')
})

test('Issue #3035: confirmed queued Web DM send while Bot is busy survives immediate crash right after HTTP 200', async (t) => {
  const firstPrompt = `HOLD-BUSY-${randomUUID()}`
  const queuedPrompt = `QUEUED-DM-${randomUUID()}-` + 'q'.repeat(1830)

  const host1 = await createRealDshWebHost(t, { holdStreamFor: firstPrompt })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  // Start Turn 1 and wait until the model stream is actively held open (Bot is busy).
  const firstRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: `req-busy-1-${randomUUID()}`,
    text: firstPrompt,
  })
  assert.deepEqual(firstRes.body, { ok: true, value: true })
  await host1.holdStarted.promise

  // Send a queued message while Turn 1 is still running.
  const queuedRequestId = `req-busy-queued-${randomUUID()}`
  const queuedRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: queuedRequestId,
    mode: 'queue',
    text: queuedPrompt,
  })
  assert.equal(queuedRes.status, 200)
  assert.deepEqual(queuedRes.body, { ok: true, value: true })

  // Capture disk IMMEDIATELY while Turn 1 is still blocked in flight (no graceful drain).
  const crashDir = host1.snapshotCrashDisk()

  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, chief.sessionId)

  // Verify the queued message landed durably on disk in the session event log (inbox splice)
  // and is restored into the live Agent inbox / session history when the restarted Host opens it.
  const evidence = await host2.rt.readSessionEvidence(chief2.sessionId)
  assert.equal(evidence.status, 'ok')
  const queuedInInbox = evidence.events.filter(
    ev => ev?.type === 'agent/inbox/spliced'
      && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
  )
  assert.equal(queuedInInbox.length, 1, 'queued Web DM message must be durably flushed into session inbox before HTTP 200')
  const coldInbox = await host2.rt.readSessionInbox(chief2.sessionId)
  assert.ok(
    (coldInbox?.nextTurn ?? []).some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
    `restarted Host cold inbox must contain the durably queued message, got ${JSON.stringify(coldInbox)}`,
  )
  const { agent: recoveredAgent } = await host2.root.sessionController.resolveAgent(chief2.sessionId)
  await settle(() => (recoveredAgent.inbox?.nextTurn ?? []).some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt)
    || (recoveredAgent.session?.snapshotEvents?.() ?? []).some(
      ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === queuedRequestId && textOf(ev.data) === queuedPrompt,
    ), 5000, 'restarted Host must keep or deliver the durably queued message')

  // Retrying with the same requestId after restart must deduplicate cleanly without inserting a second copy.
  const retry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId: queuedRequestId,
    mode: 'queue',
    text: queuedPrompt,
  })
  assert.deepEqual(retry.body, { ok: true, value: true })
  const evidenceAfterRetry = await host2.rt.readSessionEvidence(chief2.sessionId)
  const inboxInsertsAfterRetry = evidenceAfterRetry.events.filter(
    ev => ev?.type === 'agent/inbox/spliced'
      && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
  )
  const userMessagesAfterRetry = evidenceAfterRetry.events.filter(
    ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === queuedRequestId && textOf(ev.data) === queuedPrompt,
  )
  assert.equal(inboxInsertsAfterRetry.length, 1, 'retrying a durably queued requestId must not insert a second inbox entry')
  assert.equal(userMessagesAfterRetry.length, 1, 'restarted Host must deliver the recovered queued message exactly once')
})

test('Issue #3035: unconfirmed persistence returns bot/unavailable with client or server-generated requestId and retries idempotently', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }

  // Case 1: client-supplied requestId, first flush fails -> returns bot/unavailable carrying requestId.
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return origFlush(session)
  }

  const clientReqId = `client-req-${randomUUID()}`
  const msg1 = `RETRY-CLIENT-${randomUUID()}`
  const attempt1 = await host.postBot('send', { sessionId: chief.id, requestId: clientReqId, text: msg1 })
  assert.equal(attempt1.status, 200)
  assert.equal(attempt1.body.ok, false)
  assert.equal(attempt1.body.error.code, 'bot/unavailable')
  assert.equal(attempt1.body.error.details.requestId, clientReqId)
  assert.equal(promptCalls, 1)

  // Flush recovers -> retry with same requestId confirms persistence without re-prompting DSH.
  failFlush = false
  const attempt2 = await host.postBot('send', { sessionId: chief.id, requestId: clientReqId, text: msg1 })
  assert.deepEqual(attempt2.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'idempotent retry must not submit a duplicate prompt to DSH')

  // Case 2: server-generated requestId (caller omits requestId) -> failure returns generated requestId for safe retry.
  failFlush = true
  const msg2 = `RETRY-SERVER-${randomUUID()}`
  const genAttempt1 = await host.postBot('send', { sessionId: chief.id, text: msg2 })
  assert.equal(genAttempt1.status, 200)
  assert.equal(genAttempt1.body.ok, false)
  assert.equal(genAttempt1.body.error.code, 'bot/unavailable')
  const serverRequestId = genAttempt1.body.error.details.requestId
  assert.equal(typeof serverRequestId, 'string')
  assert.ok(serverRequestId.length > 0, 'unconfirmed send must return server-generated requestId')
  assert.equal(promptCalls, 2)

  failFlush = false
  const genAttempt2 = await host.postBot('send', { sessionId: chief.id, requestId: serverRequestId, text: msg2 })
  assert.deepEqual(genAttempt2.body, { ok: true, value: true })
  assert.equal(promptCalls, 2, 'retry using returned server-generated requestId must not duplicate prompt')

  const crashDir = host.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const events = await readAllHistoryEvents(host2, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === msg1).length, 1)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === msg2).length, 1)
})

test('Issue #3035: durability confirmation checks exact receiving session even if Bot foreground rolls over mid-send', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  const receivingSessionId = chief.sessionId

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  const flushedIds = []

  // Create a second live session S2 to represent a rolled-over foreground.
  const { sessionId: movedSessionId } = await host.root.sessionController.create({ workspaceId: state.body.value.workspaceId })
  await host.root.sessionController.resolveAgent(movedSessionId)

  host.root.sessionController.prompt = async (req, sig) => {
    const res = await origPrompt(req, sig)
    if (req.sessionId === receivingSessionId) {
      host.rt.botOf(chief.id).sessionId = movedSessionId
      host.rt.chatOwners.set(movedSessionId, chief.id)
    }
    return res
  }
  host.root.sessions.flush = async (session) => {
    flushedIds.push(session.id)
    if (session.id === receivingSessionId) return false
    return origFlush(session)
  }

  const reqId = `rollover-req-${randomUUID()}`
  const res = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: 'message on S1 before rollover' })
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'bot/unavailable')
  assert.equal(res.body.error.details.requestId, reqId)
  assert.ok(flushedIds.length > 0 && flushedIds.every(id => id === receivingSessionId),
    `expected flush only on receiving session ${receivingSessionId}, got ${JSON.stringify(flushedIds)}`)
})

test('Issue #3035: attachment ownership stays safe across pre-prompt failure, post-prompt unconfirmed flush, and retry', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)

  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')
  const fileBase64 = Buffer.from('attachment payload\n', 'utf8').toString('base64')

  // 1) Pre-prompt failure restores staged image + file so retry can still send them.
  const imgPre = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'a.png' })).body.value.id
  const filePre = (await host.postBot('stage-file', { name: 'a.txt', data: fileBase64 })).body.value.id
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let failPromptOnce = true
  host.root.sessionController.prompt = async (req, sig) => {
    if (failPromptOnce) {
      failPromptOnce = false
      throw new Error('pre-prompt transient failure')
    }
    return origPrompt(req, sig)
  }
  const preFailed = await host.postBot('send', { sessionId: chief.id, text: 'try 1', images: [imgPre], files: [filePre] })
  assert.equal(preFailed.body.ok, false)

  const preRetried = await host.postBot('send', { sessionId: chief.id, text: 'try 2', images: [imgPre], files: [filePre] })
  assert.deepEqual(preRetried.body, { ok: true, value: true })
  // Once confirmed, staged ids are consumed and cannot be replayed.
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: '', images: [imgPre] })).body.error.code, 'bot/stale')
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: '', files: [filePre] })).body.error.code, 'bot/stale')

  // 2) Post-prompt unconfirmed flush keeps accepted attachments owned by the admitted requestId:
  //    unrelated sends cannot steal them, while retrying with the returned requestId succeeds once flush recovers.
  const imgPost = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'b.png' })).body.value.id
  const binUpload = await host.uploadBinary({ sessionId: chief.id, name: 'b.txt', bytes: Buffer.from('binary upload body') })
  assert.equal(binUpload.body.ok, true)
  const filePost = binUpload.body.value.id

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  let failFlush = true
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return origFlush(session)
  }

  // Send photo + binary-uploaded file with NO text and NO caller requestId.
  const unconfirmed = await host.postBot('send', { sessionId: chief.id, text: '', images: [imgPost], files: [filePost] })
  assert.equal(unconfirmed.body.ok, false)
  assert.equal(unconfirmed.body.error.code, 'bot/unavailable')
  const serverRequestId = unconfirmed.body.error.details.requestId
  assert.ok(typeof serverRequestId === 'string' && serverRequestId.length > 0)
  assert.equal(promptCalls, 1)

  // Unrelated sends (no requestId or different requestId) must NOT steal the accepted attachments.
  const stealImgNoReq = await host.postBot('send', { sessionId: chief.id, text: 'steal img', images: [imgPost] })
  assert.equal(stealImgNoReq.body.ok, false)
  assert.equal(stealImgNoReq.body.error.code, 'bot/stale')
  const stealFileDiffReq = await host.postBot('send', { sessionId: chief.id, requestId: `other-${randomUUID()}`, text: 'steal file', files: [filePost] })
  assert.equal(stealFileDiffReq.body.ok, false)
  assert.equal(stealFileDiffReq.body.error.code, 'bot/stale')
  assert.equal(promptCalls, 1)

  // Flush recovers -> retrying with the SAME returned requestId and the same attachment refs succeeds idempotently.
  failFlush = false
  const confirmedRetry = await host.postBot('send', {
    sessionId: chief.id,
    requestId: serverRequestId,
    text: '',
    images: [imgPost],
    files: [filePost],
  })
  assert.deepEqual(confirmedRetry.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'retrying accepted attachment send with returned requestId must not re-prompt DSH')

  // 3) Retrying an already-admitted requestId with a freshly staged attachment does not consume the unused attachment.
  const unusedImg = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'unused.png' })).body.value.id
  const duplicateWithFreshImg = await host.postBot('send', {
    sessionId: chief.id,
    requestId: serverRequestId,
    text: 'dup',
    images: [unusedImg],
  })
  assert.deepEqual(duplicateWithFreshImg.body, { ok: true, value: true })
  assert.equal(promptCalls, 1)
  const freshSendWithUnused = await host.postBot('send', {
    sessionId: chief.id,
    text: 'uses restored attachment',
    images: [unusedImg],
  })
  assert.deepEqual(freshSendWithUnused.body, { ok: true, value: true })
  assert.equal(promptCalls, 2)

  // 4) If confirmSessionFlushed throws unexpectedly, send still returns bot/unavailable with requestId
  //    and keeps accepted attachments consumed.
  const imgThrow = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'throw.png' })).body.value.id
  const origConfirm = host.rt.confirmSessionFlushed
  host.rt.confirmSessionFlushed = async () => { throw new Error('disk io exploded') }
  const threwRes = await host.postBot('send', { sessionId: chief.id, text: 'throw flush', images: [imgThrow] })
  host.rt.confirmSessionFlushed = origConfirm
  assert.equal(threwRes.body.ok, false)
  assert.equal(threwRes.body.error.code, 'bot/unavailable')
  const threwReqId = threwRes.body.error.details.requestId
  assert.ok(typeof threwReqId === 'string' && threwReqId.length > 0)
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: 'steal after throw', images: [imgThrow] })).body.error.code, 'bot/stale')
  assert.deepEqual(
    (await host.postBot('send', { sessionId: chief.id, requestId: threwReqId, text: 'throw flush', images: [imgThrow] })).body,
    { ok: true, value: true },
  )
  assert.equal(promptCalls, 3)
})

const FAKE_ACP_FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

test('Issue #3035: Web DM send racing a real foreground part switch confirms durability on the forwarded replacement part and fails closed if replacement flush fails', async (t) => {
  const forwardedBody = `PART-SWITCH-FORWARD-${randomUUID()}-` + 'f'.repeat(256)
  const host1 = await createRealDshWebHost(t, { holdStreamFor: forwardedBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const originalSid = chief.sessionId

  // Trigger a real foreground part switch right after `sendUser` resolves `originalSid`
  // so `prompt()` lands on the now-past `originalSid` and `parts.js` pre-step intercepts it,
  // calls `forward()` onto the replacement part, and ends the old step via `takeOverStep`
  // without writing `user/message` to `originalSid`.
  let replacementSid
  const origEnsure = host1.rt.ensureCapabilities.bind(host1.rt)
  let switchedOnce = false
  host1.rt.ensureCapabilities = async (sid, ...rest) => {
    await origEnsure(sid, ...rest)
    if (!switchedOnce && sid === originalSid) {
      switchedOnce = true
      const moved = await host1.rt.recoverNewPart(chief.id, originalSid, { manual: true, clean: true })
      replacementSid = moved.sessionId
      assert.ok(replacementSid && replacementSid !== originalSid)
      assert.ok(host1.rt.pastOwners.has(originalSid), 'original part must be recorded in pastOwners')
    }
  }

  // Omit `requestId` just like the first-party Web composer.
  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    text: forwardedBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })
  assert.ok(replacementSid && replacementSid !== originalSid)

  // Confirm `parts.js` really intercepted and took over the old part (no `user/message` on S1).
  const oldSession = host1.root.sessions.get(originalSid)
  const oldUserMatches = (oldSession?.snapshotEvents?.() ?? []).filter(
    ev => ev?.type === 'user/message' && textOf(ev.data) === forwardedBody,
  )
  assert.equal(oldUserMatches.length, 0, 'stale pre-switch part must not have user/message after takeOverStep')

  // Capture disk immediately after HTTP 200 and verify durability on the replacement part after restart.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, replacementSid)
  const evidence = await host2.rt.readSessionEvidence(replacementSid)
  assert.equal(evidence.status, 'ok')
  const hasOnReplacement = evidence.events.some(
    ev => (ev?.type === 'user/message' && textOf(ev.data) === forwardedBody)
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => textOf(msg) === forwardedBody)),
  )
  assert.equal(hasOnReplacement, true, 'forwarded Web DM must survive immediate crash-restart on replacement part')

  // Fail-closed check: if the replacement part's flush fails, send must still return bot/unavailable
  // with requestId, and retrying with that requestId once flush recovers succeeds without duplicating.
  host1.holdGate.resolve()
  const { agent: currentAgent } = await host1.root.sessionController.resolveAgent(replacementSid)
  await settle(() => currentAgent.status === 'idle', 5000, 'replacement part did not settle')

  const secondOldSid = replacementSid
  let thirdSid
  const origEnsure2 = origEnsure
  let switchedSecond = false
  host1.rt.ensureCapabilities = async (sid, ...rest) => {
    await origEnsure2(sid, ...rest)
    if (!switchedSecond && sid === secondOldSid) {
      switchedSecond = true
      const moved = await host1.rt.recoverNewPart(chief.id, secondOldSid, { manual: true, clean: true })
      thirdSid = moved.sessionId
    }
  }
  const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)
  let failReplacementFlush = true
  host1.root.sessions.flush = async (session) => {
    if (failReplacementFlush && session.id === thirdSid) return false
    return origFlush(session)
  }

  const failClosedBody = `PART-SWITCH-FAILCLOSED-${randomUUID()}`
  const failRes = await host1.postBot('send', { sessionId: chief.id, text: failClosedBody })
  assert.equal(failRes.body.ok, false)
  assert.equal(failRes.body.error.code, 'bot/unavailable')
  const retryReqId = failRes.body.error.details.requestId
  assert.ok(typeof retryReqId === 'string' && retryReqId.length > 0)
  assert.ok(thirdSid && thirdSid !== secondOldSid)

  failReplacementFlush = false
  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: retryReqId,
    text: failClosedBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  const thirdEvents = await readAllHistoryEvents(host1, thirdSid)
  assert.equal(
    thirdEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failClosedBody).length,
    1,
    'retrying after replacement flush recovery must deliver the forwarded message exactly once',
  )
})

test('Issue #3035: Web DM send that itself triggers a real folder part-switch confirms durability and survives crash-restart on the new part', async (t) => {
  const switchBody = `TRIGGER-FOLDER-SWITCH-${randomUUID()}-` + 's'.repeat(256)
  const host1 = await createRealDshWebHost(t, { holdStreamFor: switchBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const originalSid = chief.sessionId

  // Resolve the initial session so its header.cwd is anchored in teamDir, then update
  // the Bot's workDir to a fresh directory so the incoming Web DM send itself triggers
  // `folderMove` -> `switchBeforeStep` -> `moveOn` -> `forward()` onto a new part.
  await host1.root.sessionController.resolveAgent(originalSid)
  const nextWorkDir = join(host1.baseDir, 'switched-workdir')
  mkdirSync(nextWorkDir, { recursive: true })
  host1.rt.botOf(chief.id).workDir = nextWorkDir
  await host1.rt.save()

  // Defer confirmSessionFlushed on the first call until the switch has moved the Bot onto
  // its replacement part and removed the carried message from the old part's inbox,
  // exercising the exact post-forward confirmation race end-to-end.
  const origConfirm = host1.rt.confirmSessionFlushed
  let waitedForMove = false
  host1.rt.confirmSessionFlushed = async (sid, reqId) => {
    if (!waitedForMove && sid === originalSid) {
      waitedForMove = true
      await settle(
        () => host1.rt.chatOf(chief.id) !== originalSid && !host1.rt.isSwitchingPart(originalSid),
        5000,
        'send did not trigger real folder part-switch onto a new part',
      )
    }
    return origConfirm(sid, reqId)
  }

  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    text: switchBody,
  })
  host1.rt.confirmSessionFlushed = origConfirm
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  const replacementSid = host1.rt.chatOf(chief.id)
  assert.notEqual(replacementSid, originalSid, 'send must have switched the Bot to a brand-new replacement part')

  // Verify the original part never logged user/message for switchBody.
  const oldEvidence = await host1.rt.readSessionEvidence(originalSid)
  assert.equal(oldEvidence.status, 'ok')
  assert.equal(
    oldEvidence.events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === switchBody).length,
    0,
    'pre-switch part must not contain user/message after switchBeforeStep takeover',
  )

  // Immediate crash-restart must recover the prompt on the new replacement part.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, replacementSid)
  const newEvents = await readAllHistoryEvents(host2, replacementSid)
  const newMatches = newEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === switchBody)
  if (newMatches.length === 0) {
    const newEvidence = await host2.rt.readSessionEvidence(replacementSid)
    assert.equal(newEvidence.status, 'ok')
    assert.ok(
      newEvidence.events.some(
        ev => ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === switchBody),
      ),
      'switched Web DM must be durably persisted on the new replacement part on disk',
    )
  } else {
    assert.equal(newMatches.length, 1)
  }
})

test('Issue #3035: local-agent route Bot confirms Web DM durability cleanly without hanging or false-failing', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const added = await host1.postBot('local-agent-add', {
    name: 'Fake ACP Durability',
    command: process.execPath,
    args: [FAKE_ACP_FIXTURE],
  })
  assert.equal(added.status, 200)
  assert.equal(added.body.ok, true)
  const route = added.body.value.route
  assert.ok(typeof route === 'string' && route.startsWith('local-acp-'))

  const created = await host1.postBot('create-bot', {
    name: 'LocalCliBot',
    role: 'CLI Worker',
    model: `${route}/default`,
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.ok, true)
  const cliBot = created.body.value
  const initialSid = cliBot?.sessionId ?? cliBot?.id
  assert.ok(cliBot?.id && initialSid)

  // Ensure the Bot's active session is already bound to the local-agent route so the
  // durability test exercises the direct local-agent prompt -> flush path (no engine switch).
  await host1.root.sessionController.selectModel({ sessionId: initialSid, provider: route, model: 'default' })

  const promptBody = `LOCAL-AGENT-DM-${randomUUID()}`
  const requestId = `local-agent-req-${randomUUID()}`
  const sent = await host1.postBot('send', {
    sessionId: cliBot.id,
    requestId,
    text: promptBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  // Capture disk immediately after HTTP 200 and verify the prompt survives restart.
  const activeSid = host1.rt.chatOf(cliBot.id)
  assert.equal(activeSid, initialSid, 'local-agent route Bot should stay on its local-agent session')
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const cliBot2 = state2.body.value.bots.find(b => b.id === cliBot.id)
  assert.equal(cliBot2.sessionId, activeSid)
  const evidence = await host2.rt.readSessionEvidence(cliBot2.sessionId)
  assert.equal(evidence.status, 'ok')
  const persisted = evidence.events.some(
    ev => (ev?.type === 'user/message' && ev.data?.source?.rpcId === requestId && textOf(ev.data) === promptBody)
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => msg?.source?.rpcId === requestId && textOf(msg) === promptBody)),
  )
  assert.equal(persisted, true, 'local-agent route Bot Web DM must be durably persisted on disk before HTTP 200')

  // Wait for the local ACP turn to answer and settle cleanly before teardown.
  const { agent: cliAgent } = await host1.root.sessionController.resolveAgent(activeSid)
  await settle(
    () => (cliAgent.session?.snapshotEvents?.() ?? []).some(ev => ev?.type === 'assistant/message'),
    5000,
    'local-agent turn did not produce an assistant message',
  )
  await settle(() => cliAgent.status === 'idle', 5000, 'local-agent turn did not finish cleanly')
  // Confirm the real fake-acp local agent actually answered (not a fallback model).
  const cliHistory = await readAllHistoryEvents(host1, activeSid)
  assert.ok(
    cliHistory.some(ev => ev?.type === 'assistant/message' && textOf(ev.data?.message ?? ev.data).includes('ok: ')),
    `local-agent route Bot must have executed the turn through the real ACP local agent, got ${JSON.stringify(cliHistory.map(ev => ({ type: ev?.type, data: ev?.data })))}`,
  )

  // Retrying the same requestId after restart deduplicates cleanly without hanging.
  const retry = await host2.postBot('send', {
    sessionId: cliBot2.id,
    requestId,
    text: promptBody,
  })
  assert.deepEqual(retry.body, { ok: true, value: true })
})

test('Issue #3035: mid-read live switch in observeSession never confirms Web DM durable before replacement flush completes (and fails closed if flush fails)', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  // Helper that triggers a real foreground part switch to a genuinely COLD replacement
  // session (`live: false`), intercepts DSH `sessionPersistence.stat(replacementSid)` so
  // `parts.js forward()` attaches the replacement and writes the forwarded message into
  // live memory (unflushed!) mid-`readSessionEvidence()`, and holds/fails replacement flush.
  const runMidReadLiveInterleaving = async ({ bodyText, failFlush }) => {
    const oldSid = host1.rt.chatOf(chief.id)
    let replacementSid
    let switched = false

    const origEnsure = host1.rt.ensureCapabilities.bind(host1.rt)
    const origStat = host1.root.sessionPersistence.stat.bind(host1.root.sessionPersistence)
    const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)
    const origReadEvidence = host1.rt.readSessionEvidence

    const statEntered = Promise.withResolvers()
    const releaseStat = Promise.withResolvers()
    const forwardFlushHit = Promise.withResolvers()
    const releaseFlush = Promise.withResolvers()
    let statIntercepted = false
    let inReadSessionEvidence = false
    let replacementReady = false
    let flushCallCount = 0
    const observedEvidenceMeta = []

    host1.rt.readSessionEvidence = async (sid, sig, opts) => {
      const tracking = replacementReady && sid === replacementSid
      if (tracking) inReadSessionEvidence = true
      try {
        const res = await origReadEvidence(sid, sig, opts)
        if (tracking) observedEvidenceMeta.push({ status: res?.status, persisted: res?.persisted, source: res?.source })
        return res
      } finally {
        if (tracking) inReadSessionEvidence = false
      }
    }

    // Hold `ensureCapabilities(replacementSid)` inside `parts.js forward()` until
    // `tryConfirmReplacements` has entered `sessionPersistence.stat(replacementSid)`
    // while `replacementSid` is strictly cold (`live: false`).
    host1.rt.ensureCapabilities = async (sid, ...rest) => {
      if (replacementReady && sid === replacementSid) {
        await statEntered.promise
      }
      await origEnsure(sid, ...rest)
      if (!switched && sid === oldSid) {
        switched = true
        const moved = await host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
        replacementSid = moved.sessionId
        assert.ok(replacementSid && replacementSid !== oldSid)
        // Ensure the replacement session is persisted on disk yet strictly COLD (`live: false`)
        // before `tryConfirmReplacements` reads it.
        const replAgent = await host1.rt.resolveAgent(replacementSid)
        await origFlush(replAgent.session)
        await host1.rt.evictIdleSessions({ forceIds: [replacementSid], allowFollowed: true, idleUnloadMs: 0 })
        assert.equal(host1.root.sessions.get(replacementSid), undefined, 'replacement must start cold (live: false)')
        replacementReady = true
      }
    }

    host1.root.sessionPersistence.stat = async (sid, opts) => {
      if (replacementReady && sid === replacementSid && inReadSessionEvidence && !statIntercepted) {
        statIntercepted = true
        assert.equal(host1.root.sessions.get(replacementSid), undefined, 'replacement must still be cold when stat begins')
        statEntered.resolve()
        await releaseStat.promise
      }
      return origStat(sid, opts)
    }

    host1.root.sessions.flush = async (session) => {
      if (replacementReady && session.id === replacementSid) {
        flushCallCount += 1
        if (flushCallCount === 1) {
          // `parts.js forward()` has now attached `replacementSid` and enqueued the
          // forwarded message into live RAM, BEFORE disk flush completes!
          assert.ok(host1.root.sessions.get(replacementSid) !== undefined, 'replacement must now be live in memory')
          forwardFlushHit.resolve()
          releaseStat.resolve()
        }
        await releaseFlush.promise
        if (failFlush) return false
        return origFlush(session)
      }
      return origFlush(session)
    }

    let sendSettled = false
    const sendPromise = host1.postBot('send', {
      sessionId: chief.id,
      text: bodyText,
    }).finally(() => { sendSettled = true })

    try {
      await forwardFlushHit.promise
      // Wait for `observeSession` (which switched to live!) and `tryConfirmReplacements` to
      // process the unflushed live events. `channel.js` MUST NOT return HTTP 200 yet!
      await settle(
        () => observedEvidenceMeta.some(m => m.status === 'ok' && m.persisted === false && m.source === 'live'),
        5000,
        () => `expected readSessionEvidence to observe live-switched source, got ${JSON.stringify(observedEvidenceMeta)}`,
      )
      await delay(50)
      assert.equal(sendSettled, false, 'Web DM send must NOT ack HTTP 200 while replacement flush is still pending')

      releaseFlush.resolve()
      const res = await sendPromise
      return { res, replacementSid, flushCallCount }
    } finally {
      statEntered.resolve()
      releaseStat.resolve()
      releaseFlush.resolve()
      host1.rt.ensureCapabilities = origEnsure
      host1.root.sessionPersistence.stat = origStat
      host1.root.sessions.flush = origFlush
      host1.rt.readSessionEvidence = origReadEvidence
    }
  }

  // Case 1: flush is delayed mid-read, then succeeds -> HTTP 200 returns ONLY after flush completes,
  // and crash-restart immediately recovers the message on disk.
  const okBody = `MID-READ-LIVE-OK-${randomUUID()}`
  const okRun = await runMidReadLiveInterleaving({ bodyText: okBody, failFlush: false })
  assert.equal(okRun.res.status, 200)
  assert.deepEqual(okRun.res.body, { ok: true, value: true })
  assert.ok(okRun.flushCallCount >= 2, 'confirmSessionFlushed must explicitly verify flush on the live-switched replacement')

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const persisted = await host2.rt.readSessionEvidence(okRun.replacementSid, undefined, { preferPersisted: true })
  assert.equal(persisted.status, 'ok')
  assert.equal(persisted.persisted, true)
  assert.ok(
    persisted.events.some(
      ev => (ev?.type === 'user/message' && textOf(ev.data) === okBody)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === okBody)),
    ),
    'confirmed replacement message must be durably on disk after crash-restart',
  )

  // Wait for the replacement turn to finish cleanly before Case 2.
  const { agent: repl1 } = await host1.root.sessionController.resolveAgent(okRun.replacementSid)
  await settle(() => repl1.status === 'idle', 5000, 'replacement turn 1 did not settle')

  // Case 2: same mid-read live switch, but replacement flush FAILS -> must fail closed with
  // bot/unavailable (never HTTP 200!), and retrying once flush recovers succeeds without duplicating.
  const failBody = `MID-READ-LIVE-FAIL-${randomUUID()}`
  const failRun = await runMidReadLiveInterleaving({ bodyText: failBody, failFlush: true })
  assert.equal(failRun.res.status, 200)
  assert.equal(failRun.res.body.ok, false, 'failed replacement flush after mid-read live switch must fail closed')
  assert.equal(failRun.res.body.error.code, 'bot/unavailable')
  const retryReqId = failRun.res.body.error.details.requestId
  assert.ok(typeof retryReqId === 'string' && retryReqId.length > 0)

  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: retryReqId,
    text: failBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  const eventsAfterRetry = await readAllHistoryEvents(host1, failRun.replacementSid)
  assert.equal(
    eventsAfterRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failBody).length,
    1,
    'retry after flush recovery must deliver the message exactly once',
  )
})

test('Issue #3035: findAdmittedForSend cold path never marks a mid-read live-switched unflushed event as durable', async (t) => {
  const host = await createRealDshWebHost(t, { holdStreamFor: 'HOLD-FIND-ADMITTED-' })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const coldSid = chief.sessionId

  // Materialize `coldSid` on disk, then unload it via the real session pool so it starts strictly cold (`live: false`).
  const initAgent = await host.rt.resolveAgent(coldSid)
  await host.root.sessions.flush(initAgent.session)
  await host.rt.evictIdleSessions({ forceIds: [coldSid], allowFollowed: true, idleUnloadMs: 0 })
  assert.equal(host.root.sessions.get(coldSid), undefined)

  const reqId = `cold-mid-read-req-${randomUUID()}`
  const msgBody = `HOLD-FIND-ADMITTED-${randomUUID()}`

  const origStat = host.root.sessionPersistence.stat.bind(host.root.sessionPersistence)
  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  let failFlush = true
  let injectedDuringStat = false

  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }
  host.root.sessions.flush = async (session) => {
    if (failFlush && session.id === coldSid) return false
    return origFlush(session)
  }
  host.root.sessionPersistence.stat = async (sid, opts) => {
    const res = await origStat(sid, opts)
    if (sid === coldSid && !injectedDuringStat) {
      injectedDuringStat = true
      // Mid-`readSessionEvidence()`, attach `coldSid` and write `reqId` into live RAM
      // WITHOUT flushing to disk (flush is failing!). DSH `observeSession` will see
      // `attachedDuringStat` and return `{ source: 'live', events: [..., msg] }`.
      const { agent } = await host.root.sessionController.resolveAgent(coldSid)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: msgBody }],
        source: { kind: 'user', rpcId: reqId },
      }))
    }
    return res
  }

  try {
    // 1) Direct `findAdmittedForSend` must report admitted=true (preventing duplicate prompt)
    //    AND durable=false (refusing to treat the live-switched snapshot as persisted disk).
    const admitted = await host.rt.findAdmittedForSend({
      ref: chief.id,
      sessionId: coldSid,
      requestId: reqId,
      callerSupplied: true,
    })
    assert.equal(injectedDuringStat, true)
    assert.equal(admitted.admitted, true)
    assert.equal(admitted.sessionId, coldSid)
    assert.equal(admitted.durable, false, 'mid-read live-switched evidence must NEVER be marked durable=true')

    // 2) Sending via Web DM with that requestId while flush fails must NOT re-prompt DSH
    //    and MUST fail closed with bot/unavailable (never HTTP 200).
    const failRes = await host.postBot('send', {
      sessionId: chief.id,
      requestId: reqId,
      text: msgBody,
    })
    assert.equal(promptCalls, 0, 'already-admitted requestId must not trigger a duplicate DSH prompt')
    assert.equal(failRes.body.ok, false)
    assert.equal(failRes.body.error.code, 'bot/unavailable')
    assert.equal(failRes.body.error.details.requestId, reqId)

    // 3) Once flush recovers, retrying confirms durability and survives immediate crash-restart.
    failFlush = false
    const okRes = await host.postBot('send', {
      sessionId: chief.id,
      requestId: reqId,
      text: msgBody,
    })
    assert.equal(promptCalls, 0)
    assert.deepEqual(okRes.body, { ok: true, value: true })
  } finally {
    host.root.sessionPersistence.stat = origStat
    host.root.sessions.flush = origFlush
    host.root.sessionController.prompt = origPrompt
  }

  const crashDir = host.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const disk = await host2.rt.readSessionEvidence(coldSid, undefined, { preferPersisted: true })
  assert.equal(disk.status, 'ok')
  assert.equal(disk.persisted, true)
  assert.ok(
    disk.events.some(
      ev => (ev?.type === 'user/message' && ev.data?.source?.rpcId === reqId)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => msg?.source?.rpcId === reqId)),
    ),
    'confirmed message must survive immediate crash-restart on disk',
  )
})

test('Issue #3078: Web DM send must not ack on a retired part whose flush raced the part-switch commit (post-flush supersession re-check)', async (t) => {
  // Reproduces GPT-6.2 Sol's Path A: the old part's confirm-flush STARTS while the
  // message sits unconsumed in its inbox, a real part switch COMMITS mid-flush, and
  // the flush then completes while the forward onto the replacement part is still
  // pending (its own flush blocked). The send must NOT return HTTP 200 until the
  // replacement part durably holds the message, and must fail closed when the
  // replacement flush keeps failing.
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  const evidenceIn = (session, requestId) => (session?.snapshotEvents?.() ?? []).some(
    ev => (ev?.type === 'user/message' && (ev.data?.source?.rpcId === requestId || ev.data?.message?.source?.rpcId === requestId))
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => msg?.source?.rpcId === requestId)),
  )

  const runPostFlushSwitchRace = async ({ bodyText, failFlush }) => {
    const oldSid = host1.rt.chatOf(chief.id)
    const requestId = `post-flush-switch-${randomUUID()}`

    // Warm the part up with a fully settled ordinary turn so every one-time
    // initialization flush on the old part already happened before the gates arm.
    const warm = await host1.postBot('send', {
      sessionId: chief.id,
      requestId: `warm-${randomUUID()}`,
      text: `warmup ${randomUUID()}`,
    })
    assert.deepEqual(warm.body, { ok: true, value: true })
    {
      const { agent } = await host1.root.sessionController.resolveAgent(oldSid)
      await settle(() => agent.status === 'idle', 5000, 'warmup turn did not settle')
    }

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    const releaseOldFlush = Promise.withResolvers()
    const releaseNewFlush = Promise.withResolvers()
    let oldFlushInFlight = false
    let oldGateReleased = false
    let newFlushInFlight = false
    let failActive = failFlush
    let replacementSid

    const origCreateSession = host1.rt.createSession.bind(host1.rt)
    const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)

    host1.rt.createSession = async (...args) => {
      const created = await origCreateSession(...args)
      if (replacementSid === undefined) {
        replacementSid = typeof created === 'string' ? created : created?.sessionId ?? created?.id
        createEntered.resolve()
        await releaseCreate.promise
      }
      return created
    }
    host1.root.sessions.flush = async (session) => {
      // The evidence-shaped gates intercept ONLY flushes that already carry the raced
      // prompt in their snapshot, so initialization flushes of either part pass through.
      if (session?.id === oldSid && !oldGateReleased && evidenceIn(session, requestId)) {
        oldFlushInFlight = true
        await releaseOldFlush.promise
        return origFlush(session)
      }
      if (replacementSid !== undefined && session?.id === replacementSid && evidenceIn(session, requestId)) {
        if (failActive) return false
        if (failFlush) return origFlush(session)
        newFlushInFlight = true
        await releaseNewFlush.promise
      }
      return origFlush(session)
    }

    let sendSettled = false
    let sendPromise
    try {
      // Start a real clean part switch; `moveOn` parks inside its createSession call.
      const switchPromise = host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
        .then(result => ({ result }), error => ({ error }))
      await createEntered.promise

      // The Web DM send now races the in-flight switch: its prompt lands in the old
      // part's inbox (the turn start is latched behind the switch maintenance) and
      // its confirm-flush is gated so the part switch commits mid-flush.
      sendPromise = host1.postBot('send', {
        sessionId: chief.id,
        requestId,
        text: bodyText,
      }).finally(() => { sendSettled = true })

      await settle(
        () => evidenceIn(host1.root.sessions.get(oldSid), requestId),
        5000,
        'raced prompt never reached the old part inbox',
      )

      // Let the switch commit: the old part is retired (pastOwners records it) while
      // the confirm-flush is still awaiting the slow disk.
      releaseCreate.resolve()
      await settle(
        () => host1.rt.pastOwners.has(oldSid) && oldFlushInFlight,
        5000,
        () => `part switch did not commit while the old-part confirm-flush was in flight (past=${host1.rt.pastOwners.has(oldSid)} flush=${oldFlushInFlight})`,
      )

      // The confirm-flush now resolves with the part already retired and the message
      // still stranded unconsumed in the old part's inbox (the forward's own flush is
      // still blocked, so the splice-out that hands it on cannot have happened).
      oldGateReleased = true
      releaseOldFlush.resolve()
      if (failFlush) {
        // The replacement flush keeps failing: the confirmation must fail closed,
        // which settles fast with bot/unavailable — the response itself is asserted
        // by the caller; here we only make sure the forward actually ran so the
        // failure is exercised end to end.
        await settle(() => host1.root.sessions.get(replacementSid) !== undefined, 5000, 'forward never attached the replacement part')
      } else {
        await settle(() => newFlushInFlight, 5000, 'forward onto the replacement part never reached its flush')
        await delay(150)
        assert.equal(
          sendSettled,
          false,
          'Web DM send must NOT ack HTTP 200 while the replacement part has not durably flushed the forwarded message',
        )
      }

      // Only now may the replacement part's flush complete; the confirmation has to
      // ack through it, never through the retired part's stranded inbox evidence.
      releaseNewFlush.resolve()
      const res = await sendPromise
      const settledSwitch = await switchPromise
      assert.equal(settledSwitch.error, undefined, `part switch failed: ${settledSwitch.error ?? ''}`)
      return {
        res,
        replacementSid,
        requestId,
        oldSid,
        unfail: () => { failActive = false },
      }
    } finally {
      releaseCreate.resolve()
      releaseOldFlush.resolve()
      releaseNewFlush.resolve()
      failActive = false
      host1.rt.createSession = origCreateSession
      host1.root.sessions.flush = origFlush
      if (sendPromise !== undefined) await sendPromise.catch(() => {})
    }
  }

  // Case 1: replacement flush is delayed, then succeeds — HTTP 200 only after that flush,
  // and the message survives an immediate crash-restart on the replacement part.
  const okBody = `POST-FLUSH-SWITCH-OK-${randomUUID()}`
  const okRun = await runPostFlushSwitchRace({ bodyText: okBody, failFlush: false })
  assert.equal(okRun.res.status, 200)
  assert.deepEqual(okRun.res.body, { ok: true, value: true })
  assert.ok(okRun.replacementSid && okRun.replacementSid !== okRun.oldSid)

  const oldEvidence = await host1.rt.readSessionEvidence(okRun.oldSid, undefined, { preferPersisted: true })
  if (oldEvidence.status === 'ok') {
    assert.equal(
      oldEvidence.events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === okBody).length,
      0,
      'raced prompt must never log user/message on the retired part',
    )
  }

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const persisted = await host2.rt.readSessionEvidence(okRun.replacementSid, undefined, { preferPersisted: true })
  assert.equal(persisted.status, 'ok')
  assert.equal(persisted.persisted, true)
  assert.ok(
    persisted.events.some(
      ev => (ev?.type === 'user/message' && textOf(ev.data) === okBody)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === okBody)),
    ),
    'confirmed replacement-part message must be durable on disk after crash-restart',
  )

  {
    const { agent } = await host1.root.sessionController.resolveAgent(host1.rt.chatOf(chief.id))
    await settle(() => agent.status === 'idle', 5000, 'replacement turn did not settle before case 2')
  }

  // Case 2: the replacement part's flush keeps failing — the send MUST fail closed
  // with bot/unavailable (never HTTP 200), and once flush recovers the retry confirms
  // without duplicating the prompt.
  const failBody = `POST-FLUSH-SWITCH-FAIL-${randomUUID()}`
  const failRun = await runPostFlushSwitchRace({ bodyText: failBody, failFlush: true })
  assert.equal(failRun.res.status, 200)
  assert.equal(failRun.res.body.ok, false, 'failed replacement flush after a mid-flush part-switch commit must fail closed')
  assert.equal(failRun.res.body.error.code, 'bot/unavailable')
  assert.equal(failRun.res.body.error.details.requestId, failRun.requestId)

  failRun.unfail()
  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: failRun.requestId,
    text: failBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  await settle(() => {
    const fresh = host1.root.sessions.get(failRun.replacementSid)
    if (typeof fresh?.snapshotEvents !== 'function') return false
    return fresh.snapshotEvents().filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failBody).length === 1
  }, 5000, 'retry after replacement flush recovery must deliver the forwarded message exactly once')
})

test('Issue #3078: findAdmittedForSend cold retry never marks a retired part with only unconsumed inbox evidence as durable', async (t) => {
  // Reproduces GPT-6.2 Sol's Path B: after a crash restart, the only persisted copy of
  // the message is a pending inbox entry on a RETIRED part (never forwarded, never
  // started as user/message there). Retrying with the same requestId must NOT report
  // durable: true — while a real user/message recorded on a retired part's transcript
  // stays durable evidence by design.
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId

  // A settled ordinary turn: its append-only user/message belongs to this part's
  // transcript forever, switch or not.
  const startedRequestId = `started-req-${randomUUID()}`
  const startedBody = `STARTED-TURN-${randomUUID()}`
  const started = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: startedRequestId,
    text: startedBody,
  })
  assert.deepEqual(started.body, { ok: true, value: true })
  {
    const { agent } = await host1.root.sessionController.resolveAgent(oldSid)
    await settle(() => agent.status === 'idle', 5000, 'started turn did not settle')
  }

  // A real clean part switch retires the part with nothing pending in its inbox.
  const moved = await host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
  const replacementSid = moved.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  assert.ok(host1.rt.pastOwners.has(oldSid), 'switched-away part must be recorded in pastOwners')

  // Simulate the stranded-inbox state a failed handoff leaves behind (GPT-6.2 Sol's
  // Path B premise): a message whose only durable copy is a pending inbox entry on
  // the retired part, unknown to the replacement part.
  const strandedRequestId = `stranded-req-${randomUUID()}`
  const strandedBody = `STRANDED-INBOX-${randomUUID()}`
  const { agent: oldAgent } = await host1.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: strandedBody }],
    source: { kind: 'user', rpcId: strandedRequestId },
  }))
  assert.equal(await host1.root.sessions.flush(oldAgent.session), true, 'stranded inbox entry must reach the retired part disk log')

  // Fixture truth: the replacement part has no trace of the stranded message, and
  // the retired part carries it only as a pending inbox entry (never user/message).
  const replEvidence = await host1.rt.readSessionEvidence(replacementSid, undefined, { preferPersisted: true })
  assert.equal(replEvidence.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), false, 'fixture broken: replacement part unexpectedly carries the stranded message')
  const oldCheck = await host1.rt.readSessionEvidence(oldSid)
  assert.equal(oldCheck.status, 'ok')
  assert.equal(oldCheck.events.some(ev => ev?.type === 'user/message' && (ev.data?.source?.rpcId === strandedRequestId || ev.data?.message?.source?.rpcId === strandedRequestId)), false,
    'fixture broken: stranded message must never be a user/message on the retired part')
  assert.equal(oldCheck.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), true, 'fixture broken: retired part must carry the stranded inbox entry')

  // Immediate crash right after the fixture is durable, then a cold host restart.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  assert.equal(state2.body.ok, true)
  const coldReplacement = state2.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.equal(coldReplacement, replacementSid)

  const coldOldEvidence = await host2.rt.readSessionEvidence(oldSid, undefined, { preferPersisted: true })
  assert.equal(coldOldEvidence.status, 'ok')
  assert.equal(coldOldEvidence.persisted, true)
  assert.equal(coldOldEvidence.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), true, 'stranded inbox entry must survive the crash on the retired part disk log')

  // Path B core regression: cold retry evidence scan must classify the stranded
  // inbox entry as admitted (so no duplicate prompt is ever sent) but NOT durable.
  const strandedHit = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: strandedRequestId,
    callerSupplied: true,
  })
  assert.equal(strandedHit.admitted, true, 'stranded retired-part inbox evidence must still dedupe the retry')
  assert.equal(strandedHit.sessionId, oldSid)
  assert.equal(
    strandedHit.durable,
    false,
    'an unconsumed inbox entry stranded on a retired part must NEVER be reported durable',
  )

  // Contrast: the started turn's user/message on the same retired part IS durable
  // history — the supersession guard must not regress it.
  const startedHit = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: startedRequestId,
    callerSupplied: true,
  })
  assert.equal(startedHit.admitted, true)
  assert.equal(startedHit.sessionId, oldSid)
  assert.equal(startedHit.durable, true, 'a user/message transcript entry on a retired part stays durable evidence')

  // Logical-cache parity: a repeat lookup on this cold host takes the noted
  // admission path and must agree (never flip durable back to true).
  const strandedHitAgain = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: strandedRequestId,
    callerSupplied: true,
  })
  assert.equal(strandedHitAgain.admitted, true)
  assert.equal(strandedHitAgain.durable, false, 'cached retired-part inbox evidence must never turn durable either')

  // End-to-end on the cold host: retrying the stranded send must fail closed with
  // bot/unavailable instead of acking HTTP 200 on evidence nobody will ever consume.
  const retry = await host2.postBot('send', {
    sessionId: chief.id,
    requestId: strandedRequestId,
    text: strandedBody,
  })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.ok, false, 'cold retry of a stranded retired-part send must fail closed')
  assert.equal(retry.body.error.code, 'bot/unavailable')
  assert.equal(retry.body.error.details.requestId, strandedRequestId)
})

test('Issue #3078: same-host retry with same requestId never acks ok:true from an inbox-only durable cache after part switch retires oldSid', async (t) => {
  // Reproduces Codex R1 P1: confirmSessionFlushed() caches inbox-only evidence as
  // durable while oldSid is still active, then a part switch retires oldSid without
  // delivering the message to replacementSid. A same-host retry with the same requestId
  // must re-check supersession on the cached inbox-only entry and fail closed until
  // replacementSid actually receives & flushes it.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `cached-inbox-retire-${randomUUID()}`
  const body = `CACHED-INBOX-RETIRE-${randomUUID()}`

  // Append an inbox-only message on active oldSid and prove flush BEFORE switch.
  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(
    await host.rt.confirmSessionFlushed(oldSid, reqId),
    true,
    'inbox-only flush while oldSid is still active caches durable proof on oldSid',
  )
  // Sanity: while oldSid is still active, cache reports durable: true.
  const preSwitch = await host.rt.findAdmittedForSend({ ref: chief.id, sessionId: oldSid, requestId: reqId, callerSupplied: true })
  assert.equal(preSwitch.admitted, true)
  assert.equal(preSwitch.durable, true)

  // Now switch parts while simulating a failed forward() onto the replacement part:
  // once oldSid is committed to pastOwners, reject resolveAgent for the successor so
  // forward() throws and replacementSid never receives reqId.
  const origResolveAgent = host.rt.resolveAgent
  let forwardFailed = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      forwardFailed = true
      throw new Error('simulated forward failure')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  try {
    await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
  } catch {}
  assert.equal(forwardFailed, true, 'fixture check: forward onto replacementSid must have been intercepted')
  assert.equal(host.rt.pastOwners.has(oldSid), true, 'fixture check: oldSid must be retired in pastOwners')
  const stateAfter = await host.postBot('state', {})
  const replacementSid = stateAfter.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  const replEvents = host.root.sessions.get(replacementSid)?.snapshotEvents?.() ?? []
  assert.equal(
    replEvents.some(ev => JSON.stringify(ev).includes(reqId)),
    false,
    'fixture check: replacementSid must not have reqId after simulated forward failure',
  )

  // Same-host retry MUST NOT treat the cached inbox-only oldSid proof as durable!
  // Keep forward() failing while testing the retry so parts.js's background retry
  // timer cannot deliver to replacementSid before the retry fails closed.
  const postSwitch = await host.rt.findAdmittedForSend({ ref: chief.id, sessionId: replacementSid, requestId: reqId, callerSupplied: true })
  assert.equal(postSwitch.admitted, true)
  assert.equal(postSwitch.durable, false, 'cached inbox-only proof on a now-retired part must be downgraded to durable:false')

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.resolveAgent = origResolveAgent
  }
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'retry with same requestId must fail closed when replacementSid lacks the message')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  // Once replacementSid actually receives & flushes reqId, retry succeeds cleanly.
  const { agent: newAgent } = await host.root.sessionController.resolveAgent(replacementSid)
  newAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(replacementSid, reqId), true)
  const retryOk = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  assert.deepEqual(retryOk.body, { ok: true, value: true })
})

test('Issue #3078: same-host retry fails closed when part switch commits during the await gap after cached inbox-only lookup', async (t) => {
  // Reproduces Codex R2 P1: findAdmittedForSend() reads an active inbox-only durable
  // proof ({ durable: true, userMessage: false }), then a real part switch commits
  // with failed forward() BEFORE confirmSendDurable() runs. confirmSendDurable() must
  // re-check supersession on inbox-only durability flags instead of short-circuiting.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `await-gap-retire-${randomUUID()}`
  const body = `AWAIT-GAP-RETIRE-${randomUUID()}`

  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(oldSid, reqId), true)

  const origResolveAgent = host.rt.resolveAgent
  const origFindAdmitted = host.rt.findAdmittedForSend
  let forwardFailed = false
  let switchedDuringAwait = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      forwardFailed = true
      throw new Error('simulated forward failure during await gap')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  host.rt.findAdmittedForSend = async (args) => {
    // Cache lookup runs while oldSid is still active and returns durable: true (inbox-only).
    const res = await origFindAdmitted(args)
    if (!switchedDuringAwait && args?.requestId === reqId) {
      switchedDuringAwait = true
      assert.equal(res.admitted, true)
      assert.equal(res.durable, true, 'fixture check: lookup must observe active inbox-only durable:true before switch')
      assert.equal(res.userMessage, false, 'fixture check: inbox-only proof must carry userMessage:false')
      try {
        await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
      } catch {}
    }
    return res
  }

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.findAdmittedForSend = origFindAdmitted
    host.rt.resolveAgent = origResolveAgent
  }

  assert.equal(switchedDuringAwait, true)
  assert.equal(forwardFailed, true)
  assert.equal(host.rt.pastOwners.has(oldSid), true)
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'HTTP retry must fail closed when part switch retired oldSid across the await gap')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  const stateAfter = await host.postBot('state', {})
  const replacementSid = stateAfter.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  const { agent: newAgent } = await host.root.sessionController.resolveAgent(replacementSid)
  newAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(replacementSid, reqId), true)
  const retryOk = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  assert.deepEqual(retryOk.body, { ok: true, value: true })
})

test('Issue #3078: HTTP and IM durability guards reject inbox-only proof if part switch commits across the confirmSessionFlushed await boundary', async (t) => {
  // Reproduces Codex R3 P1s:
  // 1) HTTP handler must synchronously re-check supersession right before returning ok(true)
  //    even if a real part switch committed on the microtask hop after confirmSessionFlushed.
  // 2) IM durability check (`isDurableProofStillValid`) rejects retired inbox-only proofs
  //    while accepting append-only user/message proofs.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `post-confirm-retire-${randomUUID()}`
  const body = `POST-CONFIRM-RETIRE-${randomUUID()}`

  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, false), true)

  const origResolveAgent = host.rt.resolveAgent
  const origConfirmFlushed = host.rt.confirmSessionFlushed
  let switchedAfterFlush = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      throw new Error('simulated forward failure after flush')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  host.rt.confirmSessionFlushed = async (sid, rId) => {
    const ok = await origConfirmFlushed(sid, rId)
    if (!switchedAfterFlush && ok === true && sid === oldSid && rId === reqId) {
      switchedAfterFlush = true
      try {
        await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
      } catch {}
    }
    return ok
  }

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.confirmSessionFlushed = origConfirmFlushed
    host.rt.resolveAgent = origResolveAgent
  }

  assert.equal(switchedAfterFlush, true)
  assert.equal(host.rt.pastOwners.has(oldSid), true)
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'HTTP retry must fail closed when switch commits after confirmSessionFlushed')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  // Synchronous IM proof validator agrees: retired inbox-only proof is false, userMessage proof is true.
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, false), false)
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, true), true)
})
