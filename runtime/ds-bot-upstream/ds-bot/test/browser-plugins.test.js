import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { apply, createRuntime } from '../index.js'
import { defaultBrowserHeadless } from '../src/host/browser-plugins.js'
import { gateScope } from '../src/host/browser/gate.js'
import { createSession } from '../src/host/browser/session.js'
import { appBrowserEndpoint } from '../src/host/browser-plugins.js'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { systemPrompt as refsPrompt, toolDefs as refsTools } from '../src/host/browser/refs.js'
import { fakeApproval, fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotId: 'm1',
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', lab: 'deepseek', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: '写作', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

let rt
function start(config, { services = {}, team = TEAM } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-browser-plugin-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home, ...config })
  return {
    ctx,
    rt,
    call: async (endpoint, payload) => {
      const response = await route.fetch(new Request('http://localhost/api/bot', {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload }),
      }))
      return response.json()
    },
    stop: () => {
      rmSync(home, { recursive: true, force: true })
    },
  }
}

const WRITE_ACTION = {
  kind: 'post',
  label: 'Publish update',
  origin: 'https://shop.example.com',
  host: 'shop.example.com',
}

for (const event of ['close', 'disconnected']) {
  test(`browser cache relaunches after ${event}`, async () => {
    const tools = new Map()
    const entries = []
    let cleanup
    mountBrowserPlugin({
      on() {},
      effect(create) { cleanup = create() },
      tools: { register(tool) { tools.set(tool.name, tool) } },
    }, {
      toolDefs: [{ name: 'open', needsBrowser: true, execute: (_, { session }) => session.open('https://example.test/') }],
      defineTool: value => value,
      keyOf: async () => 'b2',
      profileRoot: '/unused',
      openSession: async () => {
        const entry = fakeBrowserPage()
        const browser = new EventEmitter()
        browser.close = async () => {}
        entries.push({ ...entry, browser })
        return createSession({ ...entry, browser })
      },
    })
    const call = () => tools.get('open').execute({}, browserExec())
    try {
      await call()
      await entries[0].page.close()
      const emitter = event === 'close' ? entries[0].context : entries[0].browser
      emitter.emit(event)
      await Promise.all([call(), call()])
      assert.equal(entries.length, 2)
      emitter.emit(event)
      await call()
      assert.equal(entries.length, 2, 'late events must not evict a replacement')
    } finally { await cleanup() }
  })
}

test('opening with no tabs creates a page and propagates new-page failures', async () => {
  const { context, page } = fakeBrowserPage()
  const session = createSession({ context, page })
  await page.close()
  context.newPage = async () => { throw new Error('cannot create page') }
  await assert.rejects(session.open('https://example.test/'), /cannot create page/)
  const next = fakeBrowserPage().page
  context.newPage = async () => next
  context.pages = () => [next]
  await assert.doesNotReject(session.open('https://example.test/'))
})

function browserWriter() {
  let runs = 0
  let action = WRITE_ACTION
  return {
    runs: () => runs,
    setAction: value => { action = value },
    plugin: {
      id: 'refs',
      tools: [{
        name: 'browser_write',
        needsBrowser: false,
        async execute() {
          await gateScope.getStore()?.(action)
          runs += 1
          return 'written'
        },
      }],
    },
  }
}

const permissionService = defaultPreset => ({
  catalog: () => ({ options: [], defaultPreset }),
})

function browserExec(botId = 'b2', sessionId = botId) {
  return {
    name: 'browser_write',
    callId: 'call-1',
    signal: new AbortController().signal,
    agent: { id: botId, session: { header: { id: sessionId } } },
  }
}

// A Playwright page/context pair with just enough surface for one click, so the
// plugin's real session code runs against it instead of a live browser.
function fakeBrowserPage({ onClick } = {}) {
  const page = new EventEmitter()
  let closed = false
  Object.assign(page, {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => 'https://reports.example.test/export',
    title: async () => 'Reports',
    ariaSnapshot: async () => '- button "Export CSV" [ref=e1]',
    waitForLoadState: async () => {},
    goto: async () => {},
    locator: () => ({
      count: async () => 1,
      evaluate: async () => null,
      click: async () => onClick?.(page),
      fill: async () => {},
      press: async () => {},
      selectOption: async () => {},
    }),
    keyboard: { press: async () => {} },
    close: async () => { closed = true; page.emit('close') },
  })
  const context = new EventEmitter()
  context.pages = () => [page]
  context.cookies = async () => []
  context.close = async () => { await page.close() }
  return { page, context }
}

test('app browser endpoint carries download roots for the Bot resolved from the exec', async () => {
  const originalSend = process.send
  const roots = ['/workspace/b2', '/workspace']
  let request
  const tools = new Map()
  let cleanup
  process.send = (message, callback) => {
    request = message
    callback?.()
    queueMicrotask(() => process.emit('message', {
      type: 'ds-bot:browser-endpoint-response',
      id: message.id,
      url: 'ws://127.0.0.1:1234/devtools/browser/token',
    }))
    return true
  }
  try {
    mountBrowserPlugin({
      on() {},
      effect(create) { cleanup = create() },
      tools: { register(tool) { tools.set(tool.name, tool) } },
    }, {
      toolDefs: [{ name: 'browser_open', needsBrowser: true, execute: () => 'opened' }],
      defineTool: value => value,
      keyOf: async exec => exec.agent.id,
      profileRoot: '/profiles',
      downloadRoot: '/legacy-downloads',
      downloadRoots: async botId => {
        assert.equal(botId, 'b2')
        return roots
      },
      uploadRoots: async botId => {
        assert.equal(botId, 'b2')
        return roots
      },
      headless: true,
      connect: appBrowserEndpoint,
      openSession: async options => {
        assert.equal(options.botId, 'b2')
        assert.equal(await options.downloadDir(), roots[0])
        assert.deepEqual(await options.uploadRoots(), roots)
        await options.connect(options.botId)
        return { close: async () => {} }
      },
    })
    const result = await tools.get('browser_open').execute({ botId: 'other' }, { agent: { id: 'b2' } })
    assert.deepEqual(request, {
      type: 'ds-bot:browser-endpoint',
      id: request.id,
      botId: 'b2',
      downloadRoots: roots,
    })
    assert.equal(result, 'opened')
  } finally {
    await cleanup?.()
    process.send = originalSend
  }
})

// The download grace travels mount → openSession → createSession. A fake opener
// pins the first link; the config test below pins the whole chain.
test('the mount passes its download grace to the injected session opener', async () => {
  let opened
  const tools = new Map()
  let cleanup
  mountBrowserPlugin({
    on() {},
    effect(create) { cleanup = create() },
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }, {
    toolDefs: [{ name: 'browser_probe', needsBrowser: true, execute: () => 'ok' }],
    defineTool: value => value,
    keyOf: async () => 'b2',
    profileRoot: '/profiles',
    headless: true,
    downloadGraceMs: 1234,
    openSession: async options => {
      opened = options
      return { close: async () => {} }
    },
  })
  try {
    assert.equal(await tools.get('browser_probe').execute({}, { agent: { id: 'b2' } }), 'ok')
    assert.equal(opened.downloadGraceMs, 1234)
  } finally {
    await cleanup?.()
  }
})

// The whole config path, not just createSession's own argument: config → install
// → mount → openBotBrowser → createSession. The configured 20 ms grace is far below
// the 300 ms default, so a download that starts 200 ms after the click must find the
// batch closed: it is canceled and named in the next snapshot. Were the setting
// dropped, the default 300 ms window is still open at 200 ms and the download is
// captured (and its approval path entered) instead.
test('browserDownloadGraceMs from the config reaches the browser session', async (t) => {
  let saved = false
  let canceled = 0
  let resolveCanceled
  const wasCanceled = new Promise(resolve => { resolveCanceled = resolve })
  const incoming = {
    suggestedFilename: () => 'report.csv',
    url: () => 'https://reports.example.test/report.csv',
    async saveAs() { saved = true },
    async cancel() { canceled += 1; resolveCanceled() },
    async delete() {},
  }
  let timer
  let clock = false
  const clicked = Promise.withResolvers()
  const { context } = fakeBrowserPage({
    onClick: page => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
      clock = true
      timer = setTimeout(() => page.emit('download', incoming), 200)
      clicked.resolve()
    },
  })
  const key = Symbol.for('ds-bot.test.browser-context')
  globalThis[key] = context
  const stub = mkdtempSync(join(tmpdir(), 'ds-bot-playwright-stub-'))
  writeFileSync(join(stub, 'fake-playwright.mjs'), [
    'export const chromium = {',
    "  launchPersistentContext: async () => globalThis[Symbol.for('ds-bot.test.browser-context')],",
    '}',
    '',
  ].join('\n'))
  const { ctx, rt: runtime, stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: {
      id: 'probe',
      tools: [{
        name: 'browser_probe',
        needsBrowser: true,
        async execute(args, { session }) {
          const click = await session.click('e1')
          return { click, session }
        },
      }],
    },
    browserDownloadGraceMs: 20,
    playwrightUrl: pathToFileURL(join(stub, 'fake-playwright.mjs')).href,
  })
  // The team folder is read lazily when the browser opens; the fake context only
  // exposes services through get(), so give it the registry teamFolder() reads.
  ctx.workspaceRegistry = { get: () => ({ path: join(stub, 'workspace') }) }
  t.after(async () => {
    if (clock) {
      t.mock.timers.tick(300)
      await new Promise(setImmediate)
      clearTimeout(timer)
      t.mock.timers.reset()
    }
    await ctx.dispose()
    stop()
    delete globalThis[key]
    rmSync(stub, { recursive: true, force: true })
  })
  const tool = runtime.teamTools.find(entry => entry.name === 'browser_probe')
  let finished = false
  const action = tool.execute({}, browserExec()).then(result => { finished = true; return result })
  action.catch(() => {})
  await clicked.promise
  await new Promise(setImmediate)
  t.mock.timers.tick(150)
  await new Promise(setImmediate)
  t.mock.timers.tick(0)
  await new Promise(setImmediate)
  assert.equal(finished, true, 'the configured grace elapsed during the click settle')
  const result = await action
  assert.equal(typeof result.click, 'string')
  assert.doesNotMatch(result.click, /Download "report\.csv"/, 'the click did not wait for the late download')
  t.mock.timers.tick(50)
  await wasCanceled
  assert.equal(saved, false, 'the late download was not saved')
  assert.equal(canceled, 1)
  const snapshot = await result.session.snapshotText()
  assert.match(snapshot, /Download "report.csv".*after its browser action finished and was canceled/i)
})

test('concurrent first browser calls share opening and relay connection', async () => {
  const tools = new Map()
  let cleanup
  let releaseOpen
  const waitForOpen = new Promise(resolve => { releaseOpen = resolve })
  let openCalls = 0
  let connectCalls = 0
  let rootsCalls = 0
  mountBrowserPlugin({
    on() {},
    effect(create) { cleanup = create() },
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }, {
    toolDefs: [{ name: 'browser_open', needsBrowser: true, execute: () => 'opened' }],
    defineTool: value => value,
    keyOf: async () => 'b2',
    profileRoot: '/profiles',
    downloadRoots: async () => {
      rootsCalls += 1
      return ['/workspace/b2', '/workspace']
    },
    headless: true,
    connect: async () => {
      connectCalls += 1
      return 'ws://127.0.0.1:1234/devtools/browser/token'
    },
    openSession: async options => {
      openCalls += 1
      await options.connect(options.botId)
      await waitForOpen
      return { close: async () => {} }
    },
  })

  const execute = () => tools.get('browser_open').execute({}, { agent: { id: 'b2' } })
  const first = execute()
  const second = execute()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(openCalls, 1)
  assert.equal(connectCalls, 1)
  assert.equal(rootsCalls, 1)

  releaseOpen()
  assert.deepEqual(await Promise.all([first, second]), ['opened', 'opened'])
  await cleanup?.()
})

test('browser calls for one Bot keep their approval scopes in order while other Bots can proceed', async () => {
  const tools = new Map()
  const started = []
  const approved = []
  let releaseFirst
  const firstPending = new Promise(resolve => { releaseFirst = resolve })
  mountBrowserPlugin({
    effect() {},
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }, {
    toolDefs: [{
      name: 'browser_download',
      needsBrowser: true,
      async execute({ label }) {
        started.push(label)
        if (label === 'first') await firstPending
        await gateScope.getStore()({ kind: 'download', label })
        return label
      },
    }],
    defineTool: value => value,
    keyOf: async exec => exec.botId,
    profileRoot: '/profiles',
    headless: true,
    openSession: async () => ({ close: async () => {} }),
    authorize: async (exec, botId, action) => approved.push([exec.callId, botId, action.label]),
  })
  const execute = (botId, label) => tools.get('browser_download').execute({ label }, { botId, callId: label })
  const first = execute('b1', 'first')
  const second = execute('b1', 'second')
  const other = execute('b2', 'other')
  await new Promise(resolve => setImmediate(resolve))
  try {
    assert.deepEqual(started, ['first', 'other'])
    assert.equal(await other, 'other')
  } finally {
    releaseFirst()
    await Promise.all([first, second, other])
  }
  assert.deepEqual(approved, [
    ['other', 'b2', 'other'],
    ['first', 'b1', 'first'],
    ['second', 'b1', 'second'],
  ])
})

test('user takeover while opening closes the session once it resolves', async () => {
  const tools = new Map()
  let cleanup
  let publishHold
  let startedOpening
  let releaseOpen
  let resolveClosed
  let closeCalls = 0
  const openingStarted = new Promise(resolve => { startedOpening = resolve })
  const waitForOpen = new Promise(resolve => { releaseOpen = resolve })
  const closed = new Promise(resolve => { resolveClosed = resolve })
  let hold = null
  mountBrowserPlugin({
    on() {},
    effect(create) { cleanup = create() },
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }, {
    toolDefs: [{ name: 'browser_open', needsBrowser: true, execute: () => 'opened' }],
    defineTool: value => value,
    keyOf: async () => 'b2',
    profileRoot: '/profiles',
    headless: true,
    getHold: () => hold,
    subscribeHolds: listener => {
      publishHold = listener
      return () => {}
    },
    openSession: () => {
      startedOpening()
      return waitForOpen
    },
  })

  const opening = tools.get('browser_open').execute({}, { agent: { id: 'b2' } })
  await openingStarted
  hold = { by: 'user' }
  publishHold('b2', hold)
  releaseOpen({ close: async () => { closeCalls += 1; resolveClosed() } })
  await assert.rejects(opening, /The user has taken over this browser/)
  await closed
  assert.equal(closeCalls, 1)
  await cleanup?.()
})

test('user takeover refuses a browser call before opening or connecting', async () => {
  const tools = new Map()
  let openCalls = 0
  let connectCalls = 0
  mountBrowserPlugin({
    on() {},
    effect() {},
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }, {
    toolDefs: [{ name: 'browser_open', needsBrowser: true, execute: () => 'opened' }],
    defineTool: value => value,
    keyOf: async () => 'b2',
    profileRoot: '/profiles',
    headless: true,
    getHold: () => ({ by: 'user' }),
    connect: async () => {
      connectCalls += 1
      return 'ws://127.0.0.1:1234/devtools/browser/token'
    },
    openSession: async () => {
      openCalls += 1
      return { close: async () => {} }
    },
  })

  await assert.rejects(
    tools.get('browser_open').execute({}, { agent: { id: 'b2' } }),
    /The user has taken over this browser/,
  )
  assert.equal(openCalls, 0)
  assert.equal(connectCalls, 0)
})

test('Bot Browser is mounted by default; readonly config disables interactive tools', (t) => {
  const { ctx, stop } = start({})
  t.after(stop)
  assert.equal(ctx.calls.includes('effect ds-bot: browser plugin'), true)
  assert.equal(rt.teamTools.some(d => d.name === 'browser_open'), true)
  assert.equal(rt.teamTools.some(d => d.name === 'browser_click'), true)
  assert.equal(rt.teamTools.some(d => d.name === 'browser_exec'), false)
  assert.equal(rt.teamTools.some(d => d.name === 'browser_task'), false)

  const ro = start({ browserPlugin: false })
  t.after(ro.stop)
  assert.equal(ro.ctx.calls.includes('effect ds-bot: browser plugin'), false)
  assert.equal(ro.rt.teamTools.some(d => d.name === 'browser_open'), false)
})

test('user browser controls are not exposed as Bot tools', (t) => {
  const { stop } = start({ browser: true, browserPlugin: 'refs' })
  t.after(stop)
  for (const name of ['browser-takeover', 'browser-give-back', 'browser-stop']) {
    assert.equal(rt.teamTools.some(d => d.name === name), false)
  }
})

test('browser-stop cancels the Bot chat, stops its room work, and sets a user hold', async (t) => {
  const { rt, call, stop } = start({ browser: true })
  t.after(stop)
  await rt.load()

  rt.state.rooms.room1 = { id: 'room1', members: ['b2'], sessions: { b2: 'room-session' } }
  rt.state.rooms.room2 = { id: 'room2', members: ['m1'], sessions: { m1: 'other-session' } }
  rt.live.set('b2', { turn: {} })
  rt.live.set('room-session', { turn: {} })
  const cancelled = []
  const stoppedRooms = []
  rt.resolveAgent = async sessionId => ({ cancel: reason => cancelled.push({ sessionId, reason }) })
  rt.stopMemberWork = async (roomId, botId) => { stoppedRooms.push({ roomId, botId }) }

  assert.equal((await call('browser-stop', { botId: 'b2' })).value, true)
  assert.deepEqual(cancelled, [{ sessionId: 'b2', reason: { kind: 'user' } }])
  assert.deepEqual(stoppedRooms, [{ roomId: 'room1', botId: 'b2' }])
  assert.deepEqual(rt.browserChannel.holdOf('b2'), {
    by: 'user', reason: 'stopped', note: 'The user is controlling this browser.',
  })
})

test('browser headless defaults only on Linux without a display', () => {
  assert.equal(defaultBrowserHeadless('linux', { DISPLAY: ':0' }), false)
  assert.equal(defaultBrowserHeadless('linux', {}), true)
  assert.equal(defaultBrowserHeadless('darwin', {}), false)
})

test('browser_task uses the Bot session model route when no test completion is injected', async (t) => {
  const { ctx, stop } = start({
    browserPlugin: 'task',
    browserPluginApi: {
      id: 'task',
      tools: [{
        name: 'browser_task',
        needsBrowser: false,
        async execute(_args, toolCtx) {
          const response = await toolCtx.complete({
            messages: [{ role: 'user', content: 'Read the page.' }],
            tools: [{
              type: 'function',
              function: { name: 'browser_snapshot', description: 'Read page', parameters: { type: 'object' } },
            }],
          })
          return response.choices[0].message.content
        },
      }],
    },
  })
  t.after(stop)
  const requests = []
  ctx.llm = {
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', index: 0, text: 'Session-routed response.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const session = {
    id: 'session-b2',
    header: { id: 'b2' },
    requestHeader: () => ({
      config: { provider: 'mock-provider', model: 'bot-session-model' },
      tools: [{ name: 'session-private-tool', description: '', parameters: {} }],
    }),
  }

  const value = await rt.teamTools.find(d => d.name === 'browser_task').execute({}, {
    agent: { id: 'b2', session },
    signal: new AbortController().signal,
  })

  assert.equal(value, 'Session-routed response.')
  assert.equal(requests[0].model, 'bot-session-model')
  assert.ok(requests[0].sessionId.startsWith('h:browser-task:'))
  assert.notEqual(requests[0].sessionId, 'session-b2')
  assert.deepEqual(requests[0].tools.map(tool => tool.name), ['browser_snapshot'])
})

test('the selected plugin is the same for every Bot, and profiles stay apart', async (t) => {
  const seen = []
  const { ctx, stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: {
      id: 'refs',
      tools: [
        {
          name: 'browser_snapshot',
          description: 'Read the page',
          parameters: {},
          async execute(_args, toolCtx) {
            seen.push(toolCtx.botId)
            return toolCtx.profileDir
          },
        },
      ],
    },
  })
  t.after(stop)
  assert.ok(ctx.calls.includes('effect ds-bot: browser plugin'))
  const tool = rt.teamTools.find(d => d.name === 'browser_snapshot')
  const writer = await tool.execute({}, { agent: { id: 'b2' } })
  const chief = await tool.execute({}, { agent: { id: 'm1' } })
  assert.deepEqual(seen, ['b2', 'm1'])
  assert.ok(writer.endsWith(join('browser-profiles', 'b2')))
  assert.ok(chief.endsWith(join('browser-profiles', 'm1')))
  assert.equal(await tool.execute({}, { agent: { id: 'stranger' } }), 'Only Bots on the team have a browser.')
})

test('an unknown browser plugin is refused', () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-browser-plugin-'))
  try {
    assert.throws(() => createRuntime(fakeContext(), { home, browserPlugin: 'devtools' }), /Choose bot-browser or readonly/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('refs exposes the ARIA snapshot tool contract', () => {
  assert.deepEqual(refsTools.map(tool => tool.name), [
    'browser_open',
    'browser_snapshot',
    'browser_click',
    'browser_upload',
    'browser_type',
    'browser_select',
    'browser_press',
    'browser_tabs',
    'browser_back',
    'browser_screenshot',
    'browser_handoff',
    'browser_resume',
  ])
  assert.equal(refsTools.some(tool => tool.name === 'browser_scroll'), false)
  assert.equal(refsTools.find(tool => tool.name === 'browser_type').parameters.submit.required, undefined)
  assert.equal(refsTools.find(tool => tool.name === 'browser_tabs').parameters.index.required, undefined)
  assert.equal(refsTools.find(tool => tool.name === 'browser_handoff').parameters.note.required, undefined)
  assert.ok(refsPrompt.includes('Posting, uploading, downloading, or deleting may need approval;'))
})

test('browserExecutablePath must be a string when configured', () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-browser-plugin-'))
  try {
    assert.throws(
      () => apply(fakeContext(), { home, browserPlugin: 'refs', browserExecutablePath: 42 }),
      /browserExecutablePath must be a string/,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a matching browser grant allows the write without asking', async (t) => {
  const approval = fakeApproval('rejected')
  const writer = browserWriter()
  const team = structuredClone(TEAM)
  team.bots.b2.browserGrants = [{ site: 'example.com', kinds: ['post'] }]
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { approval, permissionPresets: permissionService('workspace-write') }, team })
  t.after(stop)

  assert.equal(await rt.teamTools.find(d => d.name === 'browser_write').execute({}, browserExec()), 'written')
  assert.equal(writer.runs(), 1)
  assert.equal(approval.requests.length, 0)
})

test('approval is one-shot and each write requests it again', async (t) => {
  const approval = fakeApproval('allowed-once')
  const writer = browserWriter()
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { approval, permissionPresets: permissionService('workspace-write') } })
  t.after(stop)
  const tool = rt.teamTools.find(d => d.name === 'browser_write')

  assert.equal(await tool.execute({}, browserExec()), 'written')
  assert.equal(await tool.execute({}, browserExec()), 'written')
  assert.equal(writer.runs(), 2)
  assert.equal(approval.requests.length, 2)
  assert.match(approval.requests[0].reason, /shop\.example\.com/)
  assert.match(approval.requests[0].reason, /Publish update/)
  assert.equal(approval.requests[0].toolName, 'browser_write')
  assert.equal(approval.requests[0].callId, 'call-1')
  assert.match(approval.requests[0].displayReason.en, /^Let Writer post/)
  assert.match(approval.requests[0].displayReason.zh, /Writer/)
})

test('a rejected approval prevents the write', async (t) => {
  const approval = fakeApproval('rejected')
  const writer = browserWriter()
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { approval, permissionPresets: permissionService('workspace-write') } })
  t.after(stop)

  await assert.rejects(rt.teamTools.find(d => d.name === 'browser_write').execute({}, browserExec()), /Do not try this action again unless the user asks\..*Nothing was done\./)
  assert.equal(writer.runs(), 0)
})

test('browser grants match exact hosts, subdomains, and wildcard sites and kinds', async (t) => {
  const cases = [
    { site: 'example.com', host: 'shop.example.com', kinds: ['post'], allowed: true },
    { site: 'example.com', host: 'badexample.com', kinds: ['post'], allowed: false },
    { site: '*', host: 'unrelated.test', kinds: ['post'], allowed: true },
    { site: 'example.com', host: 'example.com', kinds: ['*'], allowed: true },
  ]
  for (const entry of cases) {
    const approval = fakeApproval('rejected')
    const writer = browserWriter()
    const team = structuredClone(TEAM)
    team.bots.b2.browserGrants = [{ site: entry.site, kinds: entry.kinds }]
    const { stop } = start({
      browserPlugin: 'refs',
      browserPluginApi: writer.plugin,
    }, { services: { approval, permissionPresets: permissionService('workspace-write') }, team })
    t.after(stop)
    const action = { ...WRITE_ACTION, host: entry.host }
    writer.setAction(action)
    const tool = rt.teamTools.find(d => d.name === 'browser_write')
    if (entry.allowed) {
      assert.equal(await tool.execute({}, browserExec()), 'written')
      assert.equal(approval.requests.length, 0)
    } else {
      await assert.rejects(tool.execute({}, browserExec()), /Nothing was done\./)
      assert.equal(approval.requests.length, 1)
    }
    await stop()
  }
})

test('read-only permissions use the ordinary approval path', async (t) => {
  const approval = fakeApproval('allowed-once')
  const writer = browserWriter()
  const team = structuredClone(TEAM)
  team.bots.b2.permission = 'read-only'
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { approval, permissionPresets: permissionService('workspace-write') }, team })
  t.after(stop)
  assert.equal(await rt.teamTools.find(d => d.name === 'browser_write').execute({}, browserExec()), 'written')
  assert.equal(writer.runs(), 1)
  assert.equal(approval.requests.length, 1)
})

test('missing approval service is reported without running the write', async (t) => {
  const writer = browserWriter()
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { permissionPresets: permissionService('workspace-write') } })
  t.after(stop)

  await assert.rejects(rt.teamTools.find(d => d.name === 'browser_write').execute({}, browserExec()), /needs the user's approval.*so nothing was done\./)
  assert.equal(writer.runs(), 0)
})

test('approval cancellation, service failure, and missing Sessions are explicit', async (t) => {
  const cases = [
    {
      approval: fakeApproval('cancelled'),
      exec: browserExec(),
      message: /approval was cancelled\. Nothing was done\./,
    },
    {
      approval: { async request() { throw new Error('service offline') } },
      exec: browserExec(),
      message: /approval service was unavailable\. Nothing was done\./,
    },
    {
      approval: fakeApproval('allowed-once'),
      exec: { name: 'browser_write', agent: { id: 'b2' } },
      message: /needs the user's approval.*no way to ask here, so nothing was done\./,
    },
  ]
  for (const entry of cases) {
    const writer = browserWriter()
    const { stop } = start({
      browserPlugin: 'refs',
      browserPluginApi: writer.plugin,
    }, { services: { approval: entry.approval, permissionPresets: permissionService('workspace-write') } })
    t.after(stop)
    await assert.rejects(rt.teamTools.find(d => d.name === 'browser_write').execute({}, entry.exec), entry.message)
    assert.equal(writer.runs(), 0)
  }
})

test('approval verbs cover every gated action', async (t) => {
  const approval = fakeApproval('allowed-once')
  const writer = browserWriter()
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { approval, permissionPresets: permissionService('workspace-write') } })
  t.after(stop)
  const tool = rt.teamTools.find(d => d.name === 'browser_write')
  for (const [kind, label, verb] of [
    ['post', 'Publish update', 'post'],
    ['upload', 'upload files', 'upload files'],
    ['download', 'download file', 'download a file'],
    ['delete', 'Delete item', 'delete something'],
  ]) {
    writer.setAction({ ...WRITE_ACTION, kind, label })
    assert.equal(await tool.execute({}, browserExec()), 'written')
    assert.match(approval.requests.at(-1).reason, new RegExp(verb))
  }
})

test('payment is refused even with a wildcard grant or full-access preset', async (t) => {
  for (const setup of [
    team => { team.bots.b2.browserGrants = [{ site: '*', kinds: ['*'] }] },
    team => { team.bots.b2.permission = 'danger-full-access' },
  ]) {
    const approval = fakeApproval('allowed-once')
    const writer = browserWriter()
    const team = structuredClone(TEAM)
    setup(team)
    writer.setAction({ ...WRITE_ACTION, kind: 'payment', label: 'Pay now' })
    const { stop } = start({
      browserPlugin: 'refs',
      browserPluginApi: writer.plugin,
    }, { services: { approval, permissionPresets: permissionService('workspace-write') }, team })
    t.after(stop)
    await assert.rejects(
      rt.teamTools.find(d => d.name === 'browser_write').execute({}, browserExec()),
      /call browser_handoff with reason "payment".*Nothing was done\./,
    )
    assert.equal(writer.runs(), 0)
    assert.equal(approval.requests.length, 0)
  }
})

test('expired grants do not authorize a write', async (t) => {
  const approval = fakeApproval('allowed-once')
  const writer = browserWriter()
  const team = structuredClone(TEAM)
  team.bots.b2.browserGrants = [{ site: 'example.com', kinds: ['post'], until: Date.now() - 1 }]
  const { stop } = start({
    browserPlugin: 'refs',
    browserPluginApi: writer.plugin,
  }, { services: { approval, permissionPresets: permissionService('workspace-write') }, team })
  t.after(stop)
  assert.equal(await rt.teamTools.find(d => d.name === 'browser_write').execute({}, browserExec()), 'written')
  assert.equal(writer.runs(), 1)
  assert.equal(approval.requests.length, 1)
})

test('browser grants are user-only, normalized, deduplicated, expiring, and clearable through api/bot', async (t) => {
  const { rt, call, stop } = start({})
  t.after(stop)
  await rt.load()
  await assert.rejects(
    rt.updateBot('b2', { browserGrants: [] }, 'b2'),
    { message: 'Only the user can set what Writer may do in the browser' },
  )
  await assert.rejects(
    rt.updateBot('b2', { browserGrants: [{ site: 'https://example.com/path', kinds: ['post'] }] }),
    /Browser grant site must be \* or a hostname/,
  )
  await assert.rejects(
    rt.updateBot('b2', { browserGrants: [{ site: 'example.com', kinds: ['post', 'unsafe'] }] }),
    /Browser grant kinds must be a non-empty subset/,
  )
  for (const legacy of ['submit', 'purchase']) {
    await assert.rejects(
      rt.updateBot('b2', { browserGrants: [{ site: 'example.com', kinds: [legacy] }] }),
      /Browser grant kinds must be a non-empty subset/,
    )
  }
  for (const until of ['later', Number.NaN, Infinity]) {
    await assert.rejects(
      rt.updateBot('b2', { browserGrants: [{ site: '*', kinds: ['post'], until }] }),
      /future epoch-millisecond timestamp/,
    )
  }
  const expiredGrant = { site: '*', kinds: ['post'], until: Date.now() - 1 }
  const expired = await call('update-bot', { id: 'b2', browserGrants: [expiredGrant] })
  assert.equal(expired.ok, true)
  assert.deepEqual(expired.value.browserGrants, [])
  const freshGrant = { site: 'fresh.example', kinds: ['delete'], until: Date.now() + 60_000 }
  const mixed = await call('update-bot', { id: 'b2', browserGrants: [expiredGrant, freshGrant] })
  assert.equal(mixed.ok, true)
  assert.deepEqual(mixed.value.browserGrants, [
    { site: 'fresh.example', kinds: ['delete'], until: freshGrant.until },
  ])
  await assert.rejects(
    rt.updateBot('b2', { browserGrants: Array.from({ length: 51 }, () => ({ site: '*', kinds: ['*'] })) }),
    /array of at most 50 entries/,
  )
  const saved = await call('update-bot', {
    id: 'b2',
    browserGrants: [
      { site: ' Example.COM ', kinds: ['post', 'upload', 'download', 'delete', 'post'] },
      { site: 'example.com', kinds: ['post', 'upload', 'download', 'delete'], until: Date.now() + 60_000 },
    ],
  })
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.value.browserGrants, [
    { site: 'example.com', kinds: ['delete', 'download', 'post', 'upload'] },
    { site: 'example.com', kinds: ['delete', 'download', 'post', 'upload'], until: saved.value.browserGrants[1].until },
  ])
  const cleared = await call('update-bot', { id: 'b2', browserGrants: null })
  assert.equal(cleared.ok, true)
  assert.equal(Object.hasOwn(cleared.value, 'browserGrants'), false)
})


test('an aborted queued browser call never executes after the earlier call finishes', async () => {
  const tools = new Map()
  const release = Promise.withResolvers()
  const started = []
  mountBrowserPlugin({ effect() {}, tools: { register(tool) { tools.set(tool.name, tool) } } }, {
    toolDefs: [{ name: 'queued', needsBrowser: true, async execute({ label }) { started.push(label); if (label === 'first') await release.promise; return label } }],
    defineTool: value => value, keyOf: async () => 'bot', profileRoot: '/profiles', headless: true,
    openSession: async () => ({ close: async () => {} }),
  })
  const first = tools.get('queued').execute({ label: 'first' }, {})
  const controller = new AbortController()
  const second = tools.get('queued').execute({ label: 'canceled' }, { signal: controller.signal })
  const rejected = assert.rejects(second, /cancel/)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort(new Error('canceled'))
  release.resolve()
  await first
  await rejected
  assert.deepEqual(started, ['first'])
})

test('local browser executable resolver handles system Chrome, Playwright headless shell, and missing binary fallback', async (t) => {
  const { checkLocalBrowserAvailable, resolveBrowserLaunch } = await import('../src/host/browser/executable.js')

  const pwMac = '/cache/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
  const pwMacShell = '/cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell'
  const chromeMac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const edgeWin = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'

  // Headed mode falls back to system Chrome when Playwright full Chromium is absent.
  assert.deepEqual(
    resolveBrowserLaunch({
      headless: false,
      playwrightExecutablePath: pwMac,
      platform: 'darwin',
      exists: p => p === chromeMac,
    }),
    { ok: true, executablePath: chromeMac, headless: false, source: 'system' },
  )

  // Headed mode degrades to headless shell when only Playwright headless shell is installed.
  assert.deepEqual(
    resolveBrowserLaunch({
      headless: false,
      playwrightExecutablePath: pwMac,
      platform: 'darwin',
      exists: p => p === pwMacShell,
    }),
    { ok: true, executablePath: undefined, headless: true, source: 'playwright-headless-shell' },
  )

  // Headless mode prefers Playwright headless shell directly.
  assert.deepEqual(
    resolveBrowserLaunch({
      headless: true,
      playwrightExecutablePath: pwMac,
      platform: 'darwin',
      exists: p => p === pwMacShell || p === chromeMac,
    }),
    { ok: true, executablePath: undefined, headless: true, source: 'playwright' },
  )

  // Headless mode with ONLY full Playwright Chromium installed passes its path explicitly
  // instead of letting Playwright fail looking for a missing headless shell.
  assert.deepEqual(
    resolveBrowserLaunch({
      headless: true,
      playwrightExecutablePath: pwMac,
      platform: 'darwin',
      exists: p => p === pwMac,
    }),
    { ok: true, executablePath: pwMac, headless: true, source: 'playwright-full' },
  )

  // Windows detects installed Edge when Chrome and Playwright binaries are absent.
  assert.deepEqual(
    resolveBrowserLaunch({
      headless: false,
      playwrightExecutablePath: null,
      platform: 'win32',
      env: { 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' },
      exists: p => p === edgeWin,
    }),
    { ok: true, executablePath: edgeWin, headless: false, source: 'system' },
  )

  // Missing binary reports unavailable with actionable guidance.
  const missing = checkLocalBrowserAvailable({
    headless: false,
    platform: 'linux',
    exists: () => false,
    getPlaywrightExecutablePath: () => '/cache/ms-playwright/chromium-1248/chrome-linux/chrome',
  })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /No local Chromium-compatible browser was found/)

  // Runtime with an unresolvable browserExecutablePath and no desktop relay reports
  // Bot Browser unavailable and falls back to Read-only Browser instead of claiming ready.
  const { rt, call, stop } = start({
    browserExecutablePath: join(tmpdir(), 'ds-bot-definitely-missing-chromium-binary'),
  })
  t.after(stop)
  await rt.load()
  assert.equal(rt.teamTools.some(tool => tool.name === 'browser_open'), false)
  const listed = await call('plugins-list', {})
  assert.equal(listed.ok, true)
  assert.equal(listed.value.slots.browser.desired, 'builtin:bot-browser')
  assert.equal(listed.value.slots.browser.active, 'builtin:readonly')
  assert.equal(listed.value.slots.browser.status, 'unavailable')
  assert.match(listed.value.slots.browser.error ?? '', /browserExecutablePath does not exist/)
})

test('browser guard proxy pins verified IPs on upstream HTTP/CONNECT chains, preserves origin Host, fails closed on unresolvable DNS, omits proxy credentials, and attaches to custom playwrightUrl', async (t) => {
  const { createServer, request: httpRequest } = await import('node:http')
  const { connect: netConnect } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')
  const { openBotBrowser } = await import('../src/host/browser/session.js')

  // Real origin HTTP server to verify virtual-host `Host` header survives upstream proxying intact.
  const seenOrigin = []
  const origin = createServer((req, res) => {
    seenOrigin.push({ url: req.url, host: req.headers.host })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('origin-ok')
  })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  const originPort = origin.address().port
  t.after(() => new Promise(resolve => origin.close(resolve)))

  const seenConnect = []
  const seenFallbackHttp = []
  const upstreamSockets = new Set()
  let refuseHttpConnect = false
  const upstream = createServer((req, res) => {
    seenFallbackHttp.push({ url: req.url, host: req.headers.host })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('squid-fallback-ok')
  })
  upstream.on('connect', (req, clientSocket, head) => {
    seenConnect.push({ url: req.url, host: req.headers.host })
    upstreamSockets.add(clientSocket)
    clientSocket.once('close', () => upstreamSockets.delete(clientSocket))
    if (refuseHttpConnect) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const match = req.url.match(/^([^:]+):(\d+)$/)
    if (!match || Number(match[2]) !== originPort) {
      clientSocket.end('HTTP/1.1 200 Connection Established\r\n\r\n')
      return
    }
    const target = netConnect({ host: match[1], port: Number(match[2]) })
    upstreamSockets.add(target)
    target.once('close', () => upstreamSockets.delete(target))
    target.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) target.write(head)
      clientSocket.pipe(target)
      target.pipe(clientSocket)
    })
    target.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => target.destroy())
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  t.after(async () => {
    for (const s of upstreamSockets) s.destroy()
    await new Promise(resolve => upstream.close(resolve))
  })

  const guard = await createBrowserGuardProxy({
    env: {
      HTTP_PROXY: `http://127.0.0.1:${upstreamPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${upstreamPort}`,
    },
    dnsLookup: async (host) => {
      if (host === 'pinned.example') return [{ address: '127.0.0.1', family: 4 }]
      if (host === 'pinned-tls.example') return [{ address: '93.184.216.34', family: 4 }]
      if (host === 'meta.example') return [{ address: '169.254.169.254', family: 4 }]
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  t.after(() => guard.close())

  // No proxy username/password passed into Playwright (prevents origin 401 credential leaks).
  assert.equal(guard.proxy.username, undefined)
  assert.equal(guard.proxy.password, undefined)
  assert.equal(guard.proxy.bypass, '<-loopback>,localhost,.localhost,127.0.0.1,[::1]')
  const guardPort = Number(new URL(guard.proxy.server).port)

  const sendHttp = (targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  const sendConnect = (authority) => new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'CONNECT',
      path: authority,
    })
    req.on('connect', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })

  // Plain HTTP via upstream proxy tunnels to the pinned IP literal (with matching outer Host)
  // AND delivers the exact virtual-host `Host` header unchanged to the origin server.
  const httpRes = await sendHttp(`http://pinned.example:${originPort}/hello?a=1`, `pinned.example:${originPort}`)
  assert.deepEqual(httpRes, { status: 200, body: 'origin-ok' })
  assert.deepEqual(seenConnect, [{ url: `127.0.0.1:${originPort}`, host: `127.0.0.1:${originPort}` }])
  assert.deepEqual(seenOrigin, [{ url: '/hello?a=1', host: `pinned.example:${originPort}` }])

  // CONNECT via upstream proxy pins verified IP literal in both request-target and outer Host header.
  assert.equal(await sendConnect('pinned-tls.example:443'), 200)
  assert.deepEqual(seenConnect, [
    { url: `127.0.0.1:${originPort}`, host: `127.0.0.1:${originPort}` },
    { url: '93.184.216.34:443', host: '93.184.216.34:443' },
  ])

  // Squid-style HTTP proxy that refuses CONNECT on non-SSL ports:
  // - Domain targets fail closed with 502 instead of sending an IP-authority URI that would
  //   make RFC 9112 §3.2.2 proxies overwrite Host and silently hit the wrong virtual host.
  // - IP-literal targets still fall back cleanly to absolute-form HTTP (Host === IP).
  refuseHttpConnect = true
  const squidDomainRes = await sendHttp(`http://pinned.example:${originPort}/squid`, `pinned.example:${originPort}`)
  assert.equal(squidDomainRes.status, 502)
  assert.equal(seenFallbackHttp.length, 0)
  const squidIpRes = await sendHttp(`http://127.0.0.1:${originPort}/squid-ip`, `127.0.0.1:${originPort}`)
  assert.deepEqual(squidIpRes, { status: 200, body: 'squid-fallback-ok' })
  assert.deepEqual(seenFallbackHttp, [{ url: `http://127.0.0.1:${originPort}/squid-ip`, host: `127.0.0.1:${originPort}` }])
  refuseHttpConnect = false

  // Metadata-resolving and unresolvable hostnames both fail closed even when HTTP_PROXY/HTTPS_PROXY is set.
  assert.equal((await sendHttp('http://meta.example/latest/meta-data/', 'meta.example')).status, 403)
  assert.equal((await sendHttp('http://nxdomain.example/path', 'nxdomain.example')).status, 502)
  assert.equal(await sendConnect('meta.example:443'), 403)
  assert.equal(await sendConnect('nxdomain.example:443'), 502)
  assert.equal(seenConnect.length, 4)
  assert.equal(seenOrigin.length, 1)

  // Unsupported or malformed upstream proxy schemes (ftp://, gopher://, invalid URL) must
  // fail closed with 502 instead of silently bypassing the user's configured proxy, while
  // explicit NO_PROXY matches still go direct cleanly.
  const socksGuard = await createBrowserGuardProxy({
    env: {
      HTTPS_PROXY: 'ftp://proxy.example:2121',
      ALL_PROXY: 'gopher://proxy.example:70',
      NO_PROXY: 'direct-bypass.example',
    },
    dnsLookup: async (host) => {
      if (host === 'direct-bypass.example' || host === 'pinned.example') return [{ address: '127.0.0.1', family: 4 }]
      return [{ address: '93.184.216.34', family: 4 }]
    },
  })
  t.after(() => socksGuard.close())
  const socksPort = Number(new URL(socksGuard.proxy.server).port)
  const sendVia = (portNum, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: portNum,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, errorHeader: res.headers['x-ds-bot-proxy-error'], body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  const sendConnectVia = (portNum, authority) => new Promise((resolve, reject) => {
    const req = httpRequest({ agent: false, host: '127.0.0.1', port: portNum, method: 'CONNECT', path: authority })
    req.on('connect', (res, sock) => { sock.destroy(); resolve({ status: res.statusCode, errorHeader: res.headers['x-ds-bot-proxy-error'] }) })
    req.on('error', reject)
    req.end()
  })
  const socksHttpRes = await sendVia(socksPort, `http://pinned.example:${originPort}/no-bypass`, `pinned.example:${originPort}`)
  assert.equal(socksHttpRes.status, 502)
  assert.equal(socksHttpRes.errorHeader, 'unsupported-upstream-proxy')
  const httpsProxyConnectRes = await sendConnectVia(socksPort, 'pinned.example:443')
  assert.equal(httpsProxyConnectRes.status, 502)
  assert.equal(httpsProxyConnectRes.errorHeader, 'unsupported-upstream-proxy')
  const bypassRes = await sendVia(socksPort, `http://direct-bypass.example:${originPort}/bypass`, `direct-bypass.example:${originPort}`)
  assert.equal(bypassRes.status, 200)
  assert.equal(bypassRes.body, 'origin-ok')

  const badUrlGuard = await createBrowserGuardProxy({
    env: { HTTP_PROXY: 'not-a-valid-proxy' },
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => badUrlGuard.close())
  const badUrlRes = await sendVia(Number(new URL(badUrlGuard.proxy.server).port), `http://pinned.example:${originPort}/bad`, `pinned.example:${originPort}`)
  assert.equal(badUrlRes.status, 502)
  assert.equal(badUrlRes.errorHeader, 'unsupported-upstream-proxy')

  // Standalone launch with custom `playwrightUrl` still attaches the guard proxy.
  const stubDir = mkdtempSync(join(tmpdir(), 'ds-bot-pw-proxy-'))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const captureKey = `__dsbPwProxy_${Date.now()}`
  writeFileSync(join(stubDir, 'stub-pw.mjs'), `
    export const chromium = {
      async launchPersistentContext(_dir, opts) {
        globalThis[${JSON.stringify(captureKey)}] = opts
        const page = {
          url: () => 'about:blank',
          isClosed: () => false,
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          on() {},
        }
        return {
          pages: () => [page],
          on() {},
          off() {},
          async cookies() { return [] },
          async close() {},
        }
      },
    }
  `)
  const session = await openBotBrowser({
    botId: 'b1',
    profileRoot: join(stubDir, 'profiles'),
    playwrightUrl: pathToFileURL(join(stubDir, 'stub-pw.mjs')).href,
  })
  t.after(async () => {
    await session.close()
    delete globalThis[captureKey]
  })
  const captured = globalThis[captureKey]
  assert.match(captured?.proxy?.server ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(captured?.proxy?.username, undefined)
  assert.equal(captured?.proxy?.password, undefined)
  assert.equal(captured?.proxy?.bypass, '<-loopback>,localhost,.localhost,127.0.0.1,[::1]')
})

test('external browser exit disposes the guard proxy idempotently without overwriting saved cookies', async (t) => {
  const { readFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-ext-close-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cookieFile = join(dir, 'cookies.json')
  const savedCookies = [{ name: 'sid', value: 'keep', domain: 'example.com', path: '/', expires: 9999999999 }]
  writeFileSync(cookieFile, JSON.stringify(savedCookies))

  const context = Object.assign(new EventEmitter(), {
    pages: () => [page],
    async cookies() { return [] },
    async close() {},
  })
  const page = Object.assign(new EventEmitter(), {
    url: () => 'https://example.com/',
    isClosed: () => false,
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
  })

  let guardDisposals = 0
  const session = createSession({
    context,
    page,
    botId: 'b1',
    userDataDir: dir,
    cookieFile,
    downloadDir: dir,
    disposeGuard: async () => { guardDisposals += 1 },
  })

  // Simulate Chromium crash / user closing the window externally without calling session.close().
  context.emit('close')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(session.signal.aborted, true)
  assert.equal(guardDisposals, 1, 'external context close must release the guard proxy immediately')
  assert.deepEqual(JSON.parse(readFileSync(cookieFile, 'utf8')), savedCookies)

  // Calling session.close() later must stay idempotent and never overwrite cookies.json.
  await session.close()
  assert.equal(guardDisposals, 1, 'repeated close must not double-dispose the guard proxy')
  assert.deepEqual(JSON.parse(readFileSync(cookieFile, 'utf8')), savedCookies)
})

test('mountBrowserPlugin waits for an evicted session to finish closing before reopening or dropping the same Bot profile', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-evict-wait-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const ctx = fakeContext()
  const registered = new Map()
  const api = {}
  const events = []
  let openCount = 0
  let releaseFirstClose
  let firstCloseStarted

  mountBrowserPlugin(ctx, {
    api,
    toolDefs: [{
      name: 'probe_open',
      description: 'Probe',
      parameters: {},
      needsBrowser: true,
      async execute(_args, { session }) { return `ok:${session.id}` },
    }],
    defineTool: spec => spec,
    register: tool => registered.set(tool.name, tool),
    keyOf: async () => 'b1',
    profileRoot: dir,
    headless: true,
    idleTimeoutMs: 25,
    async openSession() {
      const id = ++openCount
      events.push(`open:${id}`)
      return {
        id,
        signal: new AbortController().signal,
        async close() {
          events.push(`close-start:${id}`)
          if (id === 1) {
            firstCloseStarted?.()
            await new Promise(resolve => { releaseFirstClose = resolve })
          }
          events.push(`close-end:${id}`)
        },
      }
    },
  })

  const awaitWithRef = (promise, label, timeoutMs = 5_000) => {
    let timer
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs)
      }),
    ]).finally(() => clearTimeout(timer))
  }

  const firstClosePromise = new Promise(resolve => { firstCloseStarted = resolve })
  const tool = registered.get('probe_open')
  assert.equal(await tool.execute({}, { signal: new AbortController().signal }), 'ok:1')

  // Wait for the idle timer to start closing session 1.
  await awaitWithRef(firstClosePromise, 'first evicted session close')
  assert.deepEqual(events, ['open:1', 'close-start:1'])

  // Trigger a new call on the same Bot while session 1 is still closing: open:2 must wait for close-end:1.
  const secondCall = tool.execute({}, { signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(events, ['open:1', 'close-start:1'])

  releaseFirstClose()
  assert.equal(await secondCall, 'ok:2')
  assert.deepEqual(events, ['open:1', 'close-start:1', 'close-end:1', 'open:2'])

  // A concurrent drop() while a reopened session is waiting on an evicted close must not deadlock.
  let releaseSecondClose
  let secondCloseStarted
  const secondClosePromise = new Promise(resolve => { secondCloseStarted = resolve })
  const dir2 = mkdtempSync(join(tmpdir(), 'ds-bot-evict-drop-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  const reg2 = new Map()
  const api2 = {}
  let open2Count = 0
  mountBrowserPlugin(fakeContext(), {
    api: api2,
    toolDefs: [{ name: 'probe_drop', description: 'Probe', parameters: {}, needsBrowser: true, async execute(_a, { session }) { return session.id } }],
    defineTool: spec => spec,
    register: tSpec => reg2.set(tSpec.name, tSpec),
    keyOf: async () => 'b1',
    profileRoot: dir2,
    headless: true,
    idleTimeoutMs: 20,
    async openSession() {
      const id = ++open2Count
      return {
        id,
        signal: new AbortController().signal,
        async close() {
          if (id === 1) {
            secondCloseStarted?.()
            await new Promise(resolve => { releaseSecondClose = resolve })
          }
        },
      }
    },
  })
  assert.equal(await reg2.get('probe_drop').execute({}, { signal: new AbortController().signal }), 1)
  await awaitWithRef(secondClosePromise, 'second evicted session close')
  const blockedOpen = reg2.get('probe_drop').execute({}, { signal: new AbortController().signal })
  // Let `keyOf()` settle so `blockedOpen` enters `sessions` and waits on the evicted close.
  await Promise.resolve()
  await Promise.resolve()
  const dropPending = api2.drop('b1')
  releaseSecondClose()
  await assert.rejects(blockedOpen, /browser session is closed/i)
  await dropPending
  assert.equal(open2Count, 1, 'dropped reopen must not launch a second Chromium')

  await api.dispose()
  await api2.dispose()
  assert.deepEqual(events, ['open:1', 'close-start:1', 'close-end:1', 'open:2', 'close-start:2', 'close-end:2'])
})

test('browser guard proxy terminates downstream HTTP response when upstream disconnects mid-body', async (t) => {
  const { createServer } = await import('node:http')
  const { request: httpRequest } = await import('node:http')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' })
    res.write('partial')
    setTimeout(() => res.socket?.destroy(), 15)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  const upstreamPort = upstream.address().port

  const guard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => guard.close())
  const guardPort = Number(new URL(guard.proxy.server).port)

  const outcome = await new Promise((resolve) => {
    let settled = false
    const done = value => { if (!settled) { settled = true; resolve(value) } }
    const timer = setTimeout(() => done('hung'), 2000)
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'GET',
      path: `http://truncated.example:${upstreamPort}/half`,
      headers: { host: `truncated.example:${upstreamPort}` },
    }, res => {
      res.on('error', () => { clearTimeout(timer); done('res-aborted') })
      res.on('aborted', () => { clearTimeout(timer); done('res-aborted') })
      res.on('close', () => { clearTimeout(timer); done(res.complete ? 'complete' : 'res-aborted') })
      res.resume()
    })
    req.on('error', () => { clearTimeout(timer); done('req-error') })
    req.end()
  })
  assert.notEqual(outcome, 'hung', 'downstream response must terminate promptly when upstream truncates mid-body')
  assert.notEqual(outcome, 'complete', 'truncated upstream body must not appear complete')
})

test('mountBrowserPlugin preserves a just-finished Bot snapshot across concurrent cap bursts and reclaims excess idle sessions after grace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cap-reclaim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const registered = new Map()
  const api = {}
  const opened = []
  const closed = []
  let seq = 0
  let releaseA
  let releaseB

  mountBrowserPlugin(fakeContext(), {
    api,
    toolDefs: [{
      name: 'cap_probe',
      description: 'Probe',
      parameters: {},
      needsBrowser: true,
      async execute(args, { botId, session }) {
        if (args.wait) {
          await new Promise(resolve => {
            if (botId === 'a') releaseA = resolve
            else releaseB = resolve
          })
        }
        return `${botId}:${session.id}`
      },
    }],
    defineTool: spec => spec,
    register: tool => registered.set(tool.name, tool),
    keyOf: async exec => exec.botId,
    profileRoot: dir,
    headless: true,
    maxSessions: 1,
    idleTimeoutMs: 60_000,
    capReclaimDelayMs: 60,
    async openSession({ botId }) {
      const id = ++seq
      opened.push(`${botId}:${id}`)
      return {
        id,
        signal: new AbortController().signal,
        async close() { closed.push(`${botId}:${id}`) },
      }
    },
  })
  t.after(() => api.dispose())

  const tool = registered.get('cap_probe')
  const callA = tool.execute({ wait: true }, { botId: 'a', signal: new AbortController().signal })
  const callB = tool.execute({ wait: true }, { botId: 'b', signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(opened, ['a:1', 'b:2'])
  assert.deepEqual(closed, [])

  // Bot A finishes first while Bot B is still running: Bot A keeps its live session so its
  // immediate follow-up click still hits the same snapshot instead of tearing down mid-turn.
  releaseA()
  assert.equal(await callA, 'a:1')
  assert.deepEqual(closed, [])
  // Even if Bot C opens a brand-new session during Bot A's overflow protection window,
  // Bot A's just-finished snapshot stays protected instead of being evicted immediately.
  const callC = tool.execute({ wait: false }, { botId: 'c', signal: new AbortController().signal })
  assert.equal(await callC, 'c:3')
  assert.deepEqual(closed, [], 'new session open during overflow grace must not evict protected Bot A')
  assert.equal(await tool.execute({ wait: false }, { botId: 'a', signal: new AbortController().signal }), 'a:1')
  assert.deepEqual(opened, ['a:1', 'b:2', 'c:3'], 'follow-up call on Bot A must reuse its live session')

  releaseB()
  assert.equal(await callB, 'b:2')
  // Wait past capReclaimDelayMs so excess idle LRU sessions are reclaimed down to maxSessions (1).
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(closed.length, 2)
  assert.ok(closed.includes('c:3'))
  assert.ok(closed.includes('a:1'))
})

test('safeBrowserRequestUrl allows srcdoc/data/blob/PDF-viewer documents while blocking dangerous schemes and metadata blobs', async () => {
  const { safeBrowserRequestUrl, safeOpenBrowserUrl } = await import('../src/host/browser.js')

  // Explicit tool entry stays strict http(s) only.
  assert.equal(safeOpenBrowserUrl('data:text/html,<h1>x</h1>'), null)
  assert.equal(safeOpenBrowserUrl('blob:https://example.com/123'), null)
  assert.equal(safeOpenBrowserUrl('about:srcdoc'), null)
  assert.equal(safeOpenBrowserUrl('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'), null)

  // Request-layer Document navigation allows embedded iframe / PDF viewer documents.
  assert.equal(safeBrowserRequestUrl('about:srcdoc', { navigation: true }), true)
  assert.equal(safeBrowserRequestUrl('about:blank', { navigation: true }), true)
  assert.equal(safeBrowserRequestUrl('data:text/html,<p>mail</p>', { navigation: true }), true)
  assert.equal(safeBrowserRequestUrl('blob:https://example.com/uuid-1', { navigation: true }), true)
  assert.equal(safeBrowserRequestUrl('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html', { navigation: true }), true)

  // Dangerous schemes, credentials, and metadata origins stay blocked.
  assert.equal(safeBrowserRequestUrl('file:///etc/passwd', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('javascript:alert(1)', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('chrome://settings', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('http://user:pass@example.com/', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('http://169.254.169.254/latest/meta-data/', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('http://168.63.129.16/', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('http://100.100.100.200/latest/meta-data/', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('http://[fe80::1]/', { navigation: true }), false)
  assert.equal(safeBrowserRequestUrl('blob:http://169.254.169.254/uuid-meta', { navigation: true }), false)
})

test('browser guard proxy falls back across multiple DNS-verified addresses for direct HTTP and CONNECT', async (t) => {
  const { createServer, request: httpRequest } = await import('node:http')
  const { createServer: createNetServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  // Listen only on IPv4 127.0.0.1 so an IPv6 ::1 first-record fails fast and must fall back to 127.0.0.1.
  const origin = createServer((_req, res) => { res.writeHead(200); res.end('v4-fallback-ok') })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => origin.close(resolve)))
  const originPort = origin.address().port

  const tcpTarget = createNetServer(sock => { sock.end('tcp-v4-ok') })
  await new Promise(resolve => tcpTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => tcpTarget.close(resolve)))
  const tcpPort = tcpTarget.address().port

  const guard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ],
  })
  t.after(() => guard.close())
  const guardPort = Number(new URL(guard.proxy.server).port)

  const httpBody = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'GET',
      path: `http://dualstack.example:${originPort}/ok`,
      headers: { host: `dualstack.example:${originPort}` },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.deepEqual(httpBody, { status: 200, body: 'v4-fallback-ok' })

  const connectBody = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'CONNECT',
      path: `dualstack.example:${tcpPort}`,
    })
    req.on('connect', (res, socket, head) => {
      const chunks = head?.length ? [head] : []
      socket.on('data', c => chunks.push(c))
      socket.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      socket.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
  assert.deepEqual(connectBody, { status: 200, body: 'tcp-v4-ok' })
})

test('bot-initiated handoff hold persists across browser exit and reconnect until browser_resume clears it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-handoff-reconnect-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let sharedHold = null
  const makeFakeSession = () => {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'https://example.com/',
      isClosed: () => false,
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      async title() { return 'Example' },
      async screenshot() { return Buffer.from('') },
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      async cookies() { return [] },
      async close() {},
    })
    return {
      context,
      session: createSession({
        context,
        page,
        botId: 'b1',
        userDataDir: dir,
        downloadDir: dir,
        getHold: () => sharedHold,
        onHold: next => { sharedHold = next },
      }),
    }
  }

  // 1. Bot requests handoff on session 1, then Chromium exits externally.
  const first = makeFakeSession()
  const handoffMsg = first.session.handoff('login', 'Sign in to continue', { callId: 'c1', sessionId: 'b1' })
  assert.match(handoffMsg, /Waiting for the user \(login\)/)
  assert.equal(sharedHold?.by, 'bot')
  first.context.emit('close')
  assert.equal(first.session.signal.aborted, true)

  // 2. Reconnected session 2 starts with local hold=null, but must still enforce the active
  // external Bot handoff hold on normal actions until browser_resume clears it.
  const second = makeFakeSession()
  t.after(() => second.session.close())
  await assert.rejects(() => second.session.open('https://example.com/'), /waiting for the user \(login\).*browser_resume/i)

  assert.equal(second.session.resume(), 'The browser is yours again.')
  assert.equal(sharedHold, null)
  // After resume clears the hold, ready() succeeds (open proceeds past ready() without handoff error).
  assert.doesNotThrow(() => second.session.handoff('captcha', 'Solve captcha'))
  assert.equal(second.session.resume(), 'The browser is yours again.')
})

test('standalone session activity (page navigation / new tab) resets the idle eviction timer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-activity-idle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const registered = new Map()
  const api = {}
  let closed = 0
  let notifyActivity = null

  mountBrowserPlugin(fakeContext(), {
    api,
    toolDefs: [{ name: 'act_probe', description: 'Probe', parameters: {}, needsBrowser: true, async execute() { return 'ok' } }],
    defineTool: spec => spec,
    register: tool => registered.set(tool.name, tool),
    keyOf: async () => 'b1',
    profileRoot: dir,
    headless: false,
    idleTimeoutMs: 70,
    async openSession({ onActivity }) {
      notifyActivity = onActivity
      return {
        signal: new AbortController().signal,
        async close() { closed += 1 },
      }
    },
  })
  t.after(() => api.dispose())

  assert.equal(await registered.get('act_probe').execute({}, { signal: new AbortController().signal }), 'ok')
  // Periodic user activity in the window keeps resetting the 70ms idle timer.
  await new Promise(resolve => setTimeout(resolve, 45))
  notifyActivity?.()
  await new Promise(resolve => setTimeout(resolve, 45))
  notifyActivity?.()
  assert.equal(closed, 0, 'active user browsing in standalone window must not be evicted mid-use')

  // Once activity stops, idle timeout reclaims the session cleanly.
  await new Promise(resolve => setTimeout(resolve, 110))
  assert.equal(closed, 1)
})

test('headless mode never registers page activity resets and site framenavigated/popups never defeat idle eviction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-headless-idle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. mountBrowserPlugin omits onActivity in headless mode.
  const registered = new Map()
  const api = {}
  let receivedOnActivity = 'unset'
  mountBrowserPlugin(fakeContext(), {
    api,
    toolDefs: [{ name: 'hl_probe', description: 'Probe', parameters: {}, needsBrowser: true, async execute() { return 'ok' } }],
    defineTool: spec => spec,
    register: tool => registered.set(tool.name, tool),
    keyOf: async () => 'b1',
    profileRoot: dir,
    headless: true,
    idleTimeoutMs: 60,
    async openSession({ onActivity }) {
      receivedOnActivity = onActivity
      return { signal: new AbortController().signal, async close() {} }
    },
  })
  t.after(() => api.dispose())
  assert.equal(await registered.get('hl_probe').execute({}, { signal: new AbortController().signal }), 'ok')
  assert.equal(receivedOnActivity, undefined)

  // 2. Even in headed mode when onActivity is supplied, site framenavigated / window.open popups
  // do not call onActivity; only a user-opened tab (opener === null) refreshes activity.
  let activityCalls = 0
  const page = Object.assign(new EventEmitter(), {
    url: () => 'https://example.com/',
    isClosed: () => false,
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
  })
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page],
    async cookies() { return [] },
    async close() {},
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    userDataDir: dir,
    downloadDir: dir,
    onActivity: () => { activityCalls += 1 },
  })
  t.after(() => session.close())
  page.emit('framenavigated', {})
  page.emit('popup', Object.assign(new EventEmitter(), { url: () => 'https://ad.example/', isClosed: () => false }))
  const scriptPopup = Object.assign(new EventEmitter(), {
    url: () => 'https://ad.example/',
    isClosed: () => false,
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    opener: async () => page,
  })
  context.emit('page', scriptPopup)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activityCalls, 0, 'background refreshes and script-opened popups must not reset idle eviction')

  const userTab = Object.assign(new EventEmitter(), {
    url: () => 'about:blank',
    isClosed: () => false,
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    opener: async () => null,
  })
  context.emit('page', userTab)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activityCalls, 1, 'user-opened standalone tab with no script opener refreshes activity')
})

test('browser guard proxy handles *.localhost RFC 6761 fallback and Happy Eyeballs staggered fallback on silently stalled dials', async (t) => {
  const { createServer, request: httpRequest } = await import('node:http')
  const { connect: realConnect } = await import('node:net')
  const { createBrowserGuardProxy, resolvePinnedBrowserTarget } = await import('../src/host/browser/proxy.js')

  // 1. Wildcard *.localhost resolves to loopback even without an OS DNS record.
  const localRes = await resolvePinnedBrowserTarget('preview.localhost', async () => {
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  })
  assert.equal(localRes.ok, true)
  assert.equal(localRes.address, '127.0.0.1')
  assert.equal(localRes.addresses.some(a => a.address === '::1'), true)

  // 2. When the first verified address silently stalls (never emits connect/error),
  // Happy Eyeballs starts the second verified address after connectFallbackDelayMs and destroys the stalled attempt.
  const origin = createServer((_req, res) => { res.writeHead(200); res.end('happy-eyeballs-ok') })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => origin.close(resolve)))
  const originPort = origin.address().port

  let stalledDestroyed = false
  let dialCount = 0
  const guard = await createBrowserGuardProxy({
    env: {},
    connectFallbackDelayMs: 30,
    dnsLookup: async () => [
      { address: '2001:db8::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ],
    connectSocket(opts) {
      dialCount += 1
      if (opts.host === '2001:db8::1') {
        const stalled = Object.assign(new EventEmitter(), {
          destroyed: false,
          destroy() {
            if (!this.destroyed) {
              this.destroyed = true
              stalledDestroyed = true
              this.emit('close')
            }
          },
        })
        return stalled
      }
      return realConnect(opts)
    },
  })
  t.after(() => guard.close())
  const guardPort = Number(new URL(guard.proxy.server).port)

  const res = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'GET',
      path: `http://stalled-v6.example:${originPort}/check`,
      headers: { host: `stalled-v6.example:${originPort}` },
    }, response => {
      const chunks = []
      response.on('data', c => chunks.push(c))
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.deepEqual(res, { status: 200, body: 'happy-eyeballs-ok' })
  assert.equal(dialCount, 2)
  assert.equal(stalledDestroyed, true, 'losing stalled socket must be destroyed once fallback connects')
})

test('user takeover in visible standalone Chromium keeps the window open and reuses the same session after handback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-headed-takeover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const registered = new Map()
  const api = {}
  let hold = null
  let notifyHold
  let opens = 0
  let closes = 0

  mountBrowserPlugin(fakeContext(), {
    api,
    toolDefs: [{
      name: 'headed_probe',
      description: 'Probe',
      parameters: {},
      needsBrowser: true,
      async execute(_args, { session }) { return `session:${session.id}` },
    }],
    defineTool: spec => spec,
    register: tool => registered.set(tool.name, tool),
    keyOf: async () => 'b1',
    profileRoot: dir,
    headless: false,
    idleTimeoutMs: 50,
    getHold: () => hold,
    subscribeHolds: listener => {
      notifyHold = listener
      return () => { notifyHold = undefined }
    },
    async openSession() {
      const id = ++opens
      return {
        id,
        signal: new AbortController().signal,
        async close() { closes += 1 },
      }
    },
  })
  t.after(() => api.dispose())

  const tool = registered.get('headed_probe')
  assert.equal(await tool.execute({}, { signal: new AbortController().signal }), 'session:1')
  assert.equal(opens, 1)
  assert.equal(closes, 0)

  // User takes over visible standalone Chromium: window stays open (not closed), idle eviction pauses,
  // and Bot tool calls are rejected while held.
  hold = { by: 'user', reason: 'takeover', note: '' }
  notifyHold?.('b1', hold)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(closes, 0, 'visible standalone Chromium must remain open during user takeover')
  await assert.rejects(
    tool.execute({}, { signal: new AbortController().signal }),
    /The user has taken over this browser/,
  )

  // User hands browser back: Bot resumes directly on the existing live session without relaunching Chromium.
  hold = null
  notifyHold?.('b1', null)
  assert.equal(await tool.execute({}, { signal: new AbortController().signal }), 'session:1')
  assert.equal(opens, 1, 'handback in visible standalone Chromium must reuse the existing live session')
  assert.equal(closes, 0)

  // During user takeover, session page listeners must not auto-dismiss user dialogs or cancel user downloads;
  // once control is handed back, Bot-mode dialog dismissal and unattended download cancellation resume.
  let activeHold = { by: 'user', reason: 'takeover' }
  const page = Object.assign(new EventEmitter(), {
    url: () => 'https://example.com/',
    isClosed: () => false,
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
  })
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page],
    async cookies() { return [] },
    async close() {},
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    userDataDir: dir,
    downloadDir: dir,
    getHold: () => activeHold,
  })
  t.after(() => session.close())

  let dismissed = 0
  let canceled = 0
  let deleted = 0
  const makeDialog = () => ({ async dismiss() { dismissed += 1 } })
  const makeDownload = () => ({
    suggestedFilename: () => 'report.pdf',
    async cancel() { canceled += 1 },
    async delete() { deleted += 1 },
  })
  page.emit('dialog', makeDialog())
  page.emit('download', makeDownload())
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(dismissed, 0, 'dialogs must stay open for the user during takeover')
  assert.equal(canceled, 0, 'manual user downloads must not be canceled during takeover')
  assert.equal(deleted, 0)

  activeHold = null
  page.emit('dialog', makeDialog())
  page.emit('download', makeDownload())
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(dismissed, 1, 'Bot-mode dialogs resume auto-dismiss after handback')
  assert.equal(canceled, 1, 'unattended Bot downloads resume cancellation after handback')
  assert.equal(deleted, 1)

  // If headless: false downgraded to headless-shell (session.headless === true),
  // user takeover still evicts the invisible headless session instead of stranding it.
  const shellReg = new Map()
  const shellApi = {}
  let shellHold = null
  let shellNotifyHold
  let shellCloses = 0
  mountBrowserPlugin(fakeContext(), {
    api: shellApi,
    toolDefs: [{ name: 'shell_probe', description: 'Probe', parameters: {}, needsBrowser: true, async execute() { return 'ok' } }],
    defineTool: spec => spec,
    register: tSpec => shellReg.set(tSpec.name, tSpec),
    keyOf: async () => 'b1',
    profileRoot: dir,
    headless: false,
    getHold: () => shellHold,
    subscribeHolds: listener => { shellNotifyHold = listener; return () => {} },
    async openSession() {
      return {
        headless: true,
        signal: new AbortController().signal,
        async close() { shellCloses += 1 },
      }
    },
  })
  t.after(() => shellApi.dispose())
  assert.equal(await shellReg.get('shell_probe').execute({}, { signal: new AbortController().signal }), 'ok')
  shellHold = { by: 'user', reason: 'takeover' }
  shellNotifyHold?.('b1', shellHold)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(shellCloses, 1, 'headless-shell fallback session must still evict on user takeover')

  // If user takeover arrives WHILE openSession is still in flight:
  // - a headless-shell fallback (opened.headless === true) must close once and reject cleanly;
  // - a truly visible standalone window (opened.headless === false) stays open and is reused after handback.
  for (const actualHeadless of [true, false]) {
    const midReg = new Map()
    const midApi = {}
    let midHold = null
    let midNotifyHold
    let midOpens = 0
    let midCloses = 0
    let releaseOpen
    let openStarted
    const startedPromise = new Promise(resolve => { openStarted = resolve })
    mountBrowserPlugin(fakeContext(), {
      api: midApi,
      toolDefs: [{ name: 'mid_probe', description: 'Probe', parameters: {}, needsBrowser: true, async execute(_a, { session: s }) { return `ok:${s.id}` } }],
      defineTool: spec => spec,
      register: tSpec => midReg.set(tSpec.name, tSpec),
      keyOf: async () => 'b1',
      profileRoot: dir,
      headless: false,
      getHold: () => midHold,
      subscribeHolds: listener => { midNotifyHold = listener; return () => {} },
      async openSession() {
        const id = ++midOpens
        openStarted?.()
        if (id === 1) await new Promise(resolve => { releaseOpen = resolve })
        return {
          id,
          headless: actualHeadless,
          signal: new AbortController().signal,
          async close() { midCloses += 1 },
        }
      },
    })
    t.after(() => midApi.dispose())
    const pendingCall = midReg.get('mid_probe').execute({}, { signal: new AbortController().signal })
    await startedPromise
    midHold = { by: 'user', reason: 'takeover' }
    midNotifyHold?.('b1', midHold)
    releaseOpen()
    await assert.rejects(pendingCall, /The user has taken over this browser/)
    await new Promise(resolve => setImmediate(resolve))
    if (actualHeadless) {
      assert.equal(midCloses, 1, 'in-flight headless-shell launch must close once on mid-launch takeover')
    } else {
      assert.equal(midCloses, 0, 'in-flight visible standalone launch must stay open on mid-launch takeover')
      midHold = null
      midNotifyHold?.('b1', null)
      assert.equal(await midReg.get('mid_probe').execute({}, { signal: new AbortController().signal }), 'ok:1')
      assert.equal(midOpens, 1, 'visible standalone launch must be reused after handback')
    }
  }
})

test('openBotBrowser falls back to page-level CDP Fetch guard when browser-level Fetch.enable is unsupported', async (t) => {
  const { pathToFileURL } = await import('node:url')
  const { openBotBrowser } = await import('../src/host/browser/session.js')
  const stubDir = mkdtempSync(join(tmpdir(), 'ds-bot-cdp-fallback-'))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const stateKey = `__dsbCdpFallback_${Date.now()}`
  writeFileSync(join(stubDir, 'stub-pw-cdp.mjs'), `
    import { EventEmitter } from 'node:events'
    export const chromium = {
      async launchPersistentContext() {
        const state = { browserDetached: false, pageCdpEnabled: 0, pageCdpDisabled: 0, blocked: [], allowed: [] }
        globalThis[${JSON.stringify(stateKey)}] = state
        const makePage = () => Object.assign(new EventEmitter(), {
          url: () => 'about:blank',
          isClosed: () => false,
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
        })
        const page = makePage()
        const browserCdp = Object.assign(new EventEmitter(), {
          async send(method) {
            if (method === 'Fetch.enable') throw new Error('Protocol error (Fetch.enable): Method not found')
          },
          async detach() { state.browserDetached = true },
        })
        const pageCdps = []
        const context = Object.assign(new EventEmitter(), {
          pages: () => [page],
          browser: () => ({ async newBrowserCDPSession() { return browserCdp } }),
          async newCDPSession() {
            const pCdp = Object.assign(new EventEmitter(), {
              async send(method, params) {
                if (method === 'Fetch.enable') state.pageCdpEnabled += 1
                if (method === 'Fetch.disable') state.pageCdpDisabled += 1
                if (method === 'Fetch.failRequest') state.blocked.push(params.requestId)
                if (method === 'Fetch.continueRequest') state.allowed.push(params.requestId)
              },
              async detach() {},
            })
            pageCdps.push(pCdp)
            state.pageCdps = pageCdps
            return pCdp
          },
          async cookies() { return [] },
          async close() {},
        })
        return context
      },
    }
  `)
  const session = await openBotBrowser({
    botId: 'b1',
    profileRoot: join(stubDir, 'profiles'),
    playwrightUrl: pathToFileURL(join(stubDir, 'stub-pw-cdp.mjs')).href,
  })
  t.after(() => { delete globalThis[stateKey] })
  const state = globalThis[stateKey]
  assert.equal(state.browserDetached, true)
  assert.equal(state.pageCdpEnabled, 1)
  state.pageCdps[0].emit('Fetch.requestPaused', { requestId: 'r-meta', resourceType: 'Document', request: { url: 'http://169.254.169.254/latest/meta-data/' } })
  state.pageCdps[0].emit('Fetch.requestPaused', { requestId: 'r-ok', resourceType: 'Document', request: { url: 'http://localhost:5173/' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(state.blocked, ['r-meta'])
  assert.deepEqual(state.allowed, ['r-ok'])
  await session.close()
  assert.equal(state.pageCdpDisabled, 1)
})

test('guard proxy tunnels through SOCKS5/SOCKS5h/SOCKS4a env proxies and respects OS static proxies and upstreamResolver', async (t) => {
  const { createServer: createTcpServer } = await import('node:net')
  const { createServer: createHttpServer, request: httpRequest } = await import('node:http')
  const {
    createBrowserGuardProxy,
    parseMacOsSystemProxy,
    parsePacProxyList,
    parseWindowsSystemProxy,
  } = await import('../src/host/browser/proxy.js')

  // Verify macOS scutil --proxy and Windows reg query parsers (including ignoring WPAD AutoDetect alone).
  const macStatic = parseMacOsSystemProxy(`
    <dictionary> {
      HTTPEnable : 1
      HTTPProxy : 127.0.0.1
      HTTPPort : 7890
      HTTPSEnable : 1
      HTTPSProxy : 127.0.0.1
      HTTPSPort : 7890
      SOCKSEnable : 1
      SOCKSProxy : 127.0.0.1
      SOCKSPort : 7891
      ExceptionsList : <array> {
        0 : *.local
        1 : 169.254/16
        2 : bypass.corp
      }
      ProxyAutoConfigEnable : 0
    }
  `)
  assert.equal(macStatic.kind, 'static')
  assert.equal(macStatic.http, 'http://127.0.0.1:7890')
  assert.equal(macStatic.https, 'http://127.0.0.1:7890')
  assert.equal(macStatic.socks, 'socks5://127.0.0.1:7891')
  assert.deepEqual(macStatic.bypass, ['*.local', '169.254/16', 'bypass.corp'])

  const macPac = parseMacOsSystemProxy(`
    <dictionary> {
      HTTPEnable : 0
      HTTPSEnable : 0
      SOCKSEnable : 0
      ProxyAutoConfigEnable : 1
      ProxyAutoConfigURLString : http://pac.corp.internal/proxy.pac
    }
  `)
  assert.equal(macPac.kind, 'pac-only')
  assert.equal(macPac.pacUrl, 'http://pac.corp.internal/proxy.pac')

  const winStatic = parseWindowsSystemProxy(`
    HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
        ProxyEnable    REG_DWORD    0x1
        ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
        ProxyOverride    REG_SZ    localhost;*.corp.local;<local>
        AutoDetect    REG_DWORD    0x1
  `)
  assert.equal(winStatic.kind, 'static')
  assert.equal(winStatic.http, 'http://127.0.0.1:8080')
  assert.equal(winStatic.https, 'http://127.0.0.1:8443')
  assert.equal(winStatic.socks, 'socks5://127.0.0.1:1080')
  assert.deepEqual(winStatic.bypass, ['localhost', '*.corp.local', '<local>'])

  // Windows fresh install has AutoDetect=1 without AutoConfigURL or ProxyEnable; must remain 'none'.
  const winDefault = parseWindowsSystemProxy(`
    HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
        ProxyEnable    REG_DWORD    0x0
        AutoDetect    REG_DWORD    0x1
  `)
  assert.equal(winDefault.kind, 'none')
  assert.deepEqual(parsePacProxyList('PROXY corp:8080; SOCKS5 127.0.0.1:1080; DIRECT').map(p => p.kind), ['http', 'socks5h', 'direct'])

  // Local origin HTTP server recording Host headers.
  const seenHosts = []
  const origin = createHttpServer((req, res) => {
    seenHosts.push({ host: req.headers.host, url: req.url })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok-via-tunnel')
  })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => origin.close(() => resolve())))
  const originPort = origin.address().port

  // Real loopback SOCKS5 server (supports optional user/pass auth and ATYP 0x01/0x03).
  const socks5Requests = []
  const socks5Server = createTcpServer(socket => {
    socket.on('error', () => {})
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    let upstream = null
    socket.on('data', chunk => {
      if (stage === 'relay') {
        upstream?.write(chunk)
        return
      }
      buf = Buffer.concat([buf, chunk])
      while (true) {
        if (stage === 'greeting') {
          if (buf.length < 2) return
          const nmethods = buf[1]
          if (buf.length < 2 + nmethods) return
          const methods = buf.subarray(2, 2 + nmethods)
          buf = buf.subarray(2 + nmethods)
          if (methods.includes(0x02)) {
            socket.write(Buffer.from([0x05, 0x02]))
            stage = 'auth'
          } else {
            socket.write(Buffer.from([0x05, 0x00]))
            stage = 'request'
          }
          continue
        }
        if (stage === 'auth') {
          if (buf.length < 2) return
          const ulen = buf[1]
          if (buf.length < 2 + ulen + 1) return
          const plen = buf[2 + ulen]
          if (buf.length < 2 + ulen + 1 + plen) return
          const user = buf.subarray(2, 2 + ulen).toString('utf8')
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8')
          buf = buf.subarray(3 + ulen + plen)
          const ok = user === 'alice' && pass === 's3cr3t'
          socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
          if (!ok) { socket.end(); return }
          stage = 'request'
          continue
        }
        if (stage === 'request') {
          if (buf.length < 5) return
          const atyp = buf[3]
          let host
          let offset
          if (atyp === 0x01) {
            if (buf.length < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            offset = 8
          } else if (atyp === 0x03) {
            const len = buf[4]
            if (buf.length < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            offset = 5 + len
          } else {
            socket.end()
            return
          }
          const port = buf.readUInt16BE(offset)
          const leftover = buf.subarray(offset + 2)
          socks5Requests.push({ atyp, host, port })
          stage = 'relay'
          import('node:net').then(({ connect }) => {
            upstream = connect({ host: '127.0.0.1', port })
            upstream.on('error', () => socket.destroy())
            upstream.once('connect', () => {
              socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
              if (leftover.length) upstream.write(leftover)
              upstream.pipe(socket)
            })
            socket.once('close', () => upstream?.destroy())
          })
          return
        }
      }
    })
  })
  await new Promise(resolve => socks5Server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => socks5Server.close(() => resolve())))
  const socks5Port = socks5Server.address().port

  const sendHttp = (guardPort, url, hostHeader) => new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: guardPort,
      method: 'GET',
      path: url,
      headers: { host: hostHeader },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

  // 1) socks5:// with username/password sends IP-pinned ATYP 0x01 and preserves origin Host.
  const socks5Guard = await createBrowserGuardProxy({
    env: { ALL_PROXY: `socks5://alice:s3cr3t@127.0.0.1:${socks5Port}` },
    dnsLookup: async (host) => {
      if (host === 'rebind-meta.example') return [{ address: '169.254.169.254', family: 4 }]
      return [{ address: '127.0.0.1', family: 4 }]
    },
  })
  t.after(() => socks5Guard.close())
  const s5Port = Number(new URL(socks5Guard.proxy.server).port)
  const r1 = await sendHttp(s5Port, `http://vhost.example:${originPort}/socks5`, `vhost.example:${originPort}`)
  assert.equal(r1.status, 200)
  assert.equal(r1.body, 'ok-via-tunnel')
  assert.deepEqual(socks5Requests[0], { atyp: 0x01, host: '127.0.0.1', port: originPort })
  assert.equal(seenHosts[0].host, `vhost.example:${originPort}`)
  const rMeta = await sendHttp(s5Port, 'http://rebind-meta.example/latest/meta-data/', 'rebind-meta.example')
  assert.equal(rMeta.status, 403)

  // 2) socks5h:// forwards hostname (ATYP 0x03) even when local DNS returns ENOTFOUND,
  // while still blocking literal and locally-resolved cloud metadata targets with 403.
  const socks5hGuard = await createBrowserGuardProxy({
    env: { ALL_PROXY: `socks5h://127.0.0.1:${socks5Port}` },
    dnsLookup: async (host) => {
      if (host === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }]
      if (host === 'meta-rebind.example') return [{ address: '169.254.169.254', family: 4 }]
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  t.after(() => socks5hGuard.close())
  const s5hPort = Number(new URL(socks5hGuard.proxy.server).port)
  const r2 = await sendHttp(s5hPort, `http://remote-only.corp:${originPort}/s5h`, `remote-only.corp:${originPort}`)
  assert.equal(r2.status, 200)
  assert.deepEqual(socks5Requests[1], { atyp: 0x03, host: 'remote-only.corp', port: originPort })
  assert.equal((await sendHttp(s5hPort, 'http://169.254.169.254/latest/meta-data/', '169.254.169.254')).status, 403)
  assert.equal((await sendHttp(s5hPort, 'http://meta-rebind.example/latest/meta-data/', 'meta-rebind.example')).status, 403)

  // 3) OS static system proxy chains through SOCKS/HTTP and honors OS bypass list,
  // while STILL refusing 169.254.169.254 with 403 even when 169.254/16 is in macOS ExceptionsList.
  const osGuard = await createBrowserGuardProxy({
    env: {},
    systemProxy: {
      kind: 'static',
      http: null,
      https: null,
      socks: `socks5://127.0.0.1:${socks5Port}`,
      pacUrl: null,
      bypass: ['169.254/16', 'direct.corp'],
    },
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => osGuard.close())
  const osPort = Number(new URL(osGuard.proxy.server).port)
  const beforeSocksCount = socks5Requests.length
  const rOsProxied = await sendHttp(osPort, `http://external.example:${originPort}/os`, `external.example:${originPort}`)
  assert.equal(rOsProxied.status, 200)
  assert.equal(socks5Requests.length, beforeSocksCount + 1)
  const rOsBypass = await sendHttp(osPort, `http://direct.corp:${originPort}/bypass`, `direct.corp:${originPort}`)
  assert.equal(rOsBypass.status, 200)
  assert.equal(socks5Requests.length, beforeSocksCount + 1, 'OS bypass host must go direct via guard proxy')
  const rOsMeta = await sendHttp(osPort, 'http://169.254.169.254/latest/meta-data/', '169.254.169.254')
  assert.equal(rOsMeta.status, 403, 'OS ExceptionsList 169.254/16 must NEVER bypass cloud metadata blocking')

  // 4) upstreamResolver PAC callback routes matching requests through returned proxy.
  const resolverGuard = await createBrowserGuardProxy({
    env: {},
    upstreamResolver: async (url) => (url.includes('via-pac.example') ? `SOCKS5 127.0.0.1:${socks5Port}` : 'DIRECT'),
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => resolverGuard.close())
  const resPort = Number(new URL(resolverGuard.proxy.server).port)
  const beforePacCount = socks5Requests.length
  const rPac = await sendHttp(resPort, `http://via-pac.example:${originPort}/pac`, `via-pac.example:${originPort}`)
  assert.equal(rPac.status, 200)
  assert.equal(socks5Requests.length, beforePacCount + 1)
})

test('openBotBrowser consumes cookie snapshot on import, rejects browser exit during init, respects OS PAC-only mode, and allows long signed URLs', async (t) => {
  const { pathToFileURL } = await import('node:url')
  const { openBotBrowser } = await import('../src/host/browser/session.js')
  const { safeOpenBrowserUrl } = await import('../src/host/browser.js')
  const stubDir = mkdtempSync(join(tmpdir(), 'ds-bot-session-lifecycle-'))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const stateKey = `__dsbLifecycle_${Date.now()}`
  writeFileSync(join(stubDir, 'stub-pw-lifecycle.mjs'), `
    import { EventEmitter } from 'node:events'
    export const chromium = {
      async launchPersistentContext(_dir, opts) {
        const state = globalThis[${JSON.stringify(stateKey)}]
        state.launchOpts.push(opts)
        const page = Object.assign(new EventEmitter(), {
          url: () => state.currentUrl,
          isClosed: () => false,
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          async waitForLoadState() {},
          async waitForTimeout() {},
          async ariaSnapshot() { return '- document "Signed Page"' },
          frames: () => [],
          async goto(url) { state.currentUrl = url; return { serverAddr: async () => ({ ipAddress: '93.184.216.34' }) } },
          async title() { return 'Signed Page' },
          async evaluate() { return '' },
          locator: () => ({ ariaSnapshot: async () => '' }),
        })
        const context = Object.assign(new EventEmitter(), {
          pages: () => [page],
          async addCookies(list) {
            state.addedCookies.push(list)
            if (state.closeDuringAddCookies) {
              context.emit('close')
              throw new Error('Target page, context or browser has been closed')
            }
          },
          async cookies() { return state.liveCookies },
          async close() { state.closedCount += 1 },
        })
        state.contexts.push(context)
        return context
      },
    }
  `)
  const state = {
    launchOpts: [],
    addedCookies: [],
    liveCookies: [{ name: 'sid', value: 'v1', domain: 'example.test', path: '/', expires: -1 }],
    closeDuringAddCookies: false,
    closedCount: 0,
    contexts: [],
    currentUrl: 'about:blank',
  }
  globalThis[stateKey] = state
  t.after(() => { delete globalThis[stateKey] })
  const profileRoot = join(stubDir, 'profiles')
  const pwUrl = pathToFileURL(join(stubDir, 'stub-pw-lifecycle.mjs')).href
  const cookieFile = join(profileRoot, 'b1', 'cookies.json')

  // 1) Clean shutdown writes cookies.json; next launch imports & consumes it so an external
  // browser close after user clears cookies does NOT resurrect deleted cookies on launch 3.
  const s1 = await openBotBrowser({
    botId: 'b1',
    profileRoot,
    playwrightUrl: pwUrl,
    detectSystemProxy: async () => ({ kind: 'none', bypass: [] }),
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  assert.ok(state.launchOpts[0].proxy?.server, 'normal standalone launch attaches guard proxy')
  // Long (>2000 char) signed URL works in session.open(), while safeOpenBrowserUrl keeps its 2000-char default.
  const longSignedUrl = `https://example.test/download?sig=${'a'.repeat(2400)}`
  assert.equal(safeOpenBrowserUrl(longSignedUrl), null)
  await s1.open(longSignedUrl)
  assert.equal(state.currentUrl, longSignedUrl)
  await s1.close()
  assert.ok(existsSync(cookieFile), 'graceful close persists cookies.json')

  const s2 = await openBotBrowser({
    botId: 'b1',
    profileRoot,
    playwrightUrl: pwUrl,
    detectSystemProxy: async () => ({ kind: 'none', bypass: [] }),
  })
  assert.equal(state.addedCookies.length, 1, 'second launch imports saved cookies')
  assert.equal(existsSync(cookieFile), false, 'cookies.json must be consumed after import')
  // User clears cookies in browser UI and closes Chromium externally.
  state.liveCookies = []
  state.contexts[1].emit('close')
  await s2.close()

  const s3 = await openBotBrowser({
    botId: 'b1',
    profileRoot,
    playwrightUrl: pwUrl,
    detectSystemProxy: async () => ({ kind: 'none', bypass: [] }),
  })
  assert.equal(state.addedCookies.length, 1, 'reopening after external close must not replay cleared cookies')
  await s3.close()

  // 2) Browser closing mid-initialization (during addCookies) must reject and preserve cookies.json.
  writeFileSync(cookieFile, JSON.stringify([{ name: 'keep', value: '1', domain: 'example.test', path: '/' }]))
  state.closeDuringAddCookies = true
  await assert.rejects(
    () => openBotBrowser({
      botId: 'b1',
      profileRoot,
      playwrightUrl: pwUrl,
      detectSystemProxy: async () => ({ kind: 'none', bypass: [] }),
    }),
    /closed during initialization/i,
  )
  assert.ok(existsSync(cookieFile), 'failed mid-init launch must preserve cookies.json for next open')
  state.closeDuringAddCookies = false

  // 3) Explicit OS PAC-only mode (no env proxy, no static proxy) skips --proxy-server override
  // so Chromium runs its native sandboxed PAC engine instead of failing with 502.
  const sPac = await openBotBrowser({
    botId: 'b2',
    profileRoot,
    playwrightUrl: pwUrl,
    detectSystemProxy: async () => ({ kind: 'pac-only', pacUrl: 'http://pac.corp.internal/proxy.pac', bypass: [] }),
  })
  assert.equal(state.launchOpts.at(-1).proxy, undefined, 'explicit OS PAC-only mode must defer proxy resolution to Chromium')
  await sPac.close()
})

test('browser guard proxy absorbs handoff-gap and post-response socket ECONNRESET without uncaughtException', async (t) => {
  const { request: httpRequest } = await import('node:http')
  const { connect: realConnect, createServer: createTcpServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  const uncaught = []
  const onUncaught = err => uncaught.push(err)
  process.on('uncaughtException', onUncaught)
  t.after(() => process.off('uncaughtException', onUncaught))

  // 1) Handoff-gap ECONNRESET right after `connect` resolves (before caller resumes microtask):
  // must NOT throw uncaughtException, must destroy the socket, and must reply 502 cleanly for
  // both HTTP and CONNECT requests instead of handing a dead socket to httpRequest/pipe.
  const handoffSockets = []
  const handoffGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connectSocket() {
      const fake = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true
            this.emit('close')
          }
        },
      })
      handoffSockets.push(fake)
      queueMicrotask(() => {
        fake.emit('connect')
        // Fire ECONNRESET synchronously right after `connect` (inside the Promise handoff gap
        // where connectVerifiedTarget detached its dial `onError` listener).
        fake.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
      })
      return fake
    },
  })
  t.after(() => handoffGuard.close())
  const handoffPort = Number(new URL(handoffGuard.proxy.server).port)

  const httpRes = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: handoffPort,
      method: 'GET',
      path: 'http://handoff.example:8080/test',
      headers: { host: 'handoff.example:8080' },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(httpRes, 502, 'HTTP handoff-gap ECONNRESET must return 502 cleanly')

  const connectStatus = await new Promise((resolve, reject) => {
    const sock = realConnect({ host: '127.0.0.1', port: handoffPort })
    let raw = ''
    sock.on('error', reject)
    sock.on('data', chunk => {
      raw += chunk.toString('latin1')
      if (raw.includes('\r\n\r\n')) {
        sock.destroy()
        resolve(raw.split('\r\n')[0])
      }
    })
    sock.write('CONNECT handoff.example:443 HTTP/1.1\r\nHost: handoff.example:443\r\n\r\n')
  })
  assert.match(connectStatus, /^HTTP\/1\.1 502 /, 'CONNECT handoff-gap ECONNRESET must return 502, never 200')
  assert.equal(handoffSockets.length, 2)
  assert.ok(handoffSockets.every(s => s.destroyed), 'handoff-errored sockets must be destroyed')
  assert.deepEqual(uncaught, [], 'handoff-gap ECONNRESET must never trigger uncaughtException')

  // 2) SOCKS5 createBufferedReader / openUpstreamSocksTunnel handoff-gap ECONNRESET:
  // real loopback SOCKS5 proxy answers greeting + CONNECT reply; right when createBufferedReader
  // detaches its `onError` listener after reading the reply (before httpRequest attaches), emit
  // ECONNRESET on the tracked socket. Must keep fallback guard (listenerCount === 1), absorb
  // ECONNRESET without uncaughtException, destroy the socket, return 502, and remove the guard on close.
  const socksServerSockets = new Set()
  const socksProxy = createTcpServer(sock => {
    socksServerSockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => socksServerSockets.delete(sock))
    sock.once('data', () => {
      sock.write(Buffer.from([0x05, 0x00]))
      sock.once('data', () => {
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
      })
    })
  })
  await new Promise(resolve => socksProxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of socksServerSockets) s.destroy()
    await new Promise(resolve => socksProxy.close(() => resolve()))
  })
  const socksPort = socksProxy.address().port

  let socksHandoffRstFired = false
  let socksListenerCountAtDetach = -1
  const socksClosed = Promise.withResolvers()
  const capturedSocks = []
  const socksHandoffGuard = await createBrowserGuardProxy({
    env: { ALL_PROXY: `socks5://127.0.0.1:${socksPort}` },
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connectSocket(opts) {
      const sock = realConnect(opts)
      capturedSocks.push(sock)
      sock.on('removeListener', event => {
        if (event !== 'error' || socksHandoffRstFired || sock.destroyed) return
        // Trigger after createBufferedReader reads the 10-byte SOCKS5 CONNECT reply (2 greeting + 10 reply).
        if (sock.bytesRead < 12) return
        socksHandoffRstFired = true
        socksListenerCountAtDetach = sock.listenerCount('error')
        sock.emit('error', Object.assign(new Error('SOCKS5 handoff ECONNRESET'), { code: 'ECONNRESET' }))
      })
      sock.once('close', () => socksClosed.resolve())
      return sock
    },
  })
  t.after(() => socksHandoffGuard.close())
  const socksHandoffPort = Number(new URL(socksHandoffGuard.proxy.server).port)

  const socksHandoffStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: socksHandoffPort,
      method: 'GET',
      path: 'http://socks-handoff.example:8080/ping',
      headers: { host: 'socks-handoff.example:8080' },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(socksHandoffStatus, 502, 'SOCKS5 handoff-gap ECONNRESET must return 502 cleanly')
  await Promise.race([
    socksClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SOCKS5 upstream socket did not close')), 2000)),
  ])
  assert.equal(socksHandoffRstFired, true, 'must deterministically hit SOCKS5 createBufferedReader detach gap')
  assert.equal(socksListenerCountAtDetach, 1, 'tracked socket must retain fallback error listener in handoff gap')
  assert.equal(capturedSocks[0].destroyed, true)
  assert.equal(capturedSocks[0].listenerCount('error'), 0, 'fallback error listener must be removed on close')
  assert.deepEqual(uncaught, [], 'SOCKS5 handoff-gap ECONNRESET must never trigger uncaughtException')

  // 3) Post-response real OS TCP RST (`resetAndDestroy`) after HTTP 200 completion:
  // client must receive 200 ok cleanly and late peer RST must never trigger uncaughtException.
  const serverSockets = new Set()
  let lastOriginSock = null
  const rawOrigin = createTcpServer(sock => {
    lastOriginSock = sock
    serverSockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => serverSockets.delete(sock))
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok')
    })
  })
  await new Promise(resolve => rawOrigin.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of serverSockets) s.destroy()
    await new Promise(resolve => rawOrigin.close(() => resolve()))
  })
  const rawOriginPort = rawOrigin.address().port

  const postGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => postGuard.close())
  const postPort = Number(new URL(postGuard.proxy.server).port)

  const okRes = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: postPort,
      method: 'GET',
      path: `http://post-rst.example:${rawOriginPort}/ping`,
      headers: { host: `post-rst.example:${rawOriginPort}` },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.deepEqual(okRes, { status: 200, body: 'ok' })
  lastOriginSock?.resetAndDestroy?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(uncaught, [], 'post-response late TCP RST must never trigger uncaughtException')
})

test('browser guard proxy blocks outbound dials after close() or premature client disconnect for both HTTP and CONNECT', async (t) => {
  const { createServer: createHttpServer, request: httpRequest } = await import('node:http')
  const { connect: realConnect } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  // 1) guard.close() while HTTP and CONNECT requests are paused in dnsLookup -> releasing DNS
  // afterwards must NEVER invoke connectSocket.
  let closeDialCount = 0
  let closeDnsEntered = 0
  const bothEntered = Promise.withResolvers()
  const releaseCloseDns = Promise.withResolvers()
  const closeGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => {
      closeDnsEntered += 1
      if (closeDnsEntered === 2) bothEntered.resolve()
      await releaseCloseDns.promise
      return [{ address: '127.0.0.1', family: 4 }]
    },
    connectSocket(opts) {
      closeDialCount += 1
      return realConnect(opts)
    },
  })
  t.after(() => {
    releaseCloseDns.resolve()
    return closeGuard.close()
  })
  const closePort = Number(new URL(closeGuard.proxy.server).port)

  const pendingHttp = httpRequest({
    agent: false,
    host: '127.0.0.1',
    port: closePort,
    method: 'GET',
    path: 'http://close-race-http.example:8080/',
    headers: { host: 'close-race-http.example:8080' },
  })
  pendingHttp.on('error', () => {})
  pendingHttp.end()

  const pendingConnect = realConnect({ host: '127.0.0.1', port: closePort })
  pendingConnect.on('error', () => {})
  pendingConnect.write('CONNECT close-race-connect.example:443 HTTP/1.1\r\nHost: close-race-connect.example:443\r\n\r\n')

  await Promise.race([
    bothEntered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('DNS lookups did not start')), 3000)),
  ])
  await closeGuard.close()
  releaseCloseDns.resolve()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(closeDialCount, 0, 'releasing DNS after guard.close() must trigger zero outbound dials')

  // 2) Premature client disconnect while HTTP and CONNECT requests are paused in dnsLookup ->
  // releasing DNS afterwards must trigger zero outbound dials, while a healthy request still works.
  const origin = createHttpServer((_req, res) => { res.writeHead(200); res.end('alive-ok') })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => origin.close(() => resolve())))
  const originPort = origin.address().port

  let disconnectDialCount = 0
  const httpDnsGate = Promise.withResolvers()
  const httpDnsEntered = Promise.withResolvers()
  const connectDnsGate = Promise.withResolvers()
  const connectDnsEntered = Promise.withResolvers()
  const liveGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async (host) => {
      if (host === 'abort-http.example') {
        httpDnsEntered.resolve()
        await httpDnsGate.promise
      } else if (host === 'abort-connect.example') {
        connectDnsEntered.resolve()
        await connectDnsGate.promise
      }
      return [{ address: '127.0.0.1', family: 4 }]
    },
    connectSocket(opts) {
      disconnectDialCount += 1
      return realConnect(opts)
    },
  })
  t.after(() => {
    httpDnsGate.resolve()
    connectDnsGate.resolve()
    return liveGuard.close()
  })
  const livePort = Number(new URL(liveGuard.proxy.server).port)

  const abortHttpReq = httpRequest({
    agent: false,
    host: '127.0.0.1',
    port: livePort,
    method: 'GET',
    path: `http://abort-http.example:${originPort}/cancelled`,
    headers: { host: `abort-http.example:${originPort}` },
  })
  abortHttpReq.on('error', () => {})
  abortHttpReq.end()
  await Promise.race([
    httpDnsEntered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('HTTP DNS lookup did not enter')), 3000)),
  ])
  abortHttpReq.destroy()

  const abortConnectSock = realConnect({ host: '127.0.0.1', port: livePort })
  abortConnectSock.on('error', () => {})
  abortConnectSock.write(`CONNECT abort-connect.example:${originPort} HTTP/1.1\r\nHost: abort-connect.example:${originPort}\r\n\r\n`)
  await Promise.race([
    connectDnsEntered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('CONNECT DNS lookup did not enter')), 3000)),
  ])
  abortConnectSock.destroy()

  // Wait briefly so the guard server observes both TCP disconnects before DNS resolves.
  await new Promise(resolve => setTimeout(resolve, 40))
  httpDnsGate.resolve()
  connectDnsGate.resolve()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(disconnectDialCount, 0, 'prematurely disconnected HTTP and CONNECT clients must trigger zero outbound dials')

  // Verify proxy remains healthy for subsequent normal requests.
  const healthy = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: livePort,
      method: 'GET',
      path: `http://healthy.example:${originPort}/ok`,
      headers: { host: `healthy.example:${originPort}` },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.deepEqual(healthy, { status: 200, body: 'alive-ok' })
  assert.equal(disconnectDialCount, 1)
})

test('browser guard proxy enforces bounded connectTimeoutMs across silent direct dials, HTTP CONNECT proxies, and SOCKS5 proxies', async (t) => {
  const { request: httpRequest } = await import('node:http')
  const { connect: realConnect, createServer: createTcpServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  // 1) Silent direct TCP dial (never emits connect or error) times out cleanly and destroys socket.
  const silentSockets = []
  const directGuard = await createBrowserGuardProxy({
    env: {},
    connectTimeoutMs: 75,
    connectFallbackDelayMs: 25,
    dnsLookup: async () => [{ address: '203.0.113.10', family: 4 }],
    connectSocket() {
      const silent = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true
            this.emit('close')
          }
        },
      })
      silentSockets.push(silent)
      return silent
    },
  })
  t.after(() => directGuard.close())
  const directPort = Number(new URL(directGuard.proxy.server).port)

  const startedAt = Date.now()
  const directHttpStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: directPort,
      method: 'GET',
      path: 'http://silent-direct.example:8080/',
      headers: { host: 'silent-direct.example:8080' },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(directHttpStatus, 504)
  assert.ok(Date.now() - startedAt < 2500, 'silent direct HTTP dial must fail within bounded timeout')

  const directConnectLine = await new Promise((resolve, reject) => {
    const sock = realConnect({ host: '127.0.0.1', port: directPort })
    let raw = ''
    sock.on('error', reject)
    sock.on('data', chunk => {
      raw += chunk.toString('latin1')
      if (raw.includes('\r\n\r\n')) {
        sock.destroy()
        resolve(raw.split('\r\n')[0])
      }
    })
    sock.write('CONNECT silent-direct.example:443 HTTP/1.1\r\nHost: silent-direct.example:443\r\n\r\n')
  })
  assert.match(directConnectLine, /^HTTP\/1\.1 504 /)
  assert.equal(silentSockets.length, 2)
  assert.ok(silentSockets.every(s => s.destroyed), 'timed-out silent direct sockets must be destroyed')

  // 2) Silent upstream HTTP CONNECT proxy (accepts TCP, reads CONNECT, never replies) times out
  // and destroys the upstream socket.
  let silentHttpAcceptedClosed = Promise.withResolvers()
  const silentHttpSockets = new Set()
  const silentHttpProxy = createTcpServer(sock => {
    silentHttpSockets.add(sock)
    sock.on('error', () => {})
    sock.resume()
    sock.once('close', () => {
      silentHttpSockets.delete(sock)
      silentHttpAcceptedClosed.resolve()
    })
  })
  await new Promise(resolve => silentHttpProxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of silentHttpSockets) s.destroy()
    await new Promise(resolve => silentHttpProxy.close(() => resolve()))
  })
  const silentHttpProxyPort = silentHttpProxy.address().port

  const httpProxyGuard = await createBrowserGuardProxy({
    env: { HTTPS_PROXY: `http://127.0.0.1:${silentHttpProxyPort}` },
    connectTimeoutMs: 75,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => httpProxyGuard.close())
  const httpProxyGuardPort = Number(new URL(httpProxyGuard.proxy.server).port)

  const upstreamConnectLine = await new Promise((resolve, reject) => {
    const sock = realConnect({ host: '127.0.0.1', port: httpProxyGuardPort })
    let raw = ''
    sock.on('error', reject)
    sock.on('data', chunk => {
      raw += chunk.toString('latin1')
      if (raw.includes('\r\n\r\n')) {
        sock.destroy()
        resolve(raw.split('\r\n')[0])
      }
    })
    sock.write('CONNECT silent-upstream.example:443 HTTP/1.1\r\nHost: silent-upstream.example:443\r\n\r\n')
  })
  assert.match(upstreamConnectLine, /^HTTP\/1\.1 504 /)
  await Promise.race([
    silentHttpAcceptedClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('silent HTTP proxy upstream socket did not close after timeout')), 2000)),
  ])

  // 3) Silent upstream SOCKS5 proxy (answers greeting then hangs on CONNECT) times out cleanly
  // and destroys the upstream socket.
  const silentSocksClosed = Promise.withResolvers()
  const silentSocksSockets = new Set()
  const silentSocksProxy = createTcpServer(sock => {
    silentSocksSockets.add(sock)
    sock.on('error', () => {})
    sock.once('data', () => {
      sock.write(Buffer.from([0x05, 0x00]))
      sock.resume()
    })
    sock.once('close', () => {
      silentSocksSockets.delete(sock)
      silentSocksClosed.resolve()
    })
  })
  await new Promise(resolve => silentSocksProxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of silentSocksSockets) s.destroy()
    await new Promise(resolve => silentSocksProxy.close(() => resolve()))
  })
  const silentSocksPort = silentSocksProxy.address().port

  const socksGuard = await createBrowserGuardProxy({
    env: { ALL_PROXY: `socks5://127.0.0.1:${silentSocksPort}` },
    connectTimeoutMs: 75,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => socksGuard.close())
  const socksGuardPort = Number(new URL(socksGuard.proxy.server).port)

  const socksStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: socksGuardPort,
      method: 'GET',
      path: 'http://silent-socks.example:8080/',
      headers: { host: 'silent-socks.example:8080' },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(socksStatus, 504)
  await Promise.race([
    silentSocksClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('silent SOCKS5 upstream socket did not close after timeout')), 2000)),
  ])

  // 4) Literal-IP HTTP absolute-form fallback after upstream proxy refuses CONNECT with 403
  // must ALSO bound its fallback dial via connectTimeoutMs and destroy the stalled fallback socket.
  const refuseConnectSockets = new Set()
  const refuseConnectProxy = createTcpServer(sock => {
    refuseConnectSockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => refuseConnectSockets.delete(sock))
    sock.once('data', () => {
      sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    })
  })
  await new Promise(resolve => refuseConnectProxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of refuseConnectSockets) s.destroy()
    await new Promise(resolve => refuseConnectProxy.close(() => resolve()))
  })
  const refuseConnectPort = refuseConnectProxy.address().port

  const stalledFallbackSockets = []
  const fallbackTimeoutGuard = await createBrowserGuardProxy({
    env: { HTTP_PROXY: `http://127.0.0.1:${refuseConnectPort}` },
    connectTimeoutMs: 75,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connectSocket() {
      const stalled = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true
            this.emit('close')
          }
        },
      })
      stalledFallbackSockets.push(stalled)
      return stalled
    },
  })
  t.after(() => fallbackTimeoutGuard.close())
  const fallbackTimeoutPort = Number(new URL(fallbackTimeoutGuard.proxy.server).port)

  const fallbackStartedAt = Date.now()
  const fallbackStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({
      agent: false,
      host: '127.0.0.1',
      port: fallbackTimeoutPort,
      method: 'GET',
      path: 'http://127.0.0.1:8080/fallback',
      headers: { host: '127.0.0.1:8080' },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(fallbackStatus, 504)
  assert.ok(Date.now() - fallbackStartedAt < 2500, 'stalled literal-IP fallback dial must time out cleanly')
  assert.equal(stalledFallbackSockets.length, 1)
  assert.equal(stalledFallbackSockets[0].destroyed, true, 'stalled fallback socket must be destroyed on timeout')
})

test('browser guard proxy handles CONNECT early tunnel data on disconnect, cap overflow, and ordered handoff', async (t) => {
  const { connect: realConnect, createServer: createTcpServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  // Upstream TCP collector: gathers all client bytes until client EOF, then replies with byte count.
  const receivedPayloads = []
  const tcpTarget = createTcpServer(sock => {
    const chunks = []
    sock.on('error', () => {})
    sock.on('data', chunk => chunks.push(chunk))
    sock.on('end', () => {
      const full = Buffer.concat(chunks)
      receivedPayloads.push(full)
      sock.end(`ACK:${full.length}`)
    })
  })
  await new Promise(resolve => tcpTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => tcpTarget.close(() => resolve())))
  const tcpPort = tcpTarget.address().port

  const gates = {
    'early-end.example': { entered: Promise.withResolvers(), release: Promise.withResolvers() },
    'early-destroy.example': { entered: Promise.withResolvers(), release: Promise.withResolvers() },
    'early-overflow.example': { entered: Promise.withResolvers(), release: Promise.withResolvers() },
    'early-keep.example': { entered: Promise.withResolvers(), release: Promise.withResolvers() },
  }
  let dialCount = 0
  const guard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async (host) => {
      const gate = gates[host]
      if (gate) {
        gate.entered.resolve()
        await gate.release.promise
      }
      return [{ address: '127.0.0.1', family: 4 }]
    },
    connectSocket(opts) {
      dialCount += 1
      return realConnect(opts)
    },
  })
  t.after(() => {
    for (const g of Object.values(gates)) g.release.resolve()
    return guard.close()
  })
  const guardPort = Number(new URL(guard.proxy.server).port)

  // 1a) Negative: client sends CONNECT, writes early tunnel bytes while DNS is gated, then calls end().
  // Proxy must drain the early bytes so FIN emits `end`, close the socket before DNS resolves, and dial 0 times.
  const endSock = realConnect({ host: '127.0.0.1', port: guardPort })
  endSock.on('error', () => {})
  let endDnsReleased = false
  let endClosedBeforeDns = false
  const endClosed = Promise.withResolvers()
  endSock.once('close', () => {
    if (!endDnsReleased) endClosedBeforeDns = true
    endClosed.resolve()
  })
  endSock.write(`CONNECT early-end.example:${tcpPort} HTTP/1.1\r\nHost: early-end.example:${tcpPort}\r\n\r\n`)
  await Promise.race([
    gates['early-end.example'].entered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('early-end DNS did not enter')), 3000)),
  ])
  await new Promise(resolve => endSock.write('early-tunnel-before-end', resolve))
  endSock.end()
  await Promise.race([
    endClosed.promise,
    new Promise(resolve => setTimeout(resolve, 120)),
  ])
  endDnsReleased = true
  gates['early-end.example'].release.resolve()
  await new Promise(resolve => setTimeout(resolve, 50))
  endSock.destroy()
  assert.equal(dialCount, 0, 'CONNECT client that writes early data then calls end() during DNS must trigger zero outbound dials')
  assert.equal(endClosedBeforeDns, true, 'proxy must detect early FIN after draining early CONNECT data before DNS resolves')

  // 1b) Negative: client sends CONNECT, writes early tunnel bytes while DNS is gated, then calls destroy().
  const destroySock = realConnect({ host: '127.0.0.1', port: guardPort })
  destroySock.on('error', () => {})
  destroySock.write(`CONNECT early-destroy.example:${tcpPort} HTTP/1.1\r\nHost: early-destroy.example:${tcpPort}\r\n\r\n`)
  await Promise.race([
    gates['early-destroy.example'].entered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('early-destroy DNS did not enter')), 3000)),
  ])
  await new Promise(resolve => destroySock.write('early-tunnel-before-destroy', resolve))
  destroySock.destroy()
  await new Promise(resolve => setTimeout(resolve, 50))
  gates['early-destroy.example'].release.resolve()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(dialCount, 0, 'CONNECT client that writes early data then calls destroy() during DNS must trigger zero outbound dials')

  // 2) Negative: client writes early tunnel data exceeding the 64 KiB cap while DNS is gated.
  // Proxy must abort and close immediately before DNS resolves and trigger zero outbound dials.
  const overflowSock = realConnect({ host: '127.0.0.1', port: guardPort })
  overflowSock.on('error', () => {})
  let overflowResp = ''
  overflowSock.on('data', chunk => { overflowResp += chunk.toString('latin1') })
  let overflowDnsReleased = false
  let overflowClosedBeforeDns = false
  const overflowClosed = Promise.withResolvers()
  overflowSock.once('close', () => {
    if (!overflowDnsReleased) overflowClosedBeforeDns = true
    overflowClosed.resolve()
  })
  overflowSock.write(`CONNECT early-overflow.example:${tcpPort} HTTP/1.1\r\nHost: early-overflow.example:${tcpPort}\r\n\r\n`)
  await Promise.race([
    gates['early-overflow.example'].entered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('early-overflow DNS did not enter')), 3000)),
  ])
  overflowSock.write(Buffer.alloc(65 * 1024, 0x61))
  await Promise.race([
    overflowClosed.promise,
    new Promise(resolve => setTimeout(resolve, 200)),
  ])
  overflowDnsReleased = true
  gates['early-overflow.example'].release.resolve()
  await new Promise(resolve => setTimeout(resolve, 50))
  overflowSock.destroy()
  assert.equal(dialCount, 0, 'oversized early CONNECT payload must abort without outbound dial')
  assert.equal(overflowClosedBeforeDns, true, 'oversized early CONNECT payload must close connection before DNS resolves')
  if (overflowResp.length > 0) {
    assert.match(overflowResp, /^HTTP\/1\.1 413 /)
  }

  // 3) Positive: client stays connected, sending inline `head` + multi-chunk early tunnel data (including
  // a 24 KiB block exercising backpressure drain) during DNS, then follow-up data after 200 Established.
  // Upstream must receive `head + early + follow-up` in exact order with zero loss or duplication.
  const inlineHead = Buffer.from('HEAD-1|')
  const earlyPartA = Buffer.from('EARLY-2A|')
  const earlyPartB = Buffer.alloc(24 * 1024, 0x45)
  const followUp = Buffer.from('|FOLLOWUP-3-END')
  const expectedFull = Buffer.concat([inlineHead, earlyPartA, earlyPartB, followUp])

  const keepSock = realConnect({ host: '127.0.0.1', port: guardPort })
  const headerDone = Promise.withResolvers()
  const replyDone = Promise.withResolvers()
  let responseHead = ''
  const replyChunks = []
  let headerParsed = false
  keepSock.on('error', err => {
    headerDone.reject(err)
    replyDone.reject(err)
  })
  keepSock.on('data', chunk => {
    if (!headerParsed) {
      responseHead += chunk.toString('latin1')
      const marker = responseHead.indexOf('\r\n\r\n')
      if (marker !== -1) {
        headerParsed = true
        const statusLine = responseHead.slice(0, responseHead.indexOf('\r\n'))
        const rest = responseHead.slice(marker + 4)
        if (rest.length > 0) replyChunks.push(Buffer.from(rest, 'latin1'))
        headerDone.resolve(statusLine)
      }
      return
    }
    replyChunks.push(chunk)
  })
  keepSock.on('end', () => replyDone.resolve(Buffer.concat(replyChunks).toString('utf8')))

  keepSock.write(Buffer.concat([
    Buffer.from(`CONNECT early-keep.example:${tcpPort} HTTP/1.1\r\nHost: early-keep.example:${tcpPort}\r\n\r\n`),
    inlineHead,
  ]))
  await Promise.race([
    gates['early-keep.example'].entered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('early-keep DNS did not enter')), 3000)),
  ])
  await new Promise(resolve => keepSock.write(earlyPartA, resolve))
  await new Promise(resolve => keepSock.write(earlyPartB, resolve))
  await new Promise(resolve => setTimeout(resolve, 30))
  gates['early-keep.example'].release.resolve()

  const statusLine = await Promise.race([
    headerDone.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('CONNECT 200 did not arrive')), 3000)),
  ])
  assert.match(statusLine, /^HTTP\/1\.1 200 /)
  keepSock.write(followUp)
  keepSock.end()

  const ack = await Promise.race([
    replyDone.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream tunnel reply did not arrive')), 3000)),
  ])
  assert.equal(dialCount, 1, 'only the connected CONNECT tunnel should dial outbound')
  assert.equal(receivedPayloads.length, 1)
  assert.equal(receivedPayloads[0].length, expectedFull.length, 'upstream must receive exact byte count with no loss or duplication')
  assert.ok(receivedPayloads[0].equals(expectedFull), 'upstream must receive head + early chunks + post-200 data in exact order')
  assert.equal(ack, `ACK:${expectedFull.length}`)
})

test('browser guard proxy releases server sockets after CONNECT error responses even when trailing client bytes arrive', async (t) => {
  const { connect: realConnect } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  const waitForZeroSockets = async (guard, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (guard.activeSocketCount > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return guard.activeSocketCount
  }

  // 1) DNS lookup failure (`!pinned.ok` -> 502) and metadata rejection (`403`):
  // client sends 4 trailing bytes + end() during the error response handoff.
  // Client must receive the complete status line and the server must close and release its FD.
  const dnsEntered = Promise.withResolvers()
  const dnsRelease = Promise.withResolvers()
  const dnsGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async (host) => {
      if (host === 'dns-fail-tail.example') {
        dnsEntered.resolve()
        await dnsRelease.promise
      }
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  t.after(() => {
    dnsRelease.resolve()
    return dnsGuard.close()
  })
  const dnsPort = Number(new URL(dnsGuard.proxy.server).port)
  assert.equal(dnsGuard.activeSocketCount, 0)

  // 1a) DNS failure (502) with 4-byte trailing payload + end() during error response handoff.
  const dnsFailSock = realConnect({ host: '127.0.0.1', port: dnsPort })
  let dnsFailResp = ''
  let dnsFailTailSent = false
  const dnsFailClosed = Promise.withResolvers()
  dnsFailSock.on('error', () => {})
  dnsFailSock.on('data', chunk => {
    dnsFailResp += chunk.toString('latin1')
    if (!dnsFailTailSent) {
      dnsFailTailSent = true
      dnsFailSock.write('tail')
      dnsFailSock.end()
    }
  })
  dnsFailSock.once('close', () => dnsFailClosed.resolve())
  dnsFailSock.write('CONNECT dns-fail-tail.example:443 HTTP/1.1\r\nHost: dns-fail-tail.example:443\r\n\r\n')
  await Promise.race([
    dnsEntered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('DNS lookup did not enter')), 3000)),
  ])
  assert.equal(dnsGuard.activeSocketCount, 1, 'guard must track the active server-side CONNECT socket')
  dnsRelease.resolve()
  await Promise.race([
    dnsFailClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('client socket did not close after 502')), 3000)),
  ])
  assert.match(dnsFailResp, /^HTTP\/1\.1 502 Bad Gateway\r\n/, 'client must receive complete 502 status line')
  assert.equal(await waitForZeroSockets(dnsGuard), 0, 'server socket must close and release FD after 502 with trailing client bytes')

  // 1b) Metadata host rejection (403) with 4-byte trailing payload + end().
  const metaSock = realConnect({ host: '127.0.0.1', port: dnsPort })
  let metaResp = ''
  let metaTailSent = false
  const metaClosed = Promise.withResolvers()
  metaSock.on('error', () => {})
  metaSock.on('data', chunk => {
    metaResp += chunk.toString('latin1')
    if (!metaTailSent) {
      metaTailSent = true
      metaSock.write('tail')
      metaSock.end()
    }
  })
  metaSock.once('close', () => metaClosed.resolve())
  metaSock.write('CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n')
  await Promise.race([
    metaClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('client socket did not close after 403')), 3000)),
  ])
  assert.match(metaResp, /^HTTP\/1\.1 403 Forbidden\r\n/, 'client must receive complete 403 status line')
  assert.equal(await waitForZeroSockets(dnsGuard), 0, 'server socket must close and release FD after 403 with trailing client bytes')

  // 1c) Client never calls end() after receiving 502: server must still destroy its socket and release FD.
  const silentPeerSock = realConnect({ host: '127.0.0.1', port: dnsPort })
  let silentPeerResp = ''
  const silentPeerHead = Promise.withResolvers()
  silentPeerSock.on('error', () => {})
  silentPeerSock.on('data', chunk => {
    silentPeerResp += chunk.toString('latin1')
    if (silentPeerResp.includes('\r\n\r\n')) silentPeerHead.resolve()
  })
  silentPeerSock.write('CONNECT dns-fail-no-fin.example:443 HTTP/1.1\r\nHost: dns-fail-no-fin.example:443\r\n\r\n')
  await Promise.race([
    silentPeerHead.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('502 response did not arrive')), 3000)),
  ])
  assert.match(silentPeerResp, /^HTTP\/1\.1 502 Bad Gateway\r\n/)
  assert.equal(await waitForZeroSockets(dnsGuard), 0, 'server socket must close promptly even if peer does not send FIN')
  silentPeerSock.destroy()

  // 2) Dial failure (`connectSocket` error -> catch 502 branch) with 4-byte trailing payload + end().
  const dialGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connectSocket() {
      const sock = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true
            this.emit('close')
          }
        },
      })
      queueMicrotask(() => sock.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })))
      return sock
    },
  })
  t.after(() => dialGuard.close())
  const dialPort = Number(new URL(dialGuard.proxy.server).port)

  const dialFailSock = realConnect({ host: '127.0.0.1', port: dialPort })
  let dialFailResp = ''
  let dialFailTailSent = false
  const dialFailClosed = Promise.withResolvers()
  dialFailSock.on('error', () => {})
  dialFailSock.on('data', chunk => {
    dialFailResp += chunk.toString('latin1')
    if (!dialFailTailSent) {
      dialFailTailSent = true
      dialFailSock.write('tail')
      dialFailSock.end()
    }
  })
  dialFailSock.once('close', () => dialFailClosed.resolve())
  dialFailSock.write('CONNECT dial-fail-tail.example:443 HTTP/1.1\r\nHost: dial-fail-tail.example:443\r\n\r\n')
  await Promise.race([
    dialFailClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('client socket did not close after dial 502')), 3000)),
  ])
  assert.match(dialFailResp, /^HTTP\/1\.1 502 Bad Gateway\r\n/, 'client must receive complete 502 status line on dial failure')
  assert.equal(await waitForZeroSockets(dialGuard), 0, 'server socket must close and release FD after dial 502 with trailing client bytes')
})

test('browser guard proxy releases paused allowHalfOpen CONNECT clientSocket when upstream ends cleanly before pipe()', async (t) => {
  const { Duplex } = await import('node:stream')
  const { connect: realConnect, createServer: createTcpServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  const waitForZeroSockets = async (guard, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (guard.activeSocketCount > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return guard.activeSocketCount
  }

  const runEarlyUpstreamFinCase = async ({ host, callClientEnd, clientAllowHalfOpen }) => {
    const finGate = Promise.withResolvers()
    const writeEntered = Promise.withResolvers()
    const dnsEntered = Promise.withResolvers()
    const dnsGate = Promise.withResolvers()
    const upstreamClosed = Promise.withResolvers()
    let upstreamStateAtEnd = null
    const upstreamSockets = []

    const tcpTarget = createTcpServer(sock => {
      upstreamSockets.push(sock)
      sock.on('error', () => {})
      sock.pause()
      finGate.promise.then(() => {
        if (!sock.destroyed) sock.end('EARLY-UPSTREAM-FIN')
      })
    })
    await new Promise(resolve => tcpTarget.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      finGate.resolve()
      for (const s of upstreamSockets) s.destroy()
      return new Promise(resolve => tcpTarget.close(() => resolve()))
    })
    const targetPort = tcpTarget.address().port

    const guard = await createBrowserGuardProxy({
      env: {},
      dnsLookup: async () => {
        dnsEntered.resolve()
        await dnsGate.promise
        return [{ address: '127.0.0.1', family: 4 }]
      },
      connectSocket(opts) {
        const sock = realConnect(opts)
        const origWrite = sock.write.bind(sock)
        sock.write = (...args) => {
          origWrite(...args)
          writeEntered.resolve()
          // Force waitForWritableDrain() deterministically.
          return false
        }
        sock.once('close', () => {
          upstreamStateAtEnd = {
            readableEnded: sock.readableEnded,
            writableEnded: sock.writableEnded,
            destroyed: sock.destroyed,
          }
          upstreamClosed.resolve()
        })
        return sock
      },
    })
    t.after(() => {
      dnsGate.resolve()
      finGate.resolve()
      return guard.close()
    })
    const guardPort = Number(new URL(guard.proxy.server).port)

    const client = realConnect({ host: '127.0.0.1', port: guardPort, allowHalfOpen: clientAllowHalfOpen })
    let clientData = ''
    const clientEnded = Promise.withResolvers()
    const clientClosed = Promise.withResolvers()
    client.on('error', () => {})
    client.on('data', chunk => { clientData += chunk.toString('latin1') })
    client.once('end', () => clientEnded.resolve())
    client.once('close', () => clientClosed.resolve())

    client.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`)
    await Promise.race([
      dnsEntered.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} DNS did not enter`)), 3000)),
    ])
    await new Promise(resolve => client.write(Buffer.alloc(1024, 0x42), resolve))
    dnsGate.resolve()

    await Promise.race([
      writeEntered.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} upstream write did not enter`)), 3000)),
    ])
    // Send trailing bytes while server-side clientSocket is paused waiting on drain.
    await new Promise(resolve => client.write('TRAILING-AFTER-PAUSE', resolve))
    await new Promise(resolve => setTimeout(resolve, 20))
    finGate.resolve()

    await Promise.race([
      upstreamClosed.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} upstream did not close`)), 3000)),
    ])
    await Promise.race([
      clientEnded.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} client did not receive FIN`)), 3000)),
    ])
    assert.equal(upstreamStateAtEnd.readableEnded, true, `${host}: upstream must end cleanly with readableEnded=true`)
    assert.equal(clientData, 'HTTP/1.1 200 Connection Established\r\n\r\nEARLY-UPSTREAM-FIN')

    if (callClientEnd) {
      client.end()
      await Promise.race([
        clientClosed.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} client did not close after end()`)), 3000)),
      ])
      assert.equal(client.destroyed, true)
    }
    assert.equal(await waitForZeroSockets(guard), 0, `${host}: server must release paused allowHalfOpen clientSocket FD`)
    client.destroy()
  }

  // 1) Client sends trailing bytes after pause and calls end() (exact P1 leak reproduction).
  await runEarlyUpstreamFinCase({ host: 'early-fin-end.example', callClientEnd: true, clientAllowHalfOpen: false })

  // 2) Client uses allowHalfOpen and never calls end(): server must still destroy its socket once response flushes.
  await runEarlyUpstreamFinCase({ host: 'early-fin-no-end.example', callClientEnd: false, clientAllowHalfOpen: true })

  // 3) Upstream is already readableEnded & writableEnded before upstreamSocket.pipe(clientSocket) attaches.
  const alreadyEndedGuard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connectSocket() {
      const sock = new Duplex({
        read() { this.push(null) },
        write(_chunk, _enc, cb) { cb() },
      })
      sock.push(null)
      sock.resume()
      sock.end()
      queueMicrotask(() => sock.emit('connect'))
      return sock
    },
  })
  t.after(() => alreadyEndedGuard.close())
  const alreadyEndedPort = Number(new URL(alreadyEndedGuard.proxy.server).port)

  const endedClient = realConnect({ host: '127.0.0.1', port: alreadyEndedPort })
  let endedResp = ''
  const endedClosed = Promise.withResolvers()
  endedClient.on('error', () => {})
  endedClient.on('data', chunk => { endedResp += chunk.toString('latin1') })
  endedClient.once('close', () => endedClosed.resolve())
  endedClient.write('CONNECT pre-ended.example:443 HTTP/1.1\r\nHost: pre-ended.example:443\r\n\r\n')
  await Promise.race([
    endedClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('pre-ended client socket did not close')), 3000)),
  ])
  assert.equal(endedResp, 'HTTP/1.1 200 Connection Established\r\n\r\n')
  assert.equal(endedClient.destroyed, true)
  assert.equal(await waitForZeroSockets(alreadyEndedGuard), 0, 'server must close clientSocket when upstream ended before pipe()')
})

test('browser guard proxy continues Happy Eyeballs fallback when a staggered attempt returns an already-destroyed socket', async (t) => {
  const { connect: realConnect, createServer: createTcpServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  const waitForZeroSockets = async (guard, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (guard.activeSocketCount > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return guard.activeSocketCount
  }

  const tcpTarget = createTcpServer(sock => {
    sock.on('error', () => {})
    sock.end('C-OK')
  })
  await new Promise(resolve => tcpTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => tcpTarget.close(() => resolve())))
  const targetPort = tcpTarget.address().port

  // 1) [A (stalls), B (synchronously destroyed), C (connects)]: C must be dialed promptly instead of stalling until timeout.
  const dialed = []
  let stalledDestroyed = false
  const guard = await createBrowserGuardProxy({
    env: {},
    connectFallbackDelayMs: 25,
    connectTimeoutMs: 1500,
    dnsLookup: async () => [
      { address: '2001:db8::1', family: 6 },
      { address: '2001:db8::2', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ],
    connectSocket(opts) {
      dialed.push(opts.host)
      if (opts.host === '2001:db8::1') {
        return Object.assign(new EventEmitter(), {
          destroyed: false,
          destroy() {
            if (!this.destroyed) {
              this.destroyed = true
              stalledDestroyed = true
              this.emit('close')
            }
          },
        })
      }
      if (opts.host === '2001:db8::2') {
        return Object.assign(new EventEmitter(), {
          destroyed: true,
          destroy() {},
        })
      }
      return realConnect(opts)
    },
  })
  t.after(() => guard.close())
  const guardPort = Number(new URL(guard.proxy.server).port)

  const startedAt = Date.now()
  const client = realConnect({ host: '127.0.0.1', port: guardPort })
  let data = ''
  const closed = Promise.withResolvers()
  client.on('error', () => {})
  client.on('data', chunk => { data += chunk.toString('latin1') })
  client.once('close', () => closed.resolve())
  client.write(`CONNECT p2-happy-eyeballs.example:${targetPort} HTTP/1.1\r\nHost: p2-happy-eyeballs.example:${targetPort}\r\n\r\n`)
  await Promise.race([
    closed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Happy Eyeballs CONNECT did not finish')), 2000)),
  ])
  const elapsedMs = Date.now() - startedAt
  assert.deepEqual(dialed, ['2001:db8::1', '2001:db8::2', '127.0.0.1'])
  assert.equal(data, 'HTTP/1.1 200 Connection Established\r\n\r\nC-OK')
  assert.equal(stalledDestroyed, true, 'losing stalled socket must be destroyed when candidate C connects')
  assert.ok(elapsedMs < 1000, `expected prompt fallback well before 1500ms timeout, got ${elapsedMs}ms`)
  assert.equal(await waitForZeroSockets(guard), 0)

  // 2) [A (destroyed), B (destroyed)]: both dialed and immediately rejected with 502.
  const allDestroyedDialed = []
  const failGuard = await createBrowserGuardProxy({
    env: {},
    connectFallbackDelayMs: 200,
    connectTimeoutMs: 1500,
    dnsLookup: async () => [
      { address: '2001:db8::1', family: 6 },
      { address: '2001:db8::2', family: 6 },
    ],
    connectSocket(opts) {
      allDestroyedDialed.push(opts.host)
      return Object.assign(new EventEmitter(), {
        destroyed: true,
        destroy() {},
      })
    },
  })
  t.after(() => failGuard.close())
  const failPort = Number(new URL(failGuard.proxy.server).port)

  const failClient = realConnect({ host: '127.0.0.1', port: failPort })
  let failData = ''
  const failClosed = Promise.withResolvers()
  failClient.on('error', () => {})
  failClient.on('data', chunk => { failData += chunk.toString('latin1') })
  failClient.once('close', () => failClosed.resolve())
  failClient.write('CONNECT p2-all-destroyed.example:443 HTTP/1.1\r\nHost: p2-all-destroyed.example:443\r\n\r\n')
  await Promise.race([
    failClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('all-destroyed CONNECT did not fail')), 1500)),
  ])
  assert.deepEqual(allDestroyedDialed, ['2001:db8::1', '2001:db8::2'])
  assert.match(failData, /^HTTP\/1\.1 502 Bad Gateway\r\n/)
  assert.equal(await waitForZeroSockets(failGuard), 0)
})

test('browser guard proxy releases allowHalfOpen sockets after steady-state upstream-first CONNECT close and Upgrade 403', async (t) => {
  const { connect: realConnect, createServer: createTcpServer } = await import('node:net')
  const { createBrowserGuardProxy } = await import('../src/host/browser/proxy.js')

  const waitForZeroSockets = async (guard, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (guard.activeSocketCount > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return guard.activeSocketCount
  }

  const tcpTarget = createTcpServer(sock => {
    sock.on('error', () => {})
    sock.once('data', () => {
      sock.end('UPSTREAM-FINAL')
    })
  })
  await new Promise(resolve => tcpTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => tcpTarget.close(() => resolve())))
  const targetPort = tcpTarget.address().port

  const guard = await createBrowserGuardProxy({
    env: {},
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  t.after(() => guard.close())
  const guardPort = Number(new URL(guard.proxy.server).port)

  const runSteadyStateCase = async ({ host, trailingBytes, callClientEnd }) => {
    const client = realConnect({ host: '127.0.0.1', port: guardPort, allowHalfOpen: true })
    let data = ''
    const established = Promise.withResolvers()
    const clientEnded = Promise.withResolvers()
    const clientClosed = Promise.withResolvers()
    client.on('error', () => {})
    client.on('data', chunk => {
      data += chunk.toString('latin1')
      if (data.includes('\r\n\r\n')) established.resolve()
    })
    client.once('end', () => clientEnded.resolve())
    client.once('close', () => clientClosed.resolve())

    client.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`)
    await Promise.race([
      established.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} CONNECT 200 did not arrive`)), 3000)),
    ])
    // Establish steady-state tunnel traffic so upstream replies and sends FIN first.
    client.write('CLIENT-HELLO')
    await Promise.race([
      clientEnded.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} client did not receive upstream FIN`)), 3000)),
    ])
    assert.equal(data, 'HTTP/1.1 200 Connection Established\r\n\r\nUPSTREAM-FINAL')

    if (trailingBytes) {
      await new Promise(resolve => client.write(trailingBytes, resolve))
    }
    if (callClientEnd) {
      client.end()
      await Promise.race([
        clientClosed.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${host} client did not close after end()`)), 3000)),
      ])
      assert.equal(client.destroyed, true, `${host}: client socket must close cleanly after upstream-first teardown`)
    }
    assert.equal(await waitForZeroSockets(guard), 0, `${host}: proxy must release allowHalfOpen clientSocket FD`)
    client.destroy()
  }

  // 1a) Client sends TLS close_notify + FIN after upstream already closed cleanly.
  await runSteadyStateCase({ host: 'steady-tail-end.example', trailingBytes: 'TLS-CLOSE-NOTIFY', callClientEnd: true })
  // 1b) Client sends TLS close_notify and stays half-open without sending FIN.
  await runSteadyStateCase({ host: 'steady-tail-no-end.example', trailingBytes: 'TLS-CLOSE-NOTIFY', callClientEnd: false })
  // 1c) Client sends no trailing bytes and stays half-open without sending FIN.
  await runSteadyStateCase({ host: 'steady-silent-no-end.example', trailingBytes: null, callClientEnd: false })

  // 2a) Non-CONNECT Upgrade 403 with trailing bytes + FIN must release server socket FD.
  const upgEndClient = realConnect({ host: '127.0.0.1', port: guardPort, allowHalfOpen: true })
  let upgEndResp = ''
  const upgEndReceived = Promise.withResolvers()
  const upgEndClosed = Promise.withResolvers()
  upgEndClient.on('error', () => {})
  upgEndClient.on('data', chunk => {
    upgEndResp += chunk.toString('latin1')
    if (upgEndResp.includes('\r\n\r\n')) upgEndReceived.resolve()
  })
  upgEndClient.once('close', () => upgEndClosed.resolve())
  upgEndClient.write('GET http://example.com/ws HTTP/1.1\r\nHost: example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  await Promise.race([
    upgEndReceived.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Upgrade 403 did not arrive')), 3000)),
  ])
  assert.equal(upgEndResp, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  await new Promise(resolve => upgEndClient.write('tail', resolve))
  upgEndClient.end()
  await Promise.race([
    upgEndClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Upgrade 403 client did not close after tail + end()')), 3000)),
  ])
  assert.equal(upgEndClient.destroyed, true)
  assert.equal(await waitForZeroSockets(guard), 0, 'proxy must release Upgrade 403 socket FD after trailing bytes + FIN')

  // 2b) Non-CONNECT Upgrade 403 when client never sends FIN must still release server socket FD.
  const upgSilentClient = realConnect({ host: '127.0.0.1', port: guardPort, allowHalfOpen: true })
  let upgSilentResp = ''
  const upgSilentReceived = Promise.withResolvers()
  upgSilentClient.on('error', () => {})
  upgSilentClient.on('data', chunk => {
    upgSilentResp += chunk.toString('latin1')
    if (upgSilentResp.includes('\r\n\r\n')) upgSilentReceived.resolve()
  })
  upgSilentClient.write('GET http://example.com/ws HTTP/1.1\r\nHost: example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  await Promise.race([
    upgSilentReceived.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('silent Upgrade 403 did not arrive')), 3000)),
  ])
  assert.equal(upgSilentResp, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  assert.equal(await waitForZeroSockets(guard), 0, 'proxy must release Upgrade 403 socket FD even without client FIN')
  upgSilentClient.destroy()
})
