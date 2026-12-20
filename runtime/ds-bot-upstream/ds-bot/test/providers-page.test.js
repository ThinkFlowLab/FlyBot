import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// Settings → Models, rendered with a small stateful React: each component instance keeps
// its hooks by its place in the tree, effects run after a render, and a state change
// renders again, so the page can be driven the way a user drives it.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { ProviderPage, ProvidersPage, fallbacksFor } from './src/client/providers-page.js'",
      "export { modelRows, parseCapacity, formatCapacity, shortCapacity, formatLatency, hitSwipeIndex, starterEfforts } from './src/client/model-editor.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

// Components this test opens up; the rest (menus, avatars, ChatGPT sign-in) stay leaves.
const OPEN = new Set([
  'ProviderPage', 'ProvidersPage', 'ProviderRow', 'AddChooser', 'ProviderEditor', 'Hero', 'Field', 'KeyField', 'SaveBar', 'Skeleton', 'Logo', 'SponsoredTag',
  'ModelsEditor', 'AddModel', 'DragList', 'ModelForm', 'IdField', 'CapacityField', 'ReasoningEditor', 'ModelPicker', 'Switch',
  'RetryEditor', 'NumberField', 'Section',
])
const changed = (deps, prev) => deps === undefined || prev === undefined || deps.length !== prev.length || deps.some((dep, i) => !Object.is(dep, prev[i]))
let instances = new Map()
let current = null
let dirty = false
let effects = []
const slot = () => [current, current.hook++]
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ children }) => children; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useId: () => 'id',
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const [inst, i] = slot()
    if (!(i in inst.cells)) inst.cells[i] = typeof initial === 'function' ? initial() : initial
    return [inst.cells[i], (next) => { inst.cells[i] = typeof next === 'function' ? next(inst.cells[i]) : next; dirty = true }]
  },
  useRef(initial) { const [inst, i] = slot(); if (!(i in inst.cells)) inst.cells[i] = { current: initial }; return inst.cells[i] },
  useMemo(make, deps) {
    const [inst, i] = slot()
    const prev = inst.cells[i]
    if (prev && !changed(deps, prev.deps)) return prev.value
    const value = make()
    inst.cells[i] = { deps, value }
    return value
  },
  useEffect(fn, deps) { const [inst, i] = slot(); effects.push({ inst, i, fn, deps }) },
  useLayoutEffect() { slot() },
}
const expand = (node, path) => {
  if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}.${child?.props?.key ?? index}`))
  if (node === null || typeof node !== 'object') return node
  if (typeof node.type === 'function' && OPEN.has(node.type.name)) {
    const id = `${path}/${node.type.name}:${node.props?.key ?? ''}`
    let inst = instances.get(id)
    if (!inst) { inst = { cells: [], deps: [] }; instances.set(id, inst) }
    const outer = current
    current = inst
    inst.hook = 0
    const out = node.type(node.props)
    current = outer
    return expand(out, id)
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, path) } }
}
let root = null
let tree = null
const render = () => {
  let rounds = 0
  do {
    dirty = false
    effects = []
    tree = expand(root, 'root')
    for (const { inst, i, fn, deps } of effects) {
      if (!changed(deps, inst.deps[i])) continue
      inst.deps[i] = deps
      fn()
    }
    assert.ok(++rounds < 50, 'the page keeps re-rendering')
  } while (dirty)
  return tree
}
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve)); return render() }

const windowListeners = new Map()
const emitWindow = (type, event) => { for (const fn of Array.from(windowListeners.get(type) ?? [])) fn(event) }
const rafQueue = new Map()
let rafSeq = 0
const runRafFrame = () => {
  const entries = Array.from(rafQueue.entries())
  rafQueue.clear()
  for (const [, fn] of entries) fn()
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  window: {
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) { if (!windowListeners.has(type)) windowListeners.set(type, new Set()); windowListeners.get(type).add(fn) },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn) },
  },
  requestAnimationFrame: (fn) => { const id = ++rafSeq; rafQueue.set(id, fn); return id },
  cancelAnimationFrame: (id) => { rafQueue.delete(id) },
  setTimeout: (fn, ms) => (ms === 0 ? (queueMicrotask(fn), 0) : 0), clearTimeout() {}, structuredClone,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { ProviderPage, ProvidersPage, fallbacksFor, modelRows, parseCapacity, formatCapacity, shortCapacity, formatLatency, hitSwipeIndex, starterEfforts } = module.exports

const all = (node = tree, out = []) => {
  if (Array.isArray(node)) { for (const child of node) all(child, out); return out }
  if (node === null || typeof node !== 'object') return out
  out.push(node)
  all(node.props?.children, out)
  return out
}
const textOf = (node) => {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}
const button = label => all().find(node => node.type === 'button' && textOf(node) === label)
const byClass = name => all().filter(node => String(node.props?.className ?? '').split(' ').includes(name))
const input = label => all().find(node => node.type === 'input' && node.props?.['aria-label'] === label)
const click = (label) => { const target = typeof label === 'string' ? button(label) : label; assert.ok(target, `no button ${label}`); target.props.onClick({ preventDefault() {}, stopPropagation() {} }); return render() }
const type = (target, value) => { assert.ok(target, 'no input'); target.props.onChange({ target: { value } }); return render() }
const saveBar = () => textOf(byClass('bt-pv-savebar')[0])

const relayDetail = (patch = {}) => ({
  id: 'relay', name: 'Relay', family: 'pi-ai', declared: true, custom: true, removable: true, writable: true,
  fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
  key: { configured: true, writable: true, masked: 'sk-r••••1234' }, env: [],
  displayName: { value: 'Relay', placeholder: 'relay' },
  baseURL: { value: 'https://relay.example/v1', placeholder: '' },
  api: { value: 'openai-completions', choices: ['openai-completions', 'anthropic-messages'] },
  models: {
    user: [{ id: 'a', name: 'A' }, { id: 'manual' }], overrides: undefined, inherited: [], installed: [],
    served: [{ id: 'a', ref: 'relay/a', name: 'A' }, { id: 'manual', ref: 'relay/manual', name: 'manual' }],
    defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] }, reasoningLevels: ['off', 'low', 'medium', 'high'], listable: true,
  },
  retry: { modes: ['normal', 'always'], codes: ['RATE_LIMIT', 'SERVER'], defaults: { mode: 'normal', maxRetries: 5, retryableCodes: ['RATE_LIMIT', 'SERVER'], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 }, value: undefined },
  ...patch,
})
const catalogDetail = () => ({
  id: 'openrouter', name: 'OpenRouter', family: 'pi-ai', declared: false, removable: true, writable: true,
  fields: ['baseURL', 'models', 'modelOverrides', 'retryPolicy'],
  key: { configured: true, writable: true, masked: 'sk-o••••' }, env: [],
  baseURL: { value: '', placeholder: 'https://openrouter.ai/api/v1' },
  models: {
    user: undefined, overrides: undefined, inherited: [],
    installed: [{ id: 'x', name: 'X', contextWindow: 200000 }, { id: 'y', name: 'Y', contextWindow: 64000 }],
    served: [{ id: 'x', ref: 'openrouter/x', name: 'X' }, { id: 'y', ref: 'openrouter/y', name: 'Y' }],
    defaults: {}, reasoningLevels: [], listable: true,
  },
  retry: null,
})
const writer = (patch = {}) => ({ id: 'b1', name: 'Writer', model: 'relay/manual', appliedModel: 'relay/manual', ...patch })
const teamRoster = (bots = [writer()]) => ({
  bots,
  models: [
    { ref: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', providerName: 'DeepSeek', id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
    { ref: 'relay/a', provider: 'relay', providerName: 'Relay', id: 'a', name: 'A' },
    { ref: 'relay/manual', provider: 'relay', providerName: 'Relay', id: 'manual', name: 'manual' },
  ],
  defaultModel: 'deepseek-official/deepseek-flash',
})
// The page keeps an unsaved draft per provider revision until the window reloads, so
// each visit gets a revision of its own unless a test returns to the same one.
let serial = 100
const open = async (route, options = {}) => {
  const calls = await mount(route, options)
  // A draft an earlier test left stays until it is discarded, as it would for a user.
  const leftover = options.fresh === false ? undefined : all(byClass('bt-pv-savebar')[0]).find(node => node.type === 'button' && /^(Discard|Cancel)$/.test(textOf(node)))
  if (leftover === undefined) return calls
  leftover.props.onClick()
  return mount(route, options)
}
const mount = async (route, { detail: given, roster = teamRoster(), acts = {}, revision = ++serial } = {}) => {
  instances = new Map()
  const detail = { ...(given ?? relayDetail()), revision }
  const calls = { save: [], add: [], detail: [], discover: [], test: [], remove: [], opened: [], revision }
  const actions = {
    providers: async () => ({ available: true, providers: [], addable: [{ id: 'openrouter', name: 'OpenRouter' }], protocols: ['openai-completions'] }),
    providerDetail: async (id, options) => { calls.detail.push([id, options]); return typeof detail === 'function' ? detail() : structuredClone(detail) },
    saveProvider: async (body) => { calls.save.push(structuredClone(body)); return structuredClone(typeof detail === 'function' ? detail() : detail) },
    addProvider: async (body) => { calls.add.push(structuredClone(body)); return {} },
    providerModels: async (body) => { calls.discover.push(body); return [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', contextWindow: 32000 }] },
    testProvider: async (body) => { calls.test.push(structuredClone(body)); return { ok: true, mode: body.model ? 'model' : 'models', model: body.model, count: 2, latencyMs: 120 } },
    removeProvider: async (id) => { calls.remove.push(id); return {} },
    openSettings: (...args) => { calls.opened.push(args) },
    refreshModels() {},
    ...acts,
  }
  root = react.createElement(ProviderPage, { route, actions, roster })
  render()
  await settle()
  return calls
}
const plain = value => JSON.parse(JSON.stringify(value))

test('provider styles are included in the sheets shared by Bot mode and Agent-mode Settings (#1546)', () => {
  const client = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  const sheets = client.match(/const SHELL_SHEETS = \[([\s\S]*?)\n  \]/)?.[1] ?? ''
  assert.match(sheets, /\bPROVIDERS_CSS\b/, 'exporting provider CSS is not enough: both surfaces must install it')
})

test('the list opens each provider on its own page and offers to add one', async () => {
  instances = new Map()
  const opened = []
  const actions = {
    providers: async () => ({ available: true, addable: [{ id: 'openrouter', name: 'OpenRouter' }], protocols: ['openai-completions'], providers: [
      { id: 'relay', name: 'Relay', custom: true, key: { configured: true, writable: true }, models: [{ id: 'a', ref: 'relay/a' }] },
      { id: 'deepseek-official', name: 'DeepSeek', key: { configured: false, writable: true }, models: [] },
    ] }),
    openSettings: (...args) => opened.push(args),
  }
  const Section = ({ title, action, children }) => react.createElement('section', { 'data-title': title }, action, children)
  root = react.createElement(ProvidersPage, { actions, roster: teamRoster([writer({ model: 'relay/a' })]), Section })
  render()
  await settle()
  const [row, keyless] = byClass('bt-pv-row')
  assert.match(textOf(row), /Relay.*1 models.*Key set/)
  // A provider waiting for its key serves nothing yet; its state is the whole story.
  assert.doesNotMatch(textOf(keyless), /models/)
  assert.match(textOf(keyless), /Needs an API key/)
  click(row)
  click('Add a provider')
  assert.deepEqual(opened, [['models', 'provider:relay'], ['models', 'add']])
})

test('nothing to save until something changes; a field edit sends only that field', async () => {
  const calls = await open('provider:relay')
  assert.equal(byClass('bt-pv-savebar').length, 0)
  type(input('Endpoint'), ' https://relay.example/v2 ')
  assert.match(saveBar(), /Unsaved changes/)
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save), [{ provider: 'relay', revision: calls.revision, patch: { baseURL: 'https://relay.example/v2' } }])
  assert.match(saveBar(), /Saved/)
})

test('clearing a field puts it back to what it inherits', async () => {
  const calls = await open('provider:relay')
  type(input('Name'), '  ')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { displayName: null })
})

test('Discard restores the page as it opened', async () => {
  const calls = await open('provider:relay')
  type(input('Endpoint'), 'https://elsewhere.example')
  click('Discard')
  assert.equal(input('Endpoint').props.value, 'https://relay.example/v1')
  assert.equal(calls.save.length, 0)
})

test('editing a model opens its form in place and saves the whole list in order', async () => {
  const calls = await open('provider:relay')
  click(byClass('bt-pv-model-main')[1])
  const form = byClass('bt-pv-form')[0]
  assert.ok(form, 'the row opens its form')
  type(all(form).find(node => node.type === 'input' && node.props.placeholder === 'manual'), 'Manual Model')
  type(all(byClass('bt-pv-form')[0]).filter(node => node.type === 'input')[2], '200k')
  click('Images')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'a', name: 'A' }, { id: 'manual', name: 'Manual Model', contextWindow: 200000, input: ['text', 'image'] }] })
})

test('the reasoning switch offers levels and their API values', async () => {
  const calls = await open('provider:relay')
  click(byClass('bt-pv-model-main')[0])
  click(all().find(node => node.type === 'button' && node.props.role === 'switch'))
  assert.deepEqual(byClass('bt-pv-levels')[0] && all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Low', 'Medium', 'High'])
  click('Off')
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Off', 'Low', 'Medium', 'High'])
  click('Off')
  type(all(byClass('bt-pv-wires')[0]).find(node => node.type === 'input'), 'deep')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models[0]), { id: 'a', name: 'A', reasoningEfforts: { low: 'deep', medium: 'medium', high: 'high' } })
})

const DEFAULT_EFFORTS = { low: 'low', medium: 'medium', high: 'high' }

test('a model is added by id, and the arrow keys on its handle move it', async () => {
  const calls = await open('provider:relay')
  click('Add')
  type(input('Model id'), ' c ')
  click(all(byClass('bt-pv-add')[0]).find(node => node.type === 'button' && textOf(node) === 'Add'))
  const grips = byClass('bt-pv-grip')
  assert.equal(grips.length, 3)
  grips[2].props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  render()
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models), [{ id: 'a', name: 'A' }, { id: 'c', reasoningEfforts: DEFAULT_EFFORTS }, { id: 'manual' }])
})

test('the picker adds the newly checked, drops the unchecked, and keeps the ids the endpoint does not list', async () => {
  const calls = await open('provider:relay', { roster: teamRoster([]) })
  click('Fetch models')
  await settle()
  assert.deepEqual(plain(calls.discover), [{ provider: 'relay', baseURL: 'https://relay.example/v1', api: 'openai-completions' }])
  const option = id => all().find(node => node.props?.role === 'option' && textOf(node).startsWith(id))
  assert.equal(option('a').props['aria-selected'], true)
  assert.equal(option('b').props['aria-selected'], false)
  click(option('b'))
  click(option('a'))
  click('Update list')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models), [{ id: 'manual' }, { id: 'b', name: 'B', contextWindow: 32000, reasoningEfforts: DEFAULT_EFFORTS }])
})

test('a discovery failure says why and leaves the list alone', async () => {
  await open('provider:relay', { acts: { providerModels: async () => { throw new Error('the endpoint answered 401') } } })
  click('Fetch models')
  await settle()
  assert.match(textOf(tree), /the endpoint answered 401/)
  assert.equal(byClass('bt-pv-savebar').length, 0)
})

test('a catalog route keeps its catalog: a field edit is a per-model customization', async () => {
  const calls = await open('provider:openrouter', { detail: catalogDetail(), roster: teamRoster([]) })
  assert.deepEqual(byClass('bt-pv-model-main').map(node => textOf(node)), ['Xx', 'Yy'])
  assert.deepEqual(plain(contextPicks().map(node => node.props.value)), [200000, 64000])
  click(byClass('bt-pv-model-main')[1])
  type(all(byClass('bt-pv-form')[0]).find(node => node.type === 'input' && node.props.placeholder === 'Y'), 'Why')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { modelOverrides: { y: { name: 'Why' } } })
})

test('removing a catalog model lists the rest and drops the customizations into it', async () => {
  const calls = await open('provider:openrouter', { detail: catalogDetail(), roster: teamRoster([]) })
  click(byClass('bt-pv-model-main')[0])
  type(all(byClass('bt-pv-form')[0]).find(node => node.type === 'input' && node.props.placeholder === 'X'), 'Ex')
  click(byClass('bt-pv-model-main')[1])
  click('Remove model')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'x', name: 'Ex' }] })
})

test('removing a model a Bot uses names where it goes and needs a second Save', async () => {
  const calls = await open('provider:relay')
  click(byClass('bt-pv-model-main')[1])
  click('Remove model')
  click('Save')
  assert.equal(calls.save.length, 0)
  assert.match(saveBar(), /Writer will switch to DeepSeek-V4\.1-Flash on its next turn\./)
  click('Save anyway')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'a', name: 'A' }] })
})

test('a Bot with nothing left to run on is warned its next turn will fail', async () => {
  await open('provider:relay', { detail: relayDetail({ key: { configured: false, writable: true } }), roster: { bots: [writer()], models: [], defaultModel: null } })
  click(byClass('bt-pv-model-main')[1])
  click('Remove model')
  click('Save')
  assert.match(saveBar(), /Writer has no model to fall back to; its next turn will fail\./)
  assert.ok(button('Save anyway'))
})

test('a local-agent Bot does not hold up the save', async () => {
  const calls = await open('provider:relay', { roster: teamRoster([writer({ model: 'local-codex-cli/gpt-5', engine: 'codex-cli' })]) })
  click(byClass('bt-pv-model-main')[1])
  click('Remove model')
  click('Save')
  await settle()
  assert.equal(calls.save.length, 1)
})

test('a typed key goes with the save; a stored key shows only its masked preview', async () => {
  const calls = await open('provider:relay')
  const key = input('API key')
  assert.equal(key.props.value, '')
  assert.equal(key.props.placeholder, 'sk-r••••1234')
  type(key, ' sk-new ')
  assert.match(textOf(tree), /Replaces the saved key when you save/)
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0]), { provider: 'relay', revision: calls.revision, patch: {}, key: 'sk-new' })
  assert.equal(input('API key').props.value, '', 'the typed key does not stay on the page')
})

test('Remove stages the key removal until Save, and Undo takes it back', async () => {
  const calls = await open('provider:relay')
  click('Remove')
  assert.equal(input('API key').props.placeholder, 'Removed when you save')
  click('Undo')
  assert.equal(byClass('bt-pv-savebar')[0].props['data-leaving'], '', 'nothing is left to save')
  click('Remove')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0]), { provider: 'relay', revision: calls.revision, patch: {}, key: null })
})

test('a retry policy saves only the fields that were set', async () => {
  const calls = await open('provider:relay')
  click('Transient errors')
  type(input('Max retries'), '3')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { retryPolicy: { mode: 'normal', maxRetries: 3 } })
})

test('a round trip through All errors keeps the tuned retry count', async () => {
  await open('provider:relay')
  click('Transient errors')
  type(input('Max retries'), '3')
  click('All errors')
  assert.equal(input('Max retries'), undefined)
  click('Transient errors')
  assert.equal(input('Max retries').props.value, '3')
})

test('the custom form names every field it still needs, then adds the provider', async () => {
  const calls = await open('custom', { detail: relayDetail({ id: '', name: '', isNew: true, removable: false, key: null, displayName: { value: '' }, baseURL: { value: '' }, api: { value: '', choices: ['openai-completions'] }, models: { ...relayDetail().models, user: [], served: [] } }) })
  assert.deepEqual(plain(calls.detail), [['', { custom: true }]])
  assert.match(saveBar(), /Please enter: Provider ID, Endpoint, At least one model/)
  assert.equal(button('Add provider').props.disabled, true)
  type(input('Provider ID'), 'My-GW')
  assert.equal(input('Provider ID').props.value, 'my-gw')
  type(input('Endpoint'), '   ')
  assert.match(saveBar(), /Please enter: Endpoint, At least one model/)
  type(input('Endpoint'), 'http://127.0.0.1:9/v1')
  click('Add')
  type(input('Model id'), 'm1')
  click(all(byClass('bt-pv-add')[0]).find(node => node.type === 'button' && textOf(node) === 'Add'))
  type(input('API key'), 'sk-1')
  assert.equal(button('Add provider').props.disabled, false)
  click('Add provider')
  await settle()
  assert.deepEqual(plain(calls.add), [{ custom: true, provider: 'my-gw', name: '', baseURL: 'http://127.0.0.1:9/v1', api: 'openai-completions', key: 'sk-1', models: [{ id: 'm1', reasoningEfforts: DEFAULT_EFFORTS }] }])
  assert.deepEqual(calls.opened.at(-1), ['models', 'provider:my-gw'])
})

test('a provider id that DSH would refuse is caught before Add', async () => {
  await open('custom', { detail: relayDetail({ id: '', name: '', isNew: true, key: null, displayName: { value: '' }, baseURL: { value: '' }, models: { ...relayDetail().models, user: [] } }) })
  type(input('Provider ID'), '9lives')
  assert.match(textOf(tree), /Lowercase letters, digits and dashes, starting with a letter/)
})

test('removing a provider asks once, inline', async () => {
  const calls = await open('provider:relay')
  click('Remove provider')
  assert.match(textOf(tree), /Remove Relay\?/)
  click(all(byClass('bt-pv-confirm')[0]).find(node => node.type === 'button' && textOf(node) === 'Remove'))
  await settle()
  assert.deepEqual(calls.remove, ['relay'])
  assert.deepEqual(calls.opened.at(-1), ['models'])
})

test('a draft survives leaving the page and edits elsewhere, until this provider changes underneath', async () => {
  const detail = relayDetail({ displayName: { value: 'Draft relay', placeholder: 'relay' } })
  await open('provider:relay', { detail, revision: 5 })
  type(input('Endpoint'), 'https://draft.example')
  // Another provider's save moved the shared revision; this one reads the same.
  await open('provider:relay', { detail, revision: 6, fresh: false })
  assert.equal(input('Endpoint').props.value, 'https://draft.example')
  assert.match(saveBar(), /Unsaved changes/)
  await open('provider:relay', { detail: { ...detail, baseURL: { value: 'https://moved.example/v1', placeholder: '' } }, revision: 7, fresh: false })
  assert.equal(input('Endpoint').props.value, 'https://moved.example/v1')
})

const contextPicks = () => all().filter(node => typeof node.type === 'function' && node.type.name === 'SelectMenu' && String(node.props.className).includes('bt-pv-fact-sel'))
const selectMenu = label => all().find(node => typeof node.type === 'function' && node.type.name === 'SelectMenu' && node.props['aria-label'] === label)

test('moving a route onto Gemini keeps only the levels Gemini sends, each under its own name', async () => {
  const user = [{ id: 'a', reasoningEfforts: { off: null, low: 'lo', xhigh: 'x' } }, { id: 'b', reasoningEfforts: { max: 'm' } }]
  const calls = await open('provider:relay', { roster: teamRoster([]), detail: relayDetail({ api: { value: 'openai-completions', choices: ['openai-completions', 'google-generative-ai'] }, models: { ...relayDetail().models, user, reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } }) })
  selectMenu('Protocol').props.onChange('google-generative-ai')
  render()
  click(byClass('bt-pv-model-main')[0])
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button').map(textOf), ['Minimal', 'Low', 'Medium', 'High'])
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { api: 'google-generative-ai', models: [{ id: 'a', reasoningEfforts: { low: 'low' } }, { id: 'b' }] })
})

test('a custom Gemini route asks for its key before Add', async () => {
  await open('custom', { detail: relayDetail({ id: '', name: '', isNew: true, key: null, displayName: { value: '' }, baseURL: { value: '' }, api: { value: '', choices: ['google-generative-ai'] }, models: { ...relayDetail().models, user: [] } }) })
  assert.match(saveBar(), /Please enter: Provider ID, Endpoint, At least one model, API key/)
  type(input('API key'), 'g-key')
  assert.doesNotMatch(saveBar(), /API key/)
})

test('a key from the environment is used, not offered for removal', async () => {
  await open('provider:relay', { detail: relayDetail({ key: { ref: 'RELAY_API_KEY', configured: true, writable: true, source: 'env' } }) })
  assert.equal(button('Remove'), undefined)
  assert.equal(input('API key').props.placeholder, 'Using RELAY_API_KEY')
  assert.match(textOf(tree), /Found RELAY_API_KEY in the environment/)
})

test('adding a provider over a key already stored offers no Remove it would ignore', async () => {
  await open('new:openrouter', { detail: { ...catalogDetail(), isNew: true, key: { ref: 'OPENROUTER_API_KEY', configured: true, writable: true } } })
  assert.equal(button('Remove'), undefined)
})

test('an endpoint that lists an id twice offers it once', async () => {
  await open('provider:relay', { roster: teamRoster([]), acts: { providerModels: async () => [{ id: 'a' }, { id: 'b' }, { id: 'b', name: 'B again' }] } })
  click('Fetch models')
  await settle()
  assert.deepEqual(all().filter(node => node.props?.role === 'option').map(node => node.key ?? node.props.key), ['a', 'b'])
})

test('picking from an unedited catalog makes the checked models the list', async () => {
  const calls = await open('provider:openrouter', {
    detail: catalogDetail(),
    roster: teamRoster([]),
    acts: { providerModels: async (body) => { calls.discover.push(body); return [{ id: 'x' }, { id: 'z' }] } },
  })
  click('Fetch models')
  await settle()
  assert.deepEqual(plain(calls.discover), [{ provider: 'openrouter', source: 'remote' }])
  click('Update list')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'x' }, { id: 'z' }] })
})

test('a declared route shows the models it takes from the base settings, and an edit lists them', async () => {
  const calls = await open('provider:relay', { roster: teamRoster([]), detail: relayDetail({ models: { ...relayDetail().models, user: null, inherited: [{ id: 'base-a', name: 'Base A' }] } }) })
  assert.deepEqual(byClass('bt-pv-model-main').map(textOf), ['Base Abase-a'])
  click('Add')
  type(input('Model id'), 'c')
  click(all(byClass('bt-pv-add')[0]).find(node => node.type === 'button' && textOf(node) === 'Add'))
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'base-a', name: 'Base A' }, { id: 'c', reasoningEfforts: DEFAULT_EFFORTS }] })
})

test('a second Save while the first is on its way sends nothing more', async () => {
  let release
  const calls = await open('provider:relay', { acts: { saveProvider: body => new Promise((resolve) => { calls.save.push(body); release = () => resolve(relayDetail({ revision: 999 })) }) } })
  type(input('Endpoint'), 'https://twice.example')
  const saveButton = button('Save')
  saveButton.props.onClick()
  saveButton.props.onClick()
  release()
  await settle()
  assert.equal(calls.save.length, 1)
})

test('a row\'s context window picks a common size in one click, or opens its field for any other', async () => {
  const calls = await open('provider:openrouter', { detail: catalogDetail(), roster: teamRoster([]) })
  const [x] = contextPicks()
  assert.deepEqual(plain(x.props.options.map(option => option.label)), ['200K', '256K', '300K', '400K', '500K', '700K', '1M', 'Custom…'])
  x.props.onChange(262144)
  render()
  // Not a preset: the row shows its own size first, then the presets.
  assert.deepEqual(plain(contextPicks()[1].props.options.map(option => option.label).slice(0, 2)), ['64K', '200K'])
  contextPicks()[1].props.onChange('custom')
  render()
  assert.ok(byClass('bt-pv-form')[0], 'Custom… opens the row\'s form')
  type(input('Context window'), '1.5M')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { modelOverrides: { x: { contextWindow: 262144 }, y: { contextWindow: 1500000 } } })
})

test('a size that reads like a preset is that preset, not a second one', async () => {
  await open('provider:relay', { roster: teamRoster([]), detail: relayDetail({ models: { ...relayDetail().models, user: [{ id: 'a', contextWindow: 1048576 }] } }) })
  const options = plain(contextPicks()[0].props.options)
  assert.deepEqual(options.map(option => option.label), ['200K', '256K', '300K', '400K', '500K', '700K', '1M', 'Custom…'])
  assert.equal(options.find(option => option.label === '1M').value, 1048576)
  assert.equal(contextPicks()[0].props.value, 1048576)
})

test('a model without its own context window shows the default it gets, and the form offers the same sizes', async () => {
  const calls = await open('provider:relay', { roster: teamRoster([]) })
  const [a] = contextPicks()
  assert.equal(a.props.value, 128000)
  assert.match(a.props.className, /bt-pv-fact-inherited/)
  click(byClass('bt-pv-model-main')[0])
  const preset = all(byClass('bt-pv-form')[0]).find(node => typeof node.type === 'function' && node.type.name === 'SelectMenu' && node.props.className === 'bt-pv-preset')
  preset.props.onChange(400000)
  render()
  assert.equal(input('Context window').props.value, '400K')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models[0]), { id: 'a', name: 'A', contextWindow: 400000 })
})

test('fallback follows the configured default, not the old effective default', () => {
  const saved = { id: 'relay', name: 'Relay', key: { configured: true } }
  const rows = [
    { id: 'b', model: { name: 'New B' }, existing: false, selected: true },
    { id: 'a', model: { ref: 'relay/a', name: 'Renamed A' }, existing: true, returned: true, selected: true },
    { id: 'manual', model: { ref: 'relay/manual' }, existing: true, selected: false },
  ]
  const roster = { bots: [writer()], profileDefaultModel: null, defaultModel: 'relay/a', models: [
    { ref: 'relay/a', provider: 'relay', name: 'Old A' }, { ref: 'relay/manual', provider: 'relay', name: 'Manual' },
  ] }
  assert.equal(fallbacksFor(saved, { rows }, roster).switching[0].target.ref, 'relay/b')
  roster.profileDefaultModel = 'relay/a'
  assert.equal(fallbacksFor(saved, { rows }, roster).switching[0].target.name, 'Renamed A')
})

test('capacities read K and M shorthand and show the way people write them', () => {
  assert.equal(parseCapacity('128k'), 128000)
  assert.equal(parseCapacity('1M'), 1000000)
  assert.equal(parseCapacity('1,048,576'), 1048576)
  assert.equal(parseCapacity(''), undefined)
  assert.ok(Number.isNaN(parseCapacity('lots')))
  assert.equal(shortCapacity(128000), '128K')
  assert.equal(shortCapacity(131072), '128K')
  assert.equal(shortCapacity(1048576), '1M')
  assert.equal(shortCapacity(1000000), '1M')
  assert.equal(formatCapacity(undefined), '')
})

test('DeepSeek lists the catalog it inherits until the list is edited', () => {
  const detail = { family: 'deepseek', models: { inherited: [{ id: 'deepseek-flash', name: 'Flash' }], installed: [], served: [] } }
  assert.equal(modelRows(detail, { models: undefined }).mode, 'inherited')
  assert.deepEqual(modelRows(detail, { models: [{ id: 'deepseek-flash', maxTokens: 9 }] }).rows.map(row => row.info?.name), ['Flash'])
})

const swipe = (containerOf, findItems, names) => {
  const start = findItems().find(node => textOf(node) === names[0])
  assert.ok(start, `missing swipe start: ${names[0]}`)
  start.props.onPointerDown({ button: 0, pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  for (const name of names.slice(1)) {
    const next = findItems().find(node => textOf(node) === name)
    assert.ok(next, `missing swipe target: ${name}`)
    next.props.onPointerEnter({ pointerId: 1 })
    render()
  }
  containerOf().props.onPointerUp({ pointerId: 1 })
  render()
}

test('new custom models start with reasoning on (including Gemini levelsOnly) and can be turned off', async () => {
  let savedModels = []
  const gemini = () => relayDetail({
    api: { value: 'google-generative-ai', choices: ['google-generative-ai'] },
    models: { ...relayDetail().models, user: savedModels, served: [], reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], levelsOnly: true },
  })
  const calls = await open('provider:relay', {
    detail: gemini(),
    roster: teamRoster([]),
    acts: {
      saveProvider: async (body) => {
        calls.save.push(structuredClone(body))
        if (body.patch?.models) savedModels = structuredClone(body.patch.models)
        return { ...gemini(), revision: ++serial }
      },
    },
  })
  click('Add')
  type(input('Model id'), 'gem-next')
  click(all(byClass('bt-pv-add')[0]).find(node => node.type === 'button' && textOf(node) === 'Add'))
  assert.equal(all().find(node => node.type === 'button' && node.props.role === 'switch').props['aria-checked'], true)
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Low', 'Medium', 'High'])
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models), [{ id: 'gem-next', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }])
  click(all().find(node => node.type === 'button' && node.props.role === 'switch'))
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[1].patch.models), [{ id: 'gem-next' }])
})

test('reasoning levels support swipe-selecting, reversing mid-stroke without losing custom API values, and narrowing safely to the minimum boundary', async () => {
  const detail = relayDetail({
    models: {
      ...relayDetail().models,
      user: [{ id: 'step-5', reasoningEfforts: { off: null, low: 'custom-low', medium: 'medium', high: 'high' } }],
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  })
  const calls = await open('provider:relay', { detail, roster: teamRoster([]) })
  click(byClass('bt-pv-model-main')[0])
  const levelsBox = () => byClass('bt-pv-levels')[0]
  const levelButtons = () => all(levelsBox()).filter(node => node.type === 'button')
  const pressed = () => levelButtons().filter(node => node.props['aria-pressed']).map(textOf)

  // Swipe from Extra high to Max turns both on.
  swipe(levelsBox, levelButtons, ['Extra high', 'Max'])
  assert.deepEqual(pressed(), ['Off', 'Low', 'Medium', 'High', 'Extra high', 'Max'])

  // Swipe from Low through High then pull back to Medium: High restores while Low & Medium stay off.
  const lowBtn = levelButtons().find(node => textOf(node) === 'Low')
  lowBtn.props.onPointerDown({ button: 0, pointerId: 2, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  assert.deepEqual(pressed(), ['Off', 'Medium', 'High', 'Extra high', 'Max'])
  // A second concurrent pointer is ignored while pointerId 2 is active.
  levelButtons().find(node => textOf(node) === 'Minimal').props.onPointerDown({ button: 0, pointerId: 99, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  assert.deepEqual(pressed(), ['Off', 'Medium', 'High', 'Extra high', 'Max'])
  levelButtons().find(node => textOf(node) === 'High').props.onPointerEnter({ pointerId: 2 })
  render()
  assert.deepEqual(pressed(), ['Off', 'Extra high', 'Max'])
  levelButtons().find(node => textOf(node) === 'Medium').props.onPointerEnter({ pointerId: 2 })
  render()
  assert.deepEqual(pressed(), ['Off', 'High', 'Extra high', 'Max'])
  levelsBox().props.onPointerUp({ pointerId: 2 })
  render()

  // Reversing off a level with a custom API value restores that exact wire value.
  const highInput = () => all(byClass('bt-pv-wires')[0]).find(node => node.type === 'input' && node.props.placeholder === 'high')
  type(highInput(), 'deep-high')
  const xhighBtn = levelButtons().find(node => textOf(node) === 'Extra high')
  xhighBtn.props.onPointerDown({ button: 0, pointerId: 20, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  levelButtons().find(node => textOf(node) === 'High').props.onPointerEnter({ pointerId: 20 })
  render()
  assert.equal(levelButtons().find(node => textOf(node) === 'High').props['aria-pressed'], false)
  levelButtons().find(node => textOf(node) === 'Extra high').props.onPointerEnter({ pointerId: 20 })
  render()
  levelsBox().props.onPointerUp({ pointerId: 20 })
  render()
  assert.equal(highInput().props.value, 'deep-high')

  // Single pointer tap + synthetic click toggles once, not twice.
  const minBtn = levelButtons().find(node => textOf(node) === 'Minimal')
  minBtn.props.onPointerDown({ button: 0, pointerId: 3, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  levelsBox().props.onPointerUp({ pointerId: 3 })
  render()
  levelButtons().find(node => textOf(node) === 'Minimal').props.onClick()
  render()
  assert.deepEqual(pressed(), ['Off', 'Minimal', 'High', 'Max'])

  // Fast-swiping across all remaining levels applies the largest valid prefix, keeping Max as the last non-off level.
  swipe(levelsBox, levelButtons, ['Minimal', 'Max'])
  assert.deepEqual(pressed(), ['Off', 'Max'])

  // Keyboard toggle (onClick without pointerdown) still works after the previous swipe finishes.
  await settle()
  levelButtons().find(node => textOf(node) === 'Low').props.onClick()
  render()
  assert.deepEqual(pressed(), ['Off', 'Low', 'Max'])

  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models[0].reasoningEfforts), { off: null, low: 'low', max: 'max' })
})

test('hitSwipeIndex tolerates chip gaps and small drift, caps far-away pointers, handles wrapped rows, and clips scrollable lists', () => {
  const mkNode = (index, left, top, width, height) => ({
    dataset: { swipeIndex: String(index) },
    getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height, width, height }),
  })
  // Two wrapped rows of chips (height 28, gap 6px)
  const chips = [
    mkNode(0, 10, 10, 40, 28),
    mkNode(1, 56, 10, 50, 28),
    mkNode(2, 112, 10, 45, 28),
    mkNode(3, 10, 44, 60, 28),
    mkNode(4, 76, 44, 50, 28),
  ]
  const chipBox = { scrollHeight: 80, clientHeight: 80, querySelectorAll: () => chips }
  assert.equal(hitSwipeIndex(chipBox, 60, 20), 1) // direct hit
  assert.equal(hitSwipeIndex(chipBox, 52, 20), 0) // 6px horizontal gap between 0 and 1
  assert.equal(hitSwipeIndex(chipBox, 120, 41), 2) // 3px vertical gap between rows
  assert.equal(hitSwipeIndex(chipBox, 90, 58), 4) // second wrapped row
  assert.equal(hitSwipeIndex(chipBox, 140, 58), 4) // slight right drift within 32px
  assert.equal(hitSwipeIndex(chipBox, 300, 20), -1) // far right -> capped
  assert.equal(hitSwipeIndex(chipBox, 60, 150), -1) // far below -> capped

  // Scrollable list with viewport [0..100] and off-screen items above/below
  const listItems = [
    mkNode(0, 0, -40, 200, 34), // scrolled above viewport
    mkNode(1, 0, 10, 200, 34),  // visible
    mkNode(2, 0, 44, 200, 34),  // visible
    mkNode(3, 0, 110, 200, 34), // scrolled below viewport
  ]
  const listBox = {
    scrollHeight: 200, clientHeight: 100,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 }),
    querySelectorAll: () => listItems,
  }
  assert.equal(hitSwipeIndex(listBox, 50, 20), 1)
  assert.equal(hitSwipeIndex(listBox, 50, 120), 2) // slightly past bottom clamps to last visible item (not hidden item 3)
  assert.equal(hitSwipeIndex(listBox, 50, -10), 1) // slightly past top clamps to first visible item (not hidden item 0)
  assert.equal(hitSwipeIndex(listBox, 400, 50), -1) // far outside horizontally -> -1
  assert.equal(hitSwipeIndex(listBox, 50, 300), -1) // far outside vertically -> -1
})

test('starterEfforts never guesses off and falls back cleanly for unusual schemas', () => {
  assert.deepEqual(plain(starterEfforts(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])), { low: 'low', medium: 'medium', high: 'high' })
  assert.deepEqual(plain(starterEfforts(['off', 'minimal', 'low', 'medium', 'high'], true)), { low: 'low', medium: 'medium', high: 'high' })
  assert.deepEqual(plain(starterEfforts(['off', 'xhigh'])), { xhigh: 'xhigh' })
  assert.equal(starterEfforts(['off']), undefined)
  assert.equal(starterEfforts([]), undefined)
})

test('window pointermove ends drag on lost pointerup (buttons === 0), handles blur, and touch requires horizontal swipe with cancel revert', async () => {
  windowListeners.clear()
  const detail = relayDetail({
    models: {
      ...relayDetail().models,
      user: [{ id: 'step-5', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }],
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  })
  await open('provider:relay', { detail, roster: teamRoster([]) })
  click(byClass('bt-pv-model-main')[0])
  const levelsBox = () => byClass('bt-pv-levels')[0]
  const levelButtons = () => all(levelsBox()).filter(node => node.type === 'button')
  const pressed = () => levelButtons().filter(node => node.props['aria-pressed']).map(textOf)

  // Attach mock DOM geometry to the container ref so window pointermove uses hitSwipeIndex.
  const chips = [0, 1, 2, 3, 4, 5, 6].map(i => ({
    dataset: { swipeIndex: String(i) },
    getBoundingClientRect: () => ({ left: i * 50, top: 0, right: i * 50 + 44, bottom: 28, width: 44, height: 28 }),
  }))
  levelsBox().props.ref.current = { scrollHeight: 28, clientHeight: 28, querySelectorAll: () => chips }

  // 1. Mouse drag with lost pointerup: buttons === 0 finishes stroke so later moves do not mutate.
  levelButtons()[5].props.onPointerDown({ button: 0, pointerId: 10, pointerType: 'mouse', clientX: 260, clientY: 14, preventDefault() {} })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High', 'Extra high'])
  emitWindow('pointermove', { pointerId: 10, buttons: 0, clientX: 310, clientY: 14 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High', 'Extra high'])
  // Subsequent move over Max does nothing because stroke already ended.
  emitWindow('pointermove', { pointerId: 10, buttons: 1, clientX: 310, clientY: 14 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High', 'Extra high'])

  // 2. Window blur ends active drag cleanly.
  levelButtons()[5].props.onPointerDown({ button: 0, pointerId: 11, pointerType: 'mouse', clientX: 260, clientY: 14, preventDefault() {} })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])
  emitWindow('blur', {})
  render()
  emitWindow('pointermove', { pointerId: 11, buttons: 1, clientX: 310, clientY: 14 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])

  // 3. Touch: vertical move does not activate; horizontal >= 6px activates; pointercancel reverts snapshot.
  levelButtons()[5].props.onPointerDown({ button: 0, pointerId: 12, pointerType: 'touch', clientX: 260, clientY: 14 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])
  emitWindow('pointermove', { pointerId: 12, clientX: 262, clientY: 30 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])
  emitWindow('pointermove', { pointerId: 12, clientX: 310, clientY: 14 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High', 'Extra high', 'Max'])
  emitWindow('pointercancel', { pointerId: 12 })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])
})

test('model picker supports swipe-selecting while preserving hidden selections outside the search filter', async () => {
  const candidates = [{ id: 'alpha-1' }, { id: 'alpha-2' }, { id: 'beta-1' }, { id: 'beta-2' }]
  const calls = await open('provider:relay', {
    detail: relayDetail({ models: { ...relayDetail().models, user: [{ id: 'beta-1' }] } }),
    roster: teamRoster([]),
    acts: { providerModels: async () => candidates },
  })
  click('Fetch models')
  await settle()
  type(input('Search models'), 'alpha')
  const listBox = () => byClass('bt-pv-picker-list')[0]
  const options = () => all(listBox()).filter(node => node.props?.role === 'option')
  swipe(listBox, options, ['alpha-1', 'alpha-2'])
  click('Update list')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models.map(model => model.id)), ['beta-1', 'alpha-1', 'alpha-2'])
})

test('retry error chips support swipe-selecting', async () => {
  const detail = relayDetail({
    retry: {
      modes: ['normal', 'always'],
      codes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      defaults: { mode: 'normal', maxRetries: 5, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
      value: undefined,
    },
  })
  const calls = await open('provider:relay', { detail, roster: teamRoster([]) })
  click('Transient errors')
  const chipsBox = () => all(byClass('bt-pv-codes')[0]).find(node => node.props?.className === 'bt-pv-chips')
  const chips = () => all(chipsBox()).filter(node => node.type === 'button')
  swipe(chipsBox, chips, ['Server error', 'Timeout', 'Network error'])
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.retryPolicy), { mode: 'normal', retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'] })
})

test('scrollable model picker auto-scrolls while pointer is captured and stops cleanly on lostpointercapture', async () => {
  windowListeners.clear()
  rafQueue.clear()
  const candidates = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i}` }))
  await open('provider:relay', {
    detail: relayDetail({ models: { ...relayDetail().models, user: [{ id: 'existing' }] } }),
    roster: teamRoster([]),
    acts: { providerModels: async () => candidates },
  })
  click('Fetch models')
  await settle()
  const listBox = () => byClass('bt-pv-picker-list')[0]
  const options = () => all(listBox()).filter(node => node.props?.role === 'option')
  const selectedIds = () => options().filter(node => node.props['aria-selected']).map(node => textOf(node))

  // Viewport shows ~3 rows (height 100px, row height 34px, total height 272px).
  const capturedIds = new Set()
  const container = {
    scrollTop: 0,
    clientHeight: 100,
    scrollHeight: 272,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 240, bottom: 100, width: 240, height: 100 }),
    querySelectorAll: () => candidates.map((_, i) => ({
      dataset: { swipeIndex: String(i) },
      getBoundingClientRect: () => ({ left: 0, top: i * 34 - container.scrollTop, right: 240, bottom: (i + 1) * 34 - container.scrollTop, width: 240, height: 34 }),
    })),
    setPointerCapture: id => capturedIds.add(id),
    hasPointerCapture: id => capturedIds.has(id),
    releasePointerCapture: id => capturedIds.delete(id),
  }
  listBox().props.ref.current = container

  // Start drag on m-0 -> pointer captured on container.
  options()[0].props.onPointerDown({ button: 0, pointerId: 7, pointerType: 'mouse', clientX: 50, clientY: 10, preventDefault() {} })
  render()
  assert.equal(capturedIds.has(7), true)
  assert.deepEqual(selectedIds(), ['m-0'])

  // Move to bottom edge (y=96, inside 36px auto-scroll zone) -> selects m-2 and schedules rAF auto-scroll.
  emitWindow('pointermove', { pointerId: 7, buttons: 1, clientX: 50, clientY: 96 })
  render()
  assert.deepEqual(selectedIds(), ['m-0', 'm-1', 'm-2'])
  assert.equal(rafQueue.size, 1)

  // Advance rAF frames so container scrolls down and selects newly revealed m-3, m-4.
  for (let frame = 0; frame < 6; frame += 1) { runRafFrame(); render() }
  assert.ok(container.scrollTop > 0, 'container scrolled downward')
  assert.ok(selectedIds().includes('m-3') && selectedIds().includes('m-4'), 'auto-scroll selected newly visible items')

  // Simulate lost pointer capture (e.g. released outside window): rAF stops immediately and further frames do not scroll or select.
  const scrollBeforeLoss = container.scrollTop
  const selectedBeforeLoss = selectedIds()
  capturedIds.delete(7)
  listBox().props.onLostPointerCapture({ pointerId: 7 })
  render()
  assert.equal(rafQueue.size, 0, 'auto-scroll rAF cancelled on lostpointercapture')
  runRafFrame()
  render()
  assert.equal(container.scrollTop, scrollBeforeLoss)
  assert.deepEqual(selectedIds(), selectedBeforeLoss)
})

test('adding a long delimiter-separated or multi-line pasted list of model ids adds unique new models with default reasoning', async () => {
  let savedModels = [{ id: 'relay-1' }]
  const detail = () => relayDetail({
    models: {
      ...relayDetail().models,
      user: savedModels,
      served: [],
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  })
  const calls = await open('provider:relay', {
    detail: detail(),
    roster: teamRoster([]),
    acts: {
      saveProvider: async (body) => {
        calls.save.push(structuredClone(body))
        if (body.patch?.models) savedModels = structuredClone(body.patch.models)
        return { ...detail(), revision: ++serial }
      },
    },
  })

  click('Add')
  const addBtn = () => all(byClass('bt-pv-add')[0]).find(node => node.type === 'button' && textOf(node) === 'Add')

  // Delimiter-only input keeps Add disabled.
  type(input('Model id'), ' , ；  ')
  assert.equal(addBtn().props.disabled, true)

  // Mixed English/Chinese commas, semicolons, whitespace, duplicates, and an existing id.
  type(input('Model id'), 'relay-1, gpt-5，o3; gpt-5 claude-4')
  assert.equal(addBtn().props.disabled, false)
  click(addBtn())
  assert.equal(input('Model id').props.value, '')
  // Batch add keeps rows collapsed so the full list remains visible.
  assert.equal(byClass('bt-pv-model').filter(node => node.props['data-open']).length, 0)

  // Multi-line paste converts newlines to comma separators instead of concatenating lines.
  let prevented = false
  input('Model id').props.onPaste({
    clipboardData: { getData: () => '  m-alpha\n  m-beta\r\n  m-gamma\n' },
    currentTarget: { selectionStart: 0, selectionEnd: 0 },
    preventDefault() { prevented = true },
  })
  render()
  assert.equal(prevented, true)
  assert.equal(input('Model id').props.value, 'm-alpha, m-beta, m-gamma')
  click(addBtn())

  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models), [
    { id: 'relay-1' },
    { id: 'gpt-5', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
    { id: 'o3', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
    { id: 'claude-4', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
    { id: 'm-alpha', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
    { id: 'm-beta', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
    { id: 'm-gamma', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
  ])
})

test('built-in pi-ai catalog providers show Reasoning controls, persist false when disabling inherited reasoning, and support swipe customization', async () => {
  let savedOverrides = null
  const anthropicDetail = () => ({
    id: 'anthropic', name: 'Anthropic', family: 'pi-ai', declared: false, revision: 1, writable: true, removable: false,
    key: { ref: 'ANTHROPIC_API_KEY', configured: true, writable: true, masked: 'sk-ant-…1234' }, env: [],
    fields: ['baseURL', 'models', 'modelOverrides', 'retryPolicy'],
    displayName: { value: '', placeholder: 'Anthropic' },
    baseURL: { value: '', placeholder: 'https://api.anthropic.com', env: [] },
    api: { value: '', choices: ['openai-completions', 'openai-responses', 'anthropic-messages'] },
    models: {
      user: null,
      overrides: savedOverrides,
      inherited: [],
      installed: [
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'], reasoningLevels: ['off', 'low', 'medium', 'high'] },
        { id: 'claude-3-haiku', name: 'Claude 3 Haiku', contextWindow: 200000, maxTokens: 4096, input: ['text', 'image'], reasoningLevels: false },
      ],
      served: [],
      defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] },
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      levelsOnly: false,
      listable: false,
    },
    retry: null,
  })
  const calls = await open('provider:anthropic', {
    detail: anthropicDetail(),
    roster: teamRoster([]),
    acts: {
      saveProvider: async (body) => {
        calls.save.push(structuredClone(body))
        if (Object.hasOwn(body.patch ?? {}, 'modelOverrides')) savedOverrides = structuredClone(body.patch.modelOverrides)
        return { ...anthropicDetail(), revision: ++serial }
      },
    },
  })

  // Expand claude-haiku-4-5: inherits reasoning ON with Off/Low/Medium/High active, and hides fabricated API value inputs.
  click(byClass('bt-pv-model-main')[0])
  const sw = () => all().find(node => node.type === 'button' && node.props.role === 'switch')
  assert.equal(sw().props['aria-checked'], true)
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Off', 'Low', 'Medium', 'High'])
  assert.equal(byClass('bt-pv-wires').length, 0)

  // Turning off an inherited-reasoning catalog model writes `reasoningEfforts: false` in modelOverrides.
  click(sw())
  assert.equal(sw().props['aria-checked'], false)
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.modelOverrides), { 'claude-haiku-4-5': { reasoningEfforts: false } })

  // Turning it back on restores inherited state (clears override).
  click(sw())
  assert.equal(sw().props['aria-checked'], true)
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Off', 'Low', 'Medium', 'High'])
  click('Save')
  await settle()
  assert.equal(calls.save[1].patch.modelOverrides, null)

  // Swiping Extra high -> Max transitions to a custom override WITHOUT silently forging `off: null`.
  swipe(() => byClass('bt-pv-levels')[0], () => all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button'), ['Extra high', 'Max'])
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Low', 'Medium', 'High', 'Extra high', 'Max'])
  assert.equal(byClass('bt-pv-wires').length, 1)

  // Explicitly enabling Off shows an editable Off API value input (e.g. "none" for OpenAI models).
  swipe(() => byClass('bt-pv-levels')[0], () => all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button'), ['Off'])
  const offInput = all(byClass('bt-pv-wires')[0]).find(node => node.type === 'input' && node.props.placeholder === 'Omit')
  assert.ok(offInput, 'Off has an editable API value input when selected')
  type(offInput, 'none')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[2].patch.modelOverrides), {
    'claude-haiku-4-5': { reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  })

  // One-click "Use built-in" clears the custom override back to native catalog defaults.
  click('Use built-in')
  assert.equal(byClass('bt-pv-wires').length, 0)
  click('Save')
  await settle()
  assert.equal(calls.save[3].patch.modelOverrides, null)
})

test('built-in google provider preserves host levelsOnly and hides API value wire inputs even when api is empty', async () => {
  const googleDetail = {
    id: 'google', name: 'Google', family: 'pi-ai', declared: false, revision: 1, writable: true, removable: false,
    key: { ref: 'GEMINI_API_KEY', configured: true, writable: true, masked: 'AIza…1234' }, env: [],
    fields: ['baseURL', 'models', 'modelOverrides', 'retryPolicy'],
    displayName: { value: '', placeholder: 'Google' },
    baseURL: { value: '', placeholder: 'https://generativelanguage.googleapis.com/v1beta', env: [] },
    api: { value: '', choices: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] },
    models: {
      user: null,
      overrides: null,
      inherited: [],
      installed: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningLevels: ['low', 'medium', 'high'] },
      ],
      served: [],
      defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] },
      reasoningLevels: ['minimal', 'low', 'medium', 'high'],
      levelsOnly: true,
      listable: false,
    },
    retry: null,
  }
  await open('provider:google', { detail: googleDetail, roster: teamRoster([]) })
  click(byClass('bt-pv-model-main')[0])
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button').map(textOf), ['Minimal', 'Low', 'Medium', 'High'])
  assert.equal(byClass('bt-pv-wires').length, 0)
})

test('batch model add pauses with an inline alert instead of silently dropping models when exceeding maxModels', async () => {
  const detail = relayDetail({
    models: {
      ...relayDetail().models,
      user: [{ id: 'm-1' }],
      served: [],
      maxModels: 3,
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  })
  await open('provider:relay', { detail, roster: teamRoster([]) })
  click('Add')
  const addBtn = () => all(byClass('bt-pv-add')[0]).find(node => node.type === 'button' && textOf(node) === 'Add')
  type(input('Model id'), 'm-2, m-3, m-4')
  click(addBtn())
  assert.equal(all().filter(node => node.props?.role === 'alert').map(textOf).some(text => text.includes('At most 3 models can be kept')), true)
  // User input stays intact so they can trim or adjust without losing text.
  assert.equal(input('Model id').props.value, 'm-2, m-3, m-4')
  assert.equal(byClass('bt-pv-model').length, 1)

  // Editing clears the alert and adding within cap succeeds.
  type(input('Model id'), 'm-2, m-3')
  assert.equal(all().filter(node => node.props?.role === 'alert').length, 0)
  click(addBtn())
  assert.equal(byClass('bt-pv-model').length, 3)
})

test('cold-start built-in catalog overrides: re-enabling after false clears override to restore native levels, and disabling a custom override writes false', async () => {
  let savedOverrides = {
    'claude-haiku-4-5': { reasoningEfforts: false },
    'claude-opus-4-5': { reasoningEfforts: { low: 'low', high: 'high' } },
  }
  const detail = () => ({
    id: 'anthropic', name: 'Anthropic', family: 'pi-ai', declared: false, revision: 1, writable: true, removable: false,
    key: { ref: 'ANTHROPIC_API_KEY', configured: true, writable: true, masked: 'sk-ant-…1234' }, env: [],
    fields: ['baseURL', 'models', 'modelOverrides', 'retryPolicy'],
    displayName: { value: '', placeholder: 'Anthropic' },
    baseURL: { value: '', placeholder: 'https://api.anthropic.com', env: [] },
    api: { value: '', choices: ['openai-completions', 'openai-responses', 'anthropic-messages'] },
    models: {
      user: null,
      overrides: savedOverrides,
      inherited: [],
      // Simulate cold restart: host skipped resolveModelInfo for overridden ids, so info.reasoningEfforts is absent.
      installed: [
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'] },
        { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'] },
      ],
      served: [],
      defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] },
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      levelsOnly: false,
      listable: false,
    },
    retry: null,
  })
  const calls = await open('provider:anthropic', {
    detail: detail(),
    roster: teamRoster([]),
    acts: {
      saveProvider: async (body) => {
        calls.save.push(structuredClone(body))
        if (Object.hasOwn(body.patch ?? {}, 'modelOverrides')) savedOverrides = structuredClone(body.patch.modelOverrides)
        return { ...detail(), revision: ++serial }
      },
    },
  })

  // 1. Cold-start false override -> turning Reasoning ON clears override (does not synthesize low/medium/high) so Save restores native catalog levels.
  click(byClass('bt-pv-model-main')[0])
  const sw = () => all().find(node => node.type === 'button' && node.props.role === 'switch')
  assert.equal(sw().props['aria-checked'], false)
  click(sw())
  assert.equal(sw().props['aria-checked'], true)
  assert.ok(textOf(all().find(node => node.props?.className === 'bt-pv-row-note')).includes('Save to restore the built-in reasoning levels.'))

  // 2. Cold-start custom override -> turning Reasoning OFF writes explicit `false` (never `undefined`, which would resurrect native reasoning).
  click(byClass('bt-pv-model-main')[1])
  assert.equal(sw().props['aria-checked'], true)
  click(sw())
  assert.equal(sw().props['aria-checked'], false)

  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.modelOverrides), {
    'claude-opus-4-5': { reasoningEfforts: false },
  })
})

test('custom Gemini provider switching protocol back to OpenAI restores full reasoning levels and API value inputs', async () => {
  const customGemini = relayDetail({
    api: { value: 'google-generative-ai', choices: ['openai-completions', 'google-generative-ai'] },
    models: {
      ...relayDetail().models,
      user: [{ id: 'gem-1', reasoningEfforts: { low: 'low', high: 'high' } }],
      served: [],
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      levelsOnly: true,
    },
  })
  await open('provider:relay', { detail: customGemini, roster: teamRoster([]) })
  click(byClass('bt-pv-model-main')[0])
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button').map(textOf), ['Minimal', 'Low', 'Medium', 'High'])
  assert.equal(byClass('bt-pv-wires').length, 0)

  // Switch protocol to OpenAI Chat Completions: full 7 levels and API value inputs must return immediately without reload.
  const protoSelect = all().find(node => node.props?.['aria-label'] === 'Protocol')
  protoSelect.props.onChange('openai-completions')
  render()
  assert.deepEqual(all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button').map(textOf), ['Off', 'Minimal', 'Low', 'Medium', 'High', 'Extra high', 'Max'])
  assert.equal(byClass('bt-pv-wires').length, 1)
})

const byAria = label => all().find(node => node.type === 'button' && node.props?.['aria-label'] === label)

test('inline delete button removes a model directly without expanding its row, keeps another open row, and disables on the last model', async () => {
  const calls = await open('provider:relay', { roster: teamRoster([]) })
  // Expand the first row, then delete the second row directly via its inline trash button.
  click(byClass('bt-pv-model-main')[0])
  assert.equal(byClass('bt-pv-form').length, 1)
  click(byAria('Remove manual'))
  assert.deepEqual(byClass('bt-pv-model-main').map(textOf), ['Aa'])
  assert.equal(byClass('bt-pv-form').length, 1, 'deleting another row keeps the expanded row open')
  assert.equal(byAria('Remove A').props.disabled, true, 'last remaining model cannot be deleted')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'a', name: 'A' }] })
})

test('Fetch models stays visible on an empty custom API and validates missing endpoint before requesting', async () => {
  const calls = await open('custom', {
    detail: relayDetail({
      id: '', name: '', isNew: true, removable: false, key: null,
      displayName: { value: '' }, baseURL: { value: '' },
      api: { value: '', choices: ['openai-completions'] },
      models: { ...relayDetail().models, user: [], served: [] },
    }),
  })
  assert.ok(button('Fetch models'), 'Fetch models is immediately visible before entering an endpoint')
  click('Fetch models')
  assert.equal(calls.discover.length, 0)
  assert.match(textOf(tree), /Enter the endpoint first/)
  // Connection Test on an empty endpoint also validates inline instead of calling the host.
  click('Test')
  assert.equal(calls.test.length, 0)
  // Typing an endpoint clears the validation error and enables zero-model connection test.
  type(input('Endpoint'), 'https://gw.example/v1')
  click('Test')
  await settle()
  assert.deepEqual(plain(calls.test), [{ baseURL: 'https://gw.example/v1', api: 'openai-completions', key: '' }])
  assert.match(textOf(byClass('bt-pv-conn-status')[0]), /Connected · 2 models · 120 ms/)
})

test('catalog provider offers built-in model fallback when live fetch fails, and non-listable routes show Choose models', async () => {
  const calls = await open('provider:openrouter', {
    detail: { ...catalogDetail(), models: { ...catalogDetail().models, hasCatalog: true } },
    roster: teamRoster([]),
    acts: {
      providerModels: async (body) => {
        calls.discover.push(body)
        if (body.source === 'remote') throw new Error('HTTP 401: check the API key')
        return [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }]
      },
    },
  })
  click('Fetch models')
  await settle()
  assert.match(textOf(tree), /HTTP 401/)
  click('Choose built-in models')
  await settle()
  assert.deepEqual(plain(calls.discover), [
    { provider: 'openrouter', source: 'remote' },
    { provider: 'openrouter', source: 'catalog' },
  ])
  assert.equal(all().filter(node => node.props?.role === 'option').length, 2)

  // A catalog route without a listable endpoint stays labeled Choose models.
  await open('provider:bedrock', {
    detail: { ...catalogDetail(), id: 'bedrock', name: 'Bedrock', models: { ...catalogDetail().models, listable: false, hasCatalog: true } },
    roster: teamRoster([]),
  })
  assert.ok(button('Choose models'))
  assert.equal(button('Fetch models'), undefined)
})

test('connection Test and per-model Test show latency and dismissible errors, and clear on draft edits or stale replies', async () => {
  let resolveSlow
  const calls = await open('provider:relay', {
    roster: teamRoster([]),
    acts: {
      testProvider: async (body) => {
        calls.test.push(structuredClone(body))
        if (body.model === 'manual') return { ok: false, mode: 'model', model: 'manual', status: 404, code: 'UNKNOWN_MODEL', error: 'HTTP 404: model not found', latencyMs: 95 }
        if (body.baseURL === 'https://slow.example/v1') return await new Promise((resolve) => { resolveSlow = resolve })
        return { ok: true, mode: 'model', model: body.model, latencyMs: 1340 }
      },
    },
  })
  // Connection test probes the first model and syncs its badge onto that row.
  click('Test')
  await settle()
  assert.deepEqual(plain(calls.test[0]), { provider: 'relay', baseURL: 'https://relay.example/v1', api: 'openai-completions', model: 'a' })
  assert.match(textOf(byClass('bt-pv-conn-status')[0]), /Connected · a · 1\.3 s/)
  assert.equal(textOf(byClass('bt-pv-test-badge')[0]), '1.3 s')

  // Per-model test failure shows status badge and dismissible error line.
  click(byAria('Test manual'))
  await settle()
  assert.match(textOf(byClass('bt-pv-model-err')[0]), /HTTP 404: model not found/)
  assert.equal(byClass('bt-pv-test-badge').at(-1).props['data-state'], 'error')
  assert.equal(textOf(byClass('bt-pv-test-badge').at(-1)), '404')
  click(all(byClass('bt-pv-model-err')[0]).find(node => node.type === 'button'))
  assert.equal(byClass('bt-pv-model-err').length, 0)

  // Editing endpoint while a slow test is in flight clears results and drops the stale reply.
  type(input('Endpoint'), 'https://slow.example/v1')
  assert.equal(byClass('bt-pv-conn-status').length, 0)
  click('Test')
  type(input('Endpoint'), 'https://fast.example/v1')
  resolveSlow({ ok: true, mode: 'model', model: 'a', latencyMs: 50 })
  await settle()
  assert.equal(byClass('bt-pv-conn-status').length, 0, 'late response from previous endpoint is dropped')
  assert.equal(formatLatency(85), '85 ms')
  assert.equal(formatLatency(999.6), '1.0 s')
  assert.equal(formatLatency(1250), '1.3 s')
  assert.equal(formatLatency(12400), '12 s')
})

test('AddChooser groups popular providers before More providers and opens built-in presets', async () => {
  const calls = await open('add', {
    acts: {
      providers: async () => ({
        available: true,
        providers: [],
        protocols: ['openai-completions', 'anthropic-messages'],
        addable: [
          { id: 'groq', name: 'Groq' },
          { id: 'modelgo', name: 'ModelGo', preset: true, sponsored: true, popular: 5 },
          { id: 'opencode-go', name: 'opencode-go', popular: 4 },
          { id: 'deepseek', name: 'deepseek', popular: 2 },
          { id: 'openai', name: 'openai', popular: 0 },
          { id: 'openrouter', name: 'openrouter', popular: 1 },
          { id: 'google', name: 'google', popular: 3 },
        ],
      }),
    },
  })
  const headings = byClass('bt-pv-add-heading').map(textOf)
  assert.deepEqual(headings, ['Popular', 'More providers'])
  const popularTiles = all(byClass('bt-pv-grid-popular')[0]).filter(node => node.props?.role === 'listitem')
  assert.deepEqual(popularTiles.map(textOf), ['OpenAI', 'OpenRouter', 'DeepSeek API', 'Google', 'OpenCode Go', 'ModelGoSponsored'])
  click(popularTiles[5])
  assert.deepEqual(calls.opened.at(-1), ['models', 'new:modelgo'])
})

test('ModelGo preset page shows Get API key link, enables Add once a key is entered, and submits preset config', async () => {
  const calls = await open('new:modelgo', {
    detail: {
      id: 'modelgo', name: 'ModelGo', family: 'pi-ai', declared: true, isNew: true, preset: true, sponsored: true,
      keyUrl: 'https://modelgo.ai/?utm_source=dsbot',
      writable: true, removable: false,
      key: { ref: 'MODELGO_API_KEY', configured: false, writable: true }, env: [{ name: 'MODELGO_API_KEY', configured: false }],
      fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
      displayName: { value: 'ModelGo', placeholder: 'ModelGo' },
      baseURL: { value: 'https://api.modelgo.ai/v1', placeholder: 'https://api.modelgo.ai/v1', env: [] },
      api: { value: 'openai-completions', choices: ['openai-completions', 'anthropic-messages'] },
      models: { user: null, overrides: null, inherited: [], installed: [], served: [], defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] }, reasoningLevels: ['off', 'low', 'medium', 'high'], listable: true },
      retry: null,
    },
  })
  const keyLink = all().find(node => node.type === 'a' && node.props?.href === 'https://modelgo.ai/?utm_source=dsbot')
  assert.ok(keyLink)
  assert.equal(keyLink.props.target, '_blank')
  assert.match(keyLink.props.rel, /noopener/)
  assert.equal(button('Add provider').props.disabled, true)
  assert.match(saveBar(), /API key/)

  type(input('API key'), 'mgk_live_abc')
  assert.equal(button('Add provider').props.disabled, false)
  click('Add provider')
  await settle()
  assert.equal(calls.add.length, 1)
  assert.equal(calls.add[0].provider, 'modelgo')
  assert.equal(calls.add[0].key, 'mgk_live_abc')
  assert.equal(calls.add[0].config.baseURL, 'https://api.modelgo.ai/v1')
  assert.equal(calls.add[0].config.api, 'openai-completions')
  assert.equal(calls.add[0].config.displayName, 'ModelGo')
  assert.deepEqual(calls.opened.at(-1), ['models', 'provider:modelgo'])
})

test('ModelGo preset enables Add when key is pre-configured, switches endpoint with protocol, and ignores non-https keyUrl', async () => {
  await open('new:modelgo', {
    detail: {
      id: 'modelgo', name: 'ModelGo', family: 'pi-ai', declared: true, isNew: true, preset: true, sponsored: true,
      keyUrl: 'javascript:alert(1)',
      writable: true, removable: false,
      key: { ref: 'MODELGO_API_KEY', configured: true, writable: false, source: 'env' }, env: [],
      fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
      displayName: { value: 'ModelGo', placeholder: 'ModelGo' },
      baseURL: {
        value: 'https://api.modelgo.ai/v1',
        placeholder: 'https://api.modelgo.ai/v1',
        env: [],
        byApi: { 'openai-completions': 'https://api.modelgo.ai/v1', 'anthropic-messages': 'https://api.modelgo.ai' },
      },
      api: { value: 'openai-completions', choices: ['openai-completions', 'anthropic-messages'] },
      models: { user: null, overrides: null, inherited: [], installed: [], served: [], defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] }, reasoningLevels: ['off', 'low', 'medium', 'high'], listable: true },
      retry: null,
    },
  })
  assert.equal(all().some(node => node.type === 'a' && node.props?.href === 'javascript:alert(1)'), false)
  assert.equal(button('Add provider').props.disabled, false)
  selectMenu('Protocol').props.onChange('anthropic-messages')
  render()
  assert.equal(input('Endpoint').props.value, 'https://api.modelgo.ai')
  selectMenu('Protocol').props.onChange('openai-completions')
  render()
  assert.equal(input('Endpoint').props.value, 'https://api.modelgo.ai/v1')
})

test('AddChooser keeps Popular and More providers unified while filtering by API/Token Plan and CN/Global and searching aliases', async () => {
  const calls = await open('add', {
    acts: {
      providers: async () => ({
        available: true,
        providers: [],
        protocols: ['openai-completions', 'anthropic-messages'],
        addable: [
          { id: 'openai', name: 'OpenAI', tileName: 'OpenAI', billing: 'api', region: 'global', popular: 0 },
          { id: 'openai-chatgpt', name: 'ChatGPT Plan', tileName: 'ChatGPT Plan', auth: 'chatgpt', billing: 'subscription', planLabel: 'subscription', region: 'global', showSub: true, aliases: ['codex', 'gpt-codex'] },
          { id: 'stepfun', name: 'StepFun', tileName: 'StepFun', preset: true, billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['step', '阶跃'] },
          { id: 'stepfun-cn', name: 'StepFun CN', tileName: 'StepFun', preset: true, billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['step', '阶跃', 'cn'] },
          { id: 'stepfun-plan-cn', name: 'StepFun Step Plan CN', tileName: 'StepFun', preset: true, billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['step', '阶跃', 'token plan'] },
          { id: 'xiaomi-token-plan-cn', name: 'Xiaomi MiMo Token Plan CN', tileName: 'Xiaomi MiMo', billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['mimo', '小米'] },
          { id: 'minimax-token-plan', name: 'MiniMax Token Plan', tileName: 'MiniMax', preset: true, billing: 'token-plan', planLabel: 'token-plan', region: 'global', dualRegion: true, showSub: true, aliases: ['minimax'] },
        ],
      }),
    },
  })
  assert.deepEqual(byClass('bt-pv-add-heading').map(textOf), ['Popular', 'More providers'])

  // Filter by Token Plan + CN shows only CN Token Plans.
  click(button('Token Plan'))
  click(button('CN'))
  const cnPlanIds = all().filter(node => node.props?.role === 'listitem').map(node => node.props?.key)
  assert.deepEqual(cnPlanIds, ['stepfun-plan-cn', 'xiaomi-token-plan-cn'])

  // Reset filters and search "codex" -> surfaces ChatGPT Plan and opens new:openai-chatgpt.
  click(button('All'))
  click(button('All regions'))
  type(input('Search providers'), 'codex')
  const matched = all().filter(node => node.props?.role === 'listitem')
  assert.deepEqual(matched.map(node => node.props?.key), ['openai-chatgpt'])
  click(matched[0])
  assert.deepEqual(calls.opened.at(-1), ['models', 'new:openai-chatgpt'])

  // Multi-token search "step cn" finds both CN StepFun variants.
  await open('add', {
    acts: {
      providers: async () => ({
        available: true,
        providers: [],
        protocols: ['openai-completions', 'anthropic-messages'],
        addable: [
          { id: 'stepfun', name: 'StepFun', tileName: 'StepFun', preset: true, billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['step'] },
          { id: 'stepfun-cn', name: 'StepFun CN', tileName: 'StepFun', preset: true, billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['step', 'cn'] },
          { id: 'stepfun-plan-cn', name: 'StepFun Step Plan CN', tileName: 'StepFun', preset: true, billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['step', 'cn'] },
        ],
      }),
    },
  })
  type(input('Search providers'), 'step cn')
  assert.deepEqual(all().filter(node => node.props?.role === 'listitem').map(node => node.props?.key), ['stepfun-cn', 'stepfun-plan-cn'])
})

test('configured presets preserve saved models on edit and ChatGPT Plan redirects after sign-in', async () => {
  await open('provider:stepfun-cn', {
    detail: {
      id: 'stepfun-cn', name: 'StepFun CN', family: 'pi-ai', declared: true, preset: true,
      keyUrl: 'https://platform.stepfun.com/interface-key',
      writable: true, removable: true,
      key: { ref: 'STEPFUN_CN_API_KEY', configured: true, writable: true, masked: '••••1234' },
      env: [],
      fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
      displayName: { value: 'StepFun CN', placeholder: 'StepFun CN' },
      baseURL: { value: 'https://api.stepfun.com/v1', placeholder: 'https://api.stepfun.com/v1', env: [] },
      api: { value: 'openai-completions', choices: ['openai-completions'] },
      models: {
        user: [{ id: 'step-3.5-flash', name: 'Step 3.5 Flash', contextWindow: 262144 }],
        overrides: null, inherited: [], installed: [],
        served: [{ id: 'step-3.5-flash', ref: 'stepfun-cn/step-3.5-flash', name: 'Step 3.5 Flash' }],
        defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] },
        reasoningLevels: ['off', 'low', 'medium', 'high'],
        listable: true,
      },
      retry: null,
    },
  })
  assert.equal(byClass('bt-pv-model-main').length, 1)
  assert.match(textOf(byClass('bt-pv-model-main')[0]), /Step 3\.5 Flash/)

  // Opening new:openai-chatgpt when already connected redirects to provider:openai-chatgpt.
  const calls = await open('new:openai-chatgpt', {
    detail: {
      id: 'openai-chatgpt', name: 'ChatGPT Plan', auth: 'chatgpt', family: 'pi-ai', declared: true,
      writable: true, removable: false, key: null, env: [], fields: ['models', 'retryPolicy'],
      models: { user: [{ id: 'gpt-5.6-sol' }], overrides: null, inherited: [], installed: [], served: [{ id: 'gpt-5.6-sol', ref: 'openai-chatgpt/gpt-5.6-sol', name: 'GPT-5.6 Sol' }], defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] }, reasoningLevels: ['low', 'high'], listable: false },
      retry: null,
    },
  })
  assert.deepEqual(calls.opened.at(-1), ['models', 'provider:openai-chatgpt'])

  // On new:openai-chatgpt (plan setup), SaveBar stays hidden and apply rejects to the plan card on refresh failure.
  await open('new:openai-chatgpt', {
    detail: {
      id: 'openai-chatgpt', name: 'ChatGPT Plan', auth: 'chatgpt', isNew: true,
      writable: true, removable: false, key: null, env: [], fields: [],
      models: { user: null, overrides: null, inherited: [], installed: [], served: [], defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] }, reasoningLevels: [], listable: false },
      retry: null,
    },
    acts: {
      chatgpt: async () => ({ state: 'signed-out' }),
      providers: async () => { throw new Error('refresh failed') },
    },
  })
  const planLeaf = all().find(node => typeof node.type === 'function' && node.type.name === 'ChatGPTSettings')
  assert.ok(planLeaf)
  await assert.rejects(() => planLeaf.props.apply(Promise.reject(new Error('refresh failed'))), /refresh failed/)
  render()
  assert.equal(byClass('bt-pv-savebar').length, 0)
})

test('#4057: the Off level can be cancelled through the real pointer path and the save drops the key for good', async () => {
  // A route whose stored model still carries `off: null` (written by hand or an older
  // build): clicking Off through the full pointerdown/pointerup/click sequence must
  // deselect it once, and the patch must omit the key entirely — never write it back.
  let savedModels = [{ id: 'opus55', reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' } }]
  const detail = () => relayDetail({
    models: {
      ...relayDetail().models,
      user: structuredClone(savedModels),
      reasoningLevels: ['off', 'low', 'medium', 'high'],
    },
  })
  const calls = await open('provider:relay', {
    detail: detail(),
    roster: teamRoster([]),
    acts: {
      saveProvider: async (body) => {
        calls.save.push(structuredClone(body))
        if (body.patch?.models) savedModels = structuredClone(body.patch.models)
        return { ...detail(), revision: calls.revision + 1 }
      },
    },
  })
  click(byClass('bt-pv-model-main')[0])
  const levelsBox = () => byClass('bt-pv-levels')[0]
  const levelButtons = () => all(levelsBox()).filter(node => node.type === 'button')
  const pressed = () => levelButtons().filter(node => node.props['aria-pressed']).map(textOf)
  assert.deepEqual(pressed(), ['Off', 'Low', 'Medium', 'High'])
  const offBtn = () => levelButtons().find(node => textOf(node) === 'Off')
  // Real mouse path: pointerdown applies the toggle, pointerup finishes, the trailing
  // click is suppressed — it must not re-select.
  offBtn().props.onPointerDown({ button: 0, pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])
  levelsBox().props.onPointerUp({ pointerId: 1 })
  render()
  offBtn().props.onClick()
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models), [{ id: 'opus55', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }])

  // Cancelling Off is reversible: a second real click selects it again with the
  // omission wire (`off: null`), and deselecting it yet again drops it.
  offBtn().props.onPointerDown({ button: 0, pointerId: 2, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  levelsBox().props.onPointerUp({ pointerId: 2 })
  render()
  offBtn().props.onClick()
  render()
  assert.deepEqual(pressed(), ['Off', 'Low', 'Medium', 'High'])
  offBtn().props.onPointerDown({ button: 0, pointerId: 3, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  levelsBox().props.onPointerUp({ pointerId: 3 })
  render()
  offBtn().props.onClick()
  render()
  assert.deepEqual(pressed(), ['Low', 'Medium', 'High'])

  // Clearing the Off API-value input keeps the level selected (omission is the valid
  // wire) rather than silently resurrecting or deleting it — the chip alone decides.
  offBtn().props.onPointerDown({ button: 0, pointerId: 4, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  levelsBox().props.onPointerUp({ pointerId: 4 })
  render()
  offBtn().props.onClick()
  render()
  assert.deepEqual(pressed(), ['Off', 'Low', 'Medium', 'High'])
  const wire = all(byClass('bt-pv-wires')[0]).find(node => node.type === 'input' && node.props.placeholder === 'Omit')
  type(wire, 'none')
  type(all(byClass('bt-pv-wires')[0]).find(node => node.type === 'input' && node.props.placeholder === 'Omit'), '')
  assert.deepEqual(pressed(), ['Off', 'Low', 'Medium', 'High'])
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[1].patch.models), [{ id: 'opus55', reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' } }])

  // Off alone can never be the only level: swiping everything else away refuses the
  // commit instead of writing a config DSH rejects.
  const highBtn = levelButtons().find(node => textOf(node) === 'High')
  highBtn.props.onPointerDown({ button: 0, pointerId: 5, pointerType: 'mouse', clientX: 0, clientY: 0, preventDefault() {} })
  render()
  for (const label of ['Medium', 'Low']) {
    levelButtons().find(node => textOf(node) === label).props.onPointerEnter({ pointerId: 5 })
    render()
  }
  levelsBox().props.onPointerUp({ pointerId: 5 })
  render()
  assert.deepEqual(pressed().filter(label => label !== 'Off').length > 0, true)
})
