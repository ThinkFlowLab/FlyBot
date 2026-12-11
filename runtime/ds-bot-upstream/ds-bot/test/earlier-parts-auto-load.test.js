import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: `export { EarlierParts, MAX_EARLIER_EMPTY_AUTO_PAGES } from './src/client/cells.js'`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'mock-api',
    setup(bundler) {
      bundler.onResolve({ filter: /\/api\.js$/ }, () => ({ path: 'api.js', namespace: 'ep-api' }))
      bundler.onLoad({ filter: /.*/, namespace: 'ep-api' }, () => ({
        contents: `export const call = async () => ({})`,
        loader: 'js',
      }))
    },
  }],
})

let current
let effects = []
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]))
const registerEffect = (make, deps) => {
  const cell = slot(() => ({}))
  if (depsChanged(cell.deps, deps)) {
    effects.push(() => {
      cell.stop?.()
      cell.stop = make()
      cell.deps = deps
    })
  }
}
const topSentinel = { parentElement: null }
const MEMO_TYPE = Symbol.for('react.memo')
const react = {
  Fragment: 'fragment',
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: registerEffect,
  useLayoutEffect: registerEffect,
  useMemo: (make, deps) => {
    const cell = slot(() => ({}))
    if (depsChanged(cell.deps, deps)) {
      cell.deps = deps
      cell.value = make()
    }
    return cell.value
  },
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}
const primitives = {
  MarkdownText: ({ text }) => ({ type: 'md', props: { children: [text] } }),
  writeClipboard: async () => true,
}

const observers = []
class FakeIO {
  constructor(cb, options) {
    this.cb = cb
    this.options = options
    this.disconnected = false
    observers.push(this)
  }
  observe() {}
  disconnect() { this.disconnected = true }
}

const moduleObj = { exports: {} }
const sandbox = {
  module: moduleObj,
  exports: moduleObj.exports,
  require: (id) => {
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: node => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`Unexpected require: ${id}`)
  },
  IntersectionObserver: FakeIO,
  getComputedStyle: () => ({ overflowY: 'visible' }),
  setTimeout,
  clearTimeout,
  console,
  URL,
  Intl,
}
runInNewContext(bundle.outputFiles[0].text, sandbox)
const { EarlierParts, MAX_EARLIER_EMPTY_AUTO_PAGES } = moduleObj.exports

const resolveType = type => (type && typeof type === 'object' && type.$$typeof === MEMO_TYPE ? type.type : type)
const expand = (node, fibers, path = 'root') => {
  if (Array.isArray(node)) return node.map((child, idx) => expand(child, fibers, `${path}[${child?.props?.key ?? idx}]`))
  if (!node || typeof node !== 'object') return node
  const fn = resolveType(node.type)
  if (typeof fn === 'function') {
    const id = `${path}/${fn.name || 'fn'}:${node.props?.key ?? ''}`
    let bucket = fibers.get(id)
    if (!bucket) { bucket = { slots: [], index: 0 }; fibers.set(id, bucket) }
    bucket.index = 0
    const prev = current
    current = bucket
    try {
      return expand(fn(node.props), fibers, id)
    } finally {
      current = prev
    }
  }
  if (node.props?.className === 'bt-earlier-top' && node.props?.ref && typeof node.props.ref === 'object') {
    node.props.ref.current = topSentinel
  }
  const children = Array.isArray(node.props?.children) ? node.props.children.map((child, idx) => expand(child, fibers, `${path}.${idx}`)) : []
  return { ...node, props: { ...node.props, children } }
}
const all = (node, check) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...all(node.props?.children ?? [], check)]
}
const tick = () => new Promise(resolve => setImmediate(resolve))

function mountEarlier(props) {
  const fibers = new Map()
  return {
    render(next = props) {
      props = next
      effects = []
      const tree = expand(react.createElement(EarlierParts, next), fibers)
      for (const run of effects.splice(0)) run()
      return tree
    },
    unmount() {
      for (const bucket of fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
}

const makeRoster = (sessionId = 'b1-p2') => ({
  bots: [{ id: 'b1', name: 'Chief', sessionId, parts: ['b1-p1'] }],
  byId: { [sessionId]: { id: 'b1', name: 'Chief', sessionId, parts: ['b1-p1'] }, b1: { id: 'b1', name: 'Chief', sessionId, parts: ['b1-p1'] } },
  rooms: [],
  roomsById: {},
  closedCards: {},
  exchangeTurns: {},
  prefs: {},
})

test('EarlierParts pauses after MAX_EARLIER_EMPTY_AUTO_PAGES consecutive empty pages, keeps Load earlier clickable, and resets on manual click', async () => {
  observers.length = 0
  const cursors = []
  let seq = 200
  const actions = {
    earlier: async (_sid, cursor) => {
      cursors.push(cursor ?? null)
      seq -= 10
      if (cursors.length <= MAX_EARLIER_EMPTY_AUTO_PAGES + 1) {
        return { items: [], btw: [], partIndex: 0, cursor: { part: 0, beforeSeq: seq }, startedAt: 100 }
      }
      return {
        items: [{ kind: 'user', seq: 1, text: 'Found after pause', time: 50 }],
        btw: [],
        partIndex: 0,
        cursor: null,
        startedAt: 100,
      }
    },
  }

  const inst = mountEarlier({ sessionId: 'b1-p2', roster: makeRoster('b1-p2'), actions })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    assert.equal(cursors.length, 1, 'initial mount loads first earlier page')

    for (let i = 0; i < MAX_EARLIER_EMPTY_AUTO_PAGES + 3; i += 1) {
      const obs = observers.at(-1)
      if (!obs || obs.disconnected) break
      obs.cb([{ isIntersecting: true }])
      await tick()
      tree = inst.render()
    }

    assert.equal(cursors.length, 1 + MAX_EARLIER_EMPTY_AUTO_PAGES, 'auto-scan pauses after bounded consecutive empty pages')
    const btn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(btn, 'Load earlier button remains visible after pausing at cap')
    assert.equal(observers.at(-1).disconnected, true, 'observer is not re-attached while paused at empty-page cap')

    btn.props.onClick()
    await tick()
    tree = inst.render()
    assert.equal(cursors.length, 2 + MAX_EARLIER_EMPTY_AUTO_PAGES, 'manual click resumes past the empty-page cap')
    const btnAfter = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')
    assert.equal(btnAfter.length, 0, 'cursor cleared after finding earlier content')
  } finally {
    inst.unmount()
  }
})

test('EarlierParts stops auto-loading on a non-advancing cursor without looping and resets on visible pages', async () => {
  observers.length = 0
  let mode = 'visible'
  const seen = []
  let seq = 500
  const actions = {
    earlier: async (_sid, cursor) => {
      seen.push(cursor ?? null)
      if (mode === 'visible') {
        seq -= 10
        return {
          items: [{ kind: 'user', seq, text: `msg-${seq}`, time: seq }],
          btw: [],
          partIndex: 0,
          cursor: { part: 0, beforeSeq: seq },
          startedAt: 100,
        }
      }
      // Repeat the exact same cursor to simulate a stalled backend page.
      return {
        items: [],
        btw: [],
        partIndex: 0,
        cursor: { part: 0, beforeSeq: seq },
        startedAt: 100,
      }
    },
  }

  const inst = mountEarlier({ sessionId: 'b1-p2', roster: makeRoster('b1-p2'), actions })
  try {
    inst.render()
    await tick()
    inst.render()

    // Non-empty pages are never blocked by the empty-page cap.
    for (let i = 0; i < MAX_EARLIER_EMPTY_AUTO_PAGES + 2; i += 1) {
      observers.at(-1).cb([{ isIntersecting: true }])
      await tick()
      inst.render()
    }
    assert.equal(seen.length, 1 + MAX_EARLIER_EMPTY_AUTO_PAGES + 2)

    // Switch to a repeating cursor: auto-load tries it once and then stops attaching.
    mode = 'stuck'
    const countBeforeStuck = seen.length
    observers.at(-1).cb([{ isIntersecting: true }])
    await tick()
    const tree = inst.render()
    assert.equal(seen.length, countBeforeStuck + 1)
    assert.equal(observers.at(-1).disconnected, true, 'observer stops on unchanged cursor')
    const btn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(btn, 'Load earlier remains available for manual retry')
    btn.props.onClick()
    await tick()
    assert.equal(seen.length, countBeforeStuck + 2, 'manual click clears tried cursor and retries')
  } finally {
    inst.unmount()
  }
})
