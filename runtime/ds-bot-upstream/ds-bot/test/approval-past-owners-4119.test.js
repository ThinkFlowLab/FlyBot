import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { install as installCoordDb, TERMINAL_WORK_STATUSES as TERMINAL } from '../src/host/coordination-db.js'
import { ESCALATION, install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installFolders } from '../src/host/folders.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { install as installInbox } from '../src/host/inbox.js'
import { install as installStore } from '../src/host/store.js'
import { foregroundApprovalsOf } from '../src/client/approval-match.js'
import { roomApprovals } from '../src/client/member-model.js'
import { fakeContext } from './fake-ctx.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const ticks = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick() }

function makeHarness(t, { team, withBotTasks = false, extraRt = {}, services = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4119-'))
  const home = join(root, 'bot')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const statePath = join(home, 'state.json')
  if (team !== undefined) {
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      revision: 1,
      mainBotIds: [],
      bots: {},
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      views: {},
      switching: {},
      prefs: {},
      ...team,
    }, null, 2))
  }

  const listeners = new Map()
  const disposers = []
  const warnings = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let index = 0
    const next = () => {
      const fn = list[index++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }

  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')), info() {} },
    get: name => services[name],
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
  }

  const rt = {
    ctx,
    home,
    dshHome,
    statePath,
    config: {},
    teamTools: [],
    live: new Map(),
    warn: (...args) => warnings.push(args.join(' ')),
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    keepGroupLine: (_roomId, line) => line,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    ...extraRt,
  }

  installStore(rt)
  installCoordDb(rt)
  if (withBotTasks) installBotTasks(rt)
  const beforeApprovals = disposers.length
  installApprovals(rt)
  const approvalDisposers = disposers.slice(beforeApprovals)
  installInbox(rt)

  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    const db = rt.existingCoordDb?.()
    db?.close?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const ask = (request, next = async () => 'unavailable') => runChain('approval/request', request, next)
  const preExecute = exec => runChain('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  const disposeApprovals = () => {
    for (const fn of approvalDisposers) fn?.()
  }

  return { rt, ctx, listeners, warnings, ask, preExecute, disposeApprovals }
}

const agentOf = (id, header = {}) => ({ id, session: { id, header: { id, ...header } } })

test('claims delegate_work approvals from pastOwners segments and retired tasks across restart', async (t) => {
  const { rt, ask } = makeHarness(t, {
    withBotTasks: true,
    team: {
      mainBotIds: ['b1'],
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-current',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old-seg', endedAt: 100 }],
          tasks: [
            { id: 'task-active', sessionId: 'b1-task-retired-on-boot', status: 'running', title: 'Nightly sync' },
            { id: 'task-done', sessionId: 'b1-task-settled', status: 'stopped', title: 'Earlier sync' },
          ],
        },
      },
    },
  })

  await rt.load()
  const retired = await rt.reconcileTasksAfterRestart()
  assert.equal(retired.retiredStateTasks, 1)
  assert.equal(rt.chatOwners.has('b1-old-seg'), false)
  assert.equal(rt.chatOwners.has('b1-task-retired-on-boot'), false)
  assert.equal(rt.taskOwners.has('b1-task-retired-on-boot'), false)
  assert.equal(rt.pastOwners.get('b1-task-retired-on-boot')?.botId, 'b1')

  for (const sid of ['b1-old-seg', 'b1-task-retired-on-boot', 'b1-task-settled']) {
    let nextCalls = 0
    const pending = ask(
      { agent: agentOf(sid), toolName: 'delegate_work', callId: `call-${sid}`, reason: 'Delegate follow-up' },
      async () => { nextCalls += 1; return 'unavailable' },
    )
    await ticks()

    assert.equal(nextCalls, 0, `${sid} should be owned by DS Bot without racing DSH fallback`)
    const list = rt.approvalsView()
    assert.equal(list.length, 1)
    assert.equal(list[0].botId, 'b1')
    assert.equal(list[0].sessionId, sid)
    assert.equal(list[0].tool, 'delegate_work')
    assert.equal(list[0].answerable, true)
    assert.equal('archived' in list[0], false)

    const inbox = rt.inboxView()
    assert.equal(inbox.counts.decide, 1)
    assert.equal(inbox.items[0].kind, 'approval')
    assert.equal(inbox.items[0].ref, list[0].id)
    assert.equal(inbox.items[0].botId, 'b1')

    const expectedTaskId = sid === 'b1-task-retired-on-boot' ? 'task-active' : (sid === 'b1-task-settled' ? 'task-done' : undefined)
    assert.equal(list[0].taskId, expectedTaskId)
    assert.equal(inbox.items[0].taskId, expectedTaskId)

    const tail = foregroundApprovalsOf(list, 'b1', 'b1-current')
    assert.deepEqual(tail.map(entry => entry.id), expectedTaskId === undefined ? [list[0].id] : [])

    rt.answerApproval(list[0].id, 'allow')
    assert.equal(await pending, 'allowed-once')
    assert.equal(rt.approvalsView().length, 0)
  }
})

test('routes pastOwners group member segments to group approvals and redacts vault shell', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Eng',
          members: ['b1'],
          sessions: { b1: 'g-b1-cur' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 50 }] },
        },
      },
    },
  })
  await rt.load()

  let nextCalls = 0
  const pending = ask(
    { agent: agentOf('g-b1-old'), toolName: VAULT_SHELL_TOOL, callId: 'c-vault', reason: 'secret-token-leak' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  await ticks()

  assert.equal(nextCalls, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 1)
  assert.equal(list[0].botId, 'b1')
  assert.equal(list[0].roomId, 'r1')
  assert.equal(list[0].reason, 'Run a vault command with approval.')
  assert.equal(foregroundApprovalsOf(list, 'b1', 'b1').length, 0)

  const grouped = roomApprovals(
    { id: 'r1', members: ['b1'] },
    { approvals: list },
    { asks: {} },
    { byId: { b1: { id: 'b1', name: 'Chief' } } },
  )
  assert.deepEqual(grouped.map(item => item.id), [list[0].id])

  const inbox = rt.inboxView()
  assert.equal(inbox.items.length, 1)
  assert.equal(inbox.items[0].roomId, 'r1')
  assert.equal(inbox.items[0].botId, 'b1')

  rt.answerApproval(list[0].id, 'reject')
  assert.equal(await pending, 'rejected')
})

test('claims state.switching DM and group sessions, keeps live ownership precedence, and ignores prototype keys', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-live', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: { id: 'r1', sessionId: 'r1', name: 'Eng', members: ['b1'], sessions: {} },
      },
      switching: {
        'b1-live': { botId: 'b1', since: 10 },
        'b1-sw': { botId: 'b1', missing: true, since: 10 },
        'g-sw': { botId: 'b1', roomId: 'r1', since: 20 },
      },
    },
  })
  await rt.load()

  let swNext = 0
  const dmPending = ask(
    { agent: agentOf('b1-sw'), toolName: 'delegate_work', callId: 'c-sw', reason: 'Switch in flight' },
    async () => { swNext += 1; return 'unavailable' },
  )
  const groupPending = ask(
    { agent: agentOf('g-sw'), toolName: 'delegate_work', callId: 'c-gsw', reason: 'Group switch in flight' },
    async () => { swNext += 1; return 'unavailable' },
  )
  await ticks()
  assert.equal(swNext, 0)
  const entries = rt.approvalsView()
  assert.equal(entries.length, 2)
  assert.equal(entries.find(e => e.sessionId === 'b1-sw')?.roomId, undefined)
  assert.equal(entries.find(e => e.sessionId === 'g-sw')?.roomId, 'r1')
  for (const entry of entries) rt.answerApproval(entry.id, 'allow')
  assert.deepEqual(await Promise.all([dmPending, groupPending]), ['allowed-once', 'allowed-once'])

  // Pre-commit switching entry still in chatOwners keeps live behavior (calls next).
  let liveNext = 0
  const livePending = ask(
    { agent: agentOf('b1-live'), toolName: 'bash', callId: 'c-live', reason: 'Live during pre-commit' },
    async () => { liveNext += 1; return 'rejected' },
  )
  assert.equal(await livePending, 'rejected')
  assert.equal(liveNext, 1)

  // Prototype keys on state.switching must never be treated as owned sessions.
  let protoNext = 0
  assert.equal(
    await ask(
      { agent: agentOf('constructor'), toolName: 'bash', callId: 'c-proto', reason: 'Proto key' },
      async () => { protoNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(protoNext, 1)
  assert.equal(rt.approvalsView().length, 0)
})

test('claims subagent of archived/unresolvable pastOwners parent without closing on unavailable next', async (t) => {
  const headers = {
    'sub-mid': { id: 'sub-mid', origin: 'subagent', parentSession: 'b1-old' },
  }
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
    },
    extraRt: {
      readSessionHeader: async id => headers[id],
      resolveAgent: async () => { throw new Error('archived parent cannot be resolved') },
    },
  })
  await rt.load()

  let nextCalls = 0
  const directChild = agentOf('sub-1', { origin: 'subagent', parentSession: 'b1-old' })
  const nestedChild = agentOf('sub-2', { origin: 'subagent', parentSession: 'sub-mid' })
  const p1 = ask(
    { agent: directChild, toolName: 'delegate_work', callId: 'c-sub1', reason: 'Subagent of old segment' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  const p2 = ask(
    { agent: nestedChild, toolName: 'delegate_work', callId: 'c-sub2', reason: 'Nested subagent of old segment' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  await ticks()

  assert.equal(nextCalls, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 2)
  for (const entry of list) {
    assert.equal(entry.botId, 'b1')
    assert.equal(entry.ownerSessionId, 'b1-old')
    assert.equal(entry.answerable, true)
    rt.answerApproval(entry.id, 'allow')
  }
  assert.deepEqual(await Promise.all([p1, p2]), ['allowed-once', 'allowed-once'])

  // Live own-chat subagent still fails closed when the downstream host returns unavailable.
  let liveChildNext = 0
  const liveChild = agentOf('sub-live', { origin: 'subagent', parentSession: 'b1-cur' })
  assert.equal(
    await ask(
      { agent: liveChild, toolName: 'bash', callId: 'c-live-sub', reason: 'Live subagent' },
      async () => { liveChildNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(liveChildNext, 1)
  assert.equal(rt.approvalsView().length, 0)
})

test('waits for rt.load() during cold start for approval/request and requestLocalApproval, and honors abort/rejection', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
    },
    extraRt: {
      isFullAccessSession: () => true,
    },
  })

  const origLoad = rt.load
  let releaseLoad
  const gate = new Promise(resolve => { releaseLoad = resolve })
  rt.load = async () => {
    await gate
    return origLoad()
  }
  assert.equal(rt.hasLoaded(), false)

  let ownedNext = 0
  const owned = ask(
    { agent: agentOf('b1-old'), toolName: 'delegate_work', callId: 'c-cold', reason: 'Cold start' },
    async () => { ownedNext += 1; return 'unavailable' },
  )
  const coldChild = ask(
    { agent: agentOf('sub-cold', { origin: 'subagent', parentSession: 'b1-old' }), toolName: 'delegate_work', callId: 'c-cold-sub', reason: 'Cold subagent' },
    async () => { ownedNext += 1; return 'unavailable' },
  )
  const coldLocal = rt.requestActionApproval(
    { agent: agentOf('b1-old'), toolName: 'schedule_script', callId: 'c-cold-local', reason: 'Mandatory cold local' },
    { kind: 'script-schedule' },
  )
  let foreignNext = 0
  const foreign = ask(
    { agent: agentOf('stranger'), toolName: 'bash', callId: 'c-stranger', reason: 'Foreign' },
    async () => { foreignNext += 1; return 'unavailable' },
  )
  const abortController = new AbortController()
  let abortedNext = 0
  const aborted = ask(
    { agent: agentOf('b1-old'), toolName: 'bash', callId: 'c-abort', reason: 'Abort while loading', signal: abortController.signal },
    async () => { abortedNext += 1; return 'unavailable' },
  )

  await ticks()
  assert.equal(ownedNext, 0)
  assert.equal(foreignNext, 0)
  assert.equal(rt.approvalsView().length, 0)

  abortController.abort()
  assert.equal(await aborted, 'cancelled')
  assert.equal(abortedNext, 0)

  releaseLoad()
  assert.equal(await foreign, 'unavailable')
  assert.equal(foreignNext, 1)
  await ticks()

  assert.equal(ownedNext, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 3)
  assert.deepEqual(list.map(e => e.sessionId).sort(), ['b1-old', 'b1-old', 'sub-cold'])
  for (const entry of list) rt.answerApproval(entry.id, 'allow')
  assert.deepEqual(await Promise.all([owned, coldChild, coldLocal]), ['allowed-once', 'allowed-once', 'allowed-once'])

  // A rejecting cold-start load warns and falls through cleanly to next().
  const failing = makeHarness(t)
  failing.rt.load = async () => { throw new Error('disk unavailable') }
  let failNext = 0
  assert.equal(
    await failing.ask(
      { agent: agentOf('b1-old'), toolName: 'bash', callId: 'c-fail', reason: 'Load failure' },
      async () => { failNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(failNext, 1)
  assert.ok(failing.warnings.some(msg => msg.includes('disk unavailable')))
})

test('ignores pure room parts, deleted bots, foreign sessions, user forks, and post-shutdown cold-start arrivals', async (t) => {
  const { rt, ask, disposeApprovals } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-cur',
          name: 'Eng',
          members: ['b1'],
          parts: [{ sessionId: 'r1-old-part', endedAt: 10 }],
        },
      },
      switching: {
        // Unrelated switching entry for a pure room part must not override pastOwners.
        'r1-old-part': { botId: 'b1', roomId: 'r1', since: 10 },
        'r1-sw-part': { roomId: 'r1', since: 11 },
        'ghost-sw': { botId: 'deleted-bot', since: 12 },
      },
    },
  })
  await rt.load()
  rt.pastOwners.set('ghost-past', { botId: 'deleted-bot' })

  const cases = [
    agentOf('r1-old-part'),
    agentOf('r1-sw-part'),
    agentOf('ghost-sw'),
    agentOf('ghost-past'),
    agentOf('unowned-session'),
    agentOf('user-fork', { origin: 'user', parentSession: 'b1-old' }),
  ]
  for (const agent of cases) {
    let nextCalls = 0
    const outcome = await ask(
      { agent, toolName: 'bash', callId: `c-${agent.id}`, reason: 'Should fall through' },
      async () => { nextCalls += 1; return 'unavailable' },
    )
    assert.equal(outcome, 'unavailable', `${agent.id} must fall through`)
    assert.equal(nextCalls, 1)
  }
  assert.equal(rt.approvalsView().length, 0)

  // Disposal while waiting for rt.load() cancels without inserting a pending entry.
  const shutting = makeHarness(t, {
    team: {
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1, segments: [{ sessionId: 'b1-old', endedAt: 10 }] } },
    },
  })
  const origLoad = shutting.rt.load
  let release
  const gate = new Promise(resolve => { release = resolve })
  shutting.rt.load = async () => { await gate; return origLoad() }
  const inFlight = shutting.ask({ agent: agentOf('b1-old'), toolName: 'bash', callId: 'c-shut', reason: 'Shutdown race' })
  await ticks()
  shutting.disposeApprovals()
  release()
  assert.equal(await inFlight, 'cancelled')
  assert.equal(shutting.rt.approvalsView().length, 0)
  disposeApprovals()
})

test('blocks alwaysAllow, skips stale auto-review, and isolates coordDb foreground work for pastOwners', async (t) => {
  let resolvableCalls = 0
  let reviewModelCalls = 0
  const { rt, ask, preExecute, ctx } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          permission: 'review',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
    },
    extraRt: {
      resolvableExtraDirs: async () => { resolvableCalls += 1; return ['/tmp/external'] },
      prepareGrantExtraDirs: async () => { throw new Error('must not be called') },
      defaultBotModel: async () => { reviewModelCalls += 1; return 'mock/review' },
    },
  })
  ctx.llm = {
    listConfigurableProviders: () => [{ provider: 'mock' }],
    async *stream() { reviewModelCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  await rt.load()

  const db = rt.coordDb
  const fg = db.ensureForegroundWork({ botId: 'b1', sessionId: 'b1-cur' }).work

  const oldAgent = agentOf('b1-old')
  await preExecute({
    agent: oldAgent,
    callId: 'c-write',
    name: 'write',
    arguments: { file_path: '/tmp/external/a.txt', content: 'hi', sandbox_permissions: 'danger-full-access' },
  })
  const pending = ask({
    agent: oldAgent,
    toolName: 'write',
    callId: 'c-write',
    reason: `${ESCALATION} write outside workspace`,
  })
  await ticks()

  const entry = rt.approvalsView()[0]
  assert.ok(entry)
  assert.equal(entry.review, undefined, 'archived segment must not run automatic review on stale context')
  assert.equal(entry.alwaysAllow, undefined, 'archived segment must remain strictly one-time')
  assert.equal(resolvableCalls, 0)
  assert.equal(reviewModelCalls, 0)
  assert.throws(() => rt.answerApproval(entry.id, 'always'), { code: 'bot/refused' })

  // Newer foreground work bound to b1-cur must not acquire a blocking wait from b1-old.
  assert.equal(db.listWaits({ workId: fg.workId, kind: 'approval', status: 'open' }).length, 0)
  assert.equal(db.getForegroundWork('b1').sessionId, 'b1-cur')

  rt.answerApproval(entry.id, 'allow')
  assert.equal(await pending, 'allowed-once')

  // TOCTOU: live during preExecute, then rotated to pastOwners before approval/request still withholds alwaysAllow.
  const curAgent = agentOf('b1-cur')
  rt.botOf('b1').permission = 'workspace-write'
  await preExecute({
    agent: curAgent,
    callId: 'c-toctou',
    name: 'write',
    arguments: { file_path: '/tmp/external/b.txt', content: 'hi', sandbox_permissions: 'danger-full-access' },
  })
  rt.chatOwners.delete('b1-cur')
  rt.pastOwners.set('b1-cur', { botId: 'b1' })
  const toctouPending = ask({
    agent: curAgent,
    toolName: 'write',
    callId: 'c-toctou',
    reason: `${ESCALATION} write after rollover`,
  })
  await ticks()
  const toctouEntry = rt.approvalsView()[0]
  assert.ok(toctouEntry)
  assert.equal(toctouEntry.alwaysAllow, undefined)
  assert.equal(resolvableCalls, 0)
  rt.answerApproval(toctouEntry.id, 'reject')
  assert.equal(await toctouPending, 'rejected')

  // Without an existing foreground row, an archived segment does not create fg:b2 pinned to b2-old.
  const noFg = makeHarness(t, {
    team: {
      bots: {
        b2: {
          id: 'b2',
          sessionId: 'b2-cur',
          name: 'Worker',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b2-old', endedAt: 10 }, { sessionId: 'b2-bound', endedAt: 20 }],
        },
      },
    },
  })
  await noFg.rt.load()
  const pNoFg = noFg.ask({ agent: agentOf('b2-old'), toolName: 'delegate_work', callId: 'c-nofg', reason: 'No fg row' })
  await ticks()
  assert.equal(noFg.rt.coordDb.getForegroundWork('b2'), undefined)
  noFg.rt.answerApproval(noFg.rt.approvalsView()[0].id, 'allow')
  assert.equal(await pNoFg, 'allowed-once')

  // When a non-terminal work is directly bound to the archived session, its wait is still recorded and settled.
  const boundWork = noFg.rt.coordDb.ensureForegroundWork({ botId: 'b2', sessionId: 'b2-bound' }).work
  const pBound = noFg.ask({ agent: agentOf('b2-bound'), toolName: 'delegate_work', callId: 'c-bound', reason: 'Bound work' })
  await ticks()
  assert.equal(noFg.rt.coordDb.listWaits({ workId: boundWork.workId, kind: 'approval', status: 'open' }).length, 1)
  noFg.rt.answerApproval(noFg.rt.approvalsView()[0].id, 'allow')
  assert.equal(await pBound, 'allowed-once')
  assert.equal(noFg.rt.coordDb.listWaits({ workId: boundWork.workId, kind: 'approval', status: 'open' }).length, 0)
})

test('preserves retired group taskId without yielding live group turns and isolates archived alwaysAllow async TOCTOU', async (t) => {
  const yielded = []
  let resolveDirs
  const { rt, ask, preExecute } = makeHarness(t, {
    withBotTasks: true,
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          tasks: [
            { id: 'task-grp', title: 'Group task', sessionId: 'b1-task-grp', roomId: 'r1', status: 'stopped', finishedAt: 50, updatedAt: 50 },
          ],
        },
      },
      rooms: {
        r1: { id: 'r1', sessionId: 'r1-relay', name: 'Eng', members: ['b1'], sessions: { b1: 'g-b1-live' } },
      },
    },
    extraRt: {
      yieldRoomTurn: (sid) => { yielded.push(sid) },
      resolvableExtraDirs: () => new Promise((resolve) => { resolveDirs = resolve }),
    },
  })
  await rt.load()

  const pendingTask = ask({ agent: agentOf('b1-task-grp'), toolName: 'delegate_work', callId: 'c-grp-task', reason: 'Retired group task' })
  await ticks()
  const [taskEntry] = rt.approvalsView()
  assert.equal(taskEntry.taskId, 'task-grp')
  assert.equal(taskEntry.taskTitle, 'Group task')
  assert.equal(taskEntry.roomId, 'r1')
  assert.deepEqual(yielded, ['b1-task-grp'])
  assert.equal(foregroundApprovalsOf(rt.approvalsView(), 'b1', 'b1-cur').length, 0)
  rt.answerApproval(taskEntry.id, 'allow')
  assert.equal(await pendingTask, 'allowed-once')

  // Async TOCTOU: session rolls over while resolvableExtraDirs is still in flight.
  const liveAgent = agentOf('b1-cur')
  await preExecute({ agent: liveAgent, name: 'write', callId: 'c-async-toctou', arguments: { path: '/tmp/a', sandbox_permissions: 'require_escalated' } })
  const pendingAsync = ask({ agent: liveAgent, toolName: 'write', callId: 'c-async-toctou', reason: `${ESCALATION} async rollover` })
  await ticks()
  assert.equal(typeof resolveDirs, 'function')
  rt.chatOwners.delete('b1-cur')
  rt.pastOwners.set('b1-cur', { botId: 'b1' })
  resolveDirs(['/tmp'])
  await ticks()
  const [asyncEntry] = rt.approvalsView()
  assert.equal(asyncEntry.alwaysAllow, undefined)
  rt.answerApproval(asyncEntry.id, 'reject')
  assert.equal(await pendingAsync, 'rejected')
})

test('live group API run ignores archived group segment approvals while still waiting on live group approvals', async (t) => {
  const { createRunCoordinator } = await import('../src/host/api/runs.js')
  let sentRequestId
  const { rt, ask, listeners } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Eng',
          members: ['b1'],
          sessions: { b1: 'g-b1-live' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 50 }] },
        },
      },
    },
    extraRt: {
      sendUser: async ({ requestId }) => {
        sentRequestId = requestId
        rt.prepareApiGroupPrompt?.(requestId)?.('r1-relay')
        return { ok: true, seq: 1 }
      },
      stopRoom: async () => {},
      stopBot: async () => {},
      roomWorkSnapshot: () => ({ state: 'idle', members: [] }),
    },
  })
  await rt.load()
  const auth = {
    canAccessGroup: () => true,
    hasScope: () => true,
    audit: () => {},
    acquireRunSlot: () => ({ ok: true, release: () => {} }),
  }
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(() => runs.dispose())

  const principal = { keyId: 'k1', name: 'test', scopes: ['run', 'read', 'approval'], assertRoomAccess: () => ({ ok: true }), assertBotAccess: () => ({ ok: true }) }
  const started = await runs.startGroupRun({ principal, room: rt.roomOf('r1'), text: 'ping' })
  assert.ok(started?.run?.runId)
  const runId = started.run.runId
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ id: 'r1-relay' }, { type: 'turn/start', data: { turn: 1 } })
    fn({ id: 'r1-relay' }, { type: 'user/message', data: { source: { rpcId: sentRequestId } } })
  }
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Open an approval from an archived group member segment — must NOT put the live run into waiting_human.
  const pendingArchived = ask({ agent: agentOf('g-b1-old'), toolName: 'delegate_work', callId: 'c-old-grp', reason: 'Old segment approval' })
  await ticks()
  const [archivedEntry] = rt.approvalsView()
  assert.equal(archivedEntry.roomId, 'r1')
  assert.equal(archivedEntry.sessionId, 'g-b1-old')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Open an approval from a state.switching group member session — must NOT put the live run into waiting_human.
  rt.state.switching['g-b1-switch'] = { botId: 'b1', roomId: 'r1' }
  const pendingSwitching = ask({ agent: agentOf('g-b1-switch'), toolName: 'delegate_work', callId: 'c-switch-grp', reason: 'Switching segment approval' })
  await ticks()
  const switchingEntry = rt.approvalsView().find(e => e.sessionId === 'g-b1-switch')
  assert.ok(switchingEntry)
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Open an approval from the live group member session — MUST put the live run into waiting_human.
  const pendingLive = ask({ agent: agentOf('g-b1-live'), toolName: 'delegate_work', callId: 'c-live-grp', reason: 'Live group approval' })
  await ticks()
  const liveEntry = rt.approvalsView().find(e => e.sessionId === 'g-b1-live')
  assert.ok(liveEntry)
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'waiting_human')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction?.actionId, liveEntry.id)

  rt.answerApproval(liveEntry.id, 'allow')
  assert.equal(await pendingLive, 'allowed-once')
  rt.answerApproval(switchingEntry.id, 'reject')
  assert.equal(await pendingSwitching, 'rejected')
  rt.answerApproval(archivedEntry.id, 'reject')
  assert.equal(await pendingArchived, 'rejected')
})

test('does not attach rotated or switching background task segment approvals to the new segment task coord work', async (t) => {
  const { rt, ask } = makeHarness(t, {
    withBotTasks: true,
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          tasks: [
            {
              id: 'task-rot',
              title: 'Rotated sync',
              sessionId: 'b1-task-new',
              status: 'running',
              segments: [{ sessionId: 'b1-task-old', endedAt: 100 }],
            },
            {
              id: 'task-bound',
              title: 'Bound old segment',
              sessionId: 'b1-task-bound-new',
              status: 'running',
              segments: [{ sessionId: 'b1-task-bound-old', endedAt: 120 }],
            },
          ],
        },
      },
      switching: {
        'b1-task-sw': { botId: 'b1', taskId: 'task-rot', since: 110 },
      },
    },
  })
  await rt.load()

  assert.equal(rt.taskOwners.get('b1-task-new')?.taskId, 'task-rot')
  assert.equal(rt.taskOwners.has('b1-task-old'), false)
  assert.equal(rt.pastOwners.get('b1-task-old')?.botId, 'b1')

  const db = rt.coordDb
  const activeTaskWork = db.createWork({
    workId: 'task:task-rot',
    botId: 'b1',
    kind: 'task',
    logicalAddress: 'task:task-rot',
    status: 'running',
    title: 'Rotated sync',
    sessionId: 'b1-task-new',
  }).work

  // Archived prior segment, its subagent, and a switching segment must NOT attach waits to task:task-rot.
  const oldSegPending = ask({ agent: agentOf('b1-task-old'), toolName: 'delegate_work', callId: 'c-old-seg', reason: 'Old task segment' })
  const oldSubPending = ask({
    agent: agentOf('sub-task-old', { origin: 'subagent', parentSession: 'b1-task-old' }),
    toolName: 'delegate_work',
    callId: 'c-old-sub',
    reason: 'Subagent of old task segment',
  })
  const switchingPending = ask({ agent: agentOf('b1-task-sw'), toolName: 'delegate_work', callId: 'c-sw-seg', reason: 'Switching task segment' })
  await ticks()

  const archivedEntries = rt.approvalsView()
  assert.equal(archivedEntries.length, 3)
  for (const entry of archivedEntries) {
    assert.equal(entry.botId, 'b1')
    assert.equal(entry.taskId, 'task-rot')
  }
  assert.equal(archivedEntries.find(e => e.sessionId === 'b1-task-old')?.taskTitle, 'Rotated sync')
  assert.equal(archivedEntries.find(e => e.sessionId === 'sub-task-old')?.ownerSessionId, 'b1-task-old')
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval', status: 'open' }).length, 0)
  assert.equal(db.getWork(activeTaskWork.workId)?.status, 'running')

  for (const entry of archivedEntries) rt.answerApproval(entry.id, 'allow')
  assert.deepEqual(await Promise.all([oldSegPending, oldSubPending, switchingPending]), ['allowed-once', 'allowed-once', 'allowed-once'])
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval' }).length, 0)

  // Live current segment of the same task MUST still attach and settle its wait on task:task-rot.
  const livePending = ask({ agent: agentOf('b1-task-new'), toolName: 'delegate_work', callId: 'c-new-seg', reason: 'Live task segment' })
  await ticks()
  const [liveEntry] = rt.approvalsView()
  assert.equal(liveEntry?.taskId, 'task-rot')
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval', status: 'open' }).length, 1)
  rt.answerApproval(liveEntry.id, 'allow')
  assert.equal(await livePending, 'allowed-once')
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval', status: 'open' }).length, 0)

  // An archived task segment with a non-terminal coord work still directly bound to its own sessionId attaches to that work.
  const boundOldWork = db.createWork({
    workId: 'w_old_seg_bound',
    botId: 'b1',
    kind: 'task',
    logicalAddress: 'task:task-bound-old',
    status: 'running',
    title: 'Bound old segment',
    sessionId: 'b1-task-bound-old',
  }).work
  const boundPending = ask({ agent: agentOf('b1-task-bound-old'), toolName: 'delegate_work', callId: 'c-bound-old', reason: 'Bound old task segment' })
  await ticks()
  const [boundEntry] = rt.approvalsView()
  assert.equal(boundEntry?.taskId, 'task-bound')
  assert.equal(db.listWaits({ workId: boundOldWork.workId, kind: 'approval', status: 'open' }).length, 1)
  rt.answerApproval(boundEntry.id, 'allow')
  assert.equal(await boundPending, 'allowed-once')
  assert.equal(db.listWaits({ workId: boundOldWork.workId, kind: 'approval', status: 'open' }).length, 0)
})

test('P1-1: SQLite approval fallback excludes archived/switching group segments, respondToRun re-validates ownership, and settled clears waiting_human by id', async (t) => {
  const { createRunCoordinator } = await import('../src/host/api/runs.js')
  let sentRequestId
  const { rt, listeners, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Ops Room',
          members: ['b1'],
          sessions: { b1: 'g-b1-live' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 100 }] },
          log: [],
        },
      },
      switching: {
        'g-b1-switch': { botId: 'b1', roomId: 'r1', since: 110 },
      },
    },
    extraRt: {
      roomActive: () => false,
      workingInRoom: () => [],
      roomWorkView: () => ({}),
      sendUser: async ({ requestId }) => { sentRequestId = requestId; return { ok: true } },
      stopRoom: async () => {},
      stopBot: async () => {},
      roomWorkSnapshot: () => ({ state: 'idle', members: [] }),
    },
  })
  await rt.load()

  const auth = {
    canAccessGroup: () => true,
    hasScope: () => true,
    audit: () => {},
    acquireRunSlot: () => ({ ok: true, release: () => {} }),
  }
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(() => runs.dispose())

  const principal = {
    keyId: 'k1',
    name: 'test',
    scopes: ['run', 'read', 'approval'],
    hasScope: () => true,
    assertRoomAccess: () => ({ ok: true }),
    assertBotAccess: () => ({ ok: true }),
    canAccessRoom: () => true,
    canAccessBot: () => true,
  }
  const started = await runs.startGroupRun({ principal, room: rt.roomOf('r1'), text: 'go' })
  const runId = started.run.runId
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ id: 'r1-relay' }, { type: 'turn/start', data: { turn: 1 } })
    fn({ id: 'r1-relay' }, { type: 'user/message', data: { source: { rpcId: sentRequestId } } })
  }
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Bind real non-terminal coord works to the historical and switching member segments so
  // openCoordWait persists open approval rows into SQLite with roomId: 'r1'.
  const db = rt.coordDb
  const oldWork = db.createWork({
    workId: 'w_old_grp_member',
    botId: 'b1',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room:r1:b1:old',
    status: 'running',
    title: 'Old member segment',
    sessionId: 'g-b1-old',
  }).work
  const switchWork = db.createWork({
    workId: 'w_switch_grp_member',
    botId: 'b1',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room:r1:b1:switch',
    status: 'running',
    title: 'Switching member segment',
    sessionId: 'g-b1-switch',
  }).work

  // Open approvals from both archived and switching member segments; verify both wrote SQLite waits.
  const pendingOld = ask({ agent: agentOf('g-b1-old'), toolName: 'delegate_work', callId: 'c-old-sql', reason: 'Archived SQLite approval' })
  const pendingSwitch = ask({ agent: agentOf('g-b1-switch'), toolName: 'delegate_work', callId: 'c-sw-sql', reason: 'Switching SQLite approval' })
  await ticks()

  assert.equal(db.listWaits({ workId: oldWork.workId, kind: 'approval', status: 'open' }).length, 1)
  assert.equal(db.listWaits({ workId: switchWork.workId, kind: 'approval', status: 'open' }).length, 1)

  // Fire a group tool/result event so scheduleGroupSettleCheck runs detectPendingAction
  // (including the SQLite openWaits branch). The active group Run must stay running!
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ id: 'r1-relay' }, { type: 'tool/result', data: { name: 'group_relay', message: { toolCallId: 'tc-1' } } })
  }
  await ticks()
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction, null)

  // Open a live group member approval -> Run transitions to waiting_human.
  const pendingLive1 = ask({ agent: agentOf('g-b1-live'), toolName: 'delegate_work', callId: 'c-live-1', reason: 'Live member approval' })
  await ticks()
  const live1 = rt.approvalsView().find(e => e.sessionId === 'g-b1-live')
  assert.ok(live1)
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'waiting_human')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction?.actionId, live1.id)

  // If the live member segment rotates into pastOwners in the race window BEFORE onSaved runs,
  // respondToRun must re-validate ownership and refuse with 409 run/stale-action.
  const room = rt.roomOf('r1')
  room.segments.b1.push({ sessionId: 'g-b1-live', endedAt: 200 })
  room.sessions.b1 = 'g-b1-live-2'
  rt.groupOwners.delete('g-b1-live')
  rt.groupOwners.set('g-b1-live-2', { botId: 'b1', roomId: 'r1' })
  rt.pastOwners.set('g-b1-live', { botId: 'b1', roomId: 'r1' })
  const staleResp = await runs.respondToRun(runId, principal, { actionId: live1.id, choice: 'allow' })
  assert.equal(staleResp.ok, false)
  assert.equal(staleResp.status, 409)
  assert.equal(staleResp.code, 'run/stale-action')
  assert.ok(rt.approvalsView().some(e => e.id === live1.id), 'refused respondToRun must not settle rotated approval')

  // Once rt.save() persists the rotation, onSaved re-runs detectPendingAction (including SQLite)
  // and clears waiting_human automatically as well.
  await rt.save()
  assert.equal(rt.pastOwners.has('g-b1-live'), true)
  const afterSaveResp = await runs.respondToRun(runId, principal, { actionId: live1.id, choice: 'allow' })
  assert.equal(afterSaveResp.ok, false)
  assert.equal(afterSaveResp.status, 409)
  assert.equal(afterSaveResp.code, 'run/not-waiting')

  rt.answerApproval(live1.id, 'reject')
  assert.equal(await pendingLive1, 'rejected')
  await ticks()
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction, null)

  // New live segment g-b1-live-2 approval enters waiting_human and clears immediately when settled via answerApproval
  // (settled event carries only { id, outcome }, without roomId).
  const pendingLive2 = ask({ agent: agentOf('g-b1-live-2'), toolName: 'delegate_work', callId: 'c-live-2', reason: 'Live member 2 approval' })
  await ticks()
  const live2 = rt.approvalsView().find(e => e.sessionId === 'g-b1-live-2')
  assert.ok(live2)
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'waiting_human')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction?.actionId, live2.id)

  rt.answerApproval(live2.id, 'allow')
  assert.equal(await pendingLive2, 'allowed-once')
  await ticks()
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction, null)

  // Clean up archived/switching approvals.
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(await Promise.all([pendingOld, pendingSwitch]), ['rejected', 'rejected'])
})

test('P1-2: historical and switching segment approvals never leak to current segment IM chat on open or reconnect replay', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4119-im-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: {
        id: 'b1',
        name: 'Chief',
        role: 'Ops',
        sessionId: 'b1-cur',
        segments: [{ sessionId: 'b1-old', endedAt: 100 }],
        createdAt: 1,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1-relay',
        name: 'Ops Room',
        members: ['b1'],
        sessions: { b1: 'g-b1-cur' },
        segments: {
          b1: [
            { sessionId: 'g-b1-old', endedAt: 100 },
            { sessionId: 'g-b1-old-im', endedAt: 105 },
          ],
        },
        log: [],
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {
      'b1-sw': { botId: 'b1', since: 110 },
      'g-b1-sw': { botId: 'b1', roomId: 'r1', since: 110 },
    },
    prefs: {},
  }))

  const sent = []
  let nextMsg = 0
  const fakeAdapter = {
    id: 'fake',
    buttons: true,
    handlers: null,
    async check() { return { account: { id: 'im-bot-1', name: '@chief' } } },
    connect(_fields, _env, handlers) {
      fakeAdapter.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'im-bot-1', name: '@chief' } })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMsg)
          sent.push({ chatKey: chat.key, messageId, text: body.text ?? '', buttons: body.buttons })
          return { messageId }
        },
        edit: async () => {},
        typing: async () => {},
        stop: () => {},
      }
    },
  }
  const origTelegram = adapters.telegram
  adapters.telegram = fakeAdapter

  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const liveAgentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, header: {}, requestHeader: () => undefined },
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduce((rest, listener) => () => listener(request, rest), next)().then(outcome => [outcome])
  const baseGet = ctx.get
  ctx.get = (name) => {
    if (name === 'approval') return { request: async req => (await fireApprovals(req, () => new Promise(() => {})))[0] }
    if (name === 'agents') return agents
    return baseGet(name)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        const session = liveAgentOf(request.sessionId).session
        if (!Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sid => ({ agent: liveAgentOf(sid) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    adapters.telegram = origTelegram
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const conn = await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'b1', fields: { token: 'tok-1234' } })
  const savedConn = rt.state.im.connections[conn.id]
  savedConn.paired.push({ id: 'u1', name: 'U1', at: 1 })
  savedConn.chats = {
    'dm-u1': { key: 'dm-u1', kind: 'direct', title: 'U1' },
    'grp-r1': { key: 'grp-r1', kind: 'group', title: 'Ops Group', target: { roomId: 'r1' } },
  }
  await rt.save()
  const flush = () => new Promise(resolve => setTimeout(resolve, 30))
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }

  // Establish active IM origins on BOTH the current DM segment (`b1-cur`) and current room (`r1-relay`).
  await fakeAdapter.handlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
    sender: { id: 'u1', name: 'U1' },
    text: 'hello dm',
  })
  const dmReqId = prompts.at(-1)?.requestId
  emitEvent('b1-cur', 'turn/start', { turn: 1 })
  emitEvent('b1-cur', 'user/message', { source: { kind: 'user', rpcId: dmReqId }, content: [{ type: 'text', text: 'hello dm' }] })

  await fakeAdapter.handlers.onMessage({
    chat: { key: 'grp-r1', kind: 'group', title: 'Ops Group' },
    sender: { id: 'u1', name: 'U1' },
    text: 'hello group',
    mentioned: true,
  })
  const grpReqId = prompts.at(-1)?.requestId
  assert.notEqual(grpReqId, dmReqId, 'fixture: the mentioned group message must reach the group relay')
  emitEvent('r1-relay', 'turn/start', { turn: 1 })
  emitEvent('r1-relay', 'user/message', { source: { kind: 'user', rpcId: grpReqId }, content: [{ type: 'text', text: 'hello group' }] })
  await flush()
  assert.equal(rt.roomHasImOrigin('r1'), true, 'fixture: the group relay holds the IM group origin')

  // Also attach a verified IM origin on the CURRENT group member's coord work to prove
  // historical member segments do NOT borrow the room's current coord work IM origin.
  rt.coordDb.createWork({
    workId: 'w_cur_grp_im',
    botId: 'b1',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room:r1:b1',
    status: 'running',
    title: 'Current member IM work',
    sessionId: 'g-b1-cur',
    imOrigin: { connId: conn.id, chatKey: 'grp-r1', senderId: 'u1', binding: 'room:r1' },
  })
  // Register active switching segments right before requesting approvals.
  rt.state.switching['b1-sw'] = { botId: 'b1', since: Date.now() }
  rt.state.switching['g-b1-sw'] = { botId: 'b1', roomId: 'r1', since: Date.now() }

  sent.length = 0

  // 1. Historical & switching DM + group member approvals with NO own IM origin must NOT push to IM.
  const pOldDm = rt.requestActionApproval({ agent: liveAgentOf('b1-old'), toolName: 'bash', callId: 'im-old-dm', reason: 'OLD_DM_SECRET_REASON' })
  const pSwDm = rt.requestActionApproval({ agent: liveAgentOf('b1-sw'), toolName: 'bash', callId: 'im-sw-dm', reason: 'SW_DM_SECRET_REASON' })
  const pOldGrp = rt.requestActionApproval({ agent: liveAgentOf('g-b1-old'), toolName: 'bash', callId: 'im-old-grp', reason: 'OLD_GRP_SECRET_REASON' })
  const pSwGrp = rt.requestActionApproval({ agent: liveAgentOf('g-b1-sw'), toolName: 'bash', callId: 'im-sw-grp', reason: 'SW_GRP_SECRET_REASON' })
  await flush()

  assert.equal(rt.approvalsView().length, 4, 'all 4 historical/switching approvals remain visible in desktop approvalsView')
  assert.equal((rt.inboxView()?.items ?? []).filter(item => item.kind === 'approval').length, 4, 'all 4 remain visible in inbox')
  assert.equal(sent.length, 0, 'none of the historical/switching approvals without own IM origin may push to IM on open')

  // Trigger reconnect / state-save card replay (`dispatchCards`) -> STILL zero IM cards for these 4!
  await rt.save()
  await rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await flush()
  assert.equal(sent.length, 0, 'reconnect replay must also withhold historical/switching approvals without own IM origin')

  // 2. An archived segment WITH its own verified coord Work IM origin MUST route to that exact IM chat.
  rt.coordDb.createWork({
    workId: 'w_old_grp_verified_im',
    botId: 'b1',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room:r1:b1:old-im',
    status: 'running',
    title: 'Archived member with own verified IM origin',
    sessionId: 'g-b1-old-im',
    imOrigin: { connId: conn.id, chatKey: 'grp-r1', senderId: 'u1', binding: 'room:r1' },
  })
  const pOldGrpIm = rt.requestActionApproval({ agent: liveAgentOf('g-b1-old-im'), toolName: 'bash', callId: 'im-old-grp-ok', reason: 'VERIFIED_OWN_WORK_ORIGIN' })
  await flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatKey, 'grp-r1')
  assert.match(sent[0].text, /VERIFIED_OWN_WORK_ORIGIN/)

  // 3. Live current DM segment approval MUST still route to dm-u1.
  const pLiveDm = rt.requestActionApproval({ agent: liveAgentOf('b1-cur'), toolName: 'bash', callId: 'im-live-dm', reason: 'LIVE_DM_APPROVAL' })
  await flush()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].chatKey, 'dm-u1')
  assert.match(sent[1].text, /LIVE_DM_APPROVAL/)

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(
    await Promise.all([pOldDm, pSwDm, pOldGrp, pSwGrp, pOldGrpIm, pLiveDm]),
    ['rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected'],
  )
})

test('P1-3: bot-only API token cannot read unauthorized group approvals (live or archived) via GET /v1/bots/:id', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4119-api-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1-relay',
        name: 'Secret Room 1',
        members: ['b1'],
        sessions: { b1: 'g-b1-r1-cur' },
        segments: { b1: [{ sessionId: 'g-b1-r1-old', endedAt: 100 }] },
        log: [],
      },
      r2: {
        id: 'r2',
        sessionId: 'r2-relay',
        name: 'Secret Room 2',
        members: ['b1'],
        sessions: { b1: 'g-b1-r2-cur' },
        log: [],
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {
      'g-b1-r1-sw': { botId: 'b1', roomId: 'r1', since: 110 },
    },
    prefs: {},
  }))

  const ctx = fakeContext()
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduce((rest, listener) => () => listener(request, rest), next)().then(outcome => [outcome])
  const baseGet = ctx.get
  ctx.get = (name) => name === 'approval'
    ? { request: async req => (await fireApprovals(req, () => new Promise(() => {})))[0] }
    : baseGet(name)
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }
  ctx.sessionController = {
    resolveAgent: async sid => ({ agent: agentOf(sid) }),
    page: async () => ({ records: [], hasMore: false }),
    prompt: async () => ({ ok: true }),
  }

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.load()
  rt.state.switching['g-b1-r1-sw'] = { botId: 'b1', roomId: 'r1', since: Date.now() }

  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token: botOnlyToken } = await rt.apiEndpoint('api-token-create', {
    name: 'Bot-only token',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['b1'],
    roomIds: [],
  })
  const { token: botAndR1Token } = await rt.apiEndpoint('api-token-create', {
    name: 'Bot + R1 token',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['b1'],
    roomIds: ['r1'],
  })

  // Open 4 approvals for b1: DM, archived r1, switching r1, and live r2.
  const pDm = rt.requestActionApproval({ agent: agentOf('b1-cur'), toolName: 'bash', callId: 'api-dm', reason: 'DM_ALLOWED_REASON' })
  const pR1Old = rt.requestActionApproval({ agent: agentOf('g-b1-r1-old'), toolName: 'bash', callId: 'api-r1-old', reason: 'R1_ARCHIVED_SECRET' })
  const pR1Sw = rt.requestActionApproval({ agent: agentOf('g-b1-r1-sw'), toolName: 'bash', callId: 'api-r1-sw', reason: 'R1_SWITCHING_SECRET' })
  const pR2Live = rt.requestActionApproval({ agent: agentOf('g-b1-r2-cur'), toolName: 'bash', callId: 'api-r2-live', reason: 'R2_LIVE_SECRET' })
  await ticks()
  assert.equal(rt.approvalsView().length, 4)

  // Bot-only token: group detail is 403, and GET /v1/bots/b1 must ONLY expose the DM approval.
  const r1Forbidden = await fetch(`${view.baseUrl}/v1/groups/r1`, { headers: { Authorization: `Bearer ${botOnlyToken}` } })
  assert.equal(r1Forbidden.status, 403)
  const botOnlyRes = await fetch(`${view.baseUrl}/v1/bots/b1`, { headers: { Authorization: `Bearer ${botOnlyToken}` } })
  assert.equal(botOnlyRes.status, 200)
  const botOnlyBody = await botOnlyRes.json()
  assert.equal(botOnlyBody.pendingActions.length, 1)
  assert.equal(botOnlyBody.pendingActions[0].sessionId, 'b1-cur')
  assert.match(botOnlyBody.pendingActions[0].summary, /DM_ALLOWED_REASON/)
  assert.equal(JSON.stringify(botOnlyBody).includes('R1_ARCHIVED_SECRET'), false)
  assert.equal(JSON.stringify(botOnlyBody).includes('R1_SWITCHING_SECRET'), false)
  assert.equal(JSON.stringify(botOnlyBody).includes('R2_LIVE_SECRET'), false)

  // Bot + R1 token: R1 group detail is 200, R2 is 403, and GET /v1/bots/b1 exposes DM + R1 approvals only (never R2).
  assert.equal((await fetch(`${view.baseUrl}/v1/groups/r1`, { headers: { Authorization: `Bearer ${botAndR1Token}` } })).status, 200)
  assert.equal((await fetch(`${view.baseUrl}/v1/groups/r2`, { headers: { Authorization: `Bearer ${botAndR1Token}` } })).status, 403)
  const botR1Res = await fetch(`${view.baseUrl}/v1/bots/b1`, { headers: { Authorization: `Bearer ${botAndR1Token}` } })
  assert.equal(botR1Res.status, 200)
  const botR1Body = await botR1Res.json()
  assert.deepEqual(
    botR1Body.pendingActions.map(a => a.sessionId).sort(),
    ['b1-cur', 'g-b1-r1-old', 'g-b1-r1-sw'],
  )
  assert.equal(JSON.stringify(botR1Body).includes('R2_LIVE_SECRET'), false)

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(await Promise.all([pDm, pR1Old, pR1Sw, pR2Live]), ['rejected', 'rejected', 'rejected', 'rejected'])
})

test('P1-4: Always allow refuses permanent extraDirs grant if segment rotates before click or during async directory verification', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-4119-always-')))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const ws = join(root, 'workspace')
  const extraDir = join(root, 'external-docs')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(ws, { recursive: true })
  mkdirSync(extraDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Helper', role: 'Assistant', sessionId: 'b1-s1', segments: [], createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1-relay',
        name: 'Design',
        workDir: ws,
        members: ['b1'],
        sessions: { b1: 'g-b1-s1' },
        segments: { b1: [] },
        log: [],
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    prefs: {},
  }))

  let clashGate = null
  const listeners = new Map()
  const disposers = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let idx = 0
    const next = () => {
      const fn = list[idx++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }
  const services = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ws }) },
    fs: { resolve: async target => target, processPath: p => p, processPathFromHostPath: p => p },
    approval: { request: req => runChain('approval/request', req) },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    get: name => services[name],
    reflect: { get: name => services[name] },
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
    systemPrompt: { section: () => () => {} },
    workspaceRegistry: { get: id => (id === 'ws-1' ? { id: 'ws-1', path: ws } : undefined) },
  }
  const rt = {
    ctx,
    home,
    dshHome,
    statePath: join(home, 'state.json'),
    config: {},
    live: new Map(),
    warn() {},
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    privateClash: async () => {
      if (clashGate !== null) await clashGate
      return false
    },
  }

  installStore(rt)
  installFolders(rt)
  installExtraFolders(rt)
  installApprovals(rt)
  await rt.load()

  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const waitFor = async (fn, ms = 1000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      const val = fn()
      if (val) return val
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return fn()
  }

  // Case 1: DM Bot segment rotates into pastOwners DURING async directory validation (after rt.load() has passed).
  const dmAgent1 = { id: 'b1-s1', session: { id: 'b1-s1', header: { id: 'b1-s1', cwd: ws } } }
  await runChain('tools/pre-execute', {
    agent: dmAgent1,
    callId: 'c-dm-race',
    name: 'write',
    arguments: { file_path: join(extraDir, 'race.md'), content: 'x', sandbox_permissions: 'danger-full-access' },
  })
  let dmSettled = false
  const dmPending = runChain('approval/request', {
    agent: dmAgent1,
    toolName: 'write',
    callId: 'c-dm-race',
    reason: `${ESCALATION} write outside workspace`,
  }).then(res => { dmSettled = true; return res })
  await waitFor(() => rt.approvalsView()[0]?.alwaysAllow)
  const dmApprovalId = rt.approvalsView()[0].id

  let releaseClash
  clashGate = new Promise(resolve => { releaseClash = resolve })
  const alwaysPromise = rt.answerApproval(dmApprovalId, 'always')
  // Wait a couple ticks so prepareGrantExtraDirs passes rt.load() and blocks inside privateClash().
  await new Promise(resolve => setTimeout(resolve, 25))
  // Rotate b1 from b1-s1 -> b1-s2 while directory verification is in flight!
  rt.state.bots.b1.segments.push({ sessionId: 'b1-s1', endedAt: 200 })
  rt.state.bots.b1.sessionId = 'b1-s2'
  await rt.save()
  assert.equal(rt.pastOwners.has('b1-s1'), true)
  assert.equal(rt.chatOwners.has('b1-s1'), false)

  clashGate = null
  releaseClash()
  await assert.rejects(() => alwaysPromise, { code: 'bot/refused' })
  await ticks()
  assert.equal(dmSettled, false, 'refused Always allow must not settle the approval')
  assert.equal(rt.state.bots.b1.extraDirs, undefined, 'rotated segment must NEVER persist extraDirs')
  assert.equal(rt.approvalsView()[0]?.alwaysAllow, undefined, 'alwaysAllow must be stripped after rotation')
  // User can still approve one-time without writing permanent extraDirs.
  rt.answerApproval(dmApprovalId, 'allow')
  assert.equal(await dmPending, 'allowed-once')
  assert.equal(rt.state.bots.b1.extraDirs, undefined)

  // Case 2: DM Bot segment enters state.switching BEFORE user clicks Always allow.
  const dmAgent2 = { id: 'b1-s2', session: { id: 'b1-s2', header: { id: 'b1-s2', cwd: ws } } }
  await runChain('tools/pre-execute', {
    agent: dmAgent2,
    callId: 'c-dm-sw',
    name: 'write',
    arguments: { file_path: join(extraDir, 'sw.md'), content: 'x', sandbox_permissions: 'danger-full-access' },
  })
  const dmPending2 = runChain('approval/request', {
    agent: dmAgent2,
    toolName: 'write',
    callId: 'c-dm-sw',
    reason: `${ESCALATION} write outside workspace 2`,
  })
  await waitFor(() => rt.approvalsView()[0]?.alwaysAllow)
  const dmApprovalId2 = rt.approvalsView()[0].id
  rt.state.switching['b1-s2'] = { botId: 'b1', since: 300 }
  assert.throws(() => rt.answerApproval(dmApprovalId2, 'always'), { code: 'bot/refused' })
  assert.equal(rt.state.bots.b1.extraDirs, undefined)
  assert.equal(rt.approvalsView()[0]?.alwaysAllow, undefined)
  rt.answerApproval(dmApprovalId2, 'reject')
  assert.equal(await dmPending2, 'rejected')
  delete rt.state.switching['b1-s2']

  // Case 3: Group member segment rotates during async directory validation + direct verifySync check.
  const grpAgent1 = { id: 'g-b1-s1', session: { id: 'g-b1-s1', header: { id: 'g-b1-s1', cwd: ws } } }
  await runChain('tools/pre-execute', {
    agent: grpAgent1,
    callId: 'c-grp-race',
    name: 'write',
    arguments: { file_path: join(extraDir, 'group.md'), content: 'x', sandbox_permissions: 'danger-full-access' },
  })
  const grpPending = runChain('approval/request', {
    agent: grpAgent1,
    toolName: 'write',
    callId: 'c-grp-race',
    reason: `${ESCALATION} group write outside workspace`,
  })
  const grpAlways = await waitFor(() => rt.approvalsView()[0]?.alwaysAllow)
  assert.equal(grpAlways.scope, 'group')
  const grpApprovalId = rt.approvalsView()[0].id

  let releaseGrpClash
  clashGate = new Promise(resolve => { releaseGrpClash = resolve })
  const grpAlwaysPromise = rt.answerApproval(grpApprovalId, 'always')
  await new Promise(resolve => setTimeout(resolve, 25))
  rt.state.rooms.r1.segments.b1.push({ sessionId: 'g-b1-s1', endedAt: 400 })
  rt.state.rooms.r1.sessions.b1 = 'g-b1-s2'
  await rt.save()

  clashGate = null
  releaseGrpClash()
  await assert.rejects(() => grpAlwaysPromise, { code: 'bot/refused' })
  assert.equal(rt.state.rooms.r1.extraDirs, undefined, 'rotated group member must NEVER persist room extraDirs')
  assert.equal(rt.state.bots.b1.extraDirs, undefined)
  rt.answerApproval(grpApprovalId, 'reject')
  assert.equal(await grpPending, 'rejected')

  // Direct prepareGrantExtraDirs + verifySync check for active vs rotated session ownership.
  const prepared = await rt.prepareGrantExtraDirs({
    botId: 'b1',
    roomId: 'r1',
    dirs: [extraDir],
    scope: 'group',
    sessionId: 'g-b1-s2',
  })
  assert.equal(prepared.verifySync(), true)
  rt.state.rooms.r1.segments.b1.push({ sessionId: 'g-b1-s2', endedAt: 500 })
  rt.state.rooms.r1.sessions.b1 = 'g-b1-s3'
  await rt.save()
  assert.equal(prepared.verifySync(), false)
})

test('P1-1 (redaction): state.switching / pastOwners group approvals mask vault values with the real redactor before view, SQLite, events, and the External API', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4119-vault-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1-relay',
        name: 'Vault Room',
        members: ['b1'],
        sessions: { b1: 'g-b1-cur' },
        segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 100 }] },
        log: [],
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {
      'g-b1-sw': { botId: 'b1', roomId: 'r1', since: 110 },
    },
    prefs: {},
  }))

  const ctx = fakeContext()
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduce((rest, listener) => () => listener(request, rest), next)().then(outcome => [outcome])
  const baseGet = ctx.get
  ctx.get = (name) => name === 'approval'
    ? { request: async req => (await fireApprovals(req, () => new Promise(() => {})))[0] }
    : baseGet(name)
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => {}, rename: async () => {} }
  ctx.sessionController = {
    resolveAgent: async sid => ({ agent: agentOf(sid) }),
    page: async () => ({ records: [], hasMore: false }),
    prompt: async () => ({ ok: true }),
  }

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.load()
  rt.state.switching['g-b1-sw'] = { botId: 'b1', roomId: 'r1', since: Date.now() }

  const secret = { name: 'DEPLOY_TOKEN', purpose: 'private deploy purpose', value: `tok-${randomBytes(12).toString('hex')}` }
  assert.equal((await rt.secretEndpoint('secret-set', { ...secret, scope: ['b1'] }))?.name, secret.name)
  const leaks = text => [secret.value, secret.name, secret.purpose].filter(raw => String(text).includes(raw))

  // The switching part is in no live/archived Session index: before the fix the vault
  // treated it as a non-group Session and passed approval text through unmasked.
  assert.equal(rt.groupOwners.has('g-b1-sw'), false)
  assert.equal(rt.pastOwners.has('g-b1-sw'), false)
  assert.equal(rt.selfOf('g-b1-sw'), undefined)
  assert.equal(rt.redactGroupVault('g-b1-sw', `${secret.name}: ${secret.value}`), '[secret]: [secret]')
  assert.equal(rt.redactGroupVaultScope({ sessionId: 'sub-unknown', botId: 'b1', roomId: 'r1' }, secret.value), '[secret]')
  assert.equal(rt.redactGroupVaultScope({ sessionId: 'b1-cur', botId: 'b1' }, secret.value), secret.value)

  // Real SQLite Works bound to the historical parts so openCoordWait persists their reasons.
  const db = rt.coordDb
  for (const sid of ['g-b1-sw', 'g-b1-old']) {
    db.createWork({ workId: `w_${sid}`, botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: `room:r1:b1:${sid}`, status: 'running', title: sid, sessionId: sid })
  }

  const events = []
  const offEvents = rt.onApproval((kind, data) => events.push({ kind, data: JSON.parse(JSON.stringify(data)) }))
  t.after(() => offEvents())
  rt.callDetail = (sessionId) => ({ path: '/work/deploy.env', content: `${secret.name}=${secret.value}`, session: sessionId })

  const reason = `Write deploy.env with ${secret.name}=${secret.value} (${secret.purpose})`
  const pending = [
    rt.requestActionApproval({ agent: agentOf('g-b1-sw'), toolName: 'write', callId: 'w-sw', reason, displayReason: reason }),
    rt.requestActionApproval({ agent: agentOf('sub-sw', { origin: 'subagent', parentSession: 'g-b1-sw' }), toolName: 'write', callId: 'w-sub', reason }),
    rt.requestActionApproval({ agent: agentOf('g-b1-old'), toolName: 'write', callId: 'w-old', reason }),
  ]
  await ticks(12)

  const list = rt.approvalsView()
  assert.deepEqual(list.map(entry => entry.sessionId).sort(), ['g-b1-old', 'g-b1-sw', 'sub-sw'])
  for (const entry of list) {
    assert.equal(entry.roomId, 'r1')
    assert.equal(entry.tool, 'write')
    assert.deepEqual(leaks(JSON.stringify(entry)), [], `approval view for ${entry.sessionId} leaks vault text`)
    assert.match(entry.reason, /\[secret\]/)
    assert.match(String(entry.detail?.content), /\[secret\]/)
    assert.equal(entry.detail?.path, '/work/deploy.env')
  }
  assert.ok(events.some(event => event.kind === 'open'))
  for (const event of events) assert.deepEqual(leaks(JSON.stringify(event.data)), [], `${event.kind} event leaks vault text`)

  // The switching part's subagent shares its parent's Work through the approval lineage.
  for (const [sid, count] of [['g-b1-sw', 2], ['g-b1-old', 1]]) {
    const waits = db.listWaits({ workId: `w_${sid}`, kind: 'approval', status: 'open' })
    assert.equal(waits.length, count)
    for (const wait of waits) {
      assert.deepEqual(leaks(JSON.stringify(wait.meta)), [], `SQLite wait for ${sid} leaks vault text`)
      assert.match(wait.meta.reason, /\[secret\]/)
    }
  }

  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await rt.apiEndpoint('api-token-create', {
    name: 'Bot + room token',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['b1'],
    roomIds: ['r1'],
  })
  const res = await fetch(`${view.baseUrl}/v1/bots/b1`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body.pendingActions.map(action => action.sessionId).sort(), ['g-b1-old', 'g-b1-sw', 'sub-sw'])
  for (const action of body.pendingActions) assert.match(action.summary, /^write: .*\[secret\]/)
  assert.deepEqual(leaks(JSON.stringify(body)), [], 'External API pendingActions leak vault text')

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(await Promise.all(pending), ['rejected', 'rejected', 'rejected'])
  for (const event of events) assert.deepEqual(leaks(JSON.stringify(event.data)), [])
})

test('P1-2 (settlement): historical-segment SQLite Works never wedge the live group Run, and closing a room approval re-checks settlement', async (t) => {
  const { createRunCoordinator } = await import('../src/host/api/runs.js')
  let sentRequestId
  const { rt, listeners, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          tasks: [{ id: 'task-r', sessionId: 'b1-task-r', status: 'running', title: 'Room chore', roomId: 'r1' }],
        },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Ops Room',
          members: ['b1'],
          sessions: { b1: 'g-b1-live' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 100 }] },
          log: [],
        },
      },
      switching: {
        'g-b1-switch': { botId: 'b1', roomId: 'r1', since: 110 },
      },
    },
    extraRt: {
      roomActive: () => false,
      workingInRoom: () => [],
      roomWorkView: () => ({}),
      sendUser: async ({ requestId }) => { sentRequestId = requestId; return { ok: true } },
      stopRoom: async () => {},
      stopBot: async () => {},
      roomWorkSnapshot: () => ({ state: 'idle', members: [] }),
    },
  })
  await rt.load()
  assert.equal(rt.taskOwners.get('b1-task-r')?.roomId, 'r1')

  const auth = {
    canAccessGroup: () => true,
    hasScope: () => true,
    audit: () => {},
    acquireRunSlot: () => ({ ok: true, release: () => {} }),
  }
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(() => runs.dispose())
  const principal = {
    keyId: 'k1',
    name: 'test',
    scopes: ['run', 'read', 'approval'],
    hasScope: () => true,
    assertRoomAccess: () => ({ ok: true }),
    assertBotAccess: () => ({ ok: true }),
    canAccessRoom: () => true,
    canAccessBot: () => true,
  }
  const fire = (sid, type, data) => {
    for (const fn of listeners.get('session/event') ?? []) fn({ id: sid }, { type, data })
  }
  const startRun = async (text, turn) => {
    const started = await runs.startGroupRun({ principal, room: rt.roomOf('r1'), text })
    const runId = started.run.runId
    fire('r1-relay', 'turn/start', { turn })
    fire('r1-relay', 'user/message', { source: { rpcId: sentRequestId } })
    assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')
    return runId
  }
  const finishRelayTurn = async (turn) => {
    const callId = `relay-${turn}`
    fire('r1-relay', 'tool/call', { name: 'group_relay', callId })
    fire('r1-relay', 'tool/result', { name: 'group_relay', message: { toolCallId: callId } })
    fire('r1-relay', 'turn/end', { turn, reason: { kind: 'done' } })
    await ticks()
  }
  const statusOf = runId => runs.getRunForPrincipal(runId, principal).run

  // Historical (pastOwners) and switching member parts keep non-terminal SQLite Works in
  // the room, each blocked on its own open approval.
  const db = rt.coordDb
  db.createWork({ workId: 'w_old', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1:old', status: 'running', title: 'Old part', sessionId: 'g-b1-old' })
  db.createWork({ workId: 'w_switch', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1:switch', status: 'running', title: 'Switching part', sessionId: 'g-b1-switch' })
  // A Work of a historical part's subagent, parked waiting on that part's approval.
  db.createWork({ workId: 'w_old_sub', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1:old-sub', status: 'running', title: 'Old part subagent', sessionId: 'sub-old' })

  const runA = await startRun('first', 1)
  const pendingOld = ask({ agent: agentOf('g-b1-old'), toolName: 'write', callId: 'c-old', reason: 'Historical write' })
  const pendingSwitch = ask({ agent: agentOf('g-b1-switch'), toolName: 'write', callId: 'c-sw', reason: 'Switching write' })
  const pendingSub = ask({ agent: agentOf('sub-old', { origin: 'subagent', parentSession: 'g-b1-old' }), toolName: 'write', callId: 'c-sub', reason: 'Historical subagent write' })
  await ticks()
  db.parkWaiting('w_old_sub')
  assert.equal(db.listWaits({ workId: 'w_old', kind: 'approval', status: 'open' }).length, 1)
  assert.equal(db.listWaits({ workId: 'w_switch', kind: 'approval', status: 'open' }).length, 1)
  assert.equal(db.listWaits({ workId: 'w_old_sub', kind: 'approval', status: 'open' }).length, 1)
  assert.equal(db.getWork('w_old_sub').status, 'waiting')
  assert.equal(statusOf(runA).status, 'running')
  assert.equal(statusOf(runA).pendingAction, null)

  // Current group output ends: the Run completes although historical approvals stay open.
  await finishRelayTurn(1)
  assert.equal(statusOf(runA).status, 'completed')
  assert.equal(rt.approvalsView().length, 3)

  // A later Run in the same room is not blocked by the still-open historical approvals.
  const runB = await startRun('second', 2)
  await finishRelayTurn(2)
  assert.equal(statusOf(runB).status, 'completed')

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(await Promise.all([pendingOld, pendingSwitch, pendingSub]), ['rejected', 'rejected', 'rejected'])

  // A Work that legitimately blocks the Run (a room task parked on its approval, which the
  // Run never surfaces as its own pending action) releases its hold when the approval
  // closes; that close alone must re-check settlement with no further room event.
  const taskWork = db.createWork({ workId: 'task:task-r', botId: 'b1', roomId: 'r1', kind: 'task', logicalAddress: 'task:task-r', status: 'running', title: 'Room chore', sessionId: 'b1-task-r' }).work
  const runC = await startRun('third', 3)
  const pendingTask = ask({ agent: agentOf('b1-task-r'), toolName: 'write', callId: 'c-task', reason: 'Room task write' })
  await ticks()
  const [taskEntry] = rt.approvalsView()
  assert.equal(taskEntry.taskId, 'task-r')
  assert.equal(taskEntry.roomId, 'r1')
  assert.equal(db.listWaits({ workId: taskWork.workId, kind: 'approval', status: 'open' }).length, 1)
  db.parkWaiting(taskWork.workId)
  await finishRelayTurn(3)
  assert.equal(statusOf(runC).status, 'running')
  assert.equal(statusOf(runC).pendingAction, null)

  rt.answerApproval(taskEntry.id, 'allow')
  assert.equal(await pendingTask, 'allowed-once')
  await ticks()
  assert.equal(db.getWork(taskWork.workId).status, 'idle')
  assert.equal(statusOf(runC).status, 'completed')
})

async function groupRunHarness(t) {
  const { createRunCoordinator } = await import('../src/host/api/runs.js')
  let sentRequestId
  const harness = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
        b2: { id: 'b2', sessionId: 'b2-cur', name: 'Aide', role: 'Ops', instructions: '', createdAt: 2 },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Ops Room',
          members: ['b1', 'b2'],
          sessions: { b1: 'g-b1-live', b2: 'g-b2-live' },
          segments: { b2: [{ sessionId: 'g-b2-old', endedAt: 100 }] },
          log: [],
        },
      },
    },
    extraRt: {
      roomActive: () => false,
      workingInRoom: () => [],
      roomWorkView: () => ({}),
      sendUser: async ({ requestId }) => { sentRequestId = requestId; return { ok: true } },
      stopRoom: async () => {},
      stopBot: async () => {},
      roomWorkSnapshot: () => ({ state: 'idle', members: [] }),
    },
  })
  const { rt, listeners } = harness
  await rt.load()
  const auth = {
    canAccessGroup: () => true,
    hasScope: () => true,
    audit: () => {},
    acquireRunSlot: () => ({ ok: true, release: () => {} }),
  }
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(() => runs.dispose())
  const principal = {
    keyId: 'k1',
    name: 'test',
    scopes: ['run', 'read', 'approval'],
    hasScope: () => true,
    assertRoomAccess: () => ({ ok: true }),
    assertBotAccess: () => ({ ok: true }),
    canAccessRoom: () => true,
    canAccessBot: () => true,
  }
  const fire = (sid, type, data) => {
    for (const fn of listeners.get('session/event') ?? []) fn({ id: sid }, { type, data })
  }
  const startRun = async (text, turn) => {
    const started = await runs.startGroupRun({ principal, room: rt.roomOf('r1'), text })
    const runId = started.run.runId
    fire('r1-relay', 'turn/start', { turn })
    fire('r1-relay', 'user/message', { source: { rpcId: sentRequestId } })
    assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')
    return runId
  }
  const finishRelayTurn = async (turn) => {
    const callId = `relay-${turn}`
    fire('r1-relay', 'tool/call', { name: 'group_relay', callId })
    fire('r1-relay', 'tool/result', { name: 'group_relay', message: { toolCallId: callId } })
    fire('r1-relay', 'turn/end', { turn, reason: { kind: 'done' } })
    await ticks()
  }
  const statusOf = runId => runs.getRunForPrincipal(runId, principal).run
  return { ...harness, fire, startRun, finishRelayTurn, statusOf }
}

test('P1 (settlement): a current-part Work waiting only on a call to a historical-part approval Work never wedges later group Runs', async (t) => {
  const { rt, ask, fire, startRun, finishRelayTurn, statusOf } = await groupRunHarness(t)
  const db = rt.coordDb

  // Real parent -> child call edge: the parent Work is bound to b1's CURRENT room part and
  // its only dependency is a required call to b2's RETIRED part, parked on its approval.
  db.createWork({ workId: 'w_parent', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1', status: 'running', title: 'Parent', sessionId: 'g-b1-live' })
  db.createWork({ workId: 'w_child_old', botId: 'b2', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b2:old', status: 'running', title: 'Old child', sessionId: 'g-b2-old' })
  const { call, wait: callWait } = db.createCall({ callId: 'rc_old', parentWorkId: 'w_parent', childWorkId: 'w_child_old', callerBotId: 'b1', calleeBotId: 'b2', roomId: 'r1', visibleScope: 'room', required: true })
  db.parkWaiting('w_parent')
  assert.equal(callWait.targetWorkId, 'w_child_old')
  assert.equal(call.parentWorkId, 'w_parent')

  const runA = await startRun('first', 1)
  const pendingOld = ask({ agent: agentOf('g-b2-old'), toolName: 'write', callId: 'c-old', reason: 'Historical write' })
  await ticks()
  db.parkWaiting('w_child_old')
  assert.equal(db.listWaits({ workId: 'w_child_old', kind: 'approval', status: 'open' }).length, 1)
  const parentWaits = db.listWaits({ workId: 'w_parent', status: 'open' })
  assert.deepEqual(parentWaits.map(w => [w.kind, w.targetWorkId, w.required]), [['call', 'w_child_old', true]])
  assert.equal(db.getWork('w_parent').status, 'waiting')

  await finishRelayTurn(1)
  assert.equal(statusOf(runA).status, 'completed')

  // A later Run in the same room reaches completed although the historical chain stays open.
  const runB = await startRun('second', 2)
  await finishRelayTurn(2)
  assert.equal(statusOf(runB).status, 'completed')
  assert.equal(statusOf(runB).pendingAction, null)

  // A real dependency on the same parent still holds the Run: a required call to a
  // CURRENT-part child (idle, so not itself counted) is not historical.
  db.createWork({ workId: 'w_child_live', botId: 'b2', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b2', status: 'idle', title: 'Live child', sessionId: 'g-b2-live' })
  db.createCall({ callId: 'rc_live', parentWorkId: 'w_parent', childWorkId: 'w_child_live', callerBotId: 'b1', calleeBotId: 'b2', roomId: 'r1', visibleScope: 'room', required: true })
  const runC = await startRun('third', 3)
  await finishRelayTurn(3)
  assert.equal(statusOf(runC).status, 'running')
  assert.equal(statusOf(runC).pendingAction, null)

  // Once the live child's call closes, the parent waits only on the historical chain again.
  db.stopWork('w_child_live', { reason: 'done' })
  assert.equal(db.listWaits({ workId: 'w_parent', status: 'open' }).every(w => w.targetWorkId === 'w_child_old'), true)
  fire('g-b1-live', 'turn/end', { turn: 1, reason: { kind: 'done' } })
  await ticks()
  assert.equal(statusOf(runC).status, 'completed')

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pendingOld, 'rejected')
})

test('P2 (settlement): 50+ newer historical Works never hide an older still-running current Work', async (t) => {
  const { rt, fire, startRun, finishRelayTurn, statusOf } = await groupRunHarness(t)
  const db = rt.coordDb

  // The current Work is created first and sorts last on ties, so every historical row is
  // strictly ahead of it in `updated_at DESC, work_id ASC` order.
  db.createWork({ workId: 'w_zz_current', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1', status: 'running', title: 'Current', sessionId: 'g-b1-live' })
  await new Promise(resolve => setTimeout(resolve, 5))
  for (let i = 0; i < 60; i += 1) {
    const n = String(i).padStart(2, '0')
    db.createWork({ workId: `w_hist_${n}`, botId: 'b2', roomId: 'r1', kind: 'room_work', logicalAddress: `room:r1:b2:old:${n}`, status: 'running', title: `Old ${n}`, sessionId: 'g-b2-old' })
  }
  const page = db.listWorks({ roomId: 'r1', activeOnly: true, limit: 50 })
  assert.equal(page.some(w => w.workId === 'w_zz_current'), false, 'fixture: the current Work is beyond the first 50 rows')

  const runA = await startRun('first', 1)
  await finishRelayTurn(1)
  assert.equal(statusOf(runA).status, 'running')
  assert.equal(statusOf(runA).pendingAction, null)

  db.stopWork('w_zz_current', { reason: 'done' })
  fire('g-b1-live', 'turn/end', { turn: 1, reason: { kind: 'done' } })
  await ticks()
  assert.equal(statusOf(runA).status, 'completed')
})

async function imHarness(t, state, { onSend } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4119-im2-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    prefs: {},
    ...state,
  }))
  const sent = []
  let nextMsg = 0
  const fakeAdapter = {
    id: 'fake',
    buttons: true,
    handlers: null,
    async check() { return { account: { id: 'im-bot-1', name: '@chief' } } },
    connect(_fields, _env, handlers) {
      fakeAdapter.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'im-bot-1', name: '@chief' } })
      return {
        send: async (chat, body) => {
          if (typeof onSend === 'function') await onSend(chat, body)
          const messageId = String(++nextMsg)
          sent.push({ chatKey: chat.key, messageId, text: body.text ?? '', buttons: body.buttons })
          return { messageId }
        },
        edit: async () => {},
        typing: async () => {},
        stop: () => {},
      }
    },
  }
  const origTelegram = adapters.telegram
  adapters.telegram = fakeAdapter
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const liveAgentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, header: {}, requestHeader: () => undefined },
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduce((rest, listener) => () => listener(request, rest), next)().then(outcome => [outcome])
  const baseGet = ctx.get
  ctx.get = (name) => {
    if (name === 'approval') return { request: async req => (await fireApprovals(req, () => new Promise(() => {})))[0] }
    if (name === 'agents') return agents
    return baseGet(name)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async sid => ({ agent: liveAgentOf(sid) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    adapters.telegram = origTelegram
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const conn = await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'b1', fields: { token: 'tok-1234' } })
  const savedConn = rt.state.im.connections[conn.id]
  savedConn.paired.push({ id: 'u1', name: 'U1', at: 1 })
  savedConn.chats = { 'dm-u1': { key: 'dm-u1', kind: 'direct', title: 'U1' } }
  await rt.save()
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  const flush = () => new Promise(resolve => setTimeout(resolve, 30))
  return { rt, conn, sent, prompts, fakeAdapter, liveAgentOf, emitEvent, flush }
}

test('P1-1 (IM): a historical-segment approval never borrows a finished Work\'s IM chat by Session id', async (t) => {
  const { rt, conn, sent, liveAgentOf, emitEvent, flush } = await imHarness(t, {
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', segments: [{ sessionId: 'b1-old', endedAt: 100 }], createdAt: 1 },
    },
    rooms: {},
  })
  assert.equal(rt.pastOwners.has('b1-old'), true)
  const imOrigin = { connId: conn.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:b1' }
  // A Work that once came from the IM chat, ran in the old segment, and is finished.
  rt.coordDb.createWork({ workId: 'task:t-old', botId: 'b1', kind: 'task', logicalAddress: 'task:t-old', status: 'running', title: 'Old IM task', sessionId: 'b1-old', imOrigin })
  rt.coordDb.stopWork('task:t-old', { reason: 'done' })
  assert.equal(TERMINAL.has(rt.coordDb.getWork('task:t-old').status), true)
  assert.equal(rt.coordDb.getWorkBySessionId('b1-old')?.workId, 'task:t-old', 'fixture: the Session lookup still finds the finished Work')

  // The user continues the old Session on the desktop: a non-IM turn asks for approval.
  emitEvent('b1-old', 'turn/start', { turn: 1 })
  emitEvent('b1-old', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop turn' }] })
  sent.length = 0
  const pending = rt.requestActionApproval({ agent: liveAgentOf('b1-old'), toolName: 'bash', callId: 'desk-old', reason: 'DESKTOP_ONLY_REASON' })
  await flush()

  const [entry] = rt.approvalsView()
  assert.equal(entry?.sessionId, 'b1-old')
  assert.equal(rt.coordDb.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${entry.id}` }).length, 0)
  assert.deepEqual(sent, [], 'the approval must not reach the finished Work\'s IM chat')

  // Reconnect replay must withhold it too.
  await rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await flush()
  assert.deepEqual(sent, [])

  rt.answerApproval(entry.id, 'reject')
  assert.equal(await pending, 'rejected')
})

test('P1-2 (settlement): a queued child Work still carrying a retired Session id holds the group Run through its parent call', async (t) => {
  const { rt, fire, startRun, finishRelayTurn, statusOf } = await groupRunHarness(t)
  const db = rt.coordDb
  assert.equal(rt.pastOwners.has('g-b2-old'), true)

  // The child was queued during b2's part switch: it still names the retired part, but the
  // dispatcher delivers it through `room:r1:b2`, which now resolves to b2's current part.
  db.createWork({ workId: 'w_parent_q', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1', status: 'running', title: 'Parent', sessionId: 'g-b1-live' })
  db.createWork({ workId: 'w_child_q', botId: 'b2', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b2', status: 'queued', title: 'Queued child', sessionId: 'g-b2-old' })
  db.createCall({ callId: 'rc_q', parentWorkId: 'w_parent_q', childWorkId: 'w_child_q', callerBotId: 'b1', calleeBotId: 'b2', roomId: 'r1', visibleScope: 'room', required: true })
  db.parkWaiting('w_parent_q')
  assert.equal(db.getWork('w_child_q').status, 'queued')
  assert.equal(db.getWork('w_parent_q').status, 'waiting')
  assert.deepEqual(db.listWaits({ workId: 'w_parent_q', status: 'open' }).map(w => [w.kind, w.targetWorkId, w.required]), [['call', 'w_child_q', true]])

  const runA = await startRun('first', 1)
  await finishRelayTurn(1)
  assert.equal(statusOf(runA).status, 'running', 'the queued child and its waiting parent still hold the Run')

  // Once the child and then its woken parent finish, the Run completes.
  db.stopWork('w_child_q', { reason: 'done' })
  assert.deepEqual(db.listWaits({ workId: 'w_parent_q', status: 'open' }), [])
  db.stopWork('w_parent_q', { reason: 'done' })
  fire('g-b1-live', 'turn/end', { turn: 1, reason: { kind: 'done' } })
  await ticks()
  assert.equal(statusOf(runA).status, 'completed')
})

test('P1-3 (extra folders): a historical group segment never auto-approves a write into a folder granted only to the Bot\'s own chat', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-4119-auto-')))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const ws = join(root, 'group-ws')
  const botDir = join(root, 'bot-private-docs')
  for (const dir of [home, dshHome, ws, botDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Helper', role: 'Assistant', sessionId: 'b1-cur', segments: [], extraDirs: [botDir], createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1-relay',
        name: 'Design',
        workDir: ws,
        members: ['b1'],
        sessions: { b1: 'g-b1-cur' },
        segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 100 }] },
        log: [],
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    prefs: {},
  }))
  const listeners = new Map()
  const disposers = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let idx = 0
    const next = () => {
      const fn = list[idx++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }
  const services = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: ws }) },
    fs: { resolve: async target => target, processPath: p => p, processPathFromHostPath: p => p },
    approval: { request: req => runChain('approval/request', req) },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    get: name => services[name],
    reflect: { get: name => services[name] },
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
    systemPrompt: { section: () => () => {} },
    workspaceRegistry: { get: () => undefined },
  }
  const rt = {
    ctx,
    home,
    dshHome,
    statePath: join(home, 'state.json'),
    config: {},
    live: new Map(),
    warn() {},
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    privateClash: async () => false,
  }
  // The runtime's install order: extra folders answer ahead of approvals.
  installStore(rt)
  installFolders(rt)
  installApprovals(rt)
  installExtraFolders(rt)
  await rt.load()
  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.equal(rt.pastOwners.get('g-b1-old')?.roomId, 'r1')

  // Runs one escalated write through the execute chain, as DSH does, and reports how the
  // approval it raised was settled.
  const escalate = (sessionId, callId, file) => {
    const agent = { id: sessionId, session: { id: sessionId, header: { id: sessionId, cwd: ws } } }
    const exec = { agent, callId, name: 'write', arguments: { file_path: join(botDir, file), content: 'x', sandbox_permissions: 'danger-full-access' } }
    return runChain('tools/execute', exec, () => runChain('approval/request', {
      agent,
      toolName: 'write',
      callId,
      reason: `${ESCALATION} write ${file}`,
    }))
  }
  const waitForCard = async (sessionId) => {
    for (let i = 0; i < 100; i += 1) {
      const card = rt.approvalsView().find(entry => entry.sessionId === sessionId)
      if (card) return card
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return undefined
  }

  // Control: the Bot's own live chat writes there without asking.
  assert.equal(await escalate('b1-cur', 'c-dm', 'dm.md'), 'allowed-once')
  assert.equal(rt.approvalsView().length, 0)

  // The retired group part asks the user once instead of borrowing the Bot's chat folders.
  const oldPending = escalate('g-b1-old', 'c-old', 'old.md')
  const oldCard = await waitForCard('g-b1-old')
  assert.ok(oldCard, 'the historical group segment write must raise a one-time approval card')
  assert.equal(oldCard.roomId, 'r1')
  assert.equal(oldCard.alwaysAllow, undefined)
  rt.answerApproval(oldCard.id, 'allow')
  assert.equal(await oldPending, 'allowed-once')

  // A group part being switched asks the user too, even while it is still the member's part.
  rt.state.switching['g-b1-cur'] = { botId: 'b1', roomId: 'r1', since: 200 }
  rt.state.rooms.r1.extraDirs = [botDir]
  const swPending = escalate('g-b1-cur', 'c-sw', 'sw.md')
  const swCard = await waitForCard('g-b1-cur')
  assert.ok(swCard, 'a switching group part write must raise a one-time approval card')
  rt.answerApproval(swCard.id, 'reject')
  assert.equal(await swPending, 'rejected')
  delete rt.state.switching['g-b1-cur']

  // Once the switch is over, the live group part writes into the group's own extra folder.
  assert.equal(await escalate('g-b1-cur', 'c-live', 'live.md'), 'allowed-once')
})

test('P1-1 (IM): a desktop turn on a historical group part never sends its approval to an IM Work\'s group chat', async (t) => {
  const { rt, conn, sent, liveAgentOf, emitEvent, flush } = await imHarness(t, {
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', segments: [], createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1-relay',
        name: 'Ops Room',
        members: ['b1'],
        sessions: { b1: 'g-b1-cur' },
        segments: { b1: [{ sessionId: 'g-b1-stale', endedAt: 100 }, { sessionId: 'g-b1-busy', endedAt: 105 }] },
        log: [],
      },
    },
  })
  rt.state.im.connections[conn.id].chats['grp-r1'] = { key: 'grp-r1', kind: 'group', title: 'Ops Group', target: { roomId: 'r1' } }
  await rt.save()
  assert.equal(rt.pastOwners.get('g-b1-stale')?.roomId, 'r1')
  assert.equal(rt.pastOwners.get('g-b1-busy')?.roomId, 'r1')
  const imOrigin = { connId: conn.id, chatKey: 'grp-r1', senderId: 'u1', binding: 'room:r1' }
  const openWaits = id => rt.coordDb.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${id}` })
  const cardOf = sessionId => rt.approvalsView().find(entry => entry.sessionId === sessionId)

  // 1. A Work the IM group started once still waits on the old part. The user then types
  //    into that part on the desktop: the approval is not that Work's, and stays off IM.
  rt.coordDb.createWork({ workId: 'w_stale', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1:stale', status: 'waiting', title: 'Stale IM work', sessionId: 'g-b1-stale', imOrigin })
  assert.equal(rt.coordDb.getWorkBySessionId('g-b1-stale')?.workId, 'w_stale', 'fixture: the Session lookup finds the waiting Work')
  emitEvent('g-b1-stale', 'turn/start', { turn: 1 })
  emitEvent('g-b1-stale', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop turn' }] })
  sent.length = 0
  const pStale = rt.requestActionApproval({ agent: liveAgentOf('g-b1-stale'), toolName: 'bash', callId: 'desk-stale', reason: 'DESKTOP_STALE_REASON' })
  await flush()
  const stale = cardOf('g-b1-stale')
  assert.ok(stale)
  assert.deepEqual(openWaits(stale.id), [], 'a waiting Work does not run this turn and must not hold its approval')
  assert.deepEqual(sent, [], 'the desktop approval must not reach the waiting Work\'s IM group')

  // 2. A Work from the IM group still runs in the other old part when desktop input joins
  //    that turn: the turn is no longer the IM chat's alone, so nothing goes to IM.
  rt.coordDb.createWork({ workId: 'w_busy', botId: 'b1', roomId: 'r1', kind: 'room_work', logicalAddress: 'room:r1:b1:busy', status: 'running', title: 'Running IM work', sessionId: 'g-b1-busy', imOrigin })
  emitEvent('g-b1-busy', 'turn/start', { turn: 1 })
  emitEvent('g-b1-busy', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop joins' }] })
  const pBusy = rt.requestActionApproval({ agent: liveAgentOf('g-b1-busy'), toolName: 'bash', callId: 'desk-busy', reason: 'DESKTOP_BUSY_REASON' })
  await flush()
  const busy = cardOf('g-b1-busy')
  assert.ok(busy)
  assert.equal(openWaits(busy.id).length, 1, 'the running Work still holds the approval of the turn it runs')
  assert.deepEqual(sent, [], 'a non-IM turn never falls back to the Work\'s saved IM origin')

  // Reconnect replay must withhold both.
  await rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await flush()
  assert.deepEqual(sent, [])

  // Control: once that turn ends, a turn the running IM Work drives still asks its IM group.
  rt.answerApproval(busy.id, 'reject')
  assert.equal(await pBusy, 'rejected')
  emitEvent('g-b1-busy', 'turn/end', { turn: 1, reason: { kind: 'done' } })
  emitEvent('g-b1-busy', 'turn/start', { turn: 2 })
  const pIm = rt.requestActionApproval({ agent: liveAgentOf('g-b1-busy'), toolName: 'bash', callId: 'im-busy', reason: 'IM_WORK_REASON' })
  await flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatKey, 'grp-r1')
  assert.match(sent[0].text, /IM_WORK_REASON/)

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(await Promise.all([pStale, pIm]), ['rejected', 'rejected'])
})

test('P1-2 (extra folders): a write waiting on path checks is not auto-approved once the Session turns read-only or moves', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-4119-ro-')))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const ws = join(root, 'chat-ws')
  const otherWs = join(root, 'other-ws')
  const botDir = join(root, 'bot-docs')
  for (const dir of [home, dshHome, ws, otherWs, botDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Helper', role: 'Assistant', sessionId: 'b1-cur', segments: [], extraDirs: [botDir], createdAt: 1 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    prefs: {},
  }))
  const listeners = new Map()
  const disposers = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let idx = 0
    const next = () => {
      const fn = list[idx++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }
  let policy = { mode: 'workspace-write', workspaceRoot: ws }
  // Holds the path check open so the test can change the Session while it waits.
  let gate
  let resolving = 0
  const services = {
    sandboxPolicy: { resolve: () => policy },
    fs: {
      resolve: async (target) => {
        resolving += 1
        if (gate !== undefined) await gate.promise
        return target
      },
      processPath: p => p,
      processPathFromHostPath: p => p,
    },
    approval: { request: req => runChain('approval/request', req) },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    get: name => services[name],
    reflect: { get: name => services[name] },
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
    systemPrompt: { section: () => () => {} },
    workspaceRegistry: { get: () => undefined },
  }
  const rt = {
    ctx,
    home,
    dshHome,
    statePath: join(home, 'state.json'),
    config: {},
    live: new Map(),
    warn() {},
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    privateClash: async () => false,
  }
  installStore(rt)
  installFolders(rt)
  installApprovals(rt)
  installExtraFolders(rt)
  await rt.load()
  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const agent = { id: 'b1-cur', session: { id: 'b1-cur', header: { id: 'b1-cur', cwd: ws } } }
  const escalate = (callId, file) => {
    const exec = { agent, callId, name: 'write', arguments: { file_path: join(botDir, file), content: 'x', sandbox_permissions: 'danger-full-access' } }
    return runChain('tools/execute', exec, () => runChain('approval/request', {
      agent,
      toolName: 'write',
      callId,
      reason: `${ESCALATION} write ${file}`,
    }))
  }
  const until = async (check) => {
    for (let i = 0; i < 100; i += 1) {
      const value = check()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return undefined
  }
  // Starts a write, changes the Session while its path check waits, then lets it finish.
  const changeMidCheck = async (callId, change) => {
    gate = Promise.withResolvers()
    const before = resolving
    const outcome = escalate(callId, `${callId}.md`)
    assert.ok(await until(() => resolving > before), 'the path check must have started')
    change()
    gate.resolve()
    gate = undefined
    const card = await until(() => rt.approvalsView().find(entry => entry.callId === callId || entry.reason?.includes(`${callId}.md`)))
    return { outcome, card }
  }

  // Control: the live chat writes into its extra folder without asking.
  assert.equal(await escalate('c-ok', 'ok.md'), 'allowed-once')
  assert.equal(rt.approvalsView().length, 0)

  const cases = [
    ['c-ro', () => { policy = { mode: 'read-only', workspaceRoot: ws } }, () => { policy = { mode: 'workspace-write', workspaceRoot: ws } }],
    ['c-root', () => { policy = { mode: 'workspace-write', workspaceRoot: otherWs } }, () => { policy = { mode: 'workspace-write', workspaceRoot: ws } }],
    ['c-cwd', () => { agent.session.header.cwd = otherWs }, () => { agent.session.header.cwd = ws }],
    ['c-engine', () => { rt.engineOfBot = () => 'claude' }, () => { delete rt.engineOfBot }],
  ]
  for (const [callId, change, restore] of cases) {
    const { outcome, card } = await changeMidCheck(callId, change)
    assert.ok(card, `${callId}: the write must fall back to an approval card`)
    rt.answerApproval(card.id, 'reject')
    assert.equal(await outcome, 'rejected', `${callId}: the write must not be auto-approved`)
    restore()
  }

  // With nothing changed, the same delayed check still allows the write.
  const { outcome } = await changeMidCheck('c-same', () => {})
  assert.equal(await outcome, 'allowed-once')
})

test('P1-1 (IM, mixed switching DM): desktop input joining a switching IM turn keeps its approval off IM on open and reconnect replay', async (t) => {
  const { rt, conn, sent, prompts, fakeAdapter, liveAgentOf, emitEvent, flush } = await imHarness(t, {
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', segments: [], createdAt: 1 },
    },
    rooms: {},
  })
  const imTurn = async (turn, text) => {
    await fakeAdapter.handlers.onMessage({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, text })
    const rpcId = prompts.at(-1)?.requestId
    assert.match(String(rpcId), /^im:/, 'fixture: the DM message reaches the Bot chat')
    emitEvent('b1-cur', 'turn/start', { turn })
    emitEvent('b1-cur', 'user/message', { source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] })
  }

  // Control: a pure IM turn whose part is being switched still asks its own DM.
  await imTurn(1, 'hello dm')
  rt.state.switching['b1-cur'] = { botId: 'b1', since: Date.now() }
  sent.length = 0
  const pPure = rt.requestActionApproval({ agent: liveAgentOf('b1-cur'), toolName: 'bash', callId: 'im-pure', reason: 'PURE_IM_REASON' })
  await flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatKey, 'dm-u1')
  assert.match(sent[0].text, /PURE_IM_REASON/)
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pPure, 'rejected')
  emitEvent('b1-cur', 'turn/end', { turn: 1, reason: { kind: 'done' } })
  delete rt.state.switching['b1-cur']

  // An IM turn opens, its part starts switching, then desktop input joins the same turn.
  await imTurn(2, 'second dm')
  rt.state.switching['b1-cur'] = { botId: 'b1', since: Date.now() }
  emitEvent('b1-cur', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop joins' }] })
  sent.length = 0
  const pMixed = rt.requestActionApproval({ agent: liveAgentOf('b1-cur'), toolName: 'bash', callId: 'mixed-sw', reason: 'MIXED_DESKTOP_REASON' })
  await flush()
  assert.equal(rt.approvalsView().length, 1, 'the approval stays answerable on the desktop')
  assert.deepEqual(sent, [], 'a switching turn with desktop input must not send its approval to IM')

  await rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await flush()
  assert.deepEqual(sent, [], 'reconnect replay must withhold it too')

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pMixed, 'rejected')
})

test('P1-2 (Always allow): a sandbox, workspace, cwd, or engine change revokes the permanent grant and keeps the approval open', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-4119-ctx-')))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const ws = join(root, 'workspace')
  const otherWs = join(root, 'other-ws')
  const extraDir = join(root, 'external-docs')
  for (const dir of [home, dshHome, ws, otherWs, extraDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Helper', role: 'Assistant', sessionId: 'b1-s1', segments: [], createdAt: 1 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    prefs: {},
  }))
  let clashGate = null
  let policy = { mode: 'workspace-write', workspaceRoot: ws }
  const listeners = new Map()
  const disposers = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let idx = 0
    const next = () => {
      const fn = list[idx++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }
  const services = {
    sandboxPolicy: { resolve: () => policy },
    fs: { resolve: async target => target, processPath: p => p, processPathFromHostPath: p => p },
    approval: { request: req => runChain('approval/request', req) },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    get: name => services[name],
    reflect: { get: name => services[name] },
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
    systemPrompt: { section: () => () => {} },
    workspaceRegistry: { get: () => undefined },
  }
  const rt = {
    ctx,
    home,
    dshHome,
    statePath: join(home, 'state.json'),
    config: {},
    live: new Map(),
    warn() {},
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    privateClash: async () => {
      if (clashGate !== null) await clashGate
      return false
    },
  }
  installStore(rt)
  installFolders(rt)
  installExtraFolders(rt)
  installApprovals(rt)
  await rt.load()
  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const waitFor = async (fn, ms = 1000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      const val = fn()
      if (val) return val
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return fn()
  }
  const agent = { id: 'b1-s1', session: { id: 'b1-s1', header: { id: 'b1-s1', cwd: ws } } }
  const open = async (callId) => {
    await runChain('tools/pre-execute', {
      agent,
      callId,
      name: 'write',
      arguments: { file_path: join(extraDir, `${callId}.md`), content: 'x', sandbox_permissions: 'danger-full-access' },
    })
    let settled = false
    const pending = runChain('approval/request', { agent, toolName: 'write', callId, reason: `${ESCALATION} write ${callId}` })
      .then((res) => { settled = true; return res })
    const card = await waitFor(() => rt.approvalsView().find(entry => entry.reason.includes(callId)))
    assert.ok(card, `${callId}: the write raises a card`)
    return { pending, id: card.id, settled: () => settled }
  }
  const cardOf = id => rt.approvalsView().find(entry => entry.id === id)
  const cases = [
    ['ro', () => { policy = { mode: 'read-only', workspaceRoot: ws } }, () => { policy = { mode: 'workspace-write', workspaceRoot: ws } }],
    ['root', () => { policy = { mode: 'workspace-write', workspaceRoot: otherWs } }, () => { policy = { mode: 'workspace-write', workspaceRoot: ws } }],
    ['cwd', () => { policy = { mode: 'workspace-write' }; agent.session.header.cwd = otherWs }, () => { policy = { mode: 'workspace-write', workspaceRoot: ws }; agent.session.header.cwd = ws }],
    ['engine', () => { rt.engineOfBot = () => 'claude' }, () => { delete rt.engineOfBot }],
  ]

  for (const [name, change, restore] of cases) {
    // 1. Changed while the folder checks behind the click wait on the disk.
    {
      const card = await open(`c-${name}-mid`)
      assert.ok(await waitFor(() => cardOf(card.id)?.alwaysAllow), `${name}: Always allow is offered first`)
      let release
      clashGate = new Promise((resolve) => { release = resolve })
      const always = Promise.resolve().then(() => rt.answerApproval(card.id, 'always'))
      await new Promise(resolve => setTimeout(resolve, 25))
      change()
      clashGate = null
      release()
      await assert.rejects(() => always, { code: 'bot/refused' }, `${name}: the mid-check grant must be refused`)
      await ticks()
      assert.equal(card.settled(), false, `${name}: the refused grant must not settle the approval`)
      assert.equal(rt.state.bots.b1.extraDirs, undefined, `${name}: no permanent folder is saved`)
      assert.equal(cardOf(card.id)?.alwaysAllow, undefined, `${name}: Always allow is withdrawn`)
      rt.answerApproval(card.id, 'reject')
      assert.equal(await card.pending, 'rejected')
      restore()
    }
    // 2. Changed after the card offered Always allow but before the click.
    {
      const card = await open(`c-${name}-pre`)
      assert.ok(await waitFor(() => cardOf(card.id)?.alwaysAllow))
      change()
      await assert.rejects(async () => rt.answerApproval(card.id, 'always'), { code: 'bot/refused' }, `${name}: the stale grant must be refused`)
      assert.equal(card.settled(), false)
      assert.equal(rt.state.bots.b1.extraDirs, undefined)
      assert.equal(cardOf(card.id)?.alwaysAllow, undefined)
      rt.answerApproval(card.id, 'reject')
      assert.equal(await card.pending, 'rejected')
      restore()
    }
  }

  // 3. Changed while the card was still working out whether to offer Always allow.
  {
    let release
    clashGate = new Promise((resolve) => { release = resolve })
    const card = await open('c-offer')
    policy = { mode: 'read-only', workspaceRoot: ws }
    clashGate = null
    release()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(cardOf(card.id)?.alwaysAllow, undefined, 'a grant computed for a writable sandbox is never offered once it is read-only')
    rt.answerApproval(card.id, 'reject')
    assert.equal(await card.pending, 'rejected')
    policy = { mode: 'workspace-write', workspaceRoot: ws }
  }

  // Control: with nothing changed, Always allow still saves the folder.
  {
    const card = await open('c-ok')
    assert.ok(await waitFor(() => cardOf(card.id)?.alwaysAllow))
    assert.deepEqual(await rt.answerApproval(card.id, 'always'), [extraDir])
    assert.equal(await card.pending, 'allowed-once')
  }
})

test('P2 (IM group): a pure IM group round keeps sending a switching member\'s approval to its group, and desktop input still cuts it off', async (t) => {
  const { rt, conn, sent, prompts, fakeAdapter, liveAgentOf, emitEvent, flush } = await imHarness(t, {
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', segments: [], createdAt: 1 },
    },
    rooms: {
      r1: { id: 'r1', sessionId: 'r1-relay', name: 'Ops Room', members: ['b1'], sessions: { b1: 'g-b1-cur' }, segments: { b1: [] }, log: [] },
    },
  })
  rt.state.im.connections[conn.id].chats['grp-r1'] = { key: 'grp-r1', kind: 'group', title: 'Ops Group', target: { roomId: 'r1' } }
  await rt.save()
  const groupMessage = async (text) => {
    await fakeAdapter.handlers.onMessage({ chat: { key: 'grp-r1', kind: 'group', title: 'Ops Group' }, sender: { id: 'u1', name: 'U1' }, text, mentioned: true })
    const rpcId = prompts.at(-1)?.requestId
    assert.match(String(rpcId), /^im:/, 'fixture: the mentioned group message reaches the relay')
    return rpcId
  }
  const memberRound = (turn, exchangeId) => {
    emitEvent('g-b1-cur', 'turn/start', { turn })
    emitEvent('g-b1-cur', 'user/message', { source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId }, content: [{ type: 'text', text: 'group asks' }] })
  }
  const switching = () => { rt.state.switching['g-b1-cur'] = { botId: 'b1', roomId: 'r1', since: Date.now() } }
  const endSwitch = () => { delete rt.state.switching['g-b1-cur'] }
  const reconnect = async () => {
    await rt.imEndpoint('im-update', { id: conn.id, enabled: false })
    await rt.imEndpoint('im-update', { id: conn.id, enabled: true })
    await flush()
  }

  const rpcId = await groupMessage('hello group')
  emitEvent('r1-relay', 'turn/start', { turn: 1 })
  emitEvent('r1-relay', 'user/message', { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'hello group' }] })
  await flush()
  assert.equal(rt.roomHasImOrigin('r1'), true, 'fixture: the group relay holds the IM group origin')

  // 1. A pure IM group round reaches the member, whose part then starts switching.
  memberRound(1, 'ex-1')
  switching()
  sent.length = 0
  const pPure = rt.requestActionApproval({ agent: liveAgentOf('g-b1-cur'), toolName: 'bash', callId: 'grp-pure', reason: 'PURE_GROUP_REASON' })
  await flush()
  assert.equal(rt.approvalsView()[0]?.roomId, 'r1')
  assert.equal(sent.length, 1, 'the switching member still asks the IM group its round came from')
  assert.equal(sent[0].chatKey, 'grp-r1')
  assert.match(sent[0].text, /PURE_GROUP_REASON/)
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pPure, 'rejected')
  emitEvent('g-b1-cur', 'turn/end', { turn: 1, reason: { kind: 'done' } })
  endSwitch()

  // 2. Desktop input joins the member's IM round before it switches: nothing goes to IM.
  memberRound(2, 'ex-2')
  emitEvent('g-b1-cur', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop joins' }] })
  switching()
  sent.length = 0
  const pDesk = rt.requestActionApproval({ agent: liveAgentOf('g-b1-cur'), toolName: 'bash', callId: 'grp-desk', reason: 'DESKTOP_GROUP_REASON' })
  await flush()
  assert.equal(rt.approvalsView().length, 1)
  assert.deepEqual(sent, [], 'a member round with desktop input must not send its approval to IM')
  await reconnect()
  assert.deepEqual(sent, [], 'reconnect replay must withhold it too')
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pDesk, 'rejected')
  emitEvent('g-b1-cur', 'turn/end', { turn: 2, reason: { kind: 'done' } })
  endSwitch()

  // 3. Desktop input reaches the group itself during the member's IM round: nothing goes to IM.
  memberRound(3, 'ex-3')
  emitEvent('r1-relay', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop posts to group' }] })
  switching()
  sent.length = 0
  const pRoomDesk = rt.requestActionApproval({ agent: liveAgentOf('g-b1-cur'), toolName: 'bash', callId: 'grp-room-desk', reason: 'ROOM_DESKTOP_REASON' })
  await flush()
  assert.deepEqual(sent, [], 'a group round with desktop input must not send a switching member approval to IM')
  await reconnect()
  assert.deepEqual(sent, [])
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pRoomDesk, 'rejected')
})

test('P1 (IM group queue): queued switching-member approval is dropped before send when desktop input clears group IM origin in flight', async (t) => {
  let gateFirstSend = false
  let releaseFirstSend
  let firstSendEntered
  const firstSendStarted = new Promise(resolve => { firstSendEntered = resolve })
  const { rt, conn, sent, prompts, fakeAdapter, liveAgentOf, emitEvent, flush } = await imHarness(t, {
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Ops', sessionId: 'b1-cur', segments: [], createdAt: 1 },
    },
    rooms: {
      r1: { id: 'r1', sessionId: 'r1-relay', name: 'Ops Room', members: ['b1'], sessions: { b1: 'g-b1-cur' }, segments: { b1: [] }, log: [] },
    },
  }, {
    onSend: async (_chat, body) => {
      if (gateFirstSend && String(body.text ?? '').includes('BLOCKER_APPROVAL')) {
        gateFirstSend = false
        firstSendEntered()
        await new Promise(resolve => { releaseFirstSend = resolve })
      }
    },
  })
  rt.state.im.connections[conn.id].chats['grp-r1'] = { key: 'grp-r1', kind: 'group', title: 'Ops Group', target: { roomId: 'r1' } }
  await rt.save()

  await fakeAdapter.handlers.onMessage({ chat: { key: 'grp-r1', kind: 'group', title: 'Ops Group' }, sender: { id: 'u1', name: 'U1' }, text: 'start group', mentioned: true })
  const rpcId = prompts.at(-1)?.requestId
  assert.match(String(rpcId), /^im:/)
  emitEvent('r1-relay', 'turn/start', { turn: 1 })
  emitEvent('r1-relay', 'user/message', { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'start group' }] })
  emitEvent('g-b1-cur', 'turn/start', { turn: 1 })
  emitEvent('g-b1-cur', 'user/message', { source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-q1' }, content: [{ type: 'text', text: 'group asks' }] })
  rt.state.switching['g-b1-cur'] = { botId: 'b1', roomId: 'r1', since: Date.now() }
  await flush()
  sent.length = 0

  // Block the first outbound approval on grp-r1 so the second approval queues behind it.
  gateFirstSend = true
  const pBlocker = rt.requestActionApproval({ agent: liveAgentOf('g-b1-cur'), toolName: 'bash', callId: 'grp-q-1', reason: 'BLOCKER_APPROVAL' })
  await firstSendStarted

  // Second approval passes initial origin check and queues behind BLOCKER_APPROVAL.
  const pQueued = rt.requestActionApproval({ agent: liveAgentOf('g-b1-cur'), toolName: 'bash', callId: 'grp-q-2', reason: 'QUEUED_STALE_APPROVAL' })
  await flush()

  // Desktop input joins the group round BEFORE the first send finishes, clearing the group IM origin.
  emitEvent('r1-relay', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop takes over' }] })
  assert.equal(rt.roomHasImOrigin('r1'), false)

  // Release the first send: the queued second approval must be dropped before adapter.send().
  releaseFirstSend()
  await flush()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(sent.length, 1, 'only the already-in-flight first approval should be sent')
  assert.match(sent[0].text, /BLOCKER_APPROVAL/)
  assert.equal(sent.some(msg => msg.text.includes('QUEUED_STALE_APPROVAL')), false, 'queued approval must be dropped once group IM origin is cleared')

  // Reconnect replay must also not send the dropped approval.
  await rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await flush()
  assert.equal(sent.some(msg => msg.text.includes('QUEUED_STALE_APPROVAL')), false, 'reconnect replay must also withhold it')

  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pBlocker, 'rejected')
  assert.equal(await pQueued, 'rejected')
})
