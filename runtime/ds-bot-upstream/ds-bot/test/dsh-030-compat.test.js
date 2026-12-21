// Pure compatibility tests for DeepSeek Harness (DSH) 0.3.0-rc.2 changes while
// preserving full backward compatibility with DSH 0.2.2-rc.5.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { classify, isComputerTool, PROVIDERS } from '../src/host/computer/catalog.js'
import { prepareComputerHelper, resolveHelperDirectory } from '../src/host/computer/mac-helper.js'
import { isProtectedApp } from '../src/host/computer/index.js'
import { install as installDeepseekServices } from '../src/host/deepseek-services.js'
import { install as installMessageFeedback } from '../src/host/message-feedback.js'
import { install as installModels } from '../src/host/models.js'
import { install as installUsage } from '../src/host/usage.js'
import { hasSingleSkillDshOffice, officeProvider } from '../src/host/office-skills.js'
import { resolveExecutionDefinition, sameToolDefinition } from '../src/host/dsh-tools-compat.js'
import { isOverloadFailure, normalizeFailureCode } from '../src/host/overload.js'
import { isCorruptSessionError } from '../src/host/session-log-repair.js'
import { install as installResume } from '../src/host/resume.js'
import { geminiLevelsOf } from '../src/host/provider-schema.js'
import { DEFAULT_PROGRAM_TOOLS, isProgramTool } from '../src/host/code-mode/sdk-gen.js'
import { preparationStep, selectedSpeechProvider, speechCatalog, transcribeWave } from '../src/client/speech.js'
import { DSH_CONVERSATION_CSS, DSH_SHELL_CSS } from '../src/client/styles-dsh.js'
import { createSessionStatusSource } from '../src/client/host-service.js'
import { makeTailContext } from '../src/client/request-registry.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN_DIR, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// --- 1. Computer Use 0.3.0-rc.2 catalog, helper, consent & provider mount ---

test('catalog classifies DSH 0.3.0 CUA methods, unified useSystemInput, and cua_run_code', () => {
  assert.deepEqual(classify('cua', { method: 'getActionSchema', params: {} }), {
    provider: PROVIDERS.cua, kind: 'observe', method: 'getActionSchema',
  })
  assert.deepEqual(classify('cua', { method: 'toggleMouse', params: {} }), {
    provider: PROVIDERS.cua, kind: 'background', method: 'toggleMouse',
  })
  assert.deepEqual(classify('cua', { method: 'mouseMove', params: {} }), {
    provider: PROVIDERS.cua, kind: 'background', method: 'mouseMove',
  })
  for (const method of ['click', 'scroll', 'drag', 'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'mouseMove', 'toggleMouse']) {
    assert.equal(
      classify('cua', { method, params: { useSystemInput: true } }).kind,
      'foreground',
      `cua.${method} with useSystemInput: true must classify as foreground`,
    )
  }
  assert.equal(classify('cua', { method: 'mouseMove', params: { useSystemPointer: true } }).kind, 'foreground')
  assert.equal(isComputerTool('cua_run_code'), true)
  assert.deepEqual(classify('cua_run_code', { code: 'await cua.listApps()' }), {
    provider: PROVIDERS.cua, kind: 'observe', method: 'runCode',
  })
})

test('mac-helper resolves DSH 0.3.0 dsh-cua-macos first and falls back to 0.2.2 dsh-experimental-cua-macos', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-mac-helper-030-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bundle = 'c'.repeat(64)
  const exeRel = join('DSH Computer Use.app', 'Contents', 'MacOS', 'dsh-cua-native')
  const runtimeDir = join(root, 'DS Bot.app', 'Contents', 'Resources')
  const dir030 = join(runtimeDir, 'app.asar.unpacked', 'node_modules', '@deepseek-ai', 'dsh-cua-macos', 'native', 'bin', 'darwin-arm64')
  mkdirSync(dirname(join(dir030, bundle, exeRel)), { recursive: true })
  writeFileSync(join(dir030, bundle, exeRel), 'helper-030')
  writeFileSync(join(dir030, 'current.json'), JSON.stringify({ bundle }))

  assert.equal(resolveHelperDirectory({ runtimeDir, arch: 'arm64' }), dir030)
  const out = await prepareComputerHelper({
    runtimeDir,
    home: join(root, 'support'),
    arch: 'arm64',
    copy: (from, to) => cpSync(from, to, { recursive: true }),
    verify: () => {},
  })
  assert.equal(readFileSync(out, 'utf8'), 'helper-030')
})

const TEST_TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: '', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('computer host intercepts DSH 0.3.0 cua-system-input and 0.2.2 cua-mouse-control, mounts 0.3.0 packages with blockSystemInput:false, and gates cua_run_code', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cua-030-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEST_TEAM))
  const ctx = fakeContext()
  const mountedConfigs = []
  const services = {
    computerUse: { providerName: undefined },
    agents: { list: () => [] },
    loader: {
      import: async (name) => {
        if (name === '@deepseek-ai/dsh-experimental-cua-macos' || name === '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native') {
          throw Object.assign(new Error(`Cannot find package '${name}'`), { code: 'ERR_MODULE_NOT_FOUND' })
        }
        return { name }
      },
    },
  }
  ctx.get = name => services[name]
  ctx.plugin = (plugin, config) => {
    mountedConfigs.push({ name: plugin?.name, config })
    services.computerUse.providerName = 'dsh-cua'
    return { await: async () => {}, dispose: async () => { services.computerUse.providerName = undefined } }
  }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const expectedPkg = process.platform === 'darwin'
    ? '@deepseek-ai/dsh-cua-macos'
    : (process.platform === 'win32' ? '@deepseek-ai/dsh-cua-windows' : undefined)
  if (!expectedPkg) {
    // Linux has no self-mounted native CUA package; simulate an upstream DSH 0.3.0 provider
    // so consent interception and cua_run_code governance are verified across all platforms.
    services.computerUse.providerName = 'dsh-cua'
  }
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  if (expectedPkg) {
    assert.equal(mountedConfigs[0]?.name, expectedPkg)
    assert.deepEqual(mountedConfigs[0]?.config, { agentPreset: false, blockSystemInput: false })
  }

  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const askInput = (sessionId, id) => consent({
    agent: { id: sessionId, session: { id: sessionId } },
    questions: [{
      id,
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
    }],
  }, async () => 'passed-through')

  // Default Bot level is background -> denies both cua-system-input and cua-mouse-control.
  assert.deepEqual(await askInput('w1', 'cua-system-input'), { answers: [{ id: 'cua-system-input', selected: ['Deny'] }] })
  assert.deepEqual(await askInput('w1', 'cua-mouse-control'), { answers: [{ id: 'cua-mouse-control', selected: ['Deny'] }] })
  // Foreground Bot approves both, preserving each question's id.
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  assert.deepEqual(await askInput('w1', 'cua-system-input'), { answers: [{ id: 'cua-system-input', selected: ['Allow for this session'] }] })
  assert.deepEqual(await askInput('w1', 'cua-mouse-control'), { answers: [{ id: 'cua-mouse-control', selected: ['Allow for this session'] }] })
  // Plain sessions pass through untouched.
  assert.equal(await askInput('plain', 'cua-system-input'), 'passed-through')

  // cua_run_code is gated by Bot level (allowed at view+, denied at off).
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const runGate = (sessionId, name, args = {}) => gate({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, async () => 'allowed')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  assert.equal((await runGate('w1', 'cua_run_code', { code: 'cua.listApps()' })).kind, 'deny')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(await runGate('w1', 'cua_run_code', { code: 'cua.listApps()' }), 'allowed')
  assert.equal((await runGate('w1', 'cua', { method: 'click', params: { useSystemInput: true } })).kind, 'deny')
})

test('shared dsh-cua fails closed if DSH unloads its provider while DS Bot is enabled', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cua-shared-gone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEST_TEAM))
  const ctx = fakeContext()
  const services = {
    computerUse: { providerName: 'dsh-cua' },
    agents: { list: () => [] },
    loader: { import: async name => ({ name }) },
  }
  ctx.get = name => services[name]
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })

  // Nested `cua` inside `cua_run_code` sharing the same callId never evicts outer `inFlight` abort tracking,
  // and mid-run unload of shared `dsh-cua` immediately reconciles providerStatus to `error` & aborts running calls.
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  let outerSignalAborted = false
  let releaseOuter
  const outerDone = new Promise(resolve => { releaseOuter = resolve })
  const outerExec = {
    name: 'cua_run_code',
    callId: 'shared-call-1',
    arguments: { code: 'await cua.getState()' },
    agent: { id: 'w1', session: { id: 'w1' } },
  }
  const innerExec = {
    name: 'cua',
    callId: 'shared-call-1',
    arguments: { method: 'getState', params: {} },
    agent: { id: 'w1', session: { id: 'w1' } },
  }
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const outerRun = track(outerExec, async () => {
    outerExec.signal.addEventListener('abort', () => { outerSignalAborted = true }, { once: true })
    await track(innerExec, async () => ({ isError: false, content: [] }))
    await outerDone
    return { isError: false, content: [] }
  })
  await new Promise(resolve => setTimeout(resolve, 10))

  services.computerUse.providerName = undefined
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const result = await gate({ name: 'cua', arguments: { method: 'getCapabilities', params: {} }, agent: { id: 'w1' }, callId: 'c1' }, async () => 'allowed')
  assert.equal(result.kind, 'deny')
  assert.match(result.reason, /no longer running/i)
  assert.equal(rt.computerStatus().state, 'error', 'reconciles shared dsh-cua unload out of ready state')
  assert.equal(outerSignalAborted, true, 'aborting outer cua_run_code still fires after nested cua with same callId completed')
  releaseOuter()
  await outerRun

  // When computer use is disabled, Bot `cua-app-access` consent denies instead of leaking to DSH UI.
  await rt.computerEndpoint('set-enabled', { enabled: false })
  let leakedToNext = false
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const disabledConsent = await consent(
    {
      agent: { id: 'w1', session: { id: 'w1' } },
      questions: [{ id: 'cua-app-access', options: [{ label: 'Allow' }, { label: 'Deny' }] }],
    },
    () => { leakedToNext = true; return 'next' },
  )
  assert.equal(leakedToNext, false, 'disabled computer use must not leak Bot cua-app-access to next()')
  assert.equal(disabledConsent?.answers?.[0]?.selected?.[0], 'Deny')
})

// --- 2. DeepSeek Services ASR adoption & Speech 0.3.0-rc.2 ---

test('deepseek-services adopts upstream DSH 0.3.0 deepseek-asr provider without collision', async () => {
  let registerCalls = 0
  let preparation = { phase: 'ready' }
  const speechToText = {
    register() { registerCalls += 1; throw new Error('Speech provider already registered: deepseek-asr') },
    snapshot: () => ({
      providers: [{ id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation }],
      selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    }),
  }
  const ctx = {
    get: name => ({
      credentials: { describe: async () => ({ configured: false, writable: true }) },
      settings: { describe: () => [] },
      launchEnvironment: { get: () => undefined },
      speechToText,
    })[name],
    llm: { listConfigurableProviders: () => [] },
    on: () => () => {},
    effect: fn => fn(),
    inject: (_deps, fn) => fn({ effect: run => run() }),
  }
  const rt = { ctx, state: { prefs: {} }, teamTools: [], warn: () => {}, load: async () => {}, save: async () => {} }
  installDeepseekServices(rt)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(registerCalls, 0, 'must not call register() when upstream deepseek-asr is already present')
  const readyStatus = await rt.servicesStatus()
  assert.equal(readyStatus.speech.registered, true)
  assert.equal(readyStatus.speech.source, 'upstream')
  assert.equal(readyStatus.speech.configured, true, 'upstream ready via DeepSeek account counts as configured')
  assert.equal(readyStatus.speech.ready, true)
  assert.equal(readyStatus.speech.reason, undefined)

  // Turning DeepSeek dictation off keeps ready=true (so Settings can re-enable it) while fail-closing transcription.
  rt.state.prefs.deepseekServices = { asr: false }
  const disabledStatus = await rt.servicesStatus()
  assert.equal(disabledStatus.speech.enabled, false)
  assert.equal(disabledStatus.speech.ready, true, 'ready stays true when upstream is ready so ServicesForm can re-enable')
  assert.equal(rt.isDeepseekAsrDisabled(), true, 'upstream deepseek-asr is blocked when prefs.asr === false')
  rt.state.prefs.deepseekServices = {}

  preparation = { phase: 'unavailable', reason: 'sign-in-required' }
  const unavailableStatus = await rt.servicesStatus()
  assert.equal(unavailableStatus.speech.registered, true)
  assert.equal(unavailableStatus.speech.ready, false)
  assert.match(unavailableStatus.speech.reason, /sign-in|API key/i)

  preparation = { phase: 'failed', message: 'endpoint invalid' }
  const failedStatus = await rt.servicesStatus()
  assert.equal(failedStatus.speech.ready, false)
  assert.equal(failedStatus.speech.reason, 'endpoint invalid')
})

test('speech preparationStep terminates on unavailable and transcribeWave omits DSH 0.3.0 selection.mode', async () => {
  const unavailableCatalog = {
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'unavailable', reason: 'sign-in-required' } }],
    selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    maxAudioBytes: 1000,
    maxDurationSeconds: 30,
  }
  assert.deepEqual(preparationStep(unavailableCatalog), {
    state: 'done',
    failed: false,
    reason: 'sign-in-required',
  })

  let sent
  const speech = { transcribe: async req => { sent = req; return { ok: true, value: { text: 'ok' } } } }
  const readyAutoCatalog = {
    ...unavailableCatalog,
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }],
  }
  assert.equal(await transcribeWave(speech, readyAutoCatalog, new Uint8Array([1, 2, 3])), 'ok')
  assert.deepEqual(sent, { audioBase64: 'AQID', providerId: 'deepseek-asr', language: 'auto' })
  assert.equal('mode' in sent, false)

  // Null/empty providerId from auto mode with no provider is omitted rather than forwarded as null.
  await transcribeWave(speech, { ...readyAutoCatalog, selection: { mode: 'auto', providerId: null, language: '' } }, new Uint8Array([1, 2, 3]))
  assert.deepEqual(sent, { audioBase64: 'AQID' })

  // allowDeepseekAsr: false fails closed even when upstream deepseek-asr is selected.
  await assert.rejects(
    () => transcribeWave(speech, readyAutoCatalog, new Uint8Array([1, 2, 3]), undefined, { allowDeepseekAsr: false }),
    /DeepSeek speech recognition is off/,
  )

  // allowDeepseekAsr: false under DSH 0.3.0 `{ mode: 'auto', providerId: null }`:
  // selects an available non-deepseek-asr provider explicitly, or refuses when none is usable.
  let autoCalls = 0
  let lastAutoReq = null
  const autoSpeech = {
    transcribe: async (req) => {
      autoCalls += 1
      lastAutoReq = req
      return { ok: true, value: { text: 'local ok' } }
    },
  }
  const autoWithLocal = {
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'unavailable', reason: 'sign-in-required' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
    selection: { mode: 'auto', providerId: null, language: 'zh' },
    maxAudioBytes: 1000,
    maxDurationSeconds: 30,
  }
  assert.equal(
    await transcribeWave(autoSpeech, autoWithLocal, new Uint8Array([1, 2, 3]), undefined, { allowDeepseekAsr: false }),
    'local ok',
  )
  assert.equal(autoCalls, 1)
  assert.deepEqual(lastAutoReq, { audioBase64: 'AQID', providerId: 'sensevoice', language: 'zh' })

  for (const [label, providers] of [
    ['only-deepseek', [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }]],
    ['unprepared-local', [{ id: 'deepseek-asr', preparation: { phase: 'unavailable' } }, { id: 'sensevoice', preparation: { phase: 'unprepared' } }]],
    ['empty-providers', []],
  ]) {
    await assert.rejects(
      () => transcribeWave(
        autoSpeech,
        { providers, selection: { mode: 'auto', providerId: null, language: 'auto' }, maxAudioBytes: 1000, maxDurationSeconds: 30 },
        new Uint8Array([1, 2, 3]),
        undefined,
        { allowDeepseekAsr: false },
      ),
      err => err?.kind === 'service' && /DeepSeek speech recognition is off/.test(err.message),
      `${label}: must fail closed when no usable non-deepseek-asr provider exists`,
    )
  }
  assert.equal(autoCalls, 1, 'refused auto transcriptions must never invoke speech.transcribe')
})

test('host channel speech-transcribe fails closed on empty/whitespace/null/auto/catalog-error when deepseek-asr is disabled', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-channel-asr-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEST_TEAM, prefs: { deepseekServices: { asr: false } } }))
  const ctx = fakeContext()
  let catalogResult = () => ({
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }],
    selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    maxAudioBytes: 1000,
    maxDurationSeconds: 30,
  })
  const transcribed = []
  const speechToText = {
    register() { throw new Error('already registered') },
    snapshot: () => ({
      providers: [{ id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } }],
      selection: { mode: 'auto', providerId: 'deepseek-asr', language: 'auto' },
    }),
  }
  const speechController = {
    catalog: async () => catalogResult(),
    transcribe: async (req) => {
      transcribed.push(req)
      return { text: 'transcribed' }
    },
  }
  const baseGet = ctx.get
  ctx.get = key => {
    if (key === 'speechController') return speechController
    if (key === 'speechToText') return speechToText
    return baseGet?.(key)
  }
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return origRegister(options) }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(rt.isDeepseekAsrDisabled(), true, 'precondition: upstream deepseek-asr is disabled by prefs.asr === false')

  const postTranscribe = async (payload) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'speech-transcribe', payload }),
    }))
    return res.json()
  }

  // Empty, whitespace, null, non-string, omitted, and padded deepseek-asr must all fail closed.
  for (const providerId of ['', '   ', null, 123, undefined, 'deepseek-asr', ' deepseek-asr ']) {
    const res = await postTranscribe({ audioBase64: 'AQID', ...(providerId === undefined ? {} : { providerId }) })
    assert.equal(res.ok, false, `providerId=${JSON.stringify(providerId)} must be refused`)
    assert.equal(res.error?.code, 'bot/refused')
  }

  // DSH 0.3.0 auto mode with providerId: null and no usable non-deepseek-asr alternative fails closed.
  catalogResult = () => ({
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice', preparation: { phase: 'unprepared' } },
    ],
    selection: { mode: 'auto', providerId: null, language: 'auto' },
  })
  for (const payload of [
    { audioBase64: 'AQID' },
    { audioBase64: 'AQID', providerId: '' },
    { audioBase64: 'AQID', providerId: '   ' },
    { audioBase64: 'AQID', providerId: null },
  ]) {
    const res = await postTranscribe(payload)
    assert.equal(res.ok, false, `auto/null without usable fallback must be refused for ${JSON.stringify(payload)}`)
    assert.equal(res.error?.code, 'bot/refused')
  }

  // Catalog failure (thrown rejection or `{ ok: false }`) must also fail closed.
  catalogResult = () => { throw new Error('catalog boom') }
  let res = await postTranscribe({ audioBase64: 'AQID' })
  assert.equal(res.ok, false)
  assert.equal(res.error?.code, 'bot/refused')

  catalogResult = () => ({ ok: false, error: { message: 'unavailable' } })
  res = await postTranscribe({ audioBase64: 'AQID', providerId: '' })
  assert.equal(res.ok, false)
  assert.equal(res.error?.code, 'bot/refused')

  assert.equal(transcribed.length, 0, 'none of the refused requests may reach speechController.transcribe')

  // When auto/null has a concrete usable non-deepseek-asr provider, write it back onto req.providerId.
  catalogResult = () => ({
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'unavailable' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
    selection: { mode: 'auto', providerId: null, language: 'auto' },
  })
  res = await postTranscribe({ audioBase64: 'AQID', providerId: '   ', language: ' zh ' })
  assert.equal(res.ok, true)
  assert.deepEqual(transcribed.at(-1), { audioBase64: 'AQID', providerId: 'sensevoice', language: 'zh' })

  // Explicit non-deepseek-asr providerId (with surrounding spaces) passes through trimmed.
  res = await postTranscribe({ audioBase64: 'AQID', providerId: ' sensevoice ' })
  assert.equal(res.ok, true)
  assert.deepEqual(transcribed.at(-1), { audioBase64: 'AQID', providerId: 'sensevoice' })
})

// --- 3. Plugin-mode CSS & pendingInteractions bridge ---

test('styles-dsh selectors match BOTH DSH 0.2.2 flat DOM and DSH 0.3.0 [data-slot-item] DOM without nested :has', () => {
  const css = `${DSH_SHELL_CSS}\n${DSH_CONVERSATION_CSS}`
  assert.doesNotMatch(css, /:has\([^)]*:has\(/, 'CSS Level 4 forbids nested :has()')
  assert.doesNotMatch(css, />:is\([^)]*\[data-slot-item\]>/, 'must not combine child combinator with :is([data-slot-item]>...)')

  const dom = new JSDOM(`<!doctype html><body>
    <div id="v022">
      <div class="bt-settings-icon"><div data-slot="settings.section.icon"><svg id="svg2"></svg></div></div>
      <div class="bt-dsh-section"><div data-slot="s"><div><h2 id="h2a2">Title</h2></div></div></div>
      <div class="bt-dsh-item" data-item="appearance"><div data-slot="i"><div id="item2" class="bt-set-row"><span id="first2">x</span></div></div></div>
      <div data-composer-card id="card2">
        <div data-slot="conversation.input.attachments"><div id="rail2" class="x_rail"></div></div>
        <div data-input-scroll id="scroll2"></div>
      </div>
    </div>
    <div id="v030">
      <div class="bt-settings-icon"><div data-slot="settings.section.icon"><div data-slot-item><svg id="svg3"></svg></div></div></div>
      <div class="bt-dsh-section"><div data-slot="s"><div data-slot-item><div><h2 id="h2a3">Title</h2></div></div></div></div>
      <div class="bt-dsh-item" data-item="appearance"><div data-slot="i"><div data-slot-item><div id="item3" class="bt-set-row"><span id="first3">x</span></div></div></div></div>
      <div data-composer-card id="card3">
        <div data-slot="conversation.input.attachments"><div data-slot-item><div id="rail3" class="x_rail"></div></div></div>
        <div data-input-scroll id="scroll3"></div>
      </div>
    </div>
  </body>`)
  const doc = dom.window.document

  const iconSel = '.bt-settings-icon>[data-slot="settings.section.icon"]>svg,.bt-settings-icon>[data-slot="settings.section.icon"]>[data-slot-item]>svg'
  assert.ok(css.includes(iconSel))
  assert.equal(doc.querySelector('#v022').querySelector(iconSel)?.id, 'svg2')
  assert.equal(doc.querySelector('#v030').querySelector(iconSel)?.id, 'svg3')

  const headingSel = '.bt-dsh-section>[data-slot]>:not([data-slot-item])>h2:first-child,.bt-dsh-section>[data-slot]>[data-slot-item]>*>h2:first-child,.bt-dsh-section>[data-slot]>:not([data-slot-item])>:first-child>h2:first-child,.bt-dsh-section>[data-slot]>[data-slot-item]>*>:first-child>h2:first-child'
  assert.ok(css.includes(headingSel))
  assert.equal(doc.querySelector('#v022').querySelector(headingSel)?.id, 'h2a2')
  assert.equal(doc.querySelector('#v030').querySelector(headingSel)?.id, 'h2a3')

  const rowSel = '.bt-dsh-item>[data-slot]>.bt-set-row,.bt-dsh-item>[data-slot]>[data-slot-item]>.bt-set-row'
  assert.ok(css.includes(rowSel))
  assert.equal(doc.querySelector('#v022').querySelector(rowSel)?.id, 'item2')
  assert.equal(doc.querySelector('#v030').querySelector(rowSel)?.id, 'item3')

  const appearanceSel = '.bt-dsh-item[data-item=appearance]>[data-slot]>:not([data-slot-item])>:first-child,.bt-dsh-item[data-item=appearance]>[data-slot]>[data-slot-item]>*>:first-child'
  assert.ok(css.includes(appearanceSel))
  assert.equal(doc.querySelector('#v022').querySelector(appearanceSel)?.id, 'first2')
  assert.equal(doc.querySelector('#v030').querySelector(appearanceSel)?.id, 'first3')

  const railSel = '[data-composer-card]>[data-slot="conversation.input.attachments"]>[class*="_rail"],[data-composer-card]>[data-slot="conversation.input.attachments"]>[data-slot-item]>[class*="_rail"]'
  assert.ok(css.includes(railSel))
  assert.equal(doc.querySelector('#v022').querySelector(railSel)?.id, 'rail2')
  assert.equal(doc.querySelector('#v030').querySelector(railSel)?.id, 'rail3')
})

test('createSessionStatusSource merges DSH 0.3.0 dotted uiSession.pendingInteractions and makeTailContext exposes usePendingInteractions', () => {
  const statusListeners = new Set()
  const pendingListeners = new Set()
  let statusMap = new Map([['s1', { running: true }]])
  let pendingMap = new Map()
  const statusObservable = {
    getSnapshot: () => statusMap,
    subscribe: fn => { statusListeners.add(fn); return () => statusListeners.delete(fn) },
  }
  const pendingObservable = {
    getSnapshot: () => pendingMap,
    subscribe: fn => { pendingListeners.add(fn); return () => pendingListeners.delete(fn) },
  }
  const ctx = {
    uiSession: {},
    reflect: { props: { 'uiSession.sessionStatus': true, 'uiSession.pendingInteractions': true } },
    inject: (deps, run) => {
      const scope = {
        'uiSession.sessionStatus': statusObservable,
        'uiSession.pendingInteractions': pendingObservable,
        effect: fn => fn(),
      }
      run(scope)
      return { dispose: () => {} }
    },
  }
  const bridge = createSessionStatusSource(ctx)
  // Empty pendingInteractions returns the upstream status map directly (zero copy).
  assert.equal(bridge.source.getSnapshot(), statusMap)

  const approval = { kind: 'approval', id: 'apv-1', toolName: 'bash', command: 'ls', answer: () => {} }
  let updates = 0
  bridge.source.subscribe(() => { updates += 1 })
  pendingMap = new Map([['s1', approval]])
  for (const fn of pendingListeners) fn()

  assert.equal(updates, 1)
  assert.equal(bridge.source.getSnapshot().get('s1')?.running, true)
  assert.equal(bridge.source.getSnapshot().get('s1')?.pendingInteraction, approval)
  assert.equal(bridge.pendingInteractions.getSnapshot().get('s1'), approval)

  // makeTailContext always exposes use.pendingInteractions (and defaults to safe empty-map hook).
  const tailCtx = makeTailContext({
    sessionId: 's1',
    hooks: {
      usePendingInteractions: sel => sel(bridge.pendingInteractions.getSnapshot()),
    },
  })
  assert.equal(tailCtx.use.pendingInteractions(map => map.get('s1')), approval)
  const fallbackCtx = makeTailContext({ sessionId: 's1' })
  assert.equal(fallbackCtx.use.pendingInteractions(map => map.get('s1')), undefined)
  bridge.dispose()
})

// --- 4. Host projection cache API & code-mode document_render ---

test('models.js and usage.js prefer DSH 0.3.0 sessionProjections.getProjectionsFromCache over cachedSnapshot', async (t) => {
  const calls = []
  const disposers = []
  const sessionListEntry = { header: { id: 's-cached', createdAt: 1000 }, persisted: true, live: false }
  let selectModelCalls = 0
  const ctx = {
    sessions: { get: () => undefined, list: () => [] },
    sessionController: { selectModel: async () => { selectModelCalls += 1 } },
    get: name => ({
      sessions: { get: () => undefined, list: () => [] },
      sessionQuery: { listSessions: async () => [sessionListEntry] },
      sessionPersistence: {
        list: async () => [sessionListEntry],
      },
      sessionProjections: {
        summaryKeys: () => ['sessionListMetadata'],
        getProjectionsFromCache: (header, keys) => {
          calls.push({ api: 'getProjectionsFromCache', id: header.id, keys })
          return {
            asOfSeq: 5,
            values: {
              modelSelection: { next: { provider: 'deepseek-official', model: 'deepseek-chat' } },
              sessionListMetadata: { lastPromptAt: 2000, blank: false },
            },
          }
        },
      },
      sessionProjectionCache: {
        cachedSnapshot: () => {
          calls.push({ api: 'cachedSnapshot' })
          throw new Error('should not call legacy cachedSnapshot when getProjectionsFromCache exists')
        },
      },
      llm: { listProviders: () => [{ id: 'deepseek-official' }], listModels: async () => [{ id: 'deepseek-chat' }], listConfigurableProviders: () => [] },
    })[name],
    on: () => () => {},
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    state: {
      bots: {},
      rooms: {},
      sessionModelSelections: { 's-cached': { provider: 'deepseek-official', model: 'deepseek-chat' } },
      prefs: {},
    },
    warn: () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
  }
  installModels(rt)
  await rt.selectSessionModel('s-cached', { provider: 'deepseek-official', model: 'deepseek-chat' })
  assert.equal(selectModelCalls, 0, 'cold session matching getProjectionsFromCache skips selectModel')
  assert.ok(
    calls.some(c => c.api === 'getProjectionsFromCache' && c.id === 's-cached' && c.keys?.includes('modelSelection')),
    `expected models.js to call getProjectionsFromCache, got ${JSON.stringify(calls)}`,
  )

  const home = mkdtempSync(join(tmpdir(), 'dsb-usage-030-'))
  t.after(async () => {
    for (const dispose of disposers.splice(0).reverse()) await dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })
  const usageRt = {
    ...rt,
    home,
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    isBotSession: () => false,
    isTeamSession: () => false,
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
  }
  installUsage(usageRt)
  await usageRt.usageView({ refresh: true })
  assert.ok(
    calls.some(c => c.api === 'getProjectionsFromCache' && c.id === 's-cached' && c.keys?.includes('sessionListMetadata')),
    `expected usage.js to call getProjectionsFromCache, got ${JSON.stringify(calls)}`,
  )
  assert.equal(calls.some(c => c.api === 'cachedSnapshot'), false)
})

test('code-mode includes DSH 0.3.0 document_* tools alongside 0.2.2 office_* tools', () => {
  assert.equal(DEFAULT_PROGRAM_TOOLS.has('document_render'), true)
  assert.equal(DEFAULT_PROGRAM_TOOLS.has('document_convert'), true)
  assert.equal(DEFAULT_PROGRAM_TOOLS.has('document_recalculate'), true)
  assert.equal(DEFAULT_PROGRAM_TOOLS.has('office_render'), true)
  assert.equal(isProgramTool('document_convert', 'script'), true)
  assert.equal(isProgramTool('document_recalculate', 'script'), true)
  assert.equal(isProgramTool('document_custom', 'script'), true)
})

// --- 5. Pass-2 Deep Pitfalls (Office single-skill, CUA held-inputs/HarnessError/Windows,
//        origin-wrapped tools, HTTP 413/IMAGE_REQUEST_TOO_LARGE, feedback rejections,
//        voice auto-selection, DOM factory/footer selectors, settings group slots) ---

test('office-skills demotes DS Bot office router below rank 600 on DSH 0.3.0 single-skill office layout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-office-030-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 0.3.0 layout: only assets/office/SKILL.md, no office-docx
  const pkg030 = join(dir, 'v030', 'package.json')
  mkdirSync(join(dir, 'v030', 'assets', 'office'), { recursive: true })
  writeFileSync(pkg030, '{}')
  writeFileSync(join(dir, 'v030', 'assets', 'office', 'SKILL.md'), '---\nname: office\ndescription: x\n---\nbody')
  assert.equal(hasSingleSkillDshOffice(() => pkg030), true)

  // 0.2.2 layout: has assets/office-docx/SKILL.md
  const pkg022 = join(dir, 'v022', 'package.json')
  mkdirSync(join(dir, 'v022', 'assets', 'office'), { recursive: true })
  mkdirSync(join(dir, 'v022', 'assets', 'office-docx'), { recursive: true })
  writeFileSync(pkg022, '{}')
  writeFileSync(join(dir, 'v022', 'assets', 'office', 'SKILL.md'), '---\nname: office\ndescription: x\n---\nbody')
  writeFileSync(join(dir, 'v022', 'assets', 'office-docx', 'SKILL.md'), '---\nname: office-docx\ndescription: x\n---\nbody')
  assert.equal(hasSingleSkillDshOffice(() => pkg022), false)

  const list030 = await officeProvider({ singleSkillUpstream: true }).list()
  assert.equal(list030.find(s => s.name === 'office')?.rank, 650, 'DSH 0.3.0 rank-600 office must win over DS Bot fallback')
  assert.equal(list030.find(s => s.name === 'office-tools')?.rank, 600)
})

test('computer use releases DSH 0.3.0 held inputs on takeover/turn-end/downgrade and protects Windows AUMIDs', async (t) => {
  assert.equal(isProtectedApp({ id: 'Windows.ImmersiveControlPanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel', name: 'SettingsApp' }), true)
  assert.equal(isProtectedApp({ name: 'SomeApp', attributes: { 'windows.exePath': ['C:\\Program Files\\DSH\\dsh-cua-windows.exe'] } }), true)
  assert.equal(isProtectedApp({ name: 'Notepad', path: 'C:\\Windows\\System32\\notepad.exe' }), false)

  const home = mkdtempSync(join(tmpdir(), 'dsb-cua-held-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEST_TEAM))
  const ctx = fakeContext()
  const releasedAgents = []
  const botAgent = { id: 'w1', session: { id: 'w1' }, ctx: { tools: { register: () => () => {} } } }
  const services = {
    computerUse: { providerName: 'dsh-cua' },
    cuaPrograms: { releaseInputs: async (agent) => { releasedAgents.push(agent) } },
    cuaAccess: { systemInputConfiguration: () => ({ blocked: true, writable: true }) },
    agents: { list: () => [botAgent], get: id => (id === botAgent.id ? botAgent : undefined) },
  }
  ctx.get = name => services[name]

  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })

  assert.deepEqual(rt.computerView().systemInput, { blocked: true, writable: true })

  await rt.computerEndpoint('takeover', { botId: 'w1' })
  assert.equal(releasedAgents.length >= 1, true, 'takeover releases held inputs')

  const beforeDowngrade = releasedAgents.length
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(releasedAgents.length > beforeDowngrade, true, 'downgrade to view releases held inputs')

  const beforeTurnEnd = releasedAgents.length
  for (const fn of ctx.listeners.get('session/event') ?? []) fn({ id: botAgent.id }, { type: 'turn/end', data: {} })
  await Promise.resolve()
  assert.equal(releasedAgents.length > beforeTurnEnd, true, 'turn/end releases held inputs')
})

test('dsh-tools-compat matches DSH 0.3.0 ToolDefinition.origin wrapped definitions', () => {
  const baseDef = { name: 'bash', execute: async () => ({}) }
  const wrappedDef = { name: 'bash', origin: baseDef, execute: async () => ({}) }
  assert.equal(sameToolDefinition(baseDef, wrappedDef), true)
  assert.equal(sameToolDefinition(wrappedDef, baseDef), true)
  const tools = { get: () => baseDef, getAll: () => [baseDef] }
  assert.equal(resolveExecutionDefinition(tools, { name: 'bash', agent: {}, definition: wrappedDef }), wrappedDef)
})

test('overload & session-log-repair handle DSH 0.3.0 HTTP 413 CONTEXT_WINDOW_EXCEEDED, IMAGE_REQUEST_TOO_LARGE, and corrupt codes', () => {
  assert.equal(
    normalizeFailureCode({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: '413 Request Entity Too Large' }),
    'REQUEST_TOO_LARGE',
  )
  assert.equal(isOverloadFailure({ code: 'IMAGE_REQUEST_TOO_LARGE', message: 'image exceeds target bytes' }), false)
  assert.equal(isCorruptSessionError({ code: 'SESSION_DATA_CORRUPT' }), true)
  // Query-layer SESSION_QUERY_CORRUPT_SESSION stays distinct so IM admission scans fail closed.
  assert.equal(isCorruptSessionError({ code: 'SESSION_QUERY_CORRUPT_SESSION' }), false)
})

test('resume dismisses awaiting-decision/settled team sessions from sessionAutoResume without spinning on queued items', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-resume-auto-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const decisions = []
  let resolveWatch
  const views = [
    {
      items: [
        { sessionId: 'bot-queued', status: 'queued' },
        { sessionId: 'bot-ask', status: 'awaiting-decision' },
        { sessionId: 'plain-ask', status: 'awaiting-decision' },
      ],
    },
    {
      items: [
        { sessionId: 'bot-queued', status: 'queued' },
        { sessionId: 'bot-done', status: 'resumed' },
      ],
    },
  ]
  const ctx = fakeContext()
  ctx.inject = (deps, cb) => {
    if (deps.includes('sessionAutoResume')) {
      cb({
        sessionAutoResume: {
          async *watch(signal) {
            for (const view of views) {
              if (signal.aborted) return
              yield view
            }
            await new Promise((resolve) => {
              resolveWatch = resolve
              signal.addEventListener('abort', resolve, { once: true })
            })
          },
          decide(decision) {
            decisions.push(decision)
          },
        },
        effect: fn => ctx.effect(fn),
      })
    }
  }
  const rt = {
    ctx,
    home,
    isBotSession: id => id.startsWith('bot-'),
    isTeamSession: id => id.startsWith('bot-'),
  }
  installResume(rt)
  await new Promise(resolve => setTimeout(resolve, 25))
  resolveWatch?.()
  await ctx.dispose()

  assert.deepEqual(decisions, [
    { resume: [], dismiss: ['bot-ask'] },
    { resume: [], dismiss: ['bot-done'] },
  ], 'never passes queued items to decide() and never dismisses plain sessions')
})

test('computer use releases held sendKeyEvent/toggleMouse downs in LIFO order when cuaPrograms is absent (self-mounted agentPreset:false)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cua-raw-held-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEST_TEAM))
  const ctx = fakeContext()
  const rawCalls = []
  const cuaTool = {
    name: 'cua',
    async execute(args) {
      rawCalls.push(args)
      if (args.method === 'getApp') {
        return { isError: false, value: { appHandle: 'h1', id: 'com.apple.Notes', name: 'Notes' }, content: [{ type: 'text', text: '{"appHandle":"h1"}' }] }
      }
      return { isError: false, value: { ok: true }, content: [{ type: 'text', text: '{"ok":true}' }] }
    },
  }
  const botAgent = { id: 'w1', session: { id: 'w1' }, ctx: { tools: { register: () => () => {} } } }
  const services = {
    computerUse: { providerName: 'dsh-cua' },
    tools: { get: name => (name === 'cua' ? cuaTool : undefined), registered: () => [cuaTool] },
    agents: { list: () => [botAgent], get: id => (id === botAgent.id ? botAgent : undefined) },
  }
  ctx.get = name => services[name]

  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' })

  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const dispatch = async (args) => {
    const exec = { name: 'cua', arguments: args, agent: botAgent, callId: `c-${rawCalls.length}`, token: Symbol('t') }
    const decision = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(decision?.kind, 'allow', `unexpected gate decision: ${JSON.stringify(decision)}`)
    return track(exec, () => cuaTool.execute(args, exec))
  }

  assert.equal((await dispatch({ method: 'getApp', params: { selector: 'Notes' } })).isError, false)
  assert.equal((await dispatch({ method: 'sendKeyEvent', params: { appHandle: 'h1', windowId: 'win1', key: 'shift', direction: 'down' } })).isError, false)
  assert.equal((await dispatch({ method: 'toggleMouse', params: { appHandle: 'h1', windowId: 'win1', mouseButton: 'left', direction: 'down' } })).isError, false)
  rawCalls.length = 0

  await rt.computerEndpoint('takeover', { botId: 'w1' })
  assert.deepEqual(rawCalls, [
    { method: 'toggleMouse', params: { appHandle: 'h1', windowId: 'win1', mouseButton: 'left', direction: 'up' } },
    { method: 'sendKeyEvent', params: { appHandle: 'h1', windowId: 'win1', key: 'shift', direction: 'up' } },
  ], 'releases held mouse and key downs in LIFO order via cua tool fallback')
})

test('geminiLevelsOf unlocks xhigh on DSH 0.3.0 pi-ai schema while keeping 0.2.2 minimal..high', () => {
  const schema022 = {
    schema: {
      type: 'object',
      dict: {
        providers: {
          type: 'dict',
          inner: {
            type: 'object',
            dict: {
              models: { type: 'array', inner: { type: 'object', dict: { compat: { type: 'object', dict: { supportsStrictMode: { type: 'boolean' } } } } } },
            },
          },
        },
      },
    },
  }
  const schema030 = {
    schema: {
      type: 'object',
      dict: {
        providers: {
          type: 'dict',
          inner: {
            type: 'object',
            dict: {
              models: { type: 'array', inner: { type: 'object', dict: { compat: { type: 'object', dict: { promptCacheKeyMode: { type: 'string' }, supportsMessageThreads: { type: 'boolean' } } } } } },
            },
          },
        },
      },
    },
  }
  assert.deepEqual(geminiLevelsOf(schema022), ['minimal', 'low', 'medium', 'high'])
  assert.deepEqual(geminiLevelsOf(schema030), ['minimal', 'low', 'medium', 'high', 'xhigh'])
})

test('message-feedback handles all four DSH 0.3.0 rejection codes uniformly', async () => {
  const ctx = fakeContext()
  const codes = ['session/not-found', 'session/agent-busy', 'session/writer-held', 'gateway/internal']
  let currentCode = 'session/not-found'
  ctx.messageFeedback = {
    list: async () => { throw Object.assign(new Error('fail'), { code: currentCode }) },
    put: async () => { throw Object.assign(new Error('fail'), { code: currentCode }) },
    delete: async () => { throw Object.assign(new Error('fail'), { code: currentCode }) },
  }
  const rt = { ctx, load: async () => {}, readOnly: () => undefined, isTeamSession: () => false }
  installMessageFeedback(rt)

  // list on session/not-found stays available with empty items
  assert.deepEqual(await rt.feedbackEndpoint('list', { sessionId: 's1' }), { available: true, items: [] })

  for (const code of codes) {
    currentCode = code
    const putRes = await rt.feedbackEndpoint('put', { sessionId: 's1', messageId: 'm1', rating: 'positive' })
    assert.equal(putRes.ok, false)
    assert.equal(putRes.error.code, code === 'session/not-found' ? 'session-not-found' : code)
    const delRes = await rt.feedbackEndpoint('delete', { sessionId: 's1', messageId: 'm1', ifVersion: 'v1' })
    assert.equal(delRes.ok, false)
    assert.equal(delRes.error.code, code === 'session/not-found' ? 'session-not-found' : code)
  }
})

test('speechCatalog and selectedSpeechProvider support DSH 0.3.0 auto selection and honor allowDeepseekAsr=false', async () => {
  const autoCatalog = {
    selection: { mode: 'auto', providerId: null, language: null },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
  }
  const speech = { catalog: async () => ({ ok: true, value: autoCatalog }) }
  assert.equal(selectedSpeechProvider(autoCatalog)?.id, 'deepseek-asr')
  assert.equal(selectedSpeechProvider(autoCatalog, { allowDeepseekAsr: false })?.id, 'sensevoice')
  assert.equal((await speechCatalog(speech)).usable, true)
  assert.equal((await speechCatalog(speech, { allowDeepseekAsr: false })).usable, true)

  const deepseekOnly = {
    selection: { mode: 'auto', providerId: null },
    providers: [{ id: 'deepseek-asr', preparation: { phase: 'ready' } }],
  }
  const onlySpeech = { catalog: async () => ({ ok: true, value: deepseekOnly }) }
  assert.equal((await speechCatalog(onlySpeech, { allowDeepseekAsr: false })).usable, false)
})

test('styles-dsh conversation content factory and footer action selectors match both 0.2.2 and 0.3.0 DOM', () => {
  const dom = new JSDOM(`<body>
    <div id="c022"><div data-slot="main.conversation"><div class="a_root"><div id="body2" class="a_body"></div></div></div></div>
    <div id="c030"><div data-slot="main.conversation"><div data-slot-factory="conversation.content"><div class="a_root"><div id="body3" class="a_body"></div></div></div></div></div>
    <div id="f022"><div class="x_footArea"><div class="x_footerActions"><div><div id="acc2" class="bt-foot-account"></div></div></div></div></div>
    <div id="f030"><div class="x_footArea"><div class="x_footerActions"><div><div data-slot-item><div id="acc3" class="bt-foot-account"></div></div></div></div></div></div>
  </body>`)
  const doc = dom.window.document
  const convSel = '[data-slot="main.conversation"]>[class*="_root"]>[class*="_body"],[data-slot="main.conversation"]>[data-slot-factory="conversation.content"]>[class*="_root"]>[class*="_body"],[data-slot="main.conversation"]>[data-slot-item]>[class*="_root"]>[class*="_body"]'
  assert.ok(DSH_CONVERSATION_CSS.includes(convSel))
  assert.equal(doc.querySelector('#c022').querySelector(convSel)?.id, 'body2')
  assert.equal(doc.querySelector('#c030').querySelector(convSel)?.id, 'body3')

  const footSel = '[class*="_footArea"]>[class*="_footerActions"]>div>.bt-foot-account,[class*="_footArea"]>[class*="_footerActions"]>div>[data-slot-item]>.bt-foot-account'
  assert.ok(DSH_SHELL_CSS.includes(footSel))
  assert.equal(doc.querySelector('#f022').querySelector(footSel)?.id, 'acc2')
  assert.equal(doc.querySelector('#f030').querySelector(footSel)?.id, 'acc3')
})

test('office-skills resolves symlinked CLI argv1 and directory argv1 for DSH 0.3.0 single-skill office layout', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-office-symlink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const realBinDir = join(dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  const officePkgDir = join(dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh-skill-office')
  mkdirSync(realBinDir, { recursive: true })
  mkdirSync(join(officePkgDir, 'assets', 'office'), { recursive: true })
  const realBin = join(realBinDir, 'bin.js')
  writeFileSync(realBin, '// dsh bin')
  writeFileSync(join(officePkgDir, 'package.json'), '{}')
  writeFileSync(join(officePkgDir, 'assets', 'office', 'SKILL.md'), '---\nname: office\ndescription: x\n---\nbody')

  mkdirSync(join(dir, 'bin'), { recursive: true })
  const linkBin = join(dir, 'bin', 'dsh')
  symlinkSync(realBin, linkBin)
  assert.equal(hasSingleSkillDshOffice(undefined, { argv1: linkBin, env: {} }), true, 'follows symlinked CLI argv1')
  assert.equal(hasSingleSkillDshOffice(undefined, { argv1: join(dir, 'lib'), env: {} }), true, 'handles directory argv1')
})

test('computer use keeps plain DSH sessions untouched on disable, releases on foreground->background downgrade, retains failed fallback ups, and marks 0.3.0 APP_ACCESS_DENIED as CUA_USER_DENIED', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cua-r2-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEST_TEAM))
  const ctx = fakeContext()
  const sharedReleased = []
  const botAgent = { id: 'w1', session: { id: 'w1' }, ctx: { tools: { register: () => () => {} } } }
  const plainAgent = { id: 'plain-dsh-session', session: { id: 'plain-dsh-session' }, ctx: { tools: { register: () => () => {} } } }
  const services = {
    computerUse: { providerName: 'dsh-cua' },
    cuaPrograms: { releaseInputs: async (agent) => { sharedReleased.push(agent.id) } },
    agents: { list: () => [botAgent, plainAgent], get: id => (id === botAgent.id ? botAgent : (id === plainAgent.id ? plainAgent : undefined)) },
  }
  ctx.get = name => services[name]

  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })

  // Downgrade foreground -> background must release held inputs (e.g. held useSystemInput keys).
  sharedReleased.length = 0
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  assert.deepEqual(sharedReleased, ['w1'], 'foreground -> background downgrade releases held inputs')

  // Disabling DS Bot computer use must NOT call releaseInputs on plain DSH sessions (`want = leave`).
  sharedReleased.length = 0
  await rt.computerEndpoint('set-enabled', { enabled: false })
  assert.equal(sharedReleased.includes('plain-dsh-session'), false, 'plain DSH session must not be disrupted when disabling Bot computer use')

  // Re-enable without cuaPrograms (self-mounted raw mode): verify failed fallback `up` is retained for retry,
  // `toggleMouse` up omitting `useSystemInput` clears the down entry, and DSH 0.3.0 APP_ACCESS_DENIED wording sets CUA_USER_DENIED.
  delete services.cuaPrograms
  let failNextUp = true
  const rawCalls = []
  const cuaTool = {
    name: 'cua',
    async execute(args) {
      rawCalls.push(args)
      if (args.method === 'getApp' && args.params?.selector === 'Mail') {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: APP_ACCESS_DENIED: User denied this and all future access to "Mail". Do not use another tool to bypass this decision.' }],
          error: {
            message: 'APP_ACCESS_DENIED: User denied this and all future access to "Mail". Do not use another tool to bypass this decision.',
            info: { name: 'NativeError', code: 'APP_ACCESS_DENIED' },
          },
        }
      }
      if (args.method === 'getApp') {
        return { isError: false, value: { appHandle: 'h1', id: 'com.apple.Notes', name: 'Notes' }, content: [{ type: 'text', text: '{"appHandle":"h1"}' }] }
      }
      if (args.params?.direction === 'up' && failNextUp) {
        failNextUp = false
        return { isError: true, error: { message: 'transient helper error' }, content: [{ type: 'text', text: 'Error: transient' }] }
      }
      return { isError: false, value: { ok: true }, content: [{ type: 'text', text: '{"ok":true}' }] }
    },
  }
  services.tools = { get: name => (name === 'cua' ? cuaTool : undefined), registered: () => [cuaTool] }
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' })

  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const dispatch = async (args) => {
    const exec = { name: 'cua', arguments: args, agent: botAgent, callId: `c-${rawCalls.length}`, token: Symbol('t'), definition: cuaTool }
    const decision = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(decision?.kind, 'allow')
    return track(exec, () => cuaTool.execute(args, exec))
  }

  await dispatch({ method: 'getApp', params: { selector: 'Notes' } })
  // Verify DSH 0.3.0 APP_ACCESS_DENIED wording maps to CUA_USER_DENIED when user denies consent inside getApp.
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const answerer = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  assert.equal(typeof answerer, 'function')
  const deniedExec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Mail' } }, agent: botAgent, callId: 'c-deny', token: Symbol('d'), definition: cuaTool }
  assert.equal((await gate(deniedExec, async () => ({ kind: 'allow' })))?.kind, 'allow')
  const mailRes = await track(deniedExec, async () => {
    const qPromise = answerer({
      agent: botAgent,
      questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Mail' } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
    }, async () => 'next')
    await new Promise(resolve => setImmediate(resolve))
    const ask = Object.values(rt.computerLive().asks)[0]
    assert.ok(ask)
    await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
    await qPromise
    return cuaTool.execute(deniedExec.arguments, deniedExec)
  })
  assert.equal(mailRes?.error?.info?.code, 'CUA_USER_DENIED', 'DSH 0.3.0 APP_ACCESS_DENIED wording must map to CUA_USER_DENIED')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' })

  // Hold mouse with useSystemInput:true, then release WITHOUT useSystemInput (upstream followsPress): must clear tracked entry.
  await dispatch({ method: 'toggleMouse', params: { appHandle: 'h1', windowId: 'win1', mouseButton: 'left', direction: 'down', useSystemInput: true } })
  failNextUp = false
  await dispatch({ method: 'toggleMouse', params: { appHandle: 'h1', windowId: 'win1', mouseButton: 'left', direction: 'up' } })
  // Hold shift key, fail first takeover release, verify retry succeeds on second release (`stop`).
  await dispatch({ method: 'sendKeyEvent', params: { appHandle: 'h1', windowId: 'win1', key: 'shift', direction: 'down' } })
  failNextUp = true
  rawCalls.length = 0
  await rt.computerEndpoint('takeover', { botId: 'w1' })
  assert.deepEqual(rawCalls.map(c => `${c.method}:${c.params.direction}`), ['sendKeyEvent:up'], 'only still-held key is released; cleared mouse is not re-sent')
  rawCalls.length = 0
  await rt.computerEndpoint('stop', { botId: 'w1' })
  assert.deepEqual(rawCalls.map(c => `${c.method}:${c.params.direction}`), ['sendKeyEvent:up'], 'failed fallback up was retained and retried on stop')
})

test('speech auto mode falls back from deepseek-asr to local ready recognizer when allowDeepseekAsr is false', async () => {
  const autoPickedDeepseek = {
    maxAudioBytes: 1024 * 1024,
    selection: { mode: 'auto', providerId: 'deepseek-asr', language: null },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
  }
  const explicitDeepseek = {
    maxAudioBytes: 1024 * 1024,
    selection: { mode: 'explicit', providerId: 'deepseek-asr', language: null },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice', preparation: { phase: 'ready' } },
    ],
  }
  assert.equal(selectedSpeechProvider(autoPickedDeepseek, { allowDeepseekAsr: false })?.id, 'sensevoice')
  assert.equal(selectedSpeechProvider(explicitDeepseek, { allowDeepseekAsr: false }), undefined)

  const sent = []
  const speech = {
    catalog: async () => ({ ok: true, value: autoPickedDeepseek }),
    transcribe: async (req) => { sent.push(req); return { ok: true, value: { text: 'hello' } } },
  }
  assert.equal((await speechCatalog(speech, { allowDeepseekAsr: false })).usable, true)
  const text = await transcribeWave(speech, autoPickedDeepseek, new Uint8Array([1, 2, 3]), new AbortController().signal, { allowDeepseekAsr: false })
  assert.equal(text, 'hello')
  assert.equal(sent[0]?.providerId, 'sensevoice')
  await assert.rejects(
    transcribeWave(speech, explicitDeepseek, new Uint8Array([1, 2, 3]), new AbortController().signal, { allowDeepseekAsr: false }),
    /DeepSeek speech recognition is off/,
  )

  const autoRemovedProvider = {
    maxAudioBytes: 1024 * 1024,
    selection: { mode: 'auto', providerId: 'removed-asr', language: null },
    providers: [{ id: 'sensevoice', preparation: { phase: 'ready' } }],
  }
  sent.length = 0
  await transcribeWave(speech, autoRemovedProvider, new Uint8Array([1, 2, 3]), new AbortController().signal, { allowDeepseekAsr: false })
  assert.equal(sent[0]?.providerId, 'sensevoice', 'auto mode pointing at removed provider sends the resolved fallback providerId')
})

test('ds_bot_connector_scope filters DSH 0.3.0 toolStep / getAll assemblies while preserving PTC ToolStep identity', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-prompt-toolstep-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEST_TEAM))
  const vars = new Map()
  const systemPrompt = {
    variable: (name, fn) => { vars.set(name, fn); return () => vars.delete(name) },
    section: () => () => {},
    context: () => () => {},
  }
  const ctx = fakeContext({ services: { systemPrompt } })
  const listBotsTool = { name: 'list_bots', description: 'List bots', parameters: { type: 'object', properties: {} } }
  const notionTool = { name: 'mcp__notion__search', description: 'Search Notion', parameters: { type: 'object', properties: {} } }
  const runCodeTool = { name: 'run_code', description: 'Run code', parameters: { type: 'object', properties: {} } }
  // Simulate DSH 0.3.0 ToolsService: `getAll` exists, `definitions` is removed.
  delete ctx.tools.definitions
  ctx.tools.getAll = () => [listBotsTool, notionTool]

  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const connectorVar = vars.get('ds_bot_connector_scope')
  assert.equal(typeof connectorVar, 'function')

  const botAgent = { id: 'w1', session: { id: 'w1' } }
  const scopeTeamTools = ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.equal(typeof scopeTeamTools, 'function')

  // 1. Direct assemble(context) without toolStep when connector is disabled: synthesizes filtered toolStep and restores context afterwards.
  rt.connectorOffFor = botId => (botId === 'w1' ? ['mcp__notion__'] : [])
  const reusable = { agent: botAgent, scope: botAgent }
  connectorVar(reusable)
  assert.equal(reusable.toolStep?.agent, botAgent)
  assert.deepEqual(reusable.toolStep?.declarations.map(tool => tool.name), ['list_bots'])
  assert.equal(reusable.toolStep?.declares(listBotsTool), true)
  assert.equal(reusable.toolStep?.declares(notionTool), false)
  await scopeTeamTools({ sections: [], contexts: [], variables: {} }, reusable, async () => ({ sections: [], contexts: [], variables: {} }))
  assert.equal(Object.hasOwn(reusable, 'toolStep'), false, 'restores caller context after waterfall')

  // 2. Re-enabling connector leaves context.toolStep absent so ToolsService declares all tools again.
  rt.connectorOffFor = () => []
  connectorVar(reusable)
  assert.equal(reusable.toolStep, undefined)

  // 3. PTC ToolStep carrying [run_code] keeps exact object identity untouched for WeakMap stepBindings.
  rt.connectorOffFor = botId => (botId === 'w1' ? ['mcp__notion__'] : [])
  const ptcStep = { agent: botAgent, declarations: [runCodeTool], declares: def => def === runCodeTool }
  const ptcCtx = { agent: botAgent, scope: botAgent, toolStep: ptcStep }
  connectorVar(ptcCtx)
  assert.equal(ptcCtx.toolStep, ptcStep, 'preserves original ToolStep identity when no tool is filtered')

  // 4. Native ToolStep carrying disabled connector tool filters declarations without mutating original ToolStep.
  const nativeStep = { agent: botAgent, declarations: [listBotsTool, notionTool], declares: def => def === listBotsTool || def === notionTool }
  const nativeCtx = { agent: botAgent, scope: botAgent, toolStep: nativeStep }
  connectorVar(nativeCtx)
  assert.notEqual(nativeCtx.toolStep, nativeStep)
  assert.deepEqual(nativeCtx.toolStep.declarations.map(tool => tool.name), ['list_bots'])
  assert.deepEqual(nativeStep.declarations.map(tool => tool.name), ['list_bots', 'mcp__notion__search'], 'original ToolStep stays intact')
  await scopeTeamTools({ sections: [], contexts: [], variables: {} }, nativeCtx, async () => ({ sections: [], contexts: [], variables: {} }))
  assert.equal(nativeCtx.toolStep, nativeStep, 'restores original caller toolStep after waterfall')

  // 5. Interleaved concurrent assemblies sharing one `context`: A finishing first must NOT undo B's active filter.
  const shared = { agent: botAgent, scope: botAgent, toolStep: nativeStep }
  let releaseA
  connectorVar(shared)
  assert.deepEqual(shared.toolStep.declarations.map(tool => tool.name), ['list_bots'])
  const pA = scopeTeamTools({ sections: [], contexts: [], variables: {} }, shared, () => new Promise((resolve) => {
    releaseA = () => resolve({ sections: [], contexts: [], variables: {} })
  }))
  await Promise.resolve()
  // B starts while A is still in flight; A resolves without touching B's override, and B reads its filtered toolStep synchronously.
  connectorVar(shared)
  releaseA()
  const bFiltered = shared.toolStep
  assert.deepEqual(bFiltered.declarations.map(tool => tool.name), ['list_bots'], 'B observes filtered toolStep without disabled connector')
  await pA
  assert.equal(shared.toolStep, nativeStep, 'restores original toolStep once microtasks drain')

  // Same-tick re-entry: A installs (queues microtaskA), observer sits between microtaskA and microtaskB,
  // B replaces A (queues microtaskB). After microtaskA runs, B's filter must still be active until microtaskB drains.
  connectorVar(shared)
  let observedAfterAMicrotask
  queueMicrotask(() => { observedAfterAMicrotask = shared.toolStep })
  connectorVar(shared)
  const bStep = shared.toolStep
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(observedAfterAMicrotask, bStep, 'A microtask must not clear B override installed on the same context')
  assert.deepEqual(observedAfterAMicrotask.declarations.map(tool => tool.name), ['list_bots'])
  assert.equal(shared.toolStep, nativeStep, 'B microtask restores original toolStep cleanly')

  // 6. Extensible context inheriting read-only or getter-only toolStep from prototype must not throw TypeError.
  const roProto = Object.defineProperty({}, 'toolStep', { value: nativeStep, writable: false, enumerable: true, configurable: true })
  const roCtx = Object.assign(Object.create(roProto), { agent: botAgent, scope: botAgent })
  assert.doesNotThrow(() => connectorVar(roCtx))
  assert.equal(roCtx.toolStep, nativeStep)
  const getterProto = { get toolStep() { return nativeStep } }
  const getterCtx = Object.assign(Object.create(getterProto), { agent: botAgent, scope: botAgent })
  assert.doesNotThrow(() => connectorVar(getterCtx))
  assert.equal(getterCtx.toolStep, nativeStep)

  // 7. Null toolStep with definitions present must not throw or leave synthetic toolSet behind.
  const origToolSet = { dispose() {}, view: () => new Map([[listBotsTool.name, listBotsTool], [notionTool.name, notionTool]]) }
  ctx.tools.definitions = () => [listBotsTool, notionTool]
  const nullStepCtx = { agent: botAgent, scope: botAgent, toolSet: origToolSet, toolStep: null }
  assert.doesNotThrow(() => connectorVar(nullStepCtx))
  assert.deepEqual([...nullStepCtx.toolSet.view(botAgent).keys()], ['list_bots'])
  assert.deepEqual(nullStepCtx.toolStep.declarations.map(tool => tool.name), ['list_bots'])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(nullStepCtx.toolSet, origToolSet, 'restores original toolSet cleanly after null toolStep assembly')
  assert.equal(nullStepCtx.toolStep, null, 'restores original null toolStep cleanly')
  delete ctx.tools.definitions
})
