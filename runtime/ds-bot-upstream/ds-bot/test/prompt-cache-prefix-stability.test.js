import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { install as installChatGPT } from '../src/host/chatgpt.js'
import { sessionComplete } from '../src/host/browser/session-model.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installBuiltinPacks } from '../src/host/builtin-packs.js'
import { stableCacheKey } from '../src/host/cache-key.js'
import {
  assessPruneCacheImpact,
  calibratedRetainTokens,
  createSystemPromptPinner,
  isPrefixReusableCompaction,
  isSessionPrefixWarm,
  markPrefixReusableCompaction,
  noteSentRequest,
  observeCacheRetention,
  shouldPruneForCache,
} from '../src/host/cache-prefix.js'
import { install as installImages } from '../src/host/images.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installUsage } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'
import { inspect, review, setupV2 } from './approval-v2-helpers.js'

function chatGPTCacheHook() {
  const listeners = []
  const rewritten = []
  const ctx = {
    on(name, listener) { if (name === 'llm/stream') listeners.push(listener) },
    llm: {},
  }
  const rt = {
    ctx,
    cacheAffinityOf: id => ({ child: 'parent', aside: 'parent', compact: 'parent', longchild: longRoot }[id]),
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
  return { rt, rewritten, invoke }
}

const longRoot = `parent-${'x'.repeat(90)}`

test('cache affinity isolates titles, inherits aside only for explicit prefix-preserving compaction, and clamps rewritten keys', () => {
  const { rt, rewritten, invoke } = chatGPTCacheHook()

  invoke({ sessionId: 'child', purpose: 'session-title' })
  assert.equal(rewritten.at(-1).sessionId, stableCacheKey('title', 'child'), 'session-title uses an isolated title namespace')
  const longTitle = `session-${'t'.repeat(90)}`
  invoke({ sessionId: longTitle, purpose: 'session-title' })
  const title = rewritten.at(-1)
  assert.ok(title.sessionId.startsWith('h:title:'), 'long session-title keys hash inside the isolated title namespace')
  assert.ok(title.sessionId.length <= 64)
  assert.equal(rt.originalSessionId(title), longTitle)

  rewritten.length = 0
  invoke({ sessionId: 'aside', purpose: 'aside' })
  assert.equal(rewritten[0].sessionId, stableCacheKey('session', 'parent'), '/btw inherits the parent cache affinity root')
  assert.equal(rt.originalSessionId(rewritten[0]), 'aside')

  rewritten.length = 0
  const marked = markPrefixReusableCompaction({
    sessionId: 'compact', purpose: 'compaction', system: undefined, toolHistory: { additions: [], removals: [] },
    messages: [{ role: 'system' }, { role: 'user' }, { role: 'assistant' }, { role: 'user' }],
  })
  invoke(marked)
  assert.equal(rewritten[0].sessionId, stableCacheKey('session', 'parent'), 'explicitly marked full-prefix compaction inherits the parent cache affinity root')

  rewritten.length = 0
  invoke({
    sessionId: 'compact', purpose: 'compaction', system: undefined, toolHistory: { additions: [], removals: [] },
    messages: [{ role: 'system' }, { role: 'user' }, { role: 'assistant' }, { role: 'user' }],
  })
  assert.equal(rewritten[0].sessionId, stableCacheKey('compact', 'compact'), 'toolHistory alone never proves a preserved prefix')
  assert.equal(rt.originalSessionId(rewritten[0]), 'compact')

  rewritten.length = 0
  invoke({ sessionId: 'compact', purpose: 'compaction', system: 'Standalone decision', messages: [{ role: 'user' }] })
  assert.equal(rewritten[0].sessionId, stableCacheKey('compact', 'compact'), 'standalone compaction uses an isolated compact namespace')
  assert.equal(rt.originalSessionId(rewritten[0]), 'compact')

  rewritten.length = 0
  invoke({
    sessionId: 'compact', purpose: 'compaction', system: 'Standalone decision',
    messages: [{ role: 'user', source: { kind: 'memory-own' }, content: [] }],
  })
  assert.equal(rewritten[0].sessionId, stableCacheKey('compact', 'compact'), 'usage-tagged one-off compaction decisions are isolated too')
  assert.equal(rt.originalSessionId(rewritten[0]), 'compact')

  invoke({ sessionId: 'child', purpose: 'memory-review' })
  assert.equal(rewritten.at(-1).sessionId, 'child', 'unrelated auxiliary purposes stay isolated')

  rewritten.length = 0
  invoke({ sessionId: 'longchild' })
  const clamped = rewritten[0].sessionId
  assert.ok(clamped.length <= 64, "rewritten cache keys fit pi-ai prompt_cache_key clamp")
  assert.equal(rt.originalSessionId(rewritten[0]), 'longchild')
})

test('stable cache keys are always one-way digests that never leak a raw session id', () => {
  assert.notEqual(stableCacheKey('approval', 'a:b', 'c'), stableCacheKey('approval', 'a', 'b:c'))
  assert.notEqual(stableCacheKey('title', 'x'), stableCacheKey('compact', 'x'))
  const longPart = `session-${'z'.repeat(120)}`
  const hashed = stableCacheKey('title', longPart)
  assert.ok(hashed.startsWith('h:title:'))
  assert.ok(hashed.length <= 64)
  for (const candidate of ['short', 'title:short', 'sess-live-1', hashed.slice(2, 20)]) {
    const key = stableCacheKey('title', candidate)
    assert.ok(key.startsWith('h:title:'), 'every key, however short, stays a one-way digest')
    assert.ok(!key.includes(candidate), 'no raw part ever appears verbatim in a cache key')
    assert.notEqual(key, hashed)
  }
  const uuid = 'session-5f2a1b9c-3d4e-4a5b-8c6d-7e8f9a0b1c2d'
  for (const namespace of ['title', 'session', 'compact']) {
    const key = stableCacheKey(namespace, uuid)
    assert.match(key, /^h:[\x21-\x7E]{1,62}$/, 'cache keys fit the pi-ai prompt_cache_key clamp')
    assert.ok(!key.includes(uuid), 'a realistic session-<UUID> never leaks into the outbound key')
    assert.ok(!key.includes('5f2a1b9c'), 'no recognizable slice of the id leaks either')
  }
  assert.notEqual(stableCacheKey('approval', 'owner', 'call'), stableCacheKey('approval', 'owner:call'))
})


function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test('a frozen session-title request re-enters the official llm/stream path with its cache key rewritten', async t => {
  const llmContext = new Context()
  await llmContext.plugin(LlmRuntime)
  t.after(() => llmContext.fiber.dispose())
  const delivered = []
  class TitleAdapter extends LlmAdapter {
    async *stream(options) {
      delivered.push(options)
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  llmContext.llm.registerAdapter(['mock'], new TitleAdapter())
  const rt = {
    ctx: llmContext,
    cacheAffinityOf: () => undefined,
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  const call = await llmContext.llm.prepareCall({ provider: 'mock', model: 'default' })
  for await (const chunk of call.stream(deepFreeze({
    ...call.config,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Name this chat' }] }],
    sessionId: 'title-owner',
    purpose: 'session-title',
  }))) void chunk

  assert.equal(delivered.length, 1, 'the rewritten request reaches the adapter exactly once')
  assert.equal(delivered[0].sessionId, stableCacheKey('title', 'title-owner'))
  assert.equal(rt.originalSessionId(delivered[0]), 'title-owner')

  // The rewrite only uses DSH's public re-entry pattern: the shared runtime keeps
  // its private adapter boundary completely untouched, with nothing to leak or unload.
  const patchSymbol = Symbol.for('ds-bot.cache-affinity-dispatch')
  assert.equal(Object.getOwnPropertySymbols(llmContext.llm).includes(patchSymbol), false, 'no dispatch patch symbol is ever installed')
  assert.equal(Object.prototype.hasOwnProperty.call(llmContext.llm, 'adapterStream'), false, 'adapterStream is never monkey-patched')
  assert.equal(patchSymbol in llmContext.llm, false)
})

test('real Agent Loop frozen main chat and prefix-preserving compaction share one cache key', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  let prepares = 0
  const delivered = []
  class LoopAdapter extends LlmAdapter {
    async prepareCall(provider, model, signal) {
      prepares += 1
      return super.prepareCall(provider, model, signal)
    }
    async *stream(options) {
      delivered.push(options)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mock', 'other'], new LoopAdapter())
  const frozenAtEntry = []
  ctx.on('llm/stream', (options, next) => { frozenAtEntry.push(Object.isFrozen(options)); return next() })
  const rt = {
    ctx,
    cacheAffinityOf: id => id === 'cache-child' ? 'cache-parent' : undefined,
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('cache-child'), { provider: 'mock', model: 'default' })
  const idle = new Promise(resolve => {
    const dispose = ctx.on('agent/status', ({ status }) => { if (status === 'idle') { dispose(); resolve() } })
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  await idle

  const expected = stableCacheKey('session', 'cache-parent')
  // The frozen loop request re-enters the public stream path instead of reusing its
  // prepared dispatch, so the adapter is prepared once per pass rather than once.
  assert.equal(prepares, 2, 'the re-entered official stream path prepares its own dispatch')
  assert.equal(frozenAtEntry[0], true, 'the real Agent Loop request enters llm/stream deep-frozen')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].sessionId, expected)
  assert.ok(Object.isFrozen(delivered[0]), 'the adapter receives an immutable rewritten request')
  assert.equal(rt.originalSessionId(delivered[0]), 'cache-child')
  assert.ok(!delivered[0].sessionId.includes('cache-child'), 'the real child session id never leaks into the outbound key')
  assert.ok(!delivered[0].sessionId.includes('cache-parent'), 'the affinity root id never leaks into the outbound key either')

  const compaction = markPrefixReusableCompaction({
    provider: 'mock', model: 'default', sessionId: 'cache-child', purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'compact' }] }],
    toolHistory: { additions: [], removals: [] },
  })
  for await (const chunk of ctx.llm.stream(compaction)) void chunk
  assert.equal(delivered.length, 2)
  assert.equal(delivered[1].sessionId, expected, 'main chat and prefix-preserving compaction share the exact cache key')

  // A mid-prefix (unmarked) compaction and a compaction issued on another route must
  // never reuse the warm main-chat cache key: only a compaction that provably keeps
  // the exact same-route byte prefix is allowed onto it, and a forged marker never
  // survives the copy it would need to reach the wire.
  const midPrefix = {
    provider: 'mock', model: 'default', sessionId: 'cache-child', purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'compact differently' }] }],
    toolHistory: { additions: [], removals: [] },
  }
  for await (const chunk of ctx.llm.stream(midPrefix)) void chunk
  assert.equal(delivered.at(-1).sessionId, stableCacheKey('compact', 'cache-child'), 'mid-prefix compaction uses the isolated compact namespace')
  assert.notEqual(delivered.at(-1).sessionId, expected)

  const crossRoute = markPrefixReusableCompaction({
    provider: 'other', model: 'default', sessionId: 'cache-child', purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'compact on another route' }] }],
    toolHistory: { additions: [], removals: [] },
  })
  for await (const chunk of ctx.llm.stream(crossRoute)) void chunk
  assert.equal(delivered.at(-1).sessionId, stableCacheKey('session', 'cache-parent'), 'a verbatim same-object re-entry can replay its original rewrite')
  const crossCopied = {
    provider: 'other', model: 'default', sessionId: 'cache-child', purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'compact on another route' }] }],
    toolHistory: { additions: [], removals: [] },
  }
  markPrefixReusableCompaction(crossCopied)
  const spread = { ...crossCopied, messages: [...crossCopied.messages] }
  for await (const chunk of ctx.llm.stream(spread)) void chunk
  assert.notEqual(delivered.at(-1).sessionId, expected, 'cross-route compaction never rides the same-route cache key')
  assert.equal(delivered.at(-1).sessionId, stableCacheKey('compact', 'cache-child'), 'a copied request loses its prefix marker and is isolated')

  // The frozen title request isolates into the title namespace, and its key is a
  // one-way digest even for a realistic session-<UUID>.
  const uuidSession = 'session-5f2a1b9c-3d4e-4a5b-8c6d-7e8f9a0b1c2d'
  const title = deepFreeze({
    provider: 'mock', model: 'default', sessionId: uuidSession, purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'title' }] }],
  })
  for await (const chunk of ctx.llm.stream(title)) void chunk
  const titleKey = delivered.at(-1).sessionId
  assert.ok(titleKey.startsWith('h:title:'), 'titles live in the isolated title namespace')
  assert.notEqual(titleKey, expected)
  assert.ok(!titleKey.includes(uuidSession), 'the session UUID never appears in the outbound title key')
  assert.ok(!titleKey.includes('5f2a1b9c'), 'not even a recognizable slice of the UUID leaks')

  // The shared runtime is never monkey-patched: removing every listener DS Bot added
  // leaves the exact runtime DSH shipped, with no dispatch substitution left behind.
  const patchSymbol = Symbol.for('ds-bot.cache-affinity-dispatch')
  assert.equal(patchSymbol in ctx.llm, false, 'no dispatch patch symbol is ever installed on the shared runtime')
  assert.equal(Object.prototype.hasOwnProperty.call(ctx.llm, 'adapterStream'), false, 'adapterStream keeps its prototype implementation')
})

test('/btw on a forked child inherits the clamped parent affinity key while usage stays on the child', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aside-affinity-'))
  const ctx = fakeContext()
  const childSessionId = 'forked-child-session'
  const parentAffinity = `parent-${'p'.repeat(90)}`
  const delivered = []
  ctx.llm = {
    ...ctx.llm,
    stream(options) {
      const chain = ctx.listeners.get('llm/stream') ?? []
      const terminal = async function* () {
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      const run = (index) => {
        if (index >= chain.length) {
          delivered.push(options)
          return terminal()
        }
        return chain[index](options, () => run(index + 1))
      }
      return run(0)
    },
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: {}, rooms: {}, agents: {}, revision: 0 },
    warn() {},
    load: async () => {},
    hasLoaded: () => true,
    readOnly: () => true,
    chatOf: id => id,
    botOf: () => undefined,
    sessionOfRoom: () => undefined,
    cacheAffinityOf: id => id === childSessionId ? parentAffinity : undefined,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  installUsage(rt)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const messages = rt.tagUsage([{ role: 'user', content: [{ type: 'text', text: 'side question' }] }], { sessionId: childSessionId, kind: 'aside' })
  for await (const chunk of ctx.llm.stream({
    provider: 'mock', model: 'default', sessionId: childSessionId, purpose: 'aside', messages,
  })) void chunk

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].sessionId, stableCacheKey('session', parentAffinity), 'the provider sees the parent cache affinity root, clamped to a valid cache key')
  assert.ok(delivered[0].sessionId.length <= 64)
  assert.notEqual(delivered[0].sessionId, childSessionId)
  assert.equal(rt.originalSessionId(delivered[0]), childSessionId)

  delivered.length = 0
  for await (const chunk of ctx.llm.stream({
    provider: 'mock', model: 'default', sessionId: childSessionId, purpose: 'compaction', system: 'Standalone decision',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
  })) void chunk
  assert.equal(delivered[0].sessionId, stableCacheKey('compact', childSessionId), 'non-prefix compaction is isolated from the live child session')
  assert.equal(rt.originalSessionId(delivered[0]), childSessionId)

  const { DatabaseSync } = await import('node:sqlite')
  const deadline = Date.now() + 2_000
  let rows = []
  while (Date.now() < deadline) {
    try {
      const db = new DatabaseSync(join(home, 'usage.sqlite'))
      try {
        rows = db.prepare('SELECT session, kind, input, output FROM calls').all()
      } finally { db.close() }
      if (rows.length >= 2) break
    } catch { /* ledger is still opening */ }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const asideRow = rows.find(entry => entry.kind === 'aside')
  assert.equal(asideRow?.session, childSessionId, 'usage remains attributed to the real child session')
  assert.equal(asideRow?.input, 7)
  assert.equal(asideRow?.output, 3)
  const compactRow = rows.find(entry => entry.kind === 'compaction')
  assert.equal(compactRow?.session, childSessionId, 'isolated compaction usage remains attributed to the real child session')
  assert.equal(compactRow?.input, 7)
  assert.equal(compactRow?.output, 3)
})

test('browser_task uses one stable isolated cache key per tool loop while usage stays on the real session', async () => {
  const requests = []
  const tags = []
  const ctx = { get: () => undefined, llm: { resolveModelInfo: async () => ({}) } }
  const rt = {
    assembleLlm: async options => {
      requests.push(options)
      return { finish: { kind: 'stop' }, blocks: () => [] }
    },
    tagUsage(messages, tag) { tags.push(tag); return messages },
  }
  const session = { id: 'real-browser-session', requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
  const callId = `call-${'c'.repeat(90)}`
  const complete = sessionComplete(ctx, { agent: { session }, callId, signal: new AbortController().signal }, rt)
  await complete({ messages: [{ role: 'user', content: 'open' }], tools: [] })
  await complete({ messages: [{ role: 'user', content: 'open' }, { role: 'assistant', content: 'opened' }], tools: [] })

  assert.equal(requests.length, 2)
  assert.equal(requests[1].sessionId, requests[0].sessionId, 'steps 2..8 of one loop share one cache key')
  assert.ok(requests[0].sessionId.startsWith('h:browser-task:'))
  assert.ok(requests[0].sessionId.length <= 64)
  assert.notEqual(requests[0].sessionId, session.id, 'the nested loop must not collide with the parent Bot session')
  assert.deepEqual(tags, [
    { sessionId: 'real-browser-session', kind: 'browser-task' },
    { sessionId: 'real-browser-session', kind: 'browser-task' },
  ])
})

test('bot-extra-folders renders after the static DSH prefix and per-Bot identity', t => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    roomOf: () => undefined,
    botOf: () => undefined,
    selfOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
  }
  installExtraFolders(rt)
  assert.equal(ctx.sections.get('bot-extra-folders').order, 10315)
  assert.ok(ctx.sections.get('bot-extra-folders').order > 10300, 'per-Bot folder text stays out of the cross-Bot static prefix')
})

test('approval inspection round 2 passes real LlmRuntime and pi-ai context conversion', async t => {
  const { build } = await import('esbuild')
  const outfile = fileURLToPath(new URL('../dev/harness/.prompt-cache-pi-context.mjs', import.meta.url))
  await build({
    entryPoints: [fileURLToPath(new URL('../dev/harness/node_modules/@deepseek-ai/dsh-llm-pi-ai/src/context.ts', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    external: ['@deepseek-ai/*', '@earendil-works/pi-ai'],
    logLevel: 'silent',
  })
  t.after(() => rmSync(outfile, { force: true }))
  const { toPiContext } = await import(pathToFileURL(outfile).href)

  const llmContext = new Context()
  await llmContext.plugin(LlmRuntime)
  t.after(() => llmContext.fiber.dispose())
  const inspection = inspect('inspect_project')
  const requests = []
  const converted = []
  class ReviewAdapter extends LlmAdapter {
    async *stream(options) {
      requests.push(options)
      converted.push(toPiContext(options))
      yield { type: 'text-delta', index: 0, text: options.messages.length === 1 ? inspection : review({ risk: 'medium', auth: 'unknown' }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  llmContext.llm.registerAdapter(['mock'], new ReviewAdapter())

  const setup = setupV2(t)
  setup.rt.ctx.llm = llmContext.llm
  const result = setup.ask()
  assert.equal(await setup.outcome(result), 'allowed-once')

  assert.equal(requests.length, 2)
  assert.equal(converted.length, 2, 'both rounds reached the real pi-ai history converter')
  assert.deepEqual(requests[1].messages.map(message => message.role), ['user', 'assistant', 'user'])
  assert.equal(requests[1].messages[0].source.kind, 'user')
  assert.equal(requests[1].messages[1].source.kind, 'model')
  assert.deepEqual(
    { provider: requests[1].messages[1].source.provider, model: requests[1].messages[1].source.model },
    { provider: 'mock', model: 'default' },
  )
  assert.equal(requests[1].messages[1].content[0].text, inspection)
  assert.equal(typeof requests[1].messages[1].id, 'string')
})

test('approval inspections are append-only on a stable isolated key with real usage attribution', async t => {
  const inspection = inspect('inspect_project')
  const setup = setupV2(t, { script: [inspection, review({ risk: 'medium', auth: 'unknown' })] })
  const tags = []
  setup.rt.tagUsage = (messages, tag) => { tags.push({ messages, tag }); return messages }
  const result = setup.ask()
  assert.equal(await setup.outcome(result), 'allowed-once')
  assert.equal(setup.calls.length, 2)

  const [first, second] = setup.calls
  assert.equal(first.messages.length, 1)
  assert.deepEqual(second.messages[0], first.messages[0], 'round 2 preserves round 1 byte-for-byte')
  assert.deepEqual(second.messages.map(message => message.role), ['user', 'assistant', 'user'])
  assert.equal(second.messages[1].content[0].text, inspection, 'the exact inspection request joins the transcript once')
  const delta = JSON.parse(second.messages[2].content[0].text)
  assert.equal(delta.evidence.length, 1)
  assert.equal(delta.evidence[0].kind, 'inspect_project')
  assert.equal(first.sessionId, second.sessionId, 'every inspection round shares one stable cache key')
  assert.ok(first.sessionId.length <= 64)
  assert.ok(first.sessionId.startsWith('h:approval:'), 'approval review cache keys use an isolated, one-way namespace')
  assert.notEqual(first.sessionId, 'b', 'approval review must not collide with the owner chat session')
  assert.equal(tags.length, 2)
  assert.deepEqual(tags.map(entry => entry.tag), [
    { sessionId: 'b', kind: 'approval' },
    { sessionId: 'b', kind: 'approval' },
  ], 'usage attribution remains the real owner session on every round')
  assert.equal(tags[0].messages, first.messages, 'round 1 usage follows its immutable transcript prefix')
  assert.equal(tags[1].messages, second.messages, 'round 2 usage follows its append-only transcript')
})


test('approval round 2 replays only the minimized redacted inspection request', async t => {
  const secret = `ghp_${'a'.repeat(24)}`
  const inspection = inspect('inspect_project', undefined, `Check because token=${secret}`)
  const setup = setupV2(t, { script: [inspection, review({ risk: 'medium', auth: 'unknown' })] })
  const result = setup.ask()
  assert.equal(await setup.outcome(result), 'allowed-once')
  assert.equal(setup.calls.length, 2)

  const replayed = setup.calls[1].messages[1].content[0].text
  assert.ok(!replayed.includes(secret), 'the model rationale must not replay credential-shaped material')
  assert.ok(replayed.includes('[redacted-credential-value]'))
  const parsed = JSON.parse(replayed)
  assert.deepEqual(Object.keys(parsed), ['inspect'])
  assert.deepEqual(Object.keys(parsed.inspect).sort(), ['kind', 'reason'])
  assert.equal(parsed.inspect.kind, 'inspect_project')
  assert.equal(parsed.inspect.reason, 'Check because token=[redacted-credential-value]')
})

test('built-in pack scope stays frozen during a turn but refreshes after create_group and next turn', t => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const state = { rooms: {} }
  const synced = []
  const rt = {
    ctx,
    state,
    selfOf: id => id,
    botOf: () => ({ name: 'Bot' }),
    isMain: () => true,
    isBotSession: () => true,
    roomsOf: () => [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    hasLoadedPacks: () => false,
    syncScopedSession: id => synced.push(id),
  }
  installBuiltinPacks(rt)
  const freeze = ctx.listeners.get('session/event').find(listener => listener.name === 'freezeBuiltinPacks')
  freeze({ id: 'b' }, { type: 'turn/start' })
  const frozen = rt.toolScopeForTurn('b')
  assert.equal(frozen.hasRooms, false)

  state.rooms.r1 = { id: 'r1' }
  assert.equal(rt.toolScopeForTurn('b'), frozen, 'unrelated mid-turn scope reads stay frozen')
  rt.refreshToolScopeForSession('b')
  assert.equal(rt.toolScopeForTurn('b').hasRooms, true, 'create_group can explicitly refresh scope in the same turn (#2565)')
  assert.deepEqual(synced, ['b'])

  state.rooms.r2 = { id: 'r2' }
  assert.equal(rt.toolScopeForTurn('b').hasRooms, true)
  freeze({ id: 'b' }, { type: 'turn/end' })
  freeze({ id: 'b' }, { type: 'turn/start' })
  assert.notEqual(rt.toolScopeForTurn('b'), frozen, 'the next turn recomputes the scope snapshot')
  assert.equal(rt.toolScopeForTurn('b').hasRooms, true)
})

test('prefix-reusable compaction mark survives earlier llm/stream cloning hooks (builtin-packs) on real LlmRuntime', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)

  const observed = []
  class CaptureAdapter extends LlmAdapter {
    async *stream(options) {
      observed.push({ sessionId: options.sessionId, tools: (options.tools ?? []).map(tool => tool.name) })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mock'], new CaptureAdapter())

  const rt = {
    ctx,
    state: { bots: { b: { id: 'b', name: 'Bot', packs: [] } }, rooms: {} },
    selfOf: id => id,
    botOf: id => (id === 'b' ? { id: 'b', name: 'Bot', packs: [] } : undefined),
    isMain: () => false,
    isBotSession: () => true,
    roomsOf: () => [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    hasLoadedPacks: () => false,
    cacheAffinityOf: id => (id === 'b' ? 'root-session' : undefined),
    ownRequest: () => false,
  }
  installBuiltinPacks(rt)
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  const tools = [{ name: 'create_bot' }, { name: 'read_file' }]
  const messages = [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]

  for await (const chunk of ctx.llm.stream(Object.freeze({ provider: 'mock', model: 'm1', sessionId: 'b', tools, messages }))) void chunk
  const compaction = markPrefixReusableCompaction({
    provider: 'mock',
    model: 'm1',
    sessionId: 'b',
    purpose: 'compaction',
    tools,
    messages,
  })
  for await (const chunk of ctx.llm.stream(Object.freeze(compaction))) void chunk

  assert.equal(observed.length, 2)
  assert.deepEqual(observed[0].tools, ['read_file'])
  assert.deepEqual(observed[1].tools, ['read_file'])
  assert.equal(observed[0].sessionId, stableCacheKey('session', 'root-session'))
  assert.equal(
    observed[1].sessionId,
    observed[0].sessionId,
    'full-prefix compaction cloned by builtin-packs must preserve its h:session: cache key instead of degrading to h:compact:',
  )
})

test('createSystemPromptPinner keeps node-0 byte-identical across mid-session plugin rule injection and MCP section flaps', () => {
  let epoch = 0
  const pinner = createSystemPromptPinner({ getEpoch: () => epoch })
  const events = []
  const session = {
    id: 's1',
    surface: { nodes: [] },
    eventAt: seq => events[seq],
  }
  const agent = { id: 's1', session }

  // Step 1 before system/message is committed establishes the baseline.
  const step1 = pinner.stabilize(agent, 's1', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'mcp-resource-servers', text: '## MCP resource servers\ngithub' },
      { name: 'mcp:github', text: '### MCP server: github\nGuidance' },
      { name: 'plugin:ego-browser:rules', text: '' },
      { name: 'bot-identity', text: 'You are Bot A.' },
    ],
    contexts: [],
  })
  assert.equal(step1.sections.find(s => s.name === 'plugin:ego-browser:rules').text, '')

  // Commit surface node 0 as system/message.
  events.push({ seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'committed' }] } } })
  session.surface.nodes.push(0)

  // Step 68: ego-browser lazily injects its rules (with `interpolate: false` and `{{var}}`)
  // AND both github MCP sections transiently disappear together.
  const step68 = pinner.stabilize(agent, 's1', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'plugin:ego-browser:rules', text: 'Browser rules with {{element}} placeholder', interpolate: false },
      { name: 'bot-identity', text: 'You are Bot A.' },
    ],
    contexts: [{ name: 'working-directory:current', text: 'cwd' }],
  })
  // Node-0 sections stay byte-identical and preserve exact baseline order across multi-section drops!
  assert.deepEqual(
    step68.sections.map(s => [s.name, s.text]),
    [
      ['deployment:persona-prefix', 'Model A'],
      ['mcp-resource-servers', '## MCP resource servers\ngithub'],
      ['mcp:github', '### MCP server: github\nGuidance'],
      ['plugin:ego-browser:rules', ''],
      ['bot-identity', 'You are Bot A.'],
    ],
  )
  // Late plugin rules preserve `interpolate: false` so `{{var}}` never crashes DSH rendering.
  assert.deepEqual(
    step68.contexts.find(c => c.name === 'deferred-section:plugin:ego-browser:rules'),
    {
      name: 'deferred-section:plugin:ego-browser:rules',
      text: 'Browser rules with {{element}} placeholder',
      interpolate: false,
    },
  )

  // Permanent removal: once a volatile section stays absent past maxTransientAbsenceSteps (2),
  // it is retired from baseline instead of haunting the session for the entire epoch.
  const missingBoth = {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'plugin:ego-browser:rules', text: '' },
      { name: 'bot-identity', text: 'You are Bot A.' },
    ],
    contexts: [],
  }
  const miss2 = pinner.stabilize(agent, 's1', missingBoth)
  assert.ok(miss2.sections.some(s => s.name === 'mcp:github'), '2nd transient miss still preserved')
  const miss3 = pinner.stabilize(agent, 's1', missingBoth)
  assert.equal(miss3.sections.some(s => s.name === 'mcp:github'), false, 'permanent removal retires after grace window')
  assert.equal(miss3.sections.some(s => s.name === 'mcp-resources'), false, 'permanent removal retires after grace window')

  // Core identity changes still reach node 0 immediately.
  const identityEdit = pinner.stabilize(agent, 's1', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'plugin:ego-browser:rules', text: 'Browser operating rules' },
      { name: 'bot-identity', text: 'You are Bot A (updated).' },
    ],
    contexts: [],
  })
  assert.equal(identityEdit.sections.find(s => s.name === 'bot-identity').text, 'You are Bot A (updated).')

  // Advancing context epoch (e.g. after compaction) resets the pinned baseline.
  epoch = 1
  const postCompact = pinner.stabilize(agent, 's1', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'plugin:ego-browser:rules', text: 'Browser operating rules' },
      { name: 'bot-identity', text: 'You are Bot A (updated).' },
    ],
    contexts: [],
  })
  assert.equal(postCompact.sections.find(s => s.name === 'plugin:ego-browser:rules').text, 'Browser operating rules')
  assert.equal(postCompact.sections.find(s => s.name === 'mcp:github'), undefined)
})

// Teaches the retention evidence that `provider` drops an unchanged prefix after
// `expiredGapMs`, the way real Session logs show it: each request is seen going out
// with the previous one's exact prefix, and the miss is reported as a zero read.
// The evidence ends an hour before `now`, inside the one-day evidence window.
function seedExpiredRoute(provider, expiredGapMs, { now = Date.now(), model = 'm' } = {}) {
  const t0 = now - 2 * expiredGapMs - 60 * 60_000
  const id = `seed-${provider}`
  const source = { provider, model }
  const events = []
  const messages = []
  let time = t0
  let input = 100_000
  const answer = () => {
    messages.push({ role: 'user', content: [{ type: 'text', text: `request ${messages.length}` }] })
    noteSentRequest(id, { provider, model, messages: [...messages] }, { now: time })
    events.push({ type: 'assistant/message', time, data: { message: { source }, usage: { inputTokens: input, cacheReadTokens: 0 } } })
  }
  answer()
  // Two clean expiries at this gap: the evidence a route needs before it counts as cold.
  for (let round = 0; round < 2; round += 1) {
    time += expiredGapMs
    events.push({ type: 'user/message', time, data: {} }, { type: 'step/start', time, data: {} })
    time += 5_000
    input += 500
    answer()
  }
  const session = { id, seq: events.length, eventAt: seq => events[seq] && { seq, ...events[seq] } }
  observeCacheRetention(session)
}

test('cache-aware pruning gate blocks warm mid-prefix thrashing and allows cold-cache or high-ROI tail pruning', () => {
  const now = 1_700_000_000_000
  const source = { provider: 'gate-short-ttl', model: 'm' }
  seedExpiredRoute(source.provider, 6 * 60_000, { now })
  const warmSession = {
    seq: 2,
    eventAt: seq => (seq === 1 ? { type: 'assistant/message', time: now - 30_000, data: { message: { source }, usage: { inputTokens: 800, cacheReadTokens: 185_000 } } } : undefined),
  }
  const coldSession = {
    seq: 2,
    eventAt: seq => (seq === 1 ? { type: 'assistant/message', time: now - 10 * 60_000, data: { message: { source }, usage: { inputTokens: 800, cacheReadTokens: 185_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(warmSession, { now }), true)
  assert.equal(isSessionPrefixWarm(coldSession, { now }), false)

  // Real-world failure mode: warm 186k session pruning an early 12.5k tool output busts 165k suffix -> blocked!
  assert.equal(shouldPruneForCache({
    warm: true,
    tokens: 186_000,
    target: 186_700,
    usable: 196_600,
    saved: 12_500,
    invalidatedSuffix: 165_000,
    count: 1,
  }), false)

  // Warm giant tail output: saves 24k while only invalidating 1.3k suffix -> allowed!
  assert.equal(shouldPruneForCache({
    warm: true,
    tokens: 36_600,
    target: 18_400,
    usable: 46_000,
    saved: 23_700,
    invalidatedSuffix: 1_300,
    count: 1,
  }), true)

  // Cold cache: zero extra invalidation cost -> allowed!
  assert.equal(shouldPruneForCache({
    warm: false,
    tokens: 145_000,
    target: 157_000,
    usable: 196_600,
    saved: 12_500,
    invalidatedSuffix: 120_000,
    count: 1,
  }), true)

  // assessPruneCacheImpact computes exact invalidatedSuffix from earliest pruned node onward.
  const events = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 1, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'A'.repeat(40_000) }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'B'.repeat(80_000) }] } } },
  ]
  const fakeSession = {
    surface: { nodes: [0, 1, 2] },
    eventAt: seq => events[seq],
    deriveEventMessage: ev => ev.data.message,
  }
  const fakePruner = { pruneContent: blocks => (blocks[0].text.length > 8192 ? [{ type: 'text', text: blocks[0].text.slice(0, 4000) }] : null) }
  const impact = assessPruneCacheImpact(fakeSession, fakePruner, {
    meter: { estimateMessage: m => Math.ceil(m.content[0].text.length / 4) },
  })
  assert.equal(impact.count, 1)
  assert.equal(impact.saved, 9_000)
  assert.equal(impact.invalidatedSuffix, 21_000)
})

test('isSessionPrefixWarm keeps long-retention routes warm and turns cold only on repeated evidence of an expired unchanged prefix', () => {
  const MIN = 60_000
  const t0 = 1_650_000_000_000
  // Builds a Session log from [type, minutesAfterT0, data] rows; assistant rows carry
  // their route on the message source like DSH does.
  // Each answer's request is noted as sent, as the last `llm/stream` listener does:
  // by default it repeats the previous request and appends one message; `sent:
  // 'rewritten'` changes its first message (a hook rewrote history), and `sent:
  // 'unseen'` notes nothing.
  const sessionOf = (provider, rows, { id = provider, model = 'm' } = {}) => {
    const source = { provider, model }
    const events = rows.map(([type, minutes, data = {}], seq) => ({
      seq,
      type,
      time: t0 + Math.round(minutes * MIN),
      data: type === 'assistant/message' && data.message === undefined ? { message: { source }, ...data } : data,
      ...(data.surfaceOp ? { surfaceOp: data.surfaceOp } : {}),
    }))
    const messages = []
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      messages.push({ role: 'user', content: [{ type: 'text', text: `request ${messages.length}` }] })
      if (event.data.sent === 'unseen') continue
      const sent = event.data.sent === 'rewritten'
        ? [{ role: 'user', content: [{ type: 'text', text: 'request 0, read again' }] }, ...messages.slice(1)]
        : [...messages]
      noteSentRequest(id, { provider, model, messages: sent }, { now: event.time })
    }
    return { id, seq: events.length, eventAt: seq => events[seq] }
  }
  const answer = (minutes, inputTokens, cacheReadTokens = 0, sent) => ['assistant/message', minutes, { usage: { inputTokens, cacheReadTokens }, ...(sent ? { sent } : {}) }]
  // A wakeup the way DSH logs it: the input, the turn, then the step whose request follows.
  const wake = minutes => [['user/message', minutes], ['turn/start', minutes], ['step/start', minutes]]
  const at = (session, minutes) => isSessionPrefixWarm(session, { now: t0 + Math.round(minutes * MIN) })

  // No evidence yet (e.g. a DeepSeek route with an hours-long cache): past the 5-minute
  // floor the prefix stays warm, so cold-wakeup cleanup never busts a cache that still hits.
  const unknown = sessionOf('retention-unknown', [answer(0, 120_000)])
  assert.equal(at(unknown, 4), true)
  assert.equal(at(unknown, 30), true)
  assert.equal(at(unknown, 180), true)

  // A short-TTL route: one expiry is not enough; two expiries at or below the gap are.
  const shortTtl = sessionOf('retention-short', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
  ])
  assert.equal(at(shortTtl, 6.1 + 7), true, 'a single expiry may be a replica miss')
  // Real logs close every answered step and turn: those closers keep the pair chain.
  const closed = minutes => [['step/end', minutes], ['turn/end', minutes, { reason: { kind: 'completed' } }]]
  const shortTtl2 = sessionOf('retention-short', [
    answer(0, 100_000),
    ...closed(0),
    ...wake(6),
    answer(6.1, 100_400),
    ...closed(6.1),
    ...wake(14.1),
    answer(14.2, 100_800),
    ...closed(14.2),
  ])
  assert.equal(at(shortTtl2, 14.2 + 4), true, 'below the floor a prefix is always warm')
  assert.equal(at(shortTtl2, 14.2 + 5.5), true)
  assert.equal(at(shortTtl2, 14.2 + 7), true, 'only one expiry says the prefix is gone within 7 minutes')
  assert.equal(at(shortTtl2, 14.2 + 9), false, 'two expiries say it is gone within 8 minutes')
  // The best-fitting threshold still needs two expiries at or past it: here only
  // the 20-minute expiry says "gone after 20", against a 15-minute survival.
  const thin = sessionOf('retention-thin', [
    answer(0, 100_000),
    ...wake(10),
    answer(10.1, 100_400),
    ...wake(25.1),
    answer(25.2, 1_000, 100_700),
    ...wake(45.2),
    answer(45.3, 102_000),
  ])
  assert.equal(at(thin, 45.3 + 25), true, 'one expiry past the threshold is not enough')
  // A short miss already outvoted by longer survivals does not help pull the
  // threshold down: here only the 30-minute and 8-hour expiries back it.
  const outvotedMiss = sessionOf('retention-outvoted-miss', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(16.1),
    answer(16.2, 1_000, 100_400),
    ...wake(36.2),
    answer(36.3, 1_000, 101_400),
    ...wake(66.3),
    answer(66.4, 103_000),
    ...wake(546.4),
    answer(546.5, 103_500),
  ])
  assert.equal(at(outvotedMiss, 546.5 + 60), true, 'E6 is outvoted, so retention is about 8 hours, not 30 minutes')
  assert.equal(at(outvotedMiss, 546.5 + 500), false)
  // At the gap asked about, the direct evidence must agree: at 10 minutes two misses
  // (6 and 8) tie two later hits (30 and 300), so it stays warm.
  const tiedAtGap = sessionOf('retention-tied-at-gap', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(14.1),
    answer(14.2, 100_800),
    ...wake(44.2),
    answer(44.3, 1_000, 100_800),
    ...wake(284.3),
    answer(284.4, 103_000),
    ...wake(584.4),
    answer(584.5, 1_000, 103_000),
  ])
  assert.equal(at(tiedAtGap, 584.5 + 10), true, 'two misses against two hits at this gap')
  assert.equal(at(tiedAtGap, 584.5 + 60), false, 'past 30 minutes only the 300-minute hit is left against them')
  // One stray short miss plus an ordinary overnight expiry: the overnight one only
  // says the prefix is gone within 8 hours, so 30 minutes stays warm.
  const overnight = sessionOf('retention-overnight', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(486.1),
    answer(486.2, 100_800),
  ])
  assert.equal(at(overnight, 486.2 + 30), true, 'a single 6-minute miss must not set the threshold')
  assert.equal(at(overnight, 486.2 + 481), false)
  // Evidence belongs to its route only.
  assert.equal(at(sessionOf('retention-short-other', [answer(0, 100_000)]), 20), true)

  // Kept for 90 minutes, dropped after 200 and 210: warm up to the expiries, cold past them.
  const longTtl = sessionOf('retention-long', [
    answer(0, 100_000),
    ...wake(90),
    answer(90.1, 1_000, 99_500),
    ...wake(290.1),
    answer(290.2, 100_600),
    ...wake(500.2),
    answer(500.3, 101_000),
  ])
  assert.equal(at(longTtl, 500.3 + 80), true)
  assert.equal(at(longTtl, 500.3 + 150), true)
  assert.equal(at(longTtl, 500.3 + 215), false)

  // A long-retention route with many hits does not flip on a couple of stray misses,
  // whatever their order: the threshold that misjudges the fewest samples wins.
  const hits = (from, gaps) => {
    const rows = []
    let last = from
    for (const gap of gaps) {
      rows.push(...wake(last + gap), answer(last + gap + 0.1, 900, 100_000))
      last += gap + 0.1
    }
    return { rows, last }
  }
  const manyHits = hits(0.1, [60, 90, 120, 150, 180])
  const noisy = sessionOf('retention-noisy', [
    answer(0.1, 100_000),
    ...manyHits.rows,
    ...wake(manyHits.last + 6),
    answer(manyHits.last + 6.1, 100_900),
    ...wake(manyHits.last + 13.1),
    answer(manyHits.last + 13.2, 101_300),
  ])
  assert.equal(at(noisy, manyHits.last + 13.2 + 30), true, 'two newer misses must not void five longer hits')
  assert.equal(at(noisy, manyHits.last + 13.2 + 200), true)
  // ...and a short-retention route does not flip on one stray hit.
  const strayHit = sessionOf('retention-stray-hit', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(13.1),
    answer(13.2, 100_800),
    ...wake(21.2),
    answer(21.3, 101_200),
    ...wake(51.3),
    answer(51.4, 900, 101_000),
  ])
  assert.equal(at(strayHit, 51.4 + 10), false, 'one 30-minute hit must not outvote three short misses')
  // Evidence that splits evenly contradicts itself: a wrong "cold" busts a live
  // cache, a wrong "warm" only skips one cleanup, so a tie stays warm.
  const split = sessionOf('retention-split', [
    answer(0, 100_000),
    ...wake(8),
    answer(8.1, 100_400),
    ...wake(17.1),
    answer(17.2, 100_800),
    ...wake(37.2),
    answer(37.3, 1_000, 100_700),
    ...wake(67.3),
    answer(67.4, 1_000, 101_000),
  ])
  assert.equal(at(split, 67.4 + 10), true, 'two short misses and two long hits tie')
  // When newer, shorter expiries outnumber an older survival, the route changed.
  const changedPolicy = sessionOf('retention-policy', [
    answer(0, 100_000),
    ...wake(120),
    answer(120.1, 900, 99_800),
    ...wake(130.1),
    answer(130.2, 100_400),
    ...wake(142.2),
    answer(142.3, 100_800),
  ])
  assert.equal(at(changedPolicy, 142.3 + 60), false)

  // The gap ends at the step start: events written while the request streams (inbox
  // splices, job notices) must not stretch a 3-minute hit into a 9-minute survival.
  const streaming = sessionOf('retention-streaming', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(13.1),
    answer(13.2, 100_800),
    ['step/start', 16.2],
    ['agent/inbox/spliced', 22.2],
    answer(22.3, 1_000, 100_500),
  ])
  assert.equal(at(streaming, 22.3 + 8), false, 'a short hit must not count as a long survival')

  // A retried request or a changed prefix says nothing about retention.
  const retried = sessionOf('retention-retried', [
    answer(0, 100_000),
    ...wake(8),
    ['llm/retry', 8.05],
    ['llm/retry-started', 8.1],
    answer(8.2, 100_400),
    ...wake(18.2),
    ['assistant/attempt', 18.25],
    answer(18.3, 100_800),
  ])
  assert.equal(at(retried, 18.3 + 20), true)
  // A step that retried and then answered: its answer is not the second expiry.
  const retriedInStep = sessionOf('retention-retried-in-step', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(13.1),
    ['assistant/attempt', 13.15],
    answer(13.2, 100_800),
  ])
  assert.equal(at(retriedInStep, 13.2 + 8), true)
  const compacted = sessionOf('retention-compacted', [
    answer(0, 100_000),
    ['compaction/summary', 8],
    ...wake(8),
    answer(8.1, 30_000),
    ['compaction/prune', 16.1, { surfaceOp: { op: 'replace' } }],
    ...wake(16.1),
    answer(16.2, 30_400),
  ])
  assert.equal(at(compacted, 16.2 + 20), true)

  // Request headers: a resumed header with new tools, or a new series after tool
  // updates, may re-render the prefix; an identical resumed header does not.
  const header = (minutes, reason, tools, extra = {}) => ['request/header', minutes, { reason, header: { config: { model: 'm' }, tools }, ...extra }]
  const retooled = sessionOf('retention-retooled', [
    header(0, 'initial', ['a']),
    answer(0.1, 100_000),
    ...wake(9),
    header(9, 'resume', ['a', 'b'], { startsSeries: true }),
    answer(9.1, 100_400),
    ['developer/message', 9.2, { message: { content: [{ type: 'tool-addition', toolName: 'c' }] } }],
    answer(9.3, 100_600, 100_400),
    ...wake(19.3),
    header(19.3, 'resume', ['a', 'b'], { startsSeries: true }),
    answer(19.4, 100_900),
  ])
  assert.equal(at(retooled, 19.4 + 20), true)
  const sameHeader = sessionOf('retention-same-header', [
    header(0, 'initial', ['a']),
    answer(0.1, 100_000),
    ...wake(9),
    header(9, 'resume', ['a'], { startsSeries: true }),
    answer(9.1, 100_400),
    ...wake(19.1),
    header(19.1, 'resume', ['a'], { startsSeries: true }),
    answer(19.2, 100_800),
  ])
  assert.equal(at(sameHeader, 19.2 + 20), false)

  // A fork's first answer runs under its own cache key: never paired with the parent's.
  const forked = sessionOf('retention-forked', [
    answer(0, 100_000),
    ['session/end-seed', 0.5, { inherited: true }],
    ...wake(9),
    answer(9.1, 100_400),
    ['session/end-seed', 9.5, { inherited: true }],
    ...wake(19.1),
    answer(19.2, 100_800),
  ])
  assert.equal(at(forked, 19.2 + 20), true)

  // A reloaded Session (new object, same id) re-reads its log without double counting.
  const reloadRows = [answer(0, 100_000), ...wake(7), answer(7.1, 100_400)]
  assert.equal(at(sessionOf('retention-reload', reloadRows, { id: 'reload' }), 7.1 + 20), true)
  assert.equal(at(sessionOf('retention-reload', reloadRows, { id: 'reload' }), 7.1 + 20), true, 'the same expiry must count once')

  // An answer without a route yields no evidence and stays warm past the floor.
  const routeless = sessionOf('retention-routeless', [
    ['assistant/message', 0, { message: {}, usage: { inputTokens: 100_000 } }],
    ...wake(7),
    ['assistant/message', 7.1, { message: {}, usage: { inputTokens: 100_400 } }],
    ...wake(15.1),
    ['assistant/message', 15.2, { message: {}, usage: { inputTokens: 100_800 } }],
  ])
  assert.equal(at(routeless, 15.2 + 20), true)

  // A fork copies its parent's events (same times): the copied expiry counts once.
  const parentRows = [answer(0, 100_000), ...wake(7), answer(7.1, 100_400)]
  assert.equal(at(sessionOf('retention-fork-copy', parentRows, { id: 'parent' }), 7.1 + 20), true)
  const childRows = [...parentRows, ['session/end-seed', 7.2, { inherited: true }]]
  assert.equal(at(sessionOf('retention-fork-copy', childRows, { id: 'child' }), 7.1 + 20), true, 'a forked copy is not a second observation')
  const grandchildRows = [...childRows, ['session/end-seed', 7.3, { inherited: true }]]
  assert.equal(at(sessionOf('retention-fork-copy', grandchildRows, { id: 'grandchild' }), 7.1 + 20), true)

  // A failed request may have refreshed the cache: a pair across it is not evidence.
  // Two bridged "survivals" would otherwise tie the two real expiries and keep it warm.
  const failureRows = (provider, failure) => sessionOf(provider, [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(13.1),
    answer(13.2, 100_800),
    ...wake(20),
    ...failure(20),
    ['turn/end', 20.2, { reason: { kind: 'error' } }],
    ...wake(40),
    answer(40.1, 1_000, 100_700),
    ...wake(60),
    ...failure(60),
    ['turn/end', 60.2, { reason: { kind: 'error' } }],
    ...wake(80),
    answer(80.1, 1_000, 101_000),
  ])
  const failedStream = failureRows('retention-failed-stream', m => [['assistant/attempt', m + 0.1], ['step/end', m + 0.1]])
  assert.equal(at(failedStream, 80.1 + 8), false, 'answers after failed attempts must not count as survivals')
  const failedEarly = failureRows('retention-failed-early', m => [['step/end', m + 0.1]])
  assert.equal(at(failedEarly, 80.1 + 8), false, 'answers after steps that never answered must not count as survivals')
  // An interrupted answer's usage may be partial: it is neither evidence nor a pair end.
  const interrupted = sessionOf('retention-interrupted', [
    answer(0, 100_000),
    ...wake(6),
    answer(6.1, 100_400),
    ...wake(13.1),
    ['assistant/message', 13.2, { interrupted: true, usage: { inputTokens: 100_800 } }],
    ...wake(21.2),
    answer(21.3, 101_200),
  ])
  assert.equal(at(interrupted, 21.3 + 10), true, 'only one clean expiry remains')

  // Answers feed the shared evidence as they are written, even when no check ever
  // looks past the warm floor on that Session: another Session on the route learns.
  const writer = sessionOf('retention-shared', [
    answer(0, 100_000),
    ...wake(9),
    answer(9.1, 100_400),
    ...wake(19.1),
    answer(19.2, 100_800),
  ], { id: 'writer' })
  assert.equal(at(writer, 19.2 + 1), true, 'a check inside the floor is warm')
  const reader = sessionOf('retention-shared', [answer(30, 120_000)], { id: 'reader' })
  assert.equal(at(reader, 30 + 15), false, 'the writer Session already taught the route its retention')
  const hookWriter = sessionOf('retention-hook', [
    answer(0, 100_000),
    ...wake(9),
    answer(9.1, 100_400),
    ...wake(19.1),
    answer(19.2, 100_800),
  ], { id: 'hook-writer' })
  observeCacheRetention(hookWriter)
  assert.equal(at(sessionOf('retention-hook', [answer(30, 120_000)], { id: 'hook-reader' }), 30 + 15), false)

  // pi-ai leaves a zero cache read out, and so does a gateway that never reports
  // cache use: such misses count only on a route seen reporting cache reads.
  const silent = (minutes, inputTokens) => ['assistant/message', minutes, { usage: { inputTokens } }]
  const silentRows = [silent(0, 100_000), ...wake(6), silent(6.1, 100_400), ...wake(13.1), silent(13.2, 100_800)]
  assert.equal(at(sessionOf('retention-unreported', silentRows), 13.2 + 10), true, 'no cache-read count is not a miss')
  const reporting = sessionOf('retention-reporting', [...silentRows, ...wake(13.5), answer(13.6, 1_000, 100_800)])
  assert.equal(at(reporting, 13.6 + 10), false, 'the route reports cache reads, so a missing count is a zero')
  // A cache read dated in the future (the clock moved back) still shows the route
  // reports cache reads.
  observeCacheRetention(sessionOf('retention-reads-ahead', [answer(2_000, 1_000, 100_000)], { id: 'reads-ahead' }))
  assert.equal(at(sessionOf('retention-reads-ahead', silentRows, { id: 'reads-ahead-now' }), 13.2 + 10), false)
  // An answer dated in the future means the clock moved back: it is recent.
  assert.equal(at(sessionOf('retention-clock-back', [answer(10, 120_000)]), 9), true)

  // Samples dated in the future (the clock moved back since) do not count.
  const futureWriter = sessionOf('retention-clock', [
    answer(1_000, 100_000),
    ...wake(1_009),
    answer(1_009.1, 100_400),
    ...wake(1_019.1),
    answer(1_019.2, 100_800),
  ], { id: 'future-writer' })
  observeCacheRetention(futureWriter)
  assert.equal(at(sessionOf('retention-clock', [answer(30, 120_000)], { id: 'clock-reader' }), 30 + 15), true)
  assert.equal(at(sessionOf('retention-clock', [answer(1_030, 120_000)], { id: 'clock-reader-later' }), 1_030 + 15), false)

  // Evidence older than a day stops counting: the route is warm again until re-measured.
  assert.equal(at(sessionOf('retention-hook', [answer(25 * 60, 120_000)], { id: 'late-reader' }), 25 * 60 + 15), true)

  // A long log (past the first-scan window) whose older events are gone or unreadable
  // still yields the evidence in its recent window, and a check never throws.
  const recent = new Map([
    answer(0, 100_000), ['step/start', 9], answer(9.1, 100_400), ['step/start', 19.1], answer(19.2, 100_800),
  ].map(([type, minutes, data = {}], index) => [2_590 + index, {
    seq: 2_590 + index,
    type,
    time: t0 + Math.round(minutes * MIN),
    data: type === 'assistant/message' ? { message: { source: { provider: 'retention-long-log', model: 'm' } }, ...data } : data,
  }]))
  for (const [seq, event] of recent) {
    if (event.type !== 'assistant/message') continue
    noteSentRequest('long-log', { provider: 'retention-long-log', model: 'm', messages: Array.from({ length: seq - 2_589 }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] })) }, { now: event.time })
  }
  const longLog = {
    id: 'long-log',
    seq: 2_600,
    eventAt: seq => {
      if (recent.has(seq)) return recent.get(seq)
      if (seq < 2_590 && seq % 7 === 0) throw new Error('unreadable event')
      return undefined
    },
  }
  assert.doesNotThrow(() => at(longLog, 19.2 + 15))
  assert.equal(at(longLog, 19.2 + 15), false, 'two clean expiries in the recent window')

  // In-history routes append changed system prompts at the tail, which keeps the
  // prefix; a node-0 replacement does not.
  const appendedSystem = sessionOf('retention-system-append', [
    answer(0, 100_000),
    ...wake(6),
    ['system/message', 6, { surfaceOp: 'append' }],
    answer(6.1, 100_400),
    ...wake(13.1),
    ['system/message', 13.1, { surfaceOp: 'append' }],
    answer(13.2, 100_800),
  ])
  assert.equal(at(appendedSystem, 13.2 + 8), false)
  const replacedSystem = sessionOf('retention-system-replace', [
    answer(0, 100_000),
    ...wake(6),
    ['system/message', 6, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }],
    answer(6.1, 100_400),
    ...wake(13.1),
    ['system/message', 13.1, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }],
    answer(13.2, 100_800),
  ])
  assert.equal(at(replacedSystem, 13.2 + 8), true)

  // The log is read once: later answers extend the same Session's evidence.
  const growing = [answer(0, 100_000)]
  const source = { provider: 'retention-growing', model: 'm' }
  const live = {
    id: 'growing',
    get seq() { return growing.length },
    eventAt: seq => {
      const [type, minutes, data = {}] = growing[seq] ?? []
      if (type === undefined) return undefined
      return { seq, type, time: t0 + Math.round(minutes * MIN), data: type === 'assistant/message' ? { message: { source }, ...data } : data }
    },
  }
  const request = count => ({ provider: 'retention-growing', model: 'm', messages: Array.from({ length: count }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] })) })
  noteSentRequest('growing', request(1), { now: t0 })
  assert.equal(at(live, 20), true)
  growing.push(...wake(20), answer(20.1, 100_300), ...wake(45.1), answer(45.2, 100_600))
  noteSentRequest('growing', request(2), { now: t0 + 20.1 * MIN })
  noteSentRequest('growing', request(3), { now: t0 + 45.2 * MIN })
  assert.equal(at(live, 45.2 + 30), false)
})

test('requests seen by the last llm/stream listener and answers seen by the parts hook teach every Session on the route, unless a hook rewrote history', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const ctx = fakeContext()
  const home = mkdtempSync(join(tmpdir(), 'dsb-retention-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const rt = { ctx, home, config: {}, warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined, isBotSession: () => false, botOf: () => undefined, roomOf: () => undefined, selfOf: () => undefined, state: { bots: {}, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} } }
  installParts(rt)
  installUsage(rt)
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  // One Session on `provider`: each step's request goes out through the last
  // `llm/stream` listener, then DSH writes the answer (log first, then observers).
  const run = (id, provider, steps) => {
    const events = []
    const session = { id, get seq() { return events.length }, eventAt: seq => events[seq] }
    const write = (type, data = {}) => {
      events.push({ seq: events.length, type, time: Date.now(), data })
      for (const listener of written) listener(session, events.at(-1))
    }
    const history = []
    for (const [minutes, inputTokens, rewrite] of steps) {
      t.mock.timers.setTime(t0 + minutes * MIN)
      if (history.length > 0) write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      const messages = rewrite ? [{ role: 'user', content: [{ type: 'text', text: 'request 0, read again' }] }, ...history.slice(1)] : [...history]
      sent({ provider, model: 'm', sessionId: id, messages }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      write('assistant/message', { message: { source: { provider, model: 'm' } }, usage: { inputTokens, cacheReadTokens: 0 } })
    }
  }
  const later = provider => ({ id: `${provider}-reader`, seq: 1, eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 120_000 } } } : undefined) })

  // Two misses after unchanged prefixes: no check ever ran on the writer, yet another
  // Session on the route now counts as cold.
  run('hook-writer', 'retention-wired', [[0, 100_000], [9, 100_400], [19.1, 100_800]])
  assert.equal(isSessionPrefixWarm(later('retention-wired'), { now: t0 + 45 * MIN }), false)

  // The same misses, but the second request's history was rewritten on the way out
  // (an image reading that changed): that miss is not an expiry.
  run('hook-rewritten', 'retention-rewritten', [[0, 100_000], [9, 100_400], [19.1, 100_800, true]])
  assert.equal(isSessionPrefixWarm(later('retention-rewritten'), { now: t0 + 45 * MIN }), true)
})

test('calibratedRetainTokens keeps the retained tail proportional to the window and scales via usage deltas without overhead distortion', () => {
  const meter = { estimateMessage: m => Math.ceil((m.content?.[0]?.text?.length ?? 0) / 4) }

  // 1) Accurate 1:1 meter with large fixed system+tools overhead (55k):
  //    deltaReal = 155k - 55k = 100k, deltaHeuristic = 100k -> scale MUST stay 1.0 (no overhead distortion!).
  const accurateEvents = [
    { seq: 0, type: 'assistant/message', time: Date.now() - 60_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 55_000 } } },
    { seq: 1, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'X'.repeat(400_000) }] } } },
    { seq: 2, type: 'assistant/message', time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 1_000, cacheReadTokens: 154_000 } } },
  ]
  const accurateSession = {
    seq: accurateEvents.length,
    surface: { nodes: [0, 1, 2] },
    eventAt: seq => accurateEvents[seq],
    deriveEventMessage: ev => ev.data.message,
  }
  const accurateRetain = calibratedRetainTokens({
    usable: 196_608,
    check: 157_286,
    session: accurateSession,
    meter,
  })
  assert.equal(accurateRetain, Math.floor(196_608 * 0.16), 'fixed system+tools overhead must not shrink an accurate 16% tail')

  // Small/medium windows (100k) keep the ~16% verbatim tail without over-shrinking.
  assert.equal(calibratedRetainTokens({ usable: 96_000, check: 76_800 }), Math.floor(96_000 * 0.16))

  // 2) Dense tokenizer (2x real tokens per heuristic token):
  //    deltaReal = 135k - 55k = 80k, deltaHeuristic = 40k -> scale = 0.5 -> ~15.7k heuristic tokens (~31.4k real).
  const denseEvents = [
    { seq: 0, type: 'assistant/message', time: Date.now() - 60_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 55_000 } } },
    { seq: 1, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: '中'.repeat(160_000) }] } } },
    { seq: 2, type: 'assistant/message', time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 1_000, cacheReadTokens: 134_000 } } },
  ]
  const denseSession = {
    seq: denseEvents.length,
    surface: { nodes: [0, 1, 2] },
    eventAt: seq => denseEvents[seq],
    deriveEventMessage: ev => ev.data.message,
  }
  const scaled = calibratedRetainTokens({
    usable: 196_608,
    check: 157_286,
    session: denseSession,
    meter,
  })
  assert.equal(scaled, Math.floor(Math.floor(196_608 * 0.16) * 0.5), `expected 2x dense retainTokens at half the 16% tail, got ${scaled}`)

  // 3) The tail grows with the window instead of a fixed cap (1M-class models keep ~16%).
  assert.equal(calibratedRetainTokens({ usable: 400_000, check: 320_000 }), 64_000)
  assert.equal(calibratedRetainTokens({ usable: 984_000, check: 787_200 }), Math.floor(984_000 * 0.16))
  // An explicit low check line caps the tail at 35% of it, as before.
  assert.equal(calibratedRetainTokens({ usable: 400_000, check: 100_000 }), 35_000)
  // An explicit caller cap still applies.
  assert.equal(calibratedRetainTokens({ usable: 400_000, check: 320_000, maxRetainTokens: 20_000 }), 20_000)
  // Without a measurable window there is no tail budget.
  assert.equal(calibratedRetainTokens({}), 0)
})

test('images idle offload preserves warm KV prefix below high warm thresholds and offloads once cold', async t => {
  const ctx = fakeContext()
  const appended = []
  let flushed = 0
  ctx.sessions = {
    messageProjections: [{ type: 'image/offload' }],
    flush: async () => { flushed += 1 },
  }
  const now = Date.now()
  let lastUsageTime = now - 20_000 // warm (20s ago)
  let source = { provider: 'img-unknown-ttl', model: 'm' }
  const makeImageEvent = seq => ({
    seq,
    type: 'user/message',
    data: {
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: `img-${seq}` } }],
    },
  })
  const events = [
    makeImageEvent(0),
    makeImageEvent(1),
    makeImageEvent(2),
    makeImageEvent(3),
    makeImageEvent(4),
    {
      seq: 5,
      type: 'assistant/message',
      get time() { return lastUsageTime },
      data: { get message() { return { source } }, usage: { inputTokens: 500, cacheReadTokens: 120_000 } },
    },
    { seq: 6, type: 'turn/end', data: { reason: { kind: 'stop' } } },
  ]
  const session = {
    id: 'bot-warm-img',
    seq: events.length,
    surface: { nodes: [0, 1, 2, 3, 4, 5] },
    eventAt: seq => events[seq],
    deriveEventMessage: ev => ev.data,
    append(type, data) { appended.push({ type, data }) },
  }
  const rt = {
    ctx,
    config: {},
    home: mkdtempSync(join(tmpdir(), 'dsb-img-warm-')),
    readOnly: () => undefined,
    isBotSession: () => true,
    contextRuntime: {
      measure: () => ({ workingTokens: 90_000 }), // 57% of check=157k (> 50% cold ratio, < 90% warm ratio)
      linesForSession: async () => ({ check: 157_000, hard: 186_000, usable: 196_000 }),
    },
    warn: () => {},
  }
  t.after(() => { ctx.dispose(); rmSync(rt.home, { recursive: true, force: true }) })
  installImages(rt)
  const agent = { id: 'bot-warm-img', status: 'idle', session }

  // Warm cache: 5 images and 57% pressure must NOT mutate history and bust 120k warm prefix.
  await ctx.emit('agent/status', { agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(appended.length, 0, 'warm session must not offload images at 50% pressure / 5 images')

  // Idle 10m on a route never seen dropping a prefix (e.g. DeepSeek keeps it for hours):
  // still warm, so the offload must not bust a cache that would still hit.
  lastUsageTime = now - 10 * 60_000
  await ctx.emit('agent/status', { agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(appended.length, 0, 'an unknown-retention route stays warm past 5 minutes')

  // Cold cache (idle 10m on a route seen dropping prefixes after 6m): offload now runs
  // cleanly with zero extra cache miss.
  seedExpiredRoute('img-short-ttl', 6 * 60_000)
  source = { provider: 'img-short-ttl', model: 'm' }
  await ctx.emit('agent/status', { agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(appended.length, 1, 'cold session should offload images once cache has expired')
  assert.equal(appended[0].type, 'image/offload')
  assert.equal(flushed, 1)
})

test('llm-pi-ai/request-headers attaches hashed session affinity headers without overriding explicit user headers', () => {
  const headerListeners = []
  const ctx = {
    on(name, listener) { if (name === 'llm-pi-ai/request-headers') headerListeners.push(listener) },
    llm: {},
  }
  installChatGPT({ ctx }, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  const listener = headerListeners.find(fn => fn.name === 'sessionAffinityHeaders')
  assert.ok(listener, 'sessionAffinityHeaders must register on llm-pi-ai/request-headers')

  // 1. Pre-hashed cache key passes through unchanged into x-session-affinity & x-session-id.
  const hashed = stableCacheKey('session', 'bot-1')
  const h1 = new Headers()
  const out1 = listener({ provider: 'custom', model: 'm1', sessionId: hashed }, h1, () => h1)
  assert.equal(out1.get('x-session-affinity'), hashed)
  assert.equal(out1.get('x-session-id'), hashed)

  // 2. Raw session id (including lookalikes shaped like `h:...:hex` not issued by stableCacheKey)
  //    is always one-way hashed so raw IDs never leak on the wire.
  const h2 = new Headers()
  listener({ provider: 'custom', model: 'm1', sessionId: 'raw-secret-session-42' }, h2, () => h2)
  assert.equal(h2.get('x-session-affinity'), stableCacheKey('session', 'raw-secret-session-42'))
  assert.equal(h2.get('x-session-id'), stableCacheKey('session', 'raw-secret-session-42'))
  assert.equal(h2.get('x-session-affinity')?.includes('raw-secret-session-42'), false)

  const lookalike = 'h:session:deadbeef0123456789'
  const h2b = new Headers()
  listener({ provider: 'custom', model: 'm1', sessionId: lookalike }, h2b, () => h2b)
  assert.notEqual(h2b.get('x-session-affinity'), lookalike, 'unissued lookalike IDs must still be hashed')
  assert.equal(h2b.get('x-session-affinity'), stableCacheKey('session', lookalike))

  // 3. User-configured explicit headers always take precedence.
  const h3 = new Headers({ 'x-session-affinity': 'user-custom-affinity' })
  listener({ provider: 'custom', model: 'm1', sessionId: hashed }, h3, () => h3)
  assert.equal(h3.get('x-session-affinity'), 'user-custom-affinity')
  assert.equal(h3.get('x-session-id'), hashed)

  // 4. Requests without a sessionId leave headers untouched.
  const h4 = new Headers()
  listener({ provider: 'custom', model: 'm1' }, h4, () => h4)
  assert.equal(h4.has('x-session-affinity'), false)
  assert.equal(h4.has('x-session-id'), false)
})

test('createSystemPromptPinner never pins security/computer-use sections, explicit clears, or unexpanded {{template}} sections', () => {
  const agent = {
    session: {
      seq: 2,
      surface: { nodes: [0, 1] },
      eventAt: seq => (seq === 0
        ? { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } }
        : { type: 'assistant/message', time: Date.now() - 10_000, data: { usage: { inputTokens: 800, cacheReadTokens: 80_000 } } }),
    },
  }
  const pinner = createSystemPromptPinner({ getEpoch: () => 0 })

  // Baseline includes computer-use:ds-bot (security/permission), a templated plugin section
  // with `{{pluginVar}}`, and a literal plugin section (`interpolate: false`).
  pinner.stabilize(agent, 's-sec', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'computer-use:ds-bot', text: 'Computer Use: FULL CONTROL granted.' },
      { name: 'plugin:templated', text: 'Hello {{pluginVar}}' },
      { name: 'plugin:literal', text: 'Literal plugin rules', interpolate: false },
    ],
    contexts: [],
  })

  // 1) Downgrading computer-use:ds-bot to view-only or off (`text: ''`) MUST update node 0 immediately!
  const viewOnly = pinner.stabilize(agent, 's-sec', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'computer-use:ds-bot', text: 'Computer Use: VIEW ONLY.' },
      { name: 'plugin:templated', text: 'Hello {{pluginVar}}' },
      { name: 'plugin:literal', text: 'Literal plugin rules', interpolate: false },
    ],
    contexts: [],
  })
  assert.equal(viewOnly.sections.find(s => s.name === 'computer-use:ds-bot').text, 'Computer Use: VIEW ONLY.')

  const turnedOff = pinner.stabilize(agent, 's-sec', {
    sections: [
      { name: 'deployment:persona-prefix', text: 'Model A' },
      { name: 'computer-use:ds-bot', text: '' },
      // Entering Plan Mode adds DSH's real `plan:policy` section mid-session:
      // MUST enter surface node 0 directly (never deferred to runtime-context!).
      { name: 'plan:policy', text: 'Plan mode active: read-only, do not execute commands or modify files.' },
      // Unloading templated plugin removes its section AND variables: MUST NOT be re-inserted!
      // Explicitly clearing literal plugin (`text: ''`) MUST clear node 0 immediately!
      { name: 'plugin:literal', text: '', interpolate: false },
    ],
    contexts: [],
  })
  assert.equal(turnedOff.sections.find(s => s.name === 'computer-use:ds-bot').text, '')
  assert.equal(
    turnedOff.sections.find(s => s.name === 'plan:policy')?.text,
    'Plan mode active: read-only, do not execute commands or modify files.',
    'plan:policy must reach node 0 directly on entering Plan Mode',
  )
  assert.equal(turnedOff.contexts.some(c => c.name === 'deferred-section:plan:policy'), false)
  assert.equal(turnedOff.sections.find(s => s.name === 'plugin:templated'), undefined, 'templated {{var}} section must never be re-inserted after plugin unload')
  assert.equal(turnedOff.sections.find(s => s.name === 'plugin:literal').text, '', 'explicit empty clear must retire pinned literal section immediately')
})

test('calibratedRetainTokens ignores usage spans crossed or followed by real DSH header/prune/summary mutations', () => {
  const meter = { estimateMessage: m => Math.ceil((m.content?.[0]?.text?.length ?? 0) / 4) }

  // 1) Intervening request/header between two usage snapshots -> not comparable -> stays 16k.
  const headerEvents = [
    { seq: 0, type: 'assistant/message', time: Date.now() - 60_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 55_000 } } },
    { seq: 1, type: 'request/header', data: { reason: 'model-switch' } },
    { seq: 2, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: '中'.repeat(160_000) }] } } },
    { seq: 3, type: 'assistant/message', time: Date.now(), data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 1_000, cacheReadTokens: 134_000 } } },
  ]
  const headerSession = {
    seq: headerEvents.length,
    surface: { nodes: [0, 2, 3] },
    eventAt: seq => headerEvents[seq],
    deriveEventMessage: ev => ev.data.message,
  }
  const fullTail = Math.floor(196_608 * 0.16)
  assert.equal(calibratedRetainTokens({ usable: 196_608, check: 157_286, session: headerSession, meter }), fullTail)

  // 2) Real DSH `compaction/prune` (`surfaceOp: { op: 'replace' }`) occurring AFTER the latest usage
  //    record shrinks the surface messages below what `lastPrompt` measured -> MUST keep the full budget!
  const postPruneEvents = [
    { seq: 0, type: 'assistant/message', time: Date.now() - 60_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 55_000 } } },
    { seq: 1, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'X'.repeat(160_000) }] } } },
    { seq: 2, type: 'assistant/message', time: Date.now() - 5_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '' }] }, usage: { inputTokens: 1_000, cacheReadTokens: 134_000 } } },
    { seq: 3, type: 'compaction/prune', surfaceOp: { op: 'replace' }, data: {} },
  ]
  const postPruneSession = {
    seq: postPruneEvents.length,
    surface: { nodes: [0, 1, 2] },
    eventAt: seq => postPruneEvents[seq],
    deriveEventMessage: ev => ev.data.message,
  }
  assert.equal(
    calibratedRetainTokens({ usable: 196_608, check: 157_286, session: postPruneSession, meter }),
    fullTail,
    'post-usage compaction/prune must invalidate density calibration and keep the full budget',
  )
})
