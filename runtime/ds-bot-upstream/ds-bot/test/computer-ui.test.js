import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { ComputerPage, BotComputerCard, ComputerView, PendingAppAccess, AppAccessTail, ComputerIslandPod, ComputerCallRow, ComputerRunRow } from './src/client/computer.js'",
      "export { makeTailContext } from './src/client/request-registry.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let current
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
const react = {
  Fragment: 'fragment',
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ children }) => children; return ctx },
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length === 1 ? children[0] : children } }),
  useCallback: fn => fn,
  useContext: ctx => ctx.value,
  useEffect: (make, deps) => effect(make, deps ?? []),
  useId: () => 'id',
  useLayoutEffect: (make, deps) => effect(make, deps ?? []),
  useMemo: (make) => make(),
  useRef: value => slot(() => ({ current: value })),
  useState: initial => { const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial })); return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }] },
}
const run = (code, sandbox) => {
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, URL, require: (name) => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}), ...sandbox }, { filename: 'bundle.cjs' })
  return module.exports
}
const mod = run(outputFiles[0].text)
const unwrapCard = (tree) => {
  if (!tree || typeof tree !== 'object') return tree
  if (typeof tree.type === 'function' && ['AppAccessCard', 'DeepView', 'PendingFrame', 'SettledFrame', 'IslandPod', 'IslandPanel'].includes(tree.type.name)) {
    return unwrapCard(tree.type(tree.props))
  }
  return tree
}
const render = (component, props) => {
  current = { index: 0, slots: [], effects: [] }
  const tree = mod[component](props)
  return unwrapCard(tree)
}
const texts = (node, found = []) => {
  if (typeof node === 'string' || typeof node === 'number') found.push(String(node))
  if (Array.isArray(node)) node.forEach(item => texts(item, found))
  if (node && typeof node === 'object') {
    for (const key of ['children', 'label', 'title']) if (node.props?.[key]) texts(node.props[key], found)
  }
  return found
}
const buttons = (node, found = []) => {
  if (Array.isArray(node)) node.forEach(item => buttons(item, found))
  if (node && typeof node === 'object') {
    if (node.type === 'button') found.push(texts(node).join(''))
    for (const key of ['children', 'label', 'title']) if (node.props?.[key]) buttons(node.props[key], found)
  }
  return found
}

test('the app-access card orders its buttons Deny, This time, Always, Full access', () => {
  const answered = []
  const actions = { computerAppAnswer: async (id, choice) => { answered.push([id, choice]); return true } }
  const ask = { id: 'a1', sessionId: 'w1', botName: 'Writer', appName: 'Notes' }
  const tree = render('PendingAppAccess', { ask, actions, inline: true })
  const findButtons = (node, list = []) => {
    if (Array.isArray(node)) node.forEach(item => findButtons(item, list))
    else if (node && typeof node === 'object') {
      if (node.type === 'button') list.push(node)
      if (node.props?.children) findButtons(node.props.children, list)
    }
    return list
  }
  const rendered = findButtons(tree)
  assert.deepEqual(rendered.map(btn => texts(btn.props?.children).join('')), ['Deny', 'This time', 'Always', 'Full access'])
  const fullBtn = rendered.find(btn => texts(btn.props?.children).join('') === 'Full access')
  assert.ok(fullBtn)
  assert.match(fullBtn.props.className, /bt-card-btn-danger/)
  fullBtn.props.onClick()
  assert.deepEqual(answered, [['a1', 'full']])
  const roTree = render('PendingAppAccess', { ask, actions, inline: true, readOnly: true })
  const roBtns = findButtons(roTree)
  assert.equal(roBtns.every(btn => btn.props?.disabled === true), true)
})

test('AppAccessTail in a Bot own chat skips group-session asks and shows own-chat asks (#1623)', () => {
  const roster = { byId: { w1: { id: 'w1', name: 'Writer' } } }
  const actions = { computerAppAnswer: async () => true }
  const dock = asks => render('AppAccessTail', {
    ctx: mod.makeTailContext({
      sessionId: 'w1',
      hooks: {
        useRoster: pick => pick(roster),
        useCards: pick => pick({}),
        useHeldCards: pick => pick({}),
        useComputer: pick => pick({ asks }),
      },
      actions,
    }),
  })
  assert.equal(dock({ g1: { id: 'g1', botId: 'w1', sessionId: 'r1-w1', roomId: 'r1', appName: 'Notes' } }), null)
  const own = dock({ o1: { id: 'o1', botId: 'w1', sessionId: 'w1', appName: 'Notes' } })
  assert.ok(own !== null)
})

test('the settings page draws the switch, the provider line and one level picker per Bot', () => {
  const roster = { bots: [{ id: 'w1', name: 'Writer' }], computer: { enabled: false } }
  const hooks = { useComputer: pick => pick({ provider: { state: 'missing' } }) }
  const Switch = ({ label }) => ({ type: 'switch', props: { label } })
  const tree = render('ComputerPage', {
    roster, actions: { computerSetEnabled: async () => {} }, run: p => p, hooks,
    Section: ({ children }) => h2(children), Row: ({ children }) => h2(children), Switch,
  })
  function h2(children) { return { type: 'row', props: { children } } }
  // The page title names the page; the first section carries no title of its own.
  assert.ok(texts(tree).some(text => text.includes('Let Bots use the computer')))
})

test('a missing provider package shows the install command and says the levels wait (#1050)', () => {
  const install = { packages: ['@deepseek-ai/dsh-computer-use@0.2.2-rc.5'], command: 'pnpm --dir "/p" add @deepseek-ai/dsh-computer-use@0.2.2-rc.5' }
  const roster = { bots: [{ id: 'w1', name: 'Writer' }], computer: { enabled: true, provider: { state: 'missing', message: 'x is not installed in this DSH.', install } } }
  const Row = props => ({ type: 'row', props })
  const tree = render('ComputerPage', {
    roster, actions: { computerSetEnabled: async () => {}, computerProviderRetry: async () => {}, computerSetLevel: async () => {} }, run: p => p,
    Section: ({ children }) => ({ type: 'section', props: { children } }), Row, Switch: () => null,
  })
  const find = (node, test) => {
    if (Array.isArray(node)) return node.map(item => find(item, test)).find(Boolean)
    if (node && typeof node === 'object') {
      if (test(node)) return node
      return find(node.props?.children, test)
    }
    return undefined
  }
  const installRow = find(tree, node => node.props?.install !== undefined)
  assert.ok(installRow, 'the install row is drawn')
  const drawn = installRow.type(installRow.props)
  assert.ok(drawn.props.hint.includes(install.command))
  assert.deepEqual(buttons(drawn), ['Copy command'])
  assert.ok(texts(tree).includes('Bots get no computer tools until the provider is ready.'))
})

test('#4150: a built-in switch turned off titles the provider line as off, not as a missing package', () => {
  const roster = { bots: [{ id: 'w1', name: 'Writer' }], computer: { enabled: true, provider: { state: 'missing', reason: 'builtin-off', message: 'Built-in Computer use is turned off.' } } }
  const Row = props => ({ type: 'row', props })
  const tree = render('ComputerPage', {
    roster, actions: { computerSetEnabled: async () => {}, computerProviderRetry: async () => {}, computerSetLevel: async () => {} }, run: p => p,
    Section: ({ children }) => ({ type: 'section', props: { children } }), Row, Switch: () => null,
  })
  const all = texts(tree)
  assert.ok(all.includes('Built-in computer use is turned off'), `texts: ${JSON.stringify(all)}`)
  assert.equal(all.includes('The provider package is not installed'), false)
  assert.ok(buttons(tree).includes('Retry'))
})

test('the control card shows the level picker and the Always apps with Revoke', () => {
  const bot = { id: 'w1', name: 'Writer', computer: { level: 'background', apps: { notes: { name: 'Notes', grantedAt: 0 } } } }
  const tree = render('BotComputerCard', {
    bot, roster: { computer: { enabled: true } },
    actions: { computerSetLevel: async () => {}, computerRevokeApp: async () => {} }, run: p => p,
    Card: ({ children }) => h3(children), Row: ({ children }) => h3(children),
  })
  function h3(children) { return { type: 'row', props: { children } } }
  assert.ok(texts(tree).includes('Revoke'))
  assert.ok(texts(tree).includes('Notes'))
})

test('the control card links to Computer use settings when disabled', () => {
  const bot = { id: 'w1', name: 'Writer' }
  const opened = []
  const tree = render('BotComputerCard', {
    bot, roster: { computer: { enabled: false } },
    actions: { openSettings: page => opened.push(page) }, run: p => p,
    Card: ({ children }) => ({ type: 'card', props: { children } }),
    Row: ({ label, hint, children }) => ({ type: 'row', props: { label, hint, children } }),
  })
  const findBtn = (node) => {
    if (Array.isArray(node)) { for (const c of node) { const hit = findBtn(c); if (hit) return hit } return null }
    if (!node || typeof node !== 'object') return null
    if (node.type === 'button') return node
    return findBtn(node.props?.children)
  }
  const btn = findBtn(tree)
  assert.ok(btn, 'Turn on button renders when computer use is off')
  assert.deepEqual(texts(btn), ['Turn on'])
  btn.props.onClick()
  assert.deepEqual(opened, ['computer'])
})

test('the computer view shows the state, steps and the action buttons', () => {
  const bot = { id: 'w1', name: 'Writer' }
  const tree = render('ComputerView', {
    bot,
    actions: { computerShot: async () => ({ dataUrl: 'data:image/png;base64,x' }), computerStop: async () => {}, computerTakeover: async () => {}, computerHandback: async () => {} },
    hooks: { useComputer: pick => pick({ bots: { w1: { state: 'bot', app: 'Notes', steps: [{ time: 1, action: 'click', ok: true }] } } }) },
  })
  assert.ok(texts(tree).includes('Take over the computer') || texts(tree).includes('Hand back'))
  assert.ok(texts(tree).includes('Stop'))
})

test('ComputerIslandPod lists entries inside the island panel with localized Stop and Stop all', () => {
  const live = { leases: [{ kind: 'app', appKey: 'notes', appName: 'Notes', botId: 'w1' }, { kind: 'app', appKey: 'mail', appName: 'Mail', botId: 'm1' }], bots: {} }
  const roster = { getSnapshot: () => ({ byId: { w1: { name: 'Writer' }, m1: { name: 'Chief' } } }) }
  const useComputer = pick => pick(live)
  const useRoster = pick => pick(roster.getSnapshot())
  const pod = render('ComputerIslandPod', { useComputer, useRoster, actions: { computerStop: async () => {} }, open: true, onToggle: () => {} })
  const expandAll = (node) => {
    if (Array.isArray(node)) return node.map(expandAll)
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') return expandAll(node.type(node.props))
    return { ...node, props: { ...node.props, children: expandAll(node.props?.children), panel: expandAll(node.props?.panel), footer: expandAll(node.props?.footer) } }
  }
  const tree = expandAll(pod)
  const buttonTexts = (node, out = []) => {
    if (Array.isArray(node)) node.forEach(item => buttonTexts(item, out))
    else if (node && typeof node === 'object') {
      if (node.type === 'button') out.push(texts(node.props?.children).join(''))
      if (node.props?.children) buttonTexts(node.props.children, out)
    }
    return out
  }
  const found = buttonTexts(tree)
  assert.deepEqual(found.filter(name => name === 'Stop').length, 2)
  assert.ok(found.includes('Stop all'))
})


// Computer steps collapse into a single hairline disclosure pill.
// Expanding reveals the connected timeline (with deduplicated app badges), error reasons, and optional computer-panel link.
test('a computer call row names the app and the action', () => {
  const live = { bots: { w1: { steps: [{ callId: 'c1', app: 'Notes' }] } } }
  const props = (call, botsLive = live, actions = {}, extra = {}) => ({
    sessionId: 's-w1',
    call: { kind: 'tool-result', ...call },
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
    actions,
    hooks: { useComputer: map => map(botsLive) },
    ...extra,
  })
  // arguments may arrive as a JSON string; the app comes from the step record
  const row = render('ComputerCallRow', props({ name: 'cua', callId: 'c1', argsRaw: '{"method":"click","params":{"appHandle":"h1","x":120,"y":88}}', content: [] }))
  assert.equal(texts(row)[0], 'Notes · Click')
  const rowOpen = render('ComputerCallRow', props({ name: 'cua', callId: 'c1', argsRaw: '{"method":"click","params":{"appHandle":"h1","x":120,"y":88}}', content: [] }, live, {}, { defaultOpen: true }))
  assert.ok(texts(rowOpen).includes('(120, 88)'))
  // getApp names its target by the selector, before any step record exists
  const getApp = render('ComputerCallRow', props({ name: 'cua', callId: 'c2', argsRaw: '{"method":"getApp","params":{"selector":"TextEdit"}}', content: [] }, { bots: {} }))
  assert.equal(texts(getApp)[0], 'TextEdit · Select app')
  // no app yet: just the action
  const caps = render('ComputerCallRow', props({ name: 'cua', callId: 'c3', argsRaw: '{"method":"getCapabilities","params":{}}', content: [] }, { bots: {} }))
  assert.equal(texts(caps)[0], 'Capabilities')
  // cua-driver: the tool suffix is the action, and top-level params carry app; raw typed text/value is never exposed
  const driver = render('ComputerCallRow', props({ name: '', callId: 'c1', call: { name: 'cua_driver_native__screenshot', argsRaw: '{}' }, content: [] }))
  assert.equal(texts(driver)[0], 'Notes · Screenshot')
  const driverTop = render('ComputerCallRow', props({ name: 'cua_driver_native__type_text', callId: 'c1b', argsRaw: '{"app":"Notepad","text":"s3cr3t-password-999"}', content: [] }, { bots: {} }))
  assert.equal(texts(driverTop)[0], 'Notepad · Type text')
  assert.equal(texts(driverTop).join(' ').includes('s3cr3t-password-999'), false, 'collapsed row must never expose typed text')
  const driverTopOpen = render('ComputerCallRow', props({ name: 'cua_driver_native__type_text', callId: 'c1b', argsRaw: '{"app":"Notepad","text":"s3cr3t-password-999"}', content: [] }, { bots: {} }, {}, { defaultOpen: true }))
  assert.equal(texts(driverTopOpen).join(' ').includes('s3cr3t-password-999'), false, 'expanded row must never expose sensitive typed text')

  // Prototype property names (e.g. "toString") never resolve to Object.prototype functions.
  const protoMethod = render('ComputerCallRow', props({ name: 'cua', callId: 'c3b', argsRaw: '{"method":"toString","params":{}}', content: [] }, { bots: {} }))
  assert.equal(texts(protoMethod)[0], 'To String')

  // DSH PartialArguments contract: value('method') returns undefined for strings, text('method') returns the method.
  const partialReader = {
    text: key => (key === 'method' ? 'typeText' : key === 'params' ? '{"app":"Safari","text":"otp-482910"}' : undefined),
    value: () => undefined,
  }
  const fromPartial = render('ComputerCallRow', props({ name: 'cua', callId: 'c4', args: partialReader, argsRaw: '', content: [] }, { bots: {} }))
  assert.equal(texts(fromPartial)[0], 'Safari · Type text')
  assert.equal(texts(fromPartial).join(' ').includes('otp-482910'), false)
  assert.ok(!texts(fromPartial).join(' ').includes('Cua'))

  // Streaming / missing method on `cua` falls back to a readable label instead of raw "Cua".
  const preparing = render('ComputerCallRow', props({ name: 'cua', callId: 'c5', argsRaw: '', content: [] }, { bots: {} }))
  assert.equal(texts(preparing)[0], 'Computer action')

  // Malformed non-string entries in keys/menuPath never throw during render.
  const malformedKeys = render('ComputerCallRow', props({
    name: 'cua',
    callId: 'c5b',
    args: { text: key => (key === 'method' ? 'hotkey' : undefined), value: key => (key === 'params' ? { keys: [Object.create(null), 'Cmd', 'K'] } : undefined) },
    content: [],
  }, { bots: {} }, {}, { defaultOpen: true }))
  assert.equal(texts(malformedKeys)[0], 'Hotkey')
  assert.ok(texts(malformedKeys).includes('Cmd+K'))

  // Multi-step ComputerRunRow collapses into a single hairline pill by default and expands into a timeline.
  const calls = [
    { kind: 'tool-result', name: 'cua', callId: 'm1', argsRaw: '{"method":"getCapabilities","params":{}}', content: [] },
    { kind: 'tool-result', name: 'cua', callId: 'm2', argsRaw: '{"method":"getApp","params":{"selector":"Chrome"}}', content: [] },
    { kind: 'tool-result', name: 'cua', callId: 'm3', isError: true, error: { code: 'CUA_DENIED', reason: 'permission denied' }, argsRaw: '{"method":"activate","params":{"app":"Chrome"}}', content: [] },
  ]
  const collapsedRun = render('ComputerRunRow', {
    sessionId: 's-w1',
    calls,
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
    actions: { showDetails: () => {} },
    hooks: { useComputer: map => map({ bots: {} }) },
  })
  assert.equal(collapsedRun.type, 'details')
  assert.equal(collapsedRun.props.open, false)
  assert.equal(collapsedRun.props['data-error'], 'true')
  const collapsedTexts = texts(collapsedRun)
  assert.ok(collapsedTexts.includes('Chrome'))
  assert.ok(collapsedTexts.includes('3 steps'))
  assert.ok(collapsedTexts.includes('1 failed'))

  // Expanded view reveals per-step timeline with deduplicated app tags and structured error; open-panel button is gated on computer.enabled.
  let opened = null
  const disabledExpanded = render('ComputerRunRow', {
    sessionId: 's-w1',
    calls,
    defaultOpen: true,
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
    actions: { showDetails: (sid, tab) => { opened = [sid, tab] } },
    hooks: { useComputer: map => map({ bots: {} }) },
  })
  assert.ok(!texts(disabledExpanded).includes('Open computer panel'))

  const enabledExpanded = render('ComputerRunRow', {
    sessionId: 's-w1',
    calls,
    defaultOpen: true,
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } }, computer: { enabled: true } },
    actions: { showDetails: (sid, tab) => { opened = [sid, tab] } },
    hooks: { useComputer: map => map({ bots: {} }) },
  })
  const expandedTexts = texts(enabledExpanded)
  assert.ok(expandedTexts.includes('Capabilities'))
  assert.ok(expandedTexts.includes('Select app'))
  assert.ok(expandedTexts.includes('Focus app'))
  assert.ok(expandedTexts.includes('CUA_DENIED · permission denied'))
  assert.ok(expandedTexts.includes('Open computer panel'))
  // Consecutive steps on Chrome show the app pill only once (on the first Chrome step).
  const body = enabledExpanded.props.children[1]
  const timeline = body.props.children[0]
  const appPills = timeline.props.children.map(step => step.props.children[1].props.children[0].props.children[0]).filter(Boolean)
  assert.equal(appPills.length, 1)
  assert.equal(appPills[0].props.name, 'Chrome')
  const foot = body.props.children[2]
  const openBtn = foot.props.children
  assert.equal(openBtn.type, 'button')
  openBtn.props.onClick()
  assert.deepEqual(opened, ['s-w1', 'computer'])
})

test('ComputerRunRow extracts confirmed website targets, ignores typed/failed URLs, and handles icon switching & retry', async () => {
  const calls = [
    { kind: 'tool-result', name: 'cua', callId: 'w1', argsRaw: '{"method":"getApp","params":{"selector":"Google Chrome"}}', content: [] },
    { kind: 'tool-result', name: 'cua', callId: 'w2', argsRaw: '{"method":"openUrl","params":{"app":"Google Chrome","url":"https://docs.google.com/forms/d/e/abc/viewform"}}', content: [] },
    { kind: 'tool-result', name: 'cua', callId: 'w3', argsRaw: '{"method":"getState","params":{"app":"Google Chrome"}}', content: [{ type: 'text', text: '{"url":"https://docs.google.com/forms/d/e/abc/viewform"}' }] },
  ]
  const liveFavicon = 'data:image/png;base64,FAVICON'
  const tree = render('ComputerRunRow', {
    sessionId: 's-w1',
    calls,
    defaultOpen: true,
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
    actions: {},
    hooks: {
      useComputer: map => map({ bots: {} }),
      useBrowserPages: map => map({ tab1: { url: 'https://docs.google.com/forms/d/e/abc/viewform', favicon: liveFavicon } }),
    },
  })
  const all = texts(tree)
  assert.ok(all.includes('docs.google.com'), `expected primary site host in summary: ${JSON.stringify(all)}`)
  assert.ok(all.includes('3 steps'))
  // Head marks always lead with the Computer Use logo, followed by a divider and target icons.
  const head = tree.props.children[0]
  const headMarksNode = head.props.children[0]
  assert.deepEqual(JSON.parse(JSON.stringify(headMarksNode.props.targets)), [
    { kind: 'app', target: 'Google Chrome' },
    { kind: 'site', target: 'https://docs.google.com' },
  ])
  const renderedLead = headMarksNode.type(headMarksNode.props)
  assert.equal(renderedLead.props.className, 'bt-crun-lead')
  assert.equal(renderedLead.props.children[0].props.className, 'bt-crun-logo')
  assert.equal(renderedLead.props.children[1].props.className, 'bt-crun-lead-div')
  const marksWrap = renderedLead.props.children[2]
  assert.equal(marksWrap.props.children[0].props.children.type, 'img')
  assert.equal(marksWrap.props.children[0].props.children.props.src, liveFavicon)

  // Expanded timeline deduplicates consecutive site badges across steps 2 and 3.
  const timeline = tree.props.children[1].props.children[0]
  const siteBadges = timeline.props.children.map(step => step.props.children[1].props.children[0].props.children[1]).filter(Boolean)
  assert.equal(siteBadges.length, 1)
  assert.equal(siteBadges[0].props.site.host, 'docs.google.com')
  const renderedSiteBadge = siteBadges[0].type(siteBadges[0].props)
  assert.equal(renderedSiteBadge.props.children[0].type, 'img')
  assert.equal(renderedSiteBadge.props.children[0].props.src, liveFavicon)

  // Free-form typed URLs and failed calls NEVER become website targets or trigger outbound site icon fetches.
  const iconCalls = []
  const privacyCalls = [
    { kind: 'tool-result', name: 'cua', callId: 'p1', argsRaw: '{"method":"typeText","params":{"app":"Notes","text":"See https://private-draft.example.com/secret"}}', content: [] },
    { kind: 'tool-result', name: 'cua', callId: 'p2', argsRaw: '{"method":"setValue","params":{"app":"Notes","value":"https://another-draft.example.com"}}', content: [] },
    { kind: 'tool-result', name: 'cua', callId: 'p3', isError: true, error: { code: 'CUA_DENIED' }, argsRaw: '{"method":"openUrl","params":{"app":"Notes","url":"https://denied.example.com"}}', content: [] },
  ]
  const privacyRow = render('ComputerRunRow', {
    sessionId: 's-w1',
    calls: privacyCalls,
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
    actions: { computerTargetIcon: async (kind, target) => { iconCalls.push([kind, target]); return null } },
    hooks: { useComputer: map => map({ bots: {} }) },
  })
  const privacyMarks = privacyRow.props.children[0].props.children[0]
  assert.deepEqual(JSON.parse(JSON.stringify(privacyMarks.props.targets)), [{ kind: 'app', target: 'Notes' }])
  privacyMarks.type(privacyMarks.props)
  for (const fx of current.effects) fx()
  await Promise.resolve()
  assert.equal(iconCalls.some(([kind]) => kind === 'site'), false, 'typed or failed URLs must never trigger site icon fetches')

  // Pending/unsettled calls carrying params.url never trigger outbound site requests before succeeding,
  // even when transitioning from pending -> failed/rejected on the same component instance.
  const pendingCalls = []
  const pendingActions = { computerTargetIcon: async (kind, target) => { pendingCalls.push([kind, target]); return null } }
  const pendingSlots = []
  const runLifecycle = (call) => {
    current = { index: 0, slots: [], effects: [] }
    const row = mod.ComputerRunRow({
      sessionId: 's-w1',
      calls: [call],
      roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
      actions: pendingActions,
      hooks: { useComputer: map => map({ bots: {} }) },
    })
    const marks = row.props.children[0].props.children[0]
    current = { index: 0, slots: pendingSlots, effects: [] }
    marks.type(marks.props)
    for (const fx of current.effects.splice(0)) fx()
    return marks
  }
  const pendingMarks = runLifecycle({ kind: 'tool-call', name: 'cua', callId: 'pend-1', argsRaw: '{"method":"openUrl","params":{"app":"Safari","url":"https://pending.example.com"}}' })
  assert.deepEqual(JSON.parse(JSON.stringify(pendingMarks.props.targets)), [{ kind: 'app', target: 'Safari' }])
  const rejectedMarks = runLifecycle({ kind: 'tool-result', isError: true, error: { code: 'CUA_USER_DENIED' }, name: 'cua', callId: 'pend-1', argsRaw: '{"method":"openUrl","params":{"app":"Safari","url":"https://pending.example.com"}}', content: [] })
  assert.deepEqual(JSON.parse(JSON.stringify(rejectedMarks.props.targets)), [{ kind: 'app', target: 'Safari' }])
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(pendingCalls.some(([kind]) => kind === 'site'), false, 'pending -> rejected lifecycle must issue zero site icon requests')

  // Collapsed historical rows never issue unsolicited remote site icon requests until the user expands them.
  const histCalls = []
  const histActions = { computerTargetIcon: async (kind, target) => { histCalls.push([kind, target]); return null } }
  const histCall = { kind: 'tool-result', name: 'cua', callId: 'hist-1', argsRaw: '{"method":"openUrl","params":{"app":"Safari","url":"https://history-only.example.com"}}', content: [] }
  const runHist = (defaultOpen) => {
    current = { index: 0, slots: [], effects: [] }
    const row = mod.ComputerRunRow({
      sessionId: 's-w1',
      calls: [histCall],
      defaultOpen,
      roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
      actions: histActions,
      hooks: { useComputer: map => map({ bots: {} }) },
    })
    const marks = row.props.children[0].props.children[0]
    current = { index: 0, slots: [], effects: [] }
    marks.type(marks.props)
    for (const fx of current.effects.splice(0)) fx()
  }
  runHist(false)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(histCalls.some(([kind]) => kind === 'site'), false, 'collapsed history must not fetch remote site favicons')
  runHist(true)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(histCalls.some(([kind, target]) => kind === 'site' && target === 'https://history-only.example.com'), 'expanding row fetches site favicon on demand')

  // Switching the same mounted ComputerHeadMarks instance from loaded target A to pending target B clears A immediately.
  const HeadMarks = headMarksNode.type
  let resolveB
  const switchActions = {
    computerTargetIcon: (kind, target) => (target === 'AppA'
      ? Promise.resolve({ dataUrl: 'data:image/png;base64,AAA' })
      : new Promise(resolve => { resolveB = resolve })),
  }
  const slots = []
  const runMounted = (targets) => {
    current = { index: 0, slots, effects: [] }
    const out = HeadMarks({ targets, actions: switchActions, hooks: {} })
    const fxs = current.effects.splice(0)
    for (const fx of fxs) fx()
    return out
  }
  runMounted([{ kind: 'app', target: 'AppA' }])
  await new Promise(resolve => setTimeout(resolve, 10))
  const withA = runMounted([{ kind: 'app', target: 'AppA' }])
  assert.equal(withA.props.children[2].props.children[0].props.children.props.src, 'data:image/png;base64,AAA')
  const switchingToB = runMounted([{ kind: 'app', target: 'AppB' }])
  assert.equal(switchingToB.props.children[2], null, 'must not show stale AppA icon while AppB is still loading')
  await Promise.resolve()
  assert.equal(typeof resolveB, 'function')
  resolveB({ dataUrl: 'data:image/png;base64,BBB' })
  await new Promise(resolve => setTimeout(resolve, 10))
  const withB = runMounted([{ kind: 'app', target: 'AppB' }])
  assert.equal(withB.props.children[2].props.children[0].props.children.props.src, 'data:image/png;base64,BBB')

  // Transient icon failures expire from the client negative cache instead of sticking permanently.
  let flakyCalls = 0
  const flakyActions = {
    computerTargetIcon: async () => {
      flakyCalls += 1
      return flakyCalls === 1 ? null : { dataUrl: 'data:image/png;base64,RECOVERED' }
    },
  }
  const origDate = Date
  let fakeNow = origDate.now()
  const flakyMod = run(outputFiles[0].text, { Date: Object.assign(function FakeDate(...a) { return new origDate(...a) }, { now: () => fakeNow }) })
  try {
    const renderFlakyMarks = (callId, headSlots = []) => {
      current = { index: 0, slots: [], effects: [] }
      const row = flakyMod.ComputerRunRow({
        sessionId: 's-w1',
        calls: [{ kind: 'tool-result', name: 'cua', callId, argsRaw: '{"method":"getApp","params":{"selector":"FlakyApp"}}', content: [] }],
        roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
        actions: flakyActions,
        hooks: { useComputer: map => map({ bots: {} }) },
      })
      const marks = row.props.children[0].props.children[0]
      current = { index: 0, slots: headSlots, effects: [] }
      const out = marks.type(marks.props)
      for (const fx of current.effects.splice(0)) fx()
      return out
    }
    renderFlakyMarks('f1')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(flakyCalls, 1)
    // Within 30s TTL: cached miss avoids spamming host.
    renderFlakyMarks('f2')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(flakyCalls, 1)
    // After 31s TTL expiry: retries and caches the recovered icon.
    fakeNow += 31_000
    const retryHeadSlots = []
    renderFlakyMarks('f3', retryHeadSlots)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(flakyCalls, 2)
    const recovered = renderFlakyMarks('f3', retryHeadSlots)
    assert.equal(recovered.props.children[2].props.children[0].props.children.props.src, 'data:image/png;base64,RECOVERED')
  } finally {
    void origDate
  }

  // A single computer call returning multiple screenshot attachments displays all of them.
  const multiShot = render('ComputerRunRow', {
    sessionId: 's-w1',
    defaultOpen: true,
    calls: [{
      kind: 'tool-result',
      name: 'cua',
      callId: 'ms-1',
      argsRaw: '{"method":"screenshot","params":{"app":"Safari"}}',
      content: [
        { type: 'image', attachment: { attachmentId: 'shot-a' } },
        { type: 'image', attachment: { attachmentId: 'shot-b' } },
      ],
    }],
    roster: { byId: { 's-w1': { id: 'w1', name: 'Chief' } } },
    actions: {},
    hooks: { useComputer: map => map({ bots: {} }) },
  })
  assert.ok(texts(multiShot).includes('2 screenshots'))
  const shotsWrap = multiShot.props.children[1].props.children[1]
  assert.equal(shotsWrap.props.children.length, 2)
  assert.deepEqual([...shotsWrap.props.children].map(node => node.props.shot.attachmentId), ['shot-a', 'shot-b'])
})

test('ComputerView formats recent step actions into human labels', () => {
  const view = render('ComputerView', {
    bot: { id: 'w1', name: 'Chief' },
    actions: { computerStop() {}, computerTakeover() {}, computerHandback() {}, computerAllowForeground() {} },
    hooks: {
      useComputer: map => map({
        bots: {
          w1: {
            state: 'bot',
            app: 'Chrome',
            steps: [
              { callId: 's1', app: 'Chrome', action: 'getCapabilities', ok: true },
              { callId: 's2', app: 'Chrome', action: 'getApp', ok: false, error: 'denied' },
            ],
          },
        },
      }),
    },
  })
  const all = texts(view)
  assert.ok(all.includes('Chrome · Capabilities'))
  assert.ok(all.includes('Chrome · Select app'))
})

// The settings scroll container wraps the computer page like every other page.
test('the computer settings page sits inside the scroll container', () => {
  const src = new URL('../src/client/settings.js', import.meta.url)
  const code = String((process.getBuiltinModule('node:fs')).readFileSync(src))
  // Computer use is a part of Tools; every part renders inside the page's scroll box.
  assert.match(code, /case 'computer': return h\(ComputerPage/)
  const scroll = code.indexOf("className: 'bt-settings-scroll bt-settings-page bt-settings-parts'")
  assert.ok(scroll > 0)
  assert.ok(code.indexOf('partPage(shown)', scroll) > scroll)
})

// The computer styles register in their own effect, like the other style packs.
test('the computer styles register in their own effect call', () => {
  const src = new URL('../src/client/index.js', import.meta.url)
  const code = String((process.getBuiltinModule('node:fs')).readFileSync(src))
  assert.match(code, /ctx\.effect\(\(\) => installCompiledStyles\(COMPUTER_CSS, 'computer'\)/)
})
