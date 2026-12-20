// Falsifiable regression tests for #3759:
// `delivery.js` must bound activation and flush stages using the shared `boundedDispatchStage`
// primitive, NEVER silently skip slow MCP capability preparation before message injection
// (delegating single-flight coalescing, config/secret keying, and per-MCP timeout isolation
// to `capabilities.js` as the single source of truth), expose visible `Preparing tools`
// status via `turns.js` while waiting, release session leases cleanly with zero
// unhandledRejections, keep `dsh-adapter.js` note identity scanning incremental, and emit
// redacted per-stage timing diagnostics on timeout or slow sends.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { boundedDispatchStage, dispatchStageTimeout, formatDispatchTimings, positiveTimeoutMs, safeDispatchErrorCode } from '../src/host/dispatch-stage.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installLedger } from '../src/host/ledger.js'
import { roomResult } from '../src/host/room-message.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { install as installSessionPool } from '../src/host/session-pool.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTurns } from '../src/host/turns.js'
import { fakeContext } from './fake-ctx.js'
import { afterRound } from './relay-rows.js'

const tempDirs = []
const cleanups = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-3759-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

function makeFakeAgent(id) {
  const followups = []
  const steers = []
  const notes = []
  return {
    id,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [] },
    followups,
    steers,
    notes,
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { steers.push({ msg, opts }) },
    appendNote(msg, opts) { notes.push({ msg, opts }) },
    async whenIdle() {},
  }
}

function makeHarness(tag, overrides = {}) {
  const home = makeHome(tag)
  const agents = new Map([
    ['dm-a', makeFakeAgent('dm-a')],
    ['dm-b', makeFakeAgent('dm-b')],
    ['gb', makeFakeAgent('gb')],
  ])
  const warns = []
  const flushes = []
  const leaseState = {
    acquired: 0,
    released: 0,
    active: new Map(),
  }
  const ctxListeners = new Map()
  const effects = []
  const ctx = {
    get: name => (name === 'agents' ? agents : undefined),
    sessions: {
      flush: overrides.flush ?? (async (session) => {
        flushes.push(session?.id)
        return true
      }),
    },
    on: (name, fn) => {
      let set = ctxListeners.get(name)
      if (!set) ctxListeners.set(name, set = new Set())
      set.add(fn)
      return () => { set.delete(fn) }
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  const emitCtx = (name, ...args) => {
    for (const fn of Array.from(ctxListeners.get(name) ?? [])) fn(...args)
  }
  const disposeEffects = () => {
    while (effects.length > 0) effects.pop()()
  }
  cleanups.push(disposeEffects)
  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b'],
        sessions: { a: 'ga', b: 'gb' },
      },
    },
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const withSessionLease = overrides.withSessionLease ?? (async (sessionId, fn) => {
    leaseState.acquired += 1
    leaseState.active.set(sessionId, (leaseState.active.get(sessionId) ?? 0) + 1)
    if (overrides.leaseDelayMs) await delay(overrides.leaseDelayMs)
    try {
      return await fn()
    } finally {
      leaseState.released += 1
      const next = (leaseState.active.get(sessionId) ?? 1) - 1
      if (next <= 0) leaseState.active.delete(sessionId)
      else leaseState.active.set(sessionId, next)
    }
  })
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: (...args) => { warns.push(format(...args)) },
    redactSecrets: text => String(text).replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-[hidden]'),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['dm-a', 'a'], ['dm-b', 'b']]),
    groupOwners: new Map([['ga', { roomId: 'r1', botId: 'a' }], ['gb', { roomId: 'r1', botId: 'b' }]]),
    selfOf: sid => (sid === 'dm-a' || sid === 'ga' ? 'a' : sid === 'dm-b' || sid === 'gb' ? 'b' : undefined),
    isBotSession: sid => ['dm-a', 'dm-b', 'ga', 'gb'].includes(sid),
    withSessionLease,
    ensureCapabilities: overrides.ensureCapabilities ?? (async () => {}),
    resolveAgent: overrides.resolveAgent ?? (async (id) => {
      const agent = agents.get(id)
      if (!agent) throw Object.assign(new Error(`Session ${id} not found`), { code: 'session/not-found' })
      return agent
    }),
    ...overrides.rt,
  }
  if (overrides.withSessionLifecycle) installSessionLifecycle(rt)
  if (overrides.withTurns) installTurns(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => { await rt.ledger?.flush?.() })
  return { rt, ctx, state, agents, warns, flushes, leaseState, emitCtx, disposeEffects }
}

function trackUnhandledRejections() {
  const rejections = []
  const onRejection = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  cleanups.push(() => { process.off('unhandledRejection', onRejection) })
  return rejections
}

async function waitWithin(promise, maxMs, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${maxMs}ms: ${label}`)), maxMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitUntil(check, maxMs, label) {
  const deadline = performance.now() + maxMs
  while (!check()) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out after ${maxMs}ms: ${label}`)
    }
    await delay(5)
  }
}

// Windows CI runners amplify filesystem durability costs far beyond Linux/macOS: every
// `fsync`/`rename`/`unlink` a ledger append or SQLite transaction performs is scanned by
// Defender, so a cold ledger book plus SQLite transaction costs hundreds of milliseconds
// to >1s on a loaded shard (and short timers can slip >400ms). `waitWithin` budgets must
// stay falsifiable upper bounds on the DISPATCH contract (a broken bound hangs forever or
// hits the 30s production default), never tight fits around platform I/O noise, so Windows
// budgets carry explicit slack on top of the logic-cost headroom.
const IS_WINDOWS_CI = process.platform === 'win32'
const WINDOWS_IO_SLACK_MS = IS_WINDOWS_CI ? 4000 : 0
const withIoSlack = (budgetMs) => budgetMs + WINDOWS_IO_SLACK_MS

test('Issue #3759 (no silent MCP degrade + visible status): delivery waits for MCP preparation, exposes tool=capabilities without hardcoded English note, notifies live feed, clears cleanly, and logs redacted stage timings', async () => {
  const unhandled = trackUnhandledRejections()
  const capEntered = Promise.withResolvers()
  const capRelease = Promise.withResolvers()
  let toolsReady = false
  let toolsReadyAtInjection = false
  let ensureCalls = 0
  let liveNotifications = 0
  let receivedSilentOpt
  let rtRef
  const { rt, agents, warns, flushes, leaseState } = makeHarness('wake-wait-visible', {
    withTurns: true,
    ensureCapabilities: async (sid, opts) => {
      ensureCalls += 1
      receivedSilentOpt = opts?.silent
      const end = opts?.silent === true ? undefined : rtRef.beginPreparing?.(sid)
      try {
        capEntered.resolve()
        await capRelease.promise
        toolsReady = true
      } finally {
        end?.()
      }
    },
    rt: {
      deliverySlowLogMs: 25,
      notifyLive: () => { liveNotifications += 1 },
    },
  })
  rtRef = rt
  const origFollowup = agents.get('gb').followup.bind(agents.get('gb'))
  agents.get('gb').followup = (msg, opts) => {
    toolsReadyAtInjection = toolsReady
    return origFollowup(msg, opts)
  }

  const secretBody = 'PRIVATE_USER_BODY_DO_NOT_LOG sk-testplaceholder123456'
  let settled = false
  const pending = rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-wait-wake',
    text: secretBody,
  }).then((id) => {
    settled = true
    return id
  })

  await waitWithin(capEntered.promise, 500, 'ensureCapabilities must start')
  // Wait long enough that an old short degrade timer would have fired; delivery must NOT skip MCP.
  await delay(60)
  assert.equal(settled, false, 'delivery must NOT silently skip MCP preparation before tools are ready')
  assert.equal(agents.get('gb').followups.length, 0, 'message must not be injected while MCP tools are still mounting')

  // Existing work/activity views must show visible preparation status without hardcoded English note,
  // and live feed must have been notified immediately on entry.
  assert.equal(receivedSilentOpt, undefined)
  assert.equal(liveNotifications, 1, 'beginPreparing must push a live feed update on start')
  assert.equal(rt.activityView().b, 'working')
  assert.equal(rt.workView().b?.tool, 'capabilities')
  assert.equal(rt.workView().b?.note, undefined, 'host must not hardcode English note on capabilities work entry')
  assert.equal(rt.workView().b?.roomId, 'r1')
  assert.equal(rt.roomWorkView().r1?.[0]?.botId, 'b')
  assert.equal(rt.roomWorkView().r1?.[0]?.tool, 'capabilities')
  assert.equal(rt.roomWorkView().r1?.[0]?.note, undefined)

  capRelease.resolve()
  const exchangeId = await waitWithin(pending, withIoSlack(500), 'delivery must finish once MCP tools are ready')

  assert.equal(exchangeId, 'ex-wait-wake')
  assert.equal(ensureCalls, 1)
  assert.equal(toolsReadyAtInjection, true, 'MCP tools must be ready BEFORE message injection')
  assert.equal(agents.get('gb').followups.length, 1)
  assert.equal(agents.get('gb').followups[0].msg.source.exchangeId, 'ex-wait-wake')
  assert.deepEqual(flushes, ['gb'])
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1)
  assert.equal(leaseState.active.size, 0)

  // Preparation status must be cleared immediately once preparation finishes, notifying live feed.
  assert.equal(liveNotifications, 2, 'endPreparing must push a live feed update on clear')
  assert.equal(rt.activityView().b, undefined)
  assert.equal(rt.workView().b, undefined)
  assert.equal(rt.roomWorkView().r1, undefined)

  const stageLog = warns.find(line =>
    line.includes('leaseMs=')
    && line.includes('capabilitiesMs=')
    && line.includes('resolveAgentMs=')
    && line.includes('injectMs=')
    && line.includes('flushMs='))
  assert.ok(stageLog, `expected per-stage timing breakdown log, got:\n${warns.join('\n')}`)
  assert.ok(stageLog.includes('sessionId=gb') && stageLog.includes('messageId=ex-wait-wake'))
  assert.equal(stageLog.includes('timedOut='), false, 'healthy wait must not report a stage timeout')
  for (const line of warns) {
    assert.equal(line.includes('PRIVATE_USER_BODY_DO_NOT_LOG'), false)
    assert.equal(line.includes('sk-testplaceholder123456'), false)
  }

  // Zero-wake silent note fallback must pass silent: true and NOT flash Preparing tools in work/activity views.
  const silentEntered = Promise.withResolvers()
  const silentRelease = Promise.withResolvers()
  let silentOptSeen
  let silentLiveNotifies = 0
  let silentRtRef
  const hSilent = makeHarness('wake-false-no-flash', {
    withTurns: true,
    ensureCapabilities: async (sid, opts) => {
      silentOptSeen = opts?.visible
      const end = opts?.visible === true ? silentRtRef.beginPreparing?.(sid) : undefined
      try {
        silentEntered.resolve()
        await silentRelease.promise
      } finally {
        end?.()
      }
    },
    rt: {
      notifyLive: () => { silentLiveNotifies += 1 },
    },
  })
  silentRtRef = hSilent.rt
  const silentPending = hSilent.rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'note',
    wake: false,
    exchangeId: 'ex-silent-no-flash',
    text: 'Silent context note',
  })
  await waitWithin(silentEntered.promise, withIoSlack(500), 'silent fallback ensureCapabilities started')
  assert.notEqual(silentOptSeen, true, 'wake:false fallback must NOT opt into visible preparing status')
  assert.equal(silentLiveNotifies, 0, 'wake:false must not notify live feed for preparing')
  assert.equal(hSilent.rt.activityView().b, undefined, 'wake:false must not mark Bot working')
  assert.equal(hSilent.rt.workView().b, undefined, 'wake:false must not show Preparing tools')
  silentRelease.resolve()
  await waitWithin(silentPending, withIoSlack(500), 'silent fallback finished')
  assert.equal(hSilent.agents.get('dm-b').notes.length, 1)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (turns.beginPreparing live notifications): notifies live feed on entry, release, releaseBot, and forgetSessionTurn with ref-counting', async () => {
  let liveNotifies = 0
  const { rt } = makeHarness('turns-begin-preparing-notify', {
    withTurns: true,
    rt: {
      notifyLive: () => { liveNotifies += 1 },
    },
  })

  // First caller adds preparing entry -> notifies once; second overlapping caller keeps entry -> no extra notify.
  const end1 = rt.beginPreparing('dm-b')
  assert.equal(liveNotifies, 1)
  assert.equal(rt.workView().b?.tool, 'capabilities')
  assert.equal(rt.workView().b?.note, undefined)
  assert.equal(rt.activityView().b, 'working')

  const end2 = rt.beginPreparing('dm-b')
  assert.equal(liveNotifies, 1, 'overlapping caller without note change must not spam notifyLive')

  // First release decrements refcount from 2 to 1 -> entry stays active, no clear notify yet.
  end1()
  assert.equal(liveNotifies, 1)
  assert.equal(rt.workView().b?.tool, 'capabilities')

  // Duplicate release is a no-op.
  end1()
  assert.equal(liveNotifies, 1)

  // Final release removes entry -> notifies once and clears views.
  end2()
  assert.equal(liveNotifies, 2)
  assert.equal(rt.workView().b, undefined)
  assert.equal(rt.activityView().b, undefined)

  // forgetSessionTurn notifies only when an active preparing entry was actually deleted.
  rt.forgetSessionTurn('dm-b')
  assert.equal(liveNotifies, 2, 'forgetSessionTurn without preparing entry must not notify')
  const endForgotten = rt.beginPreparing('dm-b')
  assert.equal(liveNotifies, 3)
  rt.forgetSessionTurn('dm-b')
  assert.equal(liveNotifies, 4, 'forgetSessionTurn deleting active preparing entry must notifyLive')
  assert.equal(rt.workView().b, undefined)
  endForgotten()
  assert.equal(liveNotifies, 4, 'stale release after forgetSessionTurn must not double-notify')

  // releaseBot notifies only when an active preparing entry was actually deleted.
  await rt.releaseBot('b', ['dm-b'])
  assert.equal(liveNotifies, 4, 'releaseBot without preparing entry must not notify')
  const endReleased = rt.beginPreparing('dm-b')
  assert.equal(liveNotifies, 5)
  await rt.releaseBot('b', ['dm-b'])
  assert.equal(liveNotifies, 6, 'releaseBot deleting active preparing entry must notifyLive')
  assert.equal(rt.workView().b, undefined)
  endReleased()
  assert.equal(liveNotifies, 6, 'stale release after releaseBot must not double-notify')

  // P2-A: DM preparation takes priority over a concurrent group room preparation on the same Bot.
  const endGroupPrep = rt.beginPreparing('gb')
  assert.equal(rt.workView().b?.roomId, 'r1')
  assert.equal(rt.workView().b?.tool, 'capabilities')
  const endDmPrep = rt.beginPreparing('dm-b')
  assert.equal(rt.workView().b?.roomId, undefined, 'DM preparation must override group entry in workView')
  assert.equal(rt.workView().b?.tool, 'capabilities')
  endDmPrep()
  assert.equal(rt.workView().b?.roomId, 'r1', 'releasing DM preparation restores remaining group entry')
  endGroupPrep()
  assert.equal(rt.workView().b, undefined)
})

test('Issue #3759 (single capabilities source of truth): real capabilities.js coalesces concurrent deliveries, isolates hung MCPs on their own timeout without skipping healthy MCPs, and clears Preparing tools', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('real-cap-single-source')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    revision: 1,
    bots: {
      a: { id: 'a', sessionId: 'dm-a', name: 'Chief', role: 'Main', instructions: '', capabilities: [], createdAt: 1 },
      b: { id: 'b', sessionId: 'dm-b', name: 'Writer', role: '', instructions: '', capabilities: ['mcp-healthy', 'mcp-hung'], createdAt: 1 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' }, admin: 'a', mode: 'everyone' },
    },
    capabilities: {
      items: {
        'mcp-healthy': {
          name: 'mcp-healthy',
          kind: 'mcp',
          transport: 'streamable-http',
          url: 'https://healthy.invalid/mcp',
          headers: { Authorization: 'Bearer ok', 'X-Trace': '1' },
          approved: true,
          createdBy: 'a',
          createdAt: 1,
          updatedAt: 1,
        },
        'mcp-hung': {
          name: 'mcp-hung',
          kind: 'mcp',
          transport: 'streamable-http',
          url: 'https://hung.invalid/mcp',
          headers: {},
          approved: true,
          createdBy: 'a',
          createdAt: 1,
          updatedAt: 1,
        },
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const healthyStarted = Promise.withResolvers()
  const releaseHealthy = Promise.withResolvers()
  const releaseHung = Promise.withResolvers()
  let healthyMountStarts = 0
  let hungMountStarts = 0
  const mcpPlugin = { name: 'mcp-client', apply() {} }
  const ctx = fakeContext({ services: { loader: { import: async () => mcpPlugin } } })
  const agent = makeFakeAgent('gb')
  agent.ctx = {
    tools: { register: () => () => {} },
    extend(meta) { return Object.assign(Object.create(this), meta) },
    effect: () => () => {},
    plugin(_plugin, config) {
      if (config?.serverName === 'mcp-hung') {
        hungMountStarts += 1
        return { await: () => releaseHung.promise, dispose: () => {} }
      }
      healthyMountStarts += 1
      healthyStarted.resolve()
      return { await: () => releaseHealthy.promise, dispose: () => {} }
    },
  }
  const origGet = ctx.get?.bind(ctx)
  ctx.agents = new Map()
  ctx.get = name => (name === 'agents' ? ctx.agents : (name === 'loader' ? { import: async () => mcpPlugin } : origGet?.(name)))
  ctx.sessions = { ...ctx.sessions, flush: async () => true }

  const warns = []
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  cleanups.push(async () => {
    releaseHealthy.resolve()
    releaseHung.resolve()
    await ctx.dispose()
  })
  rt.warn = (...args) => { warns.push(format(...args)) }
  rt.capabilityEnsureTimeoutMs = 120
  let liveNotifies = 0
  let firstLiveNotify = Promise.withResolvers()
  const origNotifyLive = rt.notifyLive
  rt.notifyLive = () => {
    liveNotifies += 1
    firstLiveNotify.resolve()
    origNotifyLive?.()
  }
  const zeroCapEntered = Promise.withResolvers()
  const zeroCapRelease = Promise.withResolvers()
  const zeroCapAgent = makeFakeAgent('dm-a')
  rt.resolveAgent = async (sid) => {
    if (sid === 'gb') {
      ctx.agents.set('gb', agent)
      return agent
    }
    if (sid === 'dm-a') {
      zeroCapEntered.resolve()
      await zeroCapRelease.promise
      return zeroCapAgent
    }
    return makeFakeAgent(sid)
  }
  await rt.load()
  await rt.loadSecrets()

  // Cold-activating a zero-capability Bot (`a`) must NEVER flash preparing status or notifyLive.
  const zeroDelivery = rt.deliver({ fromId: 'b', toId: 'a', sessionId: 'dm-a', role: 'request', exchangeId: 'ex-zero-cap', text: 'hello zero-cap' })
  await waitWithin(zeroCapEntered.promise, withIoSlack(1000), 'zero-cap cold activation started')
  assert.equal(rt.workView().a, undefined, 'zero-capability Bot cold activation must not expose capabilities work')
  assert.equal(rt.activityView().a, undefined, 'zero-capability Bot cold activation must not mark working')
  assert.equal(liveNotifies, 0, 'zero-capability Bot cold activation must not trigger preparing notifyLive')
  zeroCapRelease.resolve()
  await waitWithin(zeroDelivery, withIoSlack(500), 'zero-cap delivery settled')
  assert.equal(zeroCapAgent.followups.length, 1)
  assert.equal(liveNotifies, 0)

  // Two concurrent deliveries to cold `gb` coalesce onto ONE capabilities.js preparation.
  const d1 = rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-ssot-1', text: 'first' })
  const d2 = rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-ssot-2', text: 'second' })
  await waitWithin(Promise.all([healthyStarted.promise, firstLiveNotify.promise]), 1000, 'healthy MCP mount and foreground preparing status start')

  assert.equal(rt.roomWorkView().r1?.[0]?.botId, 'b')
  assert.equal(rt.roomWorkView().r1?.[0]?.tool, 'capabilities')
  assert.equal(rt.roomWorkView().r1?.[0]?.note, undefined, 'capabilities preparation must omit hardcoded English note')
  assert.ok(liveNotifies >= 1, 'real capabilities.js preparation must trigger notifyLive on entry')

  // Let healthy MCP finish well within capabilityEnsureTimeoutMs; hung MCP hits 120ms and is isolated.
  releaseHealthy.resolve()
  await waitWithin(Promise.all([d1, d2]), withIoSlack(1500), 'concurrent deliveries settle after per-MCP timeout isolation')

  assert.equal(healthyMountStarts, 1, 'concurrent deliveries must coalesce single-flight inside capabilities.js')
  assert.equal(hungMountStarts, 1)
  assert.equal(rt.capabilityStatusesView().b['mcp-healthy']?.state, 'ready', 'healthy MCP must be ready before delivery completes')
  assert.equal(rt.capabilityStatusesView().b['mcp-hung']?.state, 'connecting', 'hung sibling stays isolated')
  assert.equal(agent.followups.length, 2)
  assert.equal(rt.workView().b, undefined, 'Preparing tools clears after settlement')
  assert.equal(rt.roomWorkView().r1, undefined)
  assert.ok(liveNotifies >= 2, 'real capabilities.js preparation must trigger notifyLive on settlement')
  assert.ok(warns.some(line => line.includes('capability mount for gb did not finish within 120ms')), `expected capabilities.js timeout warning, got:\n${warns.join('\n')}`)

  // Reordering distinct HTTP headers does not spuriously invalidate capabilities.js's canonical key
  // or re-stall behind the already-timed-out hung sibling.
  rt.state.capabilities.items['mcp-healthy'] = {
    ...rt.state.capabilities.items['mcp-healthy'],
    headers: { 'X-Trace': '1', Authorization: 'Bearer ok' },
  }
  const t3 = performance.now()
  await waitWithin(
    rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-ssot-3', text: 'third' }),
    withIoSlack(500),
    'follow-up delivery reuses retained capabilities.js preparation without re-waiting',
  )
  assert.ok(performance.now() - t3 < 100, 'retained capabilities.js preparation must not re-wait for already timed-out hung MCP')
  assert.equal(healthyMountStarts, 1, 'reordered distinct HTTP headers must not trigger duplicate mount')
  assert.equal(hungMountStarts, 1)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (ensureCapabilities failure): error propagates with delivered=false, clears Preparing tools, releases lease, and leaks no secrets', async () => {
  const unhandled = trackUnhandledRejections()
  const { rt, agents, leaseState } = makeHarness('cap-error', {
    withTurns: true,
    ensureCapabilities: async () => {
      await delay(15)
      throw Object.assign(new Error('capability boom sk-testleaked987654'), { code: 'ECONNRESET' })
    },
  })

  await assert.rejects(
    () => rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'request',
      exchangeId: 'ex-cap-err',
      text: 'Do not inject after capability error',
    }),
    err => err?.code === 'ECONNRESET' && err?.delivered === false,
  )
  assert.equal(agents.get('dm-b').followups.length, 0)
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1)
  assert.equal(leaseState.active.size, 0)
  assert.equal(rt.activityView().b, undefined, 'Preparing tools must clear on error')
  assert.equal(rt.workView().b, undefined, 'workView Preparing tools must clear on error')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (fast path): healthy ensureCapabilities adds zero regression delay and emits zero warnings for both wake: true and wake: false', async () => {
  const unhandled = trackUnhandledRejections()

  // Phase 1 — correctness contract on REAL exchange roles (ledgered): both delivery modes
  // inject exactly once, leases release cleanly, and a healthy fast path emits ZERO warnings.
  let calls = 0
  const { rt, agents, warns, leaseState } = makeHarness('fast-path', {
    ensureCapabilities: async () => { calls += 1 },
    rt: {
      deliverySlowLogMs: 500,
    },
  })

  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-fast-wake',
    text: 'Fast wake delivery',
  })
  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'note',
    wake: false,
    exchangeId: 'ex-fast-silent',
    text: 'Fast silent delivery',
  })

  assert.equal(calls, 2)
  assert.equal(agents.get('dm-b').followups.length, 1)
  assert.equal(agents.get('dm-b').notes.length, 1)
  assert.equal(leaseState.acquired, 2)
  assert.equal(leaseState.released, 2)
  assert.equal(leaseState.active.size, 0)
  assert.deepEqual(warns, [], `fast path must emit zero warnings, got:\n${warns.join('\n')}`)

  // Phase 2 — fast path never hits any dispatch stage timeout.
  let timingCapCalls = 0
  const timing = makeHarness('fast-path-timing', {
    ensureCapabilities: async () => { timingCapCalls += 1 },
    rt: {
      deliverySlowLogMs: 1,
    },
  })
  await timing.rt.deliver({
    fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-fast-t1', text: 'timing wake',
  })
  await timing.rt.deliver({
    fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'note', wake: false, exchangeId: 'ex-fast-t2', text: 'timing silent',
  })
  assert.ok(timingCapCalls >= 1, 'capabilities work must have run for real')
  assert.equal(timing.agents.get('dm-b').followups.length, 1, 'request delivery must complete through the capabilities stage')
  assert.equal(timing.agents.get('dm-b').notes.length, 1, 'silent note delivery must complete through the capabilities stage')
  assert.equal(timing.leaseState.acquired, 2)
  assert.equal(timing.leaseState.released, 2)
  assert.equal(timing.leaseState.active.size, 0)
  assert.equal(
    timing.warns.some(line => line.includes('delivery dispatch stages') && line.includes('timedOut=')),
    false,
    `no dispatch stage may time out on the fast path, got:\n${timing.warns.join('\n')}`,
  )

  // Phase 3 — wall-clock regression proof WITHOUT filesystem noise: the `update` role is not
  // an exchange role, so these deliveries skip the ledger entirely and measure pure in-memory
  // dispatch.
  const perf = makeHarness('fast-path-perf', {
    ensureCapabilities: async () => {},
    rt: {
      deliverySlowLogMs: 500,
    },
  })
  const samples = []
  for (let i = 0; i < 25; i += 1) {
    const started = performance.now()
    await perf.rt.deliver({
      fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'update', exchangeId: `ex-fast-p${i}`, text: 'perf probe',
    })
    samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a - b)
  const medianMs = samples[Math.floor(samples.length / 2)]
  assert.ok(
    medianMs < 20,
    `fast-path median delivery must be pure microtask work (zero regression delay), got median ${medianMs.toFixed(1)}ms over [${samples.map(ms => Math.round(ms)).join(',')}]`,
  )
  assert.deepEqual(perf.warns, [], `perf-probe fast path must emit zero warnings, got:\n${perf.warns.join('\n')}`)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (slow non-timeout path): emits per-stage timing breakdown including leaseMs when total duration exceeds slow threshold', async () => {
  const unhandled = trackUnhandledRejections()
  const { rt, warns, leaseState } = makeHarness('slow-non-timeout', {
    leaseDelayMs: 20,
    ensureCapabilities: async () => { await delay(35) },
    rt: {
      deliverySlowLogMs: 40,
    },
  })

  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-slow-ok',
    text: 'SLOW_BODY_MUST_NOT_LEAK',
  })

  assert.equal(leaseState.active.size, 0)
  assert.equal(warns.some(line => line.includes('stage=capabilities')), false, 'must not emit degradation warning when capabilities finished in time')
  const stageLog = warns.find(line =>
    line.includes('leaseMs=')
    && line.includes('capabilitiesMs=')
    && line.includes('resolveAgentMs=')
    && line.includes('injectMs=')
    && line.includes('flushMs='))
  assert.ok(stageLog, `expected slow-delivery stage breakdown log, got:\n${warns.join('\n')}`)
  assert.equal(stageLog.includes('timedOut='), false, 'non-timeout slow log must not report timedOut')
  assert.equal(stageLog.includes('SLOW_BODY_MUST_NOT_LEAK'), false)
  const leaseMatch = /leaseMs=(\d+)/.exec(stageLog)
  const capMatch = /capabilitiesMs=(\d+)/.exec(stageLog)
  assert.ok(leaseMatch && Number(leaseMatch[1]) >= 10, `expected measurable leaseMs in ${stageLog}`)
  assert.ok(capMatch && Number(capMatch[1]) >= 25, `expected measurable capabilitiesMs in ${stageLog}`)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (strict stage timeouts): resolveAgent and flush timeouts release lease cleanly, preserve error.delivered, and prevent unhandledRejection', async () => {
  const unhandled = trackUnhandledRejections()

  // 1. resolveAgent hangs -> rejects with coordination/dispatch-timeout, delivered=false, lease released.
  const resolveLate = Promise.withResolvers()
  const h1 = makeHarness('resolve-timeout', {
    withTurns: true,
    resolveAgent: async () => {
      await resolveLate.promise
      throw new TypeError('late resolve rejection PRIVATE_RESOLVE_TEXT')
    },
    rt: {
      dispatchActivationTimeoutMs: 40,
    },
  })
  await assert.rejects(
    () => waitWithin(
      h1.rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-resolve-to',
        text: 'Resolve hang',
      }),
      withIoSlack(500),
      'hung resolveAgent must time out',
    ),
    (err) => {
      assert.equal(err.code, 'coordination/dispatch-timeout')
      assert.equal(err.stage, 'session activation')
      assert.equal(err.delivered, false)
      return true
    },
  )
  assert.equal(h1.leaseState.acquired, 1)
  assert.equal(h1.leaseState.released, 1)
  assert.equal(h1.leaseState.active.size, 0)
  assert.equal(h1.rt.workView().b, undefined, 'Preparing tools must clear on resolveAgent timeout')
  assert.equal(h1.rt.activityView().b, undefined)
  assert.ok(h1.warns.some(line => line.includes('resolveAgentMs=') && line.includes('timedOut=session activation')))
  resolveLate.resolve()
  await delay(30)
  assert.ok(
    h1.warns.some(line => line.includes('background') && line.includes('session activation') && line.includes('errorCode=TypeError')),
    `expected structured errorCode=TypeError for late resolve rejection, got:\n${h1.warns.join('\n')}`,
  )
  assert.equal(h1.warns.some(line => line.includes('PRIVATE_RESOLVE_TEXT')), false)

  // 2. flush hangs after enqueue -> rejects with coordination/dispatch-timeout, delivered=true, lease released.
  const flushLate = Promise.withResolvers()
  const h2 = makeHarness('flush-timeout', {
    flush: async () => {
      await flushLate.promise
      throw Object.assign(new Error('late flush rejection PRIVATE_FLUSH_TEXT'), { code: 'EIO' })
    },
    rt: {
      dispatchFlushTimeoutMs: 40,
    },
  })
  await assert.rejects(
    () => waitWithin(
      h2.rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-flush-to',
        text: 'Flush hang',
      }),
      withIoSlack(500),
      'hung flush must time out',
    ),
    (err) => {
      assert.equal(err.code, 'coordination/dispatch-timeout')
      assert.equal(err.stage, 'session flush')
      assert.equal(err.delivered, true, 'message was already enqueued before flush timed out')
      return true
    },
  )
  assert.equal(h2.agents.get('dm-b').followups.length, 1)
  assert.equal(h2.leaseState.acquired, 1)
  assert.equal(h2.leaseState.released, 1)
  assert.equal(h2.leaseState.active.size, 0)
  assert.ok(h2.warns.some(line => line.includes('flushMs=') && line.includes('timedOut=session flush')))
  flushLate.resolve()
  await delay(30)
  assert.ok(
    h2.warns.some(line => line.includes('background') && line.includes('session flush') && line.includes('errorCode=EIO')),
    `expected structured errorCode=EIO for late flush rejection, got:\n${h2.warns.join('\n')}`,
  )
  assert.equal(h2.warns.some(line => line.includes('PRIVATE_FLUSH_TEXT')), false)

  assert.deepEqual(unhandled, [], 'late rejections from timed-out resolveAgent/flush must never be unhandled')
})

test('Issue #3759 (shouldEnqueue guard): cancelled delivery after capabilities preparation still skips enqueue, clears Preparing tools, and releases lease', async () => {
  const unhandled = trackUnhandledRejections()
  const { rt, agents, flushes, leaseState } = makeHarness('should-enqueue-false', {
    withTurns: true,
    ensureCapabilities: async () => { await delay(25) },
  })

  const id = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      roomId: 'r1',
      role: 'room',
      exchangeId: 'ex-skip-after-prep',
      text: 'Cancelled while capabilities prepared',
      shouldEnqueue: () => false,
    }),
    500,
    'cancelled delivery after capability wait must finish cleanly',
  )

  assert.equal(id, 'ex-skip-after-prep')
  assert.equal(agents.get('gb').followups.length, 0)
  assert.equal(flushes.length, 0)
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1)
  assert.equal(leaseState.active.size, 0)
  assert.equal(rt.workView().b, undefined)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (delivery visible registration): wake:true registers beginVisibleCapabilities before resolveAgent, wake:false skips it, and activation timeout releases it', async () => {
  const unhandled = trackUnhandledRejections()
  const events = []
  const h1 = makeHarness('visible-ordering', {
    resolveAgent: async (sid) => {
      events.push(`resolveAgent:${sid}`)
      return makeFakeAgent(sid)
    },
    ensureCapabilities: async (sid, opts) => {
      events.push(`ensureCapabilities:${sid}:visible=${Boolean(opts?.visible)}`)
    },
    rt: {
      beginVisibleCapabilities: (sid) => {
        events.push(`beginVisible:${sid}`)
        return () => { events.push(`endVisible:${sid}`) }
      },
    },
  })

  await h1.rt.deliver({
    fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-vis-wake', text: 'wake',
  })
  assert.deepEqual(events, [
    'beginVisible:dm-b',
    'resolveAgent:dm-b',
    'ensureCapabilities:dm-b:visible=true',
    'endVisible:dm-b',
  ])

  events.length = 0
  await h1.rt.deliver({
    fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'note', wake: false, exchangeId: 'ex-vis-silent', text: 'silent',
  })
  assert.deepEqual(events, [
    'resolveAgent:dm-b',
    'ensureCapabilities:dm-b:visible=false',
  ])

  const timeoutEvents = []
  const late = Promise.withResolvers()
  const h2 = makeHarness('visible-timeout-release', {
    resolveAgent: async (sid) => {
      timeoutEvents.push(`resolveAgent:${sid}`)
      await late.promise
      return makeFakeAgent(sid)
    },
    rt: {
      dispatchActivationTimeoutMs: 35,
      beginVisibleCapabilities: (sid) => {
        timeoutEvents.push(`beginVisible:${sid}`)
        return () => { timeoutEvents.push(`endVisible:${sid}`) }
      },
    },
  })
  await assert.rejects(
    () => h2.rt.deliver({
      fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-vis-to', text: 'timeout',
    }),
    err => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session activation',
  )
  assert.deepEqual(timeoutEvents, ['beginVisible:dm-b', 'resolveAgent:dm-b', 'endVisible:dm-b'])
  late.resolve()
  await delay(20)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (real session-pool lease): real withSessionLease releases activeLeases cleanly after slow capabilities and strict timeouts', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('real-session-pool')
  const dmAgent = makeFakeAgent('dm-b')
  const effects = []
  const ctx = {
    get: () => undefined,
    sessions: { flush: async () => true },
    sessionController: {
      resolveAgent: async id => (id === 'dm-b' ? { agent: dmAgent } : { error: { code: 'session/not-found', message: 'missing' } }),
    },
    on: () => () => {},
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  cleanups.push(() => { while (effects.length > 0) effects.pop()() })

  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const warns = []
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: (...args) => { warns.push(format(...args)) },
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    ensureCapabilities: async () => { await delay(30) },
    dispatchFlushTimeoutMs: 40,
  }
  installSessionPool(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => { await rt.ledger?.flush?.() })

  // 1. Slow capability wait injects and releases the real session-pool lease cleanly.
  await waitWithin(
    rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-pool-1', text: 'hello' }),
    withIoSlack(500),
    'delivery with real session-pool must complete cleanly',
  )
  assert.equal(dmAgent.followups.length, 1)
  assert.equal(rt.sessionPoolStats().activeLeases, 0, 'real session-pool lease must be released after capability wait')
  assert.deepEqual(rt.sessionPoolStats().activeLeaseIds, [])

  // 2. Strict flush timeout inside real session-pool lease also releases the lease.
  ctx.sessions.flush = () => new Promise(() => {})
  await assert.rejects(
    () => waitWithin(
      rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-pool-2', text: 'flush hang' }),
      withIoSlack(500),
      'flush timeout with real session-pool must reject promptly',
    ),
    err => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session flush' && err?.delivered === true,
  )
  assert.equal(rt.sessionPoolStats().activeLeases, 0, 'real session-pool lease must be released after flush timeout')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (wake: false with real dsh-adapter dispatchNote): falsifiably bounds hanging resolveAgent and flush, persists notes, logs timeouts, and contains late rejections', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('real-dispatch-note')
  const effects = []
  const agentsMap = new Map()
  const coldAgent = makeFakeAgent('dm-b')
  coldAgent.capabilities = { zeroWakeNote: true, idempotency: true }
  const warns = []
  let resolveAgentCalls = 0
  let flushCalls = 0
  const resolveLate = Promise.withResolvers()
  const flushLate = Promise.withResolvers()
  const ctx = {
    get: name => (name === 'agents' ? agentsMap : undefined),
    sessionController: { capabilities: { zeroWakeNote: true, idempotency: true } },
    sessions: { flush: async () => true },
    on: () => () => {},
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  cleanups.push(() => { while (effects.length > 0) effects.pop()() })

  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: (...args) => { warns.push(format(...args)) },
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['dm-a', 'a'], ['dm-b', 'b']]),
    resolveAgent: async () => {
      resolveAgentCalls += 1
      await resolveLate.promise
      throw Object.assign(
        new Error('cold resolve secret sk-testnote123456 PRIVATE_NOTE_ACT_BODY'),
        { code: 'ETIMEDOUT' },
      )
    },
    dispatchActivationTimeoutMs: 40,
    dispatchFlushTimeoutMs: 40,
  }
  installCoordDb(rt)
  installAdapter(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => {
    await rt.ledger?.flush?.()
    rt.coordDb?.close?.()
  })

  // 1. Hanging cold resolveAgent during dispatchNote actually invokes rt.resolveAgent, times out,
  //    logs a structured timeout warning, and still persists the note in coordDb.
  const id1 = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'note',
      wake: false,
      exchangeId: 'ex-note-act-hang',
      text: 'Silent note during cold activation hang',
    }),
    withIoSlack(500),
    'wake:false dispatchNote must bound hanging resolveAgent',
  )
  assert.equal(id1, 'ex-note-act-hang')
  assert.equal(resolveAgentCalls, 1, 'dshCapabilities().zeroWakeNote must be true so rt.resolveAgent is genuinely invoked')
  const inboxAfterAct = rt.coordDb.listInbox('fg:b', { includeNotes: true })
  assert.ok(
    inboxAfterAct.some(row => row.kind === 'note' && row.dedupKey === 'ex-note-act-hang'),
    `expected note ex-note-act-hang persisted in coordDb inbox, got: ${JSON.stringify(inboxAfterAct)}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote stage timed out')
      && line.includes('stage=session activation')
      && line.includes('sessionId=dm-b')
      && line.includes('idempotencyKey=ex-note-act-hang')
      && line.includes('queuedInDb=true')),
    `expected structured dispatchNote activation timeout warning, got:\n${warns.join('\n')}`,
  )

  // 2. Hanging flush after live appendNote during dispatchNote actually invokes flush, times out,
  //    logs a structured timeout warning, and persists the note in coordDb + live agent.
  agentsMap.set('dm-b', coldAgent)
  ctx.sessions.flush = async () => {
    flushCalls += 1
    await flushLate.promise
    throw new TypeError('late note flush secret sk-testflush654321 PRIVATE_NOTE_FLUSH_BODY')
  }
  const id2 = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'note',
      wake: false,
      exchangeId: 'ex-note-flush-hang',
      text: 'Silent note during flush hang',
    }),
    withIoSlack(500),
    'wake:false dispatchNote must bound hanging flush',
  )
  assert.equal(id2, 'ex-note-flush-hang')
  assert.equal(flushCalls, 1, 'ctx.sessions.flush must genuinely be invoked')
  assert.equal(coldAgent.notes.length, 1)
  const inboxAfterFlush = rt.coordDb.listInbox('fg:b', { includeNotes: true })
  assert.ok(
    inboxAfterFlush.some(row => row.kind === 'note' && row.dedupKey === 'ex-note-flush-hang'),
    `expected note ex-note-flush-hang persisted in coordDb inbox, got: ${JSON.stringify(inboxAfterFlush)}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote stage timed out')
      && line.includes('stage=session flush')
      && line.includes('sessionId=dm-b')
      && line.includes('idempotencyKey=ex-note-flush-hang')),
    `expected structured dispatchNote flush timeout warning, got:\n${warns.join('\n')}`,
  )

  // 3. Trigger late rejections on BOTH deferreds after timeout -> zero unhandledRejection,
  //    structured errorCode warnings emitted, and zero secret/body leakage.
  resolveLate.resolve()
  flushLate.resolve()
  await delay(40)
  assert.deepEqual(unhandled, [], 'late rejections from timed-out dispatchNote stages must never be unhandled')
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote late stage failure')
      && line.includes('stage=session activation')
      && line.includes('idempotencyKey=ex-note-act-hang')
      && line.includes('errorCode=ETIMEDOUT')),
    `expected structured late activation failure warning, got:\n${warns.join('\n')}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote late stage failure')
      && line.includes('stage=session flush')
      && line.includes('idempotencyKey=ex-note-flush-hang')
      && line.includes('errorCode=TypeError')),
    `expected structured late flush failure warning, got:\n${warns.join('\n')}`,
  )
  for (const line of warns) {
    assert.equal(line.includes('sk-testnote123456'), false)
    assert.equal(line.includes('PRIVATE_NOTE_ACT_BODY'), false)
    assert.equal(line.includes('sk-testflush654321'), false)
    assert.equal(line.includes('PRIVATE_NOTE_FLUSH_BODY'), false)
  }
})

test('Issue #3759 (incremental note identity cache): dsh-adapter scans only delta events on pre-step and invalidates cleanly on reset, release, archive, and part rollover', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('incremental-note-cache')
  const effects = []
  const listeners = new Map()
  const agentsMap = new Map()
  const ctx = {
    get: name => (name === 'agents' ? agentsMap : undefined),
    sessionController: { capabilities: { zeroWakeNote: false, idempotency: false } },
    sessions: { flush: async () => true },
    on: (name, fn) => {
      let list = listeners.get(name)
      if (!list) listeners.set(name, list = [])
      list.push(fn)
      return () => {
        const idx = list.indexOf(fn)
        if (idx !== -1) list.splice(idx, 1)
      }
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  cleanups.push(() => { while (effects.length > 0) effects.pop()() })
  const emitCtx = (name, payload) => {
    const fns = listeners.get(name)
    if (!fns) return
    for (const fn of fns.slice()) fn(payload)
  }
  const runPreStep = async (agent, messages = [{ source: { kind: 'user' } }]) => {
    const hook = listeners.get('agent/pre-step')?.[0]
    assert.ok(hook, 'dsh-adapter must register agent/pre-step hook')
    return hook({ agent, step: 1, messages }, async () => ({ kind: 'enter', messages }))
  }

  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: () => {},
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['dm-a', 'a'], ['dm-b', 'b']]),
    selfOf: sid => (sid === 'dm-a' ? 'a' : sid === 'dm-b' ? 'b' : undefined),
    resolveAgent: async id => agentsMap.get(id),
  }
  installSessionLifecycle(rt)
  installCoordDb(rt)
  installAdapter(rt)
  cleanups.push(() => { rt.coordDb?.close?.() })

  // Prototype-backed Session matching real DSH `Session` (`seq` + `eventAt` + prototype `snapshotEvents`).
  class FastSeqSession {
    constructor(id, log) {
      this.id = id
      this._log = log
      this.eventAtReads = 0
      this.snapshotCalls = 0
    }
    get seq() { return this._log.length }
    eventAt(index) {
      this.eventAtReads += 1
      return this._log[index]
    }
    snapshotEvents() {
      this.snapshotCalls += 1
      return [...this._log]
    }
  }

  const log = Array.from({ length: 1000 }, (_, i) => ({ seq: i, type: 'assistant/message', data: { message: { content: [] } } }))
  const session = new FastSeqSession('dm-b', log)
  const agent = {
    id: 'dm-b',
    status: 'running',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  agentsMap.set('dm-b', agent)

  const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'b', sessionId: 'dm-b' })
  rt.coordDb.receiveMessage({
    workId: fgWork.workId,
    kind: 'note',
    dedupKey: 'note-inc-1',
    dshIdempotencyKey: 'note-inc-1',
    bodyPreview: 'Pending incremental note',
    payload: { renderedText: 'Pending incremental note' },
    wake: false,
  })

  // 1. First pre-step scans the initial 1000 events once via `eventAt` without calling `snapshotEvents()`.
  const d1 = await runPreStep(agent)
  assert.equal(d1.messages.length, 2, 'unread note must be prepended on step 1')
  assert.equal(session.snapshotCalls, 0, 'fast seq/eventAt path must avoid O(N) snapshotEvents() copies')
  assert.ok(session.eventAtReads >= 1000 && session.eventAtReads <= 1010, `initial scan reads ~1000 events, got ${session.eventAtReads}`)

  // 2. Second pre-step with NO new events must do O(1) prefix validation (<= 10 reads), never O(N).
  session.eventAtReads = 0
  const d2 = await runPreStep(agent)
  assert.equal(d2.messages.length, 2)
  assert.equal(session.snapshotCalls, 0)
  assert.ok(session.eventAtReads <= 10, `unchanged session must do O(1) prefix check, got ${session.eventAtReads} eventAt reads`)

  // 3. Appending 1 committed note event scans ONLY that 1 delta event and recognizes + acks the note.
  session.eventAtReads = 0
  log.push({
    seq: log.length,
    type: 'user/message',
    data: { source: { kind: 'bot', form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-inc-1' } },
  })
  const d3 = await runPreStep(agent)
  assert.equal(d3.messages.length, 1, 'committed note discovered incrementally must not be prepended again')
  assert.ok(session.eventAtReads <= 15, `delta scan must visit only the 1 appended event (+ boundary checks), got ${session.eventAtReads}`)
  assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true, kind: 'note' }).length, 0, 'committed note must be acked')

  // 4. Truncation / reset invalidates the cursor and rescans cleanly.
  rt.coordDb.receiveMessage({
    workId: fgWork.workId,
    kind: 'note',
    dedupKey: 'note-inc-2',
    dshIdempotencyKey: 'note-inc-2',
    bodyPreview: 'Post-reset note',
    payload: { renderedText: 'Post-reset note' },
    wake: false,
  })
  log.length = 2
  log[0] = { seq: 0, type: 'user/message', data: { source: { kind: 'bot', form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-inc-2' } } }
  const d4 = await runPreStep(agent)
  assert.equal(d4.messages.length, 1, 'truncation/reset must invalidate cached cursor and see reset log')
  assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true, kind: 'note' }).length, 0)

  // 5. Explicit invalidation via onSessionReleased and workspace/session-archived forces fresh rescan.
  rt.coordDb.receiveMessage({
    workId: fgWork.workId,
    kind: 'note',
    dedupKey: 'note-inc-3',
    dshIdempotencyKey: 'note-inc-3',
    bodyPreview: 'Post-release note',
    payload: { renderedText: 'Post-release note' },
    wake: false,
  })
  // Mutate a middle entry that prefix checks alone wouldn't see unless invalidated by release/archive.
  log.push({ seq: 2, type: 'assistant/message', data: {} })
  await runPreStep(agent)
  log[1] = { seq: 1, type: 'user/message', data: { source: { kind: 'bot', form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-inc-3' } } }
  rt.releaseSession('dm-b', { force: true })
  const d5 = await runPreStep(agent)
  assert.equal(d5.messages.length, 1, 'onSessionReleased must invalidate cached note identities')

  rt.coordDb.receiveMessage({
    workId: fgWork.workId,
    kind: 'note',
    dedupKey: 'note-inc-4',
    dshIdempotencyKey: 'note-inc-4',
    bodyPreview: 'Post-archive note',
    payload: { renderedText: 'Post-archive note' },
    wake: false,
  })
  log[1] = { seq: 1, type: 'user/message', data: { source: { kind: 'bot', form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-inc-4' } } }
  emitCtx('workspace/session-archived', { sessionId: 'dm-b' })
  const d6 = await runPreStep(agent)
  assert.equal(d6.messages.length, 1, 'workspace/session-archived must invalidate cached note identities')

  // 6. Part rollover (new Session object) starts with a clean cursor.
  const rolledLog = [{ seq: 0, type: 'assistant/message', data: {} }]
  const rolledSession = new FastSeqSession('dm-b-part2', rolledLog)
  state.bots.b.sessionId = 'dm-b-part2'
  rt.chatOwners.set('dm-b-part2', 'b')
  rt.coordDb.rebindSession(fgWork.workId, 'dm-b-part2')
  const rolledAgent = { id: 'dm-b-part2', status: 'running', session: rolledSession, inbox: { nextStep: [], nextTurn: [] } }
  agentsMap.set('dm-b-part2', rolledAgent)
  rt.coordDb.receiveMessage({
    workId: fgWork.workId,
    kind: 'note',
    dedupKey: 'note-inc-rolled',
    dshIdempotencyKey: 'note-inc-rolled',
    bodyPreview: 'Rolled-over note',
    payload: { renderedText: 'Rolled-over note' },
    wake: false,
  })
  const d7 = await runPreStep(rolledAgent)
  assert.equal(d7.messages.length, 2, 'fresh part rollover Session must scan cleanly and deliver unread note')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759: real delivery + capabilities + secrets invalidates inner preparation on external secret refresh without secretsChanged', async () => {
  const unhandled = trackUnhandledRejections()
  const runScenario = async (mode) => {
    const home = makeHome(`ext-refresh-${mode}`)
    const ref = 'op://Prod/API/token'
    const freshVal = `ext-recovered-token-${mode}-9f8e7d`
    const opStatePath = join(home, 'op-state.json')
    const opScriptPath = join(home, 'fake-op.mjs')
    writeFileSync(opStatePath, JSON.stringify({ fail: true, value: freshVal, calls: 0 }))
    writeFileSync(opScriptPath, `
import { readFileSync, writeFileSync } from 'node:fs'
const statePath = ${JSON.stringify(opStatePath)}
const state = JSON.parse(readFileSync(statePath, 'utf8'))
state.calls += 1
writeFileSync(statePath, JSON.stringify(state))
const args = process.argv.slice(2)
if (args.includes('inject')) {
  if (state.fail) {
    process.stderr.write('simulated external failure\\n')
    process.exit(1)
  }
  const tpl = readFileSync(args[args.indexOf('-i') + 1], 'utf8')
  process.stdout.write(tpl.replace(/\\{\\{\\s*(op:\\/\\/[^\\s}]+)\\s*\\}\\}/g, () => state.value))
  process.exit(0)
}
if (args.includes('read')) {
  if (state.fail) {
    process.stderr.write('simulated external failure\\n')
    process.exit(1)
  }
  process.stdout.write(state.value)
  process.exit(0)
}
process.exit(2)
`)
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      revision: 1,
      bots: {
        a: { id: 'a', sessionId: 'dm-a', name: 'Chief', role: 'Main', instructions: '', capabilities: [], createdAt: 1 },
        b: { id: 'b', sessionId: 'dm-b', name: 'Writer', role: '', instructions: '', capabilities: ['mcp-ext', 'mcp-hang'], createdAt: 1 },
      },
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' }, admin: 'a', mode: 'everyone' },
      },
      capabilities: {
        items: {
          'mcp-ext': {
            name: 'mcp-ext',
            kind: 'mcp',
            transport: 'streamable-http',
            url: 'https://mcp-ext.invalid/v1',
            headers: { Authorization: 'Bearer ${DSH_SECRET_EXT_TOKEN}' },
            approved: true,
            createdBy: 'a',
            createdAt: 1,
            updatedAt: 1,
          },
          'mcp-hang': {
            name: 'mcp-hang',
            kind: 'mcp',
            transport: 'streamable-http',
            url: 'https://mcp-hang.invalid/v1',
            headers: {},
            approved: true,
            createdBy: 'a',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({
      version: 1,
      secrets: [{
        name: 'EXT_TOKEN',
        kind: 'external',
        providerId: 'onepassword',
        reference: ref,
        purpose: 'MCP token',
        scope: 'all',
        createdAt: 1,
        updatedAt: 1,
      }],
    }))

    const hangStarted = Promise.withResolvers()
    const releaseHang = Promise.withResolvers()
    const extMounted = Promise.withResolvers()
    let hangMountStarts = 0
    const mountedExtConfigs = []
    const mcpPlugin = { name: 'mcp-client', apply() {} }
    const ctx = fakeContext({ services: { loader: { import: async () => mcpPlugin } } })
    const agent = makeFakeAgent('gb')
    agent.ctx = {
      tools: { register: () => () => {} },
      extend(meta) { return Object.assign(Object.create(this), meta) },
      effect: () => () => {},
      plugin(_plugin, config) {
        if (config?.url === 'https://mcp-hang.invalid/v1') {
          hangMountStarts += 1
          hangStarted.resolve()
          return { await: () => releaseHang.promise, dispose: () => {} }
        }
        mountedExtConfigs.push(config)
        return {
          await: async () => { extMounted.resolve(config) },
          dispose: () => {},
        }
      },
    }
    const origGet = ctx.get?.bind(ctx)
    ctx.agents = new Map([['gb', agent]])
    ctx.get = name => (name === 'agents' ? ctx.agents : (name === 'loader' ? { import: async () => mcpPlugin } : origGet?.(name)))
    ctx.sessions = { ...ctx.sessions, flush: async () => true }
    const warns = []
    const rt = createRuntime(ctx, {
      home,
      github: false,
      diagnosticsFile: false,
      secretProviders: { onepassword: { bin: process.execPath, binArgs: [opScriptPath], tempDir: home } },
    })
    cleanups.push(async () => {
      releaseHang.resolve()
      await ctx.dispose()
    })
    rt.warn = (...args) => { warns.push(format(...args)) }
    rt.capabilityEnsureTimeoutMs = 150
    rt.resolveAgent = async sid => (sid === 'gb' ? agent : makeFakeAgent(sid))
    await rt.load()
    await rt.loadSecrets()

    let resolveExternalCalls = 0
    const origResolveExternal = rt.resolveExternalForBot
    rt.resolveExternalForBot = async (...args) => {
      resolveExternalCalls += 1
      return origResolveExternal(...args)
    }

    if (mode === 'error-to-pending') {
      const prime = await rt.resolveExternalForBot('b', { names: new Set(['EXT_TOKEN']) })
      assert.equal(prime.failed, 1)
      assert.equal(rt.secretsView().find(s => s.name === 'EXT_TOKEN')?.externalStatus, 'error')
    } else {
      assert.equal(rt.secretsView().find(s => s.name === 'EXT_TOKEN')?.externalStatus, 'pending')
    }

    let secretsChangedCount = 0
    const origSecretsChanged = rt.secretsChanged
    rt.secretsChanged = () => {
      secretsChangedCount += 1
      return origSecretsChanged?.()
    }

    // First delivery: mcp-ext fails (error) while mcp-hang remains suspended in-flight.
    await rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      roomId: 'r1',
      role: 'room',
      exchangeId: `ex-real-${mode}-1`,
      text: 'first message',
    })
    await waitWithin(hangStarted.promise, 3000, `${mode}: mcp-hang mount starts`)
    // Wait until mcp-ext finishes its failing external resolution while mcp-hang stays hung inside the prep window.
    const waitDeadline = Date.now() + 3000
    while (rt.secretsView().find(s => s.name === 'EXT_TOKEN')?.externalStatus !== 'error'
      || rt.capabilityStatusesView()?.b?.['mcp-ext']?.state !== 'error') {
      if (Date.now() >= waitDeadline) throw new Error(`${mode}: mcp-ext never settled into error`)
      await delay(10)
    }
    assert.equal(rt.secretValue('EXT_TOKEN'), undefined)
    assert.equal(hangMountStarts, 1)
    assert.equal(mountedExtConfigs.length, 0)

    // Fix upstream provider and refresh without resolve (error -> pending) — must not fire secretsChanged or eager-resolve.
    const opBefore = JSON.parse(readFileSync(opStatePath, 'utf8')).calls
    writeFileSync(opStatePath, JSON.stringify({ fail: false, value: freshVal, calls: opBefore }))
    const refreshRes = await rt.secretEndpoint('secret-refresh-external', {})
    assert.deepEqual(refreshRes, { refreshed: true })
    assert.equal(secretsChangedCount, 0)
    assert.equal(rt.secretsView().find(s => s.name === 'EXT_TOKEN')?.externalStatus, 'pending')
    assert.equal(rt.secretValue('EXT_TOKEN'), undefined)
    assert.equal(JSON.parse(readFileSync(opStatePath, 'utf8')).calls, opBefore)

    const resolveBeforeSecond = resolveExternalCalls
    // Second delivery while the first inner preparation is still holding mcp-hang must invalidate it,
    // re-invoke resolveExternalForBot, and mount mcp-ext with the recovered secret without restarting mcp-hang.
    await rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      roomId: 'r1',
      role: 'room',
      exchangeId: `ex-real-${mode}-2`,
      text: 'second message',
    })
    const extConfig = await waitWithin(extMounted.promise, 4000, `${mode}: mcp-ext mounts after refresh`)
    assert.equal(extConfig.headers?.Authorization, `Bearer ${freshVal}`)
    assert.ok(resolveExternalCalls > resolveBeforeSecond, `${mode}: second delivery must re-invoke resolveExternalForBot`)
    assert.equal(hangMountStarts, 1, `${mode}: unrelated hung mcp-hang must not be restarted`)
    for (const line of warns) {
      assert.equal(line.includes(freshVal), false)
      assert.equal(line.includes(ref), false)
    }
    releaseHang.resolve()
    await ctx.dispose()
  }

  await runScenario('error-to-pending')
  await runScenario('pending-to-error-to-pending')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (P2-1 outer wake: false bound): custom hanging rt.dispatchNote times out with structured observability and contains late rejection', async () => {
  const unhandled = trackUnhandledRejections()
  const noteGate = Promise.withResolvers()
  const { rt, warns } = makeHarness('outer-dispatch-note-hang', {
    rt: {
      dispatchActivationTimeoutMs: 25,
      dispatchFlushTimeoutMs: 25,
      dispatchNote: async () => {
        await noteGate.promise
        throw Object.assign(
          new Error('custom dispatchNote secret sk-testouter999888 PRIVATE_OUTER_NOTE_BODY'),
          { code: 'EPIPE' },
        )
      },
    },
  })

  await assert.rejects(
    () => waitWithin(
      rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'note',
        wake: false,
        exchangeId: 'ex-outer-note-hang',
        text: 'OUTER_SECRET_BODY_DO_NOT_LOG',
      }),
      withIoSlack(500),
      'custom hanging dispatchNote must be bounded by outer stage timeout',
    ),
    (err) => {
      assert.equal(err.code, 'coordination/dispatch-timeout')
      assert.equal(err.stage, 'dispatch note')
      assert.equal(err.delivered, false)
      return true
    },
  )

  // Pair ledger must not mark an unconfirmed timed-out note as delivered.
  assert.equal(rt.exchangesOf('a', 'b').length, 0)
  assert.ok(
    warns.some(line =>
      line.includes('stage=dispatch note')
      && line.includes('sessionId=dm-b')
      && line.includes('messageId=ex-outer-note-hang')
      && line.includes('wake=false')),
    `expected structured dispatch note timeout warning, got:\n${warns.join('\n')}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('delivery dispatch stages')
      && line.includes('messageId=ex-outer-note-hang')
      && line.includes('timedOut=dispatch note')),
    `expected stage breakdown log with timedOut=dispatch note, got:\n${warns.join('\n')}`,
  )

  noteGate.resolve()
  await delay(40)
  assert.deepEqual(unhandled, [], 'late rejection from timed-out custom dispatchNote must never be unhandled')
  assert.ok(
    warns.some(line =>
      line.includes('background delivery stage failed')
      && line.includes('stage=dispatch note')
      && line.includes('messageId=ex-outer-note-hang')
      && line.includes('errorCode=EPIPE')),
    `expected structured errorCode=EPIPE late rejection warning, got:\n${warns.join('\n')}`,
  )
  for (const line of warns) {
    assert.equal(line.includes('OUTER_SECRET_BODY_DO_NOT_LOG'), false)
    assert.equal(line.includes('sk-testouter999888'), false)
    assert.equal(line.includes('PRIVATE_OUTER_NOTE_BODY'), false)
  }
})

test('Issue #3759 (P2-3 stage attribution): slow resolveAgent runs before ensureCapabilities and does not falsely degrade capabilities', async () => {
  const unhandled = trackUnhandledRejections()
  const order = []
  const { rt, agents, warns } = makeHarness('stage-order-attribution', {
    resolveAgent: async (id) => {
      order.push('resolveAgent')
      await delay(55)
      return agents.get(id)
    },
    ensureCapabilities: async () => {
      order.push('ensureCapabilities')
      await delay(2)
    },
    rt: {
      dispatchActivationTimeoutMs: 300,
      deliverySlowLogMs: 40,
    },
  })

  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-order-ok',
    text: 'Slow cold resume, fast capabilities',
  })
  assert.deepEqual(order, ['resolveAgent', 'ensureCapabilities'])
  assert.equal(warns.some(line => line.includes('stage=capabilities')), false, 'slow resolveAgent must never falsely degrade capabilities')
  const stageLog = warns.find(line => line.includes('delivery dispatch stages') && line.includes('ex-order-ok'))
  assert.ok(stageLog, `expected slow stage breakdown log, got:\n${warns.join('\n')}`)
  assert.equal(stageLog.includes('timedOut='), false)
  const resolveMatch = /resolveAgentMs=(\d+)/.exec(stageLog)
  const capMatch = /capabilitiesMs=(\d+)/.exec(stageLog)
  assert.ok(resolveMatch && Number(resolveMatch[1]) >= 40, `expected resolveAgentMs >= 40 in ${stageLog}`)
  assert.ok(capMatch && Number(capMatch[1]) < 25, `expected small capabilitiesMs in ${stageLog}`)

  // When resolveAgent fails, ensureCapabilities is not invoked at all.
  let capCallsOnFail = 0
  const hFail = makeHarness('stage-order-resolve-fail', {
    resolveAgent: async () => {
      throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    },
    ensureCapabilities: async () => {
      capCallsOnFail += 1
    },
  })
  await assert.rejects(
    () => hFail.rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-order-fail', text: 'Fail' }),
    err => err?.code === 'session/not-found' && err?.delivered === false,
  )
  assert.equal(capCallsOnFail, 0, 'failed resolveAgent must not call ensureCapabilities')
  assert.deepEqual(unhandled, [])
})

test('shared dispatch-stage primitive handles fast path, sync throws, strict timeouts, late settle/rejection, and formatting', async () => {
  const unhandled = trackUnhandledRejections()

  assert.equal(positiveTimeoutMs(50, 3000), 50)
  assert.equal(positiveTimeoutMs(0.2, 3000), 1)
  assert.equal(positiveTimeoutMs(0, 3000), 3000)
  assert.equal(positiveTimeoutMs(-10, 3000), 3000)
  assert.equal(positiveTimeoutMs(Number.NaN, 3000), 3000)
  assert.equal(positiveTimeoutMs(Number.POSITIVE_INFINITY, 3000), 3000)

  const timeoutErr = dispatchStageTimeout('capabilities', 's1', 42)
  assert.equal(timeoutErr.code, 'coordination/dispatch-timeout')
  assert.equal(timeoutErr.stage, 'capabilities')
  assert.equal(timeoutErr.sessionId, 's1')
  assert.equal(timeoutErr.timeoutMs, 42)

  assert.equal(
    formatDispatchTimings({ leaseMs: 1.4, capabilitiesMs: 52.6, resolveAgentMs: 0, injectMs: undefined, flushMs: -2 }),
    'leaseMs=1 capabilitiesMs=53 resolveAgentMs=0 injectMs=n/a flushMs=0',
  )

  assert.equal(safeDispatchErrorCode(Object.assign(new Error('secret body'), { code: 'ECONNRESET' })), 'ECONNRESET')
  assert.equal(safeDispatchErrorCode(Object.assign(new Error('secret body'), { code: 'session/activation-timeout' })), 'session/activation-timeout')
  assert.equal(safeDispatchErrorCode(Object.assign(new TypeError('secret body'), { code: 'noisy message with spaces' })), 'TypeError')
  assert.equal(safeDispatchErrorCode(new RangeError('secret body')), 'RangeError')
  assert.equal(safeDispatchErrorCode(new Error('secret body')), 'Error')
  assert.equal(safeDispatchErrorCode('raw string body'), 'Error')
  assert.equal(safeDispatchErrorCode(null), 'Error')

  // Fast resolve + onComplete
  let fastMeta
  const val = await boundedDispatchStage(() => Promise.resolve('ok'), 'fast', 's1', 500, {
    onComplete: (meta) => { fastMeta = meta },
  })
  assert.equal(val, 'ok')
  assert.equal(fastMeta.timedOut, false)
  assert.equal(typeof fastMeta.elapsedMs, 'number')

  // Synchronous throw inside thunk
  let syncMeta
  await assert.rejects(
    () => boundedDispatchStage(() => { throw new Error('sync fail') }, 'sync', 's1', 500, {
      onComplete: (meta) => { syncMeta = meta },
    }),
    /sync fail/,
  )
  assert.equal(syncMeta.timedOut, false)

  // Strict timeout with late rejection caught cleanly
  const lateErr = Promise.withResolvers()
  let caughtLateErr
  let lateErrSettled
  await assert.rejects(
    () => boundedDispatchStage(() => lateErr.promise, 'session activation', 's1', 25, {
      onLateRejection: (err) => { caughtLateErr = err },
      onLateSettle: (meta) => { lateErrSettled = meta },
    }),
    err => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session activation',
  )
  lateErr.reject(new Error('late boom'))
  await delay(20)
  assert.equal(caughtLateErr?.message, 'late boom')
  assert.equal(lateErrSettled?.rejected, true)

  // Non-positive timeoutMs passes through without timing out
  const unbounded = await boundedDispatchStage(async () => { await delay(15); return 7 }, 'unbounded', 's1', 0)
  assert.equal(unbounded, 7)

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (P1-1 group flush timeout): slow flushSession crossing delivery flush budget after enqueue keeps roomTurn waiter alive, completes group round and room_work cleanly, and defers ledger dispatched until disk receipt persists', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('p1-group-flush-timeout')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b'],
        mode: 'admin',
        admin: 'a',
        named: true,
        sessions: { a: 'ga', b: 'gb' },
        log: [],
        seq: 0,
        seen: {},
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  const liveEvents = new Map()
  const diskEvents = new Map()
  const agentsMap = new Map()
  const turns = new Map()
  let eventSeq = 0
  let msgCounter = 0

  let gbFlushHold
  let gbFlushActive
  let gbFlushEntered
  let gbFlushCalls = 0
  const armGbFlushHold = () => {
    gbFlushHold = Promise.withResolvers()
    gbFlushActive = gbFlushHold
    gbFlushEntered = Promise.withResolvers()
  }
  const releaseGbFlushHold = () => {
    gbFlushActive?.resolve()
    gbFlushActive = undefined
  }

  const ensureAgent = (sessionId) => {
    if (agentsMap.has(sessionId)) return agentsMap.get(sessionId)
    const events = []
    liveEvents.set(sessionId, events)
    diskEvents.set(sessionId, [])
    const calls = []
    const held = []
    const nextStep = []
    const recordSplice = (target, msg) => {
      const entry = msg?.id !== undefined ? msg : { ...msg, id: `m-${sessionId}-${++msgCounter}` }
      events.push({
        seq: ++eventSeq,
        type: 'agent/inbox/spliced',
        data: { target, start: 0, removedCount: 0, inserted: [entry] },
      })
      return entry
    }
    const agent = {
      id: sessionId,
      status: 'idle',
      session: {
        id: sessionId,
        header: {},
        snapshotEvents: () => [...events],
      },
      calls,
      inbox: {
        nextStep,
        nextTurn: held,
        remove(id) {
          for (const list of [nextStep, held]) {
            const at = list.findIndex(m => m.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      },
      followup(msg) {
        const entry = recordSplice('next-turn', msg)
        calls.push(entry)
        held.push(entry)
      },
      steer(msg) {
        const entry = recordSplice('next-step', msg)
        calls.push(entry)
        nextStep.push(entry)
      },
      cancel() {},
      async whenIdle() {},
    }
    agentsMap.set(sessionId, agent)
    return agent
  }

  const ctx = fakeContext({
    services: {
      agents: {
        get: id => agentsMap.get(id),
        list: () => [...agentsMap.values()],
      },
      sessionPersistence: {
        async open(sessionId) {
          return {
            async read() {
              return { events: [...(diskEvents.get(sessionId) ?? [])] }
            },
            async close() {},
          }
        },
      },
    },
  })
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's-new' }),
      resolveAgent: async sessionId => ({ agent: ensureAgent(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        const sid = session?.id
        if (sid === 'gb') {
          gbFlushCalls += 1
          if (gbFlushHold !== undefined) {
            const hold = gbFlushHold
            gbFlushHold = undefined
            gbFlushEntered?.resolve()
            await hold.promise
          }
        }
        if (typeof sid === 'string' && liveEvents.has(sid)) {
          diskEvents.set(sid, [...liveEvents.get(sid)])
        }
        return true
      },
    },
  })

  const rt = createRuntime(ctx, { home })
  rt.dispatchFlushTimeoutMs = 45
  cleanups.push(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  const emit = (id, type, data) => {
    const ev = { type, seq: ++eventSeq, data }
    if (liveEvents.has(id)) liveEvents.get(id).push(ev)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, ev)
    }
  }
  const tool = (name, args, sessionId, exec = {}) =>
    rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })

  const beginMemberTurn = (sessionId) => {
    const ag = ensureAgent(sessionId)
    const msg = ag.calls.at(-1)
    ag.inbox.nextTurn.length = 0
    ag.inbox.nextStep.length = 0
    ag.status = 'running'
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: msg.content, source: msg.source })
    return msg
  }
  const finishMemberTurn = (sessionId, replyText) => {
    const ag = ensureAgent(sessionId)
    emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: replyText }] } })
    ag.status = 'idle'
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }

  const until = async (check, maxMs = 4000, label = 'condition') => {
    const deadline = Date.now() + maxMs
    while (!check() && Date.now() < deadline) await delay(15)
    assert.ok(check(), `Timed out waiting for ${label}`)
  }

  await tool('list_bots', {}, 'a')
  ensureAgent('r1')

  // Part 1: User group message with pending room ledger row.
  // Flush on Writer's group session `gb` stalls past `dispatchFlushTimeoutMs` (45ms) AFTER enqueue.
  armGbFlushHold()
  const room = rt.roomOf('r1')
  const book = `group-${room.id}`
  const pendingSeq = room.seq + 1
  room.seq = pendingSeq
  rt.ledger.append(book, {
    seq: pendingSeq,
    who: 'User',
    text: '@Writer please summarize the report',
    time: Date.now(),
    dispatch: 'pending',
    rpcId: 'rpc-p1-flush-1',
  })
  await rt.ledger.written(book)
  rt.roomInbox.set('r1', [{
    text: '@Writer please summarize the report',
    logged: pendingSeq,
    ledgerDispatchSeq: pendingSeq,
    rpcId: 'rpc-p1-flush-1',
  }])

  let round1Result
  let round1Error
  const stop1 = new AbortController()
  cleanups.push(() => { releaseGbFlushHold(); stop1.abort(); rt.stopRoomRound?.('r1') })
  void tool('group_relay', {}, 'r1', { callId: 'call-p1-1', signal: stop1.signal })
    .then(async (val) => { round1Result = await afterRound(rt, 'r1', val) })
    .catch((err) => { round1Error = err })

  // Wait until `gb` has the message enqueued AND flush is actively blocked.
  await until(() => ensureAgent('gb').calls.length === 1, 2000, 'Writer enqueue')
  await waitWithin(gbFlushEntered.promise, 2000, 'Writer flush entered')
  // Wait strictly past the 45ms flush timeout so `rt.deliver` has rejected with `error.delivered = true`.
  await delay(85)

  assert.equal(round1Error, undefined, 'group round must not error on post-enqueue flush timeout')
  assert.equal(round1Result, undefined, 'group round must still be awaiting Writer answer, not prematurely ended')
  assert.equal(rt.roomWaiters.size, 1, 'roomTurn waiter must stay alive after post-enqueue flush timeout')
  assert.equal(
    room.log.some(line => line.kind === 'failed'),
    false,
    `post-enqueue flush timeout must not emit a failed line: ${JSON.stringify(room.log)}`,
  )
  // Durability invariant: while disk flush has not landed, ledger row must NOT be marked dispatched yet.
  const dispatchedBeforeFlush = rt.ledger.records(book).some(
    rec => rec.event === 'dispatched' && rec.targetSeq === pendingSeq && (rec.all === true || rec.botId === 'b'),
  )
  assert.equal(dispatchedBeforeFlush, false, 'room ledger must NOT mark seq dispatched before member receipt persists on disk')

  // Now Writer runs its turn and answers, AND the stalled flush completes cleanly!
  beginMemberTurn('gb')
  releaseGbFlushHold()
  finishMemberTurn('gb', 'Summary is ready after slow flush.')

  await until(() => round1Result !== undefined, 3000, 'group round 1 completion')
  assert.equal(round1Error, undefined)
  assert.equal(room.log.some(line => line.kind === 'failed'), false, 'group round must finish without any failure line')
  assert.ok(
    room.log.some(line => line.botId === 'b' && line.text === 'Summary is ready after slow flush.'),
    `expected Writer answer in room.log, got: ${JSON.stringify(room.log)}`,
  )
  // Once flush persisted the member's receipt to disk, ledger reconciler marks seq dispatched WITHOUT re-delivering.
  await until(
    () => rt.ledger.records(book).some(
      rec => rec.event === 'dispatched' && rec.targetSeq === pendingSeq && (rec.all === true || rec.botId === 'b'),
    ),
    3000,
    'ledger dispatched mark after late flush persists',
  )
  assert.equal(ensureAgent('gb').calls.length, 1, 'reconciler must never double-deliver after late flush completes')
  assert.ok(gbFlushCalls >= 1)

  // Part 2: Bot-to-Bot group delegation (`room_work` in SQLite).
  // Chief delegates to Writer inside the group; Writer's flush crosses `dispatchFlushTimeoutMs`, then succeeds.
  const stop2 = new AbortController()
  let round2Result
  let round2Error
  cleanups.push(() => { releaseGbFlushHold(); stop2.abort(); rt.stopRoomRound?.('r1') })
  emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief please delegate to Writer' }], source: { kind: 'user' } })
  void tool('group_relay', {}, 'r1', { callId: 'call-p1-2', signal: stop2.signal })
    .then(async (val) => { round2Result = await afterRound(rt, 'r1', val) })
    .catch((err) => { round2Error = err })

  await until(() => ensureAgent('ga').calls.length === 1, 2000, 'Chief turn start')
  beginMemberTurn('ga')
  armGbFlushHold()
  const delOut = await tool('delegate_work', { to: 'Writer', goal: 'Draft release checklist' }, 'ga')
  assert.match(delOut, /Writer/)
  finishMemberTurn('ga', 'Delegated checklist to Writer.')

  await until(() => ensureAgent('gb').calls.length === 2, 2000, 'Writer delegated enqueue')
  await waitWithin(gbFlushEntered.promise, 2000, 'Writer delegated flush entered')
  const childWork = rt.coordDb.listWorks({ botId: 'b', limit: 20 })
    .find(w => w.kind === 'room_work' && w.roomId === 'r1')
  assert.ok(childWork, 'expected room_work created for Writer delegation')
  // Wait strictly past the 45ms flush timeout.
  await delay(85)
  assert.notEqual(
    rt.coordDb.getWork(childWork.workId)?.status,
    'failed',
    'room_work must NOT be prematurely settled failed when flush times out after enqueue',
  )
  assert.equal(rt.roomWaiters.size, 1, 'delegated Writer roomWaiter must stay alive after post-enqueue flush timeout')

  // Writer answers and the slow flush completes -> child work settles `done` and Chief gets woken to wrap up!
  beginMemberTurn('gb')
  releaseGbFlushHold()
  finishMemberTurn('gb', 'Release checklist drafted and verified.')

  await until(() => rt.coordDb.getWork(childWork.workId)?.status === 'done', 3000, 'room_work settled done')
  assert.equal(rt.coordDb.getWork(childWork.workId)?.status, 'done')
  assert.equal(room.log.some(line => line.kind === 'failed'), false, 'delegation round must have zero failure notices')

  // Chief wakes with Writer's completed result and closes the round cleanly.
  await until(() => ensureAgent('ga').calls.length === 2, 3000, 'Chief synthesis wake')
  beginMemberTurn('ga')
  finishMemberTurn('ga', 'All set, checklist is ready.')
  await until(() => round2Result !== undefined, 3000, 'group round 2 completion')
  assert.equal(round2Error, undefined)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (P1-2 silent notes after late cold activation): pending SQLite notes survive dispatchNote activation timeout, deliver once on direct chat turn via sendUser or pre-step, and honor write-lease and generation guards', async () => {
  const unhandled = trackUnhandledRejections()

  const runPreStepWaterfall = async (ctx, payload, terminalNext) => {
    const raw = ctx.listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx < raw.length) {
        const fn = raw[idx++]
        return fn(payload, next)
      }
      return terminalNext()
    }
    return next()
  }

  const makeDirectChatHost = async (tag, { capabilities = { zeroWakeNote: true, idempotency: true } } = {}) => {
    const home = makeHome(tag)
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'dm-b', createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 0,
    }))

    const agentsMap = new Map()
    const turns = new Map()
    const turnInputs = []
    let seq = 0
    let msgId = 0

    const makeNativeAgent = (sessionId) => {
      const events = []
      const notes = []
      const inboxNotes = []
      const recordSplice = (target, msg) => {
        const entry = msg?.id !== undefined ? msg : { ...msg, id: `n-${sessionId}-${++msgId}` }
        events.push({
          seq: ++seq,
          type: 'agent/inbox/spliced',
          data: { target, start: 0, removedCount: 0, inserted: [entry] },
        })
        return entry
      }
      return {
        id: sessionId,
        status: 'idle',
        capabilities: { ...capabilities },
        session: {
          id: sessionId,
          header: {},
          requestHeader: () => undefined,
          snapshotEvents: () => [...events],
        },
        inbox: {
          nextStep: [],
          nextTurn: [],
          notes: inboxNotes,
          remove() { return false },
        },
        notes,
        events,
        followup() {},
        steer() {},
        appendNote(msg, opts) {
          const entry = recordSplice('note', msg)
          notes.push({ msg: entry, opts })
          inboxNotes.push(entry)
        },
        async whenIdle() {},
      }
    }

    const chiefAgent = makeNativeAgent('dm-a')
    agentsMap.set('dm-a', chiefAgent)
    const writerAgent = makeNativeAgent('dm-b')

    let resolveWriterBehavior = async () => writerAgent
    const ctx = fakeContext({
      services: {
        agents: {
          get: id => agentsMap.get(id),
          list: () => [...agentsMap.values()],
        },
      },
    })
    const emit = (id, type, data) => {
      const ev = { type, seq: ++seq, data }
      const ag = agentsMap.get(id)
      if (ag?.events) ag.events.push(ev)
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) listener({ id }, ev)
      }
    }

    Object.assign(ctx, {
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
      sessionTitle: { rename: async () => {} },
      sessions: { flush: async () => true },
      sessionController: {
        capabilities: { ...capabilities },
        create: async () => ({ sessionId: 's-new' }),
        selectModel: async () => {},
        page: async () => ({ events: [], hasMore: false }),
        async resolveAgent(sessionId) {
          if (sessionId === 'dm-b') {
            const ag = await resolveWriterBehavior()
            return { agent: ag }
          }
          const ag = agentsMap.get(sessionId)
          if (!ag) return { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
          return { agent: ag }
        },
        async prompt(request) {
          const sid = request.sessionId
          let ag = agentsMap.get(sid)
          if (!ag && sid === 'dm-b') {
            ag = writerAgent
            agentsMap.set(sid, ag)
          }
          const turn = (turns.get(sid) ?? 0) + 1
          turns.set(sid, turn)
          ag.status = 'running'
          const claimedNotes = ag.inbox.notes.splice(0)
          if (claimedNotes.length > 0) {
            ag.events.push({
              seq: ++seq,
              type: 'agent/inbox/spliced',
              data: { target: 'note', start: 0, removedCount: claimedNotes.length, inserted: [], outcome: 'claimed' },
            })
          }
          const userMsg = createUserMessage({
            content: request.content,
            source: { kind: 'user', rpcId: request.requestId },
          })
          const claimed = [...claimedNotes, userMsg]
          const decision = await runPreStepWaterfall(
            ctx,
            { agent: ag, step: 1, messages: claimed, signal: new AbortController().signal },
            async () => ({ kind: 'enter', messages: claimed }),
          )
          const finalMessages = decision?.kind === 'enter' && Array.isArray(decision.messages) ? decision.messages : []
          turnInputs.push({ sessionId: sid, turn, messages: finalMessages })
          emit(sid, 'turn/start', { turn })
          for (const msg of finalMessages) {
            emit(sid, 'user/message', { content: msg.content, source: msg.source })
          }
          emit(sid, 'assistant/message', { message: { content: [{ type: 'text', text: 'Ack.' }] } })
          ag.status = 'idle'
          emit(sid, 'turn/end', { turn, reason: { kind: 'completed' } })
          return { accepted: true, sessionId: sid }
        },
      },
    })

    const rt = createRuntime(ctx, { home })
    rt.dispatchActivationTimeoutMs = 40
    rt.dispatchFlushTimeoutMs = 40
    rt.ensureCapabilities = async () => {}
    cleanups.push(async () => {
      await rt.ledger?.flush?.()
      await ctx.dispose()
    })
    await rt.load()
    // Pre-open coordination.sqlite during host setup so one-time lazy SQLite DDL/WAL creation
    // under Windows Defender does not eat into dispatch-timeout test windows.
    void rt.coordDb
    const tool = (name, args, sessionId) =>
      rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
    return {
      home,
      ctx,
      rt,
      agentsMap,
      writerAgent,
      turnInputs,
      tool,
      setResolveWriter(fn) { resolveWriterBehavior = fn },
    }
  }

  // Case A: Cold activation crosses dispatchNote budget -> resolves LATE -> user sends direct chat prompt via sendUser.
  // Verify Bot receives the note ONCE in Turn 1 and ZERO times in Turn 2!
  {
    const h = await makeDirectChatHost('p1-2-late-resolve')
    const lateGate = Promise.withResolvers()
    let resolveCalls = 0
    h.setResolveWriter(async () => {
      resolveCalls += 1
      await lateGate.promise
      h.agentsMap.set('dm-b', h.writerAgent)
      return h.writerAgent
    })

    const noteOut = await waitWithin(
      h.tool('note_bot', { to: 'Writer', note: 'Migration complete; branch is ready.' }, 'dm-a'),
      withIoSlack(500),
      'note_bot must return promptly when cold activation crosses dispatchNote budget',
    )
    assert.equal(resolveCalls, 1, 'dispatchNote must invoke cold resolveAgent')
    assert.match(noteOut, /Left a silent note for Writer/)
    assert.equal(h.writerAgent.notes.length, 0, 'note must not be appended yet while activation is timed out')
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 1, 'note must be durably queued in SQLite')

    // Cold activation finishes late -> note is replayed onto native appendNote.
    lateGate.resolve()
    await waitUntil(
      () => h.writerAgent.notes.length === 1,
      withIoSlack(500),
      'late cold activation must replay pending SQLite note onto native appendNote',
    )
    assert.equal(h.writerAgent.notes.length, 1, 'late cold activation must replay pending SQLite note onto native appendNote')

    // User sends direct chat prompt #1 via channel.js sendUser.
    await h.rt.sendUser({
      sessionId: 'b',
      requestId: 'req-direct-1',
      content: [{ type: 'text', text: 'What is the latest status?' }],
    })
    assert.equal(h.turnInputs.length, 1)
    const turn1Notes = h.turnInputs[0].messages.filter(m => m?.source?.silent === true)
    assert.equal(turn1Notes.length, 1, 'direct chat turn 1 must receive the pending note EXACTLY ONCE')
    assert.match(turn1Notes[0].content[0].text, /Migration complete; branch is ready\./)
    assert.equal(h.writerAgent.notes.length, 1, 'sendUser drain must deduplicate and never double-append')
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 0, 'committed note user/message must ack SQLite row')

    // User sends direct chat prompt #2 -> note must NOT be replayed a second time.
    await h.rt.sendUser({
      sessionId: 'b',
      requestId: 'req-direct-2',
      content: [{ type: 'text', text: 'Any follow-up?' }],
    })
    assert.equal(h.turnInputs.length, 2)
    const turn2Notes = h.turnInputs[1].messages.filter(m => m?.source?.silent === true)
    assert.equal(turn2Notes.length, 0, 'subsequent direct chat turn must NOT receive the note again')

    // Cross-restart deduplication: a brand-new Agent instance (empty WeakMap) whose persisted
    // session log already contains the native `target: 'note'` splice must NOT get double-appended.
    const restartRecv = h.rt.coordDb.receiveMessage({
      workId: 'fg:b',
      kind: 'note',
      dedupKey: 'restart-dedup-note',
      dshIdempotencyKey: 'restart-dedup-note',
      bodyPreview: 'Already flushed note',
      payload: { renderedText: '[Note from Chief · FYI only, no reply needed]\nAlready flushed note', role: 'note' },
      wake: false,
    })
    const restartedNotes = []
    const restartedAgent = {
      id: 'dm-b',
      status: 'idle',
      capabilities: { zeroWakeNote: true, idempotency: true },
      session: {
        id: 'dm-b',
        snapshotEvents: () => [{
          seq: 1,
          type: 'agent/inbox/spliced',
          data: {
            target: 'note',
            start: 0,
            removedCount: 0,
            inserted: [{
              id: 'persisted-n1',
              source: { idempotencyKey: 'restart-dedup-note', coordWorkId: 'fg:b', coordNoteSeq: restartRecv.message.seq },
            }],
          },
        }],
      },
      inbox: { nextStep: [], nextTurn: [], notes: [] },
      appendNote(msg, opts) { restartedNotes.push({ msg, opts }) },
    }
    h.agentsMap.set('dm-b', restartedAgent)
    assert.equal(await h.rt.drainPendingNotes('dm-b'), 0, 'persisted native note in snapshotEvents must not be re-appended after restart')
    assert.equal(restartedNotes.length, 0)
  }

  // Case B: Cold activation REJECTS with session/activation-timeout (e.g. session-pool aborted it so onLateSettle never receives an agent),
  // then recipient later activates when user sends direct chat prompt via sendUser AND separately via direct prompt bypassing sendUser.
  {
    const h = await makeDirectChatHost('p1-2-reject-then-direct')
    let failFirst = true
    h.setResolveWriter(async () => {
      if (failFirst) {
        failFirst = false
        throw Object.assign(new Error('activation timed out'), { code: 'session/activation-timeout' })
      }
      h.agentsMap.set('dm-b', h.writerAgent)
      return h.writerAgent
    })

    await h.tool('note_bot', { to: 'Writer', note: 'Note after activation rejection' }, 'dm-a')
    assert.equal(h.writerAgent.notes.length, 0)
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 1)

    // Direct chat via sendUser drains pending SQLite note natively before prompting.
    await h.rt.sendUser({
      sessionId: 'b',
      requestId: 'req-direct-b1',
      content: [{ type: 'text', text: 'Check note' }],
    })
    const t1Notes = h.turnInputs[0].messages.filter(m => m?.source?.silent === true)
    assert.equal(t1Notes.length, 1, 'sendUser direct turn must deliver pending SQLite note once even after activation rejection')
    assert.match(t1Notes[0].content[0].text, /Note after activation rejection/)
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 0)

    // Now test bypassing sendUser completely (direct ctx.sessionController.prompt on native zeroWakeNote agent):
    // agent/pre-step safety net MUST still deliver a pending SQLite note once and never twice!
    h.agentsMap.delete('dm-b')
    failFirst = true
    await h.tool('note_bot', { to: 'Writer', note: 'Direct pre-step safety net note' }, 'dm-a')
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 1)

    await h.ctx.sessionController.prompt({
      requestId: 'req-raw-prompt-1',
      sessionId: 'dm-b',
      mode: 'queue',
      content: [{ type: 'text', text: 'Raw prompt 1' }],
    })
    const t2Notes = h.turnInputs[1].messages.filter(m => m?.source?.silent === true)
    assert.equal(t2Notes.length, 1, 'agent/pre-step must deliver un-appended SQLite note even when zeroWakeNote is true')
    assert.match(t2Notes[0].content[0].text, /Direct pre-step safety net note/)
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 0)

    await h.ctx.sessionController.prompt({
      requestId: 'req-raw-prompt-2',
      sessionId: 'dm-b',
      mode: 'queue',
      content: [{ type: 'text', text: 'Raw prompt 2' }],
    })
    assert.equal(h.turnInputs[2].messages.filter(m => m?.source?.silent === true).length, 0)
  }

  // Case C: Write-lease loss AND foreground generation rollover guard late activation replay.
  {
    // C1: state.lock swapped while cold activation is in flight -> late resolve must NOT call appendNote.
    const home = makeHome('p1-2-lease-loss')
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
    const lateAgent = makeFakeAgent('sess-late-lease')
    lateAgent.capabilities = { zeroWakeNote: true }
    const lateGate = Promise.withResolvers()
    const ctx = {
      get: () => undefined,
      sessionController: { capabilities: { zeroWakeNote: true } },
      sessions: { flush: async () => true },
      on: () => () => {},
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') cleanups.push(d)
        return () => {}
      },
    }
    const rt = {
      ctx,
      home,
      statePath: join(home, 'state.json'),
      autoRoomName: () => 'Room',
      retitleRoom: async () => {},
      warn: () => {},
      dispatchActivationTimeoutMs: 30,
      resolveAgent: async () => {
        await lateGate.promise
        return lateAgent
      },
    }
    installStore(rt)
    installCoordDb(rt)
    installAdapter(rt)
    cleanups.push(() => { rt.coordDb?.close?.() })
    await rt.load()

    const { work } = rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-late-lease' })
    const res = await rt.dispatchNote(work.workId, 'Must not append after lease loss', { idempotencyKey: 'lease-note-1' })
    assert.equal(res.delivered, false)
    assert.equal(res.queuedInDb, true)

    // Swap state.lock to another live owner BEFORE late activation resolves.
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-writer', since: Date.now() }))
    lateGate.resolve()
    await delay(40)
    assert.equal(lateAgent.notes.length, 0, 'late cold activation must recheck write lease and refuse appendNote after lock swap')

    // C2: foregroundNoteGeneration rollover while cold activation is in flight -> stale note must NOT be replayed.
    const hGen = await makeDirectChatHost('p1-2-gen-rollover')
    const genGate = Promise.withResolvers()
    hGen.setResolveWriter(async () => {
      await genGate.promise
      hGen.agentsMap.set('dm-b', hGen.writerAgent)
      return hGen.writerAgent
    })
    await hGen.tool('note_bot', { to: 'Writer', note: 'Stale generation note' }, 'dm-a')
    assert.equal(hGen.writerAgent.notes.length, 0)
    hGen.rt.state.bots.b.foregroundNoteGeneration = 'fresh-part-gen'
    genGate.resolve()
    await delay(40)
    assert.equal(hGen.writerAgent.notes.length, 0, 'late replay must respect foregroundNoteGeneration and skip retired notes')
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R3 F1 Trace A & B + lease/chat guards): overlapping cold dispatchNote and mid-resolve Turn 1 ack never duplicate or re-deliver silent notes', async () => {
  const unhandled = trackUnhandledRejections()

  const runPreStepWaterfall = async (ctx, payload, terminalNext) => {
    const raw = ctx.listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx < raw.length) {
        const fn = raw[idx++]
        return fn(payload, next)
      }
      return terminalNext()
    }
    return next()
  }

  const makeColdNoteHost = async (tag, { activationTimeoutMs = 40 } = {}) => {
    const home = makeHome(tag)
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'dm-b', createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 0,
    }))
    const agentsMap = new Map()
    const turns = new Map()
    const turnInputs = []
    let seq = 0
    let msgId = 0
    const makeAgent = (sessionId) => {
      const events = []
      const notes = []
      const inboxNotes = []
      return {
        id: sessionId,
        status: 'idle',
        capabilities: { zeroWakeNote: true, idempotency: true },
        session: {
          id: sessionId,
          header: {},
          requestHeader: () => undefined,
          snapshotEvents: () => [...events],
        },
        inbox: {
          nextStep: [],
          nextTurn: [],
          notes: inboxNotes,
          remove() { return false },
        },
        notes,
        events,
        followup() {},
        steer() {},
        appendNote(msg, opts) {
          const entry = msg?.id !== undefined ? msg : { ...msg, id: `n-${sessionId}-${++msgId}` }
          events.push({
            seq: ++seq,
            type: 'agent/inbox/spliced',
            data: { target: 'note', start: 0, removedCount: 0, inserted: [entry] },
          })
          notes.push({ msg: entry, opts })
          inboxNotes.push(entry)
        },
        async whenIdle() {},
      }
    }
    const writerAgent = makeAgent('dm-b')
    agentsMap.set('dm-a', makeAgent('dm-a'))

    let resolveWriter = async () => {
      agentsMap.set('dm-b', writerAgent)
      return writerAgent
    }
    const ctx = fakeContext({
      services: {
        agents: {
          get: id => agentsMap.get(id),
          list: () => [...agentsMap.values()],
        },
      },
    })
    const emit = (id, type, data) => {
      const ev = { type, seq: ++seq, data }
      const ag = agentsMap.get(id)
      if (ag?.events) ag.events.push(ev)
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) listener({ id }, ev)
      }
    }
    Object.assign(ctx, {
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
      sessionTitle: { rename: async () => {} },
      sessions: { flush: async () => true },
      sessionController: {
        capabilities: { zeroWakeNote: true, idempotency: true },
        create: async () => ({ sessionId: 's-new' }),
        selectModel: async () => {},
        page: async () => ({ events: [], hasMore: false }),
        async resolveAgent(sessionId) {
          if (sessionId === 'dm-b') return { agent: await resolveWriter() }
          const ag = agentsMap.get(sessionId)
          return ag ? { agent: ag } : { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
        },
        async prompt(request) {
          const sid = request.sessionId
          let ag = agentsMap.get(sid)
          if (!ag && sid === 'dm-b') {
            ag = writerAgent
            agentsMap.set(sid, ag)
          }
          const turn = (turns.get(sid) ?? 0) + 1
          turns.set(sid, turn)
          ag.status = 'running'
          const claimedNotes = ag.inbox.notes.splice(0)
          if (claimedNotes.length > 0) {
            ag.events.push({
              seq: ++seq,
              type: 'agent/inbox/spliced',
              data: { target: 'note', start: 0, removedCount: claimedNotes.length, inserted: [], outcome: 'claimed' },
            })
          }
          const userMsg = createUserMessage({
            content: request.content,
            source: { kind: 'user', rpcId: request.requestId },
          })
          const claimed = [...claimedNotes, userMsg]
          const decision = await runPreStepWaterfall(
            ctx,
            { agent: ag, step: 1, messages: claimed, signal: new AbortController().signal },
            async () => ({ kind: 'enter', messages: claimed }),
          )
          const finalMessages = decision?.kind === 'enter' && Array.isArray(decision.messages) ? decision.messages : []
          turnInputs.push({ sessionId: sid, turn, messages: finalMessages })
          emit(sid, 'turn/start', { turn })
          for (const msg of finalMessages) {
            emit(sid, 'user/message', { content: msg.content, source: msg.source })
          }
          emit(sid, 'assistant/message', { message: { content: [{ type: 'text', text: 'Done.' }] } })
          ag.status = 'idle'
          emit(sid, 'turn/end', { turn, reason: { kind: 'completed' } })
          return { accepted: true, sessionId: sid }
        },
      },
    })
    const rt = createRuntime(ctx, { home })
    rt.dispatchActivationTimeoutMs = activationTimeoutMs
    rt.dispatchFlushTimeoutMs = 40
    rt.ensureCapabilities = async () => {}
    cleanups.push(async () => {
      await rt.ledger?.flush?.()
      await ctx.dispose()
    })
    await rt.load()
    return {
      ctx,
      rt,
      agentsMap,
      writerAgent,
      turnInputs,
      setResolveWriter(fn) { resolveWriter = fn },
    }
  }

  // Trace A: Overlapping cold dispatchNote calls (Call 1 times out, Call 2 is still in-budget
  // when shared activation settles and Call 1's onLateSettle replays BOTH A and B).
  // Both note A and note B must be appended STRICTLY ONCE, and session leases must stay clean.
  {
    const h = await makeColdNoteHost('r3-f1-trace-a', { activationTimeoutMs: 55 })
    const actGate = Promise.withResolvers()
    const sharedActivation = actGate.promise.then(() => {
      h.agentsMap.set('dm-b', h.writerAgent)
      return h.writerAgent
    })
    let leaseCount = 0
    const origWithLease = h.rt.withSessionLease
    h.rt.withSessionLease = (sid, fn) => {
      if (sid === 'dm-b') leaseCount += 1
      return origWithLease(sid, fn)
    }
    h.setResolveWriter(() => sharedActivation)

    // Call 1 (note A) starts at t=0 (deadline t=55ms).
    const p1 = h.rt.dispatchNote('fg:b', 'Note A', { idempotencyKey: 'trace-a-note-1' })
    // Call 2 (note B) starts at t=35ms (deadline t=90ms).
    await delay(35)
    const p2 = h.rt.dispatchNote('fg:b', 'Note B', { idempotencyKey: 'trace-a-note-2' })

    // Wait for Call 1 to time out (~55ms), while Call 2 is STILL in-budget.
    const res1 = await waitWithin(p1, withIoSlack(400), 'Call 1 must time out at actBudgetMs')
    assert.equal(res1.delivered, false)
    assert.equal(res1.queuedInDb, true)
    assert.equal(h.writerAgent.notes.length, 0)

    // Settle shared activation (~65ms total -> within Call 2's budget, after Call 1's timeout!).
    actGate.resolve()
    const res2 = await waitWithin(p2, withIoSlack(400), 'Call 2 must complete within budget')
    await delay(30)

    assert.equal(res2.delivered, true)
    assert.equal(res2.queuedInDb, true)
    assert.ok(leaseCount >= 2, `direct dispatchNote must acquire session lease (got ${leaseCount})`)
    assert.equal(h.rt.sessionPoolStats().activeLeases, 0, 'all session leases must be released')
    const keys = h.writerAgent.notes.map(n => n.opts?.idempotencyKey ?? n.msg?.source?.idempotencyKey)
    assert.equal(keys.filter(k => k === 'trace-a-note-1').length, 1, `Note A must be appended strictly once, got: ${JSON.stringify(keys)}`)
    assert.equal(keys.filter(k => k === 'trace-a-note-2').length, 1, `Note B must be appended strictly once, got: ${JSON.stringify(keys)}`)
    assert.equal(h.writerAgent.notes.length, 2, `expected exactly 2 appended notes (A and B), got ${h.writerAgent.notes.length}`)
  }

  // Trace B: dispatchNote inserts note 1 into SQLite and awaits resolveAgent (in-budget);
  // meanwhile Turn 1 delivers & acks note 1 via pre-step; then dispatchNote's resolveAgent
  // finishes -> MUST NOT append already-acked note 1 into Turn 2!
  {
    const h = await makeColdNoteHost('r3-f1-trace-b', { activationTimeoutMs: 500 })
    const resolveGate = Promise.withResolvers()
    const resolveEntered = Promise.withResolvers()
    let resolveCalls = 0
    h.setResolveWriter(async () => {
      resolveCalls += 1
      if (resolveCalls === 1) {
        resolveEntered.resolve()
        await resolveGate.promise
      }
      h.agentsMap.set('dm-b', h.writerAgent)
      return h.writerAgent
    })

    const notePromise = h.rt.dispatchNote('fg:b', 'Note 1 consumed during Turn 1', { idempotencyKey: 'trace-b-note-1' })
    await waitWithin(resolveEntered.promise, withIoSlack(400), 'dispatchNote must enter cold resolveAgent')
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 1)

    // Turn 1 runs via raw prompt -> agent/pre-step delivers note 1 and user/message acks it in SQLite.
    await h.ctx.sessionController.prompt({
      requestId: 'req-trace-b-turn-1',
      sessionId: 'dm-b',
      mode: 'queue',
      content: [{ type: 'text', text: 'Turn 1 user prompt' }],
    })
    assert.equal(h.turnInputs.length, 1)
    assert.equal(h.turnInputs[0].messages.filter(m => m?.source?.silent === true).length, 1, 'Turn 1 must receive note 1 once')
    assert.equal(h.rt.coordDb.listInbox('fg:b', { unreadOnly: true }).length, 0, 'Turn 1 must ack note 1 in SQLite')

    // Now dispatchNote's in-budget resolveAgent finishes!
    resolveGate.resolve()
    const noteRes = await waitWithin(notePromise, withIoSlack(400), 'dispatchNote must finish cleanly')
    assert.equal(noteRes.delivered, false, 'already-acked note must not be re-appended on direct cold path')
    assert.equal(h.writerAgent.notes.length, 0, 'appendNote must NOT be called after note was already consumed and acked in Turn 1')

    // Turn 2 must receive ZERO silent notes.
    await h.ctx.sessionController.prompt({
      requestId: 'req-trace-b-turn-2',
      sessionId: 'dm-b',
      mode: 'queue',
      content: [{ type: 'text', text: 'Turn 2 user prompt' }],
    })
    assert.equal(h.turnInputs.length, 2)
    assert.equal(h.turnInputs[1].messages.filter(m => m?.source?.silent === true).length, 0, 'Turn 2 must NOT receive already-consumed note 1')
    assert.equal(h.rt.sessionPoolStats().activeLeases, 0)
  }

  // Live chat ownership guard: if Bot switches foreground part during cold resolveAgent,
  // dispatchNote must refuse to append to the stale session.
  {
    const h = await makeColdNoteHost('r3-f1-chat-ownership', { activationTimeoutMs: 500 })
    const resolveGate = Promise.withResolvers()
    const resolveEntered = Promise.withResolvers()
    h.setResolveWriter(async () => {
      resolveEntered.resolve()
      await resolveGate.promise
      h.agentsMap.set('dm-b', h.writerAgent)
      return h.writerAgent
    })

    const notePromise = h.rt.dispatchNote('fg:b', 'Note racing part switch', { idempotencyKey: 'trace-part-switch-1' })
    await waitWithin(resolveEntered.promise, withIoSlack(400), 'dispatchNote must enter resolveAgent')
    h.rt.state.bots.b.sessionId = 'dm-b-new-part'
    resolveGate.resolve()
    const res = await waitWithin(notePromise, withIoSlack(400), 'dispatchNote must settle cleanly')
    assert.equal(res.delivered, false)
    assert.equal(h.writerAgent.notes.length, 0, 'dispatchNote must not append to stale chat session after part switch')
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R3 F4 idle B3/B4 crash recovery): collectAlreadyPresentNoteIdentities ignores unclosed claimedInCurrentTurn when agent is idle', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('r3-f4-idle-claimed')
  const agentsMap = new Map()
  const ctx = {
    get: name => (name === 'agents' ? agentsMap : undefined),
    sessionController: { capabilities: { zeroWakeNote: true, idempotency: true } },
    sessions: { flush: async () => true },
    on: () => () => {},
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
      return () => {}
    },
  }
  const state = {
    bots: {
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b' },
    },
    rooms: {},
    exchanges: [],
  }
  const rt = {
    ctx,
    home,
    state,
    readOnly: () => undefined,
    warn: () => {},
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['dm-b', 'b']]),
  }
  installCoordDb(rt)
  installAdapter(rt)
  cleanups.push(() => { rt.coordDb?.close?.() })

  const { work } = rt.coordDb.ensureForegroundWork({ botId: 'b', sessionId: 'dm-b' })
  const recv = rt.coordDb.receiveMessage({
    workId: work.workId,
    kind: 'note',
    dedupKey: 'crash-claimed-note-1',
    dshIdempotencyKey: 'crash-claimed-note-1',
    bodyPreview: 'Must survive B3/B4 crash',
    payload: { renderedText: '[Note from Chief · FYI only, no reply needed]\nMust survive B3/B4 crash', role: 'note' },
    wake: false,
  })
  const crashedEvents = [
    {
      seq: 1,
      type: 'agent/inbox/spliced',
      data: {
        target: 'note',
        start: 0,
        removedCount: 0,
        inserted: [{
          id: 'n-crash-1',
          source: { idempotencyKey: 'crash-claimed-note-1', coordWorkId: work.workId, coordNoteSeq: recv.message.seq },
        }],
      },
    },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 3,
      type: 'agent/inbox/spliced',
      data: { target: 'note', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' },
    },
  ]

  // 1. Live running agent with claimed note in current turn -> treated as present (do NOT duplicate).
  const runningNotes = []
  const runningAgent = {
    id: 'dm-b',
    status: 'running',
    capabilities: { zeroWakeNote: true, idempotency: true },
    session: { id: 'dm-b', snapshotEvents: () => crashedEvents },
    inbox: { nextStep: [], nextTurn: [], notes: [] },
    appendNote(msg, opts) { runningNotes.push({ msg, opts }) },
  }
  agentsMap.set('dm-b', runningAgent)
  assert.equal(await rt.drainPendingNotes('dm-b'), 0, 'running agent with in-flight claimed note must not be double-appended')
  assert.equal(runningNotes.length, 0)

  // 2. Recovered idle agent after B3/B4 crash (unclosed turn/start + spliced(claimed), no user/message/turn/end)
  //    -> drainPendingNotes MUST still re-deliver the unread SQLite note!
  const recoveredNotes = []
  const recoveredIdleAgent = {
    id: 'dm-b',
    status: 'idle',
    capabilities: { zeroWakeNote: true, idempotency: true },
    session: { id: 'dm-b', snapshotEvents: () => crashedEvents },
    inbox: { nextStep: [], nextTurn: [], notes: [] },
    appendNote(msg, opts) { recoveredNotes.push({ msg, opts }) },
  }
  agentsMap.set('dm-b', recoveredIdleAgent)
  assert.equal(await rt.drainPendingNotes('dm-b'), 1, 'recovered idle agent must re-deliver unread SQLite note after unclosed claimed turn crash')
  assert.equal(recoveredNotes.length, 1)
  assert.equal(recoveredNotes[0].opts?.idempotencyKey, 'crash-claimed-note-1')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R3 F5 late flush guards in delivery.js): late flush resolving after ctx.dispose(), bot deletion, or readOnly never writes/recreates pair ledger files', async () => {
  const unhandled = trackUnhandledRejections()

  // 1. Late flush resolves after ctx.dispose() -> no delivered record / no recreated pair ledger file.
  {
    const flushGate = Promise.withResolvers()
    const { rt, disposeEffects } = makeHarness('r3-f5-dispose', {
      flush: async () => { await flushGate.promise; return true },
      rt: { dispatchFlushTimeoutMs: 30 },
    })
    await assert.rejects(
      () => rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-f5-dispose',
        text: 'Before dispose',
      }),
      err => err?.code === 'coordination/dispatch-timeout' && err?.delivered === true,
    )
    await rt.ledger.flush()
    const bookPath = join(rt.home, 'ledger', 'pair-a-b.jsonl')
    assert.equal(existsSync(bookPath), true)
    assert.equal(rt.exchangesOf('a', 'b').length, 0, 'not marked delivered before flush settles')
    rmSync(bookPath, { force: true })
    assert.equal(existsSync(bookPath), false)

    disposeEffects()
    flushGate.resolve()
    await delay(40)
    await rt.ledger.flush()
    assert.equal(existsSync(bookPath), false, 'late flush after dispose must NOT recreate pair ledger file')
    assert.equal(rt.exchangesOf('a', 'b').length, 0)
  }

  // 2. Late flush resolves after target Bot deletion -> no delivered record / no recreated pair ledger file.
  {
    const flushGate = Promise.withResolvers()
    const { rt, state } = makeHarness('r3-f5-delete-to', {
      flush: async () => { await flushGate.promise; return true },
      rt: { dispatchFlushTimeoutMs: 30 },
    })
    await assert.rejects(
      () => rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-f5-del-to',
        text: 'Before delete to',
      }),
      err => err?.code === 'coordination/dispatch-timeout' && err?.delivered === true,
    )
    await rt.ledger.flush()
    const bookPath = join(rt.home, 'ledger', 'pair-a-b.jsonl')
    rmSync(bookPath, { force: true })
    delete state.bots.b

    flushGate.resolve()
    await delay(40)
    await rt.ledger.flush()
    assert.equal(existsSync(bookPath), false, 'late flush after deleting target Bot must NOT recreate pair ledger file')
  }

  // 3. Late flush resolves after sender Bot deletion -> no delivered record / no recreated pair ledger file.
  {
    const flushGate = Promise.withResolvers()
    const { rt, state } = makeHarness('r3-f5-delete-from', {
      flush: async () => { await flushGate.promise; return true },
      rt: { dispatchFlushTimeoutMs: 30 },
    })
    await assert.rejects(
      () => rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-f5-del-from',
        text: 'Before delete from',
      }),
      err => err?.code === 'coordination/dispatch-timeout' && err?.delivered === true,
    )
    await rt.ledger.flush()
    const bookPath = join(rt.home, 'ledger', 'pair-a-b.jsonl')
    rmSync(bookPath, { force: true })
    delete state.bots.a

    flushGate.resolve()
    await delay(40)
    await rt.ledger.flush()
    assert.equal(existsSync(bookPath), false, 'late flush after deleting sender Bot must NOT recreate pair ledger file')
  }

  // 4. Late flush resolves after entering readOnly mode -> must NOT mark delivered.
  {
    const flushGate = Promise.withResolvers()
    let readOnlyReason
    const { rt } = makeHarness('r3-f5-readonly', {
      flush: async () => { await flushGate.promise; return true },
      rt: {
        dispatchFlushTimeoutMs: 30,
        readOnly: () => readOnlyReason,
      },
    })
    await assert.rejects(
      () => rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-f5-ro',
        text: 'Before readonly',
      }),
      err => err?.code === 'coordination/dispatch-timeout' && err?.delivered === true,
    )
    await rt.ledger.flush()
    readOnlyReason = 'another host holds state.lock'
    flushGate.resolve()
    await delay(40)
    await rt.ledger.flush()
    assert.equal(rt.exchangesOf('a', 'b').length, 0, 'late flush in readOnly mode must NOT mark pair ledger delivered')
  }

  assert.deepEqual(unhandled, [])
})

async function makeGroupFlushHost(tag, { flushTimeoutMs = 40 } = {}) {
  const home = makeHome(tag)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'Review', sessionId: 'c', createdAt: 3 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b', 'c'],
        mode: 'admin',
        admin: 'a',
        named: true,
        sessions: { a: 'ga', b: 'gb', c: 'gc' },
        log: [],
        seq: 0,
        seen: {},
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  const liveEvents = new Map()
  const diskEvents = new Map()
  const agentsMap = new Map()
  const turns = new Map()
  let eventSeq = 0
  let msgCounter = 0
  const flushHandlers = new Map()

  const ensureAgent = (sessionId) => {
    if (agentsMap.has(sessionId)) return agentsMap.get(sessionId)
    const events = []
    liveEvents.set(sessionId, events)
    diskEvents.set(sessionId, [])
    const calls = []
    const held = []
    const nextStep = []
    const recordSplice = (target, msg) => {
      const entry = msg?.id !== undefined ? msg : { ...msg, id: `m-${sessionId}-${++msgCounter}` }
      events.push({
        seq: ++eventSeq,
        type: 'agent/inbox/spliced',
        data: { target, start: 0, removedCount: 0, inserted: [entry] },
      })
      return entry
    }
    const agent = {
      id: sessionId,
      status: 'idle',
      session: {
        id: sessionId,
        header: {},
        snapshotEvents: () => [...events],
      },
      calls,
      inbox: {
        nextStep,
        nextTurn: held,
        remove(id) {
          for (const list of [nextStep, held]) {
            const at = list.findIndex(m => m.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      },
      followup(msg) {
        const entry = recordSplice('next-turn', msg)
        calls.push(entry)
        held.push(entry)
      },
      steer(msg) {
        const entry = recordSplice('next-step', msg)
        calls.push(entry)
        nextStep.push(entry)
      },
      cancel() {},
      async whenIdle() {},
    }
    agentsMap.set(sessionId, agent)
    return agent
  }

  const ctx = fakeContext({
    services: {
      agents: {
        get: id => agentsMap.get(id),
        list: () => [...agentsMap.values()],
      },
      sessionPersistence: {
        async open(sessionId) {
          return {
            async read() {
              return { events: [...(diskEvents.get(sessionId) ?? [])] }
            },
            async close() {},
          }
        },
      },
    },
  })
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's-new' }),
      resolveAgent: async sessionId => ({ agent: ensureAgent(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        const sid = session?.id
        const custom = flushHandlers.get(sid)
        if (custom !== undefined) {
          const ok = await custom(session)
          if (ok === false) return false
        }
        if (typeof sid === 'string' && liveEvents.has(sid)) {
          diskEvents.set(sid, [...liveEvents.get(sid)])
        }
        return true
      },
    },
  })

  const rt = createRuntime(ctx, { home })
  rt.dispatchFlushTimeoutMs = flushTimeoutMs
  cleanups.push(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  const emit = (id, type, data) => {
    const ev = { type, seq: ++eventSeq, data }
    if (liveEvents.has(id)) liveEvents.get(id).push(ev)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, ev)
    }
  }
  const tool = (name, args, sessionId, exec = {}) =>
    rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const beginMemberTurn = (sessionId) => {
    const ag = ensureAgent(sessionId)
    const msg = ag.calls.at(-1)
    ag.inbox.nextTurn.length = 0
    ag.inbox.nextStep.length = 0
    ag.status = 'running'
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: msg.content, source: msg.source })
    return msg
  }
  const finishMemberTurn = (sessionId, replyText) => {
    const ag = ensureAgent(sessionId)
    emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: replyText }] } })
    ag.status = 'idle'
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }
  const abortMemberTurn = (sessionId) => {
    const ag = ensureAgent(sessionId)
    ag.status = 'idle'
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'aborted', reason: { kind: 'user' } } })
  }
  const failMemberTurn = (sessionId, error = { code: 'LLM', message: 'upstream 500' }) => {
    const ag = ensureAgent(sessionId)
    ag.status = 'idle'
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'error', error } })
  }
  const until = async (check, maxMs = 4000, label = 'condition') => {
    const deadline = Date.now() + maxMs
    while (!check() && Date.now() < deadline) await delay(15)
    assert.ok(check(), `Timed out waiting for ${label}`)
  }
  await tool('list_bots', {}, 'a')
  ensureAgent('r1')
  return { ctx, rt, ensureAgent, emit, tool, beginMemberTurn, finishMemberTurn, abortMemberTurn, failMemberTurn, until, flushHandlers, liveEvents, diskEvents }
}

test('Issue #3759 (R3 F2, F3 & F6 in groups.js): hung flush >250ms while idle never duplicates followup or wedges recovery, defers parent result consumption until persistence/reply, and resetBackoff shortens armed long retry timer', async () => {
  const unhandled = trackUnhandledRejections()

  // Finding 2: flushSession hangs >250ms (past the 200ms ledger retry timer) while the member
  // is still `idle` with the message parked in `inbox.nextTurn` -> MUST NOT call followup()
  // a second time and MUST NOT wedge ledger recovery or session leases!
  {
    const h = await makeGroupFlushHost('r3-f2-idle-250ms', { flushTimeoutMs: 40 })
    const gbHold = Promise.withResolvers()
    const gbFlushEntered = Promise.withResolvers()
    let gbFlushCount = 0
    h.flushHandlers.set('gb', async () => {
      gbFlushCount += 1
      if (gbFlushCount === 1) {
        gbFlushEntered.resolve()
        await gbHold.promise
      }
      return true
    })
    cleanups.push(() => { gbHold.resolve() })

    const room = h.rt.roomOf('r1')
    const book = `group-${room.id}`
    const seq = room.seq + 1
    room.seq = seq
    h.rt.ledger.append(book, {
      seq,
      who: 'User',
      text: '@Writer check status after slow flush',
      time: Date.now(),
      dispatch: 'pending',
      rpcId: 'rpc-f2-idle-250',
    })
    await h.rt.ledger.written(book)
    h.rt.roomInbox.set('r1', [{
      text: '@Writer check status after slow flush',
      logged: seq,
      ledgerDispatchSeq: seq,
      rpcId: 'rpc-f2-idle-250',
    }])

    let roundResult
    let roundError
    const stop = new AbortController()
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-f2', signal: stop.signal })
      .then(async (val) => { roundResult = await afterRound(h.rt, 'r1', val) })
      .catch((err) => { roundError = err })

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial enqueue')
    await waitWithin(gbFlushEntered.promise, 2000, 'Writer flush entered')
    // Keep Writer idle with the message parked in inbox.nextTurn strictly past the 200ms retry timer!
    assert.equal(h.ensureAgent('gb').status, 'idle')
    assert.equal(h.ensureAgent('gb').inbox.nextTurn.length, 1)
    await delay(290)

    assert.equal(h.ensureAgent('gb').calls.length, 1, '200ms ledger retry MUST NOT call followup() a second time while live waiter is active')
    assert.equal(h.ensureAgent('gb').inbox.nextTurn.length, 1, 'parked message must stay untouched while live waiter is active')
    assert.equal(h.rt.sessionPoolStats().activeLeases, 0, 'session lease must not be wedged by hung flush or retry')
    assert.equal(h.rt.roomWaiters.size, 1, 'live room waiter must remain active')

    // Now Writer runs its turn and the slow flush settles -> round and ledger both converge cleanly!
    h.beginMemberTurn('gb')
    gbHold.resolve()
    h.finishMemberTurn('gb', 'All clear after 290ms flush stall.')

    await h.until(() => roundResult !== undefined, 3000, 'F2 round completion')
    assert.equal(roundError, undefined)
    await h.until(
      () => h.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && (rec.all === true || rec.botId === 'b')),
      3000,
      'F2 ledger dispatched mark after late flush settles',
    )
    assert.equal(h.ensureAgent('gb').calls.length, 1, 'total followups must remain strictly 1')
  }

  // Finding 2 Part B: When there is NO live waiter (orphaned parked message recovered by
  // ledger reconciler -> wakeParkedRoomDelivery), a hanging ctx.sessions.flush MUST time out
  // within dispatchFlushTimeoutMs and release withSessionLease instead of wedging forever!
  {
    const h = await makeGroupFlushHost('r3-f2-wake-parked-flush-bound', { flushTimeoutMs: 35 })
    const room = h.rt.roomOf('r1')
    const book = `group-${room.id}`
    const seq = room.seq + 1
    room.seq = seq
    h.rt.ledger.append(book, {
      seq,
      who: 'User',
      text: '@Writer orphaned parked message',
      time: Date.now(),
      dispatch: 'pending',
      rpcId: 'rpc-f2-parked-orphan',
    })
    await h.rt.ledger.written(book)
    // Seed an orphaned parked message directly into idle Writer's inbox.nextTurn (no live waiter).
    const gbAgent = h.ensureAgent('gb')
    gbAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '[Group chat "Ops" · the user mentioned you]\n@Writer orphaned parked message' }],
      source: {
        kind: 'bot',
        form: 'relay',
        role: 'room',
        roomId: 'r1',
        exchangeId: `room-ledger:r1:${seq}:b`,
        idempotencyKey: `room-ledger:r1:${seq}:b`,
        ledgerDispatchSeqs: [seq],
      },
    }))
    assert.equal(h.rt.roomWaiters.size, 0)
    // Hang gb flush indefinitely during recovery wake.
    let wakeFlushCalls = 0
    h.flushHandlers.set('gb', () => {
      wakeFlushCalls += 1
      return new Promise(() => {})
    })
    await waitWithin(
      h.rt.recoverPendingRoomLedgerDispatches('r1'),
      600,
      'wakeParkedRoomDelivery must bound hanging flush and not wedge ledger recovery',
    )
    assert.equal(wakeFlushCalls, 1, 'wakeParkedRoomDelivery must have genuinely invoked ctx.sessions.flush')
    assert.equal(gbAgent.calls.length, 2, 'wakeParkedRoomDelivery must have woken the orphaned parked message')
    assert.equal(h.rt.sessionPoolStats().activeLeases, 0, 'session lease must be released after wakeParkedRoomDelivery flush timeout')
    await h.ctx.dispose()
  }

  // Finding 3: Flush-timeout path in roomTurn defers durable parent-result consumption
  // (`consumeParentResults` & `markWorkDeliveredPairs`) until persistence confirms or reply finishes.
  // Nested 3-bot delegation (Chief -> Writer [nested parent room_call] -> Reviewer [child room_call]).
  // Case 3A: Writer's synthesis wake flush times out AND subsequently REJECTS while round aborts ->
  // unread SQLite parent results and apiMeta.results remain intact so recovery can still re-wake Writer!
  {
    const h = await makeGroupFlushHost('r3-f3-reject-preserves', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
        throw new Error('simulated post-timeout disk flush EIO')
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate to Writer who delegates to Reviewer' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-f3a', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })
      .catch(() => { round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate metrics report' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating report coordination to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating metrics collection to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork, 'expected nested room_work for Writer')
    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    // Arm flush hold on Writer's synthesis wake BEFORE Reviewer finishes!
    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Metrics collected: latency=12ms.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    // Wait strictly past the 40ms flush timeout so roomTurn enters the unconfirmed flush path.
    await delay(85)

    // While flush is unconfirmed, SQLite unread parent results, apiMeta.results, and pair marks MUST remain untouched!
    const unreadDuringHang = h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false })
      .filter(m => m.kind === 'result')
    assert.ok(unreadDuringHang.length >= 1, 'unread parent result row must NOT be acked before flush confirms')
    const metaDuringHang = h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta
    assert.ok((metaDuringHang?.results?.length ?? 0) >= 1, `apiMeta.results must NOT be cleared before flush confirms, got: ${JSON.stringify(metaDuringHang)}`)
    assert.equal(
      markedPairs.some(([wid]) => wid === writerParentWork.workId),
      false,
      'markWorkDeliveredPairs must NOT fire before flush confirms',
    )

    // Now the hung flush REJECTS and the round aborts before Writer ever runs!
    gbSynthHold.resolve()
    await delay(40)
    stop.abort()
    h.rt.stopRoomRound?.('r1')
    await h.until(() => round1Done, 3000, 'F3A aborted round completion')

    const unreadAfterReject = h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false })
      .filter(m => m.kind === 'result')
    assert.ok(unreadAfterReject.length >= 1, 'failed post-timeout flush must leave parent result unread for recovery')
    const metaAfterReject = h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta
    assert.ok((metaAfterReject?.results?.length ?? 0) >= 1, 'failed post-timeout flush must preserve apiMeta.results for recovery')
    assert.equal(
      markedPairs.some(([wid]) => wid === writerParentWork.workId),
      false,
      'failed post-timeout flush must NOT call markWorkDeliveredPairs',
    )
    await h.ctx.dispose()
  }

  // Case 3B: Writer's synthesis flush times out, unread parent results stay intact while pending,
  // then Writer finishes answering BEFORE late flush settles -> reply completion finalizes
  // SQLite unread results & apiMeta.results cleanly without triggering a duplicate synthesis wake!
  {
    const h = await makeGroupFlushHost('r3-f3-reply-finalizes', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let roundResult
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate report to Writer' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-f3b', signal: stop.signal })
      .then(async (val) => { roundResult = await afterRound(h.rt, 'r1', val) })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate summary' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating summary to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Draft summary' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating draft to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Summary drafted.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'parent result must still be unread while flush is unconfirmed',
    )
    assert.ok((h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1)

    // Writer finishes answering BEFORE the hung flush settles -> reply completion MUST finalize
    // parent result consumption cleanly so Writer settles done without a duplicate synthesis wake!
    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Final synthesized report from Writer.')

    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'done', 3000, 'Writer nested work settles done before late flush resolves')
    assert.equal(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).filter(m => m.kind === 'result').length,
      0,
      'completing synthesis reply must ack SQLite unread parent results even before late flush resolves',
    )
    assert.deepEqual(h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results ?? [], [])
    assert.equal(h.ensureAgent('gb').calls.length, 2, 'must not trigger a spurious second synthesis wake')

    // Chief wakes with Writer's final report and closes the round cleanly.
    await h.until(() => h.ensureAgent('ga').calls.length === 2, 3000, 'Chief final wake')
    h.beginMemberTurn('ga')
    h.finishMemberTurn('ga', 'All done.')
    await h.until(() => roundResult !== undefined, 3000, 'F3B round completion')

    // Releasing the late flush afterwards must be an idempotent no-op.
    gbSynthHold.resolve()
    await delay(30)
  }

  // Case 3C: Late flush settles `{ ok: true }` BEFORE Writer finishes answering -> finalizes immediately!
  {
    const h = await makeGroupFlushHost('r3-f3-flush-ok-finalizes', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let roundResult
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate audit to Writer' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-f3c', signal: stop.signal })
      .then(async (val) => { roundResult = await afterRound(h.rt, 'r1', val) })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate audit' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating audit.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Run audit' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating audit checks to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Audit passed.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)
    assert.ok(h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'))
    assert.ok((h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1)

    // Release flush BEFORE Writer answers -> onFlushSettled({ ok: true }) immediately consumes results!
    gbSynthHold.resolve()
    await h.until(
      () => h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).filter(m => m.kind === 'result').length === 0,
      2000,
      'onFlushSettled({ ok: true }) must finalize parent results',
    )
    assert.deepEqual(h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results ?? [], [])

    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Audit complete from Writer.')
    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'done', 3000, 'Writer done')

    await h.until(() => h.ensureAgent('ga').calls.length === 2, 3000, 'Chief final wake')
    h.beginMemberTurn('ga')
    h.finishMemberTurn('ga', 'Audit signed off.')
    await h.until(() => roundResult !== undefined, 3000, 'F3C round completion')
  }

  // Finding 6: schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true }) cancels an
  // already-armed long backoff timer (>=1600ms) and reschedules immediately at 200ms so late
  // flush settlement converges promptly.
  {
    const h = await makeGroupFlushHost('r3-f6-reset-backoff', { flushTimeoutMs: 30 })
    const initialFlushHold = Promise.withResolvers()
    const initialFlushEntered = Promise.withResolvers()
    let blockAllGbFlushes = true
    let gbFlushAttempts = 0
    h.flushHandlers.set('gb', async () => {
      gbFlushAttempts += 1
      if (gbFlushAttempts === 1) {
        initialFlushEntered.resolve()
        await initialFlushHold.promise
        return true
      }
      if (blockAllGbFlushes) {
        await new Promise(() => {})
      }
      return true
    })
    cleanups.push(() => { blockAllGbFlushes = false; initialFlushHold.resolve() })

    const room = h.rt.roomOf('r1')
    const book = `group-${room.id}`
    const seq = room.seq + 1
    room.seq = seq
    h.rt.ledger.append(book, {
      seq,
      who: 'User',
      text: '@Writer escalate backoff then recover fast',
      time: Date.now(),
      dispatch: 'pending',
      rpcId: 'rpc-f6-backoff',
    })
    await h.rt.ledger.written(book)
    h.rt.roomInbox.set('r1', [{
      text: '@Writer escalate backoff then recover fast',
      logged: seq,
      ledgerDispatchSeq: seq,
      rpcId: 'rpc-f6-backoff',
    }])

    let roundResult
    const stop = new AbortController()
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-f6', signal: stop.signal })
      .then(async (val) => { roundResult = await afterRound(h.rt, 'r1', val) })

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'F6 Writer enqueue')
    await waitWithin(initialFlushEntered.promise, 2000, 'F6 initial flush entered')
    await delay(50)

    // Complete Writer's turn in memory while ALL gb flushes remain blocked so disk receipt stays missing
    // across retry delays 200ms (attempt 1), 400ms (attempt 2), 800ms (attempt 3) -> arms 1600ms timer!
    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Done in memory while disk flush is stalled.')
    await h.until(() => roundResult !== undefined, 2000, 'F6 round finishes in memory')

    // Wait until retry attempt #4 has executed a blocked flush check and armed the 1600ms backoff timer
    // (gbFlushAttempts: 1=deliver, 2=retry@200ms, 3=retry@400ms, 4=retry@800ms -> arms 1600ms timer).
    await h.until(() => gbFlushAttempts >= 4, 3000, 'backoff retries climb to 1600ms timer')
    // Let the 4th flush attempt time out (30ms) and arm the 1600ms timer.
    await delay(70)
    assert.equal(
      h.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq),
      false,
      'ledger must still be pending before slow flush settles',
    )

    // Unblock flushes and resolve the original slow flush -> triggers onFlushSettled({ ok: true })
    // -> schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true }) MUST shorten the 1600ms timer to 200ms!
    const releasedAt = performance.now()
    blockAllGbFlushes = false
    initialFlushHold.resolve()

    await h.until(
      () => h.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && (rec.all === true || rec.botId === 'b')),
      1200,
      'F6 resetBackoff must shorten armed 1600ms timer and converge promptly',
    )
    const convergeMs = performance.now() - releasedAt
    assert.ok(convergeMs < 900, `expected resetBackoff convergence well under 900ms (200ms timer), took ${Math.round(convergeMs)}ms`)
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R4 P1-1): synthesis wake with flush timeout + { approval / working } does NOT release synthesisWakeSeq in round finally or trigger duplicate synthesis wake', async () => {
  const unhandled = trackUnhandledRejections()

  // Subcase A: flush timeout + `{ approval: true }` return -> round finally keeps synthesisWakeSeq claimed.
  {
    const h = await makeGroupFlushHost('r4-p1-1-approval', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate to Writer and Reviewer' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p1-1a', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Synthesize report' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating report to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Gather metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating metrics to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork, 'expected nested room_work for Writer')

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Metrics gathered.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    // Preconditions: flush timed out so unread parent result is still unacked in SQLite.
    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'parent result must stay unread while flush is pending',
    )

    // Writer yields `{ approval: true }` -> Round 1 closes naturally and runs round `finally`.
    h.rt.yieldRoomTurn('gb')
    await h.until(() => round1Done, 3000, 'Round 1 closes after approval yield')

    // A concurrent rescan via `settleRoomBatches()` MUST see `synthesisWakeSeq` still claimed
    // (NOT released in round `finally`) and therefore MUST NOT post a duplicate synthesis wake!
    const roomCallsBefore = h.ensureAgent('r1').calls.length
    await h.rt.settleRoomBatches()
    assert.equal(
      (h.rt.roomInbox.get('r1') ?? []).length,
      0,
      'settleRoomBatches MUST NOT queue a duplicate synthesis wake after flush timeout + approval yield',
    )
    assert.equal(
      h.ensureAgent('r1').calls.length,
      roomCallsBefore,
      'settleRoomBatches MUST NOT relay a duplicate synthesis wake to the room session',
    )
    assert.equal(h.ensureAgent('gb').calls.length, 2, 'Writer must not receive a duplicate synthesis wake')

    // Writer now finishes its synthesis turn via lateRoomReply -> settles cleanly as `done`.
    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Synthesized report after approval.')
    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'done', 3000, 'Writer settles done after late approval reply')
    assert.equal(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).filter(m => m.kind === 'result').length,
      0,
    )
    gbSynthHold.resolve()
    await delay(30)
    await h.ctx.dispose()
  }

  // Subcase B: flush timeout + busy session (`{ working: true }` return) -> round finally keeps synthesisWakeSeq claimed.
  {
    const h = await makeGroupFlushHost('r4-p1-1-busy-working', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate busy synthesis test' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p1-1b', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Synthesize busy report' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect busy metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    // Simulate Writer currently busy on another turn when its synthesis wake arrives ->
    // `roomTurn` steers the synthesis wake and returns `{ working: true }` right after flush timeout.
    h.rt.live.set('gb', { turn: 99, since: Date.now() })
    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Busy metrics ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer busy synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer busy synthesis flush entered')
    await h.until(() => round1Done, 3000, 'Round 1 closes after busy { working: true } return')

    // Prior turn finishes (gb no longer in `rt.live`) while the steered synthesis wake is queued.
    h.rt.live.delete('gb')
    const roomCallsBefore = h.ensureAgent('r1').calls.length
    await h.rt.settleRoomBatches()
    assert.equal(
      (h.rt.roomInbox.get('r1') ?? []).length,
      0,
      'settleRoomBatches MUST NOT queue a duplicate synthesis wake after flush timeout + busy { working: true }',
    )
    assert.equal(h.ensureAgent('r1').calls.length, roomCallsBefore)
    assert.equal(h.ensureAgent('gb').calls.length, 2)

    gbSynthHold.resolve()
    await delay(30)
    await h.ctx.dispose()
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R4 P1-2): slow flush where member yields and completes via lateRoomReply BEFORE flush settles finalizes parent results and settles workId done without leak', async () => {
  const unhandled = trackUnhandledRejections()
  // Large flush timeout (5s) so flush NEVER times out — purely slow in-flight flush!
  const h = await makeGroupFlushHost('r4-p1-2-slow-flush-late-reply', { flushTimeoutMs: 5000 })
  const gbSynthHold = Promise.withResolvers()
  const gbSynthEntered = Promise.withResolvers()
  let holdNextGbFlush = false
  h.flushHandlers.set('gb', async () => {
    if (holdNextGbFlush) {
      holdNextGbFlush = false
      gbSynthEntered.resolve()
      await gbSynthHold.promise
    }
    return true
  })
  cleanups.push(() => { gbSynthHold.resolve() })

  const stop = new AbortController()
  let roundResult
  cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
  h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate slow-flush lateRoomReply check' }], source: { kind: 'user' } })
  void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p1-2', signal: stop.signal })
    .then(async (val) => { roundResult = await afterRound(h.rt, 'r1', val) })

  await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
  h.beginMemberTurn('ga')
  await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate release check' }, 'ga')
  h.finishMemberTurn('ga', 'Delegating release check to Writer.')

  await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
  h.beginMemberTurn('gb')
  await h.tool('delegate_work', { to: 'Reviewer', goal: 'Verify artifacts' }, 'gb')
  h.finishMemberTurn('gb', 'Delegating artifact check to Reviewer.')

  await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
  const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
    .find(w => w.kind === 'room_work' && w.roomId === 'r1')
  assert.ok(writerParentWork, 'expected nested room_work for Writer')

  const markedPairs = []
  const origMarkPairs = h.rt.markWorkDeliveredPairs
  h.rt.markWorkDeliveredPairs = (...args) => {
    markedPairs.push(args)
    return origMarkPairs?.(...args)
  }

  holdNextGbFlush = true
  h.beginMemberTurn('gc')
  h.finishMemberTurn('gc', 'Artifacts verified.')

  // Synthesis wake enqueues synchronously and blocks inside slow ctx.sessions.flush (well below 5s timeout).
  await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
  await waitWithin(gbSynthEntered.promise, 2000, 'Writer slow flush entered')
  assert.equal(h.rt.roomWaiters.size, 1, 'Writer waiter must be live while slow flush is pending')
  assert.ok(
    h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
    'unread parent result must still exist before lateRoomReply runs',
  )
  assert.equal(markedPairs.filter(([wid]) => wid === writerParentWork.workId).length, 0)

  // While slow flush is STILL pending (onDelivered has NOT run yet):
  // Writer begins turn, triggers approval (deleting rt.roomWaiters), user approves quickly,
  // and Writer finishes turn -> enters `lateRoomReply` BEFORE `flush()` settles!
  h.beginMemberTurn('gb')
  h.rt.yieldRoomTurn('gb')
  assert.equal(h.rt.roomWaiters.size, 0, 'approval yield must remove roomWaiter so turn/end routes to lateRoomReply')
  h.finishMemberTurn('gb', 'Release artifacts verified and approved.')

  // `finalizeLateTurnDelivery` MUST run inside `lateRoomReply` BEFORE `unreadChildResultsOf(workId)`,
  // consuming unread results and settling `writerParentWork` cleanly as `done` while flush is still blocked!
  await h.until(
    () => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'done',
    2000,
    'writerParentWork must settle done via lateRoomReply BEFORE slow flush settles',
  )
  assert.equal(
    h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).filter(m => m.kind === 'result').length,
    0,
    'lateRoomReply must have finalized and acked unread parent results before unreadChildResultsOf',
  )
  assert.deepEqual(h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results ?? [], [])
  assert.equal(markedPairs.filter(([wid]) => wid === writerParentWork.workId).length, 1, 'markWorkDeliveredPairs must run exactly once inside lateRoomReply')
  assert.equal(h.ensureAgent('gb').calls.length, 2, 'must not spawn a duplicate synthesis wake')

  // Now resolve the slow flush cleanly -> onDelivered({ persisted: true }) must be an idempotent no-op
  // (no double finalization, no leak) and Chief completes the round cleanly.
  gbSynthHold.resolve()
  await h.until(() => h.ensureAgent('ga').calls.length === 2, 3000, 'Chief final wake after Writer done')
  h.beginMemberTurn('ga')
  h.finishMemberTurn('ga', 'Release approved.')
  await h.until(() => roundResult !== undefined, 3000, 'R4 P1-2 round completion')

  assert.equal(markedPairs.filter(([wid]) => wid === writerParentWork.workId).length, 1, 'late flush settle must remain idempotent and never double-finalize')
  assert.equal(h.rt.coordDb.getWork(writerParentWork.workId)?.status, 'done')
  assert.equal(h.ensureAgent('gb').calls.length, 2)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R4 P2-1): onFlushSettled({ ok: true }) after late turn abort/failure or during await rt.turnChanges respects dropLateTurnDelivery and does NOT consume unread parent results', async () => {
  const unhandled = trackUnhandledRejections()

  // Subcase A: Flush timeout -> member yields `{ approval: true }` -> late turn ABORTS
  // (`finishLateRoomExchange` -> `dropLateTurnDelivery`) -> slow flush resolves `{ ok: true }`
  // -> `onFlushSettled` MUST NOT consume unread parent results!
  {
    const h = await makeGroupFlushHost('r4-p2-1-late-abort', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate late abort flush-ok check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p2-1a', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate abort check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect abort metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Abort test data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    // Writer begins synthesis turn, yields approval -> Round 1 closes naturally (slot.status = 'waiting-approval', !signal.aborted).
    h.beginMemberTurn('gb')
    h.rt.yieldRoomTurn('gb')
    await h.until(() => round1Done, 3000, 'Round 1 closes cleanly after approval yield')

    // Late turn ABORTS -> turns.js routes to `finishLateRoomExchange(exchangeId)` -> `dropLateTurnDelivery(exchangeId)`.
    h.abortMemberTurn('gb')
    await delay(30)

    // Slow flush now resolves `{ ok: true }` -> `onFlushSettled({ ok: true })` MUST be a no-op!
    gbSynthHold.resolve()
    await delay(60)

    const unreadAfterAbort = h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false })
      .filter(m => m.kind === 'result')
    assert.ok(unreadAfterAbort.length >= 1, 'onFlushSettled({ ok: true }) after late turn abort MUST NOT ack unread parent results')
    assert.ok(
      (h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1,
      'onFlushSettled({ ok: true }) after late turn abort MUST preserve apiMeta.results',
    )
    assert.equal(
      markedPairs.filter(([wid]) => wid === writerParentWork.workId).length,
      0,
      'onFlushSettled({ ok: true }) after late turn abort MUST NOT call markWorkDeliveredPairs',
    )

    // R5 P1-1: `dropLateTurnDelivery` invoked by `finishLateRoomExchange` MUST also release
    // `synthesisWakeSeq` so a subsequent `settleRoomBatches()` re-wakes `writerParentWork`
    // instead of permanently deadlocking it in `running`!
    const roomCallsBeforeRecover = h.ensureAgent('r1').calls.length
    await h.rt.settleRoomBatches()
    assert.ok(
      h.ensureAgent('r1').calls.length > roomCallsBeforeRecover,
      'settleRoomBatches MUST wake the room session to re-dispatch writerParentWork once late turn abort releases synthesisWakeSeq',
    )
    const recoverRelay = h.ensureAgent('r1').calls.at(-1)
    assert.equal(recoverRelay?.source?.role, 'post')
    assert.equal(recoverRelay?.source?.resumeWorkId, writerParentWork.workId)
    h.beginMemberTurn('r1')
    const stop2 = new AbortController()
    let round2Done = false
    cleanups.push(() => { stop2.abort(); h.rt.stopRoomRound?.('r1') })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p2-1a-recover', signal: stop2.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round2Done = true })
    await h.until(() => h.ensureAgent('gb').calls.length === 3, 3000, 'Writer re-woken synthesis turn in Round 2')
    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Recovered synthesis report after late abort.')
    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'done', 3000, 'writerParentWork settles done after recovery')
    await h.until(() => h.ensureAgent('ga').calls.length === 2, 3000, 'Chief wakes after recovered synthesis')
    h.beginMemberTurn('ga')
    h.finishMemberTurn('ga', 'Confirmed recovered report.')
    await h.until(() => round2Done, 3000, 'Round 2 finishes cleanly after recovery')
    await h.ctx.dispose()
  }

  // Subcase B: Flush timeout -> member yields `{ approval: true }` -> late turn FAILS
  // (`lateRoomFailure` -> `dropLateTurnDelivery`) -> slow flush resolves `{ ok: true }`
  // -> `onFlushSettled` MUST NOT consume unread parent results!
  {
    const h = await makeGroupFlushHost('r4-p2-1-late-fail', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate late failure flush-ok check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p2-1b', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate fail check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect fail metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Fail test data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    h.beginMemberTurn('gb')
    h.rt.yieldRoomTurn('gb')
    await h.until(() => round1Done, 3000, 'Round 1 closes cleanly after approval yield')

    // Late turn FAILS -> `lateRoomFailure` calls `dropLateTurnDelivery(exchangeId)`.
    h.failMemberTurn('gb', { code: 'LLM', message: 'simulated model 500' })
    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'failed', 3000, 'lateRoomFailure settles work failed')

    // Slow flush now resolves `{ ok: true }` -> `onFlushSettled({ ok: true })` MUST NOT consume unread results!
    gbSynthHold.resolve()
    await delay(60)

    const unreadAfterFail = h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false })
      .filter(m => m.kind === 'result')
    assert.ok(unreadAfterFail.length >= 1, 'onFlushSettled({ ok: true }) after lateRoomFailure MUST NOT ack unread parent results')
    assert.ok(
      (h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1,
      'onFlushSettled({ ok: true }) after lateRoomFailure MUST preserve apiMeta.results',
    )
    assert.equal(
      markedPairs.filter(([wid]) => wid === writerParentWork.workId).length,
      0,
      'onFlushSettled({ ok: true }) after lateRoomFailure MUST NOT call markWorkDeliveredPairs',
    )
    await h.ctx.dispose()
  }

  // Subcase C: Flush timeout -> in-round turn fails while `memberTurn` suspends at `await rt.turnChanges`
  // (when `slot.status` is still `'speaking'` and `!signal.aborted`) -> slow flush resolves `{ ok: true }`
  // during `await rt.turnChanges` -> `onFlushSettled` MUST NOT consume unread parent results!
  {
    const h = await makeGroupFlushHost('r4-p2-1-turn-changes-window', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    const turnChangesEntered = Promise.withResolvers()
    const turnChangesRelease = Promise.withResolvers()
    let holdNextGbFlush = false
    let holdNextGbTurnChanges = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    const origTurnChanges = h.rt.turnChanges
    h.rt.turnChanges = async (sid, turn) => {
      if (sid === 'gb' && holdNextGbTurnChanges) {
        holdNextGbTurnChanges = false
        turnChangesEntered.resolve()
        await turnChangesRelease.promise
        return undefined
      }
      return origTurnChanges?.(sid, turn)
    }
    cleanups.push(() => { gbSynthHold.resolve(); turnChangesRelease.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate turnChanges race check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r4-p2-1c', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate turnChanges race' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect turnChanges data' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'turnChanges data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    // In-round failure while `memberTurn` suspends at `await rt.turnChanges` (slot.status is still 'speaking'!).
    holdNextGbTurnChanges = true
    h.beginMemberTurn('gb')
    h.failMemberTurn('gb', { code: 'LLM', message: 'in-round model failure' })
    await waitWithin(turnChangesEntered.promise, 2000, 'memberTurn suspended at await rt.turnChanges')

    // Resolve slow flush `{ ok: true }` RIGHT INSIDE the `await rt.turnChanges` window!
    gbSynthHold.resolve()
    await delay(50)
    turnChangesRelease.resolve()
    await h.until(() => round1Done, 3000, 'Round 1 finishes after in-round failure')

    const unreadAfterTurnChanges = h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false })
      .filter(m => m.kind === 'result')
    assert.ok(unreadAfterTurnChanges.length >= 1, 'onFlushSettled({ ok: true }) during await rt.turnChanges after failure MUST NOT ack unread parent results')
    assert.ok(
      (h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1,
      'onFlushSettled({ ok: true }) during await rt.turnChanges after failure MUST preserve apiMeta.results',
    )
    assert.equal(
      markedPairs.filter(([wid]) => wid === writerParentWork.workId).length,
      0,
      'onFlushSettled({ ok: true }) during await rt.turnChanges after failure MUST NOT call markWorkDeliveredPairs',
    )
    // R5 P1-2: in-round synthesis failure MUST settle `writerParentWork` as `failed` directly
    // (NOT wedge in `running` and NOT trigger a failure retry loop via `resumeParentWithUnreadResults`).
    assert.equal(
      h.rt.coordDb.getWork(writerParentWork.workId)?.status,
      'failed',
      'in-round synthesis failure after flush timeout MUST settle writerParentWork as failed',
    )
    assert.equal(
      h.ensureAgent('gb').calls.length,
      2,
      'in-round synthesis failure MUST NOT re-wake Writer in a retry loop',
    )
    assert.equal(
      (h.rt.roomInbox.get('r1') ?? []).length,
      0,
      'in-round synthesis failure MUST NOT enqueue a retry synthesis wake',
    )
    await h.ctx.dispose()
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R5 P1-2): fast in-round synthesis failure before non-timeout flush settles and aborted round cancellation settle cleanly without retry loops or aborted-round posts', async () => {
  const unhandled = trackUnhandledRejections()

  // Subcase A: Non-timeout slow flush (`5000ms` budget) where Writer's synthesis turn fails quickly
  // in-round BEFORE `flush()` resolves -> `finish({ failure })` drops `pendingLateTurnDeliveries`
  // before `onDelivered({ persisted: true })` runs, leaving `unreadResults` non-empty ->
  // `memberTurn` MUST settle `writerParentWork` directly as `failed` (NOT retry loop, NOT wedge)
  // while preserving SQLite unread results & `apiMeta.results`.
  {
    const h = await makeGroupFlushHost('r5-p1-2-fast-fail-non-timeout', { flushTimeoutMs: 5000 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate fast-fail non-timeout check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r5-p1-2a', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate fast-fail check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect fast-fail metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Fast-fail metrics collected.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer non-timeout flush entered')

    // Writer begins and FAILS quickly BEFORE the non-timeout `flush()` resolves!
    h.beginMemberTurn('gb')
    h.failMemberTurn('gb', { code: 'LLM', message: 'fast in-round 500 before flush resolves' })
    await delay(20)

    // Now the normal (non-timeout) flush completes cleanly (`true`).
    gbSynthHold.resolve()
    await h.until(() => round1Done, 3000, 'Round 1 settles after fast in-round failure')

    assert.equal(
      h.rt.coordDb.getWork(writerParentWork.workId)?.status,
      'failed',
      'fast in-round failure before non-timeout flush settles MUST settle writerParentWork as failed',
    )
    assert.equal(
      h.ensureAgent('gb').calls.length,
      2,
      'fast in-round failure MUST NOT enter a resumeParentWithUnreadResults retry loop',
    )
    assert.equal(
      (h.rt.roomInbox.get('r1') ?? []).length,
      0,
      'fast in-round failure MUST NOT post a retry synthesis wake to roomInbox',
    )
    const unreadAfterFastFail = h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false })
      .filter(m => m.kind === 'result')
    assert.ok(unreadAfterFastFail.length >= 1, 'fast in-round failure MUST preserve SQLite unread parent results')
    assert.ok(
      (h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1,
      'fast in-round failure MUST preserve apiMeta.results',
    )
    assert.equal(
      markedPairs.filter(([wid]) => wid === writerParentWork.workId).length,
      0,
      'fast in-round failure MUST NOT call markWorkDeliveredPairs',
    )
    await h.ctx.dispose()
  }

  // Subcase B: Flush-timeout synthesis wake delivered (`slot.deliveredResultWake === true`),
  // then round aborts (`signal.aborted`, `slot.status === 'cancelled'`) -> MUST NOT call
  // `resumeParentWithUnreadResults` / `postToRoom` into the aborted round, and MUST settle
  // `writerParentWork` as `stopped` while preserving SQLite unread results & `apiMeta.results`.
  {
    const h = await makeGroupFlushHost('r5-p1-2-aborted-cancel-delivered', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate aborted cancel delivered check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r5-p1-2b', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate abort cancel check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect abort cancel metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Abort cancel metrics ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    const roomCallsBeforeAbort = h.ensureAgent('r1').calls.length
    stop.abort()
    h.rt.stopRoomRound?.('r1')
    await h.until(() => round1Done, 3000, 'Round 1 aborts cleanly')

    assert.equal(
      h.rt.coordDb.getWork(writerParentWork.workId)?.status,
      'stopped',
      'aborted synthesis wake after delivery MUST settle writerParentWork as stopped',
    )
    assert.equal(
      (h.rt.roomInbox.get('r1') ?? []).length,
      0,
      'aborted round MUST NOT post a synthesis wake into roomInbox',
    )
    assert.equal(
      h.ensureAgent('r1').calls.length,
      roomCallsBeforeAbort,
      'aborted round MUST NOT call postToRoom to wake the room session',
    )
    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'aborted flush-timeout synthesis wake MUST preserve unread results',
    )
    gbSynthHold.resolve()
    await delay(30)
    await h.ctx.dispose()
  }

  // Subcase C: Round aborts BEFORE synthesis delivery completes (`slot.deliveredResultWake !== true`)
  // -> MUST NOT call `postToRoom` into aborted round, MUST NOT mark `writerParentWork` terminal,
  // and MUST release `synthesisWakeSeq` so `settleRoomBatches()` recovers it cleanly!
  {
    const h = await makeGroupFlushHost('r5-p1-2-aborted-cancel-undelivered', { flushTimeoutMs: 40 })
    const resolveHold = Promise.withResolvers()
    const resolveEntered = Promise.withResolvers()
    let holdNextGbResolve = false
    const origResolve = h.ctx.sessionController.resolveAgent
    h.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'gb' && holdNextGbResolve) {
        holdNextGbResolve = false
        resolveEntered.resolve()
        await resolveHold.promise
      }
      return origResolve(sid)
    }
    cleanups.push(() => { resolveHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate aborted cancel undelivered check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r5-p1-2c', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate undelivered abort check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect undelivered abort metrics' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    holdNextGbResolve = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Undelivered abort metrics ready.')

    await waitWithin(resolveEntered.promise, 3000, 'Writer synthesis resolveAgent entered')
    const roomCallsBeforeAbort = h.ensureAgent('r1').calls.length
    stop.abort()
    h.rt.stopRoomRound?.('r1')
    resolveHold.resolve()
    await h.until(() => round1Done, 3000, 'Round 1 aborts before synthesis delivery')

    assert.equal(h.ensureAgent('gb').calls.length, 1, 'shouldEnqueue guard must skip enqueueing after abort')
    assert.equal(
      (h.rt.roomInbox.get('r1') ?? []).length,
      0,
      'undelivered aborted cancel MUST NOT post into the aborted round',
    )
    assert.equal(h.ensureAgent('r1').calls.length, roomCallsBeforeAbort)
    assert.notEqual(
      h.rt.coordDb.getWork(writerParentWork.workId)?.status,
      'stopped',
      'undelivered aborted synthesis wake MUST remain non-terminal for recovery',
    )

    // Subsequent recovery via `settleRoomBatches()` MUST re-wake `writerParentWork`!
    await h.rt.settleRoomBatches()
    assert.ok(
      h.ensureAgent('r1').calls.length > roomCallsBeforeAbort,
      'settleRoomBatches MUST recover undelivered aborted synthesis wake',
    )
    assert.equal(h.ensureAgent('r1').calls.at(-1)?.source?.resumeWorkId, writerParentWork.workId)
    await h.ctx.dispose()
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R5 P2-1): stopRoomTurn removing queued late turn from agent.inbox calls finishLateRoomExchange and releases synthesisWakeSeq; round abort loop drops yielded late-turn deliveries', async () => {
  const unhandled = trackUnhandledRejections()

  // Subcase A: Queued late synthesis turn (`{ working: true }` on busy member + flush timeout)
  // removed from `agent.inbox` by `stopRoomTurn` -> MUST call `finishLateRoomExchange(exchangeId)`,
  // clean up `pendingLateTurnDeliveries` (so late `onFlushSettled({ ok: true })` is a no-op),
  // and release `synthesisWakeSeq` so `settleRoomBatches()` re-wakes `writerParentWork`!
  {
    const h = await makeGroupFlushHost('r5-p2-1-stop-room-turn-inbox', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate queued stopRoomTurn check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r5-p2-1a', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate queued stop check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect queued stop data' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    const finishedLateExchanges = []
    const origFinishLate = h.rt.finishLateRoomExchange
    h.rt.finishLateRoomExchange = (exchangeId, opts) => {
      finishedLateExchanges.push(exchangeId)
      return origFinishLate?.(exchangeId, opts)
    }

    // Writer is currently busy on an unrelated earlier turn -> synthesis wake is steered into
    // `gb.inbox.nextStep` and Round 1 closes naturally with `{ working: true }` after flush timeout.
    h.rt.live.set('gb', { turn: 99, since: Date.now(), info: { exchangeId: 'earlier-unrelated-turn' } })
    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Queued stop data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer busy synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer busy synthesis flush entered')
    await h.until(() => round1Done, 3000, 'Round 1 closes with { working: true }')

    const gbAgent = h.ensureAgent('gb')
    const queuedSynthMsg = gbAgent.inbox.nextStep.find(m => m.source?.work === writerParentWork.workId)
    assert.ok(queuedSynthMsg?.source?.exchangeId, 'expected synthesis wake parked in gb.inbox.nextStep')
    const synthExchangeId = queuedSynthMsg.source.exchangeId

    // Stop the queued synthesis turn directly via `stopRoomTurn` (`agent.inbox.remove`).
    await h.rt.stopRoomTurn('gb', synthExchangeId)

    assert.equal(
      gbAgent.inbox.nextStep.some(m => m.source?.exchangeId === synthExchangeId),
      false,
      'stopRoomTurn must remove queued synthesis message from agent.inbox',
    )
    assert.ok(
      finishedLateExchanges.includes(synthExchangeId),
      `stopRoomTurn removing queued message MUST invoke finishLateRoomExchange(${synthExchangeId})`,
    )

    // Late flush now resolves `{ ok: true }` -> MUST NOT finalize/ack unread results because
    // `pendingLateTurnDeliveries` was cleaned up by `finishLateRoomExchange`!
    gbSynthHold.resolve()
    await delay(60)
    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'onFlushSettled({ ok: true }) after stopRoomTurn inbox removal MUST NOT ack unread parent results',
    )
    assert.ok((h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1)
    assert.equal(markedPairs.filter(([wid]) => wid === writerParentWork.workId).length, 0)

    // Earlier unrelated turn ends -> `settleRoomBatches()` MUST re-wake `writerParentWork`
    // because `synthesisWakeSeq` was released when `stopRoomTurn` dropped the queued delivery!
    h.rt.live.delete('gb')
    const roomCallsBeforeRecover = h.ensureAgent('r1').calls.length
    await h.rt.settleRoomBatches()
    assert.ok(
      h.ensureAgent('r1').calls.length > roomCallsBeforeRecover,
      'settleRoomBatches MUST re-wake writerParentWork after stopRoomTurn removes queued synthesis wake',
    )
    assert.equal(h.ensureAgent('r1').calls.at(-1)?.source?.resumeWorkId, writerParentWork.workId)

    h.beginMemberTurn('r1')
    const stop2 = new AbortController()
    let round2Done = false
    cleanups.push(() => { stop2.abort(); h.rt.stopRoomRound?.('r1') })
    void h.tool('group_relay', {}, 'r1', { callId: 'call-r5-p2-1a-recover', signal: stop2.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round2Done = true })
    await h.until(() => h.ensureAgent('gb').calls.length === 3, 3000, 'Writer receives recovered synthesis wake')
    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Recovered synthesis after stopRoomTurn inbox removal.')
    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'done', 3000, 'writerParentWork settles done after recovery')
    await h.until(() => h.ensureAgent('ga').calls.length === 2, 3000, 'Chief wakes after recovered synthesis')
    h.beginMemberTurn('ga')
    h.finishMemberTurn('ga', 'All confirmed.')
    await h.until(() => round2Done, 3000, 'Round 2 finishes cleanly')
    await h.ctx.dispose()
  }

  // Subcase B: Round abort loop drops `pendingLateTurnDeliveries` for an already-yielded
  // (`{ approval: true }`) synthesis turn even when `stopRoomTurn` finds no running turn or
  // queued inbox entry -> prevents late `onFlushSettled({ ok: true })` from acking unread results
  // AND releases `synthesisWakeSeq` so `settleRoomBatches()` can recover `writerParentWork`.
  {
    const h = await makeGroupFlushHost('r5-p2-1-round-abort-yielded', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate round abort yielded check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { agent: h.ensureAgent('r1'), callId: 'call-r5-p2-1b', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate round abort yielded check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect round abort yielded data' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Round abort yielded data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    // Keep Round 1 open by posting an in-round Bot request to Reviewer BEFORE Writer yields `{ approval: true }`.
    await h.tool('post_to_group', { group: 'Ops', message: '@Reviewer keep round open while Writer yields', intent: 'request', report_back: false }, 'a')
    await h.until(() => h.ensureAgent('gc').calls.length === 2, 3000, 'Reviewer second slot holds Round 1 open')

    // Writer yields `{ approval: true }` while Round 1 stays open (Writer's `done` is already
    // settled, so round abort will NOT trigger Writer's `finish(null)`). Also clear `gb.inbox`
    // and keep `gb` absent from `rt.live` so `stopRoomTurn` is a no-op; ONLY the round abort
    // loop's `dropLateTurnDelivery(turn.exchangeId)` can drop `pendingLateTurnDeliveries`!
    const gbAgent = h.ensureAgent('gb')
    gbAgent.inbox.nextTurn.length = 0
    gbAgent.inbox.nextStep.length = 0
    h.rt.yieldRoomTurn('gb')
    await delay(20)
    assert.equal(round1Done, false, 'Round 1 must still be open because Reviewer slot is speaking')

    // Now abort Round 1!
    stop.abort()
    h.rt.stopRoomRound?.('r1')
    await h.until(() => round1Done, 3000, 'Round 1 aborts cleanly')

    // Resolve slow flush `{ ok: true }` -> MUST NOT ack unread results because round abort loop
    // called `dropLateTurnDelivery(turn.exchangeId)`!
    gbSynthHold.resolve()
    await delay(60)
    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'onFlushSettled({ ok: true }) after round abort MUST NOT ack unread results of yielded synthesis turn',
    )
    assert.ok((h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1)

    // `synthesisWakeSeq` MUST have been released by the round abort loop's `dropLateTurnDelivery`!
    const roomCallsBeforeRecover = h.ensureAgent('r1').calls.length
    await h.rt.settleRoomBatches()
    assert.ok(
      h.ensureAgent('r1').calls.length > roomCallsBeforeRecover,
      `settleRoomBatches MUST re-wake writerParentWork after round abort drops yielded synthesis delivery (status=${h.rt.coordDb.getWork(writerParentWork.workId)?.status}, roomActive=${h.rt.roomActive('r1')}, gbCalls=${h.ensureAgent('gb').calls.length}, r1Calls=${h.ensureAgent('r1').calls.length})`,
    )
    assert.equal(h.ensureAgent('r1').calls.at(-1)?.source?.resumeWorkId, writerParentWork.workId)
    await h.ctx.dispose()
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (R6 P1-1 & P2-1): single-member cancel while round stays open settles stopped without resurrecting synthesis, and late flush skips already-terminal works', async () => {
  const unhandled = trackUnhandledRejections()

  // Subcase A (R6 P1-1): Writer synthesis wake hits flush timeout (`slot.deliveredResultWake = true`,
  // SQLite unread result still present). While Round 1 stays open (`roundAborted === false`),
  // single-member cancel (`turn/end aborted` / `stopMemberWork`) cancels ONLY Writer ->
  // `memberTurn` MUST NOT call `resumeParentWithUnreadResults` to resurrect Writer and MUST
  // settle `writerParentWork` as `stopped`.
  {
    const h = await makeGroupFlushHost('r6-p1-1-single-member-cancel', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate single-member cancel check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { agent: h.ensureAgent('r1'), callId: 'call-r6-p1-1', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate single-member cancel check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect single-member cancel data' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Single-member cancel data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    // Keep Round 1 open with an active Reviewer slot so `roundAborted === false` during cancel.
    await h.tool('post_to_group', { group: 'Ops', message: '@Reviewer stay busy while Writer is cancelled', intent: 'request', report_back: false }, 'a')
    await h.until(() => h.ensureAgent('gc').calls.length === 2, 3000, 'Reviewer second slot keeps Round 1 open')
    h.beginMemberTurn('gc')

    // Cancel ONLY Writer (simulating `stopMemberWork` / `agent.cancel`) while Round 1 stays open.
    h.beginMemberTurn('gb')
    h.emit('gb', 'turn/end', { turn: h.ensureAgent('gb').turn, reason: { kind: 'aborted' } })
    h.ensureAgent('gb').status = 'idle'
    await h.until(() => h.rt.coordDb.getWork(writerParentWork.workId)?.status === 'stopped', 3000, 'writerParentWork settles stopped without resurrecting')

    assert.equal(h.ensureAgent('gb').calls.length, 2, 'single-member cancel MUST NOT resurrect Writer with a new synthesis turn')
    assert.equal(round1Done, false, 'Round 1 remained open (roundAborted === false) during single-member cancel')

    // Let slow flush settle `{ ok: true }` after cancel -> MUST NOT ack unread results.
    gbSynthHold.resolve()
    await delay(40)
    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'late flush after single-member cancel MUST preserve SQLite unread results',
    )

    // Finish Reviewer & Chief so Round 1 wraps cleanly.
    h.finishMemberTurn('gc', 'Reviewer done.')
    await h.until(() => h.ensureAgent('ga').calls.length === 2 || round1Done, 3000, 'Chief wakes or Round 1 closes')
    if (!round1Done && h.ensureAgent('ga').calls.length === 2) {
      h.beginMemberTurn('ga')
      h.finishMemberTurn('ga', 'Noted Writer stopped.')
    }
    await h.until(() => round1Done, 3000, 'Round 1 finishes cleanly')
    await h.ctx.dispose()
  }

  // Subcase B (R6 P2-1): Yielded synthesis turn ends Round 1 naturally, then `writerParentWork`
  // is stopped out-of-band (`coordDb.stopWork`) before slow `flush()` resolves `{ ok: true }` ->
  // `finalizeDurableDelivery` MUST see terminal status and skip `consumeParentResults` & `markWorkDeliveredPairs`.
  {
    const h = await makeGroupFlushHost('r6-p2-1-terminal-out-of-band', { flushTimeoutMs: 40 })
    const gbSynthHold = Promise.withResolvers()
    const gbSynthEntered = Promise.withResolvers()
    let holdNextGbFlush = false
    h.flushHandlers.set('gb', async () => {
      if (holdNextGbFlush) {
        holdNextGbFlush = false
        gbSynthEntered.resolve()
        await gbSynthHold.promise
      }
      return true
    })
    cleanups.push(() => { gbSynthHold.resolve() })

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief delegate out-of-band stop check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { agent: h.ensureAgent('r1'), callId: 'call-r6-p2-1', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Coordinate out-of-band stop check' }, 'ga')
    h.finishMemberTurn('ga', 'Delegating to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer initial turn')
    h.beginMemberTurn('gb')
    await h.tool('delegate_work', { to: 'Reviewer', goal: 'Collect out-of-band stop data' }, 'gb')
    h.finishMemberTurn('gb', 'Delegating to Reviewer.')

    await h.until(() => h.ensureAgent('gc').calls.length === 1, 2000, 'Reviewer child turn')
    const writerParentWork = h.rt.coordDb.listWorks({ botId: 'b', limit: 20 })
      .find(w => w.kind === 'room_work' && w.roomId === 'r1')
    assert.ok(writerParentWork)

    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    holdNextGbFlush = true
    h.beginMemberTurn('gc')
    h.finishMemberTurn('gc', 'Out-of-band stop data ready.')

    await h.until(() => h.ensureAgent('gb').calls.length === 2, 3000, 'Writer synthesis wake enqueue')
    await waitWithin(gbSynthEntered.promise, 2000, 'Writer synthesis flush entered')
    await delay(85)

    // Writer yields `{ approval: true }` and Round 1 closes naturally (no abort!).
    h.rt.yieldRoomTurn('gb')
    await h.until(() => round1Done, 3000, 'Round 1 closes naturally after approval yield')

    // Stop `writerParentWork` out-of-band in SQLite while `pendingLateTurnDeliveries` still holds the entry.
    h.rt.coordDb.stopWork(writerParentWork.workId, { summary: 'stopped out of band' })
    assert.equal(h.rt.coordDb.getWork(writerParentWork.workId)?.status, 'stopped')

    // Now the slow flush resolves `{ ok: true }` -> MUST NOT ack unread results or mark pairs delivered!
    gbSynthHold.resolve()
    await delay(60)
    assert.ok(
      h.rt.coordDb.listInbox(writerParentWork.workId, { unreadOnly: true, includeNotes: false }).some(m => m.kind === 'result'),
      'late onFlushSettled({ ok: true }) MUST NOT ack unread results for an already-terminal work',
    )
    assert.ok(
      (h.rt.coordDb.getWork(writerParentWork.workId)?.apiMeta?.results?.length ?? 0) >= 1,
      'late onFlushSettled({ ok: true }) MUST preserve apiMeta.results for an already-terminal work',
    )
    assert.equal(
      markedPairs.filter(([wid]) => wid === writerParentWork.workId).length,
      0,
      'late onFlushSettled({ ok: true }) MUST NOT call markWorkDeliveredPairs for an already-terminal work',
    )
    await h.ctx.dispose()
  }

  // Subcase C (R7 P1): Top-level SQLite `room_caller` fan-out (`slot.resultWorkIds`) settles
  // `status === 'done'` BEFORE attaching to the caller's result-wake slot -> `finalizeDurableDelivery`
  // MUST NOT skip `'done'` (it MUST run `markResultWakeDelivered` & `markWorkDeliveredPairs`),
  // while still skipping `'stopped'` / `'failed'`.
  {
    const h = await makeGroupFlushHost('r7-p1-room-caller-result-work-ids', { flushTimeoutMs: 5000 })
    const markedPairs = []
    const origMarkPairs = h.rt.markWorkDeliveredPairs
    h.rt.markWorkDeliveredPairs = (...args) => {
      markedPairs.push(args)
      return origMarkPairs?.(...args)
    }

    const stop = new AbortController()
    let round1Done = false
    cleanups.push(() => { stop.abort(); h.rt.stopRoomRound?.('r1') })
    h.emit('r1', 'user/message', { content: [{ type: 'text', text: 'Chief top-level fan-out check' }], source: { kind: 'user' } })
    void h.tool('group_relay', {}, 'r1', { agent: h.ensureAgent('r1'), callId: 'call-r7-p1', signal: stop.signal })
      .then(async (val) => { await afterRound(h.rt, 'r1', val); round1Done = true })

    await h.until(() => h.ensureAgent('ga').calls.length === 1, 2000, 'Chief initial turn')
    h.beginMemberTurn('ga')
    await h.tool('delegate_work', { to: 'Writer', goal: 'Top-level fan-out leaf' }, 'ga')
    h.finishMemberTurn('ga', 'Delegated to Writer.')

    await h.until(() => h.ensureAgent('gb').calls.length === 1, 2000, 'Writer child turn')
    const callerWork = h.rt.coordDb.listWorks({ botId: 'a', limit: 20 })
      .find(w => w.workId.startsWith('rw_caller_') && w.roomId === 'r1')
    assert.ok(callerWork, 'top-level room_caller work exists in SQLite')

    h.beginMemberTurn('gb')
    h.finishMemberTurn('gb', 'Top-level leaf finished.')

    await h.until(() => h.ensureAgent('ga').calls.length === 2, 3000, 'Chief receives top-level result wake')
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done', 'room_caller is already done before result wake')
    assert.ok(
      markedPairs.some(([wid]) => wid === callerWork.workId),
      'finalizeDurableDelivery MUST call markWorkDeliveredPairs for done top-level room_caller in resultWorkIds',
    )

    h.beginMemberTurn('ga')
    h.finishMemberTurn('ga', 'Received top-level result.')
    await h.until(() => round1Done, 3000, 'Round 1 finishes cleanly')

    // Replaying a duplicate roomResult for the already-delivered `callerWork.workId` onto an open round
    // must be deduplicated by `markResultWakeDelivered(callerWork.workId)` (0 slots added).
    const probeRound = {
      roomId: 'r1',
      room: h.rt.roomOf('r1'),
      slots: [],
      abort: new AbortController(),
      nudge() {},
      closed: false,
      starting: false,
    }
    h.rt.roomProgress.set('r-after-done', probeRound)
    await h.rt.postToRoom(h.rt.roomOf('r1'), h.rt.botOf('b'), 'Duplicate replay of top-level result', {
      done: true,
      askedBy: 'a',
      parentWorkId: callerWork.workId,
      route: roomResult('a', callerWork.workId),
    })
    assert.equal(probeRound.slots.length, 0, 'markResultWakeDelivered MUST deduplicate replayed roomResult for done room_caller')
    h.rt.roomProgress.delete('r-after-done')
    await h.ctx.dispose()
  }

  assert.deepEqual(unhandled, [])
})
