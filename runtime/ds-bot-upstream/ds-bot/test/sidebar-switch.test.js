import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { visibleSidebarTargets } from '../src/client/shortcuts-model.js'
import { createSource } from '../src/client/sources.js'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The sidebar and its style sheets import the browser's React; bundle them with a minimal
// stand-in, as the tool-cell tests do: components run as plain functions. Navigation
// fixtures retain refs across commits and run their layout effects after each render.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { SHELL_CSS, botOwnCss } from './src/client/styles.js'",
      "export { DSH_SHELL_CSS } from './src/client/styles-dsh.js'",
      "export { SIDEBAR_CSS, TeamSidebar, PluginsButton } from './src/client/sidebar.js'",
      "export { dshCollapsed, hasOpenDshDrawer, installFrameWatch, isDshDrawerLayout, sidebarTrackWidth, chatRoom } from './src/client/frame-watch.js'",
      "export { installDshAdapter } from './src/client/adapter-dsh.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let renderRefs
let refIndex = 0
let renderStates
let stateIndex = 0
let scheduleStateRender
let layoutEffects
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect: effect => layoutEffects?.push(effect),
  useState: (initial) => {
    if (!renderStates) return [initial, () => {}]
    const states = renderStates
    const schedule = scheduleStateRender
    const index = stateIndex++
    if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
    return [states[index], (next) => {
      const value = typeof next === 'function' ? next(states[index]) : next
      if (!Object.is(states[index], value)) {
        states[index] = value
        schedule?.()
      }
    }]
  },
  useMemo: make => make(), useRef: current => renderRefs ? renderRefs[refIndex++] ??= { current } : { current }, useId: () => 'id',
}
const module = { exports: {} }
const viewport = { innerWidth: 1280 }
const sandbox = {
  module, exports: module.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
  window: viewport,
}
runInNewContext(outputFiles[0].text, sandbox)
const { SHELL_CSS, botOwnCss, DSH_SHELL_CSS, SIDEBAR_CSS, TeamSidebar, PluginsButton, dshCollapsed, hasOpenDshDrawer, installFrameWatch, isDshDrawerLayout, sidebarTrackWidth, chatRoom, installDshAdapter } = module.exports

function navigationSidebar(wide, { leftDrawer = false, room = { id: 'room', name: 'Team', members: [], createdAt: 2 } } = {}) {
  const calls = []
  const refs = []
  const bot = { id: 'writer', name: 'Writer', createdAt: 1 }
  const agent = { id: 'agent', sessions: ['session'], createdAt: 3 }
  const roster = { bots: [bot], rooms: [room], agents: [agent], byId: { writer: bot }, ready: true }
  const actions = Object.fromEntries(['openSession', 'openAgent', 'openAgentSession', 'newAgentSession'].map(name => [name, id => { calls.push([name, id]); return id }]))
  actions.toggleSidebar = () => { calls.push(['toggleSidebar']) }
  actions.setLeftDrawer = (on) => { calls.push(['setLeftDrawer', on]) }
  const rows = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    if (['BotRow', 'RoomRow', 'AgentRow'].includes(node.type?.name)) rows.push(node)
    walk(node.props?.children)
  }
  const render = (nextWide = wide, sessions = { ids: [], byId: {} }) => {
    wide = nextWide
    renderRefs = refs
    refIndex = 0
    layoutEffects = []
    const tree = TeamSidebar({
      wide, actions,
      useRoster: pick => pick(roster), useUi: pick => pick({ unread: {}, leftDrawer }), useRegistry: pick => pick({}),
      useSessions: pick => pick(sessions), useUpdate: () => ({}),
    })
    renderRefs = undefined
    const effects = layoutEffects
    layoutEffects = undefined
    effects.forEach(effect => effect())
    rows.length = 0
    walk(tree)
  }
  render()
  return { calls, rows, actions, render, roster }
}

for (const width of [390, 1023, 1024, 1280]) {
  for (const wide of [false, true]) {
    test(`sidebar navigation at ${width}px with ${wide ? 'expanded content' : 'our own column'} just navigates`, () => {
      viewport.innerWidth = width
      const initial = navigationSidebar(wide)
      assert.equal(initial.rows.length, 3)
      for (const [index, row] of initial.rows.entries()) {
        const names = row.type.name === 'AgentRow' ? ['openAgent', 'openAgentSession', 'newAgentSession'] : ['openSession']
        for (const name of names) {
          const { rows, calls } = navigationSidebar(wide)
          assert.equal(rows[index].props.actions[name]('selected'), 'selected')
          assert.deepEqual(calls, [[name, 'selected']])
        }
      }
    })
  }
}

test('a row picked from the floating drawer closes it', () => {
  viewport.innerWidth = 390
  const side = navigationSidebar(false, { leftDrawer: true })
  side.rows[0].props.actions.openSession('picked')
  assert.deepEqual(side.calls, [['openSession', 'picked'], ['setLeftDrawer', false]])
})

test('a row picked outside the drawer leaves it alone', () => {
  viewport.innerWidth = 390
  const side = navigationSidebar(false)
  side.rows[0].props.actions.openSession('picked')
  assert.deepEqual(side.calls, [['openSession', 'picked']])
})

test('a group chat keeps its sidebar position until it gets an activity time', () => {
  viewport.innerWidth = 1280
  const { render, rows } = navigationSidebar(true)
  const order = () => rows.map(({ props }) => (props.bot ?? props.room ?? props.agent).id)
  const withRoom = (session) => render(true, { ids: ['room'], byId: { room: session } })
  const opened = { id: 'room', retainedBy: { mainView: 1 } }

  assert.deepEqual(order(), ['agent', 'room', 'writer'])
  for (const updatedAt of [undefined, 0, -1, Number.NaN, Infinity]) {
    withRoom({ ...opened, updatedAt })
    assert.deepEqual(order(), ['agent', 'room', 'writer'])
  }
  withRoom({ ...opened, updatedAt: 4 })
  assert.deepEqual(order(), ['room', 'agent', 'writer'])
})

test('sidebar and shortcuts preserve roster order for ties and put untimed chats last', () => {
  viewport.innerWidth = 1280
  const byId = { writer: { updatedAt: 3 }, room: { updatedAt: 0 }, session: { updatedAt: 3 } }
  for (const createdAt of [undefined, Number.NaN, Infinity]) {
    const room = { id: 'room', name: 'Team', members: [], createdAt }
    const { render, rows, roster } = navigationSidebar(true, { room })
    render(true, { ids: Object.keys(byId), byId })
    const order = rows.map(({ props }) => (props.bot ?? props.room ?? props.agent).id)
    assert.deepEqual(order, ['writer', 'agent', 'room'])
    assert.deepEqual(visibleSidebarTargets(roster, byId).map(item => item.id), order)
  }
})

test('sidebar and shortcuts order unopened chats by their saved activity', () => {
  viewport.innerWidth = 1280
  const room = { id: 'room', name: 'Team', members: [], createdAt: 2, lastAt: 4 }
  const { render, rows, roster } = navigationSidebar(true, { room })
  roster.botTails = { writer: { lastAt: 5 } }
  render()
  assert.deepEqual(rows.map(({ props }) => (props.bot ?? props.room ?? props.agent).id), ['writer', 'room', 'agent'])
  assert.deepEqual(visibleSidebarTargets(roster, {}).map(item => item.id), ['writer', 'room', 'agent'])
})

// A Bot working in its own chat previews what it is doing, the way a group row does
// for members at work; an idle Bot keeps the last message preview.
test('a running Bot\'s sidebar row shows what it is doing', () => {
  viewport.innerWidth = 1280
  const bot = { id: 'writer', name: 'Writer', createdAt: 1 }
  const roster = { bots: [bot], rooms: [], agents: [], byId: { writer: bot }, ready: true, exchangeTurns: {} }
  const rows = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    if (node.type?.name === 'BotRow') rows.push(node)
    walk(node.props?.children)
  }
  const tree = TeamSidebar({
    wide: true,
    actions: Object.fromEntries(['openSession', 'openAgent', 'openAgentSession', 'newAgentSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}])),
    useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSessionStatus: pick => pick(new Map([['writer', { running: true }]])),
    useSessionRetainInfo: () => null,
    useActivity: pick => pick({ writer: 'working' }),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
  })
  walk(tree)
  assert.equal(rows.length, 1)
  // BotRow renders as a function component: run it, then flatten Shimmer and the
  // other function children to read the preview line's text.
  const expand = (node) => {
    if (Array.isArray(node)) return node.map(expand)
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    return { ...node, props: { ...node.props, children: expand(node.props.children) } }
  }
  const previews = []
  const collect = (node) => {
    if (Array.isArray(node)) { node.forEach(collect); return }
    if (!node || typeof node !== 'object') return
    if (node.props?.className === 'bt-row-preview') previews.push(node)
    collect(node.props?.children)
  }
  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return textOf(node.props?.children)
  }
  collect(expand(rows[0].type(rows[0].props)))
  assert.equal(previews.length, 1)
  // The row already says Writer, so the preview is the doing phrase alone.
  assert.match(textOf(previews[0]), /^.+…$/)
  assert.doesNotMatch(textOf(previews[0]), /^Writer ·/)
})

test('an idle Bot shows its saved preview before the chat is opened', () => {
  viewport.innerWidth = 1280
  const bot = { id: 'writer', name: 'Writer', createdAt: 1 }
  const roster = {
    bots: [bot], rooms: [], agents: [], byId: { writer: bot }, ready: true, exchangeTurns: {},
    botTails: { writer: { lastAt: 100, preview: 'Saved reply' } },
  }
  const rows = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    if (node.type?.name === 'BotRow') rows.push(node)
    walk(node.props?.children)
  }
  const tree = TeamSidebar({
    wide: true,
    actions: Object.fromEntries(['openSession', 'openAgent', 'openAgentSession', 'newAgentSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}])),
    useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSessionStatus: pick => pick(new Map()),
    useSessionRetainInfo: () => null,
    useActivity: pick => pick({}),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
  })
  walk(tree)
  const expand = (node) => {
    if (Array.isArray(node)) return node.map(expand)
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    return { ...node, props: { ...node.props, children: expand(node.props.children) } }
  }
  const previews = []
  const collect = (node) => {
    if (Array.isArray(node)) { node.forEach(collect); return }
    if (!node || typeof node !== 'object') return
    if (node.props?.className === 'bt-row-preview') previews.push(node)
    collect(node.props?.children)
  }
  collect(expand(rows[0].type(rows[0].props)))
  assert.equal(previews.length, 1)
  assert.equal(previews[0].props.children[0], 'Saved reply')
})

// The rail shows avatars only, and a group's name can be 60 characters long: a row whose
// name is not on screen in full shows it on hover.
test('a sidebar row shows its name on hover when the name is hidden or cut', () => {
  viewport.innerWidth = 1280
  const bot = { id: 'writer', name: 'Writer', createdAt: 1 }
  const room = { id: 'room', name: 'Launch plan for the spring release', members: ['writer'], createdAt: 2 }
  const roster = { bots: [bot], rooms: [room], agents: [], byId: { writer: bot }, roomsById: { room }, ready: true, exchangeTurns: {} }
  const rowsOf = (pref) => {
    const rows = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (['BotRow', 'RoomRow'].includes(node.type?.name)) rows.push(node)
      walk(node.props?.children)
    }
    walk(TeamSidebar({
      useSidebarPref: pick => pick(pref),
      actions: Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}])),
      useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
      useSessionStatus: pick => pick(new Map()), useSessionRetainInfo: () => null,
      useActivity: pick => pick({}), useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
    }))
    return Object.fromEntries(rows.map(row => [row.type.name, row.type(row.props)]))
  }
  const rail = rowsOf('rail')
  assert.equal(rail.BotRow.props.title, 'Writer')
  assert.equal(rail.RoomRow.props.title, 'Launch plan for the spring release')
  const wide = rowsOf('open')
  assert.equal(wide.RoomRow.props.title, undefined)
  // jsdom lays nothing out, so the name's widths are set by hand.
  const { document } = new JSDOM('<button title="stale"><span class="bt-row-title">Launch plan for the spring release</span></button>').window
  const button = document.querySelector('button')
  const name = button.firstChild
  Object.defineProperty(name, 'clientWidth', { value: 120 })
  Object.defineProperty(name, 'scrollWidth', { value: 120, configurable: true })
  wide.RoomRow.props.onMouseEnter({ currentTarget: button })
  assert.equal(button.hasAttribute('title'), false)
  Object.defineProperty(name, 'scrollWidth', { value: 260 })
  wide.RoomRow.props.onMouseEnter({ currentTarget: button })
  assert.equal(button.title, 'Launch plan for the spring release')
  assert.equal(wide.BotRow.props.onMouseEnter, wide.RoomRow.props.onMouseEnter)
})

test('preparing sidebar navigation leaves actions elsewhere unchanged', () => {
  viewport.innerWidth = 390
  const { actions, calls } = navigationSidebar(true)
  assert.deepEqual(calls, [])
  actions.openSession('from-another-surface')
  assert.deepEqual(calls, [['openSession', 'from-another-surface']])
})

function rulesOf(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  for (let at = 0; ;) {
    const open = text.indexOf('{', at)
    if (open === -1) return rules
    let end = open + 1
    for (let depth = 1; depth > 0; end += 1) depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0
    const selector = text.slice(at, open).trim()
    if (!selector.startsWith('@')) rules.push({ selector, body: text.slice(open + 1, end - 1).replace(/\s+/g, '') })
    at = end
  }
}
const SHELL_PARTS = /_logoRow|_brand|_toggle|_newSession|_footArea|_collapsed|_topStrip|data-shell-leading|data-sidebar-opener|bt-side-collapse|bt-title-toggle/
const rules = [...rulesOf(SHELL_CSS), ...rulesOf(DSH_SHELL_CSS), ...rulesOf(SIDEBAR_CSS)].filter(rule => SHELL_PARTS.test(rule.selector))
const hiding = rules.filter(rule => /display:none/.test(rule.body))
const showing = rules.filter(rule => /display:inline-flex/.test(rule.body))

// The shell sidebar's own markup (dsh-client-ui-layout AppFrame + dsh-client-ui-sidebar
// SidebarRoot / HeaderLeadingControls), reduced to what the team view reshapes: the switch
// is in the logo row, in the top strip of a macOS desktop window, or in the frame's
// `shell.leading` seat on narrow drawers (<768px) and collapsed macOS frames. `mac` is DSH
// Desktop with the system title bar; `mac-frameless` is the packaged app, whose window has
// no system title bar and so carries the title-bar attribute as well.
function shell({ platform, collapsed, drawer = false }) {
  const darwin = platform === 'mac' || platform === 'mac-frameless'
  const titlebar = platform === 'windows' || platform === 'mac-frameless'
  const leadingMounted = drawer || (darwin && collapsed)
  const toggle = '<button class="x_iconButton x_toggle" aria-label="Toggle sidebar"></button>'
  const leading = leadingMounted
    ? `<div class="x_leadingSeat" data-shell-leading="true"><div class="x_controls"><button data-sidebar-opener="true" class="x_iconButton" aria-label="Open sidebar"></button>${darwin ? '<button class="x_iconButton x_leadingNew" aria-label="New session"></button>' : ''}</div></div>`
    : ''
  const html = `<!doctype html><html${titlebar ? ' data-windows-titlebar' : ''}${darwin ? ' data-platform="darwin"' : ''}><body>
    <div${collapsed ? ' data-sidebar-collapsed="true"' : ''}${drawer ? ' data-sidebar-drawer="true"' : ''}>
      <div class="x_root${collapsed ? ' x_collapsed' : ''}">
        ${darwin ? `<div class="x_topStrip">${toggle}</div>` : ''}
        <div class="x_logoRow">${collapsed ? '' : '<button class="x_brand x_wide"></button>'}${darwin ? '' : toggle}</div>
      <button class="bt-title-toggle"></button>
        <div class="x_newSession"></div>
        <div class="team">${collapsed ? '' : '<div class="bt-side-top"><button class="bt-round bt-side-collapse"></button></div>'}</div>
        <div class="x_footArea"><span class="bt-foot-account"></span></div>
      </div>
      ${leading}
    </div></body></html>`
  const { document } = new JSDOM(html).window
  const hidden = (node) => {
    for (let at = node; at && at.nodeType === 1; at = at.parentElement) {
      if (hiding.some(rule => at.matches(rule.selector)) && !showing.some(rule => at.matches(rule.selector))) return true
    }
    return false
  }
  const switches = [...document.querySelectorAll('.x_toggle, [data-sidebar-opener], .bt-side-collapse, .bt-title-toggle')].filter(node => !hidden(node))
  return { document, hidden, switches }
}

// The switch is always ours. Under a Windows title bar it is the title-band
// button and the shell's own is hidden (left to the shell, it would expand the
// shell's sidebar before we pull it back, a flash); elsewhere it is the column's
// top-row button, or the floating one while the column is hidden.
for (const collapsed of [false, true]) {
  test(`${collapsed ? 'a collapsed' : 'an open'} shell sidebar under a Windows title bar shows only our switch`, () => {
    const { switches } = shell({ platform: 'windows', collapsed })
    assert.deepEqual(switches.map(node => node.className), ['bt-title-toggle'])
  })
}

// #1430: the shell's own switch drew a tooltip shadow across the rail's edge. It lives in the
// logo row, or in the top strip in a macOS desktop window, and none of the team view's
// switches may share the screen with it.
const PLATFORMS = ['web', 'windows', 'mac', 'mac-frameless']
for (const platform of PLATFORMS) {
  for (const collapsed of [false, true]) {
    test(`the shell's own sidebar switch is hidden: ${platform}, ${collapsed ? 'collapsed' : 'open'}`, () => {
      const { document, hidden } = shell({ platform, collapsed })
      const own = [...document.querySelectorAll('.x_toggle')]
      assert.equal(own.length, 1)
      assert.equal(hidden(own[0]), true)
    })
  }
}

test('the top strip stays as the window\'s drag area while its switch is hidden', () => {
  for (const platform of ['mac', 'mac-frameless']) {
    for (const collapsed of [false, true]) {
      const { document, hidden } = shell({ platform, collapsed })
      const strip = document.querySelector('.x_topStrip')
      assert.ok(strip !== null, platform)
      assert.equal(hidden(strip), false, `${platform} ${collapsed ? 'collapsed' : 'open'}`)
      assert.equal(hidden(strip.querySelector('.x_toggle')), true)
    }
  }
})

test('the team view\'s own switches keep the places they had on every platform', () => {
  for (const platform of PLATFORMS) {
    const titlebar = platform === 'windows' || platform === 'mac-frameless'
    for (const collapsed of [false, true]) {
      const { document, hidden } = shell({ platform, collapsed })
      const title = document.querySelector('.bt-title-toggle')
      assert.equal(hidden(title), false, `${platform} title-band switch`)
      const side = document.querySelector('.bt-side-collapse')
      // The column's top row exists while it is open; under a title bar the band's switch replaces it.
      if (side !== null) assert.equal(hidden(side), titlebar, `${platform} column switch`)
    }
  }
})

test('off a Windows title bar the column\'s top row and the floating switch are never hidden by style', () => {
  for (const platform of ['web', 'mac']) {
    const { document, hidden } = shell({ platform, collapsed: false })
    assert.equal(hidden(document.querySelector('.bt-side-collapse')), false, platform)
    assert.equal(hidden(document.querySelector('.bt-title-toggle')), false, platform)
  }
})

test('what the team view replaces in the shell sidebar stays out of sight', () => {
  for (const platform of ['web', 'windows', 'mac']) {
    for (const collapsed of [false, true]) {
      const { document, hidden } = shell({ platform, collapsed })
      assert.equal(hidden(document.querySelector('.x_newSession')), true)
      const brand = document.querySelector('.x_brand')
      if (brand) assert.equal(hidden(brand), true)
    }
  }
})

test('DSH shell.leading sidebar opener and desktop new-session button stay hidden in narrow drawers and collapsed macOS frames', () => {
  for (const [label, opts] of [
    ['web narrow drawer (collapsed)', { platform: 'web', collapsed: true, drawer: true }],
    ['web narrow drawer (open)', { platform: 'web', collapsed: false, drawer: true }],
    ['mac collapsed', { platform: 'mac', collapsed: true }],
    ['mac-frameless collapsed', { platform: 'mac-frameless', collapsed: true }],
  ]) {
    const { document, hidden } = shell(opts)
    const seat = document.querySelector('[data-shell-leading]')
    const opener = document.querySelector('[data-sidebar-opener]')
    assert.ok(seat !== null, `${label}: leading seat mounted`)
    assert.ok(opener !== null, `${label}: sidebar opener mounted`)
    assert.equal(hidden(seat), true, `${label}: leading seat hidden`)
    assert.equal(hidden(opener), true, `${label}: sidebar opener hidden`)
    const leadingNew = document.querySelector('.x_leadingNew')
    if (leadingNew) assert.equal(hidden(leadingNew), true, `${label}: desktop leading new-session hidden`)
  }
  // Standalone [data-sidebar-opener] without a [data-shell-leading] wrapper stays hidden too.
  const standalone = new JSDOM('<!doctype html><html><body><button data-sidebar-opener="true"></button></body></html>').window.document
  const standaloneBtn = standalone.querySelector('[data-sidebar-opener]')
  assert.equal(hiding.some(rule => standaloneBtn.matches(rule.selector)), true)
  // Desktop SHELL_CSS stays free of DSH-private selectors, and botOwnCss(DSH_SHELL_CSS) drops them so Classic mode Settings never hides DSH's own controls.
  assert.doesNotMatch(SHELL_CSS, /data-shell-leading|data-sidebar-opener/)
  assert.doesNotMatch(botOwnCss(DSH_SHELL_CSS), /data-shell-leading|data-sidebar-opener/)
})

function collapsedGridRules() {
  const { document } = new JSDOM('<style></style>').window
  document.querySelector('style').textContent = `${SHELL_CSS}\n${DSH_SHELL_CSS}\n${SIDEBAR_CSS}`
  const frames = []
  const visit = (rules, media = []) => {
    for (const rule of rules) {
      if (rule.selectorText?.includes('[data-sidebar-collapsed][data-rightbar-collapsed]') && rule.style.getPropertyValue('grid-template-columns'))
        frames.push({ selector: rule.selectorText, grid: rule.style.getPropertyValue('grid-template-columns'), media, rule })
      if (rule.cssRules?.length)
        visit(rule.cssRules, rule.media ? [...media, rule.media.mediaText] : media)
    }
  }
  visit(document.styleSheets[0].cssRules)
  return frames
}

function desktopFrame() {
  const { document } = new JSDOM(`<div class="dshDesktopFrame" data-desktop-mode="advanced" data-desktop-platform="darwin" data-sidebar-collapsed data-rightbar-collapsed>
    <aside class="dshDesktopSidebarSurface"><div class="dshDesktopUpstreamSidebar dshDesktop_sidebarCol" data-pane="sidebar"></div></aside>
    <main class="dshDesktopConversationSurface"><div class="bt-head"></div></main>
  </div>`).window
  return document.querySelector('.dshDesktopFrame')
}

test('the wide shell\'s collapsed sidebar keeps no track while its right column is closed', () => {
  const frames = collapsedGridRules().filter(rule => !rule.selector.includes('.bt-head'))
  assert.equal(frames.length, 1)
  assert.match(frames[0].grid, /^0px\s+minmax\(0,\s*1fr\)\s+0px$/)
})

test('the wide desktop shell drops its nested collapsed sidebar track when both tracks are closed', () => {
  const frame = desktopFrame()
  const [wide] = collapsedGridRules().filter(rule => !rule.selector.includes('.bt-head'))
  assert.ok(frame.matches(wide.selector))
  assert.equal(wide.rule.style.getPropertyPriority('grid-template-columns'), 'important')
  for (const attribute of ['data-sidebar-collapsed', 'data-rightbar-collapsed']) {
    frame.removeAttribute(attribute)
    assert.equal(frame.matches(wide.selector), false, attribute)
    frame.setAttribute(attribute, '')
  }
})

// A narrow host may place the conversation in its first track instead of its second.
test('the collapsed shell grid override leaves layouts below 1024px to the host', () => {
  const frames = collapsedGridRules().filter(rule => !rule.selector.includes('.bt-head'))
  assert.equal(frames.length, 1)
  assert.ok(frames[0].media.some(query => /^\(min-width:\s*1024px\)$/.test(query)),
    'the zero-width first track must not override a narrow host layout')
})

test('a narrow Bot conversation keeps an explicit track and leaves expanded host panels alone', () => {
  const frames = collapsedGridRules().filter(frame => frame.media.includes('(max-width:1023px)'))
  assert.equal(frames.length, 1)
  const { rule } = frames[0]
  assert.match(frames[0].grid, /^0px\s+minmax\(0,\s*1fr\)\s+0px$/)
  assert.equal(rule.style.getPropertyPriority('grid-template-columns'), 'important')
  const { document } = new JSDOM('<div class="x_frame" data-sidebar-collapsed data-rightbar-collapsed><div class="x_centerCol"><div class="bt-head"></div></div></div>').window
  const frame = document.querySelector('.x_frame')
  assert.ok(frame.matches(rule.selectorText))
  for (const attribute of ['data-sidebar-collapsed', 'data-rightbar-collapsed']) {
    frame.removeAttribute(attribute)
    assert.equal(frame.matches(rule.selectorText), false)
    frame.setAttribute(attribute, '')
  }
  const columnRule = [...rule.parentRule.cssRules].find(candidate => candidate.style?.getPropertyValue('grid-column'))
  assert.ok(columnRule, 'the narrow center column rule must exist')
  assert.ok(document.querySelector('.x_centerCol').matches(columnRule.selectorText))
  assert.equal(columnRule.style.getPropertyValue('grid-column'), '2')
  assert.equal(columnRule.style.getPropertyValue('width'), 'auto')
  for (const property of ['grid-column', 'width'])
    assert.equal(columnRule.style.getPropertyPriority(property), 'important')
  document.querySelector('.bt-head').remove()
  assert.equal(frame.matches(rule.selectorText), false)
})

test('the narrow Bot grid yields when either shell track opens', () => {
  const frames = collapsedGridRules().filter(rule => rule.selector.includes('.bt-head'))
  assert.equal(frames.length, 1)
  assert.ok(frames[0].media.some(query => /max-width:\s*1023px/.test(query)))
  const { document } = new JSDOM('<div class="x_frame" data-sidebar-collapsed data-rightbar-collapsed><div class="x_centerCol"><div class="bt-head"></div></div></div>').window
  const frame = document.querySelector('.x_frame')
  assert.equal(frame.matches(frames[0].selector), true)
  for (const attr of ['data-sidebar-collapsed', 'data-rightbar-collapsed']) {
    frame.removeAttribute(attr)
    assert.equal(frame.matches(frames[0].selector), false)
    frame.setAttribute(attr, '')
  }
  document.querySelector('.bt-head').remove()
  assert.equal(frame.matches(frames[0].selector), false)
})

test('the narrow desktop shell puts only a Bot conversation in the center track', () => {
  const frame = desktopFrame()
  const [narrow] = collapsedGridRules().filter(rule => rule.media.includes('(max-width:1023px)'))
  const center = frame.querySelector('.dshDesktopConversationSurface')
  const columnRule = [...narrow.rule.parentRule.cssRules].find(candidate => candidate.style?.getPropertyValue('grid-column'))
  assert.ok(frame.matches(narrow.selector))
  assert.ok(center.matches(columnRule.selectorText))
  assert.equal(columnRule.style.getPropertyValue('grid-column'), '2')
  for (const attribute of ['data-sidebar-collapsed', 'data-rightbar-collapsed']) {
    frame.removeAttribute(attribute)
    assert.equal(frame.matches(narrow.selector), false, attribute)
    assert.equal(center.matches(columnRule.selectorText), false, attribute)
    frame.setAttribute(attribute, '')
  }
  center.querySelector('.bt-head').remove()
  assert.equal(frame.matches(narrow.selector), false)
  assert.equal(center.matches(columnRule.selectorText), false)
})

test('the desktop shell skips its transition during a Bot collapse', () => {
  const frame = desktopFrame()
  const rule = rulesOf(DSH_SHELL_CSS).find(rule => rule.selector.includes('html[data-bt-collapsing]'))
  assert.match(rule.body, /(^|;)transition:none!important/)
  assert.equal(frame.matches(rule.selector), false)
  frame.ownerDocument.documentElement.setAttribute('data-bt-collapsing', '')
  assert.ok(frame.matches(rule.selector))
})

test('a zero-width desktop sidebar drops the shell border only where the track is zeroed', () => {
  const frame = desktopFrame()
  const sidebar = frame.querySelector('.dshDesktopSidebarSurface')
  for (const { rule, media } of collapsedGridRules()) {
    const border = [...rule.parentRule.cssRules].find(candidate => /^0(?:px)?$/.test(candidate.style?.getPropertyValue('border-right-width')))
    assert.ok(border, media.join(' '))
    assert.ok(sidebar.matches(border.selectorText))
    frame.removeAttribute('data-rightbar-collapsed')
    assert.equal(sidebar.matches(border.selectorText), false)
    frame.setAttribute('data-rightbar-collapsed', '')
    if (media.includes('(max-width:1023px)')) {
      frame.querySelector('.bt-head').remove()
      assert.equal(sidebar.matches(border.selectorText), false)
    }
  }
})

test('a zero-width advanced Darwin sidebar resets the inner sidebar for either host anchor', () => {
  const frame = desktopFrame()
  const column = frame.querySelector('[data-pane="sidebar"]')
  for (const { rule, media } of collapsedGridRules()) {
    const reset = [...rule.parentRule.cssRules].find(candidate => candidate.style?.getPropertyPriority('margin') === 'important')
    assert.ok(reset, media.join(' '))
    assert.match(reset.style.getPropertyValue('width'), /^0(?:px)?$/)
    assert.equal(reset.style.getPropertyPriority('width'), 'important')
    assert.match(reset.style.getPropertyValue('margin'), /^0(?:px)?$/)
    column.classList.remove('dshDesktop_sidebarCol')
    assert.ok(column.matches(reset.selectorText), 'stable data-pane anchor')
    column.classList.add('dshDesktop_sidebarCol')
    column.removeAttribute('data-pane')
    assert.ok(column.matches(reset.selectorText), 'compatibility class anchor')
    column.setAttribute('data-pane', 'sidebar')

    frame.removeAttribute('data-rightbar-collapsed')
    assert.equal(column.matches(reset.selectorText), false)
    frame.setAttribute('data-rightbar-collapsed', '')
  }
})

test('rail control enlargement leaves short screens compact', () => {
  const { document } = new JSDOM('<style></style>').window
  document.querySelector('style').textContent = SHELL_CSS
  const queries = []
  const visit = (rules, media = []) => {
    for (const rule of rules) {
      if (rule.selectorText?.includes('.bt-rail-top .bt-round') && rule.style?.width === '56px') queries.push(media)
      if (rule.cssRules) visit(rule.cssRules, rule.media ? [...media, rule.media.mediaText] : media)
    }
  }
  visit(document.querySelector('style').sheet.cssRules)
  assert.equal(queries.length, 1)
  assert.ok(queries[0].some(query => /max-width:\s*600px/.test(query) && /min-height:\s*501px/.test(query)))
})

test('the column\'s top row hides it, on the rail too, and its edge is a drag grip', () => {
  viewport.innerWidth = 1280
  const calls = []
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const props = pref => ({
    wide: false,
    useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSidebarPref: pick => pick(pref),
    actions: { toggleLeftHidden: () => calls.push('toggle'), toggleSidebar: () => {} },
  })
  const find = (node, match) => {
    if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return match(node) ? node : find(node.props?.children, match)
  }
  const collapse = node => node.type === 'button' && node.props['aria-label'] === 'Collapse sidebar'
  for (const pref of ['open', 'rail']) {
    const tree = TeamSidebar(props(pref))
    const button = find(tree, collapse)
    assert.ok(button?.props.className.split(' ').includes('bt-side-collapse'), pref)
    button.props.onClick()
    const column = find(tree, node => node.type?.name === 'LeftColumn')
    assert.equal(column.props.mode, pref)
    assert.equal(typeof column.props.onGrip, 'function')
  }
  assert.deepEqual(calls, ['toggle', 'toggle'])
  // Hidden, there is no column at all; the floating switch brings it back.
  const hidden = TeamSidebar(props('hidden'))
  assert.equal(find(hidden, node => node.type?.name === 'LeftColumn'), undefined)
  const toggle = find(hidden, node => node.type?.name === 'TitleToggle')
  assert.equal(toggle.props.hidden, true)
  // Reduced motion disables the column fold transition and the conversation right-margin transition.
  assert.match(SHELL_CSS, /@media\s*\(prefers-reduced-motion:reduce\)\{\.bt-leftcol\[data-folding\],\[data-bt-center\]\{transition:none\}\}/)
})

test('the column draws its first mount in place and slides in lockstep without overshoot or mid-flight teleport', () => {
  const dom = new JSDOM('<!doctype html><body><div data-bt-center></div><div class="bt-leftcol"></div></body>')
  const { document } = dom.window
  const col = document.querySelector('.bt-leftcol')
  const center = document.querySelector('[data-bt-center]')
  let now = 1000
  const rafQueue = new Map()
  let rafId = 1
  const globals = {
    document,
    setTimeout,
    clearTimeout,
    performance: { now: () => now },
    requestAnimationFrame: (cb) => { const id = rafId++; rafQueue.set(id, cb); return id },
    cancelAnimationFrame: (id) => { rafQueue.delete(id) },
    CSS: { escape: value => value },
  }
  const stepFrame = (ms = 16) => {
    now += ms
    const batch = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of batch) cb(now)
  }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1280
  try {
    const refs = []
    const states = []
    const render = (pref) => {
      renderRefs = refs
      refIndex = 0
      renderStates = states
      stateIndex = 0
      layoutEffects = []
      try {
        const tree = TeamSidebar({
          wide: pref === 'open',
          useRoster: pick => pick({ bots: [], rooms: [], agents: [], byId: {}, ready: true }),
          useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
          useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
          useSidebarPref: pick => pick(pref), actions: { toggleSidebar() {} },
        })
        // Attach the simulated DOM node to LeftColumn's ref before layout effects run.
        const find = (node) => {
          if (Array.isArray(node)) return node.map(find).find(Boolean)
          if (!node || typeof node !== 'object') return undefined
          return node.type?.name === 'LeftColumn' ? node : find(node.props?.children)
        }
        const left = find(tree)
        if (left?.props?.columnRef) left.props.columnRef.current = col
        const effects = layoutEffects
        layoutEffects = undefined
        effects.forEach(effect => effect())
        return left
      } finally {
        renderRefs = undefined
        renderStates = undefined
        layoutEffects = undefined
      }
    }
    // Initial mount draws in place without scheduling any slide frames.
    const first = render('open')
    assert.ok(first)
    assert.equal(rafQueue.size, 0, 'first mount must not animate')
    assert.equal(col.style.transform, '')

    // Collapse: .bt-leftcol transform and _centerCol margin-left move in exact lockstep with zero negative overshoot.
    const collapsing = render('hidden')
    assert.equal(collapsing.props.leaving, true)
    assert.ok(rafQueue.size > 0, 'collapse should start the slide spring')
    const parseTx = () => Number((col.style.transform.match(/translate3d\(([-\d.]+)px/) ?? [])[1] ?? 0)
    const samples = []
    for (let i = 0; i < 6; i++) {
      stepFrame(16)
      const tx = parseTx()
      const ml = Number.parseFloat(center.style.getPropertyValue('margin-left'))
      assert.ok(tx <= 0, `collapse tx must stay <= 0, got ${tx}`)
      assert.ok(ml >= 0, `collapse margin-left must never go negative, got ${ml}`)
      assert.ok(Math.abs((280 + tx) - ml) < 0.01, `leftcol right (${280 + tx}) must match center margin-left (${ml})`)
      samples.push(ml)
    }
    assert.ok(samples[samples.length - 1] < samples[0], 'collapse should progress toward 0')

    // Mid-flight reversal (expand before collapse finishes): must turn smoothly without teleporting to 0 or 280.
    const beforeReverse = samples[samples.length - 1]
    const reversed = render('open')
    assert.equal(reversed.props.leaving, false)
    stepFrame(16)
    const txAfterReverse = parseTx()
    const mlAfterReverse = Number.parseFloat(center.style.getPropertyValue('margin-left'))
    assert.ok(Math.abs(mlAfterReverse - beforeReverse) < 50, `mid-flight reverse must not teleport (was ${beforeReverse}, now ${mlAfterReverse})`)
    assert.ok(Math.abs((280 + txAfterReverse) - mlAfterReverse) < 0.01, 'mid-flight reverse stays in exact lockstep')

    // Step to rest: must never overshoot past 280px (tx > 0).
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) {
      stepFrame(16)
      if (col.style.transform) {
        const tx = parseTx()
        assert.ok(tx <= 0, `expand tx must never overshoot past 0, got ${tx}`)
      }
      const ml = center.style.getPropertyValue('margin-left')
      if (ml) assert.ok(Number.parseFloat(ml) <= 280, `expand margin-left must never exceed 280, got ${ml}`)
    }
    assert.equal(rafQueue.size, 0, 'spring should settle cleanly')
    assert.equal(col.style.transform, '')
    assert.equal(col.hasAttribute('data-sliding'), false)

    // Full collapse settles to 0 and clears heldMode so LeftColumn unmounts.
    render('hidden')
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) {
      stepFrame(16)
      const ml = center.style.getPropertyValue('margin-left')
      if (ml) assert.ok(Number.parseFloat(ml) >= 0, `full collapse margin-left must never go negative, got ${ml}`)
    }
    assert.equal(render('hidden'), undefined, 'LeftColumn unmounts after collapse settles')

    // Re-expanding from hidden starts off-screen at -280px before first paint and settles without overshoot.
    const reExpanded = render('open')
    assert.ok(reExpanded)
    assert.equal(col.style.transform, 'translate3d(-280px,0,0)')
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) {
      stepFrame(16)
      if (col.style.transform) assert.ok(parseTx() <= 0)
    }
    assert.equal(col.style.transform, '')

    // Switching to rail and collapsing must start from 88px (0px gap), never from stale 280px.
    render('rail')
    assert.equal(rafQueue.size, 0)
    render('hidden')
    stepFrame(16)
    const railTx = parseTx()
    const railMl = Number.parseFloat(center.style.getPropertyValue('margin-left'))
    assert.ok(railMl <= 88, `rail collapse margin-left must start from <= 88, got ${railMl}`)
    assert.ok(Math.abs((88 + railTx) - railMl) < 0.01, `rail leftcol right (${88 + railTx}) must match center margin-left (${railMl})`)
  } finally {
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
  // CSS must not run a competing compositor animation on .bt-leftcol or margin-left transition on _centerCol.
  assert.doesNotMatch(SHELL_CSS, /@keyframes bt-leftcol-in/)
  assert.doesNotMatch(SHELL_CSS, /\.bt-leftcol\[data-entering\]/)
  assert.doesNotMatch(SHELL_CSS, /\[class\*="_centerCol"\]\{[^}]*margin-left/)
  assert.match(SHELL_CSS, /\.bt-leftcol\[data-leaving\]\{pointer-events:none\}/)
})

test('slide spring keeps open .bt-pane pinned before first frame, settles cleanly on grip pointercancel, reconciles aborted drag widths, and stays flush with non-zero collapsedWidth', () => {
  const dom = new JSDOM('<!doctype html><body><div data-bt-center></div><div class="bt-leftcol"><div class="bt-leftcol-grip"></div></div><div class="bt-pane" style="left:280px"></div></body>')
  const { document } = dom.window
  const col = document.querySelector('.bt-leftcol')
  const grip = col.querySelector('.bt-leftcol-grip')
  const center = document.querySelector('[data-bt-center]')
  const pane = document.querySelector('.bt-pane')
  let now = 2000
  const rafQueue = new Map()
  let rafId = 1
  const globals = {
    document,
    setTimeout,
    clearTimeout,
    performance: { now: () => now },
    requestAnimationFrame: (cb) => { const id = rafId++; rafQueue.set(id, cb); return id },
    cancelAnimationFrame: (id) => { rafQueue.delete(id) },
    CSS: { escape: value => value },
  }
  const stepFrame = (ms = 16) => {
    now += ms
    const batch = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of batch) cb(now)
  }
  const parseTx = () => Number((col.style.transform.match(/translate3d\(([-\d.]+)px/) ?? [])[1] ?? 0)
  const sheetMarginLeft = () => [...document.head.querySelectorAll('style')].map(el => el.sheet?.cssRules?.[0]?.style?.marginLeft ?? '').find(Boolean)
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1280
  try {
    const refs = []
    const states = []
    const frame = { viewport: 1280, sidebarWidth: 300, collapsedWidth: 0, collapsed: false }
    let pref = 'open'
    const actions = {
      toggleSidebar() {},
      setPanelYield() {},
      setLeftDrawer() {},
      setSidebarWidth: (w) => { frame.sidebarWidth = w },
      setSidebarPref: (p) => { pref = p },
    }
    const render = (nextPref = pref, paneTargetLeft = null) => {
      pref = nextPref
      // Simulate Overlays committing pane.style.left = layout.column in the same React render.
      if (paneTargetLeft !== null) pane.style.left = `${paneTargetLeft}px`
      renderRefs = refs
      refIndex = 0
      renderStates = states
      stateIndex = 0
      layoutEffects = []
      try {
        const tree = TeamSidebar({
          wide: pref === 'open',
          useRoster: pick => pick({ bots: [], rooms: [], agents: [], byId: {}, ready: true }),
          useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
          useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
          useFrame: pick => pick(frame),
          useSidebarPref: pick => pick(pref),
          actions,
        })
        const find = (node) => {
          if (Array.isArray(node)) return node.map(find).find(Boolean)
          if (!node || typeof node !== 'object') return undefined
          return node.type?.name === 'LeftColumn' ? node : find(node.props?.children)
        }
        const left = find(tree)
        if (left?.props?.columnRef) left.props.columnRef.current = col
        const effects = layoutEffects
        layoutEffects = undefined
        effects.forEach(effect => effect())
        return left
      } finally {
        renderRefs = undefined
        renderStates = undefined
        layoutEffects = undefined
      }
    }

    // 1. Open .bt-pane stays pinned at 300px before first rAF on collapse, and at mid-flight value on reverse.
    render('open', 300)
    render('hidden', 0)
    assert.equal(pane.style.left, '300px', 'pane must not jump to 0px before first collapse frame')
    stepFrame(16)
    stepFrame(16)
    const midPane = Number.parseFloat(pane.style.left)
    assert.ok(midPane > 0 && midPane < 300)
    render('open', 300)
    assert.equal(Number.parseFloat(pane.style.left), midPane, 'pane must not jump to 300px on mid-flight reverse')
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) stepFrame(16)
    assert.equal(pane.style.left, '300px')

    // 2. Grabbing .bt-leftcol-grip mid-expand then triggering pointercancel must settle to 300px, never stuck at 0px.
    render('hidden', 0)
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) stepFrame(16)
    assert.equal(sheetMarginLeft(), '0px')
    const expanding = render('open', 300)
    assert.equal(pane.style.left, '0px', 'pane must stay at 0px before first expand frame')
    stepFrame(16)
    expanding.props.onGrip({ button: 0, pointerId: 1, currentTarget: grip, preventDefault() {} })
    grip.dispatchEvent(new dom.window.MouseEvent('pointercancel', { clientX: 300 }))
    assert.equal(sheetMarginLeft(), '300px', 'pointercancel mid-expand must leave center margin at final 300px')
    assert.equal(pane.style.left, '300px', 'pointercancel mid-expand must restore pane left to 300px')
    assert.equal(col.style.transform, '')

    // 3. Hiding mid-drag after resizing 300 -> 380px reconciles col.style.width with state.width (300px) for 0px gap.
    const readyForDrag = render('open', 300)
    readyForDrag.props.onGrip({ button: 0, pointerId: 2, currentTarget: grip, preventDefault() {} })
    grip.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 380 }))
    assert.equal(col.style.width, '380px')
    render('hidden', 0)
    assert.equal(col.style.width, '300px', 'aborted drag must reconcile DOM width to React width before sliding')
    stepFrame(16)
    const afterAbortTx = parseTx()
    const afterAbortMl = Number.parseFloat(center.style.getPropertyValue('margin-left'))
    assert.ok(Math.abs((300 + afterAbortTx) - afterAbortMl) < 0.01, `aborted drag collapse stays flush (${300 + afterAbortTx} vs ${afterAbortMl})`)
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) stepFrame(16)

    // 4. Non-zero host track (56px): docked expand keeps 56 + margin === slide once past 56px.
    // The measured track is the column's left edge minus the inset already applied; the
    // host track stays 56 even when the frame snapshot lags behind.
    frame.collapsedWidth = 56
    center.getBoundingClientRect = () => ({ x: 56, y: 0, top: 0, right: 56, bottom: 0, left: 56, width: 0, height: 0, toJSON() {} })
    render('open', 300)
    for (let i = 0; i < 6; i++) {
      stepFrame(16)
      const slide = 300 + parseTx()
      const ml = Number.parseFloat(center.style.getPropertyValue('margin-left'))
      assert.ok(Math.abs(ml - Math.max(0, slide - 56)) < 0.01, `non-zero collapsedWidth margin (${ml}) must equal max(0, slide - 56) (${Math.max(0, slide - 56)})`)
    }
  } finally {
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
})

test('the logo row takes no room in an open sidebar under a Windows title bar', () => {
  const { document } = shell({ platform: 'windows', collapsed: false })
  const row = document.querySelector('.x_logoRow')
  const flat = rules.filter(rule => row.matches(rule.selector) && /height:0!important/.test(rule.body))
  assert.equal(flat.length, 1)
  assert.equal(shell({ platform: 'windows', collapsed: true }).document.querySelector('.x_logoRow').matches(flat[0].selector), false)
})

// The shell hides the footer of a collapsed sidebar under a Windows title bar, whose width
// is zero; a forced display put the account button off the screen.
test('the team view lays out the shell footer but never decides whether it shows', () => {
  const { document } = shell({ platform: 'windows', collapsed: true })
  const foot = document.querySelector('.x_footArea')
  const deciding = rules.filter(rule => foot.matches(rule.selector) && /(^|;)display:/.test(rule.body))
  assert.deepEqual(deciding.map(rule => rule.selector), [])
})

// 公开#164: the footer's grid gives other plugins' entries rows of their own; it holds
// wherever the shell shows the footer, and stays out of the one place it hides it.
test('the shell footer is a grid wherever the shell shows it', () => {
  for (const platform of ['web', 'windows', 'mac']) {
    for (const collapsed of [false, true]) {
      const foot = shell({ platform, collapsed }).document.querySelector('.x_footArea')
      const grid = rules.some(rule => foot.matches(rule.selector) && /(^|;)display:grid/.test(rule.body))
      assert.equal(grid, !(platform === 'windows' && collapsed), `${platform} ${collapsed ? 'collapsed' : 'open'}`)
    }
  }
})

function footerDocument(collapsed = false) {
  const html = `<!doctype html><html><body><div class="x_root${collapsed ? ' x_collapsed' : ''}"><div class="x_footArea">
    <div class="x_footerActions">
      <div><span class="bt-foot-account"></span></div>
      <div><span class="x_other-plugin"></span></div>
    </div>
    <div class="x_settingsArea"><button class="x_trigger"><span class="x_label">Settings</span></button></div>
  </div></div></body></html>`
  return new JSDOM(html).window.document
}

// The last rule that places a node is the one that counts, as in the cascade.
function columnOf(node) {
  const placed = rules.filter(rule => node.matches(rule.selector) && /grid-column:/.test(rule.body))
  assert.ok(placed.length > 0, `no grid placement for ${node.className}`)
  return placed[placed.length - 1].body.match(/grid-column:([^;]+)/)[1]
}

// #452: the footer lost its Connect plugins button; the account menu and the
// entries other plugins add keep the places they had.
test('the Bot footer lays out the account, another plugin\'s entry and the settings trigger', () => {
  const document = footerDocument()
  // The account menu keeps the left of the row.
  assert.equal(columnOf(document.querySelector('.bt-foot-account')), '1')
  // Another plugin's entry takes a row of its own, above the Bot row.
  assert.equal(columnOf(document.querySelector('.x_other-plugin')), '1/-1')
  // The settings trigger keeps the right of the row.
  assert.equal(columnOf(document.querySelector('.x_settingsArea')), '3')
})

test('the collapsed Bot footer centers every entry in one explicit column', () => {
  const document = footerDocument(true)
  const foot = document.querySelector('.x_footArea')
  const layout = rules.filter(rule => foot.matches(rule.selector) && /grid-template-columns:/.test(rule.body)).at(-1)
  assert.match(layout.body, /(^|;)grid-template-columns:minmax\(0,1fr\)(;|$)/)
  assert.match(layout.body, /(^|;)justify-items:center(;|$)/)
  assert.match(layout.body, /(^|;)padding-inline:0!important(;|$)/)
  assert.equal(columnOf(foot.querySelector('.bt-foot-account')), '1')
  assert.equal(columnOf(foot.querySelector('.x_other-plugin')), '1/-1')
  assert.equal(columnOf(foot.querySelector('.x_settingsArea')), '1')
})

// 公开#502: the rail's icons keep the open column's rhythm — its row gap puts
// the same ~20px between avatar edges that the open list's padding and gap do,
// and the stacks and sections breathe on the same 6–8px steps.
test('the rail spaces its icons on the open column\'s rhythm', () => {
  const all = [...rulesOf(SHELL_CSS), ...rulesOf(SIDEBAR_CSS)]
  const bodyOf = selector => all.filter(rule => rule.selector === selector).map(rule => rule.body).pop() ?? ''
  assert.match(bodyOf('.bt-rail .bt-list'), /(^|;)gap:8px/)
  assert.match(bodyOf('.bt-rail-top'), /(^|;)gap:8px/)
  assert.match(bodyOf('.bt-leftcol-foot-rail'), /(^|;)gap:8px/)
  assert.match(bodyOf('.bt-rail'), /(^|;)gap:6px/)
})

// The Plugins shortcut calls DSH's plugin page; a host without that navigation
// face has no page to open, so the button stays out of the foot entirely.
test('the Plugins shortcut stays out where the host has no plugin navigation', () => {
  assert.equal(PluginsButton({ actions: {} }), null)
  assert.equal(PluginsButton({ actions: { hasPlugins: () => false, openPlugins: () => { throw new Error('must not open') } } }), null)
})

test('the Plugins shortcut opens the plugin manager and names itself', () => {
  const calls = []
  const button = PluginsButton({ actions: { hasPlugins: () => true, openPlugins: () => calls.push('open') } })
  assert.equal(button.type, 'button')
  assert.equal(button.props['aria-label'], 'Plugins')
  assert.equal(button.props.title, 'Plugins')
  button.props.onClick()
  assert.deepEqual(calls, ['open'])
})

// The foot of the team column is the sidebar's own `.bt-leftcol-foot`, not the
// shell's footArea: only the account menu and the Agent-mode return button go
// through the shell's action slot.
test('the shell footer action slot holds the account and the return button only', () => {
  const source = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  const ids = [...source.matchAll(/shadow\('sidebar\.footer\.action',\s*\{[^}]*?id:\s*['"]([^'"]+)['"]/g)].map(match => match[1])
  assert.deepEqual(ids.sort(), ['bot-account', 'bot-return'])
})

// The edge drag writes the column and the chat's margins straight into the page, so these
// run it on a jsdom page with real timers. The sandbox gets the page and the timers only
// while a drag runs; the release then re-renders the sidebar at the state it stored.
async function edgeDrag({ start, reduced = false }, run) {
  const dom = new JSDOM('<!doctype html><body><div class="x_centerCol" data-bt-center></div><div class="bt-leftcol"><div class="bt-leftcol-grip"></div></div></body>')
  const { document } = dom.window
  const column = document.querySelector('.bt-leftcol')
  const grip = column.querySelector('.bt-leftcol-grip')
  const center = document.querySelector('.x_centerCol')
  const frame = { viewport: 1280, sidebarWidth: start.width, collapsedWidth: 0, collapsed: false }
  const stored = { pref: start.pref }
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const actions = {
    setPanelYield() {}, setLeftDrawer() {}, toggleSidebar() {}, toggleLeftHidden() {},
    setSidebarWidth: (width) => { frame.sidebarWidth = width },
    setSidebarPref: (pref) => { stored.pref = pref },
  }
  const render = () => TeamSidebar({
    wide: false, actions,
    useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useFrame: pick => pick(frame), useSidebarPref: pick => pick(stored.pref),
  })
  const leftColumn = () => {
    const find = (node) => {
      if (Array.isArray(node)) return node.map(find).find(Boolean)
      if (!node || typeof node !== 'object') return undefined
      return node.type?.name === 'LeftColumn' ? node : find(node.props?.children)
    }
    return find(render()).props
  }
  const globals = { document, performance, setTimeout, clearTimeout, requestAnimationFrame: next => setTimeout(next, 0), cancelAnimationFrame: clearTimeout, CSS: { escape: value => value } }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1280
  if (reduced) viewport.matchMedia = () => ({ matches: true })
  const pointer = (type, clientX) => grip.dispatchEvent(new dom.window.MouseEvent(type, { clientX }))
  try {
    return await run({
      column, center, leftColumn,
      press: () => leftColumn().onGrip({ button: 0, pointerId: 1, currentTarget: grip, preventDefault() {} }),
      move: clientX => pointer('pointermove', clientX),
      release: clientX => pointer('pointerup', clientX),
      settle: ms => new Promise(resolve => setTimeout(resolve, ms)),
    })
  } finally {
    document.head.replaceChildren() // Detach cached style owners with this fixture.
    for (const name of Object.keys(globals)) delete sandbox[name]
    delete viewport.matchMedia
  }
}

// After the drag ends the column's own width must be the one the sidebar renders for the
// state it stored, or the edge sits at the CSS fallback (57px on the rail).
test('a drag that ends on the rail leaves the column at the rail width', async () => {
  await edgeDrag({ start: { pref: 'open', width: 350 } }, async ({ column, leftColumn, press, move, release, settle }) => {
    press()
    for (const x of [300, 250, 200, 150, 100]) move(x)
    release(100)
    await settle(800)
    assert.equal(leftColumn().mode, 'rail')
    assert.equal(leftColumn().width, 88)
    assert.equal(column.style.width, '88px')
    assert.equal(column.hasAttribute('data-folding'), false)
  })
})

test('a reduced-motion drag that unfolds the rail lands at the dragged width', async () => {
  await edgeDrag({ start: { pref: 'rail', width: 280 }, reduced: true }, async ({ column, leftColumn, press, move, release }) => {
    press()
    for (const x of [120, 160, 200, 260, 330]) move(x)
    release(330)
    assert.equal(leftColumn().mode, 'open')
    assert.equal(leftColumn().width, 330)
    assert.equal(column.style.width, '330px')
    assert.equal(column.hasAttribute('data-folding'), false)
  })
})

// The spring rides the snap switch only: after it settles the same drag follows the cursor
// frame by frame, and the chat's margin takes no transition of its own.
test('after a snap the spring stops and the drag follows the cursor', async () => {
  await edgeDrag({ start: { pref: 'rail', width: 280 } }, async ({ column, center, leftColumn, press, move, release, settle }) => {
    press()
    move(200)
    assert.equal(column.dataset.folding, '')
    await settle(800)
    assert.equal(column.hasAttribute('data-folding'), false)
    assert.equal(center.style.getPropertyValue('transition'), 'none')
    for (const x of [280, 300, 330]) {
      move(x)
      assert.equal(column.style.width, `${x}px`)
    }
    release(330)
    await settle(800)
    assert.equal(leftColumn().width, 330)
    assert.equal(column.style.width, '330px')
  })
})

test('TeamSidebar subscribes to specific ui slices rather than the whole ui object', () => {
  const selectors = []
  const base = { unread: {}, leftDrawer: false, details: null, view: 'details', panelYield: false, bootFailed: false }
  TeamSidebar({
    wide: true,
    useRoster: pick => pick({ bots: [], rooms: [], agents: [], byId: {}, ready: true }),
    useUi: (pick) => { selectors.push(pick); return pick(base) },
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }),
    useUpdate: () => ({}),
    actions: { toggleSidebar() {} },
  })
  assert.ok(selectors.length > 0)
  for (const pick of selectors) {
    const before = pick(base)
    const after = pick({ ...base, palette: { query: 'test', token: 1 }, settings: { page: 'general' }, menu: { kind: 'bot', id: 'b1' }, toast: { text: 'err' } })
    assert.equal(Object.is(before, after), true)
  }
})


// A Bot team that never started leaves nothing to use on the Bot surface; the hint
// that says so carries the way back to the classic view, wide or on the rail (#1314).
for (const wide of [true, false]) {
  test(`a Bot team that could not start offers the classic view (${wide ? 'open column' : 'rail'})`, () => {
    viewport.innerWidth = 1280
    const calls = []
    const tree = TeamSidebar({
      wide,
      useRoster: pick => pick({ bots: [], rooms: [], agents: [], byId: {}, ready: false }),
      useUi: pick => pick({ unread: {}, leftDrawer: false, bootFailed: true }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useUpdate: () => ({}),
      actions: { toggleSidebar() {}, setSurface: mode => calls.push(mode) },
    })
    const find = (node, match) => {
      if (Array.isArray(node)) { for (const child of node) { const hit = find(child, match); if (hit) return hit } return undefined }
      if (!node || typeof node !== 'object') return undefined
      if (match(node)) return node
      return find(node.props?.children, match)
    }
    const hint = find(tree, node => node.type?.name === 'BootFailed')
    assert.ok(hint, 'the could-not-start hint renders')
    const button = find(hint.type(hint.props), node => node.type === 'button')
    assert.equal(button.props.children.join(''), 'Switch to classic Agent mode')
    button.props.onClick()
    assert.deepEqual(calls, ['agent'])
  })
}

async function withDom(html, run) {
  const dom = new JSDOM(html)
  const { document, MutationObserver } = dom.window
  const globals = {
    document, MutationObserver, performance, setTimeout, clearTimeout,
    requestAnimationFrame: next => setTimeout(next, 0), cancelAnimationFrame: clearTimeout,
    CSS: { escape: value => value },
  }
  Object.assign(sandbox, globals)
  Object.assign(viewport, { addEventListener: dom.window.addEventListener.bind(dom.window), removeEventListener: dom.window.removeEventListener.bind(dom.window) })
  try { return await run(dom.window) }
  finally {
    document.head.replaceChildren() // Detach cached style owners with this fixture.
    for (const name of Object.keys(globals)) delete sandbox[name]
    delete viewport.addEventListener
    delete viewport.removeEventListener
  }
}

test('chat margins own auto width until both overrides are released', async () => {
  await withDom('<!doctype html><body><div class="x_centerCol"></div></body>', ({ document }) => {
    chatRoom.setLeft(88)
    const style = document.querySelector('style[data-dsh-bot="chat-room"]').sheet.cssRules[0].style // Legacy style-owner attribute.
    assert.equal(style.getPropertyValue('width'), 'auto')
    assert.equal(style.getPropertyValue('--bt-chat-left'), '88px')
    const column = document.querySelector('.x_centerCol')
    chatRoom.setColumnLeft(column, 128)
    assert.equal(column.style.getPropertyValue('--bt-chat-left'), '128px')
    chatRoom.setColumnLeft(column, null)
    assert.equal(column.style.getPropertyValue('--bt-chat-left'), '')
    chatRoom.setRight(320)
    chatRoom.setLeft(null)
    assert.equal(style.getPropertyValue('width'), 'auto')
    assert.equal(style.getPropertyValue('--bt-chat-left'), '')
    chatRoom.setRight(null)
    assert.equal(style.getPropertyValue('width'), '')
    chatRoom.setLeft(0)
    assert.equal(style.getPropertyValue('width'), 'auto')
    chatRoom.setLeft(null)
    assert.equal(style.getPropertyValue('width'), '')
  })
})

// Extension bundles are classic page scripts sharing one global scope, so another
// extension's top-level `const CSS = '...'` shadows window.CSS for every later lookup,
// and a top-level `var CSS = '...'` replaces window.CSS itself (#2356).
for (const declare of ['const', 'var']) {
  test(`chat margins still apply when another page script declares a top-level ${declare} CSS`, () => {
    const dom = new JSDOM('<!doctype html><body><div class="x_centerCol"></div></body>')
    const { document } = dom.window
    const page = {
      module: { exports: {} }, require: sandbox.require, window: { innerWidth: 1280 },
      document, CSS: { escape: value => value },
    }
    page.exports = page.module.exports
    runInNewContext(`${declare} CSS = ".some-extension { color: red }"`, page)
    runInNewContext(outputFiles[0].text, page)
    page.module.exports.chatRoom.setRight(320)
    const rule = document.querySelector('style[data-dsh-bot="chat-room"]').sheet.cssRules[0] // Legacy style-owner attribute.
    assert.equal(rule.selectorText, '[data-bt-center]')
    assert.equal(rule.style.getPropertyValue('margin-right'), '320px')
  })
}

test('an overlay sidebar strip does not reserve a grid track', async () => {
  await withDom('<!doctype html><body><div class="x_sidebarCol"></div></body>', async ({ document, getComputedStyle }) => {
    const column = document.querySelector('.x_sidebarCol')
    column.getBoundingClientRect = () => ({ width: 52, right: 52 })
    sandbox.getComputedStyle = getComputedStyle
    try {
      for (const position of ['absolute', 'fixed']) {
        column.style.position = position
        assert.equal(sidebarTrackWidth(), 0)
      }
      column.style.position = 'relative'
      assert.equal(sidebarTrackWidth(), 52)
    } finally { delete sandbox.getComputedStyle }
  })
})

// 公开#1618: DSH Desktop wraps _sidebarCol in <aside class="dshDesktopSidebarSurface">
// inside <div class="dshDesktopFrame" data-sidebar-collapsed>, whereas DSH Web puts
// _sidebarCol directly under the frame. Both structures must report collapsed accurately.
test('dshCollapsed detects collapsed ancestors in both DSH Web and DSH Desktop layouts', async () => {
  await withDom('<!doctype html><body><div class="unrelated" data-sidebar-collapsed></div></body>', () => {
    assert.equal(dshCollapsed(), null)
  })
  for (const [name, makeHtml] of [
    ['web direct parent', collapsed => `<!doctype html><body><div class="x_frame"${collapsed ? ' data-sidebar-collapsed="true"' : ''}><div class="x_sidebarCol"></div></div></body>`],
    ['desktop nested aside', collapsed => `<!doctype html><body><div class="dshDesktopFrame"${collapsed ? ' data-sidebar-collapsed' : ''}><aside class="dshDesktopSidebarSurface"><div class="dshDesktopUpstreamSidebar dshDesktop_sidebarCol"></div></aside></div></body>`],
  ]) {
    await withDom(makeHtml(true), () => {
      assert.equal(dshCollapsed(), true, `${name} collapsed`)
    })
    await withDom(`${makeHtml(false).replace('</body>', '<div class="other" data-sidebar-collapsed></div></body>')}`, () => {
      assert.equal(dshCollapsed(), false, `${name} expanded`)
    })
  }
})

test('installFrameWatch tracks data-sidebar-collapsed on DSH Desktop ancestor frame', async () => {
  await withDom('<!doctype html><body><div class="dshDesktopFrame"><aside class="dshDesktopSidebarSurface"><div class="dshDesktopUpstreamSidebar dshDesktop_sidebarCol"></div></aside></div></body>', async ({ document }) => {
    viewport.innerWidth = 1280
    const frame = createSource({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: false })
    const stop = installFrameWatch(frame)
    try {
      assert.equal(frame.getSnapshot().collapsed, false)
      document.querySelector('.dshDesktopFrame').setAttribute('data-sidebar-collapsed', '')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(frame.getSnapshot().collapsed, true)
      document.querySelector('.dshDesktopFrame').removeAttribute('data-sidebar-collapsed')
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(frame.getSnapshot().collapsed, false)
    } finally { stop() }
  })
})

test('advanced Darwin measures and watches its outer sidebar track when inner width stays at 56px', async () => {
  await withDom(desktopFrame().outerHTML, async ({ document }) => {
    const surface = document.querySelector('.dshDesktopSidebarSurface')
    const column = surface.querySelector('[data-pane="sidebar"]')
    let outerWidth = 0
    surface.getBoundingClientRect = () => ({ width: outerWidth, right: outerWidth })
    column.getBoundingClientRect = () => ({ width: 56, right: 56 })
    const observed = new Set()
    let resized
    sandbox.ResizeObserver = class {
      constructor(callback) { resized = callback }
      observe(node) { observed.add(node) }
      disconnect() { observed.clear() }
    }
    const frame = createSource({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 56, collapsed: true })
    const stop = installFrameWatch(frame)
    try {
      assert.equal(sidebarTrackWidth(), 0)
      assert.equal(frame.getSnapshot().collapsedWidth, 0)
      assert.ok(observed.has(surface))
      outerWidth = 90
      resized([{ target: surface }])
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(sidebarTrackWidth(), 90)
      assert.equal(frame.getSnapshot().collapsedWidth, 90)
      assert.equal(column.getBoundingClientRect().width, 56)
    } finally {
      stop()
      delete sandbox.ResizeObserver
    }
  })
})

test('advanced Darwin applies the Bot rail margin to its conversation surface', async () => {
  await withDom(desktopFrame().outerHTML, async ({ document }) => {
    const stop = installDshAdapter(document)
    try {
      const center = document.querySelector('.dshDesktopConversationSurface')
      chatRoom.setLeft(88)
      assert.deepEqual([...chatRoom.columns()], [center])
      center.classList.add('host-state')
      await Promise.resolve()
      assert.equal(center.hasAttribute('data-bt-center'), true)
      center.classList.remove('dshDesktopConversationSurface')
      await Promise.resolve()
      assert.equal(center.hasAttribute('data-bt-center'), false)
    } finally {
      chatRoom.setLeft(null)
      stop()
    }
  })
})

test('installFrameWatch rescans the columns only when one it watches was replaced', async () => {
  await withDom('<!doctype html><body><div class="frame"><div class="x_sidebarCol"></div><div class="x_centerCol"><div class="other"></div></div></div></body>', async ({ document }) => {
    sandbox.Element = document.defaultView.Element
    const observed = new Set()
    sandbox.ResizeObserver = class { observe(node) { observed.add(node) } unobserve(node) { observed.delete(node) } disconnect() { observed.clear() } }
    const scans = []
    const all = document.querySelectorAll.bind(document)
    document.querySelectorAll = (selector) => { if (selector.includes('_sidebarCol')) scans.push(selector); return all(selector) }
    const frame = createSource({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: false })
    const stop = installFrameWatch(frame)
    const settle = () => new Promise(resolve => setTimeout(resolve, 30))
    try {
      assert.deepEqual([...observed], [document.querySelector('.x_sidebarCol'), document.querySelector('.x_centerCol')])
      assert.equal(scans.length, 1)
      document.querySelector('.other').append(document.createElement('span'))
      await settle()
      assert.equal(scans.length, 1, 'a mutation that leaves the columns in place does not rescan')
      const old = document.querySelector('.x_sidebarCol')
      const next = document.createElement('div')
      next.className = 'x_sidebarCol'
      old.replaceWith(next)
      await settle()
      assert.equal(scans.length, 2)
      assert.equal(observed.has(old), false)
      assert.equal(observed.has(next), true)
      assert.equal(observed.size, 2)
      const pane = document.createElement('div')
      pane.className = 'x_centerCol'
      document.querySelector('.frame').append(pane)
      await settle()
      assert.equal(scans.length, 3, 'a column added next to the watched ones is picked up')
      assert.equal(observed.has(pane), true)
      assert.equal(observed.size, 3)
    } finally {
      stop()
      delete sandbox.ResizeObserver
      delete sandbox.Element
    }
  })
})

test('TeamSidebar collapses DSH Desktop sidebar once without entering a 300ms toggle loop', async () => {
  await withDom('<!doctype html><body><div class="dshDesktopFrame"><aside class="dshDesktopSidebarSurface"><div class="dshDesktopUpstreamSidebar dshDesktop_sidebarCol"></div></aside><div class="dshDesktop_centerCol"></div></div></body>', async ({ document }) => {
    viewport.innerWidth = 1280
    const frameEl = document.querySelector('.dshDesktopFrame')
    const refs = []
    const states = []
    const cleanups = []
    let toggles = 0
    let scheduled = false
    const frame = createSource({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: false })
    const stopWatch = installFrameWatch(frame)
    const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
    const actions = {
      toggleSidebar() {
        toggles += 1
        if (frameEl.hasAttribute('data-sidebar-collapsed')) frameEl.removeAttribute('data-sidebar-collapsed')
        else frameEl.setAttribute('data-sidebar-collapsed', '')
      },
    }
    let disposed = false
    const render = () => {
      if (disposed) return
      renderRefs = refs
      refIndex = 0
      renderStates = states
      stateIndex = 0
      layoutEffects = []
      scheduleStateRender = () => {
        if (scheduled || disposed) return
        scheduled = true
        queueMicrotask(() => { scheduled = false; render() })
      }
      const snap = frame.getSnapshot()
      TeamSidebar({
        wide: !snap.collapsed, actions,
        useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
        useFrame: pick => pick(snap),
      })
      renderRefs = undefined
      renderStates = undefined
      scheduleStateRender = undefined
      const effects = layoutEffects
      layoutEffects = undefined
      for (const effect of effects) {
        const off = effect()
        if (typeof off === 'function') cleanups.push(off)
      }
    }
    const offFrame = frame.subscribe(() => queueMicrotask(render))
    try {
      render()
      await new Promise(resolve => setTimeout(resolve, 750))
      assert.equal(toggles, 1)
      assert.equal(frameEl.hasAttribute('data-sidebar-collapsed'), true)
      assert.equal(document.documentElement.hasAttribute('data-bt-collapsing'), false)
    } finally {
      disposed = true
      offFrame()
      stopWatch()
      for (const off of cleanups) off()
      document.documentElement.removeAttribute('data-bt-collapsing')
    }
  })
})

test('TeamSidebar leaves an already-collapsed DSH Desktop sidebar alone', async () => {
  await withDom('<!doctype html><body><div class="dshDesktopFrame" data-sidebar-collapsed><aside class="dshDesktopSidebarSurface"><div class="dshDesktopUpstreamSidebar dshDesktop_sidebarCol"></div></aside></div></body>', async ({ document }) => {
    viewport.innerWidth = 1280
    const refs = []
    const states = []
    let toggles = 0
    renderRefs = refs
    refIndex = 0
    renderStates = states
    stateIndex = 0
    layoutEffects = []
    try {
      TeamSidebar({
        wide: false,
        actions: { toggleSidebar() { toggles += 1 } },
        useRoster: pick => pick({ bots: [], rooms: [], agents: [], byId: {}, ready: true }),
        useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
      })
      const effects = layoutEffects
      layoutEffects = undefined
      for (const effect of effects) effect()
      await new Promise(resolve => setTimeout(resolve, 350))
      assert.equal(toggles, 0)
      assert.equal(document.documentElement.hasAttribute('data-bt-collapsing'), false)
    } finally {
      renderRefs = undefined
      renderStates = undefined
      layoutEffects = undefined
      document.documentElement.removeAttribute('data-bt-collapsing')
    }
  })
})

test('TitleToggle exposes data-left for each sidebar mode', () => {
  viewport.innerWidth = 1280
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const findToggle = (node) => {
    if (Array.isArray(node)) return node.map(findToggle).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return node.type?.name === 'TitleToggle' ? node : findToggle(node.props?.children)
  }
  const dom = new JSDOM('<!doctype html><html data-windows-titlebar><body></body></html>')
  const prevDoc = sandbox.document
  sandbox.document = dom.window.document
  try {
    for (const pref of ['open', 'rail', 'hidden']) {
      const tree = TeamSidebar({
        wide: pref === 'open',
        useRoster: pick => pick(roster),
        useUi: pick => pick({ unread: {} }),
        useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }),
        useUpdate: () => ({}),
        useSidebarPref: pick => pick(pref),
        actions: { toggleLeftHidden() {} },
      })
      const toggle = findToggle(tree)
      assert.equal(toggle.props.mode, pref)
      assert.equal(toggle.props.hidden, pref === 'hidden')
      const rendered = toggle.type(toggle.props)
      assert.equal(rendered.props['data-left'], pref)
    }
  } finally {
    sandbox.document = prevDoc
  }
})

test('continuing to drag width right after unfolding from rail clears spring lag immediately', async () => {
  await edgeDrag({ start: { pref: 'rail', width: 280 } }, async ({ column, center, leftColumn, press, move, release, settle }) => {
    press()
    move(200)
    assert.equal(column.dataset.folding, '')
    // Keep dragging width right away without waiting for SPRING_SHAPE to expire.
    move(310)
    assert.equal(column.hasAttribute('data-folding'), false)
    assert.equal(center.style.getPropertyValue('transition'), 'none')
    assert.equal(column.style.width, '310px')
    assert.equal(center.style.getPropertyValue('margin-left'), '310px')
    release(310)
    await settle(60)
    assert.equal(leftColumn().mode, 'open')
    assert.equal(leftColumn().width, 310)
  })
})

test('hiding the sidebar during post-drag settle clears inline drag styles and does not restore rail margin', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="x_centerCol" data-bt-center></div><div class="bt-leftcol"><div class="bt-leftcol-grip"></div></div></body>')
  const { document } = dom.window
  const column = document.querySelector('.bt-leftcol')
  const grip = column.querySelector('.bt-leftcol-grip')
  const center = document.querySelector('.x_centerCol')
  const frame = { viewport: 1280, sidebarWidth: 320, collapsedWidth: 0, collapsed: false }
  const stored = { pref: 'open' }
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const refs = []
  const actions = {
    setPanelYield() {}, setLeftDrawer() {}, toggleSidebar() {}, toggleLeftHidden() {},
    setSidebarWidth: (width) => { frame.sidebarWidth = width },
    setSidebarPref: (pref) => { stored.pref = pref },
  }
  const render = () => {
    renderRefs = refs
    refIndex = 0
    layoutEffects = []
    try {
      const tree = TeamSidebar({
        wide: stored.pref === 'open', actions,
        useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
        useFrame: pick => pick(frame), useSidebarPref: pick => pick(stored.pref),
      })
      const effects = layoutEffects
      layoutEffects = undefined
      effects.forEach(effect => effect())
      return tree
    } finally {
      renderRefs = undefined
      layoutEffects = undefined
    }
  }
  const findLeft = (node) => {
    if (Array.isArray(node)) return node.map(findLeft).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return node.type?.name === 'LeftColumn' ? node : findLeft(node.props?.children)
  }
  const globals = { document, performance, setTimeout, clearTimeout, requestAnimationFrame: next => setTimeout(next, 0), cancelAnimationFrame: clearTimeout, CSS: { escape: value => value } }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1280
  try {
    const first = findLeft(render())
    first.props.onGrip({ button: 0, pointerId: 1, currentTarget: grip, preventDefault() {} })
    grip.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 120 }))
    grip.dispatchEvent(new dom.window.MouseEvent('pointerup', { clientX: 120 }))
    assert.equal(stored.pref, 'rail')
    // Hide the sidebar before the post-drag spring settle timer fires.
    stored.pref = 'hidden'
    render()
    assert.equal(center.style.getPropertyValue('margin-left'), '', 'inline drag margin-left must be cleared immediately on hide')
    await new Promise(resolve => setTimeout(resolve, 600))
    const chatRoomSheet = [...document.head.querySelectorAll('style')].map(el => el.sheet?.cssRules?.[0]?.style?.marginLeft ?? '').find(Boolean)
    assert.equal(chatRoomSheet, '0px', 'stale settle timer must not overwrite hidden margin-left with rail width')
  } finally {
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
})

test('unmounting TeamSidebar during post-drag settle strips inline drag styles and releases chatRoom.hold', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="x_centerCol" data-bt-center></div><div class="bt-leftcol"><div class="bt-leftcol-grip"></div></div></body>')
  const { document } = dom.window
  const column = document.querySelector('.bt-leftcol')
  const grip = column.querySelector('.bt-leftcol-grip')
  const center = document.querySelector('.x_centerCol')
  const frame = { viewport: 1280, sidebarWidth: 320, collapsedWidth: 0, collapsed: false }
  const stored = { pref: 'open' }
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const refs = []
  const cleanups = []
  const prevUseEffect = react.useEffect
  react.useEffect = (effect) => {
    const off = effect()
    if (typeof off === 'function') cleanups.push(off)
  }
  const actions = {
    setPanelYield() {}, setLeftDrawer() {}, toggleSidebar() {}, toggleLeftHidden() {},
    setSidebarWidth: (width) => { frame.sidebarWidth = width },
    setSidebarPref: (pref) => { stored.pref = pref },
  }
  const render = () => {
    renderRefs = refs
    refIndex = 0
    layoutEffects = []
    try {
      const tree = TeamSidebar({
        wide: stored.pref === 'open', actions,
        useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
        useFrame: pick => pick(frame), useSidebarPref: pick => pick(stored.pref),
      })
      const effects = layoutEffects
      layoutEffects = undefined
      effects.forEach(effect => effect())
      return tree
    } finally {
      renderRefs = undefined
      layoutEffects = undefined
    }
  }
  const findLeft = (node) => {
    if (Array.isArray(node)) return node.map(findLeft).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return node.type?.name === 'LeftColumn' ? node : findLeft(node.props?.children)
  }
  const globals = { document, performance, setTimeout, clearTimeout, requestAnimationFrame: next => setTimeout(next, 0), cancelAnimationFrame: clearTimeout, CSS: { escape: value => value } }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1280
  viewport.addEventListener = () => {}
  viewport.removeEventListener = () => {}
  try {
    const first = findLeft(render())
    first.props.onGrip({ button: 0, pointerId: 1, currentTarget: grip, preventDefault() {} })
    grip.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 120 }))
    grip.dispatchEvent(new dom.window.MouseEvent('pointerup', { clientX: 120 }))
    assert.equal(center.style.getPropertyValue('margin-left'), '88px')
    // Simulate unmounting TeamSidebar (e.g. switching Bot -> Classic) mid-settle.
    for (const off of cleanups.splice(0)) off()
    assert.equal(center.style.getPropertyValue('margin-left'), '', 'unmount must strip inline drag margin-left')
    assert.equal(center.style.getPropertyValue('transition'), '', 'unmount must strip inline drag transition')
    await new Promise(resolve => setTimeout(resolve, 600))
    const chatRoomRule = [...document.head.querySelectorAll('style')].map(el => el.sheet?.cssRules?.[0]?.style).find(Boolean)
    assert.equal(chatRoomRule?.marginLeft ?? '', '', 'settle timer must not restore left margin after unmount')
    assert.equal(chatRoomRule?.transition ?? '', '', 'chatRoom.hold(false) must release transition override')
  } finally {
    react.useEffect = prevUseEffect
    delete viewport.addEventListener
    delete viewport.removeEventListener
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
})

test('aborting an active drag on hide ignores pointerup, and panelYield during settle keeps rail margin', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="x_centerCol" data-bt-center></div><div class="bt-leftcol"><div class="bt-leftcol-grip"></div></div></body>')
  const { document } = dom.window
  const column = document.querySelector('.bt-leftcol')
  const grip = column.querySelector('.bt-leftcol-grip')
  const center = document.querySelector('.x_centerCol')
  const frame = { viewport: 1000, sidebarWidth: 280, collapsedWidth: 0, collapsed: false }
  const stored = { pref: 'rail', details: null, view: 'details', panelYield: false }
  const prefCalls = []
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const refs = []
  const states = []
  const actions = {
    setPanelYield: (on) => { stored.panelYield = on },
    setLeftDrawer() {}, toggleSidebar() {}, toggleLeftHidden() {},
    setSidebarWidth: (width) => { frame.sidebarWidth = width },
    setSidebarPref: (pref) => { prefCalls.push(pref); stored.pref = pref },
  }
  const render = () => {
    renderRefs = refs
    refIndex = 0
    renderStates = states
    stateIndex = 0
    layoutEffects = []
    try {
      const tree = TeamSidebar({
        wide: stored.pref === 'open', actions,
        useRoster: pick => pick(roster),
        useUi: pick => pick({ unread: {}, details: stored.details, view: stored.view, panelYield: stored.panelYield }),
        useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
        useFrame: pick => pick(frame), useSidebarPref: pick => pick(stored.pref),
      })
      const effects = layoutEffects
      layoutEffects = undefined
      effects.forEach(effect => effect())
      return tree
    } finally {
      renderRefs = undefined
      renderStates = undefined
      layoutEffects = undefined
    }
  }
  const findLeft = (node) => {
    if (Array.isArray(node)) return node.map(findLeft).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return node.type?.name === 'LeftColumn' ? node : findLeft(node.props?.children)
  }
  const globals = { document, performance, setTimeout, clearTimeout, requestAnimationFrame: next => setTimeout(next, 0), cancelAnimationFrame: clearTimeout, CSS: { escape: value => value } }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1000
  try {
    // 1. Mid-drag hide aborts the active drag even after crossing the snap threshold (`drag !== null`)
    // and suppresses subsequent pointerup setSidebarPref.
    const start1 = findLeft(render())
    start1.props.onGrip({ button: 0, pointerId: 1, currentTarget: grip, preventDefault() {} })
    grip.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 220 }))
    // Commit React state so `drag` is non-null ({ left: 'open', width: 264 }).
    assert.equal(findLeft(render()).props.mode, 'open')
    stored.pref = 'hidden'
    render()
    assert.equal(center.style.getPropertyValue('margin-left'), '')
    prefCalls.length = 0
    grip.dispatchEvent(new dom.window.MouseEvent('pointerup', { clientX: 220 }))
    assert.deepEqual(prefCalls, [], 'pointerup after hide abort must not call setSidebarPref')
    // Reopening does not resurrect stale `drag` state.
    stored.pref = 'rail'
    assert.equal(findLeft(render()).props.mode, 'rail')

    // 2. Drag rail -> open (264px), then panelYield folds back to rail during settle: margin stays 88px.
    stored.pref = 'rail'
    const start2 = findLeft(render())
    start2.props.onGrip({ button: 0, pointerId: 2, currentTarget: grip, preventDefault() {} })
    grip.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 200 }))
    grip.dispatchEvent(new dom.window.MouseEvent('pointerup', { clientX: 200 }))
    assert.equal(stored.pref, 'open')
    assert.equal(frame.sidebarWidth, 264)
    // Right panel opens and yields sidebar back to rail (88px) before settleTimer fires.
    stored.details = 'bot-1'
    stored.view = 'workspace'
    stored.panelYield = true
    render()
    assert.equal(center.style.getPropertyValue('margin-left'), '')
    await new Promise(resolve => setTimeout(resolve, 600))
    const chatRoomSheet = [...document.head.querySelectorAll('style')].map(el => el.sheet?.cssRules?.[0]?.style?.marginLeft ?? '').find(Boolean)
    assert.equal(chatRoomSheet, '88px', 'stale settle timer must not overwrite yielded rail margin with 264px')
  } finally {
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
})

test('correctRoom leaves the conversation at rail width when the sidebar floats as a drawer over it', () => {
  const dom = new JSDOM('<!doctype html><body><div class="x_centerCol" data-bt-center></div><div class="bt-leftcol"></div></body>')
  const { document } = dom.window
  const panel = document.querySelector('.bt-leftcol')
  const center = document.querySelector('.x_centerCol')
  panel.getBoundingClientRect = () => ({ left: 0, right: 280, top: 0, bottom: 800, width: 280, height: 800 })
  center.getBoundingClientRect = () => ({ left: 88, right: 600, top: 0, bottom: 800, width: 512, height: 800 })

  const frame = { viewport: 600, sidebarWidth: 280, collapsedWidth: 0, collapsed: true }
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const refs = []
  const states = []
  const cleanups = []
  const observerCallbacks = []
  const pendingTimers = []
  const prevUseEffect = react.useEffect
  react.useEffect = (effect) => {
    const off = effect()
    if (typeof off === 'function') cleanups.push(off)
  }
  const actions = {
    setPanelYield() {}, setLeftDrawer() {}, toggleSidebar() {}, toggleLeftHidden() {},
    setSidebarWidth() {}, setSidebarPref() {},
  }
  const findLeft = (node) => {
    if (Array.isArray(node)) return node.map(findLeft).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return node.type?.name === 'LeftColumn' ? node : findLeft(node.props?.children)
  }
  const globals = {
    document,
    performance,
    ResizeObserver: class {
      constructor(cb) { observerCallbacks.push(cb) }
      observe() {}
      disconnect() {}
    },
    setTimeout: (fn) => { pendingTimers.push(fn); return pendingTimers.length },
    clearTimeout: () => {},
    CSS: { escape: value => value },
  }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 600
  viewport.addEventListener = () => {}
  viewport.removeEventListener = () => {}
  try {
    renderRefs = refs
    refIndex = 0
    renderStates = states
    stateIndex = 0
    layoutEffects = []
    const tree = TeamSidebar({
      wide: false, actions,
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {}, leftDrawer: true }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useUpdate: () => ({}),
      useFrame: pick => pick(frame),
      useSidebarPref: pick => pick('open'),
    })
    const left = findLeft(tree)
    assert.equal(left?.props.mode, 'drawer')
    left.props.columnRef.current = panel
    const effects = layoutEffects
    layoutEffects = undefined
    renderRefs = undefined
    renderStates = undefined
    effects.forEach(effect => effect())
    for (const cb of observerCallbacks) cb()
    for (const fn of pendingTimers) fn()

    const chatRoomSheet = [...document.head.querySelectorAll('style')].map(el => el.sheet?.cssRules?.[0]?.style?.marginLeft ?? '').find(Boolean)
    assert.equal(chatRoomSheet, '88px', 'drawer overlay must keep chat column at rail width instead of pushing by 280px')
  } finally {
    for (const off of cleanups.splice(0)) off()
    react.useEffect = prevUseEffect
    delete viewport.addEventListener
    delete viewport.removeEventListener
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
})

test('spring settle clears inline margin-left and col.style.transform before correctRoom measures and corrects overlap', () => {
  const dom = new JSDOM('<!doctype html><body><div class="x_centerCol" data-bt-center></div><div class="bt-leftcol"></div></body>')
  const { document } = dom.window
  const panel = document.querySelector('.bt-leftcol')
  const center = document.querySelector('.x_centerCol')

  const measurements = []
  const currentSheetMargin = () => {
    const raw = [...document.head.querySelectorAll('style')].map(el => el.sheet?.cssRules?.[0]?.style?.marginLeft ?? '').find(Boolean) ?? '0px'
    return Number.parseFloat(raw) || 0
  }
  panel.getBoundingClientRect = () => {
    const inlineMargin = center.style.getPropertyValue('margin-left')
    measurements.push({ transform: panel.style.transform, inlineMargin })
    const match = /translate3d\(([-\d.]+)px/.exec(panel.style.transform)
    const tx = match ? Number.parseFloat(match[1]) : 0
    return { left: tx, right: 280 + tx, top: 0, bottom: 800, width: 280, height: 800 }
  }
  center.getBoundingClientRect = () => {
    // Model a host whose 56px collapsed track folded down to 0px while chatRoom only
    // reserved `280 - 56 = 224px`: once inline margin-left is cleared, column.left equals
    // the sheet margin (224px < panel.right 280px), requiring a 56px correction to 280px.
    const inlineMargin = center.style.getPropertyValue('margin-left')
    const left = inlineMargin !== '' ? (Number.parseFloat(inlineMargin) || 0) : currentSheetMargin()
    return { left, right: 1280, top: 0, bottom: 800, width: 1280 - left, height: 800 }
  }

  const frame = { viewport: 1280, sidebarWidth: 280, collapsedWidth: 56, collapsed: true }
  const stored = { pref: 'hidden' }
  const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
  const refs = []
  const states = []
  let now = 1000
  let nextRaf = 1
  const rafQueue = new Map()
  const actions = {
    setPanelYield() {}, setLeftDrawer() {}, toggleSidebar() {}, toggleLeftHidden() {},
    setSidebarWidth() {}, setSidebarPref() {},
  }
  const findLeft = (node) => {
    if (Array.isArray(node)) return node.map(findLeft).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    return node.type?.name === 'LeftColumn' ? node : findLeft(node.props?.children)
  }
  const render = () => {
    renderRefs = refs
    refIndex = 0
    renderStates = states
    stateIndex = 0
    layoutEffects = []
    try {
      const tree = TeamSidebar({
        wide: stored.pref === 'open', actions,
        useRoster: pick => pick(roster),
        useUi: pick => pick({ unread: {} }),
        useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }),
        useUpdate: () => ({}),
        useFrame: pick => pick(frame),
        useSidebarPref: pick => pick(stored.pref),
      })
      const left = findLeft(tree)
      if (left) left.props.columnRef.current = panel
      const effects = layoutEffects
      layoutEffects = undefined
      effects.forEach(effect => effect())
      return tree
    } finally {
      renderRefs = undefined
      renderStates = undefined
      layoutEffects = undefined
    }
  }
  const globals = {
    document,
    performance: { now: () => now },
    requestAnimationFrame: (fn) => { const id = nextRaf++; rafQueue.set(id, fn); return id },
    cancelAnimationFrame: (id) => { rafQueue.delete(id) },
    setTimeout,
    clearTimeout,
    CSS: { escape: value => value },
  }
  Object.assign(sandbox, globals)
  viewport.innerWidth = 1280
  try {
    // 1. Mount hidden, then reveal docked open so liveSprings animates hidden -> open.
    render()
    stored.pref = 'open'
    render()
    assert.ok(rafQueue.size > 0, 'revealing sidebar from hidden must start the slide spring')

    // 2. Step one mid-flight frame: both inline margin-left and transform are active.
    now += 16
    const firstBatch = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, fn] of firstBatch) fn(now)
    assert.notEqual(panel.style.transform, '', 'panel transform must be active mid-flight')
    assert.notEqual(center.style.getPropertyValue('margin-left'), '', 'inline margin-left must be active mid-flight')
    assert.equal(measurements.length, 0, 'correctRoom must not measure while spring is still running')

    // 3. Advance spring to settle and verify correctRoom measured only after clearing inline styles.
    for (let step = 0; step < 60 && rafQueue.size > 0; step += 1) {
      now += 40
      const batch = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, fn] of batch) fn(now)
    }
    assert.equal(rafQueue.size, 0, 'slide spring must settle cleanly')
    assert.equal(measurements.length, 1, 'correctRoom must measure once on spring settle')
    assert.equal(measurements[0].transform, '', 'col.style.transform must be cleared before correctRoom measures')
    assert.equal(measurements[0].inlineMargin, '', 'inline margin-left must be cleared before correctRoom measures')
    assert.equal(currentSheetMargin(), 280, 'post-settle correctRoom must widen margin from 224px to 280px to clear overlap')
  } finally {
    document.head.replaceChildren()
    for (const name of Object.keys(globals)) delete sandbox[name]
  }
})

// #3751, #3688: mobile / drawer host layouts have no collapsible desktop sidebar
// column; frame-watch must keep `collapsed: null` (never coerce null -> false)
// and TeamSidebar must never call toggleSidebar() or set data-bt-collapsing.
test('#3751 #3688 dshCollapsed and installFrameWatch report collapsed=null and hasDesktopSidebar=false in mobile/drawer layouts', async () => {
  const cases = [
    ['root drawer without _sidebarCol', '<!doctype html><html data-dsh-app-layout="drawer"><body><div class="x_centerCol"></div></body></html>', true],
    ['root drawer even with _sidebarCol', '<!doctype html><html data-dsh-app-layout="drawer"><body><div class="x_frame"><div class="x_sidebarCol"></div><div class="x_centerCol"></div></div></body></html>', true],
    ['web AppFrame narrow drawer', '<!doctype html><body><div class="pI_x6G_frame" data-sidebar-drawer="true"><div class="pI_x6G_sidebarCol"></div><div class="pI_x6G_centerCol"></div></div></body>', true],
    ['mobile shell without _sidebarCol', '<!doctype html><body><div class="x_centerCol"></div></body>', false],
  ]
  for (const [label, html, expectDrawer] of cases) {
    await withDom(html, async () => {
      viewport.innerWidth = 390
      assert.equal(dshCollapsed(), null, `${label}: dshCollapsed() must be null`)
      const frame = createSource({ viewport: 390, sidebarWidth: 280, collapsedWidth: 56, collapsed: false })
      const stop = installFrameWatch(frame)
      try {
        const snap = frame.getSnapshot()
        assert.equal(snap.collapsed, null, `${label}: frame.collapsed must stay null, not coerced to false`)
        assert.equal(snap.hasDesktopSidebar, false, `${label}: hasDesktopSidebar must be false`)
        assert.equal(snap.drawerLayout, expectDrawer, `${label}: drawerLayout`)
        assert.equal(snap.collapsedWidth, 0, `${label}: collapsedWidth must be 0`)
      } finally { stop() }
    })
  }
})

test('#3751 #3688 TeamSidebar never toggles DSH sidebar or sets data-bt-collapsing in mobile drawer layouts across 300ms ticks and resizes', async () => {
  const layouts = [
    ['data-dsh-app-layout="drawer"', '<!doctype html><html data-dsh-app-layout="drawer"><body><div class="x_centerCol"></div></body></html>'],
    ['missing _sidebarCol', '<!doctype html><body><div class="x_centerCol"></div></body></html>'],
    ['AppFrame data-sidebar-drawer', '<!doctype html><body><div class="pI_x6G_frame" data-sidebar-drawer="true"><div class="pI_x6G_sidebarCol"></div><div class="pI_x6G_centerCol"></div></div></body></html>'],
  ]
  for (const [label, html] of layouts) {
    await withDom(html, async ({ document, Event: DomEvent }) => {
      viewport.innerWidth = 390
      const refs = []
      const states = []
      const cleanups = []
      let toggles = 0
      let everCollapsing = false
      let timerSeq = 0
      const timers = new Map()
      const origSetAttr = document.documentElement.setAttribute.bind(document.documentElement)
      document.documentElement.setAttribute = (name, value) => {
        if (name === 'data-bt-collapsing') everCollapsing = true
        return origSetAttr(name, value)
      }
      const prevSetTimeout = sandbox.setTimeout
      const prevClearTimeout = sandbox.clearTimeout
      sandbox.setTimeout = (fn, ms) => { timerSeq += 1; timers.set(timerSeq, { fn, ms }); return timerSeq }
      sandbox.clearTimeout = (id) => { timers.delete(id) }

      const frame = createSource({ viewport: 390, sidebarWidth: 280, collapsedWidth: 0, collapsed: null })
      const stopWatch = installFrameWatch(frame)
      const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
      const actions = {
        toggleSidebar() { toggles += 1 },
        setLeftDrawer() {},
        toggleLeftHidden() {},
      }
      let wideProp = true
      const render = () => {
        renderRefs = refs
        refIndex = 0
        renderStates = states
        stateIndex = 0
        layoutEffects = []
        scheduleStateRender = () => { queueMicrotask(render) }
        const snap = frame.getSnapshot()
        TeamSidebar({
          wide: wideProp,
          actions,
          useRoster: pick => pick(roster),
          useUi: pick => pick({ unread: {} }),
          useRegistry: pick => pick({}),
          useSessions: pick => pick({ ids: [], byId: {} }),
          useUpdate: () => ({}),
          useFrame: pick => pick(snap),
        })
        renderRefs = undefined
        renderStates = undefined
        scheduleStateRender = undefined
        const effects = layoutEffects
        layoutEffects = undefined
        for (const effect of effects) {
          const off = effect()
          if (typeof off === 'function') cleanups.push(off)
        }
      }
      const offFrame = frame.subscribe(render)
      try {
        render()
        // Advance through multiple 300ms retry windows + repeated mobile viewport resizes / wide flips.
        for (const nextWidth of [390, 391, 390, 412, 390, 375]) {
          for (const [id, entry] of Array.from(timers.entries())) {
            if (entry.ms === 300) {
              timers.delete(id)
              entry.fn()
            }
          }
          await Promise.resolve()
          viewport.innerWidth = nextWidth
          document.defaultView.dispatchEvent(new DomEvent('resize'))
          await new Promise(resolve => prevSetTimeout(resolve, 25))
          wideProp = !wideProp
          render()
        }
        assert.equal(toggles, 0, `${label}: actions.toggleSidebar must never be called`)
        assert.equal(everCollapsing, false, `${label}: data-bt-collapsing must never be set`)
        assert.equal(document.documentElement.hasAttribute('data-bt-collapsing'), false, `${label}: data-bt-collapsing must remain absent`)
      } finally {
        offFrame()
        stopWatch()
        for (const off of cleanups) off()
        sandbox.setTimeout = prevSetTimeout
        sandbox.clearTimeout = prevClearTimeout
        document.documentElement.removeAttribute('data-bt-collapsing')
      }
    })
  }
})

test('TeamSidebar desktop control: moving from mobile drawer layout to expanded desktop sidebar auto-collapses once', async () => {
  await withDom('<!doctype html><body><div class="pI_x6G_frame" data-sidebar-drawer="true"><div class="pI_x6G_sidebarCol"></div><div class="pI_x6G_centerCol"></div></div></body>', async ({ document, Event: DomEvent }) => {
    viewport.innerWidth = 390
    const frameEl = document.querySelector('.pI_x6G_frame')
    const refs = []
    const states = []
    const cleanups = []
    let toggles = 0
    let scheduled = false
    const frame = createSource({ viewport: 390, sidebarWidth: 280, collapsedWidth: 0, collapsed: null })
    const stopWatch = installFrameWatch(frame)
    const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
    const actions = {
      toggleSidebar() {
        toggles += 1
        if (frameEl.hasAttribute('data-sidebar-collapsed')) frameEl.removeAttribute('data-sidebar-collapsed')
        else frameEl.setAttribute('data-sidebar-collapsed', '')
      },
      toggleLeftHidden() {},
    }
    let disposed = false
    const render = () => {
      if (disposed) return
      renderRefs = refs
      refIndex = 0
      renderStates = states
      stateIndex = 0
      layoutEffects = []
      scheduleStateRender = () => {
        if (scheduled || disposed) return
        scheduled = true
        queueMicrotask(() => { scheduled = false; render() })
      }
      const snap = frame.getSnapshot()
      TeamSidebar({
        wide: snap.collapsed !== true,
        actions,
        useRoster: pick => pick(roster),
        useUi: pick => pick({ unread: {} }),
        useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids: [], byId: {} }),
        useUpdate: () => ({}),
        useFrame: pick => pick(snap),
      })
      renderRefs = undefined
      renderStates = undefined
      scheduleStateRender = undefined
      const effects = layoutEffects
      layoutEffects = undefined
      for (const effect of effects) {
        const off = effect()
        if (typeof off === 'function') cleanups.push(off)
      }
    }
    const offFrame = frame.subscribe(() => queueMicrotask(render))
    try {
      render()
      await new Promise(resolve => setTimeout(resolve, 350))
      assert.equal(toggles, 0, 'mobile drawer layout must not trigger collapse')
      // Resize to desktop and exit drawer mode with an expanded desktop sidebar.
      viewport.innerWidth = 1280
      frameEl.removeAttribute('data-sidebar-drawer')
      document.defaultView.dispatchEvent(new DomEvent('resize'))
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.equal(toggles, 1, 'expanded desktop sidebar must still auto-collapse once')
      assert.equal(frameEl.hasAttribute('data-sidebar-collapsed'), true)
      assert.equal(document.documentElement.hasAttribute('data-bt-collapsing'), false)
    } finally {
      disposed = true
      offFrame()
      stopWatch()
      for (const off of cleanups) off()
      document.documentElement.removeAttribute('data-bt-collapsing')
    }
  })
})

test('#3751 TeamSidebar floating drawer dismisses on primary pointerdown outside without misfiring on inside, triggers, portalled menus, secondary buttons, or compatibility mousedown', async () => {
  await withDom(
    '<!doctype html><body><div class="bt-leftcol"><button class="inside-btn">Bot</button></div><button class="bt-title-toggle"><span class="ico"></span></button><button class="dsb-mobile-menu"><span class="ico"></span></button><div class="bt-menu bt-account-menu"><button class="acct-item">Settings</button></div><div class="bt-update-pop"><button class="upd-item">Update</button></div><div class="bt-sec-add-menu"><button class="sec-item">Group</button></div><div class="x_centerCol">chat body</div></body>',
    async ({ document, Event: DomEvent, MouseEvent: DomMouseEvent }) => {
      viewport.innerWidth = 600
      const prevElement = sandbox.Element
      const prevUseEffect = react.useEffect
      // Deliberately expose a foreign Element constructor to prove target resolution is cross-realm safe.
      sandbox.Element = class ForeignElement {}
      const cleanups = []
      react.useEffect = (effect) => {
        const off = effect()
        if (typeof off === 'function') cleanups.push(off)
      }
      const drawerCalls = []
      const roster = { bots: [], rooms: [], agents: [], byId: {}, ready: true }
      const actions = {
        setLeftDrawer: on => drawerCalls.push(on),
        toggleSidebar() {},
        toggleLeftHidden() {},
      }
      try {
        renderRefs = []
        refIndex = 0
        renderStates = []
        stateIndex = 0
        layoutEffects = []
        TeamSidebar({
          wide: false,
          actions,
          useRoster: pick => pick(roster),
          useUi: pick => pick({ unread: {}, leftDrawer: true }),
          useRegistry: pick => pick({}),
          useSessions: pick => pick({ ids: [], byId: {} }),
          useUpdate: () => ({}),
          useFrame: pick => pick({ viewport: 600, sidebarWidth: 280, collapsedWidth: 0, collapsed: null, hasDesktopSidebar: false, drawerLayout: true }),
          useSidebarPref: pick => pick('open'),
        })
        const effects = layoutEffects
        layoutEffects = undefined
        renderRefs = undefined
        renderStates = undefined
        for (const effect of effects) {
          const off = effect()
          if (typeof off === 'function') cleanups.push(off)
        }

        const firePointerDown = (target, extra = {}) => {
          const ev = new DomEvent('pointerdown', { bubbles: true, cancelable: true })
          for (const [key, value] of Object.entries(extra)) {
            Object.defineProperty(ev, key, { value, configurable: true })
          }
          target.dispatchEvent(ev)
        }

        // Pressing inside the drawer, on its toggle triggers, or inside portalled drawer menus/popovers must not dismiss it.
        firePointerDown(document.querySelector('.bt-leftcol'))
        firePointerDown(document.querySelector('.inside-btn'))
        firePointerDown(document.querySelector('.bt-title-toggle'))
        firePointerDown(document.querySelector('.bt-title-toggle .ico'))
        firePointerDown(document.querySelector('.dsb-mobile-menu'))
        firePointerDown(document.querySelector('.dsb-mobile-menu .ico'))
        firePointerDown(document.querySelector('.bt-account-menu'))
        firePointerDown(document.querySelector('.acct-item'))
        firePointerDown(document.querySelector('.bt-update-pop'))
        firePointerDown(document.querySelector('.upd-item'))
        firePointerDown(document.querySelector('.bt-sec-add-menu .sec-item'))
        assert.deepEqual(drawerCalls, [])

        // Secondary mouse buttons (right/middle click) and non-primary multi-touch pointers outside must not dismiss.
        const outside = document.querySelector('.x_centerCol')
        firePointerDown(outside, { button: 2, isPrimary: true })
        firePointerDown(outside, { button: 1, isPrimary: true })
        firePointerDown(outside, { button: 0, isPrimary: false })
        assert.deepEqual(drawerCalls, [])

        // Primary touch/pointer tap outside closes the drawer once; a trailing compatibility mousedown does not double-fire.
        firePointerDown(outside, { button: 0, isPrimary: true })
        assert.deepEqual(drawerCalls, [false])
        outside.dispatchEvent(new DomMouseEvent('mousedown', { bubbles: true, cancelable: true }))
        assert.deepEqual(drawerCalls, [false])

        // Pressing a text node outside also resolves to its parent element and dismisses.
        firePointerDown(outside.firstChild)
        assert.deepEqual(drawerCalls, [false, false])

        // Unmounting cleans up the window pointerdown listener.
        for (const off of cleanups.splice(0)) off()
        firePointerDown(outside, { button: 0, isPrimary: true })
        assert.deepEqual(drawerCalls, [false, false])
      } finally {
        for (const off of cleanups.splice(0)) off()
        react.useEffect = prevUseEffect
        if (prevElement === undefined) delete sandbox.Element
        else sandbox.Element = prevElement
      }
    },
  )
})

test('hasOpenDshDrawer, isDshDrawerLayout, and setSurface ordering handle open/closed/detached drawers and desktop frames (#3751)', async () => {
  await withDom('<!doctype html><body><div class="pI_x6G_frame" data-sidebar-drawer="true"><div class="pI_x6G_sidebarCol"></div></div></body>', () => {
    assert.equal(isDshDrawerLayout(), true)
    assert.equal(hasOpenDshDrawer(), true)
  })
  await withDom('<!doctype html><body><div class="pI_x6G_frame" data-sidebar-drawer="true" data-sidebar-collapsed="true"><div class="pI_x6G_sidebarCol"></div></div></body>', () => {
    assert.equal(isDshDrawerLayout(), true)
    assert.equal(hasOpenDshDrawer(), false)
  })
  // Even when a drawer host unmounts _sidebarCol while collapsed, [data-sidebar-drawer] still identifies drawer layout.
  await withDom('<!doctype html><body><div class="pI_x6G_frame" data-sidebar-drawer="true" data-sidebar-collapsed="true"></div></body>', () => {
    assert.equal(isDshDrawerLayout(null), true)
    assert.equal(hasOpenDshDrawer(), false)
  })
  // Stub column without closest() must not misclassify as drawer layout.
  await withDom('<!doctype html><body><div class="dshDesktopFrame"></div></body>', () => {
    assert.equal(isDshDrawerLayout({}), false)
  })
  await withDom('<!doctype html><html data-dsh-app-layout="drawer"><body><div class="pI_x6G_frame" data-sidebar-drawer="true"><div class="pI_x6G_sidebarCol"></div></div></body></html>', () => {
    assert.equal(isDshDrawerLayout(), true)
    assert.equal(hasOpenDshDrawer(), false)
  })
  await withDom('<!doctype html><body><div class="dshDesktopFrame"><aside class="dshDesktopSidebarSurface"><div class="dshDesktop_sidebarCol"></div></aside></div></body>', () => {
    assert.equal(isDshDrawerLayout(), false)
    assert.equal(hasOpenDshDrawer(), false)
  })
  // Verify index.js setSurface preserves strict collapsed === true on agent switch and closes an open
  // DSH narrow drawer BEFORE calling selectPanel(null) so upstream narrowExpanded mutation cannot flip it back open.
  const indexSrc = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  const agentToggleIdx = indexSrc.indexOf("if (mode === 'agent' && window.innerWidth >= DSH_NARROW && frame.getSnapshot().collapsed === true) ctx.layout.toggleSidebar()")
  const botDrawerIdx = indexSrc.indexOf('if (hasOpenDshDrawer()) ctx.layout.toggleSidebar()')
  const selectPanelIdx = indexSrc.indexOf('if (ctx.layout.panelInfo?.getSnapshot().activePanelId) ctx.layout.selectPanel(null)')
  assert.ok(agentToggleIdx > 0, 'setSurface(agent) must require strict collapsed === true')
  assert.ok(botDrawerIdx > agentToggleIdx && selectPanelIdx > botDrawerIdx, 'setSurface(bot) must check hasOpenDshDrawer() before selectPanel(null)')
})
