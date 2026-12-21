import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { setTimeout as realDelay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(15)
  assert.ok(check(), label)
}

async function createRig(t, { flushImpl, deliveryStatusImpl, retryInitialMs = 40 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2761-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Tester', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  const ctx = fakeContext()
  const agents = new Map()
  let seqId = 0

  const makeAgent = (id, title = '') => {
    const events = []
    const calls = []
    const session = {
      id,
      title,
      get seq() { return events.length },
      events,
      header: { cwd: workDir },
      requestHeader: () => ({ cwd: workDir, config: { provider: 'mock', model: 'mock-1' } }),
      snapshotEvents: () => [...events],
    }
    const inbox = {
      nextStep: [],
      nextTurn: [],
      locate(msgId) {
        for (const [target, list] of [['next-turn', this.nextTurn], ['next-step', this.nextStep]]) {
          const index = list.findIndex(item => item?.id === msgId)
          if (index !== -1) return { target, index }
        }
        return undefined
      },
      prepend(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) { list.splice(at, 1); return true }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      calls,
      inbox,
      onFollowup: undefined,
      send(msg, target = 'next-turn') {
        calls.push(['followup', msg])
        inbox.append(target, msg)
      },
      followup(msg) {
        if (typeof this.onFollowup === 'function') this.onFollowup(msg)
        calls.push(['followup', msg])
        inbox.append('next-turn', msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer(msg) {
        if (typeof this.onFollowup === 'function') this.onFollowup(msg)
        calls.push(['steer', msg])
        inbox.append('next-step', msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject(msg) {
        calls.push(['inject', msg])
        inbox.append('next-step', msg)
      },
      cancel(cause) { calls.push(['cancel', cause]) },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }

  for (const sid of ['dm-a', 'dm-b', 'dm-c']) makeAgent(sid)

  Object.assign(ctx, {
    get: name => (name === 'agents' ? agents : undefined),
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async ({ title }) => {
        const sessionId = `ses-${++seqId}`
        makeAgent(sessionId, title)
        return { sessionId }
      },
      fork: async () => {
        const sessionId = `fork-ses-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      ...(deliveryStatusImpl ? { deliveryStatus: deliveryStatusImpl } : {}),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        if (flushImpl) return flushImpl(session)
        return true
      },
    },
  })
  ctx.connection.fetch.register = () => () => {}

  const rt = createRuntime(ctx, { home })
  rt.schedulerRetryInitialMs = retryInitialMs
  await rt.load()

  const emit = async (sessionId, type, data = {}) => {
    const agent = agents.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(agent.session, event)
    }
  }

  const delegate = (args, fromSessionId = 'dm-a', callId = 'call-1') => {
    const fn = rt.teamTools.find(item => item.name === 'delegate_work')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId, name: 'delegate_work', signal: AbortSignal.timeout(10_000) })
  }

  t.after(async () => {
    await ctx.dispose()
    try { rt.coordDb?.close?.() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  return { home, ctx, rt, agents, emit, delegate }
}

test('#2761: normal when="now" delegation to idle Bot dispatches and returns delegated receipt', async (t) => {
  const rig = await createRig(t)

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Audit auth flow', when: 'now' })
  assert.match(receipt, /^Delegated work #W1 to Writer\. Its result returns automatically/)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(work, 'tracked task work created')
  assert.equal(work.status, 'running')
  assert.equal(rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length, 1)
})

test('#3973: manual new part in a Main Bot DM explains an outstanding delegation after the reply', async (t) => {
  const { rt, agents, emit, delegate } = await createRig(t)
  const chief = agents.get('dm-a')
  const startNewPart = () => rt.recoverNewPart('a', chief.id, { manual: true, clean: true })

  chief.status = 'running'
  await emit(chief.id, 'turn/start', { turn: 1 })
  await emit(chief.id, 'user/message', { content: [{ type: 'text', text: 'Ask Writer to audit the flow.' }], source: { kind: 'user' } })
  assert.match(await delegate({ to: 'Writer', goal: 'Audit the flow' }), /^Delegated work/)
  assert.equal(rt.coordDb.listWaits({ workId: 'fg:a', kind: 'call', status: 'open' }).length, 1)
  await assert.rejects(startNewPart, /Wait for the current turn to finish/)

  await emit(chief.id, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'I delegated the audit to Writer.' }] } })
  chief.status = 'idle'
  await emit(chief.id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await assert.rejects(startNewPart, {
    message: 'Wait for the delegated work to finish before starting a new part',
  })
  assert.equal(rt.chatOf('a'), chief.id)
})

test('#2761: pre-enqueue EIO reports queued-for-retry instead of delegated and auto-retries on schedulerRetryInitialMs', async (t) => {
  const rig = await createRig(t, { retryInitialMs: 30 })
  let failWriter = true
  rig.agents.get('dm-b').onFollowup = () => {
    if (failWriter) throw Object.assign(new Error('transient disk I/O error'), { code: 'EIO' })
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Fix flaky parser', when: 'now' })
  assert.match(receipt, /queued for retry after a transient I\/O error; not delivered yet/)
  assert.match(receipt, /do not re-send/i)
  assert.equal(rig.agents.get('dm-b').calls.length, 0)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'queued')

  // Clear transient EIO without any manual kickScheduler: scheduler retry timer delivers automatically
  // using rt.schedulerRetryInitialMs (30ms) instead of the 2000ms default.
  const startedAt = Date.now()
  failWriter = false
  await settle(
    () => rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length === 1,
    1200,
    'self-driving retry delivers work automatically',
  )
  assert.ok(Date.now() - startedAt < 1200, 'first retry must honor schedulerRetryInitialMs rather than waiting 2000ms')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'running')

  // Completing the recovered turn returns the result to Chief and closes the work.
  const msg = rig.agents.get('dm-b').calls[0][1]
  await rig.emit('dm-b', 'turn/start', { turn: 1 })
  await rig.emit('dm-b', 'user/message', { content: msg.content, source: msg.source })
  await rig.emit('dm-b', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Parser fixed.' }] } })
  await rig.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'done', 2000, 'work settles done')
  await settle(() => rig.agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Parser fixed.')), 2000, 'caller receives reply')
})

test('#2761: pre-enqueue EIO with when="queue" reports kept-queued-for-retry receipt', async (t) => {
  const rig = await createRig(t, { retryInitialMs: 30 })
  let failWriter = true
  rig.agents.get('dm-b').onFollowup = () => {
    if (failWriter) throw Object.assign(new Error('transient disk I/O error'), { code: 'EIO' })
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Queue cleanup job', when: 'queue' })
  assert.match(receipt, /kept queued for retry after a transient I\/O error; not delivered yet/)
  assert.match(receipt, /Do not re-send, wait, or poll/)
  assert.equal(rig.agents.get('dm-b').calls.length, 0)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'queued')

  failWriter = false
  await settle(() => rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length === 1, 1200, 'queued work auto-delivers once EIO clears')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'running')
})

test('#2761: pre-enqueue EIO with unreadable delivery status reports needs_verification and prevents duplicate retry', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId === 'dm-b') {
        throw Object.assign(new Error('unreadable session log'), { code: 'EIO' })
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  rig.agents.get('dm-b').onFollowup = () => {
    throw Object.assign(new Error('followup EIO'), { code: 'EIO' })
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Migrate schema', when: 'now' })
  assert.match(receipt, /hit an I\/O error and could not be verified/)
  assert.match(receipt, /paused waiting for verification/)
  assert.match(receipt, /Do not re-send it \(to avoid duplicate execution\)/)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'needs_verification')
  assert.equal(rig.agents.get('dm-b').calls.length, 0)
})

test('#2761: non-EIO dispatch error with unreadable delivery status returns needs_verification receipt instead of throwing', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId === 'dm-b') {
        throw Object.assign(new Error('permission denied reading cold log'), { code: 'EACCES' })
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  rig.agents.get('dm-b').onFollowup = () => {
    throw Object.assign(new Error('ENOSPC writing session event'), { code: 'ENOSPC' })
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Handle non-EIO needs_verification safely', when: 'now' })
  assert.match(receipt, /hit a delivery error and could not be verified/)
  assert.match(receipt, /paused waiting for verification/)
  assert.match(receipt, /Do not re-send it \(to avoid duplicate execution\)/)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'needs_verification')
})

test('#2761: post-enqueue flush EIO preserves single delivery, running state, and delegated receipt', async (t) => {
  let failFlush = true
  const rig = await createRig(t, {
    flushImpl: async (session) => {
      if (failFlush && session?.id === 'dm-b') {
        throw Object.assign(new Error('flush EIO after enqueue'), { code: 'EIO' })
      }
      return true
    },
  })

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Run benchmark', when: 'now' })
  assert.match(receipt, /^Delegated work #W1 to Writer\. Its result returns automatically/)
  assert.doesNotMatch(receipt, /not delivered yet/)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'running')
  assert.equal(rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length, 1, 'delivered exactly once without duplicate retry')
  failFlush = false
})

test('#2761: adopt-live branch on non-EIO post-admission throw keeps claim intact and returns delegated receipt without throwing', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId === 'dm-b') {
        return { status: 'queued', consumed: false, toolCalls: 0, interruptedTools: [] }
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })

  const dmB = rig.agents.get('dm-b')
  dmB.followup = (msg) => {
    dmB.calls.push(['followup', msg])
    dmB.inbox.append('next-turn', msg)
    throw Object.assign(new Error('post-admission hook ENOSPC'), { code: 'ENOSPC' })
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Verify adopt-live receipt', when: 'now' })
  assert.match(receipt, /^Delegated work #W1 to Writer\. Its result returns automatically/)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'running')
  assert.equal(dmB.calls.length, 1)
})

test('#2761: when="now" delegation to busy Bot reports queued while busy and dispatches once idle', async (t) => {
  const rig = await createRig(t)

  // First delegation occupies Writer's session claim.
  const firstReceipt = await rig.delegate({ to: 'Writer', goal: 'First active task', when: 'now' })
  assert.match(firstReceipt, /^Delegated work #W1 to Writer\./)
  assert.equal(rig.agents.get('dm-b').calls.length, 1)

  // Second when="now" delegation to busy Writer stays queued and reports honest queued status.
  const secondReceipt = await rig.delegate({ to: 'Writer', goal: 'Inspect module graph', when: 'now' })
  assert.match(secondReceipt, /queued while Writer is busy/)
  assert.equal(rig.agents.get('dm-b').calls.length, 1)

  const works = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind === 'task')
  const queuedWork = works.find(w => w.status === 'queued')
  assert.ok(queuedWork, 'second work must remain queued while first claim is active')

  // Writer finishes its first turn -> queued delegation dispatches automatically.
  const firstMsg = rig.agents.get('dm-b').calls[0][1]
  await rig.emit('dm-b', 'turn/start', { turn: 1 })
  await rig.emit('dm-b', 'user/message', { content: firstMsg.content, source: firstMsg.source })
  await rig.emit('dm-b', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'First done.' }] } })
  await rig.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length === 2, 2000, 'queued work dispatches once Writer is idle')
  assert.equal(rig.rt.coordDb.getWork(queuedWork.workId).status, 'running')
})

test('#2761: non-EIO pre-enqueue failure drops work, marks request_id unsent, and allows same-request_id retry', async (t) => {
  const rig = await createRig(t)
  const origEnsure = rig.rt.ensureCapabilities
  let failWriter = true
  rig.rt.ensureCapabilities = async (sid) => {
    if (failWriter && sid === 'dm-b') throw new Error('capability mount failed')
    return origEnsure?.(sid)
  }

  await assert.rejects(
    () => rig.delegate({ to: 'Writer', goal: 'Will fail before enqueue', when: 'now', request_id: 'req-rollback-1' }),
    (error) => {
      assert.match(error.message, /capability mount failed/)
      assert.equal(error.requestOutcome, 'unsent')
      return true
    },
  )

  const activeWorks = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind !== 'foreground')
  assert.equal(activeWorks.length, 0, 'dropped work must not remain active in coordDb')
  assert.equal(rig.rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 0, 'caller open wait closed on rollback')
  assert.equal(rig.rt.coordDb.listInbox('fg:a', { unreadOnly: true }).length, 0, 'dropWork must not leave unread dropped result on caller')
  assert.equal(rig.rt.coordDb.peekReady({ limit: 10 }).length, 0, 'dropWork must not enqueue spurious caller wakeup')

  // Retrying with the exact same request_id succeeds instead of being blocked as uncertain.
  failWriter = false
  const receipt = await rig.delegate({ to: 'Writer', goal: 'Will fail before enqueue', when: 'now', request_id: 'req-rollback-1' })
  assert.match(receipt, /^Delegated work #W\d+ to Writer\./)
  assert.equal(rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length, 1)
})

test('#2761: deliver_to="user" propagates non-EIO rollback (freeing request_id) and maps EIO / needs_verification honestly', async (t) => {
  let unreadableStatus = false
  const rig = await createRig(t, {
    retryInitialMs: 30,
    deliveryStatusImpl: async ({ sessionId }) => {
      if (unreadableStatus && sessionId === 'dm-b') {
        throw Object.assign(new Error('unreadable foreground log'), { code: 'EIO' })
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })

  // 1) Pre-enqueue non-EIO failure rolls back unread fg:b row and leaves request_id reusable.
  const origEnsure = rig.rt.ensureCapabilities
  let failEnsure = true
  rig.rt.ensureCapabilities = async (sid) => {
    if (failEnsure && sid === 'dm-b') throw new Error('user-target capability failure')
    return origEnsure?.(sid)
  }

  await assert.rejects(
    () => rig.delegate({ to: 'Writer', goal: 'Answer user directly', deliver_to: 'user', request_id: 'req-user-1' }),
    (error) => {
      assert.match(error.message, /user-target capability failure/)
      assert.equal(error.requestOutcome, 'unsent')
      return true
    },
  )
  assert.equal(rig.rt.coordDb.listInbox('fg:b', { unreadOnly: true, includeNotes: false }).length, 0, 'rolled-back toUser row must not stay unread in fg:b')
  assert.equal(rig.rt.coordDb.getWork('fg:b').status, 'idle', 'fg:b returns to idle when no unread waking rows remain')
  assert.equal(rig.agents.get('dm-b').calls.length, 0)

  // 2) Same request_id hits transient EIO -> reports honest queued-for-retry receipt and auto-delivers once EIO clears.
  failEnsure = false
  let failEio = true
  rig.agents.get('dm-b').onFollowup = () => {
    if (failEio) throw Object.assign(new Error('transient user chat EIO'), { code: 'EIO' })
  }

  const eioReceipt = await rig.delegate({ to: 'Writer', goal: 'Answer user directly', deliver_to: 'user', request_id: 'req-user-1' })
  assert.match(eioReceipt, /queued for retry after a transient I\/O error; not delivered yet/)
  assert.doesNotMatch(eioReceipt, /point the user to Writer's chat/)
  assert.equal(rig.agents.get('dm-b').calls.length, 0)

  failEio = false
  await settle(() => rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length === 1, 1200, 'toUser EIO auto-retries')
  const firstUserMsg = rig.agents.get('dm-b').calls[0][1]
  await rig.emit('dm-b', 'turn/start', { turn: 1 })
  await rig.emit('dm-b', 'user/message', { content: firstUserMsg.content, source: firstUserMsg.source })
  await rig.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // 3) Unreadable deliveryStatus on toUser pauses fg:b in needs_verification and reports honest verification receipt.
  unreadableStatus = true
  rig.agents.get('dm-b').onFollowup = () => {
    throw Object.assign(new Error('followup EIO before unreadable check'), { code: 'EIO' })
  }

  const nvReceipt = await rig.delegate({ to: 'Writer', goal: 'Explain migration plan', deliver_to: 'user' })
  assert.match(nvReceipt, /paused waiting for verification/)
  assert.doesNotMatch(nvReceipt, /so point the user to Writer's chat instead of relaying/)
  assert.equal(rig.rt.coordDb.getWork('fg:b').status, 'needs_verification')

  // 4) Subsequent toUser while fg:b is already paused in needs_verification also reports paused state instead of started.
  const whilePausedReceipt = await rig.delegate({ to: 'Writer', goal: 'Follow-up user note', deliver_to: 'user' })
  assert.match(whilePausedReceipt, /currently paused waiting for verification/)
  assert.doesNotMatch(whilePausedReceipt, /so point the user to Writer's chat instead of relaying/)
})

test('#2761: synchronous pre-enqueue failed settlement (not-found session & unresolvable address) does not double-wake caller, while async failure still wakes waiting caller', async (t) => {
  const rig = await createRig(t)

  // 1) Synchronous session/not-found during dispatchDelegation throws unsent without leaving unread failure result on caller.
  const origResolve = rig.ctx.sessionController.resolveAgent
  let failNotFound = true
  rig.ctx.sessionController.resolveAgent = async (sid) => {
    if (failNotFound && sid === 'dm-b') {
      throw Object.assign(new Error('Session dm-b not found'), { code: 'session/not-found' })
    }
    return origResolve(sid)
  }

  await assert.rejects(
    () => rig.delegate({ to: 'Writer', goal: 'Missing session sync failure', when: 'now', request_id: 'req-nf-1' }),
    (error) => {
      assert.equal(error.code, 'session/not-found')
      assert.equal(error.requestOutcome, 'unsent')
      return true
    },
  )
  assert.equal(rig.rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 0, 'caller wait closed')
  assert.equal(rig.rt.coordDb.listInbox('fg:a', { unreadOnly: true }).length, 0, 'sync throw must not enqueue duplicate failed result in caller inbox')
  assert.equal(rig.rt.coordDb.peekReady({ limit: 10 }).length, 0, 'sync throw must not enqueue phantom caller wakeup')

  // 2) Synchronous !sessionId (unresolvable_address) also throws unsent without waking caller.
  failNotFound = false
  const origChatOf = rig.rt.chatOf
  const origResolveLogical = rig.rt.resolveLogicalSession
  rig.rt.chatOf = (id) => (id === 'b' ? undefined : origChatOf(id))
  rig.rt.resolveLogicalSession = (addr) => (addr?.includes(':b:') ? undefined : origResolveLogical?.(addr))

  await assert.rejects(
    () => rig.delegate({ to: 'Writer', goal: 'Unresolvable session sync failure', when: 'now', request_id: 'req-unres-1' }),
    (error) => {
      assert.equal(error.code, 'coordination/unresolvable_address')
      assert.equal(error.requestOutcome, 'unsent')
      return true
    },
  )
  assert.equal(rig.rt.coordDb.listInbox('fg:a', { unreadOnly: true }).length, 0)
  assert.equal(rig.rt.coordDb.peekReady({ limit: 10 }).length, 0)

  rig.rt.chatOf = origChatOf
  rig.rt.resolveLogicalSession = origResolveLogical

  // 3) Asynchronous session/not-found on a previously queued work DOES notify and wake the waiting caller.
  await rig.delegate({ to: 'Writer', goal: 'First active work', when: 'now' })
  const queuedReceipt = await rig.delegate({ to: 'Writer', goal: 'Queued work that fails async later', when: 'queue' })
  assert.match(queuedReceipt, /^Queued work #W\d+ for Writer/)

  const origEnsure = rig.rt.ensureCapabilities
  rig.rt.ensureCapabilities = async (sid) => {
    if (sid === 'dm-b') throw Object.assign(new Error('Session dm-b not found'), { code: 'session/not-found' })
    return origEnsure?.(sid)
  }
  const firstMsg = rig.agents.get('dm-b').calls[0][1]
  await rig.emit('dm-b', 'turn/start', { turn: 1 })
  await rig.emit('dm-b', 'user/message', { content: firstMsg.content, source: firstMsg.source })
  await rig.emit('dm-b', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'First finished.' }] } })
  await rig.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Drain Chief's turn for the first completed work if it claimed dm-a first, then verify async failure result arrives.
  await settle(() => rig.agents.get('dm-a').calls.length >= 1, 2000, 'first reply reaches caller')
  if (!rig.agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Session dm-b not found'))) {
    const reply1 = rig.agents.get('dm-a').calls[0][1]
    await rig.emit('dm-a', 'turn/start', { turn: 1 })
    await rig.emit('dm-a', 'user/message', { content: reply1.content, source: reply1.source })
    await rig.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  await settle(
    () => rig.agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Session dm-b not found')),
    2000,
    'async pre-enqueue failed settlement notifies waiting caller',
  )
})

test('#3204: profile edits stay silent and the first cold ACP prompt executes the newly delegated work', async (t) => {
  const rig = await createRig(t)
  const writer = rig.agents.get('dm-b')
  await rig.delegate({ to: 'Writer', goal: 'TASK-A-3204: list the blue cards' })
  const oldWork = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(work => work.kind === 'task')
  const completed = { id: 'a-answer', role: 'assistant', content: [{ type: 'text', text: 'The blue cards are listed.' }] }
  const original = writer.calls.find(([kind]) => kind === 'followup')[1]
  await rig.emit('dm-b', 'turn/start', { turn: 1 })
  await rig.emit('dm-b', 'user/message', { content: original.content, source: original.source })
  await rig.emit('dm-b', 'assistant/message', { message: completed })
  await rig.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => rig.rt.coordDb.getWork(oldWork.workId).status === 'done')
  const caller = rig.agents.get('dm-a')
  await settle(() => caller.calls.length > 0)
  const firstResult = caller.calls.at(-1)[1]
  await rig.emit('dm-a', 'turn/start', { turn: 1 })
  await rig.emit('dm-a', 'user/message', { content: firstResult.content, source: firstResult.source })
  await rig.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  writer.calls.length = 0

  const messages = [{ ...original, id: 'work-a' }, completed]
  const turns = []
  writer.appendNote = message => { messages.push(message) }
  writer.onFollowup = message => {
    messages.push(message)
    const instructions = rig.ctx.sections.get('bot-identity').text({ agent: writer })
    const system = { id: 'sys', role: 'system', content: [{ type: 'text', text: instructions }] }
    turns.push({ source: message.source, messages: [system, ...messages] })
  }
  const deliver = rig.rt.deliver
  let notice
  rig.rt.deliver = options => {
    const delivery = deliver(options)
    if (options.role === 'update') notice = delivery
    return delivery
  }
  await rig.rt.updateBot('b', { instructions: 'Use green cards for the next assignment.' })
  // Let the earlier profile delivery reach the inbox before observing the next
  // dispatch. No CLI turn is run before both inputs have reached the host.
  assert.ok(notice)
  await notice
  const receipt = await rig.delegate({ to: 'Writer', goal: 'TASK-B-3204: count the green cards' }, 'dm-a', 'call-3204-b')
  assert.match(receipt, /Delegated work/)
  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(item => item.kind === 'task')
  assert.ok(work)

  const record = join(rig.home, 'acp-rpc.jsonl')
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
  const adapter = new LocalAgentAdapter({
    rt: { warn() {} },
    customAgents: () => [{ id: 'profile-replay', name: 'Synthetic ACP', command: 'x', args: [] }],
    findExecutable: name => name,
    spawnEngine: (_kind, route, spec) => new AcpEngine(route, {
      ...spec, command: process.execPath, args: [fixture, '--record', record, '--profile-replay-3204'],
    }, { findExecutable: name => name }),
    record: () => undefined,
    saveRecord() {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => rig.home,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  let answer = ''
  for (const turn of turns) {
    // Keep a cold CLI for the first wake and explicitly record each host turn.
    let text = ''
    for await (const chunk of adapter.stream({
      provider: 'local-acp-profile-replay', model: 'default', sessionId: 'dm-b',
      messages: turn.messages, tools: [], signal: AbortSignal.timeout(10_000),
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    if (turn.source.role === 'request') answer = text
  }
  const prompts = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(call => call.method === 'session/prompt')
    .map(call => call.params.prompt.map(block => block.text ?? '').join('\n'))
  const first = prompts[0]
  const evidence = {
    profileWakes: turns.filter(turn => turn.source.role === 'update').length,
    acpPrompts: prompts.length,
    historicalTaskInFirstPrompt: first.includes('TASK-A-3204'),
    newTaskHitsInFirstPrompt: [...first.matchAll(/TASK-B-3204/g)].length,
    explicitHistoryBoundary: first.includes('Do not rerun completed work.'),
    newInstructionsInFirstPrompt: first.includes('Use green cards for the next assignment.'),
    currentTaskInFirstPrompt: /^TASK-B-3204[^\n]*\n\n\[Current input\]/m.test(first),
    answer,
  }
  if (process.env.DSB_3204_EVIDENCE) writeFileSync(process.env.DSB_3204_EVIDENCE, JSON.stringify(evidence, null, 2)+'\n')

  assert.equal(evidence.profileWakes, 0)
  assert.equal(evidence.acpPrompts, 1)
  assert.equal(evidence.historicalTaskInFirstPrompt, true)
  assert.equal(evidence.newTaskHitsInFirstPrompt, 1)
  assert.equal(evidence.explicitHistoryBoundary, true)
  assert.equal(evidence.newInstructionsInFirstPrompt, true)
  assert.equal(evidence.currentTaskInFirstPrompt, true)
  assert.equal(answer, 'Synthetic result for task B.')
  const input = turns[0].messages.at(-1)
  await rig.emit('dm-b', 'turn/start', { turn: 2 })
  await rig.emit('dm-b', 'user/message', { content: input.content, source: input.source })
  await rig.emit('dm-b', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: answer }] } })
  await rig.emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'done')
  await settle(() => caller.calls.some(([, message]) => textOf(message.content).includes(answer)))
  const finalResult = caller.calls.find(([, message]) => textOf(message.content).includes(answer))[1]
  await rig.emit('dm-a', 'turn/start', { turn: 2 })
  await rig.emit('dm-a', 'user/message', { content: finalResult.content, source: finalResult.source })
  await rig.emit('dm-a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await rig.rt.ledger.written('pair-a-b')
})

test('#3204: a model Bot reads its edited instructions on the next turn without a self-edit notice or a wake', async (t) => {
  const rig = await createRig(t)
  const writer = rig.agents.get('dm-b')
  rig.rt.botOf('b').model = 'mock/mock-1'
  let notice
  const deliver = rig.rt.deliver
  rig.rt.deliver = (options) => { notice = deliver(options); return notice }
  const notes = []
  writer.appendNote = message => { notes.push(message) }

  await rig.rt.updateBot('b', { instructions: 'File the yellow cards.' }, 'b', 'dm-b')
  assert.equal(notice, undefined)
  await rig.rt.updateBot('b', { instructions: 'File the purple cards.' })
  assert.ok(notice)
  await notice
  assert.equal(writer.calls.length, 0)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].source.silent, true)
  const identity = rig.ctx.sections.get('bot-identity').text({ agent: writer })
  assert.match(identity, /File the purple cards/)
  assert.doesNotMatch(identity, /File the yellow cards/)
})

test('#3061: a hung session activation cannot wedge the scheduler; delegation retries and dispatches', async (t) => {
  const rig = await createRig(t, { retryInitialMs: 30 })
  rig.rt.dispatchActivationTimeoutMs = 50
  const originalResolve = rig.ctx.sessionController.resolveAgent
  let hangWriter = true
  rig.ctx.sessionController.resolveAgent = async (sessionId) => {
    if (hangWriter && sessionId === 'dm-b') return new Promise(() => {})
    return originalResolve(sessionId)
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Restart-proof wake regression', when: 'now' })
  assert.match(receipt, /queued for retry/)
  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'queued')
  assert.equal(rig.agents.get('dm-b').calls.length, 0)

  hangWriter = false
  await settle(
    () => rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length === 1,
    1500,
    'timed-out activation retries instead of wedging the scheduler',
  )
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'running')
})


test('#3061: scanning a cold card continuation does not starve a healthy ready work', async (t) => {
  const rig = await createRig(t)
  rig.rt.dispatchActivationTimeoutMs = 40
  rig.rt.dispatchActivationCancelTimeoutMs = 40
  const writerGate = Promise.withResolvers()
  const originalResolve = rig.rt.resolveAgent
  rig.rt.resolveAgent = (sessionId, options) => (
    sessionId === 'dm-b' ? writerGate.promise.then(() => originalResolve(sessionId, options)) : originalResolve(sessionId, options)
  )

  const { work: cardWork } = rig.rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'dm-b' })
  rig.rt.coordDb.updateWorkMeta(cardWork.workId, meta => ({
    ...meta,
    pendingDirectContinuations: [{
      workId: cardWork.workId,
      sessionId: 'dm-b',
      idempotencyKey: 'card-cold-1',
      continuationToken: 'card-token-1',
      state: 'pending',
      content: [{ type: 'text', text: 'Card answer' }],
      source: { kind: 'ds-bot', idempotencyKey: 'card-cold-1' },
    }],
  }))
  const { work: healthy } = rig.rt.coordDb.createWork({ botId: 'c', kind: 'task', sessionId: 'dm-c' })
  rig.rt.coordDb.receiveMessage({
    workId: healthy.workId,
    kind: 'request',
    senderBotId: 'a',
    bodyPreview: 'Healthy work',
    payload: { role: 'request', text: 'Healthy work' },
    wake: true,
  })

  await rig.rt.kickScheduler()
  assert.equal(rig.agents.get('dm-c').calls.filter(([kind]) => kind === 'followup').length, 1,
    'healthy Bot dispatches without waiting behind the cold card continuation')
  assert.equal(rig.agents.get('dm-b').calls.filter(([kind]) => kind === 'followup').length, 0,
    'cold card continuation remains isolated until its own activation finishes')
  writerGate.resolve()
  await settle(() => rig.agents.get('dm-b').calls.filter(([kind]) => kind === 'followup').length === 1, 1000,
    'releasing the cold activation still delivers the preserved card reply')
})


test('#3061: an activation-timeout card continuation rescans after silence and delivers', async (t) => {
  const rig = await createRig(t, { retryInitialMs: 20 })
  rig.rt.dispatchActivationTimeoutMs = 30
  rig.rt.dispatchActivationCancelTimeoutMs = 30
  rig.rt.schedulerRetryMaxMs = 30
  const activationGate = Promise.withResolvers()
  const originalResolve = rig.rt.resolveAgent
  let resolveCalls = 0
  rig.rt.resolveAgent = (sessionId, options) => {
    if (sessionId !== 'dm-b') return originalResolve(sessionId, options)
    resolveCalls += 1
    return activationGate.promise.then(() => originalResolve(sessionId, options))
  }

  const { work: cardWork } = rig.rt.coordDb.createWork({ botId: 'b', kind: 'task', sessionId: 'dm-b' })
  rig.rt.coordDb.updateWorkMeta(cardWork.workId, meta => ({
    ...meta,
    pendingDirectContinuations: [{
      workId: cardWork.workId,
      sessionId: 'dm-b',
      idempotencyKey: 'card-timeout-retry-1',
      continuationToken: 'card-timeout-token-1',
      state: 'pending',
      content: [{ type: 'text', text: 'Card answer after retry' }],
      source: { kind: 'ds-bot', idempotencyKey: 'card-timeout-retry-1' },
    }],
  }))

  await rig.rt.kickScheduler()
  await settle(() => resolveCalls === 1, 1000, 'first cold card activation starts')
  await settle(
    () => rig.rt.coordDb.getWork(cardWork.workId).status !== 'running',
    1000,
    'activation timeout releases the uncommitted card claim',
  )
  await settle(() => resolveCalls >= 2, 1000, 'backoff rescan starts a second activation without any external event')
  activationGate.resolve()
  await settle(
    () => rig.agents.get('dm-b').calls.filter(([kind]) => kind === 'followup').length === 1,
    1000,
    'the retried card continuation is delivered after the silent window',
  )
  const source = rig.agents.get('dm-b').calls.find(([kind]) => kind === 'followup')?.[1]?.source
  assert.equal(source?.idempotencyKey, 'card-timeout-retry-1')
})


test('#3061: a stale delivery-status timeout cannot pause a newer claim', async (t) => {
  const statusEntered = Promise.withResolvers()
  let firstDeliveryKey
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId, idempotencyKey }) => {
      if (sessionId === 'dm-b' && idempotencyKey === firstDeliveryKey) {
        statusEntered.resolve()
        return new Promise(() => {})
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  rig.rt.dispatchActivationTimeoutMs = 80

  let failFirst = true
  rig.agents.get('dm-b').onFollowup = (msg) => {
    if (!failFirst) return
    failFirst = false
    firstDeliveryKey = msg?.source?.idempotencyKey
    throw Object.assign(new Error('first followup EIO'), { code: 'EIO' })
  }

  const receiptPromise = rig.delegate({ to: 'Writer', goal: 'Race an old status query', when: 'now' })
  await statusEntered.promise
  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(firstDeliveryKey)
  assert.equal(rig.rt.coordDb.getWork(work.workId).activeDeliveryKey, firstDeliveryKey)

  // Simulate the user pausing and continuing the work while the old D2 query is stuck:
  // SQLite now binds the work to a different claim token and delivery attempt.
  rig.rt.coordDb.pauseWork(work.workId, { status: 'paused', reason: 'test_pause' })
  rig.rt.coordDb.resumeWork(work.workId, { resumeChain: false, reason: 'test_resume' })
  const newClaim = rig.rt.coordDb.claimReady({ workId: work.workId })
  assert.ok(newClaim, 'resumed work can be claimed again')
  const { deliveryKey: newDeliveryKey } = rig.rt.coordDb.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: newClaim.claimToken,
    throughSeq: newClaim.claimedInboxSeq,
    sessionId: 'dm-b',
  })
  assert.notEqual(newDeliveryKey, firstDeliveryKey)

  await receiptPromise
  const latest = rig.rt.coordDb.getWork(work.workId)
  assert.equal(latest.status, 'running', 'old status timeout must not pause the replacement claim')
  assert.equal(latest.claimToken, newClaim.claimToken)
  assert.equal(latest.activeDeliveryKey, newDeliveryKey)
})


test('#3204: profile updates survive the SQLite note fallback after a delegated work finishes', async (t) => {
  const { ctx, rt, agents, delegate, emit } = await createRig(t)
  const writer = agents.get('dm-b')
  assert.equal(writer.appendNote, undefined)
  await delegate({ to: 'Writer', goal: 'Completed work before the profile update' })
  const task = rt.coordDb.getWorkBySessionId('dm-b')
  assert.equal(task.kind, 'task')
  const [, original] = writer.calls[0]
  await emit('dm-b', 'turn/start', { turn: 1 })
  await emit('dm-b', 'user/message', { content: original.content, source: original.source })
  await emit('dm-b', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Finished.' }] } })
  await emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => rt.coordDb.getWork(task.workId).status === 'done')
  assert.equal(rt.coordDb.getForegroundWork('b'), undefined)
  assert.equal(rt.coordDb.getWorkBySessionId('dm-b').workId, task.workId)

  const calls = writer.calls.length
  await rt.updateBot('b', { instructions: 'Review the current document.' })
  assert.equal(writer.calls.length, calls)
  assert.deepEqual(rt.coordDb.listInbox(task.workId).filter(item => item.kind === 'note'), [])
  const fg = rt.coordDb.getForegroundWork('b')
  assert.ok(fg, 'the update creates or reuses the foreground work')
  const notes = rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
  assert.equal(notes.length, 1)
  assert.equal(notes[0].kind, 'note')
  assert.equal(notes[0].payload.role, 'update')

  ctx.sessionController.page = async () => ({ records: [], hasMore: false })
  const input = { role: 'user', content: [{ type: 'text', text: 'Open the new document.' }], source: { kind: 'user' } }
  const step = { agent: writer, step: 1, messages: [input], signal: AbortSignal.timeout(5_000) }
  const decide = (ctx.listeners.get('agent/pre-step') ?? [])
    .reduceRight((next, listener) => () => listener(step, next), async () => ({ kind: 'enter', messages: [input] }))
  const decision = await decide()
  const profile = decision.messages.find(message => message.source?.coordWorkId === fg.workId)
  assert.ok(profile)
  assert.ok(decision.messages.includes(input))
  assert.ok(decision.messages.indexOf(profile) < decision.messages.indexOf(input))
  assert.equal(profile.source.role, 'update')
  assert.equal(profile.source.silent, true)
  assert.match(textOf(profile.content), /Review the current document/)
  assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true }).length, 1)
  await emit('dm-b', 'user/message', { content: profile.content, source: profile.source })
  assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true }).length, 0)
})


test('#3204: unaddressed own-chat notes use foreground without redirecting explicit finished work', async (t) => {
  const { rt, agents } = await createRig(t)
  const { work: task } = rt.coordDb.createWork({
    botId: 'b', kind: 'task', status: 'done', sessionId: 'dm-b',
  })
  assert.equal(rt.coordDb.getWorkBySessionId('dm-b').workId, task.workId)
  assert.equal(rt.coordDb.getWorkBySessionId('dm-c'), undefined)
  const explicit = await rt.dispatchNote(task.workId, 'About the finished work')
  assert.equal(explicit.queuedInDb, false)
  assert.equal(rt.coordDb.getForegroundWork('b'), undefined)
  for (const botId of ['b', 'c']) {
    await rt.deliver({ toId: botId, text: 'For the next turn', role: 'note', wake: false })
    const fg = rt.coordDb.getForegroundWork(botId)
    assert.ok(fg)
    const notes = rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
    assert.equal(notes.length, 1)
    assert.equal(notes[0].kind, 'note')
    assert.match(notes[0].payload.renderedText, /For the next turn/)
    assert.equal(agents.get(rt.chatOf(botId)).calls.length, 0)
  }
  assert.equal(rt.coordDb.listInbox(task.workId, { unreadOnly: true }).length, 0)
})
