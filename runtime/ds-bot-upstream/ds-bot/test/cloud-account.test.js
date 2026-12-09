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
