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

test('LocalAgentsPage prefetches quotas on mount and shows one right-aligned floating popover on hover', async () => {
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
            { route: 'local-antigravity', name: 'Antigravity', path: '/usr/local/bin/agy', signedIn: true, supportsQuota: true },
            { route: 'local-codex-cli', name: 'Codex CLI', path: '/usr/local/bin/codex', signedIn: false, supportsQuota: true },
            { route: 'local-goose', name: 'Goose', path: '/usr/local/bin/goose', signedIn: null, supportsQuota: false },
          ],
          profiles: [
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', id: 'work', name: 'Work', displayName: 'Codex CLI (Work)', configDir: '/tmp/codex-work', available: true, signedIn: true, supportsQuota: true },
          ],
          custom: [],
        })
      }
      if (request.endpoint === 'local-agent-accounts') {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }) }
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

  // Zero View quota buttons; eligible signed-in routes prefetch immediately on mount.
  assert.equal(findAll(tree, node => node.type === 'button' && text(node) === 'View quota').length, 0)
  assert.equal(findAll(tree, node => node.props.role === 'progressbar').length, 0)
  assert.deepEqual(quotaCalls().map(c => c.route).sort(), ['local-antigravity', 'local-codex-cli@work'])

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

  const hoverRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  assert.equal(hoverRows.length, 2)
  const callsAfterPrefetch = quotaCalls().length

  // Hovering directly on an action button (e.g. Edit) must NOT open the floating popover.
  hoverRows[1].props.onMouseEnter({ target: { closest: sel => sel.includes('button') } })
  await settle(480)
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 0)

  // Cold hover filters brief pass-through (<450ms), then opens ONE unified popover containing
  // both prefetched quota meters and path without firing extra RPCs.
  hoverRows[0].props.onMouseEnter({ target: { closest: () => null } })
  await settle(180)
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 0, 'brief pass-through must not flash the quota card')
  await settle(310)
  tree = draw()
  assert.equal(quotaCalls().length, callsAfterPrefetch, 'hover reuses warm prefetched quotas without waiting')
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 1)
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-tip')).length, 0)
  assert.equal(findAll(tree, node => node.props.role === 'progressbar').length, 3)
  assert.ok(hasText(tree, 'Gemini Models'))
  assert.ok(hasText(tree, '84%'))
  assert.ok(hasText(tree, '0%'))
  assert.ok(hasText(tree, 'Paused'))
  assert.ok(hasText(tree, '/usr/local/bin/agy'))

  // Refreshing inside the floating popover keeps last good bars visible if stale.
  const refreshBtn = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Refresh quota')[0]
  assert.ok(refreshBtn)
  refreshBtn.props.onClick()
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

  // Warmed peer handoff: moving to another row immediately yields the prior popover and opens
  // the sibling popover at 0ms so lower rows are never obstructed.
  const rowsBeforeSwitch = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  rowsBeforeSwitch[1].props.onMouseEnter({ target: { closest: () => null } })
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 1)
  assert.ok(hasText(tree, 'Team'))
  assert.ok(hasText(tree, '72%'))
  assert.ok(hasText(tree, '/tmp/codex-work'))
  assert.equal(hasText(tree, '/usr/local/bin/agy'), false, 'prior popover yields immediately on sibling entry')

  // Moving from the popover or a row button back onto the row body cancels the close grace timer
  // so the popover stays open without flickering or re-fetching.
  const callsBeforeMove = quotaCalls().length
  const openPopovers = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop'))
  assert.equal(openPopovers.length, 1)
  const activeRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  openPopovers[0].props.onMouseLeave({ stopPropagation() {} })
  activeRows[1].props.onMouseMove({ target: { closest: () => null } })
  activeRows[1].props.onMouseMove({ target: { closest: sel => sel.includes('button') } })
  activeRows[1].props.onMouseMove({ target: { closest: () => null } })
  await settle(320)
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 1)
  assert.equal(quotaCalls().length, callsBeforeMove)

  // Leaving closes cleanly while unpinned after the leave grace delay.
  const openRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  openRows[1].props.onMouseLeave()
  await settle(320)
  tree = draw()
  assert.equal(findAll(tree, node => node.props.role === 'progressbar').length, 0)

  // Clicking a row pins its card immediately: leaving the row or hovering a sibling row keeps
  // the pinned card open so the user can inspect or copy freely until clicking again.
  const clickRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  clickRows[0].props.onClick({ target: { closest: () => null } })
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop') && node.props['data-pinned'] === 'true').length, 1)
  const pinnedRows = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))
  pinnedRows[0].props.onMouseLeave()
  pinnedRows[1].props.onMouseEnter({ target: { closest: () => null } })
  await settle(200)
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop') && node.props['data-pinned'] === 'true').length, 1, 'pinned card stays open despite mouse leave or passing over sibling rows')
  findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))[0].props.onClick({ target: { closest: () => null } })
  tree = draw()
  // Keyboard Enter/Space pins and unpins the row when focused directly.
  const kbRow = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))[0]
  assert.equal(kbRow.props.tabIndex, 0, 'quota row is keyboard focusable')
  let prevented = false
  kbRow.props.onKeyDown({ key: 'Enter', target: null, preventDefault: () => { prevented = true } })
  tree = draw()
  assert.equal(prevented, true)
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop') && node.props['data-pinned'] === 'true').length, 1, 'Enter pins the detail popover')
  findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))[0]
    .props.onKeyDown({ key: ' ', target: null, preventDefault: () => {} })
  tree = draw()
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 0, 'Space closes the pinned popover')
  harness.unmount()
})

test('forced Refresh supersedes in-flight prefetch, readOnly disables Refresh, and profile/logout mutations invalidate client quota cache', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const requests = []
  const resolvers = new Map()
  let profileDir = '/tmp/codex-old'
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
            { route: 'local-codex-cli', name: 'Codex CLI', path: '/usr/local/bin/codex', signedIn: false, supportsQuota: true },
          ],
          profiles: [
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', id: 'work', name: 'Work', displayName: 'Codex CLI (Work)', configDir: profileDir, available: true, signedIn: true, supportsQuota: true },
          ],
          custom: [],
        })
      }
      if (request.endpoint === 'local-agent-accounts') {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }) }
      }
      if (request.endpoint === 'local-agent-profile-update') {
        profileDir = request.payload.configDir ?? profileDir
        return ok({ ok: true })
      }
      return new Promise(resolve => {
        const list = resolvers.get(request.payload.route) ?? []
        list.push({ payload: request.payload, resolve: result => resolve(ok(result)) })
        resolvers.set(request.payload.route, list)
      })
    },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const run = promise => Promise.resolve(promise).then(() => true, () => false)
  let readOnly = false
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run, readOnly }))

  draw()
  await settle()
  draw()
  await settle()
  let tree = draw()

  // Initial background prefetch is in-flight (not yet resolved).
  const initialFlight = resolvers.get('local-codex-cli@work')?.shift()
  assert.ok(initialFlight)
  assert.equal(initialFlight.payload.refresh, undefined)

  // Clicking Refresh while prefetch is in-flight MUST send a new forced request,
  // and the stale prefetch resolving later must NOT overwrite the forced result.
  const refreshBtn = findAll(tree, node => node.type === 'button' && text(node) === 'Refresh')[0]
  assert.ok(refreshBtn)
  assert.equal(refreshBtn.props.disabled, false)
  await refreshBtn.props.onClick()
  await settle()
  const forcedFlight = resolvers.get('local-codex-cli@work')?.shift()
  assert.ok(forcedFlight, 'Refresh starts a fresh forced quota request despite in-flight prefetch')
  assert.equal(forcedFlight.payload.refresh, true)

  const now = Date.now()
  forcedFlight.resolve({
    status: 'ok',
    fetchedAt: now + 1000,
    groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.42, resetAt: null, disabled: false }] }],
  })
  await settle()
  initialFlight.resolve({
    status: 'ok',
    fetchedAt: now,
    groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.99, resetAt: null, disabled: false }] }],
  })
  await settle()
  tree = draw()

  const row = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))[0]
  row.props.onClick({ target: { closest: () => null } })
  tree = draw()
  assert.ok(findAll(tree, node => text(node) === '42%').length > 0, 'forced refresh result wins')
  assert.equal(findAll(tree, node => text(node) === '99%').length, 0, 'superseded prefetch cannot backfill cache')

  // Updating profile configDir invalidates client quota cache and forces a fresh probe for the new folder.
  const editBtn = findAll(tree, node => node.type === 'button' && text(node) === 'Edit')[0]
  assert.ok(editBtn)
  editBtn.props.onClick()
  tree = draw()
  const form = findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-set-form'))[0]
  assert.ok(form)
  const inputs = findAll(form, node => node.type === 'input')
  inputs[2].props.onChange({ target: { value: '/tmp/codex-new' } })
  tree = draw()
  const saveBtn = findAll(tree, node => node.type === 'button' && text(node) === 'Save')[0]
  assert.ok(saveBtn)
  saveBtn.props.onClick()
  await settle()
  await settle()
  const afterEditFlight = resolvers.get('local-codex-cli@work')?.shift()
  assert.ok(afterEditFlight, 'profile configDir update triggers a fresh quota probe')
  assert.equal(afterEditFlight.payload.refresh, true)
  afterEditFlight.resolve({
    status: 'ok',
    fetchedAt: now + 2000,
    groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.15, resetAt: null, disabled: false }] }],
  })
  await settle()
  tree = draw()
  findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-hover-quota'))[0]
    .props.onClick({ target: { closest: () => null } })
  tree = draw()
  assert.ok(findAll(tree, node => text(node) === '15%').length > 0, 'updated profile shows fresh quota')
  assert.equal(findAll(tree, node => text(node) === '42%').length, 0, 'old profile quota never leaks into updated profile')

  // In readOnly windows, Refresh is disabled and invoking it emits no refresh or forced quota requests.
  readOnly = true
  tree = draw()
  const roRefresh = findAll(tree, node => node.type === 'button' && text(node) === 'Refresh')[0]
  assert.equal(roRefresh.props.disabled, true)
  const beforeRo = requests.length
  await roRefresh.props.onClick()
  assert.equal(requests.length, beforeRo)
  harness.unmount()
})

test('QuotaHoverRow pinned Escape yields to higher-priority SelectMenu and avoids ghost-pinning unsupported rows', async () => {
  const code = await loadClientBundle("export { QuotaHoverRow } from './src/client/quota-strip.js'; export { ESCAPE_PRIORITY, useEscape } from './src/client/overlay-hooks.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const docListeners = new Map()
  const winListeners = new Map()
  const add = map => (type, fn, capture = false) => {
    const key = `${type}:${Boolean(capture)}`
    const list = map.get(key) ?? []
    list.push(fn)
    map.set(key, list)
  }
  const remove = map => (type, fn, capture = false) => {
    const key = `${type}:${Boolean(capture)}`
    map.set(key, (map.get(key) ?? []).filter(item => item !== fn))
  }
  const fakeDoc = { addEventListener: add(docListeners), removeEventListener: remove(docListeners), body: null }
  const fakeWin = { innerWidth: 1280, innerHeight: 800, addEventListener: add(winListeners), removeEventListener: remove(winListeners) }
  const dispatchEscape = (extra = {}) => {
    let defaultPrevented = false
    let stopped = false
    const event = {
      key: 'Escape',
      isComposing: false,
      keyCode: 27,
      ...extra,
      get defaultPrevented() { return defaultPrevented },
      preventDefault() { defaultPrevented = true },
      stopPropagation() { stopped = true },
    }
    // Browser order: window capture -> document capture -> document bubble -> window bubble
    for (const [map, cap] of [[winListeners, true], [docListeners, true], [docListeners, false], [winListeners, false]]) {
      if (stopped) break
      for (const fn of [...(map.get(`keydown:${cap}`) ?? [])]) {
        fn(event)
        if (stopped) break
      }
    }
    return { defaultPrevented, stopped }
  }
  runInNewContext(code, {
    module, exports: module.exports, setTimeout, clearTimeout,
    document: fakeDoc, window: fakeWin,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { QuotaHoverRow, useEscape, ESCAPE_PRIORITY } = module.exports
  let menuOpen = true
  let dialogClosed = 0
  let menuClosed = 0
  function Harness({ quota }) {
    useEscape(() => { dialogClosed += 1 }, true, { priority: ESCAPE_PRIORITY.DIALOG })
    useEscape(() => { menuClosed += 1; menuOpen = false }, menuOpen, { priority: ESCAPE_PRIORITY.SELECT_MENU })
    return harness.React.createElement(QuotaHoverRow, {
      route: 'local-codex-cli',
      supportsQuota: true,
      quota,
      loading: false,
      paths: quota?.status === 'unsupported' ? [] : ['/usr/local/bin/codex'],
    }, harness.React.createElement('div', { className: 'bt-la-row' }, 'Codex CLI'))
  }

  const okQuota = { status: 'ok', fetchedAt: Date.now(), groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.5, resetAt: null, disabled: false }] }] }
  let tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  // Pin the popover.
  tree.props.onClick({ target: { closest: () => null } })
  tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  assert.equal(findAll(tree, node => node.props['data-pinned'] === 'true').length, 2, 'row and popover marked pinned')

  // IME composing Escape must be ignored.
  dispatchEscape({ isComposing: true })
  assert.equal(menuClosed, 0)
  assert.equal(dialogClosed, 0)

  // First Escape closes the higher-priority SelectMenu, NOT the pinned popover or SettingsDialog.
  dispatchEscape()
  tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  assert.equal(menuClosed, 1, 'SelectMenu receives Escape first')
  assert.equal(dialogClosed, 0)
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 1, 'pinned popover stays open while SelectMenu consumed Escape')

  // Second Escape closes the pinned popover, NOT SettingsDialog.
  dispatchEscape()
  tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  assert.equal(dialogClosed, 0, 'SettingsDialog stays open when Escape closes pinned popover')
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 0)

  // Third Escape reaches SettingsDialog.
  dispatchEscape()
  assert.equal(dialogClosed, 1)

  // Unsupported quota with no paths must NEVER enter a ghost-pinned state.
  const unsupportedQuota = { status: 'unsupported', unsupportedReason: 'api-key', fetchedAt: Date.now(), groups: [] }
  tree = harness.render(harness.React.createElement(Harness, { quota: unsupportedQuota }))
  tree.props.onClick({ target: { closest: () => null } })
  tree = harness.render(harness.React.createElement(Harness, { quota: unsupportedQuota }))
  assert.equal(tree.props['data-pinned'], undefined, 'unsupported row with no paths cannot be ghost-pinned')

  // Keyboard-activated inner button click closes a pinned popover instead of leaving it open.
  tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  tree.props.onKeyDown({ key: 'Enter', target: null, preventDefault: () => {} })
  tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 1)
  tree.props.onClick({ target: { closest: sel => sel.includes('button') } })
  tree = harness.render(harness.React.createElement(Harness, { quota: okQuota }))
  assert.equal(findAll(tree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop')).length, 0, 'activating an inner button dismisses the pinned popover')

  // Near-bottom path-only popover flips above (or clamps maxHeight within viewport) and never overflows bottom edge.
  function BottomPathHarness() {
    return harness.React.createElement(QuotaHoverRow, {
      route: 'local-cursor-cli',
      supportsQuota: false,
      paths: ['/usr/local/bin/cursor-agent', '/tmp/cursor-home'],
    }, harness.React.createElement('div', { className: 'bt-la-row' }, 'Cursor CLI'))
  }
  let pathTree = harness.render(harness.React.createElement(BottomPathHarness))
  pathTree.props.ref.current = { getBoundingClientRect: () => ({ top: 660, bottom: 720, left: 260, right: 780, width: 520, height: 60 }) }
  pathTree.props.onClick({ target: { closest: () => null } })
  pathTree = harness.render(harness.React.createElement(BottomPathHarness))
  const pathPop = findAll(pathTree, node => typeof node.props.className === 'string' && node.props.className.includes('bt-la-q-pop'))[0]
  assert.ok(pathPop)
  assert.equal(pathPop.props.style.bottom, 800 - 660 + 4, 'flips above when below space is cramped')
  assert.ok(pathPop.props.style.maxHeight <= 660 - 16, 'clamps maxHeight inside available viewport space')
  harness.unmount()
})

test('out-of-order LocalAgentsPage reload response cannot resurrect removed accounts or stale quotas', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const loadResolvers = []
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  const initialNow = Date.now() - 5000
  const staleSnap = { status: 'ok', fetchedAt: initialNow, groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.99, resetAt: null, disabled: false }] }] }
  const viewTwo = {
    detected: [{ route: 'local-codex-cli', name: 'Codex CLI', path: '/usr/local/bin/codex', signedIn: false, supportsQuota: true }],
    profiles: [
      { route: 'local-codex-cli@a', baseRoute: 'local-codex-cli', id: 'a', name: 'Acct A', displayName: 'Codex CLI (Acct A)', configDir: '/tmp/a', available: true, signedIn: true, supportsQuota: true, quota: staleSnap },
      { route: 'local-codex-cli@b', baseRoute: 'local-codex-cli', id: 'b', name: 'Acct B', displayName: 'Codex CLI (Acct B)', configDir: '/tmp/b', available: true, signedIn: true, supportsQuota: true },
    ],
    custom: [],
  }
  const viewAfterA = {
    detected: viewTwo.detected,
    profiles: [viewTwo.profiles[1]],
    custom: [],
  }
  const viewAfterBoth = { detected: viewTwo.detected, profiles: [], custom: [] }
  let loadCount = 0
  runInNewContext(code, {
    module, exports: module.exports, btoa, setTimeout, clearTimeout,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      if (request.endpoint === 'local-agents') {
        loadCount += 1
        if (loadCount === 1) return ok(viewTwo)
        return new Promise(resolve => loadResolvers.push(val => resolve(ok(val))))
      }
      if (request.endpoint === 'local-agent-profile-remove') return ok({ ok: true })
      if (request.endpoint === 'local-agent-accounts') {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }) }
      }
      return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
    },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const run = promise => Promise.resolve(promise).then(() => true, () => false)
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run, readOnly: false }))

  draw()
  await settle()
  let tree = draw()

  // Remove Acct A (two clicks to arm + confirm), then immediately remove Acct B before first reload returns.
  const removeBtns1 = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Remove')
  assert.equal(removeBtns1.length, 2)
  removeBtns1[0].props.onClick()
  tree = draw()
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Click again to remove')[0].props.onClick()
  await settle()
  tree = draw()
  const removeBtns2 = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Remove')
  removeBtns2[1].props.onClick()
  tree = draw()
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Click again to remove')[0].props.onClick()
  await settle()

  assert.equal(loadResolvers.length, 2, 'two concurrent reloads in flight')
  // Deliver second (newer) reload first, then deliver first (older) reload out of order.
  loadResolvers[1](viewAfterBoth)
  await settle()
  tree = draw()
  assert.equal(findAll(tree, node => text(node) === 'Acct B').length, 0)

  loadResolvers[0](viewAfterA)
  await settle()
  tree = draw()
  assert.equal(findAll(tree, node => text(node) === 'Acct B').length, 0, 'older out-of-order reload must not resurrect removed Acct B')
  assert.equal(findAll(tree, node => text(node) === 'Acct A').length, 0, 'removed Acct A stays removed')
  harness.unmount()
})

test('overlapping Refresh + account removal still force-refreshes remaining routes without resurrecting removed account', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const quotaCalls = []
  let resolveRefresh = null
  let resolveReload = null
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  const initialView = {
    detected: [{ route: 'local-antigravity', name: 'Antigravity', path: '/usr/local/bin/agy', signedIn: true, supportsQuota: true }],
    profiles: [
      { route: 'local-antigravity@drop', baseRoute: 'local-antigravity', id: 'drop', name: 'Drop', displayName: 'Antigravity (Drop)', configDir: '/tmp/drop', available: true, signedIn: true, supportsQuota: true },
    ],
    custom: [],
  }
  const afterRemoveView = { detected: initialView.detected, profiles: [], custom: [] }
  let loadCount = 0
  runInNewContext(code, {
    module, exports: module.exports, btoa, setTimeout, clearTimeout,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      if (request.endpoint === 'local-agents') {
        loadCount += 1
        if (loadCount === 1) return ok(initialView)
        return new Promise(resolve => { resolveReload = val => resolve(ok(val)) })
      }
      if (request.endpoint === 'local-agent-refresh') {
        return new Promise(resolve => { resolveRefresh = val => resolve(ok(val)) })
      }
      if (request.endpoint === 'local-agent-profile-remove') return ok({ ok: true })
      if (request.endpoint === 'local-agent-accounts') {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }) }
      }
      quotaCalls.push(request.payload)
      return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
    },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const run = promise => Promise.resolve(promise).then(() => true, () => false)
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run, readOnly: false }))

  draw()
  await settle()
  let tree = draw()
  await settle()
  const beforeCalls = quotaCalls.length

  // Start Refresh, then while Refresh is in-flight remove @drop and complete its newer reload first.
  const refreshPromise = findAll(tree, node => node.type === 'button' && text(node) === 'Refresh')[0].props.onClick()
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Remove')[0].props.onClick()
  tree = draw()
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Click again to remove')[0].props.onClick()
  await settle()

  assert.ok(resolveRefresh && resolveReload)
  resolveReload(afterRemoveView)
  await settle()
  tree = draw()
  assert.equal(findAll(tree, node => text(node) === 'Drop').length, 0)

  // Now the earlier Refresh resolves: it must NOT resurrect Drop, AND it MUST still force-refresh local-antigravity.
  resolveRefresh(initialView)
  await refreshPromise
  await settle()
  tree = draw()
  assert.equal(findAll(tree, node => text(node) === 'Drop').length, 0, 'earlier refresh response does not resurrect removed account')
  const forcedAfter = quotaCalls.slice(beforeCalls).filter(c => c.refresh === true).map(c => c.route)
  assert.deepEqual(forcedAfter, ['local-antigravity'], 'overlapping Refresh still force-refreshes remaining routes')
  harness.unmount()
})

test('overlapping Refresh resolving BEFORE newer account-removal reload waits for newer view before probing quotas', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const quotaCalls = []
  let resolveRefresh = null
  let resolveReload = null
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  const initialView = {
    detected: [{ route: 'local-antigravity', name: 'Antigravity', path: '/usr/local/bin/agy', signedIn: true, supportsQuota: true }],
    profiles: [
      { route: 'local-antigravity@drop', baseRoute: 'local-antigravity', id: 'drop', name: 'Drop', displayName: 'Antigravity (Drop)', configDir: '/tmp/drop', available: true, signedIn: true, supportsQuota: true },
    ],
    custom: [],
  }
  const afterRemoveView = { detected: initialView.detected, profiles: [], custom: [] }
  let loadCount = 0
  runInNewContext(code, {
    module, exports: module.exports, btoa, setTimeout, clearTimeout,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}),
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      if (request.endpoint === 'local-agents') {
        loadCount += 1
        if (loadCount === 1) return ok(initialView)
        return new Promise(resolve => { resolveReload = val => resolve(ok(val)) })
      }
      if (request.endpoint === 'local-agent-refresh') {
        return new Promise(resolve => { resolveRefresh = val => resolve(ok(val)) })
      }
      if (request.endpoint === 'local-agent-profile-remove') return ok({ ok: true })
      if (request.endpoint === 'local-agent-accounts') {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }) }
      }
      quotaCalls.push(request.payload)
      return ok({ status: 'ok', fetchedAt: Date.now(), groups: [] })
    },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const run = promise => Promise.resolve(promise).then(() => true, () => false)
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run, readOnly: false }))

  draw()
  await settle()
  let tree = draw()
  await settle()
  const beforeCalls = quotaCalls.length

  // Start Refresh, then trigger removal of @drop so newer reload is in-flight.
  const refreshPromise = findAll(tree, node => node.type === 'button' && text(node) === 'Refresh')[0].props.onClick()
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Remove')[0].props.onClick()
  tree = draw()
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Click again to remove')[0].props.onClick()
  await settle()

  // Resolve Refresh FIRST while removal reload is still pending: Refresh must wait and NEVER probe @drop.
  resolveRefresh(initialView)
  await settle()
  assert.deepEqual(quotaCalls.slice(beforeCalls).filter(c => c.refresh === true), [], 'Refresh waits for newer reload before firing forced quota probes')

  resolveReload(afterRemoveView)
  await refreshPromise
  await settle()
  tree = draw()
  assert.equal(findAll(tree, node => text(node) === 'Drop').length, 0)
  const forcedAfter = quotaCalls.slice(beforeCalls).filter(c => c.refresh === true).map(c => c.route)
  assert.deepEqual(forcedAfter, ['local-antigravity'], 'only remaining route receives forced quota probe, never removed @drop')
  harness.unmount()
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
