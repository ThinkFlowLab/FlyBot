import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { REPLY_KIND, SOURCE_KIND, STEER_CUT } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

function mockCtx({ extraBots = {}, exchangeTurns = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-3325-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'dm-chief', color: 'blue', role: 'Lead', segments: [] },
      worker: { id: 'worker', name: 'Worker', sessionId: 'dm-worker', color: 'green', role: 'Helper', segments: [] },
      ...extraBots,
    },
    rooms: {},
    exchanges: [],
    exchangeTurns,
    questions: {},
    views: {},
    prefs: {},
  }))
  const promptCalls = []
  const sessionEvents = []
  const agent = {
    id: 'dm-chief',
    status: 'running',
    inbox: { nextStep: [], nextTurn: [], append() {}, prepend() {}, remove: () => false },
    session: {
      id: 'dm-chief',
      header: { id: 'dm-chief', cwd: '/team' },
      seq: 0,
      requestHeader: () => ({ config: {} }),
      snapshotEvents: () => [...sessionEvents],
    },
    cancel() {},
    send() {},
    followup() {},
    steer() {},
  }
  const agents = new Map([['dm-chief', agent]])
  const ctx = fakeContext()
  const origGet = ctx.get
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: '/team' }),
      list: () => [{ id: 'w1', path: '/team' }],
      resolveByPath: async () => undefined,
      create: async (p) => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 'dm-chief' }),
      resolveAgent: async (id) => ({ agent: agents.get(id) ?? agent }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
      prompt: async (req) => {
        promptCalls.push(req)
        sessionEvents.push({
          type: 'user/message',
          seq: sessionEvents.length + 1,
          data: { id: req.requestId, content: req.content, source: { kind: 'user', rpcId: req.requestId } },
        })
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
    get: name => (name === 'agents' ? agents : origGet(name)),
  })
  const emit = async (sessionId, type, data, seq) => {
    const sess = agents.get(sessionId)?.session ?? { id: sessionId }
    const event = {
      type,
      data,
      time: Date.now(),
      ...(Number.isInteger(seq) ? { seq } : {}),
    }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(sess, event)
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    return event
  }
  return { home, ctx, agent, emit, promptCalls }
}

test('#3325: human user message joining a hidden Bot-request turn unmarks exchangeTurns and keeps reply visible on displayItems + feed with turn stamped', async (t) => {
  const { home, ctx, agent, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  let unsub
  t.after(async () => {
    unsub?.()
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()
  rt.deliver = async () => {}

  const feedEvents = []
  unsub = rt.subscribeFeed((event, data) => { feedEvents.push({ event, data }) })

  const dm = 'dm-chief'
  // Turn 1 opens with a hidden Bot-to-Bot request, then a human follow-up lands in the same turn.
  await emit(dm, 'turn/start', { turn: 1 }, 1)
  await emit(dm, 'user/message', {
    turn: 1,
    content: [{ type: 'text', text: '[Work #W1 from Worker]\ncheck status' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-req-1', senderName: 'Worker' },
  }, 2)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), true, 'peer request initially marks turn hidden')

  await emit(dm, 'user/message', {
    turn: 1,
    content: [{ type: 'text', text: '第三十五条……修还是停' }],
    source: { kind: 'user' },
  }, 3)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), false, 'human user message must unmark exchangeTurns immediately')

  const assistantEv = await emit(dm, 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '修，先把根因补齐。' }] },
  }, 4)
  await emit(dm, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, 5)

  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), false, 'turn remains visible after turn/end')
  const items = rt.displayItems(dm, [assistantEv], agent.session)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'bot')
  assert.equal(items[0].text, '修，先把根因补齐。')
  assert.equal(items[0].turn, 1, 'displayItems stamps event.data.turn onto single-event bot items')

  const liveBotMsgs = feedEvents.filter(e => e.event === 'message' && e.data?.sessionId === dm && e.data?.item?.kind === 'bot')
  assert.equal(liveBotMsgs.length, 1, 'live feed publishes the user-visible assistant reply')
  assert.equal(liveBotMsgs[0].data.item.turn, 1, 'live feed message carries real turn number instead of drifting onto a synthetic turn')
  assert.equal(liveBotMsgs[0].data.item.text, '修，先把根因补齐。')
})

test('#3325: STEER_CUT carry onto next turn never re-marks exchangeTurns even when a pending peer request arrives mid-cut', async (t) => {
  const { home, ctx, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()
  rt.deliver = async () => {}

  const dm = 'dm-chief'
  await emit(dm, 'turn/start', { turn: 1 }, 1)
  await emit(dm, 'user/message', {
    turn: 1,
    content: [{ type: 'text', text: '[Work #W2 from Worker]\nrun job' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-req-2', senderName: 'Worker' },
  }, 2)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(1), true)

  rt.markSteerCut(dm)
  await emit(dm, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } } }, 3)

  // Another peer request lands as pending before turn 2 starts.
  await emit(dm, 'user/message', {
    content: [{ type: 'text', text: '[Work #W3 from Worker]\nfollow up' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-req-3', senderName: 'Worker' },
  }, 4)

  await emit(dm, 'turn/start', { turn: 2 }, 5)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(2), false, 'STEER_CUT continuation with userInput must not mark turn 2 hidden')
  await emit(dm, 'assistant/message', {
    turn: 2,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '收到，继续处理。' }] },
  }, 6)
  await emit(dm, 'turn/end', { turn: 2, reason: { kind: 'completed' } }, 7)
  assert.equal(rt.state.exchangeTurns[dm]?.includes(2), false, 'turn 2 stays visible after completion')
})

test('#3325: turn/end silent-turn auto-hide and displayItems never suppress a reply when a human user spoke in the turn', async (t) => {
  const { home, ctx, agent, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  await emit(dm, 'turn/start', { turn: 4 }, 10)
  await emit(dm, 'user/message', {
    turn: 4,
    content: [{ type: 'text', text: '[Reply from Worker]\ndone' }],
    source: { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'worker', exchangeId: 'x-rep-4', senderName: 'Worker' },
  }, 11)
  await emit(dm, 'user/message', {
    turn: 4,
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  }, 12)
  const silentLookingReply = await emit(dm, 'assistant/message', {
    turn: 4,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'pass' }] },
  }, 13)
  assert.equal(rt.displayItems(dm, [silentLookingReply], agent.session).length, 1, 'live displayItems must not suppress reply on userInput turn')

  await emit(dm, 'turn/end', { turn: 4, reason: { kind: 'completed' } }, 14)
  assert.equal(Boolean(rt.state.exchangeTurns[dm]?.includes(4)), false, 'turn/end must not mark a user-input turn hidden')
})

test('#3325: multi-event displayItems keeps human-input turns visible even if persisted exchangeTurns contains that turn, while pure Bot turns stay hidden', async (t) => {
  const { home, ctx } = mockCtx({ exchangeTurns: { 'dm-chief': [5, 6] } })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const pageEvents = [
    { type: 'turn/start', seq: 100, time: 1000, data: { turn: 5 } },
    { type: 'user/message', seq: 101, time: 1001, data: { turn: 5, content: [{ type: 'text', text: '[Work #W5 from Worker]\nping' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x5', senderName: 'Worker' } } },
    { type: 'user/message', seq: 102, time: 1002, data: { turn: 5, content: [{ type: 'text', text: 'Demo 转发谁做' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 103, time: 1003, data: { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Demo 转发由我来跟进。' }] } } },
    { type: 'turn/end', seq: 104, time: 1004, data: { turn: 5, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 105, time: 1010, data: { turn: 6 } },
    { type: 'user/message', seq: 106, time: 1011, data: { turn: 6, content: [{ type: 'text', text: '[Work #W6 from Worker]\ninternal only' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x6', senderName: 'Worker' } } },
    { type: 'assistant/message', seq: 107, time: 1012, data: { turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'internal reply' }] } } },
    { type: 'turn/end', seq: 108, time: 1013, data: { turn: 6, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 109, time: 1020, data: { turn: 7 } },
    { type: 'user/message', seq: 110, time: 1021, data: { turn: 7, content: [{ type: 'text', text: '{"questions":[{"id":"q1","question":"Pick"}],"answers":[{"id":"q1","selected":["A"]}]}' }], source: { kind: REPLY_KIND } } },
    { type: 'assistant/message', seq: 111, time: 1022, data: { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '收到选择 A。' }] } } },
    { type: 'turn/end', seq: 112, time: 1023, data: { turn: 7, reason: { kind: 'completed' } } },
  ]
  rt.state.exchangeTurns['dm-chief'] = [5, 6, 7]

  const items = rt.displayItems('dm-chief', pageEvents)
  const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(botTexts, ['Demo 转发由我来跟进。', '收到选择 A。'], 'turns 5 and 7 with human input render; pure Bot turn 6 stays hidden')
})

test('#3325: isHiddenBotWorkTurn covers room turns and channel.send degrades steer to queue when a hidden peer request is pending before turn/start', async (t) => {
  const { home, ctx, emit, promptCalls } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  assert.equal(rt.isHiddenBotWorkTurn('chief', { kind: SOURCE_KIND, role: 'room', exchangeId: 'r1' }), true)

  // Peer request arrives before turn/start (recorded in live.pending).
  await emit('dm-chief', 'user/message', {
    content: [{ type: 'text', text: '[Work #W9 from Worker]\ncheck' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-pending', senderName: 'Worker' },
  }, 1)

  const res = await rt.channelCall('send', {
    sessionId: 'chief',
    text: '继续',
    mode: 'steer',
    requestId: 'req-steer-3325',
  })
  assert.equal(res.ok, true, `send failed: ${JSON.stringify(res)}`)
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].mode, 'queue', 'pending hidden peer request must degrade user steer to queue')
})

test('#3325: pre-turn/start DSH batch with both Bot request and human user/message keeps the turn visible in turns.js and displayItems', async (t) => {
  const { home, ctx, agent, emit } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()
  rt.deliver = async () => {}

  const dm = 'dm-chief'
  // DSH 0.2.2-rc.5 emits claimed user/message events before turn/start with no data.turn.
  await emit(dm, 'user/message', {
    content: [{ type: 'text', text: '[Work #W10 from Worker]\ncheck' }],
    source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-pre-10', senderName: 'Worker' },
  }, 1)
  await emit(dm, 'user/message', {
    content: [{ type: 'text', text: '把结果直接发我' }],
    source: { kind: 'user' },
  }, 2)
  await emit(dm, 'turn/start', { turn: 10 }, 3)

  assert.equal(Boolean(rt.state.exchangeTurns[dm]?.includes(10)), false, 'turn 10 with pre-turn/start human input must not be marked hidden')
  const replyEv = await emit(dm, 'assistant/message', {
    turn: 10,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '好的，直接发给你。' }] },
  }, 4)
  assert.equal(rt.displayItems(dm, [replyEv], agent.session).length, 1, 'live displayItems renders reply for pre-turn/start human turn')
  await emit(dm, 'turn/end', { turn: 10, reason: { kind: 'completed' } }, 5)
  assert.equal(Boolean(rt.state.exchangeTurns[dm]?.includes(10)), false, 'turn 10 remains visible after turn/end')

  // Multi-event displayItems pre-scan must also track pre-turn/start human input after turn/end
  // without leaking into the previous closed pure-Bot turn.
  rt.state.exchangeTurns[dm] = [9, 10]
  const pageEvents = [
    { type: 'turn/start', seq: 10, time: 1000, data: { turn: 9 } },
    { type: 'user/message', seq: 11, time: 1001, data: { content: [{ type: 'text', text: '[Work #W9 from Worker]\nquiet' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x9', senderName: 'Worker' } } },
    { type: 'assistant/message', seq: 12, time: 1002, data: { turn: 9, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hidden turn 9 reply' }] } } },
    { type: 'turn/end', seq: 13, time: 1003, data: { turn: 9, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 14, time: 2000, data: { content: [{ type: 'text', text: '[Work #W10 from Worker]\ncheck' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-pre-10', senderName: 'Worker' } } },
    { type: 'user/message', seq: 15, time: 2001, data: { content: [{ type: 'text', text: '把结果直接发我' }], source: { kind: 'user' } } },
    { type: 'turn/start', seq: 16, time: 2002, data: { turn: 10 } },
    { type: 'assistant/message', seq: 17, time: 2003, data: { turn: 10, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好的，直接发给你。' }] } } },
    { type: 'turn/end', seq: 18, time: 2004, data: { turn: 10, reason: { kind: 'completed' } } },
  ]
  const pageBotTexts = rt.displayItems(dm, pageEvents).filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(pageBotTexts, ['好的，直接发给你。'], 'pre-turn/start human input un-hides turn 10 without un-hiding closed Bot turn 9')
})

// #3325 review (Reviewer-Sec R1 P1): inside a hidden Bot-triggered turn that later receives
// human input, internal Bot rows strictly BEFORE the first human input must stay hidden on
// history rebuild — whether or not `exchangeTurns` still lists the turn — while the human
// input, the assistant reply after it, and post-input tool rows render.
for (const listed of [true, false]) {
  test(`#3325 review: mixed-turn boundary hides pre-human internal Bot rows (exchangeTurns ${listed ? 'contains' : 'does not contain'} the turn)`, async (t) => {
    const { home, ctx } = mockCtx()
    const rt = createRuntime(ctx, { home })
    t.after(async () => {
      try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
    })
    await rt.load?.()

    const dm = 'dm-chief'
    const pageEvents = [
      { type: 'turn/start', seq: 20, time: 1000, data: { turn: 3 } },
      { type: 'user/message', seq: 21, time: 1001, data: { turn: 3, content: [{ type: 'text', text: '[Work #W3 from Worker]\ninternal check' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x-b3', senderName: 'Worker' } } },
      { type: 'assistant/message', seq: 22, time: 1002, data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '内部先说点什么' }] } } },
      { type: 'tool/call', seq: 23, time: 1003, data: { turn: 3, step: 1, name: 'read_own_chat', callId: 'call-internal', arguments: { query: 'x' } } },
      { type: 'tool/result', seq: 24, time: 1004, data: { turn: 3, step: 1, message: { toolCallId: 'call-internal', content: [{ type: 'text', text: 'internal result' }], ok: true } } },
      { type: 'user/message', seq: 25, time: 1005, data: { turn: 3, content: [{ type: 'text', text: '人呢' }], source: { kind: 'user' } } },
      { type: 'tool/call', seq: 26, time: 1006, data: { turn: 3, step: 2, name: 'bash', callId: 'call-after', arguments: { command: 'ls' } } },
      { type: 'tool/result', seq: 27, time: 1007, data: { turn: 3, step: 2, message: { toolCallId: 'call-after', content: [{ type: 'text', text: 'ok' }], ok: true } } },
      { type: 'assistant/message', seq: 28, time: 1008, data: { turn: 3, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '在的，结果如下。' }] } } },
      { type: 'turn/end', seq: 29, time: 1009, data: { turn: 3, reason: { kind: 'completed' } } },
    ]
    rt.state.exchangeTurns[dm] = listed ? [3] : []

    const items = rt.displayItems(dm, pageEvents)
    const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
    assert.deepEqual(botTexts, ['在的，结果如下。'],
      `pre-human internal assistant text must stay hidden (exchangeTurns listed: ${listed}); post-human reply renders`)
    const userTexts = items.filter(item => item.kind === 'user').map(item => item.text)
    assert.deepEqual(userTexts, ['人呢'], 'the human message itself always renders')
    assert.equal(items.some(item => item.kind === 'answer' || item.text === '内部先说点什么'), false,
      'no internal pre-human content may leak into the transcript')

    const stepsByTurn = await rt.applySteps([], pageEvents, dm, {})
    const stepsRow = stepsByTurn.find(item => item.kind === 'steps' && item.turn === 3)
    const toolNames = (stepsRow?.tools ?? []).map(tool => tool.name)
    assert.deepEqual(toolNames, ['bash'],
      `only the post-human tool call folds into steps (exchangeTurns listed: ${listed}); the pre-human internal call stays hidden`)
  })
}

test('#3325 review: pre-turn/start mixed batch (hidden Bot trigger + human input before turn/start) keeps in-turn pre-human rows hidden even when unmarked', async (t) => {
  const { home, ctx } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  // DSH emits claimed user/message events before turn/start with no data.turn: the hidden Bot
  // trigger AND the human input both land before turn/start, then internal tool work runs
  // inside the turn before the model answers the human.
  const pageEvents = [
    { type: 'user/message', seq: 30, time: 2000, data: { content: [{ type: 'text', text: '[Work #W11 from Worker]\nquiet internal' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x11', senderName: 'Worker' } } },
    { type: 'user/message', seq: 31, time: 2001, data: { content: [{ type: 'text', text: '直接告诉我结果' }], source: { kind: 'user' } } },
    { type: 'turn/start', seq: 32, time: 2002, data: { turn: 11 } },
    { type: 'assistant/message', seq: 33, time: 2003, data: { turn: 11, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '内部心跳回复' }] } } },
    { type: 'tool/call', seq: 34, time: 2004, data: { turn: 11, step: 1, name: 'bash', callId: 'call-hb', arguments: { command: 'echo hi' } } },
    { type: 'assistant/message', seq: 35, time: 2005, data: { turn: 11, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '结果在这里。' }] } } },
    { type: 'turn/end', seq: 36, time: 2006, data: { turn: 11, reason: { kind: 'completed' } } },
  ]
  // exchangeTurns does NOT contain turn 11: the live unmark already ran (or never persisted).
  rt.state.exchangeTurns[dm] = []

  const items = rt.displayItems(dm, pageEvents)
  const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
  // The human input precedes turn/start, so the whole turn is at/after the boundary:
  // both in-turn assistant replies render. (The boundary only hides rows strictly before it.)
  assert.deepEqual(botTexts, ['内部心跳回复', '结果在这里。'],
    'pre-turn/start human input makes the whole turn visible; internal rows after it render normally')
  assert.deepEqual(items.filter(item => item.kind === 'user').map(item => item.text), ['直接告诉我结果'])
})

test('#3325 review: in-turn human input AFTER internal Bot work hides only the pre-human internal rows (boundary inside the turn, unmarked)', async (t) => {
  const { home, ctx } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  const pageEvents = [
    { type: 'turn/start', seq: 40, time: 3000, data: { turn: 12 } },
    { type: 'user/message', seq: 41, time: 3001, data: { turn: 12, content: [{ type: 'text', text: '[Work #W12 from Worker]\nsilent sweep' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'worker', exchangeId: 'x12', senderName: 'Worker' } } },
    { type: 'assistant/message', seq: 42, time: 3002, data: { turn: 12, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '先内部跑一轮' }] } } },
    { type: 'tool/call', seq: 43, time: 3003, data: { turn: 12, step: 1, name: 'bash', callId: 'call-sweep', arguments: { command: 'scan' } } },
    { type: 'tool/result', seq: 44, time: 3004, data: { turn: 12, step: 1, message: { toolCallId: 'call-sweep', content: [{ type: 'text', text: 'swept' }], ok: true } } },
    { type: 'user/message', seq: 45, time: 3005, data: { turn: 12, content: [{ type: 'text', text: '怎么样了' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 46, time: 3006, data: { turn: 12, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '扫完了，给你看。' }] } } },
    { type: 'turn/end', seq: 47, time: 3007, data: { turn: 12, reason: { kind: 'completed' } } },
  ]
  // Turn unmarked (live unmark raced a reload): rows before the human input must STILL hide.
  rt.state.exchangeTurns[dm] = []

  const items = rt.displayItems(dm, pageEvents)
  assert.deepEqual(items.filter(item => item.kind === 'bot').map(item => item.text), ['扫完了，给你看。'],
    'unmarked mixed turn: pre-human internal assistant text stays hidden, post-human reply renders')
  assert.deepEqual(items.filter(item => item.kind === 'user').map(item => item.text), ['怎么样了'])

  const stepsItems = await rt.applySteps([], pageEvents, dm, {})
  const stepsRow = stepsItems.find(item => item.kind === 'steps' && item.turn === 12)
  assert.equal(stepsRow, undefined, 'the only tool call ran before the human input, so no steps row folds into the visible transcript')
})

test('#3690 review (Devin #2): a foreground reply turn the user steers mid-turn keeps every earlier public row visible', async (t) => {
  const { home, ctx } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  // Path A: a delegated child finishes and its `role: 'reply'` result wakes the foreground
  // chat — the turn is PUBLIC end to end (never in exchangeTurns). The user steers mid-turn.
  // Nothing the turn already rendered may be wiped by the mixed-turn boundary logic.
  const pageEvents = [
    { type: 'turn/start', seq: 50, time: 4000, data: { turn: 13 } },
    {
      type: 'user/message', seq: 51, time: 4001,
      data: {
        turn: 13,
        content: [{ type: 'text', text: '[Work #W13 done]\nfinished the migration' }],
        source: { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'worker', exchangeId: 'x13', coordWorkId: 'fg:chief', senderName: 'Worker' },
      },
    },
    { type: 'assistant/message', seq: 52, time: 4002, data: { turn: 13, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '迁移结果核实中…' }] } } },
    { type: 'tool/call', seq: 53, time: 4003, data: { turn: 13, step: 1, name: 'bash', callId: 'call-public', arguments: { command: 'git log' } } },
    { type: 'tool/result', seq: 54, time: 4004, data: { turn: 13, step: 1, message: { toolCallId: 'call-public', content: [{ type: 'text', text: 'log output' }], ok: true } } },
    // The user steers mid-turn — the exact trigger that used to wipe everything above.
    { type: 'user/message', seq: 55, time: 4005, data: { turn: 13, content: [{ type: 'text', text: '顺便看下 CI' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 56, time: 4006, data: { turn: 13, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'CI 也全绿。' }] } } },
    { type: 'turn/end', seq: 57, time: 4007, data: { turn: 13, reason: { kind: 'completed' } } },
  ]
  rt.state.exchangeTurns[dm] = []

  const items = rt.displayItems(dm, pageEvents)
  const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(botTexts, ['迁移结果核实中…', 'CI 也全绿。'],
    'a foreground reply turn is never internal: the pre-steer public reply survives the human steer')

  const stepsItems = await rt.applySteps([], pageEvents, dm, {})
  const stepsRow = stepsItems.find(item => item.kind === 'steps' && item.turn === 13)
  const toolNames = (stepsRow?.tools ?? []).map(tool => tool.name)
  assert.deepEqual(toolNames, ['bash'], 'the pre-steer tool call folds into steps — nothing is wiped')
})

test('#3690 review (Devin #2): a silent note landing mid-turn never wipes the public schedule output before it', async (t) => {
  const { home, ctx } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  // Path B: a `schedule` opens a visible turn, public output renders, a silent `note` relay
  // arrives mid-turn, then the user steers. Silent notices render no user bubble and must
  // NEVER classify the turn internal.
  const pageEvents = [
    { type: 'turn/start', seq: 60, time: 5000, data: { turn: 14 } },
    { type: 'user/message', seq: 61, time: 5001, data: { turn: 14, content: [{ type: 'text', text: '[Scheduled] daily sweep' }], source: { kind: 'schedule' } } },
    { type: 'assistant/message', seq: 62, time: 5002, data: { turn: 14, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '扫描完成，3 项待办。' }] } } },
    { type: 'tool/call', seq: 63, time: 5003, data: { turn: 14, step: 1, name: 'bash', callId: 'call-sched', arguments: { command: 'sweep' } } },
    { type: 'tool/result', seq: 64, time: 5004, data: { turn: 14, step: 1, message: { toolCallId: 'call-sched', content: [{ type: 'text', text: 'done' }], ok: true } } },
    // Silent notice mid-turn — the regression trigger.
    { type: 'user/message', seq: 65, time: 5005, data: { turn: 14, content: [{ type: 'text', text: 'FYI sibling update' }], source: { kind: SOURCE_KIND, role: 'note', silent: true, senderSessionId: 'worker' } } },
    { type: 'user/message', seq: 66, time: 5006, data: { turn: 14, content: [{ type: 'text', text: '第 2 项细说' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 67, time: 5007, data: { turn: 14, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '第 2 项是依赖升级。' }] } } },
    { type: 'turn/end', seq: 68, time: 5008, data: { turn: 14, reason: { kind: 'completed' } } },
  ]
  rt.state.exchangeTurns[dm] = []

  const items = rt.displayItems(dm, pageEvents)
  const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(botTexts, ['扫描完成，3 项待办。', '第 2 项是依赖升级。'],
    'a silent note never marks the turn internal: the pre-note public output survives the human steer')

  const stepsItems = await rt.applySteps([], pageEvents, dm, {})
  const stepsRow = stepsItems.find(item => item.kind === 'steps' && item.turn === 14)
  const toolNames = (stepsRow?.tools ?? []).map(tool => tool.name)
  assert.deepEqual(toolNames, ['bash'], 'the pre-note tool call folds into steps — nothing is wiped')
})

test('#3690 review (Devin #2): an internal-work reply (non-foreground work identity) still classifies the turn hidden before human input', async (t) => {
  const { home, ctx } = mockCtx()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  })
  await rt.load?.()

  const dm = 'dm-chief'
  // Guard against over-correction: a reply/ask_back relay INSIDE an internal work turn
  // (carrying a real non-foreground work identity) must keep the pre-human rows hidden.
  const pageEvents = [
    { type: 'turn/start', seq: 70, time: 6000, data: { turn: 15 } },
    {
      type: 'user/message', seq: 71, time: 6001,
      data: {
        turn: 15,
        content: [{ type: 'text', text: '[Work #W15 done]\ninternal sweep finished' }],
        source: { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'worker', exchangeId: 'x15', coordWorkId: 'w_0150aaaa-real-work-id', senderName: 'Worker' },
      },
    },
    { type: 'assistant/message', seq: 72, time: 6002, data: { turn: 15, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '内部核对结果' }] } } },
    { type: 'user/message', seq: 73, time: 6003, data: { turn: 15, content: [{ type: 'text', text: '怎么样了' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 74, time: 6004, data: { turn: 15, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '核对完了。' }] } } },
    { type: 'turn/end', seq: 75, time: 6005, data: { turn: 15, reason: { kind: 'completed' } } },
  ]
  rt.state.exchangeTurns[dm] = []

  const items = rt.displayItems(dm, pageEvents)
  const botTexts = items.filter(item => item.kind === 'bot').map(item => item.text)
  assert.deepEqual(botTexts, ['核对完了。'],
    'an internal-work reply still hides pre-human rows — only the post-human reply renders')
})
