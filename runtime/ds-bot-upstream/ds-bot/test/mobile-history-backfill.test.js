import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import * as zlib from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { ROOM_EMPTY_SCAN_PAGES, isUnreadableHistoryPartError } from '../src/host/mobile.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const userEvent = (seq, text, time = seq) => ({
  seq,
  time,
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

const zstdFrame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
})

function startUnit(config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-backfill-'))
  const ctx = fakeContext({ services: { attachments: fakeAttachments(config.attachmentDirectory) } })
  const history = {}
  const pageErrors = new Map()
  const workspaces = new Map()
  let sessions = 0
  const warnings = []

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({
        agent: { session: { id: sessionId, seq: (history[sessionId]?.at(-1)?.seq ?? 0) + 1 }, followup: () => {} },
      }),
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async ({ address, beforeSeq, throughSeq, maxMessages }, signal) => {
        const failure = pageErrors.get(address.sessionId)
        if (failure !== undefined) {
          throw typeof failure === 'function' ? failure({ address, beforeSeq, throughSeq, maxMessages }, signal) : failure
        }
        const all = (history[address.sessionId] ?? []).filter(event => (
          (throughSeq === undefined || event.seq <= throughSeq)
          && (beforeSeq === undefined || event.seq < beforeSeq)
        ))
        const events = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { get: () => undefined, flush: async () => true },
  })

  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }

  const rt = createRuntime(ctx, { home, ...config })
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args)
    return origWarn?.(...args)
  }

  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { ctx, rt, call, history, pageErrors, warnings, stop }
}

async function createTeam(call) {
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const room = (await call('create-room', { name: 'Launch', members: [chief, writer.id] })).value
  await call('update-room', { id: room.id, mode: 'everyone' })
  return { chief, writer, room }
}

// Boots a real DSH 0.2.2-rc.5 SessionController + JSONL persistence + SQLite SessionQuery
// stack and attaches it to DS Bot runtime so tests verify the live DSH error contract.
async function startRealDsh(t) {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-backfill-'))
  let root
  let unit
  t.after(async () => {
    if (unit) await unit.stop().catch(() => {})
    if (root) await root.fiber.dispose().catch(() => {})
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })
  const sessionsRoot = join(base, 'sessions')
  const projectDir = join(base, 'proj')
  mkdirSync(projectDir, { recursive: true })

  root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(base, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: sessionsRoot })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)
  await mountAgentLoopTestHarness(root)
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'p', model: 'm' }),
    saveSelection: async () => {},
  })
  root.provide('connection', { fetch: { register: () => () => {} }, listen: () => () => {} })
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: {
      maxImageBytes: 1_000_000,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 1_000_000,
      maxImagePixels: 1_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
    },
    admitPromptContent: async content => content,
  })
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController, { nativeOpen: false })

  unit = startUnit()
  const origResolveAgent = unit.ctx.sessionController.resolveAgent
  unit.ctx.sessionController.page = (req, signal) => root.sessionController.page(req, signal)
  unit.ctx.sessionController.resolveAgent = async (sessionId) => {
    if (String(sessionId).startsWith('s-real-')) {
      throw new RemoteError('session/not-found', 'cold archived part', { sessionId })
    }
    return origResolveAgent(sessionId)
  }

  const makeHeaderLine = (id, version = 4) => `${JSON.stringify({
    type: 'session',
    version,
    id,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
  })}\n`

  async function persistSession(id, events = []) {
    const header = { version: 4, id, createdAt: 1000, cwd: projectDir, isSeeded: false, delegationDepth: 0 }
    const handle = await root.sessionPersistence.create(header, [])
    if (events.length > 0) await handle.append(events)
    await handle.flush()
    await handle.close()
    const st = await root.sessionPersistence.stat(id)
    return st.location.path
  }

  return { ...unit, root, base, sessionsRoot, projectDir, persistSession, makeHeaderLine }
}

test('isUnreadableHistoryPartError accepts only permanent DSH missing/corrupt errors and rejects aborts, timeouts, OS errno, and unknown failures', () => {
  // Permanent DSH 0.2.2-rc.5 unreadable-log contract errors -> true.
  const permanent = [
    new RemoteError('session/not-found', 'session "s1" not found', { sessionId: 's1' }),
    new SessionQueryError('session "s1" not found', 'SESSION_QUERY_SESSION_NOT_FOUND'),
    new SessionPersistenceNotFoundError('s1'),
    new SessionQueryError(
      'stored session "s1" is corrupt: bad frame',
      'SESSION_QUERY_CORRUPT_SESSION',
      { cause: new SessionPersistenceCorruptionError('bad frame', { cause: Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 }) }) },
    ),
    new SessionPersistenceCorruptionError('stored log is corrupt'),
    Object.assign(new Error('invalid v4 record'), { name: 'SessionFormatError' }),
    new SessionFormatUnsupportedError('session "s1" uses log format v99'),
    new SessionQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('session "s1" uses log format v99'),
    }),
    new SessionQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('corrupt session log "/tmp/s1": requested id "s1" does not match header id "s2"'),
    }),
    new SessionQueryError('failed to observe session "s1": version mismatch', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('session generation filename identifies v4, but its header identifies v99'),
    }),
    new SessionQueryError('failed to observe session "s1": retired', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('session header uses retired policy baseline fields'),
    }),
    new SessionQueryError('invalid session surface', 'SESSION_QUERY_INVALID_SURFACE'),
    new SessionQueryError('source conflict', 'SESSION_QUERY_SOURCE_CONFLICT'),
    Object.assign(new Error('unreadable log'), { code: 'session/log_unreadable' }),
  ]
  for (const error of permanent) {
    assert.equal(isUnreadableHistoryPartError(error), true, `expected permanent unreadable: ${error.name} / ${error.code} / ${error.message}`)
  }

  // Anti-contract: aborts, timeouts, OS I/O errors, transient/unknown failures -> false.
  const transient = [
    new DOMException('aborted', 'AbortError'),
    new DOMException('timed out', 'TimeoutError'),
    new RemoteError('gateway/cancelled', 'session observation was aborted', {}, {
      cause: new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    }),
    new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' }),
    Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }),
    Object.assign(new Error('EIO: input/output error'), { code: 'EIO', errno: -5, syscall: 'read' }),
    new SessionQueryError(
      'failed to observe session "s1": EACCES: permission denied, open "/tmp/corrupt session log/s1"',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EACCES: permission denied, open "/tmp/corrupt session log/s1"'), { code: 'EACCES', errno: -13, syscall: 'open' }) },
    ),
    new SessionQueryError(
      'failed to observe session "s1": EMFILE: too many open files',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }) },
    ),
    new SessionQueryError(
      'failed to observe session "s1": temporary storage stall',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error('temporary storage stall') },
    ),
    new RemoteError('gateway/internal', 'internal host error', {}),
    new RemoteError('gateway/bad-request', 'session history cut 10 exceeds 5', {}),
    new Error('temporary read error'),
    new TypeError('cannot read property of undefined'),
  ]
  for (const error of transient) {
    assert.equal(isUnreadableHistoryPartError(error), false, `must NOT swallow transient error: ${error.name} / ${error.code} / ${error.message}`)
  }

  // When the shared deadline signal has already aborted, even a permanent error must not be swallowed.
  const aborted = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
  assert.equal(isUnreadableHistoryPartError(new RemoteError('session/not-found', 'session "s1" not found', { sessionId: 's1' }), aborted), false)
  assert.equal(isUnreadableHistoryPartError(new SessionQueryError('stored session "s1" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'), aborted), false)
})

test('real DSH 0.2.2-rc.5 contract: room-chat skips on-disk missing and corrupt parts to backfill earlier intact history, while propagating real EACCES', async (t) => {
  const { call, rt, persistSession, makeHeaderLine } = await startRealDsh(t)
  const { room } = await createTeam(call)

  // Part 0: intact persisted v4 session log with visible user messages.
  const intactPart = 's-real-intact-0'
  await persistSession(intactPart, [
    {
      seq: 0,
      time: 1010,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'm0',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Surviving message in part 0' }],
      },
    },
  ])

  // Part 1: completely missing from persistence (never created -> RemoteError session/not-found).
  const missingPart = 's-real-missing-1'

  // Part 2: corrupt zstd magic/header -> SessionQueryError SESSION_QUERY_CORRUPT_SESSION.
  const garbagePart = 's-real-garbage-2'
  writeFileSync(await persistSession(garbagePart), Buffer.from('not-a-zstd-session-log'))

  // Part 3: corrupt JSON event line inside zstd frame -> SessionQueryError SESSION_QUERY_CORRUPT_SESSION.
  const badEventPart = 's-real-bad-event-3'
  writeFileSync(
    await persistSession(badEventPart),
    Buffer.concat([zstdFrame(makeHeaderLine(badEventPart)), zstdFrame('{broken json event\n')]),
  )

  // Part 4: header id mismatch -> SessionQueryError SESSION_QUERY_PERSISTENCE_FAILED (non-errno corrupt cause).
  const mismatchPart = 's-real-mismatch-4'
  writeFileSync(await persistSession(mismatchPart), zstdFrame(makeHeaderLine('s-different-id')))

  // Part 5: 0-byte file -> RemoteError session/not-found.
  const emptyFilePart = 's-real-empty-5'
  writeFileSync(await persistSession(emptyFilePart), Buffer.alloc(0))

  // Part 6 (head): intact empty persisted log (0 events).
  const headPart = 's-real-head-6'
  await persistSession(headPart)

  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: intactPart, endedAt: 10 },
    { sessionId: missingPart, endedAt: 20 },
    { sessionId: garbagePart, endedAt: 30 },
    { sessionId: badEventPart, endedAt: 40 },
    { sessionId: mismatchPart, endedAt: 50 },
    { sessionId: emptyFilePart, endedAt: 60 },
  ]
  saved.sessionId = headPart
  await rt.save()
  await rt.load()

  // Latest-page request (`cursor === undefined`) behind an empty head propagates the error on corrupt part 5
  // so desktop `mergeLatestPage` cannot overwrite or invert a recently rolled-over part already on screen.
  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id }),
    error => error?.code === 'session/not-found',
  )

  // Explicit backward pagination (`cursor !== undefined`) skips all 5 on-disk corrupt/missing parts to reach intact part 0.
  const res = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 5 } })
  assert.deepEqual(res.items.map(item => [item.sessionId, item.text]), [
    [intactPart, 'Surviving message in part 0'],
  ])
  assert.equal(res.cursor, null)

  // Anti-contract with real OS EACCES on POSIX non-root: must propagate even on explicit backward pagination.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const eaccesPart = 's-real-eacces-part'
    const eaccesPath = await persistSession(eaccesPart)
    chmodSync(eaccesPath, 0o000)
    t.after(() => { try { chmodSync(eaccesPath, 0o600) } catch {} })

    saved.parts = [
      { sessionId: intactPart, endedAt: 10 },
      { sessionId: eaccesPart, endedAt: 20 },
    ]
    saved.sessionId = headPart
    await rt.save()
    await rt.load()

    await assert.rejects(
      rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1 } }),
      (error) => error?.code === 'SESSION_QUERY_PERSISTENCE_FAILED' && error?.cause?.code === 'EACCES',
      'real OS EACCES must propagate instead of silently skipping the part',
    )
  }
})

test('room-chat skips corrupt/missing middle, head, mid-cursor, and earliest parts within the bounded scan budget', async (t) => {
  const { call, history, pageErrors, rt, warnings, stop } = startUnit()
  t.after(stop)
  const { room } = await createTeam(call)

  // 1. Mid-part cursor on a part that became corrupt advances cleanly to the earlier intact part
  //    WITHOUT carrying `beforeSeq: 50` across part boundaries (older part has seq 60 >= 50).
  history['s-p0'] = [userEvent(60, 'Earliest intact message', 10)]
  pageErrors.set('s-p1-corrupt', new SessionQueryError('stored session "s-p1-corrupt" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  history['s-p2-head'] = [userEvent(1, 'Head message', 30)]

  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: 's-p0', endedAt: 15 },
    { sessionId: 's-p1-corrupt', endedAt: 25 },
  ]
  saved.sessionId = 's-p2-head'
  await rt.save()
  await rt.load()

  const midCursor = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1, beforeSeq: 50 } })
  assert.deepEqual(midCursor.items.map(item => [item.sessionId, item.text]), [['s-p0', 'Earliest intact message']])
  assert.equal(midCursor.cursor, null)
  assert.ok(warnings.length > 0)

  // 2. Corrupt earliest part (part 0) terminates cleanly with empty items and null cursor.
  pageErrors.set('s-p0', new RemoteError('session/not-found', 'session "s-p0" not found', { sessionId: 's-p0' }))
  const earliestMissing = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 0 } })
  assert.deepEqual(earliestMissing.items, [])
  assert.equal(earliestMissing.cursor, null)

  // 3. More than ROOM_EMPTY_SCAN_PAGES consecutive corrupt older parts on explicit backward pagination
  //    stops at scan budget with resumable cursor.
  pageErrors.delete('s-p0')
  const manyParts = [{ sessionId: 's-p0', endedAt: 1 }]
  for (let i = 1; i <= ROOM_EMPTY_SCAN_PAGES + 1; i += 1) {
    const sid = `s-corrupt-${i}`
    manyParts.push({ sessionId: sid, endedAt: i + 1 })
    pageErrors.set(sid, new SessionPersistenceCorruptionError(`session "${sid}" is corrupt`))
  }
  saved.parts = manyParts
  saved.sessionId = 's-empty-head'
  history['s-empty-head'] = []
  await rt.save()
  await rt.load()

  const first = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: manyParts.length - 1 } })
  assert.deepEqual(first.items, [])
  assert.deepEqual(first.cursor, { part: manyParts.length - 1 - ROOM_EMPTY_SCAN_PAGES })

  const resumed = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: first.cursor })
  assert.deepEqual(resumed.items.map(item => [item.sessionId, item.text]), [['s-p0', 'Earliest intact message']])
  assert.equal(resumed.cursor, null)
})

test('room-chat anti-contract: transient, abort, timeout, OS errno, and unknown errors always propagate instead of skipping parts', async (t) => {
  const { call, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { room } = await createTeam(call)

  history['s-intact'] = [userEvent(1, 'Must not be reached by swallowing transient failures', 10)]
  history['s-head-empty'] = []
  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: 's-intact', endedAt: 15 },
    { sessionId: 's-transient', endedAt: 25 },
  ]
  saved.sessionId = 's-head-empty'
  await rt.save()
  await rt.load()

  const fatalErrors = [
    ['AbortError', () => new DOMException('aborted', 'AbortError')],
    ['TimeoutError', () => new DOMException('timed out', 'TimeoutError')],
    ['gateway/cancelled', () => new RemoteError('gateway/cancelled', 'session observation was aborted', {}, {
      cause: new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    })],
    ['EACCES', () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' })],
    ['EMFILE', () => Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' })],
    ['SESSION_QUERY_PERSISTENCE_FAILED(EACCES)', () => new SessionQueryError(
      'failed to observe session "s-transient": EACCES',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' }) },
    )],
    ['SESSION_QUERY_PERSISTENCE_FAILED(unknown)', () => new SessionQueryError(
      'failed to observe session "s-transient": temporary I/O glitch',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error('temporary I/O glitch') },
    )],
    ['gateway/internal', () => new RemoteError('gateway/internal', 'unexpected backend failure', {})],
    ['unknown Error', () => new Error('unexpected read failure')],
  ]

  for (const [label, makeError] of fatalErrors) {
    pageErrors.set('s-transient', makeError)
    await assert.rejects(
      rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1 } }),
      error => error instanceof Error,
      `room-chat must rethrow ${label}`,
    )
    const viaApi = await call('room-chat', { roomId: room.id, cursor: { part: 1 } })
    assert.equal(viaApi.ok, false, `/api/bot room-chat must return ok:false on ${label}`)
  }
})

test('room-chat propagates errors when the active head part is unreadable on latest-page/incremental requests (preventing transcript merge corruption), while explicit cursor pagination skips unreadable parts', async (t) => {
  const { call, ctx, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { room } = await createTeam(call)

  history['s-old'] = [userEvent(1, 'Old intact message', 10)]
  history['s-head'] = [userEvent(1, 'Initial head message', 20)]
  const saved = rt.state.rooms[room.id]
  saved.parts = [{ sessionId: 's-old', endedAt: 15 }]
  saved.sessionId = 's-head'
  await rt.save()
  await rt.load()

  let headSeq = 2
  ctx.sessionController.resolveAgent = async sessionId => ({
    agent: { session: { id: sessionId, seq: sessionId === 's-head' ? headSeq : 2 } },
  })

  const initial = await rt.mobileEndpoint('room-chat', { roomId: room.id })
  assert.equal(initial.tip.seq, 1)

  // Advance headSeq so incremental delta path triggers (`currentSeq > after.seq`).
  headSeq = 3

  // Transient error on delta read must propagate.
  pageErrors.set('s-head', Object.assign(new Error('EMFILE'), { code: 'EMFILE', errno: -24, syscall: 'open' }))
  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id, after: initial.tip }),
    { code: 'EMFILE' },
  )

  // Corrupt active head part on incremental refresh or latest-page refresh MUST propagate
  // (never silently return an older part as the latest page, which would invert or wipe
  // already-rendered head items in desktop chat-transcript merge).
  pageErrors.set('s-head', new SessionQueryError('stored session "s-head" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id, after: initial.tip }),
    { code: 'SESSION_QUERY_CORRUPT_SESSION' },
  )
  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id }),
    { code: 'SESSION_QUERY_CORRUPT_SESSION' },
  )

  // Explicit backward pagination (`cursor !== undefined`) CAN safely skip the unreadable part and prepend older intact history.
  const earlier = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1, beforeSeq: 1 } })
  assert.deepEqual(earlier.items.map(item => [item.sessionId, item.text]), [['s-old', 'Old intact message']])
  assert.equal(earlier.cursor, null)
})

test('isUnreadableHistoryPartError respects deep transient/IO/SQLite causes, Zstd numeric errno, duplicate/flat targeting, and cross-session v3 migration failures', async (t) => {
  // 1. Deep transient / OS / SQLite causes MUST override outer CORRUPT_SESSION / PERSISTENCE_FAILED labels.
  const nestedTransient = [
    ['CORRUPT_SESSION -> Error -> EIO', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: new Error('wrapper', { cause: Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }) }),
    })],
    ['CORRUPT_SESSION -> Error -> SQLITE_BUSY', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: new Error('wrapper', { cause: Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }) }),
    })],
    ['CORRUPT_SESSION -> Error -> SQLITE_IOERR', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: new Error('wrapper', { cause: Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }) }),
    })],
    ['CORRUPT_SESSION -> Node native ERR_SQLITE_ERROR / errcode 8', new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
      cause: Object.assign(new Error('attempt to write a readonly database'), { code: 'ERR_SQLITE_ERROR', errcode: 8 }),
    })],
    ['PERSISTENCE_FAILED -> corrupt session log -> EIO', new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('corrupt session log: truncated', {
        cause: Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }),
      }),
    })],
  ]
  for (const [label, err] of nestedTransient) {
    assert.equal(isUnreadableHistoryPartError(err, undefined, 's-1'), false, `${label} must NOT be skipped`)
  }

  // 10-level deep TimeoutError (beyond any fixed depth-8 cap) + cyclic cause graph must return false without hanging.
  let deep = new DOMException('timed out', 'TimeoutError')
  for (let i = 0; i < 10; i += 1) deep = new Error(`wrap-${i}`, { cause: deep })
  assert.equal(
    isUnreadableHistoryPartError(new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', { cause: deep }), undefined, 's-1'),
    false,
    '10-level nested TimeoutError must propagate',
  )
  const cyclic = new Error('cycle')
  cyclic.cause = cyclic
  assert.equal(
    isUnreadableHistoryPartError(new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', { cause: cyclic }), undefined, 's-1'),
    true,
    'cyclic cause without transient error must terminate cleanly',
  )

  // 2. Zstd decode error has numeric `errno` (e.g. 10) + `ZSTD_error_*` code — MUST still be treated as permanent corruption.
  const zstdErr = Object.assign(new Error('Unknown frame descriptor'), { code: 'ZSTD_error_prefix_unknown', errno: 10 })
  assert.equal(
    isUnreadableHistoryPartError(
      new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
        cause: new SessionPersistenceCorruptionError('session "s-1": stored log is corrupt', { cause: zstdErr }),
      }),
      undefined,
      's-1',
    ),
    true,
    'Zstd numeric errno must not be mistaken for an OS filesystem failure',
  )

  // 3. Duplicate session ID (including quoted IDs like `s"x`): target-specific skips, foreign propagates.
  //    Legacy flat-file layout & encoding mismatch are whole-root errors and ALWAYS propagate.
  const dupOwn = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('duplicate JSONL session id "s-dup" appears in multiple project directories'),
  })
  assert.equal(isUnreadableHistoryPartError(dupOwn, undefined, 's-dup'), true)
  assert.equal(isUnreadableHistoryPartError(dupOwn, undefined, 's-other'), false)

  const dupQuoted = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('duplicate JSONL session id "s"x" appears in multiple project directories'),
  })
  assert.equal(isUnreadableHistoryPartError(dupQuoted, undefined, 's"x'), true)
  assert.equal(isUnreadableHistoryPartError(dupQuoted, undefined, 's"y'), false)

  const dupNewline = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('duplicate JSONL session id "s\nx" appears in multiple project directories'),
  })
  assert.equal(isUnreadableHistoryPartError(dupNewline, undefined, 's\nx'), true)
  assert.equal(isUnreadableHistoryPartError(dupNewline, undefined, 's\ny'), false)

  // Newline in data directory path must still protect an intact v3 from a bad sibling v4 header
  // (both retired-policy AND `corrupt session log "<path>"` path comparison).
  const newlinePathSiblingErr = new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
    cause: new SessionPersistenceCorruptionError(
      'session "s-v3": stored log is corrupt: Error: session header uses retired policy baseline fields (raw log: /tmp/dir\nwith-nl/s-v3/session.v3.jsonl.zstd)',
      { cause: new Error('session header uses retired policy baseline fields') },
    ),
  })
  assert.equal(isUnreadableHistoryPartError(newlinePathSiblingErr, undefined, 's-v3'), false)

  const newlinePathMismatchErr = new SessionQueryError('corrupt', 'SESSION_QUERY_CORRUPT_SESSION', {
    cause: new SessionPersistenceCorruptionError(
      'session "s-v3": stored log is corrupt: Error: corrupt session log "/tmp/dir\nwith-nl/s-bad-v4/session.v4.jsonl.zstd": header id "x" and cwd identify "/tmp/other" (raw log: /tmp/dir\nwith-nl/s-v3/session.v3.jsonl.zstd)',
      { cause: new Error('corrupt session log "/tmp/dir\nwith-nl/s-bad-v4/session.v4.jsonl.zstd": header id "x" and cwd identify "/tmp/other"') },
    ),
  })
  assert.equal(isUnreadableHistoryPartError(newlinePathMismatchErr, undefined, 's-v3'), false)

  // Cross-session v3->v4 migration refusals MUST propagate across each independent guard:
  // (a) catalog conflict wording alone, (b) source-artifact-unchanged suffix alone, (c) historical v3 raw log alone.
  assert.equal(isUnreadableHistoryPartError(
    new SessionQueryError('failed: subagent conflicts with its parent catalog', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('subagent conflicts with its parent catalog'),
    }),
    undefined,
    's-v3',
  ), false)
  assert.equal(isUnreadableHistoryPartError(
    new SessionQueryError('failed: cannot migrate; source v3 artifact remains unchanged', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('cannot migrate; source v3 artifact remains unchanged'),
    }),
    undefined,
    's-v3',
  ), false)
  assert.equal(isUnreadableHistoryPartError(
    new SessionQueryError('failed: custom refusal (raw log: /tmp/proj/s-v3/session.v3.jsonl.zstd)', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('custom refusal (raw log: /tmp/proj/s-v3/session.v3.jsonl.zstd)'),
    }),
    undefined,
    's-v3',
  ), false)

  // Future v99 logs AND ordinary v4 corrupt-header logs MUST still be skipped even when their
  // directory path contains migration-conflict phrases.
  for (const hostilePath of [
    '/tmp/conflicts with its parent catalog/--proj--/s-v99/session.v99.jsonl.zstd',
    '/tmp/; source v3 artifact remains unchanged/--proj--/s-v99/session.v99.jsonl.zstd',
  ]) {
    const v99Err = new SessionQueryError(
      `failed to observe session "s-v99": session "s-v99" uses log format v99 (raw log: ${hostilePath})`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new SessionFormatUnsupportedError(`session "s-v99" uses log format v99 (raw log: ${hostilePath})`) },
    )
    assert.equal(isUnreadableHistoryPartError(v99Err, undefined, 's-v99'), true, `future v99 with path ${hostilePath} must still be skipped`)

    const v4CorruptPathErr = new SessionQueryError(
      `failed to observe session "s-bad": corrupt session log "${hostilePath}": requested id "s-bad" does not match header id "s-different"`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error(`corrupt session log "${hostilePath}": requested id "s-bad" does not match header id "s-different"`) },
    )
    assert.equal(isUnreadableHistoryPartError(v4CorruptPathErr, undefined, 's-bad'), true, `v4 header corruption with path ${hostilePath} must still be skipped`)
  }

  const flatRoot = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('session artifact "/tmp/proj/s~002Fx.jsonl.zstd" uses the unsupported flat-file layout; use a separate root or move it into a project/session directory before loading'),
  })
  assert.equal(isUnreadableHistoryPartError(flatRoot, undefined, 's~002Fx'), false)
  assert.equal(isUnreadableHistoryPartError(flatRoot, undefined, 's/x'), false)

  const encodingMismatch = new SessionQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', {
    cause: new Error('session artifact "/tmp/proj/s-1/s-1.v4.jsonl" uses .jsonl, but this backend is configured for compression "zstd"; use a separate root or select the matching compression mode'),
  })
  assert.equal(isUnreadableHistoryPartError(encodingMismatch, undefined, 's-1'), false)

  // 4. Real DSH 0.2.2-rc.5:
  //    - Older duplicate JSONL session ID part (behind an intact empty head) IS skipped cleanly.
  //    - Older intact v3 part beside a bad sibling v4 (retired policy OR mismatched header id) MUST propagate.
  const { call, rt, sessionsRoot, projectDir, persistSession, makeHeaderLine, warnings } = await startRealDsh(t)
  const { room } = await createTeam(call)

  const intactPart = 's-real-intact-p0'
  const intactPath = await persistSession(intactPart, [
    {
      seq: 0,
      time: 1010,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'm0',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Intact older message' }],
      },
    },
  ])
  const emptyHead = 's-real-empty-head'
  await persistSession(emptyHead)
  const realProjectDir = dirname(dirname(intactPath))

  // Create a real duplicate JSONL session id across two project directories for older part `s-real-dup-p1`.
  const dupPart = 's-real-dup-p1'
  const dupDir1 = join(sessionsRoot, 'proj-a', dupPart)
  const dupDir2 = join(sessionsRoot, 'proj-b', dupPart)
  mkdirSync(dupDir1, { recursive: true })
  mkdirSync(dupDir2, { recursive: true })
  writeFileSync(join(dupDir1, 'session.v4.jsonl.zstd'), zstdFrame(makeHeaderLine(dupPart, 4)))
  writeFileSync(join(dupDir2, 'session.v4.jsonl.zstd'), zstdFrame(makeHeaderLine(dupPart, 4)))

  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: intactPart, endedAt: 15 },
    { sessionId: dupPart, endedAt: 25 },
  ]
  saved.sessionId = emptyHead
  await rt.save()
  await rt.load()

  warnings.length = 0
  const skippedDup = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1 } })
  assert.deepEqual(skippedDup.items.map(item => [item.sessionId, item.text]), [[intactPart, 'Intact older message']])
  assert.ok(
    warnings.some(line => /duplicate JSONL session id "s-real-dup-p1"/.test(line)),
    `expected real duplicate JSONL session id warning, got: ${warnings.join(' | ')}`,
  )

  // Remove the duplicate so corpus is clean, then place an intact v3 part beside a bad sibling v4.
  rmSync(join(sessionsRoot, 'proj-a'), { recursive: true, force: true })
  rmSync(join(sessionsRoot, 'proj-b'), { recursive: true, force: true })

  const v3Part = 's-real-v3-intact'
  const badSiblingV4 = 's-real-bad-sibling-v4'
  const intactDir = join(realProjectDir, v3Part)
  const siblingDir = join(realProjectDir, badSiblingV4)
  mkdirSync(intactDir, { recursive: true })
  mkdirSync(siblingDir, { recursive: true })
  writeFileSync(join(intactDir, 'session.v3.jsonl.zstd'), zstdFrame(`${JSON.stringify({
    type: 'session',
    version: 3,
    id: v3Part,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
  })}\n`))
  writeFileSync(join(siblingDir, 'session.v4.jsonl.zstd'), zstdFrame(`${JSON.stringify({
    type: 'session',
    version: 4,
    id: badSiblingV4,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
    sandboxMode: 'legacy-retired',
  })}\n`))

  saved.parts = [
    { sessionId: intactPart, endedAt: 15 },
    { sessionId: v3Part, endedAt: 25 },
  ]
  saved.sessionId = emptyHead
  await rt.save()
  await rt.load()

  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1 } }),
    error => error?.code === 'SESSION_QUERY_CORRUPT_SESSION' && /retired policy baseline fields/.test(String(error?.cause?.message ?? error?.message ?? '')),
    'v3 migration failure caused by a sibling bad v4 retired-policy header must propagate rather than skipping the intact v3 part',
  )

  // Replace sibling v4 with mismatched header id (directory says badSiblingV4, header says s-different-id):
  // DSH listArtifacts() throws `corrupt session log ... header id ... and cwd identify ...` wrapped in
  // v3's SessionPersistenceCorruptionError — MUST ALSO propagate, not skip intact v3!
  writeFileSync(join(siblingDir, 'session.v4.jsonl.zstd'), zstdFrame(makeHeaderLine('s-different-id', 4)))
  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1 } }),
    error => error?.code === 'SESSION_QUERY_CORRUPT_SESSION' && /corrupt session log/.test(String(error?.cause?.message ?? error?.message ?? '')),
    'v3 migration failure caused by a sibling bad v4 mismatched header id must propagate rather than skipping the intact v3 part',
  )

  // Remove the bad sibling v4 and corrupt the v3 part's OWN body with a torn JSONL record inside a valid Zstd frame:
  // DSH prepareMigration() wraps a plain Error in SessionPersistenceCorruptionError for v3's own body —
  // explicit backward pagination MUST skip the genuinely corrupt v3 part and backfill `intactPart`!
  rmSync(siblingDir, { recursive: true, force: true })
  writeFileSync(
    join(intactDir, 'session.v3.jsonl.zstd'),
    Buffer.concat([
      zstdFrame(`${JSON.stringify({
        type: 'session',
        version: 3,
        id: v3Part,
        createdAt: 1000,
        cwd: projectDir,
        isSeeded: false,
        delegationDepth: 0,
      })}\n`),
      zstdFrame('{"seq":'),
    ]),
  )
  const skippedOwnCorruptV3 = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1 } })
  assert.deepEqual(skippedOwnCorruptV3.items.map(item => [item.sessionId, item.text]), [[intactPart, 'Intact older message']])
})

test('image and file-download skip permanently unreadable parts when scanning multi-part history, while rethrowing transient errors', async (t) => {
  const { call, ctx, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { chief } = await createTeam(call)

  const photo = await ctx.get('attachments').saveImage({
    data: Buffer.from('PNG bytes'),
    mediaType: 'image/png',
    width: 4,
    height: 4,
  })
  const fileRef = await ctx.get('attachments').saveFile({
    data: Buffer.from('archived attachment body'),
    name: 'report.txt',
  })

  const part1 = rt.chatOf(chief)
  const part2 = 's-part-2'
  rt.state.bots[chief].segments = [{ sessionId: part1, endedAt: 10 }]
  rt.state.bots[chief].sessionId = part2
  rt.chatOwners.set(part2, chief)
  rt.pastOwners.set(part1, { botId: chief })
  history[part1] = [{
    seq: 1,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: photo }] },
  }]
  history[part2] = [{
    seq: 1,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: fileRef }] },
  }]
  ctx.sessionController.resolveAgent = async () => {
    throw new RemoteError('session/not-found', 'cold', {})
  }

  // Transient error on `part2` must propagate for `image` (checked before caching the locator in `imageLocators`).
  pageErrors.set(part2, Object.assign(new Error('EACCES'), { code: 'EACCES', errno: -13, syscall: 'open' }))
  await assert.rejects(
    rt.mobileEndpoint('image', { sessionId: part2, attachmentId: photo.attachmentId }),
    { code: 'EACCES' },
  )

  // `image` scans newest-first (`part2` then `part1`): corrupt `part2` is skipped so `part1` serves the image.
  pageErrors.set(part2, new SessionQueryError('stored session is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const img = await rt.mobileEndpoint('image', { sessionId: part2, attachmentId: photo.attachmentId })
  assert.equal(Buffer.from(img.data, 'base64').toString(), 'PNG bytes')
  pageErrors.delete(part2)

  // `file-download` scans `[...owned].reverse()` (`part1` then `part2`): corrupt `part1` is skipped so `part2` serves the file.
  pageErrors.set(part1, new SessionQueryError('stored session is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const file = await rt.mobileEndpoint('file-download', { sessionId: part2, attachmentId: fileRef.attachmentId })
  assert.equal(file.name, 'report.txt')
  assert.equal(Buffer.from(file.bytes, 'base64').toString(), 'archived attachment body')

  // Transient error on `part1` must propagate for `file-download`.
  pageErrors.set(part1, Object.assign(new Error('EACCES'), { code: 'EACCES', errno: -13, syscall: 'open' }))
  await assert.rejects(
    rt.mobileEndpoint('file-download', { sessionId: part2, attachmentId: fileRef.attachmentId }),
    { code: 'EACCES' },
  )
})
