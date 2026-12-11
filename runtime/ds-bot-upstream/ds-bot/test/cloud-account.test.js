import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export { CloudAccountPage } from './src/client/cloud-account.js'
`)

function loadCloudAccount() {
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  const fn = new Function('module', 'exports', 'require', code)
  fn(mod, mod.exports, () => fake.React)
  const Section = ({ title, children }) => fake.React.createElement('section', { 'data-title': title }, children)
  const Row = ({ label, hint, children }) => fake.React.createElement('div', { 'data-row': label, 'data-hint': hint }, children)
  const render = (props) => fake.render(fake.React.createElement(mod.exports.CloudAccountPage, { Section, Row, ...props }))
  return { ...mod.exports, fake, render }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

test('CloudAccountPage waits for initial cloudAuthStatus instead of flashing unconfigured providers', async () => {
  const { render } = loadCloudAccount()
  const deferred = Promise.withResolvers()
  const props = {
    roster: { cloudAuth: { signedIn: false, user: null, providers: null } },
    actions: {
      cloudAuthStatus: () => deferred.promise,
      cloudAuthStart: async () => ({ signedIn: false }),
    },
  }

  // While status is in flight, render Loading… and zero provider buttons (no Zhihu flash).
  const initialTree = render(props)
  assert.match(textOf(initialTree), /Loading…/)
  const initialButtons = findAll(initialTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))
  assert.equal(initialButtons.length, 0)
  assert.doesNotMatch(textOf(initialTree), /Zhihu/)

  // Once server responds with only Google + GitHub, render exactly those two without layout removal.
  deferred.resolve({
    signedIn: false,
    user: null,
    providers: [
      { id: 'google', label: 'Google' },
      { id: 'github', label: 'GitHub' },
    ],
  })
  await Promise.resolve()
  await Promise.resolve()

  const readyTree = render(props)
  const readyButtons = findAll(readyTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))
  assert.deepEqual(readyButtons.map(b => textOf(b)), ['Google', 'GitHub'])
  assert.doesNotMatch(textOf(readyTree), /Loading…/)
  assert.doesNotMatch(textOf(readyTree), /Zhihu/)
})

test('CloudAccountPage falls back to default providers when initial status fetch fails', async () => {
  const { render } = loadCloudAccount()
  const deferred = Promise.withResolvers()
  const props = {
    roster: { cloudAuth: null },
    actions: {
      cloudAuthStatus: () => deferred.promise,
      cloudAuthStart: async () => ({ signedIn: false }),
    },
  }

  const loadingTree = render(props)
  assert.match(textOf(loadingTree), /Loading…/)

  deferred.reject(new Error('offline'))
  await Promise.resolve()
  await Promise.resolve()

  const fallbackTree = render(props)
  const buttons = findAll(fallbackTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))
  assert.deepEqual(buttons.map(b => textOf(b)), ['Google', 'GitHub', 'Zhihu'])
})

test('CloudAccountPage renders cached providers immediately without loading placeholder', () => {
  const { render } = loadCloudAccount()
  const tree = render({
    roster: {
      cloudAuth: {
        signedIn: false,
        user: null,
        providers: [
          { id: 'google', label: 'Google' },
          { id: 'github', label: 'GitHub' },
        ],
      },
    },
    actions: {
      cloudAuthStatus: () => new Promise(() => {}),
      cloudAuthStart: async () => ({ signedIn: false }),
    },
  })
  const buttons = findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))
  assert.deepEqual(buttons.map(b => textOf(b)), ['Google', 'GitHub'])
  assert.doesNotMatch(textOf(tree), /Loading…/)
})

test('CloudAccountPage respects empty providers array when auth server is reachable', async () => {
  const { render } = loadCloudAccount()
  const deferred = Promise.withResolvers()
  const props = {
    roster: { cloudAuth: { signedIn: false, user: null, providers: null } },
    actions: {
      cloudAuthStatus: () => deferred.promise,
      cloudAuthStart: async () => ({ signedIn: false }),
    },
  }
  render(props)
  deferred.resolve({
    signedIn: false,
    user: null,
    providers: [],
    providersReachable: true,
  })
  await Promise.resolve()
  await Promise.resolve()

  const tree = render(props)
  const buttons = findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))
  assert.equal(buttons.length, 0)
  assert.doesNotMatch(textOf(tree), /Loading…/)
  assert.doesNotMatch(textOf(tree), /Google|GitHub|Zhihu/)
})

test('CloudAccountPage requests remote sign-in when accessed from a non-loopback origin and shows device confirmation code', async () => {
  const { render } = loadCloudAccount()
  const prevWindow = globalThis.window
  const calls = []
  const opened = []
  globalThis.window = {
    location: { protocol: 'http:', hostname: '192.168.1.50' },
    open: (url) => opened.push(url),
  }
  try {
    const props = {
      roster: {
        cloudAuth: {
          signedIn: false,
          user: null,
          providers: [{ id: 'github', label: 'GitHub' }],
        },
      },
      actions: {
        cloudAuthStatus: () => new Promise(() => {}),
        cloudAuthStart: async (provider, opts) => {
          calls.push({ provider, opts })
          return {
            signedIn: false,
            user: null,
            providers: [{ id: 'github', label: 'GitHub' }],
            pending: {
              mode: 'device',
              provider: 'github',
              authorizeUrl: 'https://auth.dsbot.app/v1/device/verify?id=dtx_1',
              userCode: 'K7M2-P9Q4',
              startedAt: 1,
            },
            authorizeUrl: 'https://auth.dsbot.app/v1/device/verify?id=dtx_1',
          }
        },
        cloudAuthComplete: async () => ({ signedIn: true }),
      },
    }

    const tree = render(props)
    const btn = findAll(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))[0]
    await btn.props.onClick()
    await Promise.resolve()

    assert.deepEqual(calls, [{ provider: 'github', opts: { remote: true } }])
    assert.deepEqual(opened, ['https://auth.dsbot.app/v1/device/verify?id=dtx_1'])

    const pendingTree = render(props)
    const row = findAll(pendingTree, n => n.props?.['data-row'])[0]
    assert.match(textOf(row.props['data-hint']), /K7M2-P9Q4/)
    assert.match(textOf(row.props['data-hint']), /Copy/)
    assert.equal(findAll(pendingTree, n => n.type === 'input').length, 0)

    // Custom desktop app scheme (dsh-app://) must stay local (no remote flag).
    globalThis.window.location = { protocol: 'dsh-app:', hostname: 'app' }
    const localCalls = []
    const localDesktop = loadCloudAccount()
    const desktopTree = localDesktop.render({
      roster: { cloudAuth: { signedIn: false, user: null, providers: [{ id: 'github', label: 'GitHub' }] } },
      actions: {
        cloudAuthStatus: () => new Promise(() => {}),
        cloudAuthStart: async (provider, opts) => {
          localCalls.push({ provider, opts })
          return { signedIn: false }
        },
      },
    })
    const desktopBtn = findAll(desktopTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-cloud-provider-btn'))[0]
    await desktopBtn.props.onClick()
    assert.deepEqual(localCalls, [{ provider: 'github', opts: undefined }])
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('CloudAccountPage opens manual callback URL paste automatically on remote fallback and on demand for loopback', async () => {
  const { render } = loadCloudAccount()
  const completed = []
  const baseActions = {
    cloudAuthStatus: () => new Promise(() => {}),
    cloudAuthStart: async () => ({ signedIn: false }),
    cloudAuthComplete: async (url) => {
      completed.push(url)
      return { signedIn: true, user: { displayName: 'NAS User', providers: ['google'] }, pending: null }
    },
  }

  // Remote fallback (manualCallback: true) shows the input immediately.
  const fallbackProps = {
    roster: {
      cloudAuth: {
        signedIn: false,
        user: null,
        pending: {
          mode: 'loopback',
          provider: 'google',
          authorizeUrl: 'https://auth.dsbot.app/v1/oauth/google/start',
          manualCallback: true,
          startedAt: 10,
        },
      },
    },
    actions: baseActions,
  }
  const fallbackTree = render(fallbackProps)
  const input = findAll(fallbackTree, n => n.type === 'input')[0]
  assert.ok(input)
  input.props.onChange({ target: { value: 'http://127.0.0.1:41234/callback?code=c1&state=s1' } })
  const updatedTree = render(fallbackProps)
  const form = findAll(updatedTree, n => n.type === 'form')[0]
  await form.props.onSubmit({ preventDefault() {} })
  await Promise.resolve()
  assert.deepEqual(completed, ['http://127.0.0.1:41234/callback?code=c1&state=s1'])

  // Local loopback keeps the manual paste collapsed behind "Did not come back here?".
  const local = loadCloudAccount()
  const localProps = {
    roster: {
      cloudAuth: {
        signedIn: false,
        user: null,
        pending: {
          mode: 'loopback',
          provider: 'google',
          authorizeUrl: 'https://auth.dsbot.app/v1/oauth/google/start',
          startedAt: 20,
        },
      },
    },
    actions: baseActions,
  }
  const localTree = local.render(localProps)
  assert.equal(findAll(localTree, n => n.type === 'input').length, 0)
  const toggleBtn = findAll(localTree, n => n.type === 'button' && textOf(n) === 'Did not come back here?')[0]
  assert.ok(toggleBtn)
  toggleBtn.props.onClick()
  const expandedTree = local.render(localProps)
  assert.equal(findAll(expandedTree, n => n.type === 'input').length, 1)
})
