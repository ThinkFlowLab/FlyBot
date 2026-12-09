import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
function findAll(nodes, match) {
  if (Array.isArray(nodes)) return nodes.flatMap(node => findAll(node, match))
  if (!nodes || typeof nodes !== 'object' || nodes.props.hidden) return []
  return [...(match(nodes) ? [nodes] : []), ...findAll(nodes.children, match)]
}

test('LocalAgentsPage never adds a View quota button and shows a floating quota popover on hover', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const requests = []
  const resolvers = new Map()
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  runInNewContext(code, {
    module, exports: module.exports, btoa, setTimeout, clearTimeout,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agents' || request.endpoint === 'local-agent-refresh') {
        return ok({
          detected: [
            { route: 'local-antigravity', name: 'Antigravity', signedIn: true, supportsQuota: true },
            { route: 'local-codex-cli', name: 'Codex CLI', signedIn: false, supportsQuota: true },
            { route: 'local-goose', name: 'Goose', signedIn: null, supportsQuota: false },
          ],
          profiles: [
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', id: 'work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, supportsQuota: true },
          ],
          custom: [],
        })
      }
      return new Promise(resolve => {
        const list = resolvers.get(request.payload.route) ?? []
        list.push(result => resolve(ok(result)))
        resolvers.set(request.payload.route, list)
      })
    },
  })
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run: promise => promise }))
  const answer = (route, result) => {
    const fn = resolvers.get(route)?.shift()
    assert.ok(fn, `expected pending quota call for ${route}`)
    fn(result)
  }
  const hasText = (tree, label) => findAll(tree, node => text(node) === label).length > 0
  const settle = (ms = 0) => new Promise(resolve => (ms > 0 ? setTimeout(resolve, ms) : setImmediate(resolve)))
  const quotaCalls = () => requests.filter(request => request.endpoint === 'local-agent-quota').map(request => request.payload)

  draw()
  await settle()
  let tree = draw()
  await settle()
  tree = draw()

  // Zero View quota buttons (Edit slot untouched), zero automatic quota fetches on mount.
  assert.equal(quotaCalls().length, 0)
  assert.equal(findAll(tree, node => node.type === 'button' && text(node) === 'View quota').length, 0)
  assert.equal(findAll(tree, node => node.props.role === 'progressbar').length, 0)

  const hoverRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  assert.equal(hoverRows.length, 2)

  // Hovering directly on an action button (e.g. Edit) must NOT open the quota popover.
  hoverRows[1].props.onMouseEnter({ target: { closest: sel => sel === 'button' } })
  await settle(200)
  tree = draw()
  assert.equal(quotaCalls().length, 0)

  // Hovering the row body opens the floating popover and fetches quota on demand.
  hoverRows[0].props.onMouseEnter({ target: { closest: () => null } })
  hoverRows[1].props.onMouseEnter({ target: { closest: () => null } })
  await settle(200)
  tree = draw()

  assert.deepEqual(quotaCalls().map(c => c.route).sort(), ['local-antigravity', 'local-codex-cli@work'])
  assert.ok(hasText(tree, 'Checking quota…'))

  const now = Date.now()
  const resetAt = now + (3 * 60 + 20) * 60_000
  answer('local-antigravity', {
    status: 'ok',
    fetchedAt: now,
    groups: [
      {
        label: 'Gemini Models',
        description: 'Gemini family',
        windows: [
          { window: '5h', remainingFraction: 0.84, resetAt, disabled: false },
          { window: 'weekly', remainingFraction: 0, resetAt: null, disabled: false },
        ],
      },
      {
        label: 'Claude and GPT models',
        description: null,
        windows: [
          { window: '5h', remainingFraction: null, resetAt: null, disabled: true },
        ],
      },
    ],
  })
  answer('local-codex-cli@work', {
    status: 'ok',
    fetchedAt: now,
    planType: 'team',
    groups: [{
      label: null,
      description: null,
      windows: [{ window: '5h', remainingFraction: 0.72, resetAt, disabled: false }],
    }],
  })
  await settle()
  tree = draw()

  const bars = findAll(tree, node => node.props.role === 'progressbar')
  assert.equal(bars.length, 4)
  assert.ok(hasText(tree, 'Gemini Models'))
  assert.ok(hasText(tree, '84%'))
  assert.ok(hasText(tree, '0%'))
  assert.ok(hasText(tree, 'Paused'))
  assert.ok(hasText(tree, 'Team'))
  assert.ok(hasText(tree, '72%'))

  // Refreshing inside the floating popover keeps last good bars visible if stale.
  const refreshBtns = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Refresh quota')
  assert.equal(refreshBtns.length, 2)
  refreshBtns[0].props.onClick()
  await settle()
  answer('local-antigravity', {
    status: 'ok',
    fetchedAt: now,
    stale: true,
    staleError: 'timeout',
    groups: [{ label: 'Gemini Models', description: null, windows: [{ window: '5h', remainingFraction: 0.84, resetAt, disabled: false }] }],
  })
  await settle()
  tree = draw()
  assert.ok(hasText(tree, 'Cached'))
  assert.ok(hasText(tree, '84%'))

  // Moving from the popover or a row button back onto the row body cancels any pending close timer
  // so the popover stays open without flickering or re-fetching.
  const callsBeforeMove = quotaCalls().length
  const openPopovers = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop'))
  assert.equal(openPopovers.length, 2)
  const activeRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  openPopovers[0].props.onMouseLeave({ stopPropagation() {} })
  activeRows[0].props.onMouseMove({ target: { closest: () => null } })
  activeRows[1].props.onMouseMove({ target: { closest: sel => sel === 'button' } })
  activeRows[1].props.onMouseMove({ target: { closest: () => null } })
  await settle(210)
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 2)
  assert.equal(quotaCalls().length, callsBeforeMove)

  // Leaving the rows closes the floating popovers cleanly.
  const openHoverRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  openHoverRows[0].props.onMouseLeave()
  openHoverRows[1].props.onMouseLeave()
  await settle(210)
  tree = draw()
  assert.equal(findAll(tree, node => node.props.role === 'progressbar').length, 0)
})

test('UsageQuotasCard auto-loads quotas, supports multi-account labels, and stays hidden when empty', async () => {
  const code = await loadClientBundle("export { UsageQuotasCard } from './src/client/quota-strip.js'")
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  const notFound = () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }) })

  // Empty case: renders nothing (even when local-agent-accounts is absent).
  {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    runInNewContext(code, {
      module: mod, exports: mod.exports, btoa,
      require: name => name === 'react' ? harness.React : {},
      fetch: async (_url, init) => {
        const req = JSON.parse(init.body)
        if (req.endpoint === 'local-agent-accounts') return notFound()
        return ok({ detected: [], profiles: [], custom: [] })
      },
    })
    const draw = () => harness.render(harness.React.createElement(mod.exports.UsageQuotasCard))
    draw()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(draw(), null)
  }

  // Multi-account case: renders global + named accounts with accountLabel and skips accounts signed out in local-agent-accounts.
  {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    const quotaRoutes = []
    runInNewContext(code, {
      module: mod, exports: mod.exports, btoa,
      require: name => name === 'react' ? harness.React : {},
      fetch: async (_url, init) => {
        const req = JSON.parse(init.body)
        if (req.endpoint === 'local-agents') {
          return ok({
            detected: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true, supportsQuota: true }],
            profiles: [
              { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', id: 'work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, supportsQuota: true },
              { route: 'local-codex-cli@old', baseRoute: 'local-codex-cli', id: 'old', name: 'Old', displayName: 'Codex CLI (Old)', available: true, signedIn: null, supportsQuota: true },
            ],
            custom: [],
          })
        }
        if (req.endpoint === 'local-agent-accounts') {
          return ok({
            accounts: [
              { route: 'local-codex-cli', accountLabel: 'personal@example.com', loginState: 'signed-in' },
              { route: 'local-codex-cli@work', accountLabel: 'work@corp.com', loginState: 'signed-in' },
              { route: 'local-codex-cli@old', accountLabel: 'old@corp.com', loginState: 'signed-out' },
            ],
          })
        }
        quotaRoutes.push(req.payload.route)
        return ok({
          status: 'ok',
          fetchedAt: Date.now(),
          groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: req.payload.route.includes('@work') ? 0.65 : 0.9, resetAt: null, disabled: false }] }],
        })
      },
    })
    const draw = () => harness.render(harness.React.createElement(mod.exports.UsageQuotasCard))
    draw()
    await new Promise(resolve => setImmediate(resolve))
    draw()
    await new Promise(resolve => setImmediate(resolve))
    const tree = draw()
    assert.deepEqual(quotaRoutes.sort(), ['local-codex-cli', 'local-codex-cli@work'])
    assert.ok(findAll(tree, node => text(node) === 'Quotas').length > 0)
    assert.ok(findAll(tree, node => text(node) === 'personal@example.com').length > 0)
    assert.ok(findAll(tree, node => text(node) === 'work@corp.com').length > 0)
    assert.equal(findAll(tree, node => text(node) === 'old@corp.com').length, 0)
    assert.ok(findAll(tree, node => text(node) === '90%').length > 0)
    assert.ok(findAll(tree, node => text(node) === '65%').length > 0)
  }
})
