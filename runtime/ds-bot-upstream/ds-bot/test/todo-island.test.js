import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { HeaderPill } from './src/client/header.js'
      export { TodoIslandPod, hasActiveTodos } from './src/client/todo-island.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function createRenderer() {
  const states = new Map()
  let cursor = 0
  let currentPath = ''
  const effects = []

  const ReactStub = {
    Component: class {},
    Fragment: 'fragment',
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useId: () => 'id-1',
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => {
      const key = `${currentPath}#${cursor++}`
      if (!states.has(key)) states.set(key, typeof initial === 'function' ? initial() : initial)
      const setter = (next) => {
        const prev = states.get(key)
        states.set(key, typeof next === 'function' ? next(prev) : next)
      }
      return [states.get(key), setter]
    },
    useEffect: (fn) => { effects.push(fn) },
    useLayoutEffect: () => {},
    useRef: (initial) => {
      const key = `${currentPath}#ref#${cursor++}`
      if (!states.has(key)) states.set(key, { current: initial })
      return states.get(key)
    },
    useMemo: make => make(),
    useCallback: fn => fn,
  }

  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    document: { body: { dataset: {}, style: { getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} } }, documentElement: { hasAttribute: () => false }, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null },
    window: { addEventListener: () => {}, removeEventListener: () => {}, visualViewport: null },
    require: (name) => {
      if (name === 'react') return ReactStub
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected require: ${name}`)
    },
  })

  const expand = (node, path = 'root') => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
    if (typeof node.type === 'function') {
      const prevPath = currentPath
      const prevCursor = cursor
      currentPath = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      cursor = 0
      const out = node.type({ ...(node.props ?? {}), children: node.children })
      currentPath = prevPath
      cursor = prevCursor
      return expand(out, `${path}>`)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => expand(child, `${path}.${i}`)) }
  }

  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, acc); return acc }
    if (pred(node)) acc.push(node)
    for (const c of node.children ?? []) findAll(c, pred, acc)
    return acc
  }

  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return (node.children ?? []).map(textOf).join('')
  }

  return { exports: mod.exports, expand, findAll, textOf, effects }
}

const hook = value => select => select(value)

test('HeaderPill mounts active Bot DM todos inside DynamicIsland and expands/collapses cleanly', () => {
  const { exports: { HeaderPill }, expand, findAll, textOf } = createRenderer()
  const roster = {
    byId: { b1: { id: 'b1', name: 'New Bot', sessionId: 'b1' } },
    roomsById: {},
    bots: [{ id: 'b1', name: 'New Bot', sessionId: 'b1' }],
    exchangeTurns: {},
    questions: {},
  }
  const todos = [
    { content: 'Investigate ego lite', status: 'in_progress' },
    { content: 'Check backend crash', status: 'pending' },
    { content: 'Clean up window', status: 'pending' },
  ]
  const props = {
    sessionId: 'b1',
    useRoster: hook(roster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({}),
    useLive: hook({}),
    actions: { beginVisit: () => {}, endVisit: () => {}, toggleDetails: () => {} },
    todos,
  }

  const isIslandRoot = n => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('bt-island')
  let tree = expand({ type: HeaderPill, props, children: [] })
  const islands = findAll(tree, isIslandRoot)
  assert.equal(islands.length, 1, 'mounts DynamicIsland when active todos exist')
  const todoBar = findAll(tree, n => n.type === 'button' && n.props?.['data-todo-island'] !== undefined)[0]
  assert.ok(todoBar, 'renders TodoIslandPod bar inside DynamicIsland')
  assert.equal(todoBar.props['aria-expanded'], false)
  assert.ok(textOf(todoBar).includes('Investigate ego lite'))
  assert.ok(textOf(todoBar).includes('0/3'))
  assert.equal(findAll(tree, n => n.type === 'li').length, 0, 'starts collapsed')

  // Click expands the todo panel inside DynamicIsland.
  todoBar.props.onClick()
  tree = expand({ type: HeaderPill, props, children: [] })
  const expandedIsland = findAll(tree, isIslandRoot)[0]
  assert.equal(expandedIsland.props['data-open'], true, 'DynamicIsland enters expanded state')
  assert.equal(findAll(tree, n => n.type === 'li').length, 3, 'renders all 3 todo items inside IslandPanel')

  // Completing all todos hides DynamicIsland and falls back to plain HeaderPill.
  const doneProps = { ...props, todos: todos.map(item => ({ ...item, status: 'completed' })) }
  tree = expand({ type: HeaderPill, props: doneProps, children: [] })
  assert.equal(findAll(tree, isIslandRoot).length, 0)
})

test('HeaderPill falls back to session projection todos when no explicit todos prop is passed', () => {
  const { exports: { HeaderPill }, expand, findAll, textOf } = createRenderer()
  const roster = {
    byId: { b1: { id: 'b1', name: 'New Bot', sessionId: 'b1' } },
    roomsById: {},
    bots: [{ id: 'b1', name: 'New Bot', sessionId: 'b1' }],
    exchangeTurns: {},
    questions: {},
  }
  const tree = expand({
    type: HeaderPill,
    props: {
      sessionId: 'b1',
      useRoster: hook(roster),
      useSessions: hook({
        byId: {},
        projectionsBySession: {
          b1: { values: { todos: [{ content: 'From projection', status: 'in_progress' }] } },
        },
      }),
      useSessionStatus: hook(new Map()),
      useSession: hook({}),
      useActivity: hook({}),
      useMemoryNews: hook({}),
      useTurnClock: hook({}),
      useUi: hook({}),
      useLive: hook({}),
      actions: { beginVisit: () => {}, endVisit: () => {}, toggleDetails: () => {} },
    },
    children: [],
  })
  const todoBar = findAll(tree, n => n.type === 'button' && n.props?.['data-todo-island'] !== undefined)[0]
  assert.ok(todoBar)
  assert.ok(textOf(todoBar).includes('From projection'))
  assert.ok(textOf(todoBar).includes('0/1'))
})

test('HeaderPill suppresses session projection fallback when todos is explicitly null (e.g. subagent view)', () => {
  const { exports: { HeaderPill }, expand, findAll } = createRenderer()
  const roster = {
    byId: { b1: { id: 'b1', name: 'New Bot', sessionId: 'b1' } },
    roomsById: {},
    bots: [{ id: 'b1', name: 'New Bot', sessionId: 'b1' }],
    exchangeTurns: {},
    questions: {},
  }
  const tree = expand({
    type: HeaderPill,
    props: {
      sessionId: 'b1',
      useRoster: hook(roster),
      useSessions: hook({
        byId: {},
        projectionsBySession: {
          b1: { values: { todos: [{ content: 'Parent todo should stay hidden', status: 'in_progress' }] } },
        },
      }),
      useSessionStatus: hook(new Map()),
      useSession: hook({}),
      useActivity: hook({}),
      useMemoryNews: hook({}),
      useTurnClock: hook({}),
      useUi: hook({}),
      useLive: hook({}),
      actions: { beginVisit: () => {}, endVisit: () => {}, toggleDetails: () => {} },
      todos: null,
    },
    children: [],
  })
  assert.equal(findAll(tree, n => n.props?.['data-todo-island'] !== undefined).length, 0)
})

test('hasActiveTodos filters malformed entries and hides all-completed lists', () => {
  const { exports: { hasActiveTodos } } = createRenderer()
  assert.equal(hasActiveTodos(null), false)
  assert.equal(hasActiveTodos([]), false)
  assert.equal(hasActiveTodos([{ content: 'Done', status: 'completed' }]), false)
  assert.equal(hasActiveTodos([{ content: 'Next', status: 'pending' }]), true)
  assert.equal(hasActiveTodos([{ content: 'Now', status: 'in_progress' }]), true)
})

test('HeaderPill member-work pod expands/collapses cleanly, yields immediately to approval/goal, and never flashes across sessionId changes', () => {
  const { exports: { HeaderPill }, expand, findAll } = createRenderer()
  const roster = {
    byId: {
      a: { id: 'a', name: 'Anvil', sessionId: 'a' },
      b: { id: 'b', name: 'Flint', sessionId: 'b' },
    },
    roomsById: {
      r1: { id: 'r1', name: 'Ops', members: ['a', 'b'] },
      r2: { id: 'r2', name: 'Docs', members: ['a', 'b'] },
    },
    bots: [],
    exchangeTurns: {},
    questions: {},
  }
  const closedCalls = []
  const baseProps = (sessionId, work, ui = {}) => ({
    sessionId,
    useRoster: hook(roster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook(ui),
    useLive: hook({}),
    useWork: hook(work),
    useComputer: hook({ asks: {} }),
    actions: {
      beginVisit: () => {},
      endVisit: () => {},
      closeApproval: () => closedCalls.push('closeApproval'),
      closeGoal: () => closedCalls.push('closeGoal'),
      openSession: () => {},
      openGroupActivity: () => {},
      showDetails: () => {},
    },
  })
  const twoWorkers = {
    bots: {},
    rooms: {
      r1: [{ botId: 'a', since: 1, tool: 'write' }, { botId: 'b', since: 2, tool: 'pwsh' }],
      r2: [{ botId: 'a', since: 3, tool: 'write' }, { botId: 'b', since: 4, tool: 'pwsh' }],
    },
    approvals: [{ id: 'ap1', botId: 'a', roomId: 'r1', tool: 'bash', answerable: true, at: 5 }],
  }
  const twoWorkersNoApv = { ...twoWorkers, approvals: [] }

  // 1. Expand member-work pod in r1 (2 workers).
  let tree = expand({ type: HeaderPill, props: baseProps('r1', twoWorkersNoApv), children: [] })
  const bar = findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-bar'))[0]
  assert.ok(bar)
  assert.equal(bar.props['aria-expanded'], false)
  bar.props.onClick()
  tree = expand({ type: HeaderPill, props: baseProps('r1', twoWorkersNoApv), children: [] })
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-panel')).length, 1)

  // 2. Switching sessionId to r2 must NOT flash open on the first render before effects run.
  tree = expand({ type: HeaderPill, props: baseProps('r2', twoWorkersNoApv), children: [] })
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-panel')).length, 0)

  // 3. Yield immediately on the same render when approvalOpen becomes true (no 1-frame double-morph).
  tree = expand({ type: HeaderPill, props: baseProps('r1', twoWorkersNoApv, { approvalOpen: 'r1' }), children: [] })
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-panel')).length, 0)

  // 4. Clicking member-work while approvalOpen is true calls closeApproval cleanly outside render.
  const barWhileApv = findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-bar'))[0]
  barWhileApv.props.onClick()
  assert.deepEqual(closedCalls, ['closeApproval'])

  // 5. Dropping from 2 workers to 1 collapses panel and switches back to non-expandable direct click.
  const oneWorker = { bots: {}, rooms: { r1: [{ botId: 'a', since: 1, tool: 'write' }] }, approvals: [] }
  tree = expand({ type: HeaderPill, props: baseProps('r1', oneWorker), children: [] })
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-panel')).length, 0)
  const singleBar = findAll(tree, n => String(n.props?.className ?? '').includes('bt-mw-island-bar'))[0]
  assert.equal(singleBar.props['aria-expanded'], undefined)
})
