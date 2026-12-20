import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { bundleClient, bundleDeepViewRich, bundleOffice, bundleReleaseNotes } from '../scripts/build-client.mjs'

const committed = () => readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const committedDeepViewRich = () => readFileSync(new URL('../assets/deep-view-rich.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const committedOffice = () => readFileSync(new URL('../office.js', import.meta.url), 'utf8')
const committedReleaseNotes = () => readFileSync(new URL('../src/shared/release-notes-generated.js', import.meta.url), 'utf8')

test('release-notes-generated.js is the build of release-notes.json and CHANGELOG.md', () => {
  assert.equal(bundleReleaseNotes(), committedReleaseNotes(), 'release-notes-generated.js is stale: run `npm run build` and commit it')
})

test('client.js is the build of src/client', async () => {
  assert.equal(await bundleClient(), committed(), 'client.js is stale: run `npm run build` and commit it')
})

test('office.js is the build of src/office', async () => {
  assert.equal(await bundleOffice(), committedOffice(), 'office.js is stale: run `npm run build` and commit it')
})

test('assets/deep-view-rich.js is fresh and instantiates FlowView, MathView, and MapView with react/jsx-runtime', async () => {
  const source = committedDeepViewRich()
  assert.equal(await bundleDeepViewRich(), source, 'assets/deep-view-rich.js is stale: run `npm run build` and commit it')
  const sandbox = { globalThis: null, self: null, window: null, navigator: { userAgent: '' }, document: { createElement: () => ({ style: {} }) }, URL, Math, Object, Array, String, Number, Boolean, Symbol, Map, Set, WeakMap, WeakSet, Promise, RegExp, Date, JSON, Error, TypeError, RangeError, Float32Array, Float64Array, Int32Array, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView, console, setTimeout, clearTimeout }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  sandbox.window = sandbox
  runInNewContext(source, sandbox)
  assert.equal(typeof sandbox.__dsBotDeepViewRich__, 'function')

  const react = {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    forwardRef: fn => fn,
    memo: fn => fn,
    createContext: initial => ({ value: initial, Provider: () => null }),
    useContext: ctx => ctx.value,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: make => make(),
    useCallback: fn => fn,
    useRef: current => ({ current }),
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const jsx = (type, props, key) => react.createElement(type, key !== undefined ? { ...(props ?? {}), key } : props)
  const jsxRuntime = { Fragment: react.Fragment, jsx, jsxs: jsx, jsxDEV: jsx }
  const requested = []
  const mod = sandbox.__dsBotDeepViewRich__((id) => {
    requested.push(id)
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: node => node, flushSync: fn => fn() }
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntime
    throw new Error(`unexpected external module ${id}`)
  })
  assert.equal(typeof mod.FlowView, 'function')
  assert.equal(typeof mod.MathView, 'function')
  assert.equal(typeof mod.MapView, 'function')
  assert.ok(requested.includes('react/jsx-runtime'))
})

// dsh runs client.js as a classic script that hands a factory to the module loader; the
// factory's `require` answers only the shell's platform modules.
test('client.js registers a factory that exports apply and inject', () => {
  const registrations = []
  runInNewContext(committed(), { window: { __ModuleLoader__: { load: registration => registrations.push(registration) } } })
  assert.equal(registrations.length, 1)
  const [{ id, factory, ...rest }] = registrations
  assert.equal(id, 'ds-bot')
  assert.deepEqual(Object.keys(rest), [])

  const requested = []
  const platform = {
    'react': { Component: class {}, createElement: () => null, Fragment: Symbol('Fragment'), useState: initial => [initial, () => {}], useEffect: () => {}, useMemo: make => make(), useCallback: fn => fn, useRef: current => ({ current }), useId: () => 'id', useSyncExternalStore: (sub, get) => get(), createContext: initial => ({ value: initial, Provider: () => null }), useContext: ctx => ctx.value },
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
  }
  const exports = factory((specifier) => {
    requested.push(specifier)
    if (!(specifier in platform)) throw new Error(`no platform module ${specifier}`)
    return platform[specifier]
  })
  assert.deepEqual([...new Set(requested)].sort(), Object.keys(platform).sort())
  assert.equal(Object.prototype.toString.call(exports), '[object Module]')
  assert.deepEqual(Object.keys(exports), ['apply', 'inject'])
  assert.equal(typeof exports.apply, 'function')
  // No `configForms`: the client never writes the user's DSH settings, such as the
  // work-details mode it once held at `verbose`.
  assert.deepEqual(Array.from(exports.inject), ['sessions', 'uiWorkspace', 'uiConversation', 'uiSession', 'slots', 'theme', 'layout'])
})
