// Regression for #1656: a delegated work interrupted mid-turn (TRANSPORT) after tool
// execution enters `needs_verification`. Before the fix the caller was never told and
// status reporting pretended everything was fine — the user had to poke the team to
// discover the interruption. The fix (without touching fail-closed semantics):
//  1. the caller receives exactly one interruption notice with the work ref, a summary
//     of completed tools, and the actionable path (cancel_work + delegate_work afresh);
//  2. `statusOf` reports delegated held works as interrupted/awaiting verification
//     instead of "waiting for the user" or "still working";
//  3. foreground works, normal long turns, and fail-closed `needs_verification` stay
//     exactly as before.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const settle = async (check, ms = 6000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(15)
  assert.ok(check(), label)
}

async function createRig(t, { retryInitialMs = 40, reconcileIntervalMs = 200 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-1656-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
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
      followup(msg) {
        calls.push(['followup', msg])
        inbox.append('next-turn', msg)
      },
      steer(msg) {
        calls.push(['steer', msg])
        inbox.append('next-step', msg)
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

  for (const sid of ['dm-a', 'dm-b']) makeAgent(sid)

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
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  ctx.connection.fetch.register = () => () => {}

  const rt = createRuntime(ctx, { home })
  rt.schedulerRetryInitialMs = retryInitialMs
  rt.schedulerReconcileIntervalMs = reconcileIntervalMs
  await rt.load()

  const emit = async (sessionId, type, data = {}) => {
    const agent = agents.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(agent.session, event)
    }
  }

  const delegate = (args, fromSessionId = 'dm-a') => {
    const fn = rt.teamTools.find(item => item.name === 'delegate_work')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId: `call-${Math.random()}`, name: 'delegate_work', signal: AbortSignal.timeout(10_000) })
  }

  t.after(async () => {
    await ctx.dispose()
    try { rt.coordDb?.close?.() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  return { home, ctx, rt, agents, emit, delegate }
}

// Drives Writer through a turn for its first delivery, runs one tool, then fails the
// turn mid-flight the way a dropped connection does.
async function failWriterTurnAfterTool(rig, { turn = 1, failure } = {}) {
  const writer = rig.agents.get('dm-b')
  const opening = writer.calls.find(([kind]) => kind === 'followup')?.[1]
  assert.ok(opening, 'writer must have received the first delivery')
  await rig.emit('dm-b', 'turn/start', { turn })
  await rig.emit('dm-b', 'user/message', { content: opening.content, source: opening.source, message: opening })
  await rig.emit('dm-b', 'tool/call', { name: 'bash', callId: 'tc-1', arguments: { command: 'make report' } })
  await rig.emit('dm-b', 'tool/result', { name: 'bash', callId: 'tc-1', isError: false, message: { source: { toolName: 'bash' } } })
  await rig.emit('dm-b', 'turn/end', {
    turn,
    reason: { kind: 'error', error: failure ?? { code: 'TRANSPORT', message: 'network socket closed mid-turn' } },
  })
}

const firstWorkInbox = (rt, workId, { kind } = {}) =>
  rt.coordDb.listInbox(workId, { unreadOnly: false, includeNotes: true, limit: 50 })
    .filter(row => kind === undefined || row.kind === kind)

test('#1656: interrupted delegated work notifies the caller exactly once with actionable detail', async (t) => {
  const rig = await createRig(t)

  await rig.delegate({ to: 'Writer', goal: 'Slow task A', when: 'now' })
  const workA = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(workA, 'work A created')
  const parentWork = rig.rt.coordDb.listWorks({ botId: 'a', activeOnly: true }).find(w => w.kind === 'foreground')
  assert.ok(parentWork, 'caller foreground work exists')

  // TRANSPORT mid-turn AFTER a tool executed -> fail-closed needs_verification.
  await failWriterTurnAfterTool(rig)
  await settle(() => rig.rt.coordDb.getWork(workA.workId).status === 'needs_verification', 6000, 'work A must enter needs_verification')

  // The caller must receive exactly one interruption notice in its work inbox…
  await settle(() => firstWorkInbox(rig.rt, parentWork.workId, { kind: 'result' })
    .some(row => typeof row.payload?.renderedText === 'string' && /interrupt/i.test(row.payload.renderedText)),
    4000, 'caller must receive an interruption notice')
  const notices = firstWorkInbox(rig.rt, parentWork.workId, { kind: 'result' })
    .filter(row => typeof row.payload?.renderedText === 'string' && /interrupt/i.test(row.payload.renderedText))
  assert.equal(notices.length, 1, 'exactly one notice, no repeated spam')
  const text = notices[0].payload.renderedText
  assert.match(text, new RegExp(workA.workRef ?? workA.workId), 'notice names the work')
  assert.match(text, /bash/, 'notice summarizes executed tools')
  assert.match(text, /cancel_work/, 'notice gives the cancel action')
  assert.match(text, /delegate_work/, 'notice gives the re-delegate action')

  // …and it must not auto-settle, auto-retry, or send a second notice later.
  await realDelay(500)
  assert.equal(rig.rt.coordDb.getWork(workA.workId).status, 'needs_verification', 'fail-closed hold preserved')
  assert.equal(
    firstWorkInbox(rig.rt, parentWork.workId, { kind: 'result' }).filter(row => /interrupt/i.test(row.payload?.renderedText ?? '')).length,
    1,
    'still exactly one notice',
  )
})

test('#1656: statusOf reports interrupted delegated work as needing verification, not waiting for the user or still working', async (t) => {
  const rig = await createRig(t)

  await rig.delegate({ to: 'Writer', goal: 'Slow task A', when: 'now' })
  const workA = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')

  await failWriterTurnAfterTool(rig)
  await settle(() => rig.rt.coordDb.getWork(workA.workId).status === 'needs_verification', 6000, 'work A must enter needs_verification')

  const status = rig.rt.statusOf('b')
  assert.doesNotMatch(status, /working/i, 'must never claim it is still working')
  assert.doesNotMatch(status, /waiting for the user/i, 'delegated work is not waiting for the user')
  assert.match(status, /interrupt|verification|verify/i, 'status must say interrupted / awaiting verification')

  // A foreground (user-facing) held work keeps the generic cancel-oriented wording:
  // it is the user's own work, so no caller-needs-to-decide hint applies. Assert per line,
  // because the same Bot still owns the interrupted delegation from above.
  const fg = rig.rt.coordDb.ensureForegroundWork({ botId: 'b', sessionId: 'dm-b' }).work
  rig.rt.coordDb.pauseWork(fg.workId, { status: 'needs_verification', reason: 'delivery_history_truncated' })
  const fgStatus = rig.rt.statusOf('b')
  const fgRef = String(fg.workRef ?? fg.workId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(
    fgStatus,
    new RegExp(`paused work ${fgRef} \\([^)]*cancel_work`),
    'foreground held work keeps the user-facing cancel hint',
  )
  assert.doesNotMatch(
    fgStatus,
    new RegExp(`interrupted work ${fgRef}`),
    'foreground held work must not read as interrupted delegation',
  )
})

test('#1656: normal long turns and clean completions are never flagged as interrupted', async (t) => {
  const rig = await createRig(t)

  await rig.delegate({ to: 'Writer', goal: 'Slow task A', when: 'now' })
  const workA = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')

  // A healthy turn completing after a tool call settles done — no notice, no verification hold.
  const writer = rig.agents.get('dm-b')
  const opening = writer.calls.find(([kind]) => kind === 'followup')?.[1]
  await rig.emit('dm-b', 'turn/start', { turn: 1 })
  await rig.emit('dm-b', 'user/message', { content: opening.content, source: opening.source, message: opening })
  await rig.emit('dm-b', 'tool/call', { name: 'bash', callId: 'tc-1', arguments: { command: 'make report' } })
  await rig.emit('dm-b', 'tool/result', { name: 'bash', callId: 'tc-1', isError: false, message: { source: { toolName: 'bash' } } })
  await rig.emit('dm-b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Report finished.' }] } })
  await rig.emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => rig.rt.coordDb.getWork(workA.workId).status === 'done', 6000, 'work A must settle done')

  const parentWork = rig.rt.coordDb.listWorks({ botId: 'a', activeOnly: true }).find(w => w.kind === 'foreground')
  await realDelay(300)
  const notices = firstWorkInbox(rig.rt, parentWork.workId, { kind: 'result' })
    .filter(row => /interrupt/i.test(row.payload?.renderedText ?? ''))
  assert.equal(notices.length, 0, 'no interruption notice for a healthy completion')
})
