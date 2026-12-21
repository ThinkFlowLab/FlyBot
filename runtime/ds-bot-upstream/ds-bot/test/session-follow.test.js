import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { apply } from '../index.js'
import { addressOf } from '../src/host/session-follow.js'
import { encryptSecrets } from '../src/host/secrets-crypto.js'
import { fakeContext } from './fake-ctx.js'

// What DSH 0.2.2-rc.1 streamed through api/bot/session on the mock model
// (dev/record-follow.mjs): a turn that thinks and a turn that calls a tool, then a
// reconnect opening and the page before it.
const RECORDED = JSON.parse(readFileSync(new URL('./fixtures/recorded/dsh-follow-0.2.2-rc.1.json', import.meta.url), 'utf8'))
const LIVE = RECORDED.live.map(({ data }) => data)

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  questions: {},
}

function start({ follow, page, team = TEAM, services = {}, vault, config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-follow-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (vault !== undefined) writeFileSync(join(home, 'secrets.json'), JSON.stringify(vault), { mode: 0o600 })
  const ctx = fakeContext({ services })
  const asked = { follow: [], page: [] }
  ctx.sessionController = {
    resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: 1 } } }),
    follow: (request, signal) => {
      asked.follow.push({ request, signal })
      return follow(request, signal)
    },
    events: async (request, signal) => {
      asked.page.push(request)
      return page(request, signal)
    },
  }
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  apply(ctx, { home, ...config })
  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const open = (query, signal) => routes['/api/bot/session'].fetch(new Request(`http://localhost/api/bot/session?${query}`, { signal }))
  return { ctx, call, open, asked, stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) } }
}

async function* frames(list, signal, { hold = false } = {}) {
  for (const frame of list) yield frame
  if (hold) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
}

async function events(response) {
  const text = await response.text()
  return text.split('\n\n').filter(block => block.startsWith('event: ')).map((block) => {
    const [event, data] = block.split('\n')
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) }
  })
}

const CLASSIC_TEAM = {
  ...TEAM,
  agents: { a1: { id: 'a1', name: 'Classic', sessions: ['classic-a', 'classic-b'], createdAt: 1 } },
}

test('group activity is scoped to the selected member and pins only the requested turn', async (t) => {
  let newer = false
  const event = (seq, type, turn, data = {}) => ({ type: 'event', event: { seq, type, time: 100 + seq, data: { turn, ...data } } })
  const records = [
    event(1, 'turn/start', 1),
    event(2, 'step/start', 1, { step: 1 }),
    event(3, 'user/message', 1, { content: [{ type: 'text', text: 'internal group prompt' }] }),
    event(4, 'tool/call', 1, { callId: 'x', name: 'read', arguments: '{}', step: 1 }),
    event(5, 'tool/result', 1, { message: { toolCallId: 'x', isError: true, content: [{ type: 'text', text: 'Read failed' }] } }),
    event(6, 'assistant/message', 1, { message: { content: [
      { type: 'reasoning', text: 'hidden reasoning' },
      { type: 'text', text: '<thi' },
      { type: 'text', text: 'nk>inline private reasoning</think>\nTrying again' },
    ] } }),
    event(7, 'turn/end', 1, { reason: { kind: 'aborted' } }),
    event(8, 'turn/start', 2),
    event(9, 'assistant/message', 2, { message: { content: [{ type: 'text', text: 'New work' }] } }),
  ]
  const { call, asked, stop } = start({
    team: { ...TEAM, rooms: {
      room: { id: 'room', name: 'Group', members: ['m1'], sessions: { m1: 'group-member' }, segments: { m1: [{ sessionId: 'earlier-member' }] } },
      other: { id: 'other', name: 'Other', members: ['m1'], sessions: { m1: 'other-member' } },
    } },
    page: async ({ beforeSeq }) => ({ records: !newer ? records.slice(0, 7)
      : beforeSeq === undefined ? records.slice(6) : records.slice(0, 6), hasMore: newer && beforeSeq === undefined }),
  })
  t.after(stop)
  const activity = fields => call('session-page', { groupActivity: { roomId: 'room', botId: 'm1', ...fields } })
  assert.equal((await activity({ botId: 'not-a-member' })).error.code, 'bot/not-found')
  assert.equal((await activity({ handle: 'unknown' })).error.code, 'bot/not-found')
  assert.deepEqual(asked.page, [])
  const initial = await activity()
  assert.equal(typeof initial.value.handle, 'string')
  assert.equal(initial.value.sessionId, undefined)
  assert.equal(initial.value.turn, undefined)
  newer = true
  const result = await activity({ handle: initial.value.handle })
  assert.equal(result.ok, true)
  assert.equal(asked.page[0].address.sessionId, 'group-member')
  assert.equal(asked.page[2].beforeSeq, 7)
  assert.equal(result.value.status, 'stopped')
  assert.equal(result.value.startedAt, 101)
  assert.equal(result.value.finishedAt, 107)
  assert.equal(result.value.recentError, 'A tool call failed.')
  assert.deepEqual(result.value.rows, [
    { seq: 4, kind: 'tool', name: 'read', step: 1, status: 'failed' },
    { seq: 6, kind: 'output', step: 1, text: 'Trying again' },
  ])
  assert.doesNotMatch(JSON.stringify(result), /internal group prompt|hidden reasoning|inline private reasoning|New work|group-member/)
  assert.equal((await activity({ roomId: 'other', handle: initial.value.handle })).error.code, 'bot/not-found')
  assert.equal((await activity()).value.rows.at(-1).text, 'New work')
})

test('group activity masks a vault value split across assistant text blocks', async (t) => {
  const records = [
    { event: { type: 'turn/start', seq: 1, time: 101, data: { turn: 1 } } },
    { event: { type: 'assistant/message', seq: 2, time: 102, data: { turn: 1, message: { content: [
      { type: 'text', text: 'Public text: synthetic vau' },
      { type: 'text', text: 'lt value.' },
    ] } } } },
  ]
  const { call, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', members: ['m1'], sessions: { m1: 'group-member' } } } },
    page: async () => ({ records }),
  })
  t.after(stop)
  assert.equal((await call('secret-set', { name: 'PRIVATE_KEY', value: 'synthetic vault value' })).ok, true)
  const { value } = await call('session-page', { groupActivity: { roomId: 'room', botId: 'm1' } })
  assert.equal(value.rows.at(-1)?.text, 'Public text: [secret].')
})

test('group activity separates progress blocks in one assistant event', async (t) => {
  const records = [
    { event: { type: 'turn/start', seq: 1, time: 101, data: { turn: 1 } } },
    { event: { type: 'assistant/message', seq: 2, time: 102, data: { turn: 1, message: { content: [
      { type: 'text', text: 'I found the build logs.' },
      { type: 'text', text: 'Reading the log headers.' },
    ] } } } },
  ]
  const { call, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', members: ['m1'], sessions: { m1: 'group-member' } } } },
    page: async () => ({ records }),
  })
  t.after(stop)
  const { value } = await call('session-page', { groupActivity: { roomId: 'room', botId: 'm1' } })
  assert.equal(value.rows.at(-1)?.text, 'I found the build logs.\nReading the log headers.')
})

test('group activity pins the clicked turn when a newer turn is already in the window', async (t) => {
  const event = (seq, type, turn, data = {}) => ({ type: 'event', event: { seq, type, time: 100 + seq, data: { turn, ...data } } })
  const { call, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', name: 'Group', members: ['m1'], sessions: { m1: 'group-member' } } } },
    page: async () => ({
      records: [
        event(1, 'turn/start', 1),
        event(2, 'assistant/message', 1, { message: { content: [{ type: 'text', text: 'Clicked work' }] } }),
        event(3, 'turn/end', 1, { reason: { kind: 'completed' } }),
        event(4, 'turn/start', 2),
        event(5, 'assistant/message', 2, { message: { content: [{ type: 'text', text: 'New work' }] } }),
      ],
    }),
  })
  t.after(stop)
  const { value } = await call('session-page', { groupActivity: { roomId: 'room', botId: 'm1', since: 101 } })
  assert.equal(value.status, 'done')
  assert.equal(typeof value.handle, 'string')
  assert.equal(value.rows.at(-1).text, 'Clicked work')
  assert.doesNotMatch(JSON.stringify(value), /New work/)
})

test('group activity pins the turn running at since when its work ended before the first poll', async (t) => {
  const event = (seq, type, turn, data = {}) => ({ type: 'event', event: { seq, type, time: 100 + seq, data: { turn, ...data } } })
  const { call, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', name: 'Group', members: ['m1'], sessions: { m1: 'group-member' } } } },
    page: async () => ({
      records: [
        event(1, 'turn/start', 1),
        event(2, 'assistant/message', 1, { message: { content: [{ type: 'text', text: 'Helper work' }] } }),
        event(3, 'turn/end', 1, { reason: { kind: 'completed' } }),
      ],
    }),
  })
  t.after(stop)
  const { value } = await call('session-page', { groupActivity: { roomId: 'room', botId: 'm1', since: 102 } })
  assert.equal(value.status, 'done')
  assert.equal(typeof value.handle, 'string')
  assert.equal(value.rows.at(-1).text, 'Helper work')
})

test('generic history and follow refuse hidden member sessions and their subagent addresses', async (t) => {
  const { call, open, asked, stop } = start({
    team: { ...TEAM, rooms: { room: {
      id: 'room', members: ['m1'], sessions: { m1: 'group-member' },
      segments: { m1: [{ sessionId: 'earlier-member' }] },
    } } },
  })
  t.after(stop)
  for (const [sessionId, parent] of [['group-member'], ['earlier-member'], ['helper', 'group-member'], ['group-member', 'm1']]) {
    assert.equal((await call('session-page', { sessionId, parent })).error.code, 'bot/refused')
    assert.equal((await open(`id=${sessionId}${parent ? `&parent=${parent}` : ''}`)).status, 403)
  }
  assert.deepEqual(asked.page, [])
  assert.deepEqual(asked.follow, [])
})

test('group activity shows that a program sub-call failed without exposing its error text', async (t) => {
  const { call, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', name: 'Group', members: ['m1'], sessions: { m1: 'group-member' } } } },
    page: async () => ({
      records: [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'tool/ptc-dispatch-start', data: { turn: 1, subCallId: 'sub-1', name: 'read' } },
        { seq: 3, type: 'tool/ptc-dispatch', data: { turn: 1, subCallId: 'sub-1', name: 'read', error: 'Sub-call timed out' } },
      ].map(event => ({ event })),
    }),
  })
  t.after(stop)
  const { value } = await call('session-page', { groupActivity: { roomId: 'room', botId: 'm1' } })
  assert.equal(value.recentError, 'A tool call failed.')
  assert.deepEqual(value.rows, [{ seq: 2, kind: 'tool', name: 'read', status: 'failed' }])
})

test('group activity never shares private archive, memory or tool exception text', async (t) => {
  const { call, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', members: ['m1'], sessions: { m1: 'group-member' } } } },
    page: async () => ({
      records: [
        { type: 'turn/start' },
        { type: 'tool/call', data: { name: 'read_own_chat', callId: 'archive' } },
        { type: 'tool/result', data: { message: { toolCallId: 'archive', content: 'private archive fixture' } } },
        { type: 'tool/ptc-dispatch-start', data: { name: 'bot_recall', subCallId: 'memory' } },
        { type: 'tool/ptc-dispatch', data: { subCallId: 'memory', error: 'personal memory fixture' } },
        { type: 'turn/end', data: { reason: { kind: 'error', message: 'private exception fixture' } } },
      ].map(({ type, data }, seq) => ({ event: { type, seq, data: { turn: 1, ...data } } })),
    }),
  })
  t.after(stop)
  const { value } = await call('session-page', { groupActivity: { roomId: 'room', botId: 'm1' } })
  assert.deepEqual(value.rows.map(({ name, status }) => [name, status]), [['read_own_chat', 'done'], ['bot_recall', 'failed']])
  assert.equal(value.recentError, 'A tool call failed.')
  assert.doesNotMatch(JSON.stringify(value), /private archive fixture|personal memory fixture|private exception fixture/)
})

test('Classic trace pages a fixed journal, reconstructs old and new request surfaces, and excludes Bot chats', async (t) => {
  const session = Session.create('classic-a')
  const add = (type, data, intent) => session.append(type, data, intent)
  const header = model => ({ config: { provider: 'mock', model } })
  const position = (turn, step = 1) => ({ turn, step })
  add('step/start', position(1))
  const system = add('system/message', { ...position(1), message: createSystemMessage('first system') }, { surfaceOp: 'append' })
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first prompt' }] })
  add('user/message', user, { surfaceOp: 'append' })
  add('request/header', { header: header('one'), reason: 'initial' })
  add('assistant/attempt', { ...position(1), stream: [] })
  add('step/end', position(1))
  const second = add('step/start', position(2))
  add('system/message', { ...position(2), message: createSystemMessage('second system') }, {
    surfaceOp: { op: 'replace', startSeq: system.seq, endSeq: system.seq },
    sourceEventSeqs: [system.seq],
  })
  add('request/header', { header: header('two'), reason: 'change' })
  add('assistant/attempt', { ...position(2), stream: [] })
  add('step/end', position(2))
  add('step/start', position(3))
  const journal = session.snapshotEvents()
  const cursor = journal.at(-1).seq
  const { call, asked, stop } = start({
    team: CLASSIC_TEAM,
    page: ({ beforeSeq, address, throughSeq }) => {
      assert.equal(address.sessionId, 'classic-a')
      if (throughSeq !== undefined) assert.equal(throughSeq, cursor)
      const end = Math.min(beforeSeq ?? Infinity, journal.length)
      const start = Math.max(0, end - 4)
      return { cursor, hasMore: start > 0, records: journal.slice(start, end).map(event => ({ type: 'event', event })) }
    },
  })
  t.after(stop)
  const trace = (args) => call('session-trace', { sessionId: 'classic-a', ...args })
  const first = (await trace({ turn: 1, step: 1 })).value
  assert.deepEqual(first.steps.map(({ turn, step }) => [turn, step]), [[1, 1], [2, 1], [3, 1]])
  assert.equal(first.prompt.header.config.model, 'one')
  assert.equal(first.prompt.system.content[0].text, 'first system')
  assert.deepEqual(first.prompt.messages.map(message => message.content[0].text), ['first system', 'first prompt'])
  assert.ok(asked.page.length > 1)
  const later = (await trace({ turn: 2 })).value
  assert.equal(later.prompt.header.config.model, 'two')
  assert.deepEqual(later.prompt.messages.map(message => message.content[0].text), ['second system', 'first prompt'])
  assert.equal((await trace({})).value.prompt, null)
  assert.equal((await trace({ beforeSeq: second.seq })).value.selected.turn, 1)
  assert.equal((await trace({ beforeSeq: cursor + 100 })).value.selected.turn, 3)
  assert.equal((await trace({ step: 1 })).error.code, 'bot/invalid')
  assert.equal((await trace({ turn: 99 })).error.code, 'bot/not-found')
  const pageCount = asked.page.length
  const denied = await trace({ sessionId: 'm1' })
  assert.equal(denied.error.code, 'bot/refused')
  assert.match(denied.error.message, /Classic sessions/)
  assert.equal(asked.page.length, pageCount)
})

test('Classic trace reads one observation per request for a journal over 25,000 events', async (t) => {
  const session = Session.create('classic-a')
  const position = { turn: 1, step: 1 }
  const first = session.append('step/start', position)
  const system = createSystemMessage('first system')
  session.append('system/message', { ...position, message: system }, { surfaceOp: 'append' })
  const firstAttempt = session.append('assistant/attempt', { ...position, stream: [] })
  for (let i = 0; i < 25_000; i++) session.append('step/end', position)
  const later = { turn: 2, step: 1 }
  const second = session.append('step/start', later)
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'latest prompt' }] })
  session.append('user/message', user, { surfaceOp: 'append' })
  const secondAttempt = session.append('assistant/attempt', { ...later, stream: [] })
  let observed = 0
  let disposed = 0
  const { call, asked, stop } = start({
    team: CLASSIC_TEAM,
    page: () => ({
      cursor: session.seq - 1,
      hasMore: false,
      records: session.snapshotEvents().map(event => ({ type: 'event', event })),
    }),
    services: { sessionQuery: { async observeSession(id, { projectionMode, signal }) {
      assert.equal(id, 'classic-a')
      assert.equal(projectionMode, 'none')
      assert.ok(signal instanceof AbortSignal)
      observed++
      return { cursor: session.seq - 1, header: { cwd: '/workspace' }, events: session.snapshotEvents(), [Symbol.dispose]() { disposed++ } }
    } } },
  })
  t.after(stop)
  const trace = args => call('session-trace', { sessionId: 'classic-a', ...args })
  const latest = await trace({})
  assert.equal(latest.ok, true, JSON.stringify(latest.error))
  assert.deepEqual(latest.value.selected, { ...later, startSeq: second.seq, requestThroughSeq: secondAttempt.seq - 1 })
  assert.deepEqual(latest.value.prompt.messages, [system, user])
  const older = await trace({ beforeSeq: second.seq })
  assert.equal(older.ok, true, JSON.stringify(older.error))
  assert.deepEqual(older.value.selected, { ...position, startSeq: first.seq, requestThroughSeq: firstAttempt.seq - 1 })
  assert.deepEqual(older.value.prompt.messages, [system])
  const added = session.append('step/start', { turn: 3, step: 1 })
  assert.deepEqual((await trace({})).value.selected, { ...added.data, startSeq: added.seq, requestThroughSeq: null })
  assert.equal(observed, 3)
  assert.equal(disposed, 3)
  assert.equal(asked.page.length, 0)
})

test('Classic trace accepts exactly 32 MiB of journal JSON across batches and refuses one byte more', async (t) => {
  const session = Session.create('classic-a')
  const position = { turn: 1, step: 1 }
  session.append('step/start', position)
  const system = createSystemMessage('system at the replay limit')
  session.append('system/message', { ...position, message: system }, { surfaceOp: 'append' })
  const attempt = session.append('assistant/attempt', { ...position, stream: [] })
  while (session.seq < 1024) session.append('step/end', position)
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'é' }] })
  const last = session.append('user/message', user, { surfaceOp: 'append' })
  const base = session.snapshotEvents()
  const budget = 32 * 1024 * 1024
  const bytes = events => Buffer.byteLength(JSON.stringify(events))
  const pad = 'x'.repeat(budget - bytes(base))
  const sized = extra => Object.freeze([
    ...base.slice(0, -1),
    { ...last, data: { ...user, content: [{ type: 'text', text: `é${pad}${extra}` }] } },
  ])
  let journal = sized('')
  assert.equal(bytes(journal), budget)
  const { call, stop } = start({
    team: CLASSIC_TEAM,
    page: ({ beforeSeq }) => ({
      cursor: journal.length - 1,
      hasMore: false,
      records: journal.slice(0, beforeSeq).map(event => ({ type: 'event', event })),
    }),
    services: { sessionQuery: { async observeSession() {
      return { cursor: journal.length - 1, header: { cwd: '/workspace' }, events: journal, [Symbol.dispose]() {} }
    } } },
  })
  t.after(stop)
  const trace = args => call('session-trace', { sessionId: 'classic-a', ...args })
  const exact = await trace({})
  assert.equal(exact.ok, true, JSON.stringify(exact.error))
  assert.deepEqual(exact.value.selected, { ...position, startSeq: 0, requestThroughSeq: attempt.seq - 1 })
  assert.deepEqual(exact.value.prompt.messages, [system])
  const tail = session.append('step/end', position)
  journal = Object.freeze([...journal, tail])
  assert.deepEqual(await trace({ beforeSeq: tail.seq }), exact)
  journal = sized('x')
  assert.equal(bytes(journal), budget + 1)
  assert.equal((await trace({})).error.code, 'bot/limit')
})

test('Classic subagent discovery preserves direct parents and excludes external and unreadable transcripts', async (t) => {
  const roots = []
  const { call, stop } = start({
    team: CLASSIC_TEAM,
    services: {
      subagents: { listDescendants: async (id, signal) => {
        roots.push(id)
        assert.ok(signal instanceof AbortSignal)
        return [
          { kind: 'child', id: 'child', parentId: id, depth: 1, mode: 'continuable', label: 'Read logs', name: 'reader', activity: 'running' },
          { kind: 'child', id: 'external', parentId: 'child', depth: 2, mode: 'external', activity: 'inactive' },
          { kind: 'diagnostic', id: 'broken', parentId: 'child', depth: 2, reason: 'corrupt' },
        ]
      } },
    },
  })
  t.after(stop)
  const listing = await call('session-subagents', { sessionId: 'classic-a' })
  assert.deepEqual(listing.value, { sessionId: 'classic-a', descendants: [
    { id: 'child', parentId: 'classic-a', depth: 1, title: 'Read logs', agentName: 'reader', mode: 'continuable', status: 'running', external: false, transcriptAvailable: true },
    { id: 'external', parentId: 'child', depth: 2, title: 'external', agentName: null, mode: 'external', status: 'inactive', external: true, transcriptAvailable: false },
    { id: 'broken', parentId: 'child', depth: 2, title: 'broken', agentName: null, mode: 'unknown', status: 'unknown', external: false, transcriptAvailable: false, reason: 'corrupt' },
  ] })
  assert.equal((await call('session-subagents', { sessionId: 'm1' })).error.code, 'bot/refused')
  assert.deepEqual(roots, ['classic-a'])
})

test('opt-in Classic stats snapshot and live deltas ignore other sessions and do not change Bot follows', async (t) => {
  const subscribed = new Set()
  const unsubscribed = []
  const emit = (id, seq, key, val) => {
    for (const listener of subscribed) listener({ id }, [{ key, val }], seq)
  }
  const { open, stop } = start({
    team: CLASSIC_TEAM,
    services: { sessionProjections: { onEventChanged: (fn) => {
      subscribed.add(fn)
      return () => {
        subscribed.delete(fn)
        unsubscribed.push(fn)
      }
    } } },
    follow: async function* ({ address }) {
      emit(address.sessionId, 2, 'sessionStats', { steps: 1 })
      emit(address.sessionId, 3, 'contextPressure', { pressureTokens: 10 })
      yield { type: 'snapshot', cursor: 2, records: [], projections: { asOfSeq: 2, values: { sessionStats: { steps: 2 } } } }
      emit('classic-b', 4, 'contextPressure', { pressureTokens: 99, contextWindow: 100 })
      emit('m1', 5, 'sessionStats', { steps: 99 })
      emit(address.sessionId, 6, 'subagentCatalog', [{ id: 'not-a-stat' }])
      emit(address.sessionId, 7, 'contextPressure', { pressureTokens: 10, projectedTokens: 20, contextWindow: 100 })
    },
  })
  t.after(stop)
  const response = await open('id=classic-a&stats=1')
  assert.equal(response.status, 200)
  const live = (await events(response)).filter(entry => entry.event === 'classic-stats').map(entry => entry.data)
  assert.deepEqual(live, [
    { kind: 'snapshot', sessionId: 'classic-a', asOfSeq: 2, values: { sessionStats: { steps: 2 }, tokenUsage: null, contextPressure: null } },
    { kind: 'delta', sessionId: 'classic-a', asOfSeq: 3, values: { contextPressure: { pressureTokens: 10, percent: null } } },
    { kind: 'delta', sessionId: 'classic-a', asOfSeq: 7, values: { contextPressure: { pressureTokens: 10, projectedTokens: 20, contextWindow: 100, percent: 20 } } },
  ])
  assert.equal(unsubscribed.length, 1)
  const bot = await open('id=m1&stats=1')
  assert.equal(bot.status, 403)
  assert.equal((await bot.json()).error.code, 'bot/refused')
  assert.deepEqual((await events(await open('id=m1'))).map(({ event }) => event), ['frame', 'end'])
})

test('session pages and follow frames carry the stored IDs for only their events', async (t) => {
  const user = { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '@Chief' }] } }
  const assistant = { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '@Chief' }] } } }
  const record = event => ({ type: 'event', event })
  const page = { cursor: 1, records: [record(user)] }
  const opening = { type: 'snapshot', ...page }
  const { ctx, call, open, stop } = start({
    page: async () => page,
    follow: (request, signal) => frames([opening, record(assistant)], signal),
  })
  t.after(stop)
  ctx.workspaceRegistry = { get: () => undefined }
  await call('state', {})
  for (const event of [user, assistant]) {
    for (const listener of ctx.listeners.get('session/event')) {
      if (listener.length >= 2) listener({ id: 'm1' }, event)
    }
  }
  const refs = [{ start: 0, end: 6, botId: 'm1' }]
  const earlier = (await call('session-page', { sessionId: 'm1', beforeSeq: 2 })).value
  assert.deepEqual(earlier.records[0].event.botMentions.lines, refs)
  const [snapshot, live] = await events(await open('id=m1'))
  assert.deepEqual(snapshot.data.records[0].event.botMentions.lines, refs)
  assert.deepEqual(live.data.event.botMentions.assistant, [refs])
  assert.equal(user.botMentions, undefined)
})

test('the recorded follow keeps DSH\'s promise: one opening, then every event in order, the reply alongside', () => {
  const [opening, ...rest] = LIVE
  assert.equal(opening.type, 'snapshot')
  assert.ok(opening.records.every(record => record.event.seq <= opening.cursor))
  // Durable events come gap-free after the opening's cursor.
  const seqs = rest.filter(frame => frame.type === 'event').map(frame => frame.event.seq)
  assert.deepEqual(seqs, seqs.map((_, index) => opening.cursor + 1 + index))
  // The reply being written: each attempt starts, streams its chunks densely, and ends on
  // the event it committed as.
  const stream = rest.filter(frame => frame.type === 'assistant-stream').map(frame => frame.frame)
  const kinds = new Set(stream.filter(frame => frame.type === 'chunk').map(frame => frame.chunk.type))
  for (const kind of ['reasoning-delta', 'text-delta', 'tool-call-delta']) assert.ok(kinds.has(kind), kind)
  for (const end of stream.filter(frame => frame.type === 'end')) {
    const chunks = stream.filter(frame => frame.type === 'chunk' && frame.attemptId === end.attemptId)
    assert.deepEqual(chunks.map(frame => frame.index), chunks.map((_, index) => index))
    assert.equal(end.index, chunks.length)
    assert.equal(end.outcome.kind, 'committed')
    assert.ok(seqs.includes(end.outcome.seq))
  }
  // Opened again, the window gets the newest window up to the last event, and the page
  // before it joins on without a gap.
  const again = RECORDED.reconnect[0].data
  assert.equal(again.cursor, seqs.at(-1))
  const pageSeqs = RECORDED.page.records.map(record => record.event.seq)
  assert.equal(pageSeqs.at(-1) + 1, again.records[0].event.seq)
})

test('a window following a Session gets DSH\'s frames as they are, then the end', async (t) => {
  const { open, asked, stop } = start({ follow: (request, signal) => frames(LIVE, signal) })
  t.after(stop)
  const response = await open('id=session-main&max=20')
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const got = await events(response)
  assert.deepEqual(got.slice(0, -1).map(({ data }) => data), LIVE)
  assert.ok(got.slice(0, -1).every(({ event }) => event === 'frame'))
  assert.deepEqual(got.at(-1), { event: 'end', data: {} })
  // A passive read, with the reply being written, of the window size asked for.
  assert.deepEqual(asked.follow[0].request, { address: { kind: 'session', sessionId: 'session-main' }, assistantStream: true, maxMessages: 20 })
})

test('a window that leaves stops the follow in DSH', async (t) => {
  const { open, asked, stop } = start({ follow: (request, signal) => frames(LIVE.slice(0, 1), signal, { hold: true }) })
  t.after(stop)
  const leave = new AbortController()
  const response = await open('id=session-main', leave.signal)
  const reader = response.body.getReader()
  await reader.read()
  leave.abort()
  await reader.cancel().catch(() => {})
  assert.equal(asked.follow[0].signal.aborted, true)
})

// DSH's RemoteError codes for an address it cannot serve (dsh-api-session-controller 0.2.2-rc.1).
const remote = (code, message) => Object.assign(new Error(message), { code })

test('Classic reads report corrupt journals and conflicting journal sources as unavailable', async (t) => {
  let failure
  const read = async () => { throw failure }
  const { call, stop } = start({ team: CLASSIC_TEAM, page: read, services: { subagents: { listDescendants: read } } })
  t.after(stop)
  for (const code of ['SESSION_QUERY_CORRUPT_SESSION', 'SESSION_QUERY_SOURCE_CONFLICT']) {
    failure = remote(code, 'The engine could not replay the session journal')
    for (const endpoint of ['session-trace', 'session-subagents']) {
      assert.equal((await call(endpoint, { sessionId: 'classic-a' })).error.code, 'bot/unavailable', `${endpoint}: ${code}`)
    }
  }
})

test('what DSH refuses reaches the window as gone, turned away, or a failure', async (t) => {
  let failure
  const { open, call, stop } = start({ follow: () => (async function* () { throw failure })(), page: async () => { throw failure } })
  t.after(stop)
  const cases = [
    [new Error('session "gone" not found'), 'bot/not-found'],
    [remote('session/not-found', 'session "gone" not found'), 'bot/not-found'],
    [remote('subagent/not-found', 'subagent is unavailable'), 'bot/not-found'],
    [remote('subagent/unauthorized', 'subagent does not belong to the supplied parent'), 'bot/refused'],
    [remote('session/agent-busy', 'subagent Sessions require their durable parent address'), 'bot/refused'],
    [new TypeError('cannot read properties of undefined'), 'bot/internal'],
  ]
  for (const [error, code] of cases) {
    failure = error
    assert.deepEqual(await events(await open('id=s1')), [{ event: 'error', data: { code, message: error.message } }], error.message)
    assert.equal((await call('session-page', { sessionId: 's1' })).error.code, code, `page: ${error.message}`)
  }
})

test('unloading the plugin ends a follow that is open', async (t) => {
  const { ctx, open, asked, stop } = start({ follow: (request, signal) => frames(LIVE.slice(0, 1), signal, { hold: true }) })
  t.after(stop)
  const response = await open('id=session-main')
  const reader = response.body.getReader()
  await reader.read()
  await ctx.dispose()
  assert.equal(asked.follow[0].signal.aborted, true)
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) { /* the rest, then the close */ }
})

test('a request that names no Session, or a bad size, is refused before DSH is asked', async (t) => {
  const { open, asked, stop } = start({ follow: (request, signal) => frames([], signal) })
  t.after(stop)
  for (const query of ['', 'id=a/b', 'id=s1&max=-1', 'id=s1&max=0', 'id=s1&max=x', 'id=s1&after=-1', 'id=s1&after=x', 'id=s1&parent=..%2F', 'id=s1&parent=p1&mode=forever']) {
    const response = await open(query)
    assert.equal(response.status, 400, query)
    assert.equal((await response.json()).error.code, 'bot/invalid')
  }
  assert.equal(asked.follow.length, 0)
})


test('a reconnect fills a gap wider than the opening before the opening and live frames', async (t) => {
  const logEvents = Array.from({ length: 22 }, (_, seq) => ({ type: 'event', seq, time: seq, data: {} }))
  const record = event => ({ type: 'event', event })
  const opening = {
    type: 'snapshot',
    header: { id: 'session-main', cwd: '/bench' },
    cursor: 20,
    records: logEvents.slice(17, 21).map(record),
    hasMore: true,
    projections: { asOfSeq: 20, values: {} },
    assistantStream: { revision: 8 },
  }
  const live = { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a1', revision: 9, startedAfterSeq: 20, turn: 3, step: 1 } }
  const follow = async function* () {
    yield opening
    yield { type: 'event', event: logEvents[21] }
    yield live
  }
  const page = async ({ beforeSeq, throughSeq, maxMessages }) => {
    assert.equal(throughSeq, 20)
    const end = Math.max(0, beforeSeq - 1)
    const start = Math.max(0, end - maxMessages + 1)
    return { cursor: 20, records: logEvents.slice(start, end + 1).map(record), hasMore: start > 0 }
  }
  const { open, asked, stop } = start({ follow, page })
  t.after(stop)
  const got = await events(await open('id=session-main&max=4&after=10'))
  assert.deepEqual(got.filter(({ event }) => event === 'frame').map(({ data }) => data), [
    ...logEvents.slice(11, 17).map(event => ({ type: 'event', event })),
    opening,
    { type: 'event', event: logEvents[21] },
    live,
  ])
  assert.deepEqual(asked.page.map(({ beforeSeq }) => beforeSeq), [17, 13])
})

test('a gap far beyond the live queue follows consumer backpressure without truncating', async (t) => {
  const total = 1600
  const boundary = 1551
  const eventAt = seq => ({ type: 'event', seq, time: seq, data: {} })
  const record = event => ({ type: 'event', event })
  const opening = {
    type: 'snapshot',
    header: { id: 'session-main', cwd: '/bench' },
    cursor: total,
    records: Array.from({ length: total - boundary + 1 }, (_, index) => record(eventAt(boundary + index))),
    hasMore: true,
    projections: { asOfSeq: total, values: {} },
    assistantStream: { revision: 1 },
  }
  const follow = async function* () {
    yield opening
    yield { type: 'event', event: eventAt(total + 1) }
  }
  const page = async ({ beforeSeq, throughSeq, maxMessages }) => {
    assert.equal(throughSeq, total)
    const end = Math.max(0, beforeSeq - 1)
    const start = Math.max(0, end - maxMessages + 1)
    return { cursor: total, records: Array.from({ length: end - start + 1 }, (_, index) => record(eventAt(start + index))), hasMore: start > 0 }
  }
  const { open, stop } = start({ follow, page })
  t.after(stop)
  const response = await open('id=session-main&max=100&after=0')
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    // A slow window must not turn the finite catch-up into the live-output drop guard.
    await new Promise(resolve => setTimeout(resolve, 1))
    text += decoder.decode(chunk.value, { stream: true })
  }
  const got = text.split('\n\n').filter(block => block.startsWith('event: ')).map((block) => {
    const [event, data] = block.split('\n')
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) }
  })
  const frames = got.filter(({ event }) => event === 'frame').map(({ data }) => data)
  assert.equal(frames.length, boundary - 1 + 2, 'gap frames, opening snapshot, and the first live event all arrive')
  assert.equal(frames[0].event.seq, 1)
  assert.equal(frames[boundary - 2].event.seq, boundary - 1)
  assert.equal(frames[boundary - 1].type, 'snapshot')
  assert.equal(frames.at(-1).event.seq, total + 1)
  assert.deepEqual(got.at(-1), { event: 'end', data: {} })
})

test('paged catch-up that does not move backwards is stale instead of looping', async (t) => {
  const opening = {
    type: 'snapshot',
    header: { id: 'session-main', cwd: '/bench' },
    cursor: 10,
    records: [{ type: 'event', event: { type: 'event', seq: 10, time: 10, data: {} } }],
    hasMore: true,
  }
  const follow = async function* () { yield opening }
  const repeated = { type: 'event', seq: 9, time: 9, data: {} }
  const page = async () => ({ cursor: 10, records: [{ type: 'event', event: repeated }], hasMore: true })
  const { open, asked, stop } = start({ follow, page })
  t.after(stop)
  const got = await events(await open('id=session-main&max=4&after=0'))
  assert.equal(got.length, 1)
  assert.equal(got[0].event, 'error')
  assert.equal(got[0].data.code, 'bot/stale')
  assert.equal(asked.page.length, 2, 'the second repeated page proves the cut did not advance')
})

test('a subagent\'s Session is read under its parent', () => {
  assert.deepEqual(addressOf({ sessionId: 'child', parent: 'p1', mode: 'one-shot' }), { kind: 'subagent', parentSessionId: 'p1', childSessionId: 'child', mode: 'one-shot' })
  assert.equal(addressOf({ sessionId: 'child', parent: 'p1' }).mode, 'unknown')
  assert.throws(() => addressOf({ sessionId: 'child', parent: 'p1', mode: 'other' }), /subagent mode/)
})

test('group session pages and live events omit vault tool inputs', async (t) => {
  const argumentsText = JSON.stringify({ command: 'echo $DSH_SECRET_PRIVATE_KEY', description: 'private vault purpose', nested: { PRIVATE_KEY: 'private vault purpose' } })
  const callEvent = { type: 'tool/call', seq: 1, data: { name: 'bash', callId: 'native-shell', arguments: argumentsText } }
  const assistant = { type: 'assistant/message', seq: 2, data: {
    message: { content: [{ type: 'tool-call', name: 'bash', arguments: argumentsText }, { type: 'tool-call', name: 'vault_shell', arguments: argumentsText }] },
    stream: [{ type: 'tool-call-chunks', args: [argumentsText] }],
  } }
  const attempt = { type: 'assistant/attempt', seq: 3, data: { stream: [{ type: 'tool-call-chunks', args: [argumentsText] }] } }
  const nestedCall = { type: 'tool/ptc-dispatch-start', seq: 4, data: {
    name: 'pwsh', callId: 'parent', subCallId: 'parent:ptc:1', arguments: { description: 'private vault purpose', command: '$env:DSH_SECRET_PRIVATE_KEY' },
  } }
  const catalog = { type: 'subagent/catalog', seq: 5, data: { childId: 'helper', label: 'PRIVATE_KEY: private vault purpose' } }
  const notice = { type: 'user/message', seq: 6, data: {
    source: { kind: 'tool-jobs', summary: 'echo $DSH_SECRET_PRIVATE_KEY' },
    content: [{ type: 'text', text: 'private vault purpose' }],
  } }
  const records = [callEvent, assistant, attempt, nestedCall, catalog, notice].map(event => ({ type: 'event', event }))
  const page = { cursor: 6, records }
  const { call, open, asked, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', name: 'Group', memberIds: ['m1'], sessionId: 'group-member' } } },
    page: async () => page,
    follow: (request, signal) => frames([{ type: 'snapshot', ...page }, ...records, {
      type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'tool-call-delta', argumentsDelta: argumentsText } },
    }], signal),
  })
  t.after(stop)
  assert.equal((await call('secret-set', { name: 'PRIVATE_KEY', value: 'synthetic vault value', purpose: 'private vault purpose' })).ok, true)
  const stats = await open('id=group-member&stats=1')
  assert.equal(stats.status, 403)
  assert.equal((await stats.json()).error.code, 'bot/refused')
  assert.deepEqual(asked.follow, [])
  for (const projection of [
    (await call('session-page', { sessionId: 'group-member' })).value,
    await events(await open('id=group-member')),
  ]) {
    assert.match(JSON.stringify(projection), /vault_shell/)
    assert.match(JSON.stringify(projection), /bash/)
    assert.match(JSON.stringify(projection), /pwsh/)
    assert.doesNotMatch(JSON.stringify(projection), /PRIVATE_KEY|private vault purpose/)
    const projectedCall = (Array.isArray(projection) ? projection[0].data : projection).records[0].event
    assert.equal(JSON.parse(projectedCall.data.arguments), '[secret]')
  }
  assert.match(JSON.stringify((await call('session-page', { sessionId: 'm1' })).value), /PRIVATE_KEY/)
})

for (const locked of [false, true]) {
  test(`group history with a ${locked ? 'locked vault' : 'deleted key'} never returns raw shell inputs`, async (t) => {
    const entry = { name: 'PRIVATE_KEY', value: 'synthetic vault value', purpose: 'private vault purpose', scope: 'all' }
    const record = { type: 'event', event: { type: 'tool/call', seq: 1, data: {
      callId: 'shell', name: 'bash', arguments: JSON.stringify({ command: 'echo $DSH_SECRET_PRIVATE_KEY', description: entry.purpose }),
    } } }
    const page = { cursor: 1, records: [record] }
    const { call, open, stop } = start({
      team: { ...TEAM, rooms: { room: { id: 'room', memberIds: ['m1'], sessionId: 'group-member' } } },
      vault: locked ? encryptSecrets({ version: 1, secrets: [entry] }, 'synthetic passphrase for this test') : undefined,
      page: async () => page,
      follow: (request, signal) => frames([{ type: 'snapshot', ...page }], signal),
    })
    t.after(stop)
    if (!locked) {
      assert.equal((await call('secret-set', entry)).ok, true)
      assert.equal((await call('secret-delete', { name: entry.name })).ok, true)
    }
    for (const projected of [(await call('session-page', { sessionId: 'group-member' })).value, await events(await open('id=group-member'))]) {
      const output = JSON.stringify(projected)
      assert.match(output, locked ? /hidden until vault unlocks/ : /\[secret\]/)
      assert.doesNotMatch(output, /PRIVATE_KEY|private vault purpose/)
    }
  })
}

test('group session follow projects pending input in snapshots and live inbox splices', async (t) => {
  const entry = { name: 'FOLLOW_QUEUE_KEY', purpose: 'private follow queue purpose', value: 'synthetic follow queue value', scope: 'all' }
  const passphrase = 'synthetic follow queue passphrase'
  const team = { ...TEAM, rooms: { room: { id: 'room', members: ['m1'], sessionId: 'group-member' } } }
  const queued = { id: 'pending', role: 'user', source: { kind: 'user', rpcId: 'rpc', title: entry.name },
    content: [{ type: 'text', text: `Remember ${entry.purpose}` },
      { type: 'file', attachment: { attachmentId: 'attachment', name: `${entry.name}.txt`, bytes: 10 } }] }
  const snapshot = { type: 'snapshot', cursor: 1, records: [], projections: { asOfSeq: 1, values: {
    inbox: { 'next-turn': [queued], 'next-step': [] },
  } } }
  const event = { type: 'event', event: { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-step', inserted: [queued] } } }
  const { call, open, stop } = start({
    team,
    vault: encryptSecrets({ version: 1, secrets: [entry] }, passphrase),
    page: async () => snapshot,
    follow: (_, signal) => frames([snapshot, event], signal),
  })
  t.after(stop)
  for (const locked of [true, false]) {
    if (!locked) {
      assert.equal((await call('secret-unlock', { passphrase })).ok, true)
      assert.equal((await call('secret-delete', { name: entry.name })).ok, true)
    }
    const [opening, splice] = await events(await open('id=group-member'))
    for (const row of [opening.data.projections.values.inbox['next-turn'][0], splice.data.event.data.inserted[0]]) {
      assert.equal(row.id, queued.id)
      assert.equal(row.source.rpcId, 'rpc')
      assert.equal(row.content[1].attachment.attachmentId, 'attachment')
      assert.equal(row.content[0].text, locked ? '[hidden until vault unlocks]' : 'Remember [secret]')
      assert.doesNotMatch(JSON.stringify(row), /FOLLOW_QUEUE_KEY|private follow queue purpose/)
    }
  }
  assert.equal(queued.content[0].text, `Remember ${entry.purpose}`)
})

test('deleted keys stay masked in settled group task pages and snapshots', async (t) => {
  const entry = { name: 'SETTLED_KEY', purpose: 'private settled purpose', value: 'synthetic settled value' }
  const sessionId = 'settled-task'
  const team = { ...TEAM, bots: { m1: { ...TEAM.bots.m1, tasks: [{ id: 'task', sessionId, roomId: 'room', status: 'done' }] } }, rooms: {
    room: { id: 'room', members: ['m1'] },
  } }
  const page = { cursor: 1, records: [{ type: 'event', event: { type: 'tool/call', seq: 1, data: {
    callId: 'shell', name: 'bash', arguments: JSON.stringify({ command: 'echo $DSH_SECRET_SETTLED_KEY', description: entry.purpose, value: entry.value }),
  } } }] }
  const { call, open, stop } = start({ team, page: async () => page, follow: (_, signal) => frames([{ type: 'snapshot', ...page }], signal) })
  t.after(stop)
  assert.equal((await call('secret-set', entry)).ok, true)
  const check = async () => {
    const result = await call('session-page', { sessionId })
    assert.equal(result.ok, true)
    for (const projection of [result.value, await events(await open(`id=${sessionId}`))]) {
      const serialized = JSON.stringify(projection)
      assert.doesNotMatch(serialized, /SETTLED_KEY|private settled purpose|synthetic settled value/)
      assert.match(serialized, /\[secret\]/)
    }
  }
  await check()
  assert.equal((await call('secret-delete', { name: entry.name })).ok, true)
  await check()
})

test('group assistant streams and checkpoint request records mask vault phrases', async (t) => {
  const entry = { name: 'PRIVATE_KEY', value: 'synthetic vault value', purpose: 'private vault purpose' }
  const raw = `Echo: ${entry.name}, ${entry.value}, ${entry.purpose}.`
  const content = [{ type: 'text', text: raw }]
  const records = [
    { type: 'user/message', seq: 1, data: { source: { kind: 'compact-checkpoint', compactionId: 'checkpoint' }, content } },
    { type: 'assistant/message', seq: 2, data: { message: { content } } },
    { type: 'compaction/summary', seq: 3, data: { summary: content } },
  ].map(event => ({ type: 'event', event }))
  const page = { cursor: 3, records }
  const chunks = ['Echo: PRIVATE_', 'KEY, synthetic vault ', 'value, private vault ', 'purpose.'].map(text => ({
    type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'one', chunk: { type: 'text-delta', index: 0, text } },
  }))
  const { call, open, stop } = start({
    team: { ...TEAM, rooms: { room: { id: 'room', name: 'Group', memberIds: ['m1'], sessionId: 'group-member' } } },
    page: async () => page,
    follow: (request, signal) => frames([{ type: 'snapshot', ...page, assistantStream: {
      revision: 2, activeAttempt: { attemptId: 'one', nextIndex: 1, stream: [
        { type: 'text-chunks', index: 0, texts: [chunks[0].frame.chunk.text] },
      ] },
    } }, ...chunks.slice(1)], signal),
  })
  t.after(stop)
  assert.equal((await call('secret-set', entry)).ok, true)
  assert.equal((await call('secret-delete', { name: entry.name })).ok, true)
  const snapshot = (await call('session-page', { sessionId: 'group-member' })).value
  for (const { event } of snapshot.records) {
    assert.match(JSON.stringify(event), /Echo: \[secret\], \[secret\], \[secret\]\./)
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE_KEY|synthetic vault value|private vault purpose/)
  }
  const followed = await events(await open('id=group-member'))
  const opening = followed[0].data.assistantStream.activeAttempt.stream[0].texts
  const streamed = [...opening, ...followed.map(frame => frame.data.frame?.chunk?.text).filter(text => text !== undefined)]
  assert.equal(streamed.join(''), 'Echo: [secret], [secret], [secret].')
  assert.ok(streamed.every(text => !/PRIVATE_|synthetic vault|private vault/.test(text)))
})

test('session-page reads an earlier page through the channel', async (t) => {
  const { call, asked, stop } = start({ page: async () => RECORDED.page })
  t.after(stop)
  const answer = await call('session-page', { sessionId: 'session-main', beforeSeq: 23, maxMessages: 4 })
  assert.equal(answer.ok, true)
  assert.deepEqual(answer.value, RECORDED.page)
  assert.deepEqual(asked.page[0], { address: { kind: 'session', sessionId: 'session-main' }, beforeSeq: 23, maxMessages: 4 })
  for (const bad of [{ beforeSeq: 1.5 }, { maxMessages: 0 }, { throughSeq: -2 }]) {
    assert.equal((await call('session-page', { sessionId: 'session-main', ...bad })).error.code, 'bot/invalid', JSON.stringify(bad))
  }
  // -1 is DSH's empty cut.
  assert.equal((await call('session-page', { sessionId: 'session-main', throughSeq: -1 })).ok, true)
  assert.equal(asked.page.at(-1).throughSeq, -1)
  assert.equal((await call('session-nope', {})).error.code, 'bot/not-found')
})

test('session follow emits retryable bot/unavailable error when opening snapshot stalls past timeout', async (t) => {
  let followSignalAborted = false
  const { open, stop } = start({
    config: { sessionFollowOpeningTimeoutMs: 40 },
    // Simulate a wedged cold observation iterator that never yields and ignores abort.
    follow: (_request, signal) => {
      signal?.addEventListener?.('abort', () => { followSignalAborted = true }, { once: true })
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}),
            return: () => new Promise(() => {}),
          }
        },
      }
    },
  })
  t.after(stop)
  const response = await open('id=m1')
  assert.equal(response.status, 200)
  const received = await events(response)
  assert.equal(followSignalAborted, true, 'opening snapshot timeout must abort underlying follow signal')
  assert.equal(received.length, 1)
  assert.equal(received[0].event, 'error')
  assert.equal(received[0].data.code, 'bot/unavailable')
})

test('session follow bounds reconnect gapBefore paging under the opening snapshot timeout', async (t) => {
  let pageSignalAborted = false
  const { open, stop } = start({
    config: { sessionFollowOpeningTimeoutMs: 40 },
    follow: (_request, signal) => frames([
      { type: 'snapshot', cursor: 10, hasMore: true, records: [{ type: 'event', event: { seq: 10, type: 'turn/end', data: {} } }] },
    ], signal),
    page: (_request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener?.('abort', () => {
        pageSignalAborted = true
        reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      }, { once: true })
    }),
  })
  t.after(stop)
  const response = await open('id=m1&after=1')
  assert.equal(response.status, 200)
  const received = await events(response)
  assert.equal(pageSignalAborted, true, 'stalled gapBefore paging must abort when opening timeout expires')
  assert.equal(received.length, 1)
  assert.equal(received[0].event, 'error')
  assert.equal(received[0].data.code, 'bot/unavailable')
})

test('aborting or disposing a wedged opening follow clears the opening timer and pre-stream dispose rejects follow', async (t) => {
  // 1) Request AbortSignal cancels an active wedged opening follow immediately.
  {
    let followSignalAborted = false
    let markFollowEntered
    const followEntered = new Promise(resolve => { markFollowEntered = resolve })
    const { open, stop } = start({
      config: { sessionFollowOpeningTimeoutMs: 60_000 },
      follow: (_request, signal) => {
        signal?.addEventListener?.('abort', () => { followSignalAborted = true }, { once: true })
        markFollowEntered()
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise(() => {}),
              return: () => new Promise(() => {}),
            }
          },
        }
      },
    })
    t.after(stop)
    const leave = new AbortController()
    const response = await open('id=m1', leave.signal)
    assert.equal(response.status, 200)
    await followEntered
    const startedAt = Date.now()
    leave.abort()
    const received = await events(response)
    assert.equal(followSignalAborted, true)
    assert.deepEqual(received, [])
    assert.ok(Date.now() - startedAt < 2000, 'aborting a wedged opening follow must not wait for opening timeout')
  }

  // 2) Plugin ctx.dispose() cancels an active wedged opening follow even when request.signal never aborts.
  {
    let followSignalAborted = false
    let markFollowEntered
    const followEntered = new Promise(resolve => { markFollowEntered = resolve })
    const { ctx, open, stop } = start({
      config: { sessionFollowOpeningTimeoutMs: 60_000 },
      follow: (_request, signal) => {
        signal?.addEventListener?.('abort', () => { followSignalAborted = true }, { once: true })
        markFollowEntered()
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise(() => {}),
              return: () => new Promise(() => {}),
            }
          },
        }
      },
    })
    t.after(stop)
    const response = await open('id=m1')
    assert.equal(response.status, 200)
    await followEntered
    const startedAt = Date.now()
    await ctx.dispose()
    const received = await events(response)
    assert.equal(followSignalAborted, true)
    assert.deepEqual(received, [])
    assert.ok(Date.now() - startedAt < 2000, 'disposing a wedged opening follow must not wait for opening timeout')
  }

  // 3) Plugin ctx.dispose() during pre-stream awaits refuses to arm follow or openingTimer.
  {
    let followCalls = 0
    const { ctx, open, stop } = start({
      config: { sessionFollowOpeningTimeoutMs: 60_000 },
      follow: () => {
        followCalls++
        return { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) } } }
      },
    })
    t.after(stop)
    const pending = open('id=m1')
    await ctx.dispose()
    const response = await pending
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'bot/unavailable')
    assert.equal(followCalls, 0, 'pre-stream dispose must not start controller().follow()')
  }

  // 4) Subprocess without --test-force-exit proves the ref'd 60s openingTimer is actually cleared on abort and dispose.
  const execFileAsync = promisify(execFile)
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
  const script = `
    import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    import { apply } from './index.js'
    import { fakeContext } from './test/fake-ctx.js'
    const TEAM = { version: 1, mainBotIds: ['m1'], revision: 1, bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: '', instructions: '', createdAt: 1 } }, rooms: {}, exchanges: [], questions: {} }
    async function probe(mode) {
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-follow-probe-'))
      writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
      const ctx = fakeContext()
      let entered
      const ready = new Promise(r => { entered = r })
      ctx.sessionController = {
        resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: 1 } } }),
        follow: () => { entered(); return { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}), return: () => new Promise(() => {}) } } } },
        events: async () => ({ records: [], hasMore: false }),
      }
      const routes = {}
      const reg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (opts) => { routes[opts.path] = opts; return reg(opts) }
      apply(ctx, { home, sessionFollowOpeningTimeoutMs: 60_000 })
      const leave = new AbortController()
      const res = await routes['/api/bot/session'].fetch(new Request('http://localhost/api/bot/session?id=m1', mode === 'abort' ? { signal: leave.signal } : {}))
      await ready
      if (mode === 'abort') leave.abort()
      else await ctx.dispose()
      await res.text()
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    }
    await probe('abort')
    await probe('dispose')
  `
  const startedAt = Date.now()
  await execFileAsync(process.execPath, ['--import', './test/harness-resolve.mjs', '--input-type=module', '-e', script], {
    cwd: pluginRoot,
    timeout: 15_000,
  })
  assert.ok(Date.now() - startedAt < 10_000, 'child process without --test-force-exit must exit naturally once openingTimer is cleared')
})
