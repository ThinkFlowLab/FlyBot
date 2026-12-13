import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { consumeEarlierPages, peekEarlierPage, peekEarlierPages, primeEarlierPages } from '../src/client/earlier-cache.js'

let instance = null
const slot = () => instance.slots[instance.cursor++] ??= {}
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial) {
    const own = instance
    const entry = slot()
    if (!('value' in entry)) entry.value = typeof initial === 'function' ? initial() : initial
    return [entry.value, (next) => {
      const value = typeof next === 'function' ? next(entry.value) : next
      if (Object.is(value, entry.value)) return
      entry.value = value
      own.update()
    }]
  },
  useRef(initial) {
    const entry = slot()
    entry.ref ??= { current: initial }
    return entry.ref
  },
  useEffect(run, deps) {
    const entry = slot()
    if (entry.deps && deps && deps.every((dep, index) => Object.is(dep, entry.deps[index]))) return
    entry.deps = deps
    instance.effects.push(() => { entry.cleanup?.(); entry.cleanup = run() })
  },
  useMemo: make => make(),
  useCallback: fn => fn,
  createContext: (value) => { const ctx = { value }; ctx.Provider = ({ children }) => children; return ctx },
  useContext: ctx => ctx.value,
  useSyncExternalStore: (_sub, get) => get(),
}
react.useLayoutEffect = react.useEffect

function mount(Component, firstProps) {
  const self = {
    props: firstProps, slots: [], cursor: 0, effects: [], tree: null, busy: false, again: false,
    update() {
      if (self.busy) { self.again = true; return }
      self.busy = true
      do {
        self.again = false
        instance = self
        self.cursor = 0
        self.effects = []
        try { self.tree = Component(self.props) } finally { instance = null }
        assert.equal(self.cursor, self.hookCount ??= self.cursor, 'hook count changed between renders')
        for (const effect of self.effects) effect()
      } while (self.again)
      self.busy = false
    },
  }
  self.update()
  return {
    get tree() { return self.tree },
    rerender(props) { self.props = props; self.update() },
    unmount() { for (const entry of self.slots) entry?.cleanup?.() },
  }
}

const listeners = []
let fetchResponses = {}
const sandbox = {
  window: {
    innerWidth: 1024, innerHeight: 768,
    addEventListener: (name, fn, capture) => listeners.push({ name, fn, capture }),
    removeEventListener: (name, fn) => { const at = listeners.findIndex(entry => entry.name === name && entry.fn === fn); if (at >= 0) listeners.splice(at, 1) },
    matchMedia: () => ({ matches: false }),
  },
  document: { activeElement: null, body: {} },
  navigator: { clipboard: { writeText: async () => {} } },
  fetch: async (url) => {
    const key = String(url).split('/').pop()
    const payload = fetchResponses[key] ?? { detected: [], profiles: [], custom: [] }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload }
  },
  setTimeout, clearTimeout, btoa, unescape, encodeURIComponent,
}

const bundle = await build({
  stdin: {
    contents: `
      export * from './src/shared/agent-routes.js'
      export * from './src/client/agent-cards.js'
      export * from './src/client/model-menu.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const mod = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  ...sandbox,
  module: mod, exports: mod.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
})
const {
  botEngineOf, engineOfRef, isEngineSwitch,
  localAgentModelsFor, mergeLocalAgents, filterLocalAgents,
  LocalAgentMenuList, EngineSwitchConfirm, AGENT_CARDS_CSS,
  ModelMenu, MODEL_CSS, engineSwitchPatch,
} = mod.exports

const renderTree = (tree) => {
  if (!tree || typeof tree !== 'object') return tree
  if (typeof tree.type === 'function') {
    const prev = instance
    instance = { slots: [], cursor: 0, effects: [], update() {} }
    try { return renderTree(tree.type(tree.props)) } finally { instance = prev }
  }
  return { ...tree, children: (tree.children ?? []).map(renderTree) }
}

const nodes = (tree, match) => {
  if (!tree || typeof tree !== 'object') return []
  return [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))]
}
const settle = () => new Promise(done => setTimeout(done, 15))
const plain = value => JSON.parse(JSON.stringify(value))

test('engineOfRef, botEngineOf and isEngineSwitch distinguish same-engine vs cross-engine picks', () => {
  assert.equal(engineOfRef('ds/chat'), undefined)
  assert.equal(engineOfRef('local-claude-code/claude-sonnet-4-5'), 'local-claude-code')
  assert.equal(engineOfRef('local-claude-code@work/default'), 'local-claude-code@work')
  assert.equal(engineOfRef('local-acp-custom/default'), 'local-acp-custom')

  const modelBot = { id: 'b1', name: 'Writer', model: 'ds/chat' }
  const unsetBot = { id: 'b2', name: 'Fresh' }
  const claudeBot = { id: 'b3', name: 'Coder', model: 'local-claude-code/default', engine: 'local-claude-code' }
  const workProfileBot = { id: 'b4', name: 'Work', model: 'local-claude-code@work/default', engine: 'local-claude-code@work' }

  assert.equal(botEngineOf(modelBot), undefined)
  assert.equal(botEngineOf(unsetBot), undefined)
  assert.equal(botEngineOf(claudeBot), 'local-claude-code')
  assert.equal(botEngineOf(workProfileBot), 'local-claude-code@work')

  // Same engine: no switch
  assert.equal(isEngineSwitch(modelBot, 'openai/gpt-5'), false)
  assert.equal(isEngineSwitch(unsetBot, 'ds/chat'), false)
  assert.equal(isEngineSwitch(claudeBot, 'local-claude-code/claude-opus-4-6'), false)
  assert.equal(isEngineSwitch(workProfileBot, 'local-claude-code@work/claude-sonnet-4-5'), false)

  // Cross engine: switch required
  assert.equal(isEngineSwitch(modelBot, 'local-claude-code/default'), true)
  assert.equal(isEngineSwitch(unsetBot, 'local-codex-cli/default'), true)
  assert.equal(isEngineSwitch(claudeBot, 'ds/chat'), true)
  assert.equal(isEngineSwitch(claudeBot, 'local-codex-cli/default'), true)
  assert.equal(isEngineSwitch(claudeBot, 'local-claude-code@work/default'), true)
  assert.equal(isEngineSwitch(modelBot, ''), false)
  assert.equal(isEngineSwitch(modelBot, null), false)
})

test('localAgentModelsFor, mergeLocalAgents and filterLocalAgents support fallback defaults and search', () => {
  const agents = [
    { route: 'local-claude-code', name: 'Claude Code', signedIn: true },
    { route: 'local-codex-cli', name: 'Codex', signedIn: false, signIn: 'codex login' },
  ]
  const rosterModels = [
    { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' },
    { ref: 'local-claude-code/default', id: 'default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
    { ref: 'local-claude-code/claude-opus-4-6', id: 'claude-opus-4-6', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Opus 4.6' },
  ]

  // Codex has no entries in rosterModels yet: falls back to CLI default so user can pick immediately.
  assert.deepEqual(plain(localAgentModelsFor(rosterModels, agents[1]).map(m => m.ref)), ['local-codex-cli/default'])
  assert.deepEqual(plain(localAgentModelsFor(rosterModels, agents[0]).map(m => m.ref)), [
    'local-claude-code/default',
    'local-claude-code/claude-opus-4-6',
  ])

  // mergeLocalAgents keeps current CLI visible even while discovery has not returned yet.
  const merged = mergeLocalAgents([], rosterModels, 'local-gemini-cli')
  assert.deepEqual(plain(merged.map(a => a.route)), ['local-claude-code', 'local-gemini-cli'])

  // Query matching CLI name keeps all models of that CLI; query matching one model keeps only that model.
  assert.deepEqual(plain(filterLocalAgents(agents, rosterModels, 'claude').map(g => g.models.map(m => m.ref))), [
    ['local-claude-code/default', 'local-claude-code/claude-opus-4-6'],
  ])
  assert.deepEqual(plain(filterLocalAgents(agents, rosterModels, 'opus').map(g => g.models.map(m => m.ref))), [
    ['local-claude-code/claude-opus-4-6'],
  ])
  assert.deepEqual(plain(filterLocalAgents(agents, rosterModels, 'nonexistent')), [])
})

test('InlineModelMenu with allowEngineSwitch handles same-engine direct save and cross-engine inline confirmation', async () => {
  fetchResponses = {
    'local-agents': {
      detected: [
        { route: 'local-claude-code', name: 'Claude Code', signedIn: true },
        { route: 'local-codex-cli', name: 'Codex', signedIn: false, signIn: 'codex login' },
      ],
      profiles: [],
      custom: [],
    },
  }
  const updates = []
  const probed = []
  const roster = {
    ready: true,
    defaultModel: 'ds/chat',
    rooms: [{ id: 'r1', members: ['writer'] }],
    models: [
      { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' },
      { ref: 'ds/reasoner', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Reasoner' },
      { ref: 'local-claude-code/default', id: 'default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
      { ref: 'local-claude-code/claude-sonnet-4-5', id: 'claude-sonnet-4-5', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Sonnet 4.5' },
    ],
  }
  const bot = { id: 'writer', name: 'Writer', model: 'ds/chat', capabilities: ['github'] }
  const actions = {
    updateBot: (id, patch) => { updates.push([id, patch]); return Promise.resolve(true) },
    agentModels: (route) => { probed.push(route); return Promise.resolve() },
    refreshModels: () => {},
    openSettings: () => {},
  }
  const props = { bot, roster, actions, run: p => p, wide: true, inline: true, allowEngineSwitch: true }
  const el = ModelMenu(props)
  const view = mount(el.type, el.props)

  // Open menu: defaults to Models tab for a model Bot.
  const trigger = () => nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0]
  trigger().props.onClick()
  const segButtons = () => nodes(view.tree, n => n.type === 'button' && (n.children.includes('Models') || n.children.includes('Local agents')))
  assert.equal(segButtons().find(b => b.children.includes('Models')).props['aria-pressed'], true)
  assert.equal(segButtons().find(b => b.children.includes('Local agents')).props['aria-pressed'], false)

  // Picking another built-in model saves immediately without confirmation.
  const rows = nodes(view.tree, n => n.type?.name === 'ModelRows')[0]
  rows.props.onPick('ds/reasoner')
  assert.equal(JSON.stringify(updates), JSON.stringify([['writer', { model: 'ds/reasoner' }]]))
  assert.equal(nodes(view.tree, n => n.type === EngineSwitchConfirm).length, 0)

  // Reopen and switch to Local agents tab.
  trigger().props.onClick()
  segButtons().find(b => b.children.includes('Local agents')).props.onClick()
  await settle()

  const localList = nodes(view.tree, n => n.type === LocalAgentMenuList)[0]
  assert.ok(localList, 'renders LocalAgentMenuList on Local agents tab')
  // Expanding Claude Code probes its models.
  localList.props.onExpand('local-claude-code')
  assert.deepEqual(probed, ['local-claude-code'])

  // Picking Claude Sonnet 4.5 stages confirmation instead of writing immediately.
  localList.props.onPick('local-claude-code/claude-sonnet-4-5', { agent: fetchResponses['local-agents'].detected[0] })
  assert.equal(updates.length, 1)
  const confirm = () => nodes(view.tree, n => n.type === EngineSwitchConfirm)[0]
  assert.ok(confirm(), 'opens EngineSwitchConfirm for cross-engine pick')
  assert.equal(confirm().props.target, 'local-claude-code/claude-sonnet-4-5')

  // Verify EngineSwitchConfirm renders target summary and notes.
  const confirmTree = renderTree(confirm())
  const confirmText = JSON.stringify(confirmTree)
  assert.match(confirmText, /Claude Code · Claude Sonnet 4\.5/)
  assert.match(confirmText, /1 group chats/)
  assert.match(confirmText, /shared MCP servers and skills/)

  // Cancelling clears staged switch without saving.
  confirm().props.onCancel()
  assert.equal(confirm(), undefined)
  assert.equal(updates.length, 1)

  // Stage again and confirm: sends changeEngine: true and clears effort.
  trigger().props.onClick()
  segButtons().find(b => b.children.includes('Local agents')).props.onClick()
  nodes(view.tree, n => n.type === LocalAgentMenuList)[0].props.onPick('local-claude-code/claude-sonnet-4-5', { agent: fetchResponses['local-agents'].detected[0] })
  confirm().props.onConfirm()
  await settle()
  assert.equal(updates.length, 2)
  assert.deepEqual(plain(updates[1]), ['writer', plain(engineSwitchPatch(bot, 'local-claude-code/claude-sonnet-4-5'))])
  assert.equal(updates[1][1].changeEngine, true)
  assert.equal(updates[1][1].effort, null)
  assert.equal(confirm(), undefined)

  // Switching to another Bot clears any staged confirmation.
  trigger().props.onClick()
  segButtons().find(b => b.children.includes('Local agents')).props.onClick()
  nodes(view.tree, n => n.type === LocalAgentMenuList)[0].props.onPick('local-codex-cli/default', { agent: fetchResponses['local-agents'].detected[1] })
  assert.ok(confirm())
  view.rerender({ ...props, bot: { id: 'other', name: 'Other', model: 'ds/chat' } })
  assert.equal(confirm(), undefined)
  view.unmount()
})

test('CLI Bot switches same-CLI models directly and stages confirmation when returning to built-in models', () => {
  const updates = []
  const staged = []
  const roster = {
    ready: true,
    models: [
      { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' },
      { ref: 'local-claude-code/default', id: 'default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
      { ref: 'local-claude-code/claude-opus-4-6', id: 'claude-opus-4-6', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Claude Opus 4.6' },
    ],
  }
  const bot = { id: 'coder', name: 'Coder', model: 'local-claude-code/default', engine: 'local-claude-code' }
  const el = ModelMenu({
    bot, roster,
    actions: { updateBot: (id, patch) => { updates.push([id, patch]); return Promise.resolve(true) }, agentModels: () => {}, refreshModels: () => {} },
    run: p => p,
    allowEngineSwitch: true,
    onStageEngineSwitch: next => staged.push(next),
  })
  const view = mount(el.type, el.props)
  const trigger = nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0]
  trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 200, right: 420, width: 220, top: 200, bottom: 234 }) }
  // Trigger shows CLI logo for a local-agent Bot.
  assert.equal(nodes(trigger, n => n.props.className === 'bt-model-cli-logo').length, 1)

  trigger.props.onClick()
  const localList = nodes(view.tree, n => n.type === LocalAgentMenuList)[0]
  assert.ok(localList, 'CLI Bot opens directly on the Local agents tab')
  // Same CLI model pick saves directly and clears staged state.
  localList.props.onPick('local-claude-code/claude-opus-4-6', { agent: { route: 'local-claude-code', name: 'Claude Code' } })
  assert.deepEqual(plain(updates), [['coder', { model: 'local-claude-code/claude-opus-4-6' }]])
  assert.deepEqual(plain(staged), [null])

  // Reopen, switch to Models tab, pick built-in model -> stages cross-engine confirmation.
  trigger.props.onClick()
  const modelsTab = nodes(view.tree, n => n.type === 'button' && n.children.includes('Models'))[0]
  modelsTab.props.onClick()
  nodes(view.tree, n => n.type?.name === 'ModelRows')[0].props.onPick('ds/chat')
  assert.equal(updates.length, 1)
  assert.deepEqual(plain(staged.at(-1)), { target: 'ds/chat' })
  view.unmount()
})

test('earlier-cache stores multi-page preloads for same-Bot rollovers, consumes one-shot, and bounds entries', () => {
  primeEarlierPages('s-roll-1', [
    { page: { items: [{ kind: 'user', text: 'p1' }], cursor: { part: 0 }, startedAt: 200 }, cursorUsed: undefined },
    { page: { items: [{ kind: 'bot', texts: ['p0'] }], cursor: undefined, startedAt: 100 }, cursorUsed: { part: 0 } },
  ])
  const entries = peekEarlierPages('s-roll-1')
  assert.equal(entries?.length, 2)
  assert.equal(peekEarlierPage('s-roll-1')?.startedAt, 200)
  consumeEarlierPages('s-roll-1')
  assert.equal(peekEarlierPages('s-roll-1'), null, 'consumeEarlierPages removes one-shot preloaded snapshot')
  primeEarlierPages('s-roll-2', [{ page: { items: [], cursor: undefined }, cursorUsed: undefined }])
  for (let i = 0; i < 10; i += 1) {
    primeEarlierPages(`s-evict-${i}`, [{ page: { items: [], cursor: undefined }, cursorUsed: undefined }])
  }
  assert.equal(peekEarlierPages('s-roll-2'), null, 'LRU evicts oldest preloaded rollover entries')
  assert.ok(peekEarlierPages('s-evict-9'))
})

test('LocalAgentMenuList keeps hook order stable across loading, empty, auto-expanded single CLI, and no-match search', () => {
  const expanded = []
  const baseProps = {
    rosterModels: [],
    current: 'ds/chat',
    currentEngine: undefined,
    query: '',
    opening: 1,
    readingRoute: '',
    onExpand: route => expanded.push(route),
    onPick: () => {},
    refresh: () => {},
  }
  const view = mount(LocalAgentMenuList, { ...baseProps, agents: [], known: false, scanning: true })
  view.rerender({ ...baseProps, agents: [], known: true, scanning: false })
  view.rerender({
    ...baseProps,
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
  })
  assert.deepEqual(expanded, ['local-codex-cli'], 'auto-expanded single CLI group probes its models')
  view.rerender({
    ...baseProps,
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
    query: 'non-existent-cli',
  })
  view.rerender({
    ...baseProps,
    agents: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true }],
    known: true,
    scanning: false,
    query: '',
  })
  view.unmount()
})

test('EngineSwitchConfirm keeps origin/dev default card layout and scopes integrated compact layout to the right drawer', () => {
  const roster = {
    rooms: [],
    models: [
      { ref: 'local-antigravity/gemini-4-neon', id: 'gemini-4-neon', provider: 'local-antigravity', providerName: 'Antigravity', name: 'Gemini 4 Neon' },
    ],
  }
  // Default (global Settings modal & Details Overview): preserves origin/dev 22px logo beside .bt-runmode-heading.
  const defaultTree = renderTree(EngineSwitchConfirm({
    bot: { id: 'b1', name: '安卓APP负责人', model: 'keepai/muse' },
    roster,
    target: 'local-antigravity/gemini-4-neon',
    agent: { route: 'local-antigravity', name: 'Antigravity' },
    onConfirm: () => {},
    onCancel: () => {},
  }))
  const defaultHead = nodes(defaultTree, n => n.props.className === 'bt-runmode-head')[0]
  assert.equal(defaultHead.children.some(c => typeof c?.props?.className === 'string' && c.props.className.includes('bt-runmode-logo')), true, 'default EngineSwitchConfirm keeps logo beside heading')
  assert.equal(nodes(defaultHead, n => n.props.className === 'bt-runmode-heading').length, 1, 'default EngineSwitchConfirm keeps .bt-runmode-heading wrapper')

  // Drawer compact mode: places 16px logo inside target row so narrow headings span full card width.
  const drawerTree = renderTree(EngineSwitchConfirm({
    bot: { id: 'b1', name: '安卓APP负责人', model: 'keepai/muse' },
    roster,
    target: 'local-antigravity/gemini-4-neon',
    agent: { route: 'local-antigravity', name: 'Antigravity' },
    compact: true,
    onConfirm: () => {},
    onCancel: () => {},
  }))
  const drawerHead = nodes(drawerTree, n => n.props.className === 'bt-runmode-head')[0]
  const drawerTitle = nodes(drawerHead, n => n.props.className === 'bt-runmode-title')[0]
  const drawerTarget = nodes(drawerHead, n => n.props.className === 'bt-runmode-target')[0]
  assert.ok(drawerTitle, 'compact mode renders full-width title directly under head')
  assert.ok(drawerTarget, 'compact mode renders target line under title')
  assert.equal(drawerHead.children.some(c => typeof c?.props?.className === 'string' && c.props.className.includes('bt-runmode-logo')), false, 'compact mode logo is not a sibling of the title')
  assert.equal(nodes(drawerTarget, n => typeof n.props.className === 'string' && n.props.className.includes('bt-runmode-logo')).length, 1, 'compact local target renders 16px logo inside target row')
  assert.match(JSON.stringify(drawerTarget), /Antigravity · Gemini 4 Neon/)

  // Built-in target omits the CLI logo cleanly in compact mode too.
  const builtInTree = renderTree(EngineSwitchConfirm({
    bot: { id: 'b2', name: 'Coder', model: 'local-antigravity/gemini-4-neon', engine: 'local-antigravity' },
    roster: { rooms: [], models: [{ ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'DeepSeek Chat' }] },
    target: 'ds/chat',
    compact: true,
    onConfirm: () => {},
    onCancel: () => {},
  }))
  assert.equal(nodes(builtInTree, n => typeof n.props.className === 'string' && n.props.className.includes('bt-runmode-logo')).length, 0)

  // Base .bt-runmode / .bt-runmode-confirm and MODEL_CSS stay identical to origin/dev for global Settings & Overview.
  assert.match(AGENT_CARDS_CSS, /\.bt-runmode\{display:flex;flex-direction:column;gap:12px;padding:0 12px 12px\}/)
  assert.match(AGENT_CARDS_CSS, /\.bt-runmode-confirm\{display:flex;flex-direction:column;align-items:stretch;gap:8px;padding:12px;border:1px solid var\(--bt-line\);border-radius:12px;background:var\(--bt-hover\)\}/)
  assert.match(MODEL_CSS, /\.bt-model-confirm\{padding-top:8px\}/)
  // Drawer-scoped integrated band CSS applies strictly under .bt-runmode-drawer.
  assert.match(AGENT_CARDS_CSS, /\.bt-runmode\.bt-runmode-drawer\{gap:0;padding:0\}/)
  assert.match(AGENT_CARDS_CSS, /\.bt-runmode-drawer>\.bt-runmode-confirm\{gap:10px;padding:14px 16px 16px;border:0;border-radius:0;/)
})
