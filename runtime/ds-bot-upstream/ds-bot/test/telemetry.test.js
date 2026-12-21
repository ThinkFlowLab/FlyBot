import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installTelemetry, sanitizeStack, envDisabledReason, automatedEnvReason, botCountBucket, turnsBucket, normalizeProvider, normalizeWhere, normalizeErrorName, normalizeErrorCode } from '../src/host/telemetry.js'
import { validatePayload } from '../../telemetry/src/validate.js'
import { fakeContext } from './fake-ctx.js'

function makeRt(home, opts = {}) {
  const listeners = new Map()
  const exclusions = []
  const sent = []
  const disposers = []
  const ctx = {
    sessions: { get: id => opts.sessions?.get(id) },
    get: name => (name === 'profileContext' ? { name: 'ds-bot' } : name === 'settings' ? opts.settings : undefined),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    inject(deps, fn) {
      if (deps.includes('sessionLogDeepSeek')) {
        fn({
          sessionLogDeepSeek: {
            registerExclusion(pred) {
              exclusions.push(pred)
              return async () => {}
            },
          },
        })
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    config: {
      telemetryUrl: 'http://127.0.0.1:8787/v1/collect',
      telemetryNow: opts.now ?? (() => Date.parse('2026-11-25T10:00:00Z')),
      telemetryFetch: async (_url, init) => {
        const payload = JSON.parse(init.body)
        sent.push(payload)
        return { ok: true, status: 204 }
      },
      ...opts.config,
    },
    state: {
      bots: {
        pub1: { id: 'pub1', name: 'SecretBotName', model: 'deepseek-official/deepseek-chat', private: false },
        pub2: { id: 'pub2', name: 'CustomBot', model: 'my-corp-llm/internal-model', private: false },
        priv1: {
          id: 'priv1',
          name: 'PrivateDiary',
          model: 'anthropic/claude-opus',
          private: true,
          workDir: '/private/diary',
          segments: [{ sessionId: 'priv-seg-1' }],
          openParts: [{ sessionId: 'priv-open-1', segments: [{ sessionId: 'priv-open-seg-1' }] }],
        },
      },
      rooms: { r1: { id: 'r1', name: 'SecretRoom', members: ['pub1', 'pub2'] } },
      agents: { classic1: { id: 'classic1', sessions: ['classic-disk-1'] } },
      prefs: { theme: 'deepseek', layout: 'bubble' },
      privateArchives: [{ id: 'archived-priv', sessionIds: ['archived-sess-1'] }],
      capabilities: { items: {} },
    },
    isPrivate: id => id === 'priv1',
    selfOf: sid => (sid === 'priv1' || sid === 'priv-seg-1' ? 'priv1' : sid === 'pub1' ? 'pub1' : undefined),
    chatOf: id => id,
    roomOf: sid => (sid === 'r1' ? { id: 'r1' } : undefined),
    readOnly: () => opts.readOnly,
    redactSecrets: text => String(text).replaceAll('super-secret-token-999', '[secret:DEMO]'),
    uiLocale: () => 'zh-CN',
    connectorsView: () => ({
      connectors: [
        { id: 'github', state: 'ready' },
        { id: 'linear', state: 'off' },
      ],
      mail: { accounts: [{ id: 'm1', state: 'ready' }], google: false },
    }),
    imView: () => ({ connections: [{ platform: 'telegram' }, { platform: 'unknown-custom' }], platforms: ['telegram'] }),
    computerView: () => ({ enabled: false }),
    phoneView: () => ({ server: 'wss://relay.dsbot.app/link', on: true, status: 'online', phones: [{ id: 'p1', name: 'Phone' }] }),
    apiView: () => ({ enabled: false }),
    secretsView: () => [{ name: 'DEMO' }],
    scheduleEndpoint: async endpoint => (endpoint === 'schedules'
      ? {
          available: true,
          canPause: true,
          tasks: [
            { id: 't1', sessionId: 'pub1', state: 'scheduled' },
            { id: 't2', sessionId: 'priv1', state: 'scheduled' },
          ],
        }
      : { available: false, tasks: [] }),
    pluginsSummary: () => ({ managerAvailable: true, installedCount: 2, pendingRestart: false, slots: {} }),
    browserEnabled: true,
    memoryEnabled: true,
  }
  installTelemetry(rt)
  return {
    rt,
    sent,
    exclusions,
    listeners,
    async dispose() {
      for (const fn of disposers) await fn()
    },
  }
}

test('sends nothing before noticeAccepted, then sends valid daily payload accepted by worker validator', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-'))
  const now = Date.parse('2026-11-25T10:00:00Z')
  const env = makeRt(home, { now: () => now })
  try {
    assert.equal(env.rt.telemetry.shouldPromptNotice(), true)
    assert.equal(await env.rt.telemetry.maybeSendDaily(), false)
    assert.equal(env.sent.length, 0)

    // Accepting notice with usage=true sends one daily summary.
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
    // Give async maybeSendDaily a tick to settle.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sent.length, 1)

    const payload = env.sent[0]
    // Must pass the real Cloudflare Worker schema validator!
    const validated = validatePayload(payload, now)
    assert.equal(validated.ok, true, validated.error)

    // Private Bot (priv1, anthropic) must be completely excluded; custom provider mapped to 'custom'.
    assert.equal(payload.bot_count_bucket, '2-3')
    assert.equal(payload.connectors_count_bucket, '1-2')
    assert.deepEqual(payload.providers_used, ['custom', 'deepseek-official'])
    assert.deepEqual(payload.im_platforms, ['telegram'])
    assert.deepEqual(payload.features_active, [
      'bot_browser',
      'connectors',
      'group_chat',
      'im_bridge',
      'memory_recall',
      'phone_link',
      'plugins',
      'schedule',
      'secrets',
    ])
    assert.equal(JSON.stringify(payload).includes('SecretBotName'), false)
    assert.equal(JSON.stringify(payload).includes('PrivateDiary'), false)
    assert.equal(JSON.stringify(payload).includes('my-corp-llm'), false)

    // Same UTC day does not send a second daily ping.
    assert.equal(await env.rt.telemetry.maybeSendDaily(), false)
    assert.equal(env.sent.length, 1)

    // Recently sent JSON is persisted locally for user inspection.
    const status = env.rt.telemetry.status()
    assert.equal(status.recentSent.length, 1)
    assert.equal(status.noticeAccepted, true)
    assert.equal(env.rt.telemetry.shouldPromptNotice(), false)
    const onDisk = JSON.parse(readFileSync(join(home, 'telemetry.json'), 'utf8'))
    assert.equal(onDisk.noticeAccepted, true)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('sanitizeStack strips absolute paths, drive letters, function names, non-source files, and third-party frames', () => {
  const stack = [
    'TypeError: ENOENT /Users/<user>/Confidential/contract.pdf',
    '    at runTurn (/Users/<user>/Work/DS-Bot/ds-bot/src/host/turns.js:412:15)',
    '    at winFn (C:\\Users\\<user>\\app\\src\\main.mjs:99:4)',
    '    at secretFn (/Users/<user>/Work/DS-Bot/ds-bot/notes/contract.pdf:1:1)',
    '    at thirdParty (/Users/<user>/my-private-plugin/index.js:12:3)',
    '    at node:internal/timers:512:7',
    '    at file:///opt/ds-bot/ds-bot/src/host/groups.js?v=1:88:2',
  ].join('\n')
  const frames = sanitizeStack(stack)
  assert.deepEqual(frames, [
    'ds-bot/src/host/turns.js:412:15',
    'app/src/main.mjs:99:4',
    'ds-bot/src/host/groups.js:88:2',
  ])
})

test('error telemetry is opt-in, omits raw error.message, excludes private Bots, and passes worker validator', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-err-'))
  const now = Date.parse('2026-11-25T10:00:00Z')
  const env = makeRt(home, { now: () => now })
  try {
    // Notice accepted with errors=false -> nothing sent.
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: false })
    assert.equal(await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }), false)
    assert.equal(env.sent.length, 0)

    // Enable error reporting.
    await env.rt.telemetry.update({ errors: true })

    // Private Bot error is always dropped (whether identified by botId, bot name from diagnostics, or sessionId).
    assert.equal(await env.rt.telemetry.noteError({ source: 'turn', errorName: 'TypeError', botId: 'priv1', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }), false)
    assert.equal(await env.rt.telemetry.noteError({ source: 'turn', errorName: 'TypeError', bot: 'PrivateDiary', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }), false)
    assert.equal(await env.rt.telemetry.noteError({ source: 'turn', errorName: 'TypeError', sessionId: 'priv-seg-1', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }), false)
    assert.equal(env.sent.length, 0)

    // Public error is sent once per fingerprint per day, strips group title from `where`, and passes worker validator.
    const ok1 = await env.rt.telemetry.noteError({
      source: 'turn',
      errorName: 'TypeError',
      code: 'ENOENT',
      where: 'group "Confidential Boardroom"',
      stack: 'TypeError: secret filename\n    at run (/Users/<user>/repo/ds-bot/src/host/turns.js:42:9)',
    })
    assert.equal(ok1, true)
    assert.equal(env.sent.length, 1)
    assert.equal(validatePayload(env.sent[0], now).ok, true)
    assert.equal(env.sent[0].where, 'group-chat')
    assert.equal('message' in env.sent[0], false)
    assert.equal(JSON.stringify(env.sent[0]).includes('secret filename'), false)
    assert.equal(JSON.stringify(env.sent[0]).includes('Confidential'), false)

    // Duplicate same-day fingerprint is deduplicated.
    const ok2 = await env.rt.telemetry.noteError({
      source: 'turn',
      errorName: 'TypeError',
      code: 'ENOENT',
      where: 'group "Another Secret Group"',
      stack: 'at run (/Users/<user>/repo/ds-bot/src/host/turns.js:42:9)',
    })
    assert.equal(ok2, false)
    assert.equal(env.sent.length, 1)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('DSH upstream safeguards block session-log-deepseek by default and permanently exclude private Bots', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-dsh-'))
  const env = makeRt(home)
  try {
    assert.equal(env.exclusions.length, 1)
    const excluded = env.exclusions[0]

    // Default off: both public and private sessions are excluded.
    assert.equal(excluded({ sessionId: 'pub1' }), true)
    assert.equal(excluded({ sessionId: 'priv1' }), true)
    assert.equal(excluded({ sessionId: 'priv-seg-1' }), true)
    assert.equal(excluded({ sessionId: 'archived-sess-1' }), true)

    // When user explicitly enables dshSessionLog, public is allowed while private stays excluded.
    await env.rt.telemetry.update({ dshSessionLog: true })
    assert.equal(excluded({ sessionId: 'pub1' }), false)
    assert.equal(excluded({ sessionId: 'priv1' }), true)
    assert.equal(excluded({ sessionId: 'priv-seg-1' }), true)
    assert.equal(excluded({ sessionId: 'archived-sess-1' }), true)

    // DSH session-telemetry/record listener withholds by default, withholds private Bots, and redacts secrets when enabled.
    const recordListener = env.listeners.get('session-telemetry/record')?.[0]
    assert.ok(recordListener)
    const sample = {
      sourceEvent: { sessionId: 'pub1', envelope: {} },
      attributes: { 'session.id': 'pub1', 'session.cwd': '/Users/<user>/secret-dir' },
      body: { text: 'token is super-secret-token-999' },
    }
    const blocked = recordListener(sample, () => sample)
    assert.equal(blocked.sourceEvent, undefined)

    await env.rt.telemetry.update({ dshFeedbackTelemetry: true })
    const privSample = { ...sample, sourceEvent: { sessionId: 'priv1', envelope: {} }, attributes: { 'session.id': 'priv1' } }
    const privBlocked = recordListener(privSample, () => privSample)
    assert.equal(privBlocked.sourceEvent, undefined)

    // Real Cordis waterfall `next()` takes zero arguments and returns the original record.
    // Long feedback bodies must retain their non-sensitive suffix while still scrubbing secrets.
    const longSample = {
      ...sample,
      body: { text: `${'a'.repeat(2200)} super-secret-token-999 tail-marker-preserved` },
    }
    const scrubbed = recordListener(longSample, () => longSample)
    assert.ok(scrubbed.sourceEvent)
    assert.equal(scrubbed.attributes['session.cwd'], '~')
    assert.equal(scrubbed.body.text.includes('super-secret-token-999'), false)
    assert.equal(scrubbed.body.text.includes('[secret:DEMO]'), true)
    assert.equal(scrubbed.body.text.endsWith('tail-marker-preserved'), true)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('anonId rotates automatically across UTC months and can be manually reset', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-rot-'))
  let clock = Date.parse('2026-11-30T23:59:00Z')
  const env = makeRt(home, { now: () => clock })
  try {
    const idNov = env.rt.telemetry.status().anonId
    clock = Date.parse('2026-12-01T00:01:00Z')
    const idDec = env.rt.telemetry.status().anonId
    assert.notEqual(idDec, idNov)
    assert.equal(env.rt.telemetry.status().anonMonth, '2026-12')

    const manual = (await env.rt.telemetry.resetId()).anonId
    assert.notEqual(manual, idDec)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('envDisabledReason and bucketing helpers behave predictably', () => {
  assert.equal(envDisabledReason({}), null)
  assert.equal(envDisabledReason({ DS_BOT_TELEMETRY_DISABLED: '1' }), 'DS_BOT_TELEMETRY_DISABLED')
  assert.equal(envDisabledReason({ DS_BOT_TELEMETRY_DISABLED: '0' }), 'DS_BOT_TELEMETRY_DISABLED')
  assert.equal(envDisabledReason({ DO_NOT_TRACK: '1' }), 'DO_NOT_TRACK')
  assert.equal(envDisabledReason({ DO_NOT_TRACK: 'true' }), 'DO_NOT_TRACK')
  assert.equal(botCountBucket(0), '0')
  assert.equal(botCountBucket(1), '1')
  assert.equal(botCountBucket(3), '2-3')
  assert.equal(botCountBucket(7), '4-7')
  assert.equal(botCountBucket(8), '8+')
  assert.equal(turnsBucket(0), '0')
  assert.equal(turnsBucket(5), '1-5')
  assert.equal(turnsBucket(51), '51+')
  assert.equal(normalizeProvider('openai/gpt-5'), 'openai')
  assert.equal(normalizeProvider('private-host/my-model'), 'custom')
  assert.equal(normalizeWhere('group "My Secret Room"'), 'group-chat')
  assert.equal(normalizeWhere('own chat'), 'own-chat')
  assert.equal(normalizeWhere('overlay.settings'), 'overlay')
  assert.equal(normalizeWhere('turns'), 'turns')
  assert.equal(normalizeWhere('secret-custom-name'), undefined)
  assert.equal(normalizeErrorName('TypeError'), 'TypeError')
  assert.equal(normalizeErrorName('ArbitraryCustomError'), 'Error')
  assert.equal(normalizeErrorCode('ENOENT'), 'ENOENT')
  assert.equal(normalizeErrorCode('HTTP_502'), 'HTTP_502')
  assert.equal(normalizeErrorCode('bot/refused'), 'bot/refused')
  assert.equal(normalizeErrorCode('SERVER'), 'SERVER')
  assert.equal(normalizeErrorCode('gateway/internal'), 'gateway/internal')
  assert.equal(normalizeErrorCode('CONTEXT_WINDOW_EXCEEDED'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(normalizeErrorCode('USER_SECRET_TOKEN'), undefined)
  assert.equal(automatedEnvReason({}), null)
  assert.equal(automatedEnvReason({ CI: 'true' }), 'CI')
  assert.equal(automatedEnvReason({ GITHUB_ACTIONS: 'true' }), 'GITHUB_ACTIONS')
  assert.equal(automatedEnvReason({ NODE_TEST_CONTEXT: 'child-v8' }), 'NODE_TEST_CONTEXT')
  assert.equal(automatedEnvReason({ PLAYWRIGHT_TEST: '1' }), 'PLAYWRIGHT_TEST')
})

test('enabling only error reports before notice acceptance never enables usage statistics', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-consent-'))
  // Even if a pre-existing unaccepted file on disk had usage:true, readInitialState must not pre-arm it.
  writeFileSync(join(home, 'telemetry.json'), JSON.stringify({
    version: 1,
    noticeAccepted: false,
    usage: true,
    errors: false,
  }))
  const env = makeRt(home)
  try {
    assert.equal(env.rt.telemetry.status().usage, false)
    assert.equal(env.rt.telemetry.status().errors, false)

    // User opens Privacy settings and enables ONLY error reports.
    const next = await env.rt.telemetry.update({ noticeAccepted: true, errors: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(next.noticeAccepted, true)
    assert.equal(next.errors, true)
    assert.equal(next.usage, false)
    assert.equal(env.sent.length, 0)
    assert.equal(await env.rt.telemetry.maybeSendDaily(), false)
    assert.equal(env.sent.length, 0)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('DSH safeguards fail closed on offline/disk-resumed subagents, openParts, and private cwd while allowing verified public/classic roots', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-offline-'))
  const sessions = new Map([
    ['live-classic-root', { id: 'live-classic-root', header: { cwd: '/tmp/public-work' } }],
    ['classic-in-private-dir', { id: 'classic-in-private-dir', header: { cwd: '/private/diary/work' } }],
    ['live-orphan-child', { id: 'live-orphan-child', header: { cwd: '/tmp/public-work', parentSession: 'offline-unknown-parent' } }],
    ['live-pub-child', { id: 'live-pub-child', header: { cwd: '/tmp/public-work', parentSession: 'pub1' } }],
  ])
  const env = makeRt(home, { sessions })
  env.rt.state.agents.classic1.sessions.push('classic-in-private-dir')
  try {
    await env.rt.telemetry.update({ dshSessionLog: true, dshFeedbackTelemetry: true })
    const excluded = env.exclusions[0]
    const recordListener = env.listeners.get('session-telemetry/record')[0]

    // Private openParts, private live cwd (even for registered Classic Agent), and offline/unresolvable sessions must be excluded.
    assert.equal(excluded({ sessionId: 'priv-open-1' }), true)
    assert.equal(excluded({ sessionId: 'priv-open-seg-1' }), true)
    assert.equal(excluded({ sessionId: 'classic-in-private-dir' }), true)
    assert.equal(excluded({ sessionId: 'offline-subagent-99' }), true)
    assert.equal(excluded({ sessionId: 'live-orphan-child' }), true)
    assert.equal(excluded({}), true)

    // Positively verified public Bot, public subagent, live classic root, and persisted Classic Agent root are allowed.
    assert.equal(excluded({ sessionId: 'pub1' }), false)
    assert.equal(excluded({ sessionId: 'live-pub-child' }), false)
    assert.equal(excluded({ sessionId: 'live-classic-root' }), false)
    assert.equal(excluded({ sessionId: 'classic-disk-1' }), false)

    // Feedback uploads withhold offline subagents, private cwd, and missing session IDs.
    const mkRec = (sid, cwd = '/tmp/public-work') => ({
      sourceEvent: sid ? { sessionId: sid, envelope: {} } : { envelope: {} },
      attributes: { ...(sid ? { 'session.id': sid } : {}), 'session.cwd': cwd },
      body: { text: 'hello' },
    })
    assert.equal(recordListener(mkRec('offline-subagent-99'), () => mkRec('offline-subagent-99')).sourceEvent, undefined)
    assert.equal(recordListener(mkRec('live-orphan-child'), () => mkRec('live-orphan-child')).sourceEvent, undefined)
    assert.equal(recordListener(mkRec('priv-open-1'), () => mkRec('priv-open-1')).sourceEvent, undefined)
    assert.equal(recordListener(mkRec('live-classic-root', '/private/diary/sub'), () => mkRec('live-classic-root', '/private/diary/sub')).sourceEvent, undefined)
    assert.equal(recordListener(mkRec('classic-disk-1', '/private/diary/sub'), () => mkRec('classic-disk-1', '/private/diary/sub')).sourceEvent, undefined)
    assert.equal(recordListener(mkRec(''), () => mkRec('')).sourceEvent, undefined)

    // Verified live classic root and persisted Classic Agent disk session pass through with scrubbed cwd.
    const allowed = recordListener(mkRec('live-classic-root'), () => mkRec('live-classic-root'))
    assert.ok(allowed.sourceEvent)
    assert.equal(allowed.attributes['session.cwd'], '~')
    const allowedDiskClassic = recordListener(mkRec('classic-disk-1'), () => mkRec('classic-disk-1'))
    assert.ok(allowedDiskClassic.sourceEvent)
    assert.equal(allowedDiskClassic.attributes['session.cwd'], '~')
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('opting out aborts an in-flight error send, records nothing, and does not claim its fingerprint', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-abort-error-'))
  let started
  let finish
  let signal
  let calls = 0
  const fetching = new Promise(resolve => { started = resolve })
  const response = new Promise(resolve => { finish = resolve })
  const env = makeRt(home, {
    config: {
      telemetryFetch: (_url, init) => {
        calls += 1
        signal = init.signal
        started()
        return response
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: true })
    const args = { source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }
    const sending = env.rt.telemetry.noteError(args)
    await fetching
    assert.equal(signal.aborted, false)

    const updating = env.rt.telemetry.update({ errors: false })
    assert.equal(signal.aborted, true)
    finish({ ok: true, status: 204 })
    assert.equal(await sending, false)
    await updating
    assert.equal(env.rt.telemetry.status().recentSent.length, 0)

    // The aborted send never claimed the day's fingerprint, so a later opt-in can send it.
    await env.rt.telemetry.update({ errors: true })
    assert.equal(await env.rt.telemetry.noteError(args), true)
    assert.equal(calls, 2)
  } finally {
    finish({ ok: false, status: 500 })
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('opting out aborts an in-flight daily fetch before recentSent or lastPingDay can be recorded', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-abort-daily-'))
  let started
  let finish
  let signal
  const fetching = new Promise(resolve => { started = resolve })
  const response = new Promise(resolve => { finish = resolve })
  const env = makeRt(home, {
    config: {
      telemetryFetch: (_url, init) => {
        signal = init.signal
        started()
        return response
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
    await fetching
    assert.equal(signal.aborted, false)

    await env.rt.telemetry.update({ usage: false })
    assert.equal(signal.aborted, true)
    finish({ ok: true, status: 204 })
    await new Promise(resolve => setTimeout(resolve, 20))

    const status = env.rt.telemetry.status()
    assert.equal(status.lastPingDay, null)
    assert.equal(status.recentSent.length, 0)
    const onDisk = JSON.parse(readFileSync(join(home, 'telemetry.json'), 'utf8'))
    assert.equal(onDisk.lastPingDay, null)
    assert.deepEqual(onDisk.recentSent, [])
  } finally {
    finish({ ok: false, status: 500 })
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('usage opt-out aborts only the daily channel and does not burn an in-flight error fingerprint', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-channels-'))
  const deferred = () => {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
  }
  const dailyStarted = deferred()
  const errorStarted = deferred()
  const dailyResponse = deferred()
  const errorCalls = []
  let dailySignal
  const env = makeRt(home, {
    config: {
      telemetryFetch: (_url, init) => {
        const payload = JSON.parse(init.body)
        if (payload.type === 'error') {
          const response = deferred()
          errorCalls.push({ signal: init.signal, response })
          if (errorCalls.length === 1) errorStarted.resolve()
          return response.promise
        }
        dailySignal = init.signal
        dailyStarted.resolve()
        return dailyResponse.promise
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: true })
    await dailyStarted.promise
    const args = { source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }
    const sending = env.rt.telemetry.noteError(args)
    await errorStarted.promise
    assert.equal(dailySignal.aborted, false)
    assert.equal(errorCalls[0].signal.aborted, false)

    const updating = env.rt.telemetry.update({ usage: false })
    assert.equal(dailySignal.aborted, true)
    assert.equal(errorCalls[0].signal.aborted, false, 'usage opt-out must not abort error telemetry')
    errorCalls[0].response.resolve({ ok: false, status: 500 })
    assert.equal(await sending, false)
    await updating

    // Because the error epoch was not touched, the transient failure rolls the
    // fingerprint back and the same error may be sent again while errors stay on.
    const retry = env.rt.telemetry.noteError(args)
    assert.equal(errorCalls.length, 2)
    errorCalls[1].response.resolve({ ok: true, status: 204 })
    assert.equal(await retry, true)
  } finally {
    dailyResponse.resolve({ ok: false, status: 500 })
    for (const call of errorCalls) call.response.resolve({ ok: false, status: 500 })
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('error opt-out aborts only error sends and leaves an in-flight daily ping alive', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-errors-off-'))
  const deferred = () => {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
  }
  const dailyStarted = deferred()
  const errorStarted = deferred()
  const dailyResponse = deferred()
  const errorResponse = deferred()
  let dailySignal
  let errorSignal
  const env = makeRt(home, {
    config: {
      telemetryFetch: (_url, init) => {
        const payload = JSON.parse(init.body)
        if (payload.type === 'error') {
          errorSignal = init.signal
          errorStarted.resolve()
          return errorResponse.promise
        }
        dailySignal = init.signal
        dailyStarted.resolve()
        return dailyResponse.promise
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: true })
    await dailyStarted.promise
    const sending = env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns' })
    await errorStarted.promise

    const updating = env.rt.telemetry.update({ errors: false })
    assert.equal(errorSignal.aborted, true)
    assert.equal(dailySignal.aborted, false, 'error opt-out must not abort daily telemetry')
    errorResponse.resolve({ ok: true, status: 204 })
    dailyResponse.resolve({ ok: true, status: 204 })
    assert.equal(await sending, false)
    await updating
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.rt.telemetry.status().lastPingDay, '2026-11-25')
    assert.equal(env.rt.telemetry.status().recentSent.some(item => item.payload.type === 'daily'), true)
    assert.equal(env.rt.telemetry.status().recentSent.some(item => item.payload.type === 'error'), false)
  } finally {
    dailyResponse.resolve({ ok: false, status: 500 })
    errorResponse.resolve({ ok: false, status: 500 })
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel stays pending-revoked while DSH session-log sync is awaited', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-revoke-window-'))
  let releaseMutate
  let mutateStarted
  const started = new Promise(resolve => { mutateStarted = resolve })
  const gate = new Promise(resolve => { releaseMutate = resolve })
  const env = makeRt(home, {
    settings: {
      writable: true,
      describe: () => [],
      mutate: async () => {
        mutateStarted()
        await gate
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: true })
    const updating = env.rt.telemetry.update({ errors: false, dshSessionLog: false })
    await started
    const before = env.sent.length
    assert.equal(await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns' }), false)
    assert.equal(env.sent.length, before, 'no new error fetch may start during the revocation window')
    releaseMutate()
    await updating

    await env.rt.telemetry.update({ errors: true })
    assert.equal(await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns' }), true)
    assert.equal(env.sent.filter(payload => payload.type === 'error').length, 1)
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a stale in-flight opt-in cannot overwrite a newer confirmed opt-out', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-stale-intent-'))
  let releaseMutate
  let mutateStarted
  const started = new Promise(resolve => { mutateStarted = resolve })
  const gate = new Promise(resolve => { releaseMutate = resolve })
  const env = makeRt(home, {
    settings: {
      writable: true,
      describe: () => [],
      mutate: async () => {
        mutateStarted()
        await gate
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: false })
    const optingIn = env.rt.telemetry.update({ usage: true, dshSessionLog: true })
    await started

    // The newer opt-out commits while the older opt-in is still awaiting DSH settings.
    await env.rt.telemetry.update({ usage: false })
    releaseMutate()
    await optingIn
    await new Promise(resolve => setTimeout(resolve, 20))

    assert.equal(env.rt.telemetry.status().usage, false)
    assert.equal(env.sent.filter(payload => payload.type === 'daily').length, 0)
    const onDisk = JSON.parse(readFileSync(join(home, 'telemetry.json'), 'utf8'))
    assert.equal(onDisk.usage, false)
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a privacy-notice-only ack does not cancel an in-flight error opt-out awaiting DSH settings', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-notice-race-'))
  let releaseMutate
  let mutateStarted
  const started = new Promise(resolve => { mutateStarted = resolve })
  const gate = new Promise(resolve => { releaseMutate = resolve })
  const env = makeRt(home, {
    settings: {
      writable: true,
      describe: () => [],
      mutate: async () => {
        mutateStarted()
        await gate
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: true })
    // The opt-out is stuck on the DSH session-log write...
    const optingOut = env.rt.telemetry.update({ errors: false, dshSessionLog: false })
    await started
    // ...while the user re-acknowledges only the privacy notice. A notice ack must
    // never invalidate the in-flight usage/error intent of the older update.
    await env.rt.telemetry.update({ noticeAccepted: true })
    releaseMutate()
    await optingOut

    assert.equal(env.rt.telemetry.status().errors, false, 'the confirmed opt-out must commit despite the racing notice ack')
    const onDisk = JSON.parse(readFileSync(join(home, 'telemetry.json'), 'utf8'))
    assert.equal(onDisk.errors, false)
    assert.equal(await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns' }), false)
    assert.equal(env.sent.filter(payload => payload.type === 'error').length, 0)
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('consent withdrawal invalidates a stale in-flight opt-in even after a notice-only re-ack', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-withdraw-race-'))
  let releaseMutate
  let mutateStarted
  const started = new Promise(resolve => { mutateStarted = resolve })
  const gate = new Promise(resolve => { releaseMutate = resolve })
  const env = makeRt(home, {
    settings: {
      writable: true,
      describe: () => [],
      mutate: async () => {
        mutateStarted()
        await gate
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: false })
    // A pre-withdrawal error opt-in stalls on the DSH session-log write...
    const optingIn = env.rt.telemetry.update({ errors: true, dshSessionLog: true })
    await started
    // ...the user withdraws consent entirely...
    await env.rt.telemetry.update({ noticeAccepted: false })
    // ...and later re-acknowledges ONLY the privacy notice, opting into nothing.
    await env.rt.telemetry.update({ noticeAccepted: true })
    releaseMutate()
    await optingIn
    await new Promise(resolve => setTimeout(resolve, 20))

    // The withdrawal advanced both channel intents, so the stale opt-in must never
    // commit: error reporting stays off after the bare notice re-acknowledgement.
    assert.equal(env.rt.telemetry.status().noticeAccepted, true)
    assert.equal(env.rt.telemetry.status().errors, false)
    const onDisk = JSON.parse(readFileSync(join(home, 'telemetry.json'), 'utf8'))
    assert.equal(onDisk.errors, false)
    assert.equal(await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns' }), false)
    assert.equal(env.sent.filter(payload => payload.type === 'error').length, 0)
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('an error confirmed across UTC midnight claims its emission day, not the next day', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-midnight-'))
  let clock = Date.parse('2026-11-25T23:59:59Z')
  let finish
  let startedOnce
  let calls = 0
  const fetching = new Promise(resolve => { startedOnce = resolve })
  const response = new Promise(resolve => { finish = resolve })
  const env = makeRt(home, {
    now: () => clock,
    config: {
      telemetryFetch: () => {
        calls += 1
        startedOnce()
        return response
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: true })
    const args = { source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns', stack: 'at f (/x/ds-bot/src/host/turns.js:10:2)' }
    // Emitted at 23:59:59Z on the 25th...
    const sending = env.rt.telemetry.noteError(args)
    await fetching
    // ...but confirmed at 00:00:01Z on the 26th.
    clock = Date.parse('2026-11-26T00:00:01Z')
    finish({ ok: true, status: 204 })
    assert.equal(await sending, true)

    const onDisk = JSON.parse(readFileSync(join(home, 'telemetry.json'), 'utf8'))
    assert.equal(onDisk.sentErrors.countsByDay['2026-11-25'] !== undefined, true, 'the fingerprint is committed under the emission day')
    const emissionDay = Object.keys(onDisk.sentErrors.countsByDay['2026-11-25'])
    assert.equal(emissionDay.length, 1)

    // The exact same error again on the 26th is the first report of that new day
    // and must not be suppressed by the cross-midnight confirmation.
    assert.equal(await env.rt.telemetry.noteError(args), true)
    assert.equal(calls, 2)
    // A third occurrence on the same day is deduplicated as usual.
    assert.equal(await env.rt.telemetry.noteError(args), false)
  } finally {
    finish({ ok: false, status: 500 })
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('real createRuntime wires every host view into a schema-valid daily payload and enforces noticeVersion', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-tel-real-'))
  const dsh = join(root, 'dsh')
  const home = join(dsh, 'bot')
  mkdirSync(home, { recursive: true })
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh

  // Seed outdated noticeVersion: 0 so we verify re-prompting before sends resume.
  writeFileSync(join(home, 'telemetry.json'), JSON.stringify({
    version: 1,
    noticeAccepted: true,
    noticeVersion: 0,
    usage: true,
    errors: false,
    anonId: '11111111-2222-4333-8444-555555555555',
    anonMonth: '2026-11',
  }))

  const ctx = fakeContext()
  const sent = []
  const now = Date.parse('2026-11-25T10:00:00Z')
  const rt = createRuntime(ctx, {
    home,
    github: false,
    diagnosticsFile: false,
    telemetryUrl: 'http://127.0.0.1:8787/v1/collect',
    telemetryNow: () => now,
    telemetryFetch: async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return { ok: true, status: 204 }
    },
  })
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  // Outdated noticeVersion must prompt again and block daily send.
  assert.equal(rt.telemetry.shouldPromptNotice(), true)
  assert.equal(await rt.telemetry.maybeSendDaily(), false)
  assert.equal(sent.length, 0)

  // Re-accepting updates noticeVersion and triggers a real daily payload using real host views.
  await rt.telemetry.update({ noticeAccepted: true, usage: true })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(rt.telemetry.shouldPromptNotice(), false)
  assert.equal(sent.length, 1)
  const payload = sent[0]
  const validated = validatePayload(payload, now)
  assert.equal(validated.ok, true, validated.error)
  assert.equal(payload.connectors_count_bucket, '0')
  assert.equal(payload.features_active.includes('plugins'), true)
  assert.equal(payload.features_active.includes('schedule'), false)
  assert.equal(payload.features_active.includes('phone_link'), false)
})

test('maybeSendDaily aborts send if user opts out while awaiting schedule lookup', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-race-'))
  let resolveSched
  const schedWait = new Promise(resolve => { resolveSched = resolve })
  const env = makeRt(home)
  env.rt.scheduleEndpoint = async () => schedWait
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
    // Clear the initial auto-send trigger and start a controlled maybeSendDaily.
    await new Promise(resolve => setTimeout(resolve, 10))
    // User disables usage telemetry while schedule lookup is still pending.
    await env.rt.telemetry.update({ usage: false })
    resolveSched({ available: true, canPause: true, tasks: [] })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sent.length, 0)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('diagnostics warn forwards Error.name to telemetry while preserving schema-valid error codes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-tel-errname-'))
  const dsh = join(root, 'dsh')
  const home = join(dsh, 'bot')
  mkdirSync(home, { recursive: true })
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh
  const ctx = fakeContext()
  const sent = []
  const now = Date.parse('2026-11-28T05:00:00Z')
  const rt = createRuntime(ctx, {
    home,
    github: false,
    diagnosticsFile: false,
    telemetryUrl: 'http://127.0.0.1:8787/v1/collect',
    telemetryNow: () => now,
    telemetryFetch: async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return { ok: true, status: 204 }
    },
  })
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.telemetry.update({ noticeAccepted: true, usage: false, errors: true })
  const err = new TypeError("Cannot read properties of null (reading 'startsWith')")
  err.code = 'gateway/internal'
  rt.warn('ds-bot: state check failed: %s', err)
  await new Promise(resolve => setTimeout(resolve, 30))

  const report = sent.find(item => item.type === 'error')
  assert.ok(report, 'expected error telemetry report')
  assert.equal(report.error_name, 'TypeError')
  assert.equal(report.error_code, 'gateway/internal')
  const validated = validatePayload(report, now)
  assert.equal(validated.ok, true, validated.error)

  // API-source internal failures also preserve Error.name even when error.code is omitted.
  const apiErr = new RangeError('out of bounds')
  rt.noteFailure({ source: 'api', text: `state: ${apiErr.message}`, errorName: apiErr.name, code: apiErr.name, stack: apiErr.stack })
  await new Promise(resolve => setTimeout(resolve, 30))
  const apiReport = sent.find(item => item.type === 'error' && item.error_name === 'RangeError')
  assert.ok(apiReport, 'expected RangeError telemetry report from api noteFailure')
  assert.equal(apiReport.error_code, undefined)
  assert.equal(validatePayload(apiReport, now).ok, true)
})

test('telemetry reads ctx.get("settings") safely on strict Cordis Context, forwards expectedRevision, and propagates mutate failures', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-strict-ctx-'))
  const env = makeRt(home)
  try {
    // Strict Cordis Context throws if `ctx.settings` is accessed directly without inject.
    Object.defineProperty(env.rt.ctx, 'settings', {
      configurable: true,
      get() { throw new Error('cannot get property "settings" without inject') },
    })
    let settingsSvc = undefined
    env.rt.ctx.get = name => (name === 'settings' ? settingsSvc : undefined)

    // Must not throw when settings service is absent.
    const s0 = env.rt.telemetry.status()
    assert.equal(s0.dshSessionLogWritable, true)
    assert.equal('dshSessionLogMaxBytes' in s0, false, 'non-volatile maxBytes is not exposed')

    // When settings service is present, passes expectedRevision and propagates mutate failure without corrupting state.
    const mutateCalls = []
    let failNext = false
    settingsSvc = {
      writable: true,
      describe: () => [{ ns: 'session-log-deepseek', revision: 7, value: { enabled: false }, base: { enabled: false }, user: {} }],
      mutate: async (ns, ops, expectedRevision) => {
        mutateCalls.push({ ns, ops, expectedRevision })
        if (failNext) throw Object.assign(new Error('revision conflict'), { code: 'SETTINGS_CONFLICT' })
      },
    }
    const okStatus = await env.rt.telemetry.update({ dshSessionLog: true })
    assert.equal(okStatus.dshSessionLog, true)
    assert.deepEqual(mutateCalls, [{ ns: 'session-log-deepseek', ops: [{ op: 'set', path: ['enabled'], value: true }], expectedRevision: 7 }])

    failNext = true
    await assert.rejects(() => env.rt.telemetry.update({ dshSessionLog: false }), { code: 'SETTINGS_CONFLICT' })
    assert.equal(env.rt.telemetry.status().dshSessionLog, true, 'failed DSH mutate leaves local dshSessionLog unchanged')

    // Read-only settings profile refuses dshSessionLog writes instead of reporting success.
    settingsSvc.writable = false
    assert.equal(env.rt.telemetry.status().dshSessionLogWritable, false)
    await assert.rejects(() => env.rt.telemetry.update({ dshSessionLog: false }), { code: 'bot/refused' })
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('consent withdrawal paired with a blocked DSH settings write still disables errors even if a notice-only ack arrives concurrently', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-withdraw-race-'))
  let releaseMutate = () => {}
  const env = makeRt(home)
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: true })
    assert.equal(env.rt.telemetry.status().errors, true)

    let mutateStarted
    const started = new Promise(resolve => { mutateStarted = resolve })
    const gate = new Promise(resolve => { releaseMutate = resolve })
    env.rt.ctx.get = name => (name === 'settings'
      ? {
          writable: true,
          describe: () => [{ ns: 'session-log-deepseek', revision: 1, value: { enabled: true }, base: { enabled: false }, user: {} }],
          mutate: async () => {
            mutateStarted()
            await gate
          },
        }
      : undefined)

    // Withdrawal submitted together with a DSH settings change stalls in settings.mutate.
    const withdrawing = env.rt.telemetry.update({ noticeAccepted: false, dshSessionLog: false })
    await started

    // A concurrent notice-only ack arrives while withdrawal is blocked.
    await env.rt.telemetry.update({ noticeAccepted: true })

    // Withdrawal finishes: noticeAccepted stays true, but usage & errors MUST be disabled.
    releaseMutate()
    await withdrawing

    assert.equal(env.rt.telemetry.status().noticeAccepted, true)
    assert.equal(env.rt.telemetry.status().usage, false)
    assert.equal(env.rt.telemetry.status().errors, false)
    assert.equal(
      await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns', stack: 'at f (/x/ds-bot/src/host/turns.js:1:1)' }),
      false,
    )
    assert.equal(env.sent.filter(payload => payload.type === 'error').length, 0)
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('re-enabling usage or errors while an earlier revocation awaits slow settings.mutate resumes reporting immediately', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-reoptin-race-'))
  let releaseMutate = () => {}
  let mutateStarted
  const started = new Promise(resolve => { mutateStarted = resolve })
  const gate = new Promise(resolve => { releaseMutate = resolve })
  let clock = Date.parse('2026-11-25T10:00:00Z')
  const env = makeRt(home, {
    now: () => clock,
    settings: {
      writable: true,
      describe: () => [],
      mutate: async () => {
        mutateStarted()
        await gate
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sent.filter(payload => payload.type === 'daily').length, 1)

    // Move to the next day so a fresh daily ping is eligible.
    clock = Date.parse('2026-11-26T10:00:00Z')

    // Revocation stalls in settings.mutate...
    const revoking = env.rt.telemetry.update({ usage: false, errors: false, dshSessionLog: false })
    await started

    // ...and the user immediately re-enables both channels before settings.mutate finishes.
    await env.rt.telemetry.update({ usage: true, errors: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sent.filter(payload => payload.type === 'daily').length, 2, 're-enabling usage must not stay suppressed by the superseded revocation')
    assert.equal(
      await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', code: 'ENOENT', where: 'turns', stack: 'at f (/x/ds-bot/src/host/turns.js:1:1)' }),
      true,
      're-enabling errors must not stay suppressed by the superseded revocation',
    )

    releaseMutate()
    await revoking
    assert.equal(env.rt.telemetry.status().usage, true)
    assert.equal(env.rt.telemetry.status().errors, true)
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('explicit noticeAccepted: false invalidates stalled in-flight dshSessionLog and dshFeedbackTelemetry opt-ins', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-withdraw-dsh-'))
  let releaseMutate = () => {}
  let mutateStarted
  const started = new Promise(resolve => { mutateStarted = resolve })
  const gate = new Promise(resolve => { releaseMutate = resolve })
  const env = makeRt(home, {
    settings: {
      writable: true,
      describe: () => [],
      mutate: async () => {
        mutateStarted()
        await gate
      },
    },
  })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: false })
    const optingIn = env.rt.telemetry.update({ dshSessionLog: true, dshFeedbackTelemetry: true })
    await started

    await env.rt.telemetry.update({ noticeAccepted: false })
    releaseMutate()
    await optingIn

    const st = env.rt.telemetry.status()
    assert.equal(st.noticeAccepted, false)
    assert.equal(st.dshSessionLog, false, 'stale in-flight dshSessionLog opt-in must not commit after noticeAccepted: false')
    assert.equal(st.dshFeedbackTelemetry, false, 'stale in-flight dshFeedbackTelemetry opt-in must not commit after noticeAccepted: false')
  } finally {
    releaseMutate()
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('telemetry blocks noteError and marks private-member rooms and private archives as private', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-private-where-'))
  const env = makeRt(home)
  env.rt.state.rooms.rPriv = {
    id: 'rPriv',
    name: 'Secret Council',
    sessionId: 'rPriv-sess',
    members: ['pub1', 'priv1'],
    sessions: { pub1: 'rPriv-pub-sess', priv1: 'rPriv-priv-sess' },
  }
  env.rt.state.privateArchives.push({ id: 'arch-2', name: 'OldDiary', archivePath: '/private/archives/arch-2', sessionIds: ['arch-2-sess'] })
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: false, errors: true })
    assert.equal(env.rt.telemetry.isPrivateSession('rPriv-sess'), true)
    assert.equal(env.rt.telemetry.isPrivateSession('rPriv-pub-sess'), true)
    assert.equal(
      await env.rt.telemetry.noteError({ source: 'turn', errorName: 'TypeError', where: 'group "Secret Council"' }),
      false,
    )
    assert.equal(
      await env.rt.telemetry.noteError({ source: 'turn', errorName: 'TypeError', sessionId: 'rPriv-pub-sess' }),
      false,
    )
    assert.equal(
      await env.rt.telemetry.noteError({ source: 'host', errorName: 'TypeError', where: '/private/archives/arch-2' }),
      false,
    )
    assert.equal(env.sent.filter(payload => payload.type === 'error').length, 0)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

async function waitForPing(env, expectedCount, expectedDay) {
  for (let i = 0; i < 400; i += 1) {
    if (env.sent.length >= expectedCount && env.rt.telemetry.status().lastPingDay === expectedDay) {
      await new Promise(r => setTimeout(r, 20))
      return
    }
    await new Promise(r => setTimeout(r, 10))
  }
  assert.fail(`waitForPing timed out waiting for count=${expectedCount} day=${expectedDay} (sent=${env.sent.length}, lastPingDay=${env.rt.telemetry.status().lastPingDay})`)
}

test('prev_day settlement reports coarse non-private model usage and full turns for full post-consent days only', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-prevday-'))
  let currentNow = Date.parse('2026-11-23T09:00:00Z')
  const env = makeRt(home, { now: () => currentNow })
  env.rt.isLocalAgentRoute = p => p === 'local-agent-codex'
  env.rt.state.rooms.rPriv = { id: 'rPriv', name: 'PrivateRoom', members: ['pub1', 'priv1'] }
  env.rt.usageDayRows = async (day) => {
    if (day === '2026-11-23') {
      return [
        { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 200_000, cacheRead: 0, cacheWrite: 0, output: 20_000, calls: 10 },
      ]
    }
    if (day !== '2026-11-24') return []
    return [
      // Public bot on official DeepSeek
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 124_000, cacheRead: 486_000, cacheWrite: 0, output: 31_000, calls: 25 },
      // Public bot on custom corporate gateway -> must collapse to 'custom'
      { session: 'pub2', owner: 'pub2', provider: 'my-secret-corp-gateway', input: 52_000, cacheRead: 0, cacheWrite: 11_000, output: 19_000, calls: 8 },
      // Public bot on local agent route -> must collapse to 'local-agent'
      { session: 'pub1', owner: 'pub1', provider: 'local-agent-codex', input: 28_000, cacheRead: 12_000, cacheWrite: 0, output: 6_000, calls: 4 },
      // Private bot direct session -> must be excluded
      { session: 'priv1', owner: 'priv1', provider: 'anthropic', input: 999_000, cacheRead: 0, cacheWrite: 0, output: 100_000, calls: 50 },
      // Private archived session -> must be excluded
      { session: 'archived-sess-1', owner: 'archived-priv', provider: 'openai', input: 888_000, cacheRead: 0, cacheWrite: 0, output: 99_000, calls: 40 },
      // Private-member room -> must be excluded
      { session: 'rPriv-sess', owner: 'room:rPriv', provider: 'google', input: 777_000, cacheRead: 0, cacheWrite: 0, output: 88_000, calls: 30 },
      // Offline/unknown session when private bots exist -> fail-closed excluded
      { session: 'unknown-offline-sess', owner: '', provider: 'mistral', input: 666_000, cacheRead: 0, cacheWrite: 0, output: 77_000, calls: 20 },
    ]
  }
  try {
    // Day 1 (Nov 23): opt in.
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
    await waitForPing(env, 1, '2026-11-23')
    assert.equal(env.sent.length, 1)
    assert.equal(env.sent[0].prev_day, undefined)

    // Day 2 (Nov 24): opt-in day (Nov 23) may contain pre-consent hours, so MUST NOT be settled.
    currentNow = Date.parse('2026-11-24T09:00:00Z')
    assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
    assert.equal(env.sent.length, 2)
    assert.equal(env.sent[1].day, '2026-11-24')
    assert.equal(env.sent[1].turns_bucket, '0')
    assert.equal(env.sent[1].prev_day, undefined)

    // Simulate 8 public turns and 10 private turns during full post-consent Day 2 (Nov 24).
    const onSession = env.listeners.get('session/event') ?? []
    for (let i = 0; i < 8; i += 1) {
      for (const fn of onSession) fn({ id: 'pub1' }, { type: 'turn/end' })
    }
    for (let i = 0; i < 10; i += 1) {
      for (const fn of onSession) fn({ id: 'priv1' }, { type: 'turn/end' })
    }

    // Day 3 (Nov 25): settles complete Day 2 (Nov 24).
    currentNow = Date.parse('2026-11-25T09:00:00Z')
    const ok = await env.rt.telemetry.maybeSendDaily()
    assert.equal(ok, true)
    assert.equal(env.sent.length, 3)

    const p3 = env.sent[2]
    assert.equal(p3.day, '2026-11-25')
    assert.deepEqual(p3.prev_day, {
      day: '2026-11-24',
      turns_bucket: '6-20',
      model_usage: [
        { provider: 'custom', in_10k: 5, cr_10k: 0, cw_10k: 1, out_10k: 2, calls: 8 },
        { provider: 'deepseek-official', in_10k: 12, cr_10k: 49, cw_10k: 0, out_10k: 3, calls: 25 },
        { provider: 'local-agent', in_10k: 3, cr_10k: 1, cw_10k: 0, out_10k: 1, calls: 4 },
      ],
    })
    const serialized = JSON.stringify(p3)
    assert.equal(serialized.includes('my-secret-corp-gateway'), false)
    assert.equal(serialized.includes('anthropic'), false)
    assert.equal(serialized.includes('openai'), false)
    assert.equal(serialized.includes('google'), false)
    assert.equal(serialized.includes('mistral'), false)
    assert.equal(validatePayload(p3, currentNow).ok, true)

    // Exact sent payload (including prev_day) is visible in recentSent inspector.
    const st = env.rt.telemetry.status()
    assert.deepEqual(st.recentSent[0].payload.prev_day, p3.prev_day)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('prev_day privacy guards: never backfill pre-consent, reset-day, cross-month, in-flight reset race, or legacy migration', async () => {
  // 1. Fresh opt-in on Nov 25 must NEVER backfill Nov 24 local usage history.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tel-preconsent-'))
    const now = Date.parse('2026-11-25T10:00:00Z')
    const env = makeRt(home, { now: () => now })
    env.rt.usageDayRows = async () => [
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 500_000, cacheRead: 0, cacheWrite: 0, output: 50_000, calls: 20 },
    ]
    try {
      await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
      await waitForPing(env, 1, '2026-11-25')
      assert.equal(env.sent.length, 1)
      assert.equal(env.sent[0].prev_day, undefined)
    } finally {
      await env.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 2. Crossing a UTC month boundary (Nov 30 -> Dec 1) rotates anon_id and MUST omit prev_day.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tel-month-'))
    let currentNow = Date.parse('2026-11-28T10:00:00Z')
    const env = makeRt(home, { now: () => currentNow })
    env.rt.usageDayRows = async () => [
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 300_000, cacheRead: 0, cacheWrite: 0, output: 30_000, calls: 15 },
    ]
    try {
      await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
      await waitForPing(env, 1, '2026-11-28')
      const novId = env.sent[0].anon_id

      currentNow = Date.parse('2026-11-30T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      currentNow = Date.parse('2026-12-01T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      const decPing = env.sent.at(-1)
      assert.notEqual(decPing.anon_id, novId)
      assert.equal(decPing.prev_day, undefined)
    } finally {
      await env.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 3. Manual resetId on Nov 24 MUST prevent settling Nov 24 on Nov 25 (no reset-day correlation).
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tel-resetday-'))
    let currentNow = Date.parse('2026-11-22T10:00:00Z')
    const env = makeRt(home, { now: () => currentNow })
    env.rt.usageDayRows = async () => [
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 300_000, cacheRead: 0, cacheWrite: 0, output: 30_000, calls: 15 },
    ]
    try {
      await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
      await waitForPing(env, 1, '2026-11-22')

      currentNow = Date.parse('2026-11-24T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      // User resets ID later on Nov 24 after the old ID already pinged on Nov 24.
      await env.rt.telemetry.resetId()

      // On Nov 25, the new ID must NOT settle Nov 24 (the reset day).
      currentNow = Date.parse('2026-11-25T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      assert.equal(env.sent.at(-1).prev_day, undefined)

      // On Nov 26, full post-reset Nov 25 is settled cleanly.
      currentNow = Date.parse('2026-11-26T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      assert.equal(env.sent.at(-1).prev_day?.day, '2026-11-25')
    } finally {
      await env.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 4. Race: calling resetId while usageDayRows is awaiting MUST abort the in-flight send so new ID never ships old prev_day.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tel-reset-race-'))
    let currentNow = Date.parse('2026-11-22T10:00:00Z')
    const env = makeRt(home, { now: () => currentNow })
    let releaseLookup
    let lookupStarted
    const started = new Promise((resolve) => { lookupStarted = resolve })
    env.rt.usageDayRows = async (day) => {
      if (day === '2026-11-24') {
        lookupStarted()
        await new Promise((resolve) => { releaseLookup = resolve })
      }
      return [{ session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 300_000, cacheRead: 0, cacheWrite: 0, output: 30_000, calls: 15 }]
    }
    try {
      await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
      await waitForPing(env, 1, '2026-11-22')

      currentNow = Date.parse('2026-11-24T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      const beforeRaceCount = env.sent.length

      currentNow = Date.parse('2026-11-25T10:00:00Z')
      const pendingSend = env.rt.telemetry.maybeSendDaily()
      await started
      await env.rt.telemetry.resetId()
      releaseLookup()
      const sentResult = await pendingSend
      assert.equal(sentResult, false)
      assert.equal(env.sent.length, beforeRaceCount)
    } finally {
      releaseLookup?.()
      await env.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 5. Disabling usage on Nov 24 and re-enabling on Nov 25 MUST NOT backfill Nov 24 or Nov 25.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tel-reenable-'))
    let currentNow = Date.parse('2026-11-22T10:00:00Z')
    const env = makeRt(home, { now: () => currentNow })
    env.rt.usageDayRows = async () => [
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 300_000, cacheRead: 0, cacheWrite: 0, output: 30_000, calls: 15 },
    ]
    try {
      await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
      await waitForPing(env, 1, '2026-11-22')
      await env.rt.telemetry.update({ usage: false })

      currentNow = Date.parse('2026-11-25T10:00:00Z')
      await env.rt.telemetry.update({ usage: true })
      await waitForPing(env, 2, '2026-11-25')
      assert.equal(env.sent.at(-1).prev_day, undefined)

      currentNow = Date.parse('2026-11-26T10:00:00Z')
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      assert.equal(env.sent.at(-1).prev_day, undefined)
    } finally {
      await env.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 6. Legacy telemetry.json lacking usageEnabledSinceDay/anonIdCreatedDay fails closed on upgrade day.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tel-legacy-'))
    const legacy = {
      version: 1,
      noticeAccepted: true,
      noticeVersion: 1,
      usage: true,
      errors: false,
      anonId: '11111111-2222-4333-8444-555555555555',
      anonMonth: '2026-11',
      firstSeenDay: '2026-11-10',
      lastPingDay: '2026-11-24',
      daily: { day: '2026-11-24', turns: 12, features: [] },
      sentErrors: { day: '2026-11-24', countsByDay: {} },
      recentSent: [],
    }
    writeFileSync(join(home, 'telemetry.json'), JSON.stringify(legacy))
    const now = Date.parse('2026-11-25T10:00:00Z')
    const env = makeRt(home, { now: () => now })
    env.rt.usageDayRows = async () => [
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-official', input: 300_000, cacheRead: 0, cacheWrite: 0, output: 30_000, calls: 15 },
    ]
    try {
      assert.equal(await env.rt.telemetry.maybeSendDaily(), true)
      assert.equal(env.sent.length, 1)
      assert.equal(env.sent[0].prev_day, undefined)
    } finally {
      await env.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('prev_day survives restart across midnight and integrates with real usage.sqlite ledger', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-usage-e2e-'))
  try {
    // Day 1 (Nov 23): opt in. Day 2 (Nov 24): record 6 turns and persist telemetry.json.
    let currentNow = Date.parse('2026-11-23T10:00:00Z')
    const env1 = makeRt(home, { now: () => currentNow })
    await env1.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
    await waitForPing(env1, 1, '2026-11-23')
    currentNow = Date.parse('2026-11-24T10:00:00Z')
    assert.equal(await env1.rt.telemetry.maybeSendDaily(), true)
    const onSession = env1.listeners.get('session/event') ?? []
    for (let i = 0; i < 6; i += 1) {
      for (const fn of onSession) fn({ id: 'pub1' }, { type: 'turn/end' })
    }
    // Flush queued persist() before disposing env1.
    await env1.rt.telemetry.update({})
    await env1.dispose()

    // Write real usage calls on Nov 24 into usage.sqlite via sqliteLedger.
    const { DatabaseSync } = await import('node:sqlite')
    const { sqliteLedger } = await import('../src/host/usage.js')
    const db = sqliteLedger(DatabaseSync, join(home, 'usage.sqlite'))
    db.add({
      key: 'k1', session: 'pub1', time: Date.parse('2026-11-24T15:30:00Z'),
      provider: 'deepseek-official', model: 'deepseek-reasoner', kind: 'chat',
      input: 85_000, cacheRead: 210_000, cacheWrite: 0, output: 15_000, calls: 10,
    })
    db.add({
      key: 'k2', session: 'priv1', time: Date.parse('2026-11-24T16:00:00Z'),
      provider: 'anthropic', model: 'claude-opus-4-6', kind: 'chat',
      input: 400_000, cacheRead: 0, cacheWrite: 0, output: 50_000, calls: 12,
    })
    // Outside Nov 24 UTC (Nov 25) -> must not be included in Nov 24 summary.
    db.add({
      key: 'k3', session: 'pub1', time: Date.parse('2026-11-25T00:05:00Z'),
      provider: 'openai', model: 'gpt-5', kind: 'chat',
      input: 90_000, cacheRead: 0, cacheWrite: 0, output: 10_000, calls: 5,
    })
    const nov24StartSlot = Math.floor(Date.parse('2026-11-24T00:00:00Z') / (15 * 60_000))
    const nov24Rows = db.groupsInSlots(nov24StartSlot, nov24StartSlot + 96)
    db.close()

    // Day 3 (Nov 25) restart: telemetry.json reloads Nov 24 turns into prevDaily and sends prev_day.
    const day3 = Date.parse('2026-11-25T08:00:00Z')
    const env2 = makeRt(home, { now: () => day3 })
    env2.rt.usageDayRows = async (day) => (day === '2026-11-24' ? nov24Rows.map(r => ({ ...r, owner: r.session })) : [])
    const ok = await env2.rt.telemetry.maybeSendDaily()
    assert.equal(ok, true)
    assert.equal(env2.sent.length, 1)
    assert.deepEqual(env2.sent[0].prev_day, {
      day: '2026-11-24',
      turns_bucket: '6-20',
      model_usage: [
        { provider: 'deepseek-official', in_10k: 9, cr_10k: 21, cw_10k: 0, out_10k: 2, calls: 10 },
      ],
    })
    assert.equal(validatePayload(env2.sent[0], day3).ok, true)
    await env2.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('provider alias normalization, prototype safety, 100B cap, and fail-closed mixed-room privacy', async () => {
  // 1. Built-in aliases and catalog providers normalize cleanly, and prototype keys never throw.
  assert.equal(normalizeProvider('deepseek/deepseek-chat'), 'deepseek-official')
  assert.equal(normalizeProvider('deepseek-account-platform/default'), 'deepseek-account')
  assert.equal(normalizeProvider('amazon-bedrock/claude'), 'bedrock')
  assert.equal(normalizeProvider('google-vertex/gemini'), 'vertex')
  assert.equal(normalizeProvider('openai-codex/gpt-5'), 'openai-chatgpt')
  assert.equal(normalizeProvider('github-copilot/gpt-5'), 'github-copilot')
  assert.equal(normalizeProvider('nvidia/llama'), 'nvidia')
  assert.equal(normalizeProvider('my-private-gateway/model-x'), 'custom')
  assert.equal(normalizeProvider('constructor/model-x'), 'custom')
  assert.equal(normalizeProvider('__proto__/model-x'), 'custom')
  assert.equal(normalizeProvider('toString/model-x'), 'custom')

  // 2. Proven public sessions settle up to the 100B / 500K caps, while an unloaded subagent session
  //    billed to a public Bot (which could originate from a mixed-member private room) remains fail-closed.
  const home = mkdtempSync(join(tmpdir(), 'dsb-tel-cap-and-privacy-'))
  let currentNow = Date.parse('2026-11-23T09:00:00Z')
  const env = makeRt(home, { now: () => currentNow })
  env.rt.usageDayRows = async (day) => {
    if (day !== '2026-11-24') return []
    return [
      // Known public bot direct session with >10B cache_read (25B) and >100K calls (200K)
      { session: 'pub1', owner: 'pub1', provider: 'deepseek-account-platform', input: 500_000, cacheRead: 25_000_000_000, cacheWrite: 0, output: 100_000, calls: 200_000 },
      // Extreme >100B value clamps cleanly to 10_000_000 (100B) and >500K calls clamps to 500_000
      { session: 'pub2', owner: 'pub2', provider: 'amazon-bedrock', input: 2_000_000_000_000, cacheRead: 0, cacheWrite: 0, output: 0, calls: 999_999 },
      // Prototype-key custom provider must collapse to 'custom' without throwing
      { session: 'pub1', owner: 'pub1', provider: 'constructor', input: 20_000, cacheRead: 0, cacheWrite: 0, output: 10_000, calls: 2 },
      // Unloaded subagent session billed to a public Bot (e.g. mixed-member private room) -> MUST fail closed
      { session: 'rPriv-pub-unloaded-subagent', owner: 'pub1', provider: 'anthropic', input: 100_000, cacheRead: 0, cacheWrite: 0, output: 10_000, calls: 5 },
      // Empty session under agent:* -> MUST fail closed when private Bots exist
      { session: '', owner: 'agent:classic', provider: 'openai', input: 100_000, cacheRead: 0, cacheWrite: 0, output: 10_000, calls: 5 },
    ]
  }
  try {
    await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: false })
    await waitForPing(env, 1, '2026-11-23')

    currentNow = Date.parse('2026-11-24T09:00:00Z')
    assert.equal(await env.rt.telemetry.maybeSendDaily(), true)

    currentNow = Date.parse('2026-11-25T09:00:00Z')
    assert.equal(await env.rt.telemetry.maybeSendDaily(), true)

    const p3 = env.sent.at(-1)
    assert.deepEqual(p3.prev_day, {
      day: '2026-11-24',
      turns_bucket: '0',
      model_usage: [
        { provider: 'bedrock', in_10k: 10_000_000, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 500_000 },
        { provider: 'custom', in_10k: 2, cr_10k: 0, cw_10k: 0, out_10k: 1, calls: 2 },
        { provider: 'deepseek-account', in_10k: 50, cr_10k: 2_500_000, cw_10k: 0, out_10k: 10, calls: 200_000 },
      ],
    })
    assert.equal(validatePayload(p3, currentNow).ok, true)
  } finally {
    await env.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
