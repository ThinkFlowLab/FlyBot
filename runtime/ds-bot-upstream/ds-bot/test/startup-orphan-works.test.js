// Startup orphan & interrupted-work reconciliation (DS Bot v2 SQLite + DSH D2):
// interrupted or orphaned leaf works are recovered from D2 session logs when
// already completed, settled visibly back to their caller/parent when the target
// session or Bot is gone, and pruned of unreferenced result files — while paused,
// needs_verification, need_input, non-leaf, group room_work, live running,
// inbox-queued, question, approval, and secret-waiting works stay untouched.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as realDelay } from 'node:timers/promises'
import { after, test } from 'node:test'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

const tempHomes = []
after(() => {
  for (const dir of tempHomes) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
const tempHome = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempHomes.push(dir)
  return dir
}

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))

const settle = async (check, ms = 3000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), label)
}

const seedTeam = (over = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
    c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
    d: { id: 'd', name: 'Helper', role: 'Ops', sessionId: 'dm-d', createdAt: 4 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  views: {},
  prefs: {},
  revision: 0,
  ...over,
})

function startHost(t, { home: existingHome, team, inflight, agentSetup, attachments, logs = new Map() } = {}) {
  const ownsHome = existingHome === undefined
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-orphan-works-'))
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (inflight !== undefined) writeFileSync(join(home, 'inflight.json'), JSON.stringify(inflight))

  const ctx = fakeContext()
  const agents = new Map()
  const makeAgent = (id) => {
    const calls = []
    const inbox = {
      nextStep: [],
      nextTurn: [],
      prepend(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) return list.splice(at, 1).length === 1
        }
        return false
      },
    }
    const agent = {
      id,
      session: {
        id,
        requestHeader: () => undefined,
        snapshotEvents: () => (logs.get(id) ?? []).map((event, idx) => ({ seq: idx + 1, ...event })),
      },
      calls,
      status: 'idle',
      inbox,
      followup(message) { calls.push(['followup', message]); inbox.nextTurn.push(message) },
      steer(message) { calls.push(['steer', message]); inbox.nextStep.push(message) },
      inject(message) { calls.push(['inject', message]); inbox.nextStep.push(message) },
      cancel(cause) { calls.push(['cancel', cause]) },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agentSetup?.(id, agent)
    return agent
  }
  const agentOf = (id) => {
    if (!agents.has(id)) agents.set(id, makeAgent(id))
    return agents.get(id)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's-new' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async ({ address }) => {
        const sid = address?.sessionId ?? address?.childSessionId
        const records = (logs.get(sid) ?? []).map((event, idx) => ({ event: { seq: idx + 1, ...event } }))
        return { records, hasMore: false }
      },
      projections: async ({ sessionId }) => ({ asOfSeq: (logs.get(sessionId) ?? []).length }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const origGet = ctx.get
  ctx.get = key => {
    if (key === 'agents') return agents
    if (key === 'attachments' && attachments !== undefined) return attachments
    return origGet(key)
  }

  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  t.after(async () => {
    await ctx.dispose()
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return { home, ctx, rt, agents, agentOf, emit }
}

function seedCoord(home, fn) {
  const db = openCoordinationDb({ path: join(home, 'coordination.sqlite') })
  try {
    fn(db)
  } finally {
    db.close()
  }
}

test('restart skips answered legacy exchange shells but preserves unanswered delegations', async (t) => {
  const home = tempHome('ds-bot-legacy-exchange-shells-')
  const ledger = join(home, 'ledger')
  mkdirSync(ledger)
  const writeBook = (name, entries) => writeFileSync(join(ledger, `${name}.jsonl`), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  writeBook('pair-b-c', [
    { id: 'reply-pending', from: 'b', to: 'c', role: 'reply', replyTo: 'ex-pending', text: 'The pending reply body.' },
  ])

  const host = startHost(t, {
    home,
    team: seedTeam({
      exchanges: [
        { id: 'reply-empty', from: 'b', to: 'a', role: 'reply', replyTo: 'ex-empty', text: 'Done' },
      ],
      works: {
        'ex-empty': { id: 'ex-empty', from: 'a', to: 'b', at: 1000, open: [], results: [] },
        'ex-gone': { id: 'ex-gone', from: 'a', to: 'deleted-bot', at: 1001 },
        'ex-pending': { from: 'c', to: 'b', at: 1002, open: [], results: [] },
        'ex-unanswered': { from: 'c', to: 'b', at: 1003, open: [], results: [] },
        'w-real': { ref: 'W1', state: 'open', from: 'c', to: 'b', at: 1002, goal: 'Review a change', open: [], results: [] },
      },
    }),
  })
  await host.rt.adoptLiveWork()

  const db = host.rt.coordDb
  assert.equal(db.getWork('handoff:ex-gone'), undefined, 'a deleted recipient cannot reply even when its ledger is gone')
  assert.equal(db.getWork('handoff:ex-empty'), undefined, 'a recorded reply makes the shell stale')
  assert.equal(db.listWaits({ workId: 'fg:a', status: 'open' }).length, 0)
  assert.equal(db.listInbox('fg:a').length, 0)
  assert.deepEqual(host.agentOf('dm-a').calls, [])
  // The unconfirmed written reply is REPLAYED on startup: its bytes already exist in the
  // ledger, so the delegation completes through the coordDb-native delivery instead of
  // hanging `waiting` forever behind an open call nobody will ever close.
  assert.equal(db.getWork('handoff:ex-pending')?.status, 'done', 'an undelivered ledger reply completes the delegation on startup')
  assert.equal(db.getCall('call:ex-pending')?.status, 'done', 'the open call closes with the reply as its result')
  assert.equal(db.getCall('call:ex-pending')?.resultSummary, 'The pending reply body.')
  const fgInbox = db.listInbox('fg:c')
  assert.ok(fgInbox.some(msg => msg.kind === 'result' && msg.bodyPreview?.includes('The pending reply body.')), 'the reply text lands in the caller’s inbox')
  assert.equal(db.listWaits({ workId: 'fg:c', status: 'open' }).some(wait => wait.targetWorkId === 'handoff:ex-pending'), false, 'the caller’s wait resolves with the delivery')
  // The ledger gets its delivered mark so the replay never repeats.
  const ledgerLines = readFileSync(join(ledger, 'pair-b-c.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(ledgerLines.some(record => record.event === 'delivered' && record.id === 'reply-pending'), 'the ledger is marked delivered')
  // The caller still legitimately waits on the real delegation w-real here, so it is NOT
  // requeued yet — the result waits in its inbox for the normal required-wait path (the
  // dedicated wake case is covered by the replay regression test below).
  assert.equal(db.getWork('handoff:w-real')?.title, 'Review a change')
  assert.equal(db.getCall('call:w-real')?.status, 'open')
  // An unanswered legacy shell without any goal has nothing recoverable: it is dropped
  // silently rather than kept as an unfinishable waiting zombie or announced as restart work.
  const dropped = db.getWork('handoff:ex-unanswered')
  assert.ok(dropped === undefined || ['done', 'failed', 'stopped'].includes(dropped.status), `empty unanswered shell must not stay active, got ${dropped?.status}`)
  assert.equal(db.listWaits({ workId: 'fg:c', status: 'open' }).some(wait => wait.targetWorkId === 'handoff:ex-unanswered'), false)
  assert.equal(host.agentOf('dm-a').calls.length, 0, 'dropping an empty shell never wakes its caller')
})

test('restart actively replays an undelivered legacy ledger reply and wakes the caller instead of hanging forever', async (t) => {
  const home = tempHome('ds-bot-ledger-replay-')
  const ledger = join(home, 'ledger')
  mkdirSync(ledger)
  // The v1 crash window: the reply bytes were written to the pair ledger, but the host died
  // before the delivery finished — so the work is still waiting, the call is still open and
  // the caller's inbox is empty. Nothing schedulable remains because the late-answer path
  // only fires on a new turn-end that will never come.
  writeFileSync(join(ledger, 'pair-b-c.jsonl'), JSON.stringify({ id: 'reply-crash', from: 'b', to: 'c', role: 'reply', replyTo: 'ex-reply-crash', text: 'Recovered answer from Writer.' }) + '\n')

  const team = seedTeam({
    works: {
      'ex-reply-crash': { from: 'c', to: 'b', at: 1002, open: [], results: [] },
    },
  })
  const host = startHost(t, { home, team })
  await host.rt.adoptLiveWork()

  const db = host.rt.coordDb
  assert.equal(db.getWork('handoff:ex-reply-crash')?.status, 'done', 'the undelivered reply completes its delegation on startup')
  assert.equal(db.getCall('call:ex-reply-crash')?.status, 'done', 'the open call closes with the replayed reply')
  assert.equal(db.getCall('call:ex-reply-crash')?.resultSummary, 'Recovered answer from Writer.')
  assert.ok(db.listInbox('fg:c').some(msg => msg.kind === 'result' && msg.bodyPreview?.includes('Recovered answer from Writer.')), 'the reply lands in the caller’s inbox')
  assert.equal(db.listWaits({ workId: 'fg:c', status: 'open' }).length, 0, 'the caller’s wait resolves')

  // The caller was waiting on nothing else: it wakes and the replayed reply is delivered.
  await settle(() => host.agentOf('dm-c').calls.some(([kind]) => kind === 'followup'), 2000, 'the caller must wake for the replayed reply instead of hanging forever')
  const replayMsg = host.agentOf('dm-c').calls.find(([kind]) => kind === 'followup')[1]
  assert.match(textOf(replayMsg.content), /Recovered answer from Writer\./)

  // The ledger is marked delivered, so a crash-restart cycle never replays it twice.
  const ledgerLines = readFileSync(join(ledger, 'pair-b-c.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(ledgerLines.some(record => record.event === 'delivered' && record.id === 'reply-crash'), 'the ledger is marked delivered')
  // Consume the delivered turn so the restart below has nothing left to redeliver (an
  // unconsumed in-flight delivery legitimately redelivers at-least-once and is NOT a replay).
  host.emit('dm-c', 'turn/start', { turn: 2 })
  host.emit('dm-c', 'user/message', { content: replayMsg.content, source: replayMsg.source })
  host.emit('dm-c', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await realDelay(100)
  await host.ctx.dispose()
  const host2 = startHost(t, { home, team: seedTeam() })
  await host2.rt.adoptLiveWork()
  await realDelay(300)
  assert.equal(host2.rt.undeliveredReplyOf?.('b', 'c', 'ex-reply-crash'), undefined, 'the replayed reply reads as delivered')
  assert.equal(host2.agentOf('dm-c').calls.filter(([kind]) => kind === 'followup').length, 0, 'the replayed reply is never delivered twice')
})

test('startup invariant sweep heals a caller left waiting with zero open waits by a crash before the atomic repair', async (t) => {
  const home = tempHome('ds-bot-shell-crash-heal-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.createWork({
      workId: 'ex-crash-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-crash-shell',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-crash-shell', parentWorkId: 'fg:a', childWorkId: 'ex-crash-shell',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.parkWaiting('fg:a')
    // The crash window of the pre-atomic-drop implementation: the shell settle COMMITTED
    // (closing the caller's wait silently), the un-starving of the caller NEVER did. What
    // remains is the exact poisoned state: the caller is `waiting` with zero open waits.
    db.settleWork({
      workId: 'ex-crash-shell',
      outcome: 'stopped',
      force: true,
      notifyParents: false,
      summary: '',
      error: { code: 'coordination/empty_shell', message: 'Empty work shell dropped silently on restart' },
    })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(300)

  // The invariant sweep repairs the poisoned caller: a foreground work with nothing unread
  // yields back to idle — never stuck in waiting, never ghost-dispatched.
  const fg = host.rt.coordDb.getWork('fg:a')
  assert.ok(fg !== undefined && fg.status !== 'waiting', `no work may sit in waiting with zero open waits, got ${fg?.status}`)
  assert.equal(fg.status, 'idle')
  assert.equal(host.agentOf('dm-a').calls.length, 0, 'a caller with nothing pending is never ghost-dispatched')
  assert.equal(host.agentOf('dm-b').calls.length, 0)

  // A non-foreground caller in the same poisoned state is requeued instead of idled: it is
  // itself a delegation stage that must finish and report upstream.
  const home2 = tempHome('ds-bot-shell-crash-heal-delegation-')
  seedCoord(home2, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    db.createWork({
      workId: 'w-mid-caller', workRef: 'W5', botId: 'b', kind: 'task', logicalAddress: 'task:w-mid-caller',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b', title: 'Real middle stage',
    })
    db.createCall({
      callId: 'c_w-mid-caller', parentWorkId: 'fg:a', childWorkId: 'w-mid-caller',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.createWork({
      workId: 'ex-crash-shell2', botId: 'c', kind: 'task', logicalAddress: 'task:ex-crash-shell2',
      status: 'waiting', parentWorkId: 'w-mid-caller', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_ex-crash-shell2', parentWorkId: 'w-mid-caller', childWorkId: 'ex-crash-shell2',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:w-mid-caller',
    })
    db.settleWork({
      workId: 'ex-crash-shell2',
      outcome: 'stopped',
      force: true,
      notifyParents: false,
      summary: '',
      error: { code: 'coordination/empty_shell', message: 'Empty work shell dropped silently on restart' },
    })
  })

  const host2 = startHost(t, { home: home2, team: seedTeam() })
  await host2.rt.adoptLiveWork()
  const mid = host2.rt.coordDb.getWork('w-mid-caller')
  assert.ok(mid !== undefined && mid.status !== 'waiting', `a poisoned delegation stage must never stay waiting on nothing, got ${mid?.status}`)
  assert.ok(['queued', 'running'].includes(mid.status), `the delegation stage is requeued to finish upstream, got ${mid.status}`)
})

test('an evidence-less queued shell chain collapses instead of staying alive for a ghost claim', async (t) => {
  const home = tempHome('ds-bot-queued-shell-chain-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    db.createWork({
      workId: 'ex-outer-queued', botId: 'b', kind: 'task', logicalAddress: 'task:ex-outer-queued',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-outer-queued', parentWorkId: 'fg:a', childWorkId: 'ex-outer-queued',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    // The inner shell is bare but QUEUED: before the fix it counted as "in flight", so the
    // whole chain stayed alive and the scheduler could claim a contentless ghost turn.
    db.createWork({
      workId: 'ex-inner-queued', botId: 'c', kind: 'task', logicalAddress: 'task:ex-inner-queued',
      status: 'queued', parentWorkId: 'ex-outer-queued', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_ex-inner-queued', parentWorkId: 'ex-outer-queued', childWorkId: 'ex-inner-queued',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:ex-outer-queued',
    })
    db.parkWaiting('fg:a')
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(300)

  assert.equal(host.rt.coordDb.getWork('ex-inner-queued')?.status, 'stopped', 'the queued empty shell is dropped')
  assert.equal(host.rt.coordDb.getWork('ex-outer-queued')?.status, 'stopped', 'the outer empty shell collapses with it')
  assert.equal(host.agentOf('dm-c').calls.length, 0, 'the queued shell is never ghost-claimed')
  assert.equal(host.agentOf('dm-b').calls.length, 0, 'the outer shell is never ghost-dispatched')
  const fg = host.rt.coordDb.getWork('fg:a')
  assert.ok(fg !== undefined && fg.status === 'idle', `the chain caller is un-starved to idle, got ${fg?.status}`)
})

test('fixed-point shell classification sees real children beyond the first 1000 rows and never silently stops their chain', async (t) => {
  const home = tempHome('ds-bot-shell-window-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    // The middle stage is intentionally BARE apart from its outgoing delegation: no title,
    // no ref, no inbox content — only its real child makes it a delegation stage. The leaf
    // is the OLDEST active row: 1100 filler rows (paused, so the sweep never touches them)
    // push it far beyond row 1000 in `updated_at DESC` order, while the middle stage is
    // re-touched last so it lands inside the first rows. Any truncated fixed-point window
    // drops the leaf off the back and the middle stage suddenly looks bare.
    db.createWork({
      workId: 'aa-real-mid', botId: 'b', kind: 'task', logicalAddress: 'task:aa-real-mid',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createWork({
      workId: 'zz-real-leaf', botId: 'c', kind: 'task', logicalAddress: 'task:zz-real-leaf',
      status: 'queued', parentWorkId: 'aa-real-mid', sessionId: 'dm-c', title: 'Real leaf work',
    })
    db.createCall({
      callId: 'c_aa-real-mid', parentWorkId: 'fg:a', childWorkId: 'aa-real-mid',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.createCall({
      callId: 'c_zz-real-leaf', parentWorkId: 'aa-real-mid', childWorkId: 'zz-real-leaf',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:aa-real-mid',
      initialMessage: { dedupKey: 'req-zz-real-leaf', bodyPreview: 'Leaf', payload: { text: 'Leaf', role: 'request' } },
    })
    db.transaction(() => {
      for (let i = 0; i < 1100; i += 1) {
        db.createWork({
          workId: `zz-filler-${String(i).padStart(4, '0')}`, botId: 'c', kind: 'task',
          logicalAddress: `task:zz-filler-${i}`, status: 'paused', sessionId: 'dm-c',
        })
      }
    })
    // Re-touching the middle stage makes it the newest row (ties break toward 'aa-*' too),
    // so it is inside any window while its leaf is out of it.
    db.rebindSession('aa-real-mid', 'dm-b')
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(400)

  // The middle stage survives: its real child exists beyond row 1000 and must still count.
  const mid = host.rt.coordDb.getWork('aa-real-mid')
  assert.ok(mid !== undefined && !['done', 'failed', 'stopped'].includes(mid.status), `the middle stage must never be silently stopped, got ${mid?.status}`)
  assert.equal(host.rt.coordDb.getCall('c_zz-real-leaf')?.status, 'open', 'the delegation chain stays intact')
  const leaf = host.rt.coordDb.getWork('zz-real-leaf')
  assert.ok(leaf !== undefined && !['done', 'failed', 'stopped'].includes(leaf.status), `the real leaf survives, got ${leaf?.status}`)
})

test('an interrupted empty work shell is dropped silently instead of requeued into a ghost turn or restart notice', async (t) => {
  const home = tempHome('ds-bot-empty-shell-running-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    // A shell keyed by a Bot-to-Bot exchange id: no goal, no inbox content, nothing in flight,
    // no delivery evidence — the host died before a single byte ever moved for it, leaving a
    // bare 'running' row behind.
    db.createWork({
      workId: 'ex-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-shell',
      status: 'running', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-shell', parentWorkId: 'fg:a', childWorkId: 'ex-shell',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()

  const shell = host.rt.coordDb.getWork('ex-shell')
  assert.ok(shell !== undefined && shell.status === 'stopped', `empty shell must be dropped silently, got ${shell?.status}`)

  // Give the scheduler every chance to misfire: no ghost followup may reach the callee
  // and nothing may reach the caller either.
  await realDelay(300)
  assert.equal(host.agentOf('dm-b').calls.length, 0, 'the empty shell must never dispatch a ghost turn to its target')
  assert.equal(host.agentOf('dm-a').calls.length, 0, 'the caller must never hear about a shell that carried nothing')
  assert.equal(host.rt.coordDb.claimReady?.() ?? null, null, 'no ready work should remain queued behind the shell')
})

test('a queued empty work shell is never ghost-dispatched as "(continue work)" across restart', async (t) => {
  const home = tempHome('ds-bot-empty-shell-queued-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.createWork({
      workId: 'ex-queued-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-queued-shell',
      status: 'queued', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-queued-shell', parentWorkId: 'fg:a', childWorkId: 'ex-queued-shell',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    // A real delegation beside the shell: it must still be dispatched normally.
    db.createWork({
      workId: 'w-real2', workRef: 'W2', botId: 'b', kind: 'task', logicalAddress: 'task:w-real2',
      status: 'queued', parentWorkId: 'fg:a', sessionId: 'dm-b', title: 'Real work',
    })
    db.createCall({
      callId: 'c_w-real2', parentWorkId: 'fg:a', childWorkId: 'w-real2',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
      initialMessage: { dedupKey: 'req-w-real2', bodyPreview: 'Real work', payload: { text: 'Real work', role: 'request' } },
    })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await settle(() => host.agentOf('dm-b').calls.some(([kind]) => kind === 'followup'), 2000, 'the real delegation must still be dispatched')

  const deliveries = host.agentOf('dm-b').calls.filter(([kind]) => kind === 'followup')
  assert.equal(deliveries.length, 1, 'exactly the real delegation is dispatched')
  assert.equal(deliveries[0][1].source.coordWorkId, 'w-real2')
  const shell = host.rt.coordDb.getWork('ex-queued-shell')
  assert.ok(shell !== undefined && shell.status === 'stopped', `queued empty shell must be dropped silently, got ${shell?.status}`)
  assert.equal(host.agentOf('dm-a').calls.length, 0, 'the caller never hears about the empty shell')
})

test('a waiting foreground parent of a dropped shell wakes for its sibling real child result, or idles with nothing pending', async (t) => {
  const home = tempHome('ds-bot-shell-unstarve-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    // The real sibling child already finished before the restart: settling it while the
    // shell call is still open leaves its result unread in fg:a's inbox (never woken,
    // because the shell wait keeps openRequiredWaits above zero).
    db.createWork({
      workId: 'w-sibling', workRef: 'W2', botId: 'b', kind: 'task', logicalAddress: 'task:w-sibling',
      status: 'idle', parentWorkId: 'fg:a', sessionId: 'dm-b', title: 'Real sibling',
    })
    db.createWork({
      workId: 'ex-sibling-shell', botId: 'c', kind: 'task', logicalAddress: 'task:ex-sibling-shell',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_w-sibling', parentWorkId: 'fg:a', childWorkId: 'w-sibling',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.createCall({
      callId: 'c_ex-sibling-shell', parentWorkId: 'fg:a', childWorkId: 'ex-sibling-shell',
      callerBotId: 'a', calleeBotId: 'c', returnAddress: 'foreground:a',
    })
    db.settleWork({ workId: 'w-sibling', outcome: 'done', force: true, summary: 'Sibling result delivered.' })
    db.parkWaiting('fg:a')
    // A second Bot's foreground work waits ONLY on a shell: with nothing unread anywhere,
    // it must yield back to idle, never dispatch a ghost turn.
    db.ensureForegroundWork({ botId: 'd', workId: 'fg:d', logicalAddress: 'foreground:d', sessionId: 'dm-d' })
    db.createWork({
      workId: 'ex-lone-shell', botId: 'c', kind: 'task', logicalAddress: 'task:ex-lone-shell',
      status: 'waiting', parentWorkId: 'fg:d', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_ex-lone-shell', parentWorkId: 'fg:d', childWorkId: 'ex-lone-shell',
      callerBotId: 'd', calleeBotId: 'c', returnAddress: 'foreground:d',
    })
    db.parkWaiting('fg:d')
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()

  // The shell closes, the last open wait on fg:a is gone, and its unread sibling result
  // is real content it has never seen: fg:a is requeued and the result is delivered.
  assert.equal(host.rt.coordDb.getWork('ex-sibling-shell')?.status, 'stopped')
  await settle(() => host.agentOf('dm-a').calls.some(([kind]) => kind === 'followup'), 2000, 'the unread sibling result must reach the un-starved parent')
  const msg = host.agentOf('dm-a').calls.find(([kind]) => kind === 'followup')[1]
  assert.match(textOf(msg.content), /Sibling result delivered\./)
  assert.notEqual(host.rt.coordDb.getWork('fg:a')?.status, 'waiting', 'fg:a must never sit in waiting with zero open waits')

  // The lone-shell caller has nothing unread anywhere: it idles instead of ghost-turning.
  assert.equal(host.rt.coordDb.getWork('ex-lone-shell')?.status, 'stopped')
  assert.equal(host.rt.coordDb.getWork('fg:d')?.status, 'idle', 'a foreground caller with nothing pending yields back to idle')
  await realDelay(250)
  assert.equal(host.agentOf('dm-d').calls.length, 0, 'a caller with nothing pending is never ghost-dispatched')
})

test('an open ask directed at a work protects it from the empty-shell sweep', async (t) => {
  const home = tempHome('ds-bot-shell-asked-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    // The shell itself is bare: no goal, no content, nothing in flight — except one open
    // question its caller is still waiting for an answer to.
    db.createWork({
      workId: 'ex-asked-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-asked-shell',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-asked-shell', parentWorkId: 'fg:a', childWorkId: 'ex-asked-shell',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.addWait({
      waitId: 'wt_asked',
      workId: 'fg:a',
      kind: 'ask',
      targetId: 'legacy_ask:ex-asked',
      targetWorkId: 'ex-asked-shell',
      meta: { question: 'Still waiting on the answer' },
    })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(250)

  const shell = host.rt.coordDb.getWork('ex-asked-shell')
  assert.ok(shell !== undefined && !['done', 'failed', 'stopped'].includes(shell.status), `a work with an open incoming ask must survive the sweep, got ${shell?.status}`)
  assert.equal(host.rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).some(wait => wait.targetWorkId === 'ex-asked-shell'), true, 'the caller question stays open')
})

test('a child shell of a non-foreground parent is never dropped, and nested shells collapse without deadlocking their chain', async (t) => {
  const home = tempHome('ds-bot-shell-chains-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    // A real delegation stage (non-foreground, waits on its own child shell): the bare
    // child under it is a delegation stage, not bookkeeping, so it is never dropped.
    db.createWork({
      workId: 'w-stage', workRef: 'W7', botId: 'b', kind: 'task', logicalAddress: 'task:w-stage',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b', title: 'Real stage',
    })
    db.createCall({
      callId: 'c_w-stage', parentWorkId: 'fg:a', childWorkId: 'w-stage',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
      initialMessage: { dedupKey: 'req-stage', bodyPreview: 'Real stage', payload: { text: 'Real stage', role: 'request' } },
    })
    db.createWork({
      workId: 'w-stage-child', botId: 'c', kind: 'task', logicalAddress: 'task:w-stage-child',
      status: 'waiting', parentWorkId: 'w-stage', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_w-stage-child', parentWorkId: 'w-stage', childWorkId: 'w-stage-child',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:w-stage',
    })
    // A chain of two bare bookkeeping shells nested under the foreground work, migration-shaped:
    // outer shell -> inner shell. Both must collapse in the fixed-point sweep, and the chain
    // above them must never deadlock in `waiting` with zero open waits.
    db.ensureForegroundWork({ botId: 'd', workId: 'fg:d2', logicalAddress: 'foreground:d', sessionId: 'dm-d' })
    db.createWork({
      workId: 'ex-outer-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-outer-shell',
      status: 'waiting', parentWorkId: 'fg:d2', sessionId: 'dm-b',
    })
    db.createWork({
      workId: 'ex-inner-shell', botId: 'c', kind: 'task', logicalAddress: 'task:ex-inner-shell',
      status: 'waiting', parentWorkId: 'ex-outer-shell', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_ex-outer-shell', parentWorkId: 'fg:d2', childWorkId: 'ex-outer-shell',
      callerBotId: 'd', calleeBotId: 'b', returnAddress: 'foreground:d',
    })
    db.createCall({
      callId: 'c_ex-inner-shell', parentWorkId: 'ex-outer-shell', childWorkId: 'ex-inner-shell',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:ex-outer-shell',
    })
    db.parkWaiting('fg:d2')
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(250)

  // (c) The child of the real non-foreground stage is a delegation stage: never dropped,
  // and its parent keeps waiting on it.
  const stageChild = host.rt.coordDb.getWork('w-stage-child')
  assert.ok(stageChild !== undefined && !['done', 'failed', 'stopped'].includes(stageChild.status), `a child of a non-foreground parent must survive, got ${stageChild?.status}`)
  const stage = host.rt.coordDb.getWork('w-stage')
  assert.ok(stage !== undefined && !['done', 'failed', 'stopped'].includes(stage.status), 'the real stage is never dropped either')
  assert.equal(host.rt.coordDb.getCall('c_w-stage-child')?.status, 'open', 'the delegation chain stays intact')
  // The stage may legitimately be running (its own unread request is being dispatched) or
  // waiting on its child — the one thing it must never do is wait on nothing.
  if (stage.status === 'waiting') {
    assert.ok(host.rt.coordDb.listWaits({ workId: 'w-stage', status: 'open' }).length > 0, 'a waiting stage always waits on something')
  }

  // Nested bare shells both collapse in the sweep's fixed-point pass.
  assert.equal(host.rt.coordDb.getWork('ex-inner-shell')?.status, 'stopped', 'the inner nested shell is dropped')
  assert.equal(host.rt.coordDb.getWork('ex-outer-shell')?.status, 'stopped', 'the outer nested shell collapses once its child is gone')

  // The foreground caller of the nested chain is un-starved: idle (nothing pending), never
  // stuck in waiting, never ghost-dispatched.
  const fd = host.rt.coordDb.getWork('fg:d2')
  assert.ok(fd !== undefined && fd.status !== 'waiting', `no work may sit in waiting with zero open waits, got ${fd?.status}`)
  assert.equal(host.agentOf('dm-d').calls.length, 0, 'a caller with nothing pending is never ghost-dispatched')
  // dm-b may receive exactly ONE delivery: the real stage's own initial request, which is
  // genuine content. Nothing contentless may ever be dispatched beside it.
  const bCalls = host.agentOf('dm-b').calls.filter(([kind]) => kind === 'followup')
  assert.ok(bCalls.length <= 1, `at most the real stage's request reaches dm-b, got ${bCalls.length}`)
  if (bCalls.length === 1) assert.equal(bCalls[0][1].source.coordWorkId, 'w-stage', 'only the real stage dispatches')
  // The chain-protected bare child is a migration-shaped delegation stage waiting on
  // nothing: the invariant sweep requeues it to finish upstream, so dm-c may receive at
  // most its own continuation — never anything for the collapsed shells.
  const cCalls = host.agentOf('dm-c').calls.filter(([kind]) => kind === 'followup')
  assert.ok(cCalls.length <= 1, `at most the delegation stage's continuation reaches dm-c, got ${cCalls.length}`)
  if (cCalls.length === 1) assert.equal(cCalls[0][1].source.coordWorkId, 'w-stage-child', 'only the surviving delegation stage may dispatch to dm-c')
})

test('a work whose delivery evidence was cleared by reconciliation is requeued, never dropped as a shell', async (t) => {
  const home = tempHome('ds-bot-shell-evidence-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    // A bare row EXCEPT for its in-flight delivery: the host died mid-attempt. The D2 log
    // knows nothing of it (the harness session page is empty -> not_found), so
    // reconciliation clears `active_delivery_key` and requeues the work. Judging emptiness
    // only AFTER that clearing would mistake it for a shell and silently drop real work.
    db.createWork({
      workId: 'w-evidence', botId: 'b', kind: 'task', logicalAddress: 'task:w-evidence',
      status: 'queued', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_w-evidence', parentWorkId: 'fg:a', childWorkId: 'w-evidence',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    const claim = db.claimReady({ workId: 'w-evidence' })
    db.beginDeliveryAttempt({ workId: 'w-evidence', claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, idempotencyKey: 'dk-evidence', sessionId: 'dm-b' })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()

  const work = host.rt.coordDb.getWork('w-evidence')
  assert.ok(work !== undefined && !['done', 'failed', 'stopped'].includes(work.status), `evidence-bearing work must never be dropped as a shell, got ${work?.status}`)
  // Reconciliation requeues the unstarted delivery; the scheduler may already have claimed
  // it into `running` by the time we look — both are legitimate post-requeue states.
  assert.ok(['queued', 'running'].includes(work.status), `reconciliation requeues the unstarted delivery, got ${work.status}`)
  assert.equal(work.error?.code === 'coordination/empty_shell', false)
})

test('empty inflight: orphan leaf work settles visibly, wakes parent without killing parent, frees result files and upstreamOf', async (t) => {
  const home = tempHome('ds-bot-orphan-leaf-')
  const resultsDir = join(home, 'handoff-results')
  mkdirSync(resultsDir, { recursive: true })
  const pinnedFile = join(resultsDir, 'w-sub-old.txt')
  writeFileSync(pinnedFile, 'x'.repeat(2500))

  // Seed a parent work (`w-parent`, a -> b) waiting on an interrupted leaf work (`w-leaf`, b -> c)
  // whose target session is gone (`sessionId: null`, no active session).
  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.createWork({
      workId: 'w-parent', workRef: 'W1', botId: 'b', kind: 'task',
      logicalAddress: 'task:w-parent', status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_w-parent', parentWorkId: 'fg:a', childWorkId: 'w-parent',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.createWork({
      workId: 'w-leaf', workRef: 'W42', botId: 'c', kind: 'task',
      logicalAddress: 'task:w-leaf', status: 'idle', parentWorkId: 'w-parent',
    })
    db.createCall({
      callId: 'c_w-leaf', parentWorkId: 'w-parent', childWorkId: 'w-leaf',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:w-parent',
      initialMessage: { dedupKey: 'req-w-leaf', bodyPreview: 'Review PR', payload: { text: 'Review PR', role: 'request' } },
    })
    const claim = db.claimReady({ workId: 'w-leaf' })
    db.beginDeliveryAttempt({ workId: 'w-leaf', claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, idempotencyKey: 'dk-w-leaf' })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()

  const leaf = host.rt.coordDb.getWork('w-leaf')
  const parent = host.rt.coordDb.getWork('w-parent')
  assert.equal(leaf.status, 'failed', 'orphan leaf work with missing session settles as failed')
  assert.equal(leaf.error?.code, 'coordination/session_missing')
  assert.ok(parent !== undefined && !['done', 'failed', 'stopped'].includes(parent.status), 'woken parent work must NOT be killed')
  assert.equal(host.rt.waitsWork('w-parent'), false, 'parent wait list cleared')

  const calls = host.rt.coordDb.listCalls({ parentWorkId: 'w-parent' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].status, 'failed')

  await settle(() => host.agentOf('dm-b').calls.some(([kind]) => kind === 'followup'), 2000, 'parent owner receives visible wakeup')
  const deliveries = host.agentOf('dm-b').calls.filter(([kind]) => kind === 'followup')
  assert.equal(deliveries.length, 1, 'parent owner receives visible wakeup once')
  const msg = deliveries[0][1]
  assert.equal(msg.source.coordWorkId, 'w-parent')

  // Cycle-detection upstream graph is unblocked once orphan leaf settles.
  assert.equal(host.rt.upstreamOf(['w-leaf']).size, 0, 'upstreamOf unblocked for w-leaf')

  // Startup orphan handoff-results sweep prunes unreferenced result files.
  await settle(() => !existsSync(pinnedFile), 2000, 'unreferenced handoff-results file is pruned')
})

test('empty inflight: orphan leaf work with existing D2 completed log recovers cleanly instead of abandoning', async (t) => {
  const home = tempHome('ds-bot-orphan-ledger-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.createWork({
      workId: 'w-parent', workRef: 'W1', botId: 'b', kind: 'task',
      logicalAddress: 'task:w-parent', status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_w-parent', parentWorkId: 'fg:a', childWorkId: 'w-parent',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.createWork({
      workId: 'w-nested', workRef: 'W7', botId: 'c', kind: 'task',
      logicalAddress: 'task:w-nested', status: 'idle', parentWorkId: 'w-parent', sessionId: 'dm-c',
    })
    db.createCall({
      callId: 'c_w-nested', parentWorkId: 'w-parent', childWorkId: 'w-nested',
      callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:w-parent',
      initialMessage: { dedupKey: 'req-w-nested', bodyPreview: 'Audit', payload: { text: 'Audit', role: 'request' } },
    })
    const cNested = db.claimReady({ workId: 'w-nested' })
    db.beginDeliveryAttempt({ workId: 'w-nested', claimToken: cNested.claimToken, throughSeq: cNested.claimedInboxSeq, idempotencyKey: 'dk-nested', sessionId: 'dm-c' })

    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    db.createWork({
      workId: 'w-top-answered', workRef: 'W8', botId: 'd', kind: 'task',
      logicalAddress: 'task:w-top-answered', status: 'idle', parentWorkId: 'fg:c', sessionId: 'dm-d',
    })
    db.createCall({
      callId: 'c_w-top-answered', parentWorkId: 'fg:c', childWorkId: 'w-top-answered',
      callerBotId: 'c', calleeBotId: 'd', returnAddress: 'foreground:c',
      initialMessage: { dedupKey: 'req-w-top', bodyPreview: 'Top check', payload: { text: 'Top check', role: 'request' } },
    })
    const cTop = db.claimReady({ workId: 'w-top-answered' })
    db.beginDeliveryAttempt({ workId: 'w-top-answered', claimToken: cTop.claimToken, throughSeq: cTop.claimedInboxSeq, idempotencyKey: 'dk-top', sessionId: 'dm-d' })
  })

  const logs = new Map([
    ['dm-c', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'dk-nested', role: 'request' }, content: [{ type: 'text', text: 'Audit' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Verified audit report from Reviewer.' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
    ['dm-d', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'dk-top', role: 'request' }, content: [{ type: 'text', text: 'Top check' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Already completed top-level answer.' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
  ])

  const host2 = startHost(t, { home, team: seedTeam(), logs })
  await host2.rt.adoptLiveWork()

  assert.equal(host2.rt.coordDb.getWork('w-nested').status, 'done', 'nested leaf closed via D2 log recovery')
  assert.equal(host2.rt.coordDb.getWork('w-top-answered').status, 'done', 'top-level answered leaf closed via D2 log recovery')
  assert.equal(host2.agentOf('dm-d').calls.length, 0, 'completed worker dm-d must not be re-run')

  // Parent work stays open and receives the genuine recovered reply text.
  const parent = host2.rt.coordDb.getWork('w-parent')
  assert.ok(parent !== undefined && !['done', 'failed', 'stopped'].includes(parent.status))
  assert.equal(host2.rt.coordDb.listCalls({ parentWorkId: 'w-parent' })[0].resultSummary, 'Verified audit report from Reviewer.')

  await settle(() => host2.agentOf('dm-b').calls.length === 1 && host2.agentOf('dm-c').calls.length === 1)
  const bMsg = host2.agentOf('dm-b').calls[0][1]
  const cMsg = host2.agentOf('dm-c').calls[0][1]
  assert.match(textOf(bMsg.content), /Verified audit report from Reviewer\./)
  assert.match(textOf(cMsg.content), /Already completed top-level answer\./)
  // Mark both delivered replies consumed so a subsequent restart has nothing left to deliver.
  host2.emit('dm-b', 'turn/start', { turn: 2 })
  host2.emit('dm-b', 'user/message', { content: bMsg.content, source: bMsg.source })
  host2.emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  host2.emit('dm-c', 'turn/start', { turn: 2 })
  host2.emit('dm-c', 'user/message', { content: cMsg.content, source: cMsg.source })
  host2.emit('dm-c', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await host2.ctx.dispose()

  // Subsequent restart must not duplicate already-settled works.
  const host3 = startHost(t, { home, team: seedTeam(), logs })
  await host3.rt.adoptLiveWork()
  assert.equal(host3.agentOf('dm-c').calls.length, 0)
  assert.equal(host3.agentOf('dm-d').calls.length, 0)
})

test('empty inflight: top-level orphan leaf notifies its foreground caller visibly while legacy task:* parent is retired', async (t) => {
  const home = tempHome('ds-bot-orphan-bg-')
  const team = seedTeam({
    bots: {
      a: {
        id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1,
        tasks: [{ id: 'task-1', title: 'Audit', sessionId: 'a-task-1', status: 'waiting_work', createdAt: 100, updatedAt: 100 }],
      },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
    },
  })

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.createWork({
      workId: 'task:task-1', botId: 'a', kind: 'task', logicalAddress: 'task:task-1',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'a-task-1',
    })
    // Top-level orphan work owned by b with missing session.
    db.createWork({
      workId: 'w-top', workRef: 'W9', botId: 'b', kind: 'task', logicalAddress: 'task:w-top',
      status: 'idle', parentWorkId: 'fg:a',
    })
    db.createCall({
      callId: 'c_w-top', parentWorkId: 'fg:a', childWorkId: 'w-top',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
      initialMessage: { dedupKey: 'req-w-top', bodyPreview: 'Top work', payload: { text: 'Top work', role: 'request' } },
    })
    const c1 = db.claimReady({ workId: 'w-top' })
    db.beginDeliveryAttempt({ workId: 'w-top', claimToken: c1.claimToken, throughSeq: c1.claimedInboxSeq, idempotencyKey: 'dk-w-top' })
  })

  const host = startHost(t, { home, team })
  await host.rt.adoptLiveWork()
  await settle(() => host.agentOf('dm-a').calls.length > 0)

  assert.equal(host.rt.coordDb.getWork('w-top').status, 'failed')
  assert.equal(host.rt.coordDb.getWork('task:task-1').status, 'stopped')
  assert.equal(host.rt.botOf('a').tasks[0].retired, true)

  const fgMsg = host.agentOf('dm-a').calls.find(([kind]) => kind === 'followup')?.[1]
  assert.ok(fgMsg, 'foreground caller notified of orphaned top-level work')
  assert.equal(fgMsg.source.coordWorkId, 'fg:a')
})

test('strict conservatism: never aborts paused, needs_verification, need_input, non-leaf, group room_work, live running, queued inbox, question, approval, or secret works', async (t) => {
  const home = tempHome('ds-bot-orphan-strict-')
  const team = seedTeam({
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
      d: { id: 'd', name: 'Helper', role: 'Ops', sessionId: 'dm-d', createdAt: 4 },
      e: { id: 'e', name: 'RunningBot', role: 'Run', sessionId: 'dm-e', createdAt: 5 },
      f: { id: 'f', name: 'InboxBot', role: 'Inbox', sessionId: 'dm-f', createdAt: 6 },
      g: { id: 'g', name: 'QuestionBot', role: 'Ask', sessionId: 'dm-g', createdAt: 7 },
      h: { id: 'h', name: 'ApprovalBot', role: 'Appr', sessionId: 'dm-h', createdAt: 8 },
      i: { id: 'i', name: 'SecretBot', role: 'Sec', sessionId: 'dm-i', createdAt: 9 },
    },
    rooms: { r1: { id: 'r1', name: 'DevRoom', members: ['a', 'b'], sessions: { a: 'r1-a', b: 'r1-b' }, createdAt: 1 } },
  })

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    // 1) paused
    db.createWork({ workId: 'w-paused', botId: 'c', kind: 'task', logicalAddress: 'task:w-paused', status: 'paused', sessionId: 'dm-c' })
    // 2) needs_verification
    db.createWork({ workId: 'w-verify', botId: 'c', kind: 'task', logicalAddress: 'task:w-verify', status: 'needs_verification', sessionId: 'dm-c' })
    // 3) need_input (open ask wait)
    db.createWork({ workId: 'w-need-input', botId: 'c', kind: 'task', logicalAddress: 'task:w-need-input', status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-c' })
    db.addWait({ waitId: 'wt-ask-1', workId: 'w-need-input', kind: 'ask', targetId: 'ask:1', targetWorkId: 'fg:a' })
    // 4) non-leaf (waiting on open child call)
    db.createWork({ workId: 'w-non-leaf', botId: 'c', kind: 'task', logicalAddress: 'task:w-non-leaf', status: 'waiting', sessionId: 'dm-c' })
    db.createCall({ callId: 'c-non-leaf', parentWorkId: 'w-non-leaf', childWorkId: 'w-paused', callerBotId: 'c', calleeBotId: 'c', returnAddress: 'task:w-non-leaf' })
    // 5) group room_work with open child wait
    db.createWork({ workId: 'w-room', botId: 'b', kind: 'room_work', originKind: 'group', roomId: 'r1', logicalAddress: 'room:r1:b', status: 'waiting', sessionId: 'r1-b', meta: { kind: 'room_call' } })
    db.addWait({ waitId: 'wt-room-1', workId: 'w-room', kind: 'call', targetId: 'sub-room-call', targetWorkId: 'w-paused' })
    // 6) live running agent (D2 status: 'running')
    db.createWork({ workId: 'w-live-agent', botId: 'e', kind: 'task', logicalAddress: 'task:w-live-agent', status: 'idle', sessionId: 'dm-e' })
    db.receiveMessage({ workId: 'w-live-agent', kind: 'request', dedupKey: 'k-live', bodyPreview: 'run', payload: { text: 'run' } })
    const cLive = db.claimReady({ workId: 'w-live-agent' })
    db.beginDeliveryAttempt({ workId: 'w-live-agent', claimToken: cLive.claimToken, throughSeq: cLive.claimedInboxSeq, idempotencyKey: 'dk-live', sessionId: 'dm-e' })
    // 7) queued in DSH inbox (D2 status: 'queued')
    db.createWork({ workId: 'w-inbox', botId: 'f', kind: 'task', logicalAddress: 'task:w-inbox', status: 'idle', sessionId: 'dm-f' })
    db.receiveMessage({ workId: 'w-inbox', kind: 'request', dedupKey: 'k-inbox', bodyPreview: 'pending', payload: { text: 'pending' } })
    const cInbox = db.claimReady({ workId: 'w-inbox' })
    db.beginDeliveryAttempt({ workId: 'w-inbox', claimToken: cInbox.claimToken, throughSeq: cInbox.claimedInboxSeq, idempotencyKey: 'dk-inbox', sessionId: 'dm-f' })
    // 8) user_question wait
    db.createWork({ workId: 'w-question', botId: 'g', kind: 'task', logicalAddress: 'task:w-question', status: 'waiting', sessionId: 'dm-g' })
    db.addWait({ waitId: 'wt-q-1', workId: 'w-question', kind: 'user_question', targetId: 'question:dm-g' })
    // 9) approval wait
    db.createWork({ workId: 'w-approval', botId: 'h', kind: 'task', logicalAddress: 'task:w-approval', status: 'waiting', sessionId: 'dm-h' })
    db.addWait({ waitId: 'wt-a-1', workId: 'w-approval', kind: 'approval', targetId: 'approval:dm-h' })
    // 10) secret wait
    db.createWork({ workId: 'w-secret', botId: 'i', kind: 'task', logicalAddress: 'task:w-secret', status: 'waiting', sessionId: 'dm-i' })
    db.addWait({ waitId: 'wt-s-1', workId: 'w-secret', kind: 'secret', targetId: 'secret:s1' })
    // 11) genuinely orphaned interrupted work (missing session)
    db.createWork({ workId: 'w-true-orphan', workRef: 'W99', botId: 'd', kind: 'task', logicalAddress: 'task:w-true-orphan', status: 'idle', parentWorkId: 'fg:a' })
    db.createCall({
      callId: 'c-orphan', parentWorkId: 'fg:a', childWorkId: 'w-true-orphan',
      callerBotId: 'a', calleeBotId: 'd', returnAddress: 'foreground:a',
      initialMessage: { dedupKey: 'k-orphan', bodyPreview: 'orphan', payload: { text: 'orphan' } },
    })
    const cOrph = db.claimReady({ workId: 'w-true-orphan' })
    db.beginDeliveryAttempt({ workId: 'w-true-orphan', claimToken: cOrph.claimToken, throughSeq: cOrph.claimedInboxSeq, idempotencyKey: 'dk-orphan' })
  })

  const logs = new Map([
    ['dm-e', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'dk-live', role: 'request' }, content: [{ type: 'text', text: 'run' }] } },
    ]],
  ])

  const host = startHost(t, {
    home,
    team,
    logs,
    agentSetup(id, agent) {
      if (id === 'dm-e') agent.status = 'running'
      if (id === 'dm-f') {
        agent.inbox.nextTurn.push({
          id: 'msg-inbox-1',
          source: { kind: SOURCE_KIND, idempotencyKey: 'dk-inbox', exchangeId: 'w-inbox', role: 'request' },
          content: [{ type: 'text', text: 'pending' }],
        })
      }
    },
  })
  // Pre-register live agents so D2 observes dm-e as running and dm-f as queued in inbox.
  host.agentOf('dm-e')
  host.agentOf('dm-f')

  await host.rt.adoptLiveWork()

  assert.equal(host.rt.coordDb.getWork('w-true-orphan').status, 'failed', 'genuinely orphaned leaf work is settled')
  for (const protectedId of [
    'w-paused', 'w-verify', 'w-need-input', 'w-non-leaf', 'w-room',
    'w-live-agent', 'w-inbox', 'w-question', 'w-approval', 'w-secret',
  ]) {
    const w = host.rt.coordDb.getWork(protectedId)
    assert.ok(w !== undefined && !['done', 'failed', 'stopped'].includes(w.status), `protected work ${protectedId} must remain non-terminal (got ${w?.status})`)
  }
})

test('non-empty inflight: legacy inflight.json migration protects live running work via D2 while settling lost orphan work', async (t) => {
  const home = tempHome('ds-bot-orphan-inflight-')
  const team = seedTeam({
    works: {
      'w-resumed': { from: 'a', to: 'b', toSession: 'dm-b', name: 'Writer', ref: 'W10', state: 'open', open: [], results: [], at: 1000 },
      'w-orphan': { from: 'd', to: 'c', name: 'Reviewer', ref: 'W11', state: 'open', open: [], results: [], at: 1001 },
    },
  })
  const inflight = {
    turns: {
      'dm-b': {
        botId: 'b',
        turn: 1,
        startedAt: 1000,
        trigger: { kind: SOURCE_KIND, exchangeId: 'w-resumed', from: 'a', role: 'request', workRef: 'W10' },
      },
    },
    queued: {},
    silent: {},
  }
  const logs = new Map([
    ['dm-b', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: '[Work #W10 from Chief]\nDo task' }], source: { kind: SOURCE_KIND, exchangeId: 'w-resumed', from: 'a', role: 'request', workRef: 'W10' } } },
    ]],
  ])

  const host = startHost(t, {
    home,
    team,
    inflight,
    logs,
    agentSetup(id, agent) {
      if (id === 'dm-b') agent.status = 'running'
    },
  })
  host.agentOf('dm-b')
  await host.rt.adoptLiveWork()

  // Legacy inflight.json migrated once and renamed to inflight.json.migrated.
  assert.equal(existsSync(join(home, 'inflight.json')), false, 'legacy inflight.json must be renamed after migration')
  assert.equal(existsSync(join(home, 'inflight.json.migrated')), true, 'backup inflight.json.migrated created')

  // Live running work on dm-b stays active (adopted, never aborted or re-dispatched).
  const resumed = host.rt.coordDb.getWork('fg:b')
  assert.equal(resumed.status, 'running', 'live running work stays adopted')
  assert.equal(host.agentOf('dm-b').calls.length, 0, 'live running turn must not be duplicated')

  // Unrelated legacy work `w-orphan` carries a user-facing work reference (`ref: 'W11'`):
  // it is real work, never an empty shell, so its missing session settles visibly as failed
  // and its caller (Helper) is woken exactly once with the outcome.
  await settle(() => host.rt.coordDb.getWork('handoff:w-orphan')?.status === 'failed' && host.agentOf('dm-d').calls.length >= 1, 2000, 'ref-bearing orphan work settles visibly as failed')
  await realDelay(250)
  const dCalls = host.agentOf('dm-d').calls.filter(([kind]) => kind === 'followup')
  assert.equal(dCalls.length, 1, 'the caller is told about the failed orphan work exactly once')
})

test('reconcileLostWorks protects living Bots across part switches while abandoning works whose target Bot or group was deleted', async (t) => {
  const home = tempHome('ds-bot-orphan-lost-')
  const team = seedTeam({
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
      i: {
        id: 'i', name: 'SwitchBot', role: 'Switch', sessionId: 'dm-i-2',
        segments: [{ sessionId: 'dm-i-1', endedAt: 100 }],
        createdAt: 3,
      },
    },
  })

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.createWork({ workId: 'w-sw-state', workRef: 'W30', botId: 'i', kind: 'task', logicalAddress: 'task:w-sw-state', status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-i-2' })
    db.receiveMessage({ workId: 'w-sw-state', kind: 'request', dedupKey: 'req-w-sw', bodyPreview: 'Real content', payload: { text: 'Real content', role: 'request' }, wake: false })
    db.createWork({ workId: 'w-gone-bot', workRef: 'W32', botId: 'deleted-helper', kind: 'task', logicalAddress: 'task:w-gone-bot', status: 'waiting', parentWorkId: 'fg:a' })
    db.receiveMessage({ workId: 'w-gone-bot', kind: 'request', dedupKey: 'req-w-gone', bodyPreview: 'Gone content', payload: { text: 'Gone content', role: 'request' }, wake: false })
    db.createCall({ callId: 'c-gone-bot', parentWorkId: 'fg:a', childWorkId: 'w-gone-bot', callerBotId: 'a', calleeBotId: 'deleted-helper', returnAddress: 'foreground:a' })
    db.createWork({ workId: 'w-gone-room', workRef: 'W33', botId: 'a', kind: 'room_work', roomId: 'r-deleted', logicalAddress: 'room:r-deleted:a', status: 'waiting', parentWorkId: 'fg:a' })
  })

  const host = startHost(t, { home, team })
  await host.rt.adoptLiveWork()

  await settle(() => host.rt.coordDb.getWork('w-gone-bot')?.status === 'stopped'
    && host.rt.coordDb.getWork('w-gone-room')?.status === 'stopped')

  // The work is genuinely starved by design here (waiting with unread content and zero
  // required waits): the startup invariant sweep requeues it so the unread request is
  // consumed instead of sitting forever. What matters is reconcileLostWorks never abandons
  // it — it stays live and is never terminal.
  assert.ok(['waiting', 'queued', 'running'].includes(host.rt.coordDb.getWork('w-sw-state')?.status), `living Bot work across part switch stays untouched, got ${host.rt.coordDb.getWork('w-sw-state')?.status}`)
  assert.equal(host.rt.coordDb.getWork('w-gone-bot')?.status, 'stopped', 'work targeting deleted Bot settles as stopped')
  assert.equal(host.rt.coordDb.getWork('w-gone-room')?.status, 'stopped', 'work targeting deleted group settles as stopped')
})

test('multi-child D2 recovery delivers EVERY child reply for the same parent, skips already-settled duplicates, and clears parent waits', async (t) => {
  const home = tempHome('ds-bot-orphan-multi-child-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.createWork({
      workId: 'w-parent', workRef: 'W1', botId: 'b', kind: 'task',
      logicalAddress: 'task:w-parent', status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_w-parent', parentWorkId: 'fg:a', childWorkId: 'w-parent',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })

    for (const [id, ref, botId, sid, key] of [
      ['w-1', 'W2', 'c', 'dm-c', 'dk-w1'],
      ['w-2', 'W3', 'd', 'dm-d', 'dk-w2'],
      ['w-3-done', 'W4', 'c', 'dm-c-old', 'dk-w3'],
    ]) {
      db.createWork({ workId: id, workRef: ref, botId, kind: 'task', logicalAddress: `task:${id}`, status: 'idle', parentWorkId: 'w-parent', sessionId: sid })
      db.createCall({
        callId: `c_${id}`, parentWorkId: 'w-parent', childWorkId: id,
        callerBotId: 'b', calleeBotId: botId, returnAddress: 'task:w-parent',
        initialMessage: { dedupKey: `req-${id}`, bodyPreview: id, payload: { text: id, role: 'request' } },
      })
      const clm = db.claimReady({ workId: id })
      db.beginDeliveryAttempt({ workId: id, claimToken: clm.claimToken, throughSeq: clm.claimedInboxSeq, idempotencyKey: key, sessionId: sid })
    }
    // w-3-done already settled and its inbox message was already read before crash!
    db.settleWork({ workId: 'w-3-done', outcome: 'done', force: true, summary: 'Already handled earlier.' })
    const parentInbox = db.listInbox('w-parent', { unreadOnly: true })
    if (parentInbox.length > 0) db.ackInbox('w-parent', parentInbox.at(-1).seq)
  })

  const logs = new Map([
    ['dm-c', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'dk-w1', role: 'request' }, content: [{ type: 'text', text: 'w-1' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'First sibling answer.' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
    ['dm-d', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'dk-w2', role: 'request' }, content: [{ type: 'text', text: 'w-2' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Second sibling answer.' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]],
  ])

  const host2 = startHost(t, { home, team: seedTeam(), logs })
  await host2.rt.adoptLiveWork()

  assert.equal(host2.rt.coordDb.getWork('w-1').status, 'done')
  assert.equal(host2.rt.coordDb.getWork('w-2').status, 'done')
  assert.equal(host2.rt.coordDb.getWork('w-3-done').status, 'done')
  assert.equal(host2.rt.waitsWork('w-parent'), false, 'parent waits clear cleanly once all sibling children settle')

  await settle(() => host2.agentOf('dm-b').calls.length >= 1)
  const bBody = host2.agentOf('dm-b').calls.map(([, msg]) => textOf(msg.content)).join('\n')
  assert.match(bBody, /First sibling answer\./, 'w-1 reply must be delivered')
  assert.match(bBody, /Second sibling answer\./, 'w-2 reply must be delivered')
  assert.doesNotMatch(bBody, /Already handled earlier\./, 'already-acknowledged w-3-done must not be duplicated')
})

test('a caller-repair failure rolls the whole empty-shell drop back atomically instead of committing a partial settle', async (t) => {
  const home = tempHome('ds-bot-shell-repair-rollback-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    // A bare shell whose caller genuinely waits on it: the drop's transaction settles the
    // child AND un-starves the caller atomically, so a repair failure must erase both.
    db.createWork({
      workId: 'ex-repair-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-repair-shell',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-repair-shell', parentWorkId: 'fg:a', childWorkId: 'ex-repair-shell',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.parkWaiting('fg:a')
  })

  const host = startHost(t, { home, team: seedTeam() })
  // Fault injection: the caller repair itself fails mid-transaction. The repair error must
  // propagate out of the shell drop so SQLite rolls the settle, the wait close and the
  // repair back together — committing the child as `stopped` while the caller stays
  // `waiting` with zero open waits is exactly the permanent deadlock this guards.
  // (`refreshCoordDb` would replace the handle at adopt time, so it is stubbed for this
  // host only — the database file and its handle are exactly the same either way.)
  const realDb = host.rt.coordDb
  host.rt.refreshCoordDb = () => realDb
  const realUnstarve = realDb.unstarveWaitingWork.bind(realDb)
  let injected = 0
  host.rt.coordDb = new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'unstarveWaitingWork') {
        return (workId, options) => {
          if (options?.reason === 'empty_shell_dropped') {
            injected += 1
            throw Object.assign(new Error('injected repair failure'), { code: 'coordination/injected' })
          }
          return realUnstarve(workId, options)
        }
      }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  await host.rt.adoptLiveWork()
  await realDelay(300)

  assert.ok(injected > 0, 'the fault injection fired inside the shell drop')
  // Nothing committed: the child is not settled, its call and the caller's wait stay open,
  // and the caller keeps waiting on it — the whole transaction rolled back atomically.
  const shell = realDb.getWork('ex-repair-shell')
  assert.ok(shell !== undefined && !['done', 'failed', 'stopped'].includes(shell.status), `a failed caller repair must roll the settle back, got ${shell?.status}`)
  assert.equal(realDb.getCall('c_ex-repair-shell')?.status, 'open', 'the caller’s call stays open')
  assert.equal(realDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 1, 'the caller’s wait stays open')
  // Nothing about the caller or the call half-committed: the only legitimate aftermath is
  // the startup invariant sweep re-deriving a repair for the still-open chain (it may
  // requeue the surviving shell so the delegation can finish upstream — the exact behavior
  // a pre-atomic-drop crash database heals with). What must NEVER happen is the partial
  // state itself: a `stopped` child beside a `waiting` caller with zero open waits.
  const callers = realDb.getWork('fg:a')
  assert.ok(callers !== undefined, 'the caller survives')
  if (callers.status === 'waiting') {
    assert.ok(realDb.listWaits({ workId: 'fg:a', status: 'open' }).length > 0, 'a waiting caller always waits on something — never starved by a partial commit')
  }
})

test('an open user_question beyond the first 20 open call waits protects a work from the empty-shell sweep', async (t) => {
  const home = tempHome('ds-bot-shell-wait-window-')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    // The work is bare EXCEPT for one open user_question — sitting behind 20 OPEN `call`
    // waits (all pointing to bare empty child shells). Any scan limited to the first 20 open
    // waits sees only `call` bookkeeping and misses the 21st open user_question, misjudging
    // live engagement as a bare shell and silently cancelling the user's question.
    db.createWork({
      workId: 'ex-question-shell', botId: 'b', kind: 'task', logicalAddress: 'task:ex-question-shell',
      status: 'waiting', parentWorkId: 'fg:a', sessionId: 'dm-b',
    })
    db.createCall({
      callId: 'c_ex-question-shell', parentWorkId: 'fg:a', childWorkId: 'ex-question-shell',
      callerBotId: 'a', calleeBotId: 'b', returnAddress: 'foreground:a',
    })
    db.parkWaiting('ex-question-shell')
    for (let i = 0; i < 20; i += 1) {
      const childId = `ex-empty-sub-${i}`
      db.createWork({
        workId: childId, botId: 'c', kind: 'task', logicalAddress: `task:${childId}`,
        status: 'waiting', parentWorkId: 'ex-question-shell', sessionId: 'dm-c',
      })
      db.createCall({
        callId: `c_empty_sub_${i}`, parentWorkId: 'ex-question-shell', childWorkId: childId,
        callerBotId: 'b', calleeBotId: 'c', returnAddress: 'task:ex-question-shell',
      })
    }
    db.addWait({
      waitId: 'wt_live_question',
      workId: 'ex-question-shell',
      kind: 'user_question',
      targetId: 'question:live-21',
      meta: { question: 'Which format should the report use?' },
    })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(250)

  const work = host.rt.coordDb.getWork('ex-question-shell')
  assert.ok(work !== undefined && !['done', 'failed', 'stopped'].includes(work.status), `a work with an open question must survive the sweep, got ${work?.status}`)
  assert.equal(host.rt.coordDb.listWaits({ workId: 'ex-question-shell', status: 'open' }).some(wait => wait.kind === 'user_question' && wait.targetId === 'question:live-21'), true, 'the open question is never cancelled behind a row cutoff')
  assert.equal(host.rt.coordDb.getCall('c_ex-question-shell')?.status, 'open', 'the caller’s call stays open')
})

test('a delivered reply mark missing after a settle-time crash is reconciled on the next boot', async (t) => {
  const home = tempHome('ds-bot-ledger-reconcile-')
  const ledger = join(home, 'ledger')
  mkdirSync(ledger)
  writeFileSync(join(ledger, 'pair-b-c.jsonl'), JSON.stringify({ id: 'reply-reconcile', from: 'b', to: 'c', role: 'reply', replyTo: 'ex-reconcile', text: 'Reconciled answer from Writer.' }) + '\n')

  const team = seedTeam({
    works: {
      'ex-reconcile': { from: 'c', to: 'b', at: 1002, open: [], results: [] },
    },
  })
  // First boot: the migration imports the delegation and the replay settles it as done —
  // the exact moment the v2 crash window opens (SQLite durable, ledger mark pending).
  const host1 = startHost(t, { home, team })
  await host1.rt.adoptLiveWork()
  assert.equal(host1.rt.coordDb.getWork('handoff:ex-reconcile')?.status, 'done', 'boot 1 replays and settles the delegation')
  // Consume the delivered turn so boot 2 has nothing left to redeliver: an unconsumed
  // in-flight delivery legitimately redelivers at-least-once and is NOT re-delivery.
  await settle(() => host1.agentOf('dm-c').calls.some(([kind]) => kind === 'followup'), 2000, 'boot 1 delivers the replayed reply')
  const deliveredMsg = host1.agentOf('dm-c').calls.find(([kind]) => kind === 'followup')[1]
  host1.emit('dm-c', 'turn/start', { turn: 2 })
  host1.emit('dm-c', 'user/message', { content: deliveredMsg.content, source: deliveredMsg.source })
  host1.emit('dm-c', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await realDelay(100)
  await host1.ctx.dispose()

  // The ledger mark DID land on boot 1. Rewriting the book without its delivered record
  // simulates the crash between the SQLite settle and the ledger flush byte-for-byte.
  {
    const bookPath = join(ledger, 'pair-b-c.jsonl')
    const lines = readFileSync(bookPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(lines.some(record => record.event === 'delivered' && record.id === 'reply-reconcile'), 'boot 1 confirms the replayed reply')
    writeFileSync(bookPath, lines.filter(record => record.event !== 'delivered').map(line => JSON.stringify(line)).join('\n') + '\n')
  }

  // Second boot: the migration is long done and the work is already terminal, so the
  // active-work replay never looks at it again. Without reconciliation the unconfirmed
  // ledger entry would disagree with reality forever.
  const host2 = startHost(t, { home, team: seedTeam() })
  await host2.rt.adoptLiveWork()
  await realDelay(300)

  const ledgerLines = readFileSync(join(ledger, 'pair-b-c.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(ledgerLines.some(record => record.event === 'delivered' && record.id === 'reply-reconcile'), 'the missing delivered mark is written on the next boot')
  assert.equal(host2.rt.undeliveredReplyOf?.('b', 'c', 'ex-reconcile'), undefined, 'the reconciled reply reads as delivered')
  // Reconciliation only confirms bookkeeping: nothing is re-settled or re-delivered.
  assert.equal(host2.rt.coordDb.getWork('handoff:ex-reconcile')?.status, 'done', 'the already-settled work stays exactly as it was')
  assert.equal(host2.agentOf('dm-c').calls.length, 0, 'reconciliation never re-delivers the reply')
  assert.equal(host2.agentOf('dm-b').calls.length, 0)
})

test('a legacy long reply replays its file attachments intact instead of dropping them', async (t) => {
  const home = tempHome('ds-bot-ledger-long-replay-')
  const ledger = join(home, 'ledger')
  mkdirSync(ledger)
  const attachments = fakeAttachments()
  // A long legacy reply: the ledger `text` is only the preview telling the caller to read
  // the attachment, whose ref sits in `files`. Replaying just the text would deliver a
  // truncated preview as if it were the whole answer.
  const wholeBody = `The long answer from Writer.\n${'Detailed analysis. '.repeat(400)}`
  const file = await attachments.saveFile({ data: new TextEncoder().encode(wholeBody), name: 'Answer from Writer.txt' })
  const preview = `[A long message: ${wholeBody.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.]\n${wholeBody.slice(0, 1000)}…`
  writeFileSync(join(ledger, 'pair-b-c.jsonl'), JSON.stringify({
    id: 'reply-long', from: 'b', to: 'c', role: 'reply', replyTo: 'ex-long-replay',
    text: preview, length: wholeBody.length, files: [file],
  }) + '\n')

  const team = seedTeam({
    works: {
      'ex-long-replay': { from: 'c', to: 'b', at: 1002, open: [], results: [] },
    },
  })
  const host = startHost(t, { home, team, attachments })
  await host.rt.adoptLiveWork()

  const db = host.rt.coordDb
  assert.equal(db.getWork('handoff:ex-long-replay')?.status, 'done', 'the undelivered long reply completes its delegation on startup')
  // The result payload carries the attachments exactly as the live delivery path does.
  const resultMsg = db.listInbox('fg:c').find(msg => msg.kind === 'result' && msg.bodyPreview?.includes('A long message'))
  assert.ok(resultMsg !== undefined, 'the reply lands in the caller’s inbox')
  assert.deepEqual(resultMsg.payload?.files, [file], 'the file attachments ride the result payload intact')
  assert.equal(resultMsg.payload?.length, wholeBody.length, 'the original length is preserved')

  // The caller wakes and the dispatch message carries the file content blocks — the
  // attachment survives end to end, not just in bookkeeping.
  await settle(() => host.agentOf('dm-c').calls.some(([kind]) => kind === 'followup'), 2000, 'the caller must wake for the replayed reply')
  const replayMsg = host.agentOf('dm-c').calls.find(([kind]) => kind === 'followup')[1]
  const fileBlocks = (Array.isArray(replayMsg.content) ? replayMsg.content : []).filter(block => block?.type === 'file')
  assert.deepEqual(fileBlocks.map(block => block.attachment), [file], 'the caller receives the attachment intact')
  assert.match(textOf(replayMsg.content), /A long message/, 'the preview text is delivered with it')

  // And the file content itself is the WHOLE reply, readable back through the attachment.
  const decoder = new TextDecoder()
  let readBack = ''
  for await (const chunk of attachments.readFileStream(file)) readBack += decoder.decode(chunk, { stream: true })
  readBack += decoder.decode()
  assert.equal(readBack, wholeBody, 'the attachment holds the complete long reply')
})

test('a cancelled legacy delegation with an unsent ledger reply is never falsely marked delivered on restart', async (t) => {
  const home = tempHome('ds-bot-cancelled-ledger-')
  const ledger = join(home, 'ledger')
  mkdirSync(ledger)
  const pairFile = join(ledger, 'pair-b-c.jsonl')
  writeFileSync(pairFile, JSON.stringify({ id: 'reply-unsent', from: 'b', to: 'c', role: 'reply', replyTo: 'ex-cancelled', text: 'Never sent to caller.' }) + '\n')

  seedCoord(home, (db) => {
    db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
    db.ensureForegroundWork({ botId: 'b', workId: 'fg:b', logicalAddress: 'foreground:b', sessionId: 'dm-b' })
    db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'dm-c' })
    db.createWork({
      workId: 'handoff:ex-cancelled', botId: 'b', kind: 'task', logicalAddress: 'task:ex-cancelled',
      status: 'waiting', parentWorkId: 'fg:c', sessionId: 'dm-b',
      meta: { migratedFrom: 'state.works', legacyWorkId: 'ex-cancelled' },
    })
    db.createCall({
      callId: 'c_ex-cancelled', parentWorkId: 'fg:c', childWorkId: 'handoff:ex-cancelled',
      callerBotId: 'c', calleeBotId: 'b', returnAddress: 'foreground:c',
    })
    db.settleWork({ workId: 'handoff:ex-cancelled', outcome: 'stopped', force: true, notifyParents: false })
  })

  const host = startHost(t, { home, team: seedTeam() })
  await host.rt.adoptLiveWork()
  await realDelay(150)

  const lines = readFileSync(pairFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.some(entry => entry.role === 'delivered' && entry.replyTo === 'ex-cancelled'), false, 'cancelled delegation must never receive a false delivered mark')
  assert.ok(host.rt.undeliveredReplyOf('b', 'c', 'ex-cancelled') !== undefined, 'unsent ledger reply stays unconfirmed')
})
