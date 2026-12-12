import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isModernToolRegistry,
  lookupExecutableTool,
  resolveExecutionDefinition,
} from '../src/host/dsh-tools-compat.js'
import { install as installSteer } from '../src/host/steer.js'
import { install as installSecrets } from '../src/host/secrets.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { CodeModeExecutor } from '../src/host/code-mode.js'
import { knownFailure } from '../src/client/diagnostics.js'
import { createAutoSearchProvider } from '../web-search.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RETRY_FALLBACK } from '../src/host/provider-schema.js'
import { assembleLlmStream, install as installModels } from '../src/host/models.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { officeProvider } from '../src/host/office-skills.js'
import { fakeContext } from './fake-ctx.js'

test('resolveExecutionDefinition uses exec.definition on 0.2.3 without falling back to live registry', async () => {
  const agent = { id: 'a1' }
  const v022 = {
    schemas: () => [{ name: 'bash' }],
    executable: (name) => (name === 'bash' ? { name: 'bash', from: 'executable' } : undefined),
    get: (name) => ({ name, from: 'get' }),
  }
  assert.equal(isModernToolRegistry(v022), false)
  assert.deepEqual(resolveExecutionDefinition(v022, { name: 'bash', agent }), { name: 'bash', from: 'executable' })

  const directDef = { name: 'bash', from: 'exec.definition' }
  const v023 = {
    getAll: () => [directDef],
    get: (name) => (name === 'bash' ? directDef : undefined),
  }
  assert.equal(isModernToolRegistry(v023), true)
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: directDef }), directDef)
  // Missing or undefined exec.definition on 0.2.3 must stay undefined so DSH rejects unknown/replaced tools.
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent }), undefined)
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: undefined }), undefined)
  // Stale exec.definition after replacement or unload must also return undefined.
  const staleDef = { name: 'bash', from: 'stale-before-reload' }
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: staleDef }), undefined)
  const throwing023 = { getAll: () => [], get: () => { throw new Error('TOOL_REGISTRY_UNAVAILABLE') } }
  assert.equal(resolveExecutionDefinition(throwing023, { name: 'bash', agent, definition: directDef }), undefined)
  // Direct 0.2.3 executions carry both callId and rootCallId (rootCallId = input.rootCallId ?? callId)
  // with no `parent`; they must validate against the selected root via tools.get(), never tools.registered().
  const shadowedRoot023 = {
    getAll: () => [{ name: 'bash', from: 'root-shadow' }],
    get: () => ({ name: 'bash', from: 'root-shadow' }),
    registered: (name) => (name === 'bash' ? directDef : undefined),
  }
  assert.equal(resolveExecutionDefinition(shadowedRoot023, {
    name: 'bash',
    agent,
    callId: 'c-1',
    rootCallId: 'c-1',
    definition: directDef,
  }), undefined)
  // Nested PTC calls (exec.parent !== undefined) validate identity via tools.registered()
  // because tools.get() only exposes run_code under a PTC root.
  const ptc023 = {
    getAll: () => [{ name: 'run_code' }],
    get: (name) => (name === 'run_code' ? { name: 'run_code' } : undefined),
    registered: (name) => (name === 'bash' ? directDef : undefined),
  }
  const parentExec = { name: 'run_code', callId: 'rc-1', rootCallId: 'rc-1' }
  assert.equal(resolveExecutionDefinition(ptc023, {
    name: 'bash',
    agent,
    callId: 'c-2',
    rootCallId: 'rc-1',
    parent: parentExec,
    definition: directDef,
  }), directDef)
  assert.equal(resolveExecutionDefinition(ptc023, {
    name: 'bash',
    agent,
    callId: 'c-3',
    rootCallId: 'rc-1',
    parent: parentExec,
    definition: staleDef,
  }), undefined)

  // End-to-end check on steerShellExecute: neither an absent exec.definition nor a stale
  // exec.definition replaced in the live 0.2.3 registry may execute before DSH's dispatch check.
  let replacementRan = false
  let staleRan = false
  let forwarded = 0
  const ctx = fakeContext({
    services: {
      jobs: { list: () => [], on: () => () => {} },
    },
  })
  const liveReplacement = {
    name: 'bash',
    output: { render: () => [{ type: 'text', text: '[still running after 1ms; moved to background job j1]' }] },
    execute: async () => { replacementRan = true; return 'ran' },
  }
  const staleCaptured = {
    name: 'bash',
    output: { render: () => [{ type: 'text', text: '[still running after 1ms; moved to background job j2]' }] },
    execute: async () => { staleRan = true; return 'ran-stale' },
  }
  ctx.tools = {
    getAll: () => [liveReplacement],
    get: () => liveReplacement,
  }
  const rt = {
    ctx,
    installed: true,
    state: { bots: { bot1: { id: 'bot1' } } },
    selfOf: () => 'bot1',
    botOf: () => ({ id: 'bot1' }),
    isBotSession: () => true,
    chatOwners: new Map([['bot1', 'bot1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    warn: () => {},
  }
  installSteer(rt)
  let steerHandler
  const liveAgent = {
    id: 'bot1',
    session: { id: 'bot1' },
    ctx: {
      on: (event, fn) => {
        if (event === 'tools/execute') steerHandler = fn
        return () => {}
      },
    },
  }
  rt.shadowShells(liveAgent)
  assert.equal(typeof steerHandler, 'function')
  await steerHandler(
    { name: 'bash', arguments: { command: 'echo hi' }, agent: liveAgent, callId: 'c1', signal: new AbortController().signal },
    async () => { forwarded += 1; return 'dsh-rejected' },
  )
  await steerHandler(
    { name: 'bash', arguments: { command: 'echo hi' }, agent: liveAgent, callId: 'c2', definition: staleCaptured, signal: new AbortController().signal },
    async () => { forwarded += 1; return 'dsh-rejected-stale' },
  )
  assert.equal(replacementRan, false)
  assert.equal(staleRan, false)
  assert.equal(forwarded, 2)
  ctx.dispose()
})

test('web-search-auto uses authorizeAccount headers, calls reject() once on 401 without blacklisting re-sign-in, and recovers after revocation', async () => {
  const route = {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    api: 'anthropic-messages',
    baseURL: 'https://api.deepseek.com/anthropic',
    account: true,
    headers: {},
  }
  const seenHeaders = []
  let rejected = 0
  let tokenState = 'expired'
  const provider401 = createAutoSearchProvider({
    route: () => route,
    resolveKey: async () => undefined,
    authorizeAccount: async () => {
      if (tokenState === 'expired') {
        return {
          headers: { authorization: 'Bearer mock-expired' },
          reject: async () => { rejected += 1; tokenState = 'signed-out' },
        }
      }
      if (tokenState === 'fresh') {
        return { headers: { authorization: 'Bearer mock-fresh' }, revoked: null }
      }
      return undefined
    },
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers)
      if (init.headers.authorization === 'Bearer mock-fresh') {
        return new Response(JSON.stringify({
          results: [{ title: 'Re-signed', url: 'https://example.com/resigned', snippet: 'ok' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 })
    },
    webFetch: async () => ({
      url: 'https://www.bing.com/search',
      statusCode: 200,
      body: { kind: 'html', content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/a">A</a></h2><p>alpha</p></li></ol>' },
      truncated: false,
    }),
  })
  const fallbackRes = await provider401.search({ query: 'hello', maxResults: 3 })
  assert.equal(rejected, 1)
  assert.equal(seenHeaders.length, 1)
  assert.equal(seenHeaders[0]?.authorization, 'Bearer mock-expired')
  assert.ok(fallbackRes.sources.length >= 1)

  // After signing back in, the same native endpoint must work immediately without a 30-minute cooldown.
  tokenState = 'fresh'
  const afterResign = await provider401.search({ query: 'hello', maxResults: 3 })
  assert.equal(seenHeaders.length, 2)
  assert.equal(afterResign.sources[0]?.url, 'https://example.com/resigned')

  // Revocation during sign-out must NOT cache a 30-minute denied cooldown on the endpoint:
  // after signing back in, the next search must immediately succeed natively on the same endpoint.
  const revoke = new AbortController()
  let signedInAgain = false
  const providerRevoked = createAutoSearchProvider({
    route: () => route,
    resolveKey: async () => undefined,
    authorizeAccount: async () => (signedInAgain
      ? { headers: { authorization: 'Bearer ds-account-fresh' } }
      : { headers: { authorization: 'Bearer ds-account-revoked' }, revoked: revoke.signal }),
    fetch: async (_url, init) => {
      if (!signedInAgain) {
        revoke.abort(new Error('signed out'))
        assert.equal(init.signal.aborted, true)
        throw init.signal.reason
      }
      assert.equal(init.headers.authorization, 'Bearer ds-account-fresh')
      return new Response(JSON.stringify({
        results: [{ title: 'Fresh', url: 'https://example.com/fresh', snippet: 'after sign-in' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    webFetch: async () => ({
      url: 'https://www.bing.com/search',
      statusCode: 200,
      body: { kind: 'html', content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/b">B</a></h2><p>beta</p></li></ol>' },
      truncated: false,
    }),
  }, { fallback: false })
  await assert.rejects(
    providerRevoked.search({ query: 'hello', maxResults: 3 }),
    /sign-in was revoked/,
  )
  signedInAgain = true
  const recovered = await providerRevoked.search({ query: 'hello', maxResults: 3 })
  assert.equal(recovered.sources[0]?.url, 'https://example.com/fresh')
})

test('INVALID_TOOL_ARGUMENTS is included in retry fallback, triggers single-tool retry hint, and retries in assembleLlmStream', async () => {
  assert.ok(RETRY_FALLBACK.codes.includes('INVALID_TOOL_ARGUMENTS'))

  const contexts = new Map()
  let attempts = 0
  const fakeLlm = {
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    async *stream() {
      attempts += 1
      if (attempts === 1) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'bad json' } } }
        return
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = fakeContext({
    services: {
      systemPrompt: { context: (entry) => { contexts.set(entry.name, entry); return () => {} } },
      llm: fakeLlm,
    },
  })
  let reqErrorHandler
  const prevOn = ctx.on
  ctx.on = (event, fn, opts) => {
    if (event === 'agent/request-error') reqErrorHandler = fn
    return prevOn.call(ctx, event, fn, opts)
  }
  const rt = {
    ctx,
    state: { bots: {} },
    isBotSession: id => id === 'bot-1',
    warn: () => {},
  }
  installModels(rt)
  const signal = new AbortController().signal
  const decided = await reqErrorHandler({
    agent: { id: 'bot-1' },
    turn: 1,
    step: 1,
    signal,
    failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid JSON arguments' },
    retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
  }, async () => undefined)
  assert.deepEqual(decided, { kind: 'retry' })
  const hint = contexts.get('ds-bot:single-tool-retry')?.text({ agent: { id: 'bot-1' }, signal })
  assert.match(hint ?? '', /call at most one tool/)

  const assembled = await assembleLlmStream(ctx, { provider: 'mock', model: 'm', messages: [] }, { backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } })
  assert.equal(attempts, 2)
  assert.equal(assembled.finish.kind, 'stop')
  ctx.dispose()
})

test('extra-folders omits working_directory prose when 0.2.3 tool registry does not serve it', () => {
  const ctx = fakeContext()
  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'edit' }, { name: 'apply_patch' }]
  delete ctx.tools.schemas
  const rt = {
    ctx,
    selfOf: () => 'bot-1',
    botOf: () => ({ id: 'bot-1', extraDirs: ['/tmp/extra-a'] }),
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    teamFolder: () => undefined,
    load: async () => {},
  }
  installExtraFolders(rt)
  const section = ctx.sections.get('bot-extra-folders')
  const textWithout = section.text({ agent: { id: 'bot-1' } })
  assert.doesNotMatch(textWithout, /working_directory/)

  ctx.tools.getAll = () => []
  const textEmpty = section.text({ agent: { id: 'bot-1' } })
  assert.doesNotMatch(textEmpty, /working_directory/)

  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'working_directory' }]
  const textWith = section.text({ agent: { id: 'bot-1' } })
  assert.match(textWith, /working_directory can take this conversation/)
  ctx.dispose()
})

test('prompt and office skills name both document_* and office_* tools', async () => {
  const ctx = fakeContext()
  installPrompt({
    ctx,
    selfOf: id => id,
    botOf: id => (id === 'worker' ? { name: 'Dev' } : undefined),
    roomOf: () => undefined,
    isMain: () => false,
  })
  const rules = ctx.sections.get('bot-team-rules').text({ agent: { id: 'worker' } })
  assert.match(rules, /document_render/)
  assert.match(rules, /office_render/)
  ctx.dispose()

  const provider = officeProvider()
  const [officeSkill] = (await provider.list()).filter(s => s.name === 'office')
  const loaded = await provider.get(officeSkill)
  assert.match(loaded.content, /`document_render`/)
  assert.match(loaded.content, /`document_convert`/)
  assert.match(loaded.content, /`document_recalculate`/)
  assert.match(loaded.content, /`office_render`/)
})

test('lookupExecutableTool honors toolStep on DSH 0.2.3, vault_shell works on 0.2.3, and code-mode fails closed without 0.2.2 toolSet API', async (t) => {
  const agent = { id: 'g-b1', session: { id: 'g-b1' } }
  const nativeName = process.platform === 'win32' ? 'pwsh' : 'bash'
  const shellDef = { name: nativeName, from: 'live-shell' }
  const replacedShellDef = { name: nativeName, from: 'replaced-after-step' }
  const readDef = { name: 'read', from: 'live-read' }
  const shadowedDef = { name: 'grep', from: 'shadowed-grep' }
  const nonProgramDef = { name: 'custom_non_program', from: 'custom' }
  const makeToolStep = (defs) => {
    const map = new Map(defs.map(d => [d.name, d]))
    return { declares: def => map.get(def.name) === def }
  }

  // 1. Unit checks for lookupExecutableTool across 0.2.2, 0.2.3 direct (with & without toolStep),
  // 0.2.3 nested PTC (with & without private registered()), and throwing registries.
  const v022 = {
    definitions: () => [shellDef, readDef, shadowedDef],
    executable: (name) => (name === nativeName ? shellDef : name === 'read' ? readDef : undefined),
  }
  assert.equal(lookupExecutableTool(v022, nativeName, { agent }), shellDef)
  assert.equal(lookupExecutableTool(v022, 'grep', { agent }), undefined)

  const v023Direct = {
    getAll: () => [shellDef, readDef, shadowedDef, nonProgramDef],
    get: (name) => (name === nativeName ? shellDef : name === 'read' ? readDef : name === 'custom_non_program' ? nonProgramDef : undefined),
    registered: (name) => (name === 'grep' ? shadowedDef : undefined),
  }
  // Direct call outside a model step (toolStep omitted) resolves live selected root.
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c1', rootCallId: 'c1' }), shellDef)
  assert.equal(lookupExecutableTool(v023Direct, 'grep', { agent, callId: 'c2', rootCallId: 'c2' }), undefined)
  // Direct call inside a model step honors exec.toolStep.declares(live): admitted passes; added/replaced after capture fails closed.
  const stepWithShell = makeToolStep([shellDef, readDef])
  const stepWithoutShell = makeToolStep([readDef])
  const stepWithOldShell = makeToolStep([replacedShellDef])
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c1s', rootCallId: 'c1s', toolStep: stepWithShell }), shellDef)
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c2s', rootCallId: 'c2s', toolStep: stepWithoutShell }), undefined)
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c3s', rootCallId: 'c3s', toolStep: stepWithOldShell }), undefined)
  // Nested PTC call checks private registered() when present and fails closed when absent.
  assert.equal(lookupExecutableTool(v023Direct, 'grep', { agent, callId: 'c3', rootCallId: 'rc1', parent: Symbol('ptc') }), shadowedDef)
  const v023NoRegistered = { getAll: () => [{ name: 'run_code' }], get: () => undefined }
  assert.equal(lookupExecutableTool(v023NoRegistered, nativeName, { agent, callId: 'c4', rootCallId: 'rc1', parent: Symbol('ptc') }), undefined)
  assert.equal(lookupExecutableTool({ get: () => { throw new Error('UNAVAILABLE') } }, nativeName, { agent }), undefined)

  // 2. CodeModeExecutor.prototype.programToolSet when input.toolSet is omitted:
  // - DSH 0.2.2 (`definitions` + `executable`) filters admitted program tools normally.
  const fakeCodeMode022 = { ctx: { tools: v022 }, filterTools: undefined }
  const set022 = CodeModeExecutor.prototype.programToolSet.call(fakeCodeMode022, { agent }, { hybrid: true })
  assert.deepEqual([...set022.view(agent).keys()], [nativeName, 'read'])
  assert.equal(set022.view({ id: 'other' }).size, 0)
  // - DSH 0.2.3 (no `definitions`/`executable`, PTC/composable root): fails closed (empty Map, no TypeError)
  //   instead of approximating program bindings from `tools.getAll()`.
  const ptcRoot023 = {
    getAll: () => [{ name: 'run_code' }],
    get: (name) => (name === 'run_code' ? { name: 'run_code' } : undefined),
  }
  const fakeCodeMode023 = { ctx: { tools: ptcRoot023 }, filterTools: undefined }
  const set023 = CodeModeExecutor.prototype.programToolSet.call(fakeCodeMode023, { agent }, { hybrid: true })
  assert.equal(set023.view(agent).size, 0)
  // - Explicit input.toolSet still works regardless of registry shape.
  const explicitSet = CodeModeExecutor.prototype.programToolSet.call(
    fakeCodeMode023,
    { agent, toolSet: { view: () => new Map([[nativeName, shellDef], ['custom_non_program', nonProgramDef]]) } },
    { hybrid: true },
  )
  assert.deepEqual([...explicitSet.view(agent).keys()], [nativeName])

  // 3. End-to-end vault_shell execution on a 0.2.3 registry (no tools.executable), verifying toolStep enforcement.
  const home = mkdtempSync(join(tmpdir(), 'dsb-023-vault-shell-'))
  let shellAvailable = true
  let executedSpec
  const ctx = fakeContext({
    services: {
      shell: {
        resolve: spec => spec,
        execute: async (spec) => {
          executedSpec = spec
          return { result: async () => ({ stdout: { text: 'ok-023' }, stderr: { text: '' }, timedOut: false, exitCode: 0 }) }
        },
      },
      workingDirectory: { ensure: async () => home },
      shellEnv: { collect: () => ({}) },
    },
  })
  ctx.tools = {
    getAll: () => (shellAvailable ? [shellDef] : []),
    get: (name) => (shellAvailable && name === nativeName ? shellDef : undefined),
  }
  const rt = {
    ctx,
    home,
    state: { bots: { b1: { id: 'b1', name: 'Worker' } }, rooms: { r1: { id: 'r1', members: ['b1'] } } },
    teamTools: [],
    groupOwners: new Map([['g-b1', { roomId: 'r1', botId: 'b1' }]]),
    chatOwners: new Map(),
    taskOwners: new Map(),
    selfOf: id => (id === 'g-b1' ? 'b1' : id),
    botOf: id => (id === 'b1' ? { id: 'b1', name: 'Worker' } : undefined),
    roomOf: id => (id === 'r1' ? { id: 'r1', members: ['b1'] } : undefined),
    isMain: () => false,
    isBotSession: () => true,
    isLocalAgentSession: () => false,
    readOnly: () => undefined,
    warn: () => {},
    onLoad: () => {},
    save: async () => {},
  }
  installSecrets(rt)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const vaultShell = rt.teamTools.find(tool => tool.name === 'vault_shell')
  assert.ok(vaultShell, 'vault_shell tool must be registered')
  const signal = new AbortController().signal
  const okOut = await vaultShell.execute(
    { command: 'echo hi', description: 'Check 0.2.3 vault shell' },
    { agent, callId: 'c-ok', rootCallId: 'c-ok', toolStep: stepWithShell, signal },
  )
  assert.match(okOut, /ok-023/)
  assert.equal(executedSpec.command, 'echo hi')

  // Live shell added after step capture (not in exec.toolStep) must be rejected in the same step.
  await assert.rejects(
    () => vaultShell.execute(
      { command: 'echo late', description: 'Check step snapshot rejection' },
      { agent, callId: 'c-late', rootCallId: 'c-late', toolStep: stepWithoutShell, signal },
    ),
    /The shell is unavailable in this session\./,
  )

  shellAvailable = false
  await assert.rejects(
    () => vaultShell.execute(
      { command: 'echo hi', description: 'Check masked 0.2.3 vault shell' },
      { agent, callId: 'c-no', rootCallId: 'c-no', toolStep: stepWithShell, signal },
    ),
    /The shell is unavailable in this session\./,
  )
})

test('INVALID_TOOL_ARGUMENTS aligns with MALFORMED_RESPONSE in diagnostics and dsh-adapter transient retry', async (t) => {
  assert.equal(knownFailure('INVALID_TOOL_ARGUMENTS'), knownFailure('MALFORMED_RESPONSE'))
  assert.ok(knownFailure('INVALID_TOOL_ARGUMENTS'))

  const home = mkdtempSync(join(tmpdir(), 'dsb-023-transient-'))
  const followups = []
  const agent = {
    id: 'sess-child',
    status: 'idle',
    session: { id: 'sess-child', snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: {},
    followup: (msg, opts) => followups.push({ msg, opts }),
    cancel: () => {},
  }
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') return { get: id => (id === agent.id ? agent : undefined), list: () => [agent] }
      return undefined
    },
  }
  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    coordinationTransientRetryBackoffMs: 5,
    resolveAgent: async id => (id === agent.id ? agent : undefined),
    botOf: id => (id === 'botB' ? { id: 'botB', name: 'Builder' } : undefined),
  }
  installCoordDb(rt)
  installAdapter(rt)
  t.after(() => {
    while (cleanups.length > 0) cleanups.pop()()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const { work } = rt.coordDb.createWork({
    botId: 'botB',
    kind: 'task',
    sessionId: 'sess-child',
    priority: 'interactive',
  })
  rt.coordDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: 'Do work',
    payload: { text: 'Do work' },
    wake: true,
  })
  await rt.kickScheduler({ workId: work.workId })
  assert.equal(followups.length, 1)
  rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: followups[0].msg.source })
  rt.notifyTurnLifecycle({
    type: 'turn/failed',
    sessionId: 'sess-child',
    turn: 1,
    reasonKind: 'error',
    failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid JSON arguments' },
    text: '',
    hadUserMessage: true,
    toolCount: 0,
  })
  const paused = rt.coordDb.getWork(work.workId)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseReason, 'transient_failure_retry')
  const deadline = Date.now() + 1500
  while (Date.now() < deadline && followups.length < 2) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(followups.length, 2, 'INVALID_TOOL_ARGUMENTS should trigger a transient retry wakeup in dsh-adapter')
})
