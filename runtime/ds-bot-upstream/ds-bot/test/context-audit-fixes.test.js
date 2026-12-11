import assert from 'node:assert/strict'
import { test } from 'node:test'
import { format } from 'node:util'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const textMessage = (role, text, extra = {}) => ({ role, content: [{ type: 'text', text }], ...extra })
const user = (text, source = { kind: 'user' }) => textMessage('user', text, { source })
const sleep = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
const assemblerOf = text => ({ finish: { kind: 'stop' }, blocks: () => [{ type: 'text', text }], usage: { outputTokens: 20 } })

function makeHarness({
  local = false,
  messages = [user('work on it')],
  currentTokens = 90_000,
  nodes,
  localContext,
  decision = 'switch',
  compactResult = 'done',
  assemble,
  estimateMessage,
  withEngine = false,
  archiveError,
  archivedIds = new Set(),
} = {}) {
  const warnings = []
  const info = []
  const archives = []
  const releases = []
  const forgottenLocal = []
  const forgottenIndex = []
  const closedLocal = []
  const modelInfoCalls = []
  const scanEvents = []
  const createCalls = []
  const followed = []
  let scans = 0
  let tokenMeasureCalls = 0
  let tokens = currentTokens
  const regionSpans = []

  const meter = {
    measure: () => {
      tokenMeasureCalls += 1
      return { totalTokens: tokens, ...(nodes === undefined ? {} : { nodes }) }
    },
    estimateMessage: estimateMessage ?? ((message) => Math.max(10, Math.ceil(JSON.stringify(message.content ?? '').length / 4))),
  }
  const engine = withEngine ? {
    compactIfNeeded: async () => null,
    compactNow: async () => ({}),
    compactRegion: async (start, end, target, signal) => {
      regionSpans.push([start, end])
      return engine.summarize({ messages: messages.slice(0, Math.max(1, messages.length - 1)), tools: [] }, target, signal)
    },
    summarize: async () => ({ summary: [{ type: 'text', text: 'raw' }] }),
  } : undefined
  const services = { tokenMeter: meter, ...(engine ? { compaction: engine } : {}) }
  const ctx = fakeContext({ services })
  ctx.logger = {
    warn: (...args) => warnings.push(format(...args)),
    info: (...args) => info.push(format(...args)),
  }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = {
    archivedSessionIds: archivedIds,
    archiveSession: async (id, options) => {
      archives.push([id, options])
      if (archiveError !== undefined) throw archiveError
      archivedIds.add(id)
    },
    unarchiveSession: async () => {},
  }
  ctx.llm = {
    resolveModelInfo: async (provider, model) => {
      modelInfoCalls.push(`${provider}/${model}`)
      return { context: { contextWindow: 100_000 }, defaultMaxTokens: 8_000 }
    },
  }

  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: local ? 'local-cli/default' : 'mock/m', segments: [] }
  const header = { config: local ? { provider: 'local-cli', model: 'default' } : { provider: 'mock', model: 'm' }, tools: [] }
  const session = {
    id: 's1', header: { cwd: '/tmp/team' }, seq: 2,
    eventAt: seq => ({ type: seq === 0 ? 'system/message' : 'user/message', seq, data: {} }),
    requestHeader: () => header,
    deriveMessages: () => messages,
    toolHistory: () => [],
    ...(nodes === undefined ? {} : { surface: { nodes: nodes.map(node => node.seq) } }),
  }
  const agent = {
    id: 's1', session, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(10_000)),
    inbox: { nextStep: [], nextTurn: [], prepend: () => {}, remove: () => true },
    followup: message => followed.push(['s1', message]),
    inject: message => followed.push(['s1', message]),
    send: async () => {},
  }
  const fresh = {
    id: 's2', session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [], snapshotEvents: () => [] },
    status: 'idle', whenIdle: async () => {}, runMaintenance: async job => job(AbortSignal.timeout(10_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: message => { fresh.inbox.nextTurn.push(message); followed.push(['s2', message]) },
    inject: message => followed.push(['s2', message]),
    send: async () => {},
  }
  const live = new Map()
  const releaseListeners = []
  const rt = {
    ctx, config: {}, home: '/unused',
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: (...args) => warnings.push(format(...args)),
    async save({ stage, commit } = {}) { const undo = stage?.(); undo?.(); commit?.() },
    async load() {}, readOnly: () => undefined,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1', chatOf: () => bot.sessionId,
    sessionOfRoom: () => undefined, isBotSession: id => id === 's1' || id === 's2',
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-'),
    isLocalAgentRoute: route => typeof route === 'string' && route.startsWith('local-'),
    engineOf: ref => (typeof ref === 'string' && ref.startsWith('local-') ? ref.split('/')[0] : 'model'),
    engineOfBot: subject => rt.engineOf(subject?.model),
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live, liveOf: id => { if (!live.has(id)) live.set(id, {}); return live.get(id) },
    teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* () {
      scans += 1
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: scanEvents[0] ?? 'work on it' }], source: { kind: 'user' } } }
    },
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => { createCalls.push('create'); return 's2' },
    desiredModel: async subject => subject.model, desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    localAgentContext: () => localContext,
    localAgentAsk: async () => JSON.stringify({ action: decision, reason: 'test' }),
    localAgentNote: async () => undefined,
    localAgentCompact: async () => compactResult,
    closeLocalAgentSession: async (id, reason) => { closedLocal.push([id, reason]) },
    forgetLocalAgentSession: id => forgottenLocal.push(id),
    forgetChatIndexSession: id => forgottenIndex.push(id),
    onSessionReleased: listener => { releaseListeners.push(listener); return () => {} },
    releaseSession: (id, info) => { releases.push([id, info]); for (const fn of releaseListeners) fn(id, info) },
    assembleLlm: assemble,
  }
  installParts(rt)
  for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })

  const idle = async () => {
    for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
    await sleep(60)
  }
  const preStep = (step, extra = {}) => {
    const listener = ctx.listeners.get('agent/pre-step').at(-1)
    return listener({ agent, step, messages: [], signal: AbortSignal.timeout(5_000), ...extra }, async () => ({ kind: 'enter', messages: [] }))
  }
  return {
    ctx, rt, bot, agent, fresh, engine, warnings, info, archives, releases, forgottenLocal, forgottenIndex, closedLocal,
    modelInfoCalls, createCalls, followed, idle, preStep,
    scans: () => scans, tokenMeasureCalls: () => tokenMeasureCalls, regionSpans,
    setTokens: next => { tokens = next }, setScanEvents: lines => { scanEvents.splice(0, scanEvents.length, ...lines) },
  }
}

test('hard-line retry is independent of partBase and hard cooldown is not sticky below hard', async () => {
  const handoff = user('old handoff', { kind: 'user', handoff: true })
  const h = makeHarness({ messages: [handoff], currentTokens: 95_000 })
  h.rt.contextRuntime.setPartBase('s1', 94_000)

  await h.idle()
  const roomWarnings = () => h.info.filter(line => line.includes('cannot make room by switching')).length
  assert.equal(roomWarnings(), 1, 'tokens >= hard must act even when partBase is already above hard')
  assert.equal(h.rt.contextRuntime.partBaseOf('s1'), 94_000, 'hard no-room backoff must not poison partBase')

  await h.idle()
  assert.equal(roomWarnings(), 1, 'the hard cooldown throttles an immediate repeated idle check')

  h.setTokens(50_000)
  await h.idle()
  h.setTokens(95_000)
  h.rt.contextRuntime.setPartBase('s1', 94_000)
  await h.idle()
  assert.equal(roomWarnings(), 2, 'dropping below hard clears the hard-only backoff')
})

test('mid-turn hard backoff suppresses repeated same-turn room scans but a new turn retries', async () => {
  const handoff = user('old handoff', { kind: 'user', handoff: true })
  const h = makeHarness({ messages: [handoff], currentTokens: 95_000 })
  h.rt.liveOf('s1').turn = 7

  await h.preStep(2)
  const afterFirst = h.scans()
  assert.ok(afterFirst > 0, 'first hard pre-step evaluates whether switching can make room')
  await h.preStep(3)
  assert.equal(h.scans(), afterFirst, 'same-turn tool steps do not repeatedly burn the handoff/room scan')

  await h.preStep(1)
  assert.ok(h.scans() > afterFirst, 'a new turn clears the mid-turn hard backoff')
})

test('unsupported local compaction at hard falls through to the idle part switch', async () => {
  const h = makeHarness({
    local: true,
    localContext: { used: 95_000, size: 100_000, compactions: 0 },
    compactResult: 'unsupported',
    decision: 'compact',
  })
  await h.idle()
  assert.equal(h.bot.sessionId, 's2', 'unsupported CLI compaction at hard must not stop the switch fallback')
})

test('writeCheckpoint prices the compacted prefix from route token nodes', async () => {
  const system = textMessage('system', 'system')
  const first = user('first')
  const second = textMessage('assistant', 'answer')
  const all = [system, first, second]
  const longSummary = `SUMMARY_KEEP_${'x'.repeat(900)}`
  const h = makeHarness({
    messages: all,
    nodes: [{ seq: 0, tokens: 100 }, { seq: 1, tokens: 1_000 }, { seq: 2, tokens: 1_000 }],
    withEngine: true,
    assemble: async () => assemblerOf(longSummary),
    estimateMessage: message => (message.role === 'system' ? 10 : 20),
  })
  const result = await h.engine.summarize({ messages: all, tools: [] }, h.agent, AbortSignal.timeout(5_000))
  const text = result.summary[0].text
  assert.match(text, /SUMMARY_KEEP_x{20}/, 'route-priced prefix room must keep the full summary instead of shrinking it to the fallback budget')
})

test('summaryThrough retries provider prefix-shape 400 without raw tool blocks or tool schemas', async () => {
  const toolish = {
    role: 'assistant',
    content: [{ type: 'text', text: 'before' }, { type: 'tool-call', id: 't1', name: 'read_file', arguments: '{}' }],
  }
  const all = [user('inspect'), toolish]
  const calls = []
  const h = makeHarness({
    messages: all,
    withEngine: true,
    assemble: async options => {
      calls.push(options)
      if (calls.length === 1) throw Object.assign(new Error('bad replay shape'), { code: 'INVALID_REQUEST', status: 400 })
      return assemblerOf('shape retry summary')
    },
  })
  const result = await h.engine.summarize({ messages: all, tools: [{ name: 'read_file' }] }, h.agent, AbortSignal.timeout(5_000))
  assert.equal(result.rawOutput[0].text.includes('shape retry summary'), true)
  assert.equal(calls.length, 2, 'prefix-shape failure must retry once without tools')
  assert.equal(calls[1].tools, undefined)
  assert.equal(calls[1].toolHistory, undefined)
  assert.equal(JSON.stringify(calls[1].messages).includes('"tool-call"'), false)
})

test('content moderation is never treated as context overflow even past hard', async () => {
  const h = makeHarness({ currentTokens: 95_000 })
  const listener = h.ctx.listeners.get('agent/request-error').at(-1)
  const failure = { code: 'INVALID_REQUEST', status: 400, message: '400 content policy violation by upstream filter' }
  const result = await listener({ agent: h.agent, failure, signal: AbortSignal.timeout(5_000) }, async () => 'next-result')
  assert.equal(result, 'next-result')
  assert.deepEqual(h.createCalls, [], 'a content-audit refusal must not start an overflow part switch')
})

test('agent pre-step resolves context lines from payload modelSelection', async () => {
  const h = makeHarness({ currentTokens: 10_000 })
  await h.preStep(1, { modelSelection: { provider: 'selected', model: 'small' } })
  assert.ok(h.modelInfoCalls.includes('selected/small'), 'pre-step must price pressure lines for the model the step is about to use')
})

test('deferred pruning receives the pre-step abort signal', async () => {
  let pruneCalls = 0
  const pruner = { pruneSession: () => { pruneCalls += 1; return { pruned: [{}], charsRemoved: 100 } } }
  const h = makeHarness({ currentTokens: 50_000 })
  const originalGet = h.ctx.get
  h.ctx.get = name => (name === 'toolResultPruner' ? pruner : originalGet(name))
  h.rt.contextRuntime.setDeferredPrune('s1', true)
  const listener = h.ctx.listeners.get('agent/pre-step').at(-1)
  const aborted = AbortSignal.abort()
  await listener({ agent: h.agent, step: 1, messages: [], signal: aborted }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(pruneCalls, 0, 'an aborted pre-step signal must reach deferred pruning before it mutates the log')
})

test('idle unload preserves durable context state while permanent release forgets it', async () => {
  const h = makeHarness()
  h.rt.contextRuntime.setPartBase('s1', 12_345)
  h.rt.contextRuntime.setDeferredPrune('s1', true)
  // releaseSession in this harness synchronously invokes listeners captured by installParts.
  h.rt.releaseSession('s1', { reason: 'idle-unload' })
  assert.deepEqual(h.closedLocal, [['s1', 'session unloaded']])
  assert.deepEqual(h.forgottenLocal, [])
  assert.deepEqual(h.forgottenIndex, [])
  assert.equal(h.rt.contextRuntime.partBaseOf('s1'), 12_345)
  assert.equal(h.rt.contextRuntime.deferredPruneOf('s1'), true)

  h.rt.releaseSession('s1', { reason: 'part-switched' })
  assert.equal(h.rt.contextRuntime.partBaseOf('s1'), undefined)
  assert.equal(h.rt.contextRuntime.deferredPruneOf('s1'), false)
  assert.deepEqual(h.forgottenLocal, ['s1'])
})

test('already-archived old parts still finish release; other archive failures keep switch state', async () => {
  const archived = new Set(['s1'])
  const h = makeHarness({ archivedIds: archived, archiveError: new Error('already archived') })
  h.bot.segments.push({ sessionId: 's0', endedAt: 1 })
  // Drive a cutoff switch; archiveSession reports already-archived and release must still happen.
  h.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  h.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await h.idle()
  await sleep(250)
  assert.deepEqual(h.releases.map(([id]) => id), ['s1'])

  const failure = makeHarness({ archiveError: new Error('archive backend down') })
  failure.bot.sessionId = 's2'
  failure.bot.segments.push({ sessionId: 's1', endedAt: 1 })
  failure.rt.state.switching.s1 = { botId: 'b1' }
  failure.rt.chatOwners.set('s2', 'b1')
  await failure.rt.heldBack()
  assert.notEqual(failure.rt.state.switching.s1, undefined, 'handOnHeld must keep state.switching when archive fails before finishMove')
})

test('a failed cutoff switch falls through to the ordinary context check', async () => {
  const handoff = user('old handoff', { kind: 'user', handoff: true })
  const h = makeHarness({ messages: [handoff], currentTokens: 95_000 })
  h.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  h.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await h.idle()
  assert.ok(h.scans() >= 2, 'when the cutoff switch cannot make room, checkContext must continue instead of returning')
})

test('retained in-turn compaction stays compacting without becoming a model-switch range', async () => {
  const all = [textMessage('system', 'system'), user('first'), textMessage('assistant', 'answer'), user('latest')]
  const purposes = []
  const h = makeHarness({
    messages: all,
    currentTokens: 95_000,
    nodes: [{ seq: 0, tokens: 100 }, { seq: 1, tokens: 30_000 }, { seq: 2, tokens: 30_000 }, { seq: 3, tokens: 30_000 }],
    withEngine: true,
    assemble: async options => {
      purposes.push(options.purpose)
      if (options.purpose === 'compaction') assert.equal(h.rt.isCompactingPart('s1'), true)
      return assemblerOf(options.purpose === 'steward' ? JSON.stringify({ action: 'compact', reason: 'busy' }) : 'retained range summary')
    },
  })
  h.rt.liveOf('s1').turn = 3
  await h.preStep(2)
  assert.equal(h.regionSpans.length, 1, 'hard mid-turn pressure must use the retained compactRegion span')
  assert.ok(purposes.includes('compaction'))
  assert.equal(h.rt.isCompactingPart('s1'), false, 'compacting visibility is transient and clears after compaction')
})

test('same-part recovery archives a journaled orphan fresh part exactly once', async () => {
  const h = makeHarness()
  h.rt.state.switching.s1 = { botId: 'b1', freshId: 'orphan' }
  await h.rt.heldBack()
  assert.deepEqual(h.archives.map(([id]) => id), ['orphan'])
  assert.equal(h.rt.state.switching.s1, undefined)
})

test('WorkspaceUnknownSessionError and throwing archivedSessionIds are treated as terminal without infinite retry', async () => {
  const unknownErr = Object.assign(new Error("cannot archive session 's1': live sessions and session persistence hold no such session"), {
    name: 'WorkspaceUnknownSessionError',
  })
  const h = makeHarness({ archiveError: unknownErr })
  Object.defineProperty(h.ctx.workspaceRegistry, 'archivedSessionIds', {
    get() { throw new Error('workspace registry state not initialized') },
  })
  h.bot.sessionId = 's2'
  h.bot.segments.push({ sessionId: 's1', endedAt: 1 })
  h.rt.state.switching.s1 = { botId: 'b1' }
  h.rt.chatOwners.set('s2', 'b1')
  await h.rt.heldBack()
  assert.equal(h.rt.state.switching.s1, undefined, 'WorkspaceUnknownSessionError must clear state.switching instead of retrying forever')
  assert.deepEqual(h.releases.map(([id]) => id), ['s1'])

  // Same-part orphan missing session must also clear state.switching and never re-wake on retries.
  const same = makeHarness({ archiveError: unknownErr })
  same.rt.state.switching.s1 = { botId: 'b1', freshId: 'missing-orphan' }
  await same.rt.heldBack()
  assert.equal(same.rt.state.switching.s1, undefined)
})

test('non-crash failure after createSession archives the orphan freshId or retains journal for retry', async () => {
  // 1. desiredModel fails right after createSession journals freshId; archive succeeds -> orphan archived & state.switching cleared.
  const ok = makeHarness({ currentTokens: 95_000 })
  ok.rt.desiredModel = async () => { throw new Error('route lookup failed after createSession') }
  ok.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  ok.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await ok.idle()
  await sleep(150)
  assert.equal(ok.bot.sessionId, 's1', 'failed moveOn must keep current part on s1')
  assert.ok(ok.createCalls.length >= 1, 'createSession ran before desiredModel failed')
  assert.ok(ok.archives.some(([id]) => id === 's2'), 'non-crash rollback must archive the orphan freshId')
  assert.equal(ok.rt.state.switching.s1, undefined)

  // 2. If archiving the orphan also fails transiently, rollback must retain state.switching with freshId for retry.
  const retained = makeHarness({ currentTokens: 95_000, archiveError: new Error('transient archive error') })
  retained.rt.desiredModel = async () => { throw new Error('route lookup failed after createSession') }
  retained.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  retained.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await retained.idle()
  await sleep(150)
  assert.equal(retained.bot.sessionId, 's1')
  assert.equal(retained.rt.state.switching.s1?.freshId, 's2', 'failed orphan archive must preserve freshId in state.switching for heldBack retry')
})

test('post-commit route refresh or save failure never runs unmoved rollback and lets heldBack finish handoff and archive', async () => {
  // 1. desiredModel succeeds before commit, then fails on post-commit freshRoute refresh:
  //    move stays committed, handoff still delivers, old part still archives.
  const refreshFail = makeHarness({ currentTokens: 95_000 })
  let desiredCalls = 0
  refreshFail.rt.desiredModel = async (subject) => {
    desiredCalls += 1
    if (desiredCalls === 2) throw new Error('post-commit route refresh failed')
    return subject.model
  }
  refreshFail.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  refreshFail.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await refreshFail.idle()
  await sleep(150)
  assert.equal(refreshFail.bot.sessionId, 's2', 'post-commit route refresh failure must keep the committed part')
  assert.ok(refreshFail.followed.some(([id]) => id === 's2'), 'handoff must still deliver after a post-commit route refresh error')
  assert.ok(refreshFail.archives.some(([id]) => id === 's1'), 'old part must still archive')
  assert.equal(refreshFail.rt.state.switching.s1, undefined)

  // 2. A transactional non-foreground save that fails after stage() must undo the in-memory
  //    pointer flip, retire the orphaned fresh part, and never leave a brain-split behind.
  const saveFail = makeHarness({ currentTokens: 95_000 })
  let saveCalls = 0
  const baseSave = saveFail.rt.save
  saveFail.rt.save = async (opts) => {
    saveCalls += 1
    // Call 1: runSwitch switching mark; Call 2: freshId WAL; Call 3: pointer flip save.
    if (saveCalls === 3) {
      const undo = opts.stage?.()
      undo?.()
      throw new Error('transient disk save error on pointer flip')
    }
    return baseSave(opts)
  }
  saveFail.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  saveFail.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await saveFail.idle()
  await sleep(150)
  assert.equal(saveFail.bot.sessionId, 's1', 'failed durable commit must roll the in-memory pointer back to the old part')
  assert.equal(saveFail.bot.segments.length, 0, 'failed durable commit must not keep the old part in the segment history')
  assert.ok(saveFail.archives.some(([id]) => id === 's2'), 'rolled-back fresh part must be archived as an orphan')
  assert.ok(!saveFail.archives.some(([id]) => id === 's1'), 'old part must stay live after rollback')
  assert.equal(saveFail.rt.state.switching.s1, undefined, 'successful orphan cleanup must clear the switch journal')

  // 3. A failure after commit (here fresh-part capability setup) keeps handoffPending;
  //    heldBack() finishes delivery and retires the old part once the transient failure clears.
  const postCommit = makeHarness({ currentTokens: 95_000 })
  postCommit.rt.ensureCapabilities = async (id) => {
    if (id === 's2') throw new Error('transient post-commit capability failure')
  }
  postCommit.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  postCommit.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await postCommit.idle()
  await sleep(150)
  assert.equal(postCommit.bot.sessionId, 's2', 'post-commit failure must keep the committed part')
  assert.equal(postCommit.rt.state.switching.s1?.handoffPending, true, 'post-commit failure must preserve handoffPending')
  assert.ok(!postCommit.archives.some(([id]) => id === 's1'), 'old part must not archive before the pending handoff finishes')

  postCommit.rt.ensureCapabilities = async () => {}
  await postCommit.rt.heldBack()
  assert.ok(postCommit.followed.some(([id]) => id === 's2'), 'heldBack must deliver the pending handoff')
  assert.ok(postCommit.archives.some(([id]) => id === 's1'), 'heldBack must archive the old part')
  assert.equal(postCommit.rt.state.switching.s1, undefined)
})

test('lightweight save mocks ignoring stage and commit still complete non-foreground moves', async () => {
  const h = makeHarness({ currentTokens: 95_000 })
  h.rt.save = async () => {}
  h.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  h.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await h.idle()
  await sleep(150)
  assert.equal(h.bot.sessionId, 's2', 'mocks that ignore transaction callbacks must still receive the post-save commit fallback')
  assert.ok(h.followed.some(([id]) => id === 's2'), 'handoff delivery must continue after the fallback commit')
})

test('transactional moveOn snapshots pending cards, live task promotion, and refuses stale commit after concurrent deletion', async () => {
  // 1. Pending questions/views move inside stage() (persisted with pointer) and roll back cleanly on save failure.
  const cards = makeHarness({ currentTokens: 95_000 })
  cards.rt.state.questions.s1 = { q1: { id: 'q1' } }
  let stagedQuestionsOnS2 = false
  let cardSaves = 0
  const baseCardSave = cards.rt.save
  cards.rt.save = async (opts) => {
    cardSaves += 1
    if (cardSaves === 3) {
      const undo = opts.stage?.()
      stagedQuestionsOnS2 = cards.rt.state.questions.s2?.q1?.id === 'q1' && cards.rt.state.questions.s1 === undefined
      undo?.()
      throw new Error('save failed during pending card migration')
    }
    return baseCardSave(opts)
  }
  cards.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  cards.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await cards.idle()
  await sleep(150)
  assert.equal(stagedQuestionsOnS2, true, 'movePendingCards must happen inside stage() so pending cards persist atomically with pointer flip')
  assert.equal(cards.rt.state.questions.s1?.q1?.id, 'q1', 'failed save must roll pending cards back to old part')
  assert.equal(cards.rt.state.questions.s2, undefined)

  // 2. If the bot is removed between stage() rollback and commit(), commit() must refuse stale resurrection and archive freshId.
  const stale = makeHarness({ currentTokens: 95_000 })
  let staleSaves = 0
  const baseStaleSave = stale.rt.save
  stale.rt.save = async (opts) => {
    staleSaves += 1
    if (staleSaves === 3) {
      const undo = opts.stage?.()
      undo?.()
      delete stale.rt.state.bots.b1
      opts.commit?.()
      return
    }
    return baseStaleSave(opts)
  }
  stale.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  stale.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await stale.idle()
  await sleep(150)
  assert.equal(stale.rt.state.bots.b1, undefined, 'commit must not resurrect a removed Bot')
  assert.ok(stale.archives.some(([id]) => id === 's2'), 'stale fresh part must be archived instead of orphaned')
})

test('transactional moveOn preserves segment notes and freshId whenever staged disk state is not overwritten', async () => {
  // 1. Stale commit where overwrite save SUCCEEDS: overwrite save must run BEFORE archiving freshId and deleting note.
  const order = []
  const ok = makeHarness({ currentTokens: 95_000 })
  ok.bot.segments = [{ sessionId: 's0', endedAt: 1, note: 'Prior handoff note' }]
  ok.rt.writeSegmentNote = async () => true
  ok.rt.deleteSegmentNotes = async (ids) => { order.push(['delete-note', ...ids]) }
  const origArchiveOk = ok.ctx.workspaceRegistry.archiveSession
  ok.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    order.push(['archive', id])
    return origArchiveOk(id, opts)
  }
  let okSaves = 0
  const baseOkSave = ok.rt.save
  ok.rt.save = async (opts) => {
    okSaves += 1
    if (okSaves === 3) {
      const undo = opts.stage?.()
      undo?.()
      delete ok.rt.state.bots.b1
      opts.commit?.()
      return
    }
    if (okSaves === 4) order.push(['overwrite-save', opts?.required === true])
    return baseOkSave(opts)
  }
  ok.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  ok.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await ok.idle()
  await sleep(150)
  assert.deepEqual(order.slice(0, 3), [
    ['overwrite-save', true],
    ['archive', 's2'],
    ['delete-note', 's1'],
  ], 'stale commit must durably overwrite disk before archiving freshId or deleting segment note')

  // 2. Stale commit where overwrite save FAILS: keep both freshId and segment note intact and retain state.switching.
  const failOrder = []
  const failed = makeHarness({ currentTokens: 95_000 })
  failed.bot.segments = [{ sessionId: 's0', endedAt: 1, note: 'Prior handoff note' }]
  failed.rt.writeSegmentNote = async () => true
  failed.rt.deleteSegmentNotes = async (ids) => { failOrder.push(['delete-note', ...ids]) }
  let failSaves = 0
  const baseFailSave = failed.rt.save
  failed.rt.save = async (opts) => {
    failSaves += 1
    if (failSaves === 3) {
      const undo = opts.stage?.()
      undo?.()
      delete failed.rt.state.bots.b1
      opts.commit?.()
      return
    }
    if (failSaves === 4) throw new Error('disk full on stale overwrite')
    return baseFailSave(opts)
  }
  failed.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  failed.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await failed.idle()
  await sleep(150)
  assert.equal(failOrder.length, 0, 'failed stale overwrite must NOT delete the segment note referenced on disk')
  assert.equal(failed.archives.some(([id]) => id === 's2'), false, 'failed stale overwrite must NOT archive freshId referenced on disk')
  assert.ok(failed.rt.state.switching.s1 !== undefined, 'failed stale overwrite must retain state.switching for recovery')

  // 3. Save throws AFTER commit() already executed (e.g. post-rename stampAsync failure): must NOT delete the segment note.
  const postCommitNotes = []
  const postThrow = makeHarness({ currentTokens: 95_000 })
  postThrow.bot.segments = [{ sessionId: 's0', endedAt: 1, note: 'Prior handoff note' }]
  postThrow.rt.writeSegmentNote = async () => true
  postThrow.rt.deleteSegmentNotes = async (ids) => { postCommitNotes.push(...ids) }
  let postSaves = 0
  const basePostSave = postThrow.rt.save
  postThrow.rt.save = async (opts) => {
    postSaves += 1
    if (postSaves === 3) {
      const undo = opts.stage?.()
      undo?.()
      opts.commit?.()
      throw new Error('stampAsync failed after rename and commit')
    }
    return basePostSave(opts)
  }
  postThrow.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  postThrow.rt.noteCutOffTurn('s1', { withoutText: true, premature: false })
  await postThrow.idle()
  await sleep(150)
  assert.deepEqual(postCommitNotes, [], 'rejection after commit() must NEVER delete the persisted segment note')
  assert.equal(postThrow.bot.sessionId, 's2', 'commit() already moved the Bot pointer')
  assert.ok(postThrow.rt.state.switching.s1 !== undefined, 'post-commit throw must retain state.switching for heldBack() recovery')
})
