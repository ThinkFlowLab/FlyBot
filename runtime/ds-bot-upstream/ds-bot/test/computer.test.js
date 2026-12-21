import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { classify, levelAllows, isComputerTool } from '../src/host/computer/catalog.js'
import { createLeases } from '../src/host/computer/leases.js'
import { COMPUTER_SESSION_RESTARTED_INFO, COMPUTER_USER_DENIED_INFO, isProtectedApp } from '../src/host/computer/index.js'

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

function setup({ team = TEAM, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-computer-'))
  if (team !== undefined) {
    const { writeFileSync } = process.getBuiltinModule('node:fs')
    writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  }
  const ctx = withInjectMock(fakeContext({ services }))
  const rt = createRuntime(ctx, { home })
  return { ctx, home, rt }
}

// Computer-use-only cordis `inject` stand-in. Kept local on purpose: the shared
// fake context has no `inject`, so modules that branch on it (secrets, schedules)
// keep their own fixtures unchanged. Injected children activate while every
// required service is present and available; losing one runs the disposer.
// mockAvailability models an availability predicate returning false while the
// value stays published — how DSH 0.3.0+ gates `cuaEnabled` behind its switch.
// Tests mutate plain service bags nothing can observe, so mockInjectSync is the
// counterpart of cordis' reflect.notify.
function withInjectMock(ctx) {
  const fibers = []
  const availability = new Map()
  const evaluate = (fiber) => {
    // Resolve through ctx.get at evaluation time: tests replace ctx.get with a
    // getter over their own mutable service bag.
    const available = fiber.deps.every(name => ctx.get(name) !== undefined && availability.get(name) !== false)
    if (available && !fiber.active) {
      fiber.active = true
      // Like a cordis child context, the callback's ctx carries every injected
      // service as a property.
      const sub = Object.create(ctx)
      for (const name of fiber.deps) Object.defineProperty(sub, name, { value: ctx.get(name), configurable: true })
      const result = fiber.callback(sub)
      fiber.dispose = typeof result === 'function' ? result : undefined
    } else if (!available && fiber.active) {
      fiber.active = false
      const dispose = fiber.dispose
      fiber.dispose = undefined
      try { dispose?.() } catch {}
    }
  }
  ctx.inject = (deps, callback) => {
    const fiber = { deps: Array.isArray(deps) ? deps : Object.keys(deps ?? {}), callback, active: false, dispose: undefined }
    fibers.push(fiber)
    evaluate(fiber)
    return { state: fiber.active ? 2 : 0 }
  }
  ctx.mockInjectSync = () => { for (const fiber of fibers) evaluate(fiber) }
  ctx.mockAvailability = (name, value) => {
    if (value === undefined) availability.delete(name)
    else availability.set(name, value)
  }
  return ctx
}

const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.getOwnPropertyNames(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

test('the catalog classifies every provider call into observe, background, foreground', () => {
  // cua observe
  for (const method of ['getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'listActions', 'screenshot', 'permissionStatus', 'applicationIcons']) {
    assert.deepEqual(classify('cua', { method }), { provider: 'cua', kind: 'observe', method })
  }
  // cua foreground: activate, hover, mouseMove with useSystemPointer, and the permission UI
  for (const method of ['activate', 'hover', 'requestPermission', 'openPermissionSettings']) {
    assert.equal(classify('cua', { method }).kind, 'foreground')
  }
  assert.equal(classify('cua', { method: 'mouseMove', params: { useSystemPointer: true } }).kind, 'foreground')
  // cua background input (including AX-only mouseMove)
  for (const method of ['click', 'scroll', 'drag', 'setValue', 'selectText', 'invoke', 'performAction', 'performSecondaryAction', 'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'show', 'launchApp', 'mouseMove']) {
    assert.equal(classify('cua', { method }).kind, 'background')
  }
  assert.equal(classify('cua', { method: 'mouseMove', params: { useSystemPointer: false } }).kind, 'background')
  // unknown methods fail closed to foreground
  assert.equal(classify('cua', { method: 'reboot' }).kind, 'foreground')
  assert.equal(classify('cua', {}).kind, 'foreground')
  // cua-driver read-only names
  for (const name of ['list_apps', 'list_windows', 'get_window_state', 'get_accessibility_tree', 'verify_state', 'parse_visual_regions', 'get_desktop_state', 'get_screen_size', 'get_cursor_position', 'zoom', 'debug_window_info', 'get_browser_state', 'get_session', 'list_sessions', 'get_session_state', 'get_agent_cursor_state', 'get_recording_state', 'get_config', 'check_permissions', 'health_report']) {
    assert.equal(classify(`cua_driver_native__${name}`, {}).kind, 'observe', name)
  }
  // driver foreground: window raising and cursor-moving names, and an explicit ask
  for (const name of ['bring_to_front', 'move_cursor', 'escalate_session', 'set_agent_cursor_enabled']) {
    assert.equal(classify(`cua_driver_native__${name}`, {}).kind, 'foreground', name)
  }
  for (const name of ['click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey', 'set_value', 'scroll', 'launch_app', 'kill_app', 'invoke_menu', 'browser_click', 'browser_type']) {
    assert.equal(classify(`cua_driver_native__${name}`, {}).kind, 'background', name)
  }
  assert.equal(classify('cua_driver_native__click', { foreground: true }).kind, 'foreground')
  assert.equal(classify('cua_driver_native__mystery', {}).kind, 'foreground')
  // not a computer tool
  assert.equal(classify('message_bot', {}), undefined)
  assert.equal(isComputerTool('cua'), true)
  assert.equal(isComputerTool('cua_driver_native__click'), true)
  assert.equal(isComputerTool('schedule_list'), false)
})

test('levels admit their kinds and nothing above', () => {
  assert.equal(levelAllows('off', 'observe'), false)
  assert.equal(levelAllows('view', 'observe'), true)
  assert.equal(levelAllows('view', 'background'), false)
  assert.equal(levelAllows('background', 'background'), true)
  assert.equal(levelAllows('background', 'foreground'), false)
  assert.equal(levelAllows('foreground', 'foreground'), true)
  assert.equal(levelAllows('full', 'observe'), true)
  assert.equal(levelAllows('full', 'background'), true)
  assert.equal(levelAllows('full', 'foreground'), true)
})

test('leases: one Bot per app, release on turn end, idle and release', async () => {
  const leases = createLeases({ idleMs: 50 })
  assert.equal(leases.takeApp('notes', 'w1', 'w1'), undefined)
  const held = leases.takeApp('notes', 'm1', 'm1')
  assert.equal(held.botId, 'w1')
  // same Bot refreshes its lease
  assert.equal(leases.takeApp('notes', 'w1', 'w1'), undefined)
  // turn end releases
  leases.endSession('w1')
  assert.equal(leases.takeApp('notes', 'm1', 'm1'), undefined)
  // foreground is one Bot at a time
  assert.equal(leases.takeForeground('m1', 'm1'), undefined)
  assert.equal(leases.takeForeground('w1', 'w1').botId, 'm1')
  // release all of a Bot's leases on stop
  leases.releaseBot('m1')
  assert.equal(leases.takeApp('notes', 'w1', 'w1'), undefined)
  assert.equal(leases.takeForeground('w1', 'w1'), undefined)
  // idle release
  assert.equal(leases.takeApp('mail', 'w1', 'w1'), undefined)
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(leases.takeApp('mail', 'm1', 'm1'), undefined)
  leases.dispose()
})

test('protected apps match by id, name and executable', () => {
  for (const app of [
    { id: 'io.github.fei2411.dsbot' },
    { id: 'com.deepseek.harness.computer-use.dev' },
    { id: 'com.apple.systempreferences' },
    { id: 'com.apple.keychainaccess' },
    { name: 'DS Bot' },
    { name: 'DSH Computer Use' },
    { name: 'DSH Computer Use Dev' },
    { name: 'DeepSeek Harness' },
    { name: 'Keychain Access' },
    { name: 'Credential Manager' },
    { path: '/Applications/DSH Computer Use.app/Contents/MacOS/dsh-cua-native' },
    { path: 'C:\\Windows\\ImmersiveControlPanel\\SystemSettings.exe' },
  ]) assert.equal(isProtectedApp(app), true, JSON.stringify(app))
  assert.equal(isProtectedApp({ name: 'Notes' }), false)
  assert.equal(isProtectedApp({ id: 'com.apple.Notes' }), false)
  assert.equal(isProtectedApp({ name: 'Mail', path: '/Applications/Mail.app' }), false)
})

test('the guard refuses in order: switch, Bot, level, control, protected, consent, lease, user idle', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  // state with the switch off
  await rt.load()
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  const call = (sessionId, name, args = {}) => gate({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow)
  // off: refused before anything else
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  // turn it on through the endpoint like the switch does
  await rt.computerEndpoint('set-enabled', { enabled: true })
  // view level: reads pass, input does not
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(await call('w1', 'cua', { method: 'getState', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  // background: clicks pass, foreground does not
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  assert.equal(await call('w1', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'activate', params: {} })).kind, 'deny')
  // foreground level allows it
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  assert.equal(await call('w1', 'cua', { method: 'activate', params: {} }), 'allowed')
  // a protected app is refused even at getApp
  const denied = await call('w1', 'cua', { method: 'getApp', params: { selector: 'DSH Computer Use' } })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /protected/)
  // another Bot holds the app lease: the refusal names it
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'background' })
  const [track] = ctx.listeners.get('tools/execute').filter(fn => fn.name === 'computerTrack')
  // w1 holds an Always grant for Notes, so its calls on the handle are allowed.
  const w1 = rt.botOf('w1')
  w1.computer = { ...w1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'get-1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  assert.equal(await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } }), 'allowed')
  // m1 sees the same app through its own getApp; its call is refused and names w1.
  const m1 = rt.botOf('m1')
  m1.computer = { ...m1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'm1' }, callId: 'get-2' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  const blocked = await call('m1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(blocked.kind, 'deny')
  assert.match(blocked.reason, /Writer is using Notes/)
  // A call another Bot's lease refuses takes no lease of its own.
  const other = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(other, 'allowed')
})

test('cua-driver consent: first call asks, This time lasts the session, Deny refuses it', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  const call = (sessionId, name, args = {}) => gate({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow)
  // unknown pid: refused until the Bot lists windows
  const unknown = await call('w1', 'cua_driver_native__click', { pid: 42 })
  assert.equal(unknown.kind, 'deny')
  assert.match(unknown.reason, /list/i)
  // record the pid through a list result
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-1' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/Applications/Notes.app' }] }))
  // the first input call opens an ask; answering resolves it
  const pending = call('w1', 'cua_driver_native__click', { pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  const asks = rt.computerLive().asks
  assert.equal(Object.keys(asks).length, 1)
  const ask = Object.values(asks)[0]
  const id = ask.id // the card answers with the id inside the payload, not the map key
  assert.equal(typeof id, 'string')
  assert.equal(ask.appName, 'Notes')
  assert.equal(await rt.computerEndpoint('app-answer', { id, answer: 'once' }), true)
  assert.equal(await pending, 'allowed')
  // same session asks no more for the allowed app; another app asks again
  assert.equal(await call('w1', 'cua_driver_native__click', { pid: 42 }), 'allowed')
  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-2' }, async () => ({ windows: [{ pid: 43, name: 'Mail' }] }))
  const denied = call('w1', 'cua_driver_native__type_text', { pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  const ask2 = Object.entries(rt.computerLive().asks)[0]
  assert.notEqual(ask2, undefined)
  await rt.computerEndpoint('app-answer', { id: ask2[0], answer: 'deny' })
  const refusal = await denied
  assert.equal(refusal.kind, 'deny')
  // The user decided this refusal: the structured info marks it for the runaway
  // guard, which excludes it from the consecutive-error streak (#3003).
  assert.deepEqual(refusal.info, COMPUTER_USER_DENIED_INFO)
  // A policy refusal the user never decided carries no such info: it still counts
  // as a failure toward the loop pause.
  const levelDenied = await call('w1', 'cua', { method: 'activate', params: {} })
  assert.equal(levelDenied.kind, 'deny')
  assert.equal(levelDenied.info, undefined)
  // The cached deny needs no card the second time, and still carries the info.
  const cached = await call('w1', 'cua_driver_native__type_text', { pid: 43 })
  assert.equal(cached.kind, 'deny')
  assert.deepEqual(cached.info, COMPUTER_USER_DENIED_INFO)
})

test('#3003: a getApp consent refusal returns an error envelope marked CUA_USER_DENIED', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  // The provider itself allows the launch, so consentAfterGetApp asks on the card;
  // the user's Deny becomes a marked error envelope instead of the handle payload.
  const pending = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'get-denied' },
    async () => ({ isError: false, value: { appHandle: 'h-denied', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.notEqual(ask, undefined)
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
  const envelope = await pending
  assert.equal(envelope.isError, true)
  assert.match(envelope.error.message, /did not allow/)
  assert.deepEqual(envelope.error.info, COMPUTER_USER_DENIED_INFO)
  assert.match(envelope.content[0].text, /^Error: The user did not allow/)
})

test('macOS consent answerer: grants allow, the card answers, Always records only stable identities, DSH Always is never returned', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const answerer = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const ask = (sessionId, subject = { name: 'Notes' }) => answerer({
    agent: { id: sessionId },
    questions: [{ id: 'cua-app-access', intent: { subject: typeof subject === 'string' ? { name: subject } : subject }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  // non-Bot sessions pass through
  assert.equal(await ask('plain'), 'next')
  // a protected name denies without a card
  assert.deepEqual(await ask('w1', 'Keychain Access'), { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  // the card answers This time
  const pending = ask('w1')
  await new Promise(resolve => setImmediate(resolve))
  const shown = Object.values(rt.computerLive().asks)[0]
  const id = shown.id
  assert.equal(typeof id, 'string')
  assert.equal(shown.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.deepEqual(await pending, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  // Display name alone never persists a grant on Always
  const pendingNameOnly = ask('w1', 'Notes')
  await new Promise(resolve => setImmediate(resolve))
  const [idNameOnly] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: idNameOnly, answer: 'always' })
  assert.deepEqual(await pendingNameOnly, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.equal(rt.botOf('w1').computer?.apps, undefined)
  // Always with a stable platform id records the grant and still answers session-allow
  const mail = { name: 'Mail', id: 'com.apple.Mail' }
  const pending2 = ask('w1', mail)
  await new Promise(resolve => setImmediate(resolve))
  const [id2] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: id2, answer: 'always' })
  const answer2 = await pending2
  assert.equal(answer2.answers[0].selected[0], 'Allow for this session')
  assert.notEqual(answer2.answers[0].selected[0], 'Always allow')
  // a later ask for the same stable identity is auto-allowed by the grant
  assert.deepEqual(await ask('w1', mail), { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.equal(rt.botOf('w1').computer.apps['com.apple.Mail']?.name, 'Mail')
  assert.equal(rt.botOf('w1').computer.apps['com.apple.Mail']?.id, 'com.apple.Mail')
  // 0.2.2-rc.2 mouse-control consent follows the Bot's foreground level without hanging on DSH's card
  const askMouse = sessionId => answerer({
    agent: { id: sessionId },
    questions: [{ id: 'cua-mouse-control', intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  assert.equal(await askMouse('plain'), 'next')
  assert.deepEqual(await askMouse('w1'), { answers: [{ id: 'cua-mouse-control', selected: ['Deny'] }] })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  assert.deepEqual(await askMouse('w1'), { answers: [{ id: 'cua-mouse-control', selected: ['Allow for this session'] }] })
})

test('legacy macOS getApp accepts task approval and records grants under the returned app identity (#2308)', async (t) => {
  for (const scenario of ['once', 'always', 'always without a bundle ID']) {
    await t.test(scenario, { timeout: 3000 }, async (t) => {
      const choice = scenario === 'once' ? 'once' : 'always'
      const services = { loader: { import: async name => ({ name }) } }
      const { ctx, home, rt } = setup({ services })
      withProvider(ctx, services)
      t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
      await rt.load()
      await rt.computerEndpoint('set-enabled', { enabled: true })
      await rt.computerEndpoint('provider-retry', {})
      const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
      const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
      const agent = { id: 'w1' }
      rt.selfOf = id => (id === 'w1-fresh' ? 'w1' : id)
      rt.isBotSession = id => id === 'w1' || id === 'w1-fresh'
      const bundleId = scenario === 'always without a bundle ID' ? undefined : 'com.apple.Notes'
      const appPath = '/System/Applications/Notes.app/Contents/MacOS/Notes'
      const selected = { isError: false, value: { appHandle: 'notes-handle', pid: 42, name: 'Notes', bundleId } }
      const providerAllowed = new Set()
      const getApp = (callId, { agent: caller = agent, path = appPath, result = selected, launch } = {}) => track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: caller, callId }, async () => {
        if (!providerAllowed.has(caller)) {
          const answer = await consent({ agent: caller, questions: [{
            id: 'cua-app-access',
            question: 'Allow Computer Use to launch if needed, read, capture, and control Notes?',
            detail: `Application: ${path}\nTask access applies to the selected application instance, including its launch if needed. macOS permissions and approval of sensitive actions remain separate. Saved access can be revoked by removing its allowedApps entry from this provider configuration. Task access ends with the task.`,
            options: [{ label: 'Allow for this task' }, { label: 'Deny' }],
          }] }, async () => assert.fail('DS Bot did not handle the provider approval'))
          if (answer.answers[0]?.selected[0] === 'Allow for this task') providerAllowed.add(caller)
        }
        if (!providerAllowed.has(caller)) return { isError: true, error: { code: 'APP_ACCESS_DENIED' } }
        launch?.()
        return result
      })
      const pending = getApp('get-notes')
      await new Promise(resolve => setImmediate(resolve))
      const ask = Object.values(rt.computerLive().asks)[0]
      await rt.computerEndpoint('app-answer', { id: ask.id, answer: choice })
      const outcome = await pending
      const apps = rt.computerView().bots.w1.apps
      assert.deepEqual(Object.keys(apps), scenario === 'always' ? [bundleId] : [])
      if (scenario === 'always without a bundle ID') {
        assert.deepEqual(outcome.value, selected.value)
        assert.equal(outcome.isError, false)
        assert.equal(outcome.content?.length, 2)
        assert.equal(outcome.content[0].text, JSON.stringify(selected.value))
        assert.match(outcome.content?.at(-1)?.text ?? '', /not saved.*no bundle ID.*this conversation only/i)
      } else assert.deepEqual(outcome, selected)
      assert.equal(ask.appName, 'Notes')
      if (scenario === 'always') {
        assert.equal(apps[bundleId].id, bundleId)
        assert.equal(apps[bundleId].name, 'Notes')
        assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w1.computer.apps, apps)
      }
      assert.deepEqual(await getApp('get-notes-again'), selected)
      assert.deepEqual(rt.computerLive().asks, {})
      const fresh = { id: 'w1-fresh' }
      if (scenario === 'always') providerAllowed.add(fresh)
      const later = getApp('get-notes-fresh', { agent: fresh })
      await new Promise(resolve => setImmediate(resolve))
      const asks = Object.values(rt.computerLive().asks)
      if (scenario === 'always') {
        assert.equal(asks.length, 0, 'a verified bundle ID from an already authorized provider should reuse the grant')
        assert.deepEqual(await later, selected)
        assert.equal(apps[bundleId].path, appPath)
        const other = getApp('same-name-different-path', { agent: { ...fresh }, path: '/Applications/Notes.app/Contents/MacOS/Notes' })
        await new Promise(resolve => setImmediate(resolve))
        const otherAsks = Object.values(rt.computerLive().asks)
        assert.equal(otherAsks.length, 1)
        await rt.computerEndpoint('app-answer', { id: otherAsks[0].id, answer: 'deny' })
        assert.equal((await other).error.code, 'APP_ACCESS_DENIED')
        let launched = false
        const changed = getApp('same-path-different-bundle', {
          agent: { ...fresh },
          result: { ...selected, value: { ...selected.value, bundleId: 'example.Notes' } },
          launch: () => { launched = true },
        })
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(launched, false, 'a matching path must not approve the launch of an unverified app')
        const replacementAsks = Object.values(rt.computerLive().asks)
        assert.equal(replacementAsks.length, 1)
        await rt.computerEndpoint('app-answer', { id: replacementAsks[0].id, answer: 'deny' })
        assert.equal((await changed).error.code, 'APP_ACCESS_DENIED')
        assert.equal(launched, false)
        assert.deepEqual(Object.keys(rt.computerView().bots.w1.apps), [bundleId])
      } else {
        assert.equal(asks.length, 1)
        await rt.computerEndpoint('app-answer', { id: asks[0].id, answer: 'deny' })
        assert.equal((await later).error.code, 'APP_ACCESS_DENIED')
      }
    })
  }
})

// A fake Cordis plugin mount + the registry the provider registers on.
// The provider mount is the one carrying a config object — on every platform and
// DSH generation the self-mount passes one (`{ agentPreset: false, … }` or `{}`),
// while the registry mount never does; filtering on the experimental package
// name would silently misclassify the 0.3.x native packages. Fibers carry a
// FiberState-shaped `state` (2 = ACTIVE): dispose() moves them to 4 (DISPOSED)
// and releases the seat exactly when that fiber registered it, mirroring the
// real registry's reserved-until-closed semantics. With `collisionAware` the
// registry behaves like the real one — a second registration while a seat is
// held is rejected, the fiber fails (3), and the seat is left untouched — which
// lets tests model a seat claimed inside the fiber's await window through the
// `onProviderMount` hook.
// `disposeGate`, when given, is awaited inside a provider fiber's dispose() before
// it is DISPOSED and its seat released — a cordis unload still closing its resources.
function withProvider(ctx, services, { providerName, collisionAware = false, onProviderMount, disposeGate } = {}) {
  const fibers = []
  let seatOwner
  ctx.plugin = (module, config) => {
    const entry = { module, config }
    fibers.push(entry)
    const isProvider = config !== undefined
    const fiber = {
      state: 2,
      await: async () => {},
      dispose: async () => {
        if (isProvider) await disposeGate?.()
        fiber.state = 4
        if (seatOwner === fiber) {
          seatOwner = undefined
          services.computerUse.providerName = undefined
        }
        const index = fibers.indexOf(entry); if (index >= 0) fibers.splice(index, 1)
      },
    }
    entry.fiber = fiber
    if (isProvider) {
      services.computerUse ??= { providerName: undefined }
      onProviderMount?.()
      if (services.computerUse.providerName !== undefined && collisionAware) {
        fiber.state = 3 // FiberState.FAILED: the registry rejected the second registration.
      } else {
        seatOwner = fiber
        services.computerUse.providerName = providerName ?? 'fake-provider'
      }
    } else services.computerUse ??= { providerName: undefined }
    return fiber
  }
  return fibers
}

// #4150: the DSH 0.3.0+ platform composition. `cua-runtime` keeps its child rows in
// the loader entry's static config even while the built-in switch is off (the rows
// just never mount then), so DS Bot must read composition ownership from them
// instead of racing a duplicate provider mount. Entries carry the loader's real
// lifecycle fields: `_initTask` truthy means the row's import or startup is still
// in flight (the composition is NOT settled), and fibers may carry `inertia`
// while they load or unload. `providerRow: false` models the real shape of a
// switch left off: the group strips the provider row, so no provider entry
// exists at all. `settled: true` models a finished startup; otherwise the
// provider row keeps an import task open, like a boot still in progress.
function compositionEntries({ fiberState, platform = process.platform, providerRow = true, settled = false } = {}) {
  const native = { darwin: '@deepseek-ai/dsh-cua-macos', win32: '@deepseek-ai/dsh-cua-windows' }[platform] ?? '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'
  const providerEntry = providerRow === false ? undefined : {
    options: { id: 'cua-native', name: native },
    fiber: fiberState === undefined ? undefined : { state: fiberState },
    ...(settled ? {} : { _initTask: Promise.resolve().catch(() => {}) }),
  }
  return [
    { options: { id: 'ui-cua', name: '@deepseek-ai/dsh-cua' } },
    {
      options: {
        id: 'cua-runtime',
        name: '@deepseek-ai/dsh-cua/runtime-group',
        group: true,
        config: [
          { id: 'cua-provider-registry', name: '@deepseek-ai/dsh-computer-use' },
          { id: 'cua-native', name: native },
        ],
      },
      fiber: { state: 2 },
    },
    ...(providerEntry ? [providerEntry] : []),
  ]
}

function withCompositionLoader(services, entries) {
  const inner = services.loader?.import ?? (async name => ({ name }))
  services.loader = {
    import: inner,
    entries: function* () { yield* entries },
  }
}

test('the provider mounts when the switch comes on and reports its status', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {}
  ctx.get = name => services[name]
  services.loader = { import: async name => ({ name }) }
  services.agents = { list: () => [] }
  const fibers = withProvider(ctx, services)
  await rt.load()
  assert.deepEqual(rt.computerStatus().state, 'off')
  await rt.computerEndpoint('set-enabled', { enabled: true })
  // provider-retry joins the mount that set-enabled started
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'fake-provider' })
  // registry + provider fibers mounted, provider with the platform config
  assert.equal(fibers.length, 2)
  assert.deepEqual(fibers[1].config, process.platform === 'darwin' ? { agentPreset: false } : {})
  // switching off disposes the provider
  await rt.computerEndpoint('set-enabled', { enabled: false })
  assert.deepEqual(rt.computerStatus(), { state: 'off' })
  assert.equal(fibers.length, 0)
})

test('provider status: occupied, missing, unsupported, error and retry', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {}
  ctx.get = name => services[name]
  services.loader = { import: async name => { if (name.includes('missing')) throw new Error('Cannot find package') ; return { name } } }
  services.agents = { list: () => [] }
  withProvider(ctx, services)
  // occupied: another provider is already registered
  services.computerUse = { providerName: 'other-provider' }
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'occupied', name: 'other-provider' })
  services.computerUse.providerName = undefined
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  // missing: the package cannot be imported; the fake registry keeps its name field
  services.computerUse.providerName = undefined
  services.loader = { import: async () => { throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }) } }
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'missing')
  // the status says what to install, at the running DSH's version (#1050)
  const { install } = rt.computerStatus()
  assert.equal(install.packages.length, 1)
  assert.match(install.packages[0], /^@deepseek-ai\/dsh-experimental-[\w-]+@\d/)
  assert.equal(install.command, `pnpm add ${install.packages[0]}`)
  // without the registry both packages are missing, and the profile folder is named
  services.profileContext = { dir: '/profiles/desktop' }
  services.computerUse = undefined
  await rt.computerEndpoint('provider-retry', {})
  const both = rt.computerStatus().install
  assert.match(both.packages[0], /^@deepseek-ai\/dsh-computer-use@/)
  assert.equal(both.packages.length, 2)
  assert.equal(both.command, `pnpm --dir "/profiles/desktop" add ${both.packages.join(' ')}`)
  services.computerUse = { providerName: undefined }
  // error: any other import failure
  services.loader = { import: async () => { throw new Error('boom') } }
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'error')
})

test('masking: non-Bot agents and off Bots lose the tools and the sections', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const denied = []
  const scoped = []
  const makeAgent = id => ({
    id, session: { id },
    ctx: {
      tools: { register: tool => { ctx.registeredTools.set(tool.name, tool); return () => { ctx.registeredTools.delete(tool.name) } }, restrict: filter => { denied.push([id, filter.deny]); return () => {} } },
      on: (event, listener) => { scoped.push({ id, event, listener }); return () => {} },
      effect: () => {},
    },
  })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const w1 = makeAgent('w1')
  const plain = makeAgent('plain')
  ctx.tools.schemas = () => [{ name: 'cua' }, { name: 'bash' }]
  services.agents = { list: () => [w1, plain] }
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  // both masked: w1 is off, plain is not a Bot
  assert.deepEqual(denied.map(([id, deny]) => [id, deny]).sort(([a], [b]) => a.localeCompare(b)), [['plain', ['cua']], ['w1', ['cua']]])
  // w1 at view loses its mask but keeps the handoff tool off until background
  const registeredBefore = ctx.registeredTools.size
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal(ctx.registeredTools.has('computer_handoff'), true)
  assert.ok(ctx.registeredTools.size > registeredBefore)
})

const gateOf = ctx => {
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  return (sessionId, name, args = {}) => gate({ name, arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, async () => 'allowed')
}
const maskingAgent = (ctx, id, denied) => ({
  id, session: { id },
  ctx: {
    tools: { register: tool => { ctx.registeredTools.set(tool.name, tool); return () => {} }, restrict: filter => { denied.push([id, filter.deny]); return () => {} } },
    on: () => () => {},
    effect: () => {},
  },
})

test('tools/change bursts refresh masking once without scheduling another refresh for their own restrictions', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const masked = new Map()
  const agents = ['m1', 'w1'].map(id => {
    const agent = maskingAgent(ctx, id, [])
    agent.ctx.tools.restrict = ({ deny: [name] }) => {
      const names = masked.get(id) ?? new Set()
      masked.set(id, names)
      names.add(name)
      ctx.emit('tools/change')
      return () => {
        names.delete(name)
        ctx.emit('tools/change')
      }
    }
    return agent
  })
  let listed = 0
  ctx.get = name => name === 'agents' ? { list: () => { listed++; return agents } } : undefined
  let schemas = 0
  let tools = [{ name: 'cua' }]
  ctx.tools.schemas = () => { schemas++; return tools }

  for (let i = 0; i < 20; i++) ctx.emit('tools/change')
  t.mock.timers.tick(49)
  assert.equal(listed, 0)
  tools = [...tools, { name: 'cua_driver_native__click' }]
  ctx.emit('tools/change')
  t.mock.timers.tick(1)
  assert.equal(listed, 1)
  assert.equal(schemas, agents.length)
  assert.deepEqual([...masked], agents.map(({ id }) => [id, new Set(tools.map(({ name }) => name))]))
  t.mock.timers.tick(50)
  assert.equal(listed, 1)

  ctx.emit('agent/disposed', { agent: agents[0] })
  assert.equal(masked.get('m1').size, 0)
  t.mock.timers.tick(50)
  assert.equal(listed, 1)

  tools.push({ name: 'cua_driver_native__list_windows' })
  ctx.emit('tools/change')
  assert.equal(masked.get('w1').has('cua_driver_native__list_windows'), false)
  ctx.emit('agent/status', { agent: agents[1], status: 'running' })
  assert.equal(masked.get('w1').has('cua_driver_native__list_windows'), true)
  tools.push({ name: 'cua_driver_native__list_apps' })
  ctx.emit('tools/change')
  assert.equal(masked.get('w1').has('cua_driver_native__list_apps'), true)
  assert.equal(listed, 1)
  await ctx.dispose()
  const listedAtDispose = listed
  t.mock.timers.tick(50)
  assert.equal(listed, listedAtDispose)
})

test('a plain Session keeps DSH\'s own computer use while the DS Bot switch is off (#1101)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const denied = []
  const services = { agents: { list: () => [] } }
  ctx.get = name => services[name]
  await rt.load()
  ctx.tools.schemas = () => [{ name: 'cua' }, { name: 'bash' }]
  const call = gateOf(ctx)
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'click', params: {} })).kind, 'deny')
  services.agents = { list: () => [maskingAgent(ctx, 'w1', denied), maskingAgent(ctx, 'plain', denied)] }
  rt.refreshComputer()
  assert.deepEqual(denied, [['w1', ['cua']]])
})

test('with an unknown third-party provider in place Bots are refused and a plain Session is not', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, computerUse: { providerName: 'other-provider' } }
  ctx.get = name => services[name]
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'occupied')
  const call = gateOf(ctx)
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.equal((await call('w1', 'cua', { method: 'getState', params: {} })).kind, 'deny')
})

test('with DSH\'s own dsh-cua provider in place DS Bot adopts it for Bots while leaving plain Sessions untouched (#3890)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  let importCalls = 0
  const services = {
    loader: { import: async name => { importCalls += 1; return { name } } },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
  }
  ctx.get = name => services[name]
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  assert.equal(importCalls, 0, 'adopting DSH dsh-cua must not mount a second provider')
  const call = gateOf(ctx)
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.equal(await call('w1', 'cua', { method: 'getCapabilities', params: {} }), 'allowed')
  // Bot governance still applies: background Bot cannot run foreground or useSystemInput.
  assert.equal((await call('w1', 'cua', { method: 'activate', params: {} })).kind, 'deny')
  assert.equal((await call('w1', 'cua', { method: 'click', params: { useSystemInput: true } })).kind, 'deny')
  // Turning DS Bot's global switch off denies Bots without disposing DSH's own provider.
  await rt.computerEndpoint('set-enabled', { enabled: false })
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  assert.equal((await call('w1', 'cua', { method: 'getCapabilities', params: {} })).kind, 'deny')
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
})

test('#4150: a composition with native rows never gets a duplicate provider, even when the seat is still unclaimed', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  let importCalls = 0
  const services = {
    loader: { import: async name => { importCalls += 1; return { name } } },
    agents: { list: () => [] },
    // The registry row is mounted but the async native preparation has not claimed
    // the seat yet — the exact startup window in which the duplicate mount raced.
    computerUse: { providerName: undefined },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  withCompositionLoader(services, compositionEntries())
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  // No self-mount, no import of a competing copy: the status is loading, not ready.
  const status = rt.computerStatus()
  assert.equal(status.state, 'loading', `expected loading, got ${JSON.stringify(status)}`)
  assert.equal(importCalls, 0, 'composition ownership must skip every provider import')
  assert.equal(services.computerUse.providerName, undefined)
  // The built-in claims the seat mid-boot and registers its tools: adoption converges.
  services.computerUse.providerName = 'dsh-cua'
  ctx.emit('tools/change')
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  assert.equal(importCalls, 0)
  const call = gateOf(ctx)
  assert.equal(await call('w1', 'cua', { method: 'getCapabilities', params: {} }), 'allowed')
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  assert.match(ctx.sections.get('computer-use:ds-bot').text({ agent: { id: 'w1' } }), /## Using the computer/)
  // A retry after adoption stays adopted and still mounts nothing.
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  assert.equal(importCalls, 0)
})

test('#4150: an unknown third-party seat stays occupied even inside a native composition', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'other-provider' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  withCompositionLoader(services, compositionEntries())
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'occupied', name: 'other-provider' })
  // tools/change adoption must not soften a foreign seat into the built-in either.
  ctx.emit('tools/change')
  assert.equal(rt.computerStatus().state, 'occupied')
  assert.equal((await gateOf(ctx)('w1', 'cua', { method: 'getState', params: {} })).kind, 'deny')
  assert.equal(await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} }), 'allowed')
})

test('#4150: disposing DS Bot never tears down the adopted built-in provider', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal(fibers.length, 0, 'adoption must not mount any fiber')
  // DS Bot disposal (plugin reload/stop) releases its own cleanup only.
  await ctx.dispose()
  assert.equal(services.computerUse.providerName, 'dsh-cua', 'the built-in seat must survive DS Bot disposal')
})

test('#4150: the seat lifecycle matrix — off switch guidance, late claim convergence, crash degradation, fail-safe retry', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  let importCalls = 0
  const services = {
    loader: { import: async name => { importCalls += 1; return { name } } },
    agents: { list: () => [] },
    computerUse: { providerName: undefined },
    // The built-in computer-use switch is OFF: cuaEnabled is not provided at all.
  }
  ctx.get = name => services[name]
  // The provider fiber starts PENDING: a mutable fiber object is needed for the
  // crash/recovery steps below.
  const entries = compositionEntries({ fiberState: 0 })
  withCompositionLoader(services, entries)
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const offStatus = rt.computerStatus()
  assert.equal(offStatus.state, 'missing')
  assert.match(offStatus.message, /Built-in Computer use is turned off/)
  assert.equal(offStatus.install, undefined, 'composition guidance must not offer duplicate package installs')
  assert.equal(importCalls, 0, 'an off built-in switch must never trigger a self-mount')
  // The user flips the built-in switch on; a retry now reports the provider starting.
  services.cuaEnabled = true
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'loading')
  assert.equal(importCalls, 0)
  // The provider fiber finishes loading (it registered during activation) and
  // the composition's startup tasks drain: the seat claims and convergence
  // completes without any further user action.
  const providerEntry = entries.find(entry => entry?.options?.id === 'cua-native')
  assert.ok(providerEntry?.fiber, 'composition fixture must carry the provider entry')
  providerEntry.fiber.state = 2 // FiberState.ACTIVE
  providerEntry._initTask = undefined
  services.computerUse.providerName = 'dsh-cua'
  ctx.emit('tools/change')
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  // The built-in crashes mid-run: the fiber fails and its seat unregisters with
  // it. The first Bot call reconciles the degradation and is refused honestly,
  // while the status degrades to error.
  services.computerUse.providerName = undefined
  providerEntry.fiber.state = 3 // FiberState.FAILED
  assert.match((await gateOf(ctx)('w1', 'cua', { method: 'click', params: {} })).reason, /no longer running/)
  assert.equal(rt.computerStatus().state, 'error')
  assert.equal(await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  // Fail-safe retry: the crash is permanent (failed fiber), so the status reports
  // the built-in's own state — and crucially never remounts a competing copy.
  await rt.computerEndpoint('provider-retry', {})
  const crashed = rt.computerStatus()
  assert.equal(crashed.state, 'error')
  assert.match(crashed.message, /built-in Computer use provider is not running/)
  assert.equal(importCalls, 0, 'a disappeared built-in must never trigger a self-mount retry')
  // The provider fiber recovers (DSH remounts it) and claims the seat again:
  // the retry adopts it back instead of duplicating. The remount restarts the
  // row's startup work, so the composition is not settled while it loads.
  providerEntry.fiber.state = 1 // FiberState.LOADING
  providerEntry._initTask = Promise.resolve().catch(() => {})
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'loading')
  providerEntry.fiber.state = 2
  providerEntry._initTask = undefined
  services.computerUse.providerName = 'dsh-cua'
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  assert.equal(importCalls, 0)
})

test('#4150: a composition entry tree without native rows keeps the legacy self-mount path', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  // 0.2.x-style composition: a loader with entries, but no cua-runtime provider rows.
  withCompositionLoader(services, [{ options: { id: 'ui-cua', name: '@deepseek-ai/dsh-cua' } }])
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal(fibers.length, 2, 'legacy compositions still self-mount registry + provider')
})

// The shared revocation contract after the R1 hardening: a seat that leaves the
// adopted built-in revokes synchronously inside the tools/change handler — no
// 50 ms debounce, no timer advancement anywhere in these tests — and the gate
// keeps refusing on the live seat even after the first reconciliation consumed
// the shared flag.
async function adoptedReadyBot(ctx, rt) {
  const call = gateOf(ctx)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  // Give w1 an Always grant on Notes and admit one click so it holds the app lease.
  const w1 = rt.botOf('w1')
  w1.computer = { ...w1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const [track] = ctx.listeners.get('tools/execute').filter(fn => fn.name === 'computerTrack')
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'get-seat-1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  assert.equal(await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } }), 'allowed')
  assert.ok(rt.computerLive().leases.length > 0, 'the click must hold a lease before the seat changes hands')
  return call
}

test('#4150 R1: a third party taking the adopted seat revokes synchronously, before any timer', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  const call = await adoptedReadyBot(ctx, rt)
  // The built-in is replaced by a third-party provider; the replacement registers
  // its tools, emitting exactly the tools/change the handler listens to.
  services.computerUse.providerName = 'evil-cua'
  ctx.emit('tools/change')
  // No timer is advanced anywhere: the revocation must already have happened.
  // Leases are asserted BEFORE any status read, because reading the status itself
  // reconciles — only this ordering isolates the synchronous revocation inside
  // the tools/change handler.
  assert.equal(rt.computerLive().leases.length, 0, 'leases are released synchronously with the takeover')
  assert.deepEqual(rt.computerStatus(), { state: 'occupied', name: 'evil-cua' })
  const denied = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /Another Computer Use plugin/)
  // Plain Sessions stay untouched: the foreign provider is theirs to use.
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
})

test('#4150 R1: the gate keeps refusing on the live foreign seat after the first reconciliation', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  const call = await adoptedReadyBot(ctx, rt)
  // The seat changes hands without any tools/change: only the gate sees it.
  services.computerUse.providerName = 'evil-cua'
  const first = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(first.kind, 'deny')
  assert.match(first.reason, /Another Computer Use plugin/)
  assert.equal(rt.computerLive().leases.length, 0, 'the gate reconciliation releases leases too')
  // The first refusal consumed the shared flag; a second call must still fail
  // closed on the live seat rather than fall through to the dead provider.
  const second = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(second.kind, 'deny')
  assert.match(second.reason, /Another Computer Use plugin|no longer running/)
  const third = await call('w1', 'cua', { method: 'getState', params: {} })
  assert.equal(third.kind, 'deny')
})

test('#4150 R1: the built-in leaving its seat revokes synchronously and stays fail-closed', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  const call = await adoptedReadyBot(ctx, rt)
  // The provider dies or is removed: the seat goes empty, no replacement.
  services.computerUse.providerName = undefined
  ctx.emit('tools/change')
  // Leases first, before any reconciling status read — see the takeover test.
  assert.equal(rt.computerLive().leases.length, 0, 'leases are released synchronously with the seat loss')
  assert.equal(rt.computerStatus().state, 'error')
  // Repeated calls keep failing closed even though the shared flag is consumed:
  // the governance era only ends when the seat is dsh-cua again.
  for (let i = 0; i < 3; i += 1) {
    const denied = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
    assert.equal(denied.kind, 'deny', `call ${i + 1} must stay refused`)
  }
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  // A third party taking the empty seat after the degradation stays refused too:
  // the status is error rather than occupied, so only the live-seat check stands
  // between the Bots and a foreign provider.
  services.computerUse.providerName = 'evil-cua'
  const foreign = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(foreign.kind, 'deny')
  const foreignAgain = await call('w1', 'cua', { method: 'getState', params: {} })
  assert.equal(foreignAgain.kind, 'deny')
  services.computerUse.providerName = undefined
  // The built-in returning to its seat re-converges through the same signal.
  services.computerUse.providerName = 'dsh-cua'
  ctx.emit('tools/change')
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  assert.equal(await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } }), 'allowed')
})

test('#4150 R1: malformed loader entries degrade to the legacy path instead of throwing', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  )
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  // Garbage shapes a scan must survive: non-iterables, throwing generators,
  // null entries, entries without options, non-array configs.
  withCompositionLoader(services, [null, undefined, {}, { options: null }, { options: { config: 'not-an-array' } }])
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal(fibers.length, 2, 'malformed entries fall back to the legacy self-mount')
  // A throwing entries() iterator degrades the same way.
  services.computerUse.providerName = undefined
  services.loader.entries = function* () { throw new Error('corrupt loader') }
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
})

// R2: self-mount ownership is bound to the verifiable live fiber plus the live
// seat name — never to the historical mountedByUs boolean.
test('#4150 R2: a third party claiming the seat inside the fiber await window wins, and the duplicate self-mount is dropped', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  // The race: between our mount attempt and its registration completing, a
  // third-party provider claims the seat. The collision-aware registry rejects
  // our fiber's registration, exactly as the real one would.
  const fibers = withProvider(ctx, services, {
    collisionAware: true,
    onProviderMount: () => { services.computerUse.providerName = 'evil-cua' },
  })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  // The post-mount verification must classify the foreign seat — not report
  // ready for a mount whose registration never landed.
  assert.deepEqual(rt.computerStatus(), { state: 'occupied', name: 'evil-cua' })
  const providerEntries = fibers.filter(entry => entry.config !== undefined)
  assert.equal(providerEntries.length, 0, 'the raced-out fiber is disposed for good instead of lingering in the runtime')
  // Its seat was never released because it never held one: the winner keeps it.
  assert.equal(services.computerUse.providerName, 'evil-cua')
  const denied = await gateOf(ctx)('w1', 'cua', { method: 'getState', params: {} })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /Another Computer Use plugin/)
  assert.equal(await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} }), 'allowed')
})

test('#4150 R2: the built-in claiming the seat inside the fiber await window is adopted and the duplicate is dropped', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services, {
    collisionAware: true,
    onProviderMount: () => { services.computerUse.providerName = 'dsh-cua' },
  })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  const providerEntries = fibers.filter(entry => entry.config !== undefined)
  assert.equal(providerEntries.length, 0, 'the raced-out fiber is disposed for good instead of lingering in the runtime')
  // The adoption cleaned up after itself without touching the winner's seat.
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  assert.equal(await gateOf(ctx)('w1', 'cua', { method: 'getCapabilities', params: {} }), 'allowed')
  assert.equal(await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} }), 'allowed')
  // Ownership is exactly one state: the adopted era carries no self-mount facts,
  // so a crash-and-recovery cycle re-converges automatically instead of being
  // blocked by a stale mountedByUs flag.
  services.computerUse.providerName = undefined
  ctx.emit('tools/change')
  assert.equal(rt.computerStatus().state, 'error')
  services.computerUse.providerName = 'dsh-cua'
  ctx.emit('tools/change')
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
})

// R3: cordis can re-activate a fiber that is merely UNLOADING over a dependency
// reload — it is never terminal. Dropping such a fiber must dispose it for good,
// or it comes back orphaned: re-registering a seat nothing owns anymore.
test('#4150 R3: an UNLOADING self-mount fiber is disposed for good, never orphaned back onto the seat', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  const providerEntry = fibers.find(entry => entry.config !== undefined)
  assert.ok(providerEntry?.fiber, 'the mock must expose the provider fiber')
  const seatBeforeDispose = services.computerUse.providerName
  assert.equal(seatBeforeDispose, 'fake-provider')
  // A required service reloads: cordis puts the fiber into UNLOADING and its
  // tool cleanup emits tools/change. The fiber would re-activate once the
  // dependency returns — unless it is disposed while unloading.
  providerEntry.fiber.state = 5 // FiberState.UNLOADING
  services.computerUse.providerName = undefined
  ctx.emit('tools/change')
  assert.equal(rt.computerStatus().state, 'error')
  // Disposal is triggered without re-entering the tools/change listener, so it
  // completes within the turn's microtasks rather than synchronously.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(providerEntry.fiber.state, 4, 'the unloading fiber must be disposed, not orphaned')
  assert.equal(fibers.includes(providerEntry), false, 'the disposed fiber leaves the mock tree')
  // A retry mounts a fresh provider and governs it fully: no zombie fiber, no
  // split ownership.
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal(rt.computerStatus().name, 'fake-provider')
  const remounts = fibers.filter(entry => entry.config !== undefined)
  assert.equal(remounts.length, 1, 'exactly one live provider fiber after the retry')
  // Turning computer use off disposes even a fiber stuck in UNLOADING: the
  // provider must never survive the user switching the feature off.
  remounts[0].fiber.state = 5
  await rt.computerEndpoint('set-enabled', { enabled: false })
  assert.equal(remounts[0].fiber.state, 4, 'switch-off disposal does not skip an unloading fiber')
  assert.equal(services.computerUse.providerName, undefined, 'the seat is released with the switch off')
})

// R3: when a mount attempt fails after the built-in claimed the seat inside the
// await window, the duplicate fiber must be disposed and every self-mount fact
// reset — otherwise ownership sits in both states and crash recovery can never
// re-adopt the built-in automatically.
test('#4150 R3: collision adoption disposes the duplicate fiber and resets every self-mount fact', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services, {
    collisionAware: true,
    onProviderMount: () => { services.computerUse.providerName = 'dsh-cua' },
  })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  // The duplicate fiber is gone for good — never an orphan re-activating later.
  assert.equal(fibers.filter(entry => entry.config !== undefined).length, 0)
  assert.equal(services.computerUse.providerName, 'dsh-cua', "the built-in's seat is untouched")
  // The built-in crashing out of its seat degrades, and its return re-converges
  // without any retry: mountedByUs must not block the adoption path.
  services.computerUse.providerName = undefined
  ctx.emit('tools/change')
  assert.equal(rt.computerStatus().state, 'error')
  assert.equal((await gateOf(ctx)('w1', 'cua', { method: 'getState', params: {} })).kind, 'deny')
  services.computerUse.providerName = 'dsh-cua'
  ctx.emit('tools/change')
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  assert.equal(await gateOf(ctx)('w1', 'cua', { method: 'getCapabilities', params: {} }), 'allowed')
})

// R3: DSH 0.3.0+ always publishes the static value `true` for `cuaEnabled` and
// gates the switch behind an availability predicate reflection cannot see. The
// inject-observed availability must classify the off state as missing — never
// as a provider eternally starting.
test('#4150 R3: a published-but-unavailable cuaEnabled reports the switch off, not eternal loading', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: undefined },
    // The settings plugin is loaded and publishes its static `true` — but the
    // switch is off, so the availability predicate returns false and the
    // injected observer never activates.
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  // The real shape of a switch left off: the group strips the provider row, so
  // no provider entry ever materializes, and startup finished long ago.
  const entries = compositionEntries({ providerRow: false, settled: true })
  withCompositionLoader(services, entries)
  ctx.mockAvailability('cuaEnabled', false)
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const status = rt.computerStatus()
  assert.equal(status.state, 'missing', `a published-but-unavailable switch must read missing, got ${JSON.stringify(status)}`)
  assert.match(status.message, /turned off/)
  assert.equal(services.computerUse.providerName, undefined, 'no self-mount for a composition-owned provider')
  // The user turns the switch on in DSH settings: availability flips, the
  // observer activates, and the status moves on without a manual retry. The
  // group's update materializes the provider row, whose import is in flight.
  ctx.mockAvailability('cuaEnabled', true)
  entries.push({
    options: { id: 'cua-native', name: { darwin: '@deepseek-ai/dsh-cua-macos', win32: '@deepseek-ai/dsh-cua-windows' }[process.platform] ?? '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native' },
    fiber: { state: 1 },
    _initTask: Promise.resolve().catch(() => {}),
  })
  ctx.mockInjectSync()
  assert.equal(rt.computerStatus().state, 'loading', 'a starting provider reads loading once the switch is on')
  // The seat arrives and converges to ready through the same signal as before.
  services.computerUse.providerName = 'dsh-cua'
  ctx.emit('tools/change')
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  // Mid-session the user turns the switch back off: the observer unloads and
  // the seat loss degrades synchronously, then reports the honest switch state.
  services.computerUse.providerName = undefined
  ctx.mockAvailability('cuaEnabled', false)
  ctx.mockInjectSync()
  const offStatus = rt.computerStatus()
  assert.equal(offStatus.state, 'missing', `a mid-session switch-off must read missing, got ${JSON.stringify(offStatus)}`)
  assert.match(offStatus.message, /turned off/)
})

// R3: a built-in provider that never registers — the optional native package
// failed to import, so no fiber ever materializes — must converge to an
// actionable error as startup finishes, without a manual retry.
test('#4150 R3: a settled composition without any provider fiber converges to error, not eternal loading', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: undefined },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  // The provider row exists (the switch is on) but its import is still in
  // flight: the composition is not settled, so the status is honestly loading.
  const entries = compositionEntries({ fiberState: undefined })
  withCompositionLoader(services, entries)
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'loading')
  // The import fails: the row never gains a fiber, and the loader's startup
  // tasks drain. Settling notifies the injected services, so the observer
  // fiber activates and re-evaluates immediately — the actionable error
  // arrives without any retry click.
  const providerEntry = entries.find(entry => entry?.options?.id === 'cua-native')
  assert.ok(providerEntry, 'composition fixture must carry the provider row')
  providerEntry._initTask = undefined
  ctx.mockInjectSync()
  const settled = rt.computerStatus()
  assert.equal(settled.state, 'error', `a settled fiberless provider must read error, got ${JSON.stringify(settled)}`)
  assert.match(settled.message, /not running/)
  // A fiber failing asynchronously AFTER the first availability check — the
  // native preparation rejecting mid-boot — converges the same way without a
  // retry click: the fiber materializes, starts loading, then dies, and the
  // next evaluation reports the error.
  providerEntry.fiber = { state: 1 }
  providerEntry._initTask = Promise.resolve().catch(() => {})
  const retry = await rt.computerEndpoint('provider-retry', {})
  assert.equal(retry.provider.state, 'loading', 'a provider back in flight honestly reports loading')
  providerEntry.fiber.state = 3 // FiberState.FAILED
  providerEntry._initTask = undefined
  ctx.emit('tools/change')
  const crashed = rt.computerStatus()
  assert.equal(crashed.state, 'error', `an asynchronously failed fiber must converge to error, got ${JSON.stringify(crashed)}`)
  assert.match(crashed.message, /not running/)
})

test('#4150 R2: a self-mount losing its seat afterwards fails closed at the gate and revokes synchronously', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal(rt.computerStatus().shared, undefined, 'a self-mount is governed, never shared')
  const call = await adoptedLikeLease(ctx, rt, call0 => call0)
  const providerEntry = fibers.find(entry => entry.config !== undefined)
  assert.ok(providerEntry?.fiber, 'the mock must expose the provider fiber')
  // Case 1: the provider fiber dies and its registration disappears with it.
  providerEntry.fiber.state = 4 // FiberState.DISPOSED
  services.computerUse.providerName = undefined
  ctx.emit('tools/change')
  // Leases first, before any reconciling status read (see the R1 tests).
  assert.equal(rt.computerLive().leases.length, 0, 'leases are released synchronously when the self-mount dies')
  assert.equal(rt.computerStatus().state, 'error')
  for (let i = 0; i < 2; i += 1) {
    const denied = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
    assert.equal(denied.kind, 'deny', `call ${i + 1} after the fiber died must stay refused`)
  }
  // Case 2: a third party takes the empty seat afterwards — the gate must not
  // exempt it just because a mount once happened.
  services.computerUse.providerName = 'evil-cua'
  ctx.emit('tools/change')
  assert.equal(rt.computerLive().leases.length, 0)
  assert.deepEqual(rt.computerStatus(), { state: 'occupied', name: 'evil-cua' })
  const foreign = await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } })
  assert.equal(foreign.kind, 'deny')
  assert.match(foreign.reason, /Another Computer Use plugin|no longer running/)
  const foreignAgain = await call('w1', 'cua', { method: 'getState', params: {} })
  assert.equal(foreignAgain.kind, 'deny')
  assert.equal(await call('plain', 'cua', { method: 'click', params: {} }), 'allowed')
})

// R4: every exit out of a ready seat runs the same revocation. An app-access card
// opened while Bots could use the adopted built-in must go stale with the seat,
// whichever entry first notices the seat is gone.
async function openAppAccessAsk(ctx, rt) {
  const [track] = ctx.listeners.get('tools/execute').filter(fn => fn.name === 'computerTrack')
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-seat-r4' },
    async () => ({ windows: [{ pid: 42, name: 'OtherApp', path: 'C:\\app\\other.exe' }] }))
  const pending = gateOf(ctx)('w1', 'cua_driver_native__click', { pid: 42 })
  let ask
  for (let i = 0; i < 10 && ask === undefined; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
    ask = Object.values(rt.computerLive().asks)[0]
  }
  assert.ok(ask, 'the click must open an app-access card')
  return { pending, ask }
}

async function adoptedComposition(t, { fiberState = 2 } = {}) {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  const entries = compositionEntries({ fiberState, settled: true })
  withCompositionLoader(services, entries)
  ctx.mockInjectSync()
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  return { ctx, rt, services, entries, home }
}

test('#4150 R4: the built-in leaving its seat >50 ms after its tools left revokes on the 3 s poll — an old card cannot grant Full access', async (t) => {
  // Only the poll interval is mocked: it is created when the runtime installs.
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, rt, services, entries } = await adoptedComposition(t)
  const { pending, ask } = await openAppAccessAsk(ctx, rt)
  // The built-in unloads its tools first; the seat is still claimed then, so the
  // tools/change sees nothing to revoke and the 50 ms masking debounce passes.
  ctx.emit('tools/change')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(rt.computerLive().asks[ask.id], 'the seat still reads dsh-cua, the card stays open')
  // Later the seat is released without any event, and only the poll sees it.
  entries.find(entry => entry?.options?.id === 'cua-native').fiber.state = 4
  services.computerUse.providerName = undefined
  t.mock.timers.tick(3_000)
  // No status or view read before the answer: the poll alone must have revoked.
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false)
  assert.notEqual(rt.botOf('w1').computer?.level, 'full', 'a card from the old seat must not raise the Bot to Full access')
  assert.equal((await pending).kind, 'deny')
  assert.deepEqual(rt.computerLive().asks, {})
  assert.equal(rt.computerStatus().state, 'error')
})

test('#4150 R4: the built-in switch turning off revokes at once, even while the closing provider still holds the seat', async (t) => {
  const { ctx, rt, services } = await adoptedComposition(t)
  const { pending, ask } = await openAppAccessAsk(ctx, rt)
  // The injected switch observer unloads; the provider's registration lingers.
  ctx.mockAvailability('cuaEnabled', false)
  ctx.mockInjectSync()
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false)
  assert.notEqual(rt.botOf('w1').computer?.level, 'full')
  assert.equal((await pending).kind, 'deny')
  const status = rt.computerStatus()
  assert.equal(status.state, 'missing')
  // The settings page tells a switch turned off apart from a missing package.
  assert.equal(status.reason, 'builtin-off')
  const denied = await gateOf(ctx)('w1', 'cua', { method: 'getCapabilities', params: {} })
  assert.equal(denied.kind, 'deny', 'the lingering seat of a switched-off built-in must not serve Bots')
  assert.equal(await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} }), 'allowed')
})

test('#4150 R4: DSH adding its cua-runtime rows while an old self-mount disposal closes gets no duplicate mount', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, cuaEnabled: true }
  ctx.get = name => services[name]
  const entries = []
  withCompositionLoader(services, entries)
  let gate
  const fibers = withProvider(ctx, services, { disposeGate: () => gate })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  const old = fibers.find(entry => entry.config !== undefined)
  // The self-mount degrades; its disposal is still closing.
  let release
  gate = new Promise(resolve => { release = resolve })
  old.fiber.state = 5
  services.computerUse.providerName = undefined
  ctx.emit('tools/change')
  assert.equal(rt.computerStatus().state, 'error')
  // A retry imports the provider and then waits for that disposal.
  const retry = rt.computerEndpoint('provider-retry', {})
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  // Meanwhile DSH composes its built-in provider.
  entries.push(...compositionEntries())
  release()
  await retry
  assert.equal(fibers.filter(entry => entry.config !== undefined).length, 0, 'the composition owns the provider: no second mount')
  assert.equal(rt.computerStatus().state, 'loading')
})

test('#4150 R4: a quick off-and-on never adopts our own still-closing self-mount as the built-in', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  let gate
  // A self-mounted 0.3.x native package legitimately registers `dsh-cua` too.
  const fibers = withProvider(ctx, services, { providerName: 'dsh-cua', disposeGate: () => gate })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua' })
  const old = fibers.find(entry => entry.config !== undefined)
  let release
  gate = new Promise(resolve => { release = resolve })
  // Degraded: the fiber is unloading and dropped, its seat registration lingers.
  old.fiber.state = 5
  ctx.emit('tools/change')
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  const off = rt.computerEndpoint('set-enabled', { enabled: false })
  const on = rt.computerEndpoint('set-enabled', { enabled: true })
  // Give both switches time to land (each saves state). Turning off waits for
  // the closing fiber, so the race only settles early without that wait.
  await Promise.race([Promise.all([off, on]), new Promise(resolve => setTimeout(resolve, 500))])
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(rt.computerStatus().shared, true, 'our own closing registration is never the built-in')
  release()
  await off
  await on
  await rt.computerEndpoint('provider-retry', {})
  const status = rt.computerStatus()
  assert.deepEqual(status, { state: 'ready', name: 'dsh-cua' }, `expected a fresh self-mount, got ${JSON.stringify(status)}`)
  assert.equal(old.fiber.state, 4)
  assert.equal(fibers.filter(entry => entry.config !== undefined).length, 1, 'exactly one fresh self-mount')
})

// R5: a provider that leaves or is replaced emits nothing until the 3 s poll (no
// tools/change when it has none left to remove). Every decision that persists a
// permission or admits a Bot call reads the live seat itself, so an old card
// cannot raise a Bot, and no call reaches the provider that took the seat.
const SEAT_LOSSES = [['is replaced by evil-cua', 'evil-cua'], ['leaves', undefined]]
for (const [label, seat] of SEAT_LOSSES) {
  for (const answer of ['full', 'always', 'once']) {
    test(`#4150 R5: an old card answered "${answer}" right after the built-in ${label} — no poll, no tools/change — grants nothing`, async (t) => {
      t.mock.timers.enable({ apis: ['setInterval'] })
      const { ctx, rt, services, home } = await adoptedComposition(t)
      const { pending, ask } = await openAppAccessAsk(ctx, rt)
      services.computerUse.providerName = seat
      assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer }), false)
      const verdict = await pending
      assert.equal(verdict.kind, 'deny', 'the gate must not admit the call to whatever holds the seat now')
      assert.deepEqual(rt.computerLive().asks, {}, 'the lost seat cancels every open card')
      assert.notEqual(rt.botOf('w1').computer?.level, 'full')
      assert.deepEqual(rt.botOf('w1').computer?.apps ?? {}, {})
      const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      assert.notEqual(saved.bots.w1.computer?.level, 'full', 'state.json must not record Full access')
      assert.deepEqual(saved.bots.w1.computer?.apps ?? {}, {}, 'state.json must not record an Always grant')
      // Nothing the gate refused may be forwarded either.
      let forwarded = false
      const [track] = ctx.listeners.get('tools/execute').filter(fn => fn.name === 'computerTrack')
      const result = await track({ name: 'cua_driver_native__click', arguments: { pid: 42 }, agent: { id: 'w1' }, callId: 'c-w1' },
        async () => { forwarded = true; return { isError: false } })
      assert.equal(forwarded, false, 'the call must never reach the provider that took the seat')
      assert.equal(result.isError, true)
    })
  }
}

test('#4150 R5: a seat lost while the Full-access answer is saving cancels the save', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, rt, services, home } = await adoptedComposition(t)
  const { pending, ask } = await openAppAccessAsk(ctx, rt)
  // The seat changes hands inside the save's own async window, after the answer
  // already reconciled a seat that was still valid.
  const save = rt.save
  rt.save = (options, ...rest) => {
    if (typeof options?.stage === 'function') services.computerUse.providerName = 'evil-cua'
    return save(options, ...rest)
  }
  t.after(() => { rt.save = save })
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false)
  rt.save = save
  assert.notEqual(rt.botOf('w1').computer?.level, 'full')
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.notEqual(saved.bots.w1.computer?.level, 'full')
  assert.equal((await pending).kind, 'deny')
  assert.deepEqual(rt.computerLive().asks, {})
})

test('#4150 R5: an approved call is not forwarded once the adopted seat changes hands before execution', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, rt, services } = await adoptedComposition(t)
  await adoptedLikeLease(ctx, rt)
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const [track] = ctx.listeners.get('tools/execute').filter(fn => fn.name === 'computerTrack')
  const exec = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'r5-approved' }
  assert.equal(await gate(exec, async () => 'allowed'), 'allowed')
  services.computerUse.providerName = 'evil-cua'
  let forwarded = false
  const result = await track(exec, async () => { forwarded = true; return { isError: false } })
  assert.equal(forwarded, false)
  assert.equal(result.isError, true)
  assert.match(result.error.message, /Another Computer Use plugin/)
})

test('#4150 R5: a seat that changes hands while the gate waits on the next handler is refused', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, rt, services } = await adoptedComposition(t)
  await adoptedLikeLease(ctx, rt)
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const exec = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'r5-next' }
  const decision = await gate(exec, async () => {
    services.computerUse.providerName = 'evil-cua'
    return 'allowed'
  })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /Another Computer Use plugin/)
})

test('#4150 R5: an old card cannot grant Full access after a self-mount was displaced without an event', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'fake-provider' })
  const { pending, ask } = await openAppAccessAsk(ctx, rt)
  fibers.find(entry => entry.config !== undefined).fiber.state = 3
  services.computerUse.providerName = 'evil-cua'
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false)
  assert.notEqual(rt.botOf('w1').computer?.level, 'full')
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.notEqual(saved.bots.w1.computer?.level, 'full')
  assert.equal((await pending).kind, 'deny')
  assert.deepEqual(rt.computerLive().asks, {})
})

// R5: a `dsh-cua` registration that lingers while the built-in switch is off is
// the provider's own closing unload: no entry may re-adopt it.
async function switchedOffObserver(ctx, services) {
  ctx.get = name => services[name]
  // The observer must have seen the switch on once and then off; an observer
  // that never activated reports nothing.
  ctx.mockInjectSync()
  ctx.mockAvailability('cuaEnabled', false)
  ctx.mockInjectSync()
}

test('#4150 R5: a retry never adopts the lingering seat of a built-in whose switch is off', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, computerUse: { providerName: 'dsh-cua' }, cuaEnabled: true }
  withCompositionLoader(services, compositionEntries({ fiberState: 5, settled: true }))
  withProvider(ctx, services)
  await switchedOffObserver(ctx, services)
  await rt.load()
  // Every status change saves at once: record whether the status ever read ready,
  // through the prompt section, which reads it without reconciling first.
  const section = ctx.sections.get('computer-use:ds-bot')
  let everReady = false
  const save = rt.save
  rt.save = (...args) => {
    if (section.text({ agent: { id: 'w1' } }) !== '') everReady = true
    return save(...args)
  }
  t.after(() => { rt.save = save })
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  rt.save = save
  assert.equal(everReady, false, 'the closing seat must never be adopted, not even briefly')
  assert.equal(section.text({ agent: { id: 'w1' } }), '')
  const status = rt.computerStatus()
  assert.equal(status.state, 'missing')
  assert.equal(status.reason, 'builtin-off')
  assert.equal((await gateOf(ctx)('w1', 'cua', { method: 'getCapabilities', params: {} })).kind, 'deny')
})

for (const [label, options] of [
  ['a rejected registration', { collisionAware: true }],
  ['a thrown collision', { throwOnMount: true }],
]) {
  test(`#4150 R5: ${label} never adopts the lingering seat of a built-in whose switch is off`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { ctx, home, rt } = setup()
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, cuaEnabled: true }
    // A loader without cua-runtime rows: DS Bot self-mounts, and the closing
    // built-in registration reappears inside the mount window.
    withCompositionLoader(services, [])
    withProvider(ctx, services, {
      collisionAware: options.collisionAware === true,
      onProviderMount: () => {
        services.computerUse.providerName = 'dsh-cua'
        if (options.throwOnMount) throw new Error('A provider is already registered: dsh-cua')
      },
    })
    await switchedOffObserver(ctx, services)
    await rt.load()
    await rt.computerEndpoint('set-enabled', { enabled: true })
    await rt.computerEndpoint('provider-retry', {})
    assert.notEqual(rt.computerStatus().shared, true, 'the closing built-in seat must not be adopted')
    assert.equal(rt.computerStatus().reason, 'builtin-off')
    assert.equal((await gateOf(ctx)('w1', 'cua', { method: 'getCapabilities', params: {} })).kind, 'deny')
  })
}

test('#4150 R5: the switch observer activating synchronously at install hits no uninitialized binding', async (t) => {
  const services = {
    loader: { import: async name => ({ name }), entries: function* () {} },
    agents: { list: () => [] },
    cuaEnabled: true,
  }
  let runtime
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-computer-'))
  const { writeFileSync } = process.getBuiltinModule('node:fs')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = withInjectMock(fakeContext({ services }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  assert.doesNotThrow(() => { runtime = createRuntime(ctx, { home }) })
  await runtime.load()
  assert.equal(runtime.computerStatus().state, 'off')
})

// R6: closing the final blind-review boundary findings.
test('#4150 R6 P1-1: a rejected mount after setEnabled(false) neither adopts dsh-cua nor clobbers off status', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  let rejectMount
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services)
  const basePlugin = ctx.plugin
  let disposedUnmounted = false
  ctx.plugin = (module, config) => {
    const fiber = basePlugin(module, config)
    if (config !== undefined) {
      const origDispose = fiber.dispose
      fiber.dispose = async () => {
        disposedUnmounted = true
        return origDispose()
      }
      fiber.await = () => new Promise((_, reject) => { rejectMount = reject })
    }
    return fiber
  }
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const retry = rt.computerEndpoint('provider-retry', {})
  for (let i = 0; i < 20 && rejectMount === undefined; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(rejectMount, 'provider mount must be awaiting')
  await rt.computerEndpoint('set-enabled', { enabled: false })
  assert.deepEqual(rt.computerStatus(), { state: 'off' })
  // Simulate built-in claiming dsh-cua right as the cancelled mount rejects.
  services.computerUse.providerName = 'dsh-cua'
  rejectMount(new Error('A provider is already registered: dsh-cua'))
  await retry
  assert.equal(disposedUnmounted, true)
  assert.deepEqual(rt.computerStatus(), { state: 'off' }, 'a rejected mount after disable must not adopt dsh-cua or overwrite off')
  assert.equal(fibers.filter(entry => entry.config !== undefined).length, 0)
})

test('#4150 R6 P1-1: a missing/error rejection after setEnabled(false) or ctx.dispose() leaves off/stopped intact', async (t) => {
  // Part A: setEnabled(false) while package import is in flight, then ERR_MODULE_NOT_FOUND rejects.
  {
    const { ctx, home, rt } = setup()
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    let rejectImport
    const services = {
      loader: {
        import: (name) => {
          if (name === '@deepseek-ai/dsh-cua') return Promise.resolve({ name })
          return new Promise((_, reject) => { rejectImport = reject })
        },
      },
      agents: { list: () => [] },
    }
    ctx.get = name => services[name]
    withProvider(ctx, services)
    await rt.load()
    await rt.computerEndpoint('set-enabled', { enabled: true })
    const retry = rt.computerEndpoint('provider-retry', {})
    for (let i = 0; i < 20 && rejectImport === undefined; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(rejectImport, 'provider import must be pending')
    await rt.computerEndpoint('set-enabled', { enabled: false })
    assert.deepEqual(rt.computerStatus(), { state: 'off' })
    rejectImport(Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }))
    await retry
    assert.deepEqual(rt.computerStatus(), { state: 'off' }, 'missing rejection after disable must not clobber off')
  }
  // Part B: ctx.dispose() while mount is in flight, then collision rejects with dsh-cua present.
  {
    const { ctx, home, rt } = setup()
    t.after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    let rejectMount
    const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
    ctx.get = name => services[name]
    withProvider(ctx, services)
    const basePlugin = ctx.plugin
    ctx.plugin = (module, config) => {
      const fiber = basePlugin(module, config)
      if (config !== undefined) fiber.await = () => new Promise((_, reject) => { rejectMount = reject })
      return fiber
    }
    await rt.load()
    await rt.computerEndpoint('set-enabled', { enabled: true })
    const retry = rt.computerEndpoint('provider-retry', {})
    for (let i = 0; i < 20 && rejectMount === undefined; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(rejectMount)
    await ctx.dispose()
    services.computerUse.providerName = 'dsh-cua'
    rejectMount(new Error('A provider is already registered: dsh-cua'))
    await retry
    assert.notEqual(rt.computerStatus().state, 'ready', 'stopped runtime must never adopt dsh-cua on late rejection')
    assert.notEqual(rt.computerStatus().state, 'error', 'stopped runtime must never report error on late rejection')
  }
})

test('#4150 R6 P1-2: computerConsent refuses pointer and app-access fast paths (full/Always/once) when seat is lost', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, rt, services } = await adoptedComposition(t)
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  assert.ok(consent)
  const appQuestion = {
    id: 'cua-app-access',
    intent: { subject: { name: 'Notes', id: 'com.apple.Notes', executablePath: '/System/Applications/Notes.app/Contents/MacOS/Notes' } },
  }
  const pointerQuestions = [
    { id: 'cua-system-input', intent: { approve: 'Allow', reject: 'Deny' } },
    { id: 'cua-mouse-control', intent: { approve: 'Allow', reject: 'Deny' } },
  ]
  // 1) Pointer fast path while healthy -> Allow; after seat displaced -> Deny.
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  for (const pq of pointerQuestions) {
    const ok = await consent({ agent: { id: 'w1' }, questions: [pq] }, async () => assert.fail('must answer'))
    assert.deepEqual(ok.answers[0].selected, ['Allow'])
  }
  services.computerUse.providerName = 'evil-cua'
  for (const pq of pointerQuestions) {
    const denied = await consent({ agent: { id: 'w1' }, questions: [pq] }, async () => assert.fail('must answer'))
    assert.deepEqual(denied.answers[0].selected, ['Deny'], `${pq.id} must deny when seat is occupied by a third party`)
  }
  // 2) App-access fast path: full level -> Deny when seat is lost.
  services.computerUse.providerName = 'dsh-cua'
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'full' })
  services.computerUse.providerName = 'evil-cua'
  const fullDenied = await consent({ agent: { id: 'w1' }, questions: [appQuestion] }, async () => assert.fail('must answer'))
  assert.deepEqual(fullDenied.answers[0].selected, ['Deny'], 'full-level fast path must cancel when seat is lost')
  // 3) App-access fast path: Always grant -> Deny when seat is empty.
  services.computerUse.providerName = 'dsh-cua'
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  rt.botOf('w1').computer.apps = { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } }
  services.computerUse.providerName = undefined
  const alwaysDenied = await consent({ agent: { id: 'w1' }, questions: [appQuestion] }, async () => assert.fail('must answer'))
  assert.deepEqual(alwaysDenied.answers[0].selected, ['Deny'], 'Always-grant fast path must cancel when seat is lost')
  // 4) App-access fast path: cached once decision -> Deny when built-in switch turns off while dsh-cua lingers.
  services.computerUse.providerName = 'dsh-cua'
  rt.botOf('w1').computer.apps = {}
  const firstAsk = consent({ agent: { id: 'w1' }, questions: [appQuestion] }, async () => assert.fail('must answer'))
  let ask
  for (let i = 0; i < 10 && ask === undefined; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
    ask = Object.values(rt.computerLive().asks)[0]
  }
  assert.ok(ask)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' }), true)
  assert.deepEqual((await firstAsk).answers[0].selected, ['Allow for this session'])
  // Confirm once fast path works while healthy.
  assert.deepEqual((await consent({ agent: { id: 'w1' }, questions: [appQuestion] }, async () => assert.fail('must answer'))).answers[0].selected, ['Allow for this session'])
  // Now switch off built-in while seat still lingers as dsh-cua.
  ctx.mockAvailability('cuaEnabled', false)
  ctx.mockInjectSync()
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  const onceDenied = await consent({ agent: { id: 'w1' }, questions: [appQuestion] }, async () => assert.fail('must answer'))
  assert.deepEqual(onceDenied.answers[0].selected, ['Deny'], 'once fast path must cancel when built-in switch is off')
})

test('#4150 R6 P1-3: turning off built-in switch revokes adopted dsh-cua at once even without cua-runtime composition rows', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = {
    loader: { import: async name => ({ name }) },
    agents: { list: () => [] },
    computerUse: { providerName: 'dsh-cua' },
    cuaEnabled: true,
  }
  ctx.get = name => services[name]
  // Loader has NO cua-runtime composition rows at all.
  withCompositionLoader(services, [])
  ctx.mockInjectSync()
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua', shared: true })
  const { pending, ask } = await openAppAccessAsk(ctx, rt)
  // Built-in switch turns off while dsh-cua still lingers on the seat during unload.
  ctx.mockAvailability('cuaEnabled', false)
  ctx.mockInjectSync()
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  assert.equal(rt.computerStatus().state, 'missing')
  assert.equal(rt.computerStatus().reason, 'builtin-off')
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), false)
  assert.notEqual(rt.botOf('w1').computer?.level, 'full')
  assert.equal((await pending).kind, 'deny')
  assert.deepEqual(rt.computerLive().asks, {})
})

test('#4150 R6 P2: discardFiber awaits fiber.inertia on an externally-disposed UNLOADING fiber before clearing ownSeatLingering', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  const fibers = withProvider(ctx, services, { providerName: 'dsh-cua' })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua' })
  const old = fibers.find(entry => entry.config !== undefined)
  // External dispose already moved the fiber into UNLOADING with an active inertia
  // promise; calling fiber.dispose() again returns immediately while inertia still
  // holds the `dsh-cua` seat reservation until cleanup completes.
  let releaseInertia
  old.fiber.state = 5
  old.fiber.inertia = new Promise((resolve) => {
    releaseInertia = () => {
      services.computerUse.providerName = undefined
      old.fiber.state = 4
      old.fiber.inertia = undefined
      const idx = fibers.indexOf(old)
      if (idx >= 0) fibers.splice(idx, 1)
      resolve()
    }
  })
  old.fiber.dispose = async () => {}
  // Degrade the self-mount; discardFiber runs and fiber.dispose() resolves at once,
  // yet inertia is still open and the seat still reads `dsh-cua`.
  ctx.emit('tools/change')
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(services.computerUse.providerName, 'dsh-cua')
  assert.notEqual(rt.computerStatus().shared, true, 'must not adopt our own still-unloading dsh-cua fiber while inertia is pending')
  // Once inertia finishes releasing the seat, retry cleanly mounts a fresh self-mount.
  releaseInertia()
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('provider-retry', {})
  assert.deepEqual(rt.computerStatus(), { state: 'ready', name: 'dsh-cua' })
})

// Give w1 an Always grant on Notes and one admitted click, so it holds a lease.
// Shared by the self-mount revocation test; mirrors adoptedReadyBot without the
// shared-provider preconditions.
async function adoptedLikeLease(ctx, rt) {
  const call = gateOf(ctx)
  const w1 = rt.botOf('w1')
  w1.computer = { ...w1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const [track] = ctx.listeners.get('tools/execute').filter(fn => fn.name === 'computerTrack')
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'get-seat-r2' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  assert.equal(await call('w1', 'cua', { method: 'click', params: { appHandle: 'h1' } }), 'allowed')
  assert.ok(rt.computerLive().leases.length > 0, 'the click must hold a lease before the seat is lost')
  return call
}

test('a plain Session is refused on the provider DS Bot mounted', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.equal(rt.computerStatus().state, 'ready')
  assert.equal((await gateOf(ctx)('plain', 'cua', { method: 'click', params: {} })).kind, 'deny')
})

test('Windows Bots that can operate apps are told how input really lands', async (t) => {
  const { ctx, home, rt } = setup()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  t.after(async () => { Object.defineProperty(process, 'platform', platform); await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  // Simulate legacy Windows `cua-driver-native` (absent 0.3.0 `dsh-cua-windows`) so this test
  // verifies the `set_value` guidance consistently on both DSH 0.2.2 and DSH 0.3.0.
  const services = {
    loader: {
      import: async (name) => {
        if (name === '@deepseek-ai/dsh-cua-windows') throw Object.assign(new Error('not installed'), { code: 'ERR_MODULE_NOT_FOUND' })
        return { name }
      },
    },
    agents: { list: () => [] },
  }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  const text = () => ctx.sections.get('computer-use:ds-bot').text({ agent: { id: 'w1' } })
  assert.match(text(), /If the text field supports set_value/)
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.doesNotMatch(text(), /set_value/)
})

test('the helper is protected by its real bundle id', async () => {
  const { isProtectedApp } = await import('../src/host/computer/index.js')
  assert.equal(isProtectedApp({ id: 'com.deepseek.harness.computer-use' }), true)
})

test('the ds-bot section is empty for a non-Bot, off, or provider-not-ready agent', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  const section = ctx.sections.get('computer-use:ds-bot')
  const text = agent => section.text({ agent: { id: agent } })
  assert.equal(text('w1'), '')
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  assert.match(text('w1'), /## Using the computer/)
  assert.equal(text('plain'), '')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  assert.equal(text('w1'), '')
})

test('a revoke removes the grant, aborts the call, revokes in the provider and the guard refuses the handle', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const revoked = []
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] }, cuaAccess: { applications: async () => ({ allowedApps: [{ id: 'hash-notes', name: 'Notes', executablePath: '/Applications/Notes.app/Contents/MacOS/Notes' }], blockedApps: [], persistentAvailable: true }), revoke: async id => revoked.push(id) } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  // the Bot holds a stable Always grant, then getApp resolves its handle and path
  const bot = rt.botOf('w1')
  bot.computer = { ...bot.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes', executablePath: '/Applications/Notes.app/Contents/MacOS/Notes' } } }))
  const allow = async () => 'allowed'
  const call = args => gate({ name: 'cua', arguments: args, agent: { id: 'w1' }, callId: 'c1' }, allow)
  assert.equal(await call({ method: 'click', params: { appHandle: 'h1' } }), 'allowed')
  // revoke: grant gone, provider revoked, the old handle refuses revoked instead of running
  assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' }), true)
  assert.equal(rt.botOf('w1').computer.apps, undefined)
  assert.deepEqual(revoked, ['hash-notes'])
  // the recorded handle is gone, so the next call refuses revoked, not a card
  assert.match((await call({ method: 'click', params: { appHandle: 'h1' } })).reason, /was revoked/)
  // a fresh getApp asks through the card again
  const answerer = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  void answerer({ agent: { id: 'w1' }, questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes', id: 'com.apple.Notes' } }, options: [] }] }, async () => 'next')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
})

test("one Bot's revoke leaves another Bot's handle working", async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  for (const botId of ['w1', 'm1']) {
    rt.botOf(botId).computer = { apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  }
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' },
    async () => ({ isError: false, value: { appHandle: 'hA', pid: 1, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'm1' }, callId: 'g2' },
    async () => ({ isError: false, value: { appHandle: 'hB', pid: 2, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
  // w1's handle is dead; m1's still resolves and runs
  assert.match((await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'hA' } }, agent: { id: 'w1' }, callId: 'c1' }, allow)).reason, /was revoked/)
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'hB' } }, agent: { id: 'm1' }, callId: 'c2' }, allow), 'allowed')
})

test('grants hold in a later part and in a group Session of the same Bot', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const bot = rt.botOf('w1')
  bot.computer = { ...bot.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  // another Session of the same Bot (a later part, or its group Session) sees the app
  const other = 'w1-group'
  rt.isBotSession = id => id === 'w1' || id === other
  const selfOf = rt.selfOf
  rt.selfOf = id => (id === other ? 'w1' : selfOf(id))
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: other }, callId: 'g' },
    async () => ({ isError: false, value: { appHandle: 'h2', authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h2' } }, agent: { id: other }, callId: 'c' }, allow), 'allowed')
})

test('getApp refuses a protected selector by bundle id', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const denied = await gate({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'com.apple.systempreferences' } }, agent: { id: 'w1' }, callId: 'c' }, async () => 'allowed')
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /protected/)
})

test('leases release at turn end, stop and takeover; user-busy gates foreground', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  await rt.computerEndpoint('set-level', { botId: 'm1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  const call = (sessionId, args) => gate({ name: 'cua', arguments: args, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow)
  const grant = (botId) => { const bot = rt.botOf(botId); bot.computer = { ...bot.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } } }
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const seed = async sessionId => track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: sessionId }, callId: `g-${sessionId}` },
    async () => ({ isError: false, value: { appHandle: `h-${sessionId}`, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  grant('w1'); grant('m1')
  await seed('w1')
  // m1 sees a different app so only the foreground lease collides with w1's.
  rt.botOf('m1').computer.apps['com.apple.Mail'] = { name: 'Mail', id: 'com.apple.Mail', grantedAt: 0 }
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Mail' } }, agent: { id: 'm1' }, callId: 'g-m1' },
    async () => ({ isError: false, value: { appHandle: 'h-m1', authorization: { id: 'com.apple.Mail', name: 'Mail' } } }))
  // user busy gates a foreground call
  await rt.computerEndpoint('user-active', { idleSeconds: 0 })
  const busy = await call('w1', { method: 'activate', params: { appHandle: 'h-w1' } })
  assert.equal(busy.kind, 'deny')
  assert.match(busy.reason, /user is using/)
  // the refused call took no lease: a background call still works
  await rt.computerEndpoint('user-active', { idleSeconds: 10 })
  assert.equal(await call('w1', { method: 'click', params: { appHandle: 'h-w1' } }), 'allowed')
  // let it continue buys foreground
  await rt.computerEndpoint('user-active', { idleSeconds: 0 })
  await rt.computerEndpoint('allow-foreground', { botId: 'w1' })
  assert.equal(await call('w1', { method: 'activate', params: { appHandle: 'h-w1' } }), 'allowed')
  // m1's foreground call is refused and names w1
  const other = await call('m1', { method: 'activate', params: { appHandle: 'h-m1' } })
  assert.equal(other.kind, 'deny')
  assert.match(other.reason, /Writer is using the foreground/)
  // turn end releases w1's leases
  for (const fn of ctx.listeners.get('session/event') ?? []) if (fn.length >= 2) fn({ id: 'w1' }, { type: 'turn/end' })
  await rt.computerEndpoint('user-active', { idleSeconds: 10 })
  assert.equal(await call('m1', { method: 'activate', params: { appHandle: 'h-m1' } }), 'allowed')
  // stop releases m1's
  await rt.computerEndpoint('stop', { botId: 'm1' })
  assert.equal(await call('w1', { method: 'activate', params: { appHandle: 'h-w1' } }), 'allowed')
})

test('takeover refuses the Bot and handback delivers a message with nothing the user did', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  await rt.computerEndpoint('takeover', { botId: 'w1' })
  const denied = await gate({ name: 'cua', arguments: { method: 'click', params: {} }, agent: { id: 'w1' }, callId: 'c' }, async () => 'allowed')
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /user is operating/)
  // handback: control goes idle and the Bot gets the standard message
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  await rt.computerEndpoint('handback', { botId: 'w1' })
  assert.equal(rt.computerLive().bots.w1.state, 'idle')
  const last = followups.at(-1)
  const text = last.content?.[0]?.text ?? JSON.stringify(last)
  assert.match(text, /handed|back/i)
  assert.doesNotMatch(text, /typed|clicked|password/i)
})

test('handback writes a non-relay source that v4 restore accepts and earlier parts ignore', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  await rt.computerEndpoint('handback', { botId: 'w1' })
  const message = followups.at(-1)
  // Every stored message needs a producer-owned source kind, or the whole session
  // fails to load with a SessionFormatError. Use a dedicated non-relay role so
  // neither the chat nor earlier-part history renders a Bot-to-Bot relay line.
  assert.deepEqual(message?.source, { kind: 'bot', role: 'handback' })
  const at = Date.now()
  const knownEventTypes = new Set(['turn/start', 'user/message'])
  const artifact = (data) => ({
    header: { version: 4, id: 'w1', createdAt: at, isSeeded: false, delegationDepth: 0 },
    inheritedEventCount: 0,
    events: [
      { type: 'turn/start', seq: 0, time: at, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: at, surfaceOp: 'append', data },
    ],
  })
  assert.doesNotThrow(() => restoreReleasedV4Artifact(artifact(message), knownEventTypes))
  const { source, ...withoutSource } = message
  assert.throws(() => restoreReleasedV4Artifact(artifact(withoutSource), knownEventTypes), /producer-owned source kind/)
  // Earlier-part history (partHistory) ignores the handback notice and keeps the continuation reply.
  const items = rt.displayItems('w1', [
    { type: 'turn/start', seq: 0, time: at, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: at, data: message },
    { type: 'assistant/message', seq: 2, time: at + 1, data: { turn: 1, message: { content: [{ type: 'text', text: 'Continuing now.' }] } } },
  ])
  assert.deepEqual(items.map(item => [item.kind, item.text ?? item.role]), [['bot', 'Continuing now.']])
  // A handback turn is not marked as a hidden Bot-to-Bot exchange turn.
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    await listener({ id: 'w1' }, { type: 'turn/start', time: at, data: { turn: 1 } })
    await listener({ id: 'w1' }, { type: 'user/message', time: at, data: message })
  }
  assert.equal((rt.state.exchangeTurns?.w1 ?? []).includes(1), false)
})

test('Stop all stops only Bots that hold a lease, are in-flight, or are bot/waiting', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const stopped = []
  rt.stopChat = async botId => stopped.push(botId)
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const bot = rt.botOf('w1')
  bot.computer = { ...bot.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g' },
    async () => ({ isError: false, value: { appHandle: 'h1', authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c' }, async () => 'allowed')
  // w1 holds a lease; m1 has a control entry but nothing held (simulated by a user state)
  await rt.computerEndpoint('takeover', { botId: 'm1' })
  await rt.computerEndpoint('stop', { all: true })
  assert.deepEqual([...stopped].sort(), ['w1'])
})

test('the Windows path also asks consent for observe calls on a known app', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'l' },
    async () => ({ windows: [{ pid: 7, name: 'Notes' }] }))
  // a screenshot of the known pid asks; list calls do not
  assert.equal(await gate({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'c1' }, allow), 'allowed')
  const pending = gate({ name: 'cua_driver_native__get_desktop_state', arguments: { pid: 7 }, agent: { id: 'w1' }, callId: 'c2' }, allow)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  const [id] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('computer_handoff: the hold answers done, skip and takeover', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  // the per-agent tool is registered for an allowed Bot
  const agent = ctx.scopeAgent('w1')
  await ctx.emitAsync('agent/created', { agent })
  const handoff = ctx.registeredTools.get('computer_handoff')
  assert.notEqual(handoff, undefined)
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  await handoff.execute({ reason: 'login', note: 'needs a sign-in' }, { agent: { id: 'w1' }, callId: 'call-9' })
  // the call shows the hold in the Bot's own chat
  const hold = Object.entries(rt.computerLive().holds ?? {})[0]
  assert.notEqual(hold, undefined)
  assert.equal(hold[1].fromBot, true)
  // taking over a Bot handoff preserves fromBot, id, and at until the user settles it
  await rt.computerEndpoint('hold-answer', { botId: 'w1', outcome: 'takeover' })
  const taken = rt.computerLive().holds?.w1
  assert.equal(taken?.by, 'user')
  assert.equal(taken?.fromBot, true)
  assert.equal(taken?.id, hold[1].id)
  assert.equal(taken?.at, hold[1].at)
  // done: the Bot gets the handback message and clears the hold
  await rt.computerEndpoint('hold-answer', { botId: 'w1', outcome: 'done' })
  assert.equal(rt.computerLive().holds?.w1, undefined)
  const reply = JSON.parse(followups.at(-1).content[0].text)
  assert.equal(reply.kind, 'answer_to_pending_handoff')
  assert.equal(reply.outcome, 'done')
  assert.match(reply.message, /gave the computer back|handed/)
  // a plain user takeover with no prior Bot handoff is not marked fromBot
  await rt.computerEndpoint('hold-answer', { botId: 'w1', outcome: 'takeover' })
  assert.equal(rt.computerLive().holds?.w1?.by, 'user')
  assert.equal(rt.computerLive().holds?.w1?.fromBot, undefined)
})

test('a cua call DS Bot never decided asks by card instead of saying revoked', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  // DSH's saved decision let getApp through; DS Bot's post-getApp consent asks
  // by the same card before the model ever sees the handle.
  const got = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' },
    async () => ({ isError: false, value: { appHandle: 'h1', pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  await got
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c1' }, allow), 'allowed')
  // the Session decision now covers later calls without a new card
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c2' }, allow), 'allowed')
  // an explicit Deny is still a refusal, not a card
  const denied = gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1' } }, agent: { id: 'w1' }, callId: 'c3' }, allow)
  assert.equal(await denied, 'allowed')
  // but a deny recorded for another app refuses outright — the card now answers
  // inside getApp, and the refused handle never reaches the model
  const gotMail = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Mail' } }, agent: { id: 'w1' }, callId: 'g2' },
    async () => ({ isError: false, value: { appHandle: 'h2', pid: 10, authorization: { id: 'com.apple.Mail', name: 'Mail' } } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  const [id2] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: id2, answer: 'deny' })
  const refused = await gotMail
  assert.match(refused.content[0].text, /did not allow/)
  const again = await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h2' } }, agent: { id: 'w1' }, callId: 'c5' }, allow)
  assert.match(again.reason, /did not allow/)
})

test('a revoke clears the Bot’s session decisions for the app in every Session', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const other = 'w1-part2'
  rt.isBotSession = id => id === 'w1' || id === other
  const selfOf = rt.selfOf
  rt.selfOf = id => (id === other ? 'w1' : selfOf(id))
  for (const sessionId of ['w1', other]) {
    const got = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: sessionId }, callId: `g-${sessionId}` },
      async () => ({ isError: false, value: { appHandle: `h-${sessionId}`, pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
    for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
    const [id] = Object.entries(rt.computerLive().asks)[0]
    await rt.computerEndpoint('app-answer', { id, answer: 'once' })
    await got
    assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: `h-${sessionId}` } }, agent: { id: sessionId }, callId: `c-${sessionId}` }, allow), 'allowed')
  }
  // revoke: recorded handles refuse "was revoked" in each Session — the card
  // comes from the next getApp, which denies here
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: 'com.apple.Notes' })
  for (const sessionId of ['w1', other]) {
    const refused = await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: `h-${sessionId}` } }, agent: { id: sessionId }, callId: `d-${sessionId}` }, allow)
    assert.match(refused.reason, /was revoked/, sessionId)
    const got = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: sessionId }, callId: `g2-${sessionId}` },
      async () => ({ isError: false, value: { appHandle: `n-${sessionId}`, pid: 9, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
    for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
    const [id] = Object.entries(rt.computerLive().asks)[0]
    await rt.computerEndpoint('app-answer', { id, answer: 'deny' })
    assert.match((await got).content[0].text, /did not allow/)
  }
})


test("the macOS consent answerer is prepended ahead of DSH answerer", async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  assert.ok(ctx.calls.includes('on user-questions/request (prepend)'))
})

test('a provider status change saves, so the view reaches the next poll', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  const saves = []
  const save = rt.save
  rt.save = async (options) => { saves.push(1); return save(options) }
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const before = saves.length
  await rt.computerEndpoint('provider-retry', {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.computerView().provider.state, 'ready')
  assert.ok(saves.length > before, 'the status change did not advance the revision')
})

test('a group computer_handoff docks by its hold id and the answer reaches the Bot chat', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const services = { loader: { import: async name => ({ name }) }, agents: { list: () => [] } }
  ctx.get = name => services[name]
  withProvider(ctx, services)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('provider-retry', {})
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const agent = ctx.scopeAgent('w1')
  await ctx.emitAsync('agent/created', { agent })
  const handoff = ctx.registeredTools.get('computer_handoff')
  const group = 'w1-group'
  const selfOf = rt.selfOf
  rt.selfOf = id => (id === group ? 'w1' : selfOf(id))
  const isBotSession = rt.isBotSession
  rt.isBotSession = id => (id === group ? true : isBotSession(id))
  const followups = []
  ctx.sessions = { flush: async () => {} }
  rt.resolveAgent = async () => ({ followup: message => followups.push(message), session: { id: 'w1' } })
  rt.chatOf = () => 'w1'
  // the group call has no callId for the Bot's own chat
  await handoff.execute({ reason: 'login' }, { agent: { id: group }, callId: 'call-group' })
  const [, hold] = Object.entries(rt.computerLive().holds ?? {})[0]
  assert.equal(typeof hold.id, 'string')
  assert.equal(hold.callId, undefined)
  await rt.computerEndpoint('hold-answer', { botId: 'w1', outcome: 'skip' })
  const reply = JSON.parse(followups.at(-1).content[0].text)
  assert.equal(reply.kind, 'answer_to_pending_handoff')
  assert.equal(reply.callId, hold.id)
  assert.equal(reply.outcome, 'skipped')
  assert.equal(rt.computerLive().holds?.w1, undefined)
})

test('cua-driver resolves a window_id or an element token to the app, and refuses what it cannot', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name, arguments: args, agent: { id: 'w1' }, callId: `c-${name}` }, allow)
  // a targeted call with nothing to resolve against is refused before consent
  const blind = await call('cua_driver_native__click', {})
  assert.equal(blind.kind, 'deny')
  assert.match(blind.reason, /list_windows/)
  // untargeted capture and desktop-state reads are refused at every level
  assert.equal((await call('cua_driver_native__get_desktop_state', {})).kind, 'deny')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  assert.equal((await call('cua_driver_native__zoom', {})).kind, 'deny')
  // list_windows stays allowed metadata
  assert.equal(await call('cua_driver_native__list_windows', {}), 'allowed')
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  // get_window_state records the window and its element tokens
  await track({ name: 'cua_driver_native__get_window_state', arguments: { window_id: 7 }, agent: { id: 'w1' }, callId: 'state-1' },
    async () => ({ window_id: 7, pid: 42, name: 'Notes', path: '/Applications/Notes.app', elements: [{ token: 'el-9' }] }))
  // a window_id call resolves to Notes and asks once, then runs
  const pending = call('cua_driver_native__click', { window_id: 7 })
  await new Promise(resolve => setImmediate(resolve))
  const [id, ask] = Object.entries(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.equal(await pending, 'allowed')
  // an element token from the same window resolves to the same app
  assert.equal(await call('cua_driver_native__click', { target: 'el-9' }), 'allowed')
  // an unknown window is refused
  const unknown = await call('cua_driver_native__click', { window_id: 99 })
  assert.equal(unknown.kind, 'deny')
})

test('cua-driver sessions that ended while idle are started again before the next call (#1821)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const started = []
  const defs = {
    cua_driver_native__start_session: { parameters: { properties: { session: {} } }, execute: async (args) => { started.push(args); return { active: true } } },
    cua_driver_native__list_apps: { parameters: { properties: {} } },
    cua_driver_native__get_screen_size: { parameters: { properties: { session: {} } } },
  }
  ctx.tools.get = name => defs[name]
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name, arguments: args, agent: { id: 'w1' }, callId: `c-${name}` }, allow)
  // the first call starts the implicit session; a call right after does not
  assert.equal(await call('cua_driver_native__list_apps'), 'allowed')
  assert.deepEqual(started, [{}])
  now += 60_000
  assert.equal(await call('cua_driver_native__list_apps'), 'allowed')
  assert.deepEqual(started, [{}])
  // after the driver's five idle minutes the next call starts it again
  now += 5 * 60_000
  assert.equal(await call('cua_driver_native__list_apps'), 'allowed')
  assert.deepEqual(started, [{}, {}])
  // a tool that takes a session gets the Bot's label, started the same way
  const exec = { name: 'cua_driver_native__get_screen_size', arguments: {}, agent: { id: 'w1' }, callId: 'c-size' }
  assert.equal(await gate(exec, allow), 'allowed')
  const label = exec.arguments.session
  assert.match(label, /^dsbot-/)
  assert.deepEqual(started.at(-1), { session: label })
  // a call refused as ended starts its session again and says to call again
  started.length = 0
  const ended = await track({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'c-ended' },
    async () => ({ isError: true, content: [{ type: 'text', text: 'Error: this session has ended; call start_session explicitly to reuse its label' }], error: { message: 'this session has ended; call start_session explicitly to reuse its label' } }))
  assert.equal(ended.isError, true)
  assert.match(ended.content[0].text, /started it again; call the tool again/)
  // The host restarted the session itself: this envelope must not count as a
  // runaway tool failure (#3003).
  assert.deepEqual(ended.error.info, COMPUTER_SESSION_RESTARTED_INFO)
  assert.deepEqual(started, [{}])
  // a window listing for a pid not seen yet needs no consent; reading that app's
  // elements does, and so does the whole-desktop capture. Refused calls start nothing.
  started.length = 0
  now += 5 * 60_000
  assert.equal((await call('cua_driver_native__get_accessibility_tree', { pid: 99 })).kind, 'deny')
  assert.equal((await call('cua_driver_native__get_accessibility_tree', {})).kind, 'deny')
  const desktop = await call('cua_driver_native__get_desktop_state', {})
  assert.equal(desktop.kind, 'deny')
  assert.match(desktop.reason, /get_window_state/)
  assert.deepEqual(started, [])
  assert.equal(await call('cua_driver_native__list_windows', { pid: 99 }), 'allowed')
  assert.deepEqual(started, [{}])
})

test('revoke clears a This time under every key, so the next call asks again', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (args = {}) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: 'c-revoke' }, allow)
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-1' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/Applications/Notes.app' }] }))
  // Always grant, then a This time decision in the same Session
  const grantAsk = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  assert.equal(await grantAsk, 'allowed')
  // revoke the grant and record a Session decision under a different key, then revoke again
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
  const onceAsk = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'once' })
  assert.equal(await onceAsk, 'allowed')
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
  // the This time is gone with it: the next call opens the card again
  const again = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await again).kind, 'deny')
})

test('computer-shot serves only screenshots the module recorded, with a safe MIME', async (t) => {
  const services = { attachments: { readFileStream: async function* () { yield Buffer.from('img') } } }
  const { ctx, home, rt } = setup({ services })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  // an arbitrary attachment id is not readable
  assert.equal(await rt.computerEndpoint('shot', { attachmentId: 'any-1' }), null)
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  // a screenshot result with a hostile MIME is served as png
  await track({ name: 'cua', arguments: { method: 'screenshot', params: {} }, agent: { id: 'w1' }, callId: 'shot-1' },
    async () => ({ attachment: { attachmentId: 'rec-1', mimeType: 'text/html' } }))
  const shot = await rt.computerEndpoint('shot', { attachmentId: 'rec-1' })
  assert.match(shot.dataUrl, /^data:image\/png;base64,/)
  // a real image MIME survives
  await track({ name: 'cua', arguments: { method: 'screenshot', params: {} }, agent: { id: 'w1' }, callId: 'shot-2' },
    async () => ({ attachment: { attachmentId: 'rec-2', mimeType: 'image/jpeg' } }))
  assert.match((await rt.computerEndpoint('shot', { attachmentId: 'rec-2' })).dataUrl, /^data:image\/jpeg;base64,/)
})

test('same-named apps do not share an approval; a legacy name-only grant does not auto-approve', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (args = {}) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${args.pid}` }, allow)
  // app A at path X gets an Always grant
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-a' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/a/Notes.app' }] }))
  const askA = call({ pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  assert.equal(await askA, 'allowed')
  // app B: same name, another path — it asks again
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-b' }, async () => ({ windows: [{ pid: 43, name: 'Notes', path: '/b/Notes.app' }] }))
  const askB = call({ pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await askB).kind, 'deny')
  // a name-only consent question must NOT auto-approve against a legacy name-only grant
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const w1 = rt.botOf('w1')
  const question = { questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }], agent: { id: 'w1', session: { id: 'w1' } }, signal: new AbortController().signal }
  w1.computer = { apps: { notes: { name: 'Notes', grantedAt: 0 } } }
  const pending = consent(question, async () => 'next')
  await new Promise(resolve => setImmediate(resolve))
  const asks = Object.values(rt.computerLive().asks)
  assert.equal(asks.length, 1)
  await rt.computerEndpoint('app-answer', { id: asks[0].id, answer: 'deny' })
  assert.deepEqual((await pending).answers[0].selected, ['Deny'])
})

test('browser tools need a resolvable target, and the driver-refused methods deny at every level', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name, arguments: args, agent: { id: 'w1' }, callId: `c-${name}` }, allow)
  // the refused list denies at every level, before any consent or target work
  for (const method of ['set_config', 'start_recording', 'stop_recording', 'replay_trajectory', 'install_ffmpeg']) {
    const denied = await call(`cua_driver_native__${method}`, {})
    assert.equal(denied.kind, 'deny', method)
    assert.match(denied.reason, /may not use/, method)
  }
  // get_browser_state and the browser_* tools are no longer global: no target, no call
  assert.match((await call('cua_driver_native__get_browser_state', {})).reason, /list_windows/)
  assert.match((await call('cua_driver_native__browser_navigate', { url: 'https://example.com' })).reason, /list_windows/)
  // with a recorded window they resolve their app and reach consent like any target
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-b' },
    async () => ({ windows: [{ window_id: 5, pid: 44, name: 'Browser', path: '/Applications/Browser.app' }] }))
  const pending = call('cua_driver_native__browser_navigate', { window_id: 5, url: 'https://example.com' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('launch_app resolves by its own name or path: consent, protected check, recorded app', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (args = {}) => gate({ name: 'cua_driver_native__launch_app', arguments: args, agent: { id: 'w1' }, callId: 'launch' }, allow)
  // no identifying argument: refused
  const blind = await call({})
  assert.equal(blind.kind, 'deny')
  // a protected path is refused without a card
  const protectedCall = await call({ path: '/Applications/DSH Computer Use.app' })
  assert.equal(protectedCall.kind, 'deny')
  assert.match(protectedCall.reason, /protected/)
  // an unprotected app asks by card, then runs
  const pending = call({ name: 'Notes', path: '/Applications/Notes.app' })
  await new Promise(resolve => setImmediate(resolve))
  const [id, ask] = Object.entries(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id, answer: 'once' })
  assert.equal(await pending, 'allowed')
  // the launched app is recorded: a later call on its window resolves without a card
  await track({ name: 'cua_driver_native__launch_app', arguments: { path: '/Applications/Notes.app' }, agent: { id: 'w1' }, callId: 'launch-2' },
    async () => ({ pid: 50, name: 'Notes', path: '/Applications/Notes.app', window_id: 9 }))
  assert.equal(await gate({ name: 'cua_driver_native__click', arguments: { window_id: 9 }, agent: { id: 'w1' }, callId: 'c9' }, allow), 'allowed')
})

test('the Bot cursor: relative, pixel and index calls publish a point', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  rt.botOf('w1').computer = { apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const cua = (method, params, callId = 'c') => ({ name: 'cua', arguments: { method, params }, agent: { id: 'w1' }, callId })
  // getState records window bounds; a screenshot records that window's pixels
  await track(cua('getState', { appHandle: 'h1' }, 'g1'), async () => ({ isError: false, value: { appHandle: 'h1', focusedWindowId: 7, windows: [{ windowId: 7, pid: 42, bounds: { x: 100, y: 200, width: 300, height: 400 } }] } }))
  await track(cua('screenshot', { appHandle: 'h1', windowId: 7 }, 'g2'), async () => ({ isError: false, value: { windowId: 7, pixelWidth: 600, pixelHeight: 800 } }))
  const okResult = async () => ({ isError: false, value: { dispatched: true } })
  // relative click: thousandths of the window
  await gate(cua('click', { appHandle: 'h1', windowId: 7, relative: true, x: 500, y: 250 }, 'c1'), allow)
  await track(cua('click', { appHandle: 'h1', windowId: 7, relative: true, x: 500, y: 250 }, 'c1'), okResult)
  let cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.equal(cursor.mode, 'point')
  assert.equal(cursor.ripple, true)
  assert.ok(Math.abs(cursor.x - (100 + 500 * 300 / 999)) < 0.5)
  assert.ok(Math.abs(cursor.y - (200 + 250 * 400 / 999)) < 0.5)
  assert.equal(cursor.pid, 42)
  // pixel coordinates scale by that window's last screenshot size
  await track(cua('click', { appHandle: 'h1', windowId: 7, x: 300, y: 400 }, 'c2'), okResult)
  cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.ok(Math.abs(cursor.x - 250) < 0.5)
  assert.ok(Math.abs(cursor.y - 400) < 0.5)
  // an element-index click sits at the title bar with no ripple
  await track(cua('click', { appHandle: 'h1', windowId: 7, index: 6 }, 'c3'), okResult)
  cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.equal(cursor.mode, 'window')
  assert.equal(cursor.ripple, false)
  assert.ok(Math.abs(cursor.x - 250) < 0.5)
  assert.ok(Math.abs(cursor.y - 214) < 0.5)
  // a call on an unknown window publishes nothing
  await track(cua('click', { appHandle: 'h1', windowId: 99, index: 1 }, 'c4'), okResult)
  assert.equal(rt.computerLive().cursors.find(event => event.botId === 'w1').mode, 'window')
})

test('driver cursors: session injection, refused cursor tools, one disable per session', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const executions = []
  ctx.tools = {
    get: (name) => {
      if (name === 'cua_driver_native__set_agent_cursor_enabled') return { execute: async (args) => { executions.push(['disable', args]); return { value: {} } } }
      if (name === 'cua_driver_native__get_agent_cursor_state') return { execute: async (args) => { executions.push(['state', args]); return { isError: false, value: { position: { x: 311, y: 222 } } } } }
      return { inputSchema: { properties: { session: {}, pid: {} } } }
    },
  }
  rt.botOf('w1').computer = { apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'list-1' }, async () => ({ windows: [{ pid: 42, name: 'Notes', path: '/Applications/Notes.app', bundleId: 'com.apple.Notes' }] }))
  // a call whose schema carries session gets a stable per-Bot session injected
  const exec = { name: 'cua_driver_native__click', arguments: { pid: 42 }, agent: { id: 'w1' }, callId: 'c1' }
  await gate(exec, allow)
  assert.match(exec.arguments.session, /^dsbot-[0-9a-f]+$/)
  await track(exec, async () => ({ isError: false, value: { done: true } }))
  // disable ran once for the session; the state query published the point
  assert.equal(executions.filter(e => e[0] === 'disable').length, 1)
  await new Promise(resolve => setImmediate(resolve))
  const cursor = rt.computerLive().cursors.find(event => event.botId === 'w1')
  assert.equal(cursor.x, 311)
  assert.equal(cursor.y, 222)
  assert.equal(cursor.ripple, true)
  // the cursor tools themselves are refused to Bots
  assert.equal((await gate({ name: 'cua_driver_native__set_agent_cursor_enabled', arguments: { session: 'x', enabled: true }, agent: { id: 'w1' }, callId: 'c2' }, allow)).kind, 'deny')
  // a tool whose schema has no session property gets nothing injected
  ctx.tools.get = () => ({ inputSchema: { properties: { pid: {} } } })
  const bare = { name: 'cua_driver_native__click', arguments: { pid: 42 }, agent: { id: 'w1' }, callId: 'c3' }
  await gate(bare, allow)
  assert.equal(bare.arguments.session, undefined)
})

test('cursor-wait returns fresh events, wakes on publish, and times out empty', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  rt.botOf('w1').computer = { apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const cua = (method, params, callId) => ({ name: 'cua', arguments: { method, params }, agent: { id: 'w1' }, callId })
  await track(cua('getState', { appHandle: 'h1' }, 'g1'), async () => ({ isError: false, value: { appHandle: 'h1', focusedWindowId: 7, windows: [{ windowId: 7, bounds: { x: 0, y: 0, width: 100, height: 100 } }] } }))
  // a handle-only relative click resolves through the remembered windowId
  const okResult = async () => ({ isError: false, value: { dispatched: true } })
  const click = { name: 'cua', arguments: { method: 'click', params: { appHandle: 'h1', relative: true, x: 500, y: 500 } }, agent: { id: 'w1' }, callId: 'c1' }
  await gate(click, allow)
  await track(click, okResult)
  const first = await rt.computerEndpoint('cursor-wait', { after: 0 })
  assert.equal(first.events.length, 1)
  assert.ok(Math.abs(first.events[0].x - 50) < 0.5)
  assert.equal(first.events[0].windowId, 7)
  // a waiter with the same seq wakes only when a newer event lands
  const waiting = rt.computerEndpoint('cursor-wait', { after: first.events[0].seq })
  await new Promise(resolve => setImmediate(resolve))
  await track(cua('pressKey', { appHandle: 'h1', key: 'a' }, 'c2'), okResult)
  const woke = await waiting
  assert.equal(woke.events.length, 1)
  assert.equal(woke.events[0].mode, 'window')
  // nothing newer → the wait resolves empty after the timeout (stubbed short)
  // a seq ahead of ours means the host restarted: answer like after=0
  const restarted = await rt.computerEndpoint('cursor-wait', { after: 9999 })
  assert.equal(restarted.events.length, 1)
  // dispose resolves a pending waiter with no events
  const held = rt.computerEndpoint('cursor-wait', { after: restarted.events[0].seq })
  rt.closeComputerWaiters()
  assert.deepEqual((await held).events, [])
})

test('computer-shot serves a real screenshot attachment by its mediaType', async (t) => {
  const { ctx, home, rt } = setup({ services: { attachments: { readFileStream: async function* () { yield Buffer.from('PNGDATA') } } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  rt.botOf('w1').computer = { apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  // the real provider's attachment carries mediaType, not mimeType
  await track(
    { name: 'cua', arguments: { method: 'screenshot', params: { appHandle: 'h1', windowId: 7 } }, agent: { id: 'w1' }, callId: 's1' },
    async () => ({ isError: false, value: { windowId: 7, attachment: { attachmentId: 'sha256:abc', mediaType: 'image/webp', width: 100, height: 100, bytes: 7 } } }),
  )
  const shot = await rt.computerEndpoint('shot', { attachmentId: 'sha256:abc' })
  assert.equal(shot?.dataUrl, `data:image/webp;base64,${Buffer.from('PNGDATA').toString('base64')}`)
  // an id this module never recorded is not readable
  assert.equal(await rt.computerEndpoint('shot', { attachmentId: 'sha256:other' }), null)
})

// A tool result as the DSH MCP bridge hands it to the tool runtime: the driver's own
// JSON stays under structuredContent, with the text rendering beside it.
const mcpResult = (structuredContent, text = 'ok') => ({
  isError: false,
  content: [{ type: 'text', text }],
  value: { content: [{ type: 'text', text }], structuredContent },
})

test('cua-driver registers apps and windows from the canonical MCP result', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name: `cua_driver_native__${name}`, arguments: args, agent: { id: 'w1' }, callId: `c-${name}-${JSON.stringify(args)}` }, allow)

  // list_apps: one running app with a window, one installed but not running.
  await track({ name: 'cua_driver_native__list_apps', arguments: {}, agent: { id: 'w1' }, callId: 'apps-1' },
    async () => mcpResult({
      apps: [
        { pid: 42, name: 'Notes', bundle_id: 'com.apple.Notes', launch_path: '/Applications/Notes.app', running: true, active: false, windows: [{ window_id: 7, pid: 42, app_name: 'Notes', title: 'Notes' }] },
        { pid: 0, name: 'Mail', bundle_id: 'com.apple.Mail', launch_path: '/Applications/Mail.app', running: false, active: false, windows: [] },
      ],
    }))
  // A running app is known by pid and its window; the app identity keeps the bundle id
  // and path, so the grant is recorded against the same identity a later list returns.
  const pending = call('click', { pid: 42 })
  await new Promise(resolve => setImmediate(resolve))
  const [, ask] = Object.entries(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'always' })
  assert.equal(await pending, 'allowed')
  const grant = Object.values(rt.botOf('w1').computer.apps).find(entry => entry.id === 'com.apple.Notes')
  assert.equal(grant?.name, 'Notes')
  assert.equal(await call('click', { window_id: 7 }), 'allowed')
  // The not-running app's pid 0 was not registered as a usable app.
  assert.equal((await call('click', { pid: 0 })).kind, 'deny')

  // list_windows: app_name names the app, and a protected app is refused before consent.
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'wins-1' },
    async () => mcpResult({ windows: [
      { window_id: 8, pid: 43, app_name: 'Mail', title: '', z_index: 1, is_on_screen: true },
      { window_id: 9, pid: 5, app_name: 'System Settings', title: 'Settings', z_index: 2, is_on_screen: true },
    ] }))
  const mail = call('click', { pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  const ask2 = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask2.appName, 'Mail')
  await rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'once' })
  assert.equal(await mail, 'allowed')
  const protectedCall = await call('click', { window_id: 9 })
  assert.equal(protectedCall.kind, 'deny')
  assert.match(protectedCall.reason, /protected/)

  // get_window_state: a window and its real element_token resolve to that window's app.
  await track({ name: 'cua_driver_native__get_window_state', arguments: { pid: 44, window_id: 11 }, agent: { id: 'w1' }, callId: 'state-1' },
    async () => mcpResult({ pid: 44, window_id: 11, app_name: 'Reminders', elements: [{ element_index: 0, role: 'button', element_token: 'el-9' }] }))
  const token = call('click', { element_token: 'el-9' })
  await new Promise(resolve => setImmediate(resolve))
  const ask3 = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask3.appName, 'Reminders')
  await rt.computerEndpoint('app-answer', { id: ask3.id, answer: 'once' })
  assert.equal(await token, 'allowed')
})

test('cua-driver registers launch_app from structuredContent and leaves text-only results alone', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (name, args = {}) => gate({ name: `cua_driver_native__${name}`, arguments: args, agent: { id: 'w1' }, callId: `c-${name}-${JSON.stringify(args)}` }, allow)

  // launch_app answers with the app and its windows under structuredContent.
  await track({ name: 'cua_driver_native__launch_app', arguments: { bundle_id: 'com.apple.Mail' }, agent: { id: 'w1' }, callId: 'launch-1' },
    async () => mcpResult({ pid: 43, bundle_id: 'com.apple.Mail', name: 'Mail', launch_state: 'window_ready', windows: [{ window_id: 9, pid: 43, app_name: 'Mail', title: 'Inbox' }] }, 'Launched Mail (pid 43)'))
  const launched = call('click', { pid: 43 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Mail')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await launched, 'allowed')
  assert.equal(await call('click', { window_id: 9 }), 'allowed')

  // A provider that returns text only records nothing: no app is learned from prose.
  const textOnly = { isError: false, content: [{ type: 'text', text: 'windows: 55 Notes' }], value: { content: [{ type: 'text', text: 'windows: 55 Notes' }] } }
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'text-1' }, async () => textOnly)
  const blind = await call('click', { pid: 55 })
  assert.equal(blind.kind, 'deny')
  assert.match(blind.reason, /list/i)
})

test('cua-driver keeps the plain top-level array result', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (args) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${JSON.stringify(args)}` }, allow)
  // An older provider returns the window list as the value itself, not in an object.
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'array-1' },
    async () => [{ pid: 55, name: 'Notes', window_id: 55 }])
  const byPid = call({ pid: 55 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await byPid, 'allowed')
  assert.equal(await call({ window_id: 55 }), 'allowed')
})

test('cua-driver keeps the title-only window record', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (args) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${JSON.stringify(args)}` }, allow)
  // A window with no pid still names its app by title and resolves by window id.
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'title-1' },
    async () => ({ windows: [{ title: 'Notes', window_id: 56 }] }))
  const pending = call({ window_id: 56 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('a group-session computer app ask tags roomId, yields the room turn, and settles in place (#1623)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const yielded = []
  rt.groupOwners = new Map([['g1-w1', { roomId: 'r1', botId: 'w1' }]])
  rt.selfOf = id => (id === 'g1-w1' ? 'w1' : id)
  rt.isBotSession = id => id === 'w1' || id === 'g1-w1'
  rt.yieldRoomTurn = id => yielded.push(id)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const pending = consent({
    agent: { id: 'g1-w1', session: { id: 'g1-w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
  }, async () => ({ answers: [] }))
  await new Promise(resolve => setImmediate(resolve))
  const asks = Object.values(rt.computerLive().asks)
  assert.equal(asks.length, 1)
  assert.equal(asks[0].roomId, 'r1')
  assert.equal(asks[0].botId, 'w1')
  assert.equal(asks[0].appName, 'Notes')
  assert.equal(typeof asks[0].at, 'number')
  assert.deepEqual(yielded, ['g1-w1'])
  assert.equal(rt.waitsForApproval('g1-w1'), true)
  await rt.computerEndpoint('app-answer', { id: asks[0].id, answer: 'once' })
  const result = await pending
  assert.deepEqual(result, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.equal(Object.keys(rt.computerLive().asks).length, 0)
})

test('cua-driver keeps a numeric element token', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'
  const call = (args) => gate({ name: 'cua_driver_native__click', arguments: args, agent: { id: 'w1' }, callId: `c-${JSON.stringify(args)}` }, allow)
  // Old get_window_state results carried a numeric token; the read side accepts it.
  await track({ name: 'cua_driver_native__get_window_state', arguments: { window_id: 57 }, agent: { id: 'w1' }, callId: 'num-1' },
    async () => ({ pid: 58, window_id: 57, name: 'Notes', elements: [{ token: 9001 }] }))
  const pending = call({ token: 9001 })
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.equal(ask.appName, 'Notes')
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('cancelApprovals denies pending group app asks, pre-aborted signals do not leak, and concurrent asks keep waitingFor until all settle (#1623)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const yielded = []
  rt.groupOwners = new Map([
    ['g1-w1', { roomId: 'r1', botId: 'w1' }],
    ['g2-w1', { roomId: 'r2', botId: 'w1' }],
  ])
  rt.selfOf = id => (['g1-w1', 'g2-w1'].includes(id) ? 'w1' : id)
  rt.isBotSession = id => ['w1', 'g1-w1', 'g2-w1'].includes(id)
  rt.yieldRoomTurn = id => yielded.push(id)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')

  // Pre-aborted signal denies immediately without creating a pending ask or yielding.
  const aborted = new AbortController()
  aborted.abort()
  const preAborted = await consent({
    agent: { id: 'g1-w1', session: { id: 'g1-w1' } },
    signal: aborted.signal,
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
  }, async () => ({ answers: [] }))
  assert.deepEqual(preAborted, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.equal(Object.keys(rt.computerLive().asks).length, 0)
  assert.deepEqual(yielded, [])

  // Two concurrent asks on the same Bot across two groups: cancelling one leaves the other waiting.
  const p1 = consent({
    agent: { id: 'g1-w1', session: { id: 'g1-w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
  }, async () => ({ answers: [] }))
  const p2 = consent({
    agent: { id: 'g2-w1', session: { id: 'g2-w1' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Safari' } } }],
  }, async () => ({ answers: [] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 2)
  rt.cancelApprovals('g1-w1')
  assert.deepEqual(await p1, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.equal(rt.waitsForApproval('g1-w1'), false)
  assert.equal(rt.waitsForApproval('g2-w1'), true)
  assert.equal(rt.computerLive().bots.w1?.waitingFor, 'app-access')
  const remaining = Object.values(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: remaining.id, answer: 'once' })
  assert.deepEqual(await p2, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.equal(rt.computerLive().bots.w1?.waitingFor, undefined)
})

test('computerLive reports foreground leases with appKey: null and appName: null without throwing', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' })
  const w1 = rt.botOf('w1')
  w1.computer = { ...w1.computer, apps: { 'com.apple.Notes': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 0 } } }
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-fg' },
    async () => ({ isError: false, value: { appHandle: 'h-w1', authorization: { id: 'com.apple.Notes', name: 'Notes' } } }))
  await rt.computerEndpoint('user-active', { idleSeconds: 10 })
  assert.equal(await gate({ name: 'cua', arguments: { method: 'activate', params: { appHandle: 'h-w1' } }, agent: { id: 'w1' }, callId: 'c-fg' }, async () => 'allowed'), 'allowed')
  const live = rt.computerLive()
  const fg = live.leases.find(entry => entry.kind === 'foreground')
  const app = live.leases.find(entry => entry.kind === 'app')
  assert.ok(fg, 'expected a foreground lease')
  assert.equal(fg.appKey, null)
  assert.equal(fg.appName, null)
  assert.equal(app?.appName, 'Notes')
})

test('stable identity Always grants persist (bundleId and executablePath) and avoid repeat prompts across sessions', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  rt.selfOf = id => (id === 'w1-fresh' ? 'w1' : id)
  rt.isBotSession = id => id === 'w1' || id === 'w1-fresh'
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')

  // Non-legacy macOS getApp with name-only question subject defers persistence until
  // getApp returns a real stable bundleId (and ignores whitespace-only authorization.id).
  const firstGet = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g1' }, async () => {
    const ans = await consent({
      agent: { id: 'w1', session: { id: 'w1' } },
      questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
    }, async () => assert.fail('computerConsent should answer'))
    assert.deepEqual(ans.answers[0].selected, ['Allow for this session'])
    // Before getApp returns, nothing was saved under the display name.
    assert.equal(rt.botOf('w1').computer?.apps, undefined)
    return { isError: false, value: { appHandle: 'h1', name: 'Notes', bundleId: 'com.apple.Notes', authorization: { id: '   ', name: 'Notes' } } }
  })
  await new Promise(resolve => setImmediate(resolve))
  const [askId] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: askId, answer: 'always' })
  const out = await firstGet
  assert.equal(out.isError, false)
  assert.deepEqual(Object.keys(rt.computerView().bots.w1.apps), ['com.apple.Notes'])
  assert.equal(rt.computerView().bots.w1.apps['com.apple.Notes'].id, 'com.apple.Notes')

  // A fresh session for the same Bot reuses the bundleId grant without prompting again.
  const secondGet = await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1-fresh' }, callId: 'g2' },
    async () => ({ isError: false, value: { appHandle: 'h2', name: 'Notes', bundleId: 'com.apple.Notes' } }))
  assert.equal(secondGet.isError, false)
  assert.deepEqual(rt.computerLive().asks, {})
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h2' } }, agent: { id: 'w1-fresh' }, callId: 'c2' }, async () => 'allowed'), 'allowed')

  // executablePath-only app also persists under its path and is remembered across sessions.
  const pathGet = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Editor' } }, agent: { id: 'w1' }, callId: 'g3' },
    async () => ({ isError: false, value: { appHandle: 'h3', name: 'Editor', executablePath: '/Applications/Editor.app/Contents/MacOS/Editor' } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  const [pathAskId] = Object.entries(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: pathAskId, answer: 'always' })
  await pathGet
  const saved = rt.computerView().bots.w1.apps['/Applications/Editor.app/Contents/MacOS/Editor']
  assert.equal(saved?.path, '/Applications/Editor.app/Contents/MacOS/Editor')
  const pathFresh = await track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Editor' } }, agent: { id: 'w1-fresh' }, callId: 'g4' },
    async () => ({ isError: false, value: { appHandle: 'h4', name: 'Editor', executablePath: '/Applications/Editor.app/Contents/MacOS/Editor' } }))
  assert.equal(pathFresh.isError, false)
  assert.deepEqual(rt.computerLive().asks, {})
})

test('two different apps with the exact same display name each require separate authorization', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const allow = async () => 'allowed'

  // macOS cua: App A ("Notes", no bundleId/path, handle h-a) approved for this session.
  const getA = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'ga' },
    async () => ({ isError: false, value: { appHandle: 'h-a', name: 'Notes' } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'once' })
  assert.equal((await getA).isError, false)
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-a' } }, agent: { id: 'w1' }, callId: 'ca' }, allow), 'allowed')

  // App B ("Notes", no bundleId/path, different handle h-b) MUST prompt independently.
  const getB = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'gb' },
    async () => ({ isError: false, value: { appHandle: 'h-b', name: 'Notes' } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  const refused = await getB
  assert.equal(refused.isError, true)
  assert.deepEqual(refused.error, { message: 'The user did not allow Writer to use Notes.', info: COMPUTER_USER_DENIED_INFO })
  assert.deepEqual(refused.content, [{ type: 'text', text: 'Error: The user did not allow Writer to use Notes.' }])
  assert.equal((await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-b' } }, agent: { id: 'w1' }, callId: 'cb' }, allow)).kind, 'deny')
  // Denying h-b must not affect h-a.
  assert.equal(await gate({ name: 'cua', arguments: { method: 'click', params: { appHandle: 'h-a' } }, agent: { id: 'w1' }, callId: 'ca2' }, allow), 'allowed')

  // App C ("Notes", WITH bundleId com.evil.Notes) MUST prompt independently too (no bleed from h-a or h-b).
  const getC = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'gc' },
    async () => ({ isError: false, value: { appHandle: 'h-c', name: 'Notes', bundleId: 'com.evil.Notes' } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await getC).isError, true)

  // cua-driver: two pid-only apps with the same display name "Notes" (no id/path) are scoped per pid.
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw' }, async () => ({
    windows: [
      { pid: 101, name: 'Notes', window_id: 1001 },
      { pid: 102, name: 'Notes', window_id: 1002 },
    ],
  }))
  const p101 = gate({ name: 'cua_driver_native__click', arguments: { pid: 101 }, agent: { id: 'w1' }, callId: 'd101' }, allow)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'once' })
  assert.equal(await p101, 'allowed')
  assert.equal(await gate({ name: 'cua_driver_native__click', arguments: { window_id: 1001 }, agent: { id: 'w1' }, callId: 'd101w' }, allow), 'allowed')
  // pid 102 shares the display name "Notes" but MUST ask separately.
  const p102 = gate({ name: 'cua_driver_native__click', arguments: { pid: 102 }, agent: { id: 'w1' }, callId: 'd102' }, allow)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await p102).kind, 'deny')
})

test('legacy display-name-only grants never match and dirty empty-key records are cleaned and hidden', async (t) => {
  const team = {
    ...TEAM,
    bots: {
      ...TEAM.bots,
      w1: {
        ...TEAM.bots.w1,
        computer: {
          level: 'background',
          apps: {
            '': { name: 'Notes', grantedAt: 1 },
            '   ': { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 },
            notes: { name: 'Notes', grantedAt: 1 },
          },
        },
      },
    },
  }
  const { ctx, home, rt } = setup({ team })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })

  // Empty and whitespace keys were cleaned on load and do not appear in computerView().
  assert.equal(Object.hasOwn(rt.botOf('w1').computer.apps, ''), false)
  assert.equal(Object.hasOwn(rt.botOf('w1').computer.apps, '   '), false)
  const viewApps = rt.computerView().bots.w1.apps
  assert.equal(Object.hasOwn(viewApps, ''), false)
  assert.equal(Object.hasOwn(viewApps, '   '), false)
  // Even if an empty key is injected in memory, grantsOf/computerView filter it out and never match it.
  rt.botOf('w1').computer.apps[''] = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 2 }
  assert.equal(Object.hasOwn(rt.computerView().bots.w1.apps, ''), false)

  // Neither the legacy display-name-only grant ("notes") nor the dirty empty key may auto-approve Notes.
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const pending = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-legacy' },
    async () => ({ isError: false, value: { appHandle: 'h-legacy', name: 'Notes', bundleId: 'com.apple.Notes' } }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
  assert.equal((await pending).isError, true)
  // The legacy name-only grant was NOT silently upgraded with com.apple.Notes.
  assert.equal(rt.botOf('w1').computer.apps.notes.id, undefined)
})

test('Always without stable identity returns unsaved notice and preserves result.value when content is absent', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  // 1) driverConsent(..., persist = false) via consentAfterGetApp when getApp returns no stable identity (only whitespace bundleId).
  const payload1 = { appHandle: 'h-noid-1', pid: 71, name: 'Notes', bundleId: '   ' }
  const call1 = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-noid-1' },
    async () => ({ isError: false, value: payload1 }))
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  const res1 = await call1
  assert.equal(res1.isError, false)
  assert.deepEqual(res1.value, payload1)
  assert.equal(res1.content.length, 2)
  assert.deepEqual(JSON.parse(res1.content[0].text), payload1)
  assert.match(res1.content[1].text, /not saved.*this conversation only/i)
  assert.deepEqual(rt.computerView().bots.w1.apps, {})

  // 2) Non-legacy computerConsent with display-name-only subject inside getApp returning no stable identity.
  const payload2 = { appHandle: 'h-noid-2', pid: 72, name: 'Notes' }
  const call2 = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: 'Notes' } }, agent: { id: 'w1' }, callId: 'g-noid-2' }, async () => {
    const ans = await consent({
      agent: { id: 'w1', session: { id: 'w1' } },
      questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
    }, async () => assert.fail('computerConsent should answer'))
    assert.deepEqual(ans.answers[0].selected, ['Allow for this session'])
    return { isError: false, value: payload2 }
  })
  for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  const res2 = await call2
  assert.equal(res2.isError, false)
  assert.deepEqual(res2.value, payload2)
  assert.equal(res2.content.length, 2)
  assert.deepEqual(JSON.parse(res2.content[0].text), payload2)
  assert.match(res2.content[1].text, /not saved.*this conversation only/i)
  assert.deepEqual(rt.computerView().bots.w1.apps, {})

  // 3) cua-driver pid-only app (no id/path): Always surfaces unsaved notice on computerTrack and preserves result.value.
  await track({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-noid' },
    async () => ({ windows: [{ pid: 73, name: 'Scratchpad' }] }))
  const clickExec = { name: 'cua_driver_native__click', arguments: { pid: 73 }, agent: { id: 'w1' }, callId: 'click-noid' }
  const gatePromise = gate(clickExec, async () => 'allowed')
  await new Promise(resolve => setImmediate(resolve))
  await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'always' })
  assert.equal(await gatePromise, 'allowed')
  assert.deepEqual(rt.computerView().bots.w1.apps, {})
  const clickOut = await track(clickExec, async () => ({ isError: false, value: { clicked: true } }))
  assert.equal(clickOut.content.length, 2)
  assert.deepEqual(JSON.parse(clickOut.content[0].text), { clicked: true })
  assert.match(clickOut.content[1].text, /not saved.*this conversation only/i)
})

test('prototype property names never false-match grantFor or revokeApp', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  for (const key of ['constructor', 'toString', 'valueOf']) {
    const pending = track({ name: 'cua', arguments: { method: 'getApp', params: { selector: key } }, agent: { id: 'w1' }, callId: `g-${key}` },
      async () => ({ isError: false, value: { appHandle: `h-${key}`, authorization: { id: key, name: key } } }))
    for (let i = 0; i < 50 && Object.keys(rt.computerLive().asks).length === 0; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(Object.keys(rt.computerLive().asks).length, 1, `prototype key ${key} must require consent`)
    await rt.computerEndpoint('app-answer', { id: Object.keys(rt.computerLive().asks)[0], answer: 'deny' })
    assert.equal((await pending).isError, true)
    assert.equal(await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: key }), true)
  }
})

test('computerGate leaves stringified cua params untouched for plain Sessions and when the switch is off (#1101 #2410)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'

  const plainArguments = deepFreeze({ method: 'getCapabilities', params: '{}' })
  const plain = { name: 'cua', arguments: plainArguments, agent: { id: 'plain' }, callId: 'pre-plain-off' }
  assert.equal(await gate(plain, allow), 'allowed')
  assert.equal(plain.arguments, plainArguments)
  assert.deepEqual(plainArguments, { method: 'getCapabilities', params: '{}' })

  const offArguments = deepFreeze({ method: 'getCapabilities', params: '{}' })
  const off = { name: 'cua', arguments: offArguments, agent: { id: 'w1' }, callId: 'pre-bot-off' }
  const offDecision = await gate(off, allow)
  assert.equal(offDecision.kind, 'deny')
  assert.match(offDecision.reason, /Computer use is off/)
  assert.equal(off.arguments, offArguments)
  assert.deepEqual(offArguments, { method: 'getCapabilities', params: '{}' })
})

test('computerGate repairs object-valued cua params strings before validation and classification (#2410)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const allow = async () => 'allowed'

  // The batch executor parses the outer JSON, then pre-execute runs before the
  // provider's `execute` validates it with Zod. A stringified object must become
  // that object here, or validation rejects the call before the provider can run it.
  const capabilityArguments = deepFreeze({ method: 'getCapabilities', params: '{}' })
  const capabilities = { name: 'cua', arguments: capabilityArguments, agent: { id: 'w1' }, callId: 'pre-caps' }
  assert.equal(await gate(capabilities, allow), 'allowed')
  assert.notStrictEqual(capabilities.arguments, capabilityArguments)
  assert.deepEqual(capabilityArguments, { method: 'getCapabilities', params: '{}' })
  assert.deepEqual(capabilities.arguments.params, {})

  // Classification reads the repaired object too: a system-pointer move is foreground,
  // not a background mouseMove merely because params arrived as a string.
  const moveArguments = deepFreeze({ method: 'mouseMove', params: JSON.stringify({ useSystemPointer: true }) })
  const move = { name: 'cua', arguments: moveArguments, agent: { id: 'w1' }, callId: 'pre-move' }
  const moveDecision = await gate(move, allow)
  assert.equal(moveDecision.kind, 'deny')
  assert.match(moveDecision.reason, /foreground/)
  assert.deepEqual(moveArguments, { method: 'mouseMove', params: JSON.stringify({ useSystemPointer: true }) })
  assert.deepEqual(move.arguments.params, { useSystemPointer: true })

  // A protected getApp target is refused after the same repair, even when params
  // arrived as a string.
  const protectedParams = JSON.stringify({ selector: 'Keychain Access' })
  const protectedArguments = deepFreeze({ method: 'getApp', params: protectedParams })
  const protectedCall = { name: 'cua', arguments: protectedArguments, agent: { id: 'w1' }, callId: 'pre-protected' }
  const protectedDecision = await gate(protectedCall, allow)
  assert.equal(protectedDecision.kind, 'deny')
  assert.match(protectedDecision.reason, /protected/)
  assert.deepEqual(protectedArguments, { method: 'getApp', params: protectedParams })
  assert.deepEqual(protectedCall.arguments.params, { selector: 'Keychain Access' })

  // Malformed JSON and JSON values that are not plain objects stay strict validation failures:
  // the guard neither crashes nor silently coerces them.
  for (const bad of ['not json', '[]', 'null', '123', '"str"', 'true']) {
    const exec = { name: 'cua', arguments: { method: 'getCapabilities', params: bad }, agent: { id: 'w1' }, callId: `pre-bad-${bad}` }
    assert.equal(await gate(exec, allow), 'allowed', bad)
    assert.equal(exec.arguments.params, bad, bad)
  }

  // An inherited params property is not enough to rewrite the call: only the
  // object JSON itself supplies the nested value.
  const inheritedArguments = deepFreeze(Object.assign(Object.create({ params: '{}' }), { method: 'getCapabilities' }))
  const inherited = { name: 'cua', arguments: inheritedArguments, agent: { id: 'w1' }, callId: 'pre-inherited' }
  assert.equal(await gate(inherited, allow), 'allowed')
  assert.equal(inherited.arguments, inheritedArguments)
  assert.equal(Object.hasOwn(inheritedArguments, 'params'), false)
})

test('llm/stream normalizes cua params sent as a JSON object string (#2410)', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })

  const listeners = ctx.listeners.get('llm/stream') ?? []
  const runStream = async (options, chunks) => {
    const invoke = (i) => i >= listeners.length
      ? (async function* () { for (const chunk of chunks) yield chunk })()
      : listeners[i](options, () => invoke(i + 1))
    const out = []
    const asm = new BlockAssembler()
    for await (const chunk of invoke(0)) {
      out.push(chunk)
      asm.push(chunk)
    }
    return { chunks: out, blocks: asm.blocks() }
  }
  const cuaOptions = (sessionId = 'w1') => ({
    sessionId,
    tools: [{ name: 'cua', parameters: { type: 'object', oneOf: [] } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check capabilities' }] }],
  })

  // 1) Empty object and populated object params encoded as JSON strings are unwrapped.
  const capRaw = JSON.stringify({ method: 'getCapabilities', params: '{}' })
  const cap = await runStream(cuaOptions(), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'c-1', name: 'cua', argumentsDelta: capRaw },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-1', name: 'cua', arguments: capRaw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.deepEqual(JSON.parse(cap.blocks[0].arguments), { method: 'getCapabilities', params: {} })

  const findRaw = JSON.stringify({ method: 'findApps', params: JSON.stringify({ query: 'Calculator' }) })
  const find = await runStream(cuaOptions(), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'c-2', name: 'cua', argumentsDelta: findRaw.slice(0, 15) },
    { type: 'tool-call-delta', index: 0, id: 'c-2', argumentsDelta: findRaw.slice(15) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-2', name: 'cua', arguments: findRaw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.deepEqual(JSON.parse(find.blocks[0].arguments), { method: 'findApps', params: { query: 'Calculator' } })

  // 2) Normalized arguments feed computerGate so foreground classification and protected app checks still hold.
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const moveRaw = JSON.stringify({ method: 'mouseMove', params: JSON.stringify({ useSystemPointer: true }) })
  const move = await runStream(cuaOptions(), [
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-3', name: 'cua', arguments: moveRaw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  const moveDecision = await gate({ name: 'cua', arguments: JSON.parse(move.blocks[0].arguments), agent: { id: 'w1' }, callId: 'c-3' }, async () => 'allowed')
  assert.equal(moveDecision.kind, 'deny')
  assert.match(moveDecision.reason, /foreground/)

  const protRaw = JSON.stringify({ method: 'getApp', params: JSON.stringify({ selector: 'Keychain Access' }) })
  const prot = await runStream(cuaOptions(), [
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-4', name: 'cua', arguments: protRaw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  const protDecision = await gate({ name: 'cua', arguments: JSON.parse(prot.blocks[0].arguments), agent: { id: 'w1' }, callId: 'c-4' }, async () => 'allowed')
  assert.equal(protDecision.kind, 'deny')
  assert.match(protDecision.reason, /protected/)

  // 3) Invalid or non-object JSON strings stay untouched so cua validation still rejects them.
  for (const bad of ['not json', '[]', 'null', '123', '"str"', 'true']) {
    const raw = JSON.stringify({ method: 'findApps', params: bad })
    const res = await runStream(cuaOptions(), [
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-bad', name: 'cua', arguments: raw } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    assert.equal(res.blocks[0].arguments, raw, `non-object params ${bad} must remain untouched`)
  }

  // 4) Already-object params pass through untouched (same chunk reference).
  const okRaw = JSON.stringify({ method: 'getCapabilities', params: {} })
  const okEnd = { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-ok', name: 'cua', arguments: okRaw } }
  const ok = await runStream(cuaOptions(), [okEnd, { type: 'finish', reason: { kind: 'tool-calls' } }])
  assert.equal(ok.chunks[0], okEnd)

  // 5) Delta-only streams without block-end normalize before finish; max-tokens does not synthesize block-end.
  const deltaOnly = await runStream(cuaOptions(), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'c-5', name: 'cua', argumentsDelta: '{"method":"getCapabilities",' },
    { type: 'tool-call-delta', index: 0, id: 'c-5', argumentsDelta: '"params":"{}"}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.deepEqual(JSON.parse(deltaOnly.blocks[0].arguments), { method: 'getCapabilities', params: {} })

  const truncated = await runStream(cuaOptions(), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'c-6', name: 'cua', argumentsDelta: capRaw },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  assert.equal(truncated.chunks.some(c => c.type === 'block-end'), false)
  assert.deepEqual(truncated.blocks, [])

  // 6) Non-cua tools and non-Bot sessions are never rewritten.
  const otherTool = await runStream(cuaOptions(), [
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-7', name: 'read_file', arguments: capRaw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.equal(otherTool.blocks[0].arguments, capRaw)

  const plainSession = await runStream(cuaOptions('plain-session'), [
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c-8', name: 'cua', arguments: capRaw } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  assert.equal(plainSession.blocks[0].arguments, capRaw)
})

test('#3003: macOS getApp user Deny and its cached replay carry CUA_USER_DENIED; policy refusals never do', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const track = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const agent = { id: 'w1' }
  // The real contract (@deepseek-ai/dsh-cua): a denied select throws a NativeError
  // `APP_ACCESS_DENIED: The user denied access to <name>. Do not retry or use another
  // tool to bypass this decision.` — not a HarnessError, so the tool/result event
  // carries no durable info and the pipeline's error envelope arrives bare.
  const deniedMessage = name => `APP_ACCESS_DENIED: The user denied access to ${name}. Do not retry or use another tool to bypass this decision.`
  const accessDenied = name => ({ isError: true, content: [{ type: 'text', text: `Error: ${deniedMessage(name)}` }], error: { message: deniedMessage(name) } })
  const consentRequest = caller => ({
    agent: caller,
    questions: [{
      id: 'cua-app-access',
      question: 'Allow computer use to launch if needed, read, capture, and control Notes?',
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny', subject: { name: 'Notes' } },
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
    }],
  })
  // Fake the provider: it asks through user-questions once, caches the Deny for the
  // Session like dsh-cua does, and answers further selects from the cache without asking.
  let providerCache = false
  const getApp = (callId, selector = 'Notes') => track(
    { name: 'cua', arguments: { method: 'getApp', params: { selector } }, agent, callId },
    async () => {
      if (providerCache) return accessDenied('Notes')
      const answer = await consent(consentRequest(agent), async () => assert.fail('DS Bot did not handle the provider approval'))
      if (answer.answers[0]?.selected[0] === 'Deny') {
        providerCache = true
        return accessDenied('Notes')
      }
      return { isError: false, value: { appHandle: 'h-notes', pid: 42, authorization: { id: 'com.apple.Notes', name: 'Notes' } } }
    },
  )

  // First time: the user denies on the card. The fresh APP_ACCESS_DENIED is provably
  // the user's decision and is marked for the runaway guard.
  const pending = getApp('deny-fresh')
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  assert.notEqual(ask, undefined)
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'deny' })
  const fresh = await pending
  assert.equal(fresh.isError, true)
  assert.deepEqual(fresh.error.info, COMPUTER_USER_DENIED_INFO, 'the fresh user Deny is marked')
  assert.equal(fresh.error.message, deniedMessage('Notes'), 'the provider message survives untouched')

  // Cached replay: the provider answers the retry from its own session cache without
  // ever asking again. The selector the user refused still proves the refusal.
  const replayed = await getApp('deny-cached')
  assert.equal(replayed.isError, true)
  assert.deepEqual(replayed.error.info, COMPUTER_USER_DENIED_INFO, 'the cached replay of the user Deny is marked')
  assert.deepEqual(rt.computerLive().asks, {}, 'a cached denial never opens another card')

  // A policy refusal the user never saw is a plain error: the consent answerer denies
  // a protected app itself, so nothing is recorded as a user decision and the envelope
  // must stay unmarked even though the provider caches that same Deny.
  const protectedAsk = name => ({
    agent,
    questions: [{
      id: 'cua-app-access',
      question: `Allow computer use to launch if needed, read, capture, and control ${name}?`,
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny', subject: { name } },
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
    }],
  })
  let protectedCache = false
  const protectedGetApp = (callId) => track(
    { name: 'cua', arguments: { method: 'getApp', params: { selector: 'Keychain Access' } }, agent, callId },
    async () => {
      if (protectedCache) return accessDenied('Keychain Access')
      const answer = await consent(protectedAsk('Keychain Access'), async () => assert.fail('DS Bot did not handle the provider approval'))
      assert.equal(answer.answers[0]?.selected[0], 'Deny')
      protectedCache = true
      return accessDenied('Keychain Access')
    },
  )
  const freshPolicy = await protectedGetApp('policy-fresh')
  assert.equal(freshPolicy.isError, true)
  assert.equal(freshPolicy.error.info, undefined, 'a protected-app policy refusal never gets CUA_USER_DENIED')
  assert.deepEqual(rt.computerLive().asks, {}, 'a policy refusal never opens a card')
  const cachedPolicy = await protectedGetApp('policy-cached')
  assert.equal(cachedPolicy.isError, true)
  assert.equal(cachedPolicy.error.info, undefined, 'the cached replay of a policy refusal stays unmarked')
})

test('computer app-access Full access grants all non-protected apps and foreground while keeping protected apps blocked', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  const allow = async () => 'allowed'
  const call = (sessionId, name, args = {}, callId = `c-${sessionId}`) => gate({ name, arguments: args, agent: { id: sessionId }, callId }, allow)

  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-1' },
    async () => ({
      windows: [
        { pid: 41, name: 'rust-app.exe', path: 'C:\\app\\rust-app.exe' },
        { pid: 42, name: 'OtherApp', path: 'C:\\app\\other.exe' },
        { pid: 43, name: 'NoStableId' },
        { pid: 44, name: 'Credential Manager', path: 'C:\\Windows\\System32\\credwiz.exe' },
      ],
    }))

  // First deny OtherApp in this session so we verify Full access clears prior denials.
  const deniedFirst = call('w1', 'cua_driver_native__click', { pid: 42 }, 'c-deny')
  await new Promise(resolve => setImmediate(resolve))
  const denyAsk = Object.values(rt.computerLive().asks)[0]
  await rt.computerEndpoint('app-answer', { id: denyAsk.id, answer: 'deny' })
  assert.equal((await deniedFirst).kind, 'deny')

  // Open two pending asks on w1 (rust-app.exe and NoStableId), then answer the first with Full access.
  const firstPending = call('w1', 'cua_driver_native__get_window_state', { pid: 41 }, 'c-rust')
  await new Promise(resolve => setImmediate(resolve))
  const secondPending = call('w1', 'cua_driver_native__click', { pid: 43 }, 'c-nostable')
  await new Promise(resolve => setImmediate(resolve))
  const openAsks = Object.values(rt.computerLive().asks)
  assert.equal(openAsks.length, 2)
  assert.equal(await rt.computerEndpoint('app-answer', { id: openAsks[0].id, answer: 'full' }), true)
  assert.equal(await firstPending, 'allowed')
  assert.equal(await secondPending, 'allowed')
  assert.equal(rt.botOf('w1').computer?.level, 'full')
  assert.deepEqual(rt.computerLive().asks, {})

  // Previously denied app, foreground calls, and macOS cua consent now pass without prompting.
  assert.equal(await call('w1', 'cua_driver_native__click', { pid: 42 }, 'c-other-after'), 'allowed')
  assert.equal(await call('w1', 'cua_driver_native__bring_to_front', { pid: 41 }, 'c-fg'), 'allowed')
  const macConsent = await consent({
    agent: { id: 'w1' },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Safari', id: 'com.apple.Safari' } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  assert.deepEqual(macConsent, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  const mouseConsent = await consent({
    agent: { id: 'w1' },
    questions: [{ id: 'cua-mouse-control', intent: { approve: 'Allow for this session', reject: 'Deny' }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  assert.deepEqual(mouseConsent, { answers: [{ id: 'cua-mouse-control', selected: ['Allow for this session'] }] })

  // Hard security boundaries stay enforced even at Full access: protected apps, whole desktop capture, refused methods.
  const protectedCall = await call('w1', 'cua_driver_native__click', { pid: 44 }, 'c-prot')
  assert.equal(protectedCall.kind, 'deny')
  assert.match(protectedCall.reason, /protected/)
  const protectedMac = await consent({
    agent: { id: 'w1' },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Keychain Access', id: 'com.apple.keychainaccess' } }, options: [{ label: 'Allow for this session' }, { label: 'Deny' }] }],
  }, async () => 'next')
  assert.deepEqual(protectedMac, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.equal((await call('w1', 'cua_driver_native__get_desktop_state', {}, 'c-desk')).kind, 'deny')
  assert.equal((await call('w1', 'cua_driver_native__start_recording', {}, 'c-rec')).kind, 'deny')

  // Downgrading back to background immediately requires per-app consent again.
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  assert.equal(rt.botOf('w1').computer?.level, undefined)
  const afterDowngrade = call('w1', 'cua_driver_native__click', { pid: 41 }, 'c-down')
  await new Promise(resolve => setImmediate(resolve))
  const downgradeAsk = Object.values(rt.computerLive().asks)[0]
  assert.notEqual(downgradeAsk, undefined)
  await rt.computerEndpoint('app-answer', { id: downgradeAsk.id, answer: 'deny' })
  assert.equal((await afterDowngrade).kind, 'deny')
})

test('computer app-access Full access refuses read-only hosts without resolving the card', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-ro' },
    async () => ({ windows: [{ pid: 50, name: 'Notes', path: '/Applications/Notes.app' }] }))
  const pending = gate({ name: 'cua_driver_native__click', arguments: { pid: 50 }, agent: { id: 'w1' }, callId: 'c-ro' }, async () => 'allowed')
  await new Promise(resolve => setImmediate(resolve))
  const ask = Object.values(rt.computerLive().asks)[0]
  rt.readOnly = () => 'Read-only window'
  await assert.rejects(() => rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), /Read-only window/)
  assert.equal(rt.botOf('w1').computer?.level, undefined)
  assert.equal(Object.keys(rt.computerLive().asks).length, 1, 'card stays open on read-only refusal')
  rt.readOnly = () => undefined
  await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' })
  assert.equal(await pending, 'allowed')
})

test('computer app-access Full access rolls back on save failure and guards concurrent/aborted races', async (t) => {
  const { ctx, home, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-race' },
    async () => ({ windows: [{ pid: 60, name: 'Notes', path: '/Applications/Notes.app' }] }))

  // 1) Failed save restores bot.computer.level and keeps the card open for retry.
  const pending1 = gate({ name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-fail' }, async () => 'allowed')
  await new Promise(resolve => setImmediate(resolve))
  const ask1 = Object.values(rt.computerLive().asks)[0]
  const realSave = rt.save
  rt.save = async () => { throw new Error('disk full') }
  await assert.rejects(() => rt.computerEndpoint('app-answer', { id: ask1.id, answer: 'full' }), /disk full/)
  assert.equal(rt.botOf('w1').computer?.level, undefined, 'failed save must roll back in-memory level')
  assert.equal(Object.keys(rt.computerLive().asks).length, 1, 'card remains pending after failed save')
  rt.save = realSave

  // 2) Concurrent answers while a Full access save is in flight return false instead of racing.
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  rt.save = async (options) => { await saveGate; return realSave(options) }
  const firstFull = rt.computerEndpoint('app-answer', { id: ask1.id, answer: 'full' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask1.id, answer: 'full' }), false)
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask1.id, answer: 'deny' }), false)
  releaseSave()
  assert.equal(await firstFull, true)
  assert.equal(await pending1, 'allowed')
  assert.equal(rt.botOf('w1').computer?.level, 'full')
  rt.save = realSave

  // 3) Abort during in-flight Full access save restores the previous level and returns false.
  await rt.computerEndpoint('set-level', { botId: 'w1', level: 'background' })
  const ac = new AbortController()
  const pending2 = gate({ name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-abort', signal: ac.signal }, async () => 'allowed')
  await new Promise(resolve => setImmediate(resolve))
  const ask2 = Object.values(rt.computerLive().asks)[0]
  let releaseAbortSave
  const abortSaveGate = new Promise(resolve => { releaseAbortSave = resolve })
  let calls = 0
  rt.save = async (options) => {
    calls++
    if (calls === 1) await abortSaveGate
    return realSave(options)
  }
  const abortingFull = rt.computerEndpoint('app-answer', { id: ask2.id, answer: 'full' })
  await new Promise(resolve => setImmediate(resolve))
  ac.abort()
  releaseAbortSave()
  assert.equal(await abortingFull, false)
  assert.equal((await pending2).kind, 'deny')
  assert.equal(rt.botOf('w1').computer?.level, undefined, 'aborted Full access must restore previous level')
  rt.save = realSave
})
