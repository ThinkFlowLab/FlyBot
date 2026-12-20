import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// The sidebar's components run as plain functions over a minimal React stand-in,
// as in sidebar-switch.test.js.
const { outputFiles } = await build({
  stdin: { contents: "export { TeamSidebar } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let effects = null
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect: (effect, deps) => { effects?.push({ effect, deps }) }, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} }, setTimeout: () => 0, clearTimeout() {},
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: child => child } : {}),
})
const { TeamSidebar } = module.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}
const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const named = name => node => String(node.props?.className ?? '').split(' ').includes(name)

function renderRail({ bots, sections, saveSection, pref = 'rail', renameSection = null, setSidebarPref, endSectionRename }) {
  const roster = {
    ready: true, bots, rooms: [], agents: [], sections,
    byId: Object.fromEntries(bots.map(bot => [bot.id, bot])), roomsById: {}, agentsById: {},
    exchangeTurns: {}, questions: {}, views: {}, learning: {},
    secretRequests: {}, connectorRequests: {}, mailRequests: {},
  }
  const actions = Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread', 'reportError'].map(name => [name, () => {}]))
  const empty = new Map()
  return expand(TeamSidebar({
    actions: { ...actions, saveSection, setSidebarPref, endSectionRename },
    useSidebarPref: () => pref,
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {}, renameSection }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }),
    useBotCompletions: pick => pick({}),
    useUpdate: () => ({}),
    useSessionStatus: pick => pick(empty),
    useSessionRetainInfo: (id, pick) => pick({}),
    useActivity: pick => pick({}),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
  }))
}

test('the rail draws each section as its own tray, around its members or their folder', () => {
  const saved = []
  const tree = renderRail({
    bots: [{ id: 'a', name: 'A', sectionId: 'open', createdAt: 1 }, { id: 'b', name: 'B', sectionId: 'shut', createdAt: 2 }],
    sections: [{ id: 'open', name: 'Writing', color: 'blue' }, { id: 'shut', name: 'Ops', collapsed: true }],
    saveSection: section => { saved.push({ ...section }) },
  })
  const [open, shut] = walk(tree, named('bt-rail-sec'))

  assert.equal(open.props['data-sec-id'], 'open')
  assert.equal(open.props['data-color'], 'blue')
  assert.equal(walk(open, node => node.props?.['data-bot-id'] === 'a').length, 1)
  const [fold] = walk(open, named('bt-rail-sec-fold'))
  assert.equal(fold.props['aria-label'], 'Writing')
  assert.equal(fold.props['aria-expanded'], true)
  fold.props.onClick()
  assert.deepEqual(saved, [{ id: 'open', collapsed: true }])

  // A pointer click lets go of the button the folder tile will reuse; the keyboard keeps it.
  let blurred = 0
  const button = { blur: () => { blurred += 1 } }
  fold.props.onClick({ detail: 1, currentTarget: button })
  fold.props.onClick({ detail: 0, currentTarget: button })
  assert.equal(blurred, 1)

  assert.equal(shut.props['data-color'], undefined)
  const [folder] = walk(shut, named('bt-rail-folder'))
  assert.equal(folder.props['aria-expanded'], false)
  assert.equal(walk(shut, node => node.props?.['data-bot-id'] !== undefined).length, 0)
})

test('the rail marks no pin on a row', () => {
  const tree = renderRail({
    bots: [{ id: 'a', name: 'A', pinned: true, createdAt: 1 }, { id: 'b', name: 'B', sectionId: 'open', pinned: true, createdAt: 2 }],
    sections: [{ id: 'open', name: 'Writing' }],
    saveSection: () => {},
  })
  assert.equal(walk(tree, node => node.props?.['data-bot-id'] !== undefined).length, 2)
  assert.equal(walk(tree, named('bt-pin')).length, 0)
})

// Renders the sidebar again and again, running each effect on its first render and whenever
// its dependency list changed, as React does.
function renderOver() {
  const seen = []
  return (options) => {
    effects = []
    renderRail({ bots: [], sections: [{ id: 'sec-1', name: 'Writing' }], saveSection: () => {}, ...options })
    const list = effects
    effects = null
    list.forEach(({ effect, deps }, i) => {
      const before = seen[i]
      seen[i] = deps
      if (!before || !deps || deps.some((dep, j) => !Object.is(dep, before[j]))) effect()
    })
  }
}

test('a rename asked for from the rail opens the full sidebar, and one left behind there ends', () => {
  const calls = []
  const options = { setSidebarPref: pref => calls.push(`pref:${pref}`), endSectionRename: () => calls.push('end') }
  const render = renderOver()
  render({ ...options, pref: 'rail' })
  assert.deepEqual(calls.filter(call => call !== 'end'), [])
  calls.length = 0

  // Asked for from the rail: the sidebar opens, and the request stays.
  render({ ...options, pref: 'rail', renameSection: 'sec-1' })
  assert.deepEqual(calls, ['pref:open'])
  render({ ...options, pref: 'open', renameSection: 'sec-1' })
  assert.deepEqual(calls, ['pref:open'])

  // The sidebar settles into the rail with the name field still open: that rename ends.
  render({ ...options, pref: 'rail', renameSection: 'sec-1' })
  assert.deepEqual(calls, ['pref:open', 'end'])

  // So the same section can be asked for again, and it opens again.
  render({ ...options, pref: 'rail', renameSection: null })
  render({ ...options, pref: 'rail', renameSection: 'sec-1' })
  assert.deepEqual(calls, ['pref:open', 'end', 'pref:open'])
})
