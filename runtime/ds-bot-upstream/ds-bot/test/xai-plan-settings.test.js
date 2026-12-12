import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/xai-plan-settings.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, external: ['react'],
})
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'object' && node !== null ? textOf(node.props?.children) : node == null ? '' : String(node)
const buttons = node => Array.isArray(node) ? node.flatMap(buttons) : node && typeof node === 'object' ? [...(node.type === 'button' ? [node] : []), ...buttons(node.props?.children)] : []
const inputs = node => Array.isArray(node) ? node.flatMap(inputs) : node && typeof node === 'object' ? [...(node.type === 'input' ? [node] : []), ...inputs(node.props?.children)] : []

function depsChanged(prev, next) {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function bench(overrides = {}, { withWindow = false, denyBlankWindow = false } = {}) {
  const cells = [], cleanups = [], timers = new Map()
  const openedWindows = []
  const openedUrls = []
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = initial
      return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
    },
    useRef(initial) { const index = cursor++; return cells[index] ??= { current: initial } },
    useEffect(effect, deps) {
      const index = cursor++
      const slot = cells[index]
      if (!slot || depsChanged(slot.deps, deps)) {
        slot?.cleanup?.()
        const cleanup = effect()
        cells[index] = { deps, cleanup }
        cleanups[index] = cleanup
      }
    },
  }
  const module = { exports: {} }
  const sandbox = {
    module, exports: module.exports, require: () => react,
    setTimeout(fn) { const id = Symbol(); timers.set(id, fn); return id },
    clearTimeout: id => timers.delete(id),
  }
  if (withWindow || denyBlankWindow) {
    sandbox.window = {
      open: (url = '') => {
        openedUrls.push(String(url))
        if (denyBlankWindow) return null
        const win = { closed: false, navigated: [], location: { replace(nextUrl) { win.navigated.push(nextUrl) } }, close() { win.closed = true } }
        openedWindows.push(win)
        return win
      },
    }
  }
  runInNewContext(outputFiles[0].text, sandbox)
  const calls = []
  const actions = {
    xaiPlan: async () => ({ state: 'signed-out' }),
    xaiPlanSignIn: async () => ({ state: 'signing-in', pending: { kind: 'device', userCode: 'ABCD-1234', verificationUri: 'https://auth.x.ai/device' } }),
    xaiPlanCode: async () => ({ state: 'connected' }),
    xaiPlanSignOut: async () => ({ state: 'signed-out', remoteRevocationConfirmed: false }),
    xaiPlanCancel: async () => ({ state: 'signed-out' }),
    xaiPlanModels: async () => [],
    providers: async () => { calls.push('providers'); return { providers: [] } },
    refreshModels: () => calls.push('models'),
    ...overrides,
  }
  const render = (extraProps = {}) => {
    cursor = 0
    // Intentionally pass a brand-new `apply` arrow function every render, matching ProviderEditor.
    const node = module.exports.XaiPlanSettings({ actions, apply: promise => promise, provider: { models: [] }, ...extraProps })
    return module.exports.XaiPlanControls(node.props)
  }
  const renderControls = (props) => {
    cursor = 0
    return module.exports.XaiPlanControls(props)
  }
  return {
    render, calls, timers, openedWindows, openedUrls,
    controls: renderControls,
    cleanup: () => cleanups.forEach(cleanup => cleanup?.()),
    click: label => buttons(render()).find(node => textOf(node) === label)?.props.onClick(),
  }
}

test('all xAI plan states render exact controls without exposing credentials', () => {
  const cases = [
    [{ state: 'signed-out' }, ['Sign in with SpaceXSI']],
    [{ state: 'signing-in', pending: { kind: 'device', userCode: 'WXYZ-9876', verificationUri: 'https://auth.x.ai/device' } }, ['Open again', 'Cancel', 'Copy']],
    [{ state: 'signing-in', pending: { kind: 'browser', url: 'https://auth.x.ai/oauth2/authorize' } }, ['Open again', 'Cancel', 'Use a device code instead', 'Did not come back here?']],
    [{ state: 'connected', account: { name: 'Ada', email: 'ada@xai.example' } }, ['Refresh models', 'Sign out']],
    [{ state: 'needs-sign-in', account: { email: 'ada@xai.example' } }, ['Sign in with SpaceXSI', 'Sign out']],
    [{ state: 'temporarily-unavailable', error: 'HTTP 403 tier limit' }, ['Retry', 'Sign out']],
  ]
  for (const [status, labels] of cases) {
    const b = bench()
    const tree = b.controls({ status, operate: () => {} })
    assert.deepEqual(buttons(tree).map(textOf), labels)
    assert.doesNotMatch(textOf(tree), /API key|token|relay/i)
    if (status.pending?.userCode) assert.match(textOf(tree), /WXYZ-9876/)
    if (status.error) assert.match(textOf(tree), /HTTP 403 tier limit/)
  }
})

test('primary sign-in uses browser flow and signing-in offers switching to device code', () => {
  const b = bench()
  const sent = []
  const signedOut = b.controls({ status: { state: 'signed-out' }, operate: (...args) => sent.push(args) })
  buttons(signedOut).find(node => textOf(node) === 'Sign in with SpaceXSI').props.onClick()
  const browserPending = b.controls({
    status: { state: 'signing-in', pending: { kind: 'browser', url: 'https://auth.x.ai/oauth2/authorize' } },
    operate: (...args) => sent.push(args),
  })
  buttons(browserPending).find(node => textOf(node) === 'Use a device code instead').props.onClick()
  assert.deepEqual(structuredClone(sent), [
    ['sign-in', { method: 'browser' }],
    ['sign-in', { method: 'device' }],
  ])
})

test('browser sign-in manual fallback reveals paste input, submits callback code, and resets when leaving browser flow', () => {
  const b = bench()
  const sent = []
  const status = { state: 'signing-in', pending: { kind: 'browser', url: 'https://auth.x.ai/oauth2/authorize' } }
  const first = b.controls({ status, operate: (...args) => sent.push(args) })
  buttons(first).find(node => textOf(node) === 'Did not come back here?').props.onClick()
  const second = b.controls({ status, operate: (...args) => sent.push(args) })
  inputs(second)[0].props.onChange({ target: { value: 'http://127.0.0.1:56121/callback?code=abc&state=st' } })
  const third = b.controls({ status, operate: (...args) => sent.push(args) })
  buttons(third).find(node => textOf(node) === 'Finish sign-in').props.onClick()
  assert.deepEqual(structuredClone(sent), [['code', { input: 'http://127.0.0.1:56121/callback?code=abc&state=st' }]])

  // Leaving browser signing-in and returning must NOT retain old pasteInput or expanded pasting state.
  b.controls({ status: { state: 'signed-out' }, operate: () => {} })
  const reopened = b.controls({ status, operate: () => {} })
  assert.equal(inputs(reopened).length, 0)
  assert.ok(buttons(reopened).some(node => textOf(node) === 'Did not come back here?'))
})

test('parent re-render with fresh apply arrow during in-flight operation neither restarts polling nor locks buttons', async () => {
  const modelsReq = deferred()
  let polls = 0
  const b = bench({
    xaiPlan: async () => { polls += 1; return { state: 'connected' } },
    xaiPlanModels: () => modelsReq.promise,
  })
  b.render()
  await settle()
  assert.equal(polls, 1)

  const refreshP = b.click('Refresh models')
  // Parent re-renders repeatedly with new `apply` function references while request is in flight.
  b.render()
  b.render()
  assert.equal(polls, 1, 'polling effect must not re-fire on new apply prop identity')

  modelsReq.resolve([{ id: 'grok-4.3' }])
  await refreshP
  // Buttons must NOT be permanently disabled after completion.
  const finalButtons = buttons(b.render())
  assert.equal(finalButtons.find(node => textOf(node) === 'Refresh models').props.disabled, false)
  b.cleanup()
})

test('polling transition into connected and catalogRev increments automatically refresh providers and models, and stop on unmount', async () => {
  let step = 0
  const b = bench({
    xaiPlan: async () => {
      step += 1
      if (step === 1) return { state: 'signing-in', pending: { kind: 'device', userCode: 'CODE-1', verificationUri: 'https://auth.x.ai/device' } }
      if (step === 2) return { state: 'connected', account: { email: 'ada@xai.example' }, catalogRev: 0 }
      return { state: 'connected', account: { email: 'ada@xai.example' }, catalogRev: 1 }
    },
  })
  b.render()
  await settle()
  assert.deepEqual(b.calls, [])
  const poll1 = [...b.timers.values()][0]
  b.timers.clear()
  await poll1()
  assert.deepEqual(b.calls, ['providers', 'models'])
  // Subsequent background model sync increments catalogRev while already connected -> refreshes again!
  const poll2 = [...b.timers.values()][0]
  b.timers.clear()
  await poll2()
  assert.deepEqual(b.calls, ['providers', 'models', 'providers', 'models'])
  assert.match(textOf(b.render()), /ada@xai\.example/)
  b.cleanup()
  assert.equal(b.timers.size, 0)
})

test('cancel closes reserved window and prevents late navigation; sign-out surfaces unconfirmed remote revocation', async () => {
  const signing = deferred()
  let reads = 0
  const b = bench({
    xaiPlan: async () => ({ state: ++reads <= 2 ? 'signed-out' : 'connected' }),
    xaiPlanSignIn: () => signing.promise,
  }, { withWindow: true })
  b.render()
  await settle()
  const start = b.click('Sign in with SpaceXSI')
  assert.equal(b.openedWindows.length, 1)
  await b.click('Cancel')
  assert.equal(b.openedWindows[0].closed, true)
  signing.resolve({ state: 'signing-in', pending: { kind: 'device', userCode: 'LATE-1', verificationUri: 'https://auth.x.ai/device' } })
  await start
  assert.deepEqual(b.openedWindows[0].navigated, [], 'canceled sign-in must never navigate reserved window')
  assert.match(textOf(b.render()), /Sign in to use your SpaceXSI plan/)

  const b2 = bench({
    xaiPlan: async () => ({ state: 'connected' }),
    xaiPlanSignOut: async () => ({ state: 'signed-out', remoteRevocationConfirmed: false }),
  })
  b2.render()
  await settle()
  await b2.click('Sign out')
  assert.match(textOf(b2.render()), /remote revocation was not confirmed/)
  assert.deepEqual(b2.calls, ['providers', 'models'])
  b.cleanup()
  b2.cleanup()
})

test('embedded webview denying about:blank still opens sign-in URL and Open again directly', async () => {
  const pendingBrowser = { state: 'signing-in', pending: { kind: 'browser', url: 'https://accounts.x.ai/oauth2/authorize?state=s1' } }
  let current = { state: 'signed-out' }
  const b = bench({
    xaiPlan: async () => current,
    xaiPlanSignIn: async () => { current = pendingBrowser; return pendingBrowser },
  }, { denyBlankWindow: true })
  b.render()
  await settle()
  await b.click('Sign in with SpaceXSI')
  assert.deepEqual(b.openedUrls, ['', 'https://accounts.x.ai/oauth2/authorize?state=s1'])
  b.openedUrls.length = 0
  b.click('Open again')
  assert.deepEqual(b.openedUrls, ['https://accounts.x.ai/oauth2/authorize?state=s1'])
  b.cleanup()
})
