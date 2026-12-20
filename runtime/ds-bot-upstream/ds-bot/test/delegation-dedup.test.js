// Regression tests for #2551 (the same task admitted through several entry points starts
// parallel executors) and #2359 (a peer message to a busy Bot is turned into a background
// executor which re-runs the same side effects).
//
// The fix is admission dedup inside the coordination ledger: delegations carry a normalized
// goal key plus external-reference claim keys in the work's meta, and admission refuses a
// second active executor for the same goal or overlapping claims — merging the content as a
// revision into the single running execution instead of spawning a parallel one.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { extractClaimKeys, normalizeGoalKey, stripLeadingMentions } from '../src/host/handoffs.js'
import { fakeContext } from './fake-ctx.js'

const makeTeam = (over = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    b: { id: 'b', name: 'Helper', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'dm-c', createdAt: 3 },
    ...over.bots,
  },
  rooms: over.rooms ?? {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: over.works ?? {},
  questions: {},
  views: {},
  prefs: over.prefs ?? {},
  revision: 0,
})

async function startEnv({ team = makeTeam(), forkImpl, resolveAgentImpl } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const agentMap = new Map()
  const prompts = []
  const forkedCalls = []
  const createdSessions = []
  const deliveries = []
  let seqId = 0

  const makeAgent = (id) => {
    const events = []
    const followups = []
    const injected = []
    const cancelled = []
    const session = {
      id,
      header: { cwd: workDir },
      events,
      _appending: false,
      requestHeader: () => undefined,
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
        if (session._appending) throw new Error('session append cannot reenter while another append is being published')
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
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      inbox,
      send: (msg, target = 'next-turn') => { inbox.append(target, msg) },
      followup: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject: (msg) => { injected.push(msg) },
      cancel: (cause) => cancelled.push(cause),
      followups,
      injected,
      cancelled,
    }
    agentMap.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async ({ title, cwd }) => {
        const sessionId = `ses-${++seqId}`
        createdSessions.push({ sessionId, title, cwd })
        makeAgent(sessionId)
        return { sessionId }
      },
      fork: async (opts) => {
        forkedCalls.push(opts)
        if (forkImpl !== undefined) {
          return forkImpl(opts, () => {
            const sessionId = `fork-${++seqId}`
            makeAgent(sessionId)
            return sessionId
          })
        }
        const sessionId = `fork-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => {
        if (resolveAgentImpl !== undefined) return resolveAgentImpl(sessionId, () => agentMap.get(sessionId) ?? makeAgent(sessionId))
        return { agent: agentMap.get(sessionId) ?? makeAgent(sessionId) }
      },
      selectModel: async () => {},
      prompt: async (req) => { prompts.push(req) },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  ctx.connection.fetch.register = () => () => {}
  Object.assign(ctx, { get: name => (name === 'agents' ? agentMap : origGet(name)) })

  const rt = createRuntime(ctx, { home })
  await rt.load()
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    deliveries.push(opts)
    return origDeliver(opts)
  }

  const tool = name => rt.teamTools.find(item => item.name === name)
  const emit = async (sessionId, type, data = {}) => {
    const agent = agentMap.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    agent.session._appending = true
    try {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) await listener(agent.session, event)
      }
    } finally {
      agent.session._appending = false
    }
    if (type === 'agent/inbox/spliced') {
      for (const message of data.inserted ?? []) {
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      }
    }
    await new Promise(r => setTimeout(r, 0))
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  return { home, ctx, rt, agentMap, prompts, forkedCalls, createdSessions, deliveries, tool, emit, stop }
}

const execOf = (agent, callId = 'c1') => ({ agent, callId, name: 'delegate_work', signal: AbortSignal.timeout(10_000) })

const activeNonFgWorks = rt => rt.coordDb.listWorks({ activeOnly: true, limit: 5000 }).filter(w => w.kind !== 'foreground')

// Marks Helper (b) busy in its foreground chat the way #2359 describes: a running turn
// with tool activity, so peer delegations go to a `bot-handoff` background task.
async function makeHelperBusy(env) {
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'tool/call', { callId: 'tc-fg', name: 'bash', arguments: '{}' })
}

test('normalizeGoalKey and extractClaimKeys key one task across entry-point phrasings', () => {
  assert.equal(normalizeGoalKey('  Clean  up   the stale branches  '), 'clean up the stale branches')
  assert.equal(normalizeGoalKey('Clean up the stale branches'), 'clean up the stale branches')
  assert.equal(normalizeGoalKey(''), undefined)
  assert.equal(normalizeGoalKey(undefined), undefined)
  assert.deepEqual(extractClaimKeys('Fix the failures in #2551 first'), ['#2551'])
  assert.deepEqual(extractClaimKeys('Look at Fei-Craft/DS-Bot#2359 and close #2400'), ['fei-craft/ds-bot#2359', '#2400'])
  assert.deepEqual(extractClaimKeys('See https://github.com/Fei-Craft/DS-Bot/issues/2359 for details'), ['fei-craft/ds-bot#2359'])
  assert.equal(stripLeadingMentions('@Helper Clean up the branches'), 'Clean up the branches')
  assert.equal(stripLeadingMentions('@Helper, @Tester: run the suite'), 'run the suite')
  assert.equal(stripLeadingMentions('No mention here'), 'No mention here')
})

test('#2551: the exact same goal delegated twice to a busy Bot starts ONE executor; the repeat merges as a revision', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  const first = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  assert.match(first, /Delegated work #W1 to Helper/)
  assert.equal(env.createdSessions.length, 0, 'busy Bot delegation queues cleanly without spawning hidden background sessions')
  const firstWork = activeNonFgWorks(env.rt).find(w => w.botId === 'b')
  assert.ok(firstWork !== undefined)
  const workId = firstWork.workId
  assert.equal(typeof firstWork.meta?.goalKey, 'string', 'admitted work must carry its normalized goal key')

  // The same batch dispatched again (a second entry point) must NOT spawn a second executor.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.match(error.message, /already executing this exact task/)
      assert.match(error.message, /added as a revision/)
      assert.equal(error.details?.existingWorkId, workId)
      assert.equal(error.details?.merged, true)
      return true
    },
  )
  assert.equal(env.createdSessions.length, 0, 'no background session may be created')
  assert.equal(activeNonFgWorks(env.rt).length, 1, 'exactly one active delegation work exists')

  // The repeated content is not lost: it sits in the existing work's inbox as a revision
  // which blocks settlement until consumed, so the single execution reads it once.
  const inbox = env.rt.coordDb.listInbox?.(workId) ?? []
  const revise = inbox.find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated content must be merged as a revision, not dropped')
  assert.match(revise.payload?.renderedText ?? '', /not a new task · do not restart/)
  assert.match(revise.payload?.renderedText ?? '', /Clean up the stale branches/)
})

test('#2551: whitespace and case drift in the repeated goal is caught by normalization', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: '  clean   up the stale   branches ' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 1)
})

test('#2551: settled work releases the key, and different goals or different bots are unaffected', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  const workId = activeNonFgWorks(env.rt).find(w => w.botId === 'b').workId

  // A different task for the same Bot is a different assignment: admitted cleanly.
  const other = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the release notes' }, execOf(dmA))
  assert.match(other, /Delegated/)
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 2)

  // The same task for a DIFFERENT Bot is unaffected (goal dedup is per callee).
  const tester = await env.tool('delegate_work').execute({ to: 'Tester', goal: 'Clean up the stale branches' }, execOf(dmA))
  assert.match(tester, /Delegated/)

  // Once the first work settles, re-assignment of the same goal is admitted again.
  env.rt.coordDb.settleWork({ workId, outcome: 'done', force: true, summary: 'done' })
  const again = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  assert.match(again, /Delegated/)
})

test('#2551: a differently-phrased repeat naming the same issue collides through claim keys (#2359 approval-notice shape)', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Apply the cleanup batch for #2551: reset, reinstall, restart' }, execOf(dmA))
  const workId = activeNonFgWorks(env.rt).find(w => w.botId === 'b').workId

  // The follow-up is phrased completely differently but names the same reference:
  // it must never become a second executor, and its content merges into the queued/running one.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'The user approved the plan in #2551, you may proceed' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.via, 'claim')
      assert.equal(error.details?.existingWorkId, workId)
      assert.equal(error.details?.merged, true)
      return true
    },
  )
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 1, 'no second executor for the approval notice')
  const inbox = env.rt.coordDb.listInbox?.(workId) ?? []
  assert.ok(inbox.some(msg => msg.kind === 'revise' && (msg.payload?.renderedText ?? '').includes('you may proceed')))
})

test('#2551: disjoint sibling sub-batches parallelize while overlapping scopes collide', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Handle the epic #100' }, execOf(dmA))

  // A narrower scope fully inside the epic collides (subset overlap).
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Do the #100 cleanup now' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.via === 'claim',
  )

  // Sibling sub-batches of the same epic are disjoint scopes: both are admitted.
  const s1 = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Sub-batch one: #101' }, execOf(dmA))
  assert.match(s1, /Delegated/)
  const s2 = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Sub-batch two: #102' }, execOf(dmA))
  assert.match(s2, /Delegated/)
})

test('#2551: claim keys never match across Bots — the same issue number can legitimately be different jobs', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Tester runs the cleanup of #2551. "Fix #2551" for Coder and "Review #2551" for Tester
  // are different jobs: cross-Bot claim matching only produces false positives, so dedup
  // is strictly per callee Bot.
  await env.tool('delegate_work').execute({ to: 'Tester', goal: 'Run the cleanup batch of #2551' }, execOf(dmA))
  const other = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Review the fix for #2551' }, execOf(dmA))
  assert.match(other, /Delegated/, 'a different Bot working the same reference is a different job, admitted in parallel')
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 1)

  // But the SAME Bot may never run overlapping scope twice.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Tester', goal: 'Clean up everything in #2551' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.via === 'claim',
  )
})

test('#2359: a duplicate notice to a busy Bot is merged as input, never executed as a second work', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Entry 1: the coordinator delegates the side-effecting batch while Helper is busy -> queued cleanly on Helper.
  const first = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout, reinstall dependencies and restart the service for #2359' }, execOf(dmA))
  assert.match(first, /Delegated work #W1 to Helper/)
  const work = activeNonFgWorks(env.rt).find(w => w.botId === 'b')
  assert.ok(work !== undefined)
  const workId = work.workId

  // Entry 2: the approval notice repeats the same command sequence -> merged as revision into the single queued work.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'User approved. Reset the checkout, reinstall dependencies and restart the service for #2359' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.merged === true,
  )
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 1, 'exactly one executor exists')
  assert.equal(env.createdSessions.length, 0, 'zero hidden background sessions spawned')
  const inbox = env.rt.coordDb.listInbox?.(workId) ?? []
  assert.ok(inbox.some(msg => msg.kind === 'revise' && (msg.payload?.renderedText ?? '').includes('User approved')))
})

test('#2551: a group mention repeating a privately delegated goal opens no second room work', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Private entry point: the cleanup batch goes to Helper as a tracked work.
  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  const privateWorkId = activeNonFgWorks(env.rt).find(w => w.botId === 'b')?.workId
  assert.ok(privateWorkId !== undefined)

  // Group entry point: the same batch repeated as a room call must not open a second work.
  const room = env.rt.roomOf('r1')
  const opened = env.rt.openRoomCall(room, 'a', [env.rt.botOf('b')], { goalText: '@Helper Clean up the stale branches' })
  assert.equal(opened.duplicate, true, 'the repeated group call is a duplicate, not a new admission')
  assert.equal(opened.children.length, 0)
  assert.equal(opened.parentWork, undefined, 'no orphaned caller barrier is created for a fully duplicate call')

  // Its content merged into the private execution as a revision — one executor, no input lost.
  const inbox = env.rt.coordDb.listInbox?.(privateWorkId) ?? []
  const revise = inbox.find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined)
  assert.match(revise.payload?.text ?? '', /Clean up the stale branches/)

  // A genuinely different group call is still admitted normally.
  const fresh = env.rt.openRoomCall(room, 'a', [env.rt.botOf('c')], { goalText: '@Tester Write the load-test plan' })
  assert.equal(fresh.duplicate, undefined)
  assert.equal(fresh.children.length, 1)
  assert.equal(fresh.children[0].work.meta?.goalKey, 'write the load-test plan')

  // A duplicate inside the SAME room adds no revision either: the mention is already in
  // the room log the callee reads, so a revision would only churn the orchestration.
  const sameRoom = env.rt.openRoomCall(room, 'a', [env.rt.botOf('c')], { goalText: '@Tester Write the load-test plan' })
  assert.equal(sameRoom.duplicate, true)
  const testerInbox = env.rt.coordDb.listInbox?.(fresh.children[0].work.workId) ?? []
  assert.equal(testerInbox.filter(msg => msg.kind === 'revise').length, 0, 'no revision churn for same-room duplicates')
})

test('#2551: reverse cross-entry order — a group-admitted goal dedups the later private repeat', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Group entry point first.
  const room = env.rt.roomOf('r1')
  const opened = env.rt.openRoomCall(room, 'a', [env.rt.botOf('b')], { goalText: '@Helper Clean up the stale branches' })
  assert.equal(opened.children.length, 1)
  assert.equal(opened.children[0].work.meta?.goalKey, 'clean up the stale branches')

  // The private repeat collides with the room work and spawns no bot-handoff executor.
  // A group `room_work` can never consume a `revise` inbox row (the dispatcher skips it and
  // the group runtime reads only the room log), so nothing merges: the refusal reports the
  // duplicate honestly instead of pretending the input joined the execution.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, false)
      assert.equal(error.details?.mergeSkipped, 'room_log')
      assert.match(error.message, /already executing this exact task/)
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'no private executor is spawned for the duplicate')
  const inbox = env.rt.coordDb.listInbox?.(opened.children[0].work.workId) ?? []
  assert.equal(inbox.filter(msg => msg.kind === 'revise').length, 0, 'a revise is never written into a room_work inbox')
})

test('extractClaimKeys never keys list indices, hex colors, or file line anchors', () => {
  // Small list indices (`#1`–`#99`) are enumeration, never issue references.
  assert.deepEqual(extractClaimKeys('1. fix\n2. see #3 in the list\n3. done'), [])
  assert.deepEqual(extractClaimKeys('point #9 of the checklist'), [])
  // Hex colors are all-digit or digit-letter tokens but never references.
  assert.deepEqual(extractClaimKeys('set the color to #000 and the accent to #123abc'), [])
  assert.deepEqual(extractClaimKeys('use #123456 for the background'), [], 'six-digit hex colors never claim')
  assert.deepEqual(extractClaimKeys('paint #fff3cd highlights'), [])
  // File line anchors (`src/app.js#12`) are navigation, never references.
  assert.deepEqual(extractClaimKeys('edit src/app.js#12 and lib/util.ts#40'), [])
  // Real references still key: bare 3+ digit tokens, qualified `org/repo#N`, URLs, and
  // short numbers with explicit issue/PR context.
  assert.deepEqual(extractClaimKeys('fix #2551 first'), ['#2551'])
  assert.deepEqual(extractClaimKeys('see issue #42 for context'), ['#42'])
  assert.deepEqual(extractClaimKeys('track PR #77 and gh-88'), ['#77', '#88'])
  assert.deepEqual(extractClaimKeys('close Fei-Craft/DS-Bot#2359'), ['fei-craft/ds-bot#2359'])
})

test('the admission dedup query uses the (bot_id, status) index, never a full works scan', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  env.rt.coordDb.listWorks({ limit: 1 }) // materializes coordination.sqlite on first use
  const db = new DatabaseSync(join(env.home, 'coordination.sqlite'))
  try {
    const plan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM works WHERE bot_id = ? AND status NOT IN ('done', 'failed', 'stopped') ORDER BY updated_at DESC, work_id ASC LIMIT ?",
    ).all('b', 1000)
    const scanRows = plan.filter(row => /SCAN works/i.test(String(row.detail ?? '')))
    assert.equal(scanRows.length, 0, `expected an indexed lookup, got: ${plan.map(row => row.detail).join(' | ')}`)
    assert.ok(plan.some(row => /idx_works_bot_status/i.test(String(row.detail ?? ''))), 'the (bot_id, status) index must serve the scan')
  } finally {
    db.close()
  }
})

test('#2359: a delegation matching a prompt the callee is executing in its own chat merges there instead of spawning a background executor', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Helper is actively executing this exact task in its own foreground chat: the request
  // prompt sits in the foreground work's inbox (unread while the turn is underway).
  const fg = env.rt.ensureForegroundWorkForBot('b')
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'fg-prompt-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Reset the checkout and restart the service for #2359',
    payload: {
      role: 'request',
      text: 'Reset the checkout and restart the service for #2359',
      source: { senderName: 'Chief' },
    },
    wake: false,
  })

  // Before the fix, the foreground work was skipped during admission dedup, so this repeat
  // spawned a parallel background bot-handoff executor which re-ran the side effects.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'User approved. Reset the checkout and restart the service for #2359' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, true)
      assert.equal(error.details?.existingWorkId, fg.workId)
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'no parallel background executor is spawned')
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 0, 'no background delegation work exists')
  const inbox = env.rt.coordDb.listInbox?.(fg.workId) ?? []
  const revise = inbox.find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated input merged into the foreground execution as a revision')
  assert.match(revise.payload?.text ?? '', /User approved/)
})

test('a paused work still blocks re-execution but honestly reports its state and merges nothing', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  const workId = activeNonFgWorks(env.rt).find(w => w.botId === 'b').workId
  env.rt.pauseWork(workId, { reason: 'user_pause' })

  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, false, 'a revision is never injected into a paused work as if it were running')
      assert.equal(error.details?.mergeSkipped, 'held')
      assert.equal(error.details?.existingStatus, 'paused')
      assert.match(error.message, /paused/)
      assert.doesNotMatch(error.message, /added as a revision/)
      return true
    },
  )
  const inbox = env.rt.coordDb.listInbox?.(workId) ?? []
  assert.equal(inbox.filter(msg => msg.kind === 'revise').length, 0, 'nothing is written into the paused inbox')
})

test('privacy isolation: a private-scoped work never matches or leaks to an outside caller', async (t) => {
  const env = await startEnv()
  t.after(env.stop)

  // Tester owns a private-scoped active work delegated by Chief.
  const parent = env.rt.ensureForegroundWorkForBot('a')
  env.rt.coordDb.createWork({
    workId: 'w_private_1',
    botId: 'c',
    kind: 'task',
    logicalAddress: 'task:w_private_1',
    status: 'running',
    priority: 'interactive',
    parentWorkId: parent.workId,
    originKind: 'bot',
    visibility: 'private',
    privacyScoped: true,
    meta: { goalKey: 'clean up the stale branches', callerBotId: 'a' },
  })

  // The same caller sees the collision; any other caller does not — the private work and
  // its references are invisible across the privacy boundary.
  const own = env.rt.scanDuplicateAdmission(env.rt.coordDb, {
    calleeBotId: 'c',
    goalKey: 'clean up the stale branches',
    callerBotId: 'a',
  })
  assert.equal(own.collision?.work?.workId, 'w_private_1')
  const outside = env.rt.scanDuplicateAdmission(env.rt.coordDb, {
    calleeBotId: 'c',
    goalKey: 'clean up the stale branches',
    callerBotId: 'b',
  })
  assert.equal(outside.collision, undefined, 'an outside caller never matches a private-scoped work')
})

test('a duplicate refusal whose input merged settles as delivered: a same-request_id retry replays, never re-runs', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  const workId = activeNonFgWorks(env.rt).find(w => w.botId === 'b').workId

  // First use of a request_id colliding with the existing work: refused as a duplicate,
  // but the input WAS delivered — merged as a revision into the running execution.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches', request_id: 'cleanup-1' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.merged === true,
  )
  const rows = () => env.rt.coordDb.listInbox('reqlog:a', { limit: 500 })
  const outcomes = rows().map(row => row.payload?.outcome).filter(Boolean)
  assert.ok(outcomes.includes('delivered'), `the merged revision settles as delivered: ${outcomes.join(',')}`)
  assert.ok(!outcomes.includes('uncertain'), 'a definitive duplicate refusal is never uncertain')

  // The original work finishes. A retry of the SAME request (same request_id, same payload)
  // must replay the receipt of what was delivered — never launch the task a second time
  // (which is exactly what the old post-hoc `unsent` correction allowed).
  env.rt.coordDb.settleWork({ workId, outcome: 'done', force: true, summary: 'done' })
  const retried = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches', request_id: 'cleanup-1' }, execOf(dmA))
  assert.match(retried, /already executing this exact task/, 'the replayed receipt says what actually happened')
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b' && w.status !== 'done').length, 0, 'no new active work exists')

  // A different request content under the same request_id is a conflict, as always.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Tester', goal: 'Write the release notes', request_id: 'cleanup-1' }, execOf(dmA)),
    (error) => /already used for a different request/.test(error.message),
  )
})

test('an undelivered duplicate refusal settles as unsent regardless of ledger size', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // The exact same task is already executing as a GROUP room_work: it can never consume a
  // revision (the callee reads the room log), so the refusal delivers nothing anywhere.
  const room = env.rt.roomOf('r1')
  const opened = env.rt.openRoomCall(room, 'a', [env.rt.botOf('b')], { goalText: '@Helper Clean up the stale branches' })
  assert.equal(opened.children.length, 1)

  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches', request_id: 'cleanup-big' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, false)
      return true
    },
  )

  // A ledger far past the old 10,000-row scan limit: the correction used to die silently
  // beyond it, leaving the key poisoned as `uncertain`.
  env.rt.coordDb.transaction(() => {
    for (let i = 0; i < 10_200; i += 1) {
      env.rt.coordDb.receiveMessage({
        workId: 'reqlog:a',
        kind: 'note',
        dedupKey: `pad:${i}`,
        senderAddress: 'foreground:a',
        senderBotId: 'a',
        payload: { padding: true, i },
        wake: false,
      })
    }
  })
  const rows = env.rt.coordDb.listInbox('reqlog:a', { afterSeq: 0, limit: 11_000 })
  const settles = rows.filter(row => row.payload?.op === 'settle')
  assert.equal(settles.length, 1)
  assert.equal(settles[0].payload.outcome, 'unsent', 'a refusal that delivered nothing is settled unsent at admission time, however large the ledger')

  // The original work settles: the same request_id is free and the retry is admitted cleanly.
  for (const child of opened.children) {
    env.rt.coordDb.settleWork({ workId: child.work.workId, outcome: 'done', force: true, summary: 'done' })
  }
  if (opened.parentWork !== undefined) {
    env.rt.coordDb.settleWork({ workId: opened.parentWork.workId, outcome: 'done', force: true, summary: 'done' })
  }
  const retry = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches', request_id: 'cleanup-big' }, execOf(dmA))
  assert.match(retry, /Delegated/, 'the unsent key is reusable after the duplicate cleared')
})

test('#2359: a direct user foreground prompt the callee is executing is deduped even though nothing sits in the SQLite inbox', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')

  // The user directly asked Helper in its own chat and the turn is running: the prompt
  // lives only in the session event log — it is NEVER mirrored into the SQLite
  // coordination inbox, so inbox scans alone miss exactly this case.
  const fg = env.rt.ensureForegroundWorkForBot('b')
  assert.equal((env.rt.coordDb.listInbox(fg.workId) ?? []).length, 0, 'no inbox rows exist at all')
  dmB.status = 'running'
  await env.emit('dm-b', 'user/message', {
    content: [{ type: 'text', text: 'Reset the checkout and restart the service' }],
    source: { kind: 'user' },
  })
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  // Mirror what DSH does: the user message event sits inside the running turn.
  dmB.session.events.push({ type: 'turn/start', seq: dmB.session.events.length + 1, data: { turn: 1 } })
  dmB.session.events.push({
    type: 'user/message',
    seq: dmB.session.events.length + 1,
    data: { content: [{ type: 'text', text: 'Reset the checkout and restart the service' }], source: { kind: 'user' } },
  })

  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, true)
      assert.equal(error.details?.existingWorkId, fg.workId)
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'no parallel background executor is spawned for the user-driven task')
  const revise = (env.rt.coordDb.listInbox(fg.workId) ?? []).find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated input merged into the foreground execution as a revision')
})

test('#2359: the in-flight inbox row still matches beyond ten older rows — no ascending limit-10 truncation', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Eleven already-read inbox rows ahead of the executing one: an ascending limit-10 read
  // never reaches the eleventh, and its `.at(-1)` matched a stale older row instead.
  const fg = env.rt.ensureForegroundWorkForBot('b')
  for (let i = 0; i < 11; i += 1) {
    env.rt.coordDb.receiveMessage({
      workId: fg.workId,
      kind: 'request',
      dedupKey: `old-${i}`,
      senderAddress: 'foreground:a',
      senderBotId: 'a',
      bodyPreview: `old message ${i}`,
      payload: { role: 'request', text: `old message ${i}`, source: { senderName: 'Chief' } },
      wake: false,
    })
  }
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'executing-now',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Reset the checkout and restart the service',
    payload: { role: 'request', text: 'Reset the checkout and restart the service', source: { senderName: 'Chief' } },
    wake: true,
  })
  // The execution is underway on exactly the last row: the scheduler claimed the queued
  // work (status running, claim bounded at the last row) and its delivery consumed the
  // whole batch — every row is read, so only the in-flight scan can still see it.
  const claimed = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(claimed?.work !== undefined, 'the queued foreground work is claimed')
  const upto = Math.max(...env.rt.coordDb.listInbox(fg.workId, { limit: 500 }).map(row => row.seq))
  env.rt.coordDb.markDelivered(fg.workId, upto)
  env.rt.coordDb.ackInbox(fg.workId, upto, { claimToken: claimed.claimToken ?? claimed.work?.claimToken })
  const running = env.rt.coordDb.getWork(fg.workId)
  assert.equal(running.status, 'running')
  assert.equal((env.rt.coordDb.listInbox(fg.workId, { unreadOnly: true }) ?? []).length, 0, 'the whole batch is consumed: nothing unread')
  assert.ok(running.lastDeliveredSeq >= upto)

  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `expected duplicate_goal, got: ${error.message}`)
      assert.equal(error.details?.existingWorkId, fg.workId)
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0)
})

test('a non-member caller is protected but never told anything about the invisible group work', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      bots: {
        d: { id: 'd', name: 'Outsider', role: 'Other', sessionId: 'dm-d', createdAt: 4 },
      },
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  t.after(env.stop)
  const dmD = env.agentMap.get('dm-d') ?? { id: 'dm-d' }

  // The exact task is already executing inside group "Ops" — Outsider is not a member and
  // does not even know the group exists.
  const room = env.rt.roomOf('r1')
  const opened = env.rt.openRoomCall(room, 'a', [env.rt.botOf('b')], { goalText: '@Helper Clean up the stale branches' })
  assert.equal(opened.children.length, 1)
  const groupWorkId = opened.children[0].work.workId

  // Outsider privately delegates the same task to the same Bot: dedup still protects (a
  // second execution would duplicate the side effects), but the refusal must not disclose
  // the invisible group's work id, ref, `room_log` handling or anything else about it.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmD)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.existingWorkId, undefined, 'the invisible group work id never leaks')
      assert.equal(error.details?.existingWorkRef, undefined, 'the invisible group work ref never leaks')
      assert.equal(error.details?.mergeSkipped, undefined, 'the room_log execution model never leaks')
      assert.equal(error.details?.callerSees, false)
      assert.doesNotMatch(error.message, /room log|group execution/)
      assert.match(error.message, /already executing this exact task/, 'dedup still protects the non-member caller')
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'no parallel private executor is spawned')
  assert.equal((env.rt.coordDb.listInbox(groupWorkId) ?? []).filter(msg => msg.kind === 'revise').length, 0, 'nothing is written into the invisible group work')
})

test('stripLeadingMentions strips multi-word Bot names through the same parser the product uses', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      bots: {
        b: { id: 'b', name: 'Writer Bot', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      },
    }),
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const roster = Object.values(env.rt.state.bots)
  assert.equal(stripLeadingMentions('@Writer Bot clean up the branches', roster), 'clean up the branches')
  // Without a roster nothing can be resolved safely, but single-word mentions still strip.
  assert.equal(stripLeadingMentions('@Helper clean up the branches'), 'clean up the branches')

  // The SAME task keys identically across the private entry point and a group `@Writer Bot`
  // envelope: the naive regex stripped only "@Writer", leaving "Bot" inside the goal key.
  await env.tool('delegate_work').execute({ to: 'Writer Bot', goal: 'clean up the branches' }, execOf(dmA))
  const goalKeyOf = work => work.meta?.goalKey
  const privateWork = activeNonFgWorks(env.rt).find(work => work.botId === 'b')
  assert.equal(goalKeyOf(privateWork), 'clean up the branches')
  const keyFromGroup = normalizeGoalKey(stripLeadingMentions('@Writer Bot clean up the branches', roster))
  assert.equal(keyFromGroup, goalKeyOf(privateWork), 'private and group entry points key the same task identically')

  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Writer Bot', goal: '@Writer Bot clean up the branches' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
})

test('normal delegations to an idle Bot still work unchanged', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')

  const res = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Check the API contract' }, execOf(dmA))
  assert.match(res, /Delegated work #W\d+ to Helper/)
  const works = activeNonFgWorks(env.rt)
  assert.equal(works.length, 1)
  assert.equal(works[0].meta?.goalKey, 'check the api contract')

  // A different goal right after is admitted in parallel, as before.
  const second = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the release notes' }, execOf(dmA))
  assert.match(second, /Delegated work #W\d+ to Helper/)
  assert.equal(activeNonFgWorks(env.rt).length, 2)
})

test('#2359: a brand-new Bot with NO foreground Work row in SQLite is still deduped on a live direct user prompt', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')

  // Helper is brand-new: nothing about it ever entered the coordination database — no
  // foreground Work row exists in SQLite at all. The user directly asked it in its own
  // chat and the turn is running, so the task lives only in the live session event log.
  assert.equal(env.rt.coordDb.getForegroundWork('b'), undefined, 'no foreground work row exists yet')
  dmB.status = 'running'
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  dmB.session.events.push({
    type: 'user/message',
    seq: dmB.session.events.length + 1,
    data: { content: [{ type: 'text', text: 'Reset the checkout and restart the service' }], source: { kind: 'user' } },
  })

  // Before the fix the scan only ran while iterating an existing foreground Work row, so
  // this admission missed the live execution entirely and launched a duplicate delegation.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, true)
      assert.equal(error.details?.existingWorkId, 'fg:b', 'the foreground work is ensured so the input merges there')
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'no parallel background executor is spawned')
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 0)
  const fg = env.rt.coordDb.getForegroundWork('b')
  assert.ok(fg !== undefined, 'the foreground work row now exists')
  const revise = (env.rt.coordDb.listInbox(fg.workId) ?? []).find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated input merged into the foreground execution as a revision')

  // A queued (not yet executing) direct user prompt in the DSH inbox is covered the same way.
  env.rt.coordDb.settleWork({ workId: fg.workId, outcome: 'done', force: true, summary: 'done' })
  dmB.status = 'idle'
  dmB.inbox.nextTurn.push({
    id: 'queued-user-1',
    content: [{ type: 'text', text: 'Write the release notes for the sprint' }],
    source: { kind: 'user' },
  })
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the release notes for the sprint' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0)
})

test('#2359: every row of a 101-message in-flight batch is scanned — no fixed lookback truncation', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // 101 unread rows in one batch; the FIRST row carries the task text. A fixed 100-row
  // lookback from the watermark never reaches row #1, so the duplicate used to slip through.
  const fg = env.rt.ensureForegroundWorkForBot('b')
  for (let i = 0; i < 101; i += 1) {
    env.rt.coordDb.receiveMessage({
      workId: fg.workId,
      kind: 'request',
      dedupKey: `batch-${i}`,
      senderAddress: 'foreground:a',
      senderBotId: 'a',
      bodyPreview: i === 0 ? 'Reset the checkout and restart the service' : `batch item ${i}`,
      payload: { role: 'request', text: i === 0 ? 'Reset the checkout and restart the service' : `batch item ${i}`, source: { senderName: 'Chief' } },
      wake: true,
    })
  }
  const claimed = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(claimed?.work !== undefined)
  const upto = Math.max(...env.rt.coordDb.listInbox(fg.workId, { limit: 500 }).map(row => row.seq))
  assert.equal(upto, 101)
  env.rt.coordDb.markDelivered(fg.workId, upto)
  env.rt.coordDb.ackInbox(fg.workId, upto, { claimToken: claimed.claimToken })
  const running = env.rt.coordDb.getWork(fg.workId)
  assert.equal(running.status, 'running')
  assert.equal((env.rt.coordDb.listInbox(fg.workId, { unreadOnly: true }) ?? []).length, 0, 'the whole batch is consumed: only the in-flight scan can still see row #1')

  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `row #1 of the batch must still match: ${error.message}`)
      assert.equal(error.details?.existingWorkId, fg.workId)
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0)
})

test('#2359: rows a completed previous turn already consumed never match as current duplicates', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Turn 1: a batch whose task text is executed and fully consumed.
  const fg = env.rt.ensureForegroundWorkForBot('b')
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'old-batch-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Reset the checkout and restart the service',
    payload: { role: 'request', text: 'Reset the checkout and restart the service', source: { senderName: 'Chief' } },
    wake: true,
  })
  const first = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(first?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, 1)
  env.rt.coordDb.ackInbox(fg.workId, 1, { claimToken: first.claimToken })
  env.rt.coordDb.yieldWork({ workId: fg.workId, claimToken: first.claimToken, nextStatus: 'idle' })
  // A clock tick separates the turns the way real time does: the ack of the finished batch
  // strictly predates the next claim, which is what tells old rows apart from current ones.
  await new Promise(r => setTimeout(r, 5))

  // Turn 2: unrelated input drives a new batch. The previous turn's row is finished input —
  // repeating its task as a NEW request is a legitimate fresh assignment, never a duplicate.
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'new-batch-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Write the weekly summary',
    payload: { role: 'request', text: 'Write the weekly summary', source: { senderName: 'Chief' } },
    wake: true,
  })
  const second = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(second?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, 2)
  env.rt.coordDb.ackInbox(fg.workId, 2, { claimToken: second.claimToken })
  assert.equal(env.rt.coordDb.getWork(fg.workId).status, 'running')

  const admitted = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA))
  assert.match(admitted, /Delegated/, 'the completed turn\'s consumed row must not falsely refuse the new request')
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 1, 'the fresh delegation is admitted')

  // But the CURRENT batch's own row still dedups while it is in flight.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the weekly summary' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
})

test('#2359: a queued foreground work after a completed batch carries NO in-flight rows — the consumed rows never duplicate-reject', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Turn 1 runs a batch to completion and yields to idle.
  const fg = env.rt.ensureForegroundWorkForBot('b')
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'done-batch-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Reset the checkout and restart the service',
    payload: { role: 'request', text: 'Reset the checkout and restart the service', source: { senderName: 'Chief' } },
    wake: true,
  })
  const first = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(first?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, 1)
  env.rt.coordDb.ackInbox(fg.workId, 1, { claimToken: first.claimToken })
  env.rt.coordDb.yieldWork({ workId: fg.workId, claimToken: first.claimToken, nextStatus: 'idle' })

  // New input arrives and the work queues for its next turn — NOT yet claimed. There is no
  // active execution batch at all: only the unread row is pending, and rows the finished
  // batch consumed belong to history. Before the fix the timestamp filter fell apart on an
  // unclaimed work (`claimed_at` is NULL), sweeping the consumed row into the scan.
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'queued-batch-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Write the weekly summary',
    payload: { role: 'request', text: 'Write the weekly summary', source: { senderName: 'Chief' } },
    wake: true,
  })
  assert.equal(env.rt.coordDb.getWork(fg.workId).status, 'queued')

  const admitted = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA))
  assert.match(admitted, /Delegated/, 'a queued work must not duplicate-reject on rows a finished batch consumed')
  assert.equal(activeNonFgWorks(env.rt).filter(w => w.botId === 'b').length, 1, 'the fresh delegation is admitted')

  // The genuinely pending unread row of the queued work DOES still dedup.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the weekly summary' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
})

test('#2359: consumed prior rows never match a running work regardless of timing — the batch bounds are structural', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Same scenario as the previous-turn test but WITHOUT any artificial clock separation:
  // ack and the next claim may share a millisecond and the outcome must not change, because
  // batch membership is decided by the frozen sequence watermark, never by timestamps.
  const fg = env.rt.ensureForegroundWorkForBot('b')
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'tight-batch-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Reset the checkout and restart the service',
    payload: { role: 'request', text: 'Reset the checkout and restart the service', source: { senderName: 'Chief' } },
    wake: true,
  })
  const first = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(first?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, 1)
  env.rt.coordDb.ackInbox(fg.workId, 1, { claimToken: first.claimToken })
  env.rt.coordDb.yieldWork({ workId: fg.workId, claimToken: first.claimToken, nextStatus: 'idle' })
  // No sleep: the very next operations may land in the same millisecond as the ack.

  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'tight-batch-2',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Write the weekly summary',
    payload: { role: 'request', text: 'Write the weekly summary', source: { senderName: 'Chief' } },
    wake: true,
  })
  const second = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(second?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, 2)
  env.rt.coordDb.ackInbox(fg.workId, 2, { claimToken: second.claimToken })
  const running = env.rt.coordDb.getWork(fg.workId)
  assert.equal(running.status, 'running')
  assert.equal(running.claimedFromSeq, 1, 'the frozen watermark partitions the finished batch out of the current one')

  const admitted = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout and restart the service' }, execOf(dmA))
  assert.match(admitted, /Delegated/, 'the prior batch row must never misclassify as in-flight, even same-millisecond')

  // The CURRENT batch rows still dedup — including the row delivered at exactly the watermark.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the weekly summary' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
})

test('unread scoped note pinning lastConsumedSeq does not make completed foreground requests block fresh delegations', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const fg = env.rt.ensureForegroundWorkForBot('b')

  // seq=1: unread session-scoped cancellation note parked on fg:b (pins lastConsumedSeq at 0).
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'note',
    dedupKey: 'scoped-cancel-seq-1',
    bodyPreview: 'Cancelled background task',
    payload: { renderedText: 'Cancelled background task', targetSessionId: 'sess-other-task-b' },
    wake: false,
  })
  // seq=2: foreground request that completes and is acked/yielded while seq=1 remains unread.
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'fg-req-seq-2',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Audit the billing webhook retries',
    payload: { role: 'request', text: 'Audit the billing webhook retries', source: { senderName: 'Chief' } },
    wake: true,
  })
  const first = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(first?.work !== undefined)
  assert.equal(first.work.claimedFromSeq, 1, 'first waking claim starts right before seq=2')
  env.rt.coordDb.markDelivered(fg.workId, 2)
  env.rt.coordDb.ackInbox(fg.workId, 2, { claimToken: first.claimToken })
  env.rt.coordDb.yieldWork({ workId: fg.workId, claimToken: first.claimToken, nextStatus: 'idle' })
  assert.equal(env.rt.coordDb.getWork(fg.workId).lastConsumedSeq, 0, 'lastConsumedSeq stays pinned below unread scoped note seq=1')

  // Wait-only claim with no unread waking rows must also exclude completed seq=2 from the active batch.
  env.rt.coordDb.addWait({ workId: fg.workId, kind: 'call', targetId: 'child-w-1', required: true })
  env.rt.coordDb.resolveWait({ workId: fg.workId, kind: 'call', targetId: 'child-w-1', resolution: { ok: true }, wake: true })
  const waitOnly = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(waitOnly?.work !== undefined)
  assert.equal(waitOnly.work.claimedFromSeq, 2, 'wait-only claim with no unread waking rows excludes finished seq=2')
  env.rt.coordDb.yieldWork({ workId: fg.workId, claimToken: waitOnly.claimToken, nextStatus: 'idle' })

  // seq=3: new unrelated foreground request starts running while seq=1 is still unread.
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'fg-req-seq-3',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Draft the quarterly roadmap memo',
    payload: { role: 'request', text: 'Draft the quarterly roadmap memo', source: { senderName: 'Chief' } },
    wake: true,
  })
  const second = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(second?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, 3)
  env.rt.coordDb.ackInbox(fg.workId, 3, { claimToken: second.claimToken })
  const running = env.rt.coordDb.getWork(fg.workId)
  assert.equal(running.status, 'running')
  assert.equal(running.lastConsumedSeq, 0, 'all-inbox consumed watermark still stays below unread scoped note seq=1')
  assert.equal(running.claimedFromSeq, 2, 'waking claim boundary excludes completed seq=2')

  // Duplicate of currently running seq=3 is still rejected.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Draft the quarterly roadmap memo' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
  // Fresh delegation matching already-completed seq=2 is admitted!
  const admitted = await env.tool('delegate_work').execute(
    { to: 'Helper', goal: 'Audit the billing webhook retries' },
    execOf(dmA),
  )
  assert.match(admitted, /Delegated/, 'completed seq=2 must not block a fresh delegation while seq=1 scoped note is unread')

  // Also verify an out-of-order already-read request (seq=5 dropped while seq=4 result stays unread)
  // inside a claimed range is not misclassified as in-flight when seq=6 is claimed.
  env.rt.coordDb.yieldWork({ workId: fg.workId, claimToken: second.claimToken, nextStatus: 'idle' })
  env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'result',
    dedupKey: 'fg-res-seq-4',
    bodyPreview: 'Background result ready',
    payload: { text: 'Background result ready' },
    wake: false,
  })
  const dropped = env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'fg-req-dropped-seq-5',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Rotate the staging TLS certificates',
    payload: { role: 'request', text: 'Rotate the staging TLS certificates', source: { senderName: 'Chief' } },
    wake: false,
  }).message
  assert.equal(env.rt.coordDb.dropUnreadInboxSeq(fg.workId, dropped.seq), true)
  const seq6 = env.rt.coordDb.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'fg-req-seq-6',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'Prepare the database index plan',
    payload: { role: 'request', text: 'Prepare the database index plan', source: { senderName: 'Chief' } },
    wake: true,
  }).message
  const third = env.rt.coordDb.claimReady({ workId: fg.workId, owner: 'test' })
  assert.ok(third?.work !== undefined)
  env.rt.coordDb.markDelivered(fg.workId, seq6.seq)
  env.rt.coordDb.ackInbox(fg.workId, seq6.seq, { claimToken: third.claimToken })
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Prepare the database index plan' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
  const admittedDropped = await env.tool('delegate_work').execute(
    { to: 'Helper', goal: 'Rotate the staging TLS certificates' },
    execOf(dmA),
  )
  assert.match(admittedDropped, /Delegated/, 'pre-read/dropped request inside a claimed span must not block a fresh delegation')
})

test('claimed_from_seq freezes the consumed watermark exactly — a controlled-clock ack and claim in the same millisecond', async (t) => {
  const { openCoordinationDb } = await import('../src/host/coordination-db.js')
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-claimseq-'))
  let db
  t.after(() => {
    try { db?.close() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  // The clock NEVER advances: every ack and every claim share one millisecond, the exact
  // interleaving the timestamp heuristic could not survive.
  let tick = 1000
  db = openCoordinationDb({ home, now: () => tick })

  const created = db.createWork({
    workId: 'w-clock',
    botId: 'b',
    kind: 'foreground',
    logicalAddress: 'foreground:b',
    status: 'idle',
    priority: 'foreground',
    meta: {},
  })
  assert.ok(created.work !== undefined)
  db.receiveMessage({
    workId: 'w-clock',
    kind: 'request',
    dedupKey: 'clock-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'first task',
    payload: { text: 'first task' },
    wake: true,
  })
  const first = db.claimReady({ workId: 'w-clock', owner: 'test' })
  assert.ok(first?.work !== undefined)
  assert.equal(first.work.claimedFromSeq, 0, 'the first claim starts before anything was consumed')
  db.markDelivered('w-clock', 1)
  db.ackInbox('w-clock', 1, { claimToken: first.claimToken })
  db.yieldWork({ workId: 'w-clock', claimToken: first.claimToken, nextStatus: 'idle' })

  db.receiveMessage({
    workId: 'w-clock',
    kind: 'request',
    dedupKey: 'clock-2',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'second task',
    payload: { text: 'second task' },
    wake: true,
  })
  const second = db.claimReady({ workId: 'w-clock', owner: 'test' })
  assert.ok(second?.work !== undefined)
  assert.equal(second.work.claimedFromSeq, 1, 'the second claim freezes the watermark exactly at the consumed row')
  assert.equal(second.work.claimedInboxSeq, 2, 'the batch covers exactly the rows the claim was dispatched on')
  // The exact batch of the second claim is therefore (1, 2]: the first task's row can never
  // be misclassified as in-flight however the ack/claim timestamps interleave.
  assert.equal(second.work.claimedAt, first.work.claimedAt, 'the clock never advanced — same-millisecond ack and claim')

  // A mid-turn delivery extends the batch tail beyond the claim watermark.
  db.receiveMessage({
    workId: 'w-clock',
    kind: 'revise',
    dedupKey: 'clock-3',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    bodyPreview: 'addition',
    payload: { text: 'addition' },
    wake: true,
  })
  db.ackInbox('w-clock', 3, { claimToken: second.claimToken })
  const third = db.getWork('w-clock')
  assert.equal(third.claimedFromSeq, 1, 'the frozen start never moves during the claim')
  assert.equal(third.claimedInboxSeq, 2, 'the claim watermark stays where the batch was dispatched')
  assert.equal(third.lastDeliveredSeq, 3, 'the mid-turn delivery extends the batch tail exactly')
  tick += 0 // keep the clock fixed; structure, not time, must carry the truth
})

test('deliver_to: "user" colliding with a private task returns unsent destination_mismatch instead of routing user reply to caller', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')

  // 1. Chief delegates privately to Helper (reply goes back to Chief, NOT user chat).
  const first = await env.tool('delegate_work').execute(
    { to: 'Helper', goal: 'Summarize the release notes for the team' },
    execOf(dmA),
  )
  assert.match(first, /Delegated/)
  const taskWorks = env.rt.coordDb.listWorks({ botId: 'b', kind: 'task', statuses: ['idle', 'queued', 'running'] })
  assert.equal(taskWorks.length, 1)
  const taskWorkId = taskWorks[0].workId
  const inboxBefore = env.rt.coordDb.listInbox(taskWorkId)

  // 2. Chief now delegates the same goal with deliver_to: 'user'. It MUST NOT merge into the
  //    private task (whose reply returns to Chief) and MUST mark requestOutcome as 'unsent'.
  await assert.rejects(
    () => env.tool('delegate_work').execute(
      { to: 'Helper', goal: 'Summarize the release notes for the team', deliver_to: 'user' },
      execOf(dmA),
    ),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.requestOutcome, 'unsent', 'never mark an unrouted user-directed request as delivered')
      assert.equal(error.details?.merged, false)
      assert.equal(error.details?.mergeSkipped, 'destination_mismatch')
      assert.match(error.message, /directly to the user/)
      return true
    },
  )
  assert.equal(env.rt.coordDb.listInbox(taskWorkId).length, inboxBefore.length, 'private task inbox must not receive a user-directed revision')
})

test('long deliver_to: "user" request without claim keys deduplicates via persisted goalKey', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const longGoal = `Compile the release readiness checklist without ticket refs: ${'verify step '.repeat(500)}`

  const first = await env.tool('delegate_work').execute(
    { to: 'Helper', goal: longGoal, deliver_to: 'user' },
    execOf(dmA),
  )
  assert.match(first, /Sent|Queued|chat/i)

  const fg = env.rt.ensureForegroundWorkForBot('b')
  const fgInboxBefore = env.rt.coordDb.listInbox(fg.workId)
  assert.equal(fgInboxBefore.length, 1)
  assert.equal(typeof fgInboxBefore[0].payload?.goalKey, 'string', 'persisted full goalKey on the foreground request row')

  // Repeating the identical long user-directed request collides with the foreground work
  // and merges as a destination-compatible revision instead of enqueuing a second request.
  await assert.rejects(
    () => env.tool('delegate_work').execute(
      { to: 'Helper', goal: longGoal, deliver_to: 'user' },
      execOf(dmA),
    ),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.merged, true)
      assert.equal(error.requestOutcome, 'delivered')
      return true
    },
  )
  const fgInboxAfter = env.rt.coordDb.listInbox(fg.workId)
  assert.equal(fgInboxAfter.filter(row => row.kind === 'request').length, 1, 'no duplicate foreground request row enqueued')
  assert.equal(fgInboxAfter.filter(row => row.kind === 'revise').length, 1, 'merged cleanly as a revision on the foreground work')
})
