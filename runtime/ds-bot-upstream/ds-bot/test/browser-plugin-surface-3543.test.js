import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime, defineBrowserProvider } from '../index.js'
import { appBrowserEndpoint, canControlAppPane, hostCanControlAppPane } from '../src/host/browser-plugins.js'
import { browserPaneMode, isExternalBrowserPlugin } from '../src/client/browser-plugin-mode.js'
import { browserMetaFor } from '../src/client/plugin-marks.js'
import { fakeContext } from './fake-ctx.js'

const TEAM_STATE = {
  version: 1,
  mainBotIds: ['bot-1'],
  bots: {
    'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] },
  },
  rooms: {},
}

async function startRealContract({ config = {}, services = {}, profileName = 'desktop' } = {}) {
  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-3543-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM_STATE))

  const fake = fakeContext({ services })
  let route
  const origRegister = fake.connection.fetch.register
  fake.connection.fetch.register = (options) => {
    route = options
    return origRegister(options)
  }
  root.provide('profileContext', { name: profileName })
  for (const key of [
    'connection', 'sessions', 'sessionController', 'sessionManager', 'agents',
    'llm', 'credentials', 'settings', 'approval', 'workspace', 'commands',
    'skills', 'attachments', 'logger',
  ]) {
    if (!root.get(key) && fake[key]) root.provide(key, fake[key])
  }
  for (const [key, value] of Object.entries(services)) {
    if (!root.get(key)) root.provide(key, value)
  }

  const rt = createRuntime(root, {
    home,
    pluginFetch: async () => { throw new Error('offline in test') },
    ...config,
  })
  await rt.load()

  let injectedCtx
  await root.plugin({
    name: 'test-3543-agent-scope',
    inject: ['tools', 'systemPrompt'],
    apply(c) { injectedCtx = c },
  }).await()

  const agent = { id: 'bot-1', session: { id: 'bot-1', header: { id: 'bot-1' } } }
  const scope = createScope(injectedCtx, agent)
  agent.ctx = scope.ctx
  rt.hideBotUnusedTools(agent)

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const toolNames = () => root.tools.schemas(agent).map(schema => schema.name)

  const stop = async () => {
    scope.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { root, rt, agent, call, toolNames, stop }
}

test('DSH Desktop plugin mode: builtin interactive Playwright reports external window and hides read_browser/open_browser while readonly stays intact (#3543)', async (t) => {
  const prevApp = process.env.DS_BOT_APP
  const prevSend = process.send
  delete process.env.DS_BOT_APP
  // Simulate DSH Desktop host process (even if Electron forked it with Node IPC, DS_BOT_APP !== '1').
  process.send = () => true
  t.after(() => {
    if (prevApp === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prevApp
    process.send = prevSend
  })

  const { root, rt, call, toolNames, stop } = await startRealContract()
  t.after(stop)

  // 1. Default Bot Browser launches an independent Chromium window in plugin mode (external window),
  // while switching to builtin:readonly keeps DSH Desktop sidebar read_browser/open_browser working untouched.
  assert.equal(rt.browserEnabled, true, 'DSH Desktop profile still enables the sidebar browser channel')
  let summary = rt.pluginsSummary()
  assert.equal(summary.slots.browser.active, 'builtin:bot-browser')
  assert.equal(summary.slots.browser.controlsPane, false)
  assert.equal(summary.slots.browser.windowMode, 'external')
  assert.equal(toolNames().includes('read_browser'), false)
  assert.equal(toolNames().includes('open_browser'), false)
  assert.equal(toolNames().includes('browser_open'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), true)

  // 2. Both builtin:bot-browser and legacy Playwright built-in aliases resolve to builtin:bot-browser
  // and report external window in plugin mode.
  for (const id of ['builtin:bot-browser', 'builtin:script', 'builtin:refs', 'builtin:task']) {
    const switched = await call('plugins-slot-set', { slot: 'browser', id })
    assert.equal(switched.ok, true)
    assert.equal(switched.value.slots.browser.active, 'builtin:bot-browser')
    assert.equal(switched.value.slots.browser.controlsPane, false, `${id} cannot control DSH Desktop sidebar pane`)
    assert.equal(switched.value.slots.browser.windowMode, 'external', `${id} must report external window in plugin mode`)

    const item = switched.value.plugins.find(plugin => plugin.id === 'builtin:bot-browser')
    assert.ok(item)
    assert.equal(item.controlsPane, false)
    assert.equal(item.windowMode, 'external')

    // Client classification automatically shows External window without locale changes.
    assert.equal(isExternalBrowserPlugin(item), true)
    assert.equal(browserMetaFor(item).traits[0], 'External window')
    const paneMode = browserPaneMode(switched.value.slots.browser)
    assert.equal(paneMode.controlsPane, false)
    assert.equal(paneMode.windowMode, 'external')
    assert.equal(paneMode.isExternal, true)
    assert.equal(paneMode.showTakeover, false)

    // Summary and registered provider metadata stay aligned with the same truth.
    summary = rt.pluginsSummary()
    assert.equal(summary.slots.browser.controlsPane, false)
    assert.equal(summary.slots.browser.windowMode, 'external')
    const listedProvider = root.get('dsBotBrowser').listProviders().find(provider => provider.id === 'builtin:bot-browser')
    assert.equal(listedProvider?.controlsPane, false)

    // Real DSH ToolsService must hide read_browser/open_browser while exposing Bot Browser tools.
    const rules = rt.pluginDeniedRules('bot-1')
    assert.equal(rules.exact.includes('read_browser'), true)
    assert.equal(rules.scopedDenied.has('read_browser'), true)
    assert.equal(rules.exact.includes('open_browser'), true)
    assert.equal(rules.scopedDenied.has('open_browser'), true)
    assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), true)
    assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), true)
    assert.equal(toolNames().includes('read_browser'), false, `${id} must not expose misleading read_browser in plugin mode`)
    assert.equal(toolNames().includes('open_browser'), false, `${id} must not expose open_browser in plugin mode`)
    assert.equal(toolNames().includes('browser_open'), true, `${id} must still expose browser_open`)
  }

  // 3. Switching back to builtin:readonly restores read_browser/open_browser in the sidebar panel.
  const back = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })
  assert.equal(back.ok, true)
  assert.equal(back.value.slots.browser.controlsPane, false)
  assert.equal(back.value.slots.browser.windowMode, 'readonly')
  assert.equal(toolNames().includes('read_browser'), true)
  assert.equal(toolNames().includes('open_browser'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
})

test('DS_BOT_APP=1 without process.send IPC still treats builtin Playwright as external window (#3543)', async (t) => {
  const prevApp = process.env.DS_BOT_APP
  const prevSend = process.send
  process.env.DS_BOT_APP = '1'
  process.send = undefined
  t.after(() => {
    if (prevApp === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prevApp
    process.send = prevSend
  })

  const { rt, call, toolNames, stop } = await startRealContract()
  t.after(stop)

  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:script' })
  assert.equal(switched.ok, true)
  assert.equal(switched.value.slots.browser.controlsPane, false)
  assert.equal(switched.value.slots.browser.windowMode, 'external')
  assert.equal(toolNames().includes('read_browser'), false)
  assert.equal(toolNames().includes('open_browser'), false)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), true)
})

test('standalone DS Bot desktop app (DS_BOT_APP=1 + process.send) preserves controlsPane=true, windowMode=pane, and sidebar tools (#3543)', async (t) => {
  const prevApp = process.env.DS_BOT_APP
  const prevSend = process.send
  process.env.DS_BOT_APP = '1'
  process.send = () => true
  t.after(() => {
    if (prevApp === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prevApp
    process.send = prevSend
  })

  const { rt, call, toolNames, stop } = await startRealContract()
  t.after(stop)

  let observedConnectCdp
  rt.plugins.registerNative(defineBrowserProvider({
    id: 'provider:probe-cdp',
    name: 'Probe CDP',
    controlsPane: true,
    mount(host) {
      observedConnectCdp = host.connectCdp
      return { dispose() {} }
    },
  }))

  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:bot-browser' })
  assert.equal(switched.ok, true)
  assert.equal(switched.value.slots.browser.controlsPane, true)
  assert.equal(switched.value.slots.browser.windowMode, 'pane')

  const item = switched.value.plugins.find(plugin => plugin.id === 'builtin:bot-browser')
  assert.equal(item.controlsPane, true)
  assert.equal(item.windowMode, 'pane')
  assert.equal(isExternalBrowserPlugin(item), false)
  assert.equal(browserMetaFor(item).traits[0], 'Sidebar browser')
  const paneMode = browserPaneMode(switched.value.slots.browser)
  assert.equal(paneMode.controlsPane, true)
  assert.equal(paneMode.windowMode, 'pane')
  assert.equal(paneMode.isExternal, false)
  assert.equal(paneMode.showTakeover, true)

  assert.equal(toolNames().includes('read_browser'), true)
  assert.equal(toolNames().includes('open_browser'), true)
  assert.equal(toolNames().includes('browser_open'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)

  // Slot context connectCdp shares the exact same app-pane capability check.
  const probe = await call('plugins-slot-set', { slot: 'browser', id: 'provider:probe-cdp' })
  assert.equal(probe.ok, true)
  assert.equal(typeof observedConnectCdp, 'function')
  assert.equal(probe.value.slots.browser.controlsPane, true)
  assert.equal(probe.value.slots.browser.windowMode, 'pane')
})

test('plugin mode also keeps native defineBrowserProvider(toolDefs) honest when app CDP relay is absent (#3543)', async (t) => {
  const prevApp = process.env.DS_BOT_APP
  const prevSend = process.send
  delete process.env.DS_BOT_APP
  process.send = undefined
  t.after(() => {
    if (prevApp === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prevApp
    process.send = prevSend
  })

  const { rt, call, toolNames, stop } = await startRealContract()
  t.after(stop)

  let observedConnectCdp = 'unset'
  const paneProvider = defineBrowserProvider({
    id: 'provider:default-tools',
    name: 'Default Tools Provider',
    toolDefs: [{ name: 'provider_open', description: 'Open', parameters: {}, execute: async () => 'ok' }],
  })
  const cdpProbe = defineBrowserProvider({
    id: 'provider:cdp-probe-off',
    name: 'CDP Probe Off',
    controlsPane: true,
    mount(host) {
      observedConnectCdp = host.connectCdp
      return { dispose() {} }
    },
  })
  // SDK descriptor declares capability (`controlsPane: true`), while runtime surface stays honest in plugin mode.
  assert.equal(paneProvider.controlsPane, true)
  rt.plugins.registerNative(paneProvider)
  rt.plugins.registerNative(cdpProbe)

  const defaultRes = await call('plugins-slot-set', { slot: 'browser', id: 'provider:default-tools' })
  assert.equal(defaultRes.ok, true)
  assert.equal(defaultRes.value.slots.browser.controlsPane, false)
  assert.equal(defaultRes.value.slots.browser.windowMode, 'external')
  assert.equal(toolNames().includes('read_browser'), false)
  assert.equal(toolNames().includes('open_browser'), false)
  assert.equal(toolNames().includes('provider_open'), true)

  const probeRes = await call('plugins-slot-set', { slot: 'browser', id: 'provider:cdp-probe-off' })
  assert.equal(probeRes.ok, true)
  assert.equal(observedConnectCdp, undefined)
  assert.equal(probeRes.value.slots.browser.controlsPane, false)
  assert.equal(probeRes.value.slots.browser.windowMode, 'external')

  // Cordis services (`dsBotBrowser.listProviders()` and `dsBotPlugins.listPlugins()`) must project
  // runtime surface metadata through the same `browserSurfaceFor` truth as views/summaries.
  const listedProviders = rt.ctx.get('dsBotBrowser').listProviders()
  for (const id of ['provider:default-tools', 'provider:cdp-probe-off', 'builtin:bot-browser']) {
    const entry = listedProviders.find(p => p.id === id)
    assert.ok(entry, `expected ${id} in dsBotBrowser.listProviders()`)
    assert.equal(entry.controlsPane, false, `${id} controlsPane must be false in plugin mode`)
    assert.equal(entry.windowMode, 'external', `${id} windowMode must be external in plugin mode`)
  }
  const listedPlugins = rt.ctx.get('dsBotPlugins').listPlugins()
  const nativeMeta = listedPlugins.find(p => p.id === 'provider:default-tools')
  assert.equal(nativeMeta?.controlsPane, false)
  assert.equal(nativeMeta?.windowMode, 'external')
})

test('canControlAppPane truth table, DI overrides, null IPC/env handling, and appBrowserEndpoint safety (#3543)', async (t) => {
  const send = () => true
  assert.equal(canControlAppPane({ env: { DS_BOT_APP: '1' }, ipc: { send } }), true)
  assert.equal(canControlAppPane({ env: {}, ipc: { send } }), false)
  assert.equal(canControlAppPane({ env: { DS_BOT_APP: '0' }, ipc: { send } }), false)
  assert.equal(canControlAppPane({ env: { DS_BOT_APP: '1' }, ipc: {} }), false)
  assert.equal(canControlAppPane({ env: {}, ipc: {} }), false)
  assert.equal(hostCanControlAppPane({ config: { browserPaneEnv: { DS_BOT_APP: '1' }, browserPaneIpc: { send } } }), true)
  assert.equal(hostCanControlAppPane({ config: { browserPaneEnv: {}, browserPaneIpc: { send } } }), false)
  // Explicit null DI overrides must stay false instead of falling back to global process/process.env.
  assert.equal(hostCanControlAppPane({ config: { browserPaneEnv: { DS_BOT_APP: '1' }, browserPaneIpc: null } }), false)
  assert.equal(hostCanControlAppPane({ config: { browserPaneEnv: null, browserPaneIpc: { send } } }), false)

  // appBrowserEndpoint rejects cleanly when IPC lacks on/off or when send() throws synchronously,
  // without leaking listeners or dangling timers.
  assert.throws(() => appBrowserEndpoint('bot-1', [], { send() {} }), /relay is unavailable/i)
  const failingIpc = new EventEmitter()
  failingIpc.send = () => { throw new Error('ERR_IPC_CHANNEL_CLOSED') }
  await assert.rejects(() => appBrowserEndpoint('bot-1', [], failingIpc), /ERR_IPC_CHANNEL_CLOSED/)
  assert.equal(failingIpc.listenerCount('message'), 0)

  // Plugin mode with injected browserPluginApi via pure DI (no global env/IPC mutation).
  const injectedApi = {
    id: 'injected',
    tools: [{ name: 'browser_injected_go', description: 'Go', parameters: {}, execute: async () => 'ok' }],
  }
  const pluginHost = await startRealContract({
    config: {
      browserPluginApi: injectedApi,
      browserPaneEnv: {},
      browserPaneIpc: {},
    },
  })
  t.after(pluginHost.stop)
  assert.equal(pluginHost.rt.pluginsSummary().slots.browser.active, 'builtin:injected')
  assert.equal(pluginHost.rt.pluginsSummary().slots.browser.controlsPane, false)
  assert.equal(pluginHost.rt.pluginsSummary().slots.browser.windowMode, 'external')
  assert.equal(pluginHost.toolNames().includes('read_browser'), false)
  assert.equal(pluginHost.toolNames().includes('open_browser'), false)
  assert.equal(pluginHost.toolNames().includes('browser_injected_go'), true)

  // Standalone desktop app via injected DI IPC relay: connectCdp actually uses that IPC channel.
  const fakeIpc = new EventEmitter()
  const sent = []
  fakeIpc.send = (message, callback) => {
    sent.push(message)
    callback?.()
    queueMicrotask(() => fakeIpc.emit('message', {
      type: 'ds-bot:browser-endpoint-response',
      id: message.id,
      url: 'ws://127.0.0.1:9222/devtools/browser/test',
    }))
    return true
  }
  const appHost = await startRealContract({
    config: {
      browserPluginApi: injectedApi,
      browserPaneEnv: { DS_BOT_APP: '1' },
      browserPaneIpc: fakeIpc,
    },
  })
  t.after(appHost.stop)
  assert.equal(appHost.rt.pluginsSummary().slots.browser.active, 'builtin:injected')
  assert.equal(appHost.rt.pluginsSummary().slots.browser.controlsPane, true)
  assert.equal(appHost.rt.pluginsSummary().slots.browser.windowMode, 'pane')
  assert.equal(appHost.toolNames().includes('read_browser'), true)
  assert.equal(appHost.toolNames().includes('open_browser'), true)

  let cdpFn
  appHost.rt.plugins.registerNative(defineBrowserProvider({
    id: 'provider:di-ipc-check',
    name: 'DI IPC Check',
    controlsPane: true,
    mount(host) {
      cdpFn = host.connectCdp
      return { dispose() {} }
    },
  }))
  const res = await appHost.call('plugins-slot-set', { slot: 'browser', id: 'provider:di-ipc-check' })
  assert.equal(res.ok, true)
  assert.equal(typeof cdpFn, 'function')
  const endpointUrl = await cdpFn('bot-1', ['/work'])
  assert.equal(endpointUrl, 'ws://127.0.0.1:9222/devtools/browser/test')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'ds-bot:browser-endpoint')
  assert.equal(sent[0].botId, 'bot-1')
})

test('plugin mode tool guard refuses stale read_browser invocation instead of claiming browser panel is not open (#3543)', async (t) => {
  const { root, agent, call, stop } = await startRealContract({
    config: { browserPaneEnv: {}, browserPaneIpc: {} },
  })
  t.after(stop)

  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:script' })
  assert.equal(switched.ok, true)

  const batch = await root.tools.execute({
    agent,
    signal: new AbortController().signal,
    calls: [{ id: 'call-read', name: 'read_browser', arguments: {} }],
  })
  const text = JSON.stringify(batch.results ?? batch)
  assert.doesNotMatch(text, /Your browser panel is not open/i)
  assert.match(text, /disabled for this Bot|not found|not registered|unknown tool/i)
})
