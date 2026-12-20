import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  TAIL_ORDER,
  defineRequestKinds,
  makeTailContext,
  probeAppAccess,
  probeApproval,
  probeBrowserHandoff,
  probeBtw,
  probeClassicPlan,
  probeClassicQuestion,
  probeComputerHandoff,
  probeConnector,
  probeLearning,
  probeMail,
  probeModelChoiceState,
  probeQuestion,
  probeSecret,
  probeView,
  visibleKinds,
} from '../src/client/request-registry.js'
import { heldCardKey } from '../src/client/sources.js'

test('defineRequestKinds validates schema, rejects duplicate kinds/orders, and sorts ascending', () => {
  assert.throws(() => defineRequestKinds(null), /must be an array/)
  assert.throws(() => defineRequestKinds([null]), /must be an object/)
  assert.throws(() => defineRequestKinds([{ kind: '', order: 1, render: () => null }]), /non-empty string kind/)
  assert.throws(() => defineRequestKinds([
    { kind: 'a', order: 10, render: () => null },
    { kind: 'a', order: 20, render: () => null },
  ]), /duplicate kind "a"/)
  assert.throws(() => defineRequestKinds([
    { kind: 'a', order: 10, render: () => null },
    { kind: 'b', order: 10, render: () => null },
  ]), /duplicate order 10/)
  assert.throws(() => defineRequestKinds([
    { kind: 'a', order: Number.NaN, render: () => null },
  ]), /finite numeric order/)
  assert.throws(() => defineRequestKinds([
    { kind: 'a', order: 10, scope: 'invalid', render: () => null },
  ]), /invalid scope/)
  assert.throws(() => defineRequestKinds([
    { kind: 'a', order: 10 },
  ]), /requires a render function/)
  assert.throws(() => defineRequestKinds([
    { kind: 'a', order: 10, coldProbe: 'nope', render: () => null },
  ]), /coldProbe must be a function/)

  const defined = defineRequestKinds([
    { kind: 'second', order: 20, scope: 'dm', render: () => '2' },
    { kind: 'first', order: 10, scope: 'any', render: () => '1' },
    { kind: 'room-only', order: 15, scope: 'room', render: () => 'r' },
  ])
  assert.ok(Object.isFrozen(defined))
  assert.deepEqual(defined.map(e => e.kind), ['first', 'room-only', 'second'])
})

test('visibleKinds filters strictly by scope without invoking render', () => {
  let renderCalls = 0
  const render = () => { renderCalls += 1; return null }
  const entries = defineRequestKinds([
    { kind: 'any-k', order: 30, scope: 'any', render },
    { kind: 'dm-k', order: 10, scope: 'dm', render },
    { kind: 'room-k', order: 20, scope: 'room', render },
  ])

  assert.deepEqual(visibleKinds(entries, { isRoom: false }).map(e => e.kind), ['dm-k', 'any-k'])
  assert.deepEqual(visibleKinds(entries, { isRoom: true }).map(e => e.kind), ['room-k', 'any-k'])
  assert.equal(renderCalls, 0, 'visibleKinds must be pure and never invoke render')
})

test('makeTailContext supplies stable NOOP fallback hooks and accurate isDrawn / isHeld checks', () => {
  const ctx = makeTailContext({
    sessionId: 's1',
    botId: 'b1',
    isRoom: false,
    isClassic: false,
    readOnly: true,
  })
  assert.equal(ctx.sessionId, 's1')
  assert.equal(ctx.botId, 'b1')
  assert.equal(ctx.readOnly, true)
  assert.deepEqual(ctx.use.roster(v => v), {})
  assert.deepEqual(ctx.use.work(w => w.approvals), [])
  assert.deepEqual(ctx.use.userQuestions(l => l), [])
  assert.equal(ctx.use.connection(c => c.status), 'connected')
  assert.equal(ctx.use.sessionStatus(m => m.size), 0)

  const cardsState = { s1: { 'call-1': 1 } }
  const heldState = { s1: { [heldCardKey('question', 'q1')]: 1 } }
  assert.equal(ctx.isDrawn(cardsState, 'call-1'), true)
  assert.equal(ctx.isDrawn(cardsState, 'call-2'), false)
  assert.equal(ctx.isHeld(heldState, 'question', 'q1'), true)
  assert.equal(ctx.isHeld(heldState, 'question', 'q2'), false)
  assert.equal(TAIL_ORDER.MODEL_CHOICE < TAIL_ORDER.INTERACTION, true)
  assert.equal(TAIL_ORDER.INTERACTION < TAIL_ORDER.ASK_USER, true)
})

test('cold probes match active request state accurately across all request kinds', () => {
  const bot = { id: 'b1', sessionId: 's1', model: 'deepseek/chat' }
  const roster = {
    ready: true,
    byId: { s1: bot },
    roomsById: {},
    models: [{ ref: 'deepseek/chat' }],
    questions: { s1: { id: 'q1' } },
    views: { s1: { id: 'v1' } },
    secretRequests: { b1: [{ id: 'sr1', status: 'pending' }] },
    connectorRequests: { b1: [{ id: 'cr1', status: 'pending' }] },
    mailRequests: { b1: [{ id: 'mr1', status: 'pending' }] },
    learning: { b1: [{ id: 'l1' }] },
    learningSettled: {},
    btwCards: { b1: [{ id: 'btw1', partId: 's1' }] },
  }

  assert.equal(probeModelChoiceState(roster, 's1'), 1)
  assert.equal(probeModelChoiceState({ ...roster, byId: { s1: { ...bot, model: '' } } }, 's1'), 2)
  assert.equal(probeModelChoiceState({ ...roster, byId: { s1: { ...bot, model: 'missing/model' } } }, 's1'), 2)
  assert.equal(probeModelChoiceState({ ...roster, byId: { s1: { ...bot, model: 'local-claude' } } }, 's1'), 1)
  assert.equal(probeModelChoiceState({ ...roster, ready: false }, 's1'), 0)

  assert.equal(probeQuestion(roster, 's1'), true)
  assert.equal(probeQuestion(roster, 's2'), false)
  assert.equal(probeView(roster, 's1'), true)
  assert.equal(probeView(roster, 's2'), false)
  assert.equal(probeSecret(roster, 's1'), true)
  assert.equal(probeSecret({ ...roster, secretRequests: { b1: [{ id: 'sr1', status: 'pending', roomId: 'r1' }] } }, 's1'), false)
  assert.equal(probeConnector(roster, 's1'), true)
  assert.equal(probeMail(roster, 's1'), true)
  assert.equal(probeBrowserHandoff(roster, { b1: { callId: 'c1' } }, 's1'), true)
  assert.equal(probeBrowserHandoff(roster, {}, 's1'), false)
  assert.equal(probeComputerHandoff(roster, { holds: { b1: { callId: 'c2' } } }, 's1'), true)
  assert.equal(probeAppAccess(roster, { asks: { a1: { botId: 'b1' } } }, 's1'), true)
  assert.equal(probeAppAccess(roster, { asks: { a1: { botId: 'b1', roomId: 'r1' } } }, 's1'), false)
  assert.equal(probeApproval({ approvals: [{ id: 'ap1', botId: 'b1', answerable: true }] }, 'b1', 's1'), true)
  assert.equal(probeApproval({ approvals: [{ id: 'ap1', botId: 'b1', taskId: 't1', answerable: true }] }, 'b1', 's1'), false)
  assert.equal(probeClassicPlan([{ sessionId: 's1', kind: 'plan-review' }], 's1'), true)
  assert.equal(probeClassicPlan([{ sessionId: 's1', kind: 'question' }], 's1'), false)
  assert.equal(probeClassicQuestion([{ sessionId: 's1', kind: 'question' }], 's1'), true)
  assert.equal(probeClassicQuestion([{ sessionId: 's1', kind: 'plan-review' }], 's1'), false)
  assert.equal(probeLearning(roster, 's1', true), true)
  assert.equal(probeBtw(roster, 's1'), true)
})
