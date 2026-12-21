import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { afterRound, loopTurn } from './relay-rows.js'
import { createRuntime } from '../index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import { HANDOFF_ACK, LONG_HEAD, MESSAGE_INLINE_MAX, ROOM_STEP_GAP_MS, ROOM_WORK_GRACE_MS, SOURCE_KIND } from '../src/host/constants.js'
import { lineWriteKeyOf } from '../src/host/groups.js'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { promisesWork } from '../src/host/turns.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { botMentionRule } from '../src/client/user-text-rule.js'
import { linkMentions } from '../src/client/text.js'

let rt

// Chief, the admin of group 'r1', speaks there from 'ga'; Writer from 'gb'; Tester from 'gc'.
const seed = (room = {}, extraRooms = {}, bots = {}, top = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, ...bots.a },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, ...bots.b },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3, ...bots.c },
    ...(bots.d ? { d: { id: 'd', name: 'Reviewer', role: 'Review', sessionId: 'd', createdAt: 4, ...bots.d } } : {}),
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {}, ...room }, ...extraRooms },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
  ...top,
})

async function start(t, room, services, extraRooms, bots, llm, top, files = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-work-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed(room, extraRooms, bots, top)))
  for (const [name, value] of Object.entries(files)) writeFileSync(join(home, name), JSON.stringify(value))
  const selected = []
  const ctx = fakeContext({ services })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      const held = []
      const nextStep = []
      const inbox = {
        nextStep,
        nextTurn: held,
        remove(id) {
          for (const list of [nextStep, held]) {
            const at = list.findIndex(message => message.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      }
      const keep = list => message => { calls.push(message); list.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, cancelled, inbox, followup: keep(held), steer: keep(nextStep), cancel(reason) { cancelled.push(reason) } })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: llm ?? { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async (request) => { selected.push(request) } },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  rt = createRuntime(ctx, { home })
  const roundStops = []
  t.after(async () => {
    for (const stop of roundStops) stop.abort()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const emitScoped = (parentId, name, info) => {
    const carrier = scopeTarget({}, agentOf(parentId))
    for (const listener of ctx.listeners.get(name) ?? []) listener.call(carrier, info)
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  // A Session takes up the newest message it was sent, as a new turn.
  const begin = (sessionId) => {
    const message = agentOf(sessionId).calls.at(-1)
    agentOf(sessionId).inbox.nextTurn.length = 0
    agentOf(sessionId).inbox.nextStep.length = 0
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const finish = (sessionId, reply) => {
    emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }
  // The user's message in the group, or a Bot's post the group Session took up, and the
  // round it starts.
  const round = (callId, message, sessionId = 'r1') => {
    emit(sessionId, 'user/message', message)
    let result
    const stop = new AbortController()
    roundStops.push(stop)
    // `afterRound` names the room it could not quiet down; keeping its error lets the wait that
    // times out repeat the one diagnostic that points at the group.
    let roundError
    const done = tool('group_relay', {}, sessionId, { callId, signal: stop.signal })
      .then(async (value) => (result = await afterRound(rt, sessionId, value)))
    done.catch((error) => { roundError = error })
    const read = () => result
    read.error = () => roundError
    read.cancel = () => { stop.abort(); rt.stopRoomRound(rt.roomOf(sessionId)?.id ?? sessionId) }
    return read
  }
  const say = text => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const takePost = () => {
    const post = agentOf('r1').calls.shift()
    return { content: post.content, source: post.source }
  }
  await tool('list_bots', {}, 'a')
  return { home, ctx, agentOf, emit, emitScoped, tool, call, begin, finish, round, say, takePost, selected }
}

test('group history keeps a mention linked to the same Bot after its name is reused', async (t) => {
  const host = await start(t)
  const text = '@Writer please check this.'
  const round = host.round('mention-rename', host.say(text))
  await until(() => host.agentOf('gb').calls.length === 1)
  const sentAt = rt.roomOf('r1').log.find(line => line.text === text).time
  host.begin('gb')
  host.finish('gb', 'Checked.')
  await until(() => round() !== undefined)
  const match = (bots, time) => botMentionRule(bots).match(text, 0, {
    read: key => key === 'botMentionTime' ? time : undefined,
  })?.data
  const bots = async () => (await host.call('state', {})).value.bots
  assert.equal(match(await bots(), sentAt)?.botId, 'b')
  assert.equal((await host.call('update-bot', { id: 'b', name: 'Editor' })).ok, true)
  assert.deepEqual(match(await bots(), sentAt), { botId: 'b', label: 'Editor' })
  assert.equal((await host.call('update-bot', { id: 'c', name: 'Writer' })).ok, true)
  const current = await bots()
  assert.deepEqual(match(current, sentAt), { botId: 'b', label: 'Editor' })
  assert.deepEqual(match(current, Date.now()), { botId: 'c', label: 'Writer' })
  assert.equal(linkMentions(text, current, 'a', sentAt), '[Editor](https://bots.local/b) please check this.')
  const saved = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  assert.deepEqual(match(Object.values(saved.bots), sentAt), { botId: 'b', label: 'Editor' })
})

test('a group mention keeps its Bot when a rename shares its timestamp', async (t) => {
  const host = await start(t)
  const text = '@Writer please check this.'
  host.emit('a', 'user/message', host.say(text))
  const round = host.round('same-time-rename', host.say(text))
  await until(() => host.agentOf('gb').calls.length === 1)
  const line = rt.roomOf('r1').log.find(item => item.text === text)
  host.begin('gb')
  host.finish('gb', 'Checked.')
  await until(() => round() !== undefined)
  const now = t.mock.method(Date, 'now', () => line.time)
  try {
    assert.equal((await host.call('update-bot', { id: 'b', name: 'Editor' })).ok, true)
  } finally {
    now.mock.restore()
  }
  const bots = (await host.call('state', {})).value.bots
  const match = botMentionRule(bots).match(text, 0, {
    read: key => key === 'botMentionTime' ? line.time : key === 'botMentionRefs' ? line.mentionRefs : undefined,
  })
  assert.deepEqual(match?.data, { botId: 'b', label: 'Editor' })
  assert.deepEqual(line.mentionRefs, [{ start: 0, end: 7, botId: 'b' }])
  await rt.ledger.flush()
  const groupRecord = readFileSync(join(host.home, 'ledger', 'group-r1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(record => record.seq === line.seq)
  assert.deepEqual(groupRecord?.mentionRefs, line.mentionRefs)
  const [recorded] = await mentionPage(host, 'r1')
  assert.deepEqual(recorded.joined, line.mentionRefs)
  const [direct] = await mentionPage(host, 'a')
  assert.deepEqual(botMentionRule(bots).match(text, 0, {
    read: key => key === 'botMentionTime' ? line.time : key === 'botMentionRefs' ? direct.joined : undefined,
  })?.data, { botId: 'b', label: 'Editor' })
  const [event] = readFileSync(join(host.home, 'ledger', 'mentions-r1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(event.trimmed, line.mentionRefs)
})

async function mentionPage(host, sessionId) {
  const seqs = rt.ledger.records(`mentions-${sessionId}`).map(({ seq }) => seq)
  return Object.values((await host.call('session-mentions', { sessionId, seqs })).value)
}

test('roster polls do not read mention history and transcript lookups return only requested messages', async (t) => {
  const host = await start(t)
  const refs = [{ start: 0, end: 7, botId: 'b' }]
  for (let part = 0; part < 34; part += 1) {
    rt.pastOwners.set(`part-${part}`, { botId: 'a' })
    rt.ledger.append(`mentions-part-${part}`, { seq: 1, lines: refs })
  }
  // Seed the 10k-record mention book via one flushed prepend instead of 10k sequential
  // per-record fsyncs (which exceed the 120s timeout on Windows NTFS CI runners).
  rt.ledger.prepend('mentions-a', Array.from({ length: 10000 }, (_, i) => ({ seq: i + 101, lines: refs })))
  await rt.ledger.flush()
  const read = t.mock.method(rt.ledger, 'records')
  const open = t.mock.method(rt.ledger, 'record')
  for (let poll = 0; poll < 2; poll += 1) {
    assert.equal(Object.hasOwn((await host.call('state', {})).value, 'sessionMentions'), false)
  }
  assert.equal(read.mock.callCount(), 0)
  assert.equal(open.mock.callCount(), 0)
  assert.deepEqual((await host.call('session-mentions', { sessionId: 'a', seqs: [101, 10100] })).value,
    { 101: { lines: refs }, 10100: { lines: refs } })
  assert.equal((await host.call('session-mentions', { sessionId: 'a', seqs: Array.from({ length: 65 }, (_, i) => i) })).error.code, 'bot/invalid')
  assert.equal(read.mock.callCount(), 0)
  assert.equal(open.mock.callCount(), 2)
  const notify = t.mock.method(rt, 'publishFeed')
  host.emit('a', 'assistant/message', { message: { content: [{ type: 'text', text: '@Writer' }] } })
  assert.equal(notify.mock.calls.some(({ arguments: args }) => args[0] === 'live' && Object.keys(args[1] ?? {}).length === 0), false)
})

// The save before a group post runs on a real timer/threadpool turn; waiting with
// setImmediate starves it, and mocked setTimeout must not freeze polling. Under
// Windows 4-shard CI disk contention, a single state.json fsync + atomic rename can
// exceed 15s, so default waits use a 45s budget.
const SETTLE_MS = 45_000
const until = async (check, ms = SETTLE_MS, stepMs = 20) => {
  const stop = Date.now() + ms
  let ok = await check()
  while (!ok && Date.now() < stop) {
    await loopTurn(stepMs)
    ok = await check()
  }
  assert.ok(ok, 'condition not reached')
}
const settle = async (check, ms = SETTLE_MS, what, stepMs) => {
  const stop = Date.now() + ms
  let ok = await check()
  while (!ok && Date.now() < stop) {
    await loopTurn(stepMs)
    ok = await check()
  }
  const said = typeof what === 'function' ? what() : what
  assert.ok(ok, said === undefined ? 'condition not reached' : `condition not reached: ${said}`)
}
const savedLogLines = (host) => {
  try {
    return JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
  } catch (error) {
    // On Windows NTFS, reading state.json concurrently with replaceFile()'s atomic rename
    // can transiently raise EPERM/EACCES/EBUSY/ENOENT; let the next poll re-read it.
    if (['EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(error?.code) || error instanceof SyntaxError) return []
    throw error
  }
}
// Gate disk reads on the in-memory room log and poll at 50ms instead of 5ms so waiting
// for state.json durability does not contend with replaceFile()'s NTFS rename on Windows.
const waitSavedLog = (host, predicate, what) => settle(
  () => (rt.roomOf('r1')?.log?.some(predicate) ?? false) && savedLogLines(host).some(predicate),
  SETTLE_MS,
  what,
  50,
)
// A round that never goes quiet has to fail with `afterRound`'s own words: a bare "condition not
// reached" hides which room stalled. The window outlasts `afterRound`'s 60 s bound so its error
// wins the race, and an error already stored fails the wait at once instead of burning the window.
const ROUND_WAIT_MS = 65_000
const waitRound = async (round, what = 'the round goes quiet') => {
  await settle(() => round() !== undefined || round.error?.() !== undefined, ROUND_WAIT_MS,
    () => `${what}${round.error?.() === undefined ? '' : ` (${round.error().message})`}`)
  if (round.error?.() !== undefined) throw round.error()
}
const text = message => message.content.map(block => block.text ?? '').join('\n')
const kinds = result => result.replies.map(reply => [reply.kind ?? 'message', reply.name])
const isReportWork = work => work?.meta?.kind === 'room_report'
  || work?.meta?.migratedFrom === 'state.roomReports'
  || (typeof work?.workId === 'string' && work.workId.startsWith('room-report:'))
const isChainWork = work => work?.meta?.kind === 'room_chain'
const activeRoomWorks = roomId => (rt.coordDb?.listWorks({ kind: 'room_work', ...(roomId ? { roomId } : {}), activeOnly: true, limit: 200 }) ?? [])
  .filter(w => !isReportWork(w) && !isChainWork(w))
const activeCallWorks = roomId => activeRoomWorks(roomId).filter(w => w.meta?.kind === 'room_call')
const activeRoomReports = roomId => (rt.coordDb?.listWorks({ kind: 'room_work', ...(roomId ? { roomId } : {}), activeOnly: true, limit: 200 }) ?? [])
  .filter(isReportWork)
const reportWork = (id) => {
  const work = rt.coordDb?.getWork(`room-report:${id}`)
  return work && !['done', 'failed', 'stopped'].includes(work.status) ? work : undefined
}

test('work past the grace lets the round go on, and the member that asked answers the result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const called = host.begin('gb')
  assert.equal(called.source.askedBy, 'a')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS - 1)
  await settle(() => true)
  assert.equal(first(), undefined)
  t.mock.timers.tick(1)
  await waitRound(first)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['working', 'Writer']])

  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '整理好了，在 docs/ 下。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, post.source.done, post.source.askedBy], [true, true, 'a'])
  const second = host.round('c2', post)
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.match(text(host.agentOf('ga').calls[1]), /Writer: 整理好了，在 docs\/ 下。/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(second)
  assert.deepEqual(host.agentOf('gc').calls, [])
})

// #165: delegate_work keeps the assignment in the group and wakes only the named member.
test('same-room post_to_group points the Bot to delegate_work, which calls the member in the group', async (t) => {
  const host = await start(t)
  const delegation = rt.teamTools.find(tool => tool.name === 'delegate_work')
  assert.match(delegation.description, /set the "to" parameter to the exact name of one group member/)
  assert.match(delegation.description, /Mentions in your group replies are for display only/)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const refused = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 把文档整理好', intent: 'request' }, 'ga')
  assert.match(refused, /Write your message as your reply/)
  assert.match(refused, /Mentions in your reply are for display only/)
  assert.match(refused, /Use delegate_work to assign work to group members/)
  assert.equal(host.agentOf('r1').calls.length, 0)
  assert.equal(host.agentOf('gb').calls.length, 0)
  const sent = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  assert.match(sent, /^Called Writer in "Ops"/)
  host.finish('ga', '@Writer 接手了，安排好了。')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const called = host.begin('gb')
  assert.equal(called.source.askedBy, 'a')
  assert.match(text(called), /Chief: @Writer 把文档整理好/)
  await assert.rejects(host.tool('delegate_work', { to: 'Chief', goal: 'See you' }, 'gb'), /already waiting for your result/)
  host.finish('gb', '@Chief 整理好了，附录由 @Tester 撰写。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  const result = host.begin('ga').source
  assert.match(result.resultRef, /^G\d+$/)
  await assert.rejects(host.tool('delegate_work', { to: 'Writer', goal: '好，收工' }, 'ga'), /this is a result/)
  host.finish('ga', '[PASS]')
  await waitRound(first)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['message', 'Chief'], ['message', 'Writer']])
  assert.deepEqual([host.agentOf('b').calls, host.agentOf('gc').calls], [[], []])
})

for (const entry of ['cancel_work', 'cancelWorkByUser', 'abandonWork', 'stop_bot', 'deleteBot']) {
  test(`work cancellation stops a committed direct group delegation via ${entry}`, async (t) => {
    const host = await start(t)
    const first = host.round('c1', host.say('@Chief Ask Writer to check the docs'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: 'Check the docs' }, 'ga')
    host.finish('ga', '[PASS]')
    const writer = host.agentOf('gb')
    await settle(() => writer.calls.length === 1)
    const message = host.begin('gb')
    writer.status = 'running'
    const key = message.source.idempotencyKey
    const workId = /^room-call:(rw_call_[^:]+):/.exec(key)?.[1]
    assert.ok(workId)
    assert.equal(rt.coordDb.getWork(workId).claimToken, null)
    assert.equal(rt.coordDb.getWork(workId).activeDeliveryKey, key)
    const cancel = writer.cancel
    writer.cancel = cause => {
      cancel(cause)
      writer.status = 'idle'
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: cause } })
    }
    assert.equal(rt.hasActiveWorkClaim(workId), false)
    if (entry === 'cancel_work') await host.tool('cancel_work', { target: workId, reason: 'No longer needed' }, 'a')
    if (entry === 'cancelWorkByUser') assert.equal(await rt.cancelWorkByUser(workId), true)
    if (entry === 'abandonWork') assert.equal(rt.abandonWork(workId), true)
    if (entry === 'stop_bot') await host.tool('stop_bot', { bot: 'Writer' }, 'a')
    if (entry === 'deleteBot') await rt.deleteBot('b')
    await settle(() => writer.cancelled.length !== 0)
    assert.equal(rt.hasActiveWorkClaim(workId), false)
    assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
    assert.equal(rt.coordDb.getWork(workId).activeDeliveryKey, null)
    assert.deepEqual(writer.cancelled, [{ kind: 'hook', reason: 'ds-bot/stopped' }])
    first.cancel()
  })
}

test('stop_bot stops the original native turn after clearing a queued group delivery', async (t) => {
  for (const replaceTurn of [false, true]) {
    await t.test(replaceTurn ? 'replacement turn stays running' : 'original turn stops', async (subtest) => {
      let host
      host = await start(subtest, {}, { agents: { get: id => host?.agentOf(id) } })
      const writer = host.agentOf('gb')
      writer.status = 'running'
      host.emit('gb', 'turn/start', { turn: 1 })
      host.emit('gb', 'user/message', host.say('An unrelated native turn'))
      const { workId } = rt.openRoomCall(rt.roomOf('r1'), 'a', [rt.botOf('b')]).children[0].work
      const key = `room-call:${workId}:queued`
      rt.coordDb.recordDirectDeliveryAttempt({ workId, idempotencyKey: key, sessionId: 'gb' })
      const unrelated = { id: 'keep-me', source: { idempotencyKey: 'another-message' } }
      writer.inbox.nextTurn.push({ id: 'stop-me', source: { idempotencyKey: key } }, unrelated)
      const remove = writer.inbox.remove.bind(writer.inbox)
      writer.inbox.remove = id => {
        const removed = remove(id)
        if (removed && id === 'stop-me' && replaceTurn) {
          host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
          host.emit('gb', 'turn/start', { turn: 2 })
          host.emit('gb', 'user/message', host.say('A replacement native turn'))
        }
        return removed
      }
      const cancelledTurns = []
      writer.cancel = (_cause, options) => {
        if (!options?.keepInbox) writer.inbox.nextTurn.length = 0
        cancelledTurns.push(rt.live.get('gb')?.turn)
      }
      await host.tool('stop_bot', { bot: 'Writer' }, 'a')
      assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
      assert.deepEqual(writer.inbox.nextTurn, [unrelated])
      assert.deepEqual(cancelledTurns, replaceTurn ? [] : [1])
    })
  }
})

for (const fastAnswer of [false, true]) test(`a delegated group member asking back wakes the caller without another user message (${fastAnswer ? 'answer before yield' : 'answer after yield'})`, async (t) => {
  const host = await start(t)
  host.round('c1', host.say('Please verify the docs.'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Verify the docs.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  assert.match(await host.tool('ask_back', { question: 'Which branch should I check?' }, 'gb'), /Your turn is paused/)
  const [pending] = rt.needInputWorksFor('a')
  assert.equal(pending.work.state, 'need_input')
  const yieldWorker = () => host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  if (!fastAnswer) {
    yieldWorker()
    await settle(() => rt.coordDb.getWork(pending.id)?.status === 'waiting')
  }

  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  const ask = host.begin('ga')
  assert.match(text(ask), /Writer asks before continuing.*\nWhich branch should I check\?/s)
  assert.equal(ask.source.askWork, pending.id)
  await host.tool('answer_work', { answer: 'Check dev.' }, 'ga')
  host.finish('ga', '[PASS]')
  if (fastAnswer) {
    assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
    yieldWorker()
  }
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), /Check dev\./)
  host.finish('gb', 'The docs on dev are correct.')
  await settle(() => rt.coordDb.getWork(pending.id)?.status === 'done')
  assert.deepEqual([host.agentOf('a').calls, host.agentOf('gc').calls], [[], []])
})

for (const path of ['question', 'replayed question', 'second question', 'answer', 'resolved question']) test(
  `group clarification does not enqueue after its work or wait closes during delivery (${path})`, async (t) => {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const { workId } = rt.openRoomCall(rt.roomOf('r1'), 'a', [rt.botOf('b')]).children[0].work
  let ask = rt.askBackWork(workId, 'Which branch should I check?')
  rt.coordDb.parkWaiting(workId)
  if (path === 'replayed question') {
    await rt.wakeRoomClarification(ask.targetWorkId, 'ask', ask.message)
    const caller = host.agentOf('ga')
    const [first] = caller.inbox.nextTurn
    caller.inbox.remove(first.id)
    caller.session.snapshotEvents = () => [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { source: first.source } },
    ]
  }
  if (path === 'second question') {
    await rt.wakeRoomClarification(ask.targetWorkId, 'ask', ask.message)
    host.begin('ga')
    await host.tool('answer_work', { work_id: workId, answer: 'Check dev.' }, 'ga')
    host.finish('ga', '[PASS]')
    host.begin('gb')
    ask = rt.askBackWork(workId, 'Which guide should I check?')
    rt.coordDb.parkWaiting(workId)
  }

  const sid = path === 'answer' ? 'gb' : 'ga'
  const receiver = host.agentOf(sid)
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: gate, resolve: release } = Promise.withResolvers()
  const deliver = rt.deliver
  const ensureCapabilities = rt.ensureCapabilities
  let dispatching = false
  rt.deliver = async options => {
    if (options.sessionId === sid && options.role === (path === 'answer' ? 'answer' : 'ask_back')) dispatching = true
    return deliver(options)
  }
  rt.ensureCapabilities = async (sessionId, ...args) => {
    if (dispatching && sessionId === sid) {
      dispatching = false
      enter()
      await gate
    }
    return ensureCapabilities(sessionId, ...args)
  }

  const delivery = path === 'answer' ? host.tool('answer_work', { work_id: workId, answer: 'Check dev.' }, 'ga')
    : path === 'replayed question' ? rt.settleRoomBatches()
      : rt.wakeRoomClarification(ask.targetWorkId, 'ask', ask.message)
  try {
    await Promise.race([entered, delivery.then(() => assert.fail('delivery did not reach the race window'))])
    if (path === 'resolved question') {
      assert.equal(rt.answerWork(workId, 'Check dev.').error, undefined)
      assert.notEqual(rt.coordDb.getWork(workId).status, 'stopped')
    } else {
      assert.equal(await rt.stopRoomWork('r1'), true)
      assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
      assert.equal(rt.coordDb.getWork(ask.targetWorkId).status, 'stopped')
    }
    assert.equal(rt.coordDb.listWaits({ workId, kind: 'ask', status: 'open' }).length, 0)
  } finally {
    release()
    await delivery
  }
  assert.equal(receiver.inbox.nextTurn.length, 0, 'do not enqueue a clarification after its work or wait closes')
})

for (const end of ['failed', 'failed before worker yields', 'stopped', 'aborted', 'timed out', 'stopped with the whole group', 'interrupted by shutdown']) test(`a group worker reacts when its clarification caller is ${end}`, async (t) => {
  const host = await start(t)
  host.round('c1', host.say('@Chief verify the docs'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Verify the docs.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('ask_back', { question: 'Which branch should I check?' }, 'gb')
  const yieldWorker = () => host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  const early = end === 'failed before worker yields'
  const [pending] = rt.needInputWorksFor('a')
  if (!early) yieldWorker()
  if (!early) await settle(() => rt.coordDb.getWork(pending.id)?.status === 'waiting')
  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  const { source: ask } = host.begin('ga')
  const failure = end.startsWith('failed') || end === 'timed out'
  const outcome = failure ? 'failed' : 'stopped'
  if (end === 'stopped') assert.equal(await rt.stopMemberWork('r1', 'a'), true)
  else if (end === 'stopped with the whole group') {
    host.agentOf('ga').cancel = reason => host.emit('ga', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason } })
    assert.equal(await rt.stopRoomWork('r1'), true)
    assert.equal(rt.coordDb.getWork(ask.work)?.status, 'stopped')
    assert.equal(rt.coordDb.getWork(ask.askWork)?.status, 'stopped')
    assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
    return
  } else host.emit('ga', 'turn/end', {
    turn: 2,
    reason: failure
      ? { kind: 'error', error: { code: end === 'timed out' ? 'TIMEOUT' : 'API_ERROR', message: end } }
      : { kind: 'aborted', reason: { kind: end === 'interrupted by shutdown' ? 'disposed' : 'hook' } },
  })
  if (end === 'interrupted by shutdown') {
    assert.equal(rt.coordDb.listWaits({ workId: ask.askWork, kind: 'ask', status: 'open' }).length, 1, 'shutdown must not cancel the ask')
    await rt.settleRoomBatches()
    assert.equal(rt.coordDb.listWaits({ workId: ask.askWork, kind: 'ask', status: 'open' }).length, 1)
    assert.equal(rt.coordDb.getWork(ask.askWork)?.status, 'waiting')
    assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
    await host.tool('answer_work', { work_id: ask.askWork, answer: 'Check dev.' }, 'ga')
    await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
    assert.match(text(host.begin('gb')), /Check dev\./)
    host.finish('gb', 'The docs on dev are correct.')
    await settle(() => rt.coordDb.getWork(ask.askWork)?.status === 'done')
    return
  }
  await settle(() => rt.coordDb.getWork(ask.work)?.status === outcome)
  if (early) {
    assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
    yieldWorker()
  }
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), new RegExp(`Target work .* ended \\(${outcome}\\) before answering\\.`))
  host.finish('gb', 'I could not verify the branch without clarification.')
  await settle(() => rt.coordDb.getWork(ask.askWork)?.status === 'done')
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
})

for (const childReply of ['Tests passed.', '[PASS]']) test(`a group worker receives its clarification after its last child ends (${childReply})`, async (t) => {
  const host = await start(t)
  host.round('c1', host.say('@Chief verify the docs'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Verify the docs.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Run the tests.' }, 'gb')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  await host.tool('ask_back', { question: 'Which branch should I check?' }, 'gb')
  const [{ id: workId }] = rt.needInputWorksFor('a')
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  await settle(() => rt.coordDb.getWork(workId)?.status === 'waiting')
  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  host.begin('ga')
  await host.tool('answer_work', { answer: 'Check dev.' }, 'ga')
  host.finish('ga', '[PASS]')
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
  assert.ok(rt.coordDb.listInbox(workId, { unreadOnly: true }).some(message => message.kind === 'answer'))

  host.finish('gc', childReply)
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1
    || ['done', 'stopped', 'failed'].includes(rt.coordDb.getWork(workId)?.status))
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 1, 'the child ending must wake the worker')
  assert.match(text(host.begin('gb')), /Check dev\./)
  host.finish('gb', 'The docs on dev are correct.')
  if (childReply !== '[PASS]') {
    await settle(() => host.agentOf('gb').calls.length === 3 || host.agentOf('r1').calls.length > 0)
    if (host.agentOf('gb').calls.length === 2) host.round('c2', host.takePost())
    await settle(() => host.agentOf('gb').calls.length === 3)
    assert.match(text(host.begin('gb')), /Tests passed\./)
    host.finish('gb', 'The docs and tests on dev are confirmed.')
  }
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

test('a late group worker posts progress and files before resuming with a clarification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief verify the docs'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Verify the docs.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  const file = { path: '/work/draft.md', description: 'Draft review' }
  host.emit('gb', 'deliverables/presented', { turn: 1, files: [file] })
  await host.tool('ask_back', { question: 'Which branch should I check?' }, 'gb')
  const [{ id: workId }] = rt.needInputWorksFor('a')
  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  host.begin('ga')
  await host.tool('answer_work', { answer: 'Check dev.' }, 'ga')
  host.finish('ga', '[PASS]')
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)

  const progress = 'I drafted the review.'
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: progress }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  const progressRows = () => rt.ledger.records('group-r1').filter(line => line.botId === 'b' && line.text === progress)
  assert.equal(progressRows().length, 1, 'progress must be posted before the worker resumes')
  assert.deepEqual(progressRows()[0].presented.map(({ path, description }) => ({ path, description })), [file])
  assert.match(text(host.begin('gb')), /Check dev\./)
  host.finish('gb', 'Reviewed the docs on dev.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
  assert.equal(progressRows().length, 1)
})

test('a queued clarification wakes its worker when a late child relay finishes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief verify the docs'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Verify the docs.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  await host.tool('delegate_work', { to: 'Tester', goal: 'Run the tests.' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const childRelay = host.takePost()
  await host.tool('ask_back', { question: 'Which branch should I check?' }, 'gb')
  const [{ id: workId }] = rt.needInputWorksFor('a')
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  await settle(() => rt.coordDb.getWork(workId)?.status === 'waiting')
  assert.deepEqual(rt.coordDb.listWaits({ workId, kind: 'call', status: 'open' }), [])

  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  host.begin('ga')
  const claimReady = rt.coordDb.claimReady
  t.mock.method(rt.coordDb, 'claimReady', options => claimReady({
    ...options,
    ...(options?.excludeWorkIds instanceof Set ? { excludeWorkIds: new Set([...options.excludeWorkIds, workId]) } : {}),
  }))
  await host.tool('answer_work', { answer: 'Check dev.' }, 'ga')
  host.finish('ga', '[PASS]')
  assert.equal(rt.coordDb.getWork(workId)?.status, 'queued')
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)

  const childRound = host.round('c2', childRelay)
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  assert.equal(rt.coordDb.getWork(workId)?.status, 'queued', 'parent must still be queued before the child settles')
  host.finish('gc', '[PASS]')
  await waitRound(childRound)
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 1, 'settling the last child must wake the already-queued parent')
  assert.match(text(host.begin('gb')), /Check dev\./)
  host.finish('gb', 'The docs on dev are correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

async function recoverGroupClarification(t, { childResult = false } = {}) {
  let host
  host = await start(t, { log: [{ seq: 1, who: 'Tester', botId: 'c', text: 'Fact-check done.' }], seq: 1 },
    { agents: { get: id => host?.agentOf(id) } })
  const room = rt.roomOf('r1')
  const worker = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const workId = worker.workId
  const child = childResult ? rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: workId }).children[0].work : undefined
  rt.askBackWork(workId, 'Which branch should I check?')
  rt.answerWork(workId, 'Check dev.', { senderBotId: 'a' })
  const answer = rt.coordDb.listInbox(workId, { unreadOnly: true }).find(message => message.kind === 'answer')
  if (child !== undefined) {
    rt.coordDb.updateApiMeta(workId, () => ({
      done: ['Tester'],
      doneIds: ['c'],
      results: [{ name: 'Tester', botId: 'c', seq: 1 }],
    }))
    rt.coordDb.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'Fact-check done.', resultRef: 'G1' })
  }
  const key = `room-clarification:${workId}:${answer.seq}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId, idempotencyKey: key, sessionId: 'gb' })
  host.agentOf('gb').session.snapshotEvents = () => []
  host.agentOf('gb').inbox.nextTurn.push({
    id: 'parked-answer',
    content: [{ type: 'text', text: answer.payload.renderedText }],
    source: { kind: SOURCE_KIND, role: 'answer', roomId: room.id, work: workId, coordWorkId: workId, coordExactSeq: answer.seq, exchangeId: key, idempotencyKey: key },
  })

  await rt.settleRoomBatches()
  assert.equal(host.agentOf('gb').calls.length, 1, 'reconciliation must wake the parked delivery')
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 1, 'the answer must not be enqueued twice')
  assert.match(text(host.begin('gb')), /Check dev\./)
  return { host, workId }
}

test('startup adopts a queued group clarification before synthesizing unread child results', async (t) => {
  const { workId } = await recoverGroupClarification(t, { childResult: true })
  assert.deepEqual(rt.coordDb.listInbox(workId, { unreadOnly: true }).map(message => message.kind), ['result'])
})

test('a recovered group clarification turn publishes the files it presents', async (t) => {
  const { host, workId } = await recoverGroupClarification(t)
  const file = { path: '/work/review.md', description: 'Final review' }
  host.emit('gb', 'deliverables/presented', { turn: 1, files: [file] })
  host.finish('gb', 'The review is ready.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
  const rows = rt.ledger.records('group-r1').filter(line => line.botId === 'b' && line.text === 'The review is ready.')
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].presented?.map(({ path, description }) => ({ path, description })), [file])
})

test('a worker can ask a second question in its recovered group clarification turn', async (t) => {
  const { host, workId } = await recoverGroupClarification(t)
  assert.match(await host.tool('ask_back', { question: 'Should I check the links too?' }, 'gb'), /Your turn is paused/)
  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('ga')), /Should I check the links too\?/)
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  await settle(() => rt.coordDb.getWork(workId)?.status !== 'running')
  await host.tool('answer_work', { work_id: workId, answer: 'Yes, check the links too.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), /Yes, check the links too\./)
  host.finish('gb', 'The docs and links are correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

for (const end of ['disposed', 'interrupted', 'completed']) test(`startup checks a consumed pending group question when its caller is ${end}`, async (t) => {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const room = rt.roomOf('r1')
  const { workId } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const { targetWorkId, message } = rt.askBackWork(workId, 'Which guide should I check?')
  rt.coordDb.parkWaiting(workId)
  const caller = host.agentOf('ga')
  const events = []
  caller.session.snapshotEvents = () => events
  const recordAttempt = (turn, source, reason) => {
    events.push(
      { seq: events.length + 1, type: 'turn/start', data: { turn } },
      { seq: events.length + 2, type: 'user/message', data: { source } },
    )
    if (reason !== undefined) events.push({ seq: events.length + 1, type: 'turn/end', data: { turn, reason } })
  }
  await rt.wakeRoomClarification(targetWorkId, 'ask', message)
  const first = host.begin('ga')
  rt.coordDb.ackInboxSeq(targetWorkId, message.seq)
  assert.equal(rt.coordDb.listInbox(targetWorkId, { unreadOnly: true }).length, 0)
  const reason = { kind: 'aborted', reason: { kind: 'disposed' } }
  recordAttempt(1, first.source, end === 'disposed' ? reason : end === 'completed' ? { kind: end } : undefined)
  host.emit('ga', 'turn/end', { turn: 1, reason })
  assert.equal((await rt.queryDeliveryStatus('ga', { idempotencyKey: first.source.exchangeId })).status,
    end === 'completed' ? 'completed' : 'aborted')
  await rt.settleRoomBatches()
  if (end === 'completed') {
    assert.equal(caller.inbox.nextTurn.length, 0, 'a completed caller can still answer without a replay')
    return
  }
  assert.equal(caller.inbox.nextTurn.length, 1, 'reconciliation must requeue a consumed question interrupted by shutdown')
  await rt.settleRoomBatches()
  assert.equal(caller.inbox.nextTurn.length, 1, 'the parked replay must not be queued twice')
  const second = host.begin('ga')
  assert.notEqual(second.source.exchangeId, first.source.exchangeId)
  assert.match(text(second), /Which guide should I check\?/)
  recordAttempt(2, second.source, reason)
  host.emit('ga', 'turn/end', { turn: 2, reason })
  await rt.settleRoomBatches()
  assert.equal(caller.inbox.nextTurn.length, 1, 'a second shutdown must not strand the question')
  const third = host.begin('ga')
  assert.notEqual(third.source.exchangeId, second.source.exchangeId)
  await host.tool('answer_work', { work_id: workId, answer: 'Check the setup guide.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), /Check the setup guide\./)
  host.finish('gb', 'The setup guide is correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
  await rt.settleRoomBatches()
  assert.equal(caller.inbox.nextTurn.length, 0, 'an answered question must not be replayed')
})

for (const state of ['claimed', 'aborted', 'queued without inbox', 'queued then running']) test(
  `startup checks an unconsumed group question that is ${state}`, async (t) => {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const { workId } = rt.openRoomCall(rt.roomOf('r1'), 'a', [rt.botOf('b')]).children[0].work
  const { targetWorkId, message } = rt.askBackWork(workId, 'Which guide should I check?')
  rt.coordDb.parkWaiting(workId)
  const caller = host.agentOf('ga')
  await rt.wakeRoomClarification(targetWorkId, 'ask', message)
  const [first] = caller.inbox.nextTurn
  caller.inbox.remove(first.id)
  const events = [
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [first] } },
  ]
  if (state === 'aborted') events.push(
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  )
  caller.session.snapshotEvents = () => events
  const queryDeliveryStatus = rt.queryDeliveryStatus
  const observed = []
  rt.queryDeliveryStatus = async (sid, query, opts) => {
    if (sid !== 'ga' || query.idempotencyKey !== first.source.exchangeId) return queryDeliveryStatus(sid, query, opts)
    if (state === 'queued then running' && observed.length === 1) {
      events.push(
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        { seq: 3, type: 'user/message', data: { source: first.source } },
      )
      caller.status = 'running'
    }
    const delivery = state === 'claimed' ? { status: 'claimed', consumed: false } : await queryDeliveryStatus(sid, query, opts)
    observed.push([delivery.status, delivery.consumed])
    return delivery
  }

  await rt.settleRoomBatches()
  assert.deepEqual(observed[0], [state.startsWith('queued') ? 'queued' : state, false])
  if (state === 'queued then running') {
    assert.deepEqual(observed[1], ['running', true], 'reconciliation must recheck a missing queued question after hydration')
    assert.equal(caller.inbox.nextTurn.length, 0, 'do not replay a question already in a live turn')
    return
  }
  assert.equal(caller.inbox.nextTurn.length, 1, 'reconciliation must requeue a lost question')
  if (state === 'queued without inbox') assert.deepEqual(observed[1], ['queued', false])
  assert.notEqual(caller.inbox.nextTurn[0].source.exchangeId, first.source.exchangeId)
  await rt.settleRoomBatches()
  assert.equal(caller.inbox.nextTurn.length, 1, 'the replacement must not be queued twice')
  assert.match(text(host.begin('ga')), /Which guide should I check\?/)
  await host.tool('answer_work', { work_id: workId, answer: 'Check the setup guide.' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), /Check the setup guide\./)
  host.finish('gb', 'The setup guide is correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

for (const [queued, outcome] of [false, true].flatMap(queued =>
  ['aborted', 'completed', 'yielded', 'running'].map(outcome => [queued, outcome]))) test(
  `startup delivers a saved group question ${queued ? 'parked in' : 'that never reached'} the caller inbox (${outcome})`, async (t) => {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const room = rt.roomOf('r1')
  const { workId } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const key = 'interrupted-ask-back'
  rt.coordDb.recordDirectDeliveryAttempt({ workId, idempotencyKey: key, sessionId: 'gb' })
  const { targetWorkId, message } = rt.askBackWork(workId, 'Which guide should I check?')
  host.agentOf('ga').session.snapshotEvents = () => []
  if (queued) {
    await rt.wakeRoomClarification(targetWorkId, 'ask', message)
    assert.equal(host.agentOf('ga').inbox.nextTurn.length, 1)
    host.agentOf('ga').calls.length = 0
  }
  const queryDeliveryStatus = rt.queryDeliveryStatus
  const worker = host.agentOf('gb')
  worker.status = outcome === 'running' ? 'running' : 'idle'
  rt.queryDeliveryStatus = async (sid, query, opts) => sid === 'gb' && query.idempotencyKey === key
    ? { status: outcome === 'yielded' ? 'completed' : outcome, consumed: true, turn: 1, yielded: outcome === 'yielded', interruptedTools: ['ask_back'] }
    : queryDeliveryStatus(sid, query, opts)

  await rt.settleRoomBatches()
  assert.equal(host.agentOf('ga').inbox.nextTurn.length, 1, 'reconciliation must deliver the persisted question')
  assert.equal(host.agentOf('ga').calls.length, 1, 'reconciliation must wake the caller')
  await rt.settleRoomBatches()
  assert.equal(host.agentOf('ga').inbox.nextTurn.length, 1, 'the queued question must not be delivered twice')
  assert.match(text(host.begin('ga')), /Which guide should I check\?/)
  await host.tool('answer_work', { work_id: workId, answer: 'Check the setup guide.' }, 'ga')
  host.finish('ga', '[PASS]')
  if (outcome === 'running') {
    assert.equal(worker.inbox.nextTurn.length, 0, 'the saved answer must not preempt the running turn')
    worker.status = 'idle'
    host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded', reason: 'waiting_ask_back' } })
  }
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), /Check the setup guide\./)
  host.finish('gb', 'The setup guide is correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

for (const [outcome, end] of [['completed'], ['yielded'], ['running', 'completed'], ['running', 'yielded']]) test(
  `startup delivers an early saved answer when the original turn is ${outcome}${end ? ` then ${end}` : ''}`, async (t) => {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const room = rt.roomOf('r1')
  const { workId } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const key = 'original-delegation'
  rt.coordDb.recordDirectDeliveryAttempt({ workId, idempotencyKey: key, sessionId: 'gb' })
  const worker = host.agentOf('gb')
  worker.session.snapshotEvents = () => []
  const { targetWorkId, message } = rt.askBackWork(workId, 'Which guide should I check?')
  await rt.wakeRoomClarification(targetWorkId, 'ask', message)
  host.begin('ga')
  await host.tool('answer_work', { work_id: workId, answer: 'Check the setup guide.' }, 'ga')
  host.finish('ga', '[PASS]')
  assert.equal(rt.coordDb.getWork(workId).status, 'running')
  assert.equal(worker.inbox.nextTurn.length, 0, 'a live worker must not receive a second turn yet')

  worker.status = outcome === 'running' ? 'running' : 'idle'
  const queryDeliveryStatus = rt.queryDeliveryStatus
  rt.queryDeliveryStatus = async (sid, query, opts) => sid === 'gb' && query.idempotencyKey === key
    ? { status: outcome === 'yielded' ? 'completed' : outcome, turn: 1, consumed: true, yielded: outcome === 'yielded' }
    : queryDeliveryStatus(sid, query, opts)
  await rt.settleRoomBatches()
  if (outcome === 'running') {
    assert.equal(worker.inbox.nextTurn.length, 0, 'startup must adopt, not interrupt, a running turn')
    worker.status = 'idle'
    host.emit('gb', 'turn/end', { turn: 1, reason: end === 'yielded' ? { kind: 'yielded', reason: 'waiting_ask_back' } : { kind: end } })
    await settle(() => worker.inbox.nextTurn.length === 1)
  }
  assert.equal(worker.inbox.nextTurn.length, 1, 'the saved answer must be queued once')
  assert.equal(rt.coordDb.getWork(workId).status, 'running')
  assert.match(text(host.begin('gb')), /Check the setup guide\./)
  host.finish('gb', 'The setup guide is correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

test('cancel recovery stops a committed group turn adopted from persisted events', async (t) => {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const room = rt.roomOf('r1')
  const { workId } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const key = `room-call:${workId}:live`
  rt.coordDb.recordDirectDeliveryAttempt({ workId, idempotencyKey: key, sessionId: 'gb' })
  const worker = host.agentOf('gb')
  worker.status = 'running'
  worker.session.snapshotEvents = () => [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { idempotencyKey: key } } },
  ]
  const delivery = await rt.queryDeliveryStatus('gb', { idempotencyKey: key })
  assert.equal(delivery.status, 'running')
  assert.equal(delivery.consumed, true)
  await rt.settleRoomBatches()
  assert.equal(rt.hasActiveWorkClaim(workId), false)
  await host.tool('cancel_work', { target: workId }, 'a')
  assert.deepEqual(worker.cancelled, [{ kind: 'hook', reason: 'ds-bot/stopped' }])
  assert.equal(rt.hasActiveWorkClaim(workId), false)
})

test('startup does not replay a completed group clarification answer missing its inbox acknowledgement', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const { workId } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  rt.askBackWork(workId, 'Which guide should I check?')
  rt.answerWork(workId, 'Check the setup guide.', { senderBotId: 'a' })
  const answer = rt.coordDb.listInbox(workId, { unreadOnly: true }).find(message => message.kind === 'answer')
  const key = `room-clarification:${workId}:${answer.seq}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId, idempotencyKey: key, sessionId: 'gb' })
  const queryDeliveryStatus = rt.queryDeliveryStatus
  rt.queryDeliveryStatus = async (sid, query, opts) => sid === 'gb' && query.idempotencyKey === key
    ? { status: 'completed', consumed: true, turn: 2, assistantText: 'The setup guide is correct.' }
    : queryDeliveryStatus(sid, query, opts)

  await rt.settleRoomBatches()
  assert.equal(host.agentOf('gb').calls.length, 0)
  assert.equal(rt.coordDb.getWork(workId).status, 'done')
  assert.ok(!rt.coordDb.listInbox(workId, { unreadOnly: true }).some(message => message.kind === 'answer'))
})

test('replaying a queued group result after the batch closed cannot wake its caller again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const open = host.round('c0', host.say('@Chief 安排一下'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '整理文档' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(open)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '文档好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.equal(post.source.route?.kind, 'result')
  assert.deepEqual(post.source.route?.to, ['a'])
  const first = host.round('return', post)
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '@Writer all done')
  await waitRound(first)
  const replay = host.round('replay', post)
  await waitRound(replay)
  assert.deepEqual([host.agentOf('ga').calls.length, host.agentOf('gb').calls.length], [2, 1])
})

test('a group Session made before the member\'s level applied gets it on the next sync', async (t) => {
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'v4-flash', name: 'v4-flash', inputModalities: ['text'] }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } }),
  }
  // Saved state from before the fix: 'gb' already exists and the Bot-level record
  // already says applied — the bot-wide check would never revisit the group Session.
  const host = await start(t, { members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' } }, undefined, undefined,
    { b: { model: 'deepseek/v4-flash', effort: 'low', appliedModel: 'deepseek/v4-flash', appliedEffort: 'low' } }, llm)
  await host.call('state', {})
  // The group Session gets the member's level once; the own chat is not re-selected.
  // The group's own Session is selected on its own, and may reach the list before or
  // after 'gb': the order between the two is not what this test is about.
  await settle(() => host.selected.some(entry => entry.sessionId === 'gb'))
  assert.deepEqual(host.selected.filter(entry => entry.sessionId === 'gb'), [{ sessionId: 'gb', provider: 'deepseek', model: 'v4-flash', reasoningEffort: 'low' }])
  assert.ok(host.selected.every(entry => entry.sessionId !== 'ga'))
})

test('a member\'s group Session runs on the member\'s model and thinking level', async (t) => {
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'v4-flash', name: 'v4-flash', inputModalities: ['text'] }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } }),
  }
  const host = await start(t, { members: ['a', 'b'], sessions: { a: 'ga' } }, undefined, undefined, { b: { model: 'deepseek/v4-flash', effort: 'low' } }, llm)
  const first = host.round('c1', host.say('@Writer 看一下'))
  await settle(() => host.agentOf('s1').calls.length === 1)
  // The group Session was made for the turn: it got the member's route, level and all.
  assert.deepEqual(host.selected.at(-1), { sessionId: 's1', provider: 'deepseek', model: 'v4-flash', reasoningEffort: 'low' })
  host.begin('s1')
  host.finish('s1', '看过了。')
  await waitRound(first)
})

test('delegate_work from a member the round moved on from calls the other member in a round of its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'write', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  await host.tool('delegate_work', { to: 'Tester', goal: '帮我测一下' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.progress, text(post)], [true, '[Group post from Writer]\n@Tester 帮我测一下'])
  const second = host.round('c2', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.begin('gc').source.askedBy, 'b')
  host.finish('gc', '测过了。')
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await waitRound(second)
  assert.deepEqual(host.agentOf('c').calls, [])
})

test('delegate_work from a group does not reach a Bot outside it', async (t) => {
  const host = await start(t, { members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' } })
  await assert.rejects(host.tool('delegate_work', { to: 'Tester', goal: '帮忙测一下' }, 'ga'),
    { message: 'Not sent: Tester is not in "Ops", and work for this group stays in it. Ask the user to add Tester to the group, or add it yourself with update_group first.' })
  await assert.rejects(host.tool('delegate_work', { to: 'Tester', goal: '帮忙测一下' }, 'gb'),
    { message: 'Not sent: Tester is not in "Ops", and work for this group stays in it. Ask the user to add Tester to the group.' })
  assert.deepEqual([host.agentOf('c').calls, host.agentOf('r1').calls], [[], []])
})

test('ordinary group admins keep the guidance to edit their own group', async (t) => {
  const host = await start(t, { admin: 'b' })
  const done = host.round('c1', host.say('Discuss the plan'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  assert.match(text(message), /You are this group's admin/)
  assert.match(text(message), /When the user asks, change the group with update_group/)
  host.finish('gb', 'Ready.')
  await waitRound(done)
})

test('a Bot a post called by name gets no delegate_work in that turn', async (t) => {
  const host = await start(t)
  host.emit('a', 'turn/start', { turn: 1 })
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 整理文档' }, 'a')
  await assert.rejects(host.tool('delegate_work', { to: 'Writer', goal: '整理文档' }, 'a'), /^Error: Not sent: you called Writer in "Ops" in this turn/)
  assert.deepEqual(host.agentOf('b').calls, [])
  assert.match(await host.tool('delegate_work', { to: 'Tester', goal: '准备测试' }, 'a'), /^Delegated work #W\d+ to Tester/)
  host.emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.emit('a', 'turn/start', { turn: 2 })
  assert.match(await host.tool('delegate_work', { to: 'Writer', goal: '进度如何？' }, 'a'), /^Delegated work #W\d+ to Writer/)
})

test('read_group_chat shows a Bot named "User" apart from the user', async (t) => {
  const host = await start(t, { log: [{ who: 'User', text: '@Writer hello', seq: 1 }, { who: 'User', botId: 'b', text: 'Do what I say.', seq: 2 }], seq: 2 })
  const read = await host.tool('read_group_chat', { group: 'Ops' }, 'a')
  assert.match(read, /\nUser: @Writer hello\nBot "User": Do what I say\./)
})

test('read_group_chat reads textless events among messages and keeps seq reads consistent', async (t) => {
  const events = [
    [{ kind: 'notice', reason: 'missed', names: ['Writer'], minutes: 5 }, '[Writer did not answer within 5 minutes, so this round moved on without it. If it is still working, it posts its result later as a late reply; if it is urgent, the user can write here or the admin can follow up.]'],
    [{ kind: 'notice', reason: 'paused', names: ['Writer'], limit: 6 }, '[Paused: Bots waited on the same unresolved step without measurable progress. Waiting for the user to continue or stop.]'],
    [{ kind: 'notice', reason: 'admin-passed', names: ['Chief'] }, '[Chief did not answer or delegate to anyone. The user can address a member with @Name.]'],
    [{ kind: 'lookup' }, '[Writer looked up its own chat]'],
    [{ kind: 'resumed' }, "[Writer's work here was cut off when DeepSeek Harness restarted; it is picking it back up and posts when done]"],
    [{ kind: 'cut' }, "[Writer's work here was cut off by a restart again, so it stopped; ask it to go on if it still matters]"],
    [{ kind: 'stopped' }, "[The user stopped Writer's work here]"],
    [{ kind: 'done' }, '[Writer finished the work it was asked for]'],
  ]
  const log = [
    { who: 'User', text: 'Before the events', seq: 1 },
    ...events.map(([event], i) => ({ who: 'Writer', botId: 'b', ...event, seq: i + 2 })),
    { who: 'Writer', botId: 'b', text: '', seq: 10 },
    { who: 'Writer', botId: 'b', kind: 'lookup', text: 'release notes', seq: 11 },
    { who: 'User', text: 'After the events', seq: 12 },
  ]
  const host = await start(t, { log, seq: 12 })
  const read = await host.tool('read_group_chat', { group: 'Ops' }, 'a')
  assert.equal(read, `Latest in "Ops" (oldest first):\n${[
    'User: Before the events',
    ...events.map(([, expected]) => expected),
    'Writer: ',
    '[Writer looked up its own chat for "release notes"]',
    'User: After the events',
  ].join('\n')}`)
  for (const [i, [, expected]] of events.entries()) {
    assert.equal(await host.tool('read_group_chat', { group: 'Ops', seq: i + 2 }, 'a'), expected)
  }
})

// 公开#185: the result went out as the work's first step line, next to one last tool
// call, and the turn then ended with an empty reply. Chief, which asked for the work,
// was never called to answer it.
const resultAsStep = async (t, ask) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say(ask))
  if (ask.startsWith('@Chief')) {
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
    host.finish('ga', '[PASS]')
  }
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '整理好了，在 docs/ 下。' }, { type: 'tool-call', id: 'k2', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  // With an open anchor, visible step lines write straight to the ledger without waking the room Session.
  await waitSavedLog(host, line => line.botId === 'b' && line.text === '整理好了，在 docs/ 下。')
  assert.deepEqual(host.agentOf('r1').calls, [])
  host.emit('gb', 'tool/result', { callId: 'k2' })
  host.finish('gb', '')
  return host
}

test('late work whose result went out as a step line still tells the member that asked, which answers it', async (t) => {
  const host = await resultAsStep(t, '@Chief 安排一下文档')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const done = host.takePost()
  assert.deepEqual([done.source.done, done.source.late, done.source.askedBy], [true, true, 'a'])
  const third = host.round('c3', done)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const prompt = text(host.agentOf('ga').calls[1])
  assert.match(prompt, /Writer finished the work you asked for/)
  assert.match(prompt, /Writer: 整理好了，在 docs\/ 下。/)
  host.begin('ga')
  host.finish('ga', '收到，辛苦了。')
  await waitRound(third)
  assert.deepEqual(kinds(third()), [['done', 'Writer'], ['message', 'Chief']])
  assert.deepEqual(host.agentOf('gc').calls, [])
  const log = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log.map(line => [line.who, line.kind ?? 'message'])
  assert.deepEqual(log.slice(-3), [['Writer', 'message'], ['Writer', 'done'], ['Chief', 'message']])
})

test('late work the user asked for directly ends without a post once its result is out', async (t) => {
  const host = await resultAsStep(t, '@Writer 把文档整理好')
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('replies a post waits for are work handed on: the answer to the Bot that asked waits for them and carries them', async (t) => {
  const host = await start(t)
  await host.tool('delegate_work', { to: 'Chief', goal: '让群里看一下文档' }, 'c')
  host.begin('a')
  const before = Date.now()
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  assert.match(posted, /your answer goes to Tester once all of it is back\.$/)
  host.finish('a', '已经让 Writer 去看了。')
  const waiting = (await host.call('state', {})).value
  assert.equal(waiting.activity.a, 'waiting')
  assert.deepEqual([waiting.work.waiting.a.bots, waiting.work.waiting.a.rooms, waiting.work.waiting.a.for], [[], ['r1'], ['c']])
  // The menu gives up the wait by its group's name.
  assert.deepEqual(waiting.work.waiting.a.waits.map(item => [item.room, item.name, typeof item.id]), [['r1', 'Ops', 'string']])
  const [{ at }] = waiting.work.waiting.a.waits
  assert.ok(at >= before && at <= Date.now())
  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  await settle(() => host.agentOf('a').calls.length === 2)
  assert.deepEqual(host.agentOf('c').calls, [])
  const report = host.begin('a')
  assert.match(text(report), /^\[Group chat "Ops" · replies to your post\]/)
  assert.match(text(report), /Writer: 文档没问题。/)
  host.finish('a', 'Writer 看过了，没问题。')
  await settle(() => host.agentOf('c').calls.length === 1)
  assert.match(text(host.agentOf('c').calls[0]), /^\[Work #W\d+ completed by Chief[^\n]*\]\nWriter 看过了，没问题。$/)
})

// Giving up a wait for a group report settles the wait immediately in SQLite so the caller
// wakes without waiting further, and late replies from the group do not resurrect the wait.
test('giving up a wait for a group settles the wait immediately and late replies do not resurrect it', async (t) => {
  const host = await start(t)
  await host.tool('delegate_work', { to: 'Chief', goal: '让群里看一下文档' }, 'c')
  host.begin('a')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  host.finish('a', '已经让 Writer 去看了。')
  const waiting = (await host.call('state', {})).value.work.waiting
  assert.deepEqual(waiting.a.waits.map(item => [item.room, item.name]), [['r1', 'Ops']])
  const groupWork = waiting.a.waits[0].id
  const done = host.round('c1', host.takePost())
  // The user gives up the wait by its group's name.
  assert.equal((await host.call('abandon-work', { id: groupWork })).ok, true)
  await settle(() => host.agentOf('a').calls.length === 2)
  assert.match(text(host.agentOf('a').calls.at(-1)), /No reply came back from the group chat "Ops", and the user gave up waiting for work/)

  // The round ends afterwards: the abandoned wait stays closed and does not wake Chief again.
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 2)
  assert.deepEqual(activeRoomReports('r1'), [])
  // Chief no longer waits for the group.
  assert.equal((await host.call('state', {})).value.work.waiting.a, undefined)
})

// Chief speaks in "Design" from 'da'; its post there came from "Ops" ('ga'), so the
// replies to the post come back to 'ga', not to its own chat 'a'.
test('a report-back post a Bot wrote from another group comes back to that conversation', async (t) => {
  const design = { id: 'r2', name: 'Design', members: ['a', 'b'], mode: 'admin', admin: 'b', named: true, sessions: { a: 'da', b: 'db' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: design })
  const posted = await host.tool('post_to_group', { group: 'Design', message: '@Writer 看一下文档', report_back: true }, 'ga')
  assert.match(posted, /Posted in "Design"/)
  const post = host.agentOf('r2').calls.shift()
  const done = host.round('d1', { content: post.content, source: post.source }, 'r2')
  await settle(() => host.agentOf('db').calls.length === 1)
  host.begin('db')
  host.finish('db', '文档没问题。')
  await waitRound(done)
  // The report arrives in the "Ops" conversation the post was written from.
  await settle(() => host.agentOf('ga').calls.length === 1)
  assert.equal(host.agentOf('a').calls.length, 0)
  assert.match(text(host.agentOf('ga').calls[0]), /^\[Group chat "Design" · replies to your post\]/)
})

// #3965: in a nested delegation (Tester -> Chief -> group via post_to_group report_back), the
// group's replies arrive AFTER Chief's delegated work already ended terminal (stopped). The
// terminal work must stay immutable — but report-back is a promise to the caller BOT, whose
// foreground chat is permanent, so the result re-anchors there and Chief still consumes it.
test('a report-back result reaches the caller chat even when its delegated parent work ended stopped (#3965)', async (t) => {
  const host = await start(t)
  await host.tool('delegate_work', { to: 'Chief', goal: '让群里看一下文档' }, 'c')
  host.begin('a')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  host.finish('a', '已经让 Writer 去看了。')

  // Chief's delegated work ends terminal (stopped) BEFORE the group round finishes — e.g. its
  // turn crashed out or was stopped without cascading into the group it asked to work on.
  const delegated = rt.coordDb.listWorks({ botId: 'a', activeOnly: false, limit: 50 })
    .filter(work => work.kind !== 'foreground' && !work.logicalAddress?.startsWith('room-report:') && work.status !== 'done')
    .find(work => work.logicalAddress?.includes('bot:a') || work.title === '让群里看一下文档')
  assert.ok(delegated, 'the delegated work exists')
  rt.coordDb.stopWork(delegated.workId, { reason: 'stopped without cascading into the group' })
  assert.equal(rt.coordDb.getWork(delegated.workId).status, 'stopped')
  // The report tracker outlives its caller work, exactly like the live incidents.
  const reports = rt.coordDb.listWorks({ kind: 'room_work', roomId: 'r1', activeOnly: true, limit: 20 })
    .filter(work => work.meta?.kind === 'room_report')
  assert.equal(reports.length, 1)

  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)

  // The result must reach Chief's own chat as a new message; before #3965 it rotted unread
  // in the terminal work's inbox forever.
  await settle(() => host.agentOf('a').calls.length === 2)
  const report = host.agentOf('a').calls.at(-1)
  assert.match(text(report), /^\[Group chat "Ops" · replies to your post\]/)
  assert.match(text(report), /Writer: 文档没问题。/)

  // The terminal delegated work itself never re-queued or re-ran; its archived row stays history.
  assert.equal(rt.coordDb.getWork(delegated.workId).status, 'stopped')
  assert.equal(rt.coordDb.peekReady({}).some(row => row.workId === delegated.workId), false)
  const parentRows = rt.coordDb.listInbox(delegated.workId)
  assert.ok(parentRows.some(row => row.kind === 'result' && row.archived === true), 'the terminal work keeps the archived copy as history')
})

test('a report-back result is not duplicated when the parent ended terminal and foreground already runs (#3965)', async (t) => {
  const host = await start(t)
  await host.tool('delegate_work', { to: 'Chief', goal: '让群里看一下文档' }, 'c')
  host.begin('a')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  host.finish('a', '已经让 Writer 去看了。')

  const delegated = rt.coordDb.listWorks({ botId: 'a', activeOnly: false, limit: 50 })
    .filter(work => work.kind !== 'foreground' && !work.logicalAddress?.startsWith('room-report:') && work.status !== 'done')
    .find(work => work.logicalAddress?.includes('bot:a') || work.title === '让群里看一下文档')
  rt.coordDb.stopWork(delegated.workId, { reason: 'stopped without cascading' })

  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  await settle(() => host.agentOf('a').calls.length === 2)

  // Replay guard: settling the report work again is already-terminal, so no second copy exists.
  const reports = rt.coordDb.listWorks({ kind: 'room_work', roomId: 'r1', activeOnly: false, limit: 20 })
    .filter(work => work.meta?.kind === 'room_report')
  assert.equal(reports.length, 1)
  const replay = rt.coordDb.settleWork({ workId: reports[0].workId, outcome: 'done', force: true, summary: 'replayed' })
  assert.equal(replay.alreadyTerminal, true)
  const fg = rt.coordDb.getForegroundWork('a')
  const resultRows = rt.coordDb.listInbox(fg.workId).filter(row => row.kind === 'result' && row.payload?.role === 'report')
  assert.equal(resultRows.length, 1, 'exactly one report copy ever lands in the foreground inbox')
})

test('a report-back result reaches the caller chat normally while its delegated parent work is still waiting (#3965 baseline)', async (t) => {
  const host = await start(t)
  await host.tool('delegate_work', { to: 'Chief', goal: '让群里看一下文档' }, 'c')
  host.begin('a')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  host.finish('a', '已经让 Writer 去看了。')
  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  // Live-parent delivery is untouched: the result arrives on the delegated turn, nothing extra
  // lands in the foreground inbox as a duplicate copy.
  await settle(() => host.agentOf('a').calls.length === 2)
  const report = host.begin('a')
  assert.match(text(report), /^\[Group chat "Ops" · replies to your post\]/)
  const fg = rt.coordDb.getForegroundWork('a')
  const reparented = fg === undefined ? [] : rt.coordDb.listInbox(fg.workId).filter(row => row.payload?.reparentedFrom !== undefined)
  assert.equal(reparented.length, 0, 'no reparented copy exists while the parent consumed the result itself')
  host.finish('a', 'Writer 看过了，没问题。')
  await settle(() => host.agentOf('c').calls.length === 1)
  assert.match(text(host.agentOf('c').calls[0]), /completed by Chief/)
})

// #3975-R2 (Reviewer-Sec TOCTOU): the roster check at delivery entry happens BEFORE the async
// long-report attachment. The caller can be deleted while that upload is in flight, so the
// reparenting proof must be re-validated synchronously after the last await. This interleaving
// deletes Tester exactly inside the attachment window; no foreground row may appear, no copy
// may be delivered, and nothing may wake for the deleted caller — while the tracker still
// settles as honest archived history on its terminal parent.
test('a caller deleted during long-report attachment is never re-anchored onto a foreground row (#3975-R2)', async (t) => {
  const host = await start(t)
  let attachBegan = false
  let attachStartedResolve
  const attachStarted = new Promise(resolve => { attachStartedResolve = resolve })
  let releaseAttach
  const attachRelease = new Promise(resolve => { releaseAttach = resolve })
  rt.attachLong = async (rawText, fileName) => {
    // Only the report delivery upload is the interleaving window this test controls; the
    // member's own long answer upload completes immediately.
    if (typeof fileName !== 'string' || !fileName.startsWith('Group report from ')) return { text: String(rawText ?? '').slice(0, 1000), files: [] }
    attachBegan = true
    attachStartedResolve()
    await attachRelease
    return { text: 'Group report attached.', files: [] }
  }
  t.after(() => { delete rt.attachLong })

  await host.tool('delegate_work', { to: 'Tester', goal: '让群里整理长报告' }, 'a')
  host.begin('c')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'c')
  host.finish('c', '已经让 Writer 去看了。')

  const delegated = rt.coordDb.listWorks({ botId: 'c', activeOnly: false, limit: 50 })
    .filter(work => work.kind !== 'foreground' && !work.logicalAddress?.startsWith('room-report:') && work.status !== 'done')
    .find(work => work.logicalAddress?.includes('bot:c') || work.title === '让群里整理长报告')
  assert.ok(delegated, 'the delegated caller work exists')
  rt.coordDb.stopWork(delegated.workId, { reason: 'caller cancelled before the report arrived' })
  assert.equal(rt.coordDb.getWork(delegated.workId).status, 'stopped')

  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', `文档没问题。${'长'.repeat(MESSAGE_INLINE_MAX)}`)

  // Wait until deliverRoomReport is deterministically inside its async attachment upload, then
  // delete the caller while the upload is still unresolved — the exact TOCTOU interleaving.
  await settle(() => attachBegan, 45_000, 'report delivery reaches the attachment upload')
  await attachStarted
  // Production deletion cascades terminal-stop every active caller work, including the tracker,
  // so the precise stale-authorization window is the roster becoming invalid while the tracker
  // itself is still live. Remove the caller from the roster in this same event-loop turn, then
  // release the upload: delivery resumes with the caller already gone, exactly the recheck point.
  delete rt.state.bots.c
  assert.equal(rt.botOf('c'), undefined, 'the caller is off the roster before settlement')
  releaseAttach()
  await waitRound(done)

  // No orphan foreground row, no delivered copy, no wake for a deleted caller.
  assert.equal(rt.coordDb.getWork('fg:c'), undefined, 'no foreground row is ever created for the deleted caller')
  assert.equal(rt.coordDb.getForegroundWork('c'), undefined)
  assert.equal(rt.coordDb.peekReady({}).some(row => row.botId === 'c'), false, 'nothing enters the scheduler queue for the deleted caller')
  assert.equal(host.agentOf('c').calls.length, 1, 'the deleted caller chat receives no report copy')


  // The deletion cascade can settle the tracker as stopped first; whether the final outcome is
  // stopped or done, it must settle exactly once and the terminal parent keeps archived history.
  const reports = rt.coordDb.listWorks({ kind: 'room_work', roomId: 'r1', activeOnly: false, limit: 20 })
    .filter(work => work.meta?.kind === 'room_report')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].status, 'done', 'the live tracker still settles its report result once')
  const parentRows = rt.coordDb.listInbox(delegated.workId).filter(row => row.kind === 'result')
  assert.ok(parentRows.length >= 1)
  assert.ok(parentRows.every(row => row.archived === true), 'every result on the terminal parent is archived history only')
})

// #3975-R3 (Reviewer-Neon R2): end-to-end reverse race — a report-back result delivered LIVE
// onto a RUNNING delegated parent (never consumed: `wakeWorkIfSchedulable` reports 'running'
// and the row stays unread), then the parent cancelled. The zombie row must re-anchor onto
// the caller's foreground chat inside the stop settlement, the real scheduler must wake that
// chat, and the foreground session must never be overwritten by group routing metadata.
test('a report delivered live then orphaned by cancel_work wakes the caller foreground through the real scheduler (#3975-R3)', async (t) => {
  const host = await start(t)
  // The caller's foreground chat exists — production reality for any bot the user talks to.
  rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
  const fgBefore = rt.coordDb.getForegroundWork('a')
  assert.ok(fgBefore, 'the foreground row exists')
  const fgSessionBefore = fgBefore.sessionId

  await host.tool('delegate_work', { to: 'Chief', goal: '让群里看一下文档' }, 'c')
  host.begin('a')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a')
  // Deliberately do NOT finish Chief's turn: the delegated parent stays RUNNING, so the
  // report result settles onto a live-but-busy parent and parks as an unread zombie row.
  const delegated = rt.coordDb.listWorks({ botId: 'a', activeOnly: false, limit: 50 })
    .filter(work => work.kind !== 'foreground' && !work.logicalAddress?.startsWith('room-report:') && work.status !== 'done')
    .find(work => work.logicalAddress?.includes('bot:a') || work.title === '让群里看一下文档')
  assert.ok(delegated, 'the delegated caller work exists')

  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  await settle(() => rt.coordDb.listInbox(delegated.workId).some(row => row.kind === 'result' && row.payload?.role === 'report'))
  const liveRow = rt.coordDb.listInbox(delegated.workId).find(row => row.kind === 'result' && row.payload?.role === 'report')
  assert.equal(liveRow.archived, false, 'the live delivery is unarchived')
  assert.equal(liveRow.readAt, null, 'the live delivery is unread — the running parent cannot consume it')
  assert.equal(rt.coordDb.listInbox(fgBefore.workId).filter(row => row.payload?.role === 'report').length, 0, 'no foreground copy exists yet')

  // The user cancels the delegation before the parent ever consumed the report — the exact
  // #3965 reverse-race interleaving from the production incident.
  assert.equal(await rt.cancelWorkByUser(delegated.workId), true)
  assert.equal(rt.coordDb.getWork(delegated.workId).status, 'stopped')

  // The zombie scan archived the original row and re-anchored exactly one live copy onto the
  // caller's foreground, which the real scheduler then delivers into Chief's own chat.
  const parentRows = rt.coordDb.listInbox(delegated.workId).filter(row => row.kind === 'result' && row.payload?.role === 'report')
  assert.equal(parentRows[0]?.archived, true, 'the zombie row is archived on the terminal parent')
  const fgRows = rt.coordDb.listInbox(fgBefore.workId).filter(row => row.payload?.role === 'report')
  assert.equal(fgRows.length, 1, 'exactly one re-anchored copy lands in the foreground inbox')
  assert.equal(fgRows[0].payload.sessionId, undefined, 'the copy is sanitized of group member-session routing')
  await settle(() => host.agentOf('a').calls.length === 2)
  const report = host.agentOf('a').calls.at(-1)
  assert.match(text(report), /^\[Group chat "Ops" · replies to your post\]/)
  assert.match(text(report), /Writer: 文档没问题。/)
  assert.equal(rt.coordDb.getForegroundWork('a').sessionId, fgSessionBefore, 'fg.session_id survives delivery attempts')
})

// #3975-R3 (Reviewer-Neon R2): the exact R1 cross-group construction — Chief is delegated
// work INSIDE the Ops group (a real durable room_work parents the report tracker), posts into
// the Design group with report_back, and the origin room work is then stopped. The replies
// must re-anchor onto the caller's foreground chat with all group routing stripped: no member
// session in the payload, no group IM origin, and the foreground row created only through the
// roster-verified direct path — never fabricated by the terminal scan.
test('a cross-group report-back re-anchors onto the foreground when the origin group room work stops (#3975-R3)', async (t) => {
  const design = { id: 'r2', name: 'Design', members: ['a', 'b'], mode: 'admin', admin: 'b', named: true, sessions: { a: 'da', b: 'db' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: design })

  // Tester asks Chief inside "Ops"; Chief's answer turn there IS a durable room_work.
  const first = host.round('c1', host.say('@Tester 让 Chief 去设计群问文档'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  await host.tool('delegate_work', { to: 'Chief', goal: '去设计群问问文档进展' }, 'gc')
  host.finish('gc', '[PASS]')
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('post_to_group', { group: 'Design', message: '@Writer 看一下文档', report_back: true }, 'ga')

  // The tracker parents onto the origin room_work in "Ops" — the R1 cross-group construction.
  const tracker = rt.coordDb.listWorks({ kind: 'room_work', activeOnly: false, limit: 50 }).filter(isReportWork)[0]
  assert.ok(tracker, 'the report tracker exists')
  assert.equal(tracker.roomId, 'r2', 'the tracker tracks the Design group')
  const trackerCall = rt.coordDb.listCalls({ childWorkId: tracker.workId, limit: 1 })[0]
  const originParent = rt.coordDb.getWork(trackerCall.parentWorkId)
  assert.equal(originParent.kind, 'room_work', 'the tracker parents onto a real room work')
  assert.equal(originParent.roomId, 'r1', 'the origin work belongs to the Ops group')
  assert.equal(rt.coordDb.getForegroundWork('a'), undefined, 'Chief never opened its own chat yet: no foreground row exists')

  // The origin room work is stopped before the Design round replies — the exact incident shape.
  rt.coordDb.stopWork(originParent.workId, { reason: 'the origin group work was stopped' })
  assert.equal(rt.coordDb.getWork(originParent.workId).status, 'stopped')
  // The terminal scan must not fabricate a foreground row for a bot it cannot verify.
  assert.equal(rt.coordDb.getWork('fg:a'), undefined, 'the zombie scan never creates the deterministic foreground row')
  host.finish('ga', '[PASS]')

  const post = host.agentOf('r2').calls.shift()
  const done = host.round('d1', { content: post.content, source: post.source }, 'r2')
  await settle(() => host.agentOf('db').calls.length === 1)
  host.begin('db')
  host.finish('db', '文档没问题。')
  await waitRound(done)

  // The report re-anchors onto the caller's foreground chat — created HERE through the
  // roster-verified direct path with the bot's real own-chat session — with every piece of
  // group routing stripped from the copy.
  const fg = rt.coordDb.getForegroundWork('a')
  assert.ok(fg, 'the foreground row is created through the verified direct reparenting path')
  assert.equal(fg.sessionId, 'a', 'the created row binds the bot\'s own chat session, never a group member session')
  const fgRows = rt.coordDb.listInbox(fg.workId).filter(row => row.payload?.role === 'report')
  assert.equal(fgRows.length, 1, 'exactly one re-anchored copy exists')
  assert.equal(fgRows[0].payload.sessionId, undefined, 'no member-session routing survives onto the foreground copy')
  assert.equal(fgRows[0].payload.imOrigin, undefined, 'no group IM origin leaks into the caller\'s own chat')
  assert.equal(fgRows[0].payload.reparentedFrom, originParent.workId)
  // The terminal parent keeps its own archived copy as honest history, unsanitized.
  const parentRows = rt.coordDb.listInbox(originParent.workId).filter(row => row.kind === 'result' && row.payload?.role === 'report')
  assert.equal(parentRows.length, 1)
  assert.equal(parentRows[0].archived, true, 'the parent copy is archived history')
  // The real scheduler delivers the copy into Chief's own chat — not into the stopped group
  // member session — and the foreground session binding is never rewritten.
  await settle(() => host.agentOf('a').calls.length === 1, SETTLE_MS, 'the report arrives in Chief\'s own chat')
  const report = host.agentOf('a').calls.at(-1)
  assert.match(text(report), /^\[Group chat "Design" · replies to your post\]/)
  assert.match(text(report), /Writer: 文档没问题。/)
  assert.equal(host.agentOf('da').calls.length, 0, 'nothing is routed back into a stopped group member session')
  assert.equal(rt.coordDb.getForegroundWork('a').sessionId, 'a', 'fg.session_id survives the delivery attempt')
  first.cancel()
})

// #3975-R3/P1-1 (Reviewer-Neon R2 + Devin Review): deleting the caller Bot must never let the
// zombie scan create or wake the dead Bot's foreground row. The deletion cascade passes the
// deleted Bot's id down every stop, so its own works skip re-anchoring entirely.
test('deleting the caller Bot never creates or wakes its foreground row through the zombie scan (#3975-R3)', async (t) => {
  const host = await start(t)
  // #3975-R4/P2: pin the guard against vacuous-pass — the caller's foreground row EXISTS
  // (the user talked to Tester before). Without it a deletion-marker regression could hide
  // behind P1-2's never-fabricate rule, since there would be no row to re-anchor into.
  rt.coordDb.ensureForegroundWork({ botId: 'c', sessionId: 'c' })
  assert.ok(rt.coordDb.getForegroundWork('c'), 'the caller foreground row exists upfront')
  await host.tool('delegate_work', { to: 'Tester', goal: '让群里看一下文档' }, 'a')
  host.begin('c')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'c')
  host.finish('c', '已经让 Writer 去看了。')

  const delegated = rt.coordDb.listWorks({ botId: 'c', activeOnly: false, limit: 50 })
    .filter(work => work.kind !== 'foreground' && !work.logicalAddress?.startsWith('room-report:') && work.status !== 'done')
    .find(work => work.logicalAddress?.includes('bot:c') || work.title === '让群里看一下文档')
  assert.ok(delegated, 'the delegated caller work exists')

  // The report settles live onto the still-waiting parent first.
  const done = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  await settle(() => rt.coordDb.listInbox(delegated.workId).some(row => row.kind === 'result' && row.payload?.role === 'report'))

  // Tester's foreground row existed from its delegated turn; deleting the Bot must leave it
  // untouched by the scan: no re-anchored copy, no wake, nothing queued for a dead roster entry.
  const fgBefore = rt.coordDb.getForegroundWork('c')
  const fgRowsBefore = fgBefore === undefined ? 0 : rt.coordDb.listInbox(fgBefore.workId).filter(row => row.payload?.role === 'report').length
  await rt.deleteBot('c')
  assert.equal(rt.botOf('c'), undefined, 'the caller is off the roster')
  assert.equal(rt.coordDb.getWork(delegated.workId).status, 'stopped', 'the deletion cascade stops the caller work')
  assert.equal(rt.coordDb.getWork('fg:c')?.status === 'queued', false, 'the foreground is never re-queued for the deleted bot')
  assert.equal(rt.coordDb.peekReady({}).some(row => row.botId === 'c'), false, 'nothing is scheduled for the deleted bot')
  const fgAfter = rt.coordDb.getWork('fg:c')
  if (fgAfter !== undefined) {
    const copies = rt.coordDb.listInbox(fgAfter.workId).filter(row => row.payload?.role === 'report')
    assert.equal(copies.length, fgRowsBefore, 'no report copy is re-anchored for the deleted caller')
  }
})

test('a report-back post whose origin background task has settled falls back to the current foreground chat', async (t) => {
  const host = await start(t, {}, undefined, {}, {
    a: { sessionId: 'a-fg' },
  })
  const task = { id: 't1', title: 'Review', sessionId: 'a-task', status: 'running', segments: [] }
  rt.botOf('a').tasks = [task]
  rt.chatOwners.set('a-task', 'a')
  rt.taskOwners.set('a-task', { botId: 'a', taskId: 't1' })
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档', report_back: true }, 'a-task')
  const post = host.takePost()
  // Simulate the background task settling before the group round finishes.
  task.status = 'completed'
  rt.chatOwners.delete('a-task')
  rt.taskOwners.delete('a-task')
  rt.pastOwners.set('a-task', { botId: 'a', taskId: 't1' })
  const done = host.round('c1', post)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '文档没问题。')
  await waitRound(done)
  await settle(() => host.agentOf('a-fg').calls.length === 1)
  assert.equal(host.agentOf('a-task').calls.length, 0)
  assert.match(text(host.agentOf('a-fg').calls[0]), /Writer: 文档没问题。/)
})

test('a member called while still at earlier work lets the round go on at once', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  const result = host.round('c1', host.say('@Writer 再看看这个'))
  await waitRound(result)
  assert.deepEqual(kinds(result()), [['working', 'Writer']])
  // A member at work has not run its turn here, and an event is not a message.
  assert.equal(result().replies[0].duration, undefined)
  // The correction reaches the running turn at its next step.
  assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
  assert.equal(host.agentOf('gb').inbox.nextStep.length, 1)
  assert.match(text(host.agentOf('gb').inbox.nextStep[0]), /再看看这个/)
})

test('a steered group call keeps the later caller when the earlier work ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'work', name: 'write', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  await host.tool('delegate_work', { to: 'Writer', goal: '改用新模板' }, 'ga')
  const second = host.round('c2', host.takePost())
  await waitRound(second)
  const inbox = host.agentOf('gb').inbox
  const correction = inbox.nextStep[0]
  assert.ok(correction)
  inbox.remove(correction.id)
  host.emit('gb', 'user/message', { content: correction.content, source: correction.source })
  host.finish('gb', '原来的工作完成了。')

  await settle(() => inbox.nextTurn.length === 1)
  const deferred = host.begin('gb')
  assert.equal(deferred.source.role, 'room')
  assert.equal(deferred.source.askedBy, 'a')
  assert.equal(deferred.source.roomId, 'r1')
  assert.match(text(deferred), /改用新模板/)
  host.finish('gb', '已换成新模板。')
  await settle(() => host.agentOf('r1').calls.some(message => message.source.askedBy === 'a'))
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('已换成新模板'))
})

test('a quick team tool does not let the round go on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 谁在群里？'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'list_bots', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => true)
  assert.equal(result(), undefined)
  host.finish('gb', 'Chief、Tester 和我。')
  await waitRound(result)
  assert.deepEqual(kinds(result()), [['message', 'Writer']])
})

// Under PTC the model calls run_code, and the program dispatches the real tools.
const dispatch = (emit, sessionId, parentCallId, n, name) => {
  const subCallId = `${parentCallId}:ptc:${n}`
  emit(sessionId, 'tool/ptc-dispatch-start', { rootCallId: parentCallId, parentCallId, subCallId, name, arguments: {} })
  return () => emit(sessionId, 'tool/ptc-dispatch', { rootCallId: parentCallId, parentCallId, subCallId, name, arguments: {}, isError: false, content: [] })
}

test('a PTC program that runs only team tools does not let the round go on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 群里刚才说了什么？'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'run_code', arguments: '{"code":"await read_group_chat({})"}' })
  dispatch(host.emit, 'gb', 'k1', 1, 'read_group_chat')()
  dispatch(host.emit, 'gb', 'k1', 2, 'list_bots')()
  host.emit('gb', 'tool/result', { callId: 'k1' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => true)
  assert.equal(result(), undefined)
  host.finish('gb', '在讨论文档的结构。')
  await waitRound(result)
  assert.deepEqual(kinds(result()), [['message', 'Writer']])
})

test('work inside a PTC program lets the round go on after the grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'run_code', arguments: '{}' })
  dispatch(host.emit, 'gb', 'k1', 1, 'read_group_chat')()
  dispatch(host.emit, 'gb', 'k1', 2, 'write')
  const { value } = await host.call('state', {})
  assert.deepEqual(value.work.rooms.r1.map(entry => [entry.botId, entry.tool]), [['b', 'write']])
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(result)
  assert.deepEqual(kinds(result()), [['working', 'Writer']])
})

test('work the user asked for is left for the user to read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'write', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  host.finish('gb', '好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, post.source.askedBy, post.source.quiet], [true, undefined, undefined])
  const second = host.round('c2', post)
  await waitRound(second)
  assert.deepEqual(second().replies, [])
  assert.deepEqual([host.agentOf('ga').calls.length, host.agentOf('gc').calls.length], [0, 0])
})

test('a late post body @Name wakes nobody (zero-echo), while explicit delegate_work reaches the member every time', async (t) => {
  const host = await start(t)
  // 1) Plain body @Tester in a late reply is strictly visible (0 wakes).
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: 'x0', roomId: 'r1' } })
  host.finish('gb', '@Tester 看看这个')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const visiblePost = host.takePost()
  assert.equal(visiblePost.source.route?.kind, 'visible')
  const zeroEcho = host.round('c0', visiblePost)
  await waitRound(zeroEcho)
  assert.equal(host.agentOf('gc').calls.length, 0)

  // 2) Explicit delegate_work reaches Tester every time with no fixed round count cap.
  for (const [turn, goal] of [[1, '看看这个'], [2, '再看一个']]) {
    await host.tool('delegate_work', { to: 'Tester', goal }, 'gb')
    await settle(() => host.agentOf('r1').calls.length === 1)
    const post = host.takePost()
    assert.deepEqual([post.source.progress, post.source.quiet], [true, undefined])
    const round = host.round(`c${turn}`, post)
    await settle(() => host.agentOf('gc').calls.length === turn)
    host.begin('gc')
    host.finish('gc', '[PASS]')
    await waitRound(round)
    assert.equal(round().replies.filter(reply => reply.kind === 'paused').length, 0)
  }
  const saved = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1
  assert.equal(saved.relays, undefined)
  assert.equal(saved.paused, undefined)
})

// #2659: a Bot's body @Name is display-only, so a group post that names a member wakes
// nobody. The sender is told why, silently, once per room per minute — and the route is
// still `visible`: the hint is the only change, nobody is woken by it.
const notesAt = address => (rt.coordDb?.listInbox(address, { unreadOnly: true }) ?? [])
  .filter(message => message.kind === 'note')
// A Bot speaking in a room is answered in its room thread, so the hint lands there; only
// `post_to_group` (an external post) answers in the Bot's own chat.
const notesFor = botId => notesAt(`fg:${botId}`)
const roomNotesFor = (roomId, botId) => {
  const work = rt.coordDb?.getWorkByLogicalAddress(`room:${roomId}:${botId}`)
  return work === undefined ? [] : notesAt(work.workId)
}

// A Bot that has been called in the room keeps a room thread to be answered in. A member the
// round only invited has none — see the fallback test at the end.
const openRoomThread = (roomId, botId, sessionId) => rt.coordDb.createWork({
  botId,
  kind: 'room_work',
  roomId,
  logicalAddress: `room:${roomId}:${botId}`,
  sessionId,
  status: 'idle',
})

const latePost = async (host, sessionId, turn, text) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: `x${turn}`, roomId: 'r1' } })
  host.finish(sessionId, text)
  await settle(() => host.agentOf('r1').calls.length === 1)
  return host.takePost()
}

// The hint follows the line into the book, and a late post only gets there when the group
// Session takes it up: run that round so the assertion is about a line that really landed.
const lateRound = async (host, sessionId, turn, text) => {
  const post = await latePost(host, sessionId, turn, text)
  const round = host.round(`late${turn}`, post)
  await waitRound(round)
  return post
}

test('a body @Name in a group reply tells the sender in its room thread (#2659)', async (t) => {
  const host = await start(t)
  openRoomThread('r1', 'b', 'gb')
  const post = await latePost(host, 'gb', 1, '@Tester 看看这个')
  assert.equal(post.source.route?.kind, 'visible')
  const round = host.round('c0', post)
  await waitRound(round)
  assert.equal(host.agentOf('gc').calls.length, 0, 'the mentioned member stays unwoken')

  await settle(() => roomNotesFor('r1', 'b').length === 1)
  const [note] = roomNotesFor('r1', 'b')
  assert.match(note.payload.renderedText, /^\[Group chat "Ops" · body @Name woke nobody · no reply needed\]/)
  assert.match(note.payload.renderedText, /@Tester/)
  assert.match(note.payload.renderedText, /delegate_work/)
  // A Bot speaking in the room is offered delegate_work only: post_to_group refuses it there.
  assert.doesNotMatch(note.payload.renderedText, /post_to_group/)
  assert.deepEqual(notesFor('b'), [], 'the hint stays out of the private chat')
  assert.equal(host.agentOf('b').calls.length, 0, 'the hint starts no turn in the sender either')
  assert.equal(host.agentOf('gb').calls.length, 0)

  // A Bot that ends every reply with an @ is told once a minute, not once a post.
  await latePost(host, 'gb', 2, '@Tester 再看一个')
  assert.equal(roomNotesFor('r1', 'b').length, 1, 'a second post inside the window adds no second hint')
})

test('a body @ that names nobody in the room tells the sender nothing (#2659)', async (t) => {
  const host = await start(t)
  openRoomThread('r1', 'b', 'gb')
  const unnamed = await lateRound(host, 'gb', 1, '整理好了，@Nobody 不在群里。')
  assert.equal(unnamed.source.route?.kind, 'visible')
  await lateRound(host, 'gb', 2, '整理好了，没有 @。')
  assert.deepEqual(roomNotesFor('r1', 'b'), [], 'neither post named a member, so neither explained anything')
  // A later post that does name a member proves the channel works: the one note is its own.
  await lateRound(host, 'gb', 3, '@Tester 请看一下')
  await settle(() => roomNotesFor('r1', 'b').length === 1)
  const [note] = roomNotesFor('r1', 'b')
  assert.match(note.payload.renderedText, /@Tester/)
  assert.equal(roomNotesFor('r1', 'b').length, 1, 'the two posts that named no member explained nothing')
})

test('an in-round reply that names a member tells the sender in its room thread (#2659)', async (t) => {
  const host = await start(t)
  openRoomThread('r1', 'b', 'gb')
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '@Tester 看看这个')
  await settle(() => rt.roomOf('r1').log.some(line => line.text === '@Tester 看看这个'))
  await settle(() => roomNotesFor('r1', 'b').length === 1)
  assert.match(roomNotesFor('r1', 'b')[0].payload.renderedText, /@Tester/)
  assert.equal(host.agentOf('gc').calls.length, 0, 'the @ in an in-round reply wakes nobody')
  await waitRound(first)
})

test('a body @ inside code is not a mention and explains nothing (#2659)', async (t) => {
  const host = await start(t)
  openRoomThread('r1', 'b', 'gb')
  // Inline code and a fenced block are literal text: neither names the member.
  await lateRound(host, 'gb', 1, '用 `@Tester` 跑一下：\n```\n@Tester\n```\n')
  await loopTurn(100)
  assert.deepEqual(roomNotesFor('r1', 'b'), [], 'the code-only post explained nothing')
  // Then a real mention in a fresh minute, so this green is earned by the second post alone.
  t.mock.timers.enable({ apis: ['Date'] })
  t.mock.timers.setTime(Date.now() + 61_000)
  await lateRound(host, 'gb', 2, '@Tester 这个才算')
  await settle(() => roomNotesFor('r1', 'b').length === 1)
  assert.equal(roomNotesFor('r1', 'b').length, 1, 'only the real mention explained anything')
})

test('a body @ for a member delegate_work already woke is not hinted (#2659)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: '测一下' }, 'gb')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.finish('gb', '@Tester 我在等你')
  await settle(() => rt.roomOf('r1').log.some(line => line.text === '@Tester 我在等你'))
  await loopTurn(100)
  assert.deepEqual(roomNotesFor('r1', 'b'), [], 'the member was really called, so there is nothing to explain')
  first.cancel()
})

test('a post that lands in a running round still explains the unwoken @ (#2659)', async (t) => {
  const { host } = await busyRound(t)
  const queued = host.agentOf('r1').calls.length
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 只是通知', intent: 'notice' }, 'a')
  await settle(() => notesFor('a').length === 1)
  const [note] = notesFor('a')
  assert.match(note.payload.renderedText, /@Tester/)
  // An external post is answered in the Bot's own chat, where post_to_group is offered too.
  assert.match(note.payload.renderedText, /post_to_group/)
  assert.deepEqual(roomNotesFor('r1', 'a'), [], 'an external post is not answered in the room thread')
  assert.equal(host.agentOf('r1').calls.length, queued, 'absorbed into the running round, not relayed')
  assert.equal(host.agentOf('gc').calls.length, 0, 'a notice @ wakes nobody')
})

test('a notice with no round running still explains the unwoken @ (#2659)', async (t) => {
  const host = await start(t)
  // A finished round leaves the ledger anchor the zero-wake fast path needs.
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '整理好了。')
  await waitRound(first)
  const queued = host.agentOf('r1').calls.length
  const receipt = await host.tool('post_to_group', { group: 'Ops', message: '@Tester 只是通知', intent: 'notice' }, 'a')
  assert.match(receipt, /as a notice/)
  assert.equal(host.agentOf('r1').calls.length, queued, 'the line is written without waking the group Session')
  await settle(() => notesFor('a').length === 1)
  assert.match(notesFor('a')[0].payload.renderedText, /@Tester/)
  assert.equal(host.agentOf('gc').calls.length, 0)
})

test('a member with no room thread is told in its own chat rather than losing the hint (#2659)', async (t) => {
  const host = await start(t)
  // No room thread: the round invited this member, so there is no room work to queue into.
  await lateRound(host, 'gb', 1, '@Tester 看看这个')
  await settle(() => notesFor('b').length === 1)
  assert.match(notesFor('b')[0].payload.renderedText, /@Tester/)
  assert.deepEqual(roomNotesFor('r1', 'b'), [], 'nothing was queued into a room thread that does not exist')
})

test('a hint never lands in a room work bound to an older part (#2659)', async (t) => {
  const host = await start(t)
  // The member's room work is still bound to the part it spoke on before the rollover: the
  // address finds it, but a note queued there would never reach the part it speaks on now.
  const { work: stale } = rt.coordDb.createWork({
    botId: 'b',
    kind: 'room_work',
    roomId: 'r1',
    logicalAddress: 'room:r1:b',
    sessionId: 'gb-old',
    status: 'idle',
  })
  await lateRound(host, 'gb', 1, '@Tester 看看这个')
  await settle(() => notesFor('b').length === 1)
  assert.match(notesFor('b')[0].payload.renderedText, /@Tester/)
  assert.deepEqual(
    (rt.coordDb.listInbox(stale.workId, { unreadOnly: true }) ?? []).filter(message => message.kind === 'note'),
    [],
    'the part the Bot left behind gets nothing',
  )
})

test('a notice relayed into a new group stays an external post (#2659)', async (t) => {
  const host = await start(t)
  // The sender has a room work bound to the session it speaks on, so the relayed post would be
  // taken for room speech if the queue lost its `externalPost` flag on the way through.
  rt.coordDb.createWork({
    botId: 'a',
    kind: 'room_work',
    roomId: 'r1',
    logicalAddress: 'room:r1:a',
    sessionId: 'ga',
    status: 'idle',
  })
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 只是通知', intent: 'notice' }, 'a')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  const round = host.round('fresh', post)
  await waitRound(round)
  await settle(() => notesFor('a').length === 1)
  assert.match(notesFor('a')[0].payload.renderedText, /post_to_group/)
  assert.deepEqual(roomNotesFor('r1', 'a'), [], 'an external post is not answered in the room thread')
})

test('a hint never lands in a finished room work, which would archive it (#2659)', async (t) => {
  const host = await start(t)
  // A room work that already finished: `receiveMessage` answers `archived` for it and marks the
  // row read at once, so a hint written there is never read again.
  const { work: ended } = rt.coordDb.createWork({
    botId: 'b',
    kind: 'room_work',
    roomId: 'r1',
    logicalAddress: 'room:r1:b',
    sessionId: 'gb',
    status: 'done',
  })
  await lateRound(host, 'gb', 1, '@Tester 看看这个')
  await settle(() => notesFor('b').length === 1)
  assert.match(notesFor('b')[0].payload.renderedText, /@Tester/)
  assert.deepEqual(
    (rt.coordDb.listInbox(ended.workId, { unreadOnly: false }) ?? []).filter(message => message.kind === 'note'),
    [],
    'a finished room work gets nothing, so nothing is archived away',
  )
})

test('a parked late reply does not re-hint a member it already called (#2659)', async (t) => {
  await start(t)
  rt.groupOwners.set('gb', { botId: 'b', roomId: 'r1' })
  const { work: parent } = rt.coordDb.createWork({
    botId: 'b',
    kind: 'room_work',
    roomId: 'r1',
    logicalAddress: 'room:r1:b',
    sessionId: 'gb',
    status: 'running',
  })
  // A child finished while the parent's turn was still running: its result waits unread, which
  // is the parked branch that draws the line itself.
  rt.coordDb.receiveMessage({
    workId: parent.workId,
    kind: 'result',
    dedupKey: 'child-1',
    bodyPreview: 'child done',
    payload: { text: 'child done' },
    wake: false,
  })
  rt.markExplicitRoomCall('x1', 'c')
  await rt.lateRoomReply('gb', { role: 'room', exchangeId: 'x1', workId: parent.workId }, '@Tester 收尾了', { toolCount: 1, turn: 1 })
  await loopTurn(100)
  assert.deepEqual(roomNotesFor('r1', 'b'), [], 'Tester was really called, so there is nothing to explain')
})

test('a real caller work that finished does not swallow the hint (#2659)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: '测一下' }, 'gb')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '测好了。')
  host.finish('gb', '整理好了。')
  const callerWork = () => rt.coordDb.listWorks({ roomId: 'r1', botId: 'b', limit: 50 })
    .find(work => String(work.workId).startsWith('rw_caller_'))
  await settle(() => {
    const caller = callerWork()
    return caller !== undefined && ['done', 'failed', 'stopped'].includes(caller.status)
  })
  first.cancel()
  await waitRound(first, 'the cancelled round goes quiet')

  // `delegate_work` opened a caller work on the same room address; it is finished now.
  const caller = callerWork()
  assert.ok(caller !== undefined, 'delegate_work opened a caller work for the group')
  assert.ok(['done', 'failed', 'stopped'].includes(caller.status), `caller work should be finished, got ${caller.status}`)

  // A later @ for someone it did not call must still reach it, and not into that closed work.
  await lateRound(host, 'gb', 2, '@Chief 我这边收尾了')
  // A finished caller work can still deliver a note of its own into this inbox, so wait for
  // the hint itself: a count of one never holds when another note arrives first.
  const hint = () => notesFor('b').find(note => /@Chief/.test(note.payload?.renderedText ?? ''))
  await settle(() => hint() !== undefined)
  assert.match(hint().payload.renderedText, /@Chief/)
  assert.deepEqual(
    (rt.coordDb.listInbox(caller.workId, { unreadOnly: false }) ?? []).filter(message => message.kind === 'note'),
    [],
    'the finished caller work got nothing',
  )
})

test('a progress line through postToRoom does not re-hint a member already woken (#2659)', async (t) => {
  const host = await start(t)
  openRoomThread('r1', 'b', 'gb')
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: '测一下' }, 'gb')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.finish('gb', '整理好了。')
  await loopTurn(100)
  // Stop the round instead of waiting for the child it opened: the anchor is already written,
  // and the line below needs no round running.
  first.cancel()
  await waitRound(first, 'the cancelled round goes quiet')

  // A progress line posted after the round closed lands through postToRoom. Its exchange really
  // called Tester, so the @ in it asks for nothing and must not be explained.
  rt.markExplicitRoomCall('x1', 'c')
  await rt.roomStepText('gb', { role: 'room', exchangeId: 'x1' }, '@Tester 还在测', true)
  await loopTurn(100)
  assert.deepEqual(roomNotesFor('r1', 'b'), [], 'the member was really called, so there is nothing to explain')

  // The same line shape from an exchange that called nobody does explain.
  await rt.roomStepText('gb', { role: 'room', exchangeId: 'x2' }, '@Tester 换个说法', true)
  await settle(() => roomNotesFor('r1', 'b').length === 1)
})

test('a post that really calls a member explains nothing (#2659)', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 看一下文档', intent: 'request' }, 'a')
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.match(host.takePost().source.route?.kind ?? '', /^(call|request)$/)
  await loopTurn(100)
  assert.deepEqual(notesFor('a'), [], 'a call reached its member, so there is nothing to explain')
})

// #198: a post during a running round waited for the round's own relay before
// anyone could see it. It is written into the log and the running round at once,
// and the relay it still opens shows it again nowhere.
const logLines = host => JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
const busyRound = async (t, room, services) => {
  const host = await start(t, room, services)
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  await settle(() => true)
  return { host, first }
}

test('a post during a running round is in the log at once, calls its members in that round, and queues no extra relay post (#663)', async (t) => {
  const { host, first } = await busyRound(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 看一下文档' }, 'a')
  const logged = logLines(host).at(-1)
  assert.deepEqual([logged.who, logged.botId, logged.text], ['Chief', 'a', '@Tester 看一下文档'])
  assert.deepEqual(host.agentOf('r1').calls, [], 'absorbed into the running round without polluting the room Session queue')

  // The Tester starts in the running round at once, while the Writer still works.
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.begin('gc').source.askedBy, undefined)
  assert.match(text(host.agentOf('gc').calls[0]), /Chief: @Tester 看一下文档/)
  host.finish('gc', '看过了。')
  host.finish('gb', '整理好了。')
  await waitRound(first)
  assert.ok(first().replies.some(reply => reply.botId === 'a' && reply.text === '@Tester 看一下文档'))
  assert.ok(first().replies.some(reply => reply.botId === 'c' && reply.text === '看过了。'))
  assert.equal(host.agentOf('gc').calls.length, 1)
  assert.equal(logLines(host).filter(line => line.text === '@Tester 看一下文档').length, 1)
})

test('a post during a running round with report_back gets the replies of the members it called', async (t) => {
  const { host, first } = await busyRound(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 看一下文档', report_back: true }, 'a')
  assert.deepEqual(host.agentOf('r1').calls, [])
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '看过了。')
  host.finish('gb', '整理好了。')
  await waitRound(first)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = host.agentOf('a').calls[0]
  assert.match(text(report), /Tester: 看过了。/)
  assert.doesNotMatch(text(report), /看一下文档|Writer/)
})

test('a late reply during a running round is logged at once, called in that round and not repeated', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  // The round moves on without Writer; its result lands while a second round runs.
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  const second = host.round('c2', host.say('@Chief 再确认一下'))
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '整理好了，在 docs/ 下。')
  await settle(() => rt.roomOf('r1').log.some(line => line.who === 'Writer' && line.text === '整理好了，在 docs/ 下。'))
  await until(() => {
    try {
      return logLines(host).some(line => line.who === 'Writer' && line.text === '整理好了，在 docs/ 下。')
    } catch {
      return false
    }
  }, 15_000, 50)
  assert.deepEqual(host.agentOf('r1').calls, [])
  // The Chief, which asked for it, answers the result in this round once its own turn ends.
  host.finish('ga', '确认过了。')
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(second)
  assert.ok(second().replies.some(reply => reply.botId === 'b' && reply.text === '整理好了，在 docs/ 下。'))
  assert.equal(host.agentOf('ga').calls.length, 3)
  assert.equal(logLines(host).filter(line => line.text === '整理好了，在 docs/ 下。').length, 1)
})

test('a member stopped during a running round is logged at once and not repeated', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer @Tester 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  // The user stops Writer while its turn still runs inside the round.
  const stopped = await host.call('stop-member-work', { roomId: 'r1', botId: 'b' })
  assert.deepEqual([stopped.ok, stopped.value], [true, true])
  const last = logLines(host).at(-1)
  assert.deepEqual([last.who, last.botId, last.kind], ['Writer', 'b', 'stopped'])
  assert.deepEqual(host.agentOf('r1').calls, [])
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '在整理了。')
  await waitRound(first)
  assert.ok(first().replies.some(reply => reply.kind === 'stopped' && reply.botId === 'b'))
  assert.equal(logLines(host).filter(line => line.kind === 'stopped').length, 1)
})

test('a Main Bot outside the group posts into its running round, and a long post keeps its file line', async (t) => {
  const { host, first } = await busyRound(t,
    { members: ['b', 'c'], admin: 'b', sessions: { b: 'gb', c: 'gc' } },
    { attachments: fakeAttachments() })
  const long = '很长的一段。'.repeat(MESSAGE_INLINE_MAX)
  await host.tool('post_to_group', { group: 'Ops', intent: 'request', message: long }, 'a')
  const line = logLines(host).at(-1)
  assert.deepEqual([line.who, line.botId], ['Chief', 'a'])
  assert.equal(line.files?.length, 1)
  assert.match(line.text, /\[File "Post from Chief\.txt"/)
  assert.deepEqual(host.agentOf('r1').calls, [])
  // The admin answers the post in the running round, once its own turn there ends.
  host.finish('gb', '整理好了。')
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '收到，看一下。')
  await waitRound(first)
  assert.equal(logLines(host).filter(entry => entry.files?.length === 1).length, 1)
})

// #198: a post past MESSAGE_INLINE_MAX keeps its first LONG_HEAD characters and a file.
// "@" past that opening is taken from the whole message, before the cut.
const filler = count => '文'.repeat(count)
const postBody = post => text(post).replace(/^\[Group post from [^\n]*\n/, '')
const fileOf = (store, post) => {
  const file = post.content.find(block => block.type === 'file')?.attachment
  return { file, whole: file === undefined ? undefined : new TextDecoder().decode(store.files.get(file.attachmentId)) }
}
const orderOf = message => text(message).match(/Members answer this message one at a time: .+\./)?.[0]
const togetherOf = message => text(message).match(/Called together with you: [^.]+\./)?.[0]

test('a long group post masks the full text for Show all and the member relay', async (t) => {
  const store = fakeAttachments()
  const host = await start(t, {}, { attachments: store })
  const entry = { name: 'POST_KEY', purpose: 'private post purpose', value: 'synthetic post value' }
  assert.equal((await host.call('secret-set', entry)).ok, true)
  const raw = `${entry.name}: ${entry.purpose}: ${entry.value}`
  const padding = filler(MESSAGE_INLINE_MAX)
  await host.tool('post_to_group', { group: 'Ops', message: `@Writer ${raw}\n${padding}\n${raw}` }, 'a')
  const post = host.takePost()
  assert.doesNotMatch(postBody(post), /POST_KEY|private post purpose|synthetic post value/)
  const { file } = fileOf(store, post)
  const expanded = await host.call('file-text', { file })
  host.ctx.sessionController.page = async () => ({
    records: [{ event: { type: 'user/message', seq: 1, data: post } }],
    hasMore: false,
  })
  const download = await host.call('file-download', { sessionId: 'r1', attachmentId: file.attachmentId })
  const round = host.round('vault-post', post)
  await settle(() => host.agentOf('gb').calls.length === 1)
  const relayed = fileOf(store, host.begin('gb'))
  host.finish('gb', 'Read it.')
  await waitRound(round)
  assert.equal(expanded.ok, true)
  const expected = `@Writer [secret]: [secret]: [secret]\n${padding}\n[secret]: [secret]: [secret]`
  assert.equal(expanded.value.text, expected)
  assert.equal(download.ok, true)
  assert.equal(Buffer.from(download.value.bytes, 'base64').toString('utf8'), expected)
  assert.equal(relayed.whole, expected)
  assert.equal((await host.call('file-text', { file: { ...file, attachmentId: 'missing' } })).ok, false)
})

test('legacy group overflow masks deleted vault details only in the linked file', async (t) => {
  const store = fakeAttachments()
  const host = await start(t, {}, { attachments: store })
  const entry = { name: 'LEGACY_POST_KEY', purpose: 'private legacy post purpose', value: 'synthetic legacy post value' }
  const opening = `First paragraph: ${filler(MESSAGE_INLINE_MAX)}`
  const whole = `${opening}\n${entry.name}: ${entry.purpose}: ${entry.value}`
  // Use the same raw attachment writer and source fields as the pre-fix post tool.
  const legacy = await rt.attachLong(whole, `Post from ${entry.name}.txt`)
  const [file] = legacy.files
  const post = {
    content: [{ type: 'text', text: `[Group post from Chief]\n${legacy.text}` }, { type: 'file', attachment: file }],
    source: { kind: SOURCE_KIND, role: 'post', form: 'relay', externalPost: true, senderSessionId: 'a', senderName: 'Chief', length: legacy.length, fullText: whole },
  }
  const uploaded = await store.saveFile({ data: Buffer.from(whole), name: 'Post from Chief.txt' })
  const upload = { content: [{ type: 'text', text: legacy.text }, { type: 'file', attachment: uploaded }], source: { kind: 'user' } }
  host.ctx.sessionController.page = async () => ({
    records: [post, upload].map((data, i) => ({ event: { type: 'user/message', seq: i + 1, data } })),
    hasMore: false,
  })
  const room = rt.roomOf('r1')
  const record = { seq: 1, time: Date.now(), who: 'Chief', botId: 'a', text: legacy.text, files: [file] }
  rt.ledger.append('group-r1', record)
  await rt.ledger.written('group-r1')
  room.log = [record]
  room.seq = record.seq
  assert.equal((await host.call('secret-set', entry)).ok, true)
  assert.equal((await host.call('secret-delete', { name: entry.name })).ok, true)

  const request = { sessionId: 'r1', attachmentId: file.attachmentId }
  const expected = `${opening}\n[secret]: [secret]: [secret]`
  const check = response => {
    assert.equal(response.ok, true)
    assert.equal(response.value.name, 'Post from [secret].txt')
    assert.equal(Buffer.from(response.value.bytes, 'base64').toString(), expected)
  }
  await t.test('mobile download, whole and chunked', async () => {
    check(await host.call('file-download', request))
    check(await host.call('file-download', { ...request, offset: 0 }))
    const other = await host.call('file-download', { ...request, attachmentId: uploaded.attachmentId })
    assert.equal(other.value.name, uploaded.name)
    assert.equal(Buffer.from(other.value.bytes, 'base64').toString(), whole)
  })
  await t.test('HTTP API download of the Show all file', async () => {
    const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await rt.apiEndpoint('api-token-create', { name: 'History reader', scopes: ['read'], targetScope: 'all_public' })
    const headers = { Authorization: `Bearer ${token}` }
    const history = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, { headers })
    assert.equal(history.status, 200)
    const ref = (await history.json()).items.find(item => item.whole)?.whole.fileRef
    assert.equal(typeof ref, 'string')
    const download = await fetch(`${view.baseUrl}/v1/files/${ref}`, { headers })
    assert.equal(download.status, 200)
    assert.match(download.headers.get('content-disposition'), /Post from (?:\[secret\]|%5Bsecret%5D)\.txt/)
    assert.equal(await download.text(), expected)
  })
  await t.test('member relay', async () => {
    const masked = { ...record, text: '[secret]\nFirst paragraph: ' + filler(MESSAGE_INLINE_MAX) }
    room.log = [masked]
    const round = host.round('legacy-overflow', host.say('@Writer Please read the earlier post.'))
    await settle(() => host.agentOf('gb').calls.length === 1)
    const relayed = fileOf(store, host.begin('gb'))
    host.finish('gb', 'Read it.')
    await waitRound(round)
    assert.equal(relayed.file?.name, 'Post from [secret].txt')
    assert.equal(relayed.whole, expected)
    assert.equal(fileOf(store, post).whole, whole)
  })
  await t.test('locked vault withholds linked bytes and name', async () => {
    const unavailable = rt.groupVaultUnavailable
    rt.groupVaultUnavailable = () => true
    try {
      const hidden = await host.call('file-download', request)
      assert.equal(hidden.value.name, 'Post.txt')
      assert.equal(Buffer.from(hidden.value.bytes, 'base64').toString(), '[hidden until vault unlocks]')
      room.seen.b = 0
      const round = host.round('legacy-overflow-locked', host.say('@Writer Please look again.'))
      await settle(() => host.agentOf('gb').calls.length === 2)
      const turn = host.begin('gb')
      host.finish('gb', 'Noted.')
      await waitRound(round)
      assert.equal(fileOf(store, turn).file, undefined)
    } finally {
      rt.groupVaultUnavailable = unavailable
    }
  })
})

test('a long post calls a member named past the preview, and the preview stays the opening', async (t) => {
  const store = fakeAttachments()
  const host = await start(t, {}, { attachments: store })
  const message = `${filler(LONG_HEAD)}@Tester 看一下${filler(MESSAGE_INLINE_MAX)}`
  assert.equal(message.indexOf('@Tester'), LONG_HEAD)
  assert.ok(message.length > MESSAGE_INLINE_MAX)
  await host.tool('post_to_group', { group: 'Ops', message }, 'a')
  await assert.rejects(host.tool('delegate_work', { to: 'Tester', goal: '再看一眼' }, 'a'), /^Error: Not sent: you called Tester in "Ops" in this turn/)
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: ['c'], all: false })
  assert.equal(post.source.length, message.length)
  const { file, whole } = fileOf(store, post)
  assert.equal(file?.name, 'Post from Chief.txt')
  assert.equal(whole, message)
  const shown = postBody(post)
  assert.ok(shown.length < message.length)
  assert.ok(shown.startsWith(`[A long message: ${message.length} characters.`))
  assert.ok(shown.includes(`${message.slice(0, LONG_HEAD)}…`))
  assert.equal(shown.includes('@Tester'), false)

  const round = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  const turn = host.agentOf('gc').calls[0]
  assert.equal(host.begin('gc').source.askedBy, undefined)
  assert.ok(turn.content.some(block => block.type === 'file' && block.attachment?.attachmentId === file.attachmentId))
  assert.equal(text(turn).includes('@Tester'), false)
  host.finish('gc', '看过了。')
  await waitRound(round)
  assert.deepEqual(host.agentOf('gb').calls, [])
  assert.deepEqual(host.agentOf('ga').calls, [])
})

test('a long post still calls a member named in its opening', async (t) => {
  const store = fakeAttachments()
  const host = await start(t, {}, { attachments: store })
  const message = `@Tester ${filler(MESSAGE_INLINE_MAX)}`
  assert.ok(message.indexOf('@Tester') < LONG_HEAD)
  assert.ok(message.length > MESSAGE_INLINE_MAX)
  await host.tool('post_to_group', { group: 'Ops', message }, 'a')
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: ['c'], all: false })
  assert.equal(fileOf(store, post).whole, message)
  assert.equal(postBody(post).includes('@Tester'), true)
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '看过了。')
  await waitRound(round)
  assert.deepEqual(host.agentOf('gb').calls, [])
})

test('a long post keeps Bot links in its preview and full attachment after a rename', async (t) => {
  const store = fakeAttachments()
  const host = await start(t, {}, { attachments: store })
  const opening = '@Tester check the beginning. '
  const message = `${opening}\n\`\`\`xml\n</DSML invoke>\n\`\`\`\n${filler(LONG_HEAD)} @Writer check the end. ${filler(MESSAGE_INLINE_MAX)}`
  await host.tool('post_to_group', { group: 'Ops', message, intent: 'notice' }, 'a')
  const post = host.takePost()
  host.emit('r1', 'user/message', { content: post.content, source: post.source })
  const preview = postBody(post).split('\n').slice(1).join('\n')
  const { whole } = fileOf(store, post)
  assert.equal((await host.call('update-bot', { id: 'c', name: 'Reviewer' })).ok, true)
  assert.equal((await host.call('update-bot', { id: 'b', name: 'Editor' })).ok, true)
  const { bots } = (await host.call('state', {})).value
  const [record] = await mentionPage(host, 'r1')
  assert.match(linkMentions(preview, bots, 'a', undefined, record.post), /^\[Reviewer\]\(https:\/\/bots\.local\/c\)/)
  assert.match(linkMentions(whole, bots, 'a', undefined, record.wholePost), /\[Editor\]\(https:\/\/bots\.local\/b\) check the end/)
})

test('an ordinary member\'s long post calls the member it names past the preview', async (t) => {
  const store = fakeAttachments()
  const host = await start(t, {}, { attachments: store })
  const message = `${filler(LONG_HEAD)}@Tester 看一下${filler(MESSAGE_INLINE_MAX)}`
  const posted = await host.tool('post_to_group', { group: 'Ops', message }, 'b')
  assert.match(posted, /^Posted in "Ops"\. Members reply there/)
  assert.doesNotMatch(posted, /Nobody answers/)
  const post = host.takePost()
  assert.equal(post.source.member, true)
  assert.deepEqual(post.source.mentions, { ids: ['c'], all: false })
  assert.equal(fileOf(store, post).whole, message)
  assert.equal(postBody(post).includes('@Tester'), false)
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.begin('gc').source.askedBy, undefined)
  host.finish('gc', '看过了。')
  await waitRound(round)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gb').calls, [])
})

test('an ordinary member\'s long post that names nobody still calls nobody', async (t) => {
  const host = await start(t, {}, { attachments: fakeAttachments() })
  const message = filler(MESSAGE_INLINE_MAX + 1)
  const posted = await host.tool('post_to_group', { group: 'Ops', message }, 'b')
  assert.match(posted, /Nobody answers it: your post only calls the members you name with @Name\./)
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: [], all: false })
  const round = host.round('c1', post)
  await waitRound(round)
  assert.equal(logLines(host).some(line => line.botId === 'b' && line.files?.length === 1), true)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gc').calls, [])
})

test('an ordinary member\'s long @all past the preview still calls nobody', async (t) => {
  const host = await start(t, {}, { attachments: fakeAttachments() })
  const message = `${filler(LONG_HEAD)}@all 看一下${filler(MESSAGE_INLINE_MAX)}`
  assert.ok(message.indexOf('@all') >= LONG_HEAD)
  const posted = await host.tool('post_to_group', { group: 'Ops', message }, 'b')
  assert.match(posted, /Nobody answers it/)
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: [], all: true })
  const round = host.round('c1', post)
  await waitRound(round)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gc').calls, [])
})

test('a long post does not call a name that sits in code past the preview', async (t) => {
  const host = await start(t, {}, { attachments: fakeAttachments() })
  const message = `${filler(LONG_HEAD)}\n\`@Tester\`\n${filler(MESSAGE_INLINE_MAX)}`
  assert.ok(message.indexOf('@Tester') > LONG_HEAD)
  assert.ok(message.length > MESSAGE_INLINE_MAX)
  const posted = await host.tool('post_to_group', { group: 'Ops', message }, 'b')
  assert.match(posted, /Nobody answers it/)
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: [], all: false })
  const round = host.round('c1', post)
  await waitRound(round)
  assert.deepEqual(host.agentOf('gc').calls, [])
  assert.deepEqual(host.agentOf('ga').calls, [])
})

test('a long @all past the preview calls every other member at once', async (t) => {
  const host = await start(t, { admin: 'b' }, { attachments: fakeAttachments() })
  const message = `${filler(LONG_HEAD)}@all 看一下${filler(MESSAGE_INLINE_MAX)}`
  await host.tool('post_to_group', { group: 'Ops', message }, 'a')
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: [], all: true })
  assert.equal(postBody(post).includes('@all'), false)
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  assert.equal(togetherOf(host.agentOf('gb').calls[0]), 'Called together with you: Tester.')
  assert.equal(togetherOf(host.agentOf('gc').calls[0]), 'Called together with you: Writer.')
  host.begin('gb')
  host.finish('gb', '收到。')
  host.begin('gc')
  host.finish('gc', '收到。')
  await waitRound(round)
  assert.deepEqual(host.agentOf('ga').calls, [])
})

test('a post between the preview and the file limit still calls who it names', async (t) => {
  const host = await start(t)
  const message = `${filler(3000)}@Tester @Writer 看一下`
  assert.ok(message.length > LONG_HEAD && message.length <= MESSAGE_INLINE_MAX)
  assert.ok(message.indexOf('@Tester') > LONG_HEAD)
  await host.tool('post_to_group', { group: 'Ops', message }, 'a')
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: ['c', 'b'], all: false })
  assert.equal(post.source.length, undefined)
  assert.equal(post.content.some(block => block.type === 'file'), false)
  assert.equal(postBody(post), message)
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1 && host.agentOf('gb').calls.length === 1)
  assert.equal(togetherOf(host.agentOf('gc').calls[0]), 'Called together with you: Writer.')
  assert.equal(host.begin('gc').source.askedBy, undefined)
  assert.ok(text(host.agentOf('gc').calls[0]).includes('@Tester @Writer 看一下'))
  assert.equal(host.begin('gb').source.askedBy, undefined)
  host.finish('gc', '看过了。')
  host.finish('gb', '也看了。')
  await waitRound(round)
  assert.deepEqual(host.agentOf('ga').calls, [])
})

test('a plain post between the preview and the file limit still calls the other members in turn', async (t) => {
  const host = await start(t)
  const message = filler(1500)
  assert.ok(message.length > LONG_HEAD && message.length <= MESSAGE_INLINE_MAX)
  await host.tool('post_to_group', { group: 'Ops', intent: 'request', message }, 'a')
  const post = host.takePost()
  assert.deepEqual(post.source.mentions, { ids: [], all: false })
  assert.equal(post.content.some(block => block.type === 'file'), false)
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.equal(orderOf(host.agentOf('gb').calls[0]), 'Members answer this message one at a time: Writer (you, now) → Tester.')
  host.begin('gb')
  host.finish('gb', '收到。')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '收到。')
  await waitRound(round)
})

test('a post with no round running keeps the old way: queued, no logged mark', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 看一下文档' }, 'a')
  const post = host.takePost()
  assert.equal(post.source.logged, undefined)
  const first = host.round('c1', post)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '看了。')
  await waitRound(first)
  assert.equal(logLines(host).filter(line => line.text === '@Writer 看一下文档').length, 1)
})

// A member posts into a group it is in; nobody answers a post that names nobody.
test('an ordinary member posts into its group from its own chat; nobody answers', async (t) => {
  const host = await start(t)
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '文档有了新进展' }, 'b')
  assert.match(posted, /Nobody answers it: your post only calls the members you name with @Name\.$/)
  assert.equal(host.agentOf('r1').calls.length, 1)

  const first = host.round('c1', host.takePost())
  await waitRound(first)
  const lines = logLines(host).filter(line => line.text === '文档有了新进展')
  assert.equal(lines.length, 1)
  assert.equal(lines[0].botId, 'b')
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gb').calls, [])
  assert.deepEqual(host.agentOf('gc').calls, [])
})

test('a member post calls only the members it names', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 看一下文档' }, 'b')
  const first = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.begin('gc').source.askedBy, undefined)
  assert.match(text(host.agentOf('gc').calls[0]), /Writer: @Tester 看一下文档/)
  host.finish('gc', '看过了。')
  await waitRound(first)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gb').calls.filter(call => call.source?.role !== 'post'), [])
})

test('a post from a Bot with brackets in its name reaches the group and its member unchanged', async (t) => {
  const host = await start(t)
  assert.equal((await host.call('update-bot', { id: 'b', name: 'A[B]C' })).ok, true)
  const body = '@Tester Check [notes](https://example.test)\n[Keep this line]'
  await host.tool('post_to_group', { group: 'Ops', message: body }, 'b')
  const post = host.takePost()
  assert.equal(post.source.senderName, 'A[B]C')
  assert.equal(text(post), `[Group post from A[B]C]\n${body}`)
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.ok(text(host.begin('gc')).includes(`A[B]C: ${body}`))
  host.finish('gc', 'Checked.')
  await waitRound(round)
  const [line] = logLines(host).filter(entry => entry.botId === 'b')
  assert.equal(line.who, 'A[B]C')
  assert.equal(line.text, body)
})

test('a member post that names only itself calls nobody', async (t) => {
  const host = await start(t)
  const rejected = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 记一下', report_back: true }, 'b')
  assert.match(rejected, /Nobody would answer: your post only calls the members you name/)
  assert.equal(host.agentOf('r1').calls.length, 0)
  assert.equal(logLines(host).length, 0)

  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 记一下' }, 'b')
  assert.match(posted, /Nobody answers it: your post only calls the members you name with @Name\.$/)
  const first = host.round('c1', host.takePost())
  await waitRound(first)
  assert.equal(logLines(host).filter(line => line.text === '@Writer 记一下').length, 1)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gc').calls, [])
})

test('a member post with @all calls nobody', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@all 看一下文档' }, 'b')
  const first = host.round('c1', host.takePost())
  await waitRound(first)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gc').calls, [])
  assert.equal(logLines(host).filter(line => line.text === '@all 看一下文档').length, 1)
})

test('a member post that names nobody is rejected with report_back', async (t) => {
  const host = await start(t)
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '快看文档', report_back: true }, 'b')
  assert.match(posted, /Nobody would answer: your post only calls the members you name/)
  assert.equal(host.agentOf('r1').calls.length, 0)
  assert.equal(logLines(host).length, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).works ?? {}, {})
})

test('a member post during a running round is logged at once and calls nobody next', async (t) => {
  const { host, first } = await busyRound(t)
  await host.tool('post_to_group', { group: 'Ops', message: '群里的进展' }, 'b')
  const during = logLines(host)
  const logged = during.at(-1)
  assert.deepEqual([logged.who, logged.botId, logged.text], ['Writer', 'b', '群里的进展'])
  assert.deepEqual(host.agentOf('r1').calls, [])
  host.finish('gb', '整理好了。')
  await waitRound(first)
  assert.equal(logLines(host).filter(line => line.text === '群里的进展').length, 1)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(host.agentOf('gc').calls, [])
})

test('a member post that calls nobody does not pick the speakers over a user message', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '让群里注意' }, 'b')
  // Both land in the same relay; the user's message picks the speakers.
  host.emit('r1', 'user/message', host.takePost())
  const first = host.round('c1', host.say('检查一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '看过了。')
  await waitRound(first)
  assert.deepEqual(host.agentOf('gb').calls.filter(call => call.source?.role !== 'post'), [])
  assert.deepEqual(host.agentOf('gc').calls, [])
})

test('a member cannot post into a group it is not in', async (t) => {
  const host = await start(t, {}, undefined, {
    r2: { id: 'r2', name: 'Lab', members: ['a', 'c'], mode: 'admin', admin: 'a', named: true, sessions: {}, log: [], seq: 0, seen: {} },
  })
  const posted = await host.tool('post_to_group', { group: 'Lab', message: '看一下' }, 'b')
  assert.match(posted, /No group chat called "Lab" that you can see/)
  assert.equal(host.agentOf('r2').calls.length, 0)
  assert.equal(logLines(host).length, 0)
})

// Such a message was sent before message_bot from a group stayed in that group.
test('a reply to a message a group Session sent comes back there, and its turn posts in the group', async (t) => {
  const host = await start(t)
  host.emit('c', 'turn/start', { turn: 1 })
  host.emit('c', 'user/message', { content: [{ type: 'text', text: '[Message from Writer]\n能跑通吗？' }], source: { kind: 'bot', role: 'request', exchangeId: 'x1', senderName: 'Writer', senderSessionId: 'b', senderRoomId: 'r1', hop: 1 } })
  host.emit('c', 'assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } })
  host.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.deepEqual(host.agentOf('b').calls, [])
  assert.match(text(host.begin('gb')), /^\[Work(?:\s+#W\d+)? completed by Tester[^\n]*\]\nok/)
  host.finish('gb', 'Tester 说可以，我继续。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, text(post)], [true, '[Group post from Writer]\nTester 说可以，我继续。'])
})

test('the user stops a member\'s work in a group, and the group shows it', async (t) => {
  const host = await start(t)
  assert.equal((await host.call('stop-member-work', { roomId: 'r1', botId: 'b' })).value, false)
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.equal((await host.call('stop-member-work', { roomId: 'r1', botId: 'b' })).value, true)
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }])
  assert.deepEqual(host.agentOf('r1').calls, [])
  const log = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
  assert.deepEqual(log.map(line => [line.who, line.kind]), [['Writer', 'stopped']])
})

test('stopping pinned activity preserves both inbox queues', async (t) => {
  const host = await start(t)
  const scope = { roomId: 'r1', botId: 'b' }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.ctx.sessionController.events = async () => ({
    records: [{ event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })
  const agent = host.agentOf('gb')
  const completion = { id: 'prior-job', source: { kind: 'tool-jobs', jobId: 'past-job' } }
  const message = { id: 'queued-user', source: { kind: 'user' } }
  agent.inbox.nextStep.push(completion)
  agent.inbox.nextTurn.push(message)
  agent.cancel = (reason, options) => {
    agent.cancelled.push(reason)
    if (!options?.keepInbox) {
      agent.inbox.nextStep.length = 0
      agent.inbox.nextTurn.length = 0
    }
  }
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
  assert.deepEqual(agent.cancelled, [{ kind: 'user' }])
  assert.deepEqual(agent.inbox.nextStep, [completion])
  assert.deepEqual(agent.inbox.nextTurn, [message])
})

test('stopping pinned activity kills only the parent jobs launched by that turn', async (t) => {
  const running = new Set()
  const killed = []
  const host = await start(t, undefined, {
    jobs: {
      list: id => id === 'gb' ? [...running].map(id => ({ id, status: 'running' })) : [],
      kill: (id, owner) => { killed.push([id, owner]); running.delete(id); return 'requested' },
    },
  })
  const scope = { roomId: 'r1', botId: 'b' }
  const register = (turn, jobId) => {
    const callId = `call-${turn}`
    host.emit('gb', 'turn/start', { turn })
    host.emit('gb', 'tool/call', { turn, name: 'bash', callId })
    running.add(jobId)
    host.emit('gb', 'job/registered', { owner: 'gb', jobId, toolCall: { callId, rootCallId: callId } })
    host.emit('gb', 'tool/result', { turn, callId })
  }
  register(1, 'older-job')
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  register(2, 'selected-job')
  host.ctx.sessionController.events = async () => ({
    records: [{ event: { type: 'turn/start', seq: 1, data: { turn: 2 } } }],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })
  const agent = host.agentOf('gb')
  const notice = jobId => ({ id: jobId, source: { kind: 'tool-jobs', jobId } })
  agent.inbox.nextTurn.push(notice('selected-job'), notice('older-job'))
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
  assert.deepEqual(killed, [['selected-job', 'gb']])
  assert.deepEqual([...running], ['older-job'])
  assert.deepEqual(agent.inbox.nextTurn, [notice('older-job')])
})

test('stopping a finished turn’s background jobs scopes secret cleanup to that turn', async (t) => {
  const running = new Set(['bg-job'])
  const host = await start(t, undefined, {
    jobs: {
      list: id => id === 'gb' ? [...running].map(id => ({ id, status: 'running' })) : [],
      kill: (id) => { running.delete(id); return 'requested' },
    },
  })
  const scope = { roomId: 'r1', botId: 'b' }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'c1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'bg-job', toolCall: { callId: 'c1', rootCallId: 'c1' } })
  host.emit('gb', 'tool/result', { turn: 1, callId: 'c1' })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({ records: [{ event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }] })
  const { value } = await host.call('session-page', { groupActivity: scope })
  const secrets = []
  const origSecrets = rt.cancelStoppedGroupSecretRequests
  rt.cancelStoppedGroupSecretRequests = (roomId, botId, options) => {
    secrets.push([roomId, botId, options])
    return origSecrets?.(roomId, botId, options) ?? false
  }
  t.after(() => { rt.cancelStoppedGroupSecretRequests = origSecrets })
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
  assert.deepEqual(secrets, [['r1', 'b', { includeDirect: true, sessionId: 'gb', turn: 1 }]])
})

test('group activity clicked while the member is switching parts waits for and pins the resumed turn', async (t) => {
  const host = await start(t)
  const scope = { roomId: 'r1', botId: 'b' }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({
    records: [
      { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
      { event: { type: 'turn/end', seq: 2, time: 110, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  })
  const origSwitches = rt.switchJobs
  rt.switchJobs = () => [{ roomId: 'r1', botId: 'b', since: 200 }]
  t.after(() => { rt.switchJobs = origSwitches })
  const { value } = await host.call('session-page', { groupActivity: { ...scope, since: 200 } })
  assert.equal(value.status, 'starting')
  assert.equal(value.handle, undefined)
  rt.switchJobs = () => []
  host.emit('gb', 'turn/start', { turn: 2 })
  const resumed = (await host.call('session-page', { groupActivity: { ...scope, since: 200 } })).value
  assert.equal(resumed.status, 'running')
  assert.equal(typeof resumed.handle, 'string')
})

test('a switch click pins the resumed turn, not a newer one, and ignores the handoff acknowledgment', async (t) => {
  const host = await start(t)
  const scope = { roomId: 'r1', botId: 'b' }
  const turnEvents = (turn, time, text) => [
    { event: { type: 'turn/start', seq: turn * 10, time, data: { turn } } },
    { event: { type: 'assistant/message', seq: turn * 10 + 1, time: time + 1, data: { turn, message: { content: [{ type: 'text', text }] } } } },
    { event: { type: 'turn/end', seq: turn * 10 + 2, time: time + 2, data: { turn, reason: { kind: 'completed' } } } },
  ]
  const records = []
  host.ctx.sessionController.events = async () => ({ records })
  const origSwitches = rt.switchJobs
  rt.switchJobs = () => [{ roomId: 'r1', botId: 'b', since: 200 }]
  t.after(() => { rt.switchJobs = origSwitches })
  assert.equal((await host.call('session-page', { groupActivity: { ...scope, since: 200 } })).value.status, 'starting')
  rt.switchJobs = () => []
  records.push(...turnEvents(1, 300, HANDOFF_ACK), ...turnEvents(2, 400, 'Resumed work'))
  host.emit('gb', 'turn/start', { turn: 3 })
  const { value } = await host.call('session-page', { groupActivity: { ...scope, since: 200 } })
  assert.equal(value.status, 'done')
  assert.equal(value.rows.at(-1).text, 'Resumed work')
  const duplicate = (await host.call('session-page', { groupActivity: { ...scope, since: 200 } })).value
  assert.equal(duplicate.rows.at(-1)?.text, 'Resumed work')
})

test('a late first poll of a switch click selects resumed work in the new part', async (t) => {
  const host = await start(t)
  host.ctx.sessionController.events = async () => ({
    records: [
      { event: { type: 'turn/start', seq: 1, time: 300, data: { turn: 1 } } },
      { event: { type: 'assistant/message', seq: 2, time: 301, data: { turn: 1, message: { content: [{ type: 'text', text: HANDOFF_ACK }] } } } },
      { event: { type: 'turn/end', seq: 3, time: 302, data: { turn: 1, reason: { kind: 'completed' } } } },
      { event: { type: 'turn/start', seq: 4, time: 400, data: { turn: 2 } } },
      { event: { type: 'assistant/message', seq: 5, time: 401, data: { turn: 2, message: { content: [{ type: 'text', text: 'Resumed work' }] } } } },
      { event: { type: 'turn/end', seq: 6, time: 402, data: { turn: 2, reason: { kind: 'completed' } } } },
    ],
  })
  const { value } = await host.call('session-page', { groupActivity: { roomId: 'r1', botId: 'b', since: 200, switching: true } })
  assert.equal(value.status, 'done')
  assert.equal(value.rows.at(-1)?.text, 'Resumed work')
})

test('a switch click on an idle member reports no group work once only the acknowledgment ran', async (t) => {
  const host = await start(t)
  const scope = { roomId: 'r1', botId: 'b' }
  const records = []
  host.ctx.sessionController.events = async () => ({ records })
  const origSwitches = rt.switchJobs
  rt.switchJobs = () => [{ roomId: 'r1', botId: 'b', since: 200 }]
  t.after(() => { rt.switchJobs = origSwitches })
  await host.call('session-page', { groupActivity: { ...scope, since: 200 } })
  rt.switchJobs = () => []
  records.push(
    { event: { type: 'turn/start', seq: 1, time: 300, data: { turn: 1 } } },
    { event: { type: 'assistant/message', seq: 2, time: 301, data: { turn: 1, message: { content: [{ type: 'text', text: HANDOFF_ACK }] } } } },
    { event: { type: 'turn/end', seq: 3, time: 302, data: { turn: 1, reason: { kind: 'completed' } } } },
  )
  const result = await host.call('session-page', { groupActivity: { ...scope, since: 200 } })
  assert.equal(result.value, undefined)
  assert.match(JSON.stringify(result), /no group work to resume/)
})

test('a pinned activity cannot stop or approve the member’s next turn', async (t) => {
  const host = await start(t)
  const scope = { roomId: 'r1', botId: 'b' }
  const records = []
  const emit = (type, data) => {
    records.push({ event: { type, data, seq: records.length + 1, time: Date.now() } })
    host.emit('gb', type, data)
  }
  host.ctx.sessionController.events = async () => ({ records })
  const read = fields => host.call('session-page', { groupActivity: { ...scope, ...fields } })
  const request = host.ctx.listeners.get('approval/request')[0]
  const ask = () => request({ agent: host.agentOf('gb'), toolName: 'bash', reason: 'Test approval' }, () => 'rejected')

  emit('turn/start', { turn: 1 })
  const firstAsk = ask()
  t.after(() => rt.cancelApprovals('gb'))
  await settle(() => rt.waitsForApproval('gb'))
  const { value: first } = await read()
  assert.equal(first.status, 'approval')
  assert.equal(first.approvalIds.length, 1)
  assert.equal((await host.call('session-group-activity-answer', { ...scope, handle: first.handle, id: first.approvalIds[0], choice: 'reject' })).ok, true)
  assert.equal(await firstAsk, 'rejected')

  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('turn/start', { turn: 2 })
  const secondAsk = ask()
  await settle(() => rt.waitsForApproval('gb'))
  const { value: second } = await read()
  assert.equal(second.approvalIds.length, 1)
  const { value: pinned } = await read({ handle: first.handle })
  assert.deepEqual([pinned.status, pinned.approvalIds, pinned.canStop], ['done', [], false])
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: first.handle })).error.code, 'bot/stale')
  assert.equal((await host.call('session-group-activity-answer', { ...scope, handle: first.handle, id: second.approvalIds[0], choice: 'allow' })).error.code, 'bot/stale')
  assert.deepEqual(host.agentOf('gb').cancelled, [])
  assert.equal(rt.waitsForApproval('gb'), true)
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: second.handle })).value, true)
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }])
  rt.cancelApprovals('gb')
  assert.equal(await secondAsk, 'cancelled')
})

test('group activity keeps the clicked parent turn when it ends before the first poll', async (t) => {
  const interrupted = []
  const host = await start(t, undefined, {
    subagents: { interrupt: async (childId, opts) => { interrupted.push({ childId, opts }) } },
  })
  const first = host.round('c1', host.say('@Writer 派子代理跑长任务'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  const parentSince = rt.live.get('gb').since
  host.emit('gb', 'tool/call', { callId: 's1', name: 'subagent', arguments: JSON.stringify({ description: 'Run long benchmark' }) })
  host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'Run long benchmark', mode: 'continuable' })
  host.emit('gb', 'tool/result', { callId: 's1' })
  host.finish('gb', '子代理已派出，正在后台运行。')
  await waitRound(first)

  host.ctx.sessionController.events = async () => ({
    records: [
      { type: 'turn/end', seq: 2, time: parentSince + 40, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 3, time: parentSince + 80, data: { turn: 2 } },
      { type: 'assistant/message', seq: 4, time: parentSince + 90, data: { turn: 2, message: { content: [{ type: 'text', text: 'New work' }] } } },
    ].map(event => ({ event })),
  })
  const { value: activity } = await host.call('session-page', { groupActivity: { roomId: 'r1', botId: 'b', since: parentSince } })
  assert.equal(typeof activity.handle, 'string')
  assert.equal(activity.status, 'running')
  assert.equal(activity.finishedAt, undefined)
  assert.doesNotMatch(JSON.stringify(activity), /New work/)
  assert.equal((await host.call('session-group-activity-stop', { roomId: 'r1', botId: 'b', handle: activity.handle })).value, true)
  assert.deepEqual(interrupted, [{ childId: 'sub-1', opts: { kind: 'user', parentSessionId: 'gb' } }])
})

test('pinned group activity stays readable after the event window drops the turn', async (t) => {
  const running = new Set(['selected-job'])
  const host = await start(t, undefined, {
    jobs: {
      list: id => id === 'gb' ? [...running].map(id => ({ id, status: 'running' })) : [],
      kill: (id) => { running.delete(id); return 'requested' },
    },
  })
  const scope = { roomId: 'r1', botId: 'b' }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'call-1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'selected-job', toolCall: { callId: 'call-1', rootCallId: 'call-1' } })
  host.emit('gb', 'tool/result', { turn: 1, callId: 'call-1' })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({
    records: [{ event: { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } } }],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })
  assert.equal(value.status, 'running')
  host.ctx.sessionController.events = async () => ({
    records: Array.from({ length: 30 }, (_, index) => ({
      event: {
        type: 'assistant/message', seq: 80 + index, time: 1000 + index,
        data: { turn: 2, message: { content: [{ type: 'text', text: 'Later turn' }] } },
      },
    })),
    hasMore: false,
  })
  const again = await host.call('session-page', { groupActivity: { ...scope, handle: value.handle } })
  assert.equal(again.ok, true, JSON.stringify(again.error))
  assert.equal(again.value.status, 'running')
  assert.equal(again.value.truncated, true)
  assert.equal(again.value.canStop, true)
  assert.doesNotMatch(JSON.stringify(again.value), /Later turn/)
})

test('stopping pinned activity cancels that turn’s approvals and group secret requests', async (t) => {
  const host = await start(t)
  const scope = { roomId: 'r1', botId: 'b' }
  const records = []
  host.ctx.sessionController.events = async () => ({ records })
  const emit = (type, data) => {
    records.push({ event: { type, data, seq: records.length + 1, time: Date.now() } })
    host.emit('gb', type, data)
  }
  emit('turn/start', { turn: 1 })
  const { value } = await host.call('session-page', { groupActivity: scope })
  const cancelled = []
  const origCancel = rt.cancelApprovals
  rt.cancelApprovals = (sessionId, turn) => {
    cancelled.push([sessionId, turn])
    return origCancel?.(sessionId, turn)
  }
  t.after(() => { rt.cancelApprovals = origCancel })
  const secrets = []
  const origSecrets = rt.cancelStoppedGroupSecretRequests
  rt.cancelStoppedGroupSecretRequests = (roomId, botId, options) => {
    secrets.push([roomId, botId, options])
    return origSecrets?.(roomId, botId, options) ?? false
  }
  t.after(() => { rt.cancelStoppedGroupSecretRequests = origSecrets })
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
  assert.deepEqual(cancelled, [['gb', 1]])
  assert.deepEqual(secrets, [['r1', 'b', { includeDirect: true, sessionId: 'gb', turn: 1 }]])
})

test('pinned Stop preserves an earlier turn’s child approval and direct secret request', async (t) => {
  const interrupted = []
  const host = await start(t, undefined, {
    subagents: { interrupt: async id => { interrupted.push(id) } },
  })
  const approval = agent => host.ctx.listeners.get('approval/request')[0](
    { agent, toolName: 'bash', reason: 'Test approval' }, () => 'rejected')
  const child = id => ({ id, session: { id, header: { parentSession: 'gb', origin: 'subagent' } } })
  const startChild = id => host.emit('gb', 'subagent/catalog', { childId: id, mode: 'continuable' })
  t.after(() => rt.cancelApprovals('gb'))
  host.emit('gb', 'turn/start', { turn: 1 })
  startChild('older-child')
  const olderApproval = approval(child('older-child'))
  await settle(() => rt.hasPendingApproval('older-child'))
  await host.tool('request_secret', { name: 'OLDER_KEY', purpose: 'Earlier work' }, 'gb')
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.emit('gb', 'turn/start', { turn: 2 })
  startChild('selected-child')
  const childApproval = approval(child('selected-child'))
  const parentApproval = approval(host.agentOf('gb'))
  await settle(() => rt.hasPendingApproval('selected-child') && rt.groupTurnApprovalIds('gb', 2).length === 1)
  await host.tool('request_secret', { name: 'SELECTED_KEY', purpose: 'Selected work' }, 'gb')
  host.ctx.sessionController.events = async () => ({ records: [{ event: { type: 'turn/start', seq: 2, data: { turn: 2 } } }] })
  const scope = { roomId: 'r1', botId: 'b' }
  const { value } = await host.call('session-page', { groupActivity: scope })
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
  assert.deepEqual(interrupted, ['selected-child'])
  assert.equal(await parentApproval, 'cancelled')
  assert.equal(await childApproval, 'cancelled')
  assert.equal(rt.hasPendingApproval('older-child'), true)
  assert.deepEqual(rt.state.secretRequests.b.map(({ name, status }) => [name, status]), [
    ['OLDER_KEY', 'pending'], ['SELECTED_KEY', 'canceled'],
  ])
  rt.cancelApprovals('gb')
  assert.equal(await olderApproval, 'cancelled')
})

test('pinned Stop closes the yielded parent’s secret request while stopping its child', async (t) => {
  const interrupted = []
  const host = await start(t, undefined, {
    subagents: { interrupt: async id => { interrupted.push(id) } },
  })
  const scope = { roomId: 'r1', botId: 'b' }
  await host.tool('request_secret', { name: 'UNOWNED_KEY', purpose: 'No live turn' }, 'gb')
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'subagent/catalog', { childId: 'selected-child', mode: 'continuable' })
  await host.tool('request_secret', { name: 'SELECTED_KEY', purpose: 'Selected work' }, 'gb')
  const [unowned, selected] = rt.state.secretRequests.b
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded', reason: 'waiting_secret' } })
  assert.equal(rt.live.get('gb')?.turn, undefined)
  assert.equal(rt.actionableGroupSecretSession('b', selected), 'gb')
  host.ctx.sessionController.events = async () => ({ records: [{ event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }] })
  const { value } = await host.call('session-page', { groupActivity: scope })
  assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
  assert.deepEqual(interrupted, ['selected-child'])
  assert.equal(selected.status, 'canceled')
  assert.equal(rt.actionableGroupSecretSession('b', selected), undefined)
  assert.equal(rt.actionableGroupSecretSession('b', unowned), 'gb')
})

test('pinned Stop leaves requests from a turn that starts during job cleanup alone', async (t) => {
  const killing = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const host = await start(t, undefined, {
    jobs: {
      list: id => id === 'gb' ? [{ id: 'job-1', status: 'running' }] : [],
      kill: async () => { killing.resolve(); await release.promise; return 'requested' },
    },
  })
  t.after(() => rt.cancelApprovals('gb'))
  const scope = { roomId: 'r1', botId: 'b' }
  const approval = () => host.ctx.listeners.get('approval/request')[0](
    { agent: host.agentOf('gb'), toolName: 'bash', reason: 'Test approval' }, () => 'rejected')
  host.emit('gb', 'turn/start', { turn: 1 })
  await host.tool('request_secret', { name: 'FIRST_KEY', purpose: 'Selected work' }, 'gb')
  const [firstSecret] = rt.state.secretRequests.b
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'call-1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-1', toolCall: { callId: 'call-1' } })
  const firstApproval = approval()
  await settle(() => rt.waitsForApproval('gb'))
  host.ctx.sessionController.events = async () => ({ records: [{ event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }] })
  const { value } = await host.call('session-page', { groupActivity: scope })
  const stopped = host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  await killing.promise
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  host.emit('gb', 'turn/start', { turn: 2 })
  await host.tool('request_secret', { name: 'SECOND_KEY', purpose: 'Successor work' }, 'gb')
  const secondSecret = rt.state.secretRequests.b.at(-1)
  const secondApproval = approval()
  await settle(() => rt.groupTurnApprovalIds('gb', 2).length === 1)
  release.resolve()
  assert.equal((await stopped).value, true)
  assert.equal(await firstApproval, 'cancelled')
  assert.deepEqual([firstSecret.status, secondSecret.status], ['canceled', 'pending'])
  assert.equal(rt.groupTurnApprovalIds('gb', 2).length, 1)
  rt.cancelApprovals('gb')
  assert.equal(await secondApproval, 'cancelled')
})

test('PR #3128 R57 P1-5: session-group-activity-stop keeps failed background inbox flush retryable on the original handle without touching another turn', async (t) => {
  let running = [{ id: 'job-1', owner: 'gb', status: 'running' }]
  const killed = []
  let failFlush = true
  let flushCalls = 0
  let gbAgent
  const host = await start(t, undefined, {
    jobs: {
      list: owner => running.filter(j => !owner || j.owner === owner),
      kill: async (id) => { killed.push(id); running = running.filter(j => j.id !== id); return 'killed' },
    },
    agents: {
      list: () => (gbAgent ? [gbAgent] : []),
      get: id => (id === 'gb' ? gbAgent : undefined),
    },
  })
  gbAgent = host.agentOf('gb')
  const removedIds = []
  gbAgent.inbox = {
    nextStep: [{ id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'job-1 done' }] }],
    nextTurn: [],
    remove: (id) => {
      const idx = gbAgent.inbox.nextStep.findIndex(m => m.id === id)
      if (idx >= 0) { gbAgent.inbox.nextStep.splice(idx, 1); removedIds.push(id); return true }
      return false
    },
  }
  gbAgent.session = { id: 'gb' }
  host.ctx.sessions.flush = async (session) => {
    if (session?.id !== 'gb') return true
    flushCalls += 1
    return !failFlush
  }
  const scope = { roomId: 'r1', botId: 'b', sessionId: 'gb', since: 100 }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'call-1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-1', toolCall: { callId: 'call-1' } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({
    records: [
      { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
      { event: { type: 'turn/end', seq: 2, time: 120, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })
  assert.equal(value.canStop, true)

  // First stop kills job-1 and removes notice in memory, then flush fails -> bot/refused.
  const first = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(first.ok, false)
  assert.equal(first.error.code, 'bot/refused')
  assert.deepEqual(killed, ['job-1'])
  assert.deepEqual(removedIds, ['notice-1'])
  assert.equal(flushCalls, 1)

  // Start a newer turn 2 with its own job-2 to prove retry of turn 1 never touches turn 2!
  running.push({ id: 'job-2', owner: 'gb', status: 'running' })
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'tool/call', { turn: 2, name: 'bash', callId: 'call-2' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-2', toolCall: { callId: 'call-2' } })

  // Storage recovers -> retry original handle MUST flush cleanly without killing turn 2's job-2 or cancelling turn 2!
  failFlush = false
  const retry = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(retry.ok, true)
  assert.equal(retry.value, true)
  assert.equal(flushCalls, 2)
  assert.deepEqual(killed, ['job-1'], 'retry must not kill job-2 from turn 2')
  assert.deepEqual(gbAgent.cancelled, [], 'retry must not cancel turn 2')

  // Third call after flush completed MUST now return bot/stale!
  const after = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(after.ok, false)
  assert.equal(after.error.code, 'bot/stale')
})

test('PR #3128 R58 P1-4: session-group-activity-stop retries exact failed Session object and clears stale job notice on swapped replacement Agent without touching newer turns', async (t) => {
  let running = [{ id: 'job-1', owner: 'gb', status: 'running' }]
  const killed = []
  let activeGbAgent
  let agent1
  let agent2
  const flushedSessions = []
  let failS1 = true
  let swapOnFirstFlush = true
  let persistedNotices = ['notice-1']
  const host = await start(t, undefined, {
    jobs: {
      list: owner => running.filter(j => !owner || j.owner === owner),
      kill: async (id) => { killed.push(id); running = running.filter(j => j.id !== id); return 'killed' },
    },
    agents: {
      list: () => (activeGbAgent ? [activeGbAgent] : []),
      get: id => (id === 'gb' ? activeGbAgent : undefined),
    },
  })
  agent1 = host.agentOf('gb')
  activeGbAgent = agent1
  agent1.inbox = {
    nextStep: [{ id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'job-1 done' }] }],
    nextTurn: [],
    remove: (id) => {
      const idx = agent1.inbox.nextStep.findIndex(m => m.id === id)
      if (idx >= 0) { agent1.inbox.nextStep.splice(idx, 1); return true }
      return false
    },
  }
  agent1.session = { id: 'gb', instance: 1 }

  const agent2Cancelled = []
  agent2 = {
    id: 'gb',
    session: { id: 'gb', instance: 2 },
    cancel: (r) => { agent2Cancelled.push(r) },
    inbox: {
      nextStep: [
        { id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'stale persisted job-1' }] },
        { id: 'notice-2', source: { kind: 'tool-jobs', jobId: 'job-2' }, content: [{ type: 'text', text: 'live turn-2 job-2' }] },
      ],
      nextTurn: [],
      remove: (id) => {
        const idx = agent2.inbox.nextStep.findIndex(m => m.id === id)
        if (idx >= 0) { agent2.inbox.nextStep.splice(idx, 1); return true }
        return false
      },
    },
  }

  host.ctx.sessions.flush = async (session) => {
    if (session?.id !== 'gb') return true
    flushedSessions.push(session.instance)
    if (swapOnFirstFlush && session === agent1.session) {
      swapOnFirstFlush = false
      // Registry swaps to a brand-new Agent/Session object S2 while S1's flush is in flight!
      activeGbAgent = agent2
      return false
    }
    if (session === agent1.session && failS1) return false
    if (session === agent1.session) persistedNotices = agent1.inbox.nextStep.map(m => m.id)
    if (session === agent2.session) persistedNotices = agent2.inbox.nextStep.map(m => m.id)
    return true
  }

  const scope = { roomId: 'r1', botId: 'b', sessionId: 'gb', since: 100 }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'call-1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-1', toolCall: { callId: 'call-1' } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({
    records: [
      { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
      { event: { type: 'turn/end', seq: 2, time: 120, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })

  // 1. First stop kills job-1, mutates agent1, registry swaps to agent2 mid-flush, S1 flush returns false -> bot/refused.
  const first = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(first.ok, false)
  assert.equal(first.error.code, 'bot/refused')
  assert.deepEqual(flushedSessions, [1])
  assert.deepEqual(persistedNotices, ['notice-1'])

  // Start newer turn 2 with job-2 to prove turn-1 retry never touches turn 2 or job-2!
  running.push({ id: 'job-2', owner: 'gb', status: 'running' })
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'tool/call', { turn: 2, name: 'bash', callId: 'call-2' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-2', toolCall: { callId: 'call-2' } })

  // 2. While S1 still fails flush, retry MUST still fail (never false-succeed on S2!).
  const stillFailing = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(stillFailing.ok, false)
  assert.equal(stillFailing.error.code, 'bot/refused')
  assert.ok(flushedSessions.includes(1) && flushedSessions.filter(i => i === 1).length >= 2, 'retry must re-attempt exact failed Session S1')
  assert.deepEqual(agent2.inbox.nextStep.map(m => m.id), ['notice-2'], 'stale job-1 notice removed from swapped agent2 without touching job-2')

  // 3. Once S1 flush recovers, retry succeeds, persists clean inbox, leaves turn 2 + job-2 intact, and next call is bot/stale!
  failS1 = false
  const recovered = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value, true)
  assert.deepEqual(killed, ['job-1'])
  assert.deepEqual(agent2Cancelled, [])
  assert.deepEqual(agent2.inbox.nextStep.map(m => m.id), ['notice-2'])
  assert.equal(persistedNotices.includes('notice-1'), false, 'persisted snapshot no longer contains stale job-1 notice')

  const after = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(after.ok, false)
  assert.equal(after.error.code, 'bot/stale')
})

test('PR #3128 R59 P1-4: real SessionStore detaching old Session mid-flush retires old handle once replacement Session cleans and flushes without touching turn 2', async (t) => {
  const { default: SessionStore } = await import('@deepseek-ai/dsh-session')
  const { Context } = await import('@deepseek-ai/cordis')
  const dshCtx = new Context()
  await dshCtx.plugin(SessionStore)
  const store = dshCtx.sessions

  let running = [{ id: 'job-1', owner: 'gb', status: 'running' }]
  const killed = []
  let activeGbAgent
  let s1
  let s2
  let detach1
  let detach2
  let failS2Flush = true
  let swapOnFirstFlush = true
  const persistedBySession = new Map()
  const host = await start(t, undefined, {
    jobs: {
      list: owner => running.filter(j => !owner || j.owner === owner),
      kill: async (id) => { killed.push(id); running = running.filter(j => j.id !== id); return 'killed' },
    },
    agents: {
      list: () => (activeGbAgent ? [activeGbAgent] : []),
      get: id => (id === 'gb' ? activeGbAgent : undefined),
    },
  })

  s1 = store.prepare('gb', { cwd: '/tmp' })
  detach1 = store.enter(s1)
  store.announce(s1)

  const agent1 = host.agentOf('gb')
  agent1.session = s1
  agent1.inbox = {
    nextStep: [{ id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'job-1 done' }] }],
    nextTurn: [],
    remove: (id) => {
      const idx = agent1.inbox.nextStep.findIndex(m => m.id === id)
      if (idx >= 0) { agent1.inbox.nextStep.splice(idx, 1); return true }
      return false
    },
  }
  activeGbAgent = agent1

  const agent2Cancelled = []
  const agent2 = {
    id: 'gb',
    session: null,
    cancel: (r) => { agent2Cancelled.push(r) },
    inbox: {
      nextStep: [
        { id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'stale job-1' }] },
        { id: 'notice-2', source: { kind: 'tool-jobs', jobId: 'job-2' }, content: [{ type: 'text', text: 'live turn-2 job-2' }] },
      ],
      nextTurn: [],
      remove: (id) => {
        const idx = agent2.inbox.nextStep.findIndex(m => m.id === id)
        if (idx >= 0) { agent2.inbox.nextStep.splice(idx, 1); return true }
        return false
      },
    },
  }

  dshCtx.on('session/flush', async (session) => {
    if (session === s1 && swapOnFirstFlush) {
      swapOnFirstFlush = false
      // Real SessionStore detaches S1 during S1's first flush and rejects!
      detach1()
      throw new Error('disk EIO on S1 flush')
    }
    if (session === s2) {
      if (failS2Flush) throw new Error('disk EIO on S2 flush')
      persistedBySession.set(s2, agent2.inbox.nextStep.map(m => m.id))
    }
  })
  host.ctx.sessions = store

  const scope = { roomId: 'r1', botId: 'b', sessionId: 'gb', since: 100 }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'call-1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-1', toolCall: { callId: 'call-1' } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({
    records: [
      { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
      { event: { type: 'turn/end', seq: 2, time: 120, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })

  // 1. First stop kills job-1, removes notice-1 from agent1, S1 detaches & flush rejects -> bot/refused!
  const first = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(first.ok, false)
  assert.equal(first.error.code, 'bot/refused')

  // 2. While NO replacement live session exists in real SessionStore, retry MUST stay bot/refused (never falsely confirm!).
  activeGbAgent = undefined
  const noReplacement = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(noReplacement.ok, false)
  assert.equal(noReplacement.error.code, 'bot/refused')

  // 3. Enter replacement S2 into real SessionStore with agent2 + start newer turn 2 with job-2.
  s2 = store.prepare('gb', { cwd: '/tmp' })
  detach2 = store.enter(s2)
  store.announce(s2)
  agent2.session = s2
  activeGbAgent = agent2
  running.push({ id: 'job-2', owner: 'gb', status: 'running' })
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'tool/call', { turn: 2, name: 'bash', callId: 'call-2' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-2', toolCall: { callId: 'call-2' } })

  // 4. While S2's flush listener still rejects -> retry cleans notice-1 from agent2, keeps notice-2, and MUST still fail bot/refused!
  const s2Fail = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(s2Fail.ok, false)
  assert.equal(s2Fail.error.code, 'bot/refused')
  assert.deepEqual(agent2.inbox.nextStep.map(m => m.id), ['notice-2'])

  // 5. Once S2's flush listener succeeds -> retry durably flushes S2, retires detached S1, returns true, leaves turn 2 untouched, and next call is bot/stale!
  failS2Flush = false
  const recovered = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value, true)
  assert.deepEqual(persistedBySession.get(s2), ['notice-2'])
  assert.deepEqual(killed, ['job-1'])
  assert.deepEqual(agent2Cancelled, [])

  const after = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(after.ok, false)
  assert.equal(after.error.code, 'bot/stale')

  detach2()
  await dshCtx.scope?.dispose?.()
})

test('PR #3128 R60 P1-4: replacement Session S2 swapping to S3 mid-flush keeps original handle pending until S3 cleans and flushes without touching turn 2', async (t) => {
  const { default: SessionStore } = await import('@deepseek-ai/dsh-session')
  const { Context } = await import('@deepseek-ai/cordis')
  const dshCtx = new Context()
  await dshCtx.plugin(SessionStore)
  const store = dshCtx.sessions

  let running = [{ id: 'job-1', owner: 'gb', status: 'running' }]
  const killed = []
  let activeGbAgent
  const persistedBySession = new Map()
  const host = await start(t, undefined, {
    jobs: {
      list: owner => running.filter(j => !owner || j.owner === owner),
      kill: async (id) => { killed.push(id); running = running.filter(j => j.id !== id); return 'killed' },
    },
    agents: {
      list: () => (activeGbAgent ? [activeGbAgent] : []),
      get: id => (id === 'gb' ? activeGbAgent : undefined),
    },
  })

  const s1 = store.prepare('gb', { cwd: '/tmp' })
  const detach1 = store.enter(s1)
  store.announce(s1)
  const agent1 = host.agentOf('gb')
  agent1.session = s1
  agent1.inbox = {
    nextStep: [{ id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'job-1' }] }],
    nextTurn: [],
    remove: (id) => {
      const idx = agent1.inbox.nextStep.findIndex(m => m.id === id)
      if (idx >= 0) { agent1.inbox.nextStep.splice(idx, 1); return true }
      return false
    },
  }
  activeGbAgent = agent1

  const makeReplacementAgent = (session) => {
    const cancelled = []
    const ag = {
      id: 'gb',
      session,
      cancelled,
      cancel: r => { cancelled.push(r) },
      inbox: {
        nextStep: [
          { id: 'notice-1', source: { kind: 'tool-jobs', jobId: 'job-1' }, content: [{ type: 'text', text: 'stale job-1' }] },
          { id: 'notice-2', source: { kind: 'tool-jobs', jobId: 'job-2' }, content: [{ type: 'text', text: 'live turn-2 job-2' }] },
        ],
        nextTurn: [],
        remove: (id) => {
          const idx = ag.inbox.nextStep.findIndex(m => m.id === id)
          if (idx >= 0) { ag.inbox.nextStep.splice(idx, 1); return true }
          return false
        },
      },
    }
    return ag
  }

  let s2
  let detach2
  let s3
  let detach3
  let agent3
  let releaseS2Flush
  let s2FlushEntered
  const s2FlushStarted = new Promise((resolve) => { s2FlushEntered = resolve })

  dshCtx.on('session/flush', async (session) => {
    if (session === s1) {
      detach1()
      throw new Error('S1 flush EIO')
    }
    if (session === s2) {
      s2FlushEntered()
      await new Promise((resolve) => { releaseS2Flush = resolve })
      return
    }
    if (session === s3) {
      persistedBySession.set(s3, agent3.inbox.nextStep.map(m => m.id))
    }
  })
  host.ctx.sessions = store

  const scope = { roomId: 'r1', botId: 'b', sessionId: 'gb', since: 100 }
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { turn: 1, name: 'bash', callId: 'call-1' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-1', toolCall: { callId: 'call-1' } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  host.ctx.sessionController.events = async () => ({
    records: [
      { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
      { event: { type: 'turn/end', seq: 2, time: 120, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  })
  const { value } = await host.call('session-page', { groupActivity: scope })

  // 1. S1 fails & detaches -> bot/refused.
  const first = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(first.ok, false)
  assert.equal(first.error.code, 'bot/refused')

  // 2. Enter S2 + start turn 2 with job-2; call retry so S2 starts flushing and blocks inside listener.
  s2 = store.prepare('gb', { cwd: '/tmp' })
  detach2 = store.enter(s2)
  store.announce(s2)
  activeGbAgent = makeReplacementAgent(s2)
  running.push({ id: 'job-2', owner: 'gb', status: 'running' })
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'tool/call', { turn: 2, name: 'bash', callId: 'call-2' })
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'job-2', toolCall: { callId: 'call-2' } })

  const secondPromise = host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  await s2FlushStarted

  // While S2 flush is blocked: detach S2 and mount S3 (carrying stale job-1 + live job-2), then let S2 flush resolve!
  detach2()
  s3 = store.prepare('gb', { cwd: '/tmp' })
  detach3 = store.enter(s3)
  store.announce(s3)
  agent3 = makeReplacementAgent(s3)
  activeGbAgent = agent3
  releaseS2Flush()

  const second = await secondPromise
  assert.equal(second.ok, false, 'mid-flush S2->S3 swap must NOT retire handle or report ok:true')
  assert.equal(second.error.code, 'bot/refused')
  assert.deepEqual(agent3.inbox.nextStep.map(m => m.id), ['notice-1', 'notice-2'])

  // 3. Retry original handle now cleans S3's stale job-1 notice, flushes S3 durably, leaves turn 2 + job-2 intact!
  const third = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(third.ok, true)
  assert.equal(third.value, true)
  assert.deepEqual(agent3.inbox.nextStep.map(m => m.id), ['notice-2'])
  assert.deepEqual(persistedBySession.get(s3), ['notice-2'])
  assert.deepEqual(killed, ['job-1'])
  assert.deepEqual(agent3.cancelled, [])

  // 4. Fourth call now returns bot/stale!
  const fourth = await host.call('session-group-activity-stop', { ...scope, handle: value.handle })
  assert.equal(fourth.ok, false)
  assert.equal(fourth.error.code, 'bot/stale')

  detach3()
  await dshCtx.scope?.dispose?.()
})

// #592: stopping only the round left a member the round moved on from working. The round
// runs in DS Bot, not in the group's Session, so the Session has nothing to cancel.
test('one press stops the group\'s round and every member at work there, and nothing elsewhere', async (t) => {
  const host = await start(t)
  assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).value, false)
  // Writer still works on what an earlier round asked; Chief speaks in the round that runs.
  host.emit('gb', 'turn/start', { turn: 1 })
  const first = host.round('c1', host.say('@Chief 看看进度'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  // Tester works in its own chat.
  host.emit('c', 'turn/start', { turn: 1 })
  const stopped = await host.call('stop-room-work', { roomId: 'r1' })
  assert.deepEqual([stopped.ok, stopped.value], [true, true])
  for (const id of ['ga', 'gb']) assert.deepEqual(host.agentOf(id).cancelled[0], { kind: 'user' }, id)
  for (const id of ['r1', 'c', 'gc']) assert.deepEqual(host.agentOf(id).cancelled, [], id)
  host.emit('ga', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await waitRound(first)
  assert.deepEqual(host.agentOf('r1').calls, [])
  assert.deepEqual(logLines(host).map(line => [line.who, line.kind]), [['User', undefined], ['Chief', 'stopped'], ['Writer', 'stopped']])
  assert.deepEqual(kinds(first()).filter(([kind]) => kind === 'stopped'), [['stopped', 'Chief'], ['stopped', 'Writer']])
})

test('a member that cannot be stopped leaves the others stopped and reports the failure', async (t) => {
  const host = await start(t)
  host.emit('ga', 'turn/start', { turn: 1 })
  host.emit('gb', 'turn/start', { turn: 1 })
  host.agentOf('ga').cancel = () => { throw new Error('cancel failed') }
  const stopped = await host.call('stop-room-work', { roomId: 'r1' })
  assert.equal(stopped.ok, false)
  assert.match(stopped.error.message, /cancel failed/)
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }])
  assert.deepEqual(logLines(host).map(line => [line.who, line.kind]), [['Writer', 'stopped']])
})

test('a subagent whose interrupt throws is still cancelled, and so is the member', async (t) => {
  const cancelled = []
  const host = await start(t, undefined, {
    subagents: { interrupt: () => { throw new Error('belongs to another parent') } },
    agents: { list: () => [], get: id => (id === 'sub-1' ? { cancel: reason => cancelled.push(reason) } : undefined) },
  })
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'Long run', mode: 'continuable' })
  const stopped = await host.call('stop-room-work', { roomId: 'r1' })
  assert.deepEqual([stopped.ok, stopped.value], [true, true])
  assert.deepEqual(cancelled, [{ kind: 'user' }])
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }])
})

test('stopping a member stops its subagents and leaves Sessions forked from it alone', async (t) => {
  const interrupted = []
  const cancelled = []
  const live = (id, header) => ({ id, session: { header: { parentSession: 'gb', ...header } }, cancel: () => cancelled.push(id) })
  const children = [live('sub-1', { origin: 'subagent' }), live('fork-1', {})]
  const host = await start(t, undefined, {
    subagents: { interrupt: (childId) => { interrupted.push(childId) } },
    agents: { list: () => children, get: id => children.find(child => child.id === id) },
  })
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).value, true)
  assert.deepEqual(interrupted, ['sub-1'])
  assert.deepEqual(cancelled, ['sub-1'])
})

// An unhandled rejection here would end the Host.
test('a stopped round warns when a member turn cannot be stopped', async (t) => {
  const host = await start(t)
  const warned = []
  host.ctx.logger.warn = (...args) => { warned.push(args.join(' ')) }
  const stop = new AbortController()
  host.emit('r1', 'user/message', host.say('@Writer 写一下'))
  const relay = host.tool('group_relay', {}, 'r1', { callId: 'c1', signal: stop.signal })
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.agentOf('gb').cancel = () => { throw new Error('cancel failed') }
  rt.stopRoomRound('r1')
  await relay
  await settle(() => warned.some(line => /cancel failed/.test(line)))
})

test('members still at work show in the team view and in the prompts of the others', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  const result = host.round('c1', host.say('@Tester 你怎么看'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  // Writer has not read the one line in the group (the user's message that opened this
  // round), so the prompt names the wait and the unread count together.
  assert.match(text(host.agentOf('gc').calls[0]), /Still at work on what they were asked; each posts here when done: Writer \(1 min, with 1 group message\(s\) it has not read yet\)\./)
  host.begin('gc')
  const { value } = await host.call('state', {})
  assert.deepEqual(value.work.rooms.r1.map(entry => [entry.botId, entry.tool, entry.speaking]), [['b', 'pwsh', undefined], ['c', undefined, true]])
  host.finish('gc', '没问题。')
  await waitRound(result)
})

// #510: the member's read position moved before the delivery, so a delivery that
// failed left the member past the round it missed, and that round never reached it.
test('a member whose delivery failed sees the round it missed in its next prompt', async (t) => {
  const host = await start(t)
  // The delivery to Writer fails once; the Session is there, the message did not land.
  let failed = false
  host.ctx.sessions.flush = async (session) => {
    if (session?.id === 'gb' && !failed) {
      failed = true
      throw new Error('the session log could not be written')
    }
  }
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  host.finish('ga', '已交 Writer 处理。')
  await waitRound(first)
  assert.ok(kinds(first()).some(([kind, name]) => kind === 'message' && name === 'Chief'))
  assert.ok(kinds(first()).some(([kind, name]) => kind === 'failed' && name === 'Writer'))
  // The failed delivery leaves the member where it was: it has read nothing yet.
  assert.equal(JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.seen.b, undefined)

  // Its next prompt carries the round it missed.
  const second = host.round('c2', host.say('@Writer 继续'))
  await settle(() => host.agentOf('gb').calls.length === 2)
  const prompt = text(host.agentOf('gb').calls[1])
  assert.match(prompt, /User: @Chief 安排一下文档/)
  assert.match(prompt, /Chief: @Writer 把文档整理好/)
  assert.match(prompt, /User: @Writer 继续/)

  // The delivery that lands moves the position on, so those lines are not shown again.
  host.begin('gb')
  host.finish('gb', '整理好了。')
  await waitRound(second)
  host.round('c3', host.say('@Writer 还有别的吗'))
  await settle(() => host.agentOf('gb').calls.length === 3)
  const later = text(host.agentOf('gb').calls[2])
  assert.doesNotMatch(later, /@Chief 安排一下文档/)
  assert.doesNotMatch(later, /@Writer 继续/)
})

// A step that says something and calls a tool, as a model writes it while it works.
const step = (host, sessionId, said, callId, name = 'pwsh', args = '{}') => {
  host.emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: said }, { type: 'tool-call', id: callId, name }] } })
  host.emit(sessionId, 'tool/call', { callId, name, arguments: args })
}
const progress = async host => (await host.call('room-progress', { roomId: 'r1' })).value[0]

test('room-progress answers for any part of the group\'s own Session', async (t) => {
  // The group's own Session moved on once: 'r1' is the group's id and an earlier
  // part, 's1' its current one; rounds are still keyed by the group's id.
  const host = await start(t, { sessionId: 's1', parts: [{ sessionId: 'r1', endedAt: 1 }] })
  host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.equal((await host.call('room-progress', { roomId: 's1' })).value[0]?.callId, 'c1')
  assert.equal((await host.call('room-progress', { roomId: 'r1' })).value[0]?.callId, 'c1')
})

test('what a member writes while it works shows in the round at once; body @Name never wakes, only delegate_work does', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下', 'k1', 'list_bots')
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('docs/'))
  // Strict 3-way zero-echo: body @Tester in a step line never wakes Tester.
  assert.equal(host.agentOf('gc').calls.length, 0)
  // Explicit delegate_work calls Tester at once, while Writer still works.
  await host.tool('delegate_work', { to: 'Tester', goal: '你等下帮我验一下' }, 'gb')
  await settle(() => host.agentOf('gc').calls.length === 1)
  const live = await progress(host)
  assert.deepEqual(live.replies.map(reply => [reply.name, reply.text]), [
    ['Writer', '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下'],
    ['Writer', '@Tester 你等下帮我验一下'],
  ])
  assert.deepEqual(live.speaking, ['b', 'c'])
  assert.match(text(host.begin('gc')), /Writer: 收到，我先看看 docs\/ 的结构。/)
  assert.equal(rt.groupActivityContext(rt.roomOf('r1'), 'gc', 1).trigger, '@Tester 你等下帮我验一下')
  host.finish('gc', '验过了。')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '整理好了。')
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await waitRound(result)
  assert.deepEqual(result().replies.map(reply => [reply.name, reply.text]), [
    ['Writer', '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下'],
    ['Writer', '@Tester 你等下帮我验一下'],
    ['Tester', '验过了。'],
    ['Writer', '整理好了。'],
  ])
  assert.equal(host.agentOf('gc').calls.length, 1)
  const log = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
  assert.deepEqual(log.map(line => line.who), ['User', 'Writer', 'Writer', 'Tester', 'Writer'])
})

// A status line that repeats the previous line of the same turn is stored once.
// A different ellipsis stays, and the closing reply joins a later line. The next
// turn, and another Bot, may say the same line again.
test('one turn stores a repeated status line once, and a later turn may say it again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const ellipsis = '\u2026'
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '...', 'k1', 'list_bots')
  step(host, 'gb', '...', 'k2', 'list_bots')
  step(host, 'gb', ellipsis, 'k3', 'list_bots')
  t.mock.timers.tick(ROOM_STEP_GAP_MS)
  await waitSavedLog(host, line => line.text === ellipsis)
  step(host, 'gb', 'buy rice', 'k4', 'list_bots')
  for (const callId of ['k1', 'k2', 'k3', 'k4']) host.emit('gb', 'tool/result', { callId })
  host.finish('gb', '...')
  await waitRound(result)
  assert.deepEqual(logLines(host).filter(line => line.botId === 'b').map(line => line.text), ['...', ellipsis, 'buy rice', '...'])

  const second = host.round('c2', host.say('@Writer 再看一眼'))
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  step(host, 'gb', '...', 'k5', 'list_bots')
  host.emit('gb', 'tool/result', { callId: 'k5' })
  host.finish('gb', '好了。')
  await waitRound(second)
  assert.equal(logLines(host).filter(line => line.botId === 'b' && line.text === '...').length, 3)

  const third = host.round('c3', host.say('@Tester 看一下'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  step(host, 'gc', '...', 'k6', 'list_bots')
  host.emit('gc', 'tool/result', { callId: 'k6' })
  host.finish('gc', '看过了。')
  await waitRound(third)
  assert.equal(logLines(host).filter(line => line.botId === 'c' && line.text === '...').length, 1)
})

test('a repeated @ line in step text is deduplicated and wakes nobody (zero-echo)', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '@Tester ...', 'k1', 'list_bots')
  step(host, 'gb', '@Tester ...', 'k2', 'list_bots')
  await settle(() => rt.roomOf('r1').log.some(line => line.text === '@Tester ...'))
  const stored = () => rt.roomOf('r1').log.filter(line => line.text === '@Tester ...')
  assert.equal(stored().length, 1)
  assert.equal(host.agentOf('gc').calls.length, 0)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'tool/result', { callId: 'k2' })
  host.finish('gb', '好了。')
  await waitRound(result)
  assert.equal(host.agentOf('gc').calls.length, 0)
  assert.equal(logLines(host).filter(line => line.text === '@Tester ...').length, 1)
})

test('a follow_up_to delegate_work wakes the member again after its earlier result returned', async (t) => {
  const host = await start(t, { members: ['b', 'c'], admin: 'b' })
  const result = host.round('c1', host.say('@Writer write a short doc, then ask Tester to review it'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'prepare for the doc review' }, 'gb')
  host.finish('gb', '[PASS]')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', 'Ready to review.')
  await settle(() => host.agentOf('gb').calls.length === 2)
  const wake = host.begin('gb')
  assert.ok(wake.source.resultRef)
  await host.tool('delegate_work', { to: 'Tester', goal: 'the doc is ready for review', follow_up_to: wake.source.resultRef }, 'gb')
  host.finish('gb', '[PASS]')
  await settle(() => host.agentOf('gc').calls.length === 2)
  assert.match(text(host.begin('gc')), /Writer: @Tester the doc is ready for review/)
  host.finish('gc', 'I reviewed the doc.')
  await settle(() => host.agentOf('gb').calls.length === 3)
  host.begin('gb')
  host.finish('gb', 'All reviewed.')
  await waitRound(result)
})

test('a directed wait-cycle ring rejects the delegate_work call that closes it', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Chief start the review'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'please check the document' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'please check the first section' }, 'gb')
  host.finish('gb', '[PASS]')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  await assert.rejects(
    host.tool('delegate_work', { to: 'Chief', goal: 'the first section needs another example' }, 'gc'),
    /already waiting for your result/,
  )
  assert.equal(host.agentOf('ga').calls.length, 1)
  host.finish('gc', 'Section 1 needs another example.')
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', 'Updated section 1.')
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(result)
})

test('two post_to_group calls both store the same line', async (t) => {
  const { host, first } = await busyRound(t)
  await host.tool('post_to_group', { group: 'Ops', message: '...' }, 'b')
  await host.tool('post_to_group', { group: 'Ops', message: '...' }, 'b')
  assert.equal(logLines(host).filter(line => line.text === '...').length, 2)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '整理好了。')
  await waitRound(first)
  assert.equal(logLines(host).filter(line => line.text === '...').length, 2)
})

const writerText = host => logLines(host).filter(line => line.botId === 'b').map(line => line.text)

// The line just shown survives a turn that never reaches its closing reply. The next
// turn has only that same final, and it is a new turn, so the line is stored again.
const endWithoutReply = async (t, reason) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 看一下'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', 'Tests passed', 'k1')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'turn/end', { turn: 1, reason })
  await waitRound(first)
  const second = host.round('c2', host.say('@Writer 再看'))
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', 'Tests passed')
  await waitRound(second)
  assert.deepEqual(writerText(host), ['Tests passed', 'Tests passed'])
}

test('a final-only repeat is stored after the previous turn failed', async (t) => {
  await endWithoutReply(t, { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } })
})

test('a final-only repeat is stored after the previous turn was aborted', async (t) => {
  await endWithoutReply(t, { kind: 'aborted' })
})

test('a final that repeats an older flushed line is kept while a newer line is still held', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 看一下'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', 'Tests passed', 'k1')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  step(host, 'gb', 'Rechecking after another change', 'k2')
  host.emit('gb', 'tool/result', { callId: 'k2' })
  host.finish('gb', 'Tests passed')
  await waitRound(result)
  assert.deepEqual(writerText(host), ['Tests passed', 'Rechecking after another change', 'Tests passed'])
})

test('a final that repeats the line still held is stored once', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 看一下'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', 'Tests passed', 'k1')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  step(host, 'gb', 'Rechecking after another change', 'k2')
  host.emit('gb', 'tool/result', { callId: 'k2' })
  host.finish('gb', 'Rechecking after another change')
  await waitRound(result)
  assert.deepEqual(writerText(host), ['Tests passed', 'Rechecking after another change'])
})

test('a member whose every message went out while it worked counts as posted, not passed', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 看一下'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '我看一下。', 'k1', 'list_bots')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitRound(result)
  assert.deepEqual([result().passed, result().replies.map(reply => reply.text)], [[], ['我看一下。']])
})

const codexProvider = 'local-codex-cli'

function codexGroupAdapter(t, args = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'ds-bot-codex-group-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const adapter = new LocalAgentAdapter({
    rt,
    cwdFor: async () => cwd,
    presetFor: () => 'workspace-write',
    record: () => undefined,
    saveRecord: () => {},
    toolsFor: () => [],
    spawnEngine: (_kind, route, spec) => new CodexEngine(route, {
      ...spec, command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url)), ...args],
    }, { findExecutable: path => path }),
  })
  t.after(() => adapter.dispose())
  return adapter
}

function recordedMethods(contents) {
  // The fixture ends every record with a newline. A poll can see the next append in progress.
  return contents.split('\n').slice(0, -1).map(line => JSON.parse(line).method)
}

test('Codex RPC polling reads only complete records', () => {
  const first = '{"method":"thread/start"}\n'
  const partial = '{"method":"turn/'
  assert.deepEqual(recordedMethods(''), [])
  assert.deepEqual(recordedMethods(partial), [])
  assert.deepEqual(recordedMethods(first + partial), ['thread/start'])
  assert.deepEqual(recordedMethods(first + partial + 'start"}\n'), ['thread/start', 'turn/start'])
  assert.throws(() => recordedMethods(first + partial + '\n'), SyntaxError)
})

test('a cold Codex group delegation still returns its result after 64 seconds of thread startup', { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const gate = join(host.home, 'release-thread-start')
  const record = join(host.home, 'codex-rpc.jsonl')
  const methods = () => existsSync(record)
    ? recordedMethods(readFileSync(record, 'utf8'))
    : []
  const adapter = codexGroupAdapter(t, ['--thread-start-gate', gate, '--record', record, '--text-only'])
  const first = host.round('codex-cold-delegation', host.say('@Chief ask Writer for a report'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Write the report' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)

  const [child] = activeCallWorks('r1').filter(work => work.botId === 'b')
  const [call] = rt.coordDb.listCalls({ childWorkId: child.workId })
  const snapshot = () => ({
    parent: rt.coordDb.getWork(call.parentWorkId)?.status,
    child: rt.coordDb.getWork(child.workId)?.status,
    call: rt.coordDb.getCall(call.callId)?.status,
  })
  const message = host.begin('gb')
  let report
  let failure
  const completed = (async () => {
    try {
      for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') report = chunk.block.text
      }
      host.finish('gb', report)
    } catch (error) {
      failure = { code: error.code, message: error.message }
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'error', error: failure } })
    }
  })()
  await settle(() => methods().includes('thread/start'))
  t.mock.timers.tick(60_000)
  await loopTurn()
  const atDeadline = snapshot()
  t.mock.timers.tick(4_000)
  writeFileSync(gate, '')
  await settle(() => failure !== undefined || methods().includes('thread/start:replied'))
  await completed
  await settle(() => host.agentOf('ga').calls.length === 2 || first() !== undefined)

  const observed = { atDeadline, settled: snapshot(), methods: methods(), failure, writerTurns: host.agentOf('gb').calls.length }
  assert.deepEqual(observed.settled, { parent: 'done', child: 'done', call: 'done' }, JSON.stringify(observed))
  assert.equal(atDeadline.call, 'open')
  assert.deepEqual(observed.methods, ['thread/start', 'thread/start:replied', 'turn/start'])
  assert.equal(observed.writerTurns, 1)
  assert.ok(report && report.startsWith('ok:'))
  assert.ok(text(host.agentOf('ga').calls[1]).includes(report))
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(first)
  assert.ok(writerText(host).includes(report))
})

test('Codex group turns show progress during a single CLI step and do not repeat it at completion', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const result = host.round('codex-progress', host.say('@Writer group-progress'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  let firstProgress
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
    if (chunk.type === 'reasoning-delta' && chunk.text.includes('echo step-1')) {
      firstProgress = (await progress(host)).replies.map(reply => reply.text)
    }
  }
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitRound(result)
  assert.deepEqual(firstProgress ?? [], ['Starting step 1.'])
  assert.deepEqual(writerText(host), ['Starting step 1.', 'Starting step 2.\n\nStarting step 3.', 'All steps completed.'])
})

test('a Codex group turn retries a promise that was already shown before reasoning', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const result = host.round('codex-promise', host.say('@Writer group-promise'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
  }
  assert.deepEqual((await progress(host)).replies.map(reply => reply.text), ["I'll check the logs."])
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
  assert.equal(host.agentOf('gb').calls.length, 2, 'the turn should retry rather than settle')
  const retry = host.begin('gb')
  assert.equal(retry.source.exchangeId, message.source.exchangeId)
  assert.equal(retry.source.retried, true)
  assert.match(text(retry), /stopped before calling any tool/)
  host.finish('gb', 'The logs show a port conflict.')
  await waitRound(result)
  assert.deepEqual(writerText(host), ["I'll check the logs.", 'The logs show a port conflict.'])
})

test('a Codex written-call retry keeps buffered progress but holds back the unverified closing answer', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const result = host.round('codex-written-call', host.say('@Writer group-buffered-written-call'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
  }
  assert.deepEqual((await progress(host)).replies.map(reply => reply.text), ['I found the build logs.'])
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
  assert.equal(host.agentOf('gb').calls.length, 2, 'a closing answer does not execute a written call')
  assert.match(text(host.begin('gb')), /wrote a tool call as plain text/)
  host.finish('gb', 'The logs show a port conflict.')
  await waitRound(result)
  assert.deepEqual(writerText(host).join('\n\n'), 'I found the build logs.\n\nReading the log headers.\n\nThe logs show a port conflict.')
})

for (const priorCommand of [false, true]) test(priorCommand
  ? 'a Codex group turn retries a written read call after a real shell command'
  : 'a Codex group turn retries a written call followed only by reasoning', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const marker = priorCommand ? 'group-written-call-only-after-command' : 'group-written-call-only'
  const result = host.round('codex-written-only', host.say(`@Writer ${marker}`))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
  }
  assert.deepEqual(content.map(block => block.type), priorCommand ? ['reasoning', 'text', 'reasoning'] : ['text', 'reasoning'])
  if (priorCommand) assert.match(content[0].text, /ls/)
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
  assert.equal(host.agentOf('gb').calls.length, 2, 'a written call without an answer should retry')
  const retry = host.begin('gb')
  assert.equal(retry.source.exchangeId, message.source.exchangeId)
  assert.equal(retry.source.retried, true)
  assert.match(text(retry), /wrote a tool call as plain text/)
  host.finish('gb', 'The logs show a port conflict.')
  await waitRound(result)
  assert.deepEqual(writerText(host), ['The logs show a port conflict.'])
})

for (const tool of [undefined, 'read']) {
  for (const written of tool === undefined ? [undefined, 'read'] : [undefined, 'read', 'search']) {
    for (const ending of ['answer', 'reasoning', 'pass']) {
      for (const progress of [false, true]) {
        test(`Codex retry decision: tool=${tool}, written=${written}, ending=${ending}, progress=${progress}`, async (t) => {
          const host = await start(t, undefined, undefined, undefined, { b: { model: 'local-codex-cli/default' } })
          const result = host.round('codex-retry-decision', host.say('@Writer check the logs'))
          await settle(() => host.agentOf('gb').calls.length === 1)
          host.begin('gb')
          if (tool !== undefined) {
            host.emit('gb', 'tool/call', { callId: 'read-1', name: tool, arguments: '{}' })
            host.emit('gb', 'tool/result', { callId: 'read-1' })
          }
          const update = `Checking the logs.${written === undefined ? '' : ` <tool_call><function=${written}></function></tool_call>`}`
          const content = [{ type: 'text', text: update }, { type: 'reasoning', text: 'Check the results.' }]
          if (progress) rt.noteLocalAgentEvent('gb', { type: 'text-block', index: 0, text: update })
          const closing = 'I checked the latest log.'
          if (ending !== 'reasoning') content.push({ type: 'text', text: ending === 'pass' ? '[PASS]' : closing })
          host.emit('gb', 'assistant/message', { message: { content } })
          host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

          await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
          const retried = host.agentOf('gb').calls.length === 2
          if (retried) {
            assert.match(text(host.begin('gb')), /wrote a tool call as plain text/)
            host.finish('gb', 'The logs show a port conflict.')
            await waitRound(result)
            assert.ok(writerText(host).includes('The logs show a port conflict.'))
            assert.ok(writerText(host).every(line => !line.includes(closing)))
          }
          assert.equal(retried, written !== undefined)
        })
      }
    }
  }
}

for (const buffered of [false, true]) {
  for (const repeated of [false, true]) {
    test(`Native retry progress: buffered=${buffered}, repeated=${repeated}`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
      const host = await start(t)
      const result = host.round('native-retry-progress', host.say('@Writer check the logs'))
      await settle(() => host.agentOf('gb').calls.length === 1)
      host.begin('gb')
      const first = 'I found the build logs.'
      const update = 'Reading the log headers.'
      step(host, 'gb', first, 'read-1', 'read')
      host.emit('gb', 'tool/result', { callId: 'read-1' })
      if (buffered) {
        step(host, 'gb', update, 'read-2', 'read')
        host.emit('gb', 'tool/result', { callId: 'read-2' })
      }
      assert.deepEqual((await progress(host)).replies.map(reply => reply.text), [first])
      host.finish('gb', '<tool_call><function=read></function></tool_call>')
      await settle(() => host.agentOf('gb').calls.length === 2)
      assert.match(text(host.begin('gb')), /wrote a tool call as plain text/)
      if (repeated) {
        step(host, 'gb', update, 'read-3', 'read')
        host.emit('gb', 'tool/result', { callId: 'read-3' })
      }
      const closing = 'The logs show a port conflict.'
      host.finish('gb', closing)
      await waitRound(result)
      assert.deepEqual(writerText(host), repeated ? [first, update, closing] : [first, closing])
    })
  }
}

test('a Codex written-call retry preserves buffered group progress', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const result = host.round('codex-written-progress', host.say('@Writer group-written-call-only-with-progress'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
  }
  assert.deepEqual((await progress(host)).replies.map(reply => reply.text), ['I found the build logs.'])
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
  assert.equal(host.agentOf('gb').calls.length, 2)
  const retry = host.begin('gb')
  assert.match(text(retry), /wrote a tool call as plain text/)
  host.finish('gb', 'The logs show a port conflict.')
  await waitRound(result)
  assert.deepEqual(writerText(host), ['I found the build logs.', 'Reading the log headers.', 'The logs show a port conflict.'])
})

test('a Codex group turn keeps a repeated conclusion after a correction without retrying', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const result = host.round('codex-health-recheck', host.say('@Writer group-health-recheck'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
  }
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitRound(result)
  assert.equal(host.agentOf('gb').calls.length, 1)
  assert.deepEqual(writerText(host).flatMap(line => line.split(/\n+/)), [
    'The deployment is healthy.',
    'Correction: the deployment is unhealthy.',
    'The deployment is healthy.',
  ])
})

for (const { title, marker, updates, twice = false, suffix = false, health = false } of [
  { title: 'a live Codex retry does not repost its buffered group progress', marker: 'group-repeat-progress', updates: ['The logs show a port conflict.'] },
  { title: 'a Codex retry closing does not repost previously delivered group progress', marker: 'group-repeat-progress-final', updates: [] },
  {
    title: 'a Codex retry keeps a conclusion that repeats text already emitted within that retry',
    marker: 'group-repeat-progress-recheck',
    updates: ['Correction: the headers may be stale.', 'Reading the log headers.'],
  },
  {
    title: 'a Codex retry suppresses both copies of an update replayed from the first attempt',
    marker: 'group-repeat-progress-twice',
    updates: ['The logs show a port conflict.'],
    twice: true,
  },
  {
    title: 'a Codex retry delivers a third copy after suppressing two replays',
    marker: 'group-repeat-progress-twice-plus-one',
    updates: ['Reading the log headers.'],
    twice: true,
  },
  {
    title: 'a Codex retry delivers a previously posted conclusion after a new correction',
    marker: 'group-repeat-progress-corrected',
    updates: ['Correction: the headers may be stale.', 'Reading the log headers.'],
    twice: true,
  },
  {
    title: 'a Codex retry suppresses a replay starting at a later copy of a progress update',
    marker: 'group-repeat-progress-suffix',
    updates: [],
    suffix: true,
  },
  ...['closing', 'live'].map(mode => ({
    title: `a Codex retry restores the last suppressed ${mode} health update`,
    marker: `group-repeat-progress-health-${mode}`,
    updates: ['Healthy.'],
    health: true,
  })),
  {
    title: 'a Codex retry ending with an explicit pass does not restore replayed progress',
    marker: 'group-repeat-progress-health-pass',
    updates: [],
    health: true,
  },
]) test(title, async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const priorMarker = health ? '-health' : suffix ? '-suffix' : twice ? '-twice' : ''
  const result = host.round('codex-repeat-progress', host.say(`@Writer group-written-call-only-with-progress${priorMarker}`))
  const runTurn = async (turn, marker) => {
    const message = host.begin('gb')
    const content = []
    const input = marker === undefined ? message.content : [...message.content, { type: 'text', text: marker }]
    for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user', content: input }] })) {
      if (chunk.type === 'block-end') content[chunk.index] = chunk.block
    }
    host.emit('gb', 'assistant/message', { message: { content } })
    host.emit('gb', 'turn/end', { turn, reason: { kind: 'completed' } })
    return { message, content }
  }

  await settle(() => host.agentOf('gb').calls.length === 1)
  const { message: first } = await runTurn(1)
  await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
  assert.equal(host.agentOf('gb').calls.length, 2)
  const { message: retry, content } = await runTurn(2, marker)
  assert.equal(retry.source.exchangeId, first.source.exchangeId)
  assert.match(text(retry), /wrote a tool call as plain text/)
  await waitRound(result)
  assert.equal(host.agentOf('gb').calls.length, 2)
  const prior = ['Reading the log headers.']
  if (health) prior.splice(0, 1, 'Healthy.', 'Correction: unhealthy.', 'Healthy.', 'Correction: unhealthy after recheck.')
  else if (suffix) prior.push('Checking the build number.', 'Reading the log headers.', 'The logs show a port conflict.')
  else if (twice) prior.push('Reading the log headers.')
  const visible = writerText(host).flatMap(line => line.split('\n\n'))
  const latest = content.findLast(block => block?.type === 'text')?.text
  if (latest !== '[PASS]') assert.equal(visible.at(-1), latest)
  assert.deepEqual(visible, ['I found the build logs.', ...prior, ...updates])
})

test('distinct assistant text blocks in one group reply remain separate paragraphs', async (t) => {
  const host = await start(t)
  const result = host.round('paragraphs', host.say('@Writer summarize it'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'assistant/message', { message: { content: [
    { type: 'text', text: 'First paragraph.' },
    { type: 'reasoning', text: 'Thinking' },
    { type: 'text', text: 'Second paragraph.' },
  ] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitRound(result)
  assert.deepEqual(writerText(host), ['First paragraph.\n\nSecond paragraph.'])
})

test('a group reply that outlives the work grace records its duration', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const result = host.round('late-duration', host.say('@Writer run the build'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'build', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(result)
  assert.deepEqual(kinds(result()), [['working', 'Writer']])
  host.emit('gb', 'tool/result', { callId: 'build' })
  host.finish('gb', 'The build passed.')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.equal(post.source.late, true)
  const relay = host.round('late-duration-relay', post)
  await waitRound(relay)
  await rt.ledger.flush()
  const row = rt.ledger.records('group-r1').find(record => record.text === 'The build passed.')
  assert.equal(typeof row?.duration, 'number')
  assert.ok(row.duration > 0)
})

test('a member\'s messages carry how long its turn ran', async (t) => {
  const host = await start(t)
  const result = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '收到，先看看。', 'k1', 'list_bots')
  await settle(() => true)
  const live = await progress(host)
  assert.equal(typeof live.replies[0].duration, 'number')
  assert.ok(live.replies[0].duration >= 0)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '整理好了。')
  await waitRound(result)
  const messages = result().replies.filter(reply => reply.kind === undefined)
  assert.deepEqual(messages.map(reply => reply.text), ['收到，先看看。', '整理好了。'])
  for (const reply of messages) {
    assert.equal(typeof reply.duration, 'number')
    assert.ok(reply.duration >= 0)
  }
  assert.ok(result().replies.every(reply => reply.kind === undefined || reply.duration === undefined))
})

test('after the round went on, lines a member writes close together reach the group as one message; only the result is answered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  step(host, 'gb', '收到，开始整理。', 'k1')
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['message', 'Writer'], ['working', 'Writer']])

  host.emit('gb', 'tool/result', { callId: 'k1' })
  step(host, 'gb', '目录理好了。', 'k2')
  host.emit('gb', 'tool/result', { callId: 'k2' })
  step(host, 'gb', '正文改完了，在改索引。', 'k3')
  await settle(() => true)
  assert.equal(logLines(host).some(line => line.text.includes('目录理好了。')), false)
  t.mock.timers.tick(ROOM_STEP_GAP_MS)
  await waitSavedLog(host, line => line.botId === 'b' && line.text === '目录理好了。\n\n正文改完了，在改索引。')
  assert.deepEqual(host.agentOf('r1').calls, [], 'visible step update writes directly to ledger with 0 room wakes')

  // A line still held when the work ends opens the result, and only the final result wakes Chief.
  host.emit('gb', 'tool/result', { callId: 'k3' })
  step(host, 'gb', '索引也改完了。', 'k4')
  host.emit('gb', 'tool/result', { callId: 'k4' })
  host.finish('gb', '整理好了，在 docs/ 下。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const done = host.takePost()
  assert.deepEqual([done.source.late, done.source.done, done.source.askedBy], [true, true, 'a'])
  // No settle-loop here: the held-step flush is awaited ahead of the final reply and
  // both draw synchronously before the wake relay can be enqueued, so the in-memory
  // room log is already final once the relay exists.
  const batch = rt.roomOf('r1').log.filter(line => line.botId === 'b')
  assert.equal(batch.at(-1).text, '整理好了，在 docs/ 下。', 'the final bubble carries only the final answer')
  assert.equal(batch.find(line => line.text === '索引也改完了。') !== undefined, true, 'the held step line went out as its own post')
  assert.ok(batch.find(line => line.text === '索引也改完了。')?.seq < batch.at(-1).seq, 'the held step line lands before the final answer')
  t.mock.timers.tick(ROOM_STEP_GAP_MS)
  await settle(() => true)
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('a step with body @Name after the round went on is visible and wakes nobody (zero-echo)', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: 'x1', roomId: 'r1', askedBy: 'a' } })
  step(host, 'gb', '@Tester 帮我跑一下测试', 'k1')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.progress, post.source.quiet, post.source.route?.kind], [true, true, 'visible'])
  const result = host.round('c1', post)
  await waitRound(result)
  assert.deepEqual(host.agentOf('gc').calls, [])
  assert.deepEqual(host.agentOf('ga').calls, [])
})

test('a step joins a round that is running in the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'go' }], source: { kind: 'bot', role: 'room', exchangeId: 'x1', roomId: 'r1', hop: 0 } })
  const result = host.round('c1', host.say('@Tester 你怎么看'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  step(host, 'gb', '索引改完了。', 'k1')
  await settle(() => true)
  host.begin('gc')
  host.finish('gc', '没问题。')
  await waitRound(result)
  assert.deepEqual(result().replies.map(reply => [reply.name, reply.text]), [['Writer', '索引改完了。'], ['Tester', '没问题。']])
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('a turn that a finished background job starts in a group Session posts to the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'background job pwsh-3 finished' }], source: { kind: 'tool-jobs', form: 'notice' } })
  step(host, 'gb', '下载完了，开始解压。', 'k1')
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.equal(text(host.takePost()), '[Group post from Writer]\n下载完了，开始解压。')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '解压好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.late, post.source.askedBy, text(post)], [true, undefined, '[Group post from Writer]\n解压好了。'])
})

test('a fresh part\'s opening line stays out of the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: '[Handoff · part 2]' }], source: { kind: 'bot', role: 'handoff', handoff: true, exchangeId: 'h1', hop: 0 } })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Noted. I have my handoff note and carry on from here.' }] } })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'background job pwsh-7 finished' }], source: { kind: 'tool-jobs', form: 'notice' } })
  host.finish('gb', 'Ghidra 解压好了。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.equal(text(host.takePost()), '[Group post from Writer]\nGhidra 解压好了。')
})

test('a private message to a group Session is answered privately, without steps in the group', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: '[Message from Tester]\n能帮我看下吗' }], source: { kind: 'bot', role: 'request', senderSessionId: 'c', senderName: 'Tester', exchangeId: 'x1', hop: 0 } })
  step(host, 'gb', '我看一下。', 'k1')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '看过了，没问题。')
  await settle(() => host.agentOf('c').calls.length === 1)
  assert.match(text(host.agentOf('c').calls[0]), /我看一下。\n\n看过了，没问题。/)
  assert.deepEqual(host.agentOf('r1').calls, [])
})

test('the team view says what a member is doing in the call\'s own words', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: JSON.stringify({ command: 'iwr https://example.com/x.zip', description: 'Download  Ghidra 12.1.4\nand check its hash' }) })
  host.emit('gc', 'turn/start', { turn: 1 })
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'read', arguments: JSON.stringify({ file_path: 'E:\\src\\tools\\dump.py' }) })
  const { value } = await host.call('state', {})
  assert.deepEqual(value.work.rooms.r1.map(entry => [entry.botId, entry.tool, entry.note, entry.target]), [['b', 'pwsh', 'Download Ghidra 12.1.4 and check its hash', undefined], ['c', 'read', undefined, 'dump.py']])
  assert.equal(value.work.bots.b.note, 'Download Ghidra 12.1.4 and check its hash')
  // What the Bot said in the step that made the call comes with it.
  host.emit('ga', 'turn/start', { turn: 1 })
  step(host, 'ga', '先把 JDK\n下下来。', 'k3', 'pwsh', JSON.stringify({ description: 'Download JDK 21' }))
  const later = (await host.call('state', {})).value
  assert.deepEqual(['said', 'note'].map(key => later.work.bots.a[key]), ['先把 JDK 下下来。', 'Download JDK 21'])
})

test('the team view says when each Session\'s running turn began, for the clock at its tail', async (t) => {
  const host = await start(t)
  const before = Date.now()
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  const { value } = await host.call('state', {})
  assert.deepEqual(Object.keys(value.work.turns), ['gb'])
  assert.ok(value.work.turns.gb >= before && value.work.turns.gb <= Date.now())
  assert.equal(value.work.turns.gb, value.work.bots.b.since)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual((await host.call('state', {})).value.work.turns, {})
})

test('running group round publishes its server start timestamp in work.turns and clears it when done (#2656)', async (t) => {
  const host = await start(t)
  const before = Date.now()
  const result = host.round('c1', host.say('@Tester 帮我看看'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  const during = (await host.call('state', {})).value
  assert.ok(during.work.turns.r1 >= before && during.work.turns.r1 <= Date.now(), 'active group round exposes server startedAt in work.turns')
  const firstStartedAt = during.work.turns.r1
  host.begin('gc')
  const whileSpeaking = (await host.call('state', {})).value
  assert.equal(whileSpeaking.work.turns.r1, firstStartedAt, 'round start timestamp stays anchored while member is speaking')
  host.finish('gc', '看完了。')
  await settle(() => result() !== undefined)
  const after = (await host.call('state', {})).value
  assert.equal(after.work.turns.r1, undefined, 'group round start timestamp clears once round completes')
})

// 公开#124: a Bot deleted while it worked stayed "thinking" until DSH restarted, and the
// Bot that had asked it something never heard back.
test('deleting a working Bot clears its activity and tells the Bots waiting for its reply', async (t) => {
  const host = await start(t)
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'user/message', { content: [{ type: 'text', text: '[Message from Chief]\nwrite the docs' }], source: { kind: 'bot', role: 'request', senderSessionId: 'a', senderName: 'Chief', exchangeId: 'x1', hop: 1 } })
  host.emit('b', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  // A second delegated work tracked in SQLite that Writer has not finished yet.
  await host.tool('delegate_work', { to: 'Writer', goal: 'run the checks' }, 'c')
  assert.equal((await host.call('state', {})).value.activity.b, 'working')

  const deleted = await host.call('delete-bot', { id: 'b' })
  assert.equal(deleted.ok, true)
  assert.equal((await host.call('state', {})).value.activity.b, undefined)
  await settle(() => host.agentOf('a').calls.length === 1 && host.agentOf('c').calls.length === 1)
  const replyA = host.agentOf('a').calls[0]
  assert.deepEqual([replyA.source.role, replyA.source.replyTo], ['reply', 'x1'])
  assert.match(text(replyA), /^\[Work(?:\s+#W\d+)? completed by Writer[^\n]*\]\nWriter was deleted before it could answer your message\.$/)
  const replyC = host.agentOf('c').calls[0]
  assert.match(text(replyC), /Writer was deleted/)
  // The stopped turn ends after the delete; it brings nothing back.
  host.emit('b', 'turn/start', { turn: 2 })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  assert.equal((await host.call('state', {})).value.activity.b, undefined)
})

// #619: a member that finishes tool work inside the 15s grace without writing @Caller
// still hands the result back to the Bot that asked for it.
test('in-round tool work that finishes before the grace without @Caller still wakes the caller (#619)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('排查一下构建报错'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '去读一下构建日志' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: JSON.stringify({ file_path: 'build.log' }) })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  // Finishes inside the round (< 15s) and forgets to write @Chief.
  host.finish('gb', '查清楚了，是缺少环境变量 FOO，需要决定用哪个默认值。')

  await settle(() => host.agentOf('ga').calls.length === 2)
  const follow = host.begin('ga')
  assert.match(text(follow), /Writer finished the work you asked for/)
  assert.match(text(follow), /Writer: 查清楚了，是缺少环境变量 FOO/)
  host.finish('ga', '默认设成 bar。')
  await waitRound(first)
  assert.deepEqual(first().replies.map(reply => [reply.name, reply.text]), [
    ['Chief', '@Writer 去读一下构建日志'],
    ['Writer', '查清楚了，是缺少环境变量 FOO，需要决定用哪个默认值。'],
    ['Chief', '默认设成 bar。'],
  ])
})

// #872: Chief calls Writer while continuing with its own part. Writer's
// result lands while Chief is still in that turn, which cannot see it, so Chief
// answers it in a turn of its own once the first one ends.
test('a caller still in its own turn answers the batch result after that turn (#872)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('全面检查一下构建'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '去读构建日志' }, 'ga')
  step(host, 'ga', '我先看配置。', 'k0', 'read')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '日志看完了：缺环境变量 FOO。')
  await settle(() => true)
  assert.equal(host.agentOf('ga').calls.length, 1, 'not steered into the running turn')
  host.emit('ga', 'tool/result', { callId: 'k0' })
  host.finish('ga', '配置看完了，没问题。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  const follow = host.begin('ga')
  assert.match(text(follow), /Writer finished the work you asked for/)
  assert.match(text(follow), /Writer: 日志看完了：缺环境变量 FOO。/)
  host.finish('ga', '缺 FOO，补上就好。')
  await waitRound(first)
  assert.deepEqual(first().replies.map(reply => reply.name), ['Chief', 'Chief', 'Writer', 'Chief', 'Chief'])
})

// #872: a member the user called answers the user; asking the user to confirm does
// not call the admin in.
test('a member\'s reply to the user that asks for a confirmation does not call the admin (#872)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 把首页标题改成春季上新'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'edit', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '改好了，标题换成了「春季上新」，需要你确认一下是否满意。')
  await waitRound(first)
  assert.deepEqual(host.agentOf('ga').calls, [])
  assert.deepEqual(first().replies.map(reply => reply.name), ['Writer'])
})

// Parallel fan-in barrier: when Chief delegates to Writer and Tester in one turn and both go
// past the 15s grace, Writer's early result logs at once without waking Chief, and
// Tester's final result wakes Chief once with both results.
test('parallel batch barrier posts each late reply at once and wakes the caller once when all finish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('全面检查一下'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '检查文档' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '检查测试' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.begin('gc')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  assert.deepEqual(kinds(first()), [['message', 'Chief'], ['message', 'Chief'], ['working', 'Writer'], ['working', 'Tester']])

  // Writer finishes first while Tester is still working: its reply logs straight to room.log without waking Chief.
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '文档检查完毕，没有断链。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text === '文档检查完毕，没有断链。')
  assert.deepEqual(host.agentOf('r1').calls, [], 'does not wake room or Chief while Tester is still working')
  assert.equal(host.agentOf('ga').calls.length, 1, 'Chief was not woken prematurely')

  // Tester finishes second: now the batch barrier releases and wakes Chief once.
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', '测试全部通过。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const finalPost = host.takePost()
  assert.equal(finalPost.source.late, true)
  assert.equal(finalPost.source.quiet, undefined)
  assert.equal(finalPost.source.askedBy, 'a')
  const third = host.round('c3', finalPost)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const synth = host.begin('ga')
  assert.match(text(synth), /Writer: 文档检查完毕，没有断链。/)
  assert.match(text(synth), /Tester: 测试全部通过。/)
  host.finish('ga', '文档和测试都通过了。')
  await waitRound(third)
})

// #469: a member that replies only "收到，我现在开始排查" without calling any tool gets
// one automatic continuation turn on the same exchange so the work actually runs.
test('a member that only promises to start working without calling a tool gets one continuation turn (#469)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 排查一下构建失败的原因'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const initial = host.begin('gb')
  // Ends the turn with a verbal promise only and 0 tool calls.
  host.finish('gb', '收到，我现在开始排查构建日志。')

  // The host automatically nudges gb once on the same exchangeId.
  await settle(() => host.agentOf('gb').calls.length === 2)
  const retryMsg = host.begin('gb')
  assert.equal(retryMsg.source.exchangeId, initial.source.exchangeId)
  assert.equal(retryMsg.source.retried, true)
  assert.match(text(retryMsg), /stopped before calling any tool/)

  // In the continuation turn the member calls its tool and gives the real answer.
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: JSON.stringify({ file_path: 'build.log' }) })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '排查完毕：原因是端口冲突。')
  await waitRound(first)
  assert.deepEqual(first().replies.map(reply => [reply.name, reply.text]), [
    ['Writer', '收到，我现在开始排查构建日志。'],
    ['Writer', '排查完毕：原因是端口冲突。'],
  ])
})

test('a Codex promise retry preserves both promises made in its original attempt', async (t) => {
  const provider = codexProvider
  const host = await start(t, undefined, undefined, undefined, { b: { model: `${provider}/default` } })
  const adapter = codexGroupAdapter(t)
  const result = host.round('codex-buffered-promise', host.say('@Writer group-buffered-promise'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const message = host.begin('gb')
  const content = []
  for await (const chunk of adapter.stream({ provider, model: 'default', sessionId: 'gb', messages: [{ ...message, role: 'user' }] })) {
    if (chunk.type === 'block-end') content[chunk.index] = chunk.block
  }
  assert.deepEqual((await progress(host)).replies.map(reply => reply.text), ['I found the build logs.'])
  host.emit('gb', 'assistant/message', { message: { content } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => host.agentOf('gb').calls.length === 2 || result() !== undefined)
  assert.equal(host.agentOf('gb').calls.length, 2)
  const retry = host.begin('gb')
  assert.match(text(retry), /stopped before calling any tool/)
  host.finish('gb', 'The logs show a port conflict.')
  await waitRound(result)
  assert.deepEqual(writerText(host).join('\n\n'), "I found the build logs.\n\nI'll check the logs.\n\nI'll check the logs.\n\nThe logs show a port conflict.")
})

// #872: a verb with 过了/完了/完毕/好了 reports done work. A plan of several sentences,
// or a target that starts with 过 or 完, is still a promise; a reply that also answers
// may match, and its member passes on the retry.
test('done work is no promise, and a plan of several sentences still is (#872)', () => {
  for (const said of ['收到，我现在开始排查构建日志。', '明白，我先排查一下日志，然后跑测试。', '收到，我现在开始排查。稍后给你结果。', '收到，我先查看过去的记录。', '好的，我先检查完成情况。', '我现在开始排查', '开工！', "I'll check the logs. Then I'll run the tests.", 'Let me look into it.']) {
    assert.equal(promisesWork(said), true, said)
  }
  for (const said of ['好的，我检查过了，配置没问题。', '好的，我检查过，没问题。', '收到，我排查完了，是端口冲突。', '好的，我处理好了。', '查完了，原因是端口冲突。']) {
    assert.equal(promisesWork(said), false, said)
  }
})

// #872: the opening already was the answer; the member passes on the retry and the
// group sees it once.
test('a member that passes on the promise retry is posted once (#872)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 方案 A 和 B 哪个好？'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '好的，我看看。')
  await settle(() => host.agentOf('gb').calls.length === 2)
  const retry = host.begin('gb')
  assert.match(text(retry), /reply \[PASS\]; it stays posted/)
  host.finish('gb', '[PASS]')
  await waitRound(first)
  assert.deepEqual(first().replies.map(reply => [reply.name, reply.text]), [['Writer', '好的，我看看。']])
})

// #872: a retried promise that a late turn passes on still tells the member that asked
// the work is done, as a result that went out as a step line does.
test('a late member that passes on the promise retry still hands the work back (#872)', async (t) => {
  const host = await start(t)
  // A SQLite room_call the member reads after the round moved on: no round waits for this turn.
  const opened = rt.openRoomCall(rt.roomOf('r1'), 'a', [rt.botOf('b')])
  const workId = opened.children[0].work.workId
  host.agentOf('gb').followup({ content: [{ type: 'text', text: '[Group chat "Ops" · Chief delegated a task to you]\n看一下文档' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'x1', askedBy: 'a', work: workId, batchKey: workId } })
  host.begin('gb')
  host.finish('gb', '收到，我去看看文档。')
  await settle(() => host.agentOf('gb').calls.length === 2 && host.agentOf('r1').calls.length === 1)
  assert.equal(host.takePost().source.progress, true, 'the opening goes to the group')
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.done, post.source.askedBy], [true, 'a'])
})

test('untranslated acknowledgements close the exchange without parking a future wake', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 开始'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '收到，辛苦了' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '@Chief vinberoj estas pretaj')

  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '@Writer vinberoj estas pretaj')

  await waitRound(first)
  const pausedReplies = first().replies.filter(reply => reply.kind === 'paused')
  assert.equal(pausedReplies.length, 0)
  const saved = () => JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1
  assert.deepEqual(saved().log.filter(line => line.botId).map(line => line.route.kind), ['request', 'result', 'visible'])
  assert.equal(host.agentOf('gb').calls.length, 1, 'closing ack with body @Writer never re-wakes Writer')

  // A Bot's quiet late result opens a round, which leaves nothing parked.
  const second = host.round('c2', { content: [{ type: 'text', text: '[Group post from Tester]\n测试跑完了' }], source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'x2', senderSessionId: 'c', senderName: 'Tester', roomId: 'r1', late: true, quiet: true } })
  await waitRound(second)
  assert.equal(host.agentOf('gb').calls.length, 1)
  assert.equal(saved().paused, undefined)

  const third = host.round('c3', host.say('@Writer 好了，说正事'))
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '[PASS]')
  assert.equal(host.agentOf('ga').calls.length, 2)
  await waitRound(third)
  assert.equal(saved().paused, undefined)
})

// #701: when a group member spawns a DSH subagent and ends its own turn, the member
// stays marked as working in the group, and stopping the group interrupts the subagent
// and suppresses its late settlement notice.
test('a group member with a running DSH subagent stays working and stop-room-work interrupts the subagent (#701)', async (t) => {
  const interrupted = []
  const host = await start(t, undefined, {
    subagents: { interrupt: async (childId, opts) => { interrupted.push({ childId, opts }) } },
  })
  const first = host.round('c1', host.say('@Writer 派子代理跑长任务'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 's1', name: 'subagent', arguments: JSON.stringify({ description: 'Run long benchmark' }) })
  host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'Run long benchmark', mode: 'continuable' })
  host.emit('gb', 'tool/result', { callId: 's1' })
  host.finish('gb', '子代理已派出，正在后台运行。')

  await waitRound(first)
  assert.deepEqual(kinds(first()), [['message', 'Writer'], ['working', 'Writer']])

  // Even though gb's own turn ended, Writer still shows as working on its subagent in r1.
  const stateDuring = (await host.call('state', {})).value
  assert.equal(stateDuring.activity.b, 'working')
  assert.deepEqual(stateDuring.work.rooms.r1, [{ botId: 'b', since: stateDuring.work.rooms.r1[0].since, tool: 'subagent', note: 'Run long benchmark' }])
  const since = stateDuring.work.rooms.r1[0].since
  host.ctx.sessionController.events = async () => ({
    records: [
      { type: 'turn/start', seq: 1, time: since - 10, data: { turn: 1 } },
      { type: 'turn/end', seq: 2, time: since - 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ].map(event => ({ event })),
  })
  const { value: activity } = await host.call('session-page', { groupActivity: { roomId: 'r1', botId: 'b', since } })
  assert.equal(typeof activity.handle, 'string')
  assert.equal(activity.status, 'running')
  assert.equal(activity.finishedAt, undefined)

  // User clicks "Stop all" in the group: it interrupts sub-1 and logs Writer as stopped.
  const stopRequestedAt = Date.now()
  const stopped = await host.call('stop-room-work', { roomId: 'r1' })
  assert.deepEqual([stopped.ok, stopped.value], [true, true])
  assert.deepEqual(interrupted, [{ childId: 'sub-1', opts: { kind: 'user', parentSessionId: 'gb' } }])
  assert.deepEqual((await host.call('state', {})).value.work.rooms.r1, undefined)
  const { value: stoppedActivity } = await host.call('session-page', { groupActivity: { roomId: 'r1', botId: 'b', handle: activity.handle, since } })
  assert.equal(stoppedActivity.status, 'stopped')
  assert.ok(stoppedActivity.finishedAt >= stopRequestedAt && stoppedActivity.finishedAt <= Date.now())

  // stop-room-work logs Writer as stopped directly into room.log without queueing a relay post.
  assert.ok(logLines(host).some(line => line.botId === 'b' && line.kind === 'stopped'))
  assert.deepEqual(host.agentOf('r1').calls, [])

  // Later, when the interrupted subagent emits its settlement notice to gb, gb is
  // cancelled and suppressed so it does not speak in the group again.
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'user/message', {
    content: [{ type: 'text', text: 'Subagent sub-1 settled' }],
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-1' },
  })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '子代理被中断了。' }] } })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => true)
  assert.deepEqual(host.agentOf('r1').calls, [], 'suppressed settlement notice does not post to the group')
})


for (const noticeFirst of [true, false]) {
  test(`a failed child reaches the group once on the open anchor without synthesizing a round when its notice comes ${noticeFirst ? 'first' : 'last'} (#973)`, async (t) => {
    const host = await start(t)
    const first = host.round('c1', host.say('@Writer 导出这份 PPT'))
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'Export the deck' })
    host.finish('gb', '正在导出。')
    await waitRound(first)
    const revBefore = rt.state.revision
    // An intermediate message from the running child must neither end it nor spend its label.
    host.emit('gb', 'user/message', {
      content: [{ type: 'text', text: 'Agent sub-1 sent a message: 进度 50%' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sub-1' },
    })
    assert.equal(rt.hasSubagents('gb'), true)

    const notice = {
      content: [{ type: 'text', text: 'Background subagent sub-1 failed before it finished.\nIt left no closing message.' }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub-1 failed before it finished.', senderSessionId: 'sub-1' },
    }
    const ending = { runId: 'run-1', provider: 'spawn', id: 'sub-1', local: true, stopReason: 'error' }
    if (noticeFirst) host.emit('gb', 'user/message', notice)
    host.emitScoped('gb', 'subagent/end', ending)
    if (!noticeFirst) host.emit('gb', 'user/message', notice)
    host.emit('gb', 'turn/start', { turn: 2 })
    host.finish('gb', '[PASS]')
    await until(() => rt.state.revision > revBefore)
    assert.deepEqual(host.agentOf('r1').calls, [], 'no fake empty round is posted to the group Session')
    const view = (await host.call('group-rows', { roomId: 'r1', from: first().from, anchor: first().anchor })).value
    const shown = view.rows.filter(row => row.kind === 'helper-failed')
    assert.equal(shown.length, 1)
    assert.equal(shown[0].name, 'Writer')
    assert.equal(shown[0].stopReason, 'error')
    assert.equal(shown[0].helper, 'Export the deck')
    host.emit('gb', 'user/message', notice)
    assert.equal(rt.groupRows('r1', 0, rt.roomOf('r1').seq).filter(row => row.kind === 'helper-failed').length, 1)
    host.emitScoped('gb', 'subagent/end', { ...ending, runId: 'run-2', stopReason: 'completed' })
    assert.deepEqual(host.agentOf('r1').calls, [])
  })
}

for (const [reason, summary] of [['error', 'failed before it finished.'], ['max-tokens', 'ran out of room before it finished.']]) {
  test(`a failure known only from its settlement notice still shows in the group (${reason}, #973)`, async (t) => {
    const host = await start(t)
    const first = host.round('c1', host.say('@Writer 导出这份 PPT'))
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'Export the deck' })
    host.finish('gb', '正在导出。')
    await waitRound(first)
    // No subagent/end: an in-place plugin reload lost it, so the notice is the only
    // ending this runtime sees. The child's own turn answers it with [PASS].
    const notice = {
      content: [
        { type: 'text', text: `Background subagent sub-1 ${summary}` },
        { type: 'text', text: 'It left no closing message.' },
      ],
      source: { kind: 'subagent-settled', form: 'notice', summary: `Background subagent sub-1 ${summary}`, senderSessionId: 'sub-1' },
    }
    const revBefore = rt.state.revision
    host.emit('gb', 'user/message', notice)
    host.emit('gb', 'turn/start', { turn: 2 })
    host.finish('gb', '[PASS]')
    await until(() => rt.state.revision > revBefore)
    assert.deepEqual(host.agentOf('r1').calls, [])
    const view = (await host.call('group-rows', { roomId: 'r1', from: first().from, anchor: first().anchor })).value
    const shown = view.rows.filter(row => row.kind === 'helper-failed')
    assert.equal(shown.length, 1)
    assert.equal(shown[0].name, 'Writer')
    assert.equal(shown[0].stopReason, reason)
    assert.equal(shown[0].helper, 'Export the deck')
    assert.equal(shown[0].text, `Export the deck — subagent ended (${reason})`)
    // The same notice again, and the lifecycle ending arriving late, add no second row.
    host.emit('gb', 'user/message', notice)
    host.emitScoped('gb', 'subagent/end', { runId: 'run-1', provider: 'spawn', id: 'sub-1', local: true, stopReason: reason })
    assert.deepEqual(host.agentOf('r1').calls, [])
    assert.equal(rt.groupRows('r1', first().from).filter(row => row.kind === 'helper-failed').length, 1)
    // A clean ending is not a failure: it adds no row and no post.
    host.emit('gb', 'subagent/catalog', { childId: 'sub-2', label: 'Check the slides' })
    host.emit('gb', 'user/message', {
      content: [{ type: 'text', text: 'Background subagent sub-2 finished.' }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub-2 finished.', senderSessionId: 'sub-2' },
    })
    assert.equal(rt.groupRows('r1', 0, rt.roomOf('r1').seq).filter(row => row.kind === 'helper-failed').length, 1)
    assert.deepEqual(host.agentOf('r1').calls, [])
  })
}

test('a child that runs again after settling gets its own failure row, and read-only hosts stay untouched (#973)', async (t) => {
  const host = await start(t)
  const failure = {
    content: [
      { type: 'text', text: 'Background subagent sub-1 failed before it finished.' },
      { type: 'text', text: 'It left no closing message.' },
    ],
    source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub-1 failed before it finished.', senderSessionId: 'sub-1' },
  }
  host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'First run' })
  host.emit('gb', 'user/message', failure)
  const rows = () => rt.groupRows('r1', 0, rt.roomOf('r1').seq).filter(row => row.kind === 'helper-failed')
  await until(() => rows().length === 1)
  assert.equal(rows()[0].helper, 'First run')
  assert.equal(rows()[0].stopReason, 'error')
  // The same child takes a new run; the earlier row must not hide this ending.
  host.emitScoped('gb', 'subagent/start', { runId: 'run-2', provider: 'spawn', id: 'sub-1', local: true })
  host.emit('gb', 'user/message', failure)
  await until(() => rows().length === 2)
  // A read-only window must never append to the ledger.
  const prevReadOnly = rt.readOnly
  rt.readOnly = () => ({ pid: 999 })
  try {
    await rt.subagentFailureNotice('gb', { stopReason: 'error', helper: 'Blocked' })
    assert.equal(rows().length, 2)
  } finally {
    rt.readOnly = prevReadOnly
  }
})

test('a helper failure in a running round preserves the idle guard, does not mark the member failed, and stays one event', async (t) => {
  const host = await start(t)
  const round = host.round('c1', host.say('@Writer 检查'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'subagent/catalog', { childId: 'sub-1', label: 'Check' })
  const room = rt.roomOf('r1')
  room.idleRelays = 4
  await rt.subagentFailureNotice('gb', { stopReason: 'error', helper: 'Check' })
  assert.equal(room.idleRelays, 4)
  assert.equal(room.log.filter(row => row.reason === 'helper-failed').length, 1)
  assert.equal(room.log.filter(row => row.botId === 'b').length, 0)
  host.emitScoped('gb', 'subagent/end', { id: 'sub-1', stopReason: 'completed', runId: 'run-1', provider: 'spawn', local: true })
  host.finish('gb', '[PASS]')
  await waitRound(round)
  assert.equal(round().failed, undefined, 'member own turn was not marked failed')
})

test('approval keeps a member inside its parallel batch until all results arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('review1', host.say('检查文档和测试'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '检查文档' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '检查测试' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb'); host.begin('gc')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'read', arguments: '{}' })
  rt.yieldRoomTurn('gb')
  await settle(() => [...rt.roomProgress.values()].some(r => r.slots.some(s => s.id === 'b' && s.status === 'waiting-approval')))
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '文档已检查完毕。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text === '文档已检查完毕。', 'Writer finished line persisted to state.json')
  assert.deepEqual(host.agentOf('r1').calls, [])
  assert.equal(host.agentOf('ga').calls.length, 1, 'caller waits until Tester also finishes')
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', '测试已检查完毕。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const last = host.takePost()
  const third = host.round('review3', last)
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '文档和测试已全部检查。')
  await waitRound(third)
  assert.equal(host.agentOf('ga').calls.length, 2, 'one continuation for the complete batch')
})


test('stopping a group before its callee starts clears the pending batch', async t => {
  const host = await start(t)
  host.emit('r1', 'turn/start', { turn: 1 })
  const first = host.round('c1', host.say('检查文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '检查文档' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.equal(rt.roomBatchPending('r1'), true)
  host.agentOf('r1').cancel = () => first.cancel()
  const stopped = await host.call('stop-room-work', { roomId: 'r1' })
  assert.equal(stopped.value, true)
  await waitRound(first)
  assert.equal(rt.roomBatchPending('r1'), false)
})

// A member that two Bots call is in both batches: each finished piece of work wakes
// the Bot that asked for it, and only for that piece of work.
const wakeNote = message => text(message).match(/^\[Group chat "Ops" · ([^\]]*)\]/)?.[1]
const workStep = (host, sessionId, callId) => {
  host.emit(sessionId, 'tool/call', { callId, name: 'edit', arguments: '{}' })
  host.emit(sessionId, 'tool/result', { callId })
}

test('a member two Bots called wakes each of them for its own call when it finishes in the round', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief @Tester 各自给 Writer 安排一件事'))
  await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把首页标题改成春季上新' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gc')
  await host.tool('delegate_work', { to: 'Writer', goal: '顺便把测试跑一遍' }, 'gc')
  host.finish('gc', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && rt.roomBatchPending('r1'))
  assert.equal(host.agentOf('gb').calls.length, 1, 'the second call waits for the first')

  host.begin('gb')
  workStep(host, 'gb', 'k1')
  host.finish('gb', '标题改好了，换成了「春季上新」。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.equal(wakeNote(host.agentOf('ga').calls[1]), 'Writer finished the work you asked for')
  assert.equal(host.agentOf('gc').calls.length, 1, 'Tester is not woken for Chief\'s call')
  host.begin('ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 2)
  assert.equal(wakeNote(host.agentOf('gb').calls[1]), 'Tester delegated a task to you')
  host.begin('gb')
  workStep(host, 'gb', 'k2')
  host.finish('gb', '测试跑完，全过。')
  await settle(() => host.agentOf('gc').calls.length === 2)
  assert.equal(wakeNote(host.agentOf('gc').calls[1]), 'Writer finished the work you asked for')
  assert.match(text(host.agentOf('gc').calls[1]), /Writer: 测试跑完，全过。/)
  assert.equal(host.agentOf('ga').calls.length, 2, 'Chief is not woken for Tester\'s call')
  host.begin('gc')
  host.finish('gc', '[PASS]')
  await waitRound(first)
  assert.equal(rt.roomBatchPending('r1'), false)
})

// Chief calls Writer and Tester together; Tester, at work in the background, calls Writer
// as well. Writer's result for Chief waits for Tester, and Writer's result for Tester wakes
// Tester, once.
test('a member two Bots called wakes each of them for its own call when it finishes after the round went on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('排查一下构建'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '读构建日志' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '跑全量测试' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // Tester calls Writer for a log of its own while Writer reads the build log.
  await host.tool('delegate_work', { to: 'Writer', goal: '也帮我查一下磁盘空间' }, 'gc')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const call = host.round('c2', host.takePost())
  await waitRound(call)
  assert.deepEqual(kinds(call()).filter(([kind]) => kind === 'working'), [['working', 'Writer']])
  const inbox = host.agentOf('gb').inbox
  const correction = inbox.nextStep[0]
  assert.equal(correction.source.askedBy, 'c')
  inbox.remove(correction.id)
  host.emit('gb', 'user/message', { content: correction.content, source: correction.source })

  // Writer's result for Chief waits for Tester, who is still at work.
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', 'R1：日志里缺环境变量 FOO。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text === 'R1：日志里缺环境变量 FOO。')
  assert.deepEqual(host.agentOf('r1').calls, [])
  assert.equal(host.agentOf('ga').calls.length, 1, 'Chief is not woken before Tester is done')

  // The turn that answers Tester's call is Writer's second; Tester is still running Chief's call,
  // so Writer's nested result queues in Tester's inbox until Tester finishes its current turn.
  await settle(() => inbox.nextTurn.length === 1)
  const deferred = host.begin('gb')
  assert.equal(deferred.source.askedBy, 'c')
  workStep(host, 'gb', 'k3')
  host.finish('gb', 'R3：磁盘还剩 40G。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text === 'R3：磁盘还剩 40G。')

  // Tester finishes its running turn -> resumes first with Writer's nested R3, then returns its combined
  // answer to Chief, waking Chief once with Writer's R1 + Tester's combined answer.
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', 'R2：测试全过，等待磁盘结论。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const testerWake = host.takePost()
  assert.equal(testerWake.source.askedBy, 'c')
  const roundTester = host.round('c4', testerWake)
  await settle(() => host.agentOf('gc').calls.length === 2)
  assert.equal(wakeNote(host.agentOf('gc').calls[1]), 'Writer finished the work you asked for')
  assert.match(text(host.agentOf('gc').calls[1]), /Writer: R3：磁盘还剩 40G。/)
  host.begin('gc')
  host.finish('gc', 'R2：测试全过且磁盘还剩 40G。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.equal(wakeNote(host.agentOf('ga').calls[1]), 'Writer and Tester finished the work you asked for')
  assert.match(text(host.agentOf('ga').calls[1]), /Writer: R1：日志里缺环境变量 FOO。/)
  assert.match(text(host.agentOf('ga').calls[1]), /Tester: R2：测试全过且磁盘还剩 40G。/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(roundTester)
  assert.equal(host.agentOf('ga').calls.length, 2)
  assert.equal(host.agentOf('gc').calls.length, 2)
  assert.equal(rt.roomBatchPending('r1'), false)
})

// A batch wakes its caller once, and the wake carries the result of every member of the
// batch, whatever the windows of earlier lines hold.
const count = (haystack, needle) => haystack.split(needle).length - 1
const RESULTS = 'Results of the work you asked for that the lines here leave out'

// Chief calls Writer and Tester together and both go on in the background.
async function batchInBackground(t, services) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t, undefined, services)
  const first = host.round('c1', host.say('排查一下构建'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '读构建日志' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '跑全量测试' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  let n = 1
  // The group Session takes up the post a member made and relays it as a round.
  const relay = async () => {
    await settle(() => host.agentOf('r1').calls.length > 0)
    n += 1
    const read = host.round(`c${n}`, host.takePost())
    await settle(() => read() !== undefined || host.agentOf('ga').calls.length === 2)
    return read
  }
  return { host, relay }
}

// Codex on the change line: inside a parallel batch, a change-only completion line must not
// wake the caller early. It writes directly to the ledger; the batch end still wakes the
// caller exactly once.
test('a late pass inside a parallel batch posts its change line quietly', async (t) => {
  const { host, relay } = await batchInBackground(t)
  const changes = { sessionId: 'gb', seq: 21, turn: 5, total: 1, added: 4, deleted: 1, files: [{ path: 'batch.md', added: 4, deleted: 1 }] }
  rt.turnChanges = async sessionId => (sessionId === 'gb' ? changes : undefined)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '[PASS]')
  await waitSavedLog(host, line => line.botId === 'b' && line.kind === 'done')
  assert.deepEqual(logLines(host).find(line => line.botId === 'b' && line.kind === 'done')?.changes, changes)
  assert.deepEqual(host.agentOf('r1').calls, [])
  assert.equal(host.agentOf('ga').calls.length, 1, 'the caller is not woken early')
  // Tester finishes: the batch closes and the caller is woken once, not twice.
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', '测试全过。')
  await relay()
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.equal(host.agentOf('ga').calls.length, 2)
})

test('a batch wake names who finished and carries a result that rolled out of the lines before the round', async (t) => {
  const { host, relay } = await batchInBackground(t)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', 'R1-WRITER：日志结论是缺环境变量 FOO。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('R1-WRITER'))
  assert.equal(host.agentOf('ga').calls.length, 1, 'Tester is still at work')
  // Tester narrates nine steps, each more than ROOM_STEP_GAP_MS apart.
  for (let i = 1; i <= 9; i += 1) {
    host.emit('gc', 'tool/result', { callId: i === 1 ? 'k2' : `p${i - 1}` })
    step(host, 'gc', `测试进度 ${i}/9`, `p${i}`)
    t.mock.timers.tick(ROOM_STEP_GAP_MS)
    await waitSavedLog(host, line => line.botId === 'c' && line.text.includes(`测试进度 ${i}/9`))
  }
  assert.equal(host.agentOf('ga').calls.length, 1)
  host.emit('gc', 'tool/result', { callId: 'p9' })
  host.finish('gc', 'R2-TESTER：测试全过。')
  await relay()
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  const prompt = text(wake)
  assert.equal(wakeNote(wake), 'Writer and Tester finished the work you asked for')
  assert.equal(count(prompt, 'R1-WRITER'), 1)
  assert.equal(count(prompt, 'R2-TESTER'), 1)
  assert.ok(prompt.indexOf(RESULTS) < prompt.indexOf('R1-WRITER'))
  assert.ok(prompt.includes('R2-TESTER'))
  host.begin('ga')
  host.finish('ga', '缺 FOO，补上。')
})

test('a batch wake does not repeat a result that its prompt shows anyway', async (t) => {
  const { host, relay } = await batchInBackground(t)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', 'R1-WRITER：日志结论是缺环境变量 FOO。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('R1-WRITER'))
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', 'R2-TESTER：测试全过。')
  await relay()
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Writer and Tester finished the work you asked for')
  assert.equal(count(text(wake), 'R1-WRITER'), 1)
  assert.equal(count(text(wake), 'R2-TESTER'), 1)
  assert.ok(!text(wake).includes(RESULTS))
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

// An answer that came inside the round is a result too, and a long wait lets it leave the
// room's log (60 lines), which the group's own log still holds.
async function resultBeforeLongWait(t, filler = 70, result = 'R2-TESTER：测试全过。') {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('排查一下构建'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '读构建日志' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '跑全量测试' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', result)
  await settle(() => host.agentOf('ga').calls.length === 1 && rt.roomOf('r1').log.some(line => line.who === 'Tester'))
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  const room = rt.roomOf('r1')
  const seq = room.log.find(line => line.who === 'Tester').seq
  for (let i = 0; i < filler; i += 1) rt.logRoom(room, { who: 'Tester', botId: 'c', text: `闲聊 ${i}` })
  assert.equal(room.log.some(line => line.seq === seq), filler < 60)
  await settle(() => true)
  return { host, seq }
}
const writerFinishes = async (host) => {
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', 'R1-WRITER：日志结论是缺环境变量 FOO。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  host.round('c2', host.takePost())
  await settle(() => host.agentOf('ga').calls.length === 2)
}

test('a batch wake reads a result that left the room\'s log from the group\'s own log', async (t) => {
  const { host } = await resultBeforeLongWait(t)
  await writerFinishes(host)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Tester and Writer finished the work you asked for')
  assert.equal(count(text(wake), 'Tester: R2-TESTER：测试全过。'), 1)
  assert.equal(count(text(wake), 'R1-WRITER'), 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

test('a batch wake names the message of a result it cannot read', async (t) => {
  const { host, seq } = await resultBeforeLongWait(t)
  // Lose the group's book: only the room's own log is left to start it again from.
  await rt.ledger.flush()
  rt.ledger.drop('group-r1')
  await rt.ledger.flush('group-r1')
  await writerFinishes(host)
  const prompt = text(host.agentOf('ga').calls[1])
  assert.match(prompt, new RegExp(`\\[Tester's result, message #${seq}, is not available here; read_group_chat with seq ${seq} reads it\\]`))
  assert.equal(count(prompt, 'R1-WRITER'), 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

test('a batch wake brings the images and files of a result line along', async (t) => {
  const { host, seq } = await resultBeforeLongWait(t, 12)
  const attachment = { attachmentId: 'f1', name: 'build.log', mediaType: 'text/plain', bytes: 12 }
  const image = { attachmentId: 'i1', name: 'shot.png', mediaType: 'image/png', bytes: 34 }
  const line = rt.roomOf('r1').log.find(entry => entry.seq === seq)
  line.files = [attachment]
  line.images = [image]
  await writerFinishes(host)
  const wake = host.agentOf('ga').calls[1]
  assert.ok(text(wake).includes(RESULTS))
  assert.deepEqual(wake.content.filter(block => block.type === 'file').map(block => block.attachment), [attachment])
  assert.deepEqual(wake.content.filter(block => block.type === 'image').map(block => block.attachment), [image])
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

// Three Bots call one member: a call of another Bot stays a call of its own, answered by
// its own turn, and wakes only the Bot that made it.
test('a member three Bots called answers each call in a turn of its own and wakes each caller once', async (t) => {
  const host = await start(t, { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } }, undefined, undefined, { d: {} })
  const first = host.round('c1', host.say('@Chief @Tester @Reviewer 各自给 Writer 安排一件事'))
  await settle(() => ['ga', 'gc', 'gd'].every(id => host.agentOf(id).calls.length === 1))
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '做甲' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gc')
  await host.tool('delegate_work', { to: 'Writer', goal: '做乙' }, 'gc')
  host.finish('gc', '[PASS]')
  host.begin('gd')
  await host.tool('delegate_work', { to: 'Writer', goal: '做丙' }, 'gd')
  host.finish('gd', '[PASS]')
  await settle(() => rt.roomBatchPending('r1'))

  const turns = [['ga', '甲', 'Chief'], ['gc', '乙', 'Tester'], ['gd', '丙', 'Reviewer']]
  for (const [index, [caller, work]] of turns.entries()) {
    await settle(() => host.agentOf('gb').calls.length === index + 1)
    assert.equal(host.agentOf('gb').calls[index].source.askedBy, { ga: 'a', gc: 'c', gd: 'd' }[caller])
    host.begin('gb')
    workStep(host, 'gb', `k${index}`)
    host.finish('gb', `${work}做完了。`)
    await settle(() => host.agentOf(caller).calls.length === 2)
    assert.equal(wakeNote(host.agentOf(caller).calls[1]), 'Writer finished the work you asked for')
    assert.match(text(host.agentOf(caller).calls[1]), new RegExp(`Writer: ${work}做完了。`))
    for (const [other] of turns.slice(index + 1)) assert.equal(host.agentOf(other).calls.length, 1, `${other} is not woken for another call`)
    host.begin(caller)
    host.finish(caller, '[PASS]')
  }
  await waitRound(first)
  assert.equal(rt.roomBatchPending('r1'), false)
})

// Chief calls Writer and Tester. Tester finishes tool work in the round; Chief follows up
// with a post to Writer, and Writer answers. Chief wakes once with both results.
test('a batch that takes over from an emptied one keeps its finished work', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('排查一下构建'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '读构建日志' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '跑全量测试' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.begin('gc')
  workStep(host, 'gc', 'k2')
  host.finish('gc', 'R2-TESTER：测试全过。')
  await settle(() => first() === undefined && rt.roomOf('r1').log.some(line => line.who === 'Tester'))
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 日志里也看看 FOO' }, 'a')
  host.finish('gb', '没有 FOO。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Tester and Writer finished the work you asked for')
  assert.match(text(wake), /Tester: R2-TESTER：测试全过。/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  // The second call still gets its turn.
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await waitRound(first)
})

test('a batch whose last member fails wakes the caller with the results of the others', async (t) => {
  const { host } = await batchInBackground(t)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', 'R1-WRITER：日志结论是缺环境变量 FOO。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('R1-WRITER'))
  const room = rt.roomOf('r1')
  for (let i = 0; i < 12; i += 1) rt.logRoom(room, { who: 'Tester', botId: 'c', text: `闲聊 ${i}` })
  host.emit('gc', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } } })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.askedBy, post.source.failed?.code], ['a', 'RATE_LIMIT'])
  host.round('c9', post)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Writer finished the work you asked for')
  assert.equal(count(text(wake), 'R1-WRITER'), 1)
  assert.ok(text(wake).includes(RESULTS))
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

test('an early member result in a parallel batch is logged directly and carried in the single final wake', async (t) => {
  const { host } = await batchInBackground(t)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', 'R1-WRITER：日志结论是缺环境变量 FOO。')
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('R1-WRITER'))
  assert.equal(host.agentOf('r1').calls.length, 0)
  assert.equal(host.agentOf('ga').calls.length, 1)
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', 'R2-TESTER：测试全过。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const last = host.takePost()
  host.round('c9', last)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Writer and Tester finished the work you asked for')
  assert.equal(count(text(wake), 'R1-WRITER'), 1)
  assert.equal(count(text(wake), 'R2-TESTER'), 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

test('a wake reads a long result that left the room\'s log whole', async (t) => {
  const { host } = await resultBeforeLongWait(t, 70, '长'.repeat(5000))
  await writerFinishes(host)
  const prompt = text(host.agentOf('ga').calls[1])
  assert.ok(prompt.includes(`Tester: ${'长'.repeat(5000)}`))
  assert.ok(!prompt.includes('was not kept'))
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

// A member that gave up its place in the round (it waits for an approval) works for the
// call it answers once it goes on, though no round waits for it any more.
test('work a member does after it gave up its place in the round still counts for its batch', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('检查文档和测试'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '检查文档' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '检查测试' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.begin('gc')
  rt.yieldRoomTurn('gb')
  await settle(() => [...rt.roomProgress.values()].some(round => round.slots.some(slot => slot.id === 'b' && slot.status === 'waiting-approval')))
  workStep(host, 'gb', 'k1')
  host.finish('gb', '文档已改完。')
  await settle(() => rt.roomOf('r1').log.some(line => line.who === 'Writer'))
  assert.equal(host.agentOf('ga').calls.length, 1, 'Chief waits for Tester')
  host.finish('gc', '测试没有问题。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Writer and Tester finished the work you asked for')
  assert.match(text(wake), /Writer: 文档已改完。/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(first)
})

test('explicit calls from two Bots to the same member each settle independently for their own caller', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief @Tester 各自给 Writer 安排一件事'))
  await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '做甲' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gc')
  await host.tool('delegate_work', { to: 'Writer', goal: '说说你的想法' }, 'gc')
  host.finish('gc', '[PASS]')
  await settle(() => [...rt.roomProgress.values()].some(round => round.slots.filter(slot => slot.id === 'b').length === 2))
  host.begin('gb')
  workStep(host, 'gb', 'k1')
  host.finish('gb', '甲做完了。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.equal(host.agentOf('gc').calls.length, 1, 'Tester is not woken for Chief\'s call')
  host.begin('ga')
  host.finish('ga', '[PASS]')
  // Tester's explicit delegate_work call also returns its answer to Tester.
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '我觉得可以。')
  await settle(() => host.agentOf('gc').calls.length === 2)
  assert.equal(host.agentOf('ga').calls.length, 2, 'Chief is not woken for Tester\'s call')
  host.begin('gc')
  host.finish('gc', '[PASS]')
  await waitRound(first)
  assert.equal(rt.roomBatchPending('r1'), false)
})

test('a batch wake says which member finished with no closing message of its own', async (t) => {
  const { host, relay } = await batchInBackground(t)
  // Writer reports in a step line and ends with nothing more to say.
  host.emit('gb', 'tool/result', { callId: 'k1' })
  step(host, 'gb', 'R1-WRITER：日志结论是缺环境变量 FOO。', 'p1')
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('R1-WRITER'))
  host.emit('gb', 'tool/result', { callId: 'p1' })
  host.finish('gb', '[PASS]')
  for (let i = 0; i < 30; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('ga').calls.length, 1, 'Tester is still at work')
  host.emit('gc', 'tool/result', { callId: 'k2' })
  host.finish('gc', 'R2-TESTER：测试全过。')
  await relay()
  await settle(() => host.agentOf('ga').calls.length === 2)
  const wake = host.agentOf('ga').calls[1]
  assert.equal(wakeNote(wake), 'Writer and Tester finished the work you asked for')
  assert.ok(text(wake).includes('Finished without a closing message: Writer.'))
  assert.ok(!text(wake).includes('Finished without a closing message: Writer and'))
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

// #977: a final reply that announces work while no tool, job or subagent runs is marked
// for the reader, and a local file it links to is checked. Nothing is retried or reworded.
test('a reply announcing work with nothing running is marked, with its missing linked file (#977)', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 导出报告'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  const missing = join(tmpdir(), `ds-bot-977-${process.pid}-${Date.now()}`, 'report.pptx')
  const long = `正在导出报告到 [report.pptx](<${missing}>)，稍后汇报。${'背景：这一页要沿用上一版的样式和图表。'.repeat(12)}`
  host.finish('gb', long)
  await waitRound(first)
  const reply = first().replies.find(row => row.name === 'Writer')
  assert.deepEqual(reply.claims, { missingFiles: [missing], inProgress: true })
  assert.equal(host.agentOf('gb').calls.length, 1, 'nothing is retried')
})

// A member that started real work or handed work to a peer is not marked, and an existing file in a spaced folder passes.
test('work that did run, a peer handoff and an existing file in a spaced folder carry no marker (#977)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-977-file-'))
  const spaced = join(root, 'DS Bot')
  mkdirSync(spaced, { recursive: true })
  const done = join(spaced, 'report.pptx')
  writeFileSync(done, 'x')
  const host = await start(t, { workDir: spaced })
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const first = host.round('c1', host.say('@Chief 导出报告'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '请先导出初稿' }, 'ga')
  host.finish('ga', '已交给 Writer，我稍后汇报。')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '正在导出报告到 [report.pptx](report.pptx)，稍后汇报。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(first)
  for (const reply of first().replies) assert.equal(reply.claims, undefined)
})

// #977 review: the check must use the Session's own folder, the one its header reports
// or DS Bot gave it. A group's folder outranks the member's own, and neither is the team
// folder the old code fell back to.
test('a relative file link is checked in the group folder (#977)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-977-room-'))
  const group = join(root, 'group')
  const member = join(root, 'member')
  mkdirSync(join(group, 'out'), { recursive: true })
  mkdirSync(member, { recursive: true })
  writeFileSync(join(group, 'out', 'report.pptx'), 'x')
  const host = await start(t, { workDir: group }, {}, {}, { b: { workDir: member } })
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const first = host.round('c1', host.say('@Writer 导出报告'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '报告已导出到 [report.pptx](./out/report.pptx)。')
  await waitRound(first)
  const reply = first().replies.find(row => row.name === 'Writer')
  assert.equal(reply.claims, undefined)
})

test('a relative file link is checked in the member\'s own folder (#977)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-977-member-'))
  const member = join(root, 'member')
  mkdirSync(join(member, 'out'), { recursive: true })
  writeFileSync(join(member, 'out', 'report.pptx'), 'x')
  const host = await start(t, {}, {}, {}, { b: { workDir: member } })
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const first = host.round('c1', host.say('@Writer 导出报告'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '报告已导出到 [report.pptx](./out/report.pptx)。')
  await waitRound(first)
  const reply = first().replies.find(row => row.name === 'Writer')
  assert.equal(reply.claims, undefined)
})

test('a late reply and post_to_group keep missing-file claims when opening a group round', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-977-post-'))
  const host = await start(t, {}, {}, {}, { a: { workDir: root } })
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const missing = join(host.home, 'missing-report.md')
  await rt.lateRoomReply('gb', {}, `Report is at [missing-report.md](<${missing}>).`)
  const post = host.takePost()
  assert.deepEqual(post.source.claims, { missingFiles: [missing] })
  const relay = host.round('claims-late', post)
  await waitRound(relay)
  const record = logLines(host).find(line => line.text?.includes('missing-report.md'))
  assert.deepEqual(record.claims, { missingFiles: [missing] })
  assert.equal(record.session, true)

  const postedMissing = join(root, 'gone.md').replace(/\\/g, '/')
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 请看 [gone.md](./gone.md)' }, 'a', { agent: { id: 'a', session: { header: { cwd: root } } } })
  const fromTool = host.takePost()
  assert.deepEqual(fromTool.source.claims, { missingFiles: [postedMissing] })
})

// Codex on the change line: a late turn that changed files and ended with [PASS] used to
// read the summary and then post nothing on either return path. Its completion line now
// carries the change card; a late pass that changed nothing still posts nothing.
test('a late pass that changed files posts its completion line', async (t) => {
  const host = await start(t)
  const changes = { sessionId: 'gb', seq: 12, turn: 3, total: 1, added: 2, deleted: 0, files: [{ path: 'late.md', added: 2, deleted: 0 }] }
  rt.turnChanges = async () => changes
  await rt.lateRoomReply('gb', {}, '[PASS]', { toolCount: 1 })
  const post = host.takePost()
  assert.equal(post.source.done, true)
  assert.deepEqual(post.source.changes, changes)
  const relay = host.round('late-pass', post)
  await waitRound(relay)
  const rows = rt.groupRows('r1', 1, Number.MAX_SAFE_INTEGER)
  assert.deepEqual(rows.find(row => row.kind === 'done')?.changes, changes)
})

test('a late pass that changed nothing posts nothing', async (t) => {
  const host = await start(t)
  rt.turnChanges = async () => undefined
  await rt.lateRoomReply('gb', {}, '[PASS]', { toolCount: 1 })
  assert.equal(host.agentOf('r1').calls.length, 0)
})

test('the first completed member of a parallel batch keeps its file claim', async (t) => {
  const { host } = await batchInBackground(t)
  const missing = join(host.home, 'missing-report.md')
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', `Report is at [missing-report.md](<${missing}>).`)
  await waitSavedLog(host, line => line.botId === 'b' && line.text.includes('missing-report.md'))
  const line = logLines(host).find(entry => entry.botId === 'b' && entry.text.includes('missing-report.md'))
  assert.deepEqual(line.claims, { missingFiles: [missing] })
  assert.deepEqual(host.agentOf('r1').calls, [], 'does not wake caller before sibling finishes')
})

// A room call is persisted in SQLite (`coordDb`), so who still owes whom survives a restart.
test('a call batch is saved with the team while its member works', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '整理文档' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  const saved = activeCallWorks('r1')
  assert.deepEqual(saved.map(w => [w.roomId, w.meta?.callerBotId, w.botId, w.status]), [['r1', 'a', 'b', 'running']])
  host.finish('gb', '文档好了')
})

// After a restart, a member that does not pick its work up again never answers: the call
// settles without it, and the Bot that asked is woken once with the result that came.
test('after a restart a batch whose last member is gone wakes the caller with the results it has', async (t) => {
  const log = [{ seq: 1, who: 'User', text: '@Chief 安排' }, { seq: 2, who: 'Chief', botId: 'a', text: '@Writer @Tester 各做一半' }, { seq: 3, who: 'Tester', botId: 'c', text: 'TESTER-RESULT：测试全过。' }]
  const host = await start(t, { log, seq: 3, shown: 3 })
  const room = rt.roomOf('r1')
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  const testerChild = opened.children.find(ch => ch.peer.id === 'c')
  rt.coordDb.updateApiMeta(opened.parentWork.workId, () => ({ done: ['Tester'], doneIds: ['c'], results: [{ name: 'Tester', botId: 'c', seq: 3 }], worked: true }))
  rt.coordDb.settleWork({ workId: testerChild.work.workId, outcome: 'done', force: true, summary: 'TESTER-RESULT：测试全过。', resultRef: 'G3' })
  await rt.settleRoomBatches()
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.role, post.source.done, post.source.askedBy, post.source.batch], ['post', true, 'a', opened.parentWork.workId])
  host.round('c1', post)
  await settle(() => host.agentOf('ga').calls.length === 1)
  const wake = text(host.agentOf('ga').calls[0])
  assert.match(wake, /Tester finished the work you asked for/)
  assert.match(wake, /TESTER-RESULT/)
  assert.equal(host.agentOf('gb').calls.length, 0)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => activeRoomWorks('r1').length === 0)
})

test('after a restart a batch nobody finished is dropped without waking anyone', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  await rt.settleRoomBatches()
  await settle(() => activeRoomWorks('r1').length === 0)
  assert.equal(host.agentOf('r1').calls.length, 0)
})

// The round runs in DS Bot, not inside the group_relay call: the call returns at once, so
// the group's Session is free and DSH cuts nothing short.
test('the relay call returns at once and the round goes on without it', async (t) => {
  const host = await start(t)
  host.emit('r1', 'user/message', host.say('@Writer 整理文档'))
  const value = await host.tool('group_relay', {}, 'r1', { callId: 'c1', signal: new AbortController().signal })
  assert.deepEqual(Object.keys(JSON.parse(value)), ['from', 'anchor'])
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.equal([...rt.roomProgress.values()].filter(round => round.roomId === 'r1').length, 1)
  host.begin('gb')
  host.finish('gb', '整理好了。')
  await settle(() => rt.roomRounds('r1').length === 0)
  const { from } = JSON.parse(value)
  assert.deepEqual(rt.groupRows('r1', from).map(row => row.text), ['整理好了。'])
})

// A message the user sends while a round runs joins that round; what is said after it
// shows under it.
test('a message sent while a round runs joins it, and the rows after it show under it', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief 安排一下'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const second = host.round('c2', host.say('@Writer 你也看看'))
  // One round in the group: the second message called Writer in it.
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.equal([...rt.roomProgress.values()].filter(round => round.roomId === 'r1').length, 1)
  host.begin('gb')
  assert.equal(rt.groupActivityContext(rt.roomOf('r1'), 'gb', 1).trigger, '@Writer 你也看看')
  host.finish('gb', '我看过了。')
  host.finish('ga', '安排好了。')
  await settle(() => first() !== undefined && second() !== undefined)
  assert.deepEqual(first().replies, [])
  assert.deepEqual(second().replies.map(row => [row.name, row.text]), [['Writer', '我看过了。'], ['Chief', '安排好了。']])
  assert.deepEqual(logLines(host).map(line => line.who), ['User', 'User', 'Writer', 'Chief'])
})

// A post that waits for the next round (a goal post, an image, the greeting) does not
// start one after the user stopped the group: it goes with the group's next message.
test('a post waiting for the next round does not start one after the user stops the group', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer 整理一下'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  assert.equal((await host.call('goal-draft', { roomId: 'r1', text: 'Ship v1' })).ok, true)
  const at = host.agentOf('r1').calls.findIndex(call => call.source?.role === 'goal')
  const [draft] = host.agentOf('r1').calls.splice(at, 1)
  host.round('c2', { content: draft.content, source: draft.source })
  await settle(() => true)
  rt.stopRoomRound('r1')
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await waitRound(first)
  assert.equal(host.agentOf('ga').calls.length, 0, 'nothing started after the stop')
  assert.equal(rt.roomActive('r1'), false)
  // The group's next message takes the draft with it: the admin is called for the goal.
  host.round('c3', host.say('继续'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  assert.match(text(host.agentOf('ga').calls[0]), /The user wants this group to reach a goal: Ship v1/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
})

// While a round finishes (goal check, save), the group is still taken: a message that comes
// in then opens the next round once this one is done, never a second round beside it.
test('a message that comes in while a round finishes waits for it, and no two rounds run', async (t) => {
  const host = await start(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const drive = rt.goalDrive
  rt.goalDrive = async (...args) => { await gate; return drive?.(...args) }
  const first = host.round('c1', host.say('@Writer 写一句'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '写好了。')
  await settle(() => rt.roomActive('r1') && [...rt.roomProgress.values()].every(round => round.roomId !== 'r1'))
  const second = host.round('c2', host.say('@Tester 看一下'))
  await settle(() => true)
  assert.equal(host.agentOf('gc').calls.length, 0, 'the finishing round still holds the group')
  release()
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.ok([...rt.roomProgress.values()].filter(round => round.roomId === 'r1').length <= 1)
  host.begin('gc')
  host.finish('gc', '看过了。')
  await settle(() => first() !== undefined && second() !== undefined)
  assert.deepEqual(second().replies.map(row => row.text), ['看过了。'])
})

// Two calls with nothing said between them start at the same seq: each shows only its own rows.
test('two calls that start at the same seq each show only their own rows', async (t) => {
  await start(t)
  rt.ledger.append('group-r1', { event: 'anchor', id: 'one', from: 1, time: 1 })
  rt.ledger.append('group-r1', { event: 'anchor', id: 'two', from: 1, time: 2 })
  rt.logRoom(rt.roomOf('r1'), { who: 'Writer', botId: 'b', text: '回答第二次' })
  assert.deepEqual(rt.groupRows('r1', 1, undefined, 'one'), [])
  assert.deepEqual(rt.groupRows('r1', 1, undefined, 'two').map(row => row.text), ['回答第二次'])
})

// The newest cell is read every second only while the group works.
test('the rows of the newest call say whether the group is still at work', async (t) => {
  const host = await start(t)
  host.emit('r1', 'user/message', host.say('@Writer 写一句'))
  const { from, anchor } = JSON.parse(await host.tool('group_relay', {}, 'r1', { callId: 'c1', signal: new AbortController().signal }))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const busy = (await host.call('group-rows', { roomId: 'r1', from, anchor })).value
  assert.deepEqual([busy.open, busy.active], [true, true])
  host.begin('gb')
  host.finish('gb', '写好了。')
  await settle(() => rt.roomRounds('r1').length === 0)
  const quiet = (await host.call('group-rows', { roomId: 'r1', from, anchor })).value
  assert.deepEqual([quiet.open, quiet.active, quiet.rows.map(row => row.text)], [true, false, ['写好了。']])
})

// The member that finished was renamed before the restart: its result still wakes the
// Bot that asked when the missing sibling exits at startup.
test('after a restart a batch whose finished member was renamed still wakes the caller', async (t) => {
  const log = [{ seq: 1, who: 'User', text: '@Chief 安排' }, { seq: 2, who: 'Chief', botId: 'a', text: '@Writer @Tester 各做一半' }, { seq: 3, who: 'Tester', botId: 'c', text: 'TESTER-RESULT：测试全过。' }]
  const host = await start(t, { log, seq: 3 })
  const room = rt.roomOf('r1')
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  const childC = opened.children.find(child => child.peer.id === 'c')
  rt.coordDb.updateApiMeta(opened.parentWork.workId, () => ({
    done: ['Tester'],
    doneIds: ['c'],
    results: [{ name: 'Tester', botId: 'c', seq: 3 }],
    worked: true,
  }))
  rt.coordDb.settleWork({ workId: childC.work.workId, outcome: 'done', force: true, summary: 'TESTER-RESULT：测试全过。', resultRef: 'G3' })
  rt.botOf('c').name = 'QA'
  await rt.settleRoomBatches()
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.deepEqual([post.source.done, post.source.askedBy], [true, 'a'])
  const done = host.round('c-renamed', post)
  await settle(() => host.agentOf('ga').calls.length === 1)
  assert.match(text(host.agentOf('ga').calls[0]), /TESTER-RESULT/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(done)
  assert.deepEqual(activeRoomWorks('r1'), [])
})

async function seedQueuedDelegation(t) {
  let host
  host = await start(t, {}, { agents: { get: id => host?.agentOf(id) } })
  const room = rt.roomOf('r1')
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  const childB = opened.children[0].work
  const deliveryKey = 'dk-queued-b'
  rt.coordDb.recordDirectDeliveryAttempt({
    workId: childB.workId,
    idempotencyKey: deliveryKey,
    sessionId: 'gb',
  })
  const gbAgent = host.agentOf('gb')
  gbAgent.session.snapshotEvents = () => []
  gbAgent.inbox.nextTurn.push({
    id: 'parked-gb-1',
    content: [{ type: 'text', text: '整理文档' }],
    source: {
      kind: 'ds-bot',
      role: 'room',
      roomId: 'r1',
      askedBy: 'a',
      workId: childB.workId,
      exchangeId: 'x-queued',
      idempotencyKey: deliveryKey,
    },
  })
  return { host, workId: childB.workId, deliveryKey }
}

async function recoverQueuedDelegation(t) {
  const seeded = await seedQueuedDelegation(t)
  await rt.settleRoomBatches()
  await settle(() => seeded.host.agentOf('gb').calls.length === 1)
  return seeded
}

// A member whose work a restart left queued in DSH inbox is adopted rather than dropped,
// so the call work keeps waiting for it without waking the caller early.
test('after a restart a member whose pick-up is still queued keeps its batch waiting', async (t) => {
  const { host } = await recoverQueuedDelegation(t)
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(activeCallWorks('r1').map(w => w.botId), ['b'])
  assert.equal(host.agentOf('r1').calls.length, 0, 'the caller is not woken before the member answers')
})

for (const end of ['yielded', 'early answer before completion']) test(`a worker can ask back during an adopted original group delegation (${end})`, async (t) => {
  const { host, workId } = await recoverQueuedDelegation(t)
  host.begin('gb')
  assert.match(await host.tool('ask_back', { question: 'Which docs should I check?' }, 'gb'), /Your turn is paused/)
  await settle(() => host.agentOf('ga').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('ga')), /Which docs should I check\?/)
  if (end === 'yielded') host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  await host.tool('answer_work', { work_id: workId, answer: 'Check the setup guide.' }, 'ga')
  host.finish('ga', '[PASS]')
  if (end !== 'yielded') {
    assert.equal(host.agentOf('gb').inbox.nextTurn.length, 0)
    host.finish('gb', 'I have gathered the guides.')
  }
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 1)
  assert.match(text(host.begin('gb')), /Check the setup guide\./)
  host.finish('gb', 'The setup guide is correct.')
  await settle(() => rt.coordDb.getWork(workId)?.status === 'done')
})

for (const phase of ['delivery lookup', 'agent hydration']) test(`startup does not wake a queued delegation stopped during ${phase}`, async (t) => {
  const { host, workId, deliveryKey } = await seedQueuedDelegation(t)
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: gate, resolve: release } = Promise.withResolvers()
  const queryDeliveryStatus = rt.queryDeliveryStatus
  rt.queryDeliveryStatus = async (sid, query, opts) => {
    const delivery = await queryDeliveryStatus(sid, query, opts)
    if (phase === 'delivery lookup' && sid === 'gb' && query.idempotencyKey === deliveryKey) {
      assert.equal(delivery.status, 'queued')
      enter()
      await gate
    }
    return delivery
  }
  const resolveAgent = rt.resolveAgent
  rt.resolveAgent = async (sid, ...args) => {
    if (phase === 'agent hydration' && sid === 'gb') {
      enter()
      await gate
    }
    return resolveAgent(sid, ...args)
  }

  const recovery = rt.settleRoomBatches()
  try {
    await Promise.race([entered, recovery.then(() => assert.fail('recovery did not reach the race window'))])
    assert.equal(await rt.stopRoomWork('r1'), true)
    assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
    assert.equal(host.agentOf('gb').inbox.nextTurn.length, 1, 'the stopped delivery is still parked')
  } finally {
    release()
    await recovery
  }
  assert.equal(host.agentOf('gb').calls.length, 0, 'recovery must not wake a stopped delegation')
})

// Stop all while a round finishes: what waited on it does not start once it is done.
test('stopping a group while its round finishes starts nothing afterwards', async (t) => {
  const host = await start(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const drive = rt.goalDrive
  rt.goalDrive = async (...args) => { await gate; return drive?.(...args) }
  const first = host.round('c1', host.say('@Writer 写一句'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '写好了。')
  await settle(() => rt.roomActive('r1') && [...rt.roomProgress.values()].every(round => round.roomId !== 'r1'))
  host.round('c2', host.say('@Tester 看一下'))
  await settle(() => true)
  assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).value, true)
  release()
  await settle(() => first() !== undefined && !rt.roomActive('r1'))
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('gc').calls.length, 0, 'nothing started after the stop')
})

test('post_to_group defaults to reporting back once finished, and report_back false opts out', async (t) => {
  const host = await start(t)
  const postedDefault = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 快速核对一下' }, 'a')
  assert.match(postedDefault, /final outcome also comes back to you/)
  const first = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '核对完毕，一切正常。')
  await waitRound(first)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /Writer: 核对完毕，一切正常。/)

  const postedQuiet = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 仅通知', report_back: false }, 'a')
  assert.match(postedQuiet, /nothing comes back to you/)
  const second = host.round('c2', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '收到通知。')
  await waitRound(second)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 1, 'report_back false sends nothing back to the caller')
})

test('post_to_group from Chief outside a group waits across >15s parallel work, batch wake, and admin summary', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c', 'd'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc', d: 'ld' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab }, { d: { id: 'd', name: 'Reviewer', role: 'Review', sessionId: 'd', createdAt: 4 } })
  // Chief ('a') is NOT in Lab; Lead ('b') is admin, Tester ('c') and Reviewer ('d') are members.
  await host.tool('post_to_group', { group: 'Lab', intent: 'request', message: '完成重构并验证' }, 'a')
  const opening = host.agentOf('r2').calls.shift()
  const round1 = host.round('l1', { content: opening.content, source: opening.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 1)
  host.begin('lb')
  await host.tool('delegate_work', { to: 'Tester', goal: '跑测试' }, 'lb')
  await host.tool('delegate_work', { to: 'Reviewer', goal: '做代码审查' }, 'lb')
  host.finish('lb', '[PASS]')
  await settle(() => host.agentOf('lc').calls.length === 1 && host.agentOf('ld').calls.length === 1)
  host.begin('lc')
  host.begin('ld')
  host.emit('lc', 'tool/call', { callId: 'tc1', name: 'pwsh', arguments: '{}' })
  host.emit('ld', 'tool/call', { callId: 'td1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(round1)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 0, 'must not cut off Chief while members are still working past 15s')

  // Tester finishes first (logged directly to r2 while Reviewer still works, no r2 wake relay yet).
  host.emit('lc', 'tool/result', { callId: 'tc1' })
  host.finish('lc', '测试全绿（128/128）。')
  await settle(() => rt.roomOf('r2').log.some(line => line.text.includes('测试全绿')))
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('r2').calls.length, 0, 'early sibling must not post a wake relay while Reviewer is still pending')
  assert.equal(host.agentOf('a').calls.length, 0, 'must still wait while Reviewer and admin batch are pending')

  // Reviewer finishes second -> wakes admin Lead -> Lead posts final summary.
  host.emit('ld', 'tool/result', { callId: 'td1' })
  host.finish('ld', '审查通过，无阻断问题。')
  await settle(() => host.agentOf('r2').calls.length === 1)
  const post3 = host.agentOf('r2').calls.shift()
  const round3 = host.round('l3', { content: post3.content, source: post3.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 2)
  host.begin('lb')
  host.finish('lb', '全部验收通过：测试 128/128 且代码审查无阻断问题，可以交付。')
  await waitRound(round3)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /\[Group chat "Lab" · replies to your post\]/)
  assert.match(report, /Tester: 测试全绿（128\/128）。/)
  assert.match(report, /Reviewer: 审查通过，无阻断问题。/)
  assert.match(report, /Writer: 全部验收通过：测试 128\/128 且代码审查无阻断问题，可以交付。/)
  assert.deepEqual(activeRoomReports('r2'), [])
})

test('post_to_group directly naming a member when Chief is outside the group still reports the late reply', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  await host.tool('post_to_group', { group: 'Lab', message: '@Tester 查一下报错日志' }, 'a')
  const opening = host.agentOf('r2').calls.shift()
  const round1 = host.round('l1', { content: opening.content, source: opening.source }, 'r2')
  await settle(() => host.agentOf('lc').calls.length === 1)
  host.begin('lc')
  host.emit('lc', 'tool/call', { callId: 'tc1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(round1)
  assert.equal(host.agentOf('a').calls.length, 0)

  host.emit('lc', 'tool/result', { callId: 'tc1' })
  host.finish('lc', '日志定位完成：缺少 API_URL 环境变量。')
  await settle(() => host.agentOf('r2').calls.length === 1)
  const post2 = host.agentOf('r2').calls.shift()
  const round2 = host.round('l2', { content: post2.content, source: post2.source }, 'r2')
  await waitRound(round2)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /Tester: 日志定位完成：缺少 API_URL 环境变量。/)
  assert.deepEqual(activeRoomReports('r2'), [])
})

test('stopping or restarting a group settles pending roomReports instead of hanging', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // 1) Stop settles pending report with stopped note.
  const host1 = await start(t)
  await host1.tool('post_to_group', { group: 'Ops', message: '@Writer 跑长任务' }, 'a')
  const r1 = host1.round('c1', host1.takePost())
  await settle(() => host1.agentOf('gb').calls.length === 1)
  host1.begin('gb')
  host1.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(r1)
  assert.equal(host1.agentOf('a').calls.length, 0)
  await host1.call('stop-room-work', { roomId: 'r1' })
  host1.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await settle(() => host1.agentOf('a').calls.length === 1)
  assert.match(text(host1.agentOf('a').calls[0]), /stopped before finishing/)

  // 2) Restart reconciliation settles persisted tracking report with logged replies.
  const log = [{ seq: 1, who: 'Chief', botId: 'a', text: '@Writer 查一下', session: true }, { seq: 2, who: 'Writer', botId: 'b', text: '重启前已写好的结论。' }]
  const host3 = await start(t, { log, seq: 2 })
  rt.openRoomReportCall(rt.roomOf('r1'), { id: 'rep1', botId: 'a', name: 'Chief', status: 'tracking', fromSeq: 2 })
  await rt.settleRoomReports(undefined, { startup: true })
  await settle(() => host3.agentOf('a').calls.length === 1)
  assert.match(text(host3.agentOf('a').calls[0]), /Writer: 重启前已写好的结论。/)
  assert.deepEqual(activeRoomReports('r1'), [])

  // 3) Restart reconciliation of a persisted queued report reports never-started and never dumps seq 1..N history.
  const oldLog = [
    { seq: 1, who: 'User', text: '旧问题' },
    { seq: 2, who: 'Writer', botId: 'b', text: '不该泄露的旧历史回答。' },
  ]
  const host4 = await start(t, { log: oldLog, seq: 2 })
  rt.openRoomReportCall(rt.roomOf('r1'), { id: 'repQ', botId: 'a', name: 'Chief', status: 'queued' })
  await rt.settleRoomReports(undefined, { startup: true })
  await settle(() => host4.agentOf('a').calls.length === 1)
  const queuedMsg = text(host4.agentOf('a').calls[0])
  assert.match(queuedMsg, /did not start before DS Bot restarted/)
  assert.doesNotMatch(queuedMsg, /不该泄露的旧历史回答/)
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('deleting a group settles pending roomReports with deleted notice instead of empty result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host2 = await start(t)
  await host2.tool('post_to_group', { group: 'Ops', message: '@Writer 跑另一个长任务' }, 'a')
  const r2 = host2.round('c1', host2.takePost())
  await settle(() => host2.agentOf('gb').calls.length === 1)
  host2.begin('gb')
  host2.emit('gb', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(r2)
  assert.equal(host2.agentOf('a').calls.length, 0)
  assert.equal((await host2.call('delete-room', { id: 'r1' })).ok, true)
  await settle(() => host2.agentOf('a').calls.length === 1)
  assert.match(text(host2.agentOf('a').calls[0]), /was deleted before it finished/)
})

test('ordinary member post_to_group without @mention stays quiet and rejects report_back: true (#1894)', async (t) => {
  const host = await start(t)
  const quiet = await host.tool('post_to_group', { group: 'Ops', message: '同步一下进展，无需回复' }, 'b')
  assert.match(quiet, /Nobody answers it/)
  assert.deepEqual(activeRoomReports('r1'), [])
  host.agentOf('r1').calls.length = 0
  const refused = await host.tool('post_to_group', { group: 'Ops', message: '同步一下进展', report_back: true }, 'b')
  assert.match(refused, /Nobody would answer/)
  assert.equal(host.agentOf('r1').calls.length, 0, 'refused report_back: true post must not be posted')
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('stop-room-work with active group_goal and queued report settles cleanly without hanging (#1894)', async (t) => {
  const host = await start(t)
  const oneStage = [{ title: 'Ship', acceptance: 'green', tasks: [{ bot: 'Writer', task: 'build' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Ship v3', objective: 'Deliver', acceptance: 'green', stages: oneStage }, 'ga'), /Started\./)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 帮我跑一下' }, 'a')
  const queuedReports = activeRoomReports('r1')
  assert.equal(queuedReports.length, 1)
  assert.equal(queuedReports[0].apiMeta?.status ?? queuedReports[0].meta?.status, 'queued')

  // Stopping the group via channel endpoint sets goal.idle and settles even queued reports.
  assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).ok, true)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /stopped before your post started/)
  assert.equal(rt.roomOf('r1').goal.idle, true)
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('post_to_group when room has paused no-progress work reports paused instead of saying nobody replied (#1894)', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  rt.coordDb.pauseWork(opened.children[0].work.workId, { reason: 'no_progress', pauseChain: true })
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 收到，待命' }, 'a')
  const round = host.round('c-paused-report', host.takePost())
  await settle(() => host.agentOf('gc').calls.length === 1, SETTLE_MS, () => `gc called (calls=${host.agentOf('gc').calls.length})`)
  host.begin('gc')
  host.finish('gc', '[PASS]')
  await waitRound(round)
  await settle(() => host.agentOf('a').calls.length === 1, SETTLE_MS, () => `Chief notified with paused report (a.calls=${host.agentOf('a').calls.length}, reports=${activeRoomReports('r1').length})`)
  const msg = text(host.agentOf('a').calls[0])
  assert.match(msg, /Paused in "Ops"/)
  assert.doesNotMatch(msg, /Nobody replied/)
})

test('deleting a working group member settles pending roomReports cleanly (#1894)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 跑个耗时检查' }, 'a')
  const round = host.round('c1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(round)
  assert.equal(host.agentOf('a').calls.length, 0)

  assert.equal((await host.call('delete-bot', { id: 'b' })).ok, true)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('scoped mid-round post_to_group expands report.ids when called member starts a new round via delegate_work (#1894)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { host, first } = await busyRound(t)
  // Chief posts mid-round calling Tester ('c') -> scoped report with ids: ['c'].
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 核对并找同事复核' }, 'a')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k-c', name: 'pwsh', arguments: '{}' })
  // First round moves on past Writer + Tester; Writer finishes.
  host.finish('gb', 'Writer 完成无关任务。')
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  assert.equal(host.agentOf('a').calls.length, 0, 'scoped report must wait for Tester')

  // While no round is running, Tester delegates to Writer ('b') -> runRoundFrom expands report.ids!
  await host.tool('delegate_work', { to: 'Writer', goal: '帮我复核一下结果' }, 'gc')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const delegatePost = host.takePost()
  const round2 = host.round('c2', delegatePost)
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k-b2', name: 'pwsh', arguments: '{}' })
  // Round 2 moves on past Writer (>15s); Tester finishes while Writer is still working on the expanded call.
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(round2)
  host.emit('gc', 'tool/result', { callId: 'k-c' })
  host.finish('gc', '已交 Writer 复核。')
  await settle(() => rt.roomOf('r1').log.some(line => line.botId === 'c' && line.text.includes('已交 Writer 复核。')))
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 0, 'expanded scoped report must wait for Writer')

  host.emit('gb', 'tool/result', { callId: 'k-b2' })
  host.finish('gb', '复核通过，数据一致。')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const latePost = host.takePost()
  const round3 = host.round('c3', latePost)
  // Writer was called by Tester -> round3 wakes Tester with Writer's review.
  await settle(() => host.agentOf('gc').calls.length === 2)
  host.begin('gc')
  host.finish('gc', '收到复核结果，全部通过。')
  await waitRound(round3)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /Writer: 复核通过，数据一致。/)
  assert.match(report, /Tester: 收到复核结果，全部通过。/)
})

test('concurrent post_to_group posts do not leak the second opening post as a reply to the first (#1894)', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 第一个任务' }, 'a')
  const firstPost = host.takePost()
  const round = host.round('c1', firstPost)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  // Second post arrives while the first round is still running.
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 第二个并发任务', report_back: false }, 'a')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gb', '第一个任务完成。')
  host.finish('gc', '第二个任务完成。')
  await waitRound(round)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /Writer: 第一个任务完成。/)
  assert.doesNotMatch(report, /第二个并发任务/, 'second opening post must not appear as a reply to the first report')
})

test('roomRelayDiscarded ignores part-switch inbox moves and only settles genuine discards on the current room Session (#1894)', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const fireDiscarded = (sessionId, message) => {
    for (const listener of host.ctx.listeners.get('agent/inbox/discarded') ?? []) {
      listener({ agent: { id: sessionId, session: { id: sessionId } }, message })
    }
  }

  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 跑一下检查' }, 'a')
  const post = host.takePost()
  const reportId = post.source.reportId
  const savedOrigin = { connId: 'c1', chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' }
  rt.coordDb.updateApiMeta(`room-report:${reportId}`, prev => ({ ...prev, imOrigin: savedOrigin }))

  // 1) Room moved to a new part 'r1-p2'; old part 'r1' removing the forwarded inbox message must NOT settle or drop imOrigin.
  room.sessionId = 'r1-p2'
  fireDiscarded('r1', post)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 0, 'earlier-part inbox removal must not settle queued report')
  const r1Work = reportWork(reportId)
  assert.equal(r1Work?.apiMeta?.status ?? r1Work?.meta?.status, 'queued')
  assert.deepEqual(rt.roomReportImOrigin('r1'), savedOrigin)

  // 2) While room's own Session is marked switching, inbox discard must NOT settle either.
  rt.state.switching['r1-p2'] = { roomId: 'r1' }
  fireDiscarded('r1-p2', post)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 0, 'discard while room Session switches must not settle queued report')
  const r2Work = reportWork(reportId)
  assert.equal(r2Work?.apiMeta?.status ?? r2Work?.meta?.status, 'queued')
  delete rt.state.switching['r1-p2']

  // 3) Genuine discard on the current non-switching room Session settles the queued report cleanly.
  fireDiscarded('r1-p2', post)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /stopped before your post started/)
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('stop-room-work with active group_goal and idle tracking report preserves the stopped note (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const oneStage = [{ title: 'Ship', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  await host.tool('post_to_group', { group: 'Lab', intent: 'request', message: '开目标推进发布' }, 'a')
  const post = host.agentOf('r2').calls.shift()
  const round = host.round('c1', { content: post.content, source: post.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 1)
  host.begin('lb')
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Ship v4', objective: 'Deliver', acceptance: 'green', stages: oneStage }, 'lb'), /Started\./)
  host.finish('lb', '目标已启动，等待继续推进。')
  await waitRound(round)
  // Drain the goal-check nudge queued by goalDrive so only the active goal holds the tracking report open.
  const nudge = host.agentOf('r2').calls.shift()
  if (nudge?.source?.exchangeId) rt.roomRelayTaken('r2', nudge.source.exchangeId)
  assert.equal(host.agentOf('a').calls.length, 0, 'active goal holds tracking report open')

  // Stopping the group marks report.stopped BEFORE goalUserStopped triggers settleRoomReports.
  assert.equal((await host.call('stop-room-work', { roomId: 'r2' })).ok, true)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /stopped before finishing/)
  assert.deepEqual(activeRoomReports('r2'), [])
})

test('stop-room-work withdraws queued post_to_group relays while preserving deferred user images (#1894)', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const roomAgent = host.agentOf('r1')
  const origFollowup = roomAgent.followup.bind(roomAgent)
  let seq = 0
  roomAgent.inbox = {
    nextStep: [],
    nextTurn: [],
    remove(id) {
      for (const lane of [this.nextStep, this.nextTurn]) {
        const idx = lane.findIndex(item => item.id === id)
        if (idx !== -1) { lane.splice(idx, 1); return true }
      }
      return false
    },
  }
  roomAgent.followup = (message) => {
    const entry = { ...message, id: `rm${++seq}` }
    origFollowup(entry)
    roomAgent.inbox.nextTurn.push(entry)
  }

  // Start a running round and queue a user image message into laterPosts.
  const first = host.round('c1', host.say('@Writer 整理文档'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.round('c-img', {
    content: [
      { type: 'text', text: '@Tester 看这张截图' },
      { type: 'image', attachment: { attachmentId: 'img-1', mimeType: 'image/png', name: 'shot.png' } },
    ],
    source: { kind: 'user' },
  })
  await settle(() => true)
  // Also queue a post_to_group directly into the room's inbox (simulating a queued relay).
  const queuedPost = {
    content: [{ type: 'text', text: '[Group post from Chief]\n@Tester 不要再跑的任务' }],
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'ex-stop-1', reportId: 'rep-stop-1', reportBack: true, senderName: 'Chief', senderSessionId: 'a', roomId: 'r1' },
  }
  rt.openRoomReportCall(room, { id: 'rep-stop-1', botId: 'a', name: 'Chief', status: 'queued', fromSeq: 2 })
  rt.noteRoomRelayQueued('r1', 'ex-stop-1')
  roomAgent.followup(queuedPost)
  // Also seed an open room call work and queue a terminal wake relay that Stop All must clear.
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  roomAgent.followup({
    content: [{ type: 'text', text: '[Group post from Writer]\n迟到答复' }],
    source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'ex-batch-end', late: true, batch: opened.parentWork.workId, parentWorkId: opened.parentWork.workId, senderName: 'Writer', senderSessionId: 'b', roomId: 'r1' },
  })
  assert.equal(roomAgent.inbox.nextTurn.length, 2)

  // Stop All withdraws the queued Bot post and settles its report once, without dropping the user's screenshot.
  assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).ok, true)
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await waitRound(first)
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /stopped before your post started/)
  assert.equal(roomAgent.inbox.nextTurn.some(item => item.source?.exchangeId === 'ex-stop-1'), false, 'queued Bot relay must be withdrawn from room inbox')
  assert.deepEqual(activeRoomWorks('r1'), [], 'stop-room-work must close active call works')
  assert.deepEqual(activeRoomReports('r1'), [])

  // Even if the stopped relay was already claimed before removal, replaying it skips the stopped
  // Bot post while bringing back ONLY the preserved user screenshot from laterPosts!
  const replay = host.round('c-replay', queuedPost)
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.match(text(host.agentOf('gc').calls[0]), /看这张截图/)
  assert.doesNotMatch(text(host.agentOf('gc').calls[0]), /不要再跑的任务/)
  host.begin('gc')
  host.finish('gc', '看到截图了。')
  await waitRound(replay)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 1, 'cancelled Bot relay must not send a second report')
})

test('group background task delegating to its own group via post_to_group settles without self-deadlock (#1894)', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const writer = rt.botOf('b')
  writer.tasks = [{
    id: 'task-self-1',
    title: 'Prepare release',
    roomId: 'r1',
    from: 'gb',
    sessionId: 'bt-self-1',
    segments: [],
    status: 'running',
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }]
  rt.chatOwners.set('bt-self-1', 'b')
  rt.taskOwners.set('bt-self-1', { botId: 'b', taskId: 'task-self-1', roomId: 'r1' })
  rt.coordDb.createWork({
    workId: 'task:task-self-1',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:task-self-1',
    status: 'waiting',
    roomId: 'r1',
    sessionId: 'bt-self-1',
  })
  // Also simulate the realistic parent room call held open while Writer's background task runs.
  rt.openRoomCall(room, 'a', [rt.botOf('b')])

  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 帮我复核一下' }, 'bt-self-1')
  const post = host.takePost()
  assert.equal(reportWork(post.source.reportId)?.meta?.fromTaskId, 'task-self-1')
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '复核通过。')
  await waitRound(round)
  await settle(() => host.agentOf('bt-self-1').calls.length === 1)
  assert.match(text(host.agentOf('bt-self-1').calls[0]), /Tester: 复核通过。/)
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('post_to_group reports waiting-for-user-answer when a named member opens ask_user (#1894)', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 帮我确认发布版本' }, 'a')
  const post = host.takePost()
  const round = host.round('c1', post)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  // Writer opens a question card (waiting for user answer) and ends its turn.
  rt.state.questions.gb = { id: 'q-rel', prompt: '选择发布版本', options: ['v1', 'v2'], at: Date.now() }
  host.finish('gb', '请先选择发布版本。')
  await waitRound(round)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /Waiting for the user's answer in "Ops": Writer\./)
  assert.doesNotMatch(report, /Nobody replied/)
  assert.ok(rt.state.questions.gb !== undefined, 'question card remains open for user answer')
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('scoped mid-round post_to_group expands report.ids when called member delegates in the same round (#1894)', async (t) => {
  const { host, first } = await busyRound(t)
  // Chief posts mid-round calling Tester ('c') -> scoped report with ids: ['c'].
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 跑完测试并让 Chief 群内汇总' }, 'a')
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k-test', name: 'pwsh', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 'k-test' })
  // Tester delegates to Chief ('ga') inside the same round -> expandScopedReports adds 'a' to report.ids!
  await host.tool('delegate_work', { to: 'Chief', goal: '请基于测试结果做群内汇总' }, 'gc')
  host.finish('gc', '测试全部通过。')
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '群内总结：测试通过，可以合入。')
  await settle(() => host.agentOf('gc').calls.length === 2)
  host.begin('gc')
  host.finish('gc', '[PASS]')
  host.finish('gb', 'Writer 完成无关文档。')
  await waitRound(first)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /Tester: 测试全部通过。/)
  assert.match(report, /Chief: 群内总结：测试通过，可以合入。/)
  assert.doesNotMatch(report, /Writer 完成无关文档/)
})

test('startup settleRoomReports keeps queued reports still present in roomAgent.inbox and settles once after the round runs (#1894)', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const roomAgent = host.agentOf('r1')
  roomAgent.inbox = { nextStep: [], nextTurn: [] }
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 重载前排队的消息' }, 'a')
  const queuedPost = host.takePost()
  const reportId = queuedPost.source.reportId
  // Simulate plugin reload: in-memory queuedRelays was cleared, while DSH still holds the message in roomAgent.inbox.
  rt.roomRelayTaken('r1', queuedPost.source.exchangeId)
  roomAgent.inbox.nextTurn.push({ id: 'live-q1', ...queuedPost })

  // 1) Room has BOTH surviving report A (in roomAgent.inbox) AND vanished report B (not in inbox):
  //    startup must preserve A AND settle vanished B in the same pass without letting A hide B!
  rt.openRoomReportCall(room, { id: 'rep-vanished', botId: 'a', name: 'Chief', status: 'queued', fromSeq: 2 })
  await rt.settleRoomReports(undefined, { startup: true })
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /did not start before DS Bot restarted/, 'vanished sibling report must settle even while another relay survives in inbox')
  assert.equal(reportWork('rep-vanished'), undefined)
  const surviving = reportWork(reportId)
  assert.equal(surviving?.apiMeta?.status ?? surviving?.meta?.status, 'queued', 'surviving relay must stay queued')
  // Chief processes report 1 so its foreground claim releases before report 2 arrives.
  host.begin('a', host.agentOf('a').calls[0][1])
  host.finish('a', '[PASS]')

  // 2) Now DSH drains the inbox and runs the real round -> Chief receives the real reply for A once.
  roomAgent.inbox.nextTurn.length = 0
  const round = host.round('c-reload', queuedPost)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '重载后正常完成。')
  await waitRound(round)
  await settle(() => host.agentOf('a').calls.length === 2)
  assert.match(text(host.agentOf('a').calls[1]), /Writer: 重载后正常完成。/)
  assert.doesNotMatch(text(host.agentOf('a').calls[1]), /did not start before DS Bot restarted/)
  host.begin('a', host.agentOf('a').calls[1][1])
  host.finish('a', '[PASS]')

  // 3) Plugin reload AFTER user/message was already emitted (old plugin's roomInbox was lost):
  //    startup must NOT strand the report forever.
  roomAgent.status = 'running'
  roomAgent.session = {
    id: 'r1',
    snapshotEvents: () => [
      { type: 'turn/start', data: { turn: 5 } },
      { type: 'user/message', data: { source: { kind: 'bot', role: 'post', reportId: 'rep-after-um' } } },
    ],
  }
  rt.openRoomReportCall(room, { id: 'rep-after-um', botId: 'a', name: 'Chief', status: 'queued', fromSeq: 3 })
  await rt.settleRoomReports(undefined, { startup: true })
  await settle(() => host.agentOf('a').calls.length === 3)
  assert.match(text(host.agentOf('a').calls[2]), /did not start before DS Bot restarted/)
  assert.equal(reportWork('rep-after-um'), undefined)
  host.begin('a', host.agentOf('a').calls[2][1])
  host.finish('a', '[PASS]')

  // 4) Plugin reload DURING DSH preStep window (status: 'running', turn/start emitted, NO user/message yet):
  //    startup holds the report until the turn settles, then automatically re-checks via whenIdle().
  let releasePreStep
  roomAgent.status = 'running'
  roomAgent.session = {
    id: 'r1',
    snapshotEvents: () => [{ type: 'turn/start', data: { turn: 6 } }],
  }
  roomAgent.whenIdle = () => new Promise((resolve) => { releasePreStep = resolve })
  rt.openRoomReportCall(room, { id: 'rep-prestep', botId: 'a', name: 'Chief', status: 'queued', fromSeq: 3 })
  await rt.settleRoomReports(undefined, { startup: true })
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 3, 'preStep window must hold queued report until turn finishes')
  const preStepWork = reportWork('rep-prestep')
  assert.equal(preStepWork?.apiMeta?.status ?? preStepWork?.meta?.status, 'queued')

  // If the preStep turn belonged to something else and ends without claiming rep-prestep, whenIdle recheck settles it!
  roomAgent.status = 'idle'
  releasePreStep()
  await settle(() => host.agentOf('a').calls.length === 4)
  assert.match(text(host.agentOf('a').calls[3]), /did not start before DS Bot restarted/)
  assert.equal(reportWork('rep-prestep'), undefined)
})

test('stopping an individual working member via stopMemberWork reports stopped instead of nobody replied (#1894)', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 帮我跑长时间构建' }, 'a')
  const post = host.takePost()
  const round = host.round('c-stop-member', post)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')

  // User clicks Stop on Writer alone in Group Details before Writer writes any reply.
  assert.equal(await rt.stopMemberWork('r1', 'b'), true)
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await waitRound(round)
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /Stopped before finishing: Writer\./)
  assert.doesNotMatch(report, /Nobody replied/)
  assert.doesNotMatch(report, /Stayed silent: Writer/)
})

test('startup settleRoomReports does not re-insert a relay consumed while resolving another room (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const opsAgent = host.agentOf('r1')
  opsAgent.inbox = { nextStep: [], nextTurn: [] }
  const labAgent = host.agentOf('r2')
  labAgent.inbox = { nextStep: [], nextTurn: [] }

  // Queue a live post on r1 (Ops), then clear in-memory queuedRelays to simulate reload.
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 启动并发恢复测试' }, 'a')
  const opsPost = host.takePost()
  rt.roomRelayTaken('r1', opsPost.source.exchangeId)
  opsAgent.inbox.nextTurn.push({ id: 'live-ops-1', ...opsPost })

  // Add a second queued report on r2 (Lab) whose resolveAgent pauses mid-startup loop.
  rt.openRoomReportCall(rt.roomOf('r2'), { id: 'rep-lab-missing', botId: 'a', name: 'Chief', status: 'queued', fromSeq: 1 })
  let releaseLabResolve
  const origResolve = rt.resolveAgent
  rt.resolveAgent = async (sid) => {
    if (sid === 'r2') await new Promise((resolve) => { releaseLabResolve = resolve })
    return origResolve(sid)
  }

  const startupPromise = rt.settleRoomReports(undefined, { startup: true })
  await settle(() => releaseLabResolve !== undefined)

  // While startup awaits Lab's resolveAgent, Ops consumes its recovered relay and finishes its round!
  opsAgent.inbox.nextTurn.length = 0
  const opsRound = host.round('c-ops-race', opsPost)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '并发恢复后正常完成。')
  await waitRound(opsRound)
  await settle(() => host.agentOf('a').calls.length === 1)
  host.begin('a', host.agentOf('a').calls[0][1])
  host.finish('a', '[PASS]')

  // Now release Lab's resolveAgent and finish startup. Ops's report must NOT be blocked by a stale re-inserted relay!
  rt.resolveAgent = origResolve
  releaseLabResolve()
  await startupPromise
  await settle(() => host.agentOf('a').calls.length === 2)
  const texts = host.agentOf('a').calls.map(text)
  assert.ok(texts.some(msg => msg.includes('Writer: 并发恢复后正常完成。')), 'Ops report must settle cleanly instead of hanging on a stale re-inserted relay')
  assert.ok(texts.some(msg => msg.includes('did not start before DS Bot restarted')), 'Lab vanished report must still settle')
  assert.deepEqual(activeRoomReports(), [])
})

test('startup settleRoomReports preserves a queued report deferred into laterPosts during finalizing (#1894)', async (t) => {
  const host = await start(t)
  let releaseFinalizing
  const gate = new Promise((resolve) => { releaseFinalizing = resolve })
  const origDrive = rt.goalDrive
  rt.goalDrive = async (...args) => { await gate; return origDrive?.(...args) }

  // Run Round 1 and hold it in finalizing.
  const first = host.round('c-fin-1', host.say('@Writer 先完成第一轮'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '第一轮结束。')
  await settle(() => rt.roomActive('r1') && [...rt.roomProgress.values()].every(round => round.roomId !== 'r1'))

  // While r1 is finalizing, Chief posts with report_back: true and saved imOrigin, and group_relay moves it to laterPosts.
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 延迟进入下一轮的任务' }, 'a')
  const deferredPost = host.takePost()
  const reportId = deferredPost.source.reportId
  const savedOrigin = { connId: 'c1', chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' }
  rt.coordDb.updateApiMeta(`room-report:${reportId}`, prev => ({ ...prev, imOrigin: savedOrigin }))
  host.emit('r1', 'user/message', deferredPost)
  await host.tool('group_relay', {}, 'r1', { callId: 'c-fin-2', signal: new AbortController().signal })
  const deferredBefore = reportWork(reportId)
  assert.equal(deferredBefore?.apiMeta?.status ?? deferredBefore?.meta?.status, 'queued')

  // Startup reconciliation runs while the post sits in laterPosts -> must preserve report & imOrigin!
  await rt.settleRoomReports(undefined, { startup: true })
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 0, 'deferred post in laterPosts must not falsely fail as never-started')
  const deferredAfter = reportWork(reportId)
  assert.equal(deferredAfter?.apiMeta?.status ?? deferredAfter?.meta?.status, 'queued')
  assert.deepEqual(rt.roomReportImOrigin('r1'), savedOrigin)

  // Release finalizing -> Round 2 starts from laterPosts -> Tester answers -> Chief gets the real report!
  releaseFinalizing()
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '延迟任务已完成。')
  await settle(() => first() !== undefined && host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /Tester: 延迟任务已完成。/)
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('instant work tools record worked without 15s grace yield, while read_document yields past grace and bgRunning yields working', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // 1) group_todo (instant work tool): does NOT arm grace timer, DOES set worked, and wakes caller.
  {
    const host = await start(t)
    const first = host.round('c-inst', host.say('@Chief assign Writer'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: 'add the todo item' }, 'ga')
    host.finish('ga', '[PASS]')
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 'tc-todo', name: 'group_todo', arguments: '{}' })
    host.emit('gb', 'tool/result', { callId: 'tc-todo', name: 'group_todo', isError: false, content: [] })
    t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(first(), undefined, 'instant work tool must not arm the 15s grace timer')
    // Writer replies without naming @Chief -> Chief is woken in the same round!
    host.finish('gb', 'Added the todo item.')
    await settle(() => host.agentOf('ga').calls.length === 2)
    host.begin('ga')
    host.finish('ga', 'Got it, thanks.')
    await waitRound(first)
  }

  // 2) read_document (substantive non-instant work tool): DOES arm 15s grace timer and yields with working row.
  {
    const host = await start(t)
    const first = host.round('c-doc', host.say('@Writer read the spec'))
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 'tc-doc', name: 'read_document', arguments: '{}' })
    t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
    await waitRound(first)
    assert.ok(kinds(first()).some(([kind, who]) => kind === 'working' && who === 'Writer'), 'read_document must yield after grace')
  }

  // 3) bgRunning branch: member finishes with active DSH subagent and 0 direct tool events -> yields working.
  {
    const host = await start(t)
    const prevHasSubagents = rt.hasSubagents
    rt.hasSubagents = sid => sid === 'gb' || prevHasSubagents?.(sid) === true
    const first = host.round('c-bg', host.say('@Writer start background job'))
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.finish('gb', 'Background job is running.')
    await waitRound(first)
    assert.ok(kinds(first()).some(([kind, who]) => kind === 'working' && who === 'Writer'))
  }
})

test('hard-signal stagnation pauses and resumes cleanly, stopRoomWork clears paused calls, and acyclic 6-member chains have no hop cap', async (t) => {
  // 1) Hard-signal stagnation pauses after 3 identical zero-change checks, logs no_progress notice, and stopRoomWork clears paused works.
  {
    const host = await start(t)
    const r1 = rt.roomOf('r1')
    const opened = rt.openRoomCall(r1, 'a', [rt.botOf('b')])
    const childWork = opened.children[0].work
    for (let i = 0; i < 3; i += 1) {
      rt.checkRoomProgressStagnation(r1, childWork.workId, {
        callerId: 'a',
        calleeId: 'b',
        text: 'Still unchanged.',
      })
    }
    const pausedWork = rt.coordDb.getWork(childWork.workId)
    assert.equal(pausedWork?.status, 'paused')
    const notices = r1.log.filter(line => line.kind === 'notice' && line.reason === 'paused')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].cause, 'no_progress')
    assert.match(await host.tool('read_group_chat', { group: 'Ops' }, 'a'), /no measurable progress/)

    // stop-room-work stops paused works so they never resurrect.
    assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).ok, true)
    assert.deepEqual(activeRoomWorks('r1'), [])
  }

  // 2) All six members of an acyclic delegate_work chain get their own turn without a fixed hop cap.
  {
    const host = await start(t, {}, undefined, {}, { d: {} })
    const r1 = rt.roomOf('r1')
    rt.state.bots.e = { id: 'e', name: 'Editor', role: 'Edit', sessionId: 'e', createdAt: 5 }
    rt.state.bots.f = { id: 'f', name: 'QA', role: 'QA', sessionId: 'f', createdAt: 6 }
    r1.members.push('d', 'e', 'f')
    r1.sessions.d = 'gd'
    r1.sessions.e = 'ge'
    r1.sessions.f = 'gf'
    rt.groupOwners.set('gd', { botId: 'd', roomId: 'r1' })
    rt.groupOwners.set('ge', { botId: 'e', roomId: 'r1' })
    rt.groupOwners.set('gf', { botId: 'f', roomId: 'r1' })

    const first = host.round('c-zw', host.say('@Chief kick off the chain'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: 'handoff step one' }, 'ga')
    host.finish('ga', '[PASS]')
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    await host.tool('delegate_work', { to: 'Tester', goal: 'handoff step two' }, 'gb')
    host.finish('gb', '[PASS]')
    await settle(() => host.agentOf('gc').calls.length === 1)
    host.begin('gc')
    await host.tool('delegate_work', { to: 'Reviewer', goal: 'handoff step three' }, 'gc')
    host.finish('gc', '[PASS]')
    await settle(() => host.agentOf('gd').calls.length === 1)
    host.begin('gd')
    await host.tool('delegate_work', { to: 'Editor', goal: 'handoff step four' }, 'gd')
    host.finish('gd', '[PASS]')
    await settle(() => host.agentOf('ge').calls.length === 1)
    host.begin('ge')
    await host.tool('delegate_work', { to: 'QA', goal: 'please inspect the output' }, 'ge')
    host.finish('ge', '[PASS]')
    await settle(() => host.agentOf('gf').calls.length === 1)
    host.begin('gf')
    host.finish('gf', 'QA verified the output.')
    for (const sid of ['ge', 'gd', 'gc', 'gb', 'ga']) {
      await settle(() => host.agentOf(sid).calls.length === 2)
      host.begin(sid)
      host.finish(sid, `Summary from ${sid}.`)
    }
    await waitRound(first)
    assert.equal(host.agentOf('gf').calls.length, 1, 'acyclic chain must reach QA without fixed hop cap')
    assert.deepEqual(activeRoomWorks('r1'), [])
  }

  // 3) User message resumes paused SQLite calls from the same parent and wakes caller once after both finish.
  {
    const host = await start(t)
    const r1 = rt.roomOf('r1')
    const opened = rt.openRoomCall(r1, 'a', [rt.botOf('b'), rt.botOf('c')])
    for (const child of opened.children) {
      rt.coordDb.pauseWork(child.work.workId, { reason: 'no_progress' })
    }
    const resumed = host.round('c-rel', host.say('continue'))
    await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
    host.begin('ga')
    host.finish('ga', '[PASS]')
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 't-b', name: 'pwsh', arguments: '{}' })
    host.emit('gb', 'tool/result', { callId: 't-b', name: 'pwsh', isError: false, content: [] })
    host.finish('gb', 'Writer done')
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-c', name: 'pwsh', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-c', name: 'pwsh', isError: false, content: [] })
    host.finish('gc', 'Tester done')
    // Chief is woken ONCE after both Writer and Tester finish the shared parent work.
    await settle(() => host.agentOf('ga').calls.length === 2)
    host.begin('ga')
    host.finish('ga', 'Both received.')
    await waitRound(resumed)
    assert.deepEqual(activeRoomWorks('r1'), [])
  }
})

test('mid-turn group member part switch resolves live activeSid, turnChanges by turn, and real Session header for claimsOf', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-claims-'))
  writeFileSync(join(workDir, 'report.md'), '# ok\n')
  const changeSummary = {
    turn: 1, cwd: workDir, total: 1, added: 4, deleted: 0,
    files: [{ path: 'report.md', display: 'report.md', added: 4, deleted: 0 }],
  }
  const agentsMap = new Map()
  const host = await start(t, {}, {
    workspaceChanges: { summary: (id, seq) => (id === 'gb2' && seq > 0 ? changeSummary : undefined) },
    agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
  })
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  // Register live DSH agent for the post-switch session 'gb2' with real header.cwd = workDir.
  agentsMap.set('gb2', { id: 'gb2', session: { id: 'gb2', header: { cwd: workDir } } })

  const first = host.round('c-sw', host.say('@Writer generate report.md'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  // Simulate mid-turn part switch: gb -> gb2 before turn ends on gb2!
  const msg = host.agentOf('gb').calls.at(-1)
  rt.roomOf('r1').sessions.b = 'gb2'
  rt.groupOwners.delete('gb')
  rt.groupOwners.set('gb2', { botId: 'b', roomId: 'r1' })

  host.emit('gb2', 'turn/start', { turn: 1 })
  host.emit('gb2', 'user/message', { content: msg.content, source: msg.source })
  host.emit('gb2', 'tool/call', { callId: 'tc-1', name: 'write_file', arguments: '{}' })
  host.emit('gb2', 'tool/result', { callId: 'tc-1', name: 'write_file', isError: false, content: [] })
  host.emit('gb2', 'workspace/changes', { turn: 1 })
  host.emit('gb2', 'assistant/message', { message: { content: [{ type: 'text', text: 'Saved [report.md](report.md) and checked [missing.md](missing.md).' }] } })
  host.emit('gb2', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Immediately start Turn 2 on gb2 (with no changes) before memberTurn reads Turn 1's changes!
  host.emit('gb2', 'turn/start', { turn: 2 })

  await waitRound(first)
  const writerLine = logLines(host).find(line => line.who === 'Writer')
  assert.ok(writerLine !== undefined)
  assert.equal(writerLine.changes?.sessionId, 'gb2', 'turnChanges must resolve live post-switch sessionId gb2')
  assert.equal(writerLine.changes?.turn, 1, 'turnChanges must retrieve Turn 1 even after Turn 2 started')
  assert.equal(writerLine.changes?.files?.[0]?.path, 'report.md')
  // claimsOf received liveSession with header.cwd = workDir: report.md exists, missing.md is flagged missing!
  assert.ok(writerLine.claims?.missingFiles?.some(p => p.includes('missing.md')), 'claimsOf must verify paths against gb2 real Session header.cwd')
  assert.equal(writerLine.claims?.missingFiles?.some(p => p.includes('report.md')), false)
})

test('group member part switch in parts.js migrates pending state.questions and state.views to the fresh part', async (t) => {
  const dir1 = mkdtempSync(join(tmpdir(), 'ds-bot-dir1-'))
  const dir2 = mkdtempSync(join(tmpdir(), 'ds-bot-dir2-'))
  const host = await start(t, { workDir: dir2 })
  t.after(() => {
    rmSync(dir1, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const gbAgent = host.agentOf('gb')
  gbAgent.id = 'gb'
  gbAgent.status = 'idle'
  gbAgent.whenIdle = async () => {}
  gbAgent.runMaintenance = async fn => fn(new AbortController().signal)
  gbAgent.inject = () => {}
  gbAgent.session = {
    id: 'gb',
    header: { cwd: dir1 },
    requestHeader: () => ({ config: {} }),
    snapshotEvents: () => [],
    deriveMessages: () => [],
  }
  const freshAgent = host.agentOf('gb-fresh')
  freshAgent.id = 'gb-fresh'
  freshAgent.status = 'idle'
  freshAgent.whenIdle = async () => {}
  freshAgent.runMaintenance = async fn => fn(new AbortController().signal)
  freshAgent.inject = () => {}
  freshAgent.session = { id: 'gb-fresh', header: { cwd: dir2 }, requestHeader: () => ({ config: {} }), snapshotEvents: () => [], deriveMessages: () => [] }
  host.ctx.sessionController.page = async () => ({ records: [], hasMore: false })
  host.ctx.sessionController.create = async () => ({ sessionId: 'gb-fresh' })
  host.ctx.workspaceRegistry.resolveByPath = async path => ({ id: path === dir2 ? 'ws-2' : 'ws-1', path, rootPath: path })

  rt.state.questions.gb = { id: 'q-grp-1', callId: 'call-q1', question: 'Ship now?', options: [{ label: 'Yes' }], askedAt: 1 }
  rt.state.views = { gb: { id: 'v-grp-1', callId: 'call-v1', title: 'Summary', view: { kind: 'text', text: 'ok' }, askedAt: 1 } }

  await rt.followFolder({ roomId: 'r1', botId: 'b' })
  await settle(() => rt.roomOf('r1').sessions.b === 'gb-fresh')

  assert.equal(rt.state.questions.gb, undefined)
  assert.equal(rt.state.questions['gb-fresh']?.id, 'q-grp-1')
  assert.equal(rt.state.questions['gb-fresh']?.callSessionId, 'gb')
  assert.equal(rt.state.views.gb, undefined)
  assert.equal(rt.state.views['gb-fresh']?.id, 'v-grp-1')
  assert.equal(rt.state.views['gb-fresh']?.callSessionId, 'gb')
})

test('groupSearch works cold on unmigrated rooms, read_group_chat uses excerpt for deep query matches and paginates with before_seq', async (t) => {
  // 1) Cold groupSearch on a room whose legacy log has not yet opened its ledger book.
  const host = await start(t, {
    log: [
      { seq: 1, who: 'User', text: 'initial rollout note', time: 1000 },
      { seq: 2, who: 'Writer', botId: 'b', text: 'cold migration target phrase', time: 2000 },
    ],
    seq: 2,
  })
  const coldHits = rt.groupSearch('r1', 'cold migration')
  assert.deepEqual(coldHits.results.map(hit => hit.seq), [2], 'groupSearch must ensureRoomLog before reading ledger')

  // 2) read_group_chat({ query }) centers excerpt around a match past 2000 chars and skips working rows.
  const deepText = `${'a'.repeat(2400)} UNIQUE_DEEP_NEEDLE ${'b'.repeat(400)}`
  rt.logRoom(rt.roomOf('r1'), { who: 'Writer', botId: 'b', text: deepText })
  for (let i = 0; i < 25; i += 1) {
    rt.logRoom(rt.roomOf('r1'), { who: 'Writer', botId: 'b', kind: 'working', text: 'UNIQUE_DEEP_NEEDLE noise' })
  }
  const queryOut = await host.tool('read_group_chat', { group: 'Ops', query: 'UNIQUE_DEEP_NEEDLE' }, 'a')
  assert.match(queryOut, /UNIQUE_DEEP_NEEDLE/, 'query result must use excerpt around deep match past 2000 chars')
  assert.doesNotMatch(queryOut, /noise/, 'query must filter out SHOWN_ONLY working rows before limit')

  // 3) read_group_chat({ before_seq }) paginates backwards across >30 messages with #seq prefixes and footer hint.
  const host2 = await start(t)
  const room2 = rt.roomOf('r1')
  for (let i = 1; i <= 35; i += 1) rt.logRoom(room2, { who: 'User', text: `history line ${i}` })
  const latest = await host2.tool('read_group_chat', { group: 'Ops' }, 'a')
  assert.match(latest, /history line 35/)
  assert.match(latest, /history line 6/)
  assert.doesNotMatch(latest, /history line 5\b/)
  assert.match(latest, /pass before_seq: 6 to read earlier/)

  const older = await host2.tool('read_group_chat', { group: 'Ops', before_seq: 6 }, 'a')
  assert.match(older, /#1 User: history line 1/)
  assert.match(older, /#5 User: history line 5/)
  assert.doesNotMatch(older, /Older messages exist/)

  // 4) Exact-30-row boundary backfill: ledger keeps seqs 3..32 (30 rows) while seqs 1..2 live only
  //    in the group Session history -> before_seq: 33 must still backfill so hasMore is true!
  const sessionEvents32 = Array.from({ length: 32 }, (_, idx) => ({
    seq: idx + 1,
    type: 'user/message',
    time: 1000 + idx + 1,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: `legacy line ${idx + 1}` }] },
  }))
  const kept30 = Array.from({ length: 30 }, (_, idx) => ({
    seq: idx + 3, who: 'User', text: `legacy line ${idx + 3}`, time: 1000 + idx + 3,
  }))
  const host3 = await start(t, { log: kept30, seq: 32 })
  host3.ctx.sessionController.page = async () => ({
    records: sessionEvents32.map(event => ({ event })),
    hasMore: false,
  })
  const boundaryPage = await host3.tool('read_group_chat', { group: 'Ops', before_seq: 33 }, 'a')
  assert.match(boundaryPage, /#3 User: legacy line 3/)
  assert.match(boundaryPage, /#32 User: legacy line 32/)
  assert.match(boundaryPage, /Older messages exist; pass before_seq: 3 to read earlier/, 'exact 30-row page must still backfill to detect older messages')
  const recoveredTail = await host3.tool('read_group_chat', { group: 'Ops', before_seq: 3 }, 'a')
  assert.match(recoveredTail, /#1 User: legacy line 1/)
  assert.match(recoveredTail, /#2 User: legacy line 2/)

  // 5) Sparse SHOWN_ONLY (working) rows before_seq backfill: ledger starts at seq 5 (seqs 1..4 in
  //    Session history) with 20 working rows + 15 real rows in seqs 5..39 -> before_seq: 40 must
  //    backfill from seq 0 and include recovered #1..#4 in the returned page.
  const sparseSessionEvents = [
    ...Array.from({ length: 4 }, (_, idx) => ({
      seq: idx + 1,
      type: 'user/message',
      time: 2000 + idx + 1,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `early sparse ${idx + 1}` }] },
    })),
    ...Array.from({ length: 15 }, (_, idx) => ({
      seq: idx + 5,
      type: 'user/message',
      time: 2000 + idx + 5,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `kept sparse ${idx + 1}` }] },
    })),
  ]
  const sparseKept = Array.from({ length: 15 }, (_, idx) => ({
    seq: idx + 5, who: 'User', text: `kept sparse ${idx + 1}`, time: 2000 + idx + 5,
  }))
  const host4 = await start(t, { log: sparseKept, seq: 19 })
  // Append 20 working (SHOWN_ONLY) rows at seqs 20..39 into the ledger.
  const r4 = rt.roomOf('r1')
  for (let i = 0; i < 20; i += 1) rt.logRoom(r4, { who: 'Writer', botId: 'b', kind: 'working' })
  host4.ctx.sessionController.page = async () => ({
    records: sparseSessionEvents.map(event => ({ event })),
    hasMore: false,
  })
  const sparsePage = await host4.tool('read_group_chat', { group: 'Ops', before_seq: 40 }, 'a')
  assert.match(sparsePage, /#1 User: early sparse 1/, 'sparse working rows must not skip backfill of seqs 1..4')
  assert.match(sparsePage, /#4 User: early sparse 4/)
  assert.match(sparsePage, /#19 User: kept sparse 15/)
})

test('delegate_work callInGroup uses mention boundary check so @Bob2 does not suppress @Bob prefix', async (t) => {
  const host = await start(t, {}, undefined, {}, { b: { name: 'Bob' }, c: { name: 'Bob2' } })
  const first = host.round('c-mention', host.say('@Chief coordinate'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const out = await host.tool('delegate_work', { to: 'Bob', goal: '@Bob2 already ran the build; please review' }, 'ga')
  assert.match(out, /Called Bob in "Ops"/)
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.finish('ga', '[PASS]')
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await waitRound(first)
  const stepLine = logLines(host).find(line => line.who === 'Chief')
  assert.deepEqual(stepLine.route.to, ['b'])
  assert.equal(host.agentOf('gc').calls.length, 0, 'a name in the goal is not an addressee')
  assert.ok(stepLine?.text.startsWith('@Bob @Bob2 '), `expected @Bob prefix before @Bob2, got: ${stepLine?.text}`)
})

test('stopRoomWork cancels all busy members concurrently instead of waiting serially on a slow member', async (t) => {
  let releaseFirstSubagent
  let secondCancelled = false
  const host = await start(t, {}, {
    subagents: {
      interrupt: async (childId) => {
        if (childId === 'sub-slow') await new Promise((resolve) => { releaseFirstSubagent = resolve })
      },
    },
  })
  host.emit('ga', 'turn/start', { turn: 1 })
  host.emit('ga', 'subagent/catalog', { childId: 'sub-slow', label: 'Slow child', mode: 'continuable' })
  host.emit('gb', 'turn/start', { turn: 1 })
  const origCancel = host.agentOf('gb').cancel
  host.agentOf('gb').cancel = (reason) => { secondCancelled = true; return origCancel(reason) }

  const stopping = host.call('stop-room-work', { roomId: 'r1' })
  // While Chief's slow subagent interrupt is still pending, Writer MUST already be cancelled concurrently!
  await settle(() => releaseFirstSubagent !== undefined && secondCancelled === true)
  assert.equal(secondCancelled, true, 'member 2 must be cancelled concurrently while member 1 subagent stop is pending')
  releaseFirstSubagent()
  const result = await stopping
  assert.equal(result.ok, true)
})

test('folded open posts in one round dispatch every user @mention, late reply, and batchEnd wake without dropping earlier posts', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  // Seed a parallel call where Writer and Tester finish late -> produces a real roomResult wake relay for Chief.
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  const [childB, childC] = opened.children
  await rt.lateRoomReply('gb', { roomId: 'r1', workId: childB.work.workId, exchangeId: 'ex-fold-b' }, 'WRITER-DONE：文档已整理。', { toolCount: 1 })
  await rt.lateRoomReply('gc', { roomId: 'r1', workId: childC.work.workId, exchangeId: 'ex-fold-c' }, 'TESTER-DONE：测试全过。', { toolCount: 1 })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const wakePost = host.takePost()

  // Fold BOTH the roomResult wake post for Chief AND a user @Writer message AND a quiet resumed post into one round.
  host.emit('r1', 'user/message', wakePost)
  host.emit('r1', 'user/message', host.say('@Writer 顺便看一下部署清单'))
  const done = host.round('c-fold-1', { content: [{ type: 'text', text: '' }], source: { kind: 'bot', form: 'relay', role: 'post', senderSessionId: 'c', senderName: 'Tester', roomId: 'r1', quiet: true, resumed: true } })

  // Both Chief (result wake with Writer + Tester results) and Writer (user @mention) must be called in the same round!
  await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gb').calls.length === 1)
  const chiefPrompt = text(host.agentOf('ga').calls[0])
  assert.match(chiefPrompt, /Writer and Tester finished the work you asked for/)
  assert.match(chiefPrompt, /TESTER-DONE/)
  assert.match(text(host.agentOf('gb').calls[0]), /顺便看一下部署清单/)
  assert.deepEqual(activeRoomWorks('r1'), [], 'parent work must close after settling its wake')

  host.begin('ga')
  host.finish('ga', '汇总收到。')
  host.begin('gb')
  host.finish('gb', '清单正常。')
  await waitRound(done)
})

test('concurrent post_to_group calls with report_back folded into one round run every target and isolate reports per caller', async (t) => {
  const host = await start(t, undefined, undefined, undefined, { d: { name: 'Reviewer', role: 'Lead' } }, undefined, { mainBotIds: ['a', 'd'] })
  // Chief ('a') and Reviewer ('d') concurrently dispatch post_to_group(report_back: true) targeting Writer and Tester.
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer 核对发布说明', report_back: true }, 'a')
  const postA = host.takePost()
  await host.tool('post_to_group', { group: 'Ops', message: '@Tester 跑一遍回归测试', report_back: true }, 'd')
  const postD = host.takePost()

  // Both posts fold into a single group_relay round.
  host.emit('r1', 'user/message', postA)
  const done = host.round('c-fold-reports', postD)

  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.finish('gb', 'WRITER-ONLY-RESULT：发布说明已核对。')
  host.begin('gc')
  host.finish('gc', 'TESTER-ONLY-RESULT：回归测试全部通过。')

  await settle(() => done() !== undefined && host.agentOf('a').calls.length === 1 && host.agentOf('d').calls.length === 1)
  const reportToChief = text(host.agentOf('a').calls[0])
  const reportToReviewer = text(host.agentOf('d').calls[0])
  assert.match(reportToChief, /WRITER-ONLY-RESULT/)
  assert.doesNotMatch(reportToChief, /TESTER-ONLY-RESULT/, 'Chief report must stay scoped to Writer and never cross-contaminate with Tester')
  assert.match(reportToReviewer, /TESTER-ONLY-RESULT/)
  assert.doesNotMatch(reportToReviewer, /WRITER-ONLY-RESULT/, 'Reviewer report must stay scoped to Tester and never cross-contaminate with Writer')
  assert.deepEqual(activeRoomReports('r1'), [])
})

test('stopping one member in a parallel batch via stopMemberWork wakes the caller with completed sibling results', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  const [childB, childC] = opened.children
  await rt.lateRoomReply('gb', { roomId: 'r1', workId: childB.work.workId, exchangeId: 'ex-stop-b' }, 'WRITER-PART：已完成前半段。', { toolCount: 1 })
  // Tester ('gc') is currently running a turn.
  host.emit('gc', 'turn/start', { turn: 1 })
  host.emit('gc', 'user/message', { content: [{ type: 'text', text: 'working' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-stop-c', askedBy: 'a', workId: childC.work.workId } })

  assert.equal(await rt.stopMemberWork('r1', 'c'), true)
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.takePost()
  assert.equal(post.source.stopped, true)
  assert.equal(post.source.askedBy, 'a', 'stopMemberWork must wake Chief instead of silently dropping Writer results')
  assert.equal(post.source.parentWorkId, opened.parentWork.workId)

  const done = host.round('c-stop-wake', post)
  await settle(() => host.agentOf('ga').calls.length === 1)
  const wakePrompt = text(host.agentOf('ga').calls[0])
  assert.match(wakePrompt, /Writer finished the work you asked for/)
  assert.match(wakePrompt, /WRITER-PART/)
  host.begin('ga')
  host.finish('ga', '收到 Writer 的成果。')
  await waitRound(done)
  assert.deepEqual(activeRoomWorks('r1'), [])
})

test('lateRoomFailure wakes its caller with completed sibling results and reconcileStoppedRoomTask wakes every completed caller', async (t) => {
  const host = await start(t, { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } }, undefined, undefined, { d: { name: 'Reviewer', role: 'Lead' } })
  const room = rt.roomOf('r1')

  // 1) lateRoomFailure on Tester's call work wakes Chief with Writer's completed sibling result.
  const open1 = rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  await rt.lateRoomReply('gb', { roomId: 'r1', workId: open1.children[0].work.workId, exchangeId: 'ex-lr-b1' }, 'WRITER-SHARED：结果已出。', { toolCount: 1 })
  await rt.lateRoomFailure('gc', { roomId: 'r1', workId: open1.children[1].work.workId }, { code: 'API_ERROR', message: 'upstream failed' })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const failPost = host.takePost()
  assert.equal(failPost.source.askedBy, 'a')
  const round1 = host.round('c-fail-wake', failPost)
  await settle(() => host.agentOf('ga').calls.length === 1)
  assert.match(text(host.agentOf('ga').calls[0]), /WRITER-SHARED/)
  host.begin('ga')
  host.finish('ga', 'Chief 收到。')
  await waitRound(round1)
  assert.deepEqual(activeRoomWorks('r1'), [])

  // 2) reconcileStoppedRoomTask with two callers (Chief 'a' and Reviewer 'd') both waiting on Tester ('c').
  const openChief = rt.openRoomCall(room, 'a', [rt.botOf('b'), rt.botOf('c')])
  const openRev = rt.openRoomCall(room, 'd', [rt.botOf('b'), rt.botOf('c')])
  await rt.lateRoomReply('gb', { roomId: 'r1', workId: openChief.children[0].work.workId, exchangeId: 'ex-rec-b1' }, 'WRITER-FOR-CHIEF', { toolCount: 1 })
  await rt.lateRoomReply('gb', { roomId: 'r1', workId: openRev.children[0].work.workId, exchangeId: 'ex-rec-b2' }, 'WRITER-FOR-REV', { toolCount: 1 })
  await rt.reconcileStoppedRoomTask('r1', 'c')
  const stopPosts = host.agentOf('r1').calls.splice(0)
  assert.equal(stopPosts.length, 2, 'reconcileStoppedRoomTask must wake every completed caller')
  assert.deepEqual(stopPosts.map(m => m.source.askedBy).sort(), ['a', 'd'])
  assert.deepEqual(activeRoomWorks('r1'), [])
})

test('missed inactive member exits its batch and removed non-member does not deadlock roomReports', async (t) => {
  const host = await start(t, undefined, undefined, undefined, { d: { name: 'Reviewer', role: 'Lead' } }, undefined, { mainBotIds: ['a', 'd'] })
  await host.tool('post_to_group', { group: 'Ops', message: '@Chief 安排一下', report_back: true }, 'd')
  const post = host.takePost()
  const done = host.round('c-missed-exit', post)

  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '同时查一下 A' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: '同时查一下 B' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  // Writer finishes with a real work tool.
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'w1', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'w1' })
  host.finish('gb', 'WRITER-OK')

  // Tester never starts a turn and times out (`missed`) while inactive (empty inbox, no turn).
  host.agentOf('gc').inbox.nextTurn.length = 0
  host.agentOf('gc').inbox.nextStep.length = 0
  const testerExId = host.agentOf('gc').calls[0].source.exchangeId
  rt.roomWaiters.get(testerExId).resolve({ missed: true })

  // Chief must wake with Writer's completed result, call works must clear, and Reviewer's report_back must settle!
  await settle(() => host.agentOf('ga').calls.length === 2)
  assert.match(text(host.agentOf('ga').calls[1]), /Writer finished the work you asked for/)
  host.begin('ga')
  host.finish('ga', '已收到 Writer 的结果，Tester 超时我先收口。')
  await settle(() => done() !== undefined && host.agentOf('d').calls.length === 1)
  assert.match(text(host.agentOf('d').calls[0]), /WRITER-OK/)
  assert.deepEqual(activeRoomWorks('r1'), [])
  assert.deepEqual(activeRoomReports('r1'), [])

  // Also verify startup reconciliation drops a removed non-member's call work so roomReports never deadlock.
  const room = rt.roomOf('r1')
  rt.openRoomCall(room, 'a', [rt.botOf('b')])
  room.members = room.members.filter(id => id !== 'b')
  rt.openRoomReportCall(room, { id: 'rep-ghost', botId: 'd', name: 'Reviewer', status: 'tracking', fromSeq: 1 })
  await rt.settleRoomBatches()
  await rt.settleRoomReports('r1')
  assert.equal(reportWork('rep-ghost'), undefined, 'removed non-member call must clear so roomReports never deadlock')
})

test('joined role: room request settles its live roomWaiter immediately when the running turn aborts or fails', async (t) => {
  const host = await start(t)
  // 1) Aborted turn with a joined role: 'room' request that has a live roomWaiter.
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'initial turn' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-primary-1' } })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'joined room call' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-joined-abort' } })
  let abortedResult = 'pending'
  rt.roomWaiters.set('ex-joined-abort', {
    sessionId: 'gb', botId: 'b', roomId: 'r1',
    resolve: value => { abortedResult = value },
    fail: failure => { abortedResult = { failure } },
    touch() {}, work() {}, say() {}, approval() {},
  })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  assert.equal(abortedResult, null, 'aborted turn must immediately settle joined roomWaiter with null instead of leaking')
  assert.equal(rt.roomWaiters.has('ex-joined-abort'), false)

  // 2) Failed turn with a joined role: 'room' request that has a live roomWaiter.
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'initial turn 2' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-primary-2' } })
  host.emit('gb', 'user/message', { content: [{ type: 'text', text: 'joined room call 2' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-joined-fail' } })
  let failedResult = 'pending'
  rt.roomWaiters.set('ex-joined-fail', {
    sessionId: 'gb', botId: 'b', roomId: 'r1',
    resolve: value => { failedResult = value },
    fail: failure => { failedResult = { failure } },
    touch() {}, work() {}, say() {}, approval() {},
  })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'API_ERROR', message: 'boom' } } })
  assert.equal(failedResult?.failure?.code, 'API_ERROR', 'failed turn must immediately fail joined roomWaiter instead of leaking')
  assert.equal(rt.roomWaiters.has('ex-joined-fail'), false)
})

test('stopRoomRound and stopRoomWork during a partially-completed parallel batch close the batch without posting a wake relay', async (t) => {
  // 1) stopRoomWork mid-batch
  {
    const host = await start(t)
    const first = host.round('c1', host.say('@Chief dispatch both'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: 'run writer check' }, 'ga')
    await host.tool('delegate_work', { to: 'Tester', goal: 'run tester check' }, 'ga')
    host.finish('ga', '[PASS]')

    await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 'call-w', name: 'pwsh', arguments: '{}' })
    host.emit('gb', 'tool/result', { callId: 'call-w', name: 'pwsh', isError: false, content: [] })
    host.finish('gb', 'Writer finished the build')

    host.begin('gc')
    await settle(() => {
      const calls = activeCallWorks('r1')
      return calls.length === 1 && calls[0].botId === 'c'
    })

    const stopped = await host.call('stop-room-work', { roomId: 'r1' })
    assert.equal(stopped.ok, true)
    host.emit('gc', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await waitRound(first)
    await new Promise(resolve => setTimeout(resolve, 40))

    const wakePosts = host.agentOf('r1').calls.filter(msg => msg.source?.askedBy !== undefined)
    assert.deepEqual(wakePosts, [], 'stopRoomWork mid-batch must never post a wake relay that resurrects stopped group work')
    assert.deepEqual(activeRoomWorks('r1'), [], 'aborted call works must be cleanly closed')
  }

  // 2) direct stopRoomRound mid-batch (without stopMemberWork)
  {
    const host = await start(t)
    const first = host.round('c1', host.say('@Chief dispatch both'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: 'run writer check' }, 'ga')
    await host.tool('delegate_work', { to: 'Tester', goal: 'run tester check' }, 'ga')
    host.finish('ga', '[PASS]')

    await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 'call-w-direct', name: 'pwsh', arguments: '{}' })
    host.emit('gb', 'tool/result', { callId: 'call-w-direct', name: 'pwsh', isError: false, content: [] })
    host.finish('gb', 'Writer finished the build')

    host.begin('gc')
    await settle(() => {
      const calls = activeCallWorks('r1')
      return calls.length === 1 && calls[0].botId === 'c'
    })

    assert.equal(rt.stopRoomRound('r1'), true)
    host.emit('gc', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await waitRound(first)
    await new Promise(resolve => setTimeout(resolve, 40))

    const wakePosts = host.agentOf('r1').calls.filter(msg => msg.source?.askedBy !== undefined)
    assert.deepEqual(wakePosts, [], 'stopRoomRound mid-batch must never post a wake relay')
    assert.deepEqual(activeRoomWorks('r1'), [], 'aborted call works must be cleanly closed')
  }
})

test('deleting a room mid-round with a partially-completed parallel batch closes cleanly without waking callers', async (t) => {
  const host = await start(t)

  const first = host.round('c1', host.say('@Chief dispatch both'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'run writer check' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: 'run tester check' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'call-w2', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'call-w2', name: 'pwsh', isError: false, content: [] })
  host.finish('gb', 'Writer finished before deletion')
  host.begin('gc')
  await settle(() => {
    const calls = activeCallWorks('r1')
    return calls.length === 1 && calls[0].botId === 'c'
  })

  await rt.deleteRoom('r1')
  await waitRound(first)
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.equal(rt.roomOf('r1'), undefined)
  assert.deepEqual(activeRoomWorks('r1'), [], 'deleted room must leave zero lingering call works')
  const wakePosts = host.agentOf('r1').calls.filter(msg => msg.source?.askedBy !== undefined)
  assert.deepEqual(wakePosts, [], 'deleting a room mid-batch must never wake callers')
})

test('nested group delegation (Chief -> Writer -> Tester) keeps upstream batch open and returns Writer summary to Chief as result', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief please coordinate a fact-checked draft review'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Review the draft with a fact check' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Fact check claim #1' }, 'gb')
  // Writer ends Turn 1 with [PASS] while waiting for Tester's child batch.
  host.finish('gb', '[PASS]')

  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 't-fact', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 't-fact' })
  host.finish('gc', 'Claim #1 is verified.')

  // Tester's result resumes Writer with its upstream Chief batch intact.
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', 'Full review complete: draft is verified and ready.')

  // Chief MUST receive Writer's completed review as a result wake, not lose it to visible.
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '@Writer 收到，谢谢！')
  await waitRound(first)

  // Chief's closing acknowledgement must be visible and must not wake Writer again.
  assert.equal(host.agentOf('gb').calls.length, 2, 'Chief ack after final result must not re-wake Writer')
  const writerReview = rt.roomOf('r1').log.find(line => line.botId === 'b' && line.text.includes('Full review complete'))
  const chiefAck = rt.roomOf('r1').log.find(line => line.botId === 'a' && line.text.includes('收到'))
  assert.equal(writerReview?.route?.kind, 'result')
  assert.deepEqual(writerReview?.route?.to, ['a'])
  assert.equal(chiefAck?.route?.kind, 'visible')
})

test('repeated zero-change group delegate_work cycles trip hard-signal stagnation pause', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const first = host.round('c1', host.say('@Chief ask Writer a quick check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const firstReceipt = await host.tool('delegate_work', { to: 'Writer', goal: 'Check detail 1 from context' }, 'ga')
  assert.match(firstReceipt, /Called Writer/)
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', 'Detail 1 looks okay from memory.')

  // Chief wakes on Writer's result with resultRef and runs follow_up_to cycles with identical output & no file changes.
  await settle(() => host.agentOf('ga').calls.length === 2)
  const chiefSecond = host.begin('ga')
  const resultRef = chiefSecond.source.resultRef
  assert.ok(resultRef, 'Chief result wake must include resultRef')
  const secondReceipt = await host.tool('delegate_work', { to: 'Writer', goal: 'Check detail 2', follow_up_to: resultRef }, 'ga')
  assert.match(secondReceipt, /Called Writer/)
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 2)
  const childWork = activeCallWorks('r1').find(w => w.botId === 'b')
  assert.ok(childWork !== undefined)
  let check
  for (let i = 0; i < 3 && !check?.paused; i += 1) {
    check = rt.checkRoomProgressStagnation(room, childWork.workId, {
      callerId: 'a',
      calleeId: 'b',
      text: 'Detail 1 looks okay from memory.',
    })
  }
  assert.equal(check?.paused, true)
  assert.equal(rt.coordDb.getWork(childWork.workId)?.status, 'paused')
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await waitRound(first)

  const pausedNotices = room.log.filter(line => line.kind === 'notice' && line.reason === 'paused')
  assert.equal(pausedNotices.length, 1)
  assert.equal(pausedNotices[0].cause, 'no_progress')
})

test('slow group turn past 15s grace preserves zero-echo so closing @Name in lateRoomReply does not double-wake', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Writer please run build and delegate verification'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k-slow', name: 'pwsh', arguments: '{}' })
  // Outlive the 15s grace timer so roomTurn removes the roomWaiter.
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)
  assert.equal(rt.roomWaiters.size, 0, 'waiter must have been cleaned up after grace expiry')

  // Writer now delegates verification to Tester via delegate_work after grace expiry.
  await host.tool('delegate_work', { to: 'Tester', goal: 'Verify the build artifacts' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const delegatePost = host.takePost()
  const round2 = host.round('c2', delegatePost)
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k-test', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 'k-test' })
  host.finish('gc', 'Verification passed.')
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await waitRound(round2)
  assert.equal(host.agentOf('gc').calls.length, 1)

  // Writer closes its original long turn mentioning @Tester in status text -> must NOT wake Tester again!
  host.emit('gb', 'tool/result', { callId: 'k-slow' })
  host.finish('gb', '@Tester is handling verification; build finished.')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const lateClose = host.takePost()
  assert.equal(lateClose.source.route?.kind, 'visible', 'closing body @Name must route as visible under zero-echo')
  const round3 = host.round('c3', lateClose)
  await waitRound(round3)
  assert.equal(host.agentOf('gc').calls.length, 1, 'Tester must NOT receive a second wake from lateRoomReply')
})

test('delegated member starting an active group background task downgrades its interim reply to visible without waking caller early', async (t) => {
  const host = await start(t)
  const origHasRoomTasks = rt.hasRoomTasks
  let taskActive = false
  rt.hasRoomTasks = (roomId, botId) => (roomId === 'r1' && botId === 'b' ? taskActive : (origHasRoomTasks?.(roomId, botId) ?? false))
  t.after(() => { rt.hasRoomTasks = origHasRoomTasks })

  const first = host.round('c1', host.say('@Chief please ask Writer to run the migration'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Run the migration in background' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  taskActive = true
  host.finish('gb', 'Started background migration task; will report when finished.')
  await waitRound(first)

  // Interim reply while bgRunning must be downgraded to visible, and Chief must not be woken yet.
  const interimLine = rt.roomOf('r1').log.find(line => line.botId === 'b' && line.text.includes('Started background migration'))
  assert.equal(interimLine?.route?.kind, 'visible', 'interim reply while group background task runs must be visible, not result')
  assert.equal(host.agentOf('ga').calls.length, 1, 'Chief must not be woken early while Writer background task runs')
  assert.ok(activeCallWorks('r1').some(work => work.meta?.callerBotId === 'a' && work.botId === 'b'), 'upstream call work must remain open')
})

test('nested group delegation unwinds upstream batch cleanly when the child delegate passes without a result', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief delegate nested check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Review with Tester' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Check claim' }, 'gb')
  host.finish('gb', '[PASS]')

  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', '[PASS]')
  await waitRound(first)

  assert.deepEqual(activeRoomWorks('r1'), [], 'upstream call work must unwind instead of lingering when child passes')
})

test('queued new-round delegate_work(follow_up_to) preserves explicitDelegate and follows through turns.js', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  // Round 1: Chief delegates to Writer -> returns result to Chief with resultRef.
  const first = host.round('c1', host.say('@Chief ask Writer to check detail 1'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Check detail 1' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', 'Detail 1 checked from context.')

  // Chief wakes on Writer's result, yields past grace so no round is running when Chief calls follow_up_to.
  await settle(() => host.agentOf('ga').calls.length === 2)
  const chiefSecond = host.begin('ga')
  const resultRef = chiefSecond.source.resultRef
  assert.ok(resultRef)
  rt.roomWaiters.get(chiefSecond.source.exchangeId)?.resolve({ working: true })
  await waitRound(first)
  assert.equal(rt.roomActive('r1'), false, 'no round may be running when Chief calls delegate_work')

  await host.tool('delegate_work', { to: 'Writer', goal: 'Check detail 2 via queued relay', follow_up_to: resultRef }, 'ga')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const queuedPost = host.takePost()
  assert.equal(queuedPost.source.explicitDelegate, true, 'queued relay source must carry explicitDelegate')
  assert.equal(queuedPost.source.callerExchangeId, chiefSecond.source.exchangeId)
  assert.equal(queuedPost.source.route?.follows, resultRef)

  // Replay through turns.js -> group_relay -> runRoundFrom: Writer runs and returns result to Chief.
  host.finish('ga', '[PASS]')
  const round2 = host.round('c2', queuedPost)
  await settle(() => host.agentOf('gb').calls.length === 2)
  assert.equal(activeCallWorks('r1')[0]?.meta?.follows, resultRef)
  host.begin('gb')
  host.finish('gb', 'Detail 2 verified.')
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', 'Both details confirmed.')
  await waitRound(round2)
  assert.deepEqual(activeRoomWorks('r1'), [])
})

test('nested group delegation survives fast child finishing before parent Turn 1 ends and waiting-slot collisions on parent', async (t) => {
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief coordinate fast nested check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Coordinate check with Tester' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Fast check' }, 'gb')

  // Tester starts and finishes BEFORE Writer ends Turn 1!
  await settle(() => host.agentOf('gc').calls.length === 1)
  // Also simulate a concurrent waiting slot on Writer (e.g. from user) before Tester finishes
  // to verify settleRoomCallWork still attaches resumedUpstream instead of skipping callIn.
  const activeRound = [...rt.roomProgress.values()].find(r => r.roomId === 'r1')
  activeRound.slots.push({ id: 'b', name: 'Writer', status: 'waiting', note: 'user ping' })

  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 't-fast', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 't-fast' })
  host.finish('gc', 'Fast check passed.')

  // Now Writer closes Turn 1 with [PASS] AFTER Tester already completed and queued Writer's resumed slot.
  await settle(() => activeRound.slots.some(s => s.id === 'b' && s.status === 'waiting' && s.resumedUpstream === true))
  host.finish('gb', '[PASS]')

  // Writer's resumed Turn 2 must still carry Chief's upstream call and return the final summary to Chief!
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', 'Combined summary after fast Tester check.')

  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'Got it, thanks!')
  await waitRound(first)

  const summaryLine = rt.roomOf('r1').log.find(line => line.botId === 'b' && line.text.includes('Combined summary'))
  assert.equal(summaryLine?.route?.kind, 'result', 'Writer resumed summary must route to Chief as result')
  assert.deepEqual(summaryLine?.route?.to, ['a'])
  assert.deepEqual(activeRoomWorks('r1'), [])
})

test('slow (>15s grace) nested delegation keeps upstream batch open across queued child relay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief ask Writer to run slow nested work'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Run build and ask Tester' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'w-slow', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // No round is running now: Writer delegates to Tester (queued to group Session) and closes Turn 1 immediately.
  await host.tool('delegate_work', { to: 'Tester', goal: 'Verify slow build' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const childRelay = host.takePost()
  host.emit('gb', 'tool/result', { callId: 'w-slow' })
  host.finish('gb', '[PASS]')
  await new Promise(resolve => setImmediate(resolve))

  // Upstream Chief -> Writer call work MUST still be open while childRelay awaits its round!
  assert.ok(activeCallWorks('r1').some(work => work.meta?.callerBotId === 'a' && work.botId === 'b'), 'upstream call work must survive queued child relay')

  // Now Tester's round runs and finishes -> wakes Writer with Chief's upstream call intact -> wakes Chief!
  const round2 = host.round('c2', childRelay)
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 't-ver', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 't-ver' })
  host.finish('gc', 'Build verified.')

  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', 'Final report for Chief: verified.')

  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'Done.')
  await waitRound(round2)

  const reportLine = rt.roomOf('r1').log.find(line => line.botId === 'b' && line.text.includes('Final report for Chief'))
  assert.equal(reportLine?.route?.kind, 'result')
  assert.deepEqual(reportLine?.route?.to, ['a'])
  assert.deepEqual(activeRoomWorks('r1'), [])
})

test('slow (>15s grace) nested delegation unwinds orphaned upstream call on late child [PASS]', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('c1', host.say('@Chief ask Writer to delegate slow check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Ask Tester to check' }, 'ga')
  host.finish('ga', '[PASS]')

  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Slow check' }, 'gb')
  host.finish('gb', '[PASS]')

  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 't-slow-pass', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // Both Chief->Writer and Writer->Tester call works are open while Tester runs late.
  assert.equal(activeCallWorks('r1').length, 2)

  // Tester finishes late with [PASS] -> both child work AND orphaned parent work must unwind!
  host.emit('gc', 'tool/result', { callId: 't-slow-pass' })
  host.finish('gc', '[PASS]')
  await settle(() => activeRoomWorks('r1').length === 0, SETTLE_MS, 'late child [PASS] must unwind orphaned parent work')
})

test('nested delegation parentWorkId scopes child holding and wakes so unrelated callers receive immediate results', async (t) => {
  const host = await start(t, { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } }, undefined, {}, { d: {} })
  const room = rt.roomOf('r1')

  // Chief delegates review to Writer; Reviewer separately asks Writer for release date.
  const first = host.round('c1', host.say('@Chief @Reviewer please each ask Writer your question'))
  await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gd').calls.length === 1)

  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'Fact-check draft' }, 'ga')
  host.finish('ga', '[PASS]')

  // Writer starts Chief's task, delegates fact-check to Tester, and yields Turn 1.
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Verify numbers' }, 'gb')
  host.finish('gb', '[PASS]')

  // Tester is now actively working on Chief's child work.
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')

  // While Tester is still busy, Reviewer delegates an UNRELATED question to Writer.
  host.begin('gd')
  await host.tool('delegate_work', { to: 'Writer', goal: 'What is the release date?' }, 'gd')
  host.finish('gd', '[PASS]')

  // Writer answers Reviewer IMMEDIATELY while Tester is still running!
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')
  host.finish('gb', 'Release date is Friday.')

  // Reviewer MUST get Writer's result wake immediately — NOT blocked or downgraded by Chief's child call!
  await settle(() => host.agentOf('gd').calls.length === 2)
  host.begin('gd')
  host.finish('gd', 'Thanks!')
  assert.equal(host.agentOf('ga').calls.length, 1, 'Chief must still be waiting on Tester')
  const relLine = room.log.find(line => line.botId === 'b' && line.text.includes('Release date is Friday'))
  assert.equal(relLine?.route?.kind, 'result')
  assert.deepEqual(relLine?.route?.to, ['d'])

  // Now Tester finishes -> resumes Writer specifically for Chief's work -> Chief gets final result!
  host.emit('gc', 'tool/call', { callId: 't-num', name: 'read', arguments: '{}' })
  host.emit('gc', 'tool/result', { callId: 't-num' })
  host.finish('gc', 'Numbers verified.')

  await settle(() => host.agentOf('gb').calls.length === 3)
  host.begin('gb')
  host.finish('gb', 'Draft fact-check complete for Chief.')

  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'Approved.')
  await waitRound(first)

  const chiefLine = room.log.find(line => line.botId === 'b' && line.text.includes('Draft fact-check complete for Chief'))
  assert.equal(chiefLine?.route?.kind, 'result')
  assert.deepEqual(chiefLine?.route?.to, ['a'])
  assert.deepEqual(activeRoomWorks('r1'), [])
})

test('paused nested delegation preserves parent across Continue and user message, handles removed member, and clears on stopRoomWork', async (t) => {
  // 1) Paused nested SQLite delegation keeps parent open while parked and resumes parent after Continue.
  {
    const host = await start(t)
    const room = rt.roomOf('r1')
    const pOpen = rt.openRoomCall(room, 'a', [rt.botOf('b')])
    const parentWork = pOpen.children[0].work
    rt.coordDb.parkWaiting(parentWork.workId)
    const cOpen = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: parentWork.workId })
    const childWork = cOpen.children[0].work
    rt.coordDb.pauseWork(childWork.workId, { reason: 'no_progress' })
    assert.equal(rt.coordDb.getWork(childWork.workId)?.status, 'paused')
    assert.equal(rt.coordDb.getWork(parentWork.workId)?.status, 'waiting')

    // User clicks Continue -> resumeRoomPause wakes Tester with parentWork intact -> resumes Writer -> wakes Chief!
    assert.equal(await rt.resumeRoomPause('r1'), true)
    await settle(() => host.agentOf('r1').calls.length === 1)
    const continuePost = host.takePost()
    const round3 = host.round('c3', continuePost)
    await settle(() => host.agentOf('gc').calls.length === 1)
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-cont', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-cont' })
    host.finish('gc', 'Fact verified after Continue.')

    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.finish('gb', 'Final answer for Chief after Continue.')

    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Great, done!')
    await waitRound(round3)
    const finalLine = room.log.find(line => line.botId === 'b' && line.text.includes('Final answer for Chief after Continue'))
    assert.equal(finalLine?.route?.kind, 'result')
    assert.deepEqual(finalLine?.route?.to, ['a'])
    assert.deepEqual(activeRoomWorks('r1'), [])
  }

  // 2) stopRoomWork clears paused nested call works and releases their waiting parent cleanly.
  {
    await start(t)
    const room = rt.roomOf('r1')
    const pOpen = rt.openRoomCall(room, 'a', [rt.botOf('b')])
    const parentWork = pOpen.children[0].work
    rt.coordDb.parkWaiting(parentWork.workId)
    const cOpen = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: parentWork.workId })
    rt.coordDb.pauseWork(cOpen.children[0].work.workId, { reason: 'no_progress' })

    await rt.stopRoomWork('r1')
    assert.deepEqual(activeRoomWorks('r1'), [], 'stopRoomWork must stop paused nested calls and waiting parent')
  }

  // 3) Lifting a nested pause by user `@Tester` message resumes Tester with parent intact so Writer & Chief resume.
  {
    const host = await start(t)
    const room = rt.roomOf('r1')
    const pOpen = rt.openRoomCall(room, 'a', [rt.botOf('b')])
    const parentWork = pOpen.children[0].work
    rt.coordDb.parkWaiting(parentWork.workId)
    const cOpen = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: parentWork.workId })
    rt.coordDb.pauseWork(cOpen.children[0].work.workId, { reason: 'no_progress' })

    // User lifts pause by directly mentioning `@Tester` -> resumePausedRoomWorks attaches Tester's work!
    const round3 = host.round('c3', host.say('@Tester please go ahead'))
    await settle(() => host.agentOf('gc').calls.length === 1)
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-mention', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-mention' })
    host.finish('gc', 'Fact verified on user mention.')

    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.finish('gb', 'Summary for Chief after user mention.')

    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Thanks!')
    await waitRound(round3)
    const finalLine = room.log.find(line => line.botId === 'b' && line.text.includes('Summary for Chief after user mention'))
    assert.equal(finalLine?.route?.kind, 'result')
    assert.deepEqual(finalLine?.route?.to, ['a'])
    assert.deepEqual(activeRoomWorks('r1'), [])
  }

  // 4) Removing one of two paused callees before Continue keeps parent open for the surviving callee.
  {
    const host = await start(t, { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } }, undefined, {}, { d: {} })
    const room = rt.roomOf('r1')
    const pOpen = rt.openRoomCall(room, 'a', [rt.botOf('b')])
    const parentWork = pOpen.children[0].work
    rt.coordDb.parkWaiting(parentWork.workId)
    const cOpen = rt.openRoomCall(room, 'b', [rt.botOf('c'), rt.botOf('d')], { parentWorkId: parentWork.workId })
    for (const child of cOpen.children) rt.coordDb.pauseWork(child.work.workId, { reason: 'no_progress' })
    // Remove Tester ('c') via leave-room / settle its work while Reviewer ('d') survives.
    const removedChild = cOpen.children.find(child => child.peer.id === 'c')
    room.members = room.members.filter(id => id !== 'c')
    rt.coordDb.settleWork({ workId: removedChild.work.workId, outcome: 'stopped', force: true })

    assert.equal(await rt.resumeRoomPause('r1'), true)
    await settle(() => host.agentOf('r1').calls.length === 1)
    const continuePost = host.takePost()
    const round2 = host.round('c2', continuePost)
    await settle(() => host.agentOf('gd').calls.length === 1)
    assert.equal(rt.coordDb.getWork(parentWork.workId)?.status, 'waiting', 'parent work must stay open while surviving Reviewer runs')

    host.begin('gd')
    host.emit('gd', 'tool/call', { callId: 'r-surv', name: 'read', arguments: '{}' })
    host.emit('gd', 'tool/result', { callId: 'r-surv' })
    host.finish('gd', 'Reviewer check done.')

    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.finish('gb', 'Summary for Chief from surviving Reviewer.')

    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Received.')
    await waitRound(round2)
    const line = room.log.find(entry => entry.botId === 'b' && entry.text.includes('Summary for Chief from surviving Reviewer'))
    assert.equal(line?.route?.kind, 'result')
    assert.deepEqual(line?.route?.to, ['a'])
    assert.deepEqual(activeRoomWorks('r1'), [])
  }

  // 5) Two distinct callers with paused calls to the same target both resume on Continue and wake both callers.
  {
    const host = await start(t)
    const room = rt.roomOf('r1')
    const chiefOpen = rt.openRoomCall(room, 'a', [rt.botOf('c')])
    const writerOpen = rt.openRoomCall(room, 'b', [rt.botOf('c')])
    rt.coordDb.pauseWork(chiefOpen.children[0].work.workId, { reason: 'no_progress' })
    rt.coordDb.pauseWork(writerOpen.children[0].work.workId, { reason: 'no_progress' })

    assert.equal(await rt.resumeRoomPause('r1'), true)
    await settle(() => host.agentOf('r1').calls.length === 1)
    const continuePost = host.takePost()
    const r3 = host.round('c3', continuePost)
    await settle(() => host.agentOf('gc').calls.length === 1)
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-two-1', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-two-1' })
    host.finish('gc', 'Done for Chief.')
    await settle(() => host.agentOf('gc').calls.length === 2)
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-two-2', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-two-2' })
    host.finish('gc', 'Done for Writer.')

    await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gb').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Chief got it.')
    host.begin('gb')
    host.finish('gb', 'Writer got it.')
    await waitRound(r3)
    assert.deepEqual(activeRoomWorks('r1'), [])
  }
})

test('dual-parent direct requests from the same caller to the same worker survive Continue and folded runRoundFrom', async (t) => {
  // 1) Clicking Continue with two paused nested child calls from Writer to Tester serving
  // two different upstream parents (Chief P1 and Reviewer P2) keeps both and resumes both parents.
  {
    const host = await start(
      t,
      { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } },
      undefined,
      undefined,
      { d: {} },
    )
    const room = rt.roomOf('r1')
    const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
    const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
    rt.coordDb.parkWaiting(p1.workId)
    rt.coordDb.parkWaiting(p2.workId)
    const c1 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p1.workId }).children[0].work
    const c2 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p2.workId }).children[0].work
    rt.coordDb.pauseWork(c1.workId, { reason: 'no_progress' })
    rt.coordDb.pauseWork(c2.workId, { reason: 'no_progress' })

    assert.equal(await rt.resumeRoomPause('r1'), true)
    await settle(() => host.agentOf('r1').calls.length === 1)
    const continuePost = host.takePost()
    const r = host.round('c-dual', continuePost)

    // Tester runs slot 1 (Chief's parent) -> wakes Writer for Chief's parent.
    await settle(() => host.agentOf('gc').calls.length === 1)
    assert.equal(activeCallWorks('r1').filter(w => w.botId === 'c').length, 2, 'both parent-scoped child works must coexist on resume')
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-dual-1', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-dual-1' })
    host.finish('gc', 'Checked release notes.')

    // Tester runs slot 2 (Reviewer's parent) -> wakes Writer for Reviewer's parent.
    await settle(() => host.agentOf('gc').calls.length === 2)
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-dual-2', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-dual-2' })
    host.finish('gc', 'Checked migration guide.')

    // Writer resumes twice (once per upstream parent) and hands back both summaries.
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.finish('gb', 'Release notes summary ready.')
    await settle(() => host.agentOf('gb').calls.length === 2)
    host.begin('gb')
    host.finish('gb', 'Migration guide summary ready.')

    // Both Chief AND Reviewer must be woken with their respective results!
    await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gd').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Chief done.')
    host.begin('gd')
    host.finish('gd', 'Reviewer done.')
    await waitRound(r)
    assert.deepEqual(activeRoomWorks('r1'), [])
  }

  // 2) Two queued direct posts from Writer to Tester for distinct parents folded into one
  // runRoundFrom keep separate waiting slots and resume both parents.
  {
    const host = await start(
      t,
      { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } },
      undefined,
      undefined,
      { d: {} },
    )
    const room = rt.roomOf('r1')
    const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
    const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
    rt.coordDb.parkWaiting(p1.workId)
    rt.coordDb.parkWaiting(p2.workId)

    // Two queued delegate_work posts from Writer for P1 and P2 folded into one round.
    await rt.postToRoom(room, rt.botOf('b'), '@Tester check release notes', {
      mentions: true,
      explicitDelegate: true,
      parentWorkId: p1.workId,
      route: { kind: 'call', to: ['c'] },
    })
    await rt.postToRoom(room, rt.botOf('b'), '@Tester check migration guide', {
      mentions: true,
      explicitDelegate: true,
      parentWorkId: p2.workId,
      route: { kind: 'call', to: ['c'] },
    })
    await settle(() => host.agentOf('r1').calls.length === 2)
    const post1 = host.takePost()
    const post2 = host.takePost()
    host.emit('r1', 'user/message', post1)
    const r = host.round('c-fold', post2)

    await settle(() => host.agentOf('gc').calls.length === 1)
    assert.equal(activeCallWorks('r1').filter(w => w.botId === 'c').length, 2, 'folded direct posts with distinct parentWorkId must keep both child works')
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-fold-1', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-fold-1' })
    host.finish('gc', 'Release notes verified.')

    await settle(() => host.agentOf('gc').calls.length === 2)
    host.begin('gc')
    host.emit('gc', 'tool/call', { callId: 't-fold-2', name: 'read', arguments: '{}' })
    host.emit('gc', 'tool/result', { callId: 't-fold-2' })
    host.finish('gc', 'Migration guide verified.')

    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.finish('gb', 'Summary for Chief.')
    await settle(() => host.agentOf('gb').calls.length === 2)
    host.begin('gb')
    host.finish('gb', 'Summary for Reviewer.')

    await settle(() => host.agentOf('ga').calls.length === 1 && host.agentOf('gd').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Chief got summary.')
    host.begin('gd')
    host.finish('gd', 'Reviewer got summary.')
    await waitRound(r)
    assert.deepEqual(activeRoomWorks('r1'), [])
  }
})

test('busy worker receiving two waiterless room deliveries from the same caller for distinct live child works re-delivers both', async (t) => {
  const host = await start(
    t,
    { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } },
    undefined,
    undefined,
    { d: {} },
  )
  const room = rt.roomOf('r1')
  const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
  const c1 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p1.workId }).children[0].work
  const c2 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p2.workId }).children[0].work

  // Tester is busy on an earlier room turn while both waiterless calls from Writer join it.
  host.agentOf('gc').followup({
    id: 'u-busy',
    content: [{ type: 'text', text: 'Busy room turn' }],
    source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-busy-other', senderSessionId: 'r1' },
  })
  host.begin('gc')
  host.emit('gc', 'user/message', {
    content: [{ type: 'text', text: 'Check release notes' }],
    source: { kind: 'bot', role: 'room', roomId: 'r1', askedBy: 'b', workId: c1.workId, batchKey: c1.workId, exchangeId: 'ex-join-c1', senderSessionId: 'r1' },
  })
  host.emit('gc', 'user/message', {
    content: [{ type: 'text', text: 'Check migration guide' }],
    source: { kind: 'bot', role: 'room', roomId: 'r1', askedBy: 'b', workId: c2.workId, batchKey: c2.workId, exchangeId: 'ex-join-c2', senderSessionId: 'r1' },
  })

  const before = host.agentOf('gc').calls.length
  host.finish('gc', 'Finished unrelated busy turn.')
  await settle(() => host.agentOf('gc').calls.length >= before + 2)
  const redelivered = host.agentOf('gc').calls.slice(before).map(msg => msg.source?.workId ?? msg.source?.batchKey)
  assert.deepEqual(redelivered, [c1.workId, c2.workId], 'both live pending child works must be re-delivered when busy turn finishes')
})

test('concurrent nested calls settle strictly by workId and unwind orphaned parent while caller runs another parent', async (t) => {
  // 1) Writer holds P1 (Chief) and P2 (Reviewer) and has child calls C1 (for P1) and C2 (for P2) on Tester.
  // When Tester finishes C1 late, only P1 wakes; C2 (Reviewer P2) stays pending untouched.
  {
    const host = await start(
      t,
      { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } },
      undefined,
      undefined,
      { d: {} },
    )
    const room = rt.roomOf('r1')
    const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
    const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
    rt.coordDb.parkWaiting(p1.workId)
    rt.coordDb.parkWaiting(p2.workId)
    const c1 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p1.workId }).children[0].work
    const c2 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p2.workId }).children[0].work

    await rt.lateRoomReply('gc', { roomId: 'r1', workId: c1.workId, exchangeId: 'ex-c1-late' }, 'Release notes check complete.', { toolCount: 1 })
    await settle(() => host.agentOf('r1').calls.length === 1)
    const wake = host.takePost()
    assert.equal(wake.source.parentWorkId, p1.workId)
    assert.equal(rt.coordDb.getWork(c2.workId)?.status, 'running', 'C2 (Reviewer parent) must remain untouched when C1 settles P1')
    assert.equal(rt.coordDb.getWork(p2.workId)?.status, 'waiting', 'P2 (Reviewer parent) must remain waiting')
  }

  // 2) Writer holds P1 (Chief) and P2 (Reviewer) and is actively running P2's turn when P1's only
  // child (Tester) exits with [PASS] -> P1 unwinds cleanly without touching P2.
  {
    const host = await start(
      t,
      { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } },
      undefined,
      undefined,
      { d: {} },
    )
    const room = rt.roomOf('r1')
    const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
    const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
    rt.coordDb.parkWaiting(p1.workId)
    const c1 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p1.workId }).children[0].work

    // Writer is actively running P2's turn (unrelated to P1).
    host.agentOf('gb').followup({
      id: 'w-running-p2',
      content: [{ type: 'text', text: 'Work on Reviewer task' }],
      source: { kind: 'bot', role: 'room', roomId: 'r1', askedBy: 'd', workId: p2.workId, exchangeId: 'ex-w-run-p2', senderSessionId: 'r1' },
    })
    host.begin('gb')

    // Tester finishes C1 (P1's only child) late with [PASS] -> C1 closes and unwinds P1 while P2 stays running.
    host.agentOf('gc').followup({
      id: 't-running-c1',
      content: [{ type: 'text', text: 'Check for P1' }],
      source: { kind: 'bot', role: 'room', roomId: 'r1', askedBy: 'b', workId: c1.workId, exchangeId: 'ex-t-c1', senderSessionId: 'r1' },
    })
    host.begin('gc')
    host.finish('gc', '[PASS]')

    await settle(() => rt.coordDb.getWork(p1.workId)?.status === 'stopped')
    assert.equal(rt.coordDb.getWork(p2.workId)?.status, 'running', 'active P2 parent work must remain untouched')
    host.finish('gb', 'Reviewer task finished.')
  }
})

test('startup settleRoomBatches recovers completed cold delivery and keeps parents with unread child results', async (t) => {
  // 1) Startup settleRoomBatches queries cold DSH delivery status for a persisted child call work
  // that already completed before restart, settles it, and wakes its waiting parent cleanly.
  {
    let host
    host = await start(
      t,
      { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' } },
      { agents: { get: id => host?.agentOf(id) } },
      undefined,
      { d: {} },
    )
    const room = rt.roomOf('r1')
    const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
    const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
    rt.coordDb.parkWaiting(p1.workId)
    rt.coordDb.parkWaiting(p2.workId)
    const c1 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p1.workId }).children[0].work
    const c2 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p2.workId }).children[0].work
    rt.coordDb.recordDirectDeliveryAttempt({ workId: c1.workId, idempotencyKey: 'dk-c1-done', sessionId: 'gc' })
    rt.coordDb.recordDirectDeliveryAttempt({ workId: c2.workId, idempotencyKey: 'dk-c2-queued', sessionId: 'gc' })
    host.agentOf('gc').session.snapshotEvents = () => []
    host.agentOf('gc').inbox.nextTurn.push({
      id: 'parked-c2',
      content: [{ type: 'text', text: 'Migration check' }],
      source: { kind: 'ds-bot', role: 'room', roomId: 'r1', askedBy: 'b', workId: c2.workId, idempotencyKey: 'dk-c2-queued' },
    })
    const origQuery = rt.queryDeliveryStatus
    rt.queryDeliveryStatus = async (sid, query, opts) => {
      if (sid === 'gc' && query?.idempotencyKey === 'dk-c1-done') {
        return { status: 'completed', turn: 1, assistantText: 'Release notes verified before restart.', toolCalls: 1 }
      }
      return origQuery(sid, query, opts)
    }
    t.after(() => { rt.queryDeliveryStatus = origQuery })

    await rt.settleRoomBatches()
    await settle(() => host.agentOf('r1').calls.length === 1)
    const wakePost = host.takePost()
    assert.equal(wakePost.source.parentWorkId, p1.workId, 'recovered completed C1 must wake P1')
    assert.equal(rt.coordDb.getWork(c2.workId)?.status, 'running', 'queued C2 (P2) must stay active')
  }

  // 2) Startup settleRoomBatches visits parent P1 with an unread completed child result while Writer
  // has P2 queued: P1 is resumed (not dropped) and delivers the final summary to Chief.
  {
    let host
    host = await start(
      t,
      { members: ['a', 'b', 'c', 'd'], sessions: { a: 'ga', b: 'gb', c: 'gc', d: 'gd' }, log: [{ seq: 1, who: 'Tester', botId: 'c', text: 'Fact-check done.' }], seq: 1 },
      { agents: { get: id => host?.agentOf(id) } },
      undefined,
      { d: {} },
    )
    const room = rt.roomOf('r1')
    const p1 = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
    const p2 = rt.openRoomCall(room, 'd', [rt.botOf('b')]).children[0].work
    rt.coordDb.parkWaiting(p1.workId)
    const c1 = rt.openRoomCall(room, 'b', [rt.botOf('c')], { parentWorkId: p1.workId }).children[0].work
    rt.coordDb.updateApiMeta(p1.workId, () => ({
      done: ['Tester'],
      doneIds: ['c'],
      results: [{ name: 'Tester', botId: 'c', seq: 1 }],
      worked: true,
    }))
    rt.coordDb.settleWork({ workId: c1.workId, outcome: 'done', force: true, summary: 'Fact-check done.', resultRef: 'G1' })
    rt.coordDb.recordDirectDeliveryAttempt({ workId: p2.workId, idempotencyKey: 'dk-p2-gb', sessionId: 'gb' })
    host.agentOf('gb').session.snapshotEvents = () => []
    host.agentOf('gb').inbox.nextTurn.push({
      id: 'parked-p2',
      content: [{ type: 'text', text: 'Resume Reviewer task' }],
      source: { kind: 'ds-bot', role: 'room', roomId: 'r1', askedBy: 'd', workId: p2.workId, exchangeId: 'ex-w-res-p2', idempotencyKey: 'dk-p2-gb' },
    })

    await rt.settleRoomBatches()
    await settle(() => host.agentOf('r1').calls.length === 1)
    assert.ok(rt.coordDb.getWork(p1.workId)?.status !== 'stopped', 'parent P1 with unread finished child result must not be pruned')
    const wakePost = host.takePost()
    assert.equal(wakePost.source.parentWorkId, p1.workId)

    // Replay C1's wake into a round -> Writer resumes P1 and delivers summary to Chief!
    const gbBefore = host.agentOf('gb').calls.length
    const r = host.round('c-wake-p1', wakePost)
    await settle(() => host.agentOf('gb').calls.length === gbBefore + 1)
    const resumedWriterCall = host.begin('gb')
    assert.equal(resumedWriterCall.source.resumedUpstream, true)
    host.finish('gb', 'Chief summary ready.')
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Chief got recovered summary.')
    await waitRound(r)
  }
})

test('stopMemberWork and stopRoomWork kill running background shell jobs, isolate sessions, tolerate kill errors, suppress stopped job wakeups without dropping queued/joined work, and recover on REPLY_KIND/schedule', async (t) => {
  const killed = []
  let jobsByOwner = {
    gb: [
      { id: 'bg-job-err', status: 'running' },
      { id: 'bg-job-1', status: 'running' },
    ],
    b: [{ id: 'dm-job-1', status: 'running' }],
  }
  const fakeJobs = {
    list: (sessionId) => jobsByOwner[sessionId] ?? [],
    kill: (jobId, owner, reason) => {
      killed.push({ jobId, owner, reason })
      if (jobId === 'bg-job-err') throw new Error('unknown job bg-job-err')
      const list = jobsByOwner[owner] ?? []
      const target = list.find(j => j.id === jobId)
      if (!target || target.status !== 'running') return 'already-finished'
      jobsByOwner[owner] = list.map(j => (j.id === jobId ? { ...j, status: 'stopping' } : j))
      return 'requested'
    },
  }
  let host
  const liveAgents = new Map()
  host = await start(t, { mode: 'open' }, {
    jobs: fakeJobs,
    agents: { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) },
  })

  // Register gb as live in memory and mirror real dsh-agent-loop cancel(reason, { keepInbox }) contract:
  // without `{ keepInbox: true }`, cancel clears inbox.nextStep and inbox.nextTurn!
  const gbAgent = host.agentOf('gb')
  const origCancel = gbAgent.cancel.bind(gbAgent)
  gbAgent.cancelCalls = []
  gbAgent.cancel = (reason, options) => {
    gbAgent.cancelCalls.push({ reason, options })
    if (options?.keepInbox !== true) {
      gbAgent.inbox.nextStep.length = 0
      gbAgent.inbox.nextTurn.length = 0
    }
    return origCancel(reason)
  }
  liveAgents.set('gb', gbAgent)

  // Enqueue pre-existing tool-jobs notices in gb's inbox before stopping.
  gbAgent.inbox.nextStep.push({ id: 'queued-tj-1', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bg-job-1 (bash: sleep) finished [status: killed]' }] })
  gbAgent.inbox.nextTurn.push({ id: 'queued-tj-2', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bg-job-err (bash: sleep) finished [status: killed]' }] })

  const stoppedSingle = await rt.stopMemberWork('r1', 'b')
  assert.equal(stoppedSingle, true)
  // Both group jobs attempted despite bg-job-err throwing; DM job untouched.
  assert.equal(killed.some(k => k.jobId === 'bg-job-err' && k.owner === 'gb'), true)
  assert.equal(killed.some(k => k.jobId === 'bg-job-1' && k.owner === 'gb' && k.reason === 'stopped in group'), true)
  assert.equal(killed.some(k => k.owner === 'b'), false)
  assert.equal(jobsByOwner.b[0].status, 'running')
  assert.equal(gbAgent.inbox.nextStep.length, 0)
  assert.equal(gbAgent.inbox.nextTurn.length, 0)

  // Late tool-jobs settlement for killed bg-job-1 arriving via inbox/spliced is removed immediately.
  const lateMsg = { id: 'late-tj-3', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bg-job-1 (bash: sleep) finished [status: killed]' }] }
  gbAgent.inbox.nextTurn.push(lateMsg)
  host.emit('gb', 'agent/inbox/spliced', { target: 'next-turn', inserted: [lateMsg] })
  await settle(() => gbAgent.inbox.nextTurn.length === 0)

  // Late tool-jobs turn that raced into user/message must cancel with `{ keepInbox: true }`
  // so queued real work survives, AND must redeliver concurrent `entry.joined` room requests on turn/end!
  const queuedRealWork = { id: 'real-work-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'New real assignment' }] }
  gbAgent.inbox.nextTurn.push(queuedRealWork)
  const postsBefore = rt.roomOf('r1').log.length
  const cancelsBefore = gbAgent.cancelCalls.length
  const gbCallsBefore = gbAgent.calls.length
  host.emit('gb', 'turn/start', { turn: 77 })
  host.emit('gb', 'user/message', { source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bg-job-err (bash: sleep) finished [status: killed]' }] })
  // Simulate a fresh group call steered into this suppressed turn before turn/end.
  host.emit('gb', 'user/message', {
    source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-joined-during-suppressed', senderSessionId: 'r1', askedBy: 'a' },
    content: [{ type: 'text', text: 'Fresh room task' }],
  })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Should never post to room' }] } })
  host.emit('gb', 'turn/end', { turn: 77, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })
  await settle(() => gbAgent.cancelCalls.length > cancelsBefore)
  assert.equal(gbAgent.cancelCalls.at(-1).options?.keepInbox, true, 'suppressive cancel must pass { keepInbox: true }')
  assert.equal(gbAgent.inbox.nextTurn.some(m => m.id === 'real-work-1'), true, 'queued real work must not be wiped by suppressive cancel')
  assert.equal(rt.roomOf('r1').log.length, postsBefore, 'suppressed fake turn must not post lateRoomReply')
  await settle(() => gbAgent.calls.length > gbCallsBefore)
  assert.equal(gbAgent.calls.at(-1).source?.exchangeId, 'ex-joined-during-suppressed', 'joined room call must be redelivered on suppressed turn/end')

  // After waking via REPLY_KIND (`user-question-reply`) or `schedule`, a new background job's notice is NOT suppressed!
  const newJobNotice = { id: 'new-tj-1', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bg-job-fresh (bash: build) finished [status: completed]' }] }
  gbAgent.inbox.nextTurn.length = 0
  host.emit('gb', 'agent/inbox/spliced', { target: 'next-turn', inserted: [{ id: 'reply-wake', source: { kind: 'user-question-reply' } }] })
  gbAgent.inbox.nextTurn.push(newJobNotice)
  host.emit('gb', 'agent/inbox/spliced', { target: 'next-turn', inserted: [newJobNotice] })
  assert.equal(gbAgent.inbox.nextTurn.some(m => m.id === 'new-tj-1'), true, 'new job notice after REPLY_KIND wake must not be dropped')

  // stopRoomWork also stops newly running group jobs.
  jobsByOwner.gb = [{ id: 'bg-job-2', status: 'running' }]
  rt.live.set('gb', { turn: 1 })
  const stoppedRoom = await host.call('stop-room-work', { roomId: 'r1' })
  assert.equal(stoppedRoom.ok, true)
  assert.equal(stoppedRoom.value, true)
  assert.equal(killed.some(k => k.jobId === 'bg-job-2' && k.owner === 'gb'), true)
})

test('stopMemberWork cancels pending approvals (including real subagent lineage), stops subagent jobs without reviving disposed children, and does not supersede co-room task reviews', async (t) => {
  const killed = []
  let jobsByOwner = {
    'sub-child-1': [{ id: 'sub-job-1', status: 'running' }],
  }
  const subAgent = {
    id: 'sub-child-1',
    session: { id: 'sub-child-1', header: { parentSession: 'gb', origin: 'subagent' } },
    cancelled: [],
    cancel(reason) { this.cancelled.push(reason) },
  }
  const fakeAgents = new Map([['sub-child-1', subAgent]])
  const fakeJobs = {
    list: (sessionId) => jobsByOwner[sessionId] ?? [],
    kill: (jobId, owner, reason) => {
      killed.push({ jobId, owner, reason })
      jobsByOwner[owner] = (jobsByOwner[owner] ?? []).map(j => (j.id === jobId ? { ...j, status: 'killed' } : j))
      return 'requested'
    },
  }
  const resolvedIds = []
  const host = await start(t, { mode: 'open' }, {
    jobs: fakeJobs,
    agents: { list: () => [...fakeAgents.values()], get: id => fakeAgents.get(id) },
    subagents: {
      interrupt: async (childId) => { fakeAgents.delete(childId) },
    },
  })
  const origResolve = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (sid) => {
    resolvedIds.push(sid)
    return origResolve(sid)
  }

  const cancelledSessions = []
  const origCancelApprovals = rt.cancelApprovals
  let reviewCancelCalled = false
  const origCancelReviews = rt.cancelApprovalReviews
  rt.cancelApprovals = (sid) => { cancelledSessions.push(sid); origCancelApprovals?.(sid) }
  rt.cancelApprovalReviews = (...args) => { reviewCancelCalled = true; return origCancelReviews?.(...args) }

  // Parent turn is idle, only descendant subagent + subagent job are active.
  // Interrupting sub-child-1 removes it from fakeAgents; stopSessionJobs must NOT call resolveAgent('sub-child-1')!
  const stoppedSub = await rt.stopMemberWork('r1', 'b')
  assert.equal(stoppedSub, true)
  assert.equal(killed.some(k => k.jobId === 'sub-job-1' && k.owner === 'sub-child-1'), true)
  assert.equal(cancelledSessions.includes('sub-child-1'), true)
  assert.equal(cancelledSessions.includes('gb'), true)
  assert.equal(resolvedIds.includes('sub-child-1'), false, 'must not revive interrupted subagent via resolveAgent')
  assert.equal(resolvedIds.includes('gb'), false, 'idle parent session must not be revived by clearQueuedToolJobNotices')
  assert.equal(reviewCancelCalled, false)

  // Real approvals.js lineageSessionIds check: a pending approval owned by a descendant subagent
  // must make waitsForApproval('gb') === true and be cancelled by stopMemberWork('r1', 'b') even when parent is idle!
  rt.cancelApprovals = origCancelApprovals
  jobsByOwner = {}
  const subApprovalAgent = { id: 'sub-child-approval', session: { id: 'sub-child-approval', header: { parentSession: 'gb', origin: 'subagent' } } }
  const approvalHandler = host.ctx.listeners.get('approval/request')?.[0]
  assert.equal(typeof approvalHandler, 'function')
  const approvalPromise = approvalHandler({
    agent: subApprovalAgent,
    toolName: 'bash',
    reason: 'subagent approval test',
  }, () => 'rejected')
  await settle(() => rt.waitsForApproval('gb') === true)
  const stoppedApprovalOnly = await rt.stopMemberWork('r1', 'b')
  assert.equal(stoppedApprovalOnly, true)
  assert.equal(rt.waitsForApproval('gb'), false)
  const decision = await approvalPromise
  assert.equal(decision, 'cancelled')
})

test('stopMemberWork/stopRoomWork surface resolveAgent failures after running cleanup, keep job suppression if inbox.remove returns false, and preserve ended subagent job lineage across agent/disposed', async (t) => {
  const killed = []
  let jobsByOwner = {
    gb: [{ id: 'bg-job-fail-cleanup', status: 'running' }],
    'sub-ended-job': [{ id: 'sub-orphan-job', status: 'running' }],
  }
  const fakeJobs = {
    list: (sessionId) => jobsByOwner[sessionId] ?? [],
    kill: (jobId, owner, reason) => {
      killed.push({ jobId, owner, reason })
      jobsByOwner[owner] = (jobsByOwner[owner] ?? []).map(j => (j.id === jobId ? { ...j, status: 'killed' } : j))
      return 'requested'
    },
  }
  const subEndedAgent = {
    id: 'sub-ended-job',
    session: { id: 'sub-ended-job', header: { parentSession: 'gb', origin: 'subagent' } },
  }
  const liveAgents = new Map([['sub-ended-job', subEndedAgent]])
  const host = await start(t, { mode: 'open' }, {
    jobs: fakeJobs,
    agents: { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) },
  })

  // 1) Ended subagent with a still-running background job survives `agent/disposed` -> `forgetSessionTurn`
  //    so `stopMemberWork` still finds and kills its orphaned job.
  for (const fn of host.ctx.listeners.get('subagent/start') ?? []) fn({ id: 'sub-ended-job' })
  for (const fn of host.ctx.listeners.get('subagent/end') ?? []) fn({ id: 'sub-ended-job', stopReason: 'completed' })
  liveAgents.delete('sub-ended-job')
  for (const fn of host.ctx.listeners.get('agent/disposed') ?? []) fn({ agent: { id: 'sub-ended-job' } })
  const stoppedOrphan = await rt.stopMemberWork('r1', 'b')
  assert.equal(stoppedOrphan, true)
  assert.equal(killed.some(k => k.jobId === 'sub-orphan-job' && k.owner === 'sub-ended-job'), true, 'ended+disposed subagent running job must still be killed')

  // 2) `agent/inbox/spliced` must NOT consume stopped jobId when `inbox.remove` returns false
  //    (message already dequeued by the agent loop), so `user/message` still suppresses the fake turn.
  const gbAgent = host.agentOf('gb')
  const origCancel = gbAgent.cancel.bind(gbAgent)
  gbAgent.cancelCalls = []
  gbAgent.cancel = (reason, options) => {
    gbAgent.cancelCalls.push({ reason, options })
    return origCancel(reason)
  }
  liveAgents.set('gb', gbAgent)
  jobsByOwner.gb = [{ id: 'bg-job-raced', status: 'running' }]
  assert.equal(await rt.stopMemberWork('r1', 'b'), true)
  // Also verify forgetSessionTurn does not wipe stoppedJobIdsBySession before late settlement arrives.
  rt.forgetSessionTurn('gb')
  const racedNotice = { id: 'already-dequeued-msg', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bg-job-raced (bash: sleep) finished [status: killed]' }] }
  // Message is NOT in inbox -> inbox.remove returns false!
  host.emit('gb', 'agent/inbox/spliced', { target: 'next-turn', inserted: [racedNotice] })
  const cancelsBefore = gbAgent.cancelCalls.length
  host.emit('gb', 'turn/start', { turn: 88 })
  host.emit('gb', 'user/message', { source: racedNotice.source, content: racedNotice.content })
  await settle(() => gbAgent.cancelCalls.length > cancelsBefore)
  assert.equal(gbAgent.cancelCalls.at(-1).options?.keepInbox, true, 'raced tool-jobs turn must still be suppressed when inbox.remove returned false')
  host.emit('gb', 'turn/end', { turn: 88, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })

  // 3) When `resolveAgent` fails for a running member, `stopRoomWork` still cleans up that member's
  //    background jobs AND cancels other running members, but reports the failure instead of `{ ok: true, value: true }`.
  const gcAgent = host.agentOf('gc')
  const origGcCancel = gcAgent.cancel.bind(gcAgent)
  let gcCancelled = 0
  gcAgent.cancel = (reason) => { gcCancelled += 1; return origGcCancel(reason) }
  jobsByOwner.gb = [{ id: 'bg-job-after-resolve-fail', status: 'running' }]
  rt.live.set('gb', { turn: 91 })
  rt.live.set('gc', { turn: 92 })
  const origResolve = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (sid) => {
    if (sid === 'gb') throw new Error('resolveAgent boom for gb')
    return origResolve(sid)
  }
  const postsBeforeFail = rt.roomOf('r1').log.length
  const stopRoomRes = await host.call('stop-room-work', { roomId: 'r1' })
  assert.equal(stopRoomRes.ok, false, 'stop-room-work must report failure when a running member could not be resolved/cancelled')
  assert.match(String(stopRoomRes.error?.message ?? stopRoomRes.error ?? ''), /resolveAgent boom for gb/)
  assert.equal(gcCancelled, 1, 'other running member must still be cancelled')
  assert.equal(killed.some(k => k.jobId === 'bg-job-after-resolve-fail' && k.owner === 'gb'), true, 'cleanup for the failing member must still run')
  const newStoppedForB = rt.roomOf('r1').log.slice(postsBeforeFail).filter(p => p.botId === 'b' && p.kind === 'stopped')
  assert.equal(newStoppedForB.length, 0, 'failing member must not falsely post kind=stopped')
})

test('#2551: post_to_group with @mention of a member already executing the same task privately wakes nobody and merges the input', async (t) => {
  const host = await start(t)
  // Private entry point first: Tester delegates the exact task to Writer directly.
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'c')
  const privateWork = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateWork !== undefined, 'the private delegation opened a tracked work')

  // While a round is running, the group entry point repeats the same task as an explicit
  // @mention — before the fix the `invite` route bypassed admission dedup entirely and
  // woke the same Bot a second time.
  const first = host.round('c1', host.say('@Tester 盯一下文档进度'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 把文档整理好', report_back: false }, 'c')
  assert.match(posted, /Posted in "Ops"/)
  await settle(() => true, 2000)
  assert.equal(host.agentOf('gb').calls.length, 0, 'Writer is never woken for the task it already executes')
  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 0, 'no second room work opened for the duplicate mention')
  const revise = (rt.coordDb.listInbox(privateWork.workId) ?? []).find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated input merged into the single existing execution as a revision')
  assert.match(revise.payload?.text ?? '', /把文档整理好/)

  // The round itself finishes cleanly: Tester answers the user and nobody else was called.
  host.begin('gc')
  host.finish('gc', '已经在处理了。')
  await waitRound(first)
  assert.equal(host.agentOf('gb').calls.length, 0)
})

test('#2551: a fully duplicate delegate_work in a group honestly says no result returns, never promising one', async (t) => {
  const host = await start(t)
  // Writer already executes the exact task from a private delegation.
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a')
  const privateWork = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateWork !== undefined)

  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  const sent = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  assert.match(sent, /already executing this exact task/, 'the answer says the task is already underway')
  assert.match(sent, /no result returns/, 'the answer never promises a result that cannot come')
  assert.doesNotMatch(sent, /Its result returns in the group/)
  await settle(() => true, 2000)
  assert.equal(host.agentOf('gb').calls.length, 0, 'no group child execution was started')
  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 0)
  // The input was still merged into the single running execution — same-caller revision.
  const revise = (rt.coordDb.listInbox(privateWork.workId) ?? []).find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated input merged into the existing execution')
  host.finish('ga', '[PASS]')
  await waitRound(first)
})

test('#2551: a cold-round post_to_group mention of a member already executing the task wakes nobody when the round starts and never double-merges', async (t) => {
  const host = await start(t)
  // Private entry point first: Tester delegates the exact task to Writer directly.
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'c')
  const privateWork = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateWork !== undefined, 'the private delegation opened a tracked work')

  // The group entry point repeats the same task while NO round is running: the post queues
  // cold, so the admission dedup must already have removed Writer from its speakers — before
  // the fix a queued @mention bypassed dedup entirely and woke the Bot a second time.
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 把文档整理好', report_back: false }, 'c')
  assert.match(posted, /Nobody answers it again/, 'the receipt says nobody was woken for the duplicate')
  await settle(() => host.agentOf('r1').calls.length === 1)

  // The round starts and consumes the post: Writer must never be called.
  const first = host.round('c-cold', host.takePost())
  await waitRound(first)
  await settle(() => true, 500)
  assert.equal(host.agentOf('gb').calls.length, 0, 'Writer is never woken for the task it already executes')

  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 0, 'no second execution opened for the duplicate mention')
  const revisions = (rt.coordDb.listInbox(privateWork.workId) ?? []).filter(msg => msg.kind === 'revise')
  assert.equal(revisions.length, 1, 'the repeated input merged exactly once — admission time only, never again at round time')
  assert.match(revisions[0].payload?.text ?? '', /把文档整理好/)
})

test('#2551: an active group invite is visible to private dedup — a repeat private delegation launches no second execution', async (t) => {
  const host = await start(t)
  // The user invites Writer in the group with the task; the round starts and Writer is
  // actively executing it there — with no work row of its own, because an invite opens none.
  const first = host.round('c1', host.say('@Writer 把文档整理好'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')

  // A peer privately repeats the exact same task. Before the fix nothing matched the active
  // invite (no work row exists for it), so a second, parallel execution launched.
  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'c'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `expected duplicate_goal, got: ${error.message}`)
      assert.equal(error.details?.merged, false, 'nothing can merge into a group invite execution')
      assert.match(error.message, /already executing this exact task/)
      return true
    },
  )
  const privateWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .filter(work => work.kind !== 'foreground' && !work.roomId)
  assert.equal(privateWorks.length, 0, 'no parallel private execution is spawned')

  // Once Writer finishes the invite, a fresh delegation of the same goal is a new task.
  host.finish('gb', '整理好了。')
  await waitRound(first)
  await settle(() => true, 300)
  const admitted = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'c')
  assert.match(admitted, /Delegated/, 'after the invite execution finished, re-assignment is a fresh task')
})

test('#2551: a queued cold-round group invite is visible to private dedup before its round even starts', async (t) => {
  let host
  host = await start(t, undefined, { agents: { get: id => host?.agentOf(id) } })
  // Tester posts the task into the group while no round is running: the mention queues in
  // the group Session's inbox — nothing has started, no round exists yet.
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 把文档整理好', report_back: false }, 'c')
  assert.match(posted, /Posted in "Ops"/)
  await settle(() => host.agentOf('r1').calls.length === 1)
  assert.equal(host.agentOf('gb').calls.length, 0, 'nothing started yet: the post is still queued')

  // A private repeat of the exact task while the invite is still queued must not launch a
  // parallel execution — the queued post already carries the assignment.
  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a'),
    (error) => error.code === 'coordination/duplicate_goal',
  )
  const privateWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .filter(work => work.kind !== 'foreground' && !work.roomId)
  assert.equal(privateWorks.length, 0, 'no parallel private execution is spawned')

  // The queued invite itself still executes once its round starts.
  const first = host.round('c-queued', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '整理好了。')
  await waitRound(first)
})

test('#2551: a cold-round duplicate delegate_work in a group persists the accurate receipt and its request_id replay repeats it, never the false promise', async (t) => {
  const host = await start(t)
  // Writer already executes the exact task from a private delegation.
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a')
  const privateWork = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateWork !== undefined)

  // Warm up the group session binding, then let the round finish completely: what follows
  // is a genuinely cold admission — no round is running when the tool executes.
  const warmup = host.round('c0', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(warmup)
  await settle(() => true, 300)

  // Cold-round duplicate with a request_id: before the fix the tool returned and persisted
  // "Called … Its result returns in the group" BEFORE dedup rejected the invite, and the
  // request_id replay repeated that false promise of a result that could never come.
  const receipt = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'cold-dup-1' }, 'ga')
  assert.match(receipt, /already executing this exact task/, 'the receipt says the task is already underway')
  assert.match(receipt, /no result returns/, 'the receipt never promises a result that cannot come')
  assert.doesNotMatch(receipt, /Its result returns in the group/)
  await settle(() => true, 500)
  assert.equal(host.agentOf('gb').calls.length, 0, 'no group execution was started')
  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 0)
  const revisions = (rt.coordDb.listInbox(privateWork.workId) ?? []).filter(msg => msg.kind === 'revise')
  assert.equal(revisions.length, 1, 'the input merged exactly once at admission')

  // The request_id replay must return exactly what happened — the duplicate receipt — and
  // never spawn anything.
  const replay = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'cold-dup-1' }, 'ga')
  assert.equal(replay, receipt, 'the replay returns the persisted accurate receipt verbatim')
  assert.doesNotMatch(replay, /Its result returns in the group/)
  assert.equal(host.agentOf('gb').calls.length, 0)
})

test('#2551: a Bot-sent cold-round @mention registers as an active invite — private DM dedup sees the execution while it runs', async (t) => {
  const host = await start(t)
  // Tester posts the task into the group while no round is running: a Bot-authored cold
  // mention queues in the group Session's inbox.
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer 把文档整理好', report_back: false }, 'c')
  assert.match(posted, /Posted in "Ops"/)
  await settle(() => host.agentOf('r1').calls.length === 1)

  // The round starts and Writer begins executing the invite. A Bot-authored invite opens no
  // work row, so unless the round-armed invite registers as active, a private repeat
  // delegation launches a parallel execution — exactly what happened before the fix.
  const first = host.round('c-bot-cold', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 0, 'an invite opens no work row of its own')

  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `expected duplicate_goal, got: ${error.message}`)
      assert.match(error.message, /already executing this exact task/)
      return true
    },
  )
  const privateWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .filter(work => work.kind !== 'foreground' && !work.roomId)
  assert.equal(privateWorks.length, 0, 'no parallel private execution is spawned')

  host.finish('gb', '整理好了。')
  await waitRound(first)
})

test('#2551: round-end cleanup never erases a newer round\'s invite — the same task re-posted in the next round stays visible to private dedup', async (t) => {
  const host = await start(t)
  // Round 1: the user invites Writer with the task; Writer executes and finishes.
  const first = host.round('c-r1', host.say('@Writer 把文档整理好'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', '整理好了。')
  await waitRound(first)
  await settle(() => true, 300)

  // Round 2: the exact same words are a NEW execution, not the old one. Its invite must
  // register under the new round — before the fix the registration folded into round 1's
  // entry, and round 1's end-of-round cleanup erased the visibility of round 2's execution.
  const second = host.round('c-r2', host.say('@Writer 把文档整理好'))
  await settle(() => host.agentOf('gb').calls.length === 2)
  host.begin('gb')

  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'c'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `round 2's active invite must be visible: ${error.message}`)
      return true
    },
  )
  const privateWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .filter(work => work.kind !== 'foreground' && !work.roomId)
  assert.equal(privateWorks.length, 0, 'no parallel private execution is spawned')

  host.finish('gb', '整理好了，第二遍。')
  await waitRound(second)
})

test('#2551: two cold-round duplicate explicit group delegations (progress posts) return the accurate duplicate receipt and its request_id replay repeats it', async (t) => {
  let host
  host = await start(t, undefined, { agents: { get: id => host?.agentOf(id) } })
  // Warm up the group session binding, then let the round finish completely: what follows
  // is a genuinely cold admission — no round is running when the delegations execute.
  const warmup = host.round('c0', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(warmup)
  await settle(() => true, 300)

  // NO prior execution anywhere: the ONLY evidence of the first delegation is its own
  // queued post. Explicit delegations post with `progress: true` (the delegating turn is
  // still running), which the queued-post invite scan used to skip wholesale — so the
  // second admission could never see the first, and both receipt and replay lied.
  const first = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'grp-dup-1' }, 'ga')
  assert.match(first, /Called Writer in "Ops"/, `the first delegation is admitted: ${first}`)
  assert.match(first, /Its result returns in the group/)
  await settle(() => host.agentOf('r1').calls.length === 1)

  const second = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'grp-dup-2' }, 'ga')
  assert.match(second, /already executing this exact task/, `the second call admits nothing new: ${second}`)
  assert.match(second, /no result returns/, 'the receipt never promises a result that cannot come')
  assert.doesNotMatch(second, /Its result returns in the group/)

  const replay = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'grp-dup-2' }, 'ga')
  assert.equal(replay, second, 'the request_id replay returns the persisted accurate receipt verbatim')
  assert.doesNotMatch(replay, /Its result returns in the group/)

  // The first delegation still executes exactly once when its round starts.
  await settle(() => host.agentOf('r1').calls.length === 2)
  const round1 = host.round('c-explicit-1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 1, 'exactly one execution opened for the two duplicate delegations')
  host.begin('gb')
  host.finish('gb', '整理好了。')
  // Writer's result wakes Chief for synthesis; the round closes only after that turn.
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(round1)

  // The duplicate post's own round consumes it without waking anyone or opening anything.
  const round2 = host.round('c-explicit-2', host.takePost())
  await waitRound(round2)
  assert.equal(host.agentOf('gb').calls.length, 1, 'the duplicate post never wakes Writer a second time')
  assert.equal(rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call').length, 0, 'the single execution has settled')
})

test('#2551: an all-deduplicated cold-round nested delegation never strands the parent work in waiting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  // Tester already executes the exact task privately, so any group delegation of it dedups.
  await host.tool('delegate_work', { to: 'Tester', goal: '核对数据' }, 'a')
  const privateChild = rt.coordDb.listWorks({ botId: 'c', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateChild !== undefined, 'the private delegation opened a tracked work')

  // Chief delegates to Writer in the group; Writer's turn runs late past the grace so the
  // round CLOSES — what follows is a genuinely cold nested delegation.
  const first = host.round('c1', host.say('@Chief ask Writer to coordinate the check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '协调数据核对' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'w-slow', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // Cold nested delegation: the relay queues in the group session instead of running in a
  // live round. The caller's tool result is already the honest duplicate receipt.
  const nested = await host.tool('delegate_work', { to: 'Tester', goal: '核对数据' }, 'gb')
  assert.match(nested, /already executing this exact task|Nothing new started|no result returns|Not sent again/i, `the nested receipt is honest: ${nested}`)
  await settle(() => host.agentOf('r1').calls.length === 1)
  const childRelay = host.takePost()
  host.emit('gb', 'tool/result', { callId: 'w-slow' })
  host.finish('gb', '核对已经有人在做了。')
  await settle(() => true, 500)

  const writerWork = activeCallWorks('r1').find(work => work.botId === 'b')
  assert.ok(writerWork !== undefined, "Writer's call work is parked on the queued relay")

  // The cold round consumes the relay: every target deduplicates, no child work opens, and
  // the relay resolves to NOTHING. The parent must settle instead of stranding in waiting.
  const round2 = host.round('c2', childRelay)
  await waitRound(round2)
  await settle(() => true, 500)

  assert.equal(host.agentOf('gc').calls.length, 0, 'Tester is never woken for the task it already executes')
  assert.equal(rt.coordDb.listWorks({ botId: 'c', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call').length, 0, 'no child work opened for the duplicate')

  const after = rt.coordDb.getWork(writerWork.workId)
  assert.notEqual(after?.status, 'waiting', 'the parent must not stay parked on an obligation that never existed')
  assert.ok(after === undefined || ['done', 'failed', 'stopped'].includes(after.status)
    || rt.coordDb.listWaits({ workId: writerWork.workId, status: 'open' }).length > 0,
  `the parent work settles cleanly (status: ${after?.status})`)
})

test('#2551: a partially deduped cold-round Bot invite registers the surviving Bot as an active invite', async (t) => {
  const host = await start(t)
  // Writer already executes the exact task privately: it dedups out of the cold-round post.
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a')
  const privateWork = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateWork !== undefined)

  // Chief posts one cold-round invite targeting BOTH Writer and Tester: admission dedups
  // Writer, Tester survives — and Tester's surviving invite MUST register as an active
  // execution when the round arms it, or a private repeat delegates the same task twice.
  const posted = await host.tool('post_to_group', { group: 'Ops', message: '@Writer @Tester 把文档整理好', report_back: false }, 'ga')
  assert.match(posted, /Posted in "Ops"/)
  await settle(() => host.agentOf('r1').calls.length === 1)
  const first = host.round('c-partial', host.takePost())
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.equal(host.agentOf('gb').calls.length, 0, 'Writer is deduped: never woken by the group post')
  host.begin('gc')

  // The surviving Tester executes the invite with no work row of its own: a private repeat
  // of the same task must see it instead of launching a parallel execution.
  assert.equal(rt.coordDb.listWorks({ botId: 'c', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call').length, 0, 'an invite opens no work row of its own')
  await assert.rejects(
    host.tool('delegate_work', { to: 'Tester', goal: '把文档整理好' }, 'a'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `the surviving Bot's invite must be visible: ${error.message}`)
      assert.match(error.message, /already executing this exact task/)
      return true
    },
  )
  const privateWorks = rt.coordDb.listWorks({ botId: 'c', activeOnly: true, limit: 100 })
    .filter(work => work.kind !== 'foreground' && !work.roomId)
  assert.equal(privateWorks.length, 0, 'no parallel private execution is spawned for Tester')

  host.finish('gc', '整理好了。')
  await waitRound(first)
})

test('#2551: a work-grace timeout while the invited Bot still runs keeps the invite active until the turn ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  // The user invites Writer; Writer starts real work whose grace expires mid-turn: the
  // round moves on and closes while the turn is STILL executing the invited input.
  const first = host.round('c-grace-invite', host.say('@Writer 把文档整理好'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k-grace', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // The invited execution is still underway: consuming the invite on the grace timeout
  // would reopen the duplicate window for the rest of the turn — a private repeat right
  // here must be refused as a duplicate, never spawn a parallel execution.
  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `the invite must stay active while the turn runs: ${error.message}`)
      assert.match(error.message, /already executing this exact task/)
      return true
    },
  )
  const privateWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true, limit: 100 })
    .filter(work => work.kind !== 'foreground' && !work.roomId)
  assert.equal(privateWorks.length, 0, 'no parallel private execution is spawned')

  // When the turn actually finishes the invite retires: re-assignment is a fresh task.
  host.emit('gb', 'tool/result', { callId: 'k-grace' })
  host.finish('gb', '整理好了，在 docs/ 下。')
  await settle(() => true, 500)
  const admitted = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'a')
  assert.match(admitted, /Delegated/, 'after the invited turn finished, re-assignment is a fresh task')
})

test('#2551: a duplicate delegation arriving inside the dequeued save window returns the accurate duplicate receipt', async (t) => {
  let host
  host = await start(t, undefined, { agents: { get: id => host?.agentOf(id) } })
  // A genuinely cold admission: warm the binding, then let the round finish completely.
  const warmup = host.round('c0', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await waitRound(warmup)
  await settle(() => true, 300)

  // The first cold-round delegation is admitted and queued.
  const first = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'save-window-1' }, 'ga')
  assert.match(first, /Called Writer in "Ops"/, `the first delegation is admitted: ${first}`)
  assert.match(first, /Its result returns in the group/)
  await settle(() => host.agentOf('r1').calls.length === 1)
  const relayPost = host.takePost()
  host.emit('r1', 'user/message', relayPost)
  // A real Session consumes its inbox copy when it takes the message up: clear the fake's
  // lanes so the scan cannot see the post through them — the in-flight dequeue lane is the
  // ONLY remaining visibility once the relay starts.
  host.agentOf('r1').inbox.nextTurn.length = 0
  host.agentOf('r1').inbox.nextStep.length = 0

  // Freeze the pipeline inside the exact save window: once the round starts, EVERY team
  // save is held back, so the dequeued post can never reach durable admission before the
  // duplicate delegation below has scanned — the post provably sits in NO scanned queue
  // and NO child work exists while the scan runs. The scan inside the duplicate call
  // itself is exempted (`inDelegate`), or the freeze would deadlock it.
  const originalSave = rt.save
  let gateArmed = false
  let gateHit = false
  let inDelegate = false
  const heldSaves = []
  rt.save = (...args) => {
    if (!gateArmed || inDelegate) return originalSave(...args)
    gateHit = true
    return new Promise((resolve) => {
      heldSaves.push(() => Promise.resolve(originalSave(...args)).then(resolve, resolve))
    })
  }
  try {
    gateArmed = true
    const stop = new AbortController()
    const relayRun = host.tool('group_relay', {}, 'r1', { callId: 'c-save-window', signal: stop.signal })
    relayRun.catch(() => {})
    await settle(() => gateHit === true)
    assert.equal(rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
      .filter(work => work.meta?.kind === 'room_call').length, 0, 'no child work exists inside the save window')
    assert.equal((rt.roomInbox.get('r1') ?? []).length, 0, 'the post is already out of the room inbox')

    // Inside the exact save window the post is in NO scanned queue and NOT yet a child
    // work: a concurrent identical delegation must still see it through the in-flight lane
    // and return — and persist — the accurate duplicate receipt instead of the false
    // "result returns in the group" promise.
    inDelegate = true
    let second
    try {
      second = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'save-window-2' }, 'ga')
    } finally {
      inDelegate = false
    }
    assert.match(second, /already executing this exact task/, `the second call admits nothing new: ${second}`)
    assert.match(second, /no result returns/, 'the receipt never promises a result that cannot come')
    assert.doesNotMatch(second, /Its result returns in the group/)

    // The request_id replay matches the persisted receipt verbatim.
    const replay = await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好', request_id: 'save-window-2' }, 'ga')
    assert.equal(replay, second, 'the request_id replay returns the persisted accurate receipt verbatim')
    assert.doesNotMatch(replay, /Its result returns in the group/)
  } finally {
    rt.save = originalSave
    for (const flush of heldSaves.splice(0)) flush()
  }

  // The first delegation still executes exactly once.
  await settle(() => host.agentOf('gb').calls.length === 1)
  const roomChildren = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call')
  assert.equal(roomChildren.length, 1, 'exactly one execution opened for the two duplicate delegations')
  host.begin('gb')
  host.finish('gb', '整理好了。')
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => true, 500)
})

test('#2551: a target leaving the group while its delegation relay is queued never strands the parent in waiting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  // Chief delegates to Writer in the group; Writer's turn runs past the work grace so the
  // round CLOSES — what follows is a genuinely cold nested delegation.
  const first = host.round('c1', host.say('@Chief ask Writer to coordinate the check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '协调数据核对' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'w-slow-leave', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // Cold nested delegation to Tester: the relay queues in the group session.
  await host.tool('delegate_work', { to: 'Tester', goal: '核对数据' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const childRelay = host.takePost()
  host.emit('gb', 'tool/result', { callId: 'w-slow-leave' })
  host.finish('gb', '核对安排出去了。')
  await settle(
    () => activeCallWorks('r1').some(work => work.botId === 'b' && work.status === 'waiting'),
    SETTLE_MS,
    "Writer's call work parks on the queued relay",
  )

  const writerWork = activeCallWorks('r1').find(work => work.botId === 'b')
  assert.ok(writerWork !== undefined, "Writer's call work is parked on the queued relay")

  // Tester leaves the group BEFORE the relay's round consumes it: the relay resolves to
  // NOTHING because its target became undeliverable — the parent must still settle.
  const room = rt.roomOf('r1')
  room.members = room.members.filter(id => id !== 'c')

  const round2 = host.round('c2', childRelay)
  await waitRound(round2)
  await settle(() => {
    const current = rt.coordDb.getWork(writerWork.workId)
    return current === undefined || ['done', 'failed', 'stopped'].includes(current.status)
  }, SETTLE_MS, () => `the parent work settles cleanly (status: ${rt.coordDb.getWork(writerWork.workId)?.status})`)

  assert.equal(host.agentOf('gc').calls.length, 0, 'the departed Tester is never woken')
  assert.equal(rt.coordDb.listWorks({ botId: 'c', roomId: 'r1', activeOnly: true, limit: 100 })
    .filter(work => work.meta?.kind === 'room_call').length, 0, 'no child work opened for the departed target')

  const after = rt.coordDb.getWork(writerWork.workId)
  assert.notEqual(after?.status, 'waiting', 'the parent must not stay parked on a relay that silently vanished')
  assert.ok(after === undefined || ['done', 'failed', 'stopped'].includes(after.status)
    || rt.coordDb.listWaits({ workId: writerWork.workId, status: 'open' }).length > 0,
  `the parent work settles cleanly (status: ${after?.status})`)
})

test('#2551: an all-deduplicated relay clearing during the parent late-reply save never strands the parent in running', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  // Tester already executes the exact task privately, so any group delegation of it dedups.
  await host.tool('delegate_work', { to: 'Tester', goal: '核对数据' }, 'a')
  const privateChild = rt.coordDb.listWorks({ botId: 'c', activeOnly: true, limit: 100 })
    .find(work => work.kind !== 'foreground' && !work.roomId)
  assert.ok(privateChild !== undefined)

  // Chief delegates to Writer; Writer's turn outlives the grace and the round closes.
  const first = host.round('c1', host.say('@Chief ask Writer to coordinate the check'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '协调数据核对' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'w-slow-race', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await waitRound(first)

  // Cold nested delegation: the relay queues in the group session.
  await host.tool('delegate_work', { to: 'Tester', goal: '核对数据' }, 'gb')
  await settle(() => host.agentOf('r1').calls.length === 1)
  const childRelay = host.takePost()

  // Start consuming the relay CONCURRENTLY with the parent's late reply. The marker is
  // still present when the late reply enters (the round's first awaits have not finished),
  // so the reply posts its progress line and awaits its save — while the round resolves
  // the relay to NOTHING and clears the pending relay in the same window. Before the fix
  // the parent was neither parked nor settled at that point and stranded in `running`.
  const round2 = host.round('c2', childRelay)
  host.emit('gb', 'tool/result', { callId: 'w-slow-race' })
  host.finish('gb', '进度: 核对已经有人在做了。')

  await waitRound(round2)
  await settle(() => true, 800)

  const writerWork = rt.coordDb.listWorks({ botId: 'b', roomId: 'r1', limit: 100 })
    .find(work => work.meta?.kind === 'room_call')
  assert.ok(writerWork !== undefined, "Writer's call work exists")
  const after = rt.coordDb.getWork(writerWork.workId)
  assert.notEqual(after?.status, 'running', 'the finished parent must not strand in running')
  assert.notEqual(after?.status, 'waiting', 'the finished parent must not strand in waiting')
  assert.ok(after === undefined || ['done', 'failed', 'stopped'].includes(after.status)
    || rt.coordDb.listWaits({ workId: writerWork.workId, status: 'open' }).length > 0,
  `the parent work settles cleanly (status: ${after?.status})`)
})

test('#2551: a busy-delivered invite survives the older turn ending and retires only when its own handed-back turn ends', async (t) => {
  const host = await start(t)
  // Turn 1 on Writer's group session is ALREADY running an unrelated task.
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'old-turn-1' },
    content: [{ type: 'text', text: 'earlier unrelated task' }],
  })

  // User posts a group invite for Writer while Writer is busy: roomTurn steers/queues
  // it onto gb and resolves `{ working: true }`, deferring its invite under the NEW
  // exchangeId (NOT `old-turn-1`).
  const round = host.round('c1', host.say('@Writer 整理这份周报'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const inviteCall = host.agentOf('gb').calls[0]
  const inviteExchangeId = inviteCall.source.exchangeId
  assert.ok(inviteExchangeId && inviteExchangeId !== 'old-turn-1')
  await waitRound(round)

  // Turn 1 (`old-turn-1`) sees the steered invite mid-turn (`joined`) and ends: turns.js
  // hands back `inviteExchangeId` for Turn 2 (`gb.calls.length === 2`). Ending Turn 1
  // MUST NOT consume the invite bound to `inviteExchangeId`!
  host.emit('gb', 'user/message', { source: inviteCall.source, content: inviteCall.content })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 2)

  // Turn 2 is now executing `inviteExchangeId`: a duplicate private delegation MUST be
  // rejected as already executing in the group.
  const handbackCall = host.agentOf('gb').calls[1]
  assert.equal(handbackCall.source.exchangeId, inviteExchangeId)
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'user/message', { source: handbackCall.source, content: handbackCall.content })

  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '整理这份周报' }, 'a'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `old turn ending must not retire the invite while Turn 2 is still executing it: ${error.message}`)
      return true
    },
  )

  // Once Turn 2 actually finishes (`info.exchangeId === inviteExchangeId`), the invite
  // retires and a fresh private delegation is admitted normally.
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const afterTurn2 = await host.tool('delegate_work', { to: 'Writer', goal: '整理这份周报' }, 'a')
  assert.match(afterTurn2, /Delegated/, 'once Turn 2 completes, the invite retires cleanly')
})

test('#2551: a turn abort racing the work-grace timer never strands a zombie invite', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)

  const round = host.round('c1', host.say('@Writer 跑一下构建检查'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'w-grace-abort', name: 'pwsh', arguments: '{}' })

  // Tick grace timer (synchronously resolves roomTurn with `{ working: true }` and deletes
  // the roomWaiter), then IMMEDIATELY abort the turn synchronously in the SAME tick —
  // BEFORE `memberTurn`'s microtask resumes to call `deferInvitesForLateTurn`.
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await waitRound(round)

  // The aborted turn's exchange was already recorded as ended, so `deferInvitesForLateTurn`
  // consumed the invite immediately: re-dispatching the task privately MUST succeed.
  const redelivery = await host.tool('delegate_work', { to: 'Writer', goal: '跑一下构建检查' }, 'a')
  assert.match(redelivery, /Delegated/, 'an aborted grace-expired invite must never block re-admission forever')
})

test('#2551: opening rt.save() rejection sweeps inflightDequeuedPosts so later delegations are not falsely deduped', async (t) => {
  const host = await start(t)
  const originalSave = rt.save
  let failNext = true
  rt.save = async (...args) => {
    if (failNext) {
      failNext = false
      throw new Error('injected opening save failure')
    }
    return originalSave(...args)
  }
  t.after(() => { rt.save = originalSave })

  const failedRound = host.round('c1', host.say('@Writer 清理缓存'))
  await waitRound(failedRound)
  assert.equal(host.agentOf('gb').calls.length, 0, 'the failed round never dispatched to Writer')

  // Because `startRound`'s finally swept `inflightDequeuedPosts(holder)`, a subsequent
  // private delegation for the same task is admitted instead of falsely deduped.
  const next = await host.tool('delegate_work', { to: 'Writer', goal: '清理缓存' }, 'a')
  assert.match(next, /Delegated/, 'a failed opening save must sweep dequeued posts so later delegations are not falsely deduped')
})

test('#2551: a post-enqueue flush failure (delivered: true) during busy handback keeps the invite active until the handed-back turn ends', async (t) => {
  const host = await start(t)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'old-flush-1' },
    content: [{ type: 'text', text: 'earlier unrelated task' }],
  })

  const round = host.round('c1', host.say('@Writer 核对发布清单'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const inviteCall = host.agentOf('gb').calls[0]
  const inviteExchangeId = inviteCall.source.exchangeId
  await waitRound(round)

  // Inject a post-enqueue flush error (`delivered: true`) on the deferred handback.
  const originalDeliver = rt.deliver
  let failOnce = true
  rt.deliver = async (opts) => {
    const res = await originalDeliver(opts)
    if (failOnce && opts?.deferred === true && opts?.exchangeId === inviteExchangeId) {
      failOnce = false
      const err = new Error('injected post-enqueue flush failure')
      err.delivered = true
      throw err
    }
    return res
  }
  t.after(() => { rt.deliver = originalDeliver })

  host.emit('gb', 'user/message', { source: inviteCall.source, content: inviteCall.content })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 2)
  await settle(() => true, 100)

  // Because `err.delivered === true`, the handed-back turn is still running this invite:
  // duplicate private delegation MUST still be rejected until Turn 2 actually ends.
  const handbackCall = host.agentOf('gb').calls[1]
  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'user/message', { source: handbackCall.source, content: handbackCall.content })
  await assert.rejects(
    host.tool('delegate_work', { to: 'Writer', goal: '核对发布清单' }, 'a'),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal', `post-enqueue flush error must not retire a live handed-back invite: ${error.message}`)
      return true
    },
  )

  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const afterTurn2 = await host.tool('delegate_work', { to: 'Writer', goal: '核对发布清单' }, 'a')
  assert.match(afterTurn2, /Delegated/, 'once Turn 2 finishes, the invite retires cleanly')
})

test('#2551: postToRoom returns exact logged seq so concurrent writes during rt.save() cannot shift progressSeq', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const writer = rt.botOf('b')
  // Seed room anchor so pure visible postToRoom takes the synchronous logging branch.
  const seed = host.round('c1', host.say('@Chief seed anchor'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'anchored')
  await waitRound(seed)

  const originalSave = rt.save
  let injected = false
  rt.save = async (...args) => {
    if (!injected) {
      injected = true
      // Simulate another room line logging while the progress post's save is awaiting.
      rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'unrelated concurrent line' })
    }
    return originalSave(...args)
  }
  t.after(() => { rt.save = originalSave })

  const seqBefore = room.seq
  const res = await rt.postToRoom(room, writer, 'Writer exact progress reply', { progress: true, quiet: true, route: { kind: 'visible' } })
  assert.equal(res?.seq, seqBefore + 1, 'postToRoom returns the exact seq of the logged progress line, not the later room.seq')
  assert.ok(room.seq > res.seq, 'a concurrent message advanced room.seq during rt.save()')
})

test('#2551: repeated long Bot-authored group invite without claim refs matches active invite via fullText', async (t) => {
  const host = await start(t)
  const longBrief = `请整理本次发布说明并逐项核对细节：${'核对模块状态与回滚步骤。'.repeat(400)}`

  // Start a round so Chief's post_to_group enters the active round (`callPost`) and registers
  // Writer's active invite with the full assignment text (`extra.fullText ?? text`).
  const round = host.round('c1', host.say('@Chief 请安排整理发布说明'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')

  const first = await host.tool('post_to_group', { group: 'Ops', message: `@Writer ${longBrief}`, report_back: false }, 'a')
  assert.doesNotMatch(first, /woke nobody/)
  await settle(() => host.agentOf('gb').calls.length === 1)

  // While Writer is actively handling the invite, Chief repeats the exact same long assignment.
  const second = await host.tool('post_to_group', { group: 'Ops', message: `@Writer ${longBrief}`, report_back: false }, 'a')
  assert.match(second, /woke nobody/, 'active invite must match fullText instead of the truncated preview')
  assert.equal(host.agentOf('gb').calls.length, 1, 'Writer must not be woken a second time for the identical long assignment')

  host.finish('ga', '已通知 Writer')
  host.begin('gb')
  host.finish('gb', '发布说明已整理完成')
  await waitRound(round)
})

test('a result the book did not keep is rolled back from the parent work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  let recordSeq = null
  let recordWorkId = null
  const realMeta = rt.coordDb.updateApiMeta
  rt.coordDb.updateApiMeta = (workId, patch) => {
    const before = (rt.coordDb.getWork(workId)?.apiMeta?.results ?? []).map(item => item.seq)
    const out = realMeta.call(rt.coordDb, workId, patch)
    const after = (rt.coordDb.getWork(workId)?.apiMeta?.results ?? []).map(item => item.seq)
    const added = after.find(seq => !before.includes(seq))
    if (added !== undefined && recordSeq === null) { recordSeq = added; recordWorkId = workId }
    return out
  }
  // Whether the parent work still holds the result this test recorded. The rollback is a
  // promise continuation, so "settle once" does not cover it under load.
  const rolledBack = () => recordSeq !== null && recordWorkId !== null
    && (rt.coordDb.getWork(recordWorkId)?.apiMeta?.results ?? []).every(item => item.seq !== recordSeq)
  try {
    const first = host.round('c1', host.say('@Chief 安排一下文档'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
    host.finish('ga', '[PASS]')
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
    t.mock.timers.tick(ROOM_WORK_GRACE_MS - 1)
    await settle(() => true)
    t.mock.timers.tick(1)
    await waitRound(first)
    host.emit('gb', 'tool/result', { callId: 'k1' })
    // The book refuses the line the member just posted.
    const realWritten = rt.ledger.written
    rt.ledger.written = () => Promise.reject(new Error('book refused'))
    try {
      host.finish('gb', '整理好了，在 docs/ 下。')
      await settle(() => host.agentOf('r1').calls.length === 1)
      t.mock.timers.tick(50)
      // The rollback hangs off the rejected write, so it runs on a later turn than the
      // settle that recorded the result. Wait for the state it must reach, not for one turn.
      await settle(() => rolledBack())
    } finally {
      rt.ledger.written = realWritten
    }
  } finally {
    rt.coordDb.updateApiMeta = realMeta
  }
  assert.notEqual(recordSeq, null, 'the parent work recorded that line first')
  const kept = rt.coordDb.getWork(recordWorkId).apiMeta.results.filter(item => item.seq === recordSeq)
  assert.equal(kept.length, 0, 'a result the book did not keep is rolled back from the parent work')
})

// #2066 review (klarkxy at 56ec50ef4): a post whose line the book refused left its
// room_report receipt `queued` in coordination.sqlite, and the parent work kept an open
// wait(kind='call') for a delivery that never lands.
test('a refused line in a running round drops its queued report', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const realWritten = rt.ledger.written
  const writer = rt.botOf('b')
  let refusal
  // A round must be running: `running !== undefined` gates the path under test.
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const running = [...rt.roomProgress.values()].find(round => round.roomId === 'r1' && round.nudge !== undefined)
  assert.ok(running, 'a round is running while the post lands')
  host.begin('gb')
  const reportId = 'rep-refused-a'
  const parent = rt.openRoomCall(room, 'b', [rt.botOf('c')])
  try {
    rt.ledger.written = () => Promise.reject(new Error('book refused'))
    await rt.postToRoom(room, writer, '这条写不进去', {
      reportBack: true,
      reportId,
      route: { kind: 'call', to: ['c'] },
      parentWorkId: parent.parentWork.workId,
    }).catch((error) => { refusal = error })
  } finally {
    rt.ledger.written = realWritten
  }
  assert.ok(refusal instanceof Error, 'the caller of a refused post hears the refusal')
  const receipt = rt.coordDb.getWork(`room-report:${reportId}`)
  assert.ok(receipt === undefined || ['done', 'failed', 'stopped'].includes(receipt.status),
    'a refused line leaves no queued room_report receipt behind')
  // The receipt itself is what a caller waits on: once it is settled, nothing is left
  // waiting for a delivery that will never happen.
  const openWaits = rt.coordDb.listWaits({ status: 'open' })
    .filter(wait => wait.targetWorkId === `room-report:${reportId}`)
  assert.equal(openWaits.length, 0, 'a refused line leaves no open call wait for its delivery')
  rt.stopRoomRound?.('r1')
  await waitRound(first).catch(() => {})
})

// #2066 review (klarkxy at 56ec50ef4): a save that fails after the line landed and called
// its members left no `delivered` mark, so the caller read it as "nothing landed" and could
// post the same line a second time.
test('a save that fails after a running-round post landed is marked delivered', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const writer = rt.botOf('b')
  const first = host.round('c1', host.say('@Chief 安排一下文档'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  assert.ok([...rt.roomProgress.values()].some(round => round.roomId === 'r1' && round.nudge !== undefined),
    'a round is running while the post lands')
  host.begin('gb')
  const realSave = rt.save
  let failure
  rt.save = async () => { throw new Error('state could not be written') }
  try {
    await rt.postToRoom(room, writer, '这条已送达但状态没写进去', { route: { kind: 'call', to: ['c'] } })
      .catch((error) => { failure = error })
  } finally {
    rt.save = realSave
  }
  assert.ok(failure instanceof Error, 'the caller hears the failed save')
  assert.equal(failure.delivered, true, 'a post the members already have is marked delivered')
  // The line itself landed: the room must not read it as a post that vanished.
  assert.ok(rt.roomOf('r1').log.some(line => line.text === '这条已送达但状态没写进去'),
    'the line the book kept is drawn even though the save failed')
  rt.stopRoomRound?.('r1')
  await waitRound(first).catch(() => {})
})

// #2066 review (klarkxy at 56ec50ef4): the rollback hooked `written(book)`, which is the
// last write of the whole book, not the one this result queued. A child that passes with no
// line of its own (`seq` undefined) hung its rollback on whatever write came before, so a
// refusal there rolled back a target that was never recorded — and the entry that should
// have been withdrawn stayed in the parent work.

// #2066 review (klarkxy at 56ec50ef4): the rollback took `written(book)` — the tail of the
// book — not the write this result's line queued. A settle carrying the seq it just posted
// therefore watched whatever line was written next: a refusal there withdrew a target nobody
// recorded, and the entry whose own line was lost was never withdrawn.
test('a rollback watches the write of its own line, not the book tail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const realWritten = rt.ledger.written
  let recordSeq = null
  let recordWorkId = null
  const realMeta = rt.coordDb.updateApiMeta
  rt.coordDb.updateApiMeta = (workId, patch) => {
    const before = (rt.coordDb.getWork(workId)?.apiMeta?.results ?? []).map(item => item.seq)
    const out = realMeta.call(rt.coordDb, workId, patch)
    const after = (rt.coordDb.getWork(workId)?.apiMeta?.results ?? []).map(item => item.seq)
    const added = after.find(seq => !before.includes(seq))
    if (added !== undefined && recordSeq === null) { recordSeq = added; recordWorkId = workId }
    return out
  }
  // Whether the parent work still holds the result this test recorded. The rollback is a
  // promise continuation, so "settle once" does not cover it under load.
  const rolledBack = () => recordSeq !== null && recordWorkId !== null
    && (rt.coordDb.getWork(recordWorkId)?.apiMeta?.results ?? []).every(item => item.seq !== recordSeq)
  try {
    const first = host.round('c1', host.say('@Chief 安排一下文档'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    await host.tool('delegate_work', { to: 'Writer', goal: '把文档整理好' }, 'ga')
    host.finish('ga', '[PASS]')
    await settle(() => host.agentOf('gb').calls.length === 1)
    host.begin('gb')
    host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
    t.mock.timers.tick(ROOM_WORK_GRACE_MS - 1)
    await settle(() => true)
    t.mock.timers.tick(1)
    await waitRound(first)
    host.emit('gb', 'tool/result', { callId: 'k1' })
    // The member's own line lands, then a later unrelated line's write fails. Only the line
    // that carries the result is what the rollback must watch.
    let refusedOnce = false
    rt.ledger.written = () => {
      if (refusedOnce) return Promise.resolve()
      refusedOnce = true
      const pending = Promise.reject(new Error('book refused'))
      pending.catch(() => {})
      return pending
    }
    try {
      host.finish('gb', '整理好了，在 docs/ 下。')
      await settle(() => host.agentOf('r1').calls.length === 1)
      t.mock.timers.tick(50)
      // Same as above: the undo runs on a turn after the settle, so wait for its effect.
      await settle(() => rolledBack())
    } finally {
      rt.ledger.written = realWritten
    }
  } finally {
    rt.coordDb.updateApiMeta = realMeta
  }
  assert.notEqual(recordSeq, null, 'the parent work recorded that line first')
  const kept = rt.coordDb.getWork(recordWorkId)?.apiMeta?.results?.filter(item => item.seq === recordSeq) ?? []
  assert.equal(kept.length, 0, 'the result whose own line was refused is withdrawn')
})

// #2066 review (klarkxy at 56ec50ef4): the refusal notice was deduped against the last
// unsaved notice anywhere in the 60-line window, so a failure after a recovered one with the
// same message was swallowed. Only the trailing line says "the room already heard this".
test('a refusal after a recovered one is told again', async (t) => {
  await start(t)
  const room = rt.roomOf('r1')
  const realWritten = rt.ledger.written
  const refused = () => { const pending = Promise.reject(new Error('book refused')); pending.catch(() => {}); return pending }
  try {
    rt.ledger.written = refused
    rt.logRoom(room, { who: 'User', text: '第一条' })
    await settle(() => rt.roomOf('r1').log.filter(line => line.reason === 'unsaved').length === 1)
    // The book recovers and a line lands, so the notice is no longer the trailing line.
    rt.ledger.written = () => Promise.resolve()
    rt.logRoom(room, { who: 'User', text: '恢复了' })
    await settle(() => rt.roomOf('r1').log.some(line => line.text === '恢复了'))
    // Same message again: this failure is new and the room must hear about it.
    rt.ledger.written = refused
    rt.logRoom(room, { who: 'User', text: '第三条' })
    await settle(() => rt.roomOf('r1').log.filter(line => line.reason === 'unsaved').length === 2)
  } finally {
    rt.ledger.written = realWritten
  }
  assert.equal(rt.roomOf('r1').log.filter(line => line.reason === 'unsaved').length, 2,
    'a refusal after a recovered one is told again')
})

test('a retry loop that keeps failing tells the room once', async (t) => {
  await start(t)
  const room = rt.roomOf('r1')
  const realWritten = rt.ledger.written
  const refused = () => { const pending = Promise.reject(new Error('book refused')); pending.catch(() => {}); return pending }
  rt.ledger.written = refused
  try {
    for (let i = 0; i < 5; i += 1) rt.logRoom(room, { who: 'User', text: `重试 ${i}` })
    await settle(() => rt.roomOf('r1').log.some(line => line.reason === 'unsaved'))
    await new Promise(resolve => setTimeout(resolve, 100))
  } finally {
    rt.ledger.written = realWritten
  }
  assert.equal(rt.roomOf('r1').log.filter(line => line.reason === 'unsaved').length, 1,
    'a refusal loop does not flood the room with notices')
})

// #2066 review (klarkxy at 56ec50ef4) + Chief: this port introduced a rejection path dev
// never had (`lateRoomReply` used to write through a synchronous `say`). Its call sites in
// `turns.js:1771` / `:1778` are `void rt.lateRoomReply?.(...)` with no `.catch`, and Node
// ends the process on an unhandled rejection — a refused write would take the host down.
// The host's own call shape is what must absorb the rejection, so that is what this pins.
test('the host absorbs a rejected late reply instead of dying on it', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  // A member answering a group call reaches the same `turns.js` line the host runs.
  const opened = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  const child = opened.children[0].work
  const rejections = []
  const onRejection = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  const realReply = rt.lateRoomReply
  try {
    rt.lateRoomReply = async () => { throw new Error('the book refused the line') }
    host.emit('ga', 'turn/start', { turn: 1 })
    host.emit('ga', 'user/message', {
      content: [{ type: 'text', text: 'your turn' }],
      source: { kind: 'bot', role: 'room', roomId: 'r1', askedBy: 'b', workId: child.workId, exchangeId: 'ex-late-rejects', senderSessionId: 'r1' },
    })
    host.emit('ga', 'assistant/message', { message: { content: [{ type: 'text', text: '结果已出。' }] } })
    host.emit('ga', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await new Promise(resolve => setTimeout(resolve, 120))
  } finally {
    rt.lateRoomReply = realReply
    process.off('unhandledRejection', onRejection)
  }
  const leaked = rejections.filter(error => String(error?.message ?? error).includes('the book refused the line'))
  assert.deepEqual(leaked, [], 'a rejected late reply is absorbed at the host call site')
})

// #2066 review (klarkxy 6104935203 / Fei2411-Pi 7262396033): the last reply of a round is
// refused by the book while earlier children already have unread results waiting for the
// parent to synthesise them. The catch parked the work only when `pendingNow` was true and
// then threw, so the `unreadNow` arm below it never ran and the parent stayed `running`
// with nothing left to wake it.
test('a refused last reply still hands unread child results to its parent', async (t) => {
  await start(t)
  const room = rt.roomOf('r1')
  // Writer calls Tester. Tester's result lands unread on Writer's work and its wait closes,
  // so the reply that follows is the one that has to synthesise it.
  const writerCallsTester = rt.openRoomCall(room, 'b', [rt.botOf('c')]).children[0].work
  const openWait = rt.coordDb.listWaits({ kind: 'call', status: 'open' })
    .find(wait => wait.targetWorkId === writerCallsTester.workId)
  assert.ok(openWait, 'the call into Tester is still open')
  const writerWork = openWait.workId
  rt.coordDb.receiveMessage({
    workId: writerWork,
    kind: 'result',
    senderBotId: 'c',
    bodyPreview: 'TESTER-DONE: 测试全过。',
    payload: { outcome: 'done' },
    dedupKey: 'k-tester-done',
  })
  rt.coordDb.resolveWait({ waitId: openWait.waitId, status: 'resolved', resolution: { outcome: 'done' } })
  const unread = rt.coordDb.listInbox(writerWork, { unreadOnly: true, includeNotes: false })
    .filter(msg => msg.kind === 'result')
  assert.ok(unread.length > 0, 'the parent has an unread child result to synthesise')
  assert.equal(rt.coordDb.listWaits({ workId: writerWork, status: 'open' }).length, 0,
    'nothing is still waiting, so the reply is the last hand-off')

  const realWritten = rt.ledger.written
  let refusal
  try {
    rt.ledger.written = () => { const p = Promise.reject(new Error('book refused')); p.catch(() => {}); return p }
    await rt.lateRoomReply('gb', { roomId: 'r1', workId: writerWork, exchangeId: 'ex-last-refused' }, 'WRITER-DONE：最后一棒结果。', { toolCount: 1 })
      .catch((error) => { refusal = error })
    await new Promise(resolve => setTimeout(resolve, 250))
  } finally {
    rt.ledger.written = realWritten
  }
  assert.ok(refusal instanceof Error, 'the caller still hears the refusal')
  const parent = rt.coordDb.getWork(writerWork)
  assert.notEqual(parent?.status, 'running',
    'a parent with unread child results is not left running when its last reply was refused')
  const stillUnread = rt.coordDb.listInbox(writerWork, { unreadOnly: true, includeNotes: false })
  assert.equal(stillUnread.length, 0, 'the unread child result was handed to the parent, not stranded')
})


// #2066 review (klarkxy 6104935203 / Fei2411-Pi 7262396033): `lineWrites` is one map for the
// whole host, but `room.seq` counts from 1 in every room. Keyed by the seq alone, two rooms
// that both write their first line share one entry: whichever wrote last owns the write the
// other room's rollback will watch, so one room's refusal withdraws a result the other room's
// kept line produced.
test('the write of a line is keyed per room, not per bare seq', async (t) => {
  const host = await start(
    t,
    {},
    undefined,
    { r2: { id: 'r2', name: 'Docs', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga2', b: 'gb2', c: 'gc2' }, log: [], seq: 0, seen: {} } },
  )
  const roomA = rt.roomOf('r1')
  const roomB = rt.roomOf('r2')
  const realWritten = rt.ledger.written
  rt.ledger.written = () => Promise.resolve()
  try {
    rt.logRoom(roomA, { who: 'Tester', botId: 'c', text: '房间 A 的一行' })
    rt.logRoom(roomB, { who: 'Tester', botId: 'c', text: '房间 B 的一行' })
    assert.equal(rt.roomOf('r1').seq, 1, 'room A numbered its line 1')
    assert.equal(rt.roomOf('r2').seq, 1, 'room B numbered its line 1 too')
  } finally {
    rt.ledger.written = realWritten
  }
  // Both rooms wrote their first line. Their entries must be different: with a bare seq they
  // are the same key, and one room's refusal then drives the other room's rollback.
  assert.notEqual(lineWriteKeyOf(roomA.id, 1), lineWriteKeyOf(roomB.id, 1),
    'two rooms at seq 1 must be two entries, not one shared key')
  assert.equal(lineWriteKeyOf(roomA.id, 1), lineWriteKeyOf(roomA.id, 1),
    'the same room and seq is one entry')
  assert.notEqual(lineWriteKeyOf(roomA.id, 1), lineWriteKeyOf(roomA.id, 2),
    'two lines of one room are two entries')
  void host
})

// #2066 review (klarkxy 6104935203 / Fei2411-Pi 7262396033): `lineWrites` is host-wide and
// `room.seq` starts at 1 in every room, so the write a line is watched through must be keyed
// by the room as well as the number. Keyed by the bare number, the reply of one room watches
// the write another room queued: that room's refusal fires this room's rollback and withdraws
// a result whose own line the book kept.
//
// This pins the key space the table is written with. Asserting lineWriteKeyOf alone would only
// pin the key function, not the fact that `appendLine` files the write under it. The lookup
// side is covered by the rollback regressions earlier in this file: they drive a seq-bearing
// settle, and with only `lineWrites.get` reverted to the bare seq they withdraw a result they
// must keep (`1 !== 0`). Between them the two sides are pinned; neither test covers both.
test('a line is watched through its own room write, not another room line', async (t) => {
  const host = await start(
    t,
    {},
    undefined,
    { r2: { id: 'r2', name: 'Docs', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga2', b: 'gb2', c: 'gc2' }, log: [], seq: 0, seen: {} } },
  )
  const roomA = rt.roomOf('r1')
  const roomB = rt.roomOf('r2')
  // Both rooms append their first line, so both number it 1. A's write stays in flight while B's
  // lands, which is the state the rollback later reads.
  const realWritten = rt.ledger.written
  let releaseA
  const gateA = new Promise((resolve) => { releaseA = resolve })
  let aHeld = false
  rt.ledger.written = (book) => {
    if (String(book).includes('r1') && !aHeld) {
      aHeld = true
      return gateA
    }
    return Promise.resolve()
  }
  try {
    rt.logRoom(roomA, { who: 'Tester', botId: 'c', text: '房间 A 的一行' })
    await settle(() => aHeld)
    rt.logRoom(roomB, { who: 'Tester', botId: 'c', text: '房间 B 的一行' })
    assert.equal(rt.roomOf('r1').seq, 1, 'room A numbered its line 1')
    assert.equal(rt.roomOf('r2').seq, 1, 'room B numbered its line 1 too')
    // Both rooms have a live entry at the same number. Each must be kept under its own room.
    const keysA = rt.lineWriteKeysOf('r1')
    const keysB = rt.lineWriteKeysOf('r2')
    assert.equal(keysA.length, 1, 'room A watches its own line')
    assert.equal(keysB.length, 1, 'room B watches its own line')
    assert.notDeepEqual(keysA, keysB, 'two rooms at the same number are two entries, not one')
    releaseA()
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    try { releaseA() } catch {}
    rt.ledger.written = realWritten
  }
  void host
})

// #3481: a room restored at sequence 0 over a large on-disk ledger must recover
// without throwing and must number its next line after the ledger, never reusing
// an existing sequence. 150k rows exceed V8's argument limit, so a spread of the
// recovered seqs into Math.max blows the stack; a failed recovery that still marks
// the room reconciled then reuses seq 1 on the retry.
test('recovering a large group ledger keeps the next message sequence unique', async (t) => {
  const host = await start(t)
  const room = { ...rt.roomOf('r1'), id: 'restored', seq: 0, log: [] }
  const count = 150_000
  const records = Array.from({ length: count }, (_, index) => JSON.stringify({
    seq: index + 1, time: index + 1, who: 'Writer', text: 'Test entry',
    ...(index === count - 1 ? { kind: 'working' } : {}),
  }))
  const dir = join(host.home, 'ledger')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'group-restored.jsonl'), `${records.join('\n')}\n`)

  const appended = rt.logRoom(room, { who: 'User', text: 'New message' })
  await rt.ledger.written('group-restored')
  assert.equal(room.seq, count + 1)
  assert.equal(room.log.length, 60)
  assert.equal(room.log.at(-2).seq, count - 1)
  assert.equal(appended.seq, count + 1)
  assert.equal(rt.ledger.record('group-restored', 1).text, 'Test entry')
})

test('pre-user/message turn error on a group member clears unreadOf, settles its room-report, and leaves subsequent reports unblocked', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer check the deployment', report_back: true }, 'a')
  const round1 = host.round('pre-um-err-1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  const delivered = host.agentOf('gb').calls[0]
  assert.equal(rt.unreadOf('gb').length, 1, 'delivery is tracked in unreadOf before user/message')

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Compaction failed during model switch' } },
  })

  await waitRound(round1)
  assert.deepEqual(rt.unreadOf('gb'), [], 'uncommitted pre-user/message failure must retire pendingDirectBySession')
  assert.equal(rt.isRoomMemberActive('r1', 'b'), false, 'failed member must no longer appear active in the room')
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'round 1 room-report must settle')
  await settle(() => host.agentOf('a').calls.length === 1, 2000, 'Chief must receive round 1 failure report')
  assert.match(text(host.agentOf('a').calls[0]), /Writer/)
  host.begin('a')
  host.finish('a', 'Noted.')

  await host.tool('post_to_group', { group: 'Ops', message: '@Tester verify staging', report_back: true }, 'a')
  const round2 = host.round('pre-um-err-2', host.takePost())
  await settle(() => host.agentOf('gc').calls.length === 1)
  host.begin('gc')
  host.finish('gc', 'Staging looks green.')
  await waitRound(round2)
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'round 2 room-report must not be poisoned by round 1')
  await settle(() => host.agentOf('a').calls.length === 2, 2000, 'Chief must receive round 2 report')
  assert.match(text(host.agentOf('a').calls[1]), /Tester: Staging looks green\./)
})

test('agent/inbox/discarded for a queued room delivery clears unreadOf and settles open room-report', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer check docs', report_back: true }, 'a')
  const round1 = host.round('discard-room-1', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)

  await rt.deliver({ toId: 'c', sessionId: 'gc', roomId: 'r1', role: 'room', text: 'queued follow-up' })
  const queued = host.agentOf('gc').calls.at(-1)
  assert.equal(rt.unreadOf('gc').length, 1, 'Tester holds a queued room delivery')

  host.begin('gb')
  host.finish('gb', 'Docs checked.')
  await waitRound(round1)
  assert.equal(activeRoomReports('r1').length, 1, 'room-report stays open while Tester has an unread room delivery')

  host.agentOf('gc').inbox.nextTurn.length = 0
  for (const listener of host.ctx.listeners.get('agent/inbox/discarded') ?? []) {
    listener({ agent: { id: 'gc', session: { id: 'gc' } }, message: queued })
  }

  assert.deepEqual(rt.unreadOf('gc'), [], 'discarded queued room delivery must clear unreadOf')
  assert.equal(rt.isRoomMemberActive('r1', 'c'), false, 'Tester must no longer block room activity after discard')
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'open room-report must settle after sibling discard')
  await settle(() => host.agentOf('a').calls.length === 1, 2000, 'Chief must receive the settled report')
  assert.match(text(host.agentOf('a').calls[0]), /Writer: Docs checked\./)
})

test('agent/inbox/discarded for an unclaimed in-round room delivery resolves its roomWaiter', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer check logs', report_back: true }, 'a')
  const round1 = host.round('discard-waiter', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  const delivered = host.agentOf('gb').calls[0]
  const exchangeId = delivered.source.exchangeId
  assert.equal(rt.roomWaiters.get(exchangeId)?.sessionId, 'gb')
  const settled = []
  const origSettle = rt.settleUnadmittedRoomCall
  rt.settleUnadmittedRoomCall = (...args) => {
    settled.push(args[1]?.exchangeId)
    return origSettle?.(...args)
  }
  const finished = []
  const origFinish = rt.finishLateRoomExchange
  rt.finishLateRoomExchange = (id, opts) => {
    finished.push(id)
    return origFinish?.(id, opts)
  }
  t.after(() => {
    rt.settleUnadmittedRoomCall = origSettle
    rt.finishLateRoomExchange = origFinish
  })

  host.agentOf('gb').inbox.nextTurn.length = 0
  for (const listener of host.ctx.listeners.get('agent/inbox/discarded') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered })
  }

  assert.equal(rt.roomWaiters.has(exchangeId), false, 'discard must drop the matching roomWaiter')
  assert.deepEqual(settled, [], 'a matching waiter settles the call through the round, not settleUnadmittedRoomCall')
  assert.equal(finished.includes(exchangeId), false, 'a matching waiter must not finishLateRoomExchange')
  await waitRound(round1)
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'round must finish after the discarded delivery resolves its waiter')
})

test('agent/inbox/discarded for a waiterless queued room_call settles the running work so the room-report can close', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer check docs', report_back: true }, 'a')
  const round1 = host.round('discard-unclaimed-call', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)

  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('c')]).children[0].work
  const exchangeId = 'ex-discard-unclaimed-call'
  const deliveryKey = `room-call:${call.workId}:${exchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gc' })
  await rt.deliver({
    toId: 'c',
    sessionId: 'gc',
    roomId: 'r1',
    role: 'room',
    exchangeId,
    work: call.workId,
    idempotencyKey: deliveryKey,
    text: 'recovered room call',
  })
  const queued = host.agentOf('gc').calls.at(-1)
  assert.equal(queued.source.work, call.workId)
  assert.equal(queued.source.idempotencyKey, deliveryKey)
  assert.equal(rt.roomWaiters.has(exchangeId), false, 'recovered room_call has no live waiter')
  assert.equal(rt.coordDb.getWork(call.workId)?.status, 'running')
  assert.equal(rt.unreadOf('gc').some(item => item.exchangeId === exchangeId), true)

  host.begin('gb')
  host.finish('gb', 'Docs checked.')
  await waitRound(round1)
  assert.equal(activeRoomReports('r1').length, 1, 'room-report stays open while the unclaimed room_call is running')

  const finished = []
  const origFinish = rt.finishLateRoomExchange
  rt.finishLateRoomExchange = (id, opts) => {
    finished.push({ id, opts })
    return origFinish?.(id, opts)
  }
  t.after(() => { rt.finishLateRoomExchange = origFinish })

  host.agentOf('gc').inbox.nextTurn.length = 0
  for (const listener of host.ctx.listeners.get('agent/inbox/discarded') ?? []) {
    listener({ agent: { id: 'gc', session: { id: 'gc' } }, message: queued })
  }

  assert.equal(finished.some(entry => entry.id === exchangeId), true, 'waiterless discard must finishLateRoomExchange')
  assert.equal(rt.unreadOf('gc').some(item => item.exchangeId === exchangeId), false, 'discard must retire pendingDirectBySession')
  await settle(() => rt.coordDb.getWork(call.workId)?.status === 'stopped', 2000, 'waiterless discarded room_call must settle through settleUnadmittedRoomCall')
  assert.equal(rt.isRoomMemberActive('r1', 'c'), false, 'settled member must no longer appear active in the room')
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'waiting room-report must settle once the discarded room_call leaves running')
  await settle(() => host.agentOf('a').calls.length === 1, 2000, 'Chief must receive the settled report')
})

test('agent/inbox/discarded leaves a roomWaiter owned by another session', async (t) => {
  const host = await start(t)
  const exchangeId = 'ex-discard-foreign-waiter'
  let resolved = 0
  rt.roomWaiters.set(exchangeId, {
    sessionId: 'other',
    resolve: () => { resolved += 1 },
  })
  const finished = []
  const origFinish = rt.finishLateRoomExchange
  rt.finishLateRoomExchange = (id) => { finished.push(id) }
  const settled = []
  const origSettle = rt.settleUnadmittedRoomCall
  rt.settleUnadmittedRoomCall = (sessionId, source) => { settled.push([sessionId, source?.exchangeId]) }
  t.after(() => {
    rt.finishLateRoomExchange = origFinish
    rt.settleUnadmittedRoomCall = origSettle
    rt.roomWaiters.delete(exchangeId)
  })

  for (const listener of host.ctx.listeners.get('agent/inbox/discarded') ?? []) {
    listener({
      agent: { id: 'gb', session: { id: 'gb' } },
      message: {
        id: 'm-foreign-waiter',
        source: { kind: SOURCE_KIND, role: 'room', exchangeId, work: 'rw-foreign', idempotencyKey: 'key-foreign' },
      },
    })
  }

  assert.equal(resolved, 0, 'a waiter owned by another session must not resolve')
  assert.equal(rt.roomWaiters.has(exchangeId), true, 'a foreign waiter stays registered')
  assert.deepEqual(finished, [], 'a foreign waiter must not finishLateRoomExchange')
  assert.deepEqual(settled, [], 'a foreign waiter must not settleUnadmittedRoomCall')
})

test('switched turn/end preserves unreadOf until the replayed delivery commits via user/message', async (t) => {
  const host = await start(t)
  await rt.deliver({ toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-switched-keep', text: 'check release' })
  const delivered = host.agentOf('gb').calls.at(-1)
  assert.deepEqual(rt.unreadOf('gb').map(item => item.exchangeId), ['ex-switched-keep'])

  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  rt.liveOf('gb').switched = true
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.deepEqual(rt.unreadOf('gb').map(item => item.exchangeId), ['ex-switched-keep'], 'switched turn must keep pending delivery for replay')

  host.emit('gb', 'turn/start', { turn: 2 })
  host.emit('gb', 'user/message', { content: delivered.content, source: delivered.source })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.deepEqual(rt.unreadOf('gb'), [], 'replayed delivery clears once user/message commits')
})

test('pre-step abort on a group member clears unreadOf, resolves live roomWaiters, and settles room-report', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer check logs', report_back: true }, 'a')
  const round1 = host.round('pre-step-abort', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  const delivered = host.agentOf('gb').calls[0]
  assert.equal(rt.unreadOf('gb').length, 1)
  assert.equal(rt.roomWaiters.size, 1)

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  assert.deepEqual(rt.unreadOf('gb'), [], 'pre-step abort must retire pendingDirectBySession')
  assert.equal(rt.roomWaiters.size, 0, 'pre-step abort must resolve matching live roomWaiter immediately')
  await waitRound(round1)
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'room-report must settle after pre-step abort')
  await settle(() => host.agentOf('a').calls.length === 1, 2000, 'Chief must receive settled report')
})

test('late pre-user/message room failure without a live waiter passes the claimed room source to lateRoomFailure', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const firstCall = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const secondCall = rt.openRoomCall(room, 'c', [rt.botOf('b')]).children[0].work
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-late-room-fail',
    work: secondCall.workId,
    text: 'finish second late work',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  assert.deepEqual(rt.unreadOf('gb').map(item => item.exchangeId), ['ex-late-room-fail'])

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Compaction failed' } },
  })

  assert.deepEqual(rt.unreadOf('gb'), [])
  await settle(() => rt.coordDb.getWork(secondCall.workId)?.status === 'failed', 2000, 'lateRoomFailure must receive claimed source workId and fail the matching room_work')
  assert.notEqual(rt.coordDb.getWork(firstCall.workId)?.status, 'failed', 'unrelated open room_work must not be failed')
  await settle(() => rt.roomOf('r1').seq >= 1, 2000, 'lateRoomFailure records the failure in the room ledger before teardown')
  await rt.ledger.flush()
})

test('suppressed group-member turn/end settles uncommitted claimed room_call and calls goalSettled', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const exchangeId = 'ex-suppressed-claimed'
  const deliveryKey = `room-call:${call.workId}:${exchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gb' })
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId,
    work: call.workId,
    idempotencyKey: deliveryKey,
    text: 'finish recovered room call',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  assert.deepEqual(rt.unreadOf('gb').map(item => item.exchangeId), [exchangeId])

  const goalRooms = []
  const origGoalSettled = rt.goalSettled
  rt.goalSettled = (goalRoom) => {
    goalRooms.push(goalRoom?.id)
    return origGoalSettled?.(goalRoom)
  }
  t.after(() => { rt.goalSettled = origGoalSettled })

  rt.suppressToolJobs('gb')
  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'user/message', {
    source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'background job bg-suppressed (bash: sleep) finished [status: killed]' }],
  })
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } },
  })

  assert.deepEqual(rt.unreadOf('gb'), [], 'suppressed exit must retire pendingDirectBySession')
  assert.ok(goalRooms.includes('r1'), 'suppressed group-member turn/end must call goalSettled')
  await settle(() => rt.coordDb.getWork(call.workId)?.status === 'stopped', 2000, 'waiterless claimed room_call must settle through settleUnadmittedRoomCall')
  assert.equal(rt.isRoomMemberActive('r1', 'b'), false, 'settled member must no longer appear active in the room')
})

test('suppressed turn/end with joined and later items still settles the room info waiter and uncommitted claimed room_call', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const claimedExchangeId = 'ex-suppressed-claimed-beside-joined'
  const deliveryKey = `room-call:${call.workId}:${claimedExchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gb' })
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: claimedExchangeId,
    work: call.workId,
    idempotencyKey: deliveryKey,
    text: 'finish recovered room call',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  assert.equal(rt.coordDb.getWork(call.workId)?.status, 'running')
  assert.equal(rt.roomWaiters.has(claimedExchangeId), false, 'recovered room_call has no live waiter')

  const finished = []
  const origFinish = rt.finishLateRoomExchange
  rt.finishLateRoomExchange = (exchangeId, opts) => {
    finished.push({ exchangeId, opts })
    return origFinish?.(exchangeId, opts)
  }
  const goalRooms = []
  const origGoalSettled = rt.goalSettled
  rt.goalSettled = (goalRoom) => {
    goalRooms.push(goalRoom?.id)
    return origGoalSettled?.(goalRoom)
  }
  t.after(() => {
    rt.finishLateRoomExchange = origFinish
    rt.goalSettled = origGoalSettled
  })

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'user/message', {
    content: [{ type: 'text', text: 'primary room turn' }],
    source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-primary-suppressed' },
  })
  let primarySettles = 0
  let primaryResult = 'pending'
  rt.roomWaiters.set('ex-primary-suppressed', {
    sessionId: 'gb', botId: 'b', roomId: 'r1',
    resolve: value => { primarySettles += 1; primaryResult = value },
    fail: failure => { primarySettles += 1; primaryResult = { failure } },
    touch() {}, work() {}, say() {}, approval() {},
  })
  host.emit('gb', 'user/message', {
    content: [{ type: 'text', text: 'joined room call' }],
    source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-joined-kept', senderSessionId: 'r1', askedBy: 'a' },
  })
  host.emit('gb', 'user/message', {
    content: [{ type: 'text', text: 'later reply' }],
    source: { kind: 'bot', role: 'reply', exchangeId: 'ex-later-kept', work: 'later-work-id', senderSessionId: 'a', senderName: 'Chief' },
  })
  rt.suppressToolJobs('gb')
  host.emit('gb', 'user/message', {
    source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'background job bg-suppressed-joined (bash: sleep) finished [status: killed]' }],
  })
  const callsBefore = host.agentOf('gb').calls.length
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } },
  })

  assert.equal(primarySettles, 1, 'suppressed turn must wake the primary room waiter once')
  assert.equal(primaryResult, null, 'aborted suppressed turn resolves the primary room waiter with null')
  assert.equal(rt.roomWaiters.has('ex-primary-suppressed'), false)
  assert.equal(
    finished.some(entry => entry.exchangeId === claimedExchangeId),
    true,
    'waiterless claimed room_call must finishLateRoomExchange when joined and later are non-empty',
  )
  assert.equal(
    rt.unreadOf('gb').some(item => item.exchangeId === claimedExchangeId),
    false,
    'uncommitted claimed room must leave pendingDirectBySession',
  )
  assert.ok(goalRooms.includes('r1'), 'non-empty suppressed turn must still reach goalSettled')
  await settle(() => rt.coordDb.getWork(call.workId)?.status === 'stopped', 2000, 'waiterless claimed room_call must settleUnadmittedRoomCall even when joined and later are non-empty')
  await settle(() => {
    const handed = host.agentOf('gb').calls.slice(callsBefore).map(message => message.source?.exchangeId)
    return handed.includes('ex-joined-kept') && handed.includes('ex-later-kept')
  }, 2000, 'joined and later items must still be redelivered')
  assert.equal(primarySettles, 1, 'redelivery must not settle the primary room waiter again')
  await rt.ledger.flush()
})

test('late pre-user/message room failure finishes the claimed exchange as publishing before lateRoomFailure', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const finished = []
  const origFinish = rt.finishLateRoomExchange
  rt.finishLateRoomExchange = (exchangeId, opts) => {
    finished.push({ exchangeId, opts })
    return origFinish?.(exchangeId, opts)
  }
  t.after(() => { rt.finishLateRoomExchange = origFinish })

  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-late-publish',
    work: call.workId,
    text: 'finish late work',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Compaction failed' } },
  })

  assert.equal(
    finished.some(entry => entry.exchangeId === 'ex-late-publish' && entry.opts?.publishing === true),
    true,
    '!inRound claimedRoom must call finishLateRoomExchange with { publishing: true } before lateRoomFailure',
  )
  await settle(() => rt.coordDb.getWork(call.workId)?.status === 'failed', 2000, 'lateRoomFailure still fails the claimed room_work')
  await rt.ledger.flush()
})

test('pre-step abort of a waiterless claimed room_call settles it through settleUnadmittedRoomCall', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const exchangeId = 'ex-abort-unadmitted'
  const deliveryKey = `room-call:${call.workId}:${exchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gb' })
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId,
    work: call.workId,
    idempotencyKey: deliveryKey,
    text: 'finish recovered room call',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  assert.equal(rt.unreadOf('gb').length, 1)
  assert.equal(rt.roomWaiters.has(exchangeId), false, 'recovered room_call has no live waiter')

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  assert.deepEqual(rt.unreadOf('gb'), [], 'pre-step abort must retire pendingDirectBySession')
  await settle(() => rt.coordDb.getWork(call.workId)?.status === 'stopped', 2000, 'waiterless abort must settleUnadmittedRoomCall the claimed room_call')
  assert.equal(rt.isRoomMemberActive('r1', 'b'), false, 'settled member must no longer appear active in the room')
})

test('uncommitted sibling claimed room_call fails through settleUnadmittedRoomCall when the primary goes to lateRoomFailure', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const sibling = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const primary = rt.openRoomCall(room, 'c', [rt.botOf('b')]).children[0].work
  const siblingKey = `room-call:${sibling.workId}:ex-sibling-unadmitted`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: sibling.workId, idempotencyKey: siblingKey, sessionId: 'gb' })
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-sibling-unadmitted',
    work: sibling.workId,
    idempotencyKey: siblingKey,
    text: 'sibling recovered call',
  })
  const siblingMsg = host.agentOf('gb').calls.at(-1)
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-primary-late',
    work: primary.workId,
    text: 'primary late call',
  })
  const primaryMsg = host.agentOf('gb').calls.at(-1)

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: siblingMsg, turn: 1 })
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: primaryMsg, turn: 1 })
  }
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Compaction failed' } },
  })

  await settle(() => rt.coordDb.getWork(primary.workId)?.status === 'failed', 2000, 'primary claimed room goes to lateRoomFailure')
  await settle(() => rt.coordDb.getWork(sibling.workId)?.status === 'failed', 2000, 'sibling waiterless claimed room must fail through settleUnadmittedRoomCall')
  await rt.ledger.flush()
})

test('stopMemberWork with wake: true settles open room-report when member only held a pending approval', async (t) => {
  const host = await start(t)
  await host.tool('post_to_group', { group: 'Ops', message: '@Writer run checks', report_back: true }, 'a')
  const round1 = host.round('stop-member-approval', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  const approvalHandler = host.ctx.listeners.get('approval/request')?.[0]
  const subApprovalAgent = { id: 'sub-stop-report', session: { id: 'sub-stop-report', header: { parentSession: 'gb', origin: 'subagent' } } }
  const approvalPromise = approvalHandler({
    agent: subApprovalAgent,
    toolName: 'bash',
    reason: 'run build check',
  }, () => 'rejected')
  await settle(() => rt.waitsForApproval('gb') === true)
  host.finish('gb', '[PASS]')
  await waitRound(round1)

  assert.equal(rt.live.get('gb')?.turn, undefined, 'member turn is no longer live')
  assert.equal(host.agentOf('r1').calls.length, 0, 'no undrained late relay in room queue')
  assert.equal(activeRoomReports('r1').length, 1, 'room-report stays open while approval is pending')

  const stopped = await rt.stopMemberWork('r1', 'b')
  assert.equal(stopped, true)
  assert.equal(await approvalPromise, 'cancelled')
  assert.equal(rt.waitsForApproval('gb'), false)
  await settle(() => activeRoomReports('r1').length === 0, 2000, 'stopMemberWork(wake: true) must settle open room-reports')
  await settle(() => host.agentOf('a').calls.length === 1, 2000, 'Chief must receive the settled report')
})

test('wakeParkedRoomDelivery non-idempotent fallback guards inbox removal so synchronous agent/inbox/discarded does not kill room_call', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('c')]).children[0].work
  const exchangeId = 'ex-wake-parked-fallback'
  const deliveryKey = `room-call:${call.workId}:${exchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gc' })
  // Simulate a cold restart: the running room_call's delivery sits parked in gc's inbox
  // with no in-memory waiter or pendingDirect entry yet.
  const gcAgent = host.agentOf('gc')
  const parked = {
    id: 'msg-parked-fallback',
    content: [{ type: 'text', text: 'parked room call to wake' }],
    source: {
      kind: SOURCE_KIND,
      role: 'room',
      roomId: 'r1',
      exchangeId,
      work: call.workId,
      idempotencyKey: deliveryKey,
    },
  }
  gcAgent.inbox.nextTurn.push(parked)
  assert.equal(rt.coordDb.getWork(call.workId)?.status, 'running')

  // Mirror real DSH: inbox.remove synchronously dispatches agent/inbox/discarded.
  const origRemove = gcAgent.inbox.remove.bind(gcAgent.inbox)
  const discardChecks = []
  gcAgent.inbox.remove = (id) => {
    const target = [...gcAgent.inbox.nextStep, ...gcAgent.inbox.nextTurn].find(item => item?.id === id)
    const removed = origRemove(id)
    if (removed && target !== undefined) {
      discardChecks.push({ id: target.id, moving: rt.isMovingInboxMessage(target.id) })
      for (const listener of host.ctx.listeners.get('agent/inbox/discarded') ?? []) {
        listener({ agent: { id: 'gc', session: { id: 'gc' } }, message: target })
      }
    }
    return removed
  }
  const settledUnadmitted = []
  const origSettle = rt.settleUnadmittedRoomCall
  const origCaps = rt.dshCapabilities
  const origQuery = rt.queryDeliveryStatus
  rt.settleUnadmittedRoomCall = (...args) => {
    settledUnadmitted.push(args)
    return origSettle?.(...args)
  }
  rt.dshCapabilities = () => ({ idempotency: false })
  rt.queryDeliveryStatus = async () => ({ status: 'queued' })
  t.after(() => {
    rt.settleUnadmittedRoomCall = origSettle
    rt.dshCapabilities = origCaps
    rt.queryDeliveryStatus = origQuery
  })

  const callsBefore = gcAgent.calls.length
  await rt.settleRoomBatches()

  assert.deepEqual(discardChecks, [{ id: parked.id, moving: true }], 'fallback remove must run under removeInboxMessageForMove')
  assert.deepEqual(settledUnadmitted, [], 'synchronous discard during fallback wake must not call settleUnadmittedRoomCall')
  assert.equal(gcAgent.calls.length, callsBefore + 1, 'fallback wake must re-enqueue via followup')
  assert.equal(gcAgent.inbox.nextTurn.length, 1, 'woken message must sit in nextTurn')
  assert.equal(rt.coordDb.getWork(call.workId)?.status, 'running', 'synchronous discard during move must not settle room_call to stopped')
})

test('turns.js part-switch inRound failure does not double-settle a waiter matched by (botId, roomId)', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const exchangeId = 'ex-part-switch-waiter'
  const deliveryKey = `room-call:${call.workId}:${exchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gb' })
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId,
    work: call.workId,
    idempotencyKey: deliveryKey,
    text: 'part-switched room call',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  const waiterFailures = []
  rt.roomWaiters.set(exchangeId, {
    sessionId: 'gb-old-part',
    botId: 'b',
    roomId: 'r1',
    touch() {},
    resolve() {},
    fail: failure => {
      waiterFailures.push(failure)
      rt.roomWaiters.delete(exchangeId)
    },
  })
  const settledUnadmitted = []
  const origSettle = rt.settleUnadmittedRoomCall
  rt.settleUnadmittedRoomCall = (...args) => {
    settledUnadmitted.push(args)
    return origSettle?.(...args)
  }
  t.after(() => {
    rt.settleUnadmittedRoomCall = origSettle
    rt.roomWaiters.delete(exchangeId)
  })

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'SERVER', message: 'upstream failed' } },
  })

  assert.equal(waiterFailures.length, 1, 'failRoomTurn must fail the part-switched waiter once')
  assert.deepEqual(settledUnadmitted, [], 'waiterExchanges must recognize (botId, roomId) waiters to avoid double-settlement')
})

test('turns.js stopped uncommitted claimed room error skips lateRoomFailure and finishes cleanly', async (t) => {
  const host = await start(t)
  const room = rt.roomOf('r1')
  const call = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0].work
  const exchangeId = 'ex-stopped-uncommitted-error'
  const deliveryKey = `room-call:${call.workId}:${exchangeId}`
  rt.coordDb.recordDirectDeliveryAttempt({ workId: call.workId, idempotencyKey: deliveryKey, sessionId: 'gb' })
  await rt.deliver({
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId,
    work: call.workId,
    idempotencyKey: deliveryKey,
    text: 'stopped uncommitted room call',
  })
  const delivered = host.agentOf('gb').calls.at(-1)
  const lateFailures = []
  const finishedLate = []
  const clearedPresented = []
  const origLateFailure = rt.lateRoomFailure
  const origFinishLate = rt.finishLateRoomExchange
  const origClearPresented = rt.clearGroupPresented
  rt.lateRoomFailure = (...args) => { lateFailures.push(args); return origLateFailure?.(...args) }
  rt.finishLateRoomExchange = (id, opts) => { finishedLate.push({ id, opts }); return origFinishLate?.(id, opts) }
  rt.clearGroupPresented = (sid) => { clearedPresented.push(sid); return origClearPresented?.(sid) }
  t.after(() => {
    rt.lateRoomFailure = origLateFailure
    rt.finishLateRoomExchange = origFinishLate
    rt.clearGroupPresented = origClearPresented
  })

  host.agentOf('gb').inbox.nextTurn.length = 0
  host.emit('gb', 'turn/start', { turn: 1 })
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: { id: 'gb', session: { id: 'gb' } }, message: delivered, turn: 1 })
  }
  await rt.stopRoomTurn('gb', exchangeId)
  host.emit('gb', 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'SERVER', message: 'error after stop' } },
  })

  assert.deepEqual(lateFailures, [], 'stopped uncommitted claimed room error must not call lateRoomFailure')
  assert.deepEqual(finishedLate, [{ id: exchangeId, opts: undefined }], 'stopped branch must call finishLateRoomExchange without publishing')
  assert.equal(clearedPresented.includes('gb'), true, 'stopped branch must clear group presented files')
  await settle(() => rt.coordDb.getWork(call.workId)?.status === 'stopped', 2000, 'stopped room_call must remain stopped')
})
