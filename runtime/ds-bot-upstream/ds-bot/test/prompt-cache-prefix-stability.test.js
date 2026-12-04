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
import { isPrefixReusableCompaction, markPrefixReusableCompaction } from '../src/host/cache-prefix.js'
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
