import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { install as partsInstall } from '../src/host/parts.js'
import { install as installChatGPT } from '../src/host/chatgpt.js'
import { install as installImages } from '../src/host/images.js'
import { install as installUsage } from '../src/host/usage.js'
import { stableCacheKey } from '../src/host/cache-key.js'
import { isPrefixReusableCompaction, markPrefixReusableCompaction } from '../src/host/cache-prefix.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { fakeContext } from './fake-ctx.js'

// #2884: a part-switch handoff note is no compaction checkpoint, and neither is the
// steward's decision. Third-party gateways that reserve `purpose: 'compaction'` for
// the checkpoints they replace (billion-context answers those with a terminal
// 422 dsh_compaction_refused) must never see the note or the steward under that
// purpose, while the real checkpoint keeps it.

const MESSAGES = [
  { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Finish the migration' }], source: { kind: 'user' } },
  { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'The schema is done; the data copy is next.' }] },
]

const NOTE_SECTIONS = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
const note = marker => NOTE_SECTIONS.map(name => `## ${name}\n- ${marker}`).join('\n\n')

// The terminal 422 billion-context answers any `x-bili-plugin-purpose: compaction`
// request with, verbatim in shape: a deterministic refusal no rewrite of the input
// could ever change.
const REFUSAL = { code: 'dsh_compaction_refused', status: 422, message: 'compaction refused by billion-context (bili_final: true)' }

function* chunksOf(reply) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  if (reply.text !== '') yield { type: 'text-delta', index: 0, text: reply.text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.text } }
  if (reply.usage !== undefined) yield { type: 'usage', usage: reply.usage }
  yield { type: 'finish', reason: { kind: reply.kind ?? 'stop', ...(reply.failure === undefined ? {} : { failure: reply.failure }) } }
}

// A Bot's own chat part switching to a fresh one, with the real cache-affinity and
// usage listeners wired into a stream chain. The wire refuses every request whose
// purpose is 'compaction' the way billion-context does, so the switch only succeeds
// when the steward and the handoff note arrive under their own purposes.
// `tokens` below lines.hard makes the switch idle-driven; `decision` is the steward's
// answer; `noteReplies` are answered in order on purpose 'handoff'.
async function switchPart(t, { decision = 'switch', noteReplies = [], tokens = 1_000_000, refuseHandoff = false }) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-handoff-purpose-'))
  const requests = []
  const wirePurposes = []
  const warnings = []
  const infos = []
  const say = (template, ...args) => format(template, ...args)
  const followed = []
  const queue = [...noteReplies]
  const ctx = fakeContext({ services: { tokenMeter: { measure: () => ({ totalTokens: tokens }) } } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  ctx.logger = {
    warn: (template, ...args) => warnings.push(say(template, ...args)),
    info: (template, ...args) => infos.push(say(template, ...args)),
  }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  // A compaction engine whose summarize hook is exactly what DS Bot's adoption wraps:
  // its compactNow runs the checkpoint summary the way compaction-basic would.
  const engine = {
    summarize() {},
    async compactIfNeeded() { return null },
    async compactNow(target, signal) {
      await this.summarize({ messages: [...MESSAGES], tools: undefined }, target, signal)
      return null
    },
    async compactRegion() { return null },
  }
  const route = async function* (options) {
    requests.push({
      purpose: options.purpose,
      sessionId: options.sessionId,
      maxTokens: options.maxTokens,
      reasoningEffort: options.reasoningEffort,
      prompt: options.messages.at(-1).content.map(block => block.text).join(''),
    })
    wirePurposes.push(options.purpose)
    if (options.purpose === 'compaction' || (refuseHandoff && options.purpose === 'handoff')) {
      yield { type: 'finish', reason: { kind: 'error', failure: { ...REFUSAL } } }
      return
    }
    if (options.purpose === 'steward') {
      yield* chunksOf({ text: JSON.stringify({ action: decision, reason: 'test' }), usage: { inputTokens: 120, outputTokens: 8 } })
      return
    }
    if (options.purpose === 'handoff') {
      const reply = queue.shift()
      if (reply === undefined) throw new Error('no reply left for the note')
      yield* chunksOf(reply)
      return
    }
    throw new Error(`unexpected request: purpose ${String(options.purpose)}`)
  }
  ctx.llm = {
    resolveModelInfo: async () => ({
      inputModalities: ['text'],
      context: { contextWindow: 128_000 },
      defaultMaxTokens: 16_384,
      reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] },
    }),
    stream(options) {
      const chain = ctx.listeners.get('llm/stream') ?? []
      const run = index => (index < chain.length ? chain[index](options, () => run(index + 1)) : route(options))
      return run(0)
    },
  }
  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'deepseek/v4', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' }, tools: [{ name: 'message_bot' }] }),
    deriveMessages: () => MESSAGES,
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', session, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(10_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: message => followed.push(message),
    send: async () => {},
  }
  const fresh = {
    id: 's2',
    session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [] },
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(10_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: message => followed.push(message),
    send: async () => {},
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: (template, ...args) => warnings.push(say(template, ...args)),
    async save() {},
    async load() {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    isMain: () => false,
    chatOf: () => 's1',
    sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id),
    isLocalAgentRef: () => false,
    isLocalAgentRoute: () => false,
    cacheAffinityOf: () => 'affinity-root',
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    teamTools: [],
    live: new Map(),
    groupSessionsOf: () => [],
    unreadOf: () => [],
    clock: () => 'now',
    partsOf: () => (bot.segments ?? []).map(segment => segment.sessionId),
    eventsBackwards: async function* () {
      for (const message of [...MESSAGES].reverse()) {
        yield message.role === 'user'
          ? { type: 'user/message', time: 1, seq: 1, data: { content: message.content, source: { kind: 'user' } } }
          : { type: 'assistant/message', time: 1, seq: 2, data: { message: { content: message.content } } }
      }
    },
    historyEntry: () => undefined,
    displayItems: async () => [],
    earlierPage: async () => ({}),
    chatPage: async () => ({}),
    followFolder: async () => {},
    heldBack: () => [],
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => 's2',
    desiredModel: async subject => subject.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {},
    applyModel: async () => {},
    applyPermission: async () => {},
    ensureCapabilities: async () => {},
    renewMemory: () => {},
    moveSchedules: async () => {},
    sessionTitle: { rename: async () => {} },
    deliver: async () => {},
    teamFolder: () => '/tmp/team',
    workDirOf: () => '/tmp/team',
    isFolder: async () => true,
    uiLanguage: () => 'en',
    roomProgress: new Map(),
  }
  // The compaction service is in place before the agent is created, the same order
  // the real host installs them, so the steward may decide to compact in place.
  const services = { compaction: engine, tokenMeter: { measure: () => ({ totalTokens: tokens }) } }
  const baseGet = ctx.get
  ctx.get = name => (name in services ? services[name] : baseGet(name))
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  partsInstall(rt)
  installUsage(rt)
  ctx.emit('agent/created', { agent })
  ctx.emit('agent/status', { agent, status: 'idle' })
  const deadline = Date.now() + 10_000
  while (bot.sessionId !== 's2' && !warnings.some(line => /did not move on|goes on, next try/.test(line)) && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 15))
  }
  // The switch itself resolves asynchronously after the fresh part is picked.
  for (let at = 0; at < 100 && bot.sessionId !== 's2' && !warnings.some(line => /did not move on|goes on, next try/.test(line)); at += 1) {
    await new Promise(done => setTimeout(done, 15))
  }
  const packageText = followed.map(message => message?.content?.map?.(block => block.text).join('') ?? '').join('\n')
  const usageRows = async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const rows = []
    const until = Date.now() + 2_000
    while (Date.now() < until) {
      try {
        const db = new DatabaseSync(join(home, 'usage.sqlite'))
        try {
          rows.splice(0, rows.length, ...db.prepare('SELECT session, kind, input, output FROM calls').all())
        } finally { db.close() }
        if (rows.length > 0) break
      } catch { /* ledger is still opening */ }
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    return rows
  }
  return { bot, requests, wirePurposes, warnings, infos, packageText, usageRows, ctx, rt, agent }
}

test('a steward compaction decision refused like billion-context still lets the handoff note through under its own purpose', async (t) => {
  const run = await switchPart(t, {
    decision: 'compact',
    noteReplies: [
      { text: '## Goals\n- cut off here', kind: 'max-tokens', usage: { inputTokens: 900, outputTokens: 16_384 } },
      { text: note('handoff-survives'), usage: { inputTokens: 800, outputTokens: 400 } },
    ],
  })
  assert.equal(run.bot.sessionId, 's2', run.warnings.join(' | '))

  // The wire saw exactly: the steward's decision, the real checkpoint summary (which
  // keeps purpose 'compaction' and is refused by the gateway), then both note attempts.
  assert.deepEqual(run.wirePurposes, ['steward', 'compaction', 'handoff', 'handoff'], 'handoff note and steward never ride purpose compaction; the real checkpoint keeps it')
  assert.ok(run.warnings.some(line => /condensing s1 failed/.test(line)), 'the refused checkpoint stays a failure rather than being silently accepted: ' + run.warnings.join(' | '))
  assert.match(run.packageText, /handoff-survives/, 'the fresh part opens with the model-written note, not the model-free template')
  assert.doesNotMatch(run.packageText, /put this note together without the model/)

  // Attempt 1 is written on the conversation's exact prefix and shares the live
  // session cache key; the compacted retry and the steward stay in the isolated
  // compact namespace, and nothing leaks a raw session id.
  const sessionKey = stableCacheKey('session', 'affinity-root')
  const compactKey = stableCacheKey('compact', 's1')
  assert.equal(run.requests[0].purpose, 'steward')
  assert.equal(run.requests[0].sessionId, compactKey)
  assert.equal(run.requests[1].purpose, 'compaction')
  assert.equal(run.requests[1].sessionId, sessionKey, 'the checkpoint summary is written on the conversation prefix and shares the session cache key')
  assert.equal(run.requests[2].sessionId, sessionKey, 'full-prefix handoff attempt 1 shares the session cache key')
  assert.equal(run.requests[3].sessionId, compactKey, 'the compacted retry is isolated in the compact namespace')
  assert.match(run.requests[3].prompt, /shorter/, 'the max-tokens retry is asked again shorter')
  for (const request of run.requests) assert.ok(!String(request.sessionId).includes('s1') || request.sessionId === 's1', 'cache keys stay one-way digests')

  // Handoff note and steward usage lands in the "Compaction and handoff" bucket of
  // the ledger even though their purpose is no longer 'compaction'.
  const rows = await run.usageRows()
  const bucketed = rows.filter(row => row.kind === 'compaction')
  assert.ok(bucketed.length >= 3, `steward and both note attempts are metered under kind compaction: ${JSON.stringify(rows)}`)
  assert.ok(bucketed.every(row => row.session === 's1'), 'usage stays attributed to the real session')
})

test('a steward switch decision never sends any purpose compaction request to the wire', async (t) => {
  const run = await switchPart(t, {
    decision: 'switch',
    noteReplies: [{ text: note('clean-switch'), usage: { inputTokens: 700, outputTokens: 300 } }],
  })
  assert.equal(run.bot.sessionId, 's2', run.warnings.join(' | '))
  assert.deepEqual(run.wirePurposes, ['steward', 'handoff'])
  assert.equal(run.wirePurposes.includes('compaction'), false, 'nothing is ever refused by the gateway')
  assert.match(run.packageText, /clean-switch/)
  assert.doesNotMatch(run.packageText, /put this note together without the model/)

  const rows = await run.usageRows()
  assert.ok(rows.filter(row => row.kind === 'compaction').length >= 2, 'steward and note are metered under kind compaction')
})

test('a terminal 422 refusal of the handoff note itself is not retried as a shape failure and the part stays below its hard line', async (t) => {
  const run = await switchPart(t, {
    decision: 'switch',
    refuseHandoff: true,
    // Past the check line (~89k of the 128k window) but below the hard line (~106k),
    // so the steward is consulted while a failed note keeps the part as it is.
    tokens: 95_000,
    noteReplies: [{ text: note('never-written') }],
  })
  const deadline = Date.now() + 5_000
  while (!run.warnings.some(line => /handoff note for Kai failed/.test(line)) && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 15))
  }
  assert.equal(run.bot.sessionId, 's1', 'below the hard line the part stays as it is instead of degrading to the template')
  const notes = run.requests.filter(request => request.purpose === 'handoff')
  assert.equal(notes.length, 1, 'a deterministic terminal refusal is not retried with a rewritten input')
  assert.ok(run.warnings.some(line => /handoff note for Kai failed \(1 in a row\)/.test(line)), run.warnings.join(' | '))
})

test('cache affinity maps prefix-reusable handoff onto the session key and steward into the compact namespace, own tags included', () => {
  const listeners = []
  const rewritten = []
  const ctx = {
    on(name, listener) { if (name === 'llm/stream') listeners.push(listener) },
    llm: {},
  }
  const rt = {
    ctx,
    cacheAffinityOf: id => ({ 'child': 'parent', 'compact': 'parent', 'handoff-s': 'parent', 'steward-s': 'parent' })[id],
    ownRequest: options => options?.messages?.[0]?.source?.kind === 'memory-own',
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  const listener = listeners.find(fn => fn.name === 'cacheAffinitySession')
  assert.ok(listener)
  const invoke = options => {
    const request = { messages: [{ role: 'user', content: [] }], ...options }
    if (isPrefixReusableCompaction(options)) markPrefixReusableCompaction(request)
    listener(request, () => { rewritten.push(request); return 'passed' })
    return request
  }

  invoke(markPrefixReusableCompaction({
    sessionId: 'handoff-s', purpose: 'handoff', messages: [{ role: 'system' }, { role: 'user' }],
    toolHistory: { additions: [], removals: [] },
  }))
  assert.equal(rewritten.at(-1).sessionId, stableCacheKey('session', 'parent'), 'a full-prefix handoff note shares the session cache key')

  rewritten.length = 0
  invoke({
    sessionId: 'handoff-s', purpose: 'handoff', messages: [{ role: 'system' }, { role: 'user' }],
    toolHistory: { additions: [], removals: [] },
  })
  assert.equal(rewritten[0].sessionId, stableCacheKey('compact', 'handoff-s'), 'an unmarked (rewritten-input) handoff retry is isolated in the compact namespace')

  rewritten.length = 0
  invoke({
    sessionId: 'steward-s', purpose: 'steward', system: 'You are the context steward',
    messages: [{ role: 'user', source: { kind: 'memory-own' }, content: [] }],
  })
  assert.equal(rewritten[0].sessionId, stableCacheKey('compact', 'steward-s'), 'a usage-tagged steward decision keeps its isolated compact cache key')
  assert.equal(rt.originalSessionId(rewritten[0]), 'steward-s')

  rewritten.length = 0
  invoke(markPrefixReusableCompaction({
    sessionId: 'compact', purpose: 'compaction', messages: [{ role: 'system' }, { role: 'user' }],
    toolHistory: { additions: [], removals: [] },
  }))
  assert.equal(rewritten[0].sessionId, stableCacheKey('session', 'parent'), 'a prefix-reusable real checkpoint still shares the session cache key')

  rewritten.length = 0
  invoke({
    sessionId: 'compact', purpose: 'compaction', system: 'Standalone decision',
    messages: [{ role: 'user', content: [] }],
  })
  assert.equal(rewritten[0].sessionId, stableCacheKey('compact', 'compact'), 'a standalone checkpoint stays isolated')

  rewritten.length = 0
  invoke({ sessionId: 'child', purpose: 'memory-review' })
  assert.equal(rewritten.at(-1).sessionId, 'child', 'unrelated auxiliary purposes stay untouched')
})

async function collect(stream) {
  const out = { text: '', finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

test('the local agents adapter digests handoff without opening a CLI session and rejects steward outright', async (t) => {
  const dirs = []
  t.after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const makeTemp = prefix => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: () => assert.fail('a one-shot aux request must never spawn a CLI'),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => makeTemp('dsb-cwd-'),
    probeCwd: () => makeTemp('dsb-probe-'),
    toolsFor: () => [],
  })
  try {
    const base = () => ({
      provider: 'local-acp-fake', model: 'default', sessionId: 's1',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'finish the migration' }], source: { kind: 'user' } }],
      signal: AbortSignal.timeout(10_000),
    })
    const handoff = await collect(adapter.stream({ ...base(), purpose: 'handoff' }))
    assert.equal(handoff.finish.kind, 'stop')
    assert.match(handoff.text, /finish the migration/, 'the handoff degrades to the deterministic digest instead of entering the live CLI session')

    const compaction = await collect(adapter.stream({ ...base(), purpose: 'compaction' }))
    assert.equal(compaction.finish.kind, 'stop')
    assert.match(compaction.text, /finish the migration/)

    await assert.rejects(
      () => collect(adapter.stream({ ...base(), purpose: 'steward' })),
      error => error?.code === 'INVALID_REQUEST',
      'a steward decision on the live adapter is a routing bug and fails loudly',
    )
    assert.equal(adapter.engines.size, 0, 'no CLI session was ever started')
    assert.equal(adapter.live.size, 0)
  } finally {
    await adapter.dispose()
  }
})

test('handoff note with live image in history still passes through images.js for text-only models, keeps prefix cache affinity, and meters under compaction', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-handoff-image-'))
  const warnings = []
  const followed = []
  const wireNotes = []
  const seenOwnFlags = []
  const historyWithImage = [
    {
      id: 'm1',
      role: 'user',
      content: [
        { type: 'image', offloaded: false, attachment: { attachmentId: 'att-img-1', mimeType: 'image/png' } },
        { type: 'text', text: 'Summarize the diagram and finish the migration' },
      ],
      source: { kind: 'user' },
    },
    { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Reviewed the diagram; ready for part two.' }] },
  ]
  const ctx = fakeContext({ services: { tokenMeter: { measure: () => ({ totalTokens: 1_000_000 }) } } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  ctx.logger = { warn: (tpl, ...args) => warnings.push(format(tpl, ...args)), info: () => {} }
  ctx.sessions = { flush: async () => {}, messageProjections: [] }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const route = async function* (options) {
    if (options.purpose === 'compaction') {
      yield { type: 'finish', reason: { kind: 'error', failure: { ...REFUSAL } } }
      return
    }
    if (options.purpose === 'steward') {
      yield* chunksOf({ text: JSON.stringify({ action: 'switch', reason: 'test' }), usage: { inputTokens: 80, outputTokens: 6 } })
      return
    }
    if (options.purpose === 'handoff') {
      const hasLiveImage = (options.messages ?? []).some(msg => Array.isArray(msg?.content)
        && msg.content.some(block => block?.type === 'image' && !block.offloaded))
      if (hasLiveImage) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_CONTENT', message: 'model does not accept image input' } } }
        return
      }
      wireNotes.push({
        purpose: options.purpose,
        sessionId: options.sessionId,
        hasLiveImage,
        body: JSON.stringify(options.messages),
      })
      yield* chunksOf({ text: note('image-note-ok'), usage: { inputTokens: 650, outputTokens: 250 } })
      return
    }
    throw new Error(`unexpected request: purpose ${String(options.purpose)}`)
  }
  ctx.llm = {
    resolveModelInfo: async () => ({
      inputModalities: ['text'],
      context: { contextWindow: 128_000 },
      defaultMaxTokens: 16_384,
      reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] },
    }),
    stream(options) {
      if (options.purpose === 'handoff') seenOwnFlags.push(rt.ownRequest(options))
      const chain = ctx.listeners.get('llm/stream') ?? []
      const run = index => (index < chain.length ? chain[index](options, () => run(index + 1)) : route(options))
      return run(0)
    },
  }
  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'deepseek/v4', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' }, tools: [] }),
    deriveMessages: () => historyWithImage,
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', session, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(10_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: message => followed.push(message),
    send: async () => {},
  }
  const fresh = {
    id: 's2',
    session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [] },
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(10_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: message => followed.push(message),
    send: async () => {},
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: (tpl, ...args) => warnings.push(format(tpl, ...args)),
    async save() {},
    async load() {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    isMain: () => false,
    chatOf: () => 's1',
    sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id),
    isLocalAgentRef: () => false,
    isLocalAgentRoute: () => false,
    cacheAffinityOf: () => 'affinity-root',
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    teamTools: [],
    live: new Map(),
    groupSessionsOf: () => [],
    unreadOf: () => [],
    clock: () => 'now',
    partsOf: () => (bot.segments ?? []).map(segment => segment.sessionId),
    eventsBackwards: async function* () {},
    historyEntry: () => undefined,
    displayItems: async () => [],
    earlierPage: async () => ({}),
    chatPage: async () => ({}),
    followFolder: async () => {},
    heldBack: () => [],
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => 's2',
    desiredModel: async subject => subject.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {},
    applyModel: async () => {},
    applyPermission: async () => {},
    ensureCapabilities: async () => {},
    renewMemory: () => {},
    moveSchedules: async () => {},
    sessionTitle: { rename: async () => {} },
    deliver: async () => {},
    teamFolder: () => '/tmp/team',
    workDirOf: () => '/tmp/team',
    isFolder: async () => true,
    uiLanguage: () => 'en',
    roomProgress: new Map(),
    catalog: async () => [{ ref: 'deepseek/v4', provider: 'deepseek', id: 'v4', input: ['text'] }],
  }
  const services = { tokenMeter: { measure: () => ({ totalTokens: 1_000_000 }) } }
  const baseGet = ctx.get
  ctx.get = name => (name in services ? services[name] : baseGet(name))
  // Match real host MODULES order from ds-bot/index.js: parts -> images -> chatgpt -> usage.
  partsInstall(rt)
  installImages(rt)
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  installUsage(rt)
  ctx.emit('agent/created', { agent })
  ctx.emit('agent/status', { agent, status: 'idle' })

  const deadline = Date.now() + 10_000
  while (bot.sessionId !== 's2' && !warnings.some(line => /did not move on|goes on, next try/.test(line)) && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 15))
  }
  assert.equal(bot.sessionId, 's2', warnings.join(' | '))
  assert.equal(wireNotes.length, 1, 'handoff note succeeded on first try without UNSUPPORTED_CONTENT')
  assert.equal(wireNotes[0].purpose, 'handoff')
  assert.equal(wireNotes[0].hasLiveImage, false, 'images.js converted the live image block before reaching the text-only adapter')
  assert.equal(wireNotes[0].sessionId, stableCacheKey('session', 'affinity-root'), 'prefix-reusable cache key survives images.js rewrite')
  assert.ok(seenOwnFlags.length >= 1 && seenOwnFlags.every(flag => flag === false), 'handoff note messages are never tagged as ownRequest')
  const packageText = followed.map(message => message?.content?.map?.(block => block.text).join('') ?? '').join('\n')
  assert.match(packageText, /image-note-ok/)

  const { DatabaseSync } = await import('node:sqlite')
  const rows = []
  const until = Date.now() + 2_000
  while (Date.now() < until) {
    try {
      const db = new DatabaseSync(join(home, 'usage.sqlite'))
      try {
        rows.splice(0, rows.length, ...db.prepare('SELECT session, kind, input, output FROM calls').all())
      } finally { db.close() }
      if (rows.length >= 1) break
    } catch { /* ledger opening */ }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  const compactionRows = rows.filter(row => row.kind === 'compaction' && row.session === 's1')
  assert.equal(compactionRows.length, 1, `untagged handoff note meters under kind compaction: ${JSON.stringify(rows)}`)
  assert.equal(compactionRows[0].input, 650)
  assert.equal(compactionRows[0].output, 250)
})
