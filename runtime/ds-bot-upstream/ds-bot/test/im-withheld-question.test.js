import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const fakeAdapter = () => {
  const sent = []
  let nextMessage = 0
  const adapter = {
    id: 'fake',
    sent,
    handlers: null,
    buttons: true,
    async check() { return { account: { id: 'bot1', name: '@feishubot' } } },
    connect(_fields, _env, handlers) {
      adapter.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@feishubot' } })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          sent.push({ chat, messageId, ...body })
          return { messageId }
        },
        edit: async () => {},
        typing: async () => {},
        stop: () => {},
      }
    },
  }
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ platform = 'feishu' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-withheld-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM()))
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined },
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const fake = fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const questions = async () => (await call('state', {})).value.questions
  const ask = (sessionId, question = 'Which option?') => rt.teamTools.find(tool => tool.name === 'ask_user').execute(
    { question, options: [{ label: 'Option A' }, { label: 'Option B' }] },
    { agent: { id: sessionId }, callId: `call-${Date.now()}`, concludeTurn() {} },
  )
  const dm = (senderId, text) => fake.handlers.onMessage({
    chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId },
    sender: { id: senderId, name: `User ${senderId}` },
    text,
  })
  const imTurn = (sessionId = 'a') => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from feishu' }] })
  }
  const addAndPair = async (senders = ['u1']) => {
    await rt.imEndpoint('im-add', { platform, botId: 'a', fields: { domain: 'feishu', appId: 'app-1', appSecret: 'sec-1' } })
    const one = Object.values(rt.state.im.connections)[0]
    for (const senderId of senders) {
      await dm(senderId, 'hello')
      await rt.imEndpoint('im-pair', { id: one.id, senderId, allow: true })
    }
    fake.sent.length = 0
    return one
  }
  const flush = async () => {
    await rt.imWhenIdle()
    await delay(10)
    await rt.imWhenIdle()
  }
  const stop = async () => {
    adapters[platform] = real
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  return { rt, home, fake, prompts, emitEvent, call, questions, ask, dm, imTurn, addAndPair, flush, stop }
}

test('withheld Feishu private question on conflicting IM claims stays in app with explanation and never persists imWithheld', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1', 'u2'])
  const warnings = []
  s.rt.warn = (...args) => warnings.push(args)

  await s.dm('u1', 'start from u1')
  s.imTurn('a')
  await s.dm('u2', 'conflict from u2')
  s.emitEvent('a', 'user/message', {
    source: { kind: 'user', rpcId: s.prompts.at(-1).requestId },
    content: [{ type: 'text', text: 'conflict from u2' }],
  })

  await s.ask('a', 'Approve deployment?')
  await s.flush()

  // Before turn/end: never sent to Feishu, app state explains why.
  assert.deepEqual(s.fake.sent, [], 'must not guess an IM destination for a mixed turn')
  const duringTurn = await s.questions()
  assert.deepEqual(duringTurn.a?.imWithheld, { reason: 'mixed-origin', platform: 'feishu' })

  // After turn/end resets origins/mixed/withheldOrigins, the open card still carries the explanation.
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  const afterTurn = await s.questions()
  assert.deepEqual(afterTurn.a?.imWithheld, { reason: 'mixed-origin', platform: 'feishu' })
  assert.deepEqual(s.fake.sent, [], 'still never sent to Feishu after turn end')

  // Stored state.json must not persist imWithheld.
  const persisted = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8'))
  assert.equal(persisted.questions.a.imWithheld, undefined)
  assert.equal(s.rt.state.questions.a.imWithheld, undefined)

  // Diagnostic warning is deduplicated to once per turn.
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][1], 'turn origin was dropped or mixed')
})

test('withheld Feishu private question after earlier withheld text in the same turn keeps reason and deduplicates warning', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])
  const warnings = []
  s.rt.warn = (...args) => warnings.push(args)

  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'im:feishu:unknown-req-id' } })
  s.emitEvent('a', 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: 'Let me ask you.' }] } })
  await s.ask('a', 'Which environment?')
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()

  assert.deepEqual(s.fake.sent, [])
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'unknown-request', platform: 'feishu' })
  assert.equal(warnings.length, 1, 'text + ask_user in the same turn warns only once')
  assert.equal(warnings[0][1], 'unknown IM request')
})

test('withheld Feishu private question when origin becomes unroutable mid-turn explains unroutable state', async (t) => {
  const s = await start()
  t.after(s.stop)
  const one = await s.addAndPair(['u1'])

  await s.dm('u1', 'please ask me')
  s.imTurn('a')
  one.paired = []
  await s.ask('a', 'Proceed?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()

  assert.deepEqual(s.fake.sent, [])
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'unroutable', platform: 'feishu' })
})

test('withheld Feishu private question on an API turn that also received an IM message explains api-turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])

  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'api:key:run-1' }, content: [{ type: 'text', text: 'API prompt' }] })
  await s.dm('u1', 'me too')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'me too' }] })
  await s.ask('a', 'Confirm?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()

  assert.deepEqual(s.fake.sent, [])
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'api-turn', platform: 'feishu' })
})

test('normal Feishu private turn (including desktop input joining) delivers card and does not mark imWithheld', async (t) => {
  const s = await start()
  t.after(s.stop)
  const one = await s.addAndPair(['u1'])

  await s.dm('u1', 'ask me')
  s.imTurn('a')
  // Normal desktop input joining an already-claimed private IM turn preserves the origin.
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: '1790000000001' }, content: [{ type: 'text', text: 'also from desktop' }] })
  await s.ask('a', 'Pick one')
  await s.flush()

  assert.equal(s.fake.sent.length, 1, 'card is delivered to the authorized Feishu DM')
  assert.equal(s.fake.sent[0].chat.key, 'dm-u1')
  assert.equal((await s.questions()).a?.imWithheld, undefined)

  // Unpairing later does not retroactively mark an already-sent card as withheld.
  one.paired = []
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions()).a?.imWithheld, undefined)
})

test('desktop-only turns and desktop turns with unowned notices never mark imWithheld', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])

  // Pure desktop turn.
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: '1790000000001' }, content: [{ type: 'text', text: 'desktop only' }] })
  await s.ask('a', 'Desktop choice?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions()).a?.imWithheld, undefined)

  // Desktop turn receiving an unowned background job notice (sets mixed without IM origin).
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: '1790000000002' }, content: [{ type: 'text', text: 'desktop again' }] })
  s.emitEvent('a', 'user/message', { source: { kind: 'job', jobId: 'job-unknown' }, content: [{ type: 'text', text: 'done' }] })
  await s.ask('a', 'Still desktop?')
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions()).a?.imWithheld, undefined)
})

test('withheld state survives part switch and clears when dismissed or replaced by a fresh turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])

  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'im:feishu:unregistered' } })
  await s.ask('a', 'Before part switch?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'unknown-request', platform: 'feishu' })

  // Simulate part switch carrying the open question card (same id) to the fresh part session.
  const moved = { ...s.rt.state.questions.a, callSessionId: 'a' }
  s.rt.state.questions['a-part-2'] = moved
  delete s.rt.state.questions.a
  s.rt.state.bots.a.sessionId = 'a-part-2'
  await s.rt.save()
  await s.flush()
  assert.deepEqual((await s.questions())['a-part-2']?.imWithheld, { reason: 'unknown-request', platform: 'feishu' })

  // Dismissing clears it, and a new desktop question has no stale imWithheld.
  await s.call('dismiss-question', { sessionId: 'a-part-2' })
  s.emitEvent('a-part-2', 'turn/start', { turn: 2 })
  s.emitEvent('a-part-2', 'user/message', { source: { kind: 'user', rpcId: '1790000000009' } })
  await s.ask('a-part-2', 'Fresh desktop question?')
  s.emitEvent('a-part-2', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions())['a-part-2']?.imWithheld, undefined)
})

test('group ask_user cards stay separate and do not receive private imWithheld state', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])
  s.rt.state.rooms.r1 = {
    id: 'r1',
    name: 'Ops',
    sessionId: 'r1',
    members: ['b'],
    sessions: { b: 'member-b' },
  }
  s.rt.groupOwners.set('member-b', { botId: 'b', roomId: 'r1' })
  s.rt.state.questions['member-b'] = {
    id: 'q-group-1',
    question: 'Group choice?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multiSelect: false,
    imOrigin: { connId: 'missing-conn', chatKey: 'g1', binding: 'room:r1' },
    askedAt: Date.now(),
  }
  await s.rt.save()
  await s.flush()
  const projected = (await s.questions())['member-b']
  assert.equal(projected?.id, 'q-group-1')
  assert.equal(projected?.imWithheld, undefined)
  assert.equal(projected?.imOrigin, undefined)
})

