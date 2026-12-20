import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const bundle = async (contents) => (await build({
  stdin: { contents, resolveDir: plugin },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

// A stand-in React that draws one tree with effects left out.
const react = {
  Component: class {}, createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useCallback: fn => fn, useRef: current => ({ current }), useMemo: make => make(), useId: () => 'id',
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value,
}
const load = (text) => {
  const module = { exports: {} }
  runInNewContext(text, {
    module, exports: module.exports,
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout, Promise,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : new Proxy({}, { get: (_, key) => key })),
  })
  return module.exports
}
const shell = load(await bundle("export * from './src/client/settings-shell.js'"))
const { SettingsDialog } = load(await bundle("export { SettingsDialog } from './src/client/settings.js'"))

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const textOf = node => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join('') : node?.props ? textOf(node.props.children) : '')
const roster = { byId: {}, roomsById: {}, bots: [], rooms: [], models: [], prefs: {} }
const harnessRequire = createRequire(`${plugin}/dev/harness/package.json`)
// The patch files are YAML; DSH's own parser reads them as a profile would.
const { parse } = harnessRequire('yaml')
const packageFile = (name, file) => harnessRequire.resolve(`${name}/package.json`).replace(/package\.json$/, file)

// defineStore as the engine implements it: state starts at init(), every action mutates a
// draft of it, and a mutation that changed the state swaps the snapshot and notifies.
// The mutation logic under test is DSH's own; only this plumbing is a stand-in.
function fakeDefineStore(spec) {
  return {
    create: () => {
      let snapshot = spec.init()
      const listeners = new Set()
      const instance = {
        getSnapshot: () => snapshot,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        actions: {},
      }
      for (const [name, mutate] of Object.entries(spec.actions)) {
        instance.actions[name] = (...args) => {
          const draft = { ...snapshot }
          mutate(draft, ...args)
          if (Object.keys(draft).some(key => draft[key] !== snapshot[key])) {
            snapshot = draft
            for (const listener of [...listeners]) listener()
          }
        }
      }
      return instance
    },
  }
}

// DSH's own settings shell, run as its browser module would: the child slots its
// `sidebar.settings` entry and its General section declare are the ones DS Bot's seat
// must declare in its place, and the seat's registration options carry the store the
// shell publishes for plugins outside the seat.
function dshShellDeclarations() {
  const source = readFileSync(packageFile('@deepseek-ai/dsh-client-ui-settings-general', 'lib/client.js'), 'utf8')
  let factory
  runInNewContext(source, { window: { __ModuleLoader__: { load: (row) => { factory = row.factory } } } })
  const stub = () => new Proxy(function () {}, { get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : stub()), apply: () => stub(), construct: () => stub() })
  const module = factory((name) => {
    if (name === 'react' || name === 'react/jsx-runtime') return react
    if (name === '@deepseek-ai/dsh-client-store' || name === '@deepseek-ai/dsh-client-store/client') {
      // defineStore is real so the shell store behaves; the rest of the package stays a stub.
      return new Proxy({ defineStore: fakeDefineStore }, { get: (target, key) => (key in target ? target[key] : stub()) })
    }
    return stub()
  })
  const children = {}
  let seat
  const ctx = new Proxy({
    slots: {
      inject: (_, fn) => fn(),
      register: (options) => {
        Object.assign(children, options.children ?? {})
        if (options.name === 'sidebar.settings') seat = options
        return () => {}
      },
    },
    effect: fn => fn(),
    remote: { $host: { isLoopback: false } },
    remoteAccess: { whenAccess: (_, fn) => fn() },
    get: () => undefined,
  }, { get: (target, key) => (key in target ? target[key] : stub()) })
  module.apply(ctx)
  return { children, seat }
}

// Slots a newer DSH's shell declares than the oldest DSH DS Bot runs on. Declaring one
// an older shell lacks is harmless: nothing registers into it there.
const NEWER_SLOTS = new Set([
  'settings.section.icon',
  'settings.notice',
  'settings.general.group',
  'settings.general.group.display.item',
  'settings.general.group.interaction.item',
  'settings.general.group.notifications.item',
  'settings.general.group.data.item',
  'settings.general.group.updates.item',
])

// Settings in Agent mode carries DS Bot's own rules only: the DSH page around it keeps its look.
const styles = load(await bundle("export { botOwnCss, SHELL_CSS } from './src/client/styles.js'\nexport { DSH_SHELL_CSS } from './src/client/styles-dsh.js'"))

test('the seat declares every child slot DSH\'s own settings shell declares, alike', () => {
  // Both sides come from their own realms, so the comparison goes through plain data.
  const plain = value => JSON.parse(JSON.stringify(value))
  const ours = plain(shell.SETTINGS_CHILDREN)
  const dsh = plain(dshShellDeclarations().children)
  for (const [name, spec] of Object.entries(dsh)) assert.deepEqual(ours[name], spec, name)
  assert.deepEqual(Object.keys(ours).filter(name => !(name in dsh) && !NEWER_SLOTS.has(name)), [])
  for (const slot of ['settings.notice', 'settings.general.group', ...shell.GENERAL_ITEM_SLOTS]) {
    assert.ok(ours[slot], `SETTINGS_CHILDREN must declare ${slot}`)
  }
})

test('the settings trigger row keeps the host anchor third-party sidebar entries look for (#1238)', () => {
  // A third-party sidebar entry ports itself into DSH's settings trigger row via
  // `[class*="settingsArea"] [class*="triggerRow"]`. `triggerRow` came from
  // ui-settings-general, which DS Bot's bundle patch turns off, so the row DS Bot draws
  // in its place has to keep a class that still contains it or such an entry falls back
  // to its standard place without saying anything.
  assert.match(shell.SETTINGS_ROW_CLASS, /(^|\s)[^\s]*triggerRow[^\s]*(\s|$)/)
  // It stays DS Bot's own row: the class our stylesheet targets is still there and the
  // marker adds no rule of its own.
  assert.match(shell.SETTINGS_ROW_CLASS, /(^|\s)bt-settings-row(\s|$)/)
  assert.doesNotMatch(shell.SETTINGS_SHELL_CSS, /triggerRow/)
  // The row itself uses that class, so the anchor is on the live DOM and not just declared.
  const source = readFileSync(`${plugin}/src/client/settings-shell.js`, 'utf8')
  assert.match(source, /className: SETTINGS_ROW_CLASS/)
  assert.doesNotMatch(source, /className: 'bt-settings-row'/)
})

test('the bundle patch turns off the DSH settings shell row that dsh-web-app mounts', () => {
  const rows = JSON.stringify(parse(readFileSync(packageFile('@deepseek-ai/dsh-web-app', 'cordis.patch.yml'), 'utf8')))
  assert.match(rows, /"id":"ui-settings-general","name":"@deepseek-ai\/dsh-client-ui-settings-general"/)
  const ours = parse(readFileSync(`${plugin}/cordis.patch.yml`, 'utf8'))
  assert.ok(ours.some(row => row.id === 'ui-settings-general' && row.disabled === true))
})

// The public slot contract: child declarations have one owner, duplicate entry
// ids fail, and an injected iterable rolls back and disposes in reverse order.
function settingsInstall({ dsh = false, ready = true } = {}) {
  const declared = new Map(ready ? [['sidebar.settings', {}]] : [])
  const entries = new Map()
  const rows = new Map()
  const versions = new Map()
  const listeners = new Map()
  const waits = new Set()
  const held = []
  const activate = (wait) => {
    if (wait.stopped || wait.active || !declared.has(wait.name)) return
    wait.active = true
    const offs = []
    try {
      const effect = wait.setup()
      if (typeof effect === 'function') offs.push(effect)
      else if (effect) for (const off of effect) offs.push(off)
    } catch (error) {
      for (const off of offs.reverse()) off()
      throw error
    }
    wait.off = () => { for (const off of offs.reverse()) off() }
  }
  const bump = (name) => {
    versions.set(name, (versions.get(name) ?? 0) + 1)
    for (const listener of [...(listeners.get(name) ?? [])]) listener()
  }
  const declare = (name, spec) => {
    declared.set(name, spec)
    for (const wait of waits) activate(wait)
  }
  const slots = {
    register(options, component) {
      const { name, children = {} } = options
      if (!declared.has(name)) throw new Error(`undeclared slot: ${name}`)
      const id = `${name}:${options.id ?? ''}`
      if (entries.has(id)) throw new Error(`duplicate entry: ${id}`)
      for (const child of Object.keys(children)) {
        if (declared.has(child)) throw new Error(`duplicate declaration: ${child}`)
      }
      entries.set(id, component)
      const row = { options, store: options.store, component }
      if (!rows.has(name)) rows.set(name, [])
      rows.get(name).push(row)
      bump(name)
      for (const [child, spec] of Object.entries(children)) declare(child, spec)
      const off = () => {
        if (!entries.has(id)) return
        entries.delete(id)
        const list = rows.get(name)
        if (list) {
          const at = list.indexOf(row)
          if (at !== -1) list.splice(at, 1)
        }
        bump(name)
        for (const child of Object.keys(children)) {
          declared.delete(child)
          for (const wait of waits) {
            if (wait.name === child && wait.active) {
              wait.active = false
              const waitOff = wait.off
              wait.off = undefined
              waitOff?.()
            }
          }
        }
      }
      row.off = off
      return off
    },
    spec: name => declared.get(name),
    entries: name => [...(rows.get(name) ?? [])],
    getVersion: name => versions.get(name) ?? 0,
    subscribe(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name)?.delete(listener)
    },
    inject(name, setup) {
      const wait = { name, setup }
      waits.add(wait)
      activate(wait)
      return () => { wait.stopped = true; wait.off?.(); waits.delete(wait) }
    },
  }
  const dshTrigger = () => null
  const dshSeat = () => null
  if (dsh) {
    slots.register({ name: 'sidebar.settings', children: shell.SETTINGS_CHILDREN }, dshSeat)
    slots.register({ name: 'settings.trigger' }, dshTrigger)
  }
  const ctx = { slots, get: () => undefined, inject: () => ({ dispose() {} }), effect: (fn) => { const off = fn(); return { dispose: off } } }
  // ui and actions mirror the real ones (team-core/actions.js): openSettings writes
  // { page, id }, closeSettings nulls it, both through the same synchronous source.
  const ui = shell.snapshotStore({ settings: null })
  const calls = []
  const actions = {
    openSettings: (page = 'general', id = null) => {
      calls.push(['openSettings', page, id])
      ui.set(state => ({ ...state, settings: { page, id } }))
    },
    closeSettings: () => {
      calls.push(['closeSettings'])
      ui.set(state => (state.settings ? { ...state, settings: null } : state))
    },
  }
  const install = () => shell.installSettingsShell(ctx, {
    face: () => ({}), actions, ui, held: { set: value => held.push(value) },
  })
  return { entries, slots, ui, actions, calls, declared, held, dshTrigger, dshSeat, install, declare }
}

test('an enabled DSH settings shell keeps its trigger and DS Bot installs without a collision (#1245)', () => {
  const rig = settingsInstall({ dsh: true })
  const installed = rig.install()
  assert.equal(rig.entries.get('settings.trigger:'), rig.dshTrigger)
  assert.equal(rig.entries.get('sidebar.settings:'), rig.dshSeat)
  assert.ok(!rig.held.includes(true))
  installed.dispose()
  assert.equal(rig.entries.get('sidebar.settings:'), rig.dshSeat)
  assert.equal(rig.entries.get('settings.trigger:'), rig.dshTrigger)
  for (const name of Object.keys(shell.SETTINGS_CHILDREN)) assert.ok(rig.declared.has(name))
})

test('DS Bot owns its default settings trigger only for its settings seat lifetime', () => {
  const rig = settingsInstall()
  for (let attempt = 0; attempt < 2; attempt++) {
    const installed = rig.install()
    assert.ok(rig.entries.has('sidebar.settings:'))
    assert.ok(rig.entries.has('settings.trigger:'))
    installed.dispose()
    assert.equal(rig.entries.size, 0)
    assert.ok(!rig.declared.has('settings.trigger'))
  }
})

test('the settings trigger waits for the seat and a disposed pending install stays inactive', () => {
  const rig = settingsInstall({ ready: false })
  const first = rig.install()
  first.dispose()
  rig.declare('sidebar.settings', {})
  assert.equal(rig.entries.size, 0)
  const second = rig.install()
  assert.ok(rig.entries.has('settings.trigger:'))
  second.dispose()
  assert.equal(rig.entries.size, 0)
})

test('onboarding skips DSH\'s preview notice and keeps the ledger order', () => {
  const entries = [
    { options: { id: 'deepseek-official', order: 0 } },
    { options: { id: 'welcome-notice', order: -100 } },
    { options: { id: 'late', order: 5 } },
  ]
  assert.deepEqual(shell.stepRows(entries).map(row => row.id), ['deepseek-official', 'late'])
})

test('the coordinator runs first-run steps on a blank main view, and a requested step at any time', () => {
  const steps = [{ id: 'a' }, { id: 'b' }]
  const blank = { phase: 'ready', byId: { s: { retainedBy: { mainView: 1 }, blank: true } } }
  const busy = { phase: 'ready', byId: { s: { retainedBy: { mainView: 1 }, blank: false } } }
  assert.equal(shell.onboardingActive(blank), true)
  assert.equal(shell.onboardingActive(busy), false)
  assert.equal(shell.onboardingActive({ phase: 'loading', byId: {} }), false)
  assert.equal(shell.pickStep({ steps, active: true, completed: new Set(['a']) }).id, 'b')
  assert.equal(shell.pickStep({ steps, active: false, completed: new Set() }), undefined)
  assert.equal(shell.pickStep({ steps, requested: 'a', active: false, completed: new Set(['a']) }).id, 'a')
})

test('a step\'s openSection lands on DS Bot\'s page for that section', () => {
  assert.deepEqual([...shell.settingsPlace('models')], ['models'])
  assert.deepEqual([...shell.settingsPlace('general')], ['general'])
  assert.deepEqual([...shell.settingsPlace('account')], ['account'])
  assert.deepEqual([...shell.settingsPlace('plugins')], ['dsh', 'plugins'])
  assert.deepEqual([...shell.settingsPlace('web-search')], ['web-search'])
  assert.deepEqual([...shell.settingsPlace('engine-diagnostics')], ['plugins', 'diagnostics'])
})

test('sectionOfRoute reads the section a Settings route shows, as the dialog resolves it', () => {
  // Merged sections read as themselves on their canonical DS Bot pages.
  assert.equal(shell.sectionOfRoute('general', null), 'general')
  assert.equal(shell.sectionOfRoute('account', null), 'account')
  assert.equal(shell.sectionOfRoute('web-search', null), 'web-search')
  assert.equal(shell.sectionOfRoute('models', null), 'models')
  // A dsh page reads as its section; pages of DS Bot's own read as no section.
  assert.equal(shell.sectionOfRoute('dsh', 'prompt-enhancer'), 'prompt-enhancer')
  assert.equal(shell.sectionOfRoute('dsh', 'agent-presets:usage'), 'agent-presets')
  assert.equal(shell.sectionOfRoute('plugins', null), undefined)
  assert.equal(shell.sectionOfRoute('plugins', 'browser'), undefined)
  assert.equal(shell.sectionOfRoute('overview', null), undefined)
  assert.equal(shell.sectionOfRoute('bots', 'some-bot'), undefined)
  assert.equal(shell.sectionOfRoute('shortcuts', null), undefined)
  // Merged sections have no dsh page of their own: the dialog falls back to Overview.
  assert.equal(shell.sectionOfRoute('dsh', 'general'), undefined)
  assert.equal(shell.sectionOfRoute('dsh', 'models'), undefined)
  assert.equal(shell.sectionOfRoute('dsh', 'engine-diagnostics'), undefined)
  // Legacy deep links resolve as the dialog does (settings.js).
  assert.equal(shell.sectionOfRoute('dsh', 'account'), 'account')
  assert.equal(shell.sectionOfRoute('dsh', 'web-search'), 'web-search')
  assert.equal(shell.sectionOfRoute('dsh', 'plugins:web-search'), 'web-search')
  assert.equal(shell.sectionOfRoute('plugins', 'dsh:web-search'), 'web-search')
  assert.equal(shell.sectionOfRoute('plugins', 'diagnostics'), 'engine-diagnostics')
  assert.equal(shell.sectionOfRoute('plugins', 'dsh:shell'), 'engine-diagnostics')
  assert.equal(shell.sectionOfRoute('dsh', 'plugins:agent-loop'), 'engine-diagnostics')
  assert.equal(shell.sectionOfRoute('dsh', 'plugins'), 'plugins')
  assert.equal(shell.sectionOfRoute('plugins', 'dsh'), 'plugins')
  assert.equal(shell.sectionOfRoute('plugins', 'plugins'), undefined)
  // When registered sections are supplied, fallbacks mirror SettingsDialog (settings.js):
  // without standalone web-search, the DeepSeek Services route stays inside Engine plugins;
  // an unregistered third-party or promoted section falls back to Overview (undefined).
  const withoutWebSearch = new Set(['plugins', 'account'])
  assert.equal(shell.sectionOfRoute('dsh', 'plugins:web-search', withoutWebSearch), 'plugins')
  assert.equal(shell.sectionOfRoute('plugins', 'dsh:web-search', withoutWebSearch), 'plugins')
  assert.equal(shell.sectionOfRoute('dsh', 'web-search', withoutWebSearch), undefined)
  assert.equal(shell.sectionOfRoute('web-search', null, withoutWebSearch), undefined)
  assert.equal(shell.sectionOfRoute('dsh', 'plugins:shell', withoutWebSearch), 'plugins')
  assert.equal(shell.sectionOfRoute('plugins', 'dsh:shell', withoutWebSearch), 'plugins')
  assert.equal(shell.sectionOfRoute('plugins', 'diagnostics', withoutWebSearch), undefined)
  assert.equal(shell.sectionOfRoute('dsh', 'prompt-enhancer', withoutWebSearch), undefined)
  assert.equal(shell.sectionOfRoute('dsh', 'account', new Set(['plugins'])), undefined)
  assert.equal(shell.sectionOfRoute('account', null, new Set(['plugins'])), undefined)
  const withWebSearch = new Set(['plugins', 'web-search', 'prompt-enhancer'])
  assert.equal(shell.sectionOfRoute('dsh', 'plugins:web-search', withWebSearch), 'web-search')
  assert.equal(shell.sectionOfRoute('plugins', 'dsh:web-search', withWebSearch), 'web-search')
  assert.equal(shell.sectionOfRoute('dsh', 'prompt-enhancer', withWebSearch), 'prompt-enhancer')
})

// Snapshot objects come from the shell's realm, so deep equality copies them here.
const snap = value => ({ ...value })

const DEFAULT_SECTIONS = ['account', 'general', 'models', 'plugins', 'web-search', 'engine-diagnostics', 'prompt-enhancer', 'agent-presets']

// A rig with the seat installed, as a plugin outside the seat sees it.
function seatRig(sectionIds = DEFAULT_SECTIONS) {
  const rig = settingsInstall()
  const installed = rig.install()
  const seats = rig.slots.entries('sidebar.settings')
  assert.equal(seats.length, 1)
  const store = seats[0].store
  const offs = new Map()
  const registerSection = (id) => {
    const off = rig.slots.register({ name: 'settings.section', id }, () => null)
    offs.set(id, off)
    return off
  }
  const unregisterSection = (id) => {
    offs.get(id)?.()
    offs.delete(id)
  }
  for (const id of sectionIds) registerSection(id)
  return { ...rig, installed, store, registerSection, unregisterSection }
}

test('DSH\'s own shell publishes a working shell store on the seat, and DS Bot\'s seat matches its contract (#2637)', () => {
  // The reference contract, extracted from the real dsh-client-ui-settings-general bundle:
  // a `store` on the seat options whose create() hands the one live shell instance.
  const { seat } = dshShellDeclarations()
  assert.ok(seat !== undefined, 'the real shell registers the sidebar.settings seat')
  assert.equal(typeof seat.store?.create, 'function')
  const instance = seat.store.create()
  assert.equal(seat.store.create(), instance, 'create() hands the one shell instance')
  for (const name of ['getSnapshot', 'subscribe']) assert.equal(typeof instance[name], 'function', name)
  for (const name of ['open', 'close', 'select', 'openSection']) assert.equal(typeof instance.actions[name], 'function', name)
  assert.deepEqual(snap(instance.getSnapshot()), { open: false, activeId: undefined })
  instance.actions.open()
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: undefined })
  instance.actions.select('plugins')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'plugins' })
  instance.actions.openSection('general')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'general' })
  instance.actions.close()
  assert.deepEqual(snap(instance.getSnapshot()), { open: false, activeId: undefined })
  // The store DS Bot publishes on the same seat offers the same instance shape.
  const { store, installed } = seatRig()
  assert.equal(typeof store?.create, 'function')
  const ours = store.create()
  assert.equal(store.create(), ours, 'create() hands the one shell instance')
  for (const name of ['getSnapshot', 'subscribe']) assert.equal(typeof ours[name], 'function', name)
  for (const name of ['open', 'close', 'select', 'openSection']) assert.equal(typeof ours.actions[name], 'function', name)
  assert.deepEqual(snap(ours.getSnapshot()), { open: false, activeId: undefined })
  installed.dispose()
})

test('openSection deep-links into a plugin section, a merged page, and is a no-op already there', () => {
  const { store, ui, calls, installed } = seatRig()
  const instance = store.create()
  // A third-party plugin reaches its own section: the dialog opens on the dsh page.
  instance.actions.openSection('prompt-enhancer')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'dsh', id: 'prompt-enhancer' })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  // Merged sections land on DS Bot's page for them.
  instance.actions.openSection('general')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'general', id: null })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'general' })
  instance.actions.openSection('account')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'account', id: null })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'account' })
  instance.actions.openSection('web-search')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'web-search', id: null })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'web-search' })
  instance.actions.openSection('plugins')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'dsh', id: 'plugins' })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'plugins' })
  // Already there, the action writes nothing again.
  calls.length = 0
  instance.actions.openSection('plugins')
  assert.equal(calls.length, 0)
  installed.dispose()
})

test('open raises the dialog on the selection a closed select staged, else on Overview', () => {
  const { store, ui, installed } = seatRig()
  const instance = store.create()
  // Nothing staged: open lands on Overview, which is no section.
  instance.actions.open()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: undefined })
  instance.actions.close()
  assert.deepEqual(snap(instance.getSnapshot()), { open: false, activeId: undefined })
  // A select while the dialog is closed draws nothing and stages the section
  // (mirroring createSettingsShellStore where select updates activeId while open stays false).
  instance.actions.select('agent-presets')
  assert.equal(ui.getSnapshot().settings, null)
  assert.deepEqual(snap(instance.getSnapshot()), { open: false, activeId: 'agent-presets' })
  // Closing while closed clears the staged selection too.
  instance.actions.close()
  assert.deepEqual(snap(instance.getSnapshot()), { open: false, activeId: undefined })
  instance.actions.select('agent-presets')
  instance.actions.open()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'dsh', id: 'agent-presets' })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'agent-presets' })
  // Closing clears the selection: the next open returns to Overview.
  instance.actions.close()
  instance.actions.open()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null })
  installed.dispose()
})

test('select on an open dialog switches the section without reopening; empty ids are ignored', () => {
  const { store, ui, calls, installed } = seatRig()
  const instance = store.create()
  instance.actions.openSection('general')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'general', id: null })
  instance.actions.select('prompt-enhancer')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'dsh', id: 'prompt-enhancer' })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  // Defensive: an empty or non-string id drives nothing, closed or open.
  calls.length = 0
  instance.actions.select('')
  instance.actions.select(null)
  instance.actions.openSection('')
  instance.actions.openSection(undefined)
  instance.actions.close()
  instance.actions.openSection('')
  instance.actions.select(undefined)
  assert.deepEqual(calls, [['closeSettings']])
  assert.equal(ui.getSnapshot().settings, null)
  installed.dispose()
})

test('the snapshot follows the dialog wherever it moves, with a stable reference between changes', () => {
  const { store, ui, installed } = seatRig()
  const instance = store.create()
  let notified = 0
  const off = instance.subscribe(() => { notified += 1 })
  const first = instance.getSnapshot()
  // Unrelated ui churn leaves the snapshot identical: same reference, no notification.
  ui.set(state => ({ ...state, toast: 'hi' }))
  assert.equal(instance.getSnapshot(), first)
  assert.equal(notified, 0)
  // The user opens Settings by its own trigger.
  ui.set(state => ({ ...state, settings: { page: 'general', id: null } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'general' })
  assert.ok(instance.getSnapshot() !== first)
  assert.equal(notified, 1)
  // ... moves to a plugin section and to pages of DS Bot's own.
  ui.set(state => ({ ...state, settings: { page: 'dsh', id: 'prompt-enhancer' } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  ui.set(state => ({ ...state, settings: { page: 'bots', id: 'some-bot' } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: undefined })
  // A legacy deep link reads as the section the dialog shows.
  ui.set(state => ({ ...state, settings: { page: 'plugins', id: 'dsh' } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'plugins' })
  ui.set(state => ({ ...state, settings: { page: 'dsh', id: 'account' } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'account' })
  // ... and closes it: the selection leaves with the dialog.
  ui.set(state => ({ ...state, settings: null }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: false, activeId: undefined })
  assert.equal(notified, 6)
  off()
  ui.set(state => ({ ...state, settings: { page: 'general', id: null } }))
  assert.equal(notified, 6, 'an unsubscribed listener hears nothing')
  installed.dispose()
})

test('disposing the seat unsubscribes the store and its actions go inert with it', () => {
  const rig = settingsInstall()
  const installed = rig.install()
  const offSection = rig.slots.register({ name: 'settings.section', id: 'prompt-enhancer' }, () => null)
  const store = rig.slots.entries('sidebar.settings')[0].store
  const instance = store.create()
  let notified = 0
  instance.subscribe(() => { notified += 1 })
  installed.dispose()
  offSection()
  rig.ui.set(state => ({ ...state, settings: { page: 'general', id: null } }))
  assert.equal(notified, 0, 'disposed: no ui or section subscription survives')
  const snapshot = instance.getSnapshot()
  instance.actions.openSection('prompt-enhancer')
  instance.actions.open()
  assert.equal(rig.ui.getSnapshot().settings.page, 'general', 'disposed actions drive nothing')
  assert.equal(instance.getSnapshot(), snapshot)
})

test('a throwing third-party subscriber does not break later subscribers or the ui source', () => {
  const { store, ui, installed } = seatRig()
  const instance = store.create()
  let after = 0
  let uiAfter = 0
  instance.subscribe(() => { throw new Error('plugin listener boom') })
  instance.subscribe(() => { after += 1 })
  ui.subscribe(() => { uiAfter += 1 })
  instance.actions.openSection('prompt-enhancer')
  assert.equal(after, 1)
  assert.equal(uiAfter, 1)
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  installed.dispose()
})

test('a fresh install after a dispose publishes a live store again', () => {
  const rig = settingsInstall()
  rig.install().dispose()
  const installed = rig.install()
  rig.slots.register({ name: 'settings.section', id: 'prompt-enhancer' }, () => null)
  const store = rig.slots.entries('sidebar.settings')[0].store
  const instance = store.create()
  instance.actions.openSection('prompt-enhancer')
  assert.deepEqual(rig.ui.getSnapshot().settings, { page: 'dsh', id: 'prompt-enhancer' })
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  installed.dispose()
})

test('the mirror tracks live settings.section registrations for fallback routes and third-party removals', () => {
  const { store, ui, installed, registerSection, unregisterSection } = seatRig(['plugins', 'prompt-enhancer'])
  const instance = store.create()
  const seen = []
  instance.subscribe(() => { seen.push(snap(instance.getSnapshot())) })

  // Without standalone web-search, the DeepSeek Services route opens Engine plugins.
  ui.set(state => ({ ...state, settings: { page: 'dsh', id: 'plugins:web-search' } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'plugins' })
  ui.set(state => ({ ...state, settings: { page: 'plugins', id: 'dsh:web-search' } }))
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'plugins' })
  assert.equal(seen.length, 1, 'same activeId across both fallback routes emits once')

  // Registering standalone web-search promotes the open route live and notifies subscribers.
  registerSection('web-search')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'web-search' })
  assert.equal(seen.length, 2)

  // Unregistering web-search falls back to plugins live.
  unregisterSection('web-search')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'plugins' })
  assert.equal(seen.length, 3)

  // Active third-party section: unregistering it makes SettingsDialog fall back to Overview (undefined).
  instance.actions.openSection('prompt-enhancer')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  unregisterSection('prompt-enhancer')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: undefined })
  assert.equal(seen.length, 5)

  // Re-registering restores the activeId live.
  registerSection('prompt-enhancer')
  assert.deepEqual(snap(instance.getSnapshot()), { open: true, activeId: 'prompt-enhancer' })
  assert.equal(seen.length, 6)

  installed.dispose()
})

test('the Desktop update carrier feeds the status, and one action runs at a time', async () => {
  let push
  let opened = 0
  const source = shell.desktopUpdateSource({
    subscribe: (fn) => { push = fn; return () => {} },
    status: () => Promise.resolve({ phase: 'available', version: '0.3.0' }),
    open: () => { opened += 1; return new Promise(() => {}) },
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(source.store.getSnapshot().presentation.phase, 'available')
  assert.equal(shell.updateCopy(source.store.getSnapshot()).label, 'New version')
  source.open()
  source.open()
  assert.equal(opened, 1)
  push({ phase: 'downloading', percent: 40, version: '0.3.0' })
  assert.equal(shell.updateCopy(source.store.getSnapshot()).label, '40%')
  source.dispose()
  assert.equal(shell.desktopUpdateSource(undefined).store.getSnapshot().presentation, undefined)
})

test('the settings file action shows only when the Host has a document to open', async () => {
  let view = { view: { hasDocument: true }, error: null }
  const describe = { getSnapshot: () => view, subscribe: () => () => {}, ensure: async () => {} }
  const ready = shell.documentSource(describe, async () => ({ ok: false, error: { message: 'no editor' } }))
  await ready.load()
  assert.equal(ready.store.getSnapshot().status, 'ready')
  await ready.open()
  assert.equal(ready.store.getSnapshot().error, 'no editor')
  view = { view: { hasDocument: false }, error: null }
  const none = shell.documentSource(describe, async () => ({ ok: true }))
  await none.load()
  assert.equal(none.store.getSnapshot().status, 'unavailable')
})

// The dialog with DSH's ledger: renderSlot answers with a marker naming what it drew.
function dialog({ page = 'general', id = null, sections, items = [], actions = {}, preferences } = {}) {
  const calls = []
  const drawn = []
  const dsh = {
    sections: sections ?? [{ id: 'account', order: -10, label: 'Account' }, { id: 'general', order: 0, label: 'General' }, { id: 'models', order: 10, label: 'Models' }, { id: 'plugins', order: 15, label: 'Plugins' }, { id: 'agent-presets', order: 20, label: 'Agent presets' }],
    items,
    preferences,
    renderSlot: (name, owner, opts) => { drawn.push([name, opts?.only ?? null]); return { type: 'slot', props: { name, only: opts?.only ?? null } } },
  }
  const all = { closeSettings: () => calls.push('close'), openSettings: (...args) => calls.push(args), providers: () => {}, ...actions }
  const tree = SettingsDialog({ page, id, roster, actions: all, useUpdate: pick => pick({}), dsh })
  return { tree, calls, drawn }
}
const navLabels = tree => walk(walk(tree, node => node.type === 'nav')[0], node => node.type === 'button').map(textOf)

test('one Settings: DS Bot\'s grouped pages (with Account promoted), then DSH\'s, then About DS Bot; no Harness settings', () => {
  const labels = navLabels(dialog().tree)
  assert.ok(!labels.includes('Harness settings'))
  assert.deepEqual(labels.slice(0, 3), ['Overview', 'Account', 'General'])
  assert.deepEqual(labels.slice(-2), ['Agent presets', 'About DS Bot'])
  assert.equal(labels.filter(label => label === 'Account').length, 1)
  assert.equal(labels.filter(label => label === 'General').length, 1)
  assert.equal(labels.filter(label => label === 'Models').length, 1)
  assert.equal(labels.filter(label => label === 'Plugins').length, 1)
  assert.equal(labels[0], 'Overview')
})

test('Account opens directly from the top-level rail and via legacy dsh/account route', () => {
  const nav = dialog()
  walk(nav.tree, node => node.type === 'button' && textOf(node) === 'Account')[0].props.onClick()
  assert.deepEqual(nav.calls, [['account']])
  const direct = dialog({ page: 'account' })
  assert.ok(direct.drawn.some(([name, only]) => name === 'settings.section' && only === 'account'))
  assert.equal(textOf(walk(direct.tree, node => node.type === 'h2')[0]), 'Account')
  const legacy = dialog({ page: 'dsh', id: 'account' })
  assert.ok(legacy.drawn.some(([name, only]) => name === 'settings.section' && only === 'account'))
  assert.equal(textOf(walk(legacy.tree, node => node.type === 'h2')[0]), 'Account')
})

test('a DSH page opens in the dialog and draws that section', () => {
  const nav = dialog()
  walk(nav.tree, node => node.type === 'button' && textOf(node) === 'Agent presets')[0].props.onClick()
  assert.deepEqual(nav.calls, [['dsh', 'agent-presets']])
  const page = dialog({ page: 'dsh', id: 'agent-presets' })
  assert.ok(page.drawn.some(([name, only]) => name === 'settings.section' && only === 'agent-presets'))
  assert.equal(textOf(walk(page.tree, node => node.type === 'h2')[0]), 'Agent presets')
})

test('a DSH page that left the ledger falls back to Overview', () => {
  const { tree, drawn } = dialog({ page: 'dsh', id: 'gone' })
  assert.equal(textOf(walk(tree, node => node.type === 'h2')[0]), 'Overview')
  assert.ok(!drawn.some(([name]) => name === 'settings.section'))
})

test('a model provider opens one level into Models, with a way back; DS Bot edits it, not DSH\'s page', () => {
  for (const route of ['provider:relay', 'new:openrouter', 'custom', 'add']) {
    const page = dialog({ page: 'models', id: route })
    const [editor] = walk(page.tree, node => typeof node.type === 'function' && node.type.name === 'ProviderPage')
    assert.equal(editor?.props.route, route)
    assert.ok(!page.drawn.some(([name, only]) => name === 'settings.section' && only === 'models'))
    const [back] = walk(page.tree, node => node.type === 'button' && node.props['aria-label'] === 'Back to models')
    back.props.onClick()
    assert.deepEqual(page.calls, [['models']])
  }
  // The old Advanced settings link lands on the providers list.
  const legacy = dialog({ page: 'models', id: 'advanced' })
  assert.ok(walk(legacy.tree, node => typeof node.type === 'function' && node.type.name === 'ProvidersPage').length > 0)
  assert.ok(!legacy.drawn.some(([name, only]) => name === 'settings.section' && only === 'models'))
})

test('DSH\'s Plugins page is Plugins → Engine plugins, with a way back', () => {
  const page = dialog({ page: 'plugins', id: 'dsh' })
  assert.ok(page.drawn.some(([name, only]) => name === 'settings.section' && only === 'plugins'))
  const [back] = walk(page.tree, node => node.type === 'button' && node.props['aria-label'] === 'Back to Plugins')
  back.props.onClick()
  assert.deepEqual(page.calls, [['plugins']])
  // Legacy deep links `('dsh', 'plugins')` from scheduling & onboarding also land on Engine plugins.
  const legacy = dialog({ page: 'dsh', id: 'plugins' })
  assert.ok(legacy.drawn.some(([name, only]) => name === 'settings.section' && only === 'plugins'))
})

test('DSH\'s General rows join Appearance (look), New Bots (permission), Basics (language), and Advanced (rest)', () => {
  const items = [{ id: 'permission', order: -20 }, { id: 'language', order: 0 }, { id: 'appearance', order: 10 }, { id: 'font-size', order: 11 }, { id: 'developer-tools', order: 15 }]
  const [appearance] = walk(dialog({ page: 'appearance', items }).tree, node => typeof node.type === 'function' && node.type.name === 'AppearancePage')
  const only = node => walk(node, item => item.type === 'slot').map(item => item.props.only)
  // In DSH, light or dark and the font size stay DSH's own rows, now on the Appearance page.
  assert.equal(appearance.props.ownWindow, false)
  assert.equal(appearance.props.dshRows.map(row => row.props['data-item']).join(), 'appearance,font-size')

  const [general] = walk(dialog({ page: 'general', items }).tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const generalSections = general.type({ ...general.props, openAdvanced: true }).filter(Boolean)
  assert.deepEqual(only(generalSections.find(node => node.props.key === 'new-bots')), ['permission'])
  assert.deepEqual(only(generalSections.find(node => node.props.key === 'basics')), ['language'])
  assert.deepEqual(only(generalSections.find(node => node.props.key === 'more')), ['developer-tools'])
})

test('DS Bot draws known General selectors, while unrelated DSH rows keep their public slots', () => {
  const ids = ['language', 'transcript-view', 'link-opening', 'composer-enter', 'performance-usage', 'permission']
  const { tree, drawn } = dialog({ items: [...ids, 'another-plugin'].map(id => ({ id })), preferences: {} })
  const [general] = walk(tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const sections = general.type({ ...general.props, openAdvanced: true })
  const drawnIds = walk(sections, node => typeof node.type === 'function' && node.type.name === 'SettingsPreferences').map(node => node.props.id)
  assert.deepEqual([...drawnIds].sort(), [...ids].sort())
  assert.ok(drawn.some(([name, only]) => name === 'settings.general.item' && only === 'another-plugin'))
  assert.ok(!drawn.some(([name, only]) => name === 'settings.general.item' && ids.includes(only)))
})

test('header actions from DSH and plugins sit beside the title', () => {
  assert.ok(dialog().drawn.some(([name]) => name === 'settings.action'))
})

test('General settings puts the Classic Agent mode switch at top level (outside Advanced)', () => {
  const calls = []
  const tree = SettingsDialog({
    page: 'general', id: null, roster, useUpdate: pick => pick({}),
    actions: { closeSettings() {}, openSettings() {}, setSurface: mode => calls.push(mode) },
  })
  const [general] = walk(tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const [row] = walk(general.type({ ...general.props, openAdvanced: false }), node => node.props?.label === 'Classic Agent mode')
  assert.ok(row !== undefined, 'Classic Agent mode must be visible without expanding Advanced')
  const [button] = walk(row, node => node.type === 'button' && textOf(node) === 'Switch')
  button.props.onClick()
  assert.deepEqual(calls, ['agent'])
})

// The seat is `single`: DSH draws only the lowest-priority entry, and an entry whose
// component crashed is set aside. A registration that succeeds is not a shell on screen.
const fakeSlots = () => {
  const registered = []
  return {
    registered,
    inject: (_, fn) => { const off = fn(); return () => off?.() },
    register: (options, component) => { const row = { options, component }; registered.push(row); return () => registered.splice(registered.indexOf(row), 1) },
    entries: () => [], getVersion: () => 0, subscribe: () => () => {},
  }
}
const installShell = (held) => {
  const slots = fakeSlots()
  const ctx = { slots, get: () => undefined, inject: () => ({ dispose() {} }), effect: (fn) => { const off = fn(); return { dispose: off } } }
  const ui = shell.snapshotStore({ settings: null })
  const actions = {
    openSettings: (page = 'general', id = null) => ui.set(state => ({ ...state, settings: { page, id } })),
    closeSettings() { ui.set(state => (state.settings ? { ...state, settings: null } : state)) },
  }
  const installed = shell.installSettingsShell(ctx, { face: () => ({ actions: {}, hooks: {} }), actions, ui, held })
  return { slots, installed }
}
const heldSource = () => {
  let value = false
  return { getSnapshot: () => value, set: (next) => { value = next } }
}

test('a seat registration that DSH does not draw leaves DS Bot\'s own Settings dialog on', () => {
  const held = heldSource()
  const { slots, installed } = installShell(held)
  assert.ok(slots.registered.some(row => row.options.name === 'sidebar.settings'))
  // Another entry holds the seat at a lower priority, so SettingsShell never mounts.
  assert.equal(held.getSnapshot(), false)
  installed.dispose()
  assert.equal(held.getSnapshot(), false)
})

// SettingsShell drawn with its layout effects run, as React runs them on mount and
// unmount.
const mounted = async () => {
  const effects = []
  const recording = { ...react, useLayoutEffect: (fn) => effects.push(fn), useEffect() {} }
  const module = { exports: {} }
  runInNewContext(await bundle("export * from './src/client/settings-shell.js'"), {
    module, exports: module.exports,
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout, Promise,
    require: name => (name === 'react' ? recording : name === 'react-dom' ? { createPortal: node => node } : new Proxy({}, { get: (_, key) => key })),
  })
  const shellModule = module.exports
  const pick = value => fn => fn(value)
  const props = (holdSeat) => ({
    wide: true, renderSlot: () => null, actions: { closeSettings() {}, openSettings() {} },
    useUi: pick({ settings: null }), useRoster: pick(roster), useUpdate: pick({}), useSessions: pick({}),
    useSections: pick([]), useGeneralItems: pick([]), useOnboardingSteps: pick([]), useOnboardingRequest: pick(undefined),
    useConnectionState: pick('connected'), useDesktopUpdate: pick({}), useSettingsShortcut: pick(undefined),
    reconnect() {}, openDesktopUpdate() {}, openOnboarding() {}, finishOnboarding() {}, holdSeat,
  })
  // Each render returns the cleanups of the layout effects it ran, like one mount.
  const mount = (holdSeat) => {
    effects.length = 0
    shellModule.SettingsShell(props(holdSeat))
    return effects.splice(0).map(fn => fn()).filter(cleanup => typeof cleanup === 'function')
  }
  return { shellModule, mount }
}

test('DS Bot holds the seat only while SettingsShell is on screen', async () => {
  const { shellModule, mount } = await mounted()
  const held = heldSource()
  const seat = shellModule.seatHold(held)
  const cleanups = mount(seat.hold)
  assert.equal(held.getSnapshot(), true)
  for (const cleanup of cleanups) cleanup()
  assert.equal(held.getSnapshot(), false)
})

test('a remount that overlaps the old shell keeps the seat held until the last one leaves', async () => {
  const { shellModule, mount } = await mounted()
  const held = heldSource()
  const seat = shellModule.seatHold(held)
  const first = mount(seat.hold)
  const second = mount(seat.hold)
  for (const cleanup of first) cleanup()
  assert.equal(held.getSnapshot(), true)
  for (const cleanup of second) cleanup()
  assert.equal(held.getSnapshot(), false)
  // A release that runs twice does not take another mount's hold with it.
  const third = mount(seat.hold)
  for (const cleanup of first) cleanup()
  assert.equal(held.getSnapshot(), true)
  for (const cleanup of third) cleanup()
  assert.equal(held.getSnapshot(), false)
})

test('the installer hands SettingsShell the hold through the seat\'s face', () => {
  const held = heldSource()
  const { slots, installed } = installShell(held)
  const seat = slots.registered.find(row => row.options.name === 'sidebar.settings')
  const release = seat.options.inject().holdSeat()
  assert.equal(held.getSnapshot(), true)
  release()
  assert.equal(held.getSnapshot(), false)
  installed.dispose()
})

test('settings slot icons take precedence over legacy plugin nav decorators', () => {
  assert.match(styles.SHELL_CSS, /\.bt-settings-item:has\(>\.bt-settings-icon\)::before\{content:none!important\}/)
  assert.match(
    styles.DSH_SHELL_CSS,
    /\.bt-settings-icon>\[data-slot="settings\.section\.icon"\]>svg,\.bt-settings-icon>\[data-slot="settings\.section\.icon"\]>\[data-slot-item\]>svg\{display:block!important\}/,
  )
})

test('the Agent-mode sheet keeps DS Bot\'s own rules and drops the shell overrides', () => {
  const css = `body{--bt-ink:#111;-webkit-tap-highlight-color:transparent}
[class*="_footArea"]{display:grid}
.bt-row,[class*="_trigger"] span{color:red}
@media (max-width:600px){.bt-a{gap:2px}[class*="_x"]{gap:0}}
@keyframes bt-spin{to{rotate:1turn}}
body[data-bt-motion=lively] .bt-mark{animation:none}`
  const own = styles.botOwnCss(css)
  assert.match(own, /^body\{--bt-ink:#111\}$/m)
  assert.doesNotMatch(own, /class\*=|tap-highlight/)
  assert.match(own, /^\.bt-row\{color:red\}$/m)
  assert.match(own, /@media \(max-width:600px\)\{\.bt-a\{gap:2px\}\n\}/)
  assert.match(own, /@keyframes bt-spin/)
  assert.match(own, /body\[data-bt-motion=lively\] \.bt-mark\{animation:none\}/)
  const shellOwn = styles.botOwnCss(styles.SHELL_CSS)
  assert.doesNotMatch(shellOwn, /class\*=/)
  assert.match(shellOwn, /\.bt-settings-nav\{/)
  assert.match(shellOwn, /body\[data-ds-dark-theme\]\{--bt-im-telegram:/)
})

test('in Agent mode, General offers the way back to Bot mode', () => {
  const calls = []
  const tree = SettingsDialog({
    page: 'general', id: null, roster, useUpdate: pick => pick({}),
    actions: { closeSettings() {}, openSettings() {}, surfaceMode: () => 'agent', setSurface: mode => calls.push(mode) },
  })
  const [general] = walk(tree, node => typeof node.type === 'function' && node.type.name === 'GeneralPage')
  const [row] = walk(general.type(general.props), node => node.props?.label === 'Bot mode')
  walk(row, node => node.type === 'button' && textOf(node) === 'Switch')[0].props.onClick()
  assert.deepEqual(calls, ['bot'])
})

test('notifications and developer-tools survive 0.2.2 Bot->Agent mode switch and 0.3.0 late Agent-mode slot declaration', () => {
  const makeRig = ({ ready }) => {
    const rig = settingsInstall({ ready })
    const configForms = {
      developerTools: { enabled: shell.snapshotStore(false), setEnabled: async () => {} },
      get: () => shell.snapshotStore({ value: { enabled: false } }),
    }
    const disposers = []
    const ctx = {
      slots: rig.slots,
      get: () => undefined,
      inject: (deps, fn) => {
        if (deps.includes('configForms') && deps.length === 1) {
          const scope = { configForms, effect: (ef) => { const off = ef(); disposers.push(off); return off } }
          fn(scope)
        }
        return { dispose: () => { while (disposers.length) disposers.pop()?.() } }
      },
      effect: (fn) => { const off = fn(); return { dispose: off } },
    }
    const installed = shell.installSettingsShell(ctx, {
      face: () => ({}), actions: rig.actions, ui: rig.ui, held: { set: () => {} },
    })
    return { ...rig, installed }
  }

  // Case 1: DSH 0.2.2 starts in Bot mode (SETTINGS_CHILDREN declares grouped slots, so slots.spec() sees them),
  // then switches to native Agent mode where 0.2.2 only declares `settings.general.item`.
  const r022 = makeRig({ ready: true })
  assert.ok(r022.slots.spec('settings.general.group.notifications.item'), 'Bot mode declares 0.3.0 group slots')
  assert.ok(r022.entries.has('settings.general.group.notifications.item:notifications'))
  assert.ok(r022.entries.has('settings.general.item:notifications'))
  assert.ok(r022.entries.has('settings.general.group.display.item:developer-tools'))
  assert.ok(r022.entries.has('settings.general.item:developer-tools'))
  // DS Bot shell ledger deduplicates both rows to one entry per id (preferring the grouped slot).
  const seatEntry = r022.slots.entries('sidebar.settings')[0]
  const deduped = seatEntry.options.inject().hooks.generalItems.getSnapshot()
  assert.deepEqual(Array.from(deduped, row => `${row.id}@${row.slot}`), [
    'notifications@settings.general.group.notifications.item',
    'developer-tools@settings.general.group.display.item',
  ])
  // Unmount DS Bot's seat (simulating switch to 0.2.2 native Agent shell): all SETTINGS_CHILDREN
  // and previously mounted rows tear down cleanly, then 0.2.2 declares only `settings.general.item`
  // and both notifications and developer-tools re-mount once on the legacy slot.
  seatEntry.off()
  assert.equal(r022.entries.has('settings.general.group.notifications.item:notifications'), false)
  assert.equal(r022.entries.has('settings.general.item:notifications'), false)
  assert.equal(r022.entries.has('settings.general.group.display.item:developer-tools'), false)
  assert.equal(r022.entries.has('settings.general.item:developer-tools'), false)
  r022.declare('settings.general.item', { kind: 'list', scope: 'root' })
  assert.deepEqual(
    r022.slots.entries('settings.general.item').map(entry => entry.options.id).sort(),
    ['developer-tools', 'notifications'],
    '0.2.2 native Agent shell re-mounts both notifications and developer-tools once on settings.general.item',
  )
  assert.equal(r022.entries.has('settings.general.group.notifications.item:notifications'), false)
  assert.equal(r022.entries.has('settings.general.group.display.item:developer-tools'), false)
  r022.installed.dispose()

  // Case 2: DSH 0.3.0 starts in Agent mode BEFORE ui-settings-general declares group slots (slots.spec() is initially undefined).
  const r030 = makeRig({ ready: false })
  assert.equal(r030.slots.spec('settings.general.group.notifications.item'), undefined)
  r030.declare('settings.general.group.notifications.item', { kind: 'list', scope: 'root' })
  r030.declare('settings.general.group.display.item', { kind: 'list', scope: 'root' })
  assert.ok(r030.entries.has('settings.general.group.notifications.item:notifications'), '0.3.0 late declaration mounts notifications')
  assert.ok(r030.entries.has('settings.general.group.display.item:developer-tools'), '0.3.0 late declaration mounts developer-tools')
  assert.equal(r030.entries.has('settings.general.item:notifications'), false, '0.3.0 host without legacy slot does not mount duplicate')
  r030.installed.dispose()
})
