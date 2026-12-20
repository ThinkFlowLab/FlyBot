import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { AUTO_SWITCH_RESUME_LIMIT, CONSECUTIVE_TOOL_ERROR_PAUSE, REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { inspectDeliveryStatusFromEvents } from '../src/host/dsh-adapter.js'
import { fakeContext } from './fake-ctx.js'

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, ms = 3000, label = 'condition') {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`waitFor timed out: ${label}`)
    await settle(15)
  }
}

function makeGroupTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    workspaceId: 'w1',
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'dm-b1', model: 'deepseek/deepseek-chat', createdAt: 1 },
      b2: { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'dm-b2', model: 'deepseek/deepseek-chat', createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'Ops Room',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'admin',
        seq: 2,
        log: [
          { seq: 1, who: 'User', text: 'Initial prompt' },
          { seq: 2, who: 'Chief', botId: 'b1', text: 'Initial reply' },
        ],
        sessions: { b1: 'g-b1-1', b2: 'g-b2-1' },
        segments: {},
        seen: { b1: 2, b2: 2 },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    prefs: {},
    switching: {},
    revision: 1,
    ...extra,
  }
}

async function startHost({
  home: reuseHome,
  seed = makeGroupTeam(),
  fail = {},
  services = {},
  modelInfo = { context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 },
  stewardDecision,
  onFollowup,
  onSend,
} = {}) {
  const root = reuseHome === undefined
    ? realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-3770-')))
    : join(reuseHome, '..', '..')
  const home = reuseHome ?? join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  mkdirSync(team, { recursive: true })
  if (reuseHome === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  }

  const inboxPath = join(home, 'fake-inbox.json')
  const readSavedInboxes = () => {
    try { return JSON.parse(readFileSync(inboxPath, 'utf8')) } catch { return {} }
  }
  const savedInboxes = readSavedInboxes()
  const persistInboxes = (map) => {
    const out = { ...savedInboxes }
    for (const [id, agent] of map) {
      out[id] = { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn }
    }
    writeFileSync(inboxPath, JSON.stringify(out))
  }

  const warnings = []
  const infos = []
  const created = []
  const archived = []
  const agents = new Map()
  const cwds = new Map()

  const errorOf = (val, fallback) => (val instanceof Error ? val : new Error(typeof val === 'string' ? val : fallback))

  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const events = []
      const nextStep = [...(savedInboxes[sessionId]?.nextStep ?? [])]
      const nextTurn = [...(savedInboxes[sessionId]?.nextTurn ?? [])]
      const session = {
        id: sessionId,
        get seq() { return events.length },
        header: { cwd: cwds.get(sessionId) ?? team, config: { provider: 'deepseek', model: 'deepseek-chat' } },
        requestHeader() { return this.header },
        deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'earlier group turn' }], source: { kind: 'user' } }],
        snapshotEvents: () => [...events],
        eventAt: seq => events[seq],
        append(ev) { events.push(ev) },
        toolHistory: () => [],
      }
      agents.set(sessionId, {
        id: sessionId,
        session,
        events,
        ctx: { tools: { register: () => () => {} }, effect: () => {} },
        calls,
        status: 'idle',
        followup(message) {
          onFollowup?.(sessionId, message)
          nextTurn.push(message)
          calls.push(['followup', message])
          persistInboxes(agents)
        },
        steer(message) {
          nextStep.push(message)
          calls.push(['steer', message])
          persistInboxes(agents)
        },
        inject(message) {
          nextStep.push(message)
          calls.push(['inject', message])
          persistInboxes(agents)
        },
        send(message, target, wakeup) {
          onSend?.(sessionId, message, target, wakeup)
          ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
          calls.push(['send', message, target, wakeup])
          persistInboxes(agents)
        },
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          prepend(target, message) {
            ;(target === 'next-turn' ? nextTurn : nextStep).unshift(message)
            persistInboxes(agents)
          },
          append(target, message) {
            ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
            persistInboxes(agents)
          },
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const idx = list.findIndex(m => m.id === id)
              if (idx !== -1) {
                list.splice(idx, 1)
                persistInboxes(agents)
                return true
              }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }

  const ctx = fakeContext({ services: { agents, ...services } })
  ctx.logger = {
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    info: (...args) => infos.push(args.map(String).join(' ')),
  }
  const workspaces = new Map([['w1', { id: 'w1', path: team }]])
  let createSeq = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => modelInfo,
      stream: (callOptions = {}) => {
        if (callOptions?.purpose === 'steward' && typeof stewardDecision === 'string') {
          const text = stewardDecision
          return (async function* () {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        if (fail.note) throw errorOf(fail.note, 'note model failed')
        const VALID_NOTE = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
          .map(name => `## ${name}\n- ok`)
          .join('\n\n')
        return (async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: VALID_NOTE }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: VALID_NOTE } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    workspaceRegistry: {
      archivedSessionIds: archived,
      get: id => workspaces.get(id) ?? (agents.has(id) ? { id, archived: archived.includes(id) } : undefined),
      list: () => [...workspaces.values()],
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async path => {
        const ws = { id: `ws-${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async (sid, opts) => {
        if (fail.archive?.has?.(sid) || fail.archive === true) throw errorOf(fail.archiveError ?? 'archive failed', 'archive failed')
        archived.push([sid, opts])
      },
      unarchiveSession: async () => {},
    },
    sessionController: {
      create: async (options = {}) => {
        if (fail.create) throw errorOf(fail.create, 'createSession failed')
        const sessionId = `fresh-${++createSeq}`
        created.push(sessionId)
        cwds.set(sessionId, options.cwd ?? team)
        agentOf(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sid) => {
        if (fail.resolve?.has?.(sid)) throw errorOf(fail.resolveError ?? `resolve failed for ${sid}`, `resolve failed for ${sid}`)
        return { agent: agentOf(sid) }
      },
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        if (fail.flush === true || fail.flush instanceof Error || fail.flush?.has?.(session?.id)) {
          throw errorOf(fail.flushError ?? fail.flush, 'flush failed')
        }
        return true
      },
    },
  })

  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return origRegister(options)
  }

  const rt = createRuntime(ctx, { home })
  await rt.load()
  await rt.adoptLiveWork?.()
  rt.applyPermission = async () => {}

  // Pre-create initial sessions in the live map so session/event hooks find them.
  for (const bot of Object.values(rt.state.bots ?? {})) agentOf(bot.sessionId ?? bot.id)
  for (const room of Object.values(rt.state.rooms ?? {})) {
    agentOf(room.sessionId ?? room.id)
    for (const sid of Object.values(room.sessions ?? {})) agentOf(sid)
  }

  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint, payload }),
  }))).json()

  const emit = (sessionId, type, data) => {
    const agent = agentOf(sessionId)
    const event = { type, seq: agent.events.length, time: Date.now(), data }
    agent.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, event)
    }
    return event
  }

  const readDiskState = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))

  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    // Windows holds directory entries briefly behind SQLite's journal close, the state
    // store's last awaited rename, and the OS's own handle release — `maxRetries` alone
    // retries at the fs default spacing, which a loaded CI runner can outlast. Retry with
    // an explicit delay so the teardown genuinely waits out transient handle release
    // instead of failing the test on teardown of work that already passed.
    if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }

  return {
    root,
    home,
    ctx,
    rt,
    fail,
    agents,
    agentOf,
    warnings,
    infos,
    created,
    archived,
    call,
    emit,
    readDiskState,
    stop,
  }
}

test('Scenario A1 (#3770): group overflow rollover failing createSession and persisting state.switching across restart exhausts bounded retries, surfaces Inbox + group fault, and recovers on Retry', async (t) => {
  // Phase 1: overflow triggers rollover; createSession and rollback flush both fail so
  // `state.switching['g-b1-1']` persists to disk across restart.
  const fail1 = {
    create: new Error('session store unavailable'),
    flush: new Error('disk flush failed'),
  }
  const host1 = await startHost({ fail: fail1 })
  // Both generations share host1's root. `node:test` runs `t.after` hooks FIFO, so one hook
  // per generation would synchronously delete the shared root while the newer generation
  // still holds SQLite/lock handles open on it — on Windows that rm fails EPERM no matter
  // how often it retries inside the same blocking call. Register the single hook right
  // after host1 exists so a failed assertion or a rejected host2 start cannot leak host1,
  // dispose every generation in reverse creation order even when one stop() rejects, and
  // only then remove the root once — preserving the original error(s) instead of masking
  // them behind a later teardown failure.
  const hosts = [host1]
  t.after(async () => {
    const errors = []
    for (let i = hosts.length - 1; i >= 0; i -= 1) {
      try {
        await hosts[i].stop({ keep: true })
      } catch (err) {
        errors.push(err)
      }
    }
    try {
      rmSync(host1.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch (err) {
      errors.push(err)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'teardown of shared-home host generations failed')
  })

  const b1Agent = host1.agentOf('g-b1-1')
  b1Agent.inbox.nextTurn.push(createUserMessage({
    content: [{ type: 'text', text: '[Group chat: Ops Room] Please check deployment status' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-overflow-1', userOriginated: true },
  }))

  // Trigger overflow request-error on the group member session.
  host1.emit('g-b1-1', 'turn/start', { turn: 1 })
  for (const listener of host1.ctx.listeners.get('agent/request-error') ?? []) {
    await listener(
      { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' }, signal: AbortSignal.timeout(5_000) },
      async () => undefined,
    )
  }
  await waitFor(() => host1.warnings.some(w => w.includes('session store unavailable')), 3000, 'createSession failure warning')
  await waitFor(() => host1.warnings.some(w => w.includes('was not handed on')), 3000, 'rollback flush failure warning')
  await waitFor(() => typeof host1.readDiskState().switching?.['g-b1-1']?.lastError === 'string', 3000, 'persisted state.switching metadata')

  const persistedBeforeRestart = host1.readDiskState()
  assert.ok(persistedBeforeRestart.switching['g-b1-1'] !== undefined, 'state.switching must persist across restart')
  assert.equal(typeof persistedBeforeRestart.switching['g-b1-1'].since, 'number', 'state.switching must record `since` timestamp')
  assert.ok(typeof persistedBeforeRestart.switching['g-b1-1'].lastError === 'string' && persistedBeforeRestart.switching['g-b1-1'].lastError.length > 0, 'state.switching must record `lastError`')

  await host1.stop({ keep: true })

  // Phase 2: restart host while g-b1-1 remains unreadable/failing during heldBack recovery.
  const fail2 = {
    resolve: new Set(['g-b1-1']),
    resolveError: new Error('session log locked'),
  }
  const host2 = await startHost({ home: host1.home, fail: fail2 })
  hosts.push(host2)

  // Drive bounded heldBack recovery passes until exhaustion (must not loop silently forever).
  for (let i = 0; i < 6; i += 1) {
    await host2.rt.heldBack()
  }

  const diskAfterExhaust = host2.readDiskState()
  const swAfter = diskAfterExhaust.switching['g-b1-1']
  assert.ok(swAfter !== undefined, 'stalled switching entry retains diagnostics until recovery')
  assert.equal(swAfter.stalled, true, 'switching entry must transition to stalled=true after bounded retries exhaust')
  assert.equal(typeof swAfter.stalledAt, 'number', 'stalled entry must record stalledAt timestamp')
  assert.ok(swAfter.attempts >= 4, `expected bounded attempt count recorded, got ${swAfter.attempts}`)
  assert.match(swAfter.lastError, /session log locked/)

  const attemptsAtStall = swAfter.attempts
  // Additional background heldBack() passes must not keep spinning on an already-stalled entry.
  await host2.rt.heldBack()
  assert.equal(host2.readDiskState().switching['g-b1-1'].attempts, attemptsAtStall, 'stalled entry must stop silent background retry spinning')

  // User-visible recovery surface: bot.blocked + Inbox fix item + group timeline notice.
  const b1 = host2.rt.botOf('b1')
  assert.equal(b1.blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(b1.blocked?.roomId, 'r1')
  assert.equal(b1.blocked?.sessionId, 'g-b1-1')

  const inboxItem = host2.rt.inboxView().items.find(item => item.id === 'blocked:b1')
  assert.ok(inboxItem !== undefined, 'stalled group rollover must surface in Inbox')
  assert.equal(inboxItem.kind, 'blocked')
  assert.equal(inboxItem.group, 'fix')
  assert.equal(inboxItem.roomId, 'r1')
  assert.equal(inboxItem.sessionId, 'g-b1-1')
  assert.equal(inboxItem.text, 'PART_SWITCH_FAILED')

  const groupNotice = (host2.rt.roomOf('r1').log ?? []).find(line => line.kind === 'notice' && line.reason === 'failed' && line.about === 'b1' && line.code === 'PART_SWITCH_FAILED')
  assert.ok(groupNotice !== undefined, 'stalled group rollover must post a visible group failure notice')

  // Phase 3: underlying session recovers; user clicks Inbox Retry (`resume` endpoint).
  fail2.resolve.clear()
  const delivered = []
  const origDeliver = host2.rt.deliver
  host2.rt.deliver = async (opts) => {
    delivered.push(opts)
    return origDeliver(opts)
  }

  const retryRes = await host2.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))

  assert.equal(host2.readDiskState().switching['g-b1-1'], undefined, 'Retry must clear stalled state.switching entry once recovered')
  assert.equal(host2.rt.botOf('b1').blocked, undefined, 'Retry must clear bot.blocked after part-switch recovery succeeds')
  assert.equal(host2.rt.inboxView().items.some(item => item.id === 'blocked:b1'), false, 'Inbox item must clear after recovery')

  // Subsequent group message is now cleanly deliverable to b1.
  const nextDelivered = await host2.rt.deliver({
    toId: 'b1',
    sessionId: host2.rt.roomOf('r1').sessions.b1,
    roomId: 'r1',
    role: 'room',
    userOriginated: true,
    note: 'the user mentioned you',
    text: '@Chief are you back online?',
  })
  assert.notEqual(nextDelivered, undefined)
  assert.ok(
    host2.agentOf('g-b1-1').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('are you back online')),
    'subsequent group message must be delivered to member session after recovery',
  )
})

test('Scenario A2 (#3770): post-commit group rollover whose handoff/forward fails across restart exhausts bounded retries, surfaces blocked on the NEW current session, and recovers on Retry', async (t) => {
  // Seed a post-commit switching state: room.sessions.b1 already moved to g-b1-2,
  // while old part g-b1-1 still holds a pending handoff + held group message.
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 1000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      handoffPending: true,
      handoffMeta: { resume: true, overflow: true, bare: false },
      since: Date.now() - 1000,
    },
  }

  let refuseNewPart = true
  const host = await startHost({
    seed,
    onFollowup(sid) {
      if (sid === 'g-b1-2' && refuseNewPart) throw new Error('target part temporarily unavailable')
    },
  })
  t.after(async () => { await host.stop() })

  host.agentOf('g-b1-1').inbox.nextTurn.push(createUserMessage({
    content: [{ type: 'text', text: 'Held group task from before rollover' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-held-postcommit', userOriginated: true },
  }))

  for (let i = 0; i < 6; i += 1) {
    await host.rt.heldBack()
  }

  const sw = host.readDiskState().switching['g-b1-1']
  assert.equal(sw?.stalled, true, 'post-commit handoff failure must stall after bounded retries')
  assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(host.rt.botOf('b1').blocked?.roomId, 'r1')
  assert.equal(host.rt.botOf('b1').blocked?.sessionId, 'g-b1-2', 'bot.blocked.sessionId must bind to the live successor session g-b1-2 so groupBlockSession retains it')
  const item = host.rt.inboxView().items.find(e => e.id === 'blocked:b1')
  assert.ok(item !== undefined && item.sessionId === 'g-b1-2' && item.roomId === 'r1')

  // Fix g-b1-2 and click Retry -> handoff + held input deliver to g-b1-2, old part archived, block cleared.
  refuseNewPart = false
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined, 'old switching entry cleared after Retry')
  assert.equal(host.rt.botOf('b1').blocked, undefined, 'bot.blocked cleared after Retry')
  assert.ok(host.archived.some(([sid]) => sid === 'g-b1-1'), 'old part archived after Retry')
  assert.ok(
    host.agentOf('g-b1-2').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Held group task from before rollover')),
    'held group message must be delivered to successor g-b1-2 on Retry',
  )
})

test('Scenario B (#3770): breaks deadlock cycle between wedged room_work, isRoomMemberActive, dsh-adapter isSessionPartTransitioning, and part rollover recovery', async (t) => {
  const seed = makeGroupTeam()
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'createSession failed',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host

  // Seed a wedged `room_work` in real coordination.sqlite (status='running', zero live turn,
  // zero waiter, zero open waits, zero running agent, zero inbox).
  const db = rt.coordDb
  const wedgedWork = db.createWork({
    workId: 'rw-wedged-3770',
    workRef: 'W99',
    botId: 'b1',
    kind: 'room_work',
    originKind: 'group',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'running',
  }).work
  assert.equal(wedgedWork.status, 'running')

  // Also test a wedged `waiting` room_work with ZERO open waits and ZERO unread results.
  const wedgedWaiting = db.createWork({
    workId: 'rw-wedged-waiting-3770',
    workRef: 'W98',
    botId: 'b1',
    kind: 'room_work',
    originKind: 'group',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'waiting',
  }).work
  assert.equal(wedgedWaiting.status, 'waiting')

  // 1. isRoomMemberActive MUST NOT fail-closed return true for provably wedged room_work.
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'wedged room_work with zero live signals/waits must NOT deadlock isRoomMemberActive')

  // 2. Contrast check: a genuinely live room_work with an open child wait MUST still return true.
  const liveWait = db.addWait({
    workId: wedgedWaiting.workId,
    kind: 'call',
    targetId: 'child-live-1',
    required: true,
  }).wait
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'genuinely waiting room_work with an open wait must remain active')
  db.resolveWait({ waitId: liveWait.waitId, status: 'resolved', resolution: { outcome: 'done' } })
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'once open wait clears with no unread results, member is no longer active')

  // 3. dsh-adapter: a stalled `state.switching['g-b1-1']` must NOT permanently suppress
  // stranded-work recovery (`isSessionPartTransitioning` must return false when stalled=true).
  const strandedNonGroup = db.createWork({
    workId: 'w-stranded-3770',
    workRef: 'W97',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'running',
  }).work
  db.receiveMessage({
    workId: strandedNonGroup.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Follow-up work' },
  })
  const rec = await rt.recoverStrandedRunningWorkAsync(strandedNonGroup.workId, { reason: 'periodic_reconcile', kick: false })
  assert.notEqual(rec.reason, 'session_active', 'stalled state.switching must not trap dsh-adapter in session_active forever')
  // Clean up the synthetic task work so step 4 isolates the wedged room_works + stalled state.switching.
  db.stopWork(strandedNonGroup.workId, { reason: 'test cleanup' })

  // 4. Manual /new-part (`group-new-part`) must succeed instead of being skipped as `busy`
  // and must reconcile the wedged room_work rows left behind on the old part.
  const newPartRes = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(newPartRes.ok, true, JSON.stringify(newPartRes))
  assert.equal(newPartRes.value.skipped.length, 0, `expected no busy skip, got ${JSON.stringify(newPartRes.value.skipped)}`)
  assert.equal(newPartRes.value.switched.length, 1, JSON.stringify(newPartRes.value))
  assert.equal(newPartRes.value.switched[0].botId, 'b1')
  const freshSid = newPartRes.value.switched[0].sessionId
  assert.ok(typeof freshSid === 'string' && freshSid !== 'g-b1-1')
  assert.equal(rt.roomOf('r1').sessions.b1, freshSid)
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  assert.equal(db.getWork(wedgedWork.workId).status, 'stopped', 'wedged running room_work must be reconciled on /new-part')
  assert.equal(db.getWork(wedgedWaiting.workId).status, 'stopped', 'wedged waiting room_work must be reconciled on /new-part')
})

test('Scenario C (#3770): TURN_PAUSED_SWITCH_LIMIT in a group member session surfaces in Inbox + group notice and supports Continue/Retry', async (t) => {
  // Subcase C1: mid-turn TURN_PAUSED_SWITCH_LIMIT error on group member session -> sets bot.blocked + Inbox + Continue clears it.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.emit('g-b1-1', 'turn/start', { turn: 1 })
    host.emit('g-b1-1', 'turn/end', {
      turn: 1,
      reason: {
        kind: 'error',
        error: new LlmError(
          `Paused after ${AUTO_SWITCH_RESUME_LIMIT} consecutive automatic part switches without user input. Reply with guidance or click Continue to resume.`,
          'TURN_PAUSED_SWITCH_LIMIT',
        ),
      },
    })

    const b1 = rt.botOf('b1')
    assert.equal(b1.blocked?.code, 'TURN_PAUSED_SWITCH_LIMIT', 'group TURN_PAUSED_SWITCH_LIMIT must set bot.blocked')
    assert.equal(b1.blocked?.roomId, 'r1')
    assert.equal(b1.blocked?.sessionId, 'g-b1-1')

    const item = rt.inboxView().items.find(entry => entry.id === 'blocked:b1')
    assert.ok(item !== undefined, 'group TURN_PAUSED_SWITCH_LIMIT must appear in Inbox')
    assert.equal(item.kind, 'blocked')
    assert.equal(item.group, 'fix')
    assert.equal(item.roomId, 'r1')
    assert.equal(item.sessionId, 'g-b1-1')
    assert.equal(item.text, 'TURN_PAUSED_SWITCH_LIMIT')

    // DM pause remains non-blocking for bot.blocked (DM shows FailureCell inline).
    host.emit('dm-b2', 'turn/start', { turn: 1 })
    host.emit('dm-b2', 'turn/end', {
      turn: 1,
      reason: { kind: 'error', error: new LlmError('Paused', 'TURN_PAUSED_SWITCH_LIMIT') },
    })
    assert.equal(rt.botOf('b2').blocked, undefined, 'DM TURN_PAUSED_SWITCH_LIMIT keeps existing inline FailureCell behavior')

    // User clicks Continue/Retry from Inbox -> delivers continuation turn into group session -> completion clears block.
    const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
    assert.ok(
      host.agentOf('g-b1-1').calls.some(([kind]) => kind === 'followup'),
      'Continue/Retry must deliver a continuation turn to the paused group member',
    )
    host.emit('g-b1-1', 'turn/start', { turn: 2 })
    host.emit('g-b1-1', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    assert.equal(rt.botOf('b1').blocked, undefined, 'completing the resumed turn must clear bot.blocked')
    assert.equal(rt.inboxView().items.some(entry => entry.id === 'blocked:b1'), false)
  }

  // Subcase C2: real 3 consecutive mid-turn overflow auto-switches followed by 4th overflow in group member session
  // triggers TURN_PAUSED_SWITCH_LIMIT and surfaces visibly instead of going silent.
  {
    const host = await startHost({
      services: { tokenMeter: { measure: () => ({ totalTokens: 98_000 }) } },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    // Perform AUTO_SWITCH_RESUME_LIMIT (3) consecutive overflow switches on b1 in group r1.
    for (let i = 0; i < AUTO_SWITCH_RESUME_LIMIT; i += 1) {
      const curSid = rt.roomOf('r1').sessions.b1
      const curAgent = host.agentOf(curSid)
      host.emit(curSid, 'turn/start', { turn: 1 })
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: curAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
      await waitFor(() => rt.roomOf('r1').sessions.b1 !== curSid && !rt.isSwitchingPart(curSid), 3000, `overflow switch #${i + 1}`)
    }

    const fourthSid = rt.roomOf('r1').sessions.b1
    const fourthAgent = host.agentOf(fourthSid)
    // Now on the 4th overflow at the limit, agent/request-error throws TURN_PAUSED_SWITCH_LIMIT.
    let thrown
    host.emit(fourthSid, 'turn/start', { turn: 1 })
    try {
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: fourthAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof LlmError && thrown.code === 'TURN_PAUSED_SWITCH_LIMIT', `expected TURN_PAUSED_SWITCH_LIMIT, got ${thrown}`)

    // DSH ends the turn with that thrown LlmError.
    host.emit(fourthSid, 'turn/end', { turn: 1, reason: { kind: 'error', error: thrown } })
    assert.equal(rt.botOf('b1').blocked?.code, 'TURN_PAUSED_SWITCH_LIMIT')
    assert.equal(rt.botOf('b1').blocked?.roomId, 'r1')
    assert.equal(rt.botOf('b1').blocked?.sessionId, fourthSid)
    assert.ok(rt.inboxView().items.some(e => e.id === 'blocked:b1' && e.roomId === 'r1' && e.text === 'TURN_PAUSED_SWITCH_LIMIT'))
  }

  // Subcase C3: idle tryIdleContextSwitch hitting AUTO_SWITCH_RESUME_LIMIT on a group member
  // must surface TURN_PAUSED_SWITCH_LIMIT in bot.blocked + Inbox + group timeline (not log-only silence).
  {
    let measuredTokens = 98_000
    const compactionService = {
      compactIfNeeded: async () => null,
      compactNow: async () => { throw new LlmError('context length exceeded', 'CONTEXT_WINDOW_EXCEEDED') },
      compactRegion: async () => null,
      summarize: async () => '',
    }
    const host = await startHost({
      stewardDecision: '{"action":"compact"}',
      services: {
        tokenMeter: { measure: () => ({ totalTokens: measuredTokens }) },
        compaction: compactionService,
      },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    // Run 3 consecutive mid-turn overflow switches to reach AUTO_SWITCH_RESUME_LIMIT on the live group session.
    for (let i = 0; i < AUTO_SWITCH_RESUME_LIMIT; i += 1) {
      const curSid = rt.roomOf('r1').sessions.b1
      const curAgent = host.agentOf(curSid)
      host.emit(curSid, 'turn/start', { turn: 1 })
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: curAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
      await waitFor(() => rt.roomOf('r1').sessions.b1 !== curSid && !rt.isSwitchingPart(curSid), 3000, `C3 overflow switch #${i + 1}`)
    }

    const fourthSid = rt.roomOf('r1').sessions.b1
    const fourthAgent = host.agentOf(fourthSid)
    for (const listener of host.ctx.listeners.get('agent/created') ?? []) {
      listener({ agent: fourthAgent })
    }
    // Clear any leftover inbox so idle checkContext proceeds to condense -> overflow -> tryIdleContextSwitch.
    fourthAgent.inbox.nextStep.length = 0
    fourthAgent.inbox.nextTurn.length = 0
    // Provide a compactable history so decide() tries compact first (which throws CONTEXT_WINDOW_EXCEEDED -> outcome.overflow = true).
    fourthAgent.session.deriveMessages = () => Array.from({ length: 6 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `msg-${idx}` }],
      source: { kind: 'user' },
    }))
    host.emit(fourthSid, 'turn/start', { turn: 1 })
    // Run step 1 below hard line so freshParts clears cleanly without triggering mid-turn pre-step switch.
    measuredTokens = 1_000
    const preStepMessages = [{ role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: SOURCE_KIND, form: 'relay', role: 'resume' } }]
    for (const listener of host.ctx.listeners.get('agent/pre-step') ?? []) {
      await listener(
        { agent: fourthAgent, step: 1, messages: preStepMessages, signal: AbortSignal.timeout(5_000) },
        async () => ({ kind: 'proceed', messages: preStepMessages }),
      )
    }
    // Now turn 1 finishes with measured tokens past hard line -> idle checkContext -> condense overflow -> tryIdleContextSwitch.
    measuredTokens = 98_000
    host.emit(fourthSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    fourthAgent.status = 'idle'
    for (const listener of host.ctx.listeners.get('agent/status') ?? []) {
      listener({ agent: fourthAgent, status: 'idle' })
    }

    await waitFor(() => rt.botOf('b1').blocked?.code === 'TURN_PAUSED_SWITCH_LIMIT', 3000, 'idle tryIdleContextSwitch group block')
    assert.equal(rt.botOf('b1').blocked?.roomId, 'r1')
    assert.equal(rt.botOf('b1').blocked?.sessionId, fourthSid)
    assert.ok(rt.inboxView().items.some(e => e.id === 'blocked:b1' && e.roomId === 'r1' && e.text === 'TURN_PAUSED_SWITCH_LIMIT'))
    const groupNotice = (rt.roomOf('r1').log ?? []).find(
      line => line.kind === 'notice' && line.reason === 'failed' && line.about === 'b1' && line.code === 'TURN_PAUSED_SWITCH_LIMIT',
    )
    assert.ok(groupNotice !== undefined, 'idle tryIdleContextSwitch pause must also post a visible group failure notice')
  }
})

test('Scenario A3 (#3770): repeated pre-commit createSession failures with healthy rollback flush exhaust bounded attempts, stop silent looping, and recover on Retry', async (t) => {
  const fail = { create: new Error('persistent session backend outage') }
  const host = await startHost({ fail })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const b1Agent = host.agentOf('g-b1-1')

  // Trigger 5 consecutive pre-commit overflow rollover failures (flush succeeds each time).
  for (let i = 0; i < 5; i += 1) {
    host.emit('g-b1-1', 'turn/start', { turn: i + 1 })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `pre-commit failure #${i + 1}`)
    // Let startSwitch.finally settle before next attempt.
    await settle(25)
  }

  // Must now be stalled in state.switching + surfaced in bot.blocked + Inbox + group timeline.
  await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'pre-commit stall persisted')
  assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(rt.botOf('b1').blocked?.roomId, 'r1')
  assert.equal(rt.botOf('b1').blocked?.sessionId, 'g-b1-1')
  assert.ok(rt.inboxView().items.some(e => e.id === 'blocked:b1' && e.roomId === 'r1'))

  // Clear backend outage and click Retry -> clears stall, clears block, and restores delivery.
  fail.create = undefined
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  assert.equal(rt.botOf('b1').blocked, undefined)
})

test('Scenario D (#3770): markPermanentlyUnverifiablePendingSeq surfaces a visible group notice without blocking subsequent room messages (including readable-session missing references)', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.sessionId = 'r1-part2'
  seed.rooms.r1.parts = [{ sessionId: 'r1-part1', endedAt: 1_733_000_000_000 }]
  seed.rooms.r1.seq = 4
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const room = rt.roomOf('r1')
  const book = `group-${room.id}`
  const tNow = Date.now()

  // seq 3: pending message declaring `hasReferences: true`, whose source session `r1-part1` IS
  // readable on disk (status='ok', persisted=true) yet contains NO reference snapshot for it.
  // seq 4: valid subsequent user message that MUST NOT be head-of-line blocked by seq 3.
  rt.ledger.append(book, {
    seq: 3,
    who: 'User',
    text: 'Message with lost reference snapshot',
    rpcId: 'rpc-lost-ref-3',
    messageId: 'msg-lost-ref-3',
    eventSession: 'r1-part1',
    hasReferences: true,
    dispatch: 'pending',
    time: tNow - 2000,
  })
  rt.ledger.append(book, {
    seq: 4,
    who: 'User',
    text: '@Chief Follow-up message that must deliver',
    rpcId: 'rpc-ok-4',
    messageId: 'msg-ok-4',
    eventSession: 'r1-part2',
    dispatch: 'pending',
    time: tNow - 1000,
  })
  await rt.ledger.written(book)

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1-part1') return { status: 'ok', persisted: true, events: [] }
    if (sid === 'r1-part2') return { status: 'ok', persisted: true, events: [] }
    return { status: 'ok', persisted: true, events: [] }
  }

  const delivered = []
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    delivered.push(opts)
    // Simulate quick turn completion so the round closes cleanly.
    const res = await origDeliver(opts)
    if (opts.role === 'room' && opts.exchangeId) {
      rt.roomWaiters.get(opts.exchangeId)?.resolve('Handled follow-up')
    }
    return res
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'unrecoverable reference row seq 3 must not head-of-line block seq 4')
  await waitFor(() => delivered.some(d => String(d.text ?? '').includes('Follow-up message that must deliver')), 3000, 'seq 4 delivery')

  // Must surface a visible group notice (not only rt.warn) and record diagnostics, without forging dispatched on seq 3.
  const records = rt.ledger.records(book)
  assert.equal(
    records.some(r => r.event === 'dispatched' && r.targetSeq === 3),
    false,
    'unverifiable seq 3 must not forge event:dispatched',
  )
  const notice = records.find(r => r.kind === 'notice' && r.reason === 'unverifiable' && r.targetSeq === 3)
  assert.ok(notice !== undefined, 'permanently unverifiable pending seq must post a visible group notice')

  // Running recovery a second time must not duplicate the notice.
  await rt.recoverPendingRoomLedgerDispatches(room.id)
  const notices = rt.ledger.records(book).filter(r => r.kind === 'notice' && r.reason === 'unverifiable' && r.targetSeq === 3)
  assert.equal(notices.length, 1, 'unverifiable group notice must be deduplicated across recovery passes')
})

async function runPreStepChain(host, payload) {
  const listeners = host.ctx.listeners.get('agent/pre-step') ?? []
  const dispatch = async (idx) => {
    if (idx >= listeners.length) return { kind: 'proceed', messages: payload.messages }
    return listeners[idx](payload, () => dispatch(idx + 1))
  }
  return dispatch(0)
}

test('R1 P0-1 (#3770): real agent/pre-step excludes handoffSource, rollback PAUSE_NOTE, and re-queued failed userOriginated messages so AUTO_SWITCH_RESUME_LIMIT and preCommitExhausted still fire', async (t) => {
  // Part A: AUTO_SWITCH_RESUME_LIMIT must NOT be reset when the REAL handoffSource message
  // (carrying `{ role: "room", userOriginated: true, handoff: true, resume: true }`) passes through agent/pre-step.
  {
    let measuredTokens = 1_000
    const host = await startHost({
      services: { tokenMeter: { measure: () => ({ totalTokens: measuredTokens }) } },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    // Seed an initial userOriginated group turn on g-b1-1 so job.info carries `role: 'room', userOriginated: true`.
    const initialSource = {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'room',
      roomId: 'r1',
      exchangeId: 'ex-p01-handoff-chain',
      userOriginated: true,
    }
    host.emit('g-b1-1', 'turn/start', { turn: 1 })
    host.emit('g-b1-1', 'user/message', {
      content: [{ type: 'text', text: '[Group chat: Ops Room] Please analyze logs' }],
      source: initialSource,
    })

    for (let i = 0; i < AUTO_SWITCH_RESUME_LIMIT; i += 1) {
      const curSid = rt.roomOf('r1').sessions.b1
      const curAgent = host.agentOf(curSid)
      if (i > 0) {
        // Run the REAL handoff message delivered into curAgent through the REAL agent/pre-step middleware.
        const handoffMsg = [...curAgent.inbox.nextStep, ...curAgent.inbox.nextTurn]
          .find(m => m?.source?.handoff === true && m?.source?.resume === true)
        assert.ok(handoffMsg !== undefined, `expected real handoffSource message on ${curSid}`)
        assert.equal(handoffMsg.source.role, 'room')
        assert.equal(handoffMsg.source.userOriginated, true, 'handoffSource inherits userOriginated: true from job.info')
        assert.equal(handoffMsg.source.handoff, true)
        assert.equal(handoffMsg.source.resume, true)

        measuredTokens = 1_000
        host.emit(curSid, 'turn/start', { turn: 1 })
        const decision = await runPreStepChain(host, {
          agent: curAgent,
          step: 1,
          messages: [handoffMsg],
          signal: AbortSignal.timeout(5_000),
        })
        assert.equal(decision.kind, 'proceed')
        host.emit(curSid, 'user/message', { content: handoffMsg.content, source: handoffMsg.source })
      }
      measuredTokens = 98_000
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: curAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
      await waitFor(() => rt.roomOf('r1').sessions.b1 !== curSid && !rt.isSwitchingPart(curSid), 3000, `P0-1 overflow switch #${i + 1}`)
    }

    // On the 4th part, run its real handoffSource message through agent/pre-step, then trigger overflow.
    const fourthSid = rt.roomOf('r1').sessions.b1
    const fourthAgent = host.agentOf(fourthSid)
    const fourthHandoff = [...fourthAgent.inbox.nextStep, ...fourthAgent.inbox.nextTurn]
      .find(m => m?.source?.handoff === true && m?.source?.resume === true)
    assert.ok(fourthHandoff !== undefined, 'expected 4th part handoffSource message')
    assert.equal(fourthHandoff.source.userOriginated, true)
    measuredTokens = 1_000
    host.emit(fourthSid, 'turn/start', { turn: 1 })
    await runPreStepChain(host, {
      agent: fourthAgent,
      step: 1,
      messages: [fourthHandoff],
      signal: AbortSignal.timeout(5_000),
    })

    let thrown
    measuredTokens = 98_000
    try {
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: fourthAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof LlmError && thrown.code === 'TURN_PAUSED_SWITCH_LIMIT', `expected TURN_PAUSED_SWITCH_LIMIT after real pre-step handoffs, got ${thrown}`)
  }

  // Part B: preCommitExhausted must NOT be reset when rollback PAUSE_NOTE or re-queued failed
  // userOriginated messages pass through the REAL agent/pre-step path.
  {
    const fail = { create: new Error('persistent session creation outage') }
    const host = await startHost({
      fail,
      services: { tokenMeter: { measure: () => ({ totalTokens: 1_000 }) } },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const b1Agent = host.agentOf('g-b1-1')
    const roomMsg = createUserMessage({
      content: [{ type: 'text', text: '[Group chat: Ops Room] Trigger pre-commit rollback' }],
      source: {
        kind: SOURCE_KIND,
        form: 'relay',
        role: 'room',
        roomId: 'r1',
        exchangeId: 'ex-p01-precommit',
        userOriginated: true,
      },
    })

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      host.emit('g-b1-1', 'turn/start', { turn: attempt })
      let decision
      if (attempt === 1) {
        decision = await runPreStepChain(host, {
          agent: b1Agent,
          step: 1,
          messages: [roomMsg],
          signal: AbortSignal.timeout(5_000),
        })
        assert.equal(decision.kind, 'proceed')
        host.emit('g-b1-1', 'user/message', { content: roomMsg.content, source: roomMsg.source })
      } else {
        // Claim the real rollback PAUSE_NOTE from g-b1-1's inbox just like DSH does before pre-step.
        const claimed = [...b1Agent.inbox.nextStep, ...b1Agent.inbox.nextTurn]
        b1Agent.inbox.nextStep.length = 0
        b1Agent.inbox.nextTurn.length = 0
        const pauseMsg = claimed.find(m => String(m?.content?.[0]?.text ?? '').includes('paused your turn for a context check'))
        assert.ok(pauseMsg !== undefined, `attempt ${attempt}: expected real rollback PAUSE_NOTE in inbox`)
        assert.equal(pauseMsg.source.resume, true, 'rollback PAUSE_NOTE must be explicitly tagged with resume: true')
        // Pass BOTH the rollback PAUSE_NOTE and a re-queued copy of the failed userOriginated message through real agent/pre-step.
        decision = await runPreStepChain(host, {
          agent: b1Agent,
          step: 1,
          messages: [pauseMsg, roomMsg],
          signal: AbortSignal.timeout(5_000),
        })
        if (decision.kind === 'proceed') {
          host.emit('g-b1-1', 'user/message', { content: pauseMsg.content, source: pauseMsg.source })
        }
      }

      if (decision.kind === 'proceed') {
        for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
          await listener(
            { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
            async () => undefined,
          )
        }
      }
      host.emit('g-b1-1', 'turn/end', { turn: attempt, reason: { kind: 'aborted' } })
      await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `P0-1 pre-commit attempt #${attempt}`)
      if (attempt < 5) {
        await waitFor(
          () => [...b1Agent.inbox.nextStep, ...b1Agent.inbox.nextTurn]
            .some(m => String(m?.content?.[0]?.text ?? '').includes('paused your turn for a context check')),
          3000,
          `P0-1 rollback PAUSE_NOTE after attempt #${attempt}`,
        )
      }
    }

    await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'preCommitExhausted stall despite real pre-step PAUSE_NOTE and re-queued roomMsg')
    assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  }
})

test('R1 P0-2 (#3770): same-part stalled switch blocks scheduler dispatch storm & preserves switching metadata, while /new-part unblocks dispatch to fresh part', async (t) => {
  const oldSince = Date.now() - 120_000
  const seed = makeGroupTeam()
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: oldSince,
      attempts: 5,
      freshId: 'orphan-fresh-keep',
      lastError: 'createSession failed',
      stalled: true,
      stalledAt: Date.now() - 5_000,
    },
  }
  seed.bots.b1.blocked = {
    code: 'PART_SWITCH_FAILED',
    roomId: 'r1',
    sessionId: 'g-b1-1',
    at: Date.now() - 5_000,
  }
  const host = await startHost({
    seed,
    fail: { create: new Error('still down') },
    services: { tokenMeter: { measure: () => ({ totalTokens: 98_000 }) } },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  // Seed two queued non-group scheduler works targeting the same-part stalled session:
  // one directly bound to g-b1-1 and one bound via logicalAddress room:r1:b1 with null sessionId.
  const wDirect = db.createWork({
    workId: 'w-stalled-direct',
    workRef: 'W201',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: wDirect.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Queued task direct' },
  })
  const wLogical = db.createWork({
    workId: 'w-stalled-logical',
    workRef: 'W202',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: null,
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: wLogical.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Queued task logical' },
  })

  const noticesBefore = (rt.roomOf('r1').log ?? []).filter(l => l.kind === 'notice' && l.code === 'PART_SWITCH_FAILED').length

  // Reconcile and kick scheduler repeatedly -> MUST NOT dispatch into stalled g-b1-1.
  rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  await rt.kickScheduler({ botId: 'b1' })
  await settle(40)
  assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'scheduler must NOT dispatch queued work onto a same-part stalled session')
  assert.equal(db.getWork(wDirect.workId).status, 'queued')
  assert.equal(db.getWork(wLogical.workId).status, 'queued')

  // Automatic overflow request-error must NOT re-enter startSwitch or wipe stalled/attempts/since/freshId.
  const b1Agent = host.agentOf('g-b1-1')
  host.emit('g-b1-1', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
    await listener(
      { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
      async () => undefined,
    )
  }
  host.emit('g-b1-1', 'turn/end', { turn: 1, reason: { kind: 'error', error: new LlmError('overflow', 'CONTEXT_WINDOW_EXCEEDED') } })
  await settle(30)
  // Drain the mock room session's notice inbox (fake agent has no driver loop to consume followups).
  host.agentOf('r1').inbox.nextStep.length = 0
  host.agentOf('r1').inbox.nextTurn.length = 0

  const swStill = host.readDiskState().switching['g-b1-1']
  assert.equal(swStill?.stalled, true, 'automatic re-entry must NOT wipe stalled')
  assert.equal(swStill?.attempts, 5, 'automatic re-entry must NOT wipe attempts')
  assert.equal(swStill?.since, oldSince, 'automatic re-entry must NOT wipe since')
  assert.equal(swStill?.freshId, 'orphan-fresh-keep', 'automatic re-entry must NOT wipe freshId')
  const noticesAfter = (rt.roomOf('r1').log ?? []).filter(l => l.kind === 'notice' && l.code === 'PART_SWITCH_FAILED').length
  assert.equal(noticesAfter, noticesBefore, 'stalled same-part session must NOT spam group failure notices')

  // Once backend recovers and user runs /new-part, work MUST dispatch cleanly to the fresh part!
  host.fail.create = undefined
  const newPartRes = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(newPartRes.ok, true, JSON.stringify(newPartRes))
  assert.equal(newPartRes.value.switched.length, 1, JSON.stringify(newPartRes.value))
  const freshSid = newPartRes.value.switched[0].sessionId
  assert.ok(typeof freshSid === 'string' && freshSid !== 'g-b1-1')

  await rt.kickScheduler({ botId: 'b1' })
  await waitFor(() => host.agentOf(freshSid).calls.length > 0, 3000, 'queued work dispatches onto new part after /new-part')
  assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'broken old part must still receive zero dispatches')
})

test('R1 P0-2b (#3770): post-commit stalled switch preserves parked coordination activeDeliveryKey across restart + reconcile and delivers once on Retry', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'target part temporarily unavailable',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  seed.bots.b1.blocked = {
    code: 'PART_SWITCH_FAILED',
    roomId: 'r1',
    sessionId: 'g-b1-2',
    at: Date.now() - 1_000,
  }

  let refuseNewPart = true
  const host = await startHost({
    seed,
    onFollowup(sid) {
      if (sid === 'g-b1-2' && refuseNewPart) throw new Error('target part temporarily unavailable')
    },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  // Seed a running coordination work whose delivery `dk-1` is parked in stalled old part `g-b1-1`.
  const work = db.createWork({
    workId: 'w-postcommit-held',
    workRef: 'W205',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-2',
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Exactly-once parked work' },
  })
  const claimed = db.claimReady({ workId: work.workId })
  const { deliveryKey } = db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claimed.claimToken,
    throughSeq: claimed.claimedInboxSeq,
    sessionId: 'g-b1-2',
  })
  assert.ok(typeof deliveryKey === 'string' && deliveryKey.length > 0)

  const parkedMsg = createUserMessage({
    content: [{ type: 'text', text: 'Exactly-once parked work' }],
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'request',
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    },
  })
  host.agentOf('g-b1-1').inbox.nextTurn.push(parkedMsg)

  // 1. Readable stalled old part -> hasHeldPartDelivery MUST return 'found' (NOT 'absent').
  const runningWork = db.getWork(work.workId)
  assert.equal(await rt.hasHeldPartDelivery('g-b1-2', runningWork), 'found')

  // 2. Unreadable cold stalled old part -> hasHeldPartDelivery MUST return 'unknown' (NEVER 'absent').
  const origReadInbox = rt.readSessionInbox
  rt.readSessionInbox = async () => { throw new Error('session file locked') }
  assert.equal(await rt.hasHeldPartDelivery('g-b1-2', runningWork), 'unknown')
  rt.readSessionInbox = origReadInbox

  // 3. Startup reconciliation + periodic reconcileScheduler MUST preserve activeDeliveryKey
  //    and NOT clear/requeue with a second delivery key.
  await rt.adoptLiveWork()
  rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  await settle(40)
  const workAfterReconcile = db.getWork(work.workId)
  assert.equal(workAfterReconcile.status, 'running', 'reconcile must keep work running while parked in stalled old part')
  assert.equal(workAfterReconcile.activeDeliveryKey, deliveryKey, 'reconcile must preserve original activeDeliveryKey')
  assert.equal(host.agentOf('g-b1-2').calls.length, 0, 'new part must receive zero duplicate deliveries before Retry')

  // 4. Target part recovers; user clicks Retry -> original deliveryKey is forwarded ONCE to g-b1-2!
  refuseNewPart = false
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  await settle(40)

  const deliveredWorkCalls = host.agentOf('g-b1-2').calls
    .filter(([, m]) => m?.source?.coordWorkId === work.workId)
  assert.equal(deliveredWorkCalls.length, 1, `expected exactly-once delivery on Retry, got ${deliveredWorkCalls.length}`)
  assert.equal(deliveredWorkCalls[0][1].source.idempotencyKey, deliveryKey, 'Retry must deliver original key without duplication')
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
})

test('R1 P1-1 (#3770): unblockBot must NOT clear PART_SWITCH_FAILED on new-part turn completion while old part remains in state.switching', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 1_000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      handoffPending: true,
      handoffMeta: { resume: true, overflow: true, bare: false },
      since: Date.now() - 1_000,
    },
  }

  let refuseNewPart = true
  const host = await startHost({
    seed,
    onFollowup(sid) {
      if (sid === 'g-b1-2' && refuseNewPart) throw new Error('target part temporarily unavailable')
    },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host

  for (let i = 0; i < 6; i += 1) await rt.heldBack()
  assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(rt.botOf('b1').blocked?.sessionId, 'g-b1-2')
  assert.equal(rt.hasPendingPartSwitch('b1', 'r1'), true)

  // Complete a normal turn on g-b1-2 -> triggers unblockBot(b1, 'g-b1-2', 'r1').
  host.emit('g-b1-2', 'turn/start', { turn: 1 })
  host.emit('g-b1-2', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // PART_SWITCH_FAILED block and Inbox card MUST stay visible until Retry recovers g-b1-1!
  assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'unblockBot must NOT clear PART_SWITCH_FAILED while state.switching has pending entry')
  assert.ok(rt.inboxView().items.some(item => item.id === 'blocked:b1' && item.text === 'PART_SWITCH_FAILED'), 'Inbox card must remain visible')

  // Once Retry succeeds, state.switching clears and PART_SWITCH_FAILED clears cleanly.
  refuseNewPart = false
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.equal(rt.hasPendingPartSwitch('b1', 'r1'), false)
  assert.equal(rt.botOf('b1').blocked, undefined)
  assert.equal(rt.inboxView().items.some(item => item.id === 'blocked:b1'), false)
})

test('R1 P1-2 (#3770): isRoomMemberActive, activeWorkSignals, and reconcileWedgedRoomWorks protect live room_work under all in-flight signals', async (t) => {
  const host = await startHost()
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  const liveWork = db.createWork({
    workId: 'rw-live-protected',
    workRef: 'W210',
    botId: 'b1',
    kind: 'room_work',
    originKind: 'group',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'waiting',
    meta: { kind: 'room_call' },
  }).work

  // 1. runningJobs active on g-b1-1 -> protected.
  const origRunningJobs = rt.runningJobs
  rt.runningJobs = sid => (sid === 'g-b1-1' ? [{ id: 'job-1' }] : [])
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'runningJobs must keep room_work active')
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0, 'reconcileWedgedRoomWorks must NOT touch room_work while runningJobs active')
  assert.equal(db.getWork(liveWork.workId).status, 'waiting')
  rt.runningJobs = origRunningJobs

  // 2. waitsForApproval active on g-b1-1 -> protected.
  const origWaitsApproval = rt.waitsForApproval
  rt.waitsForApproval = sid => sid === 'g-b1-1'
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'waitsForApproval must keep room_work active')
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0)
  assert.equal(db.getWork(liveWork.workId).status, 'waiting')
  rt.waitsForApproval = origWaitsApproval

  // 3. hasPendingApproval / state.questions / state.views / isHandingOff -> protected.
  const origPendingApproval = rt.hasPendingApproval
  rt.hasPendingApproval = sid => sid === 'g-b1-1'
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true)
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0)
  rt.hasPendingApproval = origPendingApproval

  rt.state.questions['g-b1-1'] = { id: 'q-1', question: 'Confirm?' }
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true)
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0)
  delete rt.state.questions['g-b1-1']

  const origHandingOff = rt.isHandingOff
  rt.isHandingOff = sid => sid === 'g-b1-1'
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true)
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0)
  rt.isHandingOff = origHandingOff

  // 4. pendingQueuedChildRelays (exercised via room_work parent with pending child wait + rt.hasPendingRoomChildWork)
  //    AND parts.js activeWorkSignals protection below hard line.
  const origHasPendingChild = rt.hasPendingRoomChildWork
  rt.hasPendingRoomChildWork = workId => workId === liveWork.workId
  // group-new-part calls activeWorkSignals(agent) on idle g-b1-1; must refuse as busy while hasPendingRoomChildWork is true.
  const busyRes = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(busyRes.ok, true)
  assert.equal(busyRes.value.skipped[0]?.reason, 'busy', 'activeWorkSignals must protect waiting room_work when hasPendingRoomChildWork is true')
  rt.hasPendingRoomChildWork = origHasPendingChild

  // 5. Shared room member fences: roomInbox AND retryingRoomSessions (in-flight retryRoomMember)
  //    -> isRoomMemberActive === true and reconcileWedgedRoomWorks === 0.
  rt.roomInbox.set('r1', [{ text: 'in-flight post' }])
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'roomInbox fence must keep member active')
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0, 'reconcileWedgedRoomWorks must respect shared room fence')
  assert.equal(db.getWork(liveWork.workId).status, 'waiting')
  rt.roomInbox.delete('r1')

  // Pause an in-flight retryRoomMember inside rt.deliver so `retryingRoomSessions` fence is active.
  let releaseRetryDeliver
  const retryDeliverEntered = new Promise(resolve => {
    const origDeliver = rt.deliver
    rt.deliver = async () => {
      resolve()
      await new Promise(done => { releaseRetryDeliver = done })
      rt.deliver = origDeliver
      return undefined
    }
  })
  const retryPromise = rt.retryRoomMember(rt.roomOf('r1'), rt.botOf('b1'), 'g-b1-1')
  await retryDeliverEntered
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'retryingRoomSessions fence must keep member active')
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0, 'reconcileWedgedRoomWorks must NOT touch room_work while retryingRoomSessions is active')
  assert.equal(db.getWork(liveWork.workId).status, 'waiting')
  releaseRetryDeliver()
  await retryPromise

  // 6. Unread clarification answer in read-only mode -> pendingRoomClarification reads handle.listInbox directly!
  const answerMsg = db.receiveMessage({
    workId: liveWork.workId,
    kind: 'answer',
    wake: true,
    payload: { text: 'Clarification answer' },
  })
  const origReadOnly = rt.readOnly
  rt.readOnly = () => ({ pid: 99999 })
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'read-only mode must still see unread clarification answer via handle.listInbox')
  rt.readOnly = origReadOnly
  const rwDb = rt.coordDb
  const answerSeq = answerMsg?.message?.seq ?? answerMsg?.seq
  assert.ok(Number.isInteger(answerSeq))
  rwDb.ackInboxSeq(liveWork.workId, answerSeq)

  // 7. Post-await fence re-check inside reconcileWedgedRoomWorks:
  //    with 2 wedged room_call works, if a new roomWaiter arrives while settling the first,
  //    reconcileWedgedRoomWorks MUST stop after the await and leave the second work untouched.
  const secondWork = rwDb.createWork({
    workId: 'rw-live-second',
    workRef: 'W211',
    botId: 'b1',
    kind: 'room_work',
    originKind: 'group',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'waiting',
    meta: { kind: 'room_call' },
  }).work
  const origSettleWork = rwDb.settleWork.bind(rwDb)
  let injectedWaiter = false
  rwDb.settleWork = (args) => {
    const res = origSettleWork(args)
    if (!injectedWaiter) {
      injectedWaiter = true
      rt.roomWaiters.set('ex-mid-reconcile', { sessionId: 'g-b1-1', botId: 'b1', roomId: 'r1', resolve() {}, fail() {} })
    }
    return res
  }
  const partialCount = await rt.reconcileWedgedRoomWorks('r1', 'b1')
  rwDb.settleWork = origSettleWork
  assert.equal(partialCount, 1, 'reconcileWedgedRoomWorks must re-check fence after await settleRoomCallWork and abort loop')
  const statusesAfterPartial = [rwDb.getWork(liveWork.workId).status, rwDb.getWork(secondWork.workId).status]
  assert.equal(statusesAfterPartial.filter(s => s === 'stopped').length, 1, `expected exactly 1 work settled before fence activated, got ${JSON.stringify(statusesAfterPartial)}`)
  assert.equal(statusesAfterPartial.filter(s => s !== 'stopped').length, 1, 'remaining room_work must stay untouched once fence becomes active mid-loop')
  rt.roomWaiters.delete('ex-mid-reconcile')

  // 8. Once ALL live signals clear, reconcileWedgedRoomWorks cleanly settles the remaining wedged room_work.
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false)
  assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 1)
  assert.equal(rwDb.getWork(liveWork.workId).status, 'stopped')
  assert.equal(rwDb.getWork(secondWork.workId).status, 'stopped')
})

test('R1 P1-3 (#3770): PART_SWITCH_FAILED stalling mid-round immediately settles hanging roomWaiter so Retry and /new-part recover right away', async (t) => {
  const fail = { create: new Error('session store down mid-round') }
  const host = await startHost({ fail })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const b1Agent = host.agentOf('g-b1-1')

  // Simulate an active group round slot + hanging roomWaiter on g-b1-1.
  const failedEvents = []
  const slot = { id: 'b1', status: 'speaking', exchangeId: 'ex-live-round-1' }
  rt.roomProgress.set('round-1', { roomId: 'r1', closed: false, slots: [slot] })
  rt.roomWaiters.set('ex-live-round-1', {
    sessionId: 'g-b1-1',
    botId: 'b1',
    roomId: 'r1',
    slot,
    resolve: () => { rt.roomWaiters.delete('ex-live-round-1') },
    fail: (failure) => {
      failedEvents.push(failure)
      slot.status = 'failed'
      rt.roomWaiters.delete('ex-live-round-1')
      rt.noteGroupFailure('r1', 'b1', failure)
    },
  })

  // Drive 5 pre-commit overflow failures -> stalls mid-round.
  for (let i = 1; i <= 5; i += 1) {
    host.emit('g-b1-1', 'turn/start', { turn: i })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    host.emit('g-b1-1', 'turn/end', { turn: i, reason: { kind: 'aborted' } })
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `P1-3 failure #${i}`)
    await settle(35)
  }

  await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'P1-3 stalled')
  assert.equal(failedEvents.length, 1, 'surfacePartSwitchFailure must immediately settle active roomWaiter via failRoomTurn')
  assert.equal(failedEvents[0].code, 'PART_SWITCH_FAILED')
  assert.equal(rt.roomWaiters.size, 0, 'roomWaiter must not hang for 240s after stall')
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'member must no longer appear active after roomWaiter settles')

  // Must NOT duplicate group failure notice when failRoomTurn handled the live turn.
  const notices = (rt.roomOf('r1').log ?? []).filter(l => l.kind === 'notice' && l.reason === 'failed' && l.about === 'b1' && l.code === 'PART_SWITCH_FAILED')
  assert.equal(notices.length, 1, 'group failure notice must be posted once, not duplicated')

  // Immediate /new-part recovery succeeds right away without waiting 4 minutes!
  fail.create = undefined
  b1Agent.inbox.nextStep.length = 0
  b1Agent.inbox.nextTurn.length = 0
  const newPartRes = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(newPartRes.ok, true, JSON.stringify(newPartRes))
  assert.equal(newPartRes.value.switched.length, 1, 'immediate /new-part must succeed without busy skip')
  assert.equal(newPartRes.value.skipped.length, 0)
})

test('R1 P2 (#3770): quick second manual Retry, sourceMissing block cleanup, background task Retry without DM prompt, and running source session reference check', async (t) => {
  // P2-1: Quick second manual Retry when entry is NOT stalled yet (attempts=1 after first retry failed)
  //       must still invoke heldBack and report accurate recovered status.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 1_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 1,
        // NOT stalled yet (simulates right after a failed first manual Retry)
      },
    }
    let failTarget = true
    const host = await startHost({
      seed,
      onFollowup(sid) {
        if (sid === 'g-b1-2' && failTarget) throw new Error('still flaking')
      },
    })
    t.after(async () => { await host.stop() })
    host.agentOf('g-b1-1').inbox.nextTurn.push(createUserMessage({
      content: [{ type: 'text', text: 'Held input for quick second retry' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-p2-1', userOriginated: true },
    }))

    // First quick retry while failing -> MUST return attempted: true, recovered: false (NOT fake recovered: true!).
    const r1 = await host.rt.retryStalledPartSwitches({ botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
    assert.equal(r1.attempted, true)
    assert.equal(r1.recovered, false)

    // Second quick retry after target heals -> MUST run heldBack and recover!
    failTarget = false
    const r2 = await host.rt.retryStalledPartSwitches({ botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
    assert.equal(r2.attempted, true)
    assert.equal(r2.recovered, true)
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  }

  // P2-2: handOnHeld sourceMissing cleanup path must also clear bot.blocked (PART_SWITCH_FAILED).
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 1_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-1': { botId: 'b1', roomId: 'r1', since: Date.now() - 5_000 },
    }
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', sessionId: 'g-b1-2', at: Date.now() - 1_000 }
    const missingErr = Object.assign(new Error('Session not found'), { code: 'session/not-found' })
    const host = await startHost({
      seed,
      fail: { resolve: new Set(['g-b1-1']), resolveError: missingErr },
    })
    t.after(async () => { await host.stop() })
    host.agents.delete('g-b1-1')
    host.rt.readSessionInbox = async () => undefined

    await host.rt.heldBack()
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
    assert.equal(host.rt.botOf('b1').blocked, undefined, 'handOnHeld sourceMissing cleanup must clear PART_SWITCH_FAILED block')
  }

  // P2-3: Background task:* stalled switch Retry must NOT send a foreground DM prompt
  //       (both when waking a same-part task AND when recovering an empty post-commit task switch).
  {
    const seed = makeGroupTeam()
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const b1 = host.rt.botOf('b1')
    b1.tasks = [{ id: 't1', sessionId: 'task-b1-1', status: 'running', segments: [] }]
    host.rt.taskOwners.set('task-b1-1', { botId: 'b1', taskId: 't1' })
    host.rt.state.switching['task-b1-1'] = {
      botId: 'b1',
      since: Date.now() - 60_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now() - 1_000,
    }
    b1.blocked = {
      code: 'PART_SWITCH_FAILED',
      sessionId: 'dm-b1',
      at: Date.now() - 1_000,
    }
    await host.rt.save()

    const taskAgent = host.agentOf('task-b1-1')
    taskAgent.inbox.nextTurn.push(createUserMessage({
      content: [{ type: 'text', text: 'Continue background task' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'task', exchangeId: 'ex-task-p23' },
    }))
    const dmDeliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async (opts) => {
      dmDeliveries.push(opts)
      return origDeliver(opts)
    }

    const retryRes = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
    assert.equal(host.readDiskState().switching['task-b1-1'], undefined)
    assert.equal(host.rt.botOf('b1').blocked, undefined)
    assert.ok(taskAgent.calls.length > 0, 'background task session must be woken on Retry')
    assert.equal(dmDeliveries.length, 0, 'background task Retry must NOT send a foreground DM PART_SWITCH_FAILED prompt')
    assert.equal(host.agentOf('dm-b1').calls.length, 0, 'foreground DM session must receive zero synthetic continue prompts')

    // Also test a post-commit background task switch with empty inbox (wokeSessions empty, backgroundOnly true).
    b1.tasks[0].segments = [{ sessionId: 'task-b1-1', endedAt: Date.now() - 1_000 }]
    b1.tasks[0].sessionId = 'task-b1-2'
    host.rt.taskOwners.delete('task-b1-1')
    host.rt.taskOwners.set('task-b1-2', { botId: 'b1', taskId: 't1' })
    host.agentOf('task-b1-2')
    taskAgent.inbox.nextStep.length = 0
    taskAgent.inbox.nextTurn.length = 0
    host.rt.state.switching['task-b1-1'] = {
      botId: 'b1',
      since: Date.now() - 60_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now() - 1_000,
    }
    b1.blocked = { code: 'PART_SWITCH_FAILED', sessionId: 'dm-b1', at: Date.now() - 500 }
    await host.rt.save()

    const retryRes2 = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(retryRes2.ok, true, JSON.stringify(retryRes2))
    assert.equal(host.readDiskState().switching['task-b1-1'], undefined)
    assert.equal(host.rt.botOf('b1').blocked, undefined)
    assert.equal(dmDeliveries.length, 0, 'empty post-commit background task Retry must also NOT send a foreground DM prompt')
    assert.equal(host.agentOf('dm-b1').calls.length, 0)
  }

  // P2-4: isSourceSessionCheckedWithoutReferences must return false while source session agent is running.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.sessionId = 'r1-part2'
    seed.rooms.r1.parts = [{ sessionId: 'r1-part1', endedAt: 1_733_000_000_000 }]
    seed.rooms.r1.seq = 3
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const room = rt.roomOf('r1')
    const book = `group-${room.id}`
    rt.ledger.append(book, {
      seq: 3,
      who: 'User',
      text: 'Still writing references',
      rpcId: 'rpc-running-src-3',
      messageId: 'msg-running-src-3',
      eventSession: 'r1-part1',
      hasReferences: true,
      dispatch: 'pending',
      time: Date.now() - 500,
    })
    await rt.ledger.written(book)
    // Source session r1-part1 is STILL running -> must NOT be classified permanently unverifiable!
    host.agentOf('r1-part1').status = 'running'
    rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [] })

    await rt.recoverPendingRoomLedgerDispatches(room.id)
    const notices = rt.ledger.records(book).filter(r => r.kind === 'notice' && r.reason === 'unverifiable' && r.targetSeq === 3)
    assert.equal(notices.length, 0, 'running source session must NOT be marked permanently unverifiable')
  }
})

test('R2 P0 (#3770): post-commit stalled A->B with work.sessionId still pointing at old part A checks destination B in both recoverStrandedRunningWorkAsync and verifyHeldPartDeliveryRecovery', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'target part temporarily unavailable',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  seed.bots.b1.blocked = {
    code: 'PART_SWITCH_FAILED',
    roomId: 'r1',
    sessionId: 'g-b1-2',
    at: Date.now() - 1_000,
  }

  let refuseNewPart = true
  const host = await startHost({
    seed,
    onFollowup(sid) {
      if (sid === 'g-b1-2' && refuseNewPart) throw new Error('target part temporarily unavailable')
    },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  // Realistic post-commit work: originally dispatched to old part A (`g-b1-1`),
  // while `room.sessions.b1` already committed to new part B (`g-b1-2`).
  const work = db.createWork({
    workId: 'w-r2-p0-old-sid',
    workRef: 'W301',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Parked in old part A' },
  })
  const claimed = db.claimReady({ workId: work.workId })
  const { deliveryKey } = db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claimed.claimToken,
    throughSeq: claimed.claimedInboxSeq,
    sessionId: 'g-b1-1',
  })

  const parkedMsg = createUserMessage({
    content: [{ type: 'text', text: 'Parked in old part A' }],
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'request',
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    },
  })
  // Persist parked M into old part A and evict A from live `agents` (cold post-restart source)
  // so `anyCandidateSessionActive` does not short-circuit before `hasHeldPartDelivery`.
  host.agentOf('g-b1-1').inbox.nextTurn.push(parkedMsg)
  host.agents.delete('g-b1-1')
  const origReadInbox = rt.readSessionInbox
  rt.readSessionInbox = async (sid, opts) => {
    if (sid === 'g-b1-1') return { nextStep: [], nextTurn: [parkedMsg], inboxPresent: true }
    return origReadInbox(sid, opts)
  }

  const checkedTargets = []
  const origHasHeld = rt.hasHeldPartDelivery
  rt.hasHeldPartDelivery = async (target, w) => {
    checkedTargets.push(target)
    return origHasHeld(target, w)
  }

  // 1. recoverStrandedRunningWorkAsync must resolve destination `g-b1-2` (NOT skip `g-b1-1`),
  //    return `held_in_earlier_part`, and record held-part recovery ownership.
  const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: true })
  assert.equal(rec.requeued, false)
  assert.equal(rec.reason, 'held_in_earlier_part', `expected held_in_earlier_part, got ${JSON.stringify(rec)}`)
  assert.equal(checkedTargets[0], 'g-b1-2', `expected destination g-b1-2 checked first, got ${JSON.stringify(checkedTargets)}`)
  assert.equal(db.getWork(work.workId).status, 'running')
  assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
  assert.equal(host.agentOf('g-b1-2').calls.length, 0)

  // 2. Subsequent reconcileScheduler runs verifyHeldPartDeliveryRecovery: MUST also check
  //    destination `g-b1-2` (NOT stale `work.sessionId = g-b1-1`) and keep protection intact.
  checkedTargets.length = 0
  rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  await waitFor(() => checkedTargets.length > 0, 2000, 'verifyHeldPartDeliveryRecovery called')
  await settle(40)
  assert.equal(checkedTargets[0], 'g-b1-2', `verifyHeldPartDeliveryRecovery must check g-b1-2 first, got ${JSON.stringify(checkedTargets)}`)
  assert.equal(db.getWork(work.workId).status, 'running', 'verifyHeldPartDeliveryRecovery must not drop protection and requeue')
  assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
  assert.equal(host.agentOf('g-b1-2').calls.length, 0)

  // 3. Once target heals and user clicks Retry, parked M forwards ONCE with original deliveryKey.
  refuseNewPart = false
  rt.readSessionInbox = origReadInbox
  host.agentOf('g-b1-1').inbox.nextTurn.push(parkedMsg)
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  await settle(40)
  const delivered = host.agentOf('g-b1-2').calls.filter(([, m]) => m?.source?.coordWorkId === work.workId)
  assert.equal(delivered.length, 1, `expected single delivery on Retry, got ${delivered.length}`)
  assert.equal(delivered[0][1].source.idempotencyKey, deliveryKey)
})

test('R2 P1-1 (#3770): sync recoverStrandedRunningWork must NOT bypass hasHeldPartDelivery when newer unread waking row arrives (with or without delivery-status backend)', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'target part temporarily unavailable',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  seed.bots.b1.blocked = {
    code: 'PART_SWITCH_FAILED',
    roomId: 'r1',
    sessionId: 'g-b1-2',
    at: Date.now() - 1_000,
  }

  let refuseNewPart = true
  const host = await startHost({
    seed,
    onFollowup(sid) {
      if (sid === 'g-b1-2' && refuseNewPart) throw new Error('target part temporarily unavailable')
    },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  const work = db.createWork({
    workId: 'w-r2-p11-newer-row',
    workRef: 'W302',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'First message M parked in A' },
  })
  const claimed = db.claimReady({ workId: work.workId })
  const { deliveryKey } = db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claimed.claimToken,
    throughSeq: claimed.claimedInboxSeq,
    sessionId: 'g-b1-1',
  })

  // Second unread waking row N arrives AFTER claimedInboxSeq while M is parked in stalled A!
  db.receiveMessage({
    workId: work.workId,
    kind: 'answer',
    wake: true,
    payload: { role: 'answer', renderedText: 'Second waking row N after claimedInboxSeq' },
  })

  const parkedMsg = createUserMessage({
    content: [{ type: 'text', text: 'First message M parked in A' }],
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'request',
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    },
  })
  // Cold stalled source `g-b1-1` (evicted from live `agents`), live destination `g-b1-2`.
  host.agentOf('g-b1-1').inbox.nextTurn.push(parkedMsg)
  host.agents.delete('g-b1-1')
  const origReadInbox = rt.readSessionInbox
  rt.readSessionInbox = async (sid, opts) => {
    if (sid === 'g-b1-1') return { nextStep: [], nextTurn: [parkedMsg], inboxPresent: true }
    return origReadInbox(sid, opts)
  }

  assert.equal(rt.hasHeldPartSwitchingSource('g-b1-2'), true, 'parts.js must report pending held-part switching source for g-b1-2')

  // 1. Sync recoverStrandedRunningWork MUST refuse to requeue and return delivery_unverified
  //    even though unread waking row N > claimedInboxSeq exists!
  const syncRes = rt.recoverStrandedRunningWork(work.workId, { reason: 'periodic_reconcile' })
  assert.equal(syncRes.requeued, false, `sync path must NOT requeue while earlier part holds delivery: ${JSON.stringify(syncRes)}`)
  assert.equal(syncRes.reason, 'delivery_unverified')
  assert.equal(db.getWork(work.workId).status, 'running')
  assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)

  // 2. Even WITHOUT any delivery-status backend (no deliveryStatus, no page, no sessionQuery,
  //    no snapshotEvents on live agent), sync still defers AND async still runs hasHeldPartDelivery!
  const origPage = host.ctx.sessionController.page
  const origSnapshotEvents = host.agentOf('g-b1-2').session.snapshotEvents
  host.ctx.sessionController.page = undefined
  host.agentOf('g-b1-2').session.snapshotEvents = undefined
  try {
    const syncNoBackend = rt.recoverStrandedRunningWork(work.workId, { reason: 'periodic_reconcile' })
    assert.equal(syncNoBackend.requeued, false)
    assert.equal(syncNoBackend.reason, 'delivery_unverified')

    const asyncNoBackend = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(asyncNoBackend.requeued, false)
    assert.equal(asyncNoBackend.reason, 'held_in_earlier_part', `expected held_in_earlier_part without status backend, got ${JSON.stringify(asyncNoBackend)}`)
    assert.equal(db.getWork(work.workId).status, 'running')
    assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
    assert.equal(host.agentOf('g-b1-2').calls.length, 0)
  } finally {
    host.ctx.sessionController.page = origPage
    host.agentOf('g-b1-2').session.snapshotEvents = origSnapshotEvents
  }

  // 3. Reconcile must keep work running and activeDeliveryKey preserved until Retry.
  rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  await settle(40)
  assert.equal(db.getWork(work.workId).status, 'running')
  assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
  assert.equal(host.agentOf('g-b1-2').calls.length, 0)

  // 4. Heal g-b1-2 and Retry -> parked M delivers ONCE with original deliveryKey.
  refuseNewPart = false
  rt.readSessionInbox = origReadInbox
  host.agentOf('g-b1-1').inbox.nextTurn.push(parkedMsg)
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  await settle(40)
  const delivered = host.agentOf('g-b1-2').calls.filter(([, m]) => m?.source?.coordWorkId === work.workId)
  assert.equal(delivered.length, 1, `expected single delivery of parked M on Retry, got ${delivered.length}`)
  assert.equal(delivered[0][1].source.idempotencyKey, deliveryKey)
})

test('R2 P1-2 (#3770): recoverStrandedRunningWorkAsync re-validates claimToken, active session/claim, and dispatch lease after awaiting hasHeldPartDelivery', async (t) => {
  // Subcase A: claimToken changes while hasHeldPartDelivery is awaiting -> aborts with claim_changed.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r2-p12-claim',
      workRef: 'W303',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Race claimToken' },
    })
    const claim1 = db.claimReady({ workId: work.workId })
    db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim1.claimToken,
      throughSeq: claim1.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    rt.hasHeldPartDelivery = async () => {
      entered.resolve()
      return release.promise
    }

    const pending = rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    await entered.promise

    // While hasHeldPartDelivery awaits, work is requeued and re-claimed with a fresh claimToken.
    db.requeueStrandedRunningWork(work.workId, { reason: 'concurrent_owner', afterClaimedOnly: false })
    const claim2 = db.claimReady({ workId: work.workId })
    const { deliveryKey: key2 } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim2.claimToken,
      throughSeq: claim2.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })
    assert.notEqual(claim2.claimToken, claim1.claimToken)

    release.resolve('absent')
    const res = await pending
    assert.equal(res.requeued, false)
    assert.equal(res.reason, 'claim_changed')
    const latest = db.getWork(work.workId)
    assert.equal(latest.status, 'running', 'stale recovery must NOT requeue newer claim')
    assert.equal(latest.claimToken, claim2.claimToken)
    assert.equal(latest.activeDeliveryKey, key2)
  }

  // Subcase B: destination s2 becomes active & gets live claim while hasHeldPartDelivery awaits ->
  // aborts without requeuing or releasing s2's active claim.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 1_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r2-p12-s2-active',
      workRef: 'W304',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Race s2 active' },
    })
    const claim1 = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim1.claimToken,
      throughSeq: claim1.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    rt.hasHeldPartDelivery = async () => {
      entered.resolve()
      return release.promise
    }

    const pending = rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    await entered.promise

    // Simulate heldBack finishing handoff to s2 while hasHeldPartDelivery was awaiting:
    // s2 becomes running and restores its live claim via the real movePartDeliveryClaim hook.
    host.agentOf('g-b1-2').status = 'running'
    rt.movePartDeliveryClaim({
      source: {
        kind: SOURCE_KIND,
        coordWorkId: work.workId,
        idempotencyKey: deliveryKey,
        coordDeliveryKey: deliveryKey,
        coordClaimToken: claim1.claimToken,
      },
    }, 'g-b1-2', 'g-b1-1')
    assert.equal(rt.hasActiveWorkClaim(work.workId, claim1.claimToken), true)

    release.resolve('absent')
    const res = await pending
    assert.equal(res.requeued, false)
    assert.ok(res.reason === 'claim_changed' || res.reason === 'session_active', `unexpected reason: ${res.reason}`)
    assert.equal(db.getWork(work.workId).status, 'running', 'must NOT requeue while s2 is active')
    assert.equal(rt.hasActiveWorkClaim(work.workId, claim1.claimToken), true, 'must NOT release s2 live claim')
  }

  // Subcase C: dispatch lease is lost while hasHeldPartDelivery awaits -> aborts with stopped,
  // performing zero DB writes and NOT installing held-part recovery ownership.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r2-p12-lease',
      workRef: 'W305',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Race lost lease' },
    })
    const claim1 = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim1.claimToken,
      throughSeq: claim1.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    let activeLease = rt.teamWriteLease()
    const origLease = activeLease
    rt.teamWriteLease = () => activeLease

    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    rt.hasHeldPartDelivery = async () => {
      entered.resolve()
      return release.promise
    }

    let requeueCalls = 0
    const origRequeue = db.requeueStrandedRunningWork.bind(db)
    db.requeueStrandedRunningWork = (...args) => {
      requeueCalls += 1
      return origRequeue(...args)
    }

    const pending = rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    await entered.promise
    // Reset counter after the pre-await sync check; losing lease mid-await must perform zero writes after await!
    requeueCalls = 0
    // Lose write lease mid-await!
    activeLease = { lost: true }
    release.resolve('absent')

    const res = await pending
    assert.equal(res.requeued, false)
    assert.equal(res.reason, 'stopped')
    assert.equal(requeueCalls, 0, 'lost dispatch lease must perform zero DB requeue writes')
    // Restore original lease to verify the durable work row remained untouched.
    activeLease = origLease
    const persisted = rt.coordDb.getWork(work.workId)
    assert.equal(persisted.status, 'running')
    assert.equal(persisted.activeDeliveryKey, deliveryKey)
  }
})

test('R2 P1-3 (#3770): queued work blocked by isSwitchingPart dispatches immediately upon switch finish, switch cancellation, and DM recoverNewPart without waiting for 10s sweep', async (t) => {
  // Subcase A: normal switch completion wakes queued work immediately.
  {
    const host = await startHost({
      services: { tokenMeter: { measure: () => ({ totalTokens: 98_000 }) } },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    const origCreate = host.ctx.sessionController.create
    host.ctx.sessionController.create = async (opts) => {
      createEntered.resolve()
      await releaseCreate.promise
      return origCreate(opts)
    }

    // Start a real mid-turn overflow switch on g-b1-1 and pause inside createSession.
    const b1Agent = host.agentOf('g-b1-1')
    host.emit('g-b1-1', 'turn/start', { turn: 1 })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    host.emit('g-b1-1', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await createEntered.promise
    assert.equal(rt.isSwitchingPart('g-b1-1'), true)

    // Queue a work targeting room:r1:b1 while g-b1-1 is switching -> must stay blocked!
    const w = db.createWork({
      workId: 'w-r2-p13-finish',
      workRef: 'W306',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: w.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Blocked until switch finishes' },
    })
    await rt.kickScheduler({ botId: 'b1' })
    await settle(30)
    assert.equal(db.getWork(w.workId).status, 'queued', 'queued work must stay blocked while isSwitchingPart is true')

    // Release switch completion WITHOUT manually kicking scheduler -> must dispatch immediately (<1s)!
    releaseCreate.resolve()
    await waitFor(() => {
      const nextSid = rt.roomOf('r1').sessions.b1
      return nextSid !== 'g-b1-1'
        && host.agentOf(nextSid).calls.some(([, m]) => m?.source?.coordWorkId === w.workId)
    }, 1500, 'queued work immediately dispatched after part switch finished')
  }

  // Subcase B: pre-commit cancelled/failed (non-exhausted) switch wakes queued work immediately.
  {
    const host = await startHost({
      services: { tokenMeter: { measure: () => ({ totalTokens: 98_000 }) } },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    host.ctx.sessionController.create = async () => {
      createEntered.resolve()
      await releaseCreate.promise
      throw new Error('transient single create failure')
    }

    const b1Agent = host.agentOf('g-b1-1')
    host.emit('g-b1-1', 'turn/start', { turn: 1 })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    host.emit('g-b1-1', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await createEntered.promise
    assert.equal(rt.isSwitchingPart('g-b1-1'), true)

    const w = db.createWork({
      workId: 'w-r2-p13-cancel',
      workRef: 'W307',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: w.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Blocked until cancelled switch settles' },
    })
    await rt.kickScheduler({ botId: 'b1' })
    await settle(30)
    assert.equal(db.getWork(w.workId).status, 'queued')

    releaseCreate.resolve()
    await waitFor(
      () => host.agentOf('g-b1-1').calls.some(([, m]) => m?.source?.coordWorkId === w.workId),
      1500,
      'queued work immediately dispatched after cancelled switch settled',
    )
  }

  // Subcase C: DM recoverNewPart lifting a stalled DM switch immediately dispatches queued work.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'dm-b1': {
        botId: 'b1',
        since: Date.now() - 60_000,
        attempts: 5,
        lastError: 'createSession failed',
        stalled: true,
        stalledAt: Date.now() - 1_000,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const w = db.createWork({
      workId: 'w-r2-p13-dm',
      workRef: 'W308',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      logicalAddress: 'foreground:b1',
      sessionId: 'dm-b1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: w.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Blocked on stalled DM' },
    })
    await rt.kickScheduler({ botId: 'b1' })
    await settle(30)
    assert.equal(db.getWork(w.workId).status, 'queued', 'queued work must stay blocked on stalled DM')

    // Call DM recoverNewPart WITHOUT manually calling kickScheduler or reconcileScheduler!
    const { sessionId: freshDmSid } = await rt.recoverNewPart('b1', 'dm-b1', { manual: true, clean: true })
    assert.ok(typeof freshDmSid === 'string' && freshDmSid !== 'dm-b1')
    await waitFor(
      () => host.agentOf(freshDmSid).calls.some(([, m]) => m?.source?.coordWorkId === w.workId),
      1500,
      'queued DM work immediately dispatched after recoverNewPart lifted stall',
    )
  }
})

test('R2 P2-1 (#3770): stale pendingDirectBySession entry from real rt.deliver does NOT keep isRoomMemberActive stuck true after pre-step switch stalls', async (t) => {
  const fail = { create: new Error('persistent pre-step create outage') }
  const host = await startHost({
    fail,
    services: { tokenMeter: { measure: () => ({ totalTokens: 98_000 }) } },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const b1Agent = host.agentOf('g-b1-1')

  // 1. Deliver a real group room message via rt.deliver -> populates pendingDirectBySession (no workId).
  const exId = await rt.deliver({
    toId: 'b1',
    sessionId: 'g-b1-1',
    roomId: 'r1',
    role: 'room',
    userOriginated: true,
    note: 'the user mentioned you',
    text: '@Chief please inspect this now',
  })
  assert.ok(typeof exId === 'string' && exId.length > 0)
  assert.ok(
    rt.unreadOf('g-b1-1').some(entry => entry.exchangeId === exId && entry.workId === undefined),
    'real rt.deliver must record direct pendingDirectBySession entry lacking workId',
  )
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'member must be active before stall')

  // 2. Claim the delivered message into agent/pre-step (BEFORE user/message ever fires!)
  //    and drive 5 pre-commit rollover failures until preCommitExhausted stalls g-b1-1.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const claimed = [...b1Agent.inbox.nextStep, ...b1Agent.inbox.nextTurn]
    b1Agent.inbox.nextStep.length = 0
    b1Agent.inbox.nextTurn.length = 0
    assert.ok(claimed.length > 0, `attempt ${attempt}: expected message in g-b1-1 inbox`)

    host.emit('g-b1-1', 'turn/start', { turn: attempt })
    const decision = await runPreStepChain(host, {
      agent: b1Agent,
      step: 1,
      messages: claimed,
      signal: AbortSignal.timeout(5_000),
    })
    assert.equal(decision.kind, 'enter', `attempt ${attempt}: expected pre-step takeOverStep to intercept step for rollover`)
    assert.equal(
      decision.messages.some(m => m?.source?.exchangeId === exId),
      false,
      `attempt ${attempt}: intercepted pre-step must not pass original room message to LLM`,
    )
    host.emit('g-b1-1', 'turn/end', { turn: attempt, reason: { kind: 'aborted' } })
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `P2-1 pre-step attempt #${attempt}`)
    await settle(25)
  }

  await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'P2-1 pre-step stall persisted')
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'real rt.deliver pendingDirectBySession must NOT keep isRoomMemberActive stuck true after pre-step stall')

  // 3. Also verify activeInRoom guard directly if a pendingDirectBySession entry lingers on a
  //    same-part stalled session (e.g. stalled via heldBack retries), while a non-stalled member
  //    still treats pendingDirectBySession as active.
  rt.notePendingDelivery('g-b1-1', { exchangeId: 'ex-stalled-direct-linger', role: 'room' })
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'same-part stalled session must ignore lingering direct pendingDirectBySession entry')

  rt.notePendingDelivery('g-b2-1', { exchangeId: 'ex-live-direct-b2', role: 'room' })
  assert.equal(rt.isRoomMemberActive('r1', 'b2'), true, 'non-stalled session must still treat pendingDirectBySession as active')
  assert.equal(rt.isRoomMemberActive('r1', 'b2', { ignoreSessionSwitch: 'g-b2-1' }), true, 'normal non-stalled /new-part ignoreSessionSwitch must NOT ignore concurrent rt.deliver')
})

test('R2 P2-2 (#3770): manual /new-part and recoverNewPart reset attempts/since/lastError so 1 transient error gets a fresh retry budget instead of immediately re-stalling', async (t) => {
  const fail = { create: Object.assign(new Error('old outage'), { code: 'OLD_OUTAGE' }) }
  const host = await startHost({ fail })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const b1Agent = host.agentOf('g-b1-1')

  // Exhaust 5 pre-commit attempts so BOTH state.switching and in-memory switchFailures hold count=5 + old since.
  for (let i = 1; i <= 5; i += 1) {
    host.emit('g-b1-1', 'turn/start', { turn: i })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    host.emit('g-b1-1', 'turn/end', { turn: i, reason: { kind: 'aborted' } })
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `P2-2 exhaust #${i}`)
    await settle(20)
  }
  await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'P2-2 initial stall')
  const oldSince = Date.now() - 20 * 60_000
  rt.state.switching['g-b1-1'].since = oldSince
  await rt.save()

  // Clear inbox so manual /new-part is allowed to attempt, then fail ONCE with a fresh transient error
  // (+ flush error so state.switching['g-b1-1'] remains persisted and inspectable).
  b1Agent.inbox.nextStep.length = 0
  b1Agent.inbox.nextTurn.length = 0
  fail.create = new Error('one-off transient blip')
  fail.flush = new Error('transient flush blip')

  const beforeManual = Date.now()
  const res = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.value.skipped[0]?.reason, 'failed')
  await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, 'manual /new-part single failure settled')

  const swAfter = host.readDiskState().switching?.['g-b1-1']
  assert.ok(swAfter !== undefined, 'switching entry retained due to flush blip for inspection')
  assert.notEqual(swAfter.stalled, true, '1 transient error after manual /new-part must NOT immediately re-stall')
  assert.equal(swAfter.attempts, 1, `expected fresh retry budget (attempts=1), got ${swAfter.attempts}`)
  assert.ok(swAfter.since >= beforeManual - 5, `expected since reset near now, got ${swAfter.since} vs ${beforeManual}`)
  assert.match(swAfter.lastError, /one-off transient blip/)
  assert.equal(swAfter.lastErrorCode, undefined, 'old lastErrorCode must be cleared on fresh manual /new-part')
})

test('R2 P2-3 (#3770): s1->s2 stalled followed by s2->s3 move rebinds bot.blocked to s3 (and missing-session cleanup retains PART_SWITCH_FAILED)', async (t) => {
  // Subcase A: publishMove on s2 -> s3 while s1 remains stalled in state.switching.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 60_000,
        attempts: 5,
        lastError: 'target unavailable',
        stalled: true,
        stalledAt: Date.now() - 1_000,
      },
    }
    seed.bots.b1.blocked = {
      code: 'PART_SWITCH_FAILED',
      roomId: 'r1',
      sessionId: 'g-b1-2',
      at: Date.now() - 1_000,
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    // Move g-b1-2 -> s3 via manual /new-part while g-b1-1 is still stalled in state.switching.
    const res = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.value.switched.length, 1)
    const s3 = res.value.switched[0].sessionId
    assert.ok(typeof s3 === 'string' && s3 !== 'g-b1-2' && s3 !== 'g-b1-1')

    const b1 = rt.botOf('b1')
    assert.equal(b1.blocked?.code, 'PART_SWITCH_FAILED', 'PART_SWITCH_FAILED must be retained while s1 remains in state.switching')
    assert.equal(b1.blocked?.roomId, 'r1')
    assert.equal(b1.blocked?.sessionId, s3, `bot.blocked must rebind to new current session ${s3}`)
    const inboxItem = rt.inboxView().items.find(item => item.id === 'blocked:b1')
    assert.ok(inboxItem !== undefined && inboxItem.sessionId === s3 && inboxItem.text === 'PART_SWITCH_FAILED')
  }

  // Subcase B: missing-session recovery on s2 while s1 remains stalled in state.switching.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 60_000,
        attempts: 5,
        lastError: 'target unavailable',
        stalled: true,
        stalledAt: Date.now() - 1_000,
      },
    }
    seed.bots.b1.blocked = {
      code: 'PART_SWITCH_FAILED',
      roomId: 'r1',
      sessionId: 'g-b1-2',
      at: Date.now() - 1_000,
    }
    const missingErr = Object.assign(new Error('Session not found'), { code: 'session/not-found' })
    const host = await startHost({
      seed,
      fail: { resolve: new Set(['g-b1-2']), resolveError: missingErr },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    const res = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.value.switched.length, 1)
    assert.equal(res.value.switched[0].recovered, true)

    const b1 = rt.botOf('b1')
    assert.equal(b1.blocked?.code, 'PART_SWITCH_FAILED', 'missing-session recovery must retain PART_SWITCH_FAILED while s1 remains in state.switching')
    assert.equal(b1.blocked?.roomId, 'r1')
    assert.equal(b1.blocked?.sessionId, undefined, 'retired missing sessionId should be dropped so next live session binds cleanly')
    const inboxAfterMissing = rt.inboxView().items.find(item => item.id === 'blocked:b1')
    assert.ok(inboxAfterMissing !== undefined, 'PART_SWITCH_FAILED must remain visible in Inbox even when room.sessions[b1] is undefined')
    assert.equal(inboxAfterMissing.roomId, 'r1')
    assert.equal(inboxAfterMissing.sessionId, 'g-b1-1')
    assert.equal(inboxAfterMissing.text, 'PART_SWITCH_FAILED')
  }
})

test('R2 P2-4 (#3770): job.joined item.info failure keys are tracked so re-queued joined userOriginated message does NOT reset preCommitExhausted', async (t) => {
  const fail = { create: new Error('persistent outage for joined test') }
  const host = await startHost({
    fail,
    services: { tokenMeter: { measure: () => ({ totalTokens: 1_000 }) } },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const b1Agent = host.agentOf('g-b1-1')

  const primaryMsg = createUserMessage({
    content: [{ type: 'text', text: '[Group chat: Ops Room] First message in turn' }],
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'room',
      roomId: 'r1',
      exchangeId: 'ex-p24-primary',
      userOriginated: true,
    },
  })
  const joinedMsg = createUserMessage({
    content: [{ type: 'text', text: '[Group chat: Ops Room] Joined second message in turn' }],
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'room',
      roomId: 'r1',
      exchangeId: 'ex-p24-joined',
      userOriginated: true,
    },
  })

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    host.emit('g-b1-1', 'turn/start', { turn: attempt })
    let decision = { kind: 'proceed' }
    if (attempt === 1) {
      // Two user/message events in the same turn populate `entry.info` + `entry.joined = [{ info: joinedMsg.source, ... }]`.
      host.emit('g-b1-1', 'user/message', { content: primaryMsg.content, source: primaryMsg.source })
      host.emit('g-b1-1', 'user/message', { content: joinedMsg.content, source: joinedMsg.source })
    } else {
      const claimed = [...b1Agent.inbox.nextStep, ...b1Agent.inbox.nextTurn]
      b1Agent.inbox.nextStep.length = 0
      b1Agent.inbox.nextTurn.length = 0
      const pauseMsg = claimed.find(m => String(m?.content?.[0]?.text ?? '').includes('paused your turn for a context check'))
      assert.ok(pauseMsg !== undefined, `attempt ${attempt}: expected rollback PAUSE_NOTE in inbox`)
      // Re-queued joined message passes through REAL agent/pre-step alongside rollback PAUSE_NOTE ->
      // MUST be recognized in failedKeys via `item?.info` and MUST NOT reset switchFailures!
      decision = await runPreStepChain(host, {
        agent: b1Agent,
        step: 1,
        messages: [pauseMsg, joinedMsg],
        signal: AbortSignal.timeout(5_000),
      })
      if (decision.kind === 'proceed') {
        host.emit('g-b1-1', 'user/message', { content: pauseMsg.content, source: pauseMsg.source })
      }
    }

    if (decision.kind === 'proceed') {
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
    }
    host.emit('g-b1-1', 'turn/end', { turn: attempt, reason: { kind: 'aborted' } })
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `P2-4 attempt #${attempt}`)
    if (attempt < 5) {
      await waitFor(
        () => [...b1Agent.inbox.nextStep, ...b1Agent.inbox.nextTurn]
          .some(m => String(m?.content?.[0]?.text ?? '').includes('paused your turn for a context check')),
        3000,
        `P2-4 rollback PAUSE_NOTE after attempt #${attempt}`,
      )
    }
  }

  await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'P2-4 preCommitExhausted despite re-queued joined message')
  assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
})

test('R2 P2-5 (#3770): simultaneous stalled background task:* and foreground DM error still runs foreground DM Retry', async (t) => {
  const seed = makeGroupTeam()
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const b1 = host.rt.botOf('b1')
  b1.tasks = [{ id: 't1', sessionId: 'task-b1-1', status: 'running', segments: [] }]
  host.rt.taskOwners.set('task-b1-1', { botId: 'b1', taskId: 't1' })
  host.rt.state.switching['task-b1-1'] = {
    botId: 'b1',
    since: Date.now() - 60_000,
    attempts: 5,
    stalled: true,
    stalledAt: Date.now() - 1_000,
  }
  // Foreground DM is blocked by a non-host provider error (`dmBlockedByOther === true`)
  // at the same time a background task:* switch is stalled with parked input.
  b1.blocked = {
    code: 'PROVIDER_ERROR',
    sessionId: 'dm-b1',
    at: Date.now() - 500,
  }
  await host.rt.save()

  const taskAgent = host.agentOf('task-b1-1')
  taskAgent.inbox.nextTurn.push(createUserMessage({
    content: [{ type: 'text', text: 'Resume background task' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task', exchangeId: 'ex-task-p25' },
  }))

  const dmDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async (opts) => {
    dmDeliveries.push(opts)
    return origDeliver(opts)
  }

  const retryRes = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.equal(host.readDiskState().switching['task-b1-1'], undefined, 'stalled background task switch must be recovered')
  assert.ok(taskAgent.calls.length > 0, 'background task session must be woken')
  assert.equal(dmDeliveries.length, 1, 'foreground DM Retry must STILL run when dmBlockedByOther is true even though background task woke')
  assert.equal(dmDeliveries[0].toId, 'b1')
  assert.equal(dmDeliveries[0].role, 'continue')
  assert.ok(
    host.agentOf('dm-b1').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('PROVIDER_ERROR')),
    'foreground DM session must receive its PROVIDER_ERROR continue prompt',
  )
})

test('R3 P0 (#3770): recoverStrandedRunningWorkAsync queries destination before old part, detects handoffPending info/joined, and inspectDeliveryStatusFromEvents clears stale targetTurn on step-1 re-queue', async (t) => {
  // Subcase A: mid-turn CONTEXT_WINDOW_EXCEEDED failure on old part A (`g-b1-1`) with
  // `handoffPending: true` (`handoffMeta.info` + `handoffMeta.joined`) stalled on A -> B (`g-b1-2`).
  // Old part A returns realistic failure events (NOT empty page()). Reconciler must hold both works
  // (never settle `failed`, never double-requeue), both when B has a status backend and when only A does.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const w1 = db.createWork({
      workId: 'w-r3-p0-primary',
      workRef: 'W401',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: w1.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Primary work interrupted by overflow' },
    })
    const claim1 = db.claimReady({ workId: w1.workId })
    const { deliveryKey: key1 } = db.beginDeliveryAttempt({
      workId: w1.workId,
      claimToken: claim1.claimToken,
      throughSeq: claim1.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    const w2 = db.createWork({
      workId: 'w-r3-p0-joined',
      workRef: 'W402',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: w2.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Joined work interrupted by overflow' },
    })
    const claim2 = db.claimReady({ workId: w2.workId })
    const { deliveryKey: key2 } = db.beginDeliveryAttempt({
      workId: w2.workId,
      claimToken: claim2.claimToken,
      throughSeq: claim2.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    // Seed stalled post-commit A -> B switch with `handoffPending: true` carrying both primary `info`
    // and `joined` entry; A's inbox is EMPTY because both messages were already consumed mid-turn!
    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'target part unavailable',
      stalled: true,
      stalledAt: Date.now() - 1_000,
      handoffPending: true,
      handoffMeta: {
        resume: true,
        overflow: true,
        bare: false,
        info: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'request',
          coordWorkId: w1.workId,
          idempotencyKey: key1,
          coordDeliveryKey: key1,
          coordClaimToken: claim1.claimToken,
        },
        joined: [
          {
            info: {
              kind: SOURCE_KIND,
              form: 'relay',
              role: 'request',
              coordWorkId: w2.workId,
              idempotencyKey: key2,
              coordDeliveryKey: key2,
              coordClaimToken: claim2.claimToken,
            },
            text: 'Joined work interrupted by overflow',
          },
        ],
      },
    }
    await rt.save()

    // Populate realistic mid-turn CONTEXT_WINDOW_EXCEEDED failure events on old part A (`g-b1-1`),
    // while successor B (`g-b1-2`) has no events yet.
    const oldPartEvents = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { source: { kind: SOURCE_KIND, coordWorkId: w1.workId, idempotencyKey: key1, coordClaimToken: claim1.claimToken } } },
      { seq: 3, type: 'user/message', data: { source: { kind: SOURCE_KIND, coordWorkId: w2.workId, idempotencyKey: key2, coordClaimToken: claim2.claimToken } } },
      { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' } } } },
    ]
    const agentA = host.agentOf('g-b1-1')
    agentA.events.push(...oldPartEvents)
    agentA.inbox.nextStep.length = 0
    agentA.inbox.nextTurn.length = 0
    const pageQueries = []
    host.ctx.sessionController.page = async ({ address }) => {
      pageQueries.push(address.sessionId)
      if (address.sessionId === 'g-b1-1') {
        return { records: oldPartEvents.map(event => ({ event })), hasMore: false }
      }
      return { records: [], hasMore: false }
    }

    // Verify hasHeldPartDelivery directly sees BOTH primary `handoffMeta.info` and `handoffMeta.joined`
    // even when A's inbox is completely empty.
    assert.equal(await rt.hasHeldPartDelivery('g-b1-2', db.getWork(w1.workId)), 'found')
    assert.equal(await rt.hasHeldPartDelivery('g-b1-2', db.getWork(w2.workId)), 'found')

    // Case A1: B is live and queried first -> holds both w1 & w2 without settling failed or double-requeuing.
    const rec1 = await rt.recoverStrandedRunningWorkAsync(w1.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(rec1.requeued, false, JSON.stringify(rec1))
    assert.equal(rec1.reason, 'held_in_earlier_part', `w1 must be held in earlier part, got ${JSON.stringify(rec1)}`)
    assert.equal(db.getWork(w1.workId).status, 'running', 'w1 must NOT be settled as failed before Retry')
    assert.equal(db.getWork(w1.workId).activeDeliveryKey, key1)

    const rec2 = await rt.recoverStrandedRunningWorkAsync(w2.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(rec2.requeued, false, JSON.stringify(rec2))
    assert.equal(rec2.reason, 'held_in_earlier_part', `w2 (joined) must be held in earlier part, got ${JSON.stringify(rec2)}`)
    assert.equal(db.getWork(w2.workId).status, 'running', 'w2 (joined) must NOT be settled as failed before Retry')
    assert.equal(db.getWork(w2.workId).activeDeliveryKey, key2)
    assert.equal(host.agentOf('g-b1-2').calls.length, 0)

    // Case A2: even when B lacks a delivery-status backend so old part A (`g-b1-1`) is queried first
    // and returns `{ status: 'failed', consumed: true, error: CONTEXT_WINDOW_EXCEEDED }`,
    // reconciler MUST STILL check held parts and preserve w3 instead of settling `failed`!
    const w3 = db.createWork({
      workId: 'w-r3-p0-old-first',
      workRef: 'W403',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: w3.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Old-part queried first during overflow stall' },
    })
    const claim3 = db.claimReady({ workId: w3.workId })
    const { deliveryKey: key3 } = db.beginDeliveryAttempt({
      workId: w3.workId,
      claimToken: claim3.claimToken,
      throughSeq: claim3.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })
    rt.state.switching['g-b1-1'].handoffMeta.info = {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'request',
      coordWorkId: w3.workId,
      idempotencyKey: key3,
      coordDeliveryKey: key3,
      coordClaimToken: claim3.claimToken,
    }
    agentA.events.length = 0
    agentA.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { source: { kind: SOURCE_KIND, coordWorkId: w3.workId, idempotencyKey: key3, coordClaimToken: claim3.claimToken } } },
      { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' } } } },
    )
    const origPage = host.ctx.sessionController.page
    const origSnapB = host.agentOf('g-b1-2').session.snapshotEvents
    host.ctx.sessionController.page = undefined
    host.agentOf('g-b1-2').session.snapshotEvents = undefined
    try {
      const rec3 = await rt.recoverStrandedRunningWorkAsync(w3.workId, { reason: 'periodic_reconcile', kick: true })
      assert.equal(rec3.requeued, false, JSON.stringify(rec3))
      assert.equal(rec3.reason, 'held_in_earlier_part', `old-part error must NOT bypass held-part check, got ${JSON.stringify(rec3)}`)
      assert.equal(db.getWork(w3.workId).status, 'running')
      assert.equal(db.getWork(w3.workId).activeDeliveryKey, key3)
    } finally {
      host.ctx.sessionController.page = origPage
      host.agentOf('g-b1-2').session.snapshotEvents = origSnapB
    }
  }

  // Subcase B: step-1 `switchBeforeStep` takeover re-queues M back into A.inbox and ends turn 1
  // with `turn/end(1, completed)`. After A leaves memory (cold page() read), `inspectDeliveryStatusFromEvents`
  // must clear stale `targetTurn` and return `queued` (NOT `{ status: 'completed', consumed: false }`),
  // so `recoverStrandedRunningWorkAsync` NEVER settles unexecuted work as empty `done`!
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r3-p0-step1',
      workRef: 'W404',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Step-1 switchBeforeStep re-queued prompt' },
    })
    const claimed = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    const msgSource = {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'request',
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    }
    const step1TakeoverEvents = [
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-step1', source: msgSource }] } },
      { seq: 2, type: 'turn/start', data: { turn: 1 } },
      { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
      // `parkClaimedMessages` / `restore` prepends M back into A.inbox before `takeOverStep` completes turn 1.
      { seq: 4, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-step1', source: msgSource }] } },
      { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]

    const inspected = inspectDeliveryStatusFromEvents(step1TakeoverEvents, { idempotencyKey: deliveryKey }, { liveStatus: 'idle' })
    assert.equal(inspected.status, 'queued', `re-queued step-1 takeover must report queued, got ${JSON.stringify(inspected)}`)
    assert.equal(inspected.consumed, false)

    // Evict g-b1-1 from live agents so recoverStrandedRunningWorkAsync reads cold events via page().
    host.agents.delete('g-b1-1')
    host.ctx.sessionController.page = async ({ address }) => {
      if (address.sessionId === 'g-b1-1') {
        return { records: step1TakeoverEvents.map(event => ({ event })), hasMore: false }
      }
      return { records: [], hasMore: false }
    }

    const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(rec.requeued, false, JSON.stringify(rec))
    assert.equal(rec.reason, 'delivery_queued', `expected delivery_queued for cold re-queued inbox entry, got ${JSON.stringify(rec)}`)
    const persisted = db.getWork(work.workId)
    assert.equal(persisted.status, 'running', 'unexecuted step-1 takeover work must NEVER settle as empty done')
    assert.equal(persisted.activeDeliveryKey, deliveryKey)
  }

  // Subcase C: A had aborted (`consumed: false`, e.g. inbox canceled on move) and M was already
  // forwarded to current destination B (`queued` on B) -> reconciler inspects B first and keeps M
  // without requeuing a duplicate.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r3-p0-forwarded',
      workRef: 'W405',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Already forwarded to B' },
    })
    const claimed = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })
    const msgSource = { kind: SOURCE_KIND, coordWorkId: work.workId, idempotencyKey: deliveryKey, coordClaimToken: claimed.claimToken }
    const oldAbortedEvents = [
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-old', source: msgSource }] } },
      { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ]
    const destQueuedEvents = [
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-new', source: msgSource }] } },
    ]
    host.agents.delete('g-b1-1')
    host.agents.delete('g-b1-2')
    host.ctx.sessionController.page = async ({ address }) => {
      if (address.sessionId === 'g-b1-1') return { records: oldAbortedEvents.map(event => ({ event })), hasMore: false }
      if (address.sessionId === 'g-b1-2') return { records: destQueuedEvents.map(event => ({ event })), hasMore: false }
      return { records: [], hasMore: false }
    }

    const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(rec.requeued, false, JSON.stringify(rec))
    assert.equal(rec.reason, 'delivery_queued', `expected destination B queued status, got ${JSON.stringify(rec)}`)
    assert.equal(db.getWork(work.workId).status, 'running')
    assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
  }
})

test('R3 P1 (#3770): same-part stalled /new-part clears lingering pendingDirectBySession before clearing sw.stalled so moveOn/isGoneOrStale succeeds and isRoomMemberActive stays false', async (t) => {
  const seed = makeGroupTeam()
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'createSession failed',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host

  // Seed a lingering direct pendingDirectBySession entry (workId === undefined) with NO matching
  // item in liveAgent.inbox (e.g. cold-evicted stall or post-stall direct delivery).
  const b1Agent = host.agentOf('g-b1-1')
  b1Agent.inbox.nextStep.length = 0
  b1Agent.inbox.nextTurn.length = 0
  rt.notePendingDelivery('g-b1-1', { exchangeId: 'ex-linger-direct-r3-p1', role: 'room' })
  assert.ok(
    rt.unreadOf('g-b1-1').some(entry => entry.exchangeId === 'ex-linger-direct-r3-p1' && entry.workId === undefined),
    'lingering direct entry must be present in pendingDirectBySession before /new-part',
  )
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'same-part stalled member must not be active before /new-part')

  // Execute real /new-part (`group-new-part`) all the way through runSwitch -> moveOn -> isGoneOrStale().
  const res = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.value.skipped.length, 0, `expected /new-part to succeed without self-abort, got ${JSON.stringify(res.value.skipped)}`)
  assert.equal(res.value.switched.length, 1, JSON.stringify(res.value))
  const freshSid = res.value.switched[0].sessionId
  assert.ok(typeof freshSid === 'string' && freshSid !== 'g-b1-1')
  assert.equal(rt.roomOf('r1').sessions.b1, freshSid)
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  assert.equal(
    rt.unreadOf('g-b1-1').some(entry => entry.exchangeId === 'ex-linger-direct-r3-p1'),
    false,
    'lingering pendingDirectBySession entry must be cleared before runSwitch deletes sw.stalled',
  )
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'isRoomMemberActive must remain false after /new-part finishes')

  // Also verify cold-evicted session stalling clears lingering direct pendingDirectBySession via rt.unreadOf.
  const fail2 = { resolve: new Set(['g-b2-1']), resolveError: new Error('cold b2 locked') }
  const seed2 = makeGroupTeam()
  seed2.switching = {
    'g-b2-1': {
      botId: 'b2',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 4,
      lastError: 'cold b2 locked',
    },
  }
  const host2 = await startHost({ seed: seed2, fail: fail2 })
  t.after(async () => { await host2.stop() })
  host2.agents.delete('g-b2-1')
  host2.rt.notePendingDelivery('g-b2-1', { exchangeId: 'ex-cold-stalled-b2', role: 'room' })
  assert.equal(host2.rt.unreadOf('g-b2-1').some(e => e.exchangeId === 'ex-cold-stalled-b2'), true)
  await host2.rt.heldBack()
  assert.equal(host2.readDiskState().switching['g-b2-1']?.stalled, true)
  assert.equal(
    host2.rt.unreadOf('g-b2-1').some(e => e.exchangeId === 'ex-cold-stalled-b2'),
    false,
    'cold-evicted stall must still forget lingering direct pendingDirectBySession entries',
  )
})

test('R3 P2-1 (#3770): runSwitch constructs state.switching selectively without copying stale archiveOnly/stalled/woken/contentBlocked/handoffPending fields', async (t) => {
  // Subcase A: automatic overflow switch after a prior `archiveOnly: true, stalled: true, attempts: 5, woken: true`
  // entry starts completely clean (fresh retry budget, no inherited archiveOnly/stalled/woken/lastError).
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        freshId: 'orphan-fresh-old',
        archiveOnly: true,
        stalled: true,
        stalledAt: Date.now() - 10_000,
        woken: true,
        attempts: 5,
        since: Date.now() - 20 * 60_000,
        lastError: 'old orphan archive error',
        lastErrorCode: 'EARCHIVE',
      },
    }
    const fail = {
      create: new Error('single new create blip'),
      flush: new Error('flush blip to keep switching persisted'),
      archive: new Set(['orphan-fresh-old']),
      archiveError: new Error('orphan still busy'),
    }
    const host = await startHost({ seed, fail })
    t.after(async () => { await host.stop() })
    const { rt } = host

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    const origCreate = host.ctx.sessionController.create
    host.ctx.sessionController.create = async (opts) => {
      createEntered.resolve()
      await releaseCreate.promise
      return origCreate(opts)
    }

    const b1Agent = host.agentOf('g-b1-1')
    const beforeAuto = Date.now()
    host.emit('g-b1-1', 'turn/start', { turn: 1 })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    host.emit('g-b1-1', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await createEntered.promise

    const midSw = rt.state.switching['g-b1-1']
    assert.ok(midSw !== undefined, 'active switching entry must exist during runSwitch')
    assert.equal(midSw.archiveOnly, undefined, 'must NOT inherit archiveOnly from prev')
    assert.equal(midSw.stalled, undefined, 'must NOT inherit stalled from prev')
    assert.equal(midSw.stalledAt, undefined, 'must NOT inherit stalledAt from prev')
    assert.equal(midSw.woken, undefined, 'must NOT inherit woken from prev')
    assert.equal(midSw.attempts, undefined, 'must NOT inherit attempts=5 from archiveOnly prev')
    assert.equal(midSw.lastError, undefined, 'must NOT inherit lastError from prev')
    assert.equal(midSw.lastErrorCode, undefined, 'must NOT inherit lastErrorCode from prev')
    assert.equal(midSw.freshId, 'orphan-fresh-old', 'orphan freshId archive target should be retained until retired')
    assert.ok(midSw.since >= beforeAuto - 5, `expected fresh since, got ${midSw.since} vs ${beforeAuto}`)

    releaseCreate.resolve()
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, 'auto switch single failure settled')
    // The state.save() carrying `attempts` is queued behind the rollover settle; a fixed
    // sleep only races the write queue (a slow Windows runner snapshots the entry before
    // the attempts write lands). Poll the disk image itself until the failure count is
    // durably recorded — but only wait for its arrival as *a number*, so a regression
    // writing the wrong count (2, 6, …) surfaces at the assertion below with the exact
    // value diffed instead of a generic waitFor timeout hiding it.
    await waitFor(
      () => typeof host.readDiskState().switching['g-b1-1']?.attempts === 'number',
      3000,
      'attempts persisted to disk after first failure',
    )

    const afterSw = host.readDiskState().switching['g-b1-1']
    assert.ok(afterSw !== undefined)
    assert.equal(afterSw.attempts, 1, `first failure after archiveOnly prev must count as attempts=1, got ${afterSw.attempts}`)
    assert.notEqual(afterSw.stalled, true, 'must NOT immediately exhaust retries after archiveOnly prev')
    assert.notEqual(afterSw.archiveOnly, true)
  }

  // Subcase B: manual `recoverNewPart` clears stale `contentBlocked`, `woken`, `handoffPending`, `handoffMeta`.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'dm-b1': {
        botId: 'b1',
        since: Date.now() - 60_000,
        attempts: 5,
        stalled: true,
        stalledAt: Date.now() - 1_000,
        contentBlocked: true,
        woken: true,
        handoffPending: true,
        handoffMeta: { resume: true, info: { exchangeId: 'stale-handoff-ex' } },
        lastError: 'stale error',
        lastErrorCode: 'ESTALE',
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    const origCreate = host.ctx.sessionController.create
    host.ctx.sessionController.create = async (opts) => {
      createEntered.resolve()
      await releaseCreate.promise
      return origCreate(opts)
    }

    const pending = rt.recoverNewPart('b1', 'dm-b1', { manual: true, clean: true })
    await createEntered.promise

    const midSw = rt.state.switching['dm-b1']
    assert.ok(midSw !== undefined)
    assert.equal(midSw.contentBlocked, undefined, 'manual recoverNewPart must clear stale contentBlocked')
    assert.equal(midSw.woken, undefined, 'manual recoverNewPart must clear stale woken')
    assert.equal(midSw.handoffPending, undefined, 'manual recoverNewPart must clear stale handoffPending')
    assert.equal(midSw.handoffMeta, undefined, 'manual recoverNewPart must clear stale handoffMeta')
    assert.equal(midSw.stalled, undefined)
    assert.equal(midSw.stalledAt, undefined)
    assert.equal(midSw.archiveOnly, undefined)
    assert.equal(midSw.lastError, undefined)
    assert.equal(midSw.lastErrorCode, undefined)
    assert.equal(midSw.attempts, 0)

    releaseCreate.resolve()
    const { sessionId: freshDmSid } = await pending
    assert.ok(typeof freshDmSid === 'string' && freshDmSid !== 'dm-b1')
    assert.equal(host.readDiskState().switching['dm-b1'], undefined)
  }
})

test('R3 P2-2 (#3770): late-resolving verifyHeldPartDeliveryRecovery does NOT wipe a newer adoptionRecoveryClaims owner', async (t) => {
  const host = await startHost()
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  const work = db.createWork({
    workId: 'w-r3-p22-owner-race',
    workRef: 'W406',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Verify owner race' },
  })
  const claim1 = db.claimReady({ workId: work.workId })
  db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claim1.claimToken,
    throughSeq: claim1.claimedInboxSeq,
    sessionId: 'g-b1-1',
  })
  const work1 = db.getWork(work.workId)

  // Register owner #1 for claim1.
  assert.equal(rt.noteHeldPartDeliveryRecovery(work1, 'g-b1-2'), true)
  assert.equal(rt.recoverStrandedRunningWork(work.workId).reason, 'in_flight')

  // Pause the first verifyHeldPartDeliveryRecovery call inside hasHeldPartDelivery.
  const entered1 = Promise.withResolvers()
  const release1 = Promise.withResolvers()
  let callCount = 0
  rt.hasHeldPartDelivery = async () => {
    callCount += 1
    if (callCount === 1) {
      entered1.resolve()
      return release1.promise
    }
    return 'absent'
  }

  rt.reconcileScheduler({ reason: 'test_owner1_verify', kick: false })
  await entered1.promise

  // While owner #1's verification is mid-await, work advances to claim2/key2 and registers owner #2.
  db.requeueStrandedRunningWork(work.workId, { reason: 'reclaim_test', afterClaimedOnly: false })
  const claim2 = db.claimReady({ workId: work.workId })
  const { deliveryKey: key2 } = db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claim2.claimToken,
    throughSeq: claim2.claimedInboxSeq,
    sessionId: 'g-b1-2',
  })
  const work2 = db.getWork(work.workId)
  assert.notEqual(work2.claimToken, work1.claimToken)
  assert.equal(rt.noteHeldPartDeliveryRecovery(work2, 'g-b1-3'), true)

  // Resolve stale owner #1's verification late with 'absent' -> MUST NOT clear owner #2!
  release1.resolve('absent')
  await settle(40)

  const checkAfterStale = rt.recoverStrandedRunningWork(work.workId, { reason: 'check_owner2_alive' })
  assert.equal(checkAfterStale.requeued, false)
  assert.equal(checkAfterStale.reason, 'in_flight', `newer owner #2 must survive stale owner #1 verification, got ${JSON.stringify(checkAfterStale)}`)
  assert.equal(db.getWork(work.workId).claimToken, claim2.claimToken)
  assert.equal(db.getWork(work.workId).activeDeliveryKey, key2)

  // Contrast check: a fresh verification belonging to owner #2 resolving 'absent' DOES clear owner #2.
  rt.reconcileScheduler({ reason: 'test_owner2_verify', kick: false })
  await waitFor(() => rt.recoverStrandedRunningWork(work.workId, { reason: 'check_cleared' }).reason !== 'in_flight', 3000, 'owner #2 verification clears recovery')
})

test('R3 P2-3 (#3770): missing-session /new-part preserves PART_SWITCH_FAILED in Inbox and across rt.load()/restart while earlier switch remains pending, and Retry recovers cleanly', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'target unavailable',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  seed.bots.b1.blocked = {
    code: 'PART_SWITCH_FAILED',
    roomId: 'r1',
    sessionId: 'g-b1-2',
    at: Date.now() - 1_000,
  }
  const missingErr = Object.assign(new Error('Session not found'), { code: 'session/not-found' })
  const host1 = await startHost({
    seed,
    fail: { resolve: new Set(['g-b1-2']), resolveError: missingErr },
  })
  // All three generations share host1's root. `node:test` runs `t.after` hooks FIFO, so one
  // hook per generation would synchronously delete the shared root while the newer generation
  // still holds SQLite/lock handles open on it — on Windows that rm fails EPERM no matter
  // how often it retries inside the same blocking call. Register the single hook right
  // after host1 exists so a failed assertion or a rejected restart cannot leak host1,
  // dispose every generation in reverse creation order even when one stop() rejects, and
  // only then remove the root once — preserving the original error(s) instead of masking
  // them behind a later teardown failure.
  const hosts = [host1]
  t.after(async () => {
    const errors = []
    for (let i = hosts.length - 1; i >= 0; i -= 1) {
      try {
        await hosts[i].stop({ keep: true })
      } catch (err) {
        errors.push(err)
      }
    }
    try {
      rmSync(host1.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch (err) {
      errors.push(err)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'teardown of shared-home host generations failed')
  })

  // Park a held group message in g-b1-1 (persisted via inbox.append so it survives full restart)
  // so Retry can prove end-to-end delivery to the newly created session.
  host1.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: 'Held input waiting across missing s2 recovery' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r3-p23-held', userOriginated: true },
  }))

  // 1. Missing-session /new-part clears room.sessions.b1 and strips bot.blocked.sessionId.
  const res = await host1.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.value.switched[0]?.recovered, true)
  assert.equal(host1.rt.roomOf('r1').sessions.b1, undefined)
  assert.equal(host1.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(host1.rt.botOf('b1').blocked?.roomId, 'r1')
  assert.equal(host1.rt.botOf('b1').blocked?.sessionId, undefined)

  // 2. Inbox MUST STILL show the blocked card before reload.
  const itemBeforeReload = host1.rt.inboxView().items.find(item => item.id === 'blocked:b1')
  assert.ok(itemBeforeReload !== undefined, 'PART_SWITCH_FAILED card must stay visible in Inbox after missing-session /new-part')
  assert.equal(itemBeforeReload.group, 'fix')
  assert.equal(itemBeforeReload.roomId, 'r1')
  assert.equal(itemBeforeReload.sessionId, 'g-b1-1')
  assert.equal(itemBeforeReload.text, 'PART_SWITCH_FAILED')

  // 3. Reloading via `rt.load()` AND full host restart MUST preserve `bot.blocked` and Inbox visibility!
  await host1.rt.load()
  assert.equal(host1.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'rt.load() must preserve PART_SWITCH_FAILED while non-archiveOnly switching entry exists')
  assert.equal(host1.rt.botOf('b1').blocked?.roomId, 'r1')
  assert.ok(host1.rt.inboxView().items.some(item => item.id === 'blocked:b1' && item.roomId === 'r1' && item.text === 'PART_SWITCH_FAILED'))

  await host1.stop({ keep: true })

  const host2 = await startHost({ home: host1.home })
  hosts.push(host2)
  assert.equal(host2.rt.roomOf('r1').sessions.b1, undefined)
  assert.equal(host2.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'full restart must preserve PART_SWITCH_FAILED')
  assert.equal(host2.rt.botOf('b1').blocked?.roomId, 'r1')
  const itemAfterRestart = host2.rt.inboxView().items.find(item => item.id === 'blocked:b1')
  assert.ok(itemAfterRestart !== undefined, 'Inbox card must remain visible after full restart')
  assert.equal(itemAfterRestart.roomId, 'r1')
  assert.equal(itemAfterRestart.sessionId, 'g-b1-1')

  // 4. Clicking Retry from the Inbox card creates a fresh live group session, hands off held input,
  //    archives g-b1-1, and clears both state.switching['g-b1-1'] and bot.blocked!
  const retryRes = await host2.call('resume', {
    botId: 'b1',
    roomId: itemAfterRestart.roomId,
    sessionId: itemAfterRestart.sessionId,
  })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  const newLiveSid = host2.rt.roomOf('r1').sessions.b1
  assert.ok(typeof newLiveSid === 'string' && newLiveSid !== 'g-b1-1' && newLiveSid !== 'g-b1-2', `expected fresh live session created on Retry, got ${newLiveSid}`)
  assert.equal(host2.readDiskState().switching['g-b1-1'], undefined, 'stalled switching entry cleared after Retry')
  assert.equal(host2.rt.botOf('b1').blocked, undefined, 'bot.blocked cleared after Retry')
  assert.equal(host2.rt.inboxView().items.some(item => item.id === 'blocked:b1'), false, 'Inbox card cleared after Retry')
  assert.ok(
    host2.agentOf(newLiveSid).calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Held input waiting across missing s2 recovery')),
    'held group message from g-b1-1 must be delivered to newly created session on Retry',
  )

  // 5. Contrast check: when no non-archiveOnly switching entry exists and room.sessions.b1 is undefined,
  //    Inbox hides it and a reload from disk (`startHost`) prunes stale PART_SWITCH_FAILED.
  delete host2.rt.roomOf('r1').sessions.b1
  host2.rt.state.switching['g-b1-archive'] = { botId: 'b1', roomId: 'r1', archiveOnly: true, since: Date.now() }
  host2.rt.botOf('b1').blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', at: Date.now() }
  await host2.rt.save()
  assert.equal(host2.rt.inboxView().items.some(item => item.id === 'blocked:b1'), false, 'archiveOnly switching must NOT keep Inbox blocked card visible')
  await host2.stop({ keep: true })
  const host3 = await startHost({ home: host2.home })
  hosts.push(host3)
  assert.equal(host3.rt.botOf('b1').blocked, undefined, 'reload from disk must prune PART_SWITCH_FAILED when only archiveOnly switching remains')
})

test('R4 P1-1 (#3770): samePart orphan freshId exhaustion marks orphanOnly (not archiveOnly) and Retry NEVER archives the active session', async (t) => {
  // Subcase A: active g-b1-1 has unarchived orphan freshId g-b1-orphan that exhausts 5 retries ->
  // marks orphanOnly=true (never archiveOnly=true), never sets PART_SWITCH_FAILED, and Retry for a
  // co-existing stalled g-b1-0 -> g-b1-1 retires the orphan without EVER archiving active g-b1-1.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        freshId: 'g-b1-orphan',
        woken: true,
        since: Date.now() - 10_000,
      },
    }
    const fail = {
      archive: new Set(['g-b1-orphan']),
      archiveError: new Error('orphan busy'),
    }
    const host = await startHost({ seed, fail })
    t.after(async () => { await host.stop() })
    const { rt } = host

    for (let i = 0; i < 6; i += 1) {
      await rt.heldBack()
    }

    const swAfterExhaust = host.readDiskState().switching['g-b1-1']
    assert.ok(swAfterExhaust !== undefined, 'active session keeps orphanOnly cleanup record until orphan retires')
    assert.equal(swAfterExhaust.orphanOnly, true, 'samePart orphan exhaustion must set orphanOnly=true')
    assert.equal(swAfterExhaust.archiveOnly, undefined, 'samePart orphan exhaustion must NEVER set archiveOnly=true')
    assert.equal(swAfterExhaust.stalled, true)
    assert.equal(swAfterExhaust.freshId, 'g-b1-orphan')
    assert.equal(rt.botOf('b1').blocked, undefined, 'orphanOnly entry must not surface PART_SWITCH_FAILED')
    assert.equal(rt.hasPendingPartSwitch('b1', 'r1'), false, 'orphanOnly must not count as pending part switch')
    assert.equal(rt.isSamePartStalledSwitch('g-b1-1'), false, 'orphanOnly must not block same-part dispatch')
    assert.equal(rt.hasHeldPartSwitchingSource('g-b1-1'), false)
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), false, 'active session g-b1-1 must not be archived')

    // Subcase A1: add stalled older part g-b1-0 -> g-b1-1 while orphan archive STILL fails ->
    // Retry must recover g-b1-0 -> g-b1-1, keep state.switching['g-b1-1'] until orphan retires,
    // and NEVER call archiveSession('g-b1-1').
    rt.roomOf('r1').segments = { b1: [{ sessionId: 'g-b1-0', endedAt: Date.now() - 5_000 }] }
    rt.state.switching['g-b1-0'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now() - 1_000,
      lastError: 'target busy',
    }
    rt.botOf('b1').blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', sessionId: 'g-b1-1', at: Date.now() - 1_000 }
    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Held input from g-b1-0 during still-failing orphan' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r4-p11-a1', userOriginated: true },
    }))
    await rt.save()

    const retry1 = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retry1.ok, true, JSON.stringify(retry1))
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), false, 'Retry must NEVER archive active session g-b1-1')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), true, 'stalled older part g-b1-0 must be archived')
    assert.equal(host.readDiskState().switching['g-b1-0'], undefined)
    assert.equal(host.readDiskState().switching['g-b1-1']?.orphanOnly, true, 'orphanOnly record must stay until orphan retires')
    assert.equal(host.readDiskState().switching['g-b1-1']?.freshId, 'g-b1-orphan')
    assert.equal(rt.botOf('b1').blocked, undefined, 'bot.blocked must clear once real stalled switch g-b1-0 recovers')
    assert.ok(
      host.agentOf('g-b1-1').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Held input from g-b1-0 during still-failing orphan')),
      'g-b1-0 held message must be delivered to active g-b1-1',
    )

    // Subcase A2: orphan archive now succeeds on next Retry -> retires g-b1-orphan and clears
    // state.switching['g-b1-1'], still NEVER archiving active g-b1-1.
    fail.archive.clear()
    rt.roomOf('r1').segments.b1.push({ sessionId: 'g-b1-prev', endedAt: Date.now() - 2_000 })
    rt.state.switching['g-b1-prev'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now() - 1_000,
      lastError: 'target busy',
    }
    rt.botOf('b1').blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', sessionId: 'g-b1-1', at: Date.now() - 500 }
    host.agentOf('g-b1-prev').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Held input from g-b1-prev once orphan recovers' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r4-p11-a2', userOriginated: true },
    }))
    await rt.save()

    const retry2 = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retry2.ok, true, JSON.stringify(retry2))
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), false, 'active session g-b1-1 must NEVER be archived')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-orphan'), true, 'orphan freshId g-b1-orphan must be archived on Retry')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-prev'), true, 'stalled older part g-b1-prev must be archived')
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined, 'orphanOnly record cleared once orphan retires')
    assert.equal(host.readDiskState().switching['g-b1-prev'], undefined)
    assert.ok(
      host.agentOf('g-b1-1').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Held input from g-b1-prev once orphan recovers')),
      'g-b1-prev held message must be delivered to active g-b1-1',
    )
  }

  // Subcase B: defensive guard for a legacy persisted `archiveOnly: true` on active `g-b1-1`
  // with `freshId: 'g-b1-legacy-orphan'` -> Retry retires only the orphan, NEVER archiving `g-b1-1`.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-0', endedAt: Date.now() - 5_000 }] }
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        freshId: 'g-b1-legacy-orphan',
        woken: true,
        archiveOnly: true,
        stalled: true,
        attempts: 5,
        since: Date.now() - 60_000,
      },
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        stalled: true,
        attempts: 5,
        since: Date.now() - 60_000,
      },
    }
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', sessionId: 'g-b1-1', at: Date.now() - 1_000 }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Held input under legacy archiveOnly active entry' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r4-p11-b', userOriginated: true },
    }))

    const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), false, 'defensive guard must NEVER archive active g-b1-1 even for legacy archiveOnly')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-legacy-orphan'), true, 'legacy orphan freshId must be retired')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), true)
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
    assert.equal(host.readDiskState().switching['g-b1-0'], undefined)
  }
})

test('R4 P1-2 (#3770): readOnly and lost-lock guards block resumeBot, ensureGroupMemberSession, and retryRoomMember from creating orphans or firing LLM turns', async (t) => {
  // Subcase A: true read-only host (state.lock held by live external pid).
  {
    const seed = makeGroupTeam()
    delete seed.rooms.r1.sessions.b1
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 5_000 }] }
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        stalled: true,
        attempts: 5,
        since: Date.now() - 60_000,
      },
    }
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', at: Date.now() - 1_000 }
    const seedHost = await startHost({ seed })
    const home = seedHost.home
    await seedHost.stop({ keep: true })
    writeFileSync(join(home, 'state.lock'), JSON.stringify({
      pid: process.ppid,
      host: hostname(),
      token: 'test-lock-1',
    }))
    const readonlyHost = await startHost({ home })
    t.after(async () => { await readonlyHost.stop() })

    assert.match(String(readonlyHost.rt.readOnly() ?? ''), /another dsh/, 'host sharing lock with live external pid must be read-only')
    const delivered = []
    const origDeliver = readonlyHost.rt.deliver
    readonlyHost.rt.deliver = async (opts) => {
      delivered.push(opts)
      return origDeliver(opts)
    }

    const ensured = await readonlyHost.rt.ensureGroupMemberSession(readonlyHost.rt.roomOf('r1'), readonlyHost.rt.botOf('b1'))
    assert.equal(ensured, undefined, 'read-only ensureGroupMemberSession must return undefined')
    assert.equal(readonlyHost.created.length, 0, 'read-only ensureGroupMemberSession must not create any session')
    assert.equal(readonlyHost.rt.roomOf('r1').sessions.b1, undefined)

    await readonlyHost.rt.resumeBot(readonlyHost.rt.botOf('b1'), { roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(readonlyHost.created.length, 0, 'read-only resumeBot must not create any session')
    assert.equal(delivered.length, 0, 'read-only resumeBot must not fire any LLM turn')

    // Even if retryRoomMember is invoked directly for an existing session on a read-only host,
    // it must NOT deliver a turn.
    await readonlyHost.rt.retryRoomMember(readonlyHost.rt.roomOf('r1'), readonlyHost.rt.botOf('b2'), 'g-b2-1')
    assert.equal(delivered.length, 0, 'read-only retryRoomMember must not deliver any LLM turn')
  }

  // Subcase B: writable host loses lock during createSession -> archives uncommitted session,
  // rolls back in-memory state, and does NOT fire retryRoomMember / LLM turn.
  {
    const seed = makeGroupTeam()
    delete seed.rooms.r1.sessions.b1
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 5_000 }] }
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        stalled: true,
        attempts: 5,
        since: Date.now() - 60_000,
      },
    }
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', at: Date.now() - 1_000 }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    const delivered = []
    const origDeliver = rt.deliver
    rt.deliver = async (opts) => {
      delivered.push(opts)
      return origDeliver(opts)
    }

    const origCreate = host.ctx.sessionController.create
    host.ctx.sessionController.create = async (opts) => {
      const res = await origCreate(opts)
      // Another live host process takes over state.lock while createSession is in flight.
      writeFileSync(join(host.home, 'state.lock'), JSON.stringify({
        pid: process.ppid,
        host: hostname(),
        token: 'test-lock-2',
      }))
      return res
    }

    await rt.resumeBot(rt.botOf('b1'), { roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(host.created.length, 1, 'createSession ran once before lock loss was observed')
    const orphanSid = host.created[0]
    assert.equal(host.archived.some(([sid]) => sid === orphanSid), true, 'uncommitted orphan session must be archived cleanly on lock loss')
    assert.equal(rt.roomOf('r1').sessions.b1, undefined, 'room.sessions.b1 must remain undefined after lock loss')
    assert.equal(rt.groupOwners.has(orphanSid), false, 'rt.groupOwners must not retain uncommitted session')
    assert.equal(rt.botOf('b1').blocked?.sessionId, undefined, 'bot.blocked.sessionId must not bind to uncommitted session')
    assert.equal(delivered.length, 0, 'lost-lock resumeBot must not fire any LLM turn')
  }

  // Subcase C: required rt.save() rejects with ELOCKLOST after in-memory assignment ->
  // rolls back room.sessions, rt.groupOwners, and member.blocked and archives uncommitted session.
  {
    const seed = makeGroupTeam()
    delete seed.rooms.r1.sessions.b1
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', at: Date.now() - 1_000 }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    let sawRequired = false
    const origSave = rt.save
    rt.save = async (opts = {}) => {
      if (opts.required === true) {
        sawRequired = true
        throw Object.assign(new Error('ds-bot lost the state lock to another dsh'), { code: 'ELOCKLOST' })
      }
      return origSave(opts)
    }

    const ensured = await rt.ensureGroupMemberSession(rt.roomOf('r1'), rt.botOf('b1'))
    assert.equal(sawRequired, true, 'groupSessionFor must persist via rt.save({ required: true })')
    assert.equal(ensured, undefined, 'ELOCKLOST during required save must return undefined')
    assert.equal(host.created.length, 1)
    const rolledBackSid = host.created[0]
    assert.equal(host.archived.some(([sid]) => sid === rolledBackSid), true, 'uncommitted session must be archived on required-save failure')
    assert.equal(rt.roomOf('r1').sessions.b1, undefined, 'room.sessions.b1 must be rolled back')
    assert.equal(rt.groupOwners.has(rolledBackSid), false, 'rt.groupOwners must be rolled back')
    assert.equal(rt.botOf('b1').blocked?.sessionId, undefined, 'member.blocked must be rolled back')
  }
})

test('R4 P1-3 (#3770): groupSessionFor serializes concurrent callers per (roomId, botId) until model, permission, and required save all finish', async (t) => {
  const seed = makeGroupTeam()
  delete seed.rooms.r1.sessions.b1
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host

  const selectEntered = Promise.withResolvers()
  const releaseSelect = Promise.withResolvers()
  const permEntered = Promise.withResolvers()
  const releasePerm = Promise.withResolvers()
  const saveEntered = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()

  let selectDone = false
  let permDone = false
  let saveDone = false

  rt.desiredModel = async () => 'deepseek/deepseek-chat'
  rt.desiredEffort = async () => undefined
  const origSelect = rt.selectSessionModel
  rt.selectSessionModel = async (...args) => {
    selectEntered.resolve()
    await releaseSelect.promise
    const res = await origSelect(...args)
    selectDone = true
    return res
  }
  const origPerm = rt.applyPermission
  rt.applyPermission = async (...args) => {
    permEntered.resolve()
    await releasePerm.promise
    const res = await origPerm(...args)
    permDone = true
    return res
  }
  const origSave = rt.save
  rt.save = async (opts = {}) => {
    if (opts.required === true) {
      saveEntered.resolve()
      await releaseSave.promise
      const res = await origSave(opts)
      saveDone = true
      return res
    }
    return origSave(opts)
  }

  const room = rt.roomOf('r1')
  const bot = rt.botOf('b1')
  const settled = []
  const p1 = rt.ensureGroupMemberSession(room, bot).then((val) => {
    settled.push({ caller: 1, val, selectDone, permDone, saveDone })
    return val
  })
  const p2 = rt.ensureGroupMemberSession(room, bot).then((val) => {
    settled.push({ caller: 2, val, selectDone, permDone, saveDone })
    return val
  })

  await selectEntered.promise
  await settle(20)
  assert.equal(host.created.length, 1, 'concurrent callers must share a single createSession call')
  assert.equal(room.sessions.b1, undefined, 'room.sessions.b1 must not be exposed before model/permission finish')
  assert.equal(settled.length, 0, 'neither caller may resolve before selectSessionModel finishes')

  releaseSelect.resolve()
  await permEntered.promise
  await settle(20)
  assert.equal(selectDone, true)
  assert.equal(permDone, false)
  assert.equal(room.sessions.b1, undefined, 'room.sessions.b1 must not be exposed before applyPermission finishes')
  assert.equal(settled.length, 0, 'neither caller may resolve before applyPermission finishes')

  releasePerm.resolve()
  await saveEntered.promise
  await settle(20)
  assert.equal(permDone, true)
  assert.equal(saveDone, false)
  assert.equal(settled.length, 0, 'neither caller may resolve before required save finishes')

  releaseSave.resolve()
  const [res1, res2] = await Promise.all([p1, p2])
  assert.ok(typeof res1?.id === 'string' && res1.id === host.created[0])
  assert.equal(res2?.id, res1.id, 'both concurrent callers must receive the exact same initialized session')
  assert.equal(host.created.length, 1, 'exactly one session created')
  assert.equal(host.archived.length, 0, 'no duplicate session created/archived')
  assert.equal(settled.length, 2)
  for (const entry of settled) {
    assert.equal(entry.selectDone, true, `caller ${entry.caller} resolved before selectSessionModel finished`)
    assert.equal(entry.permDone, true, `caller ${entry.caller} resolved before applyPermission finished`)
    assert.equal(entry.saveDone, true, `caller ${entry.caller} resolved before required save finished`)
  }
  assert.equal(host.readDiskState().rooms.r1.sessions.b1, res1.id)
})

test('R4 P2-4 (#3770): resumeBot never falls back to stale room.sessions and re-checks live room/member/session after awaits', async (t) => {
  // Subcase A: concurrent room deletion during ensureGroupMemberSession -> even if stale room object
  // still holds a session reference, resumeBot must NOT fall back, mutate blocked, or call retryRoomMember.
  {
    const seed = makeGroupTeam()
    delete seed.rooms.r1.sessions.b1
    seed.switching = {
      'g-b1-1': { botId: 'b1', roomId: 'r1', stalled: true, attempts: 5, since: Date.now() - 60_000 },
    }
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', at: Date.now() - 1_000 }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    const staleRoom = rt.roomOf('r1')
    let retryPartCalled = false
    let retryMemberCalled = false
    rt.retryStalledPartSwitches = async () => {
      retryPartCalled = true
      return { attempted: false, recovered: true, backgroundOnly: false, wokeSession: false }
    }
    rt.retryRoomMember = async () => {
      retryMemberCalled = true
    }
    rt.ensureGroupMemberSession = async () => {
      // Room is deleted concurrently while stale object happens to hold a stale session id.
      staleRoom.sessions.b1 = 'stale-ghost-session'
      delete rt.state.rooms.r1
      return undefined
    }

    await rt.resumeBot(rt.botOf('b1'), { roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retryPartCalled, false, 'must not call retryStalledPartSwitches when ensureGroupMemberSession returns undefined')
    assert.equal(retryMemberCalled, false, 'must not call retryRoomMember on deleted room')
    assert.equal(rt.botOf('b1').blocked?.sessionId, undefined, 'must not bind bot.blocked.sessionId to stale room session')
  }

  // Subcase B: concurrent room deletion during retryStalledPartSwitches -> must NOT clear blocked,
  // call reconcileWedgedRoomWorks, or call retryRoomMember.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': { botId: 'b1', roomId: 'r1', stalled: true, attempts: 5, since: Date.now() - 60_000 },
    }
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', sessionId: 'g-b1-1', at: Date.now() - 1_000 }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    let reconcileCalled = false
    let retryMemberCalled = false
    rt.reconcileWedgedRoomWorks = async () => { reconcileCalled = true }
    rt.retryRoomMember = async () => { retryMemberCalled = true }
    rt.retryStalledPartSwitches = async () => {
      delete rt.state.rooms.r1
      return { attempted: true, recovered: true, backgroundOnly: false, wokeSession: false }
    }

    await rt.resumeBot(rt.botOf('b1'), { roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(reconcileCalled, false, 'must not reconcile wedged works after room was deleted mid-recovery')
    assert.equal(retryMemberCalled, false, 'must not call retryRoomMember after room was deleted mid-recovery')
    assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'must not mutate blocked on deleted room')
  }

  // Subcase C: member session replaced concurrently during retryStalledPartSwitches -> must NOT call retryRoomMember.
  {
    const seed = makeGroupTeam()
    seed.bots.b1.blocked = { code: 'PART_SWITCH_FAILED', roomId: 'r1', sessionId: 'g-b1-1', at: Date.now() - 1_000 }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    let retryMemberCalled = false
    rt.retryRoomMember = async () => { retryMemberCalled = true }
    rt.retryStalledPartSwitches = async () => {
      rt.roomOf('r1').sessions.b1 = 'g-b1-replaced'
      return { attempted: true, recovered: true, backgroundOnly: false, wokeSession: false }
    }

    await rt.resumeBot(rt.botOf('b1'), { roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retryMemberCalled, false, 'must not call retryRoomMember when live room session changed mid-recovery')
    assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'must not clear blocked when live session changed mid-recovery')
  }
})

test('R4 P2-5 (#3770): hasHeldPartDelivery recognizes REPLY_KIND with coordDirectContinuation=true in handoffPending and inbox, while rejecting plain REPLY_KIND', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const db = rt.coordDb

  const work = db.createWork({
    workId: 'w-r4-p25-reply-cont',
    workRef: 'W501',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'queued',
  }).work
  db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Card reply direct continuation work' },
  })
  const claimed = db.claimReady({ workId: work.workId })
  const { deliveryKey } = db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claimed.claimToken,
    throughSeq: claimed.claimedInboxSeq,
    sessionId: 'g-b1-1',
  })
  const runningWork = db.getWork(work.workId)

  // 1. Stalled handoffPending with REPLY_KIND + coordDirectContinuation: true in handoffMeta.info.
  rt.state.switching['g-b1-1'] = {
    botId: 'b1',
    roomId: 'r1',
    handoffPending: true,
    stalled: true,
    attempts: 5,
    since: Date.now() - 60_000,
    handoffMeta: {
      resume: true,
      info: {
        kind: REPLY_KIND,
        coordDirectContinuation: true,
        coordWorkId: work.workId,
        idempotencyKey: deliveryKey,
        coordDeliveryKey: deliveryKey,
        coordClaimToken: claimed.claimToken,
      },
    },
  }
  await rt.save()
  assert.equal(
    await rt.hasHeldPartDelivery('g-b1-2', runningWork),
    'found',
    'hasHeldPartDelivery must detect REPLY_KIND + coordDirectContinuation=true in handoffPending.info',
  )

  // Full recoverStrandedRunningWorkAsync must treat it as held_in_earlier_part instead of requeuing/dropping.
  host.agents.delete('g-b1-1')
  host.agents.delete('g-b1-2')
  const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
  assert.equal(rec.requeued, false, JSON.stringify(rec))
  assert.equal(rec.reason, 'held_in_earlier_part', `expected held_in_earlier_part for direct continuation, got ${JSON.stringify(rec)}`)
  assert.equal(db.getWork(work.workId).status, 'running')

  // 2. Also detect REPLY_KIND + coordDirectContinuation: true parked in an earlier part's inbox.
  rt.state.switching['g-b1-1'] = {
    botId: 'b1',
    roomId: 'r1',
    since: Date.now() - 5_000,
  }
  host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: 'User card answer continuation' }],
    source: {
      kind: REPLY_KIND,
      coordDirectContinuation: true,
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    },
  }))
  assert.equal(
    await rt.hasHeldPartDelivery('g-b1-2', runningWork),
    'found',
    'hasHeldPartDelivery must detect REPLY_KIND + coordDirectContinuation=true in source inbox',
  )

  // 3. Contrast check: plain REPLY_KIND without coordDirectContinuation=true must be rejected.
  host.agentOf('g-b1-1').inbox.nextTurn.length = 0
  rt.state.switching['g-b1-1'] = {
    botId: 'b1',
    roomId: 'r1',
    handoffPending: true,
    since: Date.now() - 5_000,
    handoffMeta: {
      resume: true,
      info: {
        kind: REPLY_KIND,
        coordWorkId: work.workId,
        idempotencyKey: deliveryKey,
        coordDeliveryKey: deliveryKey,
        coordClaimToken: claimed.claimToken,
      },
    },
  }
  assert.equal(
    await rt.hasHeldPartDelivery('g-b1-2', runningWork),
    'absent',
    'plain REPLY_KIND without coordDirectContinuation=true must not match',
  )
})

test('R4 P2-6 (#3770): recoverStrandedRunningWorkAsync re-checks latestDestSid even when latestDestSid === querySid, and ensureHandoffDelivered passes oldSessionId to followupPartInput', async (t) => {
  // Subcase A: B initially returns not_found -> while querying failed A, handoff completes and B
  // finishes completed -> reconciler MUST re-check B and settle done (never overwriting with A's failed).
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r4-p26-recheck-b',
      workRef: 'W502',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Finish on B after A failed' },
    })
    const claimed = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })
    const msgSource = {
      kind: SOURCE_KIND,
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    }
    const oldFailedEvents = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Work' }], source: msgSource } },
      { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow on A' } } } },
    ]
    const destCompletedEvents = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Handoff work' }], source: { ...msgSource, handoff: true } } },
      { seq: 3, type: 'assistant/message', data: { content: [{ type: 'text', text: 'All done on B' }] } },
      { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]

    host.agents.delete('g-b1-1')
    host.agents.delete('g-b1-2')
    let bQueryCount = 0
    let bCompletedMidAwait = false
    host.ctx.sessionController.page = async ({ address }) => {
      if (address.sessionId === 'g-b1-2') {
        bQueryCount += 1
        return {
          records: (bCompletedMidAwait ? destCompletedEvents : []).map(event => ({ event })),
          hasMore: false,
        }
      }
      if (address.sessionId === 'g-b1-1') {
        // Simulate heldBack() completing handoff + turn on B while querying A.
        bCompletedMidAwait = true
        return { records: oldFailedEvents.map(event => ({ event })), hasMore: false }
      }
      return { records: [], hasMore: false }
    }

    const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(bQueryCount, 2, `must re-query latestDestSid B even when latestDestSid === querySid, got ${bQueryCount}`)
    assert.equal(rec.requeued, false, JSON.stringify(rec))
    const settled = db.getWork(work.workId)
    assert.equal(settled.status, 'done', `work completed on B must settle done instead of being overwritten failed by A, got ${settled.status}`)
  }

  // Subcase A2: B initially not_found -> while querying failed A, B receives and aborts unconsumed
  // (destClass.dead) -> reconciler MUST requeue instead of settling failed from A.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r4-p26-recheck-dead-b',
      workRef: 'W504',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Aborted unconsumed on B after A failed' },
    })
    const claimed = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })
    const msgSource = {
      kind: SOURCE_KIND,
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordDeliveryKey: deliveryKey,
      coordClaimToken: claimed.claimToken,
    }
    const oldFailedEvents = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Work' }], source: msgSource } },
      { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow on A' } } } },
    ]
    const destAbortedUnconsumedEvents = [
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-b', source: msgSource }] } },
      { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ]

    host.agents.delete('g-b1-1')
    host.agents.delete('g-b1-2')
    let bAbortedMidAwait = false
    host.ctx.sessionController.page = async ({ address }) => {
      if (address.sessionId === 'g-b1-2') {
        return {
          records: (bAbortedMidAwait ? destAbortedUnconsumedEvents : []).map(event => ({ event })),
          hasMore: false,
        }
      }
      if (address.sessionId === 'g-b1-1') {
        bAbortedMidAwait = true
        return { records: oldFailedEvents.map(event => ({ event })), hasMore: false }
      }
      return { records: [], hasMore: false }
    }

    const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(rec.requeued, true, `unconsumed abort on B must requeue work instead of failing from A, got ${JSON.stringify(rec)}`)
    assert.equal(db.getWork(work.workId).status, 'queued')
  }

  // Subcase B: ensureHandoffDelivered passes 3rd arg oldSessionId to followupPartInput so
  // movePartDeliveryClaim restores & moves the active delivery claim to the fresh part after restart.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const work = db.createWork({
      workId: 'w-r4-p26-claim-move',
      workRef: 'W503',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    }).work
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Move claim during ensureHandoffDelivered' },
    })
    const claimed = db.claimReady({ workId: work.workId })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId: 'g-b1-1',
    })

    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      handoffPending: true,
      since: Date.now() - 1_000,
      handoffMeta: {
        resume: true,
        overflow: true,
        bare: true,
        info: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'work',
          coordWorkId: work.workId,
          idempotencyKey: deliveryKey,
          coordDeliveryKey: deliveryKey,
          coordClaimToken: claimed.claimToken,
        },
      },
    }
    await rt.save()

    const moveCalls = []
    const origMoveClaim = rt.movePartDeliveryClaim
    rt.movePartDeliveryClaim = (message, target, heldSessionId) => {
      moveCalls.push({ target, heldSessionId, workId: message?.source?.coordWorkId })
      return origMoveClaim(message, target, heldSessionId)
    }

    await rt.heldBack()
    assert.ok(
      moveCalls.some(c => c.target === 'g-b1-2' && c.heldSessionId === 'g-b1-1' && c.workId === work.workId),
      `ensureHandoffDelivered must pass oldSessionId='g-b1-1' to followupPartInput/movePartDeliveryClaim, got ${JSON.stringify(moveCalls)}`,
    )
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
    // Verify the live active claim was actually restored and attached to g-b1-2.
    assert.equal(
      rt.recoverStrandedRunningWork(work.workId, { reason: 'verify_moved_claim' }).reason,
      'session_active',
      'restored claim on g-b1-2 must protect the handed-off work from premature stranded recovery',
    )
  }
})

test('R4 P2-7 (#3770): after missing-session /new-part during non-stalled state.switching[s1], groupSessionFor creating s3 automatically resumes heldBack delivery without restart', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 1_000,
      attempts: 1,
      lastError: 'transient target blip',
    },
  }
  const missingErr = Object.assign(new Error('Session not found'), { code: 'session/not-found' })
  const host = await startHost({
    seed,
    fail: { resolve: new Set(['g-b1-2']), resolveError: missingErr },
  })
  t.after(async () => { await host.stop() })
  const { rt } = host

  host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: 'Held input across non-stalled missing s2' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r4-p27', userOriginated: true },
  }))

  // 1. Missing-session /new-part retires missing g-b1-2 and clears room.sessions.b1.
  const newPartRes = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(newPartRes.ok, true, JSON.stringify(newPartRes))
  assert.equal(rt.roomOf('r1').sessions.b1, undefined)
  assert.equal(rt.state.switching['g-b1-1']?.stalled, undefined, 'g-b1-1 must remain non-stalled')

  // 2. Simulate heldBack() firing while room.sessions.b1 is undefined: handOnHeld skips g-b1-1
  //    with retryNeeded=false, leaving heldRetryTimer stopped.
  await rt.heldBack()
  assert.ok(rt.state.switching['g-b1-1'] !== undefined, 'g-b1-1 must still wait for a live replacement session')

  // 3. groupSessionFor creates s3 -> must automatically kick heldBack() and deliver g-b1-1's held
  //    input onto s3 without any manual heldBack() call or host restart!
  const ensured = await rt.ensureGroupMemberSession(rt.roomOf('r1'), rt.botOf('b1'))
  assert.ok(typeof ensured?.id === 'string' && ensured.id !== 'g-b1-1' && ensured.id !== 'g-b1-2')
  const s3 = ensured.id

  await waitFor(
    () => host.readDiskState().switching['g-b1-1'] === undefined
      && host.agentOf(s3).calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Held input across non-stalled missing s2')),
    3000,
    'automatic heldBack delivery from g-b1-1 to newly created s3',
  )
  assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), true, 'g-b1-1 must be archived after automatic delivery to s3')
})

test('Devin P1-1 (#3770): deferred card continuation rebinds to live successor B after A -> B rollover without duplicating already-admitted A replies', async (t) => {
  // Subcase A: user submits work card reply while part A is rolling to B -> pumpDirectContinuation
  // defers -> rollover commits A -> B -> scheduler/scan wakes -> reply delivers to B (NOT retired A)
  // with original continuationToken and idempotencyKey preserved.
  {
    const seed = makeGroupTeam()
    const host = await startHost({
      seed,
      services: {
        tokenMeter: { measure: () => ({ totalTokens: 100_000 }) },
      },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-devin-p1-card-rebind',
      workRef: 'W601',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'waiting',
    })
    const waitTarget = 'question:q-devin-p1-1'
    db.addWait({
      workId: work.workId,
      kind: 'user_question',
      targetId: waitTarget,
      required: true,
    })

    // Pause createSession mid-rollover so g-b1-1 stays actively switching while the card reply arrives.
    let createEntered
    let releaseCreate
    const createStarted = new Promise((resolve) => { createEntered = resolve })
    const createGate = new Promise((resolve) => { releaseCreate = resolve })
    const origCreate = host.ctx.sessionController.create
    host.ctx.sessionController.create = async (opts) => {
      createEntered()
      await createGate
      return origCreate(opts)
    }

    const triggerMsg = createUserMessage({
      content: [{ type: 'text', text: 'Trigger overflow rollover on part A' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-devin-p1-1-roll', userOriginated: true },
    })
    const preStepListener = host.ctx.listeners.get('agent/pre-step').at(-1)
    const rolloverPromise = preStepListener(
      { agent: host.agentOf('g-b1-1'), messages: [triggerMsg], step: 1, signal: AbortSignal.timeout(5_000) },
      async () => ({ kind: 'enter', messages: [triggerMsg] }),
    )
    await createStarted
    assert.equal(rt.isSwitchingPart('g-b1-1'), true, 'g-b1-1 must be actively rolling over')

    const deliveryKey = 'coord-direct:w-devin-p1-card-rebind:q1'
    const deferred = await rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      coordWaitTarget: waitTarget,
      idempotencyKey: deliveryKey,
      content: [{ type: 'text', text: 'Proceed with Plan B' }],
      source: { kind: REPLY_KIND, questionId: 'q-devin-p1-1' },
    })
    assert.equal(deferred.sent, false)
    assert.equal(deferred.held, true)
    assert.equal(
      host.agentOf('g-b1-1').calls.some(([, m]) => m?.source?.idempotencyKey === deliveryKey),
      false,
      'deferred continuation must not enter A inbox during rollover',
    )

    const pendingBefore = db.getWork(work.workId).meta?.pendingDirectContinuations ?? []
    assert.equal(pendingBefore.length, 1)
    const originalToken = pendingBefore[0].continuationToken
    assert.equal(typeof originalToken, 'string')
    assert.ok(originalToken.length > 0)
    assert.equal(pendingBefore[0].sessionId, 'g-b1-1')
    assert.equal(pendingBefore[0].state, 'pending')

    // Mirror answerQuestion resolving the user_question wait right after sendDirectContinuation.
    db.resolveWait({
      workId: work.workId,
      kind: 'user_question',
      targetId: waitTarget,
      status: 'resolved',
      resolution: { answer: 'Plan B' },
    })

    // Release rollover commit A -> B.
    releaseCreate()
    await rolloverPromise
    await waitFor(
      () => rt.roomOf('r1').sessions.b1 !== 'g-b1-1' && host.archived.some(([sid]) => sid === 'g-b1-1'),
      3000,
      'rollover A -> B commit and archive of A',
    )
    const nextSid = rt.roomOf('r1').sessions.b1
    assert.ok(typeof nextSid === 'string' && nextSid !== 'g-b1-1', `expected live successor B, got ${nextSid}`)

    // Scheduler/scan triggered by part_switched / group_new_part must rebind and deliver to B.
    await waitFor(
      () => host.agentOf(nextSid).calls.some(([, m]) => m?.source?.idempotencyKey === deliveryKey),
      3000,
      'deferred card continuation delivery to live successor B',
    )

    const callsOnOldA = host.agentOf('g-b1-1').calls.filter(([, m]) => m?.source?.idempotencyKey === deliveryKey)
    assert.equal(callsOnOldA.length, 0, 'retired part A must NEVER receive the deferred card reply')

    const callsOnNewB = host.agentOf(nextSid).calls.filter(([, m]) => m?.source?.idempotencyKey === deliveryKey)
    assert.equal(callsOnNewB.length, 1, 'live successor B must receive the deferred card reply exactly once')
    const deliveredMsg = callsOnNewB[0][1]
    assert.equal(deliveredMsg.source.idempotencyKey, deliveryKey, 'original idempotencyKey must be preserved')
    assert.equal(deliveredMsg.source.coordContinuationToken, originalToken, 'original continuationToken must be preserved')
    assert.equal(deliveredMsg.content[0].text, 'Proceed with Plan B')

    const workAfter = db.getWork(work.workId)
    assert.equal(workAfter.sessionId, nextSid, 'work.sessionId must bind to live successor B')
    assert.equal(workAfter.status, 'running')
    assert.equal(workAfter.activeDeliveryKey, deliveryKey)
    const pendingAfter = workAfter.meta?.pendingDirectContinuations ?? []
    assert.equal(pendingAfter.length, 1)
    assert.equal(pendingAfter[0].sessionId, nextSid, 'durable pending continuation must rebind to B')
    assert.equal(pendingAfter[0].continuationToken, originalToken, 'durable pending continuation must preserve original token')
    assert.equal(pendingAfter[0].state, 'enqueued')
  }

  // Subcase B: continuation already admitted to A (present in A's persisted events) must NOT be
  // rebound or re-sent onto successor B.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-devin-p1-card-already-admitted',
      workRef: 'W602',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    const admittedKey = 'coord-direct:w-devin-p1-card-already-admitted:q2'
    const admittedTok = 'test-tok-admitted-2'
    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: admittedKey,
        continuationToken: admittedTok,
        state: 'pending',
        content: [{ type: 'text', text: 'Already admitted reply on A' }],
        source: { kind: REPLY_KIND, idempotencyKey: admittedKey, coordContinuationToken: admittedTok },
      }],
    }))
    host.agentOf('g-b1-1').events.push(
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        data: {
          content: [{ type: 'text', text: 'Already admitted reply on A' }],
          source: {
            kind: REPLY_KIND,
            coordDirectContinuation: true,
            coordWorkId: work.workId,
            idempotencyKey: admittedKey,
            coordContinuationToken: admittedTok,
          },
        },
      },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    )

    await rt.scanPendingDirectContinuations()
    await settle(40)
    assert.equal(
      host.agentOf('g-b1-2').calls.some(([, m]) => m?.source?.idempotencyKey === admittedKey),
      false,
      'already-admitted continuation on A must NOT be rebound/sent to B',
    )
    const pending = db.getWork(work.workId).meta?.pendingDirectContinuations ?? []
    assert.equal(pending[0]?.sessionId, 'g-b1-1', 'already-admitted continuation must stay on A exact-delivery handoff path')
  }
})

test('Devin P1-2 (#3770): recoverGroupNewPart (/new-part) succeeds on stalled idle group part with parked inbox input while preserving busy checks', async (t) => {
  // Subcase A: real pre-commit rollover stall parks input into idle g-b1-1 inbox -> /new-part
  // must NOT skip as busy and must cleanly rotate & forward parked input to the fresh part.
  {
    const seed = makeGroupTeam()
    // Seed 4 prior failed attempts so the next pre-commit createSession failure exhausts the
    // retry budget and executes the stall/park path at parts.js:4898-4925.
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        attempts: 4,
        since: Date.now() - 10_000,
        lastError: 'transient createSession failure',
      },
    }
    const fail = { create: new Error('persistent createSession failure') }
    const host = await startHost({
      seed,
      fail,
      services: {
        tokenMeter: { measure: () => ({ totalTokens: 100_000 }) },
      },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    const parkedMsg = createUserMessage({
      content: [{ type: 'text', text: 'Parked prompt waiting for group /new-part recovery' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-devin-p1-2-parked', userOriginated: true },
    })

    // Trigger pre-step overflow rollover on g-b1-1 -> fails createSession on attempt 5 -> stalls
    // and parks `parkedMsg` back into idle g-b1-1's inbox.
    const preStepListener = host.ctx.listeners.get('agent/pre-step').at(-1)
    await preStepListener(
      { agent: host.agentOf('g-b1-1'), messages: [parkedMsg], step: 1, signal: AbortSignal.timeout(5_000) },
      async () => ({ kind: 'enter', messages: [parkedMsg] }),
    )
    await waitFor(
      () => rt.isSamePartStalledSwitch('g-b1-1') === true && host.agentOf('g-b1-1').inbox.nextTurn.length > 0,
      3000,
      'g-b1-1 rollover stall with parked input in inbox',
    )
    assert.equal(host.agentOf('g-b1-1').status, 'idle')
    assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')

    // Underlying failure clears; user runs /new-part in the group.
    fail.create = false
    const res = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(res.value.skipped, [], `stalled idle member with parked input must NOT be skipped as busy: ${JSON.stringify(res.value)}`)
    assert.equal(res.value.switched.length, 1)
    assert.equal(res.value.switched[0].botId, 'b1')
    assert.equal(res.value.switched[0].previousSessionId, 'g-b1-1')
    const freshSid = res.value.switched[0].sessionId
    assert.ok(typeof freshSid === 'string' && freshSid !== 'g-b1-1')
    assert.equal(rt.roomOf('r1').sessions.b1, freshSid)
    assert.equal(
      host.agentOf(freshSid).calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Parked prompt waiting for group /new-part recovery')),
      true,
      'parked message from stalled g-b1-1 must be forwarded to the fresh part',
    )
    assert.equal(host.agentOf('g-b1-1').inbox.nextTurn.length, 0, 'old g-b1-1 inbox must be drained after moving to fresh part')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), true, 'stalled g-b1-1 must be archived after /new-part recovery')
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
    assert.equal(rt.botOf('b1').blocked, undefined, 'PART_SWITCH_FAILED block must clear after /new-part recovery')
  }

  // Subcase B: busy guard must STILL skip an actually running stalled member AND a non-stalled
  // idle member with queued inbox input.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        stalled: true,
        stalledAt: Date.now() - 1_000,
        attempts: 5,
        since: Date.now() - 60_000,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    host.agentOf('g-b1-1').status = 'running'
    host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Parked while running' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-running', userOriginated: true },
    }))
    host.agentOf('g-b2-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Normal queued input on non-stalled member' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-non-stalled', userOriginated: true },
    }))

    const res = await host.call('group-new-part', { roomId: 'r1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(
      res.value.skipped.map(entry => [entry.botId, entry.reason]),
      [['b1', 'busy'], ['b2', 'busy']],
      'running stalled member and non-stalled queued member must remain busy',
    )
    assert.deepEqual(res.value.switched, [])
  }
})

test('Devin P1-3 (#3770): background heldBack() never replays an older non-stalled prompt ahead of a stalled newer replacement', async (t) => {
  // Subcase A: s0 -> s2 (older, non-stalled) and s1 -> s2 (newer, stalled).
  // Background heldBack() must keep s0 blocked behind stalled s1, and manual retryStalledPartSwitches
  // must then forward only s1's newer replacement while superseding s0's older prompt.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = {
      b1: [
        { sessionId: 'g-b1-0', endedAt: Date.now() - 20_000 },
        { sessionId: 'g-b1-1', endedAt: Date.now() - 10_000 },
      ],
    }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 20_000,
        attempts: 1,
      },
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 5,
        stalled: true,
        stalledAt: Date.now() - 1_000,
        lastError: 'transient source read failure',
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'OLD superseded prompt from s0' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-devin-p1-3-shared', userOriginated: true },
    }))
    host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'NEW replacement prompt from stalled s1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-devin-p1-3-shared', userOriginated: true },
    }))

    // Background heldBack() (retryStalled=false) MUST NOT replay s0 over stalled s1.
    await rt.heldBack()
    assert.equal(host.agentOf('g-b1-2').calls.length, 0, 'background heldBack() must NOT replay s0 superseded prompt over stalled s1')
    assert.ok(rt.state.switching['g-b1-0'] !== undefined, 'older s0 must stay pending behind stalled s1')
    assert.equal(rt.state.switching['g-b1-1']?.stalled, true, 'stalled s1 must remain untouched during background heldBack()')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), false, 'older s0 must not be archived before supersession resolves')

    // Manual recovery retries both s0 and s1 together so s1 supersedes s0 cleanly.
    const retryRes = await rt.retryStalledPartSwitches({ botId: 'b1', roomId: 'r1' })
    assert.equal(retryRes.recovered, true, JSON.stringify(retryRes))
    const deliveredTexts = host.agentOf('g-b1-2').calls.map(([, m]) => String(m?.content?.[0]?.text ?? ''))
    assert.deepEqual(deliveredTexts, ['NEW replacement prompt from stalled s1'])
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), true)
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), true)
    assert.equal(host.readDiskState().switching['g-b1-0'], undefined)
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  }

  // Subcase B: older s0 -> s1 (non-stalled) while target s1 itself is a same-part stalled switch.
  // Background heldBack() must NOT forward s0 onto stalled s1 or wake s1's broken rollover loop.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = {
      b1: [{ sessionId: 'g-b1-0', endedAt: Date.now() - 10_000 }],
    }
    seed.rooms.r1.sessions.b1 = 'g-b1-1'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 1,
      },
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 5_000,
        attempts: 5,
        stalled: true,
        stalledAt: Date.now() - 1_000,
        lastError: 'same-part rollover stalled',
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'OLD prompt from s0 targeting same-part stalled s1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-devin-p1-3-same', userOriginated: true },
    }))
    host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'NEW parked prompt on same-part stalled s1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-devin-p1-3-same', userOriginated: true },
    }))

    await rt.heldBack()
    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'background heldBack() must NOT forward s0 onto same-part stalled s1')
    assert.ok(rt.state.switching['g-b1-0'] !== undefined)
    assert.equal(rt.state.switching['g-b1-1']?.stalled, true)
  }
})

test('R6 P1-1 (#3770): pumpDirectContinuation post-await TOCTOU re-check releases uncommitted claim and never calls agent.followup when target rolls over or stalls mid-resolveAgent', async (t) => {
  // Subcase A: target B rolls over to C DURING `await rt.resolveAgent(B)` -> MUST release
  // uncommitted claim on B, NEVER call agentB.followup, and cleanly re-pump onto live C.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p11-rollover',
      workRef: 'W701',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })

    // Force `rt.resolveAgent('g-b1-1')` through `sessionController.resolveAgent` so we can
    // pause cleanly after `adoptDirectContinuation` has already claimed `work` on B.
    host.agents.delete('g-b1-1')
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
      }
      return origResolve(sid)
    }

    const deliveryKey = 'coord-direct:w-r6-p11-rollover:q1'
    const sendPromise = rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: deliveryKey,
      content: [{ type: 'text', text: 'Continue on live part after mid-await rollover' }],
      source: { kind: REPLY_KIND, questionId: 'q-r6-p11-a' },
    })

    await enteredPromise
    assert.equal(db.getWork(work.workId).status, 'running', 'claim must be active on B while resolveAgent awaits')
    assert.ok(db.getWork(work.workId).claimToken !== null)

    // Rollover B ('g-b1-1') -> C ('g-b1-2') while `resolveAgent('g-b1-1')` is suspended.
    rt.roomOf('r1').segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() }] }
    rt.roomOf('r1').sessions.b1 = 'g-b1-2'
    rt.pastOwners.set('g-b1-1', { botId: 'b1', roomId: 'r1' })
    host.agentOf('g-b1-2')

    releaseResolve()
    const firstResult = await sendPromise
    assert.equal(firstResult.sent, false)
    assert.equal(firstResult.held, true)
    assert.equal(firstResult.status, 'session_changed')
    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'retired part B must NEVER receive agentB.followup after mid-await rollover')

    // Automatic re-pump after releasing the uncommitted claim must rebind and deliver to C.
    await waitFor(
      () => host.agentOf('g-b1-2').calls.some(([, m]) => m?.source?.idempotencyKey === deliveryKey),
      3000,
      'automatic re-pump of continuation to live successor C',
    )
    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'retired part B must still have zero followup calls')
    assert.equal(
      host.agentOf('g-b1-2').calls.filter(([, m]) => m?.source?.idempotencyKey === deliveryKey).length,
      1,
      'live successor C must receive the continuation exactly once',
    )
    const afterWork = db.getWork(work.workId)
    assert.equal(afterWork.sessionId, 'g-b1-2')
    assert.equal(afterWork.status, 'running')
    assert.equal(afterWork.activeDeliveryKey, deliveryKey)
  }

  // Subcase B: target B transitions to same-part stalled DURING `await rt.resolveAgent(B)` ->
  // MUST release uncommitted claim on B and NEVER call agentB.followup.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p11-stall',
      workRef: 'W702',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })

    host.agents.delete('g-b1-1')
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
      }
      return origResolve(sid)
    }

    const sendPromise = rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: 'coord-direct:w-r6-p11-stall:q2',
      content: [{ type: 'text', text: 'Must not enter stalled part B' }],
      source: { kind: REPLY_KIND, questionId: 'q-r6-p11-b' },
    })

    await enteredPromise
    assert.equal(db.getWork(work.workId).status, 'running')

    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 10_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now(),
      lastError: 'stalled mid-resolveAgent',
    }

    releaseResolve()
    const res = await sendPromise
    assert.equal(res.sent, false)
    assert.equal(res.held, true)
    assert.equal(res.status, 'part_switch_stalled')
    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'stalled part B must NEVER receive agentB.followup')
    const afterWork = db.getWork(work.workId)
    assert.equal(afterWork.status, 'idle', 'uncommitted claim on stalled B must be released back to idle')
    assert.equal(afterWork.claimToken, null)
    assert.equal(afterWork.activeDeliveryKey, null)
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)
  }
})

test('R6 P1-2 + P2-2 (#3770): rebindPendingContinuation fails closed without delivery status backend, bounds hung readSessionInbox, and holds on transient queryDeliveryStatus timeout', async (t) => {
  // Subcase A: `wasPreviouslyClaimedOnOld === true` with `!hasStatusBackend` + `hasColdInboxReader`
  // MUST immediately fail closed (`admission_unverified`) and NEVER double-rebind to B.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p12-no-backend',
      workRef: 'W703',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    const key = 'coord-direct:w-r6-p12-no-backend:q1'
    const tok = 'tok-r6-p12-claimed-old'
    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      activeDirectContinuation: {
        idempotencyKey: key,
        continuationToken: tok,
        claimToken: 'clm-old-unverified',
        sessionId: 'g-b1-1',
        claimedAt: Date.now() - 1_000,
      },
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: key,
        continuationToken: tok,
        state: 'pending',
        content: [{ type: 'text', text: 'Previously claimed continuation without status backend' }],
        source: { kind: REPLY_KIND, idempotencyKey: key, coordContinuationToken: tok },
      }],
    }))

    // Remove every delivery status backend for old session 'g-b1-1', while keeping cold inbox reader.
    host.agents.delete('g-b1-1')
    delete host.ctx.sessionController.page
    delete host.ctx.sessionController.deliveryStatus
    let coldInboxReads = 0
    rt.readSessionInbox = async () => {
      coldInboxReads += 1
      return { inboxPresent: true, nextStep: [], nextTurn: [] }
    }

    await rt.scanPendingDirectContinuations()
    await settle(40)
    assert.equal(coldInboxReads, 0, 'fail-closed check must return admission_unverified before calling readSessionInbox')
    assert.equal(host.agentOf('g-b1-2').calls.length, 0, 'must NEVER double-rebind/deliver to B without status backend proof')
    assert.equal(
      db.getWork(work.workId).meta?.pendingDirectContinuations?.[0]?.sessionId,
      'g-b1-1',
      'pending continuation must stay unbound on old session when admission is unverified',
    )
  }

  // Subcase B: hung `rt.readSessionInbox` times out cleanly via `activationTimeoutMs()` and
  // releases BOTH `isWorkDispatching` and `pendingContinuationRebinds`, then succeeds on retry.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p22-hung-inbox',
      workRef: 'W704',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'queued',
    })
    db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      wake: true,
      payload: { role: 'request', renderedText: 'Queued work blocked only while rebind is in flight' },
    })
    const key = 'coord-direct:w-r6-p22-hung-inbox:q1'
    const tok = 'tok-r6-p22-hung-inbox'
    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: key,
        continuationToken: tok,
        state: 'pending',
        content: [{ type: 'text', text: 'Rebind after hung cold inbox timeout' }],
        source: { kind: REPLY_KIND, idempotencyKey: key, coordContinuationToken: tok },
      }],
    }))

    rt.dispatchActivationTimeoutMs = 45
    rt.schedulerRetryInitialMs = 5_000
    let inboxAttempts = 0
    let firstInboxEntered
    const firstInboxStarted = new Promise((resolve) => { firstInboxEntered = resolve })
    rt.readSessionInbox = async () => {
      inboxAttempts += 1
      if (inboxAttempts === 1) {
        firstInboxEntered()
        return new Promise(() => {})
      }
      return { inboxPresent: true, nextStep: [], nextTurn: [] }
    }

    await rt.scanPendingDirectContinuations()
    await firstInboxStarted
    assert.equal(
      rt.recoverStrandedRunningWork(work.workId, { reason: 'check_in_flight' }).reason,
      'in_flight',
      'beginWorkDispatch guard must be active while readSessionInbox is running',
    )

    // Wait for bounded timeout to expire and release both guards cleanly.
    await waitFor(
      () => rt.recoverStrandedRunningWork(work.workId, { reason: 'check_released' }).reason !== 'in_flight',
      2000,
      'bounded cold inbox read timeout releasing isWorkDispatching',
    )
    assert.equal(host.agentOf('g-b1-2').calls.length, 0, 'timed-out cold inbox read must hold unverified without rebinding')
    assert.equal(db.getWork(work.workId).meta?.pendingDirectContinuations?.[0]?.sessionId, 'g-b1-1')

    // Prove `pendingContinuationRebinds` was also released cleanly: removing the pending
    // continuation and kicking the scheduler must immediately claim & dispatch the queued work.
    db.updateWorkMeta(work.workId, (meta) => {
      const next = { ...meta }
      delete next.pendingDirectContinuations
      return next
    })
    await rt.kickScheduler({ workId: work.workId })
    assert.equal(
      host.agentOf('g-b1-2').calls.length,
      1,
      'releasing pendingContinuationRebinds after cold inbox timeout must unblock kickScheduler',
    )
  }

  // Subcase C: transient timeout from `queryDeliveryStatus` holds (`unverified`) and schedules
  // retry EVEN when `wasPreviouslyClaimedOnOld === false`, then rebinds cleanly on recovery.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 2_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p22-status-timeout',
      workRef: 'W705',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    const key = 'coord-direct:w-r6-p22-status-timeout:q1'
    const tok = 'tok-r6-p22-status-timeout'
    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: key,
        continuationToken: tok,
        state: 'pending',
        content: [{ type: 'text', text: 'Rebind after transient deliveryStatus timeout' }],
        source: { kind: REPLY_KIND, idempotencyKey: key, coordContinuationToken: tok },
      }],
    }))
    assert.equal(db.getWork(work.workId).meta?.activeDirectContinuation, undefined, 'wasPreviouslyClaimedOnOld must be false')

    // Force `queryDeliveryStatus` onto `sessionController.page` and time out attempt #1.
    host.agents.delete('g-b1-1')
    rt.dispatchActivationTimeoutMs = 40
    rt.schedulerRetryInitialMs = 25
    let pageAttempts = 0
    let secondPageEntered
    let releaseSecondPage
    const secondPageStarted = new Promise((resolve) => { secondPageEntered = resolve })
    const secondPageGate = new Promise((resolve) => { releaseSecondPage = resolve })
    host.ctx.sessionController.page = async ({ address }) => {
      if (address.sessionId === 'g-b1-1') {
        pageAttempts += 1
        if (pageAttempts === 1) return new Promise(() => {})
        secondPageEntered()
        await secondPageGate
      }
      return { records: [], hasMore: false }
    }

    await rt.scanPendingDirectContinuations()
    // Scheduled retry must fire attempt #2 after attempt #1 times out, proving attempt #1 held
    // unverified (did NOT prematurely rebind to B) AND scheduled retry. The retry timer is
    // deliberately unref'd in the host: in production the event loop never drains, but in a
    // test a bare `await` of a promise only that timer can resolve leaves zero ref'd handles —
    // Node 22 then declares the loop resolved while the await still pends (Node 24 happens to
    // survive by re-entering beforeExit). Race the entry signal against ONE ref'd deadline
    // timer instead: the ref'd timer keeps the loop alive exactly like production does so the
    // unref'd retry genuinely fires, the race wakes at the exact tick attempt #2 starts (no
    // 15ms poll jitter right beside the 40ms dispatch timeout), and `finally` clears the very
    // same handle that participated in the race the moment the signal lands — no stray 3s
    // keep-alive handle can outlive the await.
    let deadlineTimer
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error('timed out: scheduled retry firing queryDeliveryStatus attempt #2')), 3000)
    })
    try {
      await Promise.race([secondPageStarted, deadline])
      assert.ok(pageAttempts >= 2, `scheduled retry must fire queryDeliveryStatus attempt #2, got ${pageAttempts} attempt(s)`)
    } finally {
      clearTimeout(deadlineTimer)
    }
    assert.equal(host.agentOf('g-b1-2').calls.length, 0, 'transient queryDeliveryStatus timeout must hold unverified even when wasPreviouslyClaimedOnOld is false')
    assert.equal(db.getWork(work.workId).meta?.pendingDirectContinuations?.[0]?.sessionId, 'g-b1-1')

    releaseSecondPage()
    await waitFor(
      () => host.agentOf('g-b1-2').calls.some(([, m]) => m?.source?.idempotencyKey === key),
      3000,
      'retry delivery to B after queryDeliveryStatus recovers',
    )
    assert.equal(host.agentOf('g-b1-2').calls.filter(([, m]) => m?.source?.idempotencyKey === key).length, 1)
  }
})

test('R6 P1-3 (#3770): handOnHeld post-await and mid-loop stall re-checks block forwarding into newly stalled target or behind newly stalled newer source', async (t) => {
  // Subcase A: target `s1` transitions to same-part `stalled` DURING `await rt.resolveAgent(s0)`
  // inside `handOnHeld` -> MUST NOT forward `s0`'s prompt into stalled `s1`.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-0', endedAt: Date.now() - 10_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-1'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 1,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Held prompt from s0 while target s1 stalls mid-await' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r6-p13-a', userOriginated: true },
    }))

    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = rt.resolveAgent
    rt.resolveAgent = async (sid, opts) => {
      if (sid === 'g-b1-0') {
        resolveEntered()
        await resolveGate
      }
      return origResolve(sid, opts)
    }

    const heldPromise = rt.heldBack()
    await enteredPromise
    // Target `g-b1-1` transitions to same-part stalled during `await rt.resolveAgent('g-b1-0')`.
    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 5_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now(),
      lastError: 'target stalled during source resolve',
    }
    releaseResolve()
    await heldPromise

    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'handOnHeld must NOT forward s0 prompt into target s1 that stalled mid-await')
    assert.ok(rt.state.switching['g-b1-0'] !== undefined, 's0 must remain pending until target s1 recovers')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), false, 's0 must not be archived when forwarding is skipped')
  }

  // Subcase B: newer source `s1` in `[s0, s1]` targeting `s2` transitions to `stalled` DURING
  // `await rt.resolveAgent(s0)` -> MUST NOT activate/read `s1` and MUST act as a barrier so `s0`
  // is not forwarded ahead of stalled `s1`.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = {
      b1: [
        { sessionId: 'g-b1-0', endedAt: Date.now() - 20_000 },
        { sessionId: 'g-b1-1', endedAt: Date.now() - 10_000 },
      ],
    }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 20_000,
        attempts: 1,
      },
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 4,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'OLD prompt from s0' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r6-p13-b', userOriginated: true },
    }))
    host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'NEW replacement prompt from s1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r6-p13-b', userOriginated: true },
    }))

    const resolvedIds = []
    const origResolve = rt.resolveAgent
    rt.resolveAgent = async (sid, opts) => {
      resolvedIds.push(sid)
      if (sid === 'g-b1-0') {
        await settle(10)
        rt.state.switching['g-b1-1'].stalled = true
        rt.state.switching['g-b1-1'].attempts = 5
        rt.state.switching['g-b1-1'].stalledAt = Date.now()
      }
      return origResolve(sid, opts)
    }

    await rt.heldBack()
    assert.equal(resolvedIds.includes('g-b1-1'), false, 'newly stalled newer source s1 must NOT be activated/read during background heldBack()')
    assert.equal(host.agentOf('g-b1-2').calls.length, 0, 's0 prompt must NOT be forwarded onto s2 behind newly stalled s1')
    assert.ok(rt.state.switching['g-b1-0'] !== undefined)
    assert.equal(rt.state.switching['g-b1-1']?.stalled, true)
  }

  // Subcase C: target `s1` transitions to same-part `stalled` DURING `forward()` -> cleanup loop
  // at parts.js must defer silent-note/schedule migration and archive without spinning.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-0', endedAt: Date.now() - 10_000 }] }
    seed.rooms.r1.sessions.b1 = 'g-b1-1'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 1,
      },
    }
    let hostRef
    const host = await startHost({
      seed,
      onFollowup(sid) {
        if (sid === 'g-b1-1' && hostRef !== undefined) {
          hostRef.rt.state.switching['g-b1-1'] = {
            botId: 'b1',
            roomId: 'r1',
            since: Date.now() - 5_000,
            attempts: 5,
            stalled: true,
            stalledAt: Date.now(),
            lastError: 'target stalled during forward',
          }
        }
      },
    })
    hostRef = host
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Forwarded just before target s1 stalled' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r6-p13-c', userOriginated: true },
    }))
    let movedNotes = 0
    let movedSchedules = 0
    const origMoveNotes = rt.moveSilentNotes
    const origMoveSchedules = rt.moveSchedules
    rt.moveSilentNotes = async (...args) => { movedNotes += 1; return origMoveNotes?.(...args) }
    rt.moveSchedules = async (...args) => { movedSchedules += 1; return origMoveSchedules?.(...args) }

    await rt.heldBack()
    assert.equal(movedNotes, 0, 'silent-note migration must defer when target stalls during forward()')
    assert.equal(movedSchedules, 0, 'schedule migration must defer when target stalls during forward()')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), false, 's0 archive must defer when target stalls during forward()')
    assert.ok(rt.state.switching['g-b1-0'] !== undefined)
  }
})

test('R6 P2-1 (#3770): resolveLiveContinuationSession returns undefined for deleted room, removed member, or retired work.sessionId in pastOwners', async (t) => {
  // Subcase A: deleted room must return session_unavailable instead of targeting stale work.sessionId.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p21-deleted-room',
      workRef: 'W706',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    delete rt.state.rooms.r1

    const res = await rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: 'coord-direct:w-r6-p21-deleted-room:q1',
      content: [{ type: 'text', text: 'Reply for deleted room' }],
      source: { kind: REPLY_KIND },
    })
    assert.equal(res.sent, false)
    assert.equal(res.held, true)
    assert.equal(res.status, 'session_unavailable')
    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'deleted room must never deliver to stale work.sessionId')
  }

  // Subcase B: removed room member (even without logicalAddress and with stale room.sessions[botId])
  // must return session_unavailable instead of falling through to stale session.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r6-p21-removed-member',
      workRef: 'W707',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    rt.roomOf('r1').members = ['b2']
    assert.equal(rt.roomOf('r1').sessions.b1, 'g-b1-1', 'stale room.sessions entry remains present')

    const res = await rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: 'coord-direct:w-r6-p21-removed-member:q1',
      content: [{ type: 'text', text: 'Reply for removed room member' }],
      source: { kind: REPLY_KIND },
    })
    assert.equal(res.sent, false)
    assert.equal(res.held, true)
    assert.equal(res.status, 'session_unavailable')
    assert.equal(host.agentOf('g-b1-1').calls.length, 0, 'removed room member must never deliver to stale session')
  }

  // Subcase C: retired work.sessionId present in rt.pastOwners must return session_unavailable
  // both when work.sessionId !== item.sessionId and when work.sessionId === item.sessionId.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    rt.pastOwners.set('retired-task-sess-1', { botId: 'b1' })
    const { work: workDiff } = db.createWork({
      workId: 'w-r6-p21-retired-diff',
      workRef: 'W708',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      sessionId: 'retired-task-sess-1',
      status: 'idle',
    })
    const resDiff = await rt.sendDirectContinuation({
      sessionId: 'other-sess-1',
      workId: workDiff.workId,
      idempotencyKey: 'coord-direct:w-r6-p21-retired-diff:q1',
      content: [{ type: 'text', text: 'Reply with retired work.sessionId' }],
      source: { kind: REPLY_KIND },
    })
    assert.equal(resDiff.sent, false)
    assert.equal(resDiff.held, true)
    assert.equal(resDiff.status, 'session_unavailable')
    assert.equal(host.agentOf('retired-task-sess-1').calls.length, 0, 'retired work.sessionId must never be treated as live')
    assert.equal(host.agentOf('other-sess-1').calls.length, 0)

    const { work: workSame } = db.createWork({
      workId: 'w-r6-p21-retired-same',
      workRef: 'W709',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      sessionId: 'retired-task-sess-1',
      status: 'idle',
    })
    const resSame = await rt.sendDirectContinuation({
      sessionId: 'retired-task-sess-1',
      workId: workSame.workId,
      idempotencyKey: 'coord-direct:w-r6-p21-retired-same:q1',
      content: [{ type: 'text', text: 'Reply with retired work and item sessionId' }],
      source: { kind: REPLY_KIND },
    })
    assert.equal(resSame.sent, false)
    assert.equal(resSame.held, true)
    assert.equal(resSame.status, 'session_unavailable')
    assert.equal(host.agentOf('retired-task-sess-1').calls.length, 0)

    // Contrast check: non-room task work (SQLite roomId === null) with a live sessionId
    // NOT in rt.pastOwners MUST still resolve and deliver normally.
    const { work: workLive } = db.createWork({
      workId: 'w-r6-p21-live-task',
      workRef: 'W710',
      botId: 'b1',
      kind: 'task',
      originKind: 'handoff',
      sessionId: 'live-task-sess-1',
      status: 'idle',
    })
    assert.equal(workLive.roomId, null, 'non-room task work has SQLite roomId === null')
    const resLive = await rt.sendDirectContinuation({
      sessionId: 'live-task-sess-1',
      workId: workLive.workId,
      idempotencyKey: 'coord-direct:w-r6-p21-live-task:q1',
      content: [{ type: 'text', text: 'Reply for live non-room task' }],
      source: { kind: REPLY_KIND },
    })
    assert.equal(resLive.sent, true, `live non-room task work must still deliver, got ${JSON.stringify(resLive)}`)
    assert.equal(host.agentOf('live-task-sess-1').calls.length, 1)
  }
})

test('R7 P1-A (#3770): fresh uncommitted direct continuation release clears meta.activeDirectContinuation so rescan onto successor C succeeds without admission_unverified wedge', async (t) => {
  // Subcase 1: mid-resolveAgent(B) rollover B -> C when old part B has NO delivery status backend
  // (!hasDeliveryStatusBackend(B)) -> fresh claim release cleans meta.activeDirectContinuation and
  // rescanKey rebinds & delivers to C exactly once.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r7-p1a-no-backend',
      workRef: 'W711',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })

    // Remove every delivery status backend for old session 'g-b1-1'.
    host.agents.delete('g-b1-1')
    delete host.ctx.sessionController.page
    delete host.ctx.sessionController.deliveryStatus

    let bFollowups = 0
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
        // Return a stub agent WITHOUT adding 'g-b1-1' to host.agents so hasDeliveryStatusBackend('g-b1-1') stays false.
        return {
          agent: {
            id: 'g-b1-1',
            session: { id: 'g-b1-1' },
            inbox: { nextStep: [], nextTurn: [] },
            followup() { bFollowups += 1 },
          },
        }
      }
      return origResolve(sid)
    }

    const deliveryKey = 'coord-direct:w-r7-p1a-no-backend:q1'
    const sendPromise = rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: deliveryKey,
      content: [{ type: 'text', text: 'Rebind cleanly without status backend' }],
      source: { kind: REPLY_KIND, questionId: 'q-r7-p1a-1' },
    })

    await enteredPromise
    const claimedOnB = db.getWork(work.workId)
    assert.equal(claimedOnB.status, 'running')
    assert.ok(claimedOnB.claimToken !== null)
    assert.equal(claimedOnB.meta?.activeDirectContinuation?.claimToken, claimedOnB.claimToken)
    assert.equal(claimedOnB.meta?.activeDirectContinuation?.sessionId, 'g-b1-1')

    // Rollover B ('g-b1-1') -> C ('g-b1-2') during resolveAgent(B).
    rt.roomOf('r1').segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() }] }
    rt.roomOf('r1').sessions.b1 = 'g-b1-2'
    rt.pastOwners.set('g-b1-1', { botId: 'b1', roomId: 'r1' })
    host.agentOf('g-b1-2')

    releaseResolve()
    const firstResult = await sendPromise
    assert.equal(firstResult.sent, false)
    assert.equal(firstResult.held, true)
    assert.equal(firstResult.status, 'session_changed')
    assert.equal(bFollowups, 0, 'retired part B must never receive followup')

    await waitFor(
      () => host.agentOf('g-b1-2').calls.some(([, m]) => m?.source?.idempotencyKey === deliveryKey),
      3000,
      'rescan delivery to C without status backend',
    )
    assert.equal(bFollowups, 0)
    assert.equal(
      host.agentOf('g-b1-2').calls.filter(([, m]) => m?.source?.idempotencyKey === deliveryKey).length,
      1,
      'successor C must receive the continuation exactly once without wedging in admission_unverified',
    )
    const afterWork = db.getWork(work.workId)
    assert.equal(afterWork.sessionId, 'g-b1-2')
    assert.equal(afterWork.status, 'running')
    assert.equal(afterWork.activeDeliveryKey, deliveryKey)
    assert.notEqual(afterWork.claimToken, claimedOnB.claimToken)
    assert.equal(afterWork.meta?.activeDirectContinuation?.sessionId, 'g-b1-2')
    assert.equal(afterWork.meta?.activeDirectContinuation?.claimToken, afterWork.claimToken)
  }

  // Subcase 2: mid-resolveAgent(B) rollover B -> C when `sessionController.page` produces
  // `{ status: 'not_found', truncated: true }` -> fresh claim release clears meta.activeDirectContinuation
  // so `wasPreviouslyClaimedOnOld` is false and C still receives the continuation exactly once.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r7-p1a-truncated',
      workRef: 'W712',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })

    host.agents.delete('g-b1-1')
    let pageCalls = 0
    host.ctx.sessionController.page = async ({ address }) => {
      if (address.sessionId === 'g-b1-1') {
        pageCalls += 1
        // Returning hasMore=true with an event lacking `seq` causes queryDeliveryStatus to set truncated=true.
        return {
          records: [{ event: { type: 'turn/start', data: { turn: 1 } } }],
          hasMore: true,
        }
      }
      return { records: [], hasMore: false }
    }

    let bFollowups = 0
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
        return {
          agent: {
            id: 'g-b1-1',
            session: { id: 'g-b1-1' },
            inbox: { nextStep: [], nextTurn: [] },
            followup() { bFollowups += 1 },
          },
        }
      }
      return origResolve(sid)
    }

    const deliveryKey = 'coord-direct:w-r7-p1a-truncated:q1'
    const sendPromise = rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: deliveryKey,
      content: [{ type: 'text', text: 'Rebind cleanly with truncated page status' }],
      source: { kind: REPLY_KIND, questionId: 'q-r7-p1a-2' },
    })

    await enteredPromise
    const claimedOnB = db.getWork(work.workId)
    assert.equal(claimedOnB.meta?.activeDirectContinuation?.claimToken, claimedOnB.claimToken)

    rt.roomOf('r1').segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() }] }
    rt.roomOf('r1').sessions.b1 = 'g-b1-2'
    rt.pastOwners.set('g-b1-1', { botId: 'b1', roomId: 'r1' })
    host.agentOf('g-b1-2')

    releaseResolve()
    const firstResult = await sendPromise
    assert.equal(firstResult.sent, false)
    assert.equal(firstResult.held, true)
    assert.equal(firstResult.status, 'session_changed')
    assert.equal(bFollowups, 0)

    await waitFor(
      () => host.agentOf('g-b1-2').calls.some(([, m]) => m?.source?.idempotencyKey === deliveryKey),
      3000,
      'rescan delivery to C with truncated old page',
    )
    assert.ok(pageCalls >= 1, 'old session page backend should have been queried')
    assert.equal(
      host.agentOf('g-b1-2').calls.filter(([, m]) => m?.source?.idempotencyKey === deliveryKey).length,
      1,
      'successor C must receive the continuation exactly once even when old page returns truncated=true',
    )
    assert.equal(bFollowups, 0)
  }

  // Subcase 3: fresh uncommitted claim released on same-part stall clears BOTH meta.activeDirectContinuation
  // and non-consuming meta.activeDelivery cleanly.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r7-p1a-stall-meta',
      workRef: 'W713',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })

    host.agents.delete('g-b1-1')
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
      }
      return origResolve(sid)
    }

    const sendPromise = rt.sendDirectContinuation({
      sessionId: 'g-b1-1',
      workId: work.workId,
      idempotencyKey: 'coord-direct:w-r7-p1a-stall-meta:q1',
      content: [{ type: 'text', text: 'Must clear fresh activeDirectContinuation on stall' }],
      source: { kind: REPLY_KIND, questionId: 'q-r7-p1a-3' },
    })

    await enteredPromise
    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 10_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now(),
      lastError: 'stalled before followup',
    }
    releaseResolve()
    const res = await sendPromise
    assert.equal(res.sent, false)
    assert.equal(res.held, true)
    assert.equal(res.status, 'part_switch_stalled')

    const afterWork = db.getWork(work.workId)
    assert.equal(afterWork.status, 'idle')
    assert.equal(afterWork.claimToken, null)
    assert.equal(afterWork.activeDeliveryKey, null)
    assert.equal(afterWork.meta?.activeDirectContinuation, undefined, 'fresh uncommitted claim release must clear meta.activeDirectContinuation')
    assert.equal(afterWork.meta?.activeDelivery, undefined, 'fresh uncommitted claim release must clear matching non-consuming meta.activeDelivery')
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)
  }
})

test('R7 P1-B (#3770): post-restart alreadyClaimed direct continuation never yields SQLite on rollover/stall/error and keeps recoverStrandedRunningWorkAsync unblocked', async (t) => {
  // Subcase 1: post-restart `alreadyClaimed: true` encounters B -> C rollover during resolveAgent(B) ->
  // MUST NOT call yieldWork, keeps SQLite running/claimToken/activeDeliveryKey/activeDirectContinuation intact,
  // drops the newly inserted in-memory claim without delivering to C, and recoverStrandedRunningWorkAsync recovers cleanly.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r7-p1b-restart-rollover',
      workRef: 'W714',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    const deliveryKey = 'coord-direct:w-r7-p1b-restart-rollover:q1'
    const contTok = 'ct-r7-roll-1'
    const preClaim = db.claimDirectContinuation({
      workId: work.workId,
      owner: 'user-card-reply',
      sessionId: 'g-b1-1',
      idempotencyKey: deliveryKey,
      continuationToken: contTok,
    })
    assert.equal(preClaim.claimed, true)
    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: deliveryKey,
        continuationToken: contTok,
        state: 'enqueued',
        claimToken: preClaim.claimToken,
        content: [{ type: 'text', text: 'Already-committed continuation before restart' }],
        source: { kind: REPLY_KIND, idempotencyKey: deliveryKey, coordContinuationToken: contTok },
      }],
    }))
    // Simulate fresh process after restart: activeClaims is empty while SQLite holds the running claim.
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)

    let yieldCalls = 0
    const origYield = db.yieldWork
    db.yieldWork = (...args) => {
      yieldCalls += 1
      return origYield(...args)
    }

    host.agents.delete('g-b1-1')
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
      }
      return origResolve(sid)
    }

    await rt.scanPendingDirectContinuations()
    await enteredPromise
    assert.equal(rt.hasActiveWorkClaim(work.workId, preClaim.claimToken), true)

    // Rollover B ('g-b1-1') -> C ('g-b1-2') while resolveAgent('g-b1-1') is suspended.
    rt.roomOf('r1').segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() }] }
    rt.roomOf('r1').sessions.b1 = 'g-b1-2'
    rt.pastOwners.set('g-b1-1', { botId: 'b1', roomId: 'r1' })
    host.agentOf('g-b1-2')

    releaseResolve()
    await waitFor(
      () => rt.recoverStrandedRunningWork(work.workId, { reason: 'probe' }).reason !== 'in_flight',
      3000,
      'post-restart pumpDirectContinuation to finish',
    )
    await settle(50)

    assert.equal(yieldCalls, 0, 'alreadyClaimed continuation MUST NEVER call coordDb.yieldWork on rollover')
    assert.equal(host.agentOf('g-b1-1').calls.length, 0)
    assert.equal(host.agentOf('g-b1-2').calls.length, 0, 'alreadyClaimed rollover must NOT duplicate delivery onto successor C')
    const afterAbort = db.getWork(work.workId)
    assert.equal(afterAbort.status, 'running', 'work.status must stay running')
    assert.equal(afterAbort.claimToken, preClaim.claimToken, 'claimToken must stay intact')
    assert.equal(afterAbort.activeDeliveryKey, deliveryKey, 'activeDeliveryKey must stay intact')
    assert.equal(afterAbort.meta?.activeDirectContinuation?.claimToken, preClaim.claimToken, 'meta.activeDirectContinuation must stay intact')
    assert.equal(rt.hasActiveWorkClaim(work.workId), false, 'newly inserted restart-adopted in-memory entry must be cleaned up on abort')

    // Now verify recoverStrandedRunningWorkAsync can cleanly recover & settle the stranded work via D2.
    host.ctx.sessionController.deliveryStatus = async (req) => {
      if (req?.sessionId === 'g-b1-1' && req?.idempotencyKey === deliveryKey) {
        return { status: 'completed', consumed: true, assistantText: 'Finished on B before restart' }
      }
      return { status: 'not_found', consumed: false }
    }
    const recovered = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'r7_post_restart_recover' })
    assert.equal(recovered.settled, true, `expected stranded running work to settle cleanly, got ${JSON.stringify(recovered)}`)
    assert.equal(recovered.outcome, 'done')
    assert.equal(db.getWork(work.workId).status, 'done')
  }

  // Subcase 2: post-restart `alreadyClaimed: true` encounters B same-part stall (and separately
  // a resolveAgent error) -> MUST NOT call yieldWork or delete meta.activeDirectContinuation,
  // and recoverStrandedRunningWorkAsync can still requeue unread waking input cleanly.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r7-p1b-restart-stall',
      workRef: 'W715',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    const deliveryKey = 'coord-direct:w-r7-p1b-restart-stall:q1'
    const contTok = 'ct-r7-stall-1'
    const preClaim = db.claimDirectContinuation({
      workId: work.workId,
      owner: 'user-card-reply',
      sessionId: 'g-b1-1',
      idempotencyKey: deliveryKey,
      continuationToken: contTok,
    })
    assert.equal(preClaim.claimed, true)
    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: deliveryKey,
        continuationToken: contTok,
        state: 'enqueued',
        claimToken: preClaim.claimToken,
        content: [{ type: 'text', text: 'Already-committed continuation encountering stall' }],
        source: { kind: REPLY_KIND, idempotencyKey: deliveryKey, coordContinuationToken: contTok },
      }],
    }))

    let yieldCalls = 0
    const origYield = db.yieldWork
    db.yieldWork = (...args) => {
      yieldCalls += 1
      return origYield(...args)
    }

    host.agents.delete('g-b1-1')
    let resolveEntered
    let releaseResolve
    let throwOnResolve = false
    const makeResolveGate = () => {
      const entered = new Promise((resolve) => { resolveEntered = resolve })
      const gate = new Promise((resolve) => { releaseResolve = resolve })
      return { entered, gate }
    }
    let gates = makeResolveGate()
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await gates.gate
        if (throwOnResolve) throw new Error('simulated resolveAgent failure')
      }
      return origResolve(sid)
    }

    // 2a: B enters same-part stall during resolveAgent(B).
    await rt.scanPendingDirectContinuations()
    await gates.entered
    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 10_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now(),
      lastError: 'stalled mid-resolveAgent',
    }
    releaseResolve()
    await waitFor(
      () => rt.recoverStrandedRunningWork(work.workId, { reason: 'probe' }).reason !== 'in_flight',
      3000,
      'stall abort to finish',
    )
    assert.equal(yieldCalls, 0, 'alreadyClaimed continuation must NOT yield on same-part stall')
    assert.equal(host.agentOf('g-b1-1').calls.length, 0)
    assert.equal(db.getWork(work.workId).status, 'running')
    assert.equal(db.getWork(work.workId).claimToken, preClaim.claimToken)
    assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
    assert.equal(db.getWork(work.workId).meta?.activeDirectContinuation?.claimToken, preClaim.claimToken)
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)

    // 2b: Clear stall and simulate resolveAgent throwing an error -> catch branch MUST also preserve SQLite claim.
    delete rt.state.switching['g-b1-1']
    host.agents.delete('g-b1-1')
    gates = makeResolveGate()
    throwOnResolve = true
    await rt.scanPendingDirectContinuations()
    await gates.entered
    releaseResolve()
    await waitFor(
      () => rt.recoverStrandedRunningWork(work.workId, { reason: 'probe' }).reason !== 'in_flight',
      3000,
      'resolveAgent error abort to finish',
    )
    assert.equal(yieldCalls, 0, 'alreadyClaimed continuation must NOT yield on resolveAgent error')
    assert.equal(db.getWork(work.workId).status, 'running')
    assert.equal(db.getWork(work.workId).claimToken, preClaim.claimToken)
    assert.equal(db.getWork(work.workId).activeDeliveryKey, deliveryKey)
    assert.equal(db.getWork(work.workId).meta?.activeDirectContinuation?.claimToken, preClaim.claimToken)
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)

    // Now enqueue an unread answer and verify recoverStrandedRunningWorkAsync cleanly requeues
    // the stranded work when D2 confirms not_found.
    db.receiveMessage({
      workId: work.workId,
      kind: 'answer',
      wake: true,
      payload: { role: 'answer', renderedText: 'Unread answer awaiting recovery' },
    })
    host.agents.delete('g-b1-1')
    host.ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    const rec = await rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'r7_requeue_after_stall', kick: false })
    assert.equal(rec.requeued, true, `expected stranded work with unread answer to requeue cleanly, got ${JSON.stringify(rec)}`)
    assert.equal(db.getWork(work.workId).status, 'queued')
  }

  // Subcase 3: reusing a live in-memory claim (`reusedInMemory: true`) MUST preserve BOTH
  // SQLite state AND the existing in-memory activeClaims entry if pumpDirectContinuation aborts.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const { work } = db.createWork({
      workId: 'w-r7-p1b-reused-memory',
      workRef: 'W716',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'handoff',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'idle',
    })
    const deliveryKey = 'coord-direct:w-r7-p1b-reused-memory:q1'
    const contTok = 'ct-r7-mem-1'
    const liveClaim = rt.adoptDirectContinuation('g-b1-1', {
      coordDirectContinuation: true,
      coordWorkId: work.workId,
      idempotencyKey: deliveryKey,
      coordContinuationToken: contTok,
    })
    assert.ok(liveClaim !== undefined)
    assert.equal(liveClaim.alreadyClaimed, false)
    assert.equal(rt.hasActiveWorkClaim(work.workId, liveClaim.claimToken), true)

    db.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        workId: work.workId,
        sessionId: 'g-b1-1',
        idempotencyKey: deliveryKey,
        continuationToken: contTok,
        state: 'pending',
        content: [{ type: 'text', text: 'Reused in-memory claim must survive abort' }],
        source: { kind: REPLY_KIND, idempotencyKey: deliveryKey, coordContinuationToken: contTok },
      }],
    }))

    let yieldCalls = 0
    const origYield = db.yieldWork
    db.yieldWork = (...args) => {
      yieldCalls += 1
      return origYield(...args)
    }

    host.agents.delete('g-b1-1')
    let resolveEntered
    let releaseResolve
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve })
    const resolveGate = new Promise((resolve) => { releaseResolve = resolve })
    const origResolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid === 'g-b1-1') {
        resolveEntered()
        await resolveGate
      }
      return origResolve(sid)
    }

    await rt.scanPendingDirectContinuations()
    await enteredPromise
    rt.state.switching['g-b1-1'] = {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 10_000,
      attempts: 5,
      stalled: true,
      stalledAt: Date.now(),
      lastError: 'stalled while live claim existed',
    }
    releaseResolve()
    await waitFor(
      () => rt.recoverStrandedRunningWork(work.workId, { reason: 'probe' }).reason !== 'in_flight',
      3000,
      'reusedInMemory pump abort to finish',
    )

    assert.equal(yieldCalls, 0, 'reusedInMemory claim must NEVER call yieldWork')
    assert.equal(db.getWork(work.workId).status, 'running')
    assert.equal(db.getWork(work.workId).claimToken, liveClaim.claimToken)
    assert.equal(db.getWork(work.workId).meta?.activeDirectContinuation?.claimToken, liveClaim.claimToken)
    assert.equal(
      rt.hasActiveWorkClaim(work.workId, liveClaim.claimToken),
      true,
      'existing live in-memory activeClaims entry must NEVER be wiped when reusedInMemory pump aborts',
    )
  }
})

test('R7 P2-1 + P2-2 (#3770): handOnHeld checks live stalled barrier before activating older parts and re-checks destination between planPendingHandoffs batches', async (t) => {
  // Subcase A (P2-2): multi-batch planPendingHandoffs skips batch 2 without spinning retries
  // when target enters a same-part stalled switch during batch 1.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = {
      b1: [
        { sessionId: 'g-b1-0', endedAt: Date.now() - 20_000 },
        { sessionId: 'g-b1-1', endedAt: Date.now() - 10_000 },
      ],
    }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        handoffPending: true,
        handoffMeta: { resume: true, overflow: true, bare: false, info: { exchangeId: 'ex-r7-batch-1' } },
        since: Date.now() - 20_000,
      },
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        handoffPending: true,
        handoffMeta: { resume: true, overflow: true, bare: false, info: { exchangeId: 'ex-r7-batch-2' } },
        since: Date.now() - 10_000,
      },
    }

    let hostRef
    let targetFollowups = 0
    const host = await startHost({
      seed,
      onFollowup(sid) {
        if (sid === 'g-b1-2' && hostRef !== undefined) {
          targetFollowups += 1
          if (targetFollowups === 1) {
            // Target enters a same-part stalled switch during batch 1 delivery.
            hostRef.rt.state.switching['g-b1-2'] = {
              botId: 'b1',
              roomId: 'r1',
              since: Date.now() - 5_000,
              attempts: 5,
              stalled: true,
              stalledAt: Date.now(),
              lastError: 'target stalled during batch 1 handoff',
            }
          }
        }
      },
    })
    hostRef = host
    t.after(async () => { await host.stop() })
    const { rt } = host

    await rt.heldBack()
    await settle(60)

    assert.equal(targetFollowups, 1, 'batch 2 must be skipped once target enters same-part stall during batch 1')
    assert.equal(rt.state.switching['g-b1-0']?.handoffPending, undefined, 'batch 1 handoff completed and persisted')
    assert.equal(rt.state.switching['g-b1-1']?.handoffPending, true, 'batch 2 handoff must remain pending instead of delivering to stalled target')
    assert.equal(rt.state.switching['g-b1-1']?.attempts, undefined, 'skipping batch 2 on same-part stalled target must not record failure or spin retries')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-0'), false, 'retirement cleanup must defer when target stalled mid-handoff')
    assert.equal(host.archived.some(([sid]) => sid === 'g-b1-1'), false)
  }

  // Subcase B (P2-1): when a newer source in byTarget transitions to stalled during an earlier
  // cleanup await inside the same handOnHeld unit (after its snapshot `stalled: false` was added
  // to `byTarget`), the initial reverse stalledBarrierIdx scan must detect it live via
  // isEntryStalled(group[i]) and skip activating older sources behind it.
  {
    const seed = makeGroupTeam()
    seed.rooms.r1.segments = {
      b1: [
        { sessionId: 'g-b1-0', endedAt: Date.now() - 20_000 },
        { sessionId: 'g-b1-1', endedAt: Date.now() - 10_000 },
      ],
    }
    seed.rooms.r1.sessions.b1 = 'g-b1-2'
    seed.switching = {
      'g-b1-0': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 20_000,
        attempts: 1,
      },
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 10_000,
        attempts: 4,
      },
      // Cleanup-only entry in the exact same unit (`room:r1:b1` -> `g-b1-2`) awaits archiveSession
      // AFTER g-b1-0 and g-b1-1 have been pushed into byTarget with snapshot `stalled: false`.
      'g-b1-old': {
        botId: 'b1',
        roomId: 'r1',
        archiveOnly: true,
        since: Date.now() - 30_000,
      },
    }

    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.agentOf('g-b1-0').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Older held prompt behind live-stalled barrier' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r7-p21', userOriginated: true },
    }))
    host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Newer held prompt transitioning to stalled before byTarget scan' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r7-p21', userOriginated: true },
    }))

    let cleanupRan = false
    const origArchive = host.ctx.workspaceRegistry.archiveSession
    host.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
      if (sid === 'g-b1-old') {
        cleanupRan = true
        rt.state.switching['g-b1-1'].stalled = true
        rt.state.switching['g-b1-1'].attempts = 5
        rt.state.switching['g-b1-1'].stalledAt = Date.now()
      }
      return origArchive(sid, opts)
    }

    const resolvedIds = []
    const origResolve = rt.resolveAgent
    rt.resolveAgent = async (sid, opts) => {
      resolvedIds.push(sid)
      return origResolve(sid, opts)
    }

    await rt.heldBack()
    assert.equal(cleanupRan, true, 'cleanup entry in the same unit should have executed before byTarget scan')
    assert.equal(resolvedIds.includes('g-b1-0'), false, 'initial reverse stalledBarrierIdx scan must detect live stall on g-b1-1 before activating older g-b1-0')
    assert.equal(resolvedIds.includes('g-b1-1'), false, 'newly stalled g-b1-1 must not be activated')
    assert.equal(host.agentOf('g-b1-2').calls.length, 0)
  }
})

test('R8 klarkxy #4921683571 + symmetry (#3770): isLiveSessionWorkSignal ignores parked inbox on same-part stalled / switching sessions with coexisting zombie room_work, and recoverNewPart reconciles wedged room_work', async (t) => {
  // Subcase A: same-part stalled group session with parked inbox (both nextTurn and nextStep)
  // AND a coexisting zombie room_work -> isRoomMemberActive must be false and reconcileWedgedRoomWorks
  // must stop the zombie work, while running status and non-stalled queued inbox remain protected.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 60_000,
        attempts: 5,
        lastError: 'createSession failed',
        stalled: true,
        stalledAt: Date.now() - 1_000,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const zombieB1 = db.createWork({
      workId: 'rw-r8-zombie-b1-turn',
      workRef: 'W801',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'running',
    }).work
    const zombieB2 = db.createWork({
      workId: 'rw-r8-nonstalled-b2',
      workRef: 'W802',
      botId: 'b2',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'r1',
      logicalAddress: 'room:r1:b2',
      sessionId: 'g-b2-1',
      status: 'running',
    }).work

    // Park messages in stalled g-b1-1's nextTurn and nextStep, plus queued input on non-stalled g-b2-1.
    const b1Agent = host.agentOf('g-b1-1')
    b1Agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Parked nextTurn on stalled g-b1-1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r8-parked-turn', userOriginated: true },
    }))
    b1Agent.inbox.append('next-step', createUserMessage({
      content: [{ type: 'text', text: 'Parked nextStep on stalled g-b1-1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r8-parked-step', userOriginated: true },
    }))
    host.agentOf('g-b2-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Normal queued message on non-stalled g-b2-1' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r8-b2-live', userOriginated: true },
    }))

    // Non-stalled g-b2-1 with queued inbox MUST remain protected.
    assert.equal(rt.isRoomMemberActive('r1', 'b2'), true, 'non-stalled idle member with queued inbox must keep room_work active')
    assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b2'), 0)
    assert.equal(db.getWork(zombieB2.workId).status, 'running')

    // Running stalled g-b1-1 MUST remain protected even though isSamePartStalledSwitch is true.
    b1Agent.status = 'running'
    assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'running agent must remain active even when same-part stalled')
    assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 0)
    assert.equal(db.getWork(zombieB1.workId).status, 'running')

    // Once g-b1-1 is idle + same-part stalled, parked inbox MUST NOT block isRoomMemberActive or reconcileWedgedRoomWorks.
    b1Agent.status = 'idle'
    assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'parked inbox on same-part stalled session must NOT make zombie room_work active')
    assert.equal(await rt.reconcileWedgedRoomWorks('r1', 'b1'), 1, 'reconcileWedgedRoomWorks must clear zombie room_work despite parked inbox on stalled session')
    assert.equal(db.getWork(zombieB1.workId).status, 'stopped')
  }

  // Subcase B: full recoverGroupNewPart (/new-part) with coexisting zombie room_work + parked inbox
  // on a same-part stalled session -> must NOT reject as busy and must NOT self-abort inside
  // runSwitch/moveOn isGoneOrStale() (`{ ignoreSessionSwitch: agent.id }`) after runSwitch clears
  // `state.switching[agent.id].stalled` before `agent.inbox` drains.
  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 60_000,
        attempts: 5,
        lastError: 'createSession failed',
        stalled: true,
        stalledAt: Date.now() - 1_000,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const zombieWork = db.createWork({
      workId: 'rw-r8-zombie-group-new-part',
      workRef: 'W803',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'running',
    }).work

    const b1Agent = host.agentOf('g-b1-1')
    b1Agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Parked prompt coexisting with zombie room_work' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r8-group-newpart', userOriginated: true },
    }))

    // Observe mid-switch state inside sessionController.create (after runSwitch clears `stalled`,
    // before publishMove / inbox drain) to prove `{ ignoreSessionSwitch: 'g-b1-1' }` exempts parked inbox.
    let observedMidSwitch = false
    const origCreate = host.ctx.sessionController.create
    host.ctx.sessionController.create = async (options) => {
      observedMidSwitch = true
      assert.equal(rt.isSamePartStalledSwitch('g-b1-1'), false, 'runSwitch resets state.switching and clears stalled before moveOn')
      assert.equal(b1Agent.inbox.nextTurn.length, 1, 'parked inbox is still un-drained during moveOn before publishMove')
      assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'without ignoreSessionSwitch, active switch keeps member active')
      assert.equal(
        rt.isRoomMemberActive('r1', 'b1', { ignoreSessionSwitch: 'g-b1-1' }),
        false,
        'with ignoreSessionSwitch === agent.id, parked inbox must NOT trigger isGoneOrStale self-abort',
      )
      return origCreate(options)
    }

    const res = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(observedMidSwitch, true, 'must enter runSwitch -> moveOn -> sessionController.create')
    assert.deepEqual(res.value.skipped, [], `expected no busy skip or self-abort, got ${JSON.stringify(res.value)}`)
    assert.equal(res.value.switched.length, 1)
    const freshSid = res.value.switched[0].sessionId
    assert.ok(typeof freshSid === 'string' && freshSid !== 'g-b1-1')
    assert.equal(rt.roomOf('r1').sessions.b1, freshSid)
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
    assert.equal(b1Agent.inbox.nextTurn.length, 0, 'old g-b1-1 inbox must be drained after move')
    assert.equal(
      host.agentOf(freshSid).calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Parked prompt coexisting with zombie room_work')),
      true,
      'parked prompt must be forwarded to fresh part',
    )
    assert.equal(db.getWork(zombieWork.workId).status, 'stopped', 'coexisting zombie room_work must be reconciled during group /new-part')
  }

  // Subcase C: single-member recoverNewPart symmetry with recoverGroupNewPart — both with empty inbox
  // (wedged running + waiting room_works) and with same-part stalled parked inbox + zombie room_work.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const wedgedRunning = db.createWork({
      workId: 'rw-r8-single-running',
      workRef: 'W804',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'running',
    }).work
    const wedgedWaiting = db.createWork({
      workId: 'rw-r8-single-waiting',
      workRef: 'W805',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'waiting',
    }).work

    const out = await rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true })
    assert.ok(typeof out.sessionId === 'string' && out.sessionId !== 'g-b1-1')
    assert.equal(rt.roomOf('r1').sessions.b1, out.sessionId)
    assert.equal(db.getWork(wedgedRunning.workId).status, 'stopped', 'single-member recoverNewPart must reconcile wedged running room_work')
    assert.equal(db.getWork(wedgedWaiting.workId).status, 'stopped', 'single-member recoverNewPart must reconcile wedged waiting room_work')
  }

  {
    const seed = makeGroupTeam()
    seed.switching = {
      'g-b1-1': {
        botId: 'b1',
        roomId: 'r1',
        since: Date.now() - 60_000,
        attempts: 5,
        lastError: 'createSession failed',
        stalled: true,
        stalledAt: Date.now() - 1_000,
      },
    }
    const host = await startHost({ seed })
    t.after(async () => { await host.stop() })
    const { rt } = host
    const db = rt.coordDb

    const zombieSingle = db.createWork({
      workId: 'rw-r8-single-stalled-parked',
      workRef: 'W806',
      botId: 'b1',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'r1',
      logicalAddress: 'room:r1:b1',
      sessionId: 'g-b1-1',
      status: 'running',
    }).work
    host.agentOf('g-b1-1').inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: 'Single-member stalled parked prompt' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-r8-single-parked', userOriginated: true },
    }))

    const out = await rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true })
    assert.ok(typeof out.sessionId === 'string' && out.sessionId !== 'g-b1-1')
    assert.equal(rt.roomOf('r1').sessions.b1, out.sessionId)
    assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
    assert.equal(
      host.agentOf(out.sessionId).calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Single-member stalled parked prompt')),
      true,
      'single-member recoverNewPart must forward parked prompt onto fresh session',
    )
    assert.equal(db.getWork(zombieSingle.workId).status, 'stopped', 'single-member recoverNewPart must reconcile coexisting zombie room_work')
  }
})

test('R8 klarkxy #4921687142 (#3770): DM resumeBot decouples background task:* part-switch recovery from foreground DM failures and runawayGuards without code shadowing', async (t) => {
  async function triggerDmLoopPause(host, sessionId = 'dm-b1') {
    const dmAgent = host.agentOf(sessionId)
    host.emit(sessionId, 'turn/start', { turn: 1 })
    let pauseError
    for (let step = 1; step <= CONSECUTIVE_TOOL_ERROR_PAUSE; step += 1) {
      const callId = `call-loop-${step}`
      host.emit(sessionId, 'tool/call', { callId, name: 'read_file', arguments: '{"path":"missing.txt"}' })
      host.emit(sessionId, 'tool/result', {
        callId,
        isError: true,
        message: { toolCallId: callId, isError: true, content: [{ type: 'text', text: 'ENOENT: missing.txt' }] },
      })
      try {
        for (const listener of host.ctx.listeners.get('agent/pre-step') ?? []) {
          await listener(
            { agent: dmAgent, turn: 1, step: step + 1, messages: [], signal: AbortSignal.timeout(5_000) },
            async () => ({ kind: 'proceed', messages: [] }),
          )
        }
      } catch (error) {
        pauseError = error
        break
      }
    }
    assert.ok(pauseError instanceof LlmError && pauseError.code === 'TURN_PAUSED_LOOP', `expected TURN_PAUSED_LOOP, got ${pauseError}`)
    host.emit(sessionId, 'turn/end', { turn: 1, reason: { kind: 'error', error: pauseError } })
    return pauseError
  }

  function seedBackgroundTaskStall(host, { taskSid = 'task-b1-1', setHostBlock = true } = {}) {
    const b1 = host.rt.botOf('b1')
    b1.tasks = [{ id: 't1', sessionId: taskSid, status: 'running', startedAt: Date.now() - 60_000 }]
    host.rt.taskOwners.set(taskSid, { botId: 'b1', taskId: 't1' })
    host.agentOf(taskSid)
    host.rt.state.switching[taskSid] = {
      botId: 'b1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'task session locked',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    }
    if (setHostBlock) {
      b1.blocked = {
        code: 'PART_SWITCH_FAILED',
        sessionId: 'dm-b1',
        at: Date.now() - 1_000,
      }
    }
  }

  // Subcase 1: background task:* stalled switch stays UNRECOVERED (recovered=false, backgroundOnly=true)
  // while foreground DM has TURN_PAUSED_LOOP (bot.failures + runawayGuards pauseNote) and bot.blocked
  // holds background PART_SWITCH_FAILED -> foreground DM Continue MUST proceed with pauseNote and
  // MUST leave bot.blocked intact.
  {
    const fail = { resolve: new Set(['task-b1-1']), resolveError: new Error('background task still locked') }
    const host = await startHost({ fail })
    t.after(async () => { await host.stop() })

    await triggerDmLoopPause(host, 'dm-b1')
    assert.equal(host.rt.botOf('b1').failures?.['dm-b1']?.code, 'TURN_PAUSED_LOOP')
    seedBackgroundTaskStall(host)
    await host.rt.save()

    const dmDeliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async (opts) => {
      dmDeliveries.push(opts)
      return origDeliver(opts)
    }

    const res = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'unrecovered background task block must remain intact')
    assert.ok(host.readDiskState().switching['task-b1-1'] !== undefined, 'unrecovered background task switching entry must remain')
    assert.equal(dmDeliveries.length, 1, 'foreground DM Continue must NOT be blocked by unrecovered background task part-switch failure')
    assert.equal(dmDeliveries[0].role, 'continue')
    assert.match(dmDeliveries[0].text, /automatically paused to prevent a runaway loop/, 'PART_SWITCH_FAILED must NOT shadow TURN_PAUSED_LOOP')
    assert.match(dmDeliveries[0].text, /read_file/, 'TURN_PAUSED_LOOP pauseNote detail must be preserved')
    assert.doesNotMatch(dmDeliveries[0].text, /PART_SWITCH_FAILED/)
  }

  // Subcase 2: background task:* stalled switch RECOVERS (recovered=true, backgroundOnly=true)
  // while foreground DM has TURN_PAUSED_LOOP (bot.failures + runawayGuards pauseNote) and bot.blocked
  // holds background PART_SWITCH_FAILED -> clears background block AND STILL delivers foreground DM
  // Continue with TURN_PAUSED_LOOP pauseNote (NOT swallowed and NOT shadowed by PART_SWITCH_FAILED).
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })

    await triggerDmLoopPause(host, 'dm-b1')
    seedBackgroundTaskStall(host)
    await host.rt.save()

    const dmDeliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async (opts) => {
      dmDeliveries.push(opts)
      return origDeliver(opts)
    }

    const res = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(host.readDiskState().switching['task-b1-1'], undefined, 'recovered background task switching entry must clear')
    assert.equal(host.rt.botOf('b1').blocked, undefined, 'recovered background PART_SWITCH_FAILED block must clear')
    assert.equal(dmDeliveries.length, 1, 'foreground DM Continue must NOT be swallowed when background task recovers')
    assert.equal(dmDeliveries[0].role, 'continue')
    assert.match(dmDeliveries[0].text, /automatically paused to prevent a runaway loop/)
    assert.match(dmDeliveries[0].text, /read_file/)
    assert.doesNotMatch(dmDeliveries[0].text, /PART_SWITCH_FAILED/)
  }

  // Subcase 3: foreground DM has TURN_PAUSED_SWITCH_LIMIT or regular model error (SERVER) in
  // bot.failures[currentId] (without runawayGuards) while background task:* recovers -> proceeds
  // with the exact foreground DM failure code, never shadowed by PART_SWITCH_FAILED.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })

    host.emit('dm-b1', 'turn/start', { turn: 1 })
    host.emit('dm-b1', 'turn/end', { turn: 1, reason: { kind: 'error', error: new LlmError('Paused', 'TURN_PAUSED_SWITCH_LIMIT') } })
    assert.equal(host.rt.botOf('b1').failures?.['dm-b1']?.code, 'TURN_PAUSED_SWITCH_LIMIT')
    seedBackgroundTaskStall(host)
    await host.rt.save()

    const dmDeliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async (opts) => {
      dmDeliveries.push(opts)
      return origDeliver(opts)
    }

    const res = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(host.rt.botOf('b1').blocked, undefined)
    assert.equal(dmDeliveries.length, 1)
    assert.match(dmDeliveries[0].text, /automatically paused to prevent a runaway loop/)
    assert.doesNotMatch(dmDeliveries[0].text, /PART_SWITCH_FAILED/)

    // Now test regular SERVER model error with unrecovered background task:* stall.
    host.fail.resolve = new Set(['task-b1-1'])
    host.fail.resolveError = new Error('task still unavailable')
    host.emit('dm-b1', 'turn/start', { turn: 2 })
    host.emit('dm-b1', 'turn/end', { turn: 2, reason: { kind: 'error', error: new LlmError('upstream 500', 'SERVER') } })
    assert.equal(host.rt.botOf('b1').failures?.['dm-b1']?.code, 'SERVER')
    seedBackgroundTaskStall(host)
    await host.rt.save()

    const res2 = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(res2.ok, true, JSON.stringify(res2))
    assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED', 'unrecovered background block stays intact')
    assert.equal(dmDeliveries.length, 2)
    assert.match(dmDeliveries[1].text, /Your last turn failed \(SERVER\)/)
  }

  // Subcase 4: foreground DM has runawayGuards ONLY (no bot.failures[currentId]) while background
  // task:* switch is unrecovered -> still proceeds via runawayGuards.has(currentId).
  {
    const fail = { resolve: new Set(['task-b1-1']), resolveError: new Error('task locked') }
    const host = await startHost({ fail })
    t.after(async () => { await host.stop() })

    host.emit('dm-b1', 'turn/start', { turn: 1 })
    host.emit('dm-b1', 'tool/call', { callId: 'c-guard-only', name: 'read_file', arguments: '{"path":"a.txt"}' })
    host.emit('dm-b1', 'tool/result', {
      callId: 'c-guard-only',
      isError: true,
      message: { toolCallId: 'c-guard-only', isError: true, content: [{ type: 'text', text: 'err' }] },
    })
    host.emit('dm-b1', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    assert.equal(host.rt.botOf('b1').failures?.['dm-b1'], undefined)
    seedBackgroundTaskStall(host)
    await host.rt.save()

    const dmDeliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async (opts) => {
      dmDeliveries.push(opts)
      return origDeliver(opts)
    }

    const res = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
    assert.equal(dmDeliveries.length, 1, 'runawayGuards.has(currentId) must let foreground DM Continue proceed')
    assert.doesNotMatch(dmDeliveries[0].text, /PART_SWITCH_FAILED/)
  }

  // Subcase 5: contrast checks —
  // (a) background task:* unrecovered with NO foreground DM failure -> must NOT deliver to DM;
  // (b) foreground DM's OWN stalled switch failing to recover (backgroundOnly=false) even when
  //     bot.failures['dm-b1'] exists -> must still return early and NOT deliver into stalled DM.
  {
    const fail = { resolve: new Set(['task-b1-1', 'dm-b1']), resolveError: new Error('locked') }
    const host = await startHost({ fail })
    t.after(async () => { await host.stop() })

    seedBackgroundTaskStall(host)
    await host.rt.save()

    const dmDeliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async (opts) => {
      dmDeliveries.push(opts)
      return origDeliver(opts)
    }

    const resNoFg = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(resNoFg.ok, true, JSON.stringify(resNoFg))
    assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
    assert.equal(dmDeliveries.length, 0, 'unrecovered background task without foreground DM failure must NOT send DM prompt')

    // Now add a foreground DM stalled switch + foreground DM failure -> backgroundOnly=false,
    // recovered=false -> MUST return early and NOT send DM prompt into stalled DM part.
    delete host.rt.state.switching['task-b1-1']
    host.rt.state.switching['dm-b1'] = {
      botId: 'b1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'dm session locked',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    }
    host.rt.botOf('b1').failures = { 'dm-b1': { code: 'SERVER', message: 'upstream 500', at: Date.now() } }
    await host.rt.save()

    const resOwnStall = await host.call('resume', { botId: 'b1', sessionId: 'dm-b1' })
    assert.equal(resOwnStall.ok, true, JSON.stringify(resOwnStall))
    assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
    assert.equal(dmDeliveries.length, 0, 'unrecovered foreground DM part switch must still block DM Continue delivery')
  }
})
