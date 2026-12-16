import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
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

function setup(team, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-computer-race-'))
  const { writeFileSync } = process.getBuiltinModule('node:fs')
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home })
  return { ctx, home, rt }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

async function boot(t, computer, services = {}) {
  const team = structuredClone(TEAM)
  if (computer !== undefined) team.bots.w1.computer = computer
  const { ctx, home, rt } = setup(team, services)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-race' },
    async () => ({ windows: [{ pid: 60, name: 'Notes', path: '/Applications/Notes.app' }] }))
  return { ctx, home, rt, gate }
}

async function openAsk(rt, gate, { signal, callId = `c-${Math.random()}` } = {}) {
  const pending = gate({ name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId, ...(signal === undefined ? {} : { signal }) }, async () => 'allowed')
  await tick()
  const ask = Object.values(rt.computerLive().asks).find(item => item.callId === callId) ?? Object.values(rt.computerLive().asks).at(-1)
  assert.notEqual(ask, undefined)
  return { pending, ask }
}

function controlTransactionalSaves(rt, { failFirst = false } = {}) {
  const realSave = rt.save
  let releaseWrite
  let markStarted
  const writeGate = new Promise(resolve => { releaseWrite = resolve })
  const started = new Promise(resolve => { markStarted = resolve })
  const commits = []
  let transactional = 0
  rt.save = async (options = {}) => {
    if (typeof options.stage !== 'function') return realSave(options)
    transactional++
    markStarted()
    const undo = options.stage()
    undo?.()
    options.beforeCommit?.()
    await writeGate
    if (failFirst && transactional === 1) throw new Error('disk full')
    options.beforeCommit?.()
    options.commit?.()
    commits.push(rt.botOf('w1')?.computer?.level ?? 'background')
  }
  return {
    started,
    commits,
    release: () => releaseWrite(),
    restore: () => { rt.save = realSave },
  }
}

test('a cancelled Full answer does not commit or overwrite the queued downgrade and grants', async (t) => {
  const grant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
  const { rt, gate } = await boot(t, { level: 'foreground', apps: { 'com.apple.Notes': grant } })
  const ac = new AbortController()
  const { pending, ask } = await openAsk(rt, gate, { signal: ac.signal, callId: 'c-cancel-race' })
  const save = controlTransactionalSaves(rt)
  const answering = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
  await save.started
  ac.abort()
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  save.release()
  assert.equal(await answering, false)
  assert.equal(await off, true)
  assert.equal((await pending).kind, 'deny')
  assert.deepEqual(save.commits, ['off'])
  assert.equal(rt.botOf('w1').computer?.level, 'off')
  assert.deepEqual(rt.botOf('w1').computer?.apps, { 'com.apple.Notes': grant })
  save.restore()
})

test('a queued downgrade supersedes an in-flight Full answer and the old card cannot bypass it', async (t) => {
  const { rt, gate } = await boot(t, { level: 'foreground' })
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-downgrade-race' })
  const save = controlTransactionalSaves(rt)
  const answering = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
  await save.started
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  save.release()
  assert.equal(await answering, false)
  assert.equal(await off, true)
  assert.deepEqual(save.commits, ['off'])
  assert.equal(rt.botOf('w1').computer?.level, 'off')
  assert.equal(Object.keys(rt.computerLive().asks).length, 1, 'the unanswered card stays open instead of being approved under Full')
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' }), true)
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.match(outcome.reason, /cannot run click/)
  save.restore()
})

test('a failed transactional save leaves no speculative level for the next mutation', async (t) => {
  const { rt } = await boot(t)
  const save = controlTransactionalSaves(rt, { failFirst: true })
  const failing = rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  await save.started
  assert.equal(rt.botOf('w1').computer?.level, undefined, 'the in-flight write must not be visible in memory')
  save.release()
  await assert.rejects(failing, /disk full/)
  assert.equal(rt.botOf('w1').computer?.level, undefined)
  save.restore()
  assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' }), true)
  assert.equal(rt.botOf('w1').computer?.level, 'foreground')
})

test('Full access and downgrade persist through the real store without speculative rollback writes', async (t) => {
  const { home, rt, gate } = await boot(t)
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-real-store' })
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), true)
  assert.equal(await pending, 'allowed')
  let saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.w1.computer?.level, 'full')
  assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' }), true)
  saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.w1.computer?.level, 'off')
})


const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve: () => resolve() }
}

const waitFor = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error(`condition did not become true: ${JSON.stringify(check())}`)
}

test('an Always grant transaction vetoes a cancelled call before commit and never executes it', async (t) => {
  const { rt, gate } = await boot(t, { level: 'foreground' })
  const ac = new AbortController()
  const { pending, ask } = await openAsk(rt, gate, { signal: ac.signal, callId: 'c-always-abort' })
  const save = controlTransactionalSaves(rt)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await save.started
  ac.abort()
  save.release()
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.match(outcome.reason, /cancelled/)
  assert.equal(rt.botOf('w1').computer?.apps, undefined)
  assert.deepEqual(save.commits, [])
  save.restore()
})

test('an Always grant transaction vetoes a queued downgrade before commit and never executes it', async (t) => {
  const { rt, gate } = await boot(t, { level: 'foreground' })
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-always-downgrade' })
  const save = controlTransactionalSaves(rt)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await save.started
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  save.release()
  assert.equal(await off, true)
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.equal(rt.botOf('w1').computer?.level, 'off')
  assert.equal(rt.botOf('w1').computer?.apps, undefined)
  assert.deepEqual(save.commits, ['off'])
  save.restore()
})

test('a driver Always grant committed while a downgrade queues is still refused before provider execution', async (t) => {
  const { rt, gate } = await boot(t, { level: 'foreground' })
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-postgrant-downgrade' })
  const realSave = rt.save
  const hold = deferred()
  let delayed = false
  rt.save = async (options = {}) => {
    const result = await realSave(options)
    if (typeof options.stage === 'function' && !delayed) {
      delayed = true
      await hold.promise
    }
    return result
  }
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await waitFor(() => rt.botOf('w1').computer?.apps?.['/Applications/Notes.app'] !== undefined)
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  hold.resolve()
  assert.equal(await off, true)
  rt.save = realSave
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.match(outcome.reason, /newer computer-use level|cannot run click/)
  assert.equal(rt.botOf('w1').computer?.level, 'off')
})

test('the native macOS ask path rechecks a queued downgrade after its grant commits', async (t) => {
  const { ctx, rt } = await boot(t, { level: 'foreground' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const subject = { name: 'Notes', id: 'com.apple.Notes' }
  const answering = consent({
    agent: { id: 'w1', session: { id: 'w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => assert.fail('computerConsent should answer'))
  await tick()
  const ask = Object.values(rt.computerLive().asks)[0]
  const realSave = rt.save
  const hold = deferred()
  let delayed = false
  rt.save = async (options = {}) => {
    const result = await realSave(options)
    if (typeof options.stage === 'function' && !delayed) {
      delayed = true
      await hold.promise
    }
    return result
  }
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await waitFor(() => rt.botOf('w1').computer?.apps?.['com.apple.Notes'] !== undefined)
  const view = rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  hold.resolve()
  assert.equal(await view, true)
  rt.save = realSave
  assert.deepEqual(await answering, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.equal(rt.botOf('w1').computer?.level, 'view')
  assert.notEqual(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined, 'the committed grant may remain, but it cannot authorize this execution')
})

test('a committed Full answer settles before the real store post-rename stat window, and an aborted call is still refused', async (t) => {
  const { home, rt, gate } = await boot(t)
  const bot = rt.botOf('w1')
  let storedLevel
  let fullWrites = 0
  const computer = {}
  Object.defineProperty(computer, 'level', {
    enumerable: true,
    configurable: true,
    get: () => storedLevel,
    set: (value) => {
      storedLevel = value
      if (value === 'full') {
        fullWrites += 1
        if (fullWrites === 2) queueMicrotask(() => {
          ac.abort()
          void rt.computerEndpoint('stop', { botId: 'w1' })
        })
      }
    },
  })
  bot.computer = computer
  const ac = new AbortController()
  const { pending, ask } = await openAsk(rt, gate, { signal: ac.signal, callId: 'c-full-stat-stop' })
  const answering = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
  assert.equal(await answering, true)
  assert.equal(rt.botOf('w1').computer?.level, 'full')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w1.computer?.level, 'full')
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.match(outcome.reason, /cancelled/)
})

test('setLevel full does not resolve old asks when a newer downgrade queues behind its commit', async (t) => {
  const { rt, gate } = await boot(t)
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-settings-full-downgrade' })
  const realSave = rt.save
  const hold = deferred()
  let delayed = false
  rt.save = async (options = {}) => {
    const result = await realSave(options)
    if (typeof options.stage === 'function' && !delayed) {
      delayed = true
      await hold.promise
    }
    return result
  }
  const full = rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' })
  await waitFor(() => rt.botOf('w1').computer?.level === 'full')
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  hold.resolve()
  assert.equal(await full, true)
  assert.equal(await off, true)
  rt.save = realSave
  assert.equal(Object.keys(rt.computerLive().asks).length, 1, 'the stale card must not be approved as Full behind the downgrade')
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' }), true)
  assert.equal((await pending).kind, 'deny')
})

test('a legacy macOS delayed Always grant cannot resurrect an app revoked before getApp returned', async (t) => {
  const { ctx, rt } = await boot(t, { level: 'background' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const resultGate = deferred()
  const waitingAtResult = deferred()
  const pending = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-legacy-revoke' }, async () => {
    const answer = await consent({ agent: { id: 'w1' }, questions: [{
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: 'Application: /System/Applications/Notes.app/Contents/MacOS/Notes\nTask access applies to the selected application instance, including its launch if needed.',
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }] }, async () => assert.fail('computerConsent should answer'))
    assert.equal(answer.answers[0].selected[0], 'Allow for this task')
    waitingAtResult.resolve()
    await resultGate.promise
    return { isError: false, value: { appHandle: 'h-revoked', pid: 42, name: 'Notes', bundleId: 'com.apple.Notes' } }
  })
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await waitingAtResult.promise
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
  resultGate.resolve()
  const outcome = await pending
  assert.equal(outcome.isError, true)
  assert.match(outcome.error.message, /revoked or stopped|cancelled/)
  assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined)
})

test('grant and revoke rollback preserve an own __proto__ app entry and the original apps object', async (t) => {
  const { ctx, rt } = await boot(t, { level: 'foreground' })
  const originalGrant = { name: 'Proto', id: '__proto__', grantedAt: 1 }
  const originalApps = {}
  rt.botOf('w1').computer = { level: 'foreground', apps: originalApps }
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const save = controlTransactionalSaves(rt, { failFirst: true })
  const answering = consent({
    agent: { id: 'w1', session: { id: 'w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Proto', id: '__proto__' } }, options: [] }],
  }, async () => assert.fail('computerConsent should answer'))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  save.release()
  await assert.rejects(answering, /disk full/)
  assert.equal(rt.botOf('w1').computer.apps, originalApps)
  assert.equal(Object.hasOwn(originalApps, '__proto__'), false)
  assert.equal(originalApps.__proto__, Object.prototype)
  assert.equal(Object.getPrototypeOf(originalApps), Object.prototype)
  save.restore()

  Object.defineProperty(originalApps, '__proto__', { value: originalGrant, writable: true, enumerable: true, configurable: true })
  const failingRevoke = controlTransactionalSaves(rt, { failFirst: true })
  const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '__proto__' })
  await failingRevoke.started
  failingRevoke.release()
  await assert.rejects(revoking, /disk full/)
  assert.equal(rt.botOf('w1').computer.apps, originalApps)
  assert.equal(Object.hasOwn(originalApps, '__proto__'), true)
  assert.equal(originalApps.__proto__, originalGrant)
  assert.equal(Object.getPrototypeOf(originalApps), Object.prototype)
  failingRevoke.restore()
})

test('a save that drops the transaction commit is a hard failure and does not mutate memory', async (t) => {
  const { rt } = await boot(t)
  const realSave = rt.save
  rt.save = async (options = {}) => {
    if (typeof options.stage === 'function') {
      const undo = options.stage()
      undo?.()
    }
  }
  await assert.rejects(rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' }), /transaction commit/)
  assert.equal(rt.botOf('w1').computer?.level, undefined)
  rt.save = realSave
  assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' }), true)
  assert.equal(rt.botOf('w1').computer?.level, 'foreground')
})

test('driver guard re-verifies Full exemption and cancellation after awaiting driver session init', async (t) => {
  // 1. Downgrade Full -> background during ensureDriverSession refuses ungranted app before next().
  {
    const { ctx, rt, gate } = await boot(t, { level: 'background' })
    const sessionHold = deferred()
    const sessionStarted = deferred()
    ctx.tools = {
      get: (name) => name === 'cua_driver_native__start_session'
        ? { execute: async () => { sessionStarted.resolve(); await sessionHold.promise } }
        : undefined,
    }
    const { pending, ask } = await openAsk(rt, gate, { callId: 'c-driver-init-downgrade' })
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), true)
    await sessionStarted.promise
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' }), true)
    sessionHold.resolve()
    const outcome = await pending
    assert.equal(outcome.kind, 'deny')
    assert.match(outcome.reason, /no longer has access|replaced the consent/)
  }

  // 2. Abort during ensureDriverSession refuses before next().
  {
    const { ctx, gate } = await boot(t, { level: 'full' })
    const sessionHold = deferred()
    const sessionStarted = deferred()
    ctx.tools = {
      get: (name) => name === 'cua_driver_native__start_session'
        ? { execute: async () => { sessionStarted.resolve(); await sessionHold.promise } }
        : undefined,
    }
    const ac = new AbortController()
    let reachedNext = false
    const pending = gate(
      { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-driver-init-abort', signal: ac.signal },
      async () => { reachedNext = true; return 'allowed' },
    )
    await sessionStarted.promise
    ac.abort()
    sessionHold.resolve()
    const outcome = await pending
    assert.equal(outcome.kind, 'deny')
    assert.equal(reachedNext, false)
    assert.match(outcome.reason, /cancelled/)
  }
})

test('legacy macOS delayed getApp Once decision is refused when revoked by bundleId before getApp returns', async (t) => {
  const { ctx, rt } = await boot(t, { level: 'background' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const resultGate = deferred()
  const waitingAtResult = deferred()
  const pending = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-legacy-once-revoke' }, async () => {
    const answer = await consent({ agent: { id: 'w1' }, questions: [{
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: 'Application: /System/Applications/Notes.app/Contents/MacOS/Notes\nTask access applies to the selected application instance, including its launch if needed.',
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }] }, async () => assert.fail('computerConsent should answer'))
    assert.equal(answer.answers[0].selected[0], 'Allow for this task')
    waitingAtResult.resolve()
    await resultGate.promise
    return { isError: false, value: { appHandle: 'h-once-revoked', pid: 43, name: 'Notes', bundleId: 'com.apple.Notes' } }
  })
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' }), true)
  await waitingAtResult.promise
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
  resultGate.resolve()
  const outcome = await pending
  assert.equal(outcome.isError, true)
  assert.match(outcome.error.message, /revoked or stopped|cancelled/)
})

test('view-level Bot legacy getApp Always grant preserves observe kind and persists', async (t) => {
  const { ctx, rt } = await boot(t, { level: 'view' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const pending = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-view-observe-always' }, async () => {
    const answer = await consent({ agent: { id: 'w1' }, questions: [{
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: 'Application: /System/Applications/Notes.app/Contents/MacOS/Notes\nTask access applies to the selected application instance, including its launch if needed.',
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }] }, async () => assert.fail('computerConsent should answer'))
    assert.equal(answer.answers[0].selected[0], 'Allow for this task')
    return { isError: false, value: { appHandle: 'h-view-ok', pid: 44, name: 'Notes', bundleId: 'com.apple.Notes' } }
  })
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  const outcome = await pending
  assert.equal(outcome.isError, false)
  assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes']?.id, 'com.apple.Notes')
})

test('revoking an unrelated app does not cancel another app Always grant in flight', async (t) => {
  const otherGrant = { name: 'Other', id: 'com.apple.Other', grantedAt: 1 }
  const { ctx, rt } = await boot(t, { level: 'background', apps: { 'com.apple.Other': otherGrant } })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const save = controlTransactionalSaves(rt)
  const answering = consent({
    agent: { id: 'w1', session: { id: 'w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes', id: 'com.apple.Notes' } }, options: [] }],
  }, async () => assert.fail('computerConsent should answer'))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await save.started
  const revokingOther = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Other' })
  save.release()
  const answer = await answering
  assert.equal(await revokingOther, true)
  assert.equal(answer.answers[0].selected[0], 'Allow for this session')
  assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes']?.id, 'com.apple.Notes')
  assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Other'], undefined)
  save.restore()
})

test('takeover during driver session init aborts gate, keeps user control, and never calls next()', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const sessionHold = deferred()
  const sessionStarted = deferred()
  let observedSignal
  ctx.tools = {
    get: (name) => name === 'cua_driver_native__start_session'
      ? { execute: async (_args, exec) => { observedSignal = exec.signal; sessionStarted.resolve(); await sessionHold.promise } }
      : undefined,
  }
  let reachedNext = false
  const pending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-driver-takeover' },
    async () => { reachedNext = true; return 'allowed' },
  )
  await sessionStarted.promise
  assert.equal(await rt.computerEndpoint('takeover', { botId: 'w1' }), true)
  assert.equal(observedSignal?.aborted, true)
  sessionHold.resolve()
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.equal(reachedNext, false)
  assert.equal(rt.computerLive().bots.w1.state, 'user')
  assert.equal(rt.computerLive().leases.length, 0)
})

test('stop all cancels an idle Bot awaiting driver session init before it reaches next()', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const sessionHold = deferred()
  const sessionStarted = deferred()
  let observedSignal
  ctx.tools = {
    get: (name) => name === 'cua_driver_native__start_session'
      ? { execute: async (_args, exec) => { observedSignal = exec.signal; sessionStarted.resolve(); await sessionHold.promise } }
      : undefined,
  }
  let reachedNext = false
  const pending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-driver-stop-all' },
    async () => { reachedNext = true; return 'allowed' },
  )
  await sessionStarted.promise
  assert.equal(rt.computerLive().bots.w1?.state ?? 'idle', 'idle')
  assert.equal(rt.computerLive().leases.length, 0)
  assert.equal(await rt.computerEndpoint('stop', { all: true }), true)
  assert.equal(observedSignal?.aborted, true)
  sessionHold.resolve()
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.equal(reachedNext, false)
  assert.equal(rt.computerLive().leases.length, 0)
})

test('revoking app B with a shared executable path does not cancel distinct-ID app A Always grant in flight', async (t) => {
  const sharedPath = '/usr/local/bin/shared-runtime'
  const grantB = { name: 'AppB', id: 'com.example.appB', path: sharedPath, grantedAt: 1 }
  const { ctx, rt } = await boot(t, { level: 'background', apps: { 'com.example.appB': grantB } })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const save = controlTransactionalSaves(rt)
  const answering = consent({
    agent: { id: 'w1', session: { id: 'w1' } },
    questions: [{
      id: 'cua-app-access',
      intent: { subject: { name: 'AppA', id: 'com.example.appA', executablePath: sharedPath } },
      options: [],
    }],
  }, async () => assert.fail('computerConsent should answer'))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await save.started
  const revokingB = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.example.appB' })
  save.release()
  const answer = await answering
  assert.equal(await revokingB, true)
  assert.equal(answer.answers[0].selected[0], 'Allow for this session')
  assert.equal(rt.botOf('w1').computer?.apps?.['com.example.appA']?.id, 'com.example.appA')
  assert.equal(rt.botOf('w1').computer?.apps?.['com.example.appB'], undefined)
  save.restore()
})

test('stop all cancels a Bot saving an Always grant after its ask card closes and never reaches next()', async (t) => {
  const { rt, gate } = await boot(t, { level: 'background' })
  let reachedNext = false
  const pending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-stop-all-during-grant-save' },
    async () => { reachedNext = true; return 'allowed' },
  )
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  const save = controlTransactionalSaves(rt)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await save.started
  // Ask card is already closed and Bot control settled back to idle while recordGrant is saving.
  assert.equal(Object.keys(rt.computerLive().asks).length, 0)
  assert.equal(rt.computerLive().bots.w1?.state ?? 'idle', 'idle')
  assert.equal(await rt.computerEndpoint('stop', { all: true }), true)
  save.release()
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.equal(reachedNext, false)
  assert.equal(rt.botOf('w1').computer?.apps, undefined)
  assert.equal(rt.computerLive().leases.length, 0)
  save.restore()
})

test('stop all synchronously cancels all Bots before awaiting stopChat on the first Bot', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  // Add a second Bot w2 on the same runtime.
  rt.state.bots.w2 = { id: 'w2', name: 'Worker2', role: 'worker', computer: { level: 'full' } }
  const origSelfOf = rt.selfOf
  const origIsBotSession = rt.isBotSession
  rt.selfOf = id => (id === 'w2' ? 'w2' : origSelfOf(id))
  rt.isBotSession = id => (id === 'w2' ? true : origIsBotSession(id))
  const w1Started = deferred()
  const w1Hold = deferred()
  const w2Started = deferred()
  const w2Hold = deferred()
  let w2Signal
  ctx.tools = {
    get: (name) => name === 'cua_driver_native__start_session'
      ? {
        execute: async (_args, exec) => {
          if (exec.agent?.id === 'w1') { w1Started.resolve(); await w1Hold.promise }
          else { w2Signal = exec.signal; w2Started.resolve(); await w2Hold.promise }
        },
      }
      : undefined,
  }
  const stopChatHold = deferred()
  const stopChatEntered = deferred()
  rt.stopChat = async (botId) => {
    if (botId === 'w1') {
      stopChatEntered.resolve()
      await stopChatHold.promise
    }
  }
  let w1Reached = false
  let w2Reached = false
  const p1 = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-stop-all-multi-1' },
    async () => { w1Reached = true; return 'allowed' },
  )
  const p2 = gate(
    { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w2' }, callId: 'c-stop-all-multi-2' },
    async () => { w2Reached = true; return 'allowed' },
  )
  await Promise.all([w1Started.promise, w2Started.promise])
  const stopping = rt.computerEndpoint('stop', { all: true })
  await stopChatEntered.promise
  // While stopChat(w1) is still blocked, w2 must ALREADY be cancelled and unable to enter next().
  assert.equal(w2Signal?.aborted, true)
  w2Hold.resolve()
  const outcome2 = await p2
  assert.equal(outcome2.kind, 'deny')
  assert.equal(w2Reached, false)
  stopChatHold.resolve()
  w1Hold.resolve()
  const outcome1 = await p1
  assert.equal(await stopping, true)
  assert.equal(outcome1.kind, 'deny')
  assert.equal(w1Reached, false)
  assert.equal(rt.computerLive().leases.length, 0)
})

test('aborted driver session init and cursor-off do not poison fresh cache for the next call', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  let startCalls = 0
  let cursorCalls = 0
  const firstStartEntered = deferred()
  const firstStartHold = deferred()
  ctx.tools = {
    get: (name) => {
      if (name === 'cua_driver_native__start_session') {
        return {
          execute: async (_args, exec) => {
            startCalls += 1
            if (startCalls === 1) {
              firstStartEntered.resolve()
              await firstStartHold.promise
              if (exec.signal?.aborted) throw new Error('aborted')
            }
            return { isError: false }
          },
        }
      }
      if (name === 'cua_driver_native__set_agent_cursor_enabled') {
        return {
          execute: async () => {
            cursorCalls += 1
            return { isError: false }
          },
        }
      }
      return undefined
    },
  }
  const p1 = gate(
    { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-abort-cache-1' },
    async () => 'allowed',
  )
  await firstStartEntered.promise
  assert.equal(await rt.computerEndpoint('stop', { botId: 'w1' }), true)
  firstStartHold.resolve()
  assert.equal((await p1).kind, 'deny')
  assert.equal(startCalls, 1)
  assert.equal(cursorCalls, 0)

  // The next legitimate call must still run start_session and set_agent_cursor_enabled.
  let reached = false
  const p2 = await gate(
    { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-abort-cache-2' },
    async () => { reached = true; return 'allowed' },
  )
  assert.equal(p2, 'allowed')
  assert.equal(reached, true)
  assert.equal(startCalls, 2)
  assert.equal(cursorCalls, 1)
})

test('stop all during downstream async pre-execute hook or pre-execute-to-execute gap blocks execution', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Part 1: stop all while downstream pre-execute hook is awaiting denies the gate and never runs execute.
  {
    const downstreamEntered = deferred()
    const downstreamHold = deferred()
    const stopChatHold = deferred()
    rt.stopChat = async () => { await stopChatHold.promise }
    const exec = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-downstream-stop' }
    const pending = gate(exec, async () => {
      downstreamEntered.resolve()
      await downstreamHold.promise
      return { kind: 'allow' }
    })
    await downstreamEntered.promise
    const stopping = rt.computerEndpoint('stop', { all: true })
    // Release downstream hook while stopChat is still pending.
    downstreamHold.resolve()
    const decision = await pending
    assert.equal(decision.kind, 'deny')
    stopChatHold.resolve()
    assert.equal(await stopping, true)
  }

  // Part 2: stop all in the microtask gap between gate approval and computerTrack start refuses execution.
  {
    rt.stopChat = async () => {}
    const exec = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-gap-stop' }
    const decision = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'allow')
    assert.equal(await rt.computerEndpoint('stop', { all: true }), true)
    let executed = false
    const result = await track(exec, async () => { executed = true; return { isError: false, value: 'ok' } })
    assert.equal(executed, false)
    assert.equal(result.isError, true)
    assert.match(result.error.message, /stopped or cancelled/)
  }
})

test('takeover then handback during Always grant save vetoes the grant and refuses the old call', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'background' })
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ session: {}, followup() {} })
  let reachedNext = false
  const pending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-takeover-handback-grant' },
    async () => { reachedNext = true; return 'allowed' },
  )
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  const save = controlTransactionalSaves(rt)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
  await save.started
  // Take over AND hand back while recordGrant is still writing.
  assert.equal(await rt.computerEndpoint('takeover', { botId: 'w1' }), true)
  assert.equal(await rt.computerEndpoint('handback', { botId: 'w1' }), true)
  save.release()
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.equal(reachedNext, false)
  assert.equal(rt.botOf('w1').computer?.apps, undefined, 'old Always grant must not persist after takeover during save')
  assert.equal(rt.computerLive().leases.length, 0)
  save.restore()
})

test('unregistered driver setup tools do not populate fresh cache before registration', async (t) => {
  const { ctx, gate } = await boot(t, { level: 'full' })
  let registered = false
  let startCalls = 0
  let cursorCalls = 0
  ctx.tools = {
    get: (name) => {
      if (!registered) return undefined
      if (name === 'cua_driver_native__start_session') {
        return { execute: async () => { startCalls += 1; return { isError: false } } }
      }
      if (name === 'cua_driver_native__set_agent_cursor_enabled') {
        return { execute: async () => { cursorCalls += 1; return { isError: false } } }
      }
      return undefined
    },
  }
  assert.equal(await gate({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-unreg-1' }, async () => 'allowed'), 'allowed')
  assert.equal(startCalls, 0)
  assert.equal(cursorCalls, 0)

  // Register tools later: next call must still initialize session and disable cursor.
  registered = true
  assert.equal(await gate({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-unreg-2' }, async () => 'allowed'), 'allowed')
  assert.equal(startCalls, 1)
  assert.equal(cursorCalls, 1)
})

test('stop all catches approved-not-yet-executing calls even after a concurrent observe ends, and track refusal carries content', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Observe call #1 finishes and calls settleControl while observe call #2 is approved
  // by computerGate and waiting to enter computerTrack.
  const obs1 = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-obs-1' }
  const obs2 = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-obs-2' }
  assert.equal((await gate(obs1, async () => ({ kind: 'allow' }))).kind, 'allow')
  const obs1Hold = deferred()
  const obs1Started = deferred()
  const obs1Run = track(obs1, async () => { obs1Started.resolve(); await obs1Hold.promise; return { isError: false, content: [] } })
  await obs1Started.promise

  assert.equal((await gate(obs2, async () => ({ kind: 'allow' }))).kind, 'allow')
  obs1Hold.resolve()
  await obs1Run

  // Even after obs1 finished, obs2 is still tracked via approvedGates so Stop all cancels it.
  assert.equal(rt.computerLive().bots.w1.state, 'bot')
  assert.equal(await rt.computerEndpoint('stop', { all: true }), true)
  let obs2Executed = false
  const obs2Result = await track(obs2, async () => { obs2Executed = true; return { isError: false, content: [] } })
  assert.equal(obs2Executed, false)
  assert.equal(obs2Result.isError, true)
  assert.equal(Array.isArray(obs2Result.content), true)
  assert.equal(obs2Result.content[0]?.type, 'text')
  assert.match(obs2Result.content[0]?.text ?? '', /stopped or cancelled/)
  assert.equal(rt.computerLive().bots.w1.state, 'idle')
})

test('downgrading Full to View during downstream pre-execute or before computerTrack refuses click before execution', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Part 1: Full -> View committed while downstream pre-execute hook is awaiting.
  {
    const downstreamEntered = deferred()
    const downstreamHold = deferred()
    const exec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-down-pre' }
    const pending = gate(exec, async () => {
      downstreamEntered.resolve()
      await downstreamHold.promise
      return { kind: 'allow' }
    })
    await downstreamEntered.promise
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' }), true)
    downstreamHold.resolve()
    const decision = await pending
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /cannot run click/)
    assert.equal(rt.computerLive().leases.length, 0)
  }

  // Part 2: Full -> View committed in the gap between gate approval and computerTrack entry.
  {
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' }), true)
    const exec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-down-gap' }
    const decision = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(decision.kind, 'allow')
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' }), true)
    let executed = false
    const result = await track(exec, async () => { executed = true; return { isError: false, content: [] } })
    assert.equal(executed, false)
    assert.equal(result.isError, true)
    assert.equal(Array.isArray(result.content), true)
    assert.equal(result.content[0]?.type, 'text')
    assert.match(result.content[0]?.text ?? '', /cannot run click/)
    assert.equal(rt.computerLive().leases.length, 0)
  }
})

test('revoking an existing Always grant during save vetoes handoff, and revoked cua handle fails in Full mode', async (t) => {
  const { ctx, rt, gate } = await boot(t, {
    level: 'background',
    apps: { '/Applications/Notes.app': { name: 'Notes', path: '/Applications/Notes.app', grantedAt: 1 } },
  })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Part 1: revoke-app begins saving while an already-granted click is awaiting downstream pre-execute.
  {
    const downstreamEntered = deferred()
    const downstreamHold = deferred()
    const save = controlTransactionalSaves(rt)
    const exec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-revoke-existing', token: Symbol('t1') }
    const pending = gate(exec, async () => {
      downstreamEntered.resolve()
      await downstreamHold.promise
      return { kind: 'allow' }
    })
    await downstreamEntered.promise
    const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
    await save.started
    // Grant is STILL in memory while revoke save is paused; gateRevokeEpochs must still deny!
    downstreamHold.resolve()
    const decision = await pending
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /no longer has access/)
    save.release()
    assert.equal(await revoking, true)
    save.restore()
  }

  // Part 2: In Full mode, a macOS cua handle revoked between gate and computerTrack is refused using fresh app state.
  {
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' }), true)
    await track(
      { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-getapp-full' },
      async () => ({ isError: false, value: { appHandle: 'h-full-rev', pid: 44, name: 'Notes', bundleId: 'com.apple.Notes' } }),
    )
    const exec = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-full-rev' } }, agent: { id: 'w1' }, callId: 'c-full-rev', token: Symbol('t2') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
    let executed = false
    const result = await track(exec, async () => { executed = true; return { isError: false, content: [] } })
    assert.equal(executed, false)
    assert.equal(result.isError, true)
    assert.match(result.content[0]?.text ?? '', /was revoked/)
  }
})

test('refusing one call preserves a concurrent leased gate, token keys avoid collision, and tools/result clears unexecuted ask/allow', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const emitResult = (exec) => {
    for (const fn of ctx.listeners.get('tools/result') ?? []) fn(exec)
  }

  // Part 1: call A holds a foreground lease inside downstream pre-execute while call B is refused in track;
  // refusing B must NOT release A's lease.
  {
    const aEntered = deferred()
    const aHold = deferred()
    const execA = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'same-id', token: Symbol('tokA') }
    const execB = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'same-id', token: Symbol('tokB') }
    const pA = gate(execA, async () => { aEntered.resolve(); await aHold.promise; return { kind: 'allow' } })
    await aEntered.promise
    assert.equal(rt.computerLive().leases.length > 0, true)

    // B passes gate with same callId but distinct token, then aborts before computerTrack.
    const acB = new AbortController()
    execB.signal = acB.signal
    assert.equal((await gate(execB, async () => ({ kind: 'allow' }))).kind, 'allow')
    acB.abort()
    const resB = await track(execB, async () => ({ isError: false, content: [] }))
    assert.equal(resB.isError, true)
    // A's lease must still be held!
    assert.equal(rt.computerLive().leases.length > 0, true)

    aHold.resolve()
    assert.equal((await pA).kind, 'allow')
    // A's approvedGate entry keyed by tokA was NOT clobbered by B's same callId.
    let aRan = false
    const resA = await track(execA, async () => { aRan = true; return { isError: false, content: [] } })
    assert.equal(aRan, true)
    assert.equal(resA.isError, false)
  }

  // Part 2: cancel/ask never leaves Bot stuck busy, and tools/result cleans up unexecuted approvedGates.
  {
    assert.equal(await rt.computerEndpoint('stop', { botId: 'w1' }), true)
    assert.equal(rt.isComputerBusy('w1', 'w1'), false)
    const execCancel = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-cancel', token: Symbol('tokCancel') }
    assert.equal((await gate(execCancel, async () => ({ kind: 'cancel' }))).kind, 'cancel')
    assert.equal(rt.isComputerBusy('w1', 'w1'), false)

    const execAsk = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-ask', token: Symbol('tokAsk') }
    assert.equal((await gate(execAsk, async () => ({ kind: 'ask' }))).kind, 'ask')
    assert.equal(rt.isComputerBusy('w1', 'w1'), false)
    emitResult(execAsk)

    const execSkipped = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-skip', token: Symbol('tokSkip') }
    assert.equal((await gate(execSkipped, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal(rt.isComputerBusy('w1', 'w1'), true)
    emitResult(execSkipped)
    assert.equal(rt.isComputerBusy('w1', 'w1'), false)
  }
})

test('new call entering during revoke save is refused, same-callId inFlight calls stay isolated, and leased ask/throw releases leases', async (t) => {
  const { ctx, rt, gate } = await boot(t, {
    level: 'background',
    apps: { '/Applications/Notes.app': { name: 'Notes', path: '/Applications/Notes.app', grantedAt: 1 } },
  })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Part 1: new call arriving AFTER revoke-app started saving (with new revoke epoch) is still refused.
  {
    const save = controlTransactionalSaves(rt)
    const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
    await save.started
    let reached = false
    const decision = await gate(
      { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-new-during-revoke', token: Symbol('tRev') },
      async () => { reached = true; return { kind: 'allow' } },
    )
    assert.equal(decision.kind, 'deny')
    assert.equal(reached, false)
    assert.match(decision.reason, /no longer has access/)
    save.release()
    assert.equal(await revoking, true)
    save.restore()
  }

  // Part 2: two concurrent inFlight calls with identical callId (distinct tokens) are both aborted on stop.
  {
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' }), true)
    const f1Entered = deferred()
    const f1Hold = deferred()
    const f2Entered = deferred()
    const f2Hold = deferred()
    let sig1
    let sig2
    const e1 = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'dup-id', token: Symbol('tF1') }
    const e2 = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'dup-id', token: Symbol('tF2') }
    assert.equal((await gate(e1, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await gate(e2, async () => ({ kind: 'allow' }))).kind, 'allow')
    const r1 = track(e1, async () => { sig1 = e1.signal; f1Entered.resolve(); await f1Hold.promise; return { isError: false, content: [] } })
    const r2 = track(e2, async () => { sig2 = e2.signal; f2Entered.resolve(); await f2Hold.promise; return { isError: false, content: [] } })
    await Promise.all([f1Entered.promise, f2Entered.promise])
    assert.equal(await rt.computerEndpoint('stop', { botId: 'w1' }), true)
    assert.equal(sig1?.aborted, true, 'first inFlight call must not be clobbered by same callId')
    assert.equal(sig2?.aborted, true, 'second inFlight call must also be aborted')
    f1Hold.resolve()
    f2Hold.resolve()
    await Promise.all([r1, r2])
  }

  // Part 3: leased click returning `ask` releases its lease while waiting, refuses if another Bot takes the lease,
  // and downstream `next()` throwing releases its lease immediately.
  {
    rt.state.bots.w2 = { id: 'w2', name: 'Worker2', role: 'worker', computer: { level: 'full' } }
    const origSelfOf = rt.selfOf
    const origIsBotSession = rt.isBotSession
    rt.selfOf = id => (id === 'w2' ? 'w2' : origSelfOf(id))
    rt.isBotSession = id => (id === 'w2' ? true : origIsBotSession(id))

    const execThrow = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-throw', token: Symbol('tThrow') }
    await assert.rejects(gate(execThrow, async () => { throw new Error('downstream boom') }), /downstream boom/)
    assert.equal(rt.computerLive().leases.length, 0, 'downstream throw must release lease immediately')
    assert.equal(rt.isComputerBusy('w1', 'w1'), false)

    const execAsk = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-ask-click', token: Symbol('tAskClick') }
    assert.equal((await gate(execAsk, async () => ({ kind: 'ask' }))).kind, 'ask')
    assert.equal(rt.computerLive().leases.length, 0, 'leased ask must not hold lease while waiting on user')
    assert.equal(rt.isComputerBusy('w1', 'w1'), false)

    // While w1 waits on ask, w2 takes the app lease on the same app (pid 60 -> Notes).
    const execW2 = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w2' }, callId: 'c-w2-take', token: Symbol('tW2') }
    await track(
      { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w2' }, callId: 'c-w2-list' },
      async () => ({ isError: false, structuredContent: { windows: [{ window_id: 1, pid: 60, name: 'Notes', path: '/Applications/Notes.app' }] } }),
    )
    assert.equal((await gate(execW2, async () => ({ kind: 'allow' }))).kind, 'allow')

    // Now w1's ask is approved and enters computerTrack: must be refused because w2 holds the lease!
    let w1Ran = false
    const w1Res = await track(execAsk, async () => { w1Ran = true; return { isError: false, content: [] } })
    assert.equal(w1Ran, false)
    assert.equal(w1Res.isError, true)
    assert.match(w1Res.content[0]?.text ?? '', /is using/)
  }
})

test('macOS getApp refuses during pending revoke at gate, native consent, and handle resolution', async (t) => {
  const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
  const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  const save = controlTransactionalSaves(rt)
  const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
  await save.started

  // 1. computerGate blocks tentative getApp selector matching the revoking app.
  const gateDecision = await gate(
    { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-getapp-rev-gate', token: Symbol('tG') },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(gateDecision.kind, 'deny')
  assert.match(gateDecision.reason, /no longer has access/)

  // 2. Native provider computerConsent callback denies instead of honoring the stale in-memory grant.
  const consentRes = await consent({
    agent: { id: 'w1', session: { id: 'w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes', id: 'com.apple.Notes' } }, options: [] }],
  }, async () => assert.fail('computerConsent should answer'))
  assert.equal(consentRes.answers[0].selected[0], 'Deny')

  // 3. Even if provider returns a handle directly (cached provider session decision), consentAfterGetApp refuses it.
  const trackRes = await track(
    { name: 'cua', arguments: { method: 'getApp', params: { selector: 'OtherAlias' } }, agent: { id: 'w1' }, callId: 'c-getapp-rev-track' },
    async () => ({ isError: false, value: { appHandle: 'h-rev-pending', pid: 45, name: 'Notes', bundleId: 'com.apple.Notes' } }),
  )
  assert.equal(trackRes.isError, true)
  assert.match(trackRes.content[0]?.text ?? '', /no longer has access/)

  save.release()
  assert.equal(await revoking, true)
  save.restore()
})

test('per-lease cleanup releases ask/throw leases despite concurrent observe and preserves other app turn leases', async (t) => {
  const { ctx, rt, gate } = await boot(t, { level: 'full' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Seed a second app (pid 61 -> Safari) alongside Notes (pid 60).
  await track(
    { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-seed-apps' },
    async () => ({
      isError: false,
      structuredContent: {
        windows: [
          { window_id: 1, pid: 60, name: 'Notes', path: '/Applications/Notes.app' },
          { window_id: 2, pid: 61, name: 'Safari', path: '/Applications/Safari.app' },
        ],
      },
    }),
  )

  // Part 1: Concurrent observe call in inFlight does NOT keep an `ask` click's newly-taken leases alive.
  const obsHold = deferred()
  const obsStarted = deferred()
  const obsExec = { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-obs-conc', token: Symbol('tObs') }
  assert.equal((await gate(obsExec, async () => ({ kind: 'allow' }))).kind, 'allow')
  const obsRun = track(obsExec, async () => { obsStarted.resolve(); await obsHold.promise; return { isError: false, content: [] } })
  await obsStarted.promise

  const askClick = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-ask-with-obs', token: Symbol('tAskObs') }
  assert.equal((await gate(askClick, async () => ({ kind: 'ask' }))).kind, 'ask')
  assert.equal(rt.computerLive().leases.length, 0, 'concurrent observe must not prevent releasing ask leases')

  obsHold.resolve()
  await obsRun

  // Part 2: w1 holds an earlier turn app lease on Notes (pid 60); a refused click on Safari (pid 61)
  // releases Safari's lease without releasing Notes's lease.
  const notesClick = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-notes-ok', token: Symbol('tNotes') }
  assert.equal((await gate(notesClick, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal((await track(notesClick, async () => ({ isError: false, content: [] }))).isError, false)
  assert.equal(rt.computerLive().leases.some(l => l.appKey === '/Applications/Notes.app'), true)

  const safariAc = new AbortController()
  const safariClick = { name: 'cua_driver_native__click', arguments: { pid: 61 }, agent: { id: 'w1' }, callId: 'c-safari-abort', token: Symbol('tSafari'), signal: safariAc.signal }
  assert.equal((await gate(safariClick, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.equal(rt.computerLive().leases.some(l => l.appKey === '/Applications/Safari.app'), true)
  safariAc.abort()
  const safariRes = await track(safariClick, async () => ({ isError: false, content: [] }))
  assert.equal(safariRes.isError, true)
  assert.equal(rt.computerLive().leases.some(l => l.appKey === '/Applications/Safari.app'), false, 'aborted Safari call must release Safari lease')
  assert.equal(rt.computerLive().leases.some(l => l.appKey === '/Applications/Notes.app'), true, 'earlier turn lease on Notes must stay intact')
})

test('macOS getApp refuses before native execution if revoke starts during ask, overlapping unexecuted leases release cleanly, and same-name distinct-ID app is unaffected by revoke', async (t) => {
  // Part 1: getApp passes initial gate as `ask`, revoke starts saving while waiting, then computerTrack refuses before calling provider next().
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-getapp-ask-rev', token: Symbol('tGetAppAsk') }
    assert.equal((await gate(exec, async () => ({ kind: 'ask' }))).kind, 'ask')

    const save = controlTransactionalSaves(rt)
    const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
    await save.started

    let providerCalled = false
    const res = await track(exec, async () => { providerCalled = true; return { isError: false, value: { appHandle: 'h-must-not-launch', name: 'Notes', bundleId: 'com.apple.Notes' } } })
    assert.equal(providerCalled, false, 'native provider must not run (or launch app) while revoke is in progress')
    assert.equal(res.isError, true)
    assert.match(res.content[0]?.text ?? '', /no longer has access/)

    save.release()
    assert.equal(await revoking, true)
    save.restore()
  }

  // Part 2: two concurrent calls on the same Bot + same app/foreground that both exit without executing release all leases.
  {
    const { rt, gate } = await boot(t, { level: 'full' })
    const aEntered = deferred()
    const aHold = deferred()
    const bEntered = deferred()
    const bHold = deferred()
    const eA = { name: 'cua_driver_native__click', arguments: { pid: 60, foreground: true }, agent: { id: 'w1' }, callId: 'c-unexec-a', token: Symbol('tUA') }
    const eB = { name: 'cua_driver_native__click', arguments: { pid: 60, foreground: true }, agent: { id: 'w1' }, callId: 'c-unexec-b', token: Symbol('tUB') }
    const pA = gate(eA, async () => { aEntered.resolve(); await aHold.promise; return { kind: 'ask' } })
    await aEntered.promise
    const pB = gate(eB, async () => { bEntered.resolve(); await bHold.promise; return { kind: 'cancel' } })
    await bEntered.promise
    assert.equal(rt.computerLive().leases.length, 2, 'app + foreground leases held while both gates are active')
    aHold.resolve()
    assert.equal((await pA).kind, 'ask')
    assert.equal(rt.computerLive().leases.length, 2, 'leases stay while second gate is still active')
    bHold.resolve()
    assert.equal((await pB).kind, 'cancel')
    assert.equal(rt.computerLive().leases.length, 0, 'all unexecuted leases must be released once the last overlapping call exits')
  }

  // Part 3: revoking com.example.notesA (name "Notes") does NOT block distinct-ID com.example.notesB (same display name "Notes").
  {
    const grantA = { name: 'Notes', id: 'com.example.notesA', grantedAt: 1 }
    const grantB = { name: 'Notes', id: 'com.example.notesB', grantedAt: 1 }
    const { ctx, rt } = await boot(t, { level: 'background', apps: { 'com.example.notesA': grantA, 'com.example.notesB': grantB } })
    const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const save = controlTransactionalSaves(rt)
    const revokingA = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.example.notesA' })
    await save.started

    const resB = await consent({
      agent: { id: 'w1', session: { id: 'w1' } },
      questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes', id: 'com.example.notesB' } }, options: [] }],
    }, async () => assert.fail('computerConsent should answer'))
    assert.equal(resB.answers[0].selected[0], 'Allow for this session', 'distinct-ID app with same display name must not be blocked by revoking A')

    save.release()
    assert.equal(await revokingA, true)
    save.restore()
  }
})

test('completed revoke during getApp ask refuses before provider, app key upgrade releases old lease, and same-name launch_app with distinct bundle_id passes', async (t) => {
  // Part 1: revoke-app COMPLETES (clearing pendingRevokes) while getApp waits on `ask`; computerTrack still refuses via revokeEpochAdvanced!
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-getapp-done-rev', token: Symbol('tGetAppDone') }
    assert.equal((await gate(exec, async () => ({ kind: 'ask' }))).kind, 'ask')

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)

    let providerCalled = false
    const res = await track(exec, async () => { providerCalled = true; return { isError: false, value: { appHandle: 'h-late', name: 'Notes', bundleId: 'com.apple.Notes' } } })
    assert.equal(providerCalled, false, 'completed revoke must block getApp before native provider runs')
    assert.equal(res.isError, true)
    assert.match(res.content[0]?.text ?? '', /no longer has access/)
  }

  // Part 2: app key for pid 60 upgrades from path to bundleId between gate and computerTrack; old path lease is released.
  {
    const { ctx, rt, gate } = await boot(t, { level: 'full' })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const exec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-upgrade-key', token: Symbol('tUpKey') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal(rt.computerLive().leases.some(l => l.appKey === '/Applications/Notes.app'), true)

    // list_windows refreshes pid 60 with a stable bundle_id so its key changes from path -> com.apple.Notes.
    await track(
      { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-list-upgrade' },
      async () => ({ isError: false, structuredContent: { windows: [{ window_id: 1, pid: 60, name: 'Notes', bundle_id: 'com.apple.Notes', path: '/Applications/Notes.app' }] } }),
    )
    assert.equal((await track(exec, async () => ({ isError: false, content: [] }))).isError, false)
    assert.equal(rt.computerLive().leases.some(l => l.appKey === '/Applications/Notes.app'), false, 'old path lease must be released on key upgrade')
    assert.equal(rt.computerLive().leases.some(l => l.appKey === 'com.apple.Notes'), true, 'new bundleId lease must be held')
  }

  // Part 3: launch_app with explicit distinct bundle_id sharing display name "Notes" is not blocked by revoking com.example.notesA.
  {
    const grantA = { name: 'Notes', id: 'com.example.notesA', grantedAt: 1 }
    const grantB = { name: 'Notes', id: 'com.example.notesB', grantedAt: 1 }
    const { rt, gate } = await boot(t, { level: 'background', apps: { 'com.example.notesA': grantA, 'com.example.notesB': grantB } })
    const save = controlTransactionalSaves(rt)
    const revokingA = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.example.notesA' })
    await save.started

    const decision = await gate(
      { name: 'cua_driver_native__launch_app', arguments: { name: 'Notes', bundle_id: 'com.example.notesB' }, agent: { id: 'w1' }, callId: 'c-launch-b', token: Symbol('tLaunchB') },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(decision.kind, 'allow', 'launch_app with explicit distinct bundle_id must not be blocked by revoking same-name app A')

    save.release()
    assert.equal(await revokingA, true)
    save.restore()
  }
})

test('macOS getApp path/PID selectors respect revoke without path/PID in grant, protected app is refused at dispatch, and Off->Full invalidates stale approval', async (t) => {
  // Part 1: real DSH getApp returns only { appHandle, name, bundleId } (no path or pid);
  // revoking by bundleId still blocks queued path and PID getApp selectors before native provider runs.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    await track(
      { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-seed-real' },
      async () => ({ isError: false, value: { appHandle: 'h-seed', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }),
    )
    const execPath = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/System/Applications/Notes.app/Contents/MacOS/Notes' } }, agent: { id: 'w1' }, callId: 'c-path-sel', token: Symbol('tPathSel') }
    const execPid = { name: 'cua', arguments: { method: 'getApp', params: { selector: '44' } }, agent: { id: 'w1' }, callId: 'c-pid-sel', token: Symbol('tPidSel') }
    assert.equal((await gate(execPath, async () => ({ kind: 'ask' }))).kind, 'ask')
    assert.equal((await gate(execPid, async () => ({ kind: 'ask' }))).kind, 'ask')

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)

    let providerCalls = 0
    const resPath = await track(execPath, async () => { providerCalls += 1; return { isError: false, value: {} } })
    const resPid = await track(execPid, async () => { providerCalls += 1; return { isError: false, value: {} } })
    assert.equal(providerCalls, 0, 'revoked path and PID selectors must refuse before entering native provider')
    assert.equal(resPath.isError, true)
    assert.equal(resPid.isError, true)
  }

  // Part 2: In Full mode, if window listing fills in a protected app identity between gate and computerTrack,
  // computerTrack re-checks isProtectedApp and refuses before execution.
  {
    const { ctx, gate } = await boot(t, { level: 'full' })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const exec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-prot-late', token: Symbol('tProtLate') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')

    // Window listing refreshes pid 60 with a protected app identity (Keychain Access).
    await track(
      { name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c-list-prot' },
      async () => ({ isError: false, structuredContent: { windows: [{ window_id: 1, pid: 60, name: 'Keychain Access', bundle_id: 'com.apple.keychainaccess', path: '/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access' }] } }),
    )

    let executed = false
    const res = await track(exec, async () => { executed = true; return { isError: false, content: [] } })
    assert.equal(executed, false, 'protected app resolved after gate must be refused at dispatch even in Full mode')
    assert.equal(res.isError, true)
    assert.match(res.content[0]?.text ?? '', /protected/)
  }

  // Part 3: Setting Bot level to Off invalidates pre-approved calls even if re-enabled to Full before computerTrack.
  {
    const { ctx, rt, gate } = await boot(t, { level: 'full' })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const exec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-off-reopen', token: Symbol('tOffReopen') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')

    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' }), true)
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' }), true)

    let executed = false
    const res = await track(exec, async () => { executed = true; return { isError: false, content: [] } })
    assert.equal(executed, false, 'Off->Full toggle must invalidate pre-Off approvedGates entry')
    assert.equal(res.isError, true)
    assert.match(res.content[0]?.text ?? '', /stopped or cancelled/)
  }
})

test('Full mode getApp honors revoke, pendingRevoke spans provider cleanup, and concurrent global setEnabled(false/true) invalidates pre-disable approvals', async (t) => {
  // Part 1: In Full mode, a getApp approved before revoke-app is refused before native provider dispatch.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-full-rev', token: Symbol('tFullRev') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)

    let providerCalls = 0
    const res = await track(exec, async () => { providerCalls += 1; return { isError: false, value: { appHandle: 'h1', name: 'Notes', bundleId: 'com.apple.Notes', running: true } } })
    assert.equal(providerCalls, 0, 'Full mode getApp queued before revoke must not reach native provider')
    assert.equal(res.isError, true)
    assert.match(res.content[0]?.text ?? '', /no longer has access/)
  }

  // Part 2: revoke-app keeps pendingRevoke active across both cuaAccess.applications()
  // AND cuaAccess.revoke(id), blocking new getApp calls until provider revoke actually finishes.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', path: '/System/Applications/Notes.app/Contents/MacOS/Notes', grantedAt: 1 }
    const revokeEntered = deferred()
    const revokeRelease = deferred()
    let providerRevokedId
    const { rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } }, {
      cuaAccess: {
        applications: async () => ({
          allowedApps: [{ id: 'opaque-notes-id', name: 'Notes', executablePath: '/System/Applications/Notes.app/Contents/MacOS/Notes' }],
          blockedApps: [],
        }),
        revoke: async (id) => {
          providerRevokedId = id
          revokeEntered.resolve()
          await revokeRelease.promise
        },
      },
    })

    const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
    await revokeEntered.promise

    // Save AND applications() have completed, but cuaAccess.revoke(id) is still in flight.
    const execDuringRevoke = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-during-cleanup', token: Symbol('tDuringCleanup') }
    const gateRes = await gate(execDuringRevoke, async () => ({ kind: 'allow' }))
    assert.equal(gateRes.kind, 'deny', 'new getApp must be refused while cuaAccess.revoke() is still pending')
    assert.match(gateRes.reason, /no longer has access/)

    revokeRelease.resolve()
    assert.equal(await revoking, true)
    assert.equal(providerRevokedId, 'opaque-notes-id')
  }

  // Part 3: Post-dispatch in-flight getApp in Full mode must still be refused by both
  // computerConsent and consentAfterGetApp if revoke-app completes while getApp is in flight,
  // and must not leave the revoked handle registered.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    // Subcase A: revoke completes before computerConsent runs inside in-flight getApp.
    const execA = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-inflight-consent', token: Symbol('tInflightConsent') }
    assert.equal((await gate(execA, async () => ({ kind: 'allow' }))).kind, 'allow')
    let consentAnswer
    const resA = await track(execA, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      consentAnswer = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{
          id: 'cua-app-access',
          intent: { subject: { name: 'Notes', bundleId: 'com.apple.Notes', id: 'com.apple.Notes' } },
        }],
      }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-inflight-a', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(consentAnswer?.answers?.[0]?.selected?.[0], 'Deny', 'computerConsent must deny in-flight Full getApp after completed revoke')
    assert.equal(resA.isError, true, 'consentAfterGetApp must refuse in-flight Full getApp after completed revoke')

    // Subcase B: even if provider skipped computerConsent (cached grant), consentAfterGetApp
    // refuses and drops the handle so subsequent calls on that handle cannot proceed.
    const execB = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-inflight-result', token: Symbol('tInflightResult') }
    assert.equal((await gate(execB, async () => ({ kind: 'allow' }))).kind, 'allow')
    const resB = await track(execB, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      return { isError: false, value: { appHandle: 'h-inflight-b', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(resB.isError, true)
    assert.match(resB.content[0]?.text ?? '', /no longer has access|cancelled/)

    // Verify the handle from the revoked in-flight getApp was not left usable.
    const followUp = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-inflight-b', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-after-inflight', token: Symbol('tAfterInflight') }
    const followGate = await gate(followUp, async () => ({ kind: 'allow' }))
    assert.equal(followGate.kind, 'deny', 'revoked in-flight getApp handle must not stay registered')
    assert.match(followGate.reason, /revoked/i)
  }

  // Part 4: Global setEnabled(false) synchronously invalidates pre-disable approvals AND blocks
  // new calls while queued/saving, keeps pre-disable approvals invalid after concurrent re-enable,
  // and uses transactional save (never mutating memory or disk on save failure / dropped commit).
  {
    const { ctx, home, rt, gate } = await boot(t, { level: 'full' })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const preExec = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-global-pre', token: Symbol('tGlobalPre') }
    assert.equal((await gate(preExec, async () => ({ kind: 'allow' }))).kind, 'allow')

    const realSave = rt.save
    const saveEntered = deferred()
    const saveRelease = deferred()
    let paused = false
    let saveSawUncommitted = false
    rt.save = async (opts) => {
      if (!paused) {
        paused = true
        // Before stage/commit runs, state on disk and in memory must still be enabled=true (no speculative write).
        saveSawUncommitted = rt.computerView().enabled === false
        saveEntered.resolve()
        await saveRelease.promise
      }
      return realSave.call(rt, opts)
    }
    try {
      const disabling = rt.computerEndpoint('set-enabled', { enabled: false })
      // Synchronously — BEFORE saveEntered even fires — new calls must ALREADY be blocked!
      const newCallWhileQueued = { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-global-new', token: Symbol('tGlobalNew') }
      const newGateRes = await gate(newCallWhileQueued, async () => ({ kind: 'allow' }))
      assert.equal(newGateRes.kind, 'deny', 'new call entering while setEnabled(false) is queued must be refused')

      await saveEntered.promise
      assert.equal(saveSawUncommitted, false, 'setEnabled(false) must not speculatively mutate state before transactional commit')

      const reenabling = rt.computerEndpoint('set-enabled', { enabled: true })
      saveRelease.resolve()
      await Promise.all([disabling, reenabling])

      // Even AFTER concurrent setEnabled(true) finishes re-enabling, the pre-disable approval is still refused!
      assert.equal(rt.computerView().enabled, true)
      let executed = false
      const afterReenableRes = await track(preExec, async () => { executed = true; return { isError: false, content: [] } })
      assert.equal(executed, false, 'pre-disable approved call must still be refused after concurrent re-enable')
      assert.equal(afterReenableRes.isError, true)
    } finally {
      rt.save = realSave
    }

    // Save failure / dropped transaction commit must throw and keep both memory and disk enabled=true.
    rt.save = async () => {}
    try {
      await assert.rejects(
        rt.computerEndpoint('set-enabled', { enabled: false }),
        { code: 'computer/no-transaction-commit' },
      )
      assert.equal(rt.computerView().enabled, true, 'dropped transaction commit must keep enabled=true in memory')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.computer?.enabled, true, 'dropped transaction commit must keep enabled=true on disk')
    } finally {
      rt.save = realSave
    }
  }
})

test('R16/R17: revoke synchronously aborts name and bundleId selectors without poisoning Calendar, Full beforeCommit checks globalOffEpoch, and un-aborted PID getApp denies name-only consent and drops handle', async (t) => {
  // Part 1: While revoke-app('com.apple.Notes') save is paused, both name ('Notes') AND bundleId
  // ('com.apple.Notes') getApp calls are aborted synchronously, while unrelated Calendar getApp
  // receiving real name-only DSH consent is still allowed.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const notesNameExec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-notes-sync', token: Symbol('tNotesSync') }
    const notesBundleExec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-notes-bundle-sync', token: Symbol('tNotesBundleSync') }
    const calExec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Calendar' } }, agent: { id: 'w1' }, callId: 'c-cal-unrelated', token: Symbol('tCalUnrelated') }
    assert.equal((await gate(notesNameExec, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await gate(notesBundleExec, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await gate(calExec, async () => ({ kind: 'allow' }))).kind, 'allow')

    const notesNameInFlight = deferred()
    const notesBundleInFlight = deferred()
    const calInFlight = deferred()
    const releaseFlights = deferred()
    let notesNameAborted = false
    let notesBundleAborted = false
    let calConsentAnswer

    const notesNameTask = track(notesNameExec, async () => {
      notesNameInFlight.resolve()
      await releaseFlights.promise
      notesNameAborted = notesNameExec.signal?.aborted === true
      return { isError: false, value: { appHandle: 'h-notes-sync', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    const notesBundleTask = track(notesBundleExec, async () => {
      notesBundleInFlight.resolve()
      await releaseFlights.promise
      notesBundleAborted = notesBundleExec.signal?.aborted === true
      return { isError: false, value: { appHandle: 'h-notes-bundle', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    const calTask = track(calExec, async () => {
      calInFlight.resolve()
      await releaseFlights.promise
      // Real locked DSH application-access.ts only sends { name } in subject (no bundleId/id).
      calConsentAnswer = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{
          id: 'cua-app-access',
          intent: { subject: { name: 'Calendar' } },
        }],
      }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-cal-ok', name: 'Calendar', bundleId: 'com.apple.iCal', running: true } }
    })
    await Promise.all([notesNameInFlight.promise, notesBundleInFlight.promise, calInFlight.promise])

    const save = controlTransactionalSaves(rt)
    const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
    // Synchronously — in the exact same call stack before awaiting save.started — both Notes calls are already aborted!
    assert.equal(notesNameExec.signal?.aborted, true, 'Notes name selector getApp must be aborted synchronously in the same tick as revoke-app')
    assert.equal(notesBundleExec.signal?.aborted, true, 'Notes bundleId selector getApp must be aborted synchronously in the same tick as revoke-app')
    assert.equal(calExec.signal?.aborted, false, 'unrelated Calendar getApp must not be aborted')
    await save.started

    releaseFlights.resolve()
    const [notesNameRes, notesBundleRes, calRes] = await Promise.all([notesNameTask, notesBundleTask, calTask])
    assert.equal(notesNameAborted, true, 'Notes name selector getApp must remain aborted while revoke save is paused')
    assert.equal(notesBundleAborted, true, 'Notes bundleId selector getApp must remain aborted while revoke save is paused')
    assert.equal(notesNameRes.isError, true)
    assert.equal(notesBundleRes.isError, true)
    assert.equal(calConsentAnswer?.answers?.[0]?.selected?.[0], 'Allow for this session', 'revoking Notes must never deny unrelated Calendar getApp')
    assert.equal(calRes.isError, false)

    save.release()
    assert.equal(await revoking, true)
    save.restore()
  }

  // Part 2: Real store.js transactional save runs stage() + tmp file write, then inside real
  // store.js's beforeCommit() hook (immediately before renameSync), set-enabled(false) bumps
  // globalOffEpoch synchronously while pendingAsks STILL holds ask.id -> real beforeCommit()
  // vetoes Full persistence so state.json on disk never becomes Full.
  {
    const { home, rt, gate } = await boot(t, { level: 'background' })
    const { pending, ask } = await openAsk(rt, gate, { callId: 'c-full-global-off' })

    const realSave = rt.save
    let disabling
    let stageCalled = 0
    let beforeCommitCalled = 0
    let askStillOpenInBeforeCommit = false
    let intercepted = false
    rt.save = async (opts) => {
      if (!intercepted && typeof opts?.stage === 'function' && typeof opts?.beforeCommit === 'function') {
        intercepted = true
        return realSave.call(rt, {
          ...opts,
          stage: () => {
            stageCalled += 1
            return opts.stage()
          },
          beforeCommit: () => {
            beforeCommitCalled += 1
            // Trigger global disable on the 2nd beforeCommit call inside real store.js
            // (AFTER stage() + writeFile(temp), right BEFORE replaceFile(temp, statePath))!
            if (beforeCommitCalled === 2) {
              disabling = rt.computerEndpoint('set-enabled', { enabled: false })
              askStillOpenInBeforeCommit = Object.hasOwn(rt.computerLive().asks, ask.id)
            }
            return opts.beforeCommit()
          },
        })
      }
      return realSave.call(rt, opts)
    }
    try {
      const answered = await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
      assert.equal(stageCalled, 1, 'real store.js must run stage() once and succeed')
      assert.equal(beforeCommitCalled, 2, 'real store.js must reach the post-temp-write beforeCommit()')
      assert.equal(askStillOpenInBeforeCommit, true, 'ask card must still be open inside post-temp-write beforeCommit')
      assert.equal(answered, false, 'real store.js post-temp-write beforeCommit must veto Full approval save on globalOffEpoch')
      assert.equal(rt.botOf('w1').computer?.level, 'background', 'Bot must not remain Full in memory after vetoed save')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.level, 'background', 'Bot must not be persisted as Full on real state.json disk')

      await disabling
      await pending
    } finally {
      rt.save = realSave
    }
  }

  // Part 2b (R22 P2-2): Pure globalOffEpoch isolation (signal.aborted stays false, enabled() is true,
  // pendingGlobalDisableCount is 0, pendingAsks is empty — ONLY globalOffEpoch vetoes recordGrant).
  {
    const { ctx, home, rt } = await boot(t, { level: 'background' })
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const controller = new AbortController()
    const realSave = rt.save
    const started = deferred()
    const release = deferred()
    let pausedFirst = false
    rt.save = async (opts = {}) => {
      if (!pausedFirst && typeof opts.stage === 'function') {
        pausedFirst = true
        started.resolve()
        await release.promise
      }
      return realSave.call(rt, opts)
    }
    try {
      const answering = consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        signal: controller.signal,
        questions: [{
          id: 'cua-app-access',
          intent: { subject: { name: 'Notes', id: 'com.apple.Notes' } },
          options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
        }],
      }, async () => ({ answers: [] }))
      await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
      const ask = Object.values(rt.computerLive().asks)[0]
      assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
      await started.promise
      assert.equal((await rt.computerEndpoint('set-enabled', { enabled: false })).enabled, false)
      assert.equal((await rt.computerEndpoint('set-enabled', { enabled: true })).enabled, true)
      assert.equal(controller.signal.aborted, false, 'precondition: signal must stay unaborted so only globalOffEpoch vetoes')
      assert.equal(Object.keys(rt.computerLive().asks).length, 0)
      release.resolve()
      const res = await answering
      assert.equal(res?.answers?.[0]?.selected?.[0], 'Deny')
      assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined, 'globalOffEpoch alone must veto Always grant after global off/on')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.apps?.['com.apple.Notes'], undefined, 'globalOffEpoch alone must prevent writing Always grant to disk')
    } finally {
      rt.save = realSave
    }
  }

  // Part 3: Un-aborted in-flight PID getApp in Full mode denies real name-only computerConsent
  // AND hits consentAfterGetApp revokeEpochAdvanced directly, dropping the handle.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    // Selector '44' does not match Notes preAliases, so abortCalls does not abort exec.signal.
    const execPid = { name: 'cua', arguments: { method: 'getApp', params: { selector: '44' } }, agent: { id: 'w1' }, callId: 'c-pid-unaborted', token: Symbol('tPidUnaborted') }
    assert.equal((await gate(execPid, async () => ({ kind: 'allow' }))).kind, 'allow')
    let signalWasAborted = true
    let pidConsentAnswer
    const res = await track(execPid, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      signalWasAborted = execPid.signal?.aborted === true
      // Real locked DSH application-access.ts only sends { name } (no id/bundleId).
      pidConsentAnswer = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{
          id: 'cua-app-access',
          intent: { subject: { name: 'Notes' } },
        }],
      }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-pid-unaborted', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(signalWasAborted, false, 'this test must exercise revokeEpochAdvanced without relying on signal abort')
    assert.equal(pidConsentAnswer?.answers?.[0]?.selected?.[0], 'Deny', 'name-only DSH consent must deny un-aborted PID getApp after completed revoke in Full mode')
    assert.equal(res.isError, true)
    assert.match(res.content[0]?.text ?? '', /no longer has access/)

    const followUp = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-pid-unaborted', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-after-pid', token: Symbol('tAfterPid') }
    const followGate = await gate(followUp, async () => ({ kind: 'allow' }))
    assert.equal(followGate.kind, 'deny')
    assert.match(followGate.reason, /revoked/i)
  }

  // Part 4 (R18 P1-1, P1-2, P1-3):
  // (A) Full approval card save checks target app revoke epoch even if the ask was not aborted;
  // (B) Post-computerConsent PID getApp records resolved app key on flight so a subsequent revoke aborts it before launch;
  // (C) Same-name distinct-bundleId getApp receiving real name-only DSH consent is NOT denied when sibling bundleId is revoked.
  {
    // Subcase A: Real macOS getApp('44') -> name-only computerConsent opens ask card;
    // Full approval card save is vetoed by revoking com.apple.Notes even though PID '44' wasn't aborted.
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const execPid = { name: 'cua', arguments: { method: 'getApp', params: { selector: '44' } }, agent: { id: 'w1' }, callId: 'c-full-app-rev', token: Symbol('tFullAppRev') }
    assert.equal((await gate(execPid, async () => ({ kind: 'allow' }))).kind, 'allow')
    const flightTask = track(execPid, async () => {
      await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
      }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-full-rev', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    await tick()
    const ask = Object.values(rt.computerLive().asks).at(-1)
    assert.notEqual(ask, undefined)

    const save = controlTransactionalSaves(rt)
    try {
      const answeringFull = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
      await save.started
      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
      save.release()
      const [answered, revoked] = await Promise.all([answeringFull, revoking])
      assert.equal(answered, false, 'revoking target app must veto Full approval card commit')
      assert.equal(revoked, true)
      assert.equal(rt.botOf('w1').computer?.level, 'background')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.level, 'background')
    } finally {
      save.restore()
    }
    await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
    await flightTask
  }

  {
    // Subcase B: After computerConsent resolves name-only 'Notes' on PID '44', revoking com.apple.Notes
    // synchronously aborts the in-flight PID getApp before DSH can launch Notes.
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const execPid = { name: 'cua', arguments: { method: 'getApp', params: { selector: '44' } }, agent: { id: 'w1' }, callId: 'c-pid-post-consent', token: Symbol('tPidPostConsent') }
    assert.equal((await gate(execPid, async () => ({ kind: 'allow' }))).kind, 'allow')
    let abortedAfterConsent = false
    const res = await track(execPid, async () => {
      const consentAns = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
      }, async () => ({ answers: [] }))
      assert.equal(consentAns?.answers?.[0]?.selected?.[0], 'Allow for this session')
      // Now revoke Notes BEFORE getApp launches/returns: flight must be aborted synchronously!
      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
      abortedAfterConsent = execPid.signal?.aborted === true
      await revoking
      return { isError: false, value: { appHandle: 'h-pid-post', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(abortedAfterConsent, true, 'revoke after computerConsent must synchronously abort PID getApp using resolved app key')
    assert.equal(res.isError, true)
  }

  {
    // Subcase C: Revoking com.apple.Notes ("Notes") must NOT deny an in-flight getApp for
    // com.other.Notes (same display name "Notes", distinct bundleId) even with real name-only DSH consent.
    const notesA = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesA } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const execOther = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.other.Notes' } }, agent: { id: 'w1' }, callId: 'c-other-notes', token: Symbol('tOtherNotes') }
    assert.equal((await gate(execOther, async () => ({ kind: 'allow' }))).kind, 'allow')
    let consentForOther
    const res = await track(execOther, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      assert.equal(execOther.signal?.aborted, false, 'revoking com.apple.Notes must not abort com.other.Notes')
      // Real locked DSH sends only { name: 'Notes' } without bundleId!
      consentForOther = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
      }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-other-notes', name: 'Notes', bundleId: 'com.other.Notes', running: true } }
    })
    assert.equal(consentForOther?.answers?.[0]?.selected?.[0], 'Allow for this session', 'distinct bundleId com.other.Notes must NOT be denied by name-only consent when com.apple.Notes is revoked')
    assert.equal(res.isError, false)
  }
})

test('R19: path selector keeps name revoke match, distinct-bundleId Full card survives sibling revoke, stale second Always card cannot resurrect revoked grant, and takeover vetoes Full card save', async (t) => {
  // P1-1: Absolute path selector with bundleId-only grant still denies in computerConsent AND aborts post-consent.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    // Case 1: revoke before computerConsent
    const execPath1 = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/System/Applications/Notes.app' } }, agent: { id: 'w1' }, callId: 'c-path-rev1', token: Symbol('tPathRev1') }
    assert.equal((await gate(execPath1, async () => ({ kind: 'allow' }))).kind, 'allow')
    let ans1
    await track(execPath1, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      ans1 = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
      }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-path-1', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(ans1?.answers?.[0]?.selected?.[0], 'Deny', 'path selector must match bundleId-only revoke via name in computerConsent')
  }

  {
    // Case 2: Fresh boot with bundleId-only grant -> Allow in computerConsent -> revoke before launch -> sync abort!
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const execPath2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/System/Applications/Notes.app' } }, agent: { id: 'w1' }, callId: 'c-path-rev2', token: Symbol('tPathRev2') }
    assert.equal((await gate(execPath2, async () => ({ kind: 'allow' }))).kind, 'allow')
    let aborted2 = false
    await track(execPath2, async () => {
      const ans2 = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
      }, async () => ({ answers: [] }))
      assert.equal(ans2?.answers?.[0]?.selected?.[0], 'Allow for this session')
      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
      aborted2 = execPath2.signal?.aborted === true
      await revoking
      return { isError: false, value: { appHandle: 'h-path-2', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(aborted2, true, 'path selector must be aborted synchronously on post-consent revoke')
  }

  // P1-2: Open Full ask card for com.other.Notes (via name-only DSH consent) survives revoking com.apple.Notes.
  {
    const notesA = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesA } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const execOther = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.other.Notes' } }, agent: { id: 'w1' }, callId: 'c-other-full-card', token: Symbol('tOtherFullCard') }
    assert.equal((await gate(execOther, async () => ({ kind: 'allow' }))).kind, 'allow')
    const flightTask = track(execOther, async () => {
      const ans = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
      }, async () => ({ answers: [] }))
      assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this session')
      return { isError: false, value: { appHandle: 'h-other-full', name: 'Notes', bundleId: 'com.other.Notes', running: true } }
    })
    await tick()
    const ask = Object.values(rt.computerLive().asks).at(-1)
    assert.notEqual(ask, undefined)

    // Revoke com.apple.Notes while com.other.Notes card is open: answering Full on com.other.Notes must succeed!
    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), true, 'revoking com.apple.Notes must not veto com.other.Notes Full card')
    assert.equal(rt.botOf('w1').computer?.level, 'full')
    const res = await flightTask
    assert.equal(res.isError, false)
  }

  // P1-3: Two ask cards open for Notes; card 1 saves Always, user revokes Notes, card 2 answers Always ->
  // card 2 must NOT resurrect the Notes grant on disk (uses revokeEpochs captured at open, not at resolve).
  {
    const { home, rt, gate } = await boot(t, { level: 'background' })
    const { pending: pending1, ask: ask1 } = await openAsk(rt, gate, { callId: 'c-dup-1' })
    const { pending: pending2, ask: ask2 } = await openAsk(rt, gate, { callId: 'c-dup-2' })

    assert.equal(await rt.computerEndpoint('app-answer', { id: ask1.id, answer: 'always' }), true)
    assert.equal((await pending1).kind ?? (await pending1), 'allowed')
    assert.notEqual(rt.botOf('w1').computer?.apps?.['/Applications/Notes.app'], undefined)

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' }), true)
    assert.equal(rt.botOf('w1').computer?.apps?.['/Applications/Notes.app'], undefined)

    // Now answer Always on stale card 2 (which opened BEFORE the revoke): must NOT resurrect the grant!
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'always' }), true)
    const res2 = await pending2
    assert.equal(res2.kind, 'deny')
    assert.equal(rt.botOf('w1').computer?.apps?.['/Applications/Notes.app'], undefined, 'stale second Always card must not resurrect revoked grant in memory')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.apps?.['/Applications/Notes.app'], undefined, 'stale second Always card must not resurrect revoked grant on disk')
  }

  // P1-4: User takeover during paused Full card save vetoes Full persistence.
  {
    const { home, rt, gate } = await boot(t, { level: 'background' })
    const { pending, ask } = await openAsk(rt, gate, { callId: 'c-full-takeover' })
    const save = controlTransactionalSaves(rt)
    try {
      const answeringFull = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
      await save.started
      await rt.computerEndpoint('takeover', { botId: 'w1' })
      save.release()
      const answered = await answeringFull
      assert.equal(answered, false, 'user takeover during Full card save must veto Full persistence')
      assert.equal(rt.botOf('w1').computer?.level, 'background')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.level, 'background')
    } finally {
      save.restore()
    }
    await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
    await pending
  }

  // R20 P1-1: Takeover while ask card is open vetoes Always persistence on state.json even after handback.
  {
    const { ctx, home, rt, gate } = await boot(t, { level: 'background' })
    ctx.sessions = { flush: async () => {} }
    rt.resolveAgent = async () => ({ session: {}, followup() {} })
    const { pending, ask } = await openAsk(rt, gate, { callId: 'c-always-takeover' })
    await rt.computerEndpoint('takeover', { botId: 'w1' })
    await rt.computerEndpoint('handback', { botId: 'w1' })

    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
    const outcome = await pending
    assert.equal(outcome.kind, 'deny')
    assert.equal(rt.botOf('w1').computer?.apps?.['/Applications/Notes.app'], undefined, 'post-takeover Always answer must not save grant in memory')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.apps?.['/Applications/Notes.app'], undefined, 'post-takeover Always answer must not save grant on disk')
  }

  // R20 P1-2: Setting Bot level to Off vetoes an old ask card's Full answer (both while Off and after re-enabling).
  {
    const { home, rt, gate } = await boot(t, { level: 'background' })
    const { pending, ask } = await openAsk(rt, gate, { callId: 'c-full-bot-off' })
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' }), true)

    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false, 'Bot set to Off must veto old card Full persistence')
    assert.equal(rt.botOf('w1').computer?.level, 'off')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.level, 'off')

    // Even after re-enabling the Bot to background, the old ask card from before Off must still be vetoed.
    assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' }), true)
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false, 're-enabling Bot after Off must still veto old card Full persistence')
    assert.equal(rt.botOf('w1').computer?.level ?? 'background', 'background')
    const onDiskAfter = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDiskAfter.bots.w1.computer?.level ?? 'background', 'background')

    await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
    await pending
  }

  // R20 P1-3: Legacy DSH consent carrying path still matches bundleId-only revoke via name (pre-consent Deny & post-consent sync abort).
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyQuestion = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: 'Application: /System/Applications/Notes.app/Contents/MacOS/Notes\nTask access applies to the selected application instance for this task.',
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const execLeg1 = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/System/Applications/Notes.app' } }, agent: { id: 'w1' }, callId: 'c-leg-1', token: Symbol('tLeg1') }
    assert.equal((await gate(execLeg1, async () => ({ kind: 'allow' }))).kind, 'allow')
    let ansLeg1
    await track(execLeg1, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      ansLeg1 = await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, questions: [legacyQuestion] }, async () => ({ answers: [] }))
      return { isError: false, value: { appHandle: 'h-leg-1', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(ansLeg1?.answers?.[0]?.selected?.[0], 'Deny', 'legacy DSH path consent must match bundleId-only revoke via name')
  }

  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyQuestion = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: 'Application: /System/Applications/Notes.app/Contents/MacOS/Notes\nTask access applies to the selected application instance for this task.',
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const execLeg2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/System/Applications/Notes.app' } }, agent: { id: 'w1' }, callId: 'c-leg-2', token: Symbol('tLeg2') }
    assert.equal((await gate(execLeg2, async () => ({ kind: 'allow' }))).kind, 'allow')
    let abortedLeg2 = false
    await track(execLeg2, async () => {
      const ans = await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, questions: [legacyQuestion] }, async () => ({ answers: [] }))
      assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this task')
      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
      abortedLeg2 = execLeg2.signal?.aborted === true
      await revoking
      return { isError: false, value: { appHandle: 'h-leg-2', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }
    })
    assert.equal(abortedLeg2, true, 'legacy DSH path consent must synchronously abort on post-consent bundleId-only revoke')
  }
})

test('R21: legacy path-only revoke vetoes bundleId Full card, revoke consent race aborts without poisoning DSH deny cache, and distinct-path/bundleId apps stay isolated', async (t) => {
  // P1-1: Path-only grant revoked while legacy getApp(bundleId) has an open ask card must veto Full persistence.
  {
    const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'Notes', path: notesPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyQuestion = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: `Application: ${notesPath}\nTask access applies to the selected application instance for this task.`,
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r21-p1-1', token: Symbol('tR21P11') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const flightTask = track(exec, async () => {
      await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, signal: exec.signal, questions: [legacyQuestion] }, async () => ({ answers: [] }))
      return { isError: true, error: { message: 'denied' } }
    })
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath }), true)
    // Wait for abort to settle or try answering Full directly if card is still open.
    const answered = await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
    assert.equal(answered, false, 'revoking path-only grant must veto Full approval on bundleId-selected legacy card')
    assert.equal(rt.botOf('w1').computer?.level, 'background')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.level, 'background')
    await flightTask
  }

  // P1-2: Un-aborted PID getApp hitting revoke race in computerConsent aborts exec.signal BEFORE returning
  // so real DSH (@deepseek-ai/dsh-cua) hits signal.throwIfAborted() before decide('deny'), leaving the
  // session clean for a subsequent re-approval in the same Session.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    // Mirror real @deepseek-ai/dsh-cua/lib/index.js lines 785-833 select() contract.
    const dshSessionDecisions = new Map()
    const runDshSelect = async (exec, identity) => {
      if (dshSessionDecisions.get(identity.id) === 'deny') {
        throw new Error(`APP_ACCESS_DENIED: The user denied access to ${identity.name}. Do not retry`)
      }
      const result = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        signal: exec.signal,
        questions: [{ id: 'cua-app-access', intent: { subject: { name: identity.name } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
      }, async () => ({ answers: [] }))
      // Real DSH line 824: signal.throwIfAborted() runs BEFORE checking answer or calling decide('deny').
      exec.signal?.throwIfAborted()
      const chosen = result?.answers?.[0]?.selected?.[0]
      if (chosen === 'Allow for this session') {
        dshSessionDecisions.set(identity.id, 'allow')
        return { isError: false, value: { appHandle: `h-${exec.callId}`, name: identity.name, bundleId: identity.id, running: true } }
      }
      dshSessionDecisions.set(identity.id, 'deny')
      return { isError: true, error: { code: 'APP_ACCESS_DENIED', message: `APP_ACCESS_DENIED: The user denied access to ${identity.name}. Do not retry` } }
    }

    // Call 1: PID selector '44' hits revoke race in computerConsent -> must abort signal without caching 'deny'.
    const exec1 = { name: 'cua', arguments: { method: 'getApp', params: { selector: '44' } }, agent: { id: 'w1' }, callId: 'c-r21-p1-2-a', token: Symbol('tR21P12a') }
    assert.equal((await gate(exec1, async () => ({ kind: 'allow' }))).kind, 'allow')
    let abortedBeforeReturn = false
    const res1 = await track(exec1, async () => {
      assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
      assert.equal(exec1.signal?.aborted, false, 'precondition: PID 44 was not aborted by revokeApp')
      try {
        return await runDshSelect(exec1, { id: 'com.apple.Notes', name: 'Notes' })
      } catch (error) {
        abortedBeforeReturn = exec1.signal?.aborted === true
        throw error
      }
    })
    assert.equal(abortedBeforeReturn, true, 'revoke race in computerConsent must abort exec.signal before DSH processes Deny')
    assert.equal(dshSessionDecisions.get('com.apple.Notes'), undefined, 'revoke race must NOT poison DSH session deny cache')
    assert.equal(res1.isError, true)

    // Call 2: Re-request Notes in the exact same Session -> opens ask card and succeeds when user clicks Once!
    const exec2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-r21-p1-2-b', token: Symbol('tR21P12b') }
    assert.equal((await gate(exec2, async () => ({ kind: 'allow' }))).kind, 'allow')
    const call2Task = track(exec2, async () => runDshSelect(exec2, { id: 'com.apple.Notes', name: 'Notes' }))
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask2 = Object.values(rt.computerLive().asks)[0]
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'once' }), true)
    const res2 = await call2Task
    assert.equal(res2.isError, false, 're-request after revoke race must succeed in the same Session')
    assert.equal(res2.value?.appHandle, 'h-c-r21-p1-2-b')
  }

  // P2-1a: Two same-name apps with DIFFERENT known paths: revoking NotesA does NOT cancel/veto legacy NotesB.
  {
    const pathA = '/Applications/NotesA.app/Contents/MacOS/Notes'
    const pathB = '/Applications/NotesB.app/Contents/MacOS/Notes'
    const grantA = { name: 'Notes', path: pathA, grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { [pathA]: grantA } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyB = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: `Application: ${pathB}\nTask access applies to the selected application instance for this task.`,
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const execB = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/Applications/NotesB.app' } }, agent: { id: 'w1' }, callId: 'c-r21-p2-1a', token: Symbol('tR21P21a') }
    assert.equal((await gate(execB, async () => ({ kind: 'allow' }))).kind, 'allow')
    const taskB = track(execB, async () => {
      const ans = await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, signal: execB.signal, questions: [legacyB] }, async () => ({ answers: [] }))
      assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this task')
      return { isError: false, value: { appHandle: 'h-notes-b', name: 'Notes', executablePath: pathB, running: true } }
    })
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const askB = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: pathA }), true)
    assert.equal(execB.signal?.aborted, false, 'revoking NotesA at different path must not abort NotesB')
    assert.equal(await rt.computerEndpoint('app-answer', { id: askB.id, answer: 'once' }), true)
    const resB = await taskB
    assert.equal(resB.isError, false, 'NotesB at different path must survive revoking NotesA')
  }

  // P2-1b: Explicit distinct bundleId getApp('com.example.Calendar') is NOT blocked by revoking com.apple.Notes between gate and track.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

    const execCal = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.example.Calendar' } }, agent: { id: 'w1' }, callId: 'c-r21-p2-1b', token: Symbol('tR21P21b') }
    assert.equal((await gate(execCal, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
    const resCal = await track(execCal, async () => ({ isError: false, value: { appHandle: 'h-cal', name: 'Calendar', bundleId: 'com.example.Calendar', running: true } }))
    assert.equal(resCal.isError, false, 'explicit distinct bundleId getApp must not be blocked by revoking unrelated bundleId')
  }
})

test('R22: locked DSH bundleId Full card respects path-only revoke, cancelApprovals aborts without poisoning DSH deny cache, and in-progress revoke/name-selector stay isolated', async (t) => {
  // P1-1: Locked DSH name-only consent on getApp(bundleId) opens ask card -> revoking path-only grant vetoes Full.
  {
    const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'Notes', path: notesPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r22-p1-1', token: Symbol('tR22P11') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const flightTask = track(exec, async () => {
      await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        signal: exec.signal,
        questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
      }, async () => ({ answers: [] }))
      return { isError: true, error: { message: 'cancelled' } }
    })
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath }), true)
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false, 'path-only revoke must veto locked-DSH bundleId Full card')
    assert.equal(rt.botOf('w1').computer?.level, 'background')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.level, 'background')
    await flightTask
  }

  // P1-2: rt.cancelApprovals() closes open card by aborting exec.signal (not user Deny) so DSH never caches session deny.
  {
    const { ctx, rt, gate } = await boot(t, { level: 'background' })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const dshSessionDecisions = new Map()
    const runDshSelect = async (exec, identity) => {
      if (dshSessionDecisions.get(identity.id) === 'deny') {
        throw new Error(`APP_ACCESS_DENIED: The user denied access to ${identity.name}. Do not retry`)
      }
      const result = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        signal: exec.signal,
        questions: [{ id: 'cua-app-access', intent: { subject: { name: identity.name } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
      }, async () => ({ answers: [] }))
      exec.signal?.throwIfAborted()
      const chosen = result?.answers?.[0]?.selected?.[0]
      if (chosen === 'Allow for this session') {
        dshSessionDecisions.set(identity.id, 'allow')
        return { isError: false, value: { appHandle: `h-${exec.callId}`, name: identity.name, bundleId: identity.id, running: true } }
      }
      dshSessionDecisions.set(identity.id, 'deny')
      return { isError: true, error: { code: 'APP_ACCESS_DENIED', message: `APP_ACCESS_DENIED: The user denied access to ${identity.name}. Do not retry` } }
    }

    const exec1 = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-r22-cancel-1', token: Symbol('tR22C1') }
    assert.equal((await gate(exec1, async () => ({ kind: 'allow' }))).kind, 'allow')
    let abortedOnCancel = false
    const task1 = track(exec1, async () => {
      try {
        return await runDshSelect(exec1, { id: 'com.apple.Notes', name: 'Notes' })
      } catch (error) {
        abortedOnCancel = exec1.signal?.aborted === true
        throw error
      }
    })
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    rt.cancelApprovals('w1')
    const res1 = await task1
    assert.equal(abortedOnCancel, true, 'cancelApprovals must abort exec.signal before DSH processes Deny')
    assert.equal(dshSessionDecisions.get('com.apple.Notes'), undefined, 'cancelApprovals must NOT cache session deny in DSH')
    assert.equal(res1.error?.info, undefined, 'cancelApprovals must NOT tag CUA_USER_DENIED')

    // Re-request in same Session opens a new ask card and succeeds.
    const exec2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-r22-cancel-2', token: Symbol('tR22C2') }
    assert.equal((await gate(exec2, async () => ({ kind: 'allow' }))).kind, 'allow')
    const task2 = track(exec2, async () => runDshSelect(exec2, { id: 'com.apple.Notes', name: 'Notes' }))
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask2 = Object.values(rt.computerLive().asks)[0]
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'once' }), true)
    const res2 = await task2
    assert.equal(res2.isError, false)
    assert.equal(res2.value?.appHandle, 'h-c-r22-cancel-2')
  }

  // P2-1a: While revoking distinct-bundleId com.apple.Notes is in progress, a new getApp('com.apple.iCal') passes gate entry.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { rt, gate } = await boot(t, { level: 'full', apps: { 'com.apple.Notes': notesGrant } })
    const save = controlTransactionalSaves(rt)
    try {
      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
      await save.started
      const execCal = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.iCal' } }, agent: { id: 'w1' }, callId: 'c-r22-ical', token: Symbol('tR22iCal') }
      const decision = await gate(execCal, async () => ({ kind: 'allow' }))
      assert.equal(decision.kind, 'allow', 'in-progress distinct-bundleId revoke must not block unrelated bundleId getApp at gate entry')
      save.release()
      assert.equal(await revoking, true)
    } finally {
      save.restore()
    }
  }

  // P2-1b: Display-name getApp('Notes') resolving to legacy path B is NOT aborted when NotesA (different path A) is revoked.
  {
    const pathA = '/Applications/NotesA.app/Contents/MacOS/Notes'
    const pathB = '/Applications/NotesB.app/Contents/MacOS/Notes'
    const grantA = { name: 'Notes', path: pathA, grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { [pathA]: grantA } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyB = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
      detail: `Application: ${pathB}\nTask access applies to the selected application instance for this task.`,
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const execB = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-r22-name-pathb', token: Symbol('tR22NameB') }
    assert.equal((await gate(execB, async () => ({ kind: 'allow' }))).kind, 'allow')
    const taskB = track(execB, async () => {
      const ans = await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, signal: execB.signal, questions: [legacyB] }, async () => ({ answers: [] }))
      assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this task')
      return { isError: false, value: { appHandle: 'h-r22-b', name: 'Notes', executablePath: pathB, running: true } }
    })
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const askB = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: pathA }), true)
    assert.equal(execB.signal?.aborted, false, 'once legacy consent resolves path B, revoking path A must not abort via stale display-name selector')
    assert.equal(await rt.computerEndpoint('app-answer', { id: askB.id, answer: 'once' }), true)
    const resB = await taskB
    assert.equal(resB.isError, false)
  }
})

test('R23: fallback consentAfterGetApp card matches path-only revoke, driverConsent cancelApprovals does not cache deny, and fallback card clears stale name selector', async (t) => {
  // P1-1: DSH cached session allow bypasses computerConsent and opens fallback card in consentAfterGetApp
  // with bundleId only (no path) -> revoking path-only grant aborts and vetoes Full persistence.
  {
    const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'Notes', path: notesPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r23-p1-1', token: Symbol('tR23P11') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const task = track(exec, async () => ({ isError: false, value: { appHandle: 'h-r23-cache', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }))
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath }), true)
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false, 'path-only revoke must veto fallback consentAfterGetApp Full card')
    const res = await task
    assert.equal(res.isError, true)
    assert.equal(rt.botOf('w1').computer?.level, 'background')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.level, 'background')
  }

  // P1-2: driverConsent cancelApprovals must NOT tag CUA_USER_DENIED or cache 'deny' in sessionDecisions.
  {
    const { rt, gate } = await boot(t, { level: 'background' })
    const { pending, ask } = await openAsk(rt, gate, { callId: 'c-r23-drv-cancel-1' })
    assert.ok(ask !== undefined)
    rt.cancelApprovals('w1')
    const first = await pending
    assert.equal(first.kind, 'deny')
    assert.equal(first.info, undefined, 'cancelApprovals on driverConsent must NOT tag CUA_USER_DENIED')

    // Retrying the same app in the same Session must open a fresh ask card and allow 'once'.
    const { pending: pending2, ask: ask2 } = await openAsk(rt, gate, { callId: 'c-r23-drv-cancel-2' })
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'once' }), true)
    assert.equal(await pending2, 'allowed')
  }

  // P2: Fallback consentAfterGetApp card for getApp('Notes') returning com.other.Notes clears stale
  // selector:notes so revoking com.apple.Notes does not abort com.other.Notes.
  {
    const notesGrant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.apple.Notes': notesGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

    const execOther = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'c-r23-other', token: Symbol('tR23Other') }
    assert.equal((await gate(execOther, async () => ({ kind: 'allow' }))).kind, 'allow')
    const taskOther = track(execOther, async () => ({ isError: false, value: { appHandle: 'h-r23-other', name: 'Notes', bundleId: 'com.other.Notes', running: true } }))
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const askOther = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
    assert.equal(execOther.signal?.aborted, false, 'revoking com.apple.Notes must not abort fallback card for com.other.Notes')
    assert.equal(await rt.computerEndpoint('app-answer', { id: askOther.id, answer: 'once' }), true)
    const resOther = await taskOther
    assert.equal(resOther.isError, false)
    assert.equal(resOther.value?.appHandle, 'h-r23-other')
  }
})

test('R24: fallback card preserves selector path for different-name revoke, and recordGrant validates with revokeApp during Always save', async (t) => {
  // P1-1: getApp(absolutePath) returns bundleId-only with different display name than old path-only grant ->
  // revoking that path aborts the fallback card and vetoes Full persistence.
  {
    const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'LegacyNotes', path: notesPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: '/System/Applications/Notes.app' } }, agent: { id: 'w1' }, callId: 'c-r24-p1-1', token: Symbol('tR24P11') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const task = track(exec, async () => ({ isError: false, value: { appHandle: 'h-r24-path', name: 'Apple Notes', bundleId: 'com.apple.Notes', running: true } }))
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath }), true)
    assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false, 'selector path must remain in revokeAppSubject so path-only revoke vetoes Full even with different display name')
    const res = await task
    assert.equal(res.isError, true)
    assert.equal(rt.botOf('w1').computer?.level, 'background')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1.computer?.level, 'background')
  }

  // P1-2: Revoking path-only grant while Always save for bundleId-only fallback card is in flight must veto
  // committing the new bundleId grant in recordGrant's validate() (not just refuse the call after commit).
  {
    const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'Notes', path: notesPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r24-p1-2', token: Symbol('tR24P12') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const task = track(exec, async () => ({ isError: false, value: { appHandle: 'h-r24-always', name: 'Notes', bundleId: 'com.apple.Notes', running: true } }))
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const ask = Object.values(rt.computerLive().asks)[0]

    const realSave = rt.save
    const started = deferred()
    const release = deferred()
    let pausedFirst = false
    rt.save = async (opts = {}) => {
      if (!pausedFirst && typeof opts.stage === 'function') {
        pausedFirst = true
        started.resolve()
        await release.promise
      }
      return realSave.call(rt, opts)
    }
    try {
      assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
      await started.promise
      // Revoke path-only grant while recordGrant is paused before commit (realSave handles revoke-app immediately).
      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath })
      await tick()
      release.resolve()
      assert.equal(await revoking, true)
      const res = await task
      assert.equal(res.isError, true)
      assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined, 'recordGrant validate() must veto bundleId Always grant using revokeApp')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.apps?.['com.apple.Notes'], undefined, 'state.json must not persist bundleId Always grant after path-only revoke')
    } finally {
      rt.save = realSave
    }
  }
})

test('R25: legacy consent path vetoes bundleId-only Always save on different-name path revoke, and native bundleId card stays isolated on shared path', async (t) => {
  // P1-1: Legacy DSH consent selected by name reports path in flightConsent.path; getApp returns bundleId-only
  // with different display name than old path-only grant -> revoking that path during Always save vetoes persistence.
  {
    const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'OldNotesLabel', path: notesPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyQuestion = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Apple Notes?',
      detail: `Application: ${notesPath}\nTask access applies to the selected application instance for this task.`,
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Apple Notes' } }, agent: { id: 'w1' }, callId: 'c-r25-p1-1', token: Symbol('tR25P11') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const realSave = rt.save
    const saveStarted = deferred()
    const saveRelease = deferred()
    let pausedAlways = false
    rt.save = async (opts = {}) => {
      if (!pausedAlways && typeof opts.stage === 'function') {
        pausedAlways = true
        saveStarted.resolve()
        await saveRelease.promise
      }
      return realSave.call(rt, opts)
    }
    try {
      const task = track(exec, async () => {
        const ans = await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, signal: exec.signal, questions: [legacyQuestion] }, async () => ({ answers: [] }))
        assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this task')
        return { isError: false, value: { appHandle: 'h-r25-leg', name: 'Apple Notes', bundleId: 'com.apple.Notes', running: true } }
      })
      await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
      const ask = Object.values(rt.computerLive().asks)[0]
      assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
      await saveStarted.promise

      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath })
      await tick()
      saveRelease.resolve()
      assert.equal(await revoking, true)
      const res = await task
      assert.equal(res.isError, true)
      assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined, 'legacy flightConsent.path must veto bundleId Always persistence on path-only revoke')
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.apps?.['com.apple.Notes'], undefined)
    } finally {
      rt.save = realSave
    }
  }

  // P1-2: Native consent with resolved bundleId com.example.AppA selected by shared path /shared/bin
  // must NOT be aborted when distinct-bundleId com.example.AppB sharing /shared/bin is revoked.
  {
    const sharedPath = '/Applications/SharedHost.app/Contents/MacOS/SharedHost'
    const grantB = { name: 'AppB', id: 'com.example.AppB', path: sharedPath, grantedAt: 1 }
    const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { 'com.example.AppB': grantB } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const execA = { name: 'cua', arguments: { method: 'getApp', params: { selector: sharedPath } }, agent: { id: 'w1' }, callId: 'c-r25-p1-2', token: Symbol('tR25P12') }
    assert.equal((await gate(execA, async () => ({ kind: 'allow' }))).kind, 'allow')
    const taskA = track(execA, async () => {
      const ans = await consentHook({
        agent: { id: 'w1', session: { id: 'w1' } },
        signal: execA.signal,
        questions: [{
          id: 'cua-app-access',
          intent: { subject: { name: 'AppA', id: 'com.example.AppA', executablePath: sharedPath } },
          options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
        }],
      }, async () => ({ answers: [] }))
      assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this session')
      return { isError: false, value: { appHandle: 'h-r25-a', name: 'AppA', bundleId: 'com.example.AppA', executablePath: sharedPath, running: true } }
    })
    await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
    const askA = Object.values(rt.computerLive().asks)[0]

    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.example.AppB' }), true)
    assert.equal(execA.signal?.aborted, false, 'revoking distinct-bundleId AppB on shared path must NOT abort resolved bundleId AppA')
    assert.equal(await rt.computerEndpoint('app-answer', { id: askA.id, answer: 'once' }), true)
    const resA = await taskA
    assert.equal(resA.isError, false)
  }
})

test('R26: alternate path spellings (flightConsent.path vs result.executablePath, selectorPath vs subject.executablePath) veto Always persistence', async (t) => {
  // Case 1: Legacy DSH flightConsent.path differs from result.executablePath -> revoking flightConsent.path
  // during Always save vetoes persistence even though result also carries an executablePath.
  {
    const consentPath = '/Applications/AliasNotes.app/Contents/MacOS/Notes'
    const resultPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'OldAlias', path: consentPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [consentPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
    const legacyQuestion = {
      id: 'cua-app-access',
      question: 'Allow Computer Use to launch if needed, read, capture, and control Apple Notes?',
      detail: `Application: ${consentPath}\nTask access applies to the selected application instance for this task.`,
      options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
    }

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Apple Notes' } }, agent: { id: 'w1' }, callId: 'c-r26-leg', token: Symbol('tR26Leg') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const realSave = rt.save
    const started = deferred()
    const release = deferred()
    let paused = false
    rt.save = async (opts = {}) => {
      if (!paused && typeof opts.stage === 'function') {
        paused = true
        started.resolve()
        await release.promise
      }
      return realSave.call(rt, opts)
    }
    try {
      const task = track(exec, async () => {
        const ans = await consentHook({ agent: { id: 'w1', session: { id: 'w1' } }, signal: exec.signal, questions: [legacyQuestion] }, async () => ({ answers: [] }))
        assert.equal(ans?.answers?.[0]?.selected?.[0], 'Allow for this task')
        return { isError: false, value: { appHandle: 'h-r26-leg', name: 'Apple Notes', bundleId: 'com.apple.Notes', executablePath: resultPath, running: true } }
      })
      await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
      const ask = Object.values(rt.computerLive().asks)[0]
      assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
      await started.promise

      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: consentPath })
      await tick()
      release.resolve()
      assert.equal(await revoking, true)
      const res = await task
      assert.equal(res.isError, true)
      assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined)
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.apps?.['com.apple.Notes'], undefined)
    } finally {
      rt.save = realSave
    }
  }

  // Case 2: Native consent carries both bundleId and executablePath, while selector uses a different path spelling ->
  // revoking the selector path aborts the call and vetoes Always persistence without breaking distinct-ID isolation.
  {
    const reqPath = '/Applications/NotesSymlink.app/Contents/MacOS/Notes'
    const realExecPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
    const pathGrant = { name: 'OldLink', path: reqPath, grantedAt: 1 }
    const { ctx, home, rt, gate } = await boot(t, { level: 'background', apps: { [reqPath]: pathGrant } })
    const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    const consentHook = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector: reqPath } }, agent: { id: 'w1' }, callId: 'c-r26-nat', token: Symbol('tR26Nat') }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const realSave = rt.save
    const started = deferred()
    const release = deferred()
    let paused = false
    rt.save = async (opts = {}) => {
      if (!paused && typeof opts.stage === 'function') {
        paused = true
        started.resolve()
        await release.promise
      }
      return realSave.call(rt, opts)
    }
    try {
      const task = track(exec, async () => {
        const ans = await consentHook({
          agent: { id: 'w1', session: { id: 'w1' } },
          signal: exec.signal,
          questions: [{
            id: 'cua-app-access',
            intent: { subject: { name: 'Apple Notes', id: 'com.apple.Notes', executablePath: realExecPath } },
            options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
          }],
        }, async () => ({ answers: [] }))
        return { isError: ans?.answers?.[0]?.selected?.[0] !== 'Allow for this session', value: { appHandle: 'h-r26-nat', name: 'Apple Notes', bundleId: 'com.apple.Notes', executablePath: realExecPath, running: true } }
      })
      await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
      const ask = Object.values(rt.computerLive().asks)[0]
      assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' }), true)
      await started.promise

      const revoking = rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: reqPath })
      await tick()
      assert.equal(exec.signal?.aborted, true, 'revoking selectorPath must synchronously abort even when subject carries a different executablePath')
      release.resolve()
      assert.equal(await revoking, true)
      const res = await task
      assert.equal(res.isError, true)
      assert.equal(rt.botOf('w1').computer?.apps?.['com.apple.Notes'], undefined)
      const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.equal(onDisk.bots.w1.computer?.apps?.['com.apple.Notes'], undefined)
    } finally {
      rt.save = realSave
    }
  }
})

test('R27: revoking a path-only grant clears matching bundleId session decision and handle while distinct-ID shared-path stays isolated', async (t) => {
  const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
  const pathGrant = { name: 'Notes', path: notesPath, grantedAt: 1 }
  const { ctx, rt, gate } = await boot(t, { level: 'background', apps: { [notesPath]: pathGrant } })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Acquire a cua handle whose recorded app has both bundleId and matching executablePath, granted via 'once'.
  const execGet = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r27-get', token: Symbol('tR27Get') }
  assert.equal((await gate(execGet, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTask = track(execGet, async () => ({
    isError: false,
    value: { appHandle: 'h-r27-notes', name: 'Notes', bundleId: 'com.apple.Notes', executablePath: notesPath, running: true },
  }))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' }), true)
  const getRes = await getTask
  assert.equal(getRes.isError, false)

  // Verify handle works before revoke.
  const execUse1 = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r27-notes', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r27-u1', token: Symbol('tR27U1') }
  assert.equal((await gate(execUse1, async () => ({ kind: 'allow' }))).kind, 'allow')

  // Revoke the path-only grant -> must clear both the handle and the bundleId session 'once' decision.
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: notesPath }), true)
  const execUse2 = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r27-notes', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r27-u2', token: Symbol('tR27U2') }
  const afterRevoke = await gate(execUse2, async () => ({ kind: 'allow' }))
  assert.equal(afterRevoke.kind, 'deny')
  assert.match(afterRevoke.reason, /revoked/i)

  // Re-acquiring via getApp must ask again (the prior 'once' decision on com.apple.Notes was cleared).
  const execGet2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r27-get2', token: Symbol('tR27Get2') }
  assert.equal((await gate(execGet2, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTask2 = track(execGet2, async () => ({
    isError: false,
    value: { appHandle: 'h-r27-notes-2', name: 'Notes', bundleId: 'com.apple.Notes', executablePath: notesPath, running: true },
  }))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask2 = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'deny' }), true)
  assert.equal((await getTask2).isError, true)

  // Second half: distinct-ID shared-path isolation — revoking app B (with its own bundleId)
  // must NOT clear app A's session decision or handle when both share an executable path.
  const sharedExe = '/opt/shared/bin/electron-helper'
  const w1 = rt.botOf('w1')
  w1.computer = {
    ...w1.computer,
    apps: {
      'com.example.shared.b': { name: 'Shared B', id: 'com.example.shared.b', path: sharedExe, grantedAt: 2 },
    },
  }
  const execGetA = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.example.shared.a' } }, agent: { id: 'w1' }, callId: 'c-r27-getA', token: Symbol('tR27GetA') }
  assert.equal((await gate(execGetA, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTaskA = track(execGetA, async () => ({
    isError: false,
    value: { appHandle: 'h-r27-a', name: 'Shared A', bundleId: 'com.example.shared.a', executablePath: sharedExe, running: true },
  }))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const askA = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: askA.id, answer: 'once' }), true)
  assert.equal((await getTaskA).isError, false)

  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.example.shared.b' }), true)
  const execUseA = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r27-a', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r27-useA', token: Symbol('tR27UseA') }
  assert.equal((await gate(execUseA, async () => ({ kind: 'allow' }))).kind, 'allow')
  let ranA = 0
  const useARes = await track(execUseA, async () => { ranA += 1; return { isError: false, value: { ok: true } } })
  assert.equal(useARes.isError, false)
  assert.equal(ranA, 1)
})

test('R28: pending per-bot level downgrade blocks entry and final dispatch while save pauses, and lifts restriction if save fails', async (t) => {
  const notesPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
  const { ctx, rt, gate } = await boot(t, {
    level: 'full',
    apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', path: notesPath, grantedAt: 1 } },
  })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Acquire an authorized handle before any downgrade.
  const execGet = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r28-get', token: Symbol('tR28Get') }
  assert.equal((await gate(execGet, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getRes = await track(execGet, async () => ({
    isError: false,
    value: { appHandle: 'h-r28-notes', name: 'Notes', bundleId: 'com.apple.Notes', executablePath: notesPath, running: true },
  }))
  assert.equal(getRes.isError, false)

  // Pre-approve one call at gate BEFORE downgrade starts so we also verify final dispatch (computerTrack).
  const execPreApproved = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r28-notes', x: 5, y: 5 } }, agent: { id: 'w1' }, callId: 'c-r28-pre', token: Symbol('tR28Pre') }
  assert.equal((await gate(execPreApproved, async () => ({ kind: 'allow' }))).kind, 'allow')

  // Pause set-level('off') save and fail it to verify both blocking during save and recovery on failure.
  const realSave = rt.save
  const entered = deferred()
  const release = deferred()
  let failSave = true
  rt.save = async (opts) => {
    entered.resolve()
    await release.promise
    if (failSave) throw new Error('disk full')
    return realSave(opts)
  }
  try {
    const offAttempt = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
    await entered.promise

    // 1) New entry during paused downgrade save must be denied immediately.
    const execNew = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r28-notes', x: 2, y: 2 } }, agent: { id: 'w1' }, callId: 'c-r28-new', token: Symbol('tR28New') }
    const newGate = await gate(execNew, async () => ({ kind: 'allow' }))
    assert.equal(newGate.kind, 'deny')
    assert.match(newGate.reason, /set to "off"/i)

    // 2) Pre-approved call reaching final dispatch during paused downgrade save must be refused without executing.
    let providerCalls = 0
    const trackRes = await track(execPreApproved, async () => { providerCalls += 1; return { isError: false, value: { ok: true } } })
    assert.equal(trackRes.isError, true)
    assert.equal(providerCalls, 0)
    assert.match(trackRes.error?.message ?? '', /set to "off"/i)

    // 3) Save failure lifts the temporary downgrade restriction and keeps committed level ('full').
    release.resolve()
    await assert.rejects(offAttempt, /disk full/)
    assert.equal(rt.botOf('w1').computer?.level, 'full')

    const execRecovered = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r28-notes', x: 3, y: 3 } }, agent: { id: 'w1' }, callId: 'c-r28-rec', token: Symbol('tR28Rec') }
    assert.equal((await gate(execRecovered, async () => ({ kind: 'allow' }))).kind, 'allow')
    const recRes = await track(execRecovered, async () => { providerCalls += 1; return { isError: false, value: { ok: true } } })
    assert.equal(recRes.isError, false)
    assert.equal(providerCalls, 1)

    // 4) Successful downgrade to 'view' blocks background calls during save and stays 'view' after commit.
    failSave = false
    const entered2 = deferred()
    const release2 = deferred()
    rt.save = async (opts) => {
      entered2.resolve()
      await release2.promise
      return realSave(opts)
    }
    const viewAttempt = rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
    await entered2.promise

    const execClickDuringView = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r28-notes', x: 4, y: 4 } }, agent: { id: 'w1' }, callId: 'c-r28-view-click', token: Symbol('tR28ViewClick') }
    const viewGate = await gate(execClickDuringView, async () => ({ kind: 'allow' }))
    assert.equal(viewGate.kind, 'deny')
    assert.match(viewGate.reason, /set to "view only"/i)

    release2.resolve()
    assert.equal(await viewAttempt, true)
    assert.equal(rt.botOf('w1').computer?.level, 'view')
  } finally {
    rt.save = realSave
  }
})

test('R29: revoking a path-only alias grant clears handle and once decision even when provider returns canonical executablePath, while bundleId revoke stays isolated', async (t) => {
  const aliasPath = '/Applications/Aliases/Notes.app/Contents/MacOS/Notes'
  const canonicalPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
  const { ctx, rt, gate } = await boot(t, {
    level: 'background',
    apps: {
      [aliasPath]: { name: 'Alias Notes', path: aliasPath, grantedAt: 1 },
      'com.example.other': { name: 'Other', id: 'com.example.other', path: aliasPath, grantedAt: 2 },
    },
  })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

  // Acquire handle via alias path selector + legacy consent reporting aliasPath,
  // while getApp returns canonicalPath + bundleId, answered with 'once'.
  const execGet = { name: 'cua', arguments: { method: 'getApp', params: { selector: aliasPath } }, agent: { id: 'w1' }, callId: 'c-r29-get', token: Symbol('tR29Get') }
  assert.equal((await gate(execGet, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTask = track(execGet, async () => {
    const ans = await consent({
      agent: { id: 'w1' },
      questions: [{
        id: 'cua-app-access',
        question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
        detail: `Application: ${aliasPath}\nTask access applies to the selected application instance.`,
        options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
      }],
    }, async () => ({ answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }))
    assert.equal(ans.answers[0]?.selected[0], 'Allow for this task')
    return {
      isError: false,
      value: { appHandle: 'h-r29-notes', name: 'Notes', bundleId: 'com.apple.Notes', executablePath: canonicalPath, running: true },
    }
  })
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask1 = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask1.id, answer: 'once' }), true)
  assert.equal((await getTask).isError, false)

  // 1) Revoking a distinct bundleId grant that shares the aliasPath must NOT clear Notes' handle or 'once' decision.
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.example.other' }), true)
  const execUseBefore = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r29-notes', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r29-u1', token: Symbol('tR29U1') }
  assert.equal((await gate(execUseBefore, async () => ({ kind: 'allow' }))).kind, 'allow')
  let clicks = 0
  const useBeforeRes = await track(execUseBefore, async () => { clicks += 1; return { isError: false, value: { ok: true } } })
  assert.equal(useBeforeRes.isError, false)
  assert.equal(clicks, 1)

  // 2) Revoking the path-only grant on aliasPath MUST clear both the handle and the 'once' decision.
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: aliasPath }), true)
  const execUseAfter = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r29-notes', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r29-u2', token: Symbol('tR29U2') }
  const afterGate = await gate(execUseAfter, async () => ({ kind: 'allow' }))
  assert.equal(afterGate.kind, 'deny')
  assert.match(afterGate.reason, /revoked/i)

  // Re-acquiring via getApp must prompt again because 'once' on com.apple.Notes was cleared.
  const execGet2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.Notes' } }, agent: { id: 'w1' }, callId: 'c-r29-get2', token: Symbol('tR29Get2') }
  assert.equal((await gate(execGet2, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTask2 = track(execGet2, async () => ({
    isError: false,
    value: { appHandle: 'h-r29-notes-2', name: 'Notes', bundleId: 'com.apple.Notes', executablePath: canonicalPath, running: true },
  }))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const ask2 = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'deny' }), true)
  assert.equal((await getTask2).isError, true)
})

test('R30: repeat getApp on same handle preserves selectorPaths for same app, and alias revoke does not cascade to sibling bundleId under same canonical .app', async (t) => {
  const aliasPath = '/Applications/Aliases/SuiteA.app/Contents/MacOS/SuiteA'
  const canonicalA = '/Applications/Suite.app/Contents/MacOS/SuiteA'
  const canonicalB = '/Applications/Suite.app/Contents/MacOS/SuiteB'
  const { ctx, rt, gate } = await boot(t, {
    level: 'background',
    apps: {
      [aliasPath]: { name: 'Suite A Alias', path: aliasPath, grantedAt: 1 },
    },
  })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // 1) Acquire handle h-a for App A via aliasPath with 'once', then re-fetch SAME handle via bundleId (no prompt).
  const execGetA1 = { name: 'cua', arguments: { method: 'getApp', params: { selector: aliasPath } }, agent: { id: 'w1' }, callId: 'c-r30-a1', token: Symbol('tR30A1') }
  assert.equal((await gate(execGetA1, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTaskA1 = track(execGetA1, async () => ({
    isError: false,
    value: { appHandle: 'h-r30-a', name: 'Suite A', bundleId: 'com.suite.a', executablePath: canonicalA, running: true },
  }))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const askA = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: askA.id, answer: 'once' }), true)
  assert.equal((await getTaskA1).isError, false)

  // Repeat getApp by bundleId returning the same handle h-r30-a (already 'once' approved, no prompt).
  const execGetA2 = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.suite.a' } }, agent: { id: 'w1' }, callId: 'c-r30-a2', token: Symbol('tR30A2') }
  assert.equal((await gate(execGetA2, async () => ({ kind: 'allow' }))).kind, 'allow')
  const resA2 = await track(execGetA2, async () => ({
    isError: false,
    value: { appHandle: 'h-r30-a', name: 'Suite A', bundleId: 'com.suite.a', executablePath: canonicalA, running: true },
  }))
  assert.equal(resA2.isError, false)

  // 2) Record sibling App B (different bundleId, same canonical .app bundle) AFTER App A.
  const execGetB = { name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.suite.b' } }, agent: { id: 'w1' }, callId: 'c-r30-b1', token: Symbol('tR30B1') }
  assert.equal((await gate(execGetB, async () => ({ kind: 'allow' }))).kind, 'allow')
  const getTaskB = track(execGetB, async () => ({
    isError: false,
    value: { appHandle: 'h-r30-b', name: 'Suite B', bundleId: 'com.suite.b', executablePath: canonicalB, running: true },
  }))
  await waitFor(() => Object.keys(rt.computerLive().asks).length === 1)
  const askB = Object.values(rt.computerLive().asks)[0]
  assert.equal(await rt.computerEndpoint('app-answer', { id: askB.id, answer: 'once' }), true)
  assert.equal((await getTaskB).isError, false)

  // 3) Revoke A's alias path-only grant:
  //    - A's handle h-r30-a MUST be revoked (selectorPaths survived the repeat getApp).
  //    - B's handle h-r30-b MUST stay valid (fixed grantPathOnly prevents cascading via canonical Suite.app).
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: aliasPath }), true)

  const execUseA = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r30-a', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r30-ua', token: Symbol('tR30UA') }
  const useAGate = await gate(execUseA, async () => ({ kind: 'allow' }))
  assert.equal(useAGate.kind, 'deny')
  assert.match(useAGate.reason, /revoked/i)

  const execUseB = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r30-b', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r30-ub', token: Symbol('tR30UB') }
  assert.equal((await gate(execUseB, async () => ({ kind: 'allow' }))).kind, 'allow')
  let ranB = 0
  const useBRes = await track(execUseB, async () => { ranB += 1; return { isError: false, value: { ok: true } } })
  assert.equal(useBRes.isError, false)
  assert.equal(ranB, 1)
})

test('R31: revoking an alias path-only grant clears all handles of the same bundleId (including second process handle) without touching sibling bundleIds', async (t) => {
  const aliasPath = '/Applications/Aliases/SuiteA.app/Contents/MacOS/SuiteA'
  const canonicalA = '/Applications/Suite.app/Contents/MacOS/SuiteA'
  const canonicalB = '/Applications/Suite.app/Contents/MacOS/SuiteB'
  const { ctx, rt, gate } = await boot(t, {
    level: 'full',
    apps: {
      [aliasPath]: { name: 'Suite A Alias', path: aliasPath, grantedAt: 1 },
    },
  })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // Acquire handle A0 by bundleId BEFORE aliasPath, handle A1 via aliasPath, handle A2 by bundleId AFTER aliasPath,
  // and sibling app B (distinct bundleId under same canonical Suite.app).
  const fetchHandle = async (selector, appHandle, bundleId, executablePath, name, tag) => {
    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector } }, agent: { id: 'w1' }, callId: `c-r31-${tag}`, token: Symbol(`tR31${tag}`) }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const res = await track(exec, async () => ({
      isError: false,
      value: { appHandle, name, bundleId, executablePath, running: true },
    }))
    assert.equal(res.isError, false)
  }

  await fetchHandle('com.suite.a', 'h-r31-a0', 'com.suite.a', canonicalA, 'Suite A', 'a0')
  await fetchHandle(aliasPath, 'h-r31-a1', 'com.suite.a', canonicalA, 'Suite A', 'a1')
  await fetchHandle('com.suite.a', 'h-r31-a2', 'com.suite.a', canonicalA, 'Suite A', 'a2')
  await fetchHandle('com.suite.b', 'h-r31-b', 'com.suite.b', canonicalB, 'Suite B', 'b')

  // Revoke aliasPath -> ALL three handles for com.suite.a (A0, A1, A2) MUST be denied; sibling B MUST still work.
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: aliasPath }), true)

  for (const [handle, tag] of [['h-r31-a0', 'ua0'], ['h-r31-a1', 'ua1'], ['h-r31-a2', 'ua2']]) {
    const exec = { name: 'cua', arguments: { method: 'click', params: { appHandle: handle, x: 1, y: 1 } }, agent: { id: 'w1' }, callId: `c-r31-${tag}`, token: Symbol(`tR31${tag}`) }
    const g = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(g.kind, 'deny', `expected ${handle} to be denied after aliasPath revoke`)
    assert.match(g.reason, /revoked/i)
  }

  const execUseB = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r31-b', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r31-ub', token: Symbol('tR31UB') }
  assert.equal((await gate(execUseB, async () => ({ kind: 'allow' }))).kind, 'allow')
  let ranB = 0
  const resB = await track(execUseB, async () => { ranB += 1; return { isError: false, value: { ok: true } } })
  assert.equal(resB.isError, false)
  assert.equal(ranB, 1)
})

test('R32: revoking an alias path-only grant on Bot Y ignores stale alias-to-bundleId session history from Bot X', async (t) => {
  const aliasPath = '/Applications/Aliases/CurrentTool.app/Contents/MacOS/CurrentTool'
  const canonicalA = '/Applications/ToolA.app/Contents/MacOS/ToolA'
  const canonicalB = '/Applications/ToolB.app/Contents/MacOS/ToolB'
  const { ctx, rt, gate } = await boot(t, {
    level: 'full',
    apps: {
      [aliasPath]: { name: 'CurrentTool', path: aliasPath, grantedAt: 1 },
    },
  })
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'full' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  const fetchHandle = async (botId, selector, appHandle, bundleId, executablePath, name, tag) => {
    const exec = { name: 'cua', arguments: { method: 'getApp', params: { selector } }, agent: { id: botId }, callId: `c-r32-${tag}`, token: Symbol(`tR32${tag}`) }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    const res = await track(exec, async () => ({
      isError: false,
      value: { appHandle, name, bundleId, executablePath, running: true },
    }))
    assert.equal(res.isError, false)
  }

  // Bot X (m1) previously resolved aliasPath -> Tool B (com.tool.b).
  await fetchHandle('m1', aliasPath, 'h-r32-x-b', 'com.tool.b', canonicalB, 'Tool B', 'xb')
  // Alias retargets to Tool A; Bot Y (w1) acquires Tool A via aliasPath AND Tool B via bundleId.
  await fetchHandle('w1', aliasPath, 'h-r32-y-a', 'com.tool.a', canonicalA, 'Tool A', 'ya')
  await fetchHandle('w1', 'com.tool.b', 'h-r32-y-b', 'com.tool.b', canonicalB, 'Tool B', 'yb')

  // Revoke aliasPath on Bot Y (w1): w1's handle for A MUST be denied, while w1's handle for B (and m1's handle) MUST stay valid.
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: aliasPath }), true)

  const execYA = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r32-y-a', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r32-uya', token: Symbol('tR32UYA') }
  const gateYA = await gate(execYA, async () => ({ kind: 'allow' }))
  assert.equal(gateYA.kind, 'deny')
  assert.match(gateYA.reason, /revoked/i)

  const execYB = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-r32-y-b', x: 1, y: 1 } }, agent: { id: 'w1' }, callId: 'c-r32-uyb', token: Symbol('tR32UYB') }
  assert.equal((await gate(execYB, async () => ({ kind: 'allow' }))).kind, 'allow')
  let ranYB = 0
  const resYB = await track(execYB, async () => { ranYB += 1; return { isError: false, value: { ok: true } } })
  assert.equal(resYB.isError, false)
  assert.equal(ranYB, 1)
})
