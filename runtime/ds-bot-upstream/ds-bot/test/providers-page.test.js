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
      "export { modelRows, parseCapacity, formatCapacity, shortCapacity } from './src/client/model-editor.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

// Components this test opens up; the rest (menus, avatars, ChatGPT sign-in) stay leaves.
const OPEN = new Set([
  'ProviderPage', 'ProvidersPage', 'ProviderRow', 'AddChooser', 'ProviderEditor', 'Hero', 'Field', 'KeyField', 'SaveBar', 'Skeleton', 'Logo',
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

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
  setTimeout: () => 0, clearTimeout() {}, structuredClone,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { ProviderPage, ProvidersPage, fallbacksFor, modelRows, parseCapacity, formatCapacity, shortCapacity } = module.exports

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
  const calls = { save: [], add: [], detail: [], discover: [], remove: [], opened: [], revision }
  const actions = {
    providers: async () => ({ available: true, providers: [], addable: [{ id: 'openrouter', name: 'OpenRouter' }], protocols: ['openai-completions'] }),
    providerDetail: async (id, options) => { calls.detail.push([id, options]); return typeof detail === 'function' ? detail() : structuredClone(detail) },
    saveProvider: async (body) => { calls.save.push(structuredClone(body)); return structuredClone(typeof detail === 'function' ? detail() : detail) },
    addProvider: async (body) => { calls.add.push(structuredClone(body)); return {} },
    providerModels: async (body) => { calls.discover.push(body); return [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', contextWindow: 32000 }] },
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
  assert.deepEqual(byClass('bt-pv-levels')[0] && all(byClass('bt-pv-levels')[0]).filter(node => node.type === 'button' && node.props['aria-pressed']).map(textOf), ['Off', 'Low', 'Medium', 'High'])
  click('Off')
  type(all(byClass('bt-pv-wires')[0]).find(node => node.type === 'input'), 'deep')
  click('Save')
  await settle()
  assert.deepEqual(plain(calls.save[0].patch.models[0]), { id: 'a', name: 'A', reasoningEfforts: { low: 'deep', medium: 'medium', high: 'high' } })
})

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
  assert.deepEqual(plain(calls.save[0].patch.models), [{ id: 'a', name: 'A' }, { id: 'c' }, { id: 'manual' }])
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
  assert.deepEqual(plain(calls.save[0].patch.models), [{ id: 'manual' }, { id: 'b', name: 'B', contextWindow: 32000 }])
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
  assert.deepEqual(plain(calls.add), [{ custom: true, provider: 'my-gw', name: '', baseURL: 'http://127.0.0.1:9/v1', api: 'openai-completions', key: 'sk-1', models: [{ id: 'm1' }] }])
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
  const calls = await open('provider:openrouter', { detail: catalogDetail(), roster: teamRoster([]), acts: { providerModels: async () => [{ id: 'x' }, { id: 'z' }] } })
  click('Choose models')
  await settle()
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
  assert.deepEqual(plain(calls.save[0].patch), { models: [{ id: 'base-a', name: 'Base A' }, { id: 'c' }] })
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
