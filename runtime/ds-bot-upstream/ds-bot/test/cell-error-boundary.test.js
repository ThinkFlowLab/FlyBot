import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const plugin = fileURLToPath(new URL('..', import.meta.url))

// Minimal React runtime with class ErrorBoundary lifecycle (getDerivedStateFromProps,
// getDerivedStateFromError, componentDidCatch, setState) to test real card isolation.
function createRuntime() {
  const stateSlots = new Map()
  const refSlots = new Map()
  const instances = new Map()
  let activeKey = null
  let hookIndex = 0

  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(patch) {
      const next = typeof patch === 'function' ? patch(this.state, this.props) : patch
      if (next !== null && next !== undefined) this.state = { ...this.state, ...next }
    }
  }

  const PROVIDER_TAG = Symbol('ContextProvider')
  const react = {
    Component,
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) },
    }),
    createContext: value => {
      const ctx = {
        value,
        Provider: ({ value: next, children }) => ({ type: PROVIDER_TAG, props: { ctx, value: next, children } }),
      }
      return ctx
    },
    useContext: context => context.value,
    useEffect() {},
    useLayoutEffect() {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    memo: component => component,
    useId: () => 'id',
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    useState(initial) {
      const key = `${activeKey}:s:${hookIndex++}`
      if (!stateSlots.has(key)) stateSlots.set(key, typeof initial === 'function' ? initial() : initial)
      return [stateSlots.get(key), (next) => {
        const prev = stateSlots.get(key)
        stateSlots.set(key, typeof next === 'function' ? next(prev) : next)
      }]
    },
    useRef(initial) {
      const key = `${activeKey}:r:${hookIndex++}`
      if (!refSlots.has(key)) refSlots.set(key, { current: initial })
      return refSlots.get(key)
    },
  }

  const renderNode = (node, path = '0', seen = new Set()) => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
      return node
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => renderNode(child, `${path}.${idx}`, seen))
    }
    if (node.type === PROVIDER_TAG) {
      const prev = node.props.ctx.value
      node.props.ctx.value = node.props.value
      try {
        return renderNode(node.props.children, `${path}.p`, seen)
      } finally {
        node.props.ctx.value = prev
      }
    }
    if (node.type === react.Fragment) {
      return renderNode(node.props?.children, `${path}.f`, seen)
    }
    if (typeof node.type === 'function' && node.type.prototype instanceof Component) {
      const key = `${path}:${node.type.name}:${node.props?.name ?? node.props?.key ?? ''}`
      seen.add(key)
      let inst = instances.get(key)
      if (!inst) {
        inst = new node.type(node.props)
        instances.set(key, inst)
      } else {
        inst.props = node.props
      }
      if (typeof node.type.getDerivedStateFromProps === 'function') {
        const derived = node.type.getDerivedStateFromProps(inst.props, inst.state)
        if (derived !== null && derived !== undefined) inst.state = { ...inst.state, ...derived }
      }
      try {
        return renderNode(inst.render(), `${key}.c`, seen)
      } catch (error) {
        if (typeof node.type.getDerivedStateFromError === 'function') {
          const derived = node.type.getDerivedStateFromError(error)
          if (derived !== null && derived !== undefined) inst.state = { ...inst.state, ...derived }
          inst.componentDidCatch?.(error, { componentStack: `\n    at ${node.type.name}` })
          return renderNode(inst.render(), `${key}.e`, seen)
        }
        throw error
      }
    }
    if (typeof node.type === 'function') {
      const prevKey = activeKey
      const prevIndex = hookIndex
      activeKey = `${path}:${node.type.name}:${node.props?.key ?? ''}`
      hookIndex = 0
      try {
        return renderNode(node.type(node.props ?? {}), `${activeKey}.r`, seen)
      } finally {
        activeKey = prevKey
        hookIndex = prevIndex
      }
    }
    return {
      ...node,
      props: {
        ...node.props,
        children: renderNode(node.props?.children, `${path}.ch`, seen),
      },
    }
  }

  const render = (element) => {
    const seen = new Set()
    const tree = renderNode(element, '0', seen)
    for (const key of [...instances.keys()]) {
      if (!seen.has(key)) instances.delete(key)
    }
    return tree
  }

  return { react, render }
}

const collect = (tree, match, out = []) => {
  if (Array.isArray(tree)) { tree.forEach(item => collect(item, match, out)); return out }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  collect(tree.props?.children, match, out)
  return out
}

const isCardErrorRoot = n => n.props?.role === 'alert' && typeof n.props?.className === 'string' && n.props.className.split(' ').includes('bt-card-error')

const textOf = (tree) => {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return ''
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  if (typeof tree !== 'object') return String(tree)
  return textOf(tree.props?.children)
}

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { ToolCell, ChatRows, GroupMessage, callTree } from './src/client/cells.js'",
      "export { ViewTail } from './src/client/widget-cell.js'",
      "export { makeTailContext } from './src/client/request-registry.js'",
      "export { CellErrorBoundary, wrapCellBoundary } from './src/client/error-boundary.js'",
      "export { clientErrors, clearClientErrors } from './src/client/diagnostics.js'",
    ].join('\n'),
    resolveDir: plugin,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const bundleCode = outputFiles[0].text

function loadModule(react, { consoleError = () => {} } = {}) {
  const mod = { exports: {} }
  runInNewContext(bundleCode, {
    module: mod,
    exports: mod.exports,
    console: { ...console, error: consoleError, warn: () => {} },
    document: { body: {}, hidden: false },
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    Promise,
    TextEncoder,
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      return {
        MarkdownText: ({ text }) => react.createElement('span', { className: 'md' }, text),
        writeClipboard: async () => true,
      }
    },
  })
  return mod.exports
}

test('CellErrorBoundary isolates a throwing card while sibling cards stay intact, and recovers on Retry and resetKey change', () => {
  const errors = []
  const telemetry = []
  const { react, render } = createRuntime()
  const { CellErrorBoundary, clientErrors, clearClientErrors } = loadModule(react, {
    consoleError: (...args) => errors.push(args),
  })
  clearClientErrors()

  let boom = true
  function ThrowingCard() {
    if (boom) throw new Error('corrupted choice card')
    return react.createElement('div', { className: 'ok-card' }, 'Card recovered')
  }
  function SiblingCard() {
    return react.createElement('div', { className: 'sibling-card' }, 'Sibling alive')
  }
  const actions = { telemetryClientError: payload => telemetry.push(payload) }

  const makeTree = (resetKey) => react.createElement('div', null,
    react.createElement(CellErrorBoundary, { name: 'ask_user', resetKey, actions },
      react.createElement(ThrowingCard)),
    react.createElement(CellErrorBoundary, { name: 'show_view', resetKey, actions },
      react.createElement(SiblingCard)))

  const crashed = render(makeTree('s1:c1'))
  assert.equal(collect(crashed, n => n.props?.className === 'sibling-card').length, 1, 'sibling card must stay rendered')
  const fallbacks = collect(crashed, isCardErrorRoot)
  assert.equal(fallbacks.length, 1, 'throwing card renders compact error fallback')
  assert.match(textOf(fallbacks[0]), /This view could not be shown\./)
  assert.ok(clientErrors().some(entry => entry.text.includes('card:ask_user: corrupted choice card')))
  assert.equal(telemetry.length, 1)
  assert.equal(telemetry[0].where, 'card.ask_user')
  assert.equal(errors.length, 1)

  // Clicking Retry recovers once the card stops throwing.
  boom = false
  const retryBtn = collect(fallbacks[0], n => n.type === 'button')[0]
  assert.ok(retryBtn, 'compact card fallback exposes Retry button')
  retryBtn.props.onClick()
  const retried = render(makeTree('s1:c1'))
  assert.equal(collect(retried, n => n.props?.className === 'ok-card').length, 1)
  assert.equal(collect(retried, n => n.props?.className === 'sibling-card').length, 1)

  // Crash again, then switch resetKey -> boundary resets automatically.
  boom = true
  render(makeTree('s1:c2'))
  boom = false
  const switched = render(makeTree('s2:c3'))
  assert.equal(collect(switched, n => n.props?.className === 'ok-card').length, 1)
})

test('ToolCell isolates a throwing sub-call card while sibling sub-call cards in the same run_code continue rendering', () => {
  const { react, render } = createRuntime()
  const { ToolCell, clearClientErrors } = loadModule(react)
  clearClientErrors()

  // Poison `options` on the first ask_user card with a throwing getter to trigger a render crash
  // inside AskUserCell/QuestionView while the sibling message_bot call remains healthy.
  const brokenQuestion = { id: 'q-bad', callId: 'c-bad', question: 'Crash?' }
  Object.defineProperty(brokenQuestion, 'options', {
    get() { throw new Error('malformed options getter') },
    enumerable: true,
  })
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }, { id: 'b2', name: 'Writer', color: 'green' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' }, b2: { id: 'b2', name: 'Writer', color: 'green' } },
    rooms: [],
    roomsById: {},
    exchangeTurns: {},
    prefs: {},
    closedCards: {},
    questions: { b1: brokenQuestion },
    views: {},
    secrets: [],
    secretRequests: {},
    connectors: {},
    connectorRequests: {},
    mailRequests: {},
    browser: false,
    computer: {},
  }
  const rootCall = {
    kind: 'tool-result',
    name: 'run_code',
    callId: 'ptc-1',
    turn: 1,
    subCalls: [
      { kind: 'tool-result', name: 'ask_user', callId: 'c-bad', call: { name: 'ask_user', argsRaw: '{}' }, content: [] },
      { kind: 'tool-result', name: 'message_bot', callId: 'c-good', call: { name: 'message_bot', argsRaw: '{"to":"Writer"}' }, content: [] },
    ],
  }

  const tree = render(react.createElement(ToolCell, {
    node: { key: 'ptc-1', data: { root: rootCall }, location: { turn: { turn: 1 } } },
    sessionId: 'b1',
    useRoster: sel => sel(roster),
    actions: { noteLive() {}, noteCards() {} },
  }))

  const fallbacks = collect(tree, isCardErrorRoot)
  assert.equal(fallbacks.length, 1, 'only the crashing ask_user card degrades to compact fallback')
  assert.match(textOf(tree), /Writer/, 'sibling message_bot row stays rendered')
})

test('ChatRows isolates a throwing card row while sibling message rows keep rendering, and tolerates malformed payloads', () => {
  const { react, render } = createRuntime()
  const { ChatRows, ToolCell, GroupMessage, callTree } = loadModule(react)

  const throwingQuestion = { id: 'q-row' }
  Object.defineProperty(throwingQuestion, 'options', {
    get() { throw new Error('broken historical card') },
    enumerable: true,
  })
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const items = [
    null,
    { kind: 'user', text: 'Before card', time: 1000 },
    { kind: 'closed', question: throwingQuestion, closed: 'dismissed', time: 2000 },
    { kind: 'relay', reply: null, time: 2500 },
    { kind: 'bot', text: 'After card', time: 3000 },
  ]
  const tree = render(react.createElement(ChatRows, { items, sessionId: 'b1', roster, actions: {} }))
  const fallbacks = collect(tree, isCardErrorRoot)
  assert.equal(fallbacks.length, 1, 'crashing closed card is isolated')
  assert.match(textOf(tree), /Before card/)
  assert.match(textOf(tree), /After card/)

  // Defensive hardening checks: null root, null subCalls, missing bot object.
  assert.equal(callTree(null).length, 0)
  assert.doesNotThrow(() => render(react.createElement(ToolCell, {
    node: { data: { root: null } },
    sessionId: 'b1',
    useRoster: sel => sel(roster),
    actions: { noteLive() {}, noteCards() {} },
  })))
  assert.doesNotThrow(() => render(react.createElement(GroupMessage, {
    bot: null,
    text: 'Safe message',
    roster,
    actions: {},
  })))
})

test('GroupMessage filters null/non-object files safely and ChatRows isolates throwing group post rows', () => {
  const { react, render } = createRuntime()
  const { ChatRows, GroupMessage, clearClientErrors } = loadModule(react)
  clearClientErrors()

  const roster = {
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    rooms: [{ id: 'g1', name: 'Group', members: ['b1'] }],
    roomsById: { g1: { id: 'g1', name: 'Group', members: ['b1'] } },
    prefs: {},
    exchangeTurns: {},
  }

  // GroupMessage with null / non-object entries in `files` must not throw.
  const safePost = render(react.createElement(GroupMessage, {
    bot: roster.byId.b1,
    text: 'Shared files',
    files: [null, undefined, 'not-an-object', { path: 'docs/report.md' }],
    room: roster.roomsById.g1,
    sessionId: 'g1',
    roster,
    actions: {},
  }))
  assert.match(textOf(safePost), /Shared files/)
  assert.match(textOf(safePost), /report\.md/)

  assert.doesNotThrow(() => render(react.createElement(GroupMessage, {
    bot: roster.byId.b1,
    text: 'Null-only files',
    files: [null],
    room: roster.roomsById.g1,
    sessionId: 'g1',
    roster,
    actions: {},
  })))

  // Poisoned `claims` getter throws inside GroupMessage; poisoned `text`/`file` getters throw during
  // post row preprocessing; `{ file, text: null }` must not crash `stripLongNote` or surrounding rows.
  const brokenClaims = {}
  Object.defineProperty(brokenClaims, 'missingFiles', {
    get() { throw new Error('corrupted post claims') },
    enumerable: true,
  })
  const throwingPreprocessPost = { kind: 'post', botId: 'b1', file: 'long.txt', time: 2500 }
  Object.defineProperty(throwingPreprocessPost, 'text', {
    get() { throw new Error('corrupted post text getter') },
    enumerable: true,
  })
  const nonStringableBotIdPost = { kind: 'post', botId: { toString: null }, text: 'Null-toString botId post', time: 2750 }
  const items = [
    { kind: 'post', botId: 'b1', text: 'Healthy null-file post', files: [null], time: 1000 },
    { kind: 'post', botId: 'b1', file: 'long.txt', length: 5000, text: null, time: 1500 },
    { kind: 'post', botId: 'b1', text: 'Crashing post', claims: brokenClaims, time: 2000 },
    throwingPreprocessPost,
    nonStringableBotIdPost,
    { kind: 'post', botId: 'b1', text: 'Healthy post after crash', time: 3000 },
  ]
  const tree = render(react.createElement(ChatRows, { items, sessionId: 'g1', roster, actions: {} }))
  const fallbacks = collect(tree, isCardErrorRoot)
  assert.equal(fallbacks.length, 3, 'all three malformed/throwing group posts degrade to isolated card error fallbacks')
  assert.ok(fallbacks.every(node => node.props['data-boundary'] === 'post'))
  assert.match(textOf(tree), /Healthy null-file post/)
  assert.match(textOf(tree), /Healthy post after crash/)
})

test('ViewTail isolates a throwing pending view internally and clears cleanly once the transcript claims the callId', () => {
  const { react, render } = createRuntime()
  const { ViewTail, makeTailContext, clearClientErrors } = loadModule(react)
  clearClientErrors()

  const poisonedView = { id: 'v-race', callId: 'call-race', callSessionId: 's1' }
  Object.defineProperty(poisonedView, 'view', {
    get() { throw new Error('corrupted pending view payload') },
    enumerable: true,
  })
  const roster = { views: { s1: poisonedView } }
  let cardsState = {}
  const useRoster = sel => sel(roster)
  const useCards = sel => sel(cardsState)
  const useHeldCards = sel => sel({})
  const makeCtx = () => makeTailContext({
    sessionId: 's1',
    hooks: { useRoster, useCards, useHeldCards },
    actions: {},
  })

  // Before transcript mounts (`drawn === false`), ViewTail isolates the throwing view inside its own boundary
  // using the real BlueprintCard shell without crashing or trapping an outer tail boundary.
  const beforeHandoff = render(react.createElement(ViewTail, { ctx: makeCtx() }))
  const fallbacks = collect(beforeHandoff, isCardErrorRoot)
  assert.equal(fallbacks.length, 1, 'ViewTail isolates throwing view internally')
  assert.ok(collect(beforeHandoff, n => typeof n.props?.className === 'string' && n.props.className.includes('dv-view')).length >= 1, 'fallback renders through real BlueprintCard')

  // Once the transcript mounts and ToolCell claims the callId (`drawn === true`), ViewTail unmounts cleanly to null
  // instead of leaving a ghost error card floating in the tail.
  cardsState = { s1: { 'call-race': 1 } }
  const afterHandoff = render(react.createElement(ViewTail, { ctx: makeCtx() }))
  assert.equal(afterHandoff, null, 'ViewTail must unmount to null once transcript claims the callId')
})
