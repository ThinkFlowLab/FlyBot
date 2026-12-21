import assert from 'node:assert/strict'
import { chmodSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { install as installParts } from '../src/host/parts.js'
import { manifestEntry } from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

const waitFor = async (predicate, { timeoutMs = 2000, stepMs = 5 } = {}) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  return predicate()
}

const userEvent = (seq, text, time = seq * 1000, turn = 1) => ({
  type: 'user/message',
  seq,
  time,
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

const botEvent = (seq, text, time = seq * 1000, turn = 1) => ({
  type: 'assistant/message',
  seq,
  time,
  data: { turn, message: { content: [{ type: 'text', text }] } },
})

const fsPromises = createRequire(import.meta.url)('node:fs/promises')

// Holds the Nth FileHandle#stat call (1-based) until `release()`, to open a window after an awaited fstat.
const pauseFileHandleStat = async (t, pauseAt = 1) => {
  const probe = await fsPromises.open(fileURLToPath(import.meta.url), 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const realStat = proto.stat
  let calls = 0
  let paused = false
  let release
  const gate = new Promise(resolve => { release = resolve })
  proto.stat = async function (...args) {
    calls += 1
    if (calls === pauseAt) {
      paused = true
      await gate
    }
    return realStat.apply(this, args)
  }
  const restore = () => { proto.stat = realStat }
  t.after(restore)
  return { get paused() { return paused }, release, restore }
}

// Runs `before(path, ...args)` ahead of every fs/promises open() the code under test makes.
const hookPromisesOpen = (t, before) => {
  const realOpen = fsPromises.open
  fsPromises.open = async (path, ...args) => {
    before(path, ...args)
    return realOpen(path, ...args)
  }
  syncBuiltinESMExports()
  const restore = () => {
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}

function makeHost({ home, bots, history, readOnly = false, failPage = false, projections, revisions, statImpl, leaseState, pageImpl, loadImpl, hasLoaded, onLeaseCheck } = {}) {
  const ctx = fakeContext()
  let pageCalls = 0
  let projectionCalls = 0
  let statCalls = 0
  let currentReadOnly = readOnly
  let shouldFailPage = failPage
  const deleteHooks = []
  const adoptHooks = []
  const state = {
    bots: { ...bots },
    rooms: {},
    exchangeTurns: {},
    switching: {},
    questions: {},
    views: {},
    mainBotIds: [],
  }
  if (revisions !== undefined || statImpl !== undefined) {
    ctx.sessionPersistence = {
      async stat(sessionId) {
        statCalls += 1
        if (statImpl) return statImpl(sessionId, statCalls)
        const rev = revisions[sessionId]
        return rev === undefined ? undefined : { revision: rev }
      },
    }
  }
  ctx.sessionController = {
    async page(args) {
      pageCalls += 1
      if (shouldFailPage) throw new Error('transient read error')
      if (pageImpl) return pageImpl(args, pageCalls)
      const events = history[args.address.sessionId] ?? []
      return {
        records: events.map(event => ({ event })),
        hasMore: false,
      }
    },
    ...(projections ? {
      async projections(arg) {
        projectionCalls += 1
        return projections(arg)
      },
    } : {}),
  }
  const rt = {
    ctx,
    config: {},
    home,
    state,
    readOnly: () => (currentReadOnly ? { reason: 'other-host' } : undefined),
    ...(leaseState ? {
      teamWriteLease: () => (leaseState.valid ? { epoch: leaseState.epoch, serial: leaseState.serial, access: 'locked' } : undefined),
      assertTeamWriteLease: (lease, context) => {
        onLeaseCheck?.(context)
        if (!lease || !leaseState.valid || lease.epoch !== leaseState.epoch || lease.serial !== leaseState.serial) {
          throw Object.assign(new Error(`ds-bot lost the state lock (${context})`), { code: 'ELOCKLOST' })
        }
      },
    } : {}),
    setReadOnly: value => { currentReadOnly = value },
    setFailPage: value => { shouldFailPage = value },
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    selfOf: (sessionId) => {
      for (const bot of Object.values(state.bots)) {
        if (bot.sessionId === sessionId || bot.id === sessionId) return bot.id
        if ((bot.segments ?? []).some(seg => seg.sessionId === sessionId)) return bot.id
        if ((bot.tasks ?? []).some(task => task.sessionId === sessionId || (task.segments ?? []).some(seg => seg.sessionId === sessionId))) return bot.id
      }
      return undefined
    },
    isBotSession: id => rt.selfOf(id) !== undefined,
    chatOwners: new Map(Object.values(state.bots).map(bot => [bot.sessionId ?? bot.id, bot.id])),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    teamTools: [],
    onAdopted: (hook) => {
      adoptHooks.push(hook)
      return () => {
        const idx = adoptHooks.indexOf(hook)
        if (idx >= 0) adoptHooks.splice(idx, 1)
      }
    },
    triggerAdopted: () => {
      for (const hook of [...adoptHooks]) hook()
    },
    onBotDelete: (hook) => {
      deleteHooks.push(hook)
      return () => {
        const idx = deleteHooks.indexOf(hook)
        if (idx >= 0) deleteHooks.splice(idx, 1)
      }
    },
    deleteBot: async (botId) => {
      for (const hook of [...deleteHooks]) await hook(botId)
      delete state.bots[botId]
    },
    load: loadImpl ?? (async () => {}),
    ...(hasLoaded ? { hasLoaded } : {}),
    save: async () => {},
    createSession: async () => 's-fresh',
    applyPermission: async () => {},
    workDirOf: () => home,
    noteFailure() {},
    warn() {},
    notifyLive() {},
    emitSessionEvent(sessionId, event) {
      const session = { id: sessionId }
      for (const fn of ctx.listeners.get('session/event') ?? []) fn(session, event)
    },
  }
  installParts(rt)
  return {
    ctx,
    rt,
    get pageCalls() { return pageCalls },
    get projectionCalls() { return projectionCalls },
    get statCalls() { return statCalls },
    async dispose() {
      await ctx.dispose()
    },
  }
}

test('persisted chat tail avoids cold Session paging and projection reads on restart (#1666)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const history = {
    s1: [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 3 } },
      userEvent(2, 'Hello Alpha', 1001, 3),
      botEvent(3, 'Ready to help', 1500, 3),
    ],
  }

  const first = makeHost({ home, bots, history, projections: () => ({ values: { turnOutline: [{ turn: 3 }] } }) })
  t.after(() => first.dispose())
  first.rt.chatTail('s1')
  const tail1 = await waitFor(() => first.rt.chatTail('s1'))
  assert.deepEqual(tail1, { lastAt: 1500, preview: 'Ready to help', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(first.pageCalls, 1)

  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))
  const onDisk = JSON.parse(readFileSync(tailPath, 'utf8'))
  assert.deepEqual(onDisk, { session: 's1', lastAt: 1500, preview: 'Ready to help', lastBotAt: 1500, latestTurn: 3 })
  await first.dispose()

  // Restart on the same home: chatTail must hydrate from <home>/tail/b1.json with zero Session log reads.
  const second = makeHost({ home, bots, history, projections: () => ({ values: { turnOutline: [{ turn: 3 }] } }) })
  t.after(() => second.dispose())
  second.rt.chatTail('s1')
  const tail2 = await waitFor(() => second.rt.chatTail('s1'))
  assert.deepEqual(tail2, { lastAt: 1500, preview: 'Ready to help', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(second.pageCalls, 0, 'restart must not trigger cold Session paging')
  assert.equal(second.projectionCalls, 0, 'restart must not trigger projection reads on cache hit')
})

test('a confirmed empty chat persists its empty tail while a transient read failure never persists', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-fail-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    bEmpty: { id: 'bEmpty', sessionId: 's-empty', name: 'Empty', segments: [] },
    bFlaky: { id: 'bFlaky', sessionId: 's-flaky', name: 'Flaky', segments: [] },
  }
  const history = {
    's-empty': [],
    's-flaky': [userEvent(1, 'Recovered after retry', 4200, 1)],
  }

  // 1. Transient failure on bFlaky must stay retryable and write nothing to disk.
  const host = makeHost({ home, bots, history, failPage: true })
  t.after(() => host.dispose())
  host.rt.chatTail('s-flaky')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(host.rt.chatTail('s-flaky'), undefined)
  assert.equal(existsSync(join(home, 'chat-tails', 'bFlaky.json')), false, 'transient failure must not write a tail file')

  // Retry succeeds once reads recover, and now persists.
  host.rt.setFailPage(false)
  host.rt.chatTail('s-flaky')
  const recovered = await waitFor(() => host.rt.chatTail('s-flaky'))
  assert.equal(recovered.preview, 'Recovered after retry')
  await waitFor(() => existsSync(join(home, 'chat-tails', 'bFlaky.json')))

  // 2. Confirmed empty chat persists `{ lastAt: 0, preview: '' }` and avoids paging after restart.
  host.rt.chatTail('s-empty')
  const emptyTail = await waitFor(() => host.rt.chatTail('s-empty'))
  assert.deepEqual(emptyTail, { lastAt: 0, preview: '' })
  await waitFor(() => existsSync(join(home, 'chat-tails', 'bEmpty.json')))
  await host.dispose()

  const restarted = makeHost({ home, bots, history })
  t.after(() => restarted.dispose())
  restarted.rt.chatTail('s-empty')
  const emptyAfterRestart = await waitFor(() => restarted.rt.chatTail('s-empty'))
  assert.deepEqual(emptyAfterRestart, { lastAt: 0, preview: '' })
  assert.equal(restarted.pageCalls, 0)
})

test('a background part does not overwrite the saved tail of the Bot own chat, and restart ignores a mismatched session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-part-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    b1: {
      id: 'b1',
      sessionId: 's-current',
      name: 'Alpha',
      segments: [{ sessionId: 's-earlier' }],
      tasks: [{ id: 't1', sessionId: 's-task', segments: [] }],
    },
  }
  const history = {
    's-current': [botEvent(1, 'Current chat reply', 5000, 2)],
    's-earlier': [botEvent(1, 'Old part message', 9000, 9)],
    's-task': [botEvent(1, 'Task thread message', 9500, 4)],
  }

  const host = makeHost({ home, bots, history })
  t.after(() => host.dispose())

  host.rt.chatTail('s-current')
  await waitFor(() => host.rt.chatTail('s-current'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  // Load and emit live events on an earlier part and a task session: neither may touch b1.json.
  host.rt.chatTail('s-earlier')
  host.rt.chatTail('s-task')
  await waitFor(() => host.rt.chatTail('s-earlier') && host.rt.chatTail('s-task'))
  host.rt.emitSessionEvent('s-earlier', botEvent(2, 'Late old part event', 9999, 10))
  host.rt.emitSessionEvent('s-task', botEvent(2, 'Late task event', 9998, 5))
  await new Promise(resolve => setTimeout(resolve, 40))

  const saved = JSON.parse(readFileSync(tailPath, 'utf8'))
  assert.equal(saved.session, 's-current')
  assert.equal(saved.preview, 'Current chat reply')
  await host.dispose()

  // Overwrite disk file with another part's session id: restart must ignore it and fall back to cold read.
  writeFileSync(tailPath, JSON.stringify({ session: 's-earlier', lastAt: 9999, preview: 'Wrong part' }), 'utf8')
  const restarted = makeHost({ home, bots, history })
  t.after(() => restarted.dispose())
  restarted.rt.chatTail('s-current')
  const fresh = await waitFor(() => restarted.rt.chatTail('s-current'))
  assert.equal(fresh.preview, 'Current chat reply')
  assert.equal(restarted.pageCalls, 1)
})

test('live events arriving before chatTail is queried update the persisted tail without losing lastBotAt', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-bg-live-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({
    session: 's1',
    lastAt: 1000,
    preview: 'Earlier reply',
    lastBotAt: 1000,
    latestTurn: 2,
  }), 'utf8')

  const host = makeHost({ home, bots, history: { s1: [] } })
  t.after(() => host.dispose())

  // No chatTail() call yet — a background IM/schedule user message arrives on s1.
  host.rt.emitSessionEvent('s1', { type: 'turn/start', seq: 10, time: 2000, data: { turn: 3 } })
  host.rt.emitSessionEvent('s1', userEvent(11, 'New background message', 2100, 3))

  const updated = await waitFor(() => {
    const data = JSON.parse(readFileSync(tailPath, 'utf8'))
    return data.preview === 'New background message' ? data : undefined
  })
  assert.deepEqual(updated, {
    session: 's1',
    lastAt: 2100,
    preview: 'New background message',
    lastBotAt: 1000,
    latestTurn: 3,
  })
  assert.equal(host.pageCalls, 0, 'background live event with valid disk cache must not cold-page')
})

test('read-only host reads persisted tail without paging and never writes to disk', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-ro-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] },
    b2: { id: 'b2', sessionId: 's2', name: 'Beta', segments: [] },
  }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({
    session: 's1',
    lastAt: 3000,
    preview: 'Cached in RO',
    lastBotAt: 3000,
    latestTurn: 4,
  }), 'utf8')

  const ro = makeHost({
    home,
    bots,
    history: { s2: [botEvent(1, 'Cold in RO', 4000, 1)] },
    readOnly: true,
  })
  t.after(() => ro.dispose())

  ro.rt.chatTail('s1')
  const cached = await waitFor(() => ro.rt.chatTail('s1'))
  assert.equal(cached.preview, 'Cached in RO')
  assert.equal(ro.pageCalls, 0)

  ro.rt.chatTail('s2')
  const cold = await waitFor(() => ro.rt.chatTail('s2'))
  assert.equal(cold.preview, 'Cold in RO')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(join(home, 'chat-tails', 'b2.json')), false, 'read-only host must not write tail files')
})

test('deleting a Bot removes its tail and orphan tmp files, blocks late rebuilds, and privacy blocks normal-team Bots', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-delete-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const entry = manifestEntry('chat-tails')
  assert.ok(entry, 'chat-tails directory must be registered in STORAGE_MANIFEST')
  assert.equal(entry.hideFromBots, true)
  assert.equal(entry.privacyTier, 'host')
  assert.equal(entry.privacyClass, 'home-generic')
  assert.equal(entry.bareKnownHostDir, true)
  assert.equal(entry.rebuildable, true)

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const host = makeHost({ home, bots, history: { s1: [botEvent(1, 'Secret message', 1200, 1)] } })
  t.after(() => host.dispose())

  const tailPath = join(home, 'chat-tails', 'b1.json')
  host.rt.chatTail('s1')
  await waitFor(() => host.rt.chatTail('s1'))
  await waitFor(() => existsSync(tailPath))
  const orphanTmp = `${tailPath}.99999.deadbeef.tmp`
  writeFileSync(orphanTmp, '{}', 'utf8')

  // Trigger deleteBot and confirm both tail file and orphan .tmp files are removed.
  const botsCopy = host.rt.state.bots.b1
  await host.rt.deleteBot('b1')
  assert.equal(existsSync(tailPath), false, 'deleting a Bot must remove its plaintext tail preview file')
  assert.equal(existsSync(orphanTmp), false, 'deleting a Bot must sweep orphan tmp files')

  // Even if state.bots still temporarily held b1 during roster teardown, late events cannot recreate b1.json.
  host.rt.state.bots.b1 = botsCopy
  host.rt.emitSessionEvent('s1', botEvent(2, 'Late teardown message', 2500, 2))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(tailPath), false, 'late events during/after Bot deletion must never recreate tail file')
})

test('write lease loss blocks tail commit and deletion, and revision mismatch or adopt invalidates stale cache', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-lease-rev-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-1' }
  const leaseState = { valid: true, epoch: 1, serial: 1 }
  const history = { s1: [botEvent(1, 'Version 1', 1000, 1)] }

  const host1 = makeHost({ home, bots, history, revisions, leaseState })
  t.after(() => host1.dispose())
  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-1')

  // Invalidate lease before a new live event: write must be fenced and leave disk untouched.
  leaseState.valid = false
  host1.rt.emitSessionEvent('s1', botEvent(2, 'Should not commit', 2000, 2))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).preview, 'Version 1')
  await host1.dispose()

  // Restart with unchanged revision: zero cold paging.
  const host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-1' }, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Version 1')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)

  // Simulate external takeover / adopt after another host wrote a newer revision to disk & session log.
  history.s1 = [botEvent(1, 'Version 1', 1000, 1), botEvent(2, 'Version 2 from other host', 3000, 2)]
  const host3 = makeHost({ home, bots, history, revisions: { s1: 'rev-2' }, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => host3.dispose())
  // Initial hydrate serves cached preview immediately, then stat revision mismatch triggers refresh.
  assert.equal(host3.rt.chatTail('s1')?.preview, 'Version 1')
  const refreshed = await waitFor(() => (host3.rt.chatTail('s1')?.preview === 'Version 2 from other host' ? host3.rt.chatTail('s1') : undefined))
  assert.equal(refreshed.lastAt, 3000)
  assert.equal(host3.pageCalls, 1)

  // Revision drift to an EARLIER truncated log must replace the stale higher timestamp/turn, not keep it.
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 9000, preview: 'Removed message', lastBotAt: 9000, latestTurn: 12, revision: 'rev-old' }), 'utf8')
  history.s1 = [botEvent(1, 'Truncated earlier message', 1500, 2)]
  const hostTrunc = makeHost({ home, bots, history, revisions: { s1: 'rev-trunc' }, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => hostTrunc.dispose())
  assert.equal(hostTrunc.rt.chatTail('s1')?.preview, 'Removed message')
  const replaced = await waitFor(() => (hostTrunc.rt.chatTail('s1')?.preview === 'Truncated earlier message' ? hostTrunc.rt.chatTail('s1') : undefined))
  assert.deepEqual(replaced, { lastAt: 1500, preview: 'Truncated earlier message', lastBotAt: 1500, latestTurn: 2 })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-trunc')
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1',
    lastAt: 1500,
    preview: 'Truncated earlier message',
    lastBotAt: 1500,
    latestTurn: 2,
    revision: 'rev-trunc',
  })

  // onAdopted clears in-memory cache so a read-only window taking over re-hydrates fresh disk data.
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 4000, preview: 'Version 3 on disk', revision: 'rev-2' }), 'utf8')
  host3.rt.triggerAdopted()
  assert.equal(host3.rt.chatTail('s1')?.preview, 'Version 3 on disk')
})

test('10-page scan cap with remaining history does not self-retrigger retries and partial failed reads do not persist incomplete cache', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-incomplete-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    bCap: { id: 'bCap', sessionId: 's-cap', name: 'CapBot', segments: [] },
    bRace: { id: 'bRace', sessionId: 's-race', name: 'RaceBot', segments: [] },
  }
  let capPageCalls = 0
  const host = makeHost({
    home,
    bots,
    history: {},
    pageImpl: async ({ address }) => {
      if (address.sessionId === 's-cap') {
        capPageCalls += 1
        return {
          records: [{ event: { type: 'turn/start', seq: 100 - capPageCalls, time: 100, data: { turn: 5 } } }],
          hasMore: true,
        }
      }
      await new Promise(resolve => setTimeout(resolve, 25))
      throw new Error('page read failed mid-flight')
    },
  })
  t.after(() => host.dispose())

  // 1. 10 pages all non-previewable with hasMore=true must NOT persist `{ lastAt: 0, preview: '' }`
  //    AND subsequent chatTail calls (e.g. triggered by notifyLive) must NOT self-retrigger another 10-page scan.
  host.rt.chatTail('s-cap')
  await waitFor(() => host.rt.chatTail('s-cap'))
  assert.equal(capPageCalls, 10)
  host.rt.chatTail('s-cap')
  host.rt.chatTail('s-cap')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(capPageCalls, 10, 'capped 10-page scan must not self-retrigger additional scans on chatTail()')
  assert.equal(existsSync(join(home, 'chat-tails', 'bCap.json')), false, 'exhausting 10 pages with hasMore must not persist empty cache')

  // 2. Cold read fails while a concurrent live user event arrives: keep live preview in memory,
  //    but mark incomplete so subsequent user events do not write a partial tail missing historical lastBotAt.
  host.rt.chatTail('s-race')
  host.rt.emitSessionEvent('s-race', userEvent(20, 'Live during failed read', 5000, 3))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(host.rt.chatTail('s-race')?.preview, 'Live during failed read')
  host.rt.emitSessionEvent('s-race', userEvent(21, 'Second live message', 6000, 4))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(join(home, 'chat-tails', 'bRace.json')), false, 'incomplete tail must not persist without completed history read')
})

test('recoverMissingSession migrates preview without stale latestTurn onto the replacement part', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-switch-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const host = makeHost({
    home,
    bots,
    history: {
      s1: [
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 9 } },
        botEvent(2, 'Carry this preview', 5000, 9),
      ],
    },
  })
  t.after(() => host.dispose())

  host.rt.chatTail('s1')
  await waitFor(() => host.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  host.rt.resolveAgent = async () => { throw Object.assign(new Error('Session not found'), { code: 'session/not-found' }) }
  host.rt.desiredModel = async () => undefined
  host.rt.resolveModel = async () => undefined
  host.rt.defaultModel = async () => undefined
  host.rt.sessionModelScope = async () => undefined
  host.rt.applyModel = async () => {}
  const result = await host.rt.recoverMissingSession('b1', 's1')
  assert.equal(result.recovered, true)
  assert.equal(result.sessionId, 's-fresh')
  const migrated = await waitFor(() => {
    const data = JSON.parse(readFileSync(tailPath, 'utf8'))
    return data.session === 's-fresh' ? data : undefined
  })
  assert.deepEqual(migrated, {
    session: 's-fresh',
    lastAt: 5000,
    preview: 'Carry this preview',
    lastBotAt: 5000,
    carried: true,
  })
  await host.dispose()

  // Restart on the migrated fresh part even after metadata writes bumped revision:
  // carried preview must stay intact rather than being wiped to empty.
  const restarted = makeHost({
    home,
    bots: { b1: { id: 'b1', sessionId: 's-fresh', name: 'Alpha', segments: [] } },
    history: { 's-fresh': [] },
    revisions: { 's-fresh': 'rev-after-handoff-meta' },
  })
  t.after(() => restarted.dispose())
  restarted.rt.chatTail('s-fresh')
  const afterRestart = await waitFor(() => restarted.rt.chatTail('s-fresh'))
  assert.deepEqual(afterRestart, {
    lastAt: 5000,
    preview: 'Carry this preview',
    lastBotAt: 5000,
    carried: true,
  })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-after-handoff-meta')
  assert.equal(restarted.rt.chatTail('s-fresh')?.preview, 'Carry this preview')
})

test('turn/end refreshes persisted revision after session flush so restart stays zero-page', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-turnend-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-msg' }
  const history = { s1: [botEvent(1, 'Initial', 1000, 1)] }
  const host1 = makeHost({ home, bots, history, revisions })
  t.after(() => host1.dispose())

  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  // Simulate assistant/message persisted before turn/end advances the log revision on ctx.sessions.flush(session).
  const session = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session) revisions.s1 = 'rev-turn-end'
      return true
    },
  }
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, botEvent(2, 'Reply before turn/end', 2000, 2))
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'Reply before turn/end')
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-msg')

  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, { type: 'turn/end', seq: 3, time: 2010, data: { turn: 2 } })
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-turn-end')
  await host1.dispose()

  const host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-turn-end' } })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Reply before turn/end')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)
})

test('concurrent live user message during replaceStale refresh does not inherit rolled-back lastBotAt or latestTurn', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stale-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({
    session: 's1',
    lastAt: 9000,
    preview: 'Rolled-back reply',
    lastBotAt: 9000,
    latestTurn: 12,
    revision: 'rev-old',
  }), 'utf8')

  let releasePage
  const host = makeHost({
    home,
    bots,
    history: {},
    revisions: { s1: 'rev-trunc' },
    pageImpl: async () => {
      await new Promise(resolve => { releasePage = resolve })
      return {
        records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }],
        hasMore: false,
      }
    },
  })
  t.after(() => host.dispose())

  // Hydrate triggers async replaceStale refresh because rev-trunc !== rev-old.
  assert.equal(host.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => releasePage !== undefined)

  // Live user message arrives while replaceStale page read is in flight.
  host.rt.emitSessionEvent('s1', userEvent(2, 'Fresh user prompt', 3000, 3))
  releasePage()

  const settled = await waitFor(() => (host.rt.chatTail('s1')?.latestTurn === 3 ? host.rt.chatTail('s1') : undefined))
  assert.deepEqual(settled, {
    lastAt: 3000,
    preview: 'Fresh user prompt',
    lastBotAt: 1500,
    latestTurn: 3,
  })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).latestTurn === 3)
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).lastBotAt, 1500)
})

test('files-only [PASS] turn with deliverables/presented reconciles filename preview on turn/end and survives restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-presented-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-1' }
  const history = {
    s1: [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      userEvent(2, 'Send me the PDF', 1001, 1),
    ],
  }
  const host1 = makeHost({ home, bots, history, revisions })
  t.after(() => host1.dispose())

  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  const presentedEvent = {
    type: 'deliverables/presented',
    seq: 3,
    time: 2000,
    data: { turn: 1, files: [{ path: '/tmp/report.pdf' }] },
  }
  const passReply = botEvent(4, '[PASS]', 2005, 1)
  const turnEnd = { type: 'turn/end', seq: 5, time: 2010, data: { turn: 1 } }
  const session = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session) {
        history.s1 = [...history.s1, presentedEvent, passReply, turnEnd]
        revisions.s1 = 'rev-2'
      }
      return true
    },
  }

  for (const fn of host1.ctx.listeners.get('session/event') ?? []) fn(session, presentedEvent)
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) fn(session, passReply)
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) fn(session, turnEnd)

  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'report.pdf')
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-2')
  await host1.dispose()

  const host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-2' } })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'report.pdf')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)
})

test('safeTailFile ignores Windows-invalid and reserved Bot IDs without throwing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-invalid-id-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    'CON': { id: 'CON', sessionId: 's-con', name: 'Con', segments: [] },
    'bad:id': { id: 'bad:id', sessionId: 's-bad', name: 'Bad', segments: [] },
  }
  const history = {
    's-con': [botEvent(1, 'Reserved device name', 1000, 1)],
    's-bad': [botEvent(1, 'Colon id', 2000, 1)],
  }
  const host = makeHost({ home, bots, history })
  t.after(() => host.dispose())

  host.rt.chatTail('s-con')
  host.rt.chatTail('s-bad')
  await waitFor(() => host.rt.chatTail('s-con') && host.rt.chatTail('s-bad'))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(existsSync(join(home, 'chat-tails')), false)
})

test('chat-tails directory and files enforce 0o700/0o600 on async write, sync exit flush, and writable startup tightening', async (t) => {
  const isPosix = process.platform !== 'win32'

  // 1. Async write path creates chat-tails (0o700) and <botId>.json (0o600).
  const asyncHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-perm-async-'))
  t.after(() => rmSync(asyncHome, { recursive: true, force: true, maxRetries: 5 }))
  const asyncHost = makeHost({
    home: asyncHome,
    bots: { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } },
    history: { s1: [botEvent(1, 'Private preview', 1000, 1)] },
  })
  t.after(() => asyncHost.dispose())
  asyncHost.rt.chatTail('s1')
  const asyncDir = join(asyncHome, 'chat-tails')
  const asyncFile = join(asyncDir, 'b1.json')
  await waitFor(() => existsSync(asyncFile))
  if (isPosix) {
    assert.equal(statSync(asyncDir).mode & 0o777, 0o700, 'async write must create chat-tails with 0o700')
    assert.equal(statSync(asyncFile).mode & 0o777, 0o600, 'async write must create tail file with 0o600')
  }

  // Widen permissions after creation and verify a subsequent async write tightens both dir and file.
  if (isPosix) {
    chmodSync(asyncDir, 0o755)
    chmodSync(asyncFile, 0o644)
    assert.equal(statSync(asyncDir).mode & 0o777, 0o755)
    assert.equal(statSync(asyncFile).mode & 0o777, 0o644)
  }
  asyncHost.rt.emitSessionEvent('s1', botEvent(2, 'Updated preview', 2000, 2))
  await waitFor(() => JSON.parse(readFileSync(asyncFile, 'utf8')).preview === 'Updated preview')
  if (isPosix) {
    assert.equal(statSync(asyncDir).mode & 0o777, 0o700, 'async write must re-tighten existing loose chat-tails dir')
    assert.equal(statSync(asyncFile).mode & 0o777, 0o600, 'async write must leave replaced tail file at 0o600')
  }
  await asyncHost.dispose()

  // 2. Sync exit flush path (flushPendingTailsSync) creates chat-tails (0o700) and <botId>.json (0o600).
  const syncHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-perm-sync-'))
  t.after(() => rmSync(syncHome, { recursive: true, force: true, maxRetries: 5 }))
  let pauseStat = false
  let releaseFlush
  const syncHost = makeHost({
    home: syncHome,
    bots: { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } },
    history: { s1: [botEvent(1, 'Initial', 1000, 1)] },
    statImpl: async () => {
      if (!pauseStat) return { revision: 'rev-1' }
      await new Promise(resolve => { releaseFlush = resolve })
      return { revision: 'rev-2' }
    },
  })
  const syncDir = join(syncHome, 'chat-tails')
  const syncFile = join(syncDir, 'b1.json')
  syncHost.rt.chatTail('s1')
  await waitFor(() => syncHost.rt.chatTail('s1'))
  await waitFor(() => existsSync(syncFile))
  await new Promise(resolve => setTimeout(resolve, 20))
  // Remove dir+file, then queue a live write paused before mkdir so dispose() must flush it synchronously.
  rmSync(syncDir, { recursive: true, force: true })
  assert.equal(existsSync(syncDir), false)
  pauseStat = true
  syncHost.rt.emitSessionEvent('s1', botEvent(2, 'Sync exit flush', 2500, 2))
  await waitFor(() => releaseFlush !== undefined)
  assert.equal(existsSync(syncDir), false, 'async write must still be paused before mkdir')
  const disposePromise = syncHost.dispose()
  releaseFlush()
  await disposePromise
  assert.equal(existsSync(syncFile), true, 'sync exit flush must commit queued snapshot')
  assert.equal(JSON.parse(readFileSync(syncFile, 'utf8')).preview, 'Sync exit flush')
  if (isPosix) {
    assert.equal(statSync(syncDir).mode & 0o777, 0o700, 'sync exit flush must create chat-tails with 0o700')
    assert.equal(statSync(syncFile).mode & 0o777, 0o600, 'sync exit flush must create tail file with 0o600')
  }

  // 3. Pre-existing loose dir/files stay untouched by read-only host and get tightened on writable startup (including deferred load).
  const legacyHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-perm-legacy-'))
  t.after(() => rmSync(legacyHome, { recursive: true, force: true, maxRetries: 5 }))
  const legacyDir = join(legacyHome, 'chat-tails')
  const legacyFile1 = join(legacyDir, 'b1.json')
  const legacyFile2 = join(legacyDir, 'b2.json')
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(legacyFile1, JSON.stringify({ session: 's1', lastAt: 1000, preview: 'Legacy 1' }), 'utf8')
  writeFileSync(legacyFile2, JSON.stringify({ session: 's2', lastAt: 2000, preview: 'Legacy 2' }), 'utf8')
  if (isPosix) {
    chmodSync(legacyDir, 0o755)
    chmodSync(legacyFile1, 0o644)
    chmodSync(legacyFile2, 0o644)
  }

  const roHost = makeHost({
    home: legacyHome,
    bots: { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } },
    history: {},
    readOnly: true,
  })
  t.after(() => roHost.dispose())
  await new Promise(resolve => setTimeout(resolve, 40))
  if (isPosix) {
    assert.equal(statSync(legacyDir).mode & 0o777, 0o755, 'read-only host must not chmod chat-tails dir')
    assert.equal(statSync(legacyFile1).mode & 0o777, 0o644, 'read-only host must not chmod tail files')
  }
  await roHost.dispose()

  let loaded = false
  const deferredLease = { valid: false, epoch: 1, serial: 1 }
  const rwHost = makeHost({
    home: legacyHome,
    bots: {
      b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] },
      b2: { id: 'b2', sessionId: 's2', name: 'Beta', segments: [] },
    },
    history: {},
    leaseState: deferredLease,
    hasLoaded: () => loaded,
    loadImpl: async () => {
      await new Promise(resolve => setTimeout(resolve, 15))
      loaded = true
      deferredLease.valid = true
    },
  })
  t.after(() => rwHost.dispose())
  if (isPosix) {
    await waitFor(() => (statSync(legacyDir).mode & 0o777) === 0o700
      && (statSync(legacyFile1).mode & 0o777) === 0o600
      && (statSync(legacyFile2).mode & 0o777) === 0o600)
    assert.equal(statSync(legacyDir).mode & 0o777, 0o700, 'writable startup must tighten legacy chat-tails dir to 0o700')
    assert.equal(statSync(legacyFile1).mode & 0o777, 0o600, 'writable startup must tighten legacy b1.json to 0o600')
    assert.equal(statSync(legacyFile2).mode & 0o777, 0o600, 'writable startup must tighten legacy b2.json to 0o600')
  }
  await rwHost.dispose()
})

test('transient stat failure keeps pending verification, never stamps stale cache with a new revision, and reconciles on retry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stat-retry-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailDir = join(home, 'chat-tails')
  const tailPath = join(tailDir, 'b1.json')
  mkdirSync(tailDir, { recursive: true })
  writeFileSync(tailPath, JSON.stringify({
    session: 's1',
    lastAt: 9000,
    preview: 'Rolled-back reply',
    lastBotAt: 9000,
    latestTurn: 12,
    revision: 'rev-old',
  }), 'utf8')

  let failStat = true
  let currentRev = 'rev-new'
  const history = {
    s1: [botEvent(1, 'Surviving earlier reply', 1500, 2)],
  }
  const host = makeHost({
    home,
    bots,
    history,
    statImpl: async () => {
      if (failStat) throw Object.assign(new Error('transient disk I/O error'), { code: 'EIO' })
      return { revision: currentRev }
    },
  })
  t.after(() => host.dispose())

  // 1. Hydrate serves cached preview while first stat() fails transiently with EIO.
  assert.equal(host.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => host.statCalls >= 1)

  // 2. Live user message + turn/end arrives while verification is still pending/failed:
  //    must NOT persist inherited stale lastBotAt (9000) / latestTurn (12) under a new revision.
  //    The log (rev-new) records the prompt as it arrives.
  history.s1.push(userEvent(2, 'Fresh prompt while unverified', 3000, 3))
  host.rt.emitSessionEvent('s1', userEvent(2, 'Fresh prompt while unverified', 3000, 3))
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.equal(host.rt.chatTail('s1')?.preview, 'Fresh prompt while unverified')
  const stillOldOnDisk = JSON.parse(readFileSync(tailPath, 'utf8'))
  assert.equal(stillOldOnDisk.revision, 'rev-old', 'disk cache must not be stamped while stat verification is unresolved')
  assert.equal(stillOldOnDisk.preview, 'Rolled-back reply')

  // 3. Transient stat fault clears: retry detects rev-new !== rev-old, runs replaceStale scan,
  //    drops rolled-back lastBotAt/latestTurn, reads the live prompt back from the log, and persists rev-new.
  failStat = false
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-new')
  const reconciled = JSON.parse(readFileSync(tailPath, 'utf8'))
  assert.deepEqual(reconciled, {
    session: 's1',
    lastAt: 3000,
    preview: 'Fresh prompt while unverified',
    lastBotAt: 1500,
    latestTurn: 3,
    revision: 'rev-new',
  })
  assert.deepEqual(host.rt.chatTail('s1'), {
    lastAt: 3000,
    preview: 'Fresh prompt while unverified',
    lastBotAt: 1500,
    latestTurn: 3,
  })
  assert.equal(host.pageCalls, 1)
})

test('ENOENT stat settles verification without retry while transient stat failure blocks sync exit flush too', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stat-enoent-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    bMissing: { id: 'bMissing', sessionId: 's-missing', name: 'Missing', segments: [] },
    bBusy: { id: 'bBusy', sessionId: 's-busy', name: 'Busy', segments: [] },
  }
  const tailDir = join(home, 'chat-tails')
  const missingPath = join(tailDir, 'bMissing.json')
  const busyPath = join(tailDir, 'bBusy.json')
  mkdirSync(tailDir, { recursive: true })
  writeFileSync(missingPath, JSON.stringify({
    session: 's-missing',
    lastAt: 1000,
    preview: 'Carried preview',
    carried: true,
  }), 'utf8')
  writeFileSync(busyPath, JSON.stringify({
    session: 's-busy',
    lastAt: 9000,
    preview: 'Unverified old preview',
    lastBotAt: 9000,
    latestTurn: 12,
    revision: 'rev-old',
  }), 'utf8')

  const callsBySession = { 's-missing': 0, 's-busy': 0 }
  const host = makeHost({
    home,
    bots,
    history: {},
    statImpl: async (sessionId) => {
      callsBySession[sessionId] = (callsBySession[sessionId] ?? 0) + 1
      if (sessionId === 's-missing') {
        throw Object.assign(new Error('ENOENT: no such session file'), { code: 'ENOENT' })
      }
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
    },
  })
  t.after(() => host.dispose())

  // 1. ENOENT settles verification once: does not retry on later chatTail() and allows normal live persistence.
  assert.equal(host.rt.chatTail('s-missing')?.preview, 'Carried preview')
  await waitFor(() => callsBySession['s-missing'] === 1)
  await new Promise(resolve => setTimeout(resolve, 70))
  host.rt.chatTail('s-missing')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(callsBySession['s-missing'], 1, 'ENOENT must settle verification instead of retrying as transient error')
  assert.equal(host.pageCalls, 0)

  host.rt.emitSessionEvent('s-missing', userEvent(1, 'First live message', 2000, 1))
  await waitFor(() => JSON.parse(readFileSync(missingPath, 'utf8')).preview === 'First live message')
  assert.deepEqual(JSON.parse(readFileSync(missingPath, 'utf8')), {
    session: 's-missing',
    lastAt: 2000,
    preview: 'First live message',
    latestTurn: 1,
  })

  // 2. Transient EBUSY keeps verification pending and blocks sync exit flush on dispose().
  assert.equal(host.rt.chatTail('s-busy')?.preview, 'Unverified old preview')
  await waitFor(() => callsBySession['s-busy'] >= 1)
  host.rt.emitSessionEvent('s-busy', userEvent(2, 'Live before dispose', 3000, 3))
  await host.dispose()

  const afterDispose = JSON.parse(readFileSync(busyPath, 'utf8'))
  assert.deepEqual(afterDispose, {
    session: 's-busy',
    lastAt: 9000,
    preview: 'Unverified old preview',
    lastBotAt: 9000,
    latestTurn: 12,
    revision: 'rev-old',
  })
})

test('transient stat failure followed by matching revision retry stays zero-page and unblocks later persistence', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stat-match-retry-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailDir = join(home, 'chat-tails')
  const tailPath = join(tailDir, 'b1.json')
  mkdirSync(tailDir, { recursive: true })
  writeFileSync(tailPath, JSON.stringify({
    session: 's1',
    lastAt: 1500,
    preview: 'Authentic cached reply',
    lastBotAt: 1500,
    latestTurn: 2,
    revision: 'rev-1',
  }), 'utf8')

  let failFirst = true
  const host = makeHost({
    home,
    bots,
    history: { s1: [botEvent(1, 'Should not page', 1500, 2)] },
    statImpl: async () => {
      if (failFirst) {
        failFirst = false
        throw Object.assign(new Error('transient EIO'), { code: 'EIO' })
      }
      return { revision: 'rev-1' }
    },
  })
  t.after(() => host.dispose())

  assert.equal(host.rt.chatTail('s1')?.preview, 'Authentic cached reply')
  await waitFor(() => host.statCalls === 1)

  // Wait past the 50ms initial retry backoff and poll chatTail() to trigger retry.
  await new Promise(resolve => setTimeout(resolve, 65))
  host.rt.chatTail('s1')
  await waitFor(() => host.statCalls === 2)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(host.pageCalls, 0, 'matching retry must settle without cold paging')

  // Subsequent live event persists normally while preserving verified lastBotAt.
  host.rt.emitSessionEvent('s1', userEvent(2, 'Follow-up after verify', 2500, 3))
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'Follow-up after verify')
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1',
    lastAt: 2500,
    preview: 'Follow-up after verify',
    lastBotAt: 1500,
    latestTurn: 3,
    revision: 'rev-1',
  })
  assert.equal(host.pageCalls, 0)
})

test('symlinked chat-tails never gets chmod or cache writes on async write, sync exit flush, startup sweep, or delete', { skip: process.platform === 'win32' }, async (t) => {
  // 1. Async write + startup sweep: <home>/chat-tails points at an existing shared directory.
  const asyncHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-link-async-'))
  const asyncShared = mkdtempSync(join(tmpdir(), 'ds-bot-tail-link-shared-a-'))
  t.after(() => rmSync(asyncHome, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(asyncShared, { recursive: true, force: true, maxRetries: 5 }))
  chmodSync(asyncShared, 0o755)
  const sharedOther = join(asyncShared, 'other.json')
  writeFileSync(sharedOther, '{}', 'utf8')
  chmodSync(sharedOther, 0o644)
  symlinkSync(asyncShared, join(asyncHome, 'chat-tails'), 'dir')

  const warnings = []
  const asyncHost = makeHost({
    home: asyncHome,
    bots: { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } },
    history: { s1: [botEvent(1, 'Private preview', 1000, 1)] },
  })
  asyncHost.rt.warn = (...args) => { warnings.push(args) }
  t.after(() => asyncHost.dispose())
  asyncHost.rt.chatTail('s1')
  await waitFor(() => asyncHost.rt.chatTail('s1'))
  asyncHost.rt.emitSessionEvent('s1', botEvent(2, 'Second preview', 2000, 2))
  await new Promise(resolve => setTimeout(resolve, 60))
  await asyncHost.dispose()
  assert.equal(statSync(asyncShared).mode & 0o777, 0o755, 'async write must not chmod the symlink target directory')
  assert.equal(statSync(sharedOther).mode & 0o777, 0o644, 'startup sweep must not chmod files in the symlink target directory')
  assert.deepEqual(readdirSync(asyncShared).sort(), ['other.json'], 'async write must not write cache files through a symlinked chat-tails')
  assert.equal(lstatSync(join(asyncHome, 'chat-tails')).isSymbolicLink(), true, 'the link itself stays untouched')

  // 2. Sync exit flush: chat-tails is swapped for a link after the first write while a live write is queued.
  const syncHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-link-sync-'))
  const syncShared = mkdtempSync(join(tmpdir(), 'ds-bot-tail-link-shared-s-'))
  t.after(() => rmSync(syncHome, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(syncShared, { recursive: true, force: true, maxRetries: 5 }))
  chmodSync(syncShared, 0o755)
  let fillStatDone = false
  let releaseFlush
  const syncHost = makeHost({
    home: syncHome,
    bots: { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } },
    history: { s1: [botEvent(1, 'Initial', 1000, 1)] },
    statImpl: async () => {
      if (!fillStatDone) {
        fillStatDone = true
        return { revision: 'rev-1' }
      }
      await new Promise(resolve => { releaseFlush = resolve })
      return { revision: 'rev-2' }
    },
  })
  const syncDir = join(syncHome, 'chat-tails')
  syncHost.rt.chatTail('s1')
  await waitFor(() => syncHost.rt.chatTail('s1'))
  await waitFor(() => existsSync(join(syncDir, 'b1.json')))
  rmSync(syncDir, { recursive: true, force: true })
  symlinkSync(syncShared, syncDir, 'dir')
  syncHost.rt.emitSessionEvent('s1', botEvent(2, 'Sync exit flush', 2500, 2))
  await waitFor(() => releaseFlush !== undefined)
  const disposePromise = syncHost.dispose()
  releaseFlush()
  await disposePromise
  assert.equal(statSync(syncShared).mode & 0o777, 0o755, 'sync exit flush must not chmod the symlink target directory')
  assert.deepEqual(readdirSync(syncShared), [], 'sync exit flush must not write cache files through a symlinked chat-tails')

  // 3. Deleting a Bot must not remove same-named files from the symlink target.
  const delHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-link-del-'))
  const delShared = mkdtempSync(join(tmpdir(), 'ds-bot-tail-link-shared-d-'))
  t.after(() => rmSync(delHome, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(delShared, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(delShared, 'b1.json'), '{"unrelated":true}', 'utf8')
  writeFileSync(join(delShared, 'b1.json.123.abcd1234.tmp'), 'x', 'utf8')
  symlinkSync(delShared, join(delHome, 'chat-tails'), 'dir')
  const delHost = makeHost({
    home: delHome,
    bots: { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } },
    history: {},
  })
  t.after(() => delHost.dispose())
  await delHost.rt.deleteBot('b1')
  assert.deepEqual(readdirSync(delShared).sort(), ['b1.json', 'b1.json.123.abcd1234.tmp'], 'delete must not unlink files through a symlinked chat-tails')
})

test('stat retry that matches the saved revision never stamps inherited lastBotAt/latestTurn with a newer revision', async (t) => {
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const staleTail = {
    session: 's1',
    lastAt: 9000,
    preview: 'Rolled-back reply',
    lastBotAt: 9000,
    latestTurn: 12,
    revision: 'rev-old',
  }
  const history = { s1: [botEvent(1, 'Surviving earlier reply', 1500, 2)] }

  // 1. turn/end queued while unverified: the queued flush moves the log to rev-new after the retry matched rev-old.
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stat-expect-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(tailPath, JSON.stringify(staleTail), 'utf8')
  let currentRev = 'rev-old'
  const log1 = { s1: [...history.s1] }
  const host = makeHost({
    home,
    bots,
    history: log1,
    statImpl: async (_sessionId, calls) => {
      if (calls === 1) throw Object.assign(new Error('transient EIO'), { code: 'EIO' })
      return { revision: currentRev }
    },
  })
  // The flush writes the live prompt into the log, which moves it to rev-new.
  host.ctx.sessions = {
    async flush() {
      if (currentRev !== 'rev-new') log1.s1.push(userEvent(2, 'Fresh prompt', 3000, 3))
      currentRev = 'rev-new'
      return true
    },
  }
  t.after(() => host.dispose())

  assert.equal(host.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => host.statCalls >= 1)
  host.rt.emitSessionEvent('s1', userEvent(2, 'Fresh prompt', 3000, 3))
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-new', { timeoutMs: 3000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1',
    lastAt: 3000,
    preview: 'Fresh prompt',
    lastBotAt: 1500,
    latestTurn: 3,
    revision: 'rev-new',
  })
  assert.deepEqual(host.rt.chatTail('s1'), { lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3 })
  await host.dispose()

  // 2. No turn/end: the log advances between the matching retry and the backlog write.
  //    The backlog must be stamped with the verified rev-old, so restart still rebuilds.
  const home2 = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stat-expect2-'))
  t.after(() => rmSync(home2, { recursive: true, force: true, maxRetries: 5 }))
  const tailPath2 = join(home2, 'chat-tails', 'b1.json')
  mkdirSync(join(home2, 'chat-tails'), { recursive: true })
  writeFileSync(tailPath2, JSON.stringify(staleTail), 'utf8')
  const host2 = makeHost({
    home: home2,
    bots,
    history,
    statImpl: async (_sessionId, calls) => {
      if (calls === 1) throw Object.assign(new Error('transient EIO'), { code: 'EIO' })
      return { revision: calls === 2 ? 'rev-old' : 'rev-new' }
    },
  })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => host2.statCalls >= 1)
  host2.rt.emitSessionEvent('s1', userEvent(2, 'Fresh prompt', 3000, 3))
  await waitFor(() => JSON.parse(readFileSync(tailPath2, 'utf8')).preview === 'Fresh prompt', { timeoutMs: 3000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  const written = JSON.parse(readFileSync(tailPath2, 'utf8'))
  assert.notEqual(written.revision, 'rev-new', 'inherited fields verified against rev-old must not be stamped rev-new')
  assert.equal(written.revision, 'rev-old')
  await host2.dispose()

  const host3 = makeHost({ home: home2, bots, history: { s1: [botEvent(1, 'Surviving earlier reply', 1500, 2), userEvent(2, 'Fresh prompt', 3000, 3)] }, revisions: { s1: 'rev-new' } })
  t.after(() => host3.dispose())
  host3.rt.chatTail('s1')
  const rebuilt = await waitFor(() => (host3.rt.chatTail('s1')?.lastBotAt === 1500 ? host3.rt.chatTail('s1') : undefined))
  assert.deepEqual(rebuilt, { lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(host3.pageCalls, 1)
})

test('a write lease lost during an awaited fstat stops chmod on startup sweep and async write', { skip: process.platform === 'win32' }, async (t) => {
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const legacy = (prefix) => {
    const home = mkdtempSync(join(tmpdir(), prefix))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    const dir = join(home, 'chat-tails')
    const file = join(dir, 'b1.json')
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ session: 's1', lastAt: 1000, preview: 'Legacy' }), 'utf8')
    chmodSync(dir, 0o755)
    chmodSync(file, 0o644)
    return { home, dir, file }
  }

  // 1. Startup sweep paused on the directory fstat: the lease goes away, so the directory keeps its mode.
  const a = legacy('ds-bot-tail-lease-dirstat-')
  const leaseA = { valid: true, epoch: 1, serial: 1 }
  const pauseA = await pauseFileHandleStat(t, 1)
  const hostA = makeHost({ home: a.home, bots, history: {}, leaseState: leaseA })
  t.after(() => hostA.dispose())
  assert.ok(await waitFor(() => pauseA.paused), 'startup sweep must reach the directory fstat')
  leaseA.valid = false
  pauseA.release()
  await new Promise(resolve => setTimeout(resolve, 40))
  pauseA.restore()
  assert.equal(statSync(a.dir).mode & 0o777, 0o755, 'no fchmod on chat-tails after the lease was lost during fstat')
  assert.equal(statSync(a.file).mode & 0o777, 0o644, 'no fchmod on tail files after the lease was lost')
  await hostA.dispose()

  // 2. Startup sweep paused on a tail file fstat: the lease goes away, so that file keeps its mode.
  const b = legacy('ds-bot-tail-lease-filestat-')
  const leaseB = { valid: true, epoch: 1, serial: 1 }
  const pauseB = await pauseFileHandleStat(t, 2)
  const hostB = makeHost({ home: b.home, bots, history: {}, leaseState: leaseB })
  t.after(() => hostB.dispose())
  assert.ok(await waitFor(() => pauseB.paused), 'startup sweep must reach the tail file fstat')
  leaseB.valid = false
  pauseB.release()
  await new Promise(resolve => setTimeout(resolve, 40))
  pauseB.restore()
  assert.equal(statSync(b.file).mode & 0o777, 0o644, 'no fchmod on a tail file after the lease was lost during its fstat')
  await hostB.dispose()

  // 3. Async write paused on the directory fstat: the lease goes away, so no chmod and no new cache file.
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-lease-write-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const leaseC = { valid: true, epoch: 1, serial: 1 }
  const hostC = makeHost({ home, bots, history: { s1: [botEvent(1, 'First', 1000, 1)] }, leaseState: leaseC })
  t.after(() => hostC.dispose())
  const dir = join(home, 'chat-tails')
  const file = join(dir, 'b1.json')
  hostC.rt.chatTail('s1')
  await waitFor(() => existsSync(file))
  await new Promise(resolve => setTimeout(resolve, 20))
  chmodSync(dir, 0o755)
  const pauseC = await pauseFileHandleStat(t, 1)
  hostC.rt.emitSessionEvent('s1', botEvent(2, 'Second', 2000, 2))
  assert.ok(await waitFor(() => pauseC.paused), 'async write must reach the directory fstat')
  leaseC.valid = false
  pauseC.release()
  await new Promise(resolve => setTimeout(resolve, 40))
  pauseC.restore()
  assert.equal(statSync(dir).mode & 0o777, 0o755, 'async write must not fchmod chat-tails after the lease was lost')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).preview, 'First')
  assert.deepEqual(readdirSync(dir), ['b1.json'], 'async write must not create a temp file after the lease was lost')
})

test('a read-only host never calls sessions.flush for turn/end, only stats and reads pages', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-ro-flush-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = {
    b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] },
    b2: { id: 'b2', sessionId: 's2', name: 'Beta', segments: [] },
  }
  const tailDir = join(home, 'chat-tails')
  mkdirSync(tailDir, { recursive: true })
  writeFileSync(join(tailDir, 'b1.json'), JSON.stringify({ session: 's1', lastAt: 1500, preview: 'Cached', lastBotAt: 1500, latestTurn: 2, revision: 'rev-1' }), 'utf8')
  writeFileSync(join(tailDir, 'b2.json'), JSON.stringify({ session: 's2', lastAt: 1500, preview: 'Old', lastBotAt: 1500, latestTurn: 2, revision: 'rev-old' }), 'utf8')
  const before = { b1: readFileSync(join(tailDir, 'b1.json'), 'utf8'), b2: readFileSync(join(tailDir, 'b2.json'), 'utf8') }
  let releasePage
  const host = makeHost({
    home,
    bots,
    readOnly: true,
    history: {},
    statImpl: async (sessionId, calls) => {
      if (sessionId === 's1') return calls === 1 ? Promise.reject(Object.assign(new Error('transient EIO'), { code: 'EIO' })) : { revision: 'rev-1' }
      return { revision: 'rev-new' }
    },
    pageImpl: async ({ address }) => {
      if (address.sessionId === 's2') await new Promise(resolve => { releasePage = resolve })
      return { records: [{ event: botEvent(1, `Page for ${address.sessionId}`, 1500, 2) }], hasMore: false }
    },
  })
  let flushCalls = 0
  host.ctx.sessions = { async flush() { flushCalls += 1; return true } }
  t.after(() => host.dispose())

  // 1. turn/end while hydrate verification is pending: the verify retry must not flush.
  assert.equal(host.rt.chatTail('s1')?.preview, 'Cached')
  await waitFor(() => host.statCalls >= 1)
  host.rt.emitSessionEvent('s1', userEvent(2, 'Prompt', 3000, 3))
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  await waitFor(() => host.statCalls >= 2, { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 40))

  // 2. Files-only turn/end on a verified tail: no flush before the page read.
  host.rt.emitSessionEvent('s1', { type: 'deliverables/presented', seq: 4, time: 4000, data: { turn: 4, files: [{ path: '/tmp/a.pdf' }] } })
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 5, time: 4010, data: { turn: 4 } })
  await new Promise(resolve => setTimeout(resolve, 40))

  // 3. turn/end during a revision-mismatch rebuild: no flush when the rebuild publishes.
  assert.equal(host.rt.chatTail('s2')?.preview, 'Old')
  await waitFor(() => releasePage !== undefined)
  host.rt.emitSessionEvent('s2', userEvent(2, 'Prompt 2', 3000, 3))
  host.rt.emitSessionEvent('s2', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  releasePage()
  await waitFor(() => host.rt.chatTail('s2')?.preview === 'Prompt 2')
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.equal(flushCalls, 0, 'a read-only host must never call ctx.sessions.flush()')
  assert.ok(host.pageCalls >= 1, 'a read-only host still reads pages')
  assert.equal(readFileSync(join(tailDir, 'b1.json'), 'utf8'), before.b1)
  assert.equal(readFileSync(join(tailDir, 'b2.json'), 'utf8'), before.b2)
})

test('after a matching retry writes r1, a later turn/end that moves the log to r2 rebuilds instead of stamping inherited fields with r2', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-verified-rev-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailPath = join(home, 'chat-tails', 'b1.json')
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(tailPath, JSON.stringify({
    session: 's1', lastAt: 9000, preview: 'Rolled-back reply', lastBotAt: 9000, latestTurn: 12, revision: 'r1',
  }), 'utf8')
  let currentRev = 'r1'
  const history = { s1: [botEvent(1, 'Surviving earlier reply', 1500, 2)] }
  const host = makeHost({
    home,
    bots,
    history,
    statImpl: async (_sessionId, calls) => {
      if (calls === 1) throw Object.assign(new Error('transient EIO'), { code: 'EIO' })
      return { revision: currentRev }
    },
  })
  host.ctx.sessions = { async flush() { return true } }
  t.after(() => host.dispose())

  assert.equal(host.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => host.statCalls >= 1)
  host.rt.emitSessionEvent('s1', userEvent(2, 'Fresh prompt', 3000, 3))
  await waitFor(() => {
    const disk = JSON.parse(readFileSync(tailPath, 'utf8'))
    return disk.preview === 'Fresh prompt' && disk.revision === 'r1'
  }, { timeoutMs: 1000 })
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'r1', 'the matching retry stamps the verified r1')

  // The log moves to r2 (for example a rollback elsewhere), then a turn/end arrives.
  currentRev = 'r2'
  history.s1 = [botEvent(1, 'Surviving earlier reply', 1500, 2), userEvent(2, 'Fresh prompt', 3000, 3)]
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r2', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1',
    lastAt: 3000,
    preview: 'Fresh prompt',
    lastBotAt: 1500,
    latestTurn: 3,
    revision: 'r2',
  }, 'inherited lastBotAt/latestTurn verified against r1 must never be stamped r2')
  assert.deepEqual(host.rt.chatTail('s1'), { lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(host.pageCalls, 1, 'the r2 publish comes from one replaceStale rebuild')

  // Once rebuilt, nothing inherited is left: later turn/ends persist without another page scan.
  currentRev = 'r3'
  host.rt.emitSessionEvent('s1', botEvent(4, 'Reply', 4000, 3))
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 5, time: 4010, data: { turn: 3 } })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r3', { timeoutMs: 1000 })
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 4000, preview: 'Reply', lastBotAt: 4000, latestTurn: 3, revision: 'r3',
  })
  assert.equal(host.pageCalls, 1)
})

test('replaceStale keeps a turn/end flush request and the live preview across a failed page read', async (t) => {
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const staleTail = { session: 's1', lastAt: 9000, preview: 'Rolled-back reply', lastBotAt: 9000, latestTurn: 12, revision: 'rev-old' }
  const seed = (prefix) => {
    const home = mkdtempSync(join(tmpdir(), prefix))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    mkdirSync(join(home, 'chat-tails'), { recursive: true })
    const tailPath = join(home, 'chat-tails', 'b1.json')
    writeFileSync(tailPath, JSON.stringify(staleTail), 'utf8')
    return { home, tailPath }
  }

  // 1. turn/end during an in-flight replaceStale read must still flush before the publish.
  const one = seed('ds-bot-tail-stale-flush-')
  let rev1 = 'rev-new'
  let releasePage
  const host1 = makeHost({
    home: one.home,
    bots,
    history: {},
    statImpl: async () => ({ revision: rev1 }),
    pageImpl: async () => {
      await new Promise(resolve => { releasePage = resolve })
      return { records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }], hasMore: false }
    },
  })
  let flush1 = 0
  host1.ctx.sessions = { async flush() { flush1 += 1; rev1 = 'rev-flushed'; return true } }
  t.after(() => host1.dispose())
  assert.equal(host1.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => releasePage !== undefined)
  host1.rt.emitSessionEvent('s1', userEvent(2, 'Fresh prompt', 3000, 3))
  host1.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  releasePage()
  await waitFor(() => JSON.parse(readFileSync(one.tailPath, 'utf8')).revision === 'rev-flushed', { timeoutMs: 1000 })
  assert.equal(flush1, 1, 'turn/end during replaceStale must flush the session once')
  assert.deepEqual(JSON.parse(readFileSync(one.tailPath, 'utf8')), {
    session: 's1', lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3, revision: 'rev-flushed',
  })
  await host1.dispose()

  // 2. The replaceStale read fails while live events arrive; the retry keeps both the preview and the flush.
  const two = seed('ds-bot-tail-stale-fail-')
  let rev2 = 'rev-new'
  let releaseFail
  const host2 = makeHost({
    home: two.home,
    bots,
    history: {},
    statImpl: async () => ({ revision: rev2 }),
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        await new Promise(resolve => { releaseFail = resolve })
        throw new Error('transient read error')
      }
      return { records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }], hasMore: false }
    },
  })
  let flush2 = 0
  host2.ctx.sessions = { async flush() { flush2 += 1; rev2 = 'rev-flushed'; return true } }
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => releaseFail !== undefined)
  host2.rt.emitSessionEvent('s1', userEvent(2, 'Live prompt', 3000, 3))
  host2.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  releaseFail()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Live prompt')
  assert.equal(JSON.parse(readFileSync(two.tailPath, 'utf8')).revision, 'rev-old', 'a failed read publishes nothing')

  // Skip the 30s cooldown, then let chatTail() retry the rebuild.
  const realNow = Date.now
  Date.now = () => realNow.call(Date) + 31_000
  t.after(() => { Date.now = realNow })
  try {
    host2.rt.chatTail('s1')
    await waitFor(() => JSON.parse(readFileSync(two.tailPath, 'utf8')).revision === 'rev-flushed', { timeoutMs: 1000 })
  } finally {
    Date.now = realNow
  }
  assert.equal(host2.pageCalls, 2)
  assert.equal(flush2, 1, 'the retry must process the pending turn/end flush')
  assert.deepEqual(host2.rt.chatTail('s1'), { lastAt: 3000, preview: 'Live prompt', lastBotAt: 1500, latestTurn: 3 })
  assert.deepEqual(JSON.parse(readFileSync(two.tailPath, 'utf8')), {
    session: 's1', lastAt: 3000, preview: 'Live prompt', lastBotAt: 1500, latestTurn: 3, revision: 'rev-flushed',
  })
})

test('a chat-tails swap mid-operation stops the startup sweep chmod and the delete unlink in the new directory', { skip: process.platform === 'win32' }, async (t) => {
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }

  // 1. Startup sweep: chat-tails becomes a link right before a tail file is opened.
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-swap-sweep-'))
  const shared = mkdtempSync(join(tmpdir(), 'ds-bot-tail-swap-shared-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(shared, { recursive: true, force: true, maxRetries: 5 }))
  const dir = join(home, 'chat-tails')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'b1.json'), '{}', 'utf8')
  chmodSync(join(dir, 'b1.json'), 0o644)
  const sharedFile = join(shared, 'b1.json')
  writeFileSync(sharedFile, '{"unrelated":true}', 'utf8')
  chmodSync(sharedFile, 0o644)
  let swapped = false
  const restoreOpen = hookPromisesOpen(t, (path) => {
    if (swapped || path !== join(dir, 'b1.json')) return
    swapped = true
    renameSync(dir, `${dir}-moved`)
    symlinkSync(shared, dir, 'dir')
  })
  const sweepHost = makeHost({ home, bots, history: {}, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => sweepHost.dispose())
  await waitFor(() => swapped)
  await new Promise(resolve => setTimeout(resolve, 40))
  restoreOpen()
  assert.equal(swapped, true, 'the sweep must reach the tail file open')
  assert.equal(statSync(sharedFile).mode & 0o777, 0o644, 'the sweep must not fchmod a file in the swapped-in directory')
  await sweepHost.dispose()

  // 2. Delete: chat-tails becomes a link between the lease check and the unlink.
  const delHome = mkdtempSync(join(tmpdir(), 'ds-bot-tail-swap-del-'))
  const delShared = mkdtempSync(join(tmpdir(), 'ds-bot-tail-swap-del-shared-'))
  t.after(() => rmSync(delHome, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(delShared, { recursive: true, force: true, maxRetries: 5 }))
  const delDir = join(delHome, 'chat-tails')
  mkdirSync(delDir, { recursive: true })
  writeFileSync(join(delDir, 'b1.json'), '{}', 'utf8')
  writeFileSync(join(delShared, 'b1.json'), '{"unrelated":true}', 'utf8')
  writeFileSync(join(delShared, 'b1.json.123.abcd1234.tmp'), 'x', 'utf8')
  let armed = false
  const delHost = makeHost({
    home: delHome,
    bots,
    history: {},
    leaseState: { valid: true, epoch: 1, serial: 1 },
    onLeaseCheck: (context) => {
      if (!armed || context !== 'tail:b1') return
      armed = false
      renameSync(delDir, `${delDir}-moved`)
      symlinkSync(delShared, delDir, 'dir')
    },
  })
  t.after(() => delHost.dispose())
  await new Promise(resolve => setTimeout(resolve, 30))
  armed = true
  await delHost.rt.deleteBot('b1')
  assert.equal(armed, false, 'delete must check the lease')
  assert.deepEqual(readdirSync(delShared).sort(), ['b1.json', 'b1.json.123.abcd1234.tmp'], 'delete must not unlink files in the swapped-in directory')
})

test('a write lease lost during the temp file chmod never writes chat plaintext into the temp file', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-lease-chmod-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const lease = { valid: true, epoch: 1, serial: 1 }
  const host = makeHost({ home, bots, history: { s1: [botEvent(1, 'First', 1000, 1)] }, leaseState: lease })
  t.after(() => host.dispose())
  const dir = join(home, 'chat-tails')
  const file = join(dir, 'b1.json')
  host.rt.chatTail('s1')
  await waitFor(() => existsSync(file))
  await new Promise(resolve => setTimeout(resolve, 20))

  // The lease goes away while the temp file is being tightened, right before its contents are written.
  const probe = await fsPromises.open(fileURLToPath(import.meta.url), 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const realChmod = proto.chmod
  let hit = false
  proto.chmod = async function (...args) {
    if (!hit && fstatSync(this.fd).isFile()) {
      hit = true
      lease.valid = false
    }
    return realChmod.apply(this, args)
  }
  const restore = () => { proto.chmod = realChmod }
  t.after(restore)
  host.rt.emitSessionEvent('s1', botEvent(2, 'Secret plaintext reply', 2000, 2))
  assert.ok(await waitFor(() => hit), 'async write must reach the temp file chmod')
  await new Promise(resolve => setTimeout(resolve, 40))
  restore()
  for (const name of readdirSync(dir)) {
    assert.ok(!readFileSync(join(dir, name), 'utf8').includes('Secret plaintext reply'), `${name} must not hold chat plaintext written after the lease was lost`)
  }
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).preview, 'First')
})

test('startup permission sweep never chmods a tail file hard-linked to a file outside chat-tails', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-hardlink-'))
  const outside = mkdtempSync(join(tmpdir(), 'ds-bot-tail-hardlink-outside-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }))
  const dir = join(home, 'chat-tails')
  mkdirSync(dir, { recursive: true })
  const external = join(outside, 'shared.json')
  writeFileSync(external, '{"unrelated":true}', 'utf8')
  chmodSync(external, 0o644)
  linkSync(external, join(dir, 'b1.json'))
  writeFileSync(join(dir, 'b2.json'), JSON.stringify({ session: 's2', lastAt: 1000, preview: 'Legacy' }), 'utf8')
  chmodSync(join(dir, 'b2.json'), 0o644)
  const bots = {
    b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] },
    b2: { id: 'b2', sessionId: 's2', name: 'Beta', segments: [] },
  }
  const host = makeHost({ home, bots, history: {}, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => host.dispose())
  assert.ok(await waitFor(() => (statSync(join(dir, 'b2.json')).mode & 0o777) === 0o600), 'the sweep tightens a regular tail file')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(statSync(external).mode & 0o777, 0o644, 'the sweep must not fchmod a file hard-linked from outside chat-tails')
})

test('a failed sessions.flush keeps the pending turn/end flush for the next replaceStale retry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-flush-fail-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 9000, preview: 'Rolled-back reply', lastBotAt: 9000, latestTurn: 12, revision: 'rev-old' }), 'utf8')
  let rev = 'rev-new'
  let releaseFail
  const host = makeHost({
    home,
    bots,
    history: {},
    statImpl: async () => ({ revision: rev }),
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        await new Promise(resolve => { releaseFail = resolve })
        throw new Error('transient read error')
      }
      if (calls === 2) throw new Error('transient read error')
      return { records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }, { event: userEvent(2, 'Live prompt', 3000, 3) }], hasMore: false }
    },
  })
  let flushCalls = 0
  host.ctx.sessions = {
    async flush() {
      flushCalls += 1
      if (flushCalls === 1) throw new Error('flush EIO')
      rev = 'rev-flushed'
      return true
    },
  }
  t.after(() => host.dispose())
  assert.equal(host.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => releaseFail !== undefined)
  host.rt.emitSessionEvent('s1', userEvent(2, 'Live prompt', 3000, 3))
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  releaseFail()
  await new Promise(resolve => setTimeout(resolve, 30))

  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow.call(Date) + offset
  t.after(() => { Date.now = realNow })
  try {
    // Retry 1: the flush fails and the page read fails again.
    offset = 31_000
    host.rt.chatTail('s1')
    await waitFor(() => host.pageCalls >= 2, { timeoutMs: 1000 })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(flushCalls, 1)
    // Retry 2: the kept flush request runs again before the read.
    offset = 62_000
    host.rt.chatTail('s1')
    await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision !== 'rev-old', { timeoutMs: 1000 })
  } finally {
    Date.now = realNow
  }
  assert.equal(flushCalls, 2, 'a failed flush must stay pending for the next retry')
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 3000, preview: 'Live prompt', lastBotAt: 1500, latestTurn: 3, revision: 'rev-flushed',
  })
})

test('replaceStale keeps paging for the latest Bot reply when page one holds only user messages', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-split-botat-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 5000, preview: 'Old cache', lastBotAt: 5000, latestTurn: 2, revision: 'rev-old' }), 'utf8')
  const host = makeHost({
    home,
    bots,
    history: {},
    revisions: { s1: 'rev-new' },
    pageImpl: async ({ beforeSeq }) => (beforeSeq === undefined
      ? { records: [{ event: userEvent(61, 'Follow-up 1', 6100, 3) }, { event: userEvent(62, 'Follow-up 2', 6200, 3) }], hasMore: true }
      : { records: [{ event: botEvent(60, 'Earlier reply', 6000, 2) }], hasMore: false }),
  })
  t.after(() => host.dispose())
  assert.equal(host.rt.chatTail('s1')?.preview, 'Old cache')
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-new', { timeoutMs: 1000 })
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 6200, preview: 'Follow-up 2', lastBotAt: 6000, latestTurn: 3, revision: 'rev-new',
  })
  assert.equal(host.pageCalls, 2)
})

test('a replaceStale read that sees the log move from r2 to r3 rereads instead of stamping r2 fields with r3', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-read-drift-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 9000, preview: 'Old cache', lastBotAt: 9000, latestTurn: 12, revision: 'r1' }), 'utf8')
  let currentRev = 'r2'
  let releasePage
  const host = makeHost({
    home,
    bots,
    history: {},
    statImpl: async () => ({ revision: currentRev }),
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        await new Promise(resolve => { releasePage = resolve })
        return { records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }, { event: botEvent(2, 'Rolled-back reply', 5000, 4) }], hasMore: false }
      }
      return { records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }, { event: userEvent(3, 'Fresh prompt', 3000, 3) }], hasMore: false }
    },
  })
  t.after(() => host.dispose())
  assert.equal(host.rt.chatTail('s1')?.preview, 'Old cache')
  await waitFor(() => releasePage !== undefined)
  // While the r2 page is read, a live prompt arrives and the log rolls back to r3.
  host.rt.emitSessionEvent('s1', userEvent(3, 'Fresh prompt', 3000, 3))
  currentRev = 'r3'
  releasePage()
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r3', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3, revision: 'r3',
  }, 'r2 lastBotAt/latestTurn must never be stamped r3')
  assert.deepEqual(host.rt.chatTail('s1'), { lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(host.pageCalls, 2)
})

test('a cross-revision rebuild never merges live updates collected on the old revision', async (t) => {
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const cached = { session: 's1', lastAt: 1500, preview: 'Surviving earlier reply', lastBotAt: 1500, latestTurn: 2, revision: 'r1' }
  const seed = (prefix) => {
    const home = mkdtempSync(join(tmpdir(), prefix))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    mkdirSync(join(home, 'chat-tails'), { recursive: true })
    const tailPath = join(home, 'chat-tails', 'b1.json')
    writeFileSync(tailPath, JSON.stringify(cached), 'utf8')
    return { home, tailPath }
  }
  const history = { s1: [botEvent(1, 'Surviving earlier reply', 1500, 2)] }
  const rebuilt = { session: 's1', lastAt: 1500, preview: 'Surviving earlier reply', lastBotAt: 1500, latestTurn: 2, revision: 'r2' }

  // 1. Verified r1 tail: a live reply lands on r1, then the log rolls back to r2 and a turn/end rebuilds.
  const one = seed('ds-bot-tail-rollback-inherited-')
  let rev1 = 'r1'
  const host1 = makeHost({ home: one.home, bots, history, statImpl: async () => ({ revision: rev1 }) })
  host1.ctx.sessions = { async flush() { return true } }
  t.after(() => host1.dispose())
  assert.equal(host1.rt.chatTail('s1')?.preview, 'Surviving earlier reply')
  await waitFor(() => host1.statCalls >= 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  host1.rt.emitSessionEvent('s1', botEvent(2, 'Doomed reply', 5000, 3))
  await waitFor(() => JSON.parse(readFileSync(one.tailPath, 'utf8')).preview === 'Doomed reply', { timeoutMs: 1000 })
  rev1 = 'r2'
  host1.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 5010, data: {} })
  await waitFor(() => JSON.parse(readFileSync(one.tailPath, 'utf8')).revision === 'r2', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(one.tailPath, 'utf8')), rebuilt, 'live updates from r1 must not be merged into the r2 rebuild')
  await host1.dispose()

  // 2. Unverified tail: a live reply arrives while the stat retries, which then finds r2.
  const two = seed('ds-bot-tail-rollback-pending-')
  const host2 = makeHost({
    home: two.home,
    bots,
    history,
    statImpl: async (_sessionId, calls) => {
      if (calls === 1) throw Object.assign(new Error('transient EIO'), { code: 'EIO' })
      return { revision: 'r2' }
    },
  })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Surviving earlier reply')
  await waitFor(() => host2.statCalls >= 1)
  host2.rt.emitSessionEvent('s1', botEvent(2, 'Doomed reply', 5000, 3))
  await waitFor(() => JSON.parse(readFileSync(two.tailPath, 'utf8')).revision === 'r2', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(two.tailPath, 'utf8')), rebuilt, 'live updates from before the rebuild must not be merged')
})

test('P1 (drift rollback): live reply collected before a replaceStale reread drift never lands in the new revision', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-drift-overlay-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 1000, preview: 'Old', lastBotAt: 1000, latestTurn: 1, revision: 'r1' }), 'utf8')

  let currentRev = 'r2'
  let releasePage
  const host = makeHost({
    home,
    bots,
    history: {},
    statImpl: async () => ({ revision: currentRev }),
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        await new Promise(resolve => { releasePage = resolve })
        return { records: [{ event: botEvent(1, 'Surviving reply', 1500, 2) }, { event: botEvent(2, 'Rolled-back reply', 9000, 5) }], hasMore: false }
      }
      return { records: [{ event: botEvent(1, 'Surviving reply', 1500, 2) }], hasMore: false }
    },
  })
  t.after(() => host.dispose())
  assert.equal(host.rt.chatTail('s1')?.preview, 'Old')
  await waitFor(() => releasePage !== undefined)
  // Live reply arrives while reading r2, then log rolls back to r3 before statAfterRead.
  host.rt.emitSessionEvent('s1', botEvent(2, 'Rolled-back live reply', 9000, 5))
  currentRev = 'r3'
  releasePage()
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r3', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 1500, preview: 'Surviving reply', lastBotAt: 1500, latestTurn: 2, revision: 'r3',
  }, 'live updates collected before the r2->r3 drift must be dropped before merging r3')
  assert.deepEqual(host.rt.chatTail('s1'), { lastAt: 1500, preview: 'Surviving reply', lastBotAt: 1500, latestTurn: 2 })
  assert.equal(host.pageCalls, 2)
})

test('P2 (publish flush retry): a failed publish-stage flush keeps pendingFlush for cooldown retry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-publish-flush-retry-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 1000, preview: 'Old', lastBotAt: 1000, latestTurn: 1, revision: 'r1' }), 'utf8')

  let currentRev = 'r2'
  let releasePage
  let flushCalls = 0
  const log = { s1: [botEvent(1, 'Surviving reply', 1500, 2)] }
  const host = makeHost({
    home,
    bots,
    history: log,
    statImpl: async () => ({ revision: currentRev }),
    pageImpl: async (_args, calls) => {
      if (calls === 1) await new Promise(resolve => { releasePage = resolve })
      return { records: log.s1.map(event => ({ event })), hasMore: false }
    },
  })
  host.ctx.sessions = {
    async flush() {
      flushCalls += 1
      if (flushCalls === 1) return false
      if (currentRev !== 'r3') log.s1.push(userEvent(2, 'Fresh prompt', 3000, 3))
      currentRev = 'r3'
      return true
    },
  }
  t.after(() => host.dispose())
  assert.equal(host.rt.chatTail('s1')?.preview, 'Old')
  await waitFor(() => releasePage !== undefined)
  host.rt.emitSessionEvent('s1', userEvent(2, 'Fresh prompt', 3000, 3))
  host.rt.emitSessionEvent('s1', { type: 'turn/end', seq: 3, time: 3010, data: { turn: 3 } })
  releasePage()
  await waitFor(() => flushCalls >= 1, { timeoutMs: 1000 })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'Fresh prompt', { timeoutMs: 1000 })
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, undefined, 'failed flush writes without revision')

  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow.call(Date) + offset
  t.after(() => { Date.now = realNow })
  try {
    offset = 31_000
    host.rt.chatTail('s1')
    await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r3', { timeoutMs: 1000 })
  } finally {
    Date.now = realNow
  }
  assert.equal(flushCalls, 2, 'failed publish flush must be retried after cooldown')
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 3000, preview: 'Fresh prompt', lastBotAt: 1500, latestTurn: 3, revision: 'r3',
  })
})

test('P1 (cold read rollback): revision rollback between initial fillTail read and expectRevision check replaces stale r1 fields with r2', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-cold-rollback-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailPath = join(home, 'chat-tails', 'b1.json')

  // No saved tail file yet (initial cold fillTail, replaceStale: false).
  // stat #1 (before read) & #2 (after read) see r1; stat #3 (persistTail expectRevision) sees rollback r2!
  let statSeq = 0
  const host = makeHost({
    home,
    bots,
    history: {},
    statImpl: async () => {
      statSeq += 1
      return { revision: statSeq <= 2 ? 'r1' : 'r2' }
    },
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        return {
          records: [
            { event: botEvent(1, 'Surviving reply', 1500, 2) },
            { event: botEvent(2, 'Rolled-back newer reply', 9000, 5) },
          ],
          hasMore: false,
        }
      }
      return { records: [{ event: botEvent(1, 'Surviving reply', 1500, 2) }], hasMore: false }
    },
  })
  t.after(() => host.dispose())

  assert.equal(host.rt.chatTail('s1'), undefined)
  await waitFor(() => existsSync(tailPath) && JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r2', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 1500, preview: 'Surviving reply', lastBotAt: 1500, latestTurn: 2, revision: 'r2',
  }, 'rollback detected at expectRevision must replace r1 fields instead of merging them into r2')
  assert.deepEqual(host.rt.chatTail('s1'), { lastAt: 1500, preview: 'Surviving reply', lastBotAt: 1500, latestTurn: 2 })
  assert.equal(host.pageCalls, 2)
})

test('P1 (cold read drift rollback): cold fillTail that sees stat drift upgrades to replaceStale and drops r1 live reply', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-cold-drift-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailPath = join(home, 'chat-tails', 'b1.json')

  let currentRev = 'r1'
  let releasePage
  const host = makeHost({
    home,
    bots,
    history: {},
    statImpl: async () => ({ revision: currentRev }),
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        await new Promise(resolve => { releasePage = resolve })
        return {
          records: [
            { event: botEvent(1, 'Surviving reply', 1500, 2) },
            { event: botEvent(2, 'Rolled-back live reply', 9000, 5) },
          ],
          hasMore: false,
        }
      }
      return { records: [{ event: botEvent(1, 'Surviving reply', 1500, 2) }], hasMore: false }
    },
  })
  t.after(() => host.dispose())

  // Cold fillTail (replaceStale: false) starts on r1.
  assert.equal(host.rt.chatTail('s1'), undefined)
  await waitFor(() => releasePage !== undefined)
  // Live reply arrives on r1, then the log rolls back to r2 before statAfterRead.
  host.rt.emitSessionEvent('s1', { type: 'turn/start', seq: 2, time: 8900, data: { turn: 5 } })
  host.rt.emitSessionEvent('s1', botEvent(3, 'Rolled-back live reply', 9000, 5))
  currentRev = 'r2'
  releasePage()

  await waitFor(() => existsSync(tailPath) && JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r2', { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 1500, preview: 'Surviving reply', lastBotAt: 1500, latestTurn: 2, revision: 'r2',
  }, 'cold fillTail drift rollback must upgrade to replaceStale and drop r1 live reply')
  assert.deepEqual(host.rt.chatTail('s1'), { lastAt: 1500, preview: 'Surviving reply', lastBotAt: 1500, latestTurn: 2 })
  assert.equal(host.pageCalls, 2)
})

test('P2-1 (exit sync flush): flushPendingTailsSync skips snapshots whose expectRevision has not yet been verified', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-sync-expect-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailPath = join(home, 'chat-tails', 'b1.json')

  let statSeq = 0
  let releaseExpectStat
  const host = makeHost({
    home,
    bots,
    history: { s1: [botEvent(1, 'Rolled-back r1 reply', 9000, 5)] },
    statImpl: async () => {
      statSeq += 1
      if (statSeq <= 2) return { revision: 'r1' }
      await new Promise(resolve => { releaseExpectStat = resolve })
      return { revision: 'r2' }
    },
  })
  t.after(() => host.dispose())

  assert.equal(host.rt.chatTail('s1'), undefined)
  await waitFor(() => releaseExpectStat !== undefined, { timeoutMs: 1000 })

  // Host disposes while persistTail is still waiting on expectRevision verification (log already rolled back to r2).
  const disposePromise = host.dispose()
  assert.equal(existsSync(tailPath), false, 'sync exit flush must not commit an unverified expectRevision snapshot')
  releaseExpectStat()
  await disposePromise
  assert.equal(existsSync(tailPath), false, 'rolled-back snapshot must not be written after expectRevision mismatch')
})

test('P2-2 (cold read turn/end flush & no orphan overlay): cold fillTail flushes in-flight turn/end and expectRevision mismatch leaves no orphan staleLiveOverlays', async (t) => {
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }

  // 1. turn/end during a cold fillTail (replaceStale: false) must flush on publish.
  const home1 = mkdtempSync(join(tmpdir(), 'ds-bot-tail-cold-turnend-'))
  t.after(() => rmSync(home1, { recursive: true, force: true, maxRetries: 5 }))
  const tailPath1 = join(home1, 'chat-tails', 'b1.json')
  let rev1 = 'r1'
  let releasePage1
  let flushCalls1 = 0
  const host1 = makeHost({
    home: home1,
    bots,
    history: {},
    statImpl: async () => ({ revision: rev1 }),
    pageImpl: async () => {
      await new Promise(resolve => { releasePage1 = resolve })
      return { records: [{ event: botEvent(1, 'Initial reply', 1000, 1) }], hasMore: false }
    },
  })
  const session1 = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session1) {
        flushCalls1 += 1
        rev1 = 'r2'
      }
      return true
    },
  }
  t.after(() => host1.dispose())

  assert.equal(host1.rt.chatTail('s1'), undefined)
  await waitFor(() => releasePage1 !== undefined)
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session1, botEvent(2, 'Live reply during cold read', 2000, 2))
    fn(session1, { type: 'turn/end', seq: 3, time: 2010, data: { turn: 2 } })
  }
  releasePage1()
  await waitFor(() => existsSync(tailPath1) && JSON.parse(readFileSync(tailPath1, 'utf8')).revision === 'r2', { timeoutMs: 1000 })
  assert.equal(flushCalls1, 1, 'turn/end during cold fillTail must flush before stamping revision')
  assert.deepEqual(JSON.parse(readFileSync(tailPath1, 'utf8')), {
    session: 's1', lastAt: 2000, preview: 'Live reply during cold read', lastBotAt: 2000, latestTurn: 2, revision: 'r2',
  })
  await host1.dispose()

  // 2. expectRevision mismatch while a cold fillTail is in flight hands off flushSession without creating an orphan staleLiveOverlays entry.
  const home2 = mkdtempSync(join(tmpdir(), 'ds-bot-tail-orphan-overlay-'))
  t.after(() => rmSync(home2, { recursive: true, force: true, maxRetries: 5 }))
  const tailPath2 = join(home2, 'chat-tails', 'b1.json')
  let rev2 = 'r1'
  let statSeq2 = 0
  let releasePage2A
  let releaseExpectStat2
  let releasePage2B
  let flushCalls2 = 0
  const session2 = { id: 's1' }
  const host2 = makeHost({
    home: home2,
    bots,
    history: {},
    statImpl: async () => {
      statSeq2 += 1
      if (statSeq2 === 3) {
        await new Promise(resolve => { releaseExpectStat2 = resolve })
        return { revision: 'r2' }
      }
      return { revision: rev2 }
    },
    pageImpl: async (_args, calls) => {
      if (calls === 1) {
        await new Promise(resolve => { releasePage2A = resolve })
        return { records: [{ event: botEvent(1, 'Initial', 1000, 1) }], hasMore: false }
      }
      if (calls === 2) {
        await new Promise(resolve => { releasePage2B = resolve })
        return { records: [{ event: botEvent(1, 'Initial', 1000, 1) }], hasMore: false }
      }
      return { records: [{ event: botEvent(1, 'Surviving after rollback', 1500, 2) }], hasMore: false }
    },
  })
  host2.ctx.sessions = {
    async flush(target) {
      if (target === session2) {
        flushCalls2 += 1
        if (flushCalls2 === 1) rev2 = 'r3'
      }
      return true
    },
  }
  t.after(() => host2.dispose())

  // First cold read completes with an in-flight turn/end and pauses inside persistTail's expectRevision stat.
  assert.equal(host2.rt.chatTail('s1'), undefined)
  await waitFor(() => releasePage2A !== undefined)
  for (const fn of host2.ctx.listeners.get('session/event') ?? []) {
    fn(session2, { type: 'turn/end', seq: 2, time: 1010, data: { turn: 1 } })
  }
  releasePage2A()
  await waitFor(() => releaseExpectStat2 !== undefined, { timeoutMs: 1000 })

  // Trigger adopt -> starts a second cold fillTail (replaceStale: false) that pauses in pageImpl.
  rev2 = 'r2'
  host2.rt.triggerAdopted()
  assert.equal(host2.rt.chatTail('s1'), undefined)
  await waitFor(() => releasePage2B !== undefined, { timeoutMs: 1000 })

  // Release first persistTail's expectRevision stat -> sees r2 !== r1 while cold fillTail #2 is in flight.
  releaseExpectStat2()
  await new Promise(resolve => setTimeout(resolve, 20))
  // Now let cold fillTail #2 complete: it must flush session2 (advancing to r3) and leave no orphan overlay.
  releasePage2B()
  await waitFor(() => existsSync(tailPath2) && JSON.parse(readFileSync(tailPath2, 'utf8')).revision === 'r3', { timeoutMs: 1000 })
  assert.equal(flushCalls2, 1, 'handed-off flushSession from expectRevision mismatch must run when cold fillTail publishes')

  // Verify no orphan staleLiveOverlays was left behind: emit a live reply, then roll back via hydrate + replaceStale;
  // an orphan overlay would have captured this live reply and merged it back into the rolled-back r4 tail.
  for (const fn of host2.ctx.listeners.get('session/event') ?? []) {
    fn(session2, botEvent(9, 'Must not stick in orphan overlay', 9000, 9))
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath2, 'utf8')).preview === 'Must not stick in orphan overlay', { timeoutMs: 1000 })
  rev2 = 'r4'
  host2.rt.triggerAdopted()
  // Hydrate sees r3 !== r4 and triggers replaceStale rebuild; only the r4 log event should survive.
  host2.rt.chatTail('s1')
  await waitFor(() => JSON.parse(readFileSync(tailPath2, 'utf8')).revision === 'r4', { timeoutMs: 1000 })
  assert.deepEqual(JSON.parse(readFileSync(tailPath2, 'utf8')), {
    session: 's1', lastAt: 1500, preview: 'Surviving after rollback', lastBotAt: 1500, latestTurn: 2, revision: 'r4',
  })
})

test('P2-3 (inheritedTails rebuild flushes active session): cross-revision rebuild from live reply flushes active session before reading pages', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-inherited-flush-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const tailPath = join(home, 'chat-tails', 'b1.json')
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(tailPath, JSON.stringify({
    session: 's1', lastAt: 1000, preview: 'Old cached reply', lastBotAt: 1000, latestTurn: 1, revision: 'r1',
  }), 'utf8')

  let currentRev = 'r1'
  const history = { s1: [botEvent(1, 'Old cached reply', 1000, 1)] }
  const host = makeHost({
    home,
    bots,
    history,
    statImpl: async () => ({ revision: currentRev }),
  })
  const liveSession = { id: 's1' }
  let flushCalls = 0
  const sessionsSvc = Object.assign(new Map([['s1', liveSession]]), {
    async flush(target) {
      if (target === liveSession) {
        flushCalls += 1
        if (history.s1.length === 1) {
          history.s1 = [...history.s1, botEvent(2, 'Unflushed live reply', 3000, 2)]
        }
        currentRev = 'r3'
      }
      return true
    },
  })
  host.ctx.sessions = sessionsSvc
  const origGet = host.ctx.get
  host.ctx.get = name => (name === 'sessions' ? sessionsSvc : origGet(name))
  t.after(() => host.dispose())

  // Hydrate and verify against r1 -> sets inheritedTails('s1', { verifiedRevision: 'r1' }).
  assert.equal(host.rt.chatTail('s1')?.preview, 'Old cached reply')
  await waitFor(() => host.statCalls >= 1)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Log revision moved to r2 while a new live bot reply has not been flushed to disk yet.
  currentRev = 'r2'
  for (const fn of host.ctx.listeners.get('session/event') ?? []) {
    fn(liveSession, botEvent(2, 'Unflushed live reply', 3000, 2))
  }

  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'r3', { timeoutMs: 1000 })
  assert.ok(flushCalls >= 1, 'inheritedTails cross-revision rebuild must flush the active session before paging')
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1', lastAt: 3000, preview: 'Unflushed live reply', lastBotAt: 3000, latestTurn: 2, revision: 'r3',
  })
  assert.deepEqual(host.rt.chatTail('s1'), {
    lastAt: 3000, preview: 'Unflushed live reply', lastBotAt: 3000, latestTurn: 2,
  })
})

test('P3 (tightenExistingTails swap window): swapping chat-tails to an empty dir during dir chmod does not mark tailPermsTightened done', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-tighten-swap-'))
  const emptySwap = mkdtempSync(join(tmpdir(), 'ds-bot-tail-tighten-empty-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.after(() => rmSync(emptySwap, { recursive: true, force: true, maxRetries: 5 }))

  const dir = join(home, 'chat-tails')
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o755)
  const looseFile = join(dir, 'b2.json')
  writeFileSync(looseFile, JSON.stringify({ session: 's2', lastAt: 1000, preview: 'Loose' }), 'utf8')
  chmodSync(looseFile, 0o644)

  const bots = {
    b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] },
    b2: { id: 'b2', sessionId: 's2', name: 'Beta', segments: [] },
  }

  const probe = await fsPromises.open(fileURLToPath(import.meta.url), 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const realChmod = proto.chmod
  let swapped = false
  proto.chmod = async function (...args) {
    const res = await realChmod.apply(this, args)
    if (!swapped && fstatSync(this.fd).isDirectory()) {
      swapped = true
      renameSync(dir, `${dir}-moved`)
      renameSync(emptySwap, dir)
    }
    return res
  }
  const restore = () => { proto.chmod = realChmod }
  t.after(restore)

  const host = makeHost({
    home,
    bots,
    history: { s1: [botEvent(1, 'Trigger write', 2000, 1)] },
    leaseState: { valid: true, epoch: 1, serial: 1 },
  })
  t.after(() => host.dispose())

  await waitFor(() => swapped, { timeoutMs: 1000 })
  await new Promise(resolve => setTimeout(resolve, 40))
  restore()

  // Put the original chat-tails directory (still holding loose 0o644 b2.json) back in place.
  rmSync(dir, { recursive: true, force: true })
  renameSync(`${dir}-moved`, dir)
  assert.equal(statSync(looseFile).mode & 0o777, 0o644, 'b2.json should still be 0o644 before retry sweep')

  // Next write calls scheduleTailPermsTighten(); since the interrupted sweep must NOT have set
  // tailPermsTightened = true, the retry sweep now tightens b2.json to 0o600.
  host.rt.chatTail('s1')
  await waitFor(() => existsSync(join(dir, 'b1.json')), { timeoutMs: 1000 })
  assert.ok(
    await waitFor(() => (statSync(looseFile).mode & 0o777) === 0o600, { timeoutMs: 1000 }),
    'tightenExistingTails must not mark done when directory changed during chmod before readdir',
  )
})

test('R8 P1 (migrateOwnChatTail race): an in-flight cold fillTail started during rt.save() cannot wipe the migrated carried preview on revision drift', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-migrate-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  let freshRevision = 'r0'
  let releaseColdPage
  const coldPageStarted = new Promise(resolve => {
    const releasePromise = new Promise(res => { releaseColdPage = res })
    t._coldPage = { notifyStarted: resolve, waitRelease: () => releasePromise }
  })

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const host = makeHost({
    home,
    bots,
    history: {
      s1: [
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 9 } },
        botEvent(2, 'Carry this preview', 5000, 9),
      ],
      's-fresh': [],
    },
    statImpl: async (id) => ({ revision: id === 's-fresh' ? freshRevision : 'r-old' }),
    pageImpl: async (args) => {
      const id = args.address.sessionId
      if (id === 's-fresh') {
        t._coldPage.notifyStarted()
        await t._coldPage.waitRelease()
      }
      const events = id === 's1'
        ? [
            { type: 'turn/start', seq: 1, time: 1000, data: { turn: 9 } },
            botEvent(2, 'Carry this preview', 5000, 9),
          ]
        : []
      return { records: events.map(event => ({ event })), hasMore: false }
    },
  })
  t.after(() => host.dispose())

  host.rt.chatTail('s1')
  await waitFor(() => host.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  const origSave = host.rt.save
  let saveIntercepted = false
  host.rt.save = async (...args) => {
    if (!saveIntercepted && host.rt.chatOf('b1') === 's-fresh') {
      saveIntercepted = true
      // Client poll hits chatTail('s-fresh') while rt.save() is still awaiting,
      // launching a cold fillTail('s-fresh') before migrateOwnChatTail runs.
      host.rt.chatTail('s-fresh')
      await coldPageStarted
    }
    return origSave(...args)
  }

  host.rt.resolveAgent = async () => { throw Object.assign(new Error('Session not found'), { code: 'session/not-found' }) }
  host.rt.desiredModel = async () => undefined
  host.rt.resolveModel = async () => undefined
  host.rt.defaultModel = async () => undefined
  host.rt.sessionModelScope = async () => undefined
  host.rt.applyModel = async () => {}

  const result = await host.rt.recoverMissingSession('b1', 's1')
  assert.equal(result.recovered, true)
  assert.equal(result.sessionId, 's-fresh')
  assert.equal(saveIntercepted, true)

  // Post-switch metadata bumps s-fresh revision, then the pre-migration cold fillTail resumes.
  freshRevision = 'r1'
  releaseColdPage()
  await new Promise(resolve => setTimeout(resolve, 60))

  assert.deepEqual(host.rt.chatTail('s-fresh'), {
    lastAt: 5000,
    preview: 'Carry this preview',
    lastBotAt: 5000,
    carried: true,
  })
  const persisted = await waitFor(() => {
    const data = JSON.parse(readFileSync(tailPath, 'utf8'))
    return data.session === 's-fresh' ? data : undefined
  })
  assert.equal(persisted.preview, 'Carry this preview')
  assert.equal(persisted.carried, true)
})

test('dispose during post-rename tail cleanup does not clobber the persisted revision (#4213)', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-dispose-race-'))
  let host1
  let host2
  let releaseClose
  let restoreOpen
  // Single ordered teardown so a mid-test failure always unblocks closeGate and restores
  // fsPromises.open BEFORE awaiting host1.dispose() and removing home.
  t.after(async () => {
    try {
      releaseClose?.()
      restoreOpen?.()
    } finally {
      try {
        await host2?.dispose()
      } finally {
        try {
          await host1?.dispose()
        } finally {
          rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
        }
      }
    }
  })

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-msg' }
  const history = { s1: [botEvent(1, 'Initial', 1000, 1)] }
  host1 = makeHost({ home, bots, history, revisions })

  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  const session = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session) revisions.s1 = 'rev-turn-end'
      return true
    },
  }
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, botEvent(2, 'Reply before turn/end', 2000, 2))
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'Reply before turn/end')

  // Pause the dir handle's close() after `turn/end` renames the updated tail file
  // onto disk so disposeChatTails() runs while persistTail() is still in its post-rename cleanup.
  let closePaused = false
  const closeGate = new Promise(resolve => { releaseClose = resolve })
  const realOpen = fsPromises.open
  fsPromises.open = async (...args) => {
    const handle = await realOpen(...args)
    const realClose = handle.close.bind(handle)
    handle.close = async () => {
      if (!closePaused && existsSync(tailPath)) {
        try {
          if (JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-turn-end') {
            closePaused = true
            await closeGate
          }
        } catch { /* ignore transient parse */ }
      }
      return realClose()
    }
    return handle
  }
  syncBuiltinESMExports()
  restoreOpen = () => {
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  }

  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, { type: 'turn/end', seq: 3, time: 2010, data: { turn: 2 } })
  }
  assert.equal(await waitFor(() => closePaused), true, 'expected post-rename guard.close() to pause')

  const inoBeforeDispose = statSync(tailPath).ino
  const disposing = host1.dispose()
  releaseClose()
  await disposing
  restoreOpen()

  assert.equal(statSync(tailPath).ino, inoBeforeDispose, 'disposeChatTails() must not redundantly rewrite the already-renamed tail file')
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-turn-end')

  host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-turn-end' } })
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Reply before turn/end')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)
})

test('dispose while writeTailTemp is awaiting close preserves the already-resolved revision (#4213)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-dispose-temp-'))
  let host1
  let host2
  let releaseClose
  let restoreOpen
  t.after(async () => {
    try {
      releaseClose?.()
      restoreOpen?.()
    } finally {
      try {
        await host2?.dispose()
      } finally {
        try {
          await host1?.dispose()
        } finally {
          rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
        }
      }
    }
  })

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-msg' }
  const history = { s1: [botEvent(1, 'Initial', 1000, 1)] }
  host1 = makeHost({ home, bots, history, revisions })

  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  const session = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session) revisions.s1 = 'rev-turn-end'
      return true
    },
  }
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, botEvent(2, 'Reply before turn/end', 2000, 2))
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'Reply before turn/end')

  // Pause the temp-file handle close() after statSessionRevision() resolved 'rev-turn-end'
  // (works on both POSIX and Windows), then trigger synchronous shutdown flush.
  let closePaused = false
  const closeGate = new Promise(resolve => { releaseClose = resolve })
  const realOpen = fsPromises.open
  fsPromises.open = async (path, ...args) => {
    const handle = await realOpen(path, ...args)
    if (String(path).endsWith('.tmp')) {
      const realClose = handle.close.bind(handle)
      handle.close = async () => {
        if (!closePaused && revisions.s1 === 'rev-turn-end') {
          closePaused = true
          await closeGate
        }
        return realClose()
      }
    }
    return handle
  }
  syncBuiltinESMExports()
  restoreOpen = () => {
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  }

  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, { type: 'turn/end', seq: 3, time: 2010, data: { turn: 2 } })
  }
  assert.equal(await waitFor(() => closePaused), true, 'expected writeTailTemp handle.close() to pause')

  const disposing = host1.dispose()
  releaseClose()
  await disposing
  restoreOpen()

  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-turn-end')

  host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-turn-end' } })
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Reply before turn/end')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)
})
