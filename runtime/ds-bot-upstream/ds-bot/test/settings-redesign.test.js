import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: join(repoRoot, 'ds-bot') },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

function makeStatefulReact() {
  const states = new Map()
  const effects = new Map()
  const prevDeps = new Map()
  const activeCleanups = new Map()
  let activePath = ''
  let hookIdx = 0

  const nextSlot = () => {
    const key = `${activePath}#${hookIdx++}`
    return key
  }

  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  const React = {
    Fragment: Symbol('Fragment'),
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(patch) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    },
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      const set = (next) => {
        const prev = states.get(key)
        states.set(key, typeof next === 'function' ? next(prev) : next)
      }
      return [states.get(key), set]
    },
    useRef(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn) {
      const key = nextSlot()
      const val = fn()
      states.set(key, val)
      return val
    },
    useCallback(fn) { return fn },
    useId() { return 'bt-id' },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useEffect(fn, deps) {
      const key = nextSlot()
      effects.set(key, { fn, deps })
    },
    useLayoutEffect(fn, deps) {
      const key = nextSlot()
      effects.set(key, { fn, deps })
    },
  }

  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`))
    if (!node || typeof node !== 'object') return node
    if (node.type === React.Fragment) return expand(node.children, `${path}.F`)
    if (typeof node.type === 'function') {
      const name = node.type.name || 'Fn'
      const compPath = `${path}/${name}:${node.props?.key ?? ''}`
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const inst = new node.type({ ...node.props, children: node.children })
        return expand(inst.render(), compPath)
      }
      activePath = compPath
      hookIdx = 0
      const out = node.type({ ...node.props, children: node.children })
      return expand(out, compPath)
    }
    return { ...node, children: expand(node.children ?? [], `${path}.${node.type}`) }
  }

  const runEffects = () => {
    for (const [key, cleanup] of [...activeCleanups.entries()]) {
      if (!effects.has(key)) {
        cleanup()
        activeCleanups.delete(key)
        prevDeps.delete(key)
      }
    }
    for (const [key, { fn, deps }] of effects.entries()) {
      if (!depsChanged(prevDeps.get(key), deps)) continue
      activeCleanups.get(key)?.()
      prevDeps.set(key, deps)
      const cleanup = fn()
      if (typeof cleanup === 'function') activeCleanups.set(key, cleanup)
      else activeCleanups.delete(key)
    }
    effects.clear()
  }

  return {
    React,
    render(el) {
      effects.clear()
      const tree = expand(el)
      runEffects()
      return tree
    },
    unmount() {
      for (const c of activeCleanups.values()) c()
      activeCleanups.clear()
      prevDeps.clear()
      states.clear()
      effects.clear()
    },
  }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

const iconStub = () => null
const primitivesStub = {
  IconAgentPresetOutlineMedium: iconStub,
  IconArchiveOutlineMedium: iconStub,
  IconPersonalizationOutlineMedium: iconStub,
  IconSettingsOutlineMedium: iconStub,
  IconUserOutlineMedium: iconStub,
  MarkdownText: () => null,
  FishLogo: () => null,
  writeClipboard: async () => true,
  UserMessageContent: () => null,
}

const baseRoster = {
  bots: [{ id: 'chief', name: 'Chief' }, { id: 'writer', name: 'Writer' }],
  rooms: [{ id: 'r1', name: 'Design', members: ['chief', 'writer'], admin: 'chief' }],
  byId: { chief: { id: 'chief', name: 'Chief' }, writer: { id: 'writer', name: 'Writer' } },
  roomsById: { r1: { id: 'r1', name: 'Design', members: ['chief', 'writer'], admin: 'chief' } },
  mainBotIds: ['chief'],
  models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek' }],
  prefs: { theme: 'deepseek' },
  connectors: { connectors: [], mail: { accounts: [] } },
  im: { connections: [], platforms: [] },
  imStatus: {},
  phone: { on: false, status: 'off', server: '', phones: [], pairing: null },
  computer: { enabled: false },
  secrets: [],
  secretStore: { mode: 'plaintext' },
}

const withGlobals = async (fn) => {
  const origWin = globalThis.window
  const origDoc = globalThis.document
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  const listeners = new Set()
  globalThis.window = {
    addEventListener(type, listener) { if (type === 'keydown') listeners.add(listener) },
    removeEventListener(type, listener) { if (type === 'keydown') listeners.delete(listener) },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1280,
    innerHeight: 800,
  }
  globalThis.document = {
    body: { dataset: {}, hasAttribute: () => false },
    documentElement: { addEventListener() {}, removeEventListener() {} },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  try {
    return await fn(listeners)
  } finally {
    globalThis.window = origWin
    globalThis.document = origDoc
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
  }
}

test('General settings use the effective review state and protect unavailable or read-only profiles', async () => {
  const code = await loadBundle("export { GeneralPage } from './src/client/settings.js'; export { searchHits } from './src/client/settings-palette.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { GeneralPage, searchHits } = mod.exports
    const saves = []
    const actions = { folders: async () => null, setPrefs: patch => saves.push(patch) }
    const render = roster => harness.render(harness.React.createElement(GeneralPage, { roster, actions, run: result => result, openAdvanced: 1 }))
    const switchOf = tree => findAll(tree, n => n.props.role === 'switch' && n.props['aria-label'] === 'Automatic memory review')[0]
    const learningSwitchOf = tree => findAll(tree, n => n.props.role === 'switch' && n.props['aria-label'] === 'Automatic skill & AGENTS.md suggestions')[0]
    const modelOf = tree => findAll(tree, n => n.type === 'button' && n.props['aria-label']?.startsWith('Automatic memory review model:'))[0]
    const roster = { ...baseRoster, defaultModel: baseRoster.models[0].ref, memoryReviewAvailable: true, memoryReview: true, learningAvailable: true, learningEnabled: true }

    let tree = render(roster)
    assert.equal(switchOf(tree).props['aria-checked'], true)
    assert.equal(learningSwitchOf(tree).props['aria-checked'], true)
    assert.equal(modelOf(tree).props['aria-label'], 'Automatic memory review model: Use Bot model')
    assert.match(textOf(tree), /sends conversation excerpts and relevant saved memory entries/)
    switchOf(tree).props.onClick()
    learningSwitchOf(tree).props.onClick()
    tree = render({ ...roster, memoryReview: false, learningEnabled: false, prefs: { ...roster.prefs, memoryReviewModel: roster.defaultModel } })
    assert.equal(switchOf(tree).props['aria-checked'], false)
    assert.equal(learningSwitchOf(tree).props['aria-checked'], false)
    assert.equal(modelOf(tree).props['aria-label'], 'Automatic memory review model: DeepSeek Chat')
    switchOf(tree).props.onClick()
    learningSwitchOf(tree).props.onClick()
    assert.deepEqual(saves, [{ memoryReview: false }, { learning: false }, { memoryReview: true }, { learning: true }])
    assert.ok(searchHits('automatic memory review model', { roster }).some(hit => hit.id === 'memory-review' && hit.expandAdvanced))
    assert.ok(searchHits('AGENTS.md suggestions', { roster }).some(hit => hit.id === 'learning' && hit.expandAdvanced))

    tree = render({ ...roster, readOnly: 'Profile is read-only' })
    assert.equal(switchOf(tree).props.disabled, true)
    assert.equal(learningSwitchOf(tree).props.disabled, true)
    assert.equal(modelOf(tree).props.disabled, true)
    for (const memoryReviewAvailable of [false, undefined]) {
      const unavailable = { ...roster, memoryReviewAvailable }
      tree = render(unavailable)
      assert.equal(switchOf(tree), undefined)
      assert.equal(modelOf(tree), undefined)
      assert.ok(!searchHits('automatic memory review model', { roster: unavailable }).some(hit => hit.id === 'memory-review'))
    }
    for (const learningAvailable of [false, undefined]) {
      const unavailable = { ...roster, learningAvailable }
      tree = render(unavailable)
      assert.equal(learningSwitchOf(tree), undefined)
      assert.ok(!searchHits('AGENTS.md suggestions', { roster: unavailable }).some(hit => hit.id === 'learning'))
    }
    harness.unmount()
  })
})

test('New Bots settings save, reset, and show refusals for the team Agent preset', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports
    const saves = []
    let prefs = baseRoster.prefs
    let refusal = ''
    const actions = {
      folders: async () => null,
      presets: async () => ({ presets: [{ id: 'research', name: 'Research' }] }),
      setPrefs: async (patch) => {
        saves.push(patch)
        if (refusal) throw new Error(refusal)
        prefs = { ...prefs, ...patch }
      },
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
      page: 'general', roster: { ...baseRoster, prefs }, actions,
    }))
    const settle = () => new Promise(resolve => setImmediate(resolve))
    const presetButton = tree => findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-preset-trigger'))[0]
    draw()
    await settle()
    const tree = draw()
    const section = findAll(tree, n => n.type === 'section' && n.children.some(c => c.type === 'h3' && textOf(c) === 'New Bots'))[0]
    assert.match(textOf(section), /Default model/)
    const trigger = presetButton(section)
    trigger.props.ref.current = { getBoundingClientRect: () => ({ top: 80, right: 360, bottom: 112, width: 200 }) }
    trigger.props.onClick()
    draw()
    findAll(draw(), n => n.props.role === 'menuitemradio' && textOf(n) === 'Research')[0].props.onClick()
    await settle()
    assert.deepEqual(saves, [{ defaultBotPreset: 'research' }])
    assert.equal(presetButton(draw()).props['aria-label'], 'Agent preset: Research')

    const reset = () => findAll(draw(), n => n.type === 'button' && textOf(n) === 'Reset')[0].props.onClick()
    refusal = 'Preset change refused by host'
    await reset()
    assert.equal(textOf(findAll(draw(), n => n.props.role === 'alert')[0]), refusal)
    await settle()
    assert.equal(presetButton(draw()).props['aria-label'], 'Agent preset: Research')
    refusal = ''
    await reset()
    assert.equal(saves.at(-1).defaultBotPreset, null)
    assert.match(presetButton(draw()).props['aria-label'], /^Agent preset: DSH default/)
    harness.unmount()
  })
})

test('Create Bot shows the inherited preset but only submits an explicit override', async () => {
  const code = await loadBundle("export { CreateBot } from './src/client/create-bot.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { CreateBot } = mod.exports
    const saves = []
    const actions = {
      presets: async () => ({ presets: [{ id: 'standard', name: 'Standard' }, { id: 'research', name: 'Research' }] }),
      createBot: async (draft) => { saves.push(draft); return { id: 'new' } },
    }
    const draw = () => harness.render(harness.React.createElement(CreateBot, {
      roster: { ...baseRoster, prefs: { defaultBotPreset: 'research' } }, actions, onCreated: () => {},
    }))
    const presetButton = tree => findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-preset-trigger'))[0]
    const create = tree => findAll(tree, n => n.type === 'button' && textOf(n) === 'Create')[0].props.onClick()
    const open = async () => {
      draw()
      await new Promise(resolve => setImmediate(resolve))
      const tree = draw()
      assert.equal(presetButton(tree).props['aria-label'], 'Agent preset: Research')
      return tree
    }
    create(await open())
    assert.equal(Object.hasOwn(saves[0], 'agentPreset'), false)
    harness.unmount()

    const trigger = presetButton(await open())
    trigger.props.ref.current = { getBoundingClientRect: () => ({ top: 80, right: 360, bottom: 112, width: 200 }) }
    trigger.props.onClick()
    draw()
    findAll(draw(), n => n.props.role === 'menuitemradio' && textOf(n).startsWith('DS Bot default'))[0].props.onClick()
    create(draw())
    assert.equal(saves[1].agentPreset, null)
    harness.unmount()
  })
})

test('Create Bot shows the host default when the inherited preset is unavailable', async () => {
  const code = await loadBundle("export { CreateBot } from './src/client/create-bot.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { CreateBot } = mod.exports
    const standard = { id: 'standard', name: 'Standard' }
    const saves = []
    for (const [presets, effective, note] of [
      [[standard], { ...standard, usable: true }, null],
      [[standard, { id: 'research', name: 'Research', broken: 'replaces the Bot prompt' }], { ...standard, usable: true }, null],
      [[], { ...standard, usable: false, problem: 'No usable default preset' }, 'No usable default preset'],
    ]) {
      const actions = {
        presets: async () => ({ presets, dsBotDefault: { ...standard, effective } }),
        createBot: async (draft) => { saves.push(draft); return { id: 'new' } },
      }
      const draw = () => harness.render(harness.React.createElement(CreateBot, {
        roster: { ...baseRoster, prefs: { defaultBotPreset: 'research' } }, actions, onCreated: () => {},
      }))
      const presetField = tree => findAll(tree, n => n.props?.className === 'bt-field' && n.children.some(c => c.props?.className === 'bt-field-label' && textOf(c) === 'Agent preset'))[0]
      assert.match(textOf(presetField(draw())), /Loading…/)
      await new Promise(resolve => setImmediate(resolve))
      const tree = draw()
      const field = presetField(tree)
      assert.ok(findAll(field, n => n.type === 'button' && n.props['aria-label'] === 'Agent preset: DS Bot default (Standard)').length)
      const hint = findAll(field, n => n.props?.className?.startsWith('bt-note'))[0]
      if (note === null) {
        assert.equal(hint, undefined)
      } else {
        assert.equal(textOf(hint), note)
        assert.equal(hint.props.role, 'alert')
      }
      findAll(tree, n => n.type === 'button' && textOf(n) === 'Create')[0].props.onClick()
      assert.equal(Object.hasOwn(saves.at(-1), 'agentPreset'), false)
      harness.unmount()
    }
  })
})

test('group settings distinguish user mentions from admin assignments', async () => {
  const code = await loadBundle(`
    export { GroupSettingsForm } from './src/client/group-settings.js'
    export { ensureLocale, installLocale } from './src/client/i18n.js'
  `)
  const { createLocale } = await import('../../app/ui/src/locale.js')
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { GroupSettingsForm, ensureLocale, installLocale } = mod.exports
    for (const [lang, modeHint, adminNote, noAdminNote] of [
      ['en', 'The admin answers plain messages. Use @Name in your message to choose who answers.',
        'As admin, Chief can assign work to members, change group settings, and post here.',
        'No admin yet. An admin can assign work to members, change group settings, and post here.'],
      ['zh', '管理员回答未点名的消息。 在消息中用 @名字 指定谁来回答。',
        '作为管理员，Chief 可以给成员分配任务、修改群设置，也可以在群里发言。',
        '还没有管理员。管理员可以给成员分配任务、修改群设置，也可以在群里发言。'],
      ['zh-TW', '管理員回答未點名的訊息。 在訊息中用 @名字 指定誰來回答。',
        '作為管理員，Chief 可以給成員分配任務、修改群設定，也可以在群裡發言。',
        '還沒有管理員。管理員可以給成員分配任務、修改群設定，也可以在群裡發言。'],
    ]) {
      await ensureLocale(lang)
      const locale = createLocale(lang, { storage: null, target: null })
      const off = installLocale(locale)
      const render = admin => harness.render(harness.React.createElement(GroupSettingsForm, {
        room: { ...baseRoster.rooms[0], admin, mode: 'admin' }, roster: baseRoster, actions: {}, run: value => value,
      }))
      try {
        const withAdmin = render('chief')
        assert.equal(textOf(findAll(withAdmin, node => node.props?.className === 'bt-set-hint bt-veil')[0]), modeHint, lang)
        assert.equal(textOf(findAll(withAdmin, node => node.props?.className === 'bt-set-row bt-gs-note')[0]), adminNote, lang)
        assert.equal(textOf(findAll(render(null), node => node.props?.className === 'bt-set-row bt-gs-note')[0]), noAdminNote, lang)
      } finally {
        harness.unmount()
        off()
      }
    }
  })
})

test('SettingsDialog opens on Overview, lists 10 nav groups, and switches discrete domain tabs for every legacy deep link', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports

    const mainCalls = []
    const opened = []
    const actions = {
      openSettings(page, id) { opened.push([page, id ?? null]) },
      closeSettings() {},
      setMain: (...args) => { mainCalls.push(args); return Promise.resolve() },
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      deepseekServices: () => Promise.resolve(null),
      folders: () => Promise.resolve({ team: '/work' }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
      diagnostics: () => Promise.resolve({ entries: [], total: 0, markdown: '' }),
      repoStars: () => Promise.resolve(null),
      setPrefs: () => Promise.resolve(),
    }

    const renderPage = (page, id = null, extraProps = {}) => {
      harness.unmount()
      return harness.render(harness.React.createElement(SettingsDialog, {
        page, id, roster: baseRoster, actions, useUpdate: sel => sel({ available: true }), ...extraProps,
      }))
    }

    // No page (the desktop app's gear button) lands on Overview.
    const home = renderPage(undefined)
    assert.equal(textOf(findAll(home, n => n.type === 'h2')[0]), 'Overview')
    const nav = findAll(home, n => n.type === 'nav' && n.props?.className === 'bt-settings-nav')[0]
    const labels = findAll(nav, n => n.props?.className === 'bt-settings-label').map(textOf)
    assert.deepEqual(labels, ['Overview', 'General', 'Appearance', 'Models', 'Team', 'Connect', 'Tools', 'Plugins', 'Usage', 'About DS Bot'])
    // Team shows its count; About shows an update when one is out.
    assert.equal(textOf(findAll(nav, n => n.props?.className === 'bt-settings-count')[0]), '2')
    assert.equal(textOf(findAll(nav, n => n.props?.className === 'bt-settings-chip')[0]), 'Update')
    assert.equal(findAll(home, n => n.type === 'section' && n.props?.className === 'bt-ov-tiles').length, 1)
    assert.equal(findAll(home, n => n.props?.className === 'bt-ov-team').length, 1)
    // The legacy `guide` landing resolves to Overview.
    assert.equal(textOf(findAll(renderPage('guide'), n => n.type === 'h2')[0]), 'Overview')

    // Models lists its scroll-spy anchors in order providers → local agents → Bot models → DeepSeek services,
    // rendering all parts inside the shared scrolling page with clean separators and zero duplicate headings.
    const models = renderPage('models')
    const anchorsOf = tree => findAll(tree, n => n.type === 'nav' && n.props?.className === 'bt-settings-anchors')[0]
    assert.deepEqual(findAll(anchorsOf(models), n => n.type === 'button').map(textOf), ['Providers', 'Local agents', 'Bot models', 'DeepSeek services'])
    assert.deepEqual(findAll(models, n => n.props?.className === 'bt-set-part').map(n => n.props['data-part']), ['models', 'local-agents', 'bot-models', 'deepseek-services'])
    // Keyboard navigation on the anchor bar jumps smoothly between parts.
    opened.length = 0
    anchorsOf(models).props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
    assert.deepEqual(opened, [['local-agents', null]])
    anchorsOf(models).props.onKeyDown({ key: 'End', preventDefault() {} })
    assert.deepEqual(opened.at(-1), ['deepseek-services', null])

    const routes = [
      ['models', 'Models', 'Providers'],
      ['local-agents', 'Models', 'Local agents'],
      ['bot-models', 'Models', 'Bot models'],
      ['deepseek-services', 'Models', 'DeepSeek services'],
      ['bots', 'Team', 'Bots'],
      ['groups', 'Team', 'Group chats'],
      ['schedules', 'Team', 'Scheduled tasks'],
      ['connectors', 'Connect', 'Connectors'],
      ['im', 'Connect', 'IM'],
      ['phone', 'Connect', 'Phone'],
      ['api', 'Connect', 'API'],
      ['computer', 'Tools', 'Computer use'],
      ['browser', 'Tools', 'Browser'],
      ['capabilities', 'Tools', 'Capabilities'],
      ['secrets', 'Tools', 'Secrets'],
      ['about', 'About DS Bot', 'About'],
      ['feedback', 'About DS Bot', 'Feedback'],
    ]
    for (const [page, expectedGroup, expectedPart] of routes) {
      const tree = renderPage(page)
      const currentNav = findAll(tree, n => n.type === 'button' && n.props['aria-current'] === 'page')[0]
      assert.equal(textOf(findAll(currentNav, n => n.props?.className === 'bt-settings-label')[0]), expectedGroup, `page "${page}" should highlight nav group "${expectedGroup}"`)
      const anchors = anchorsOf(tree)
      assert.ok(anchors, `page "${page}" should render the anchor bar`)
      const active = findAll(anchors, n => n.type === 'button' && n.props['aria-current'] === 'location')[0]
      assert.ok(textOf(active).startsWith(expectedPart), `page "${page}" should highlight anchor "${expectedPart}", got "${textOf(active)}"`)
      const partSections = findAll(tree, n => n.props?.className === 'bt-set-part')
      assert.ok(partSections.some(n => n.props['data-part'] === page), `page "${page}" should render its scrolling section`)
    }

    // Team renders Bots, Group chats, and Scheduled tasks stacked without duplicate outer headings on Groups/Schedules.
    const teamParts = findAll(renderPage('bots'), n => n.props?.className === 'bt-set-part')
    assert.deepEqual(teamParts.map(n => n.props['data-part']), ['bots', 'groups', 'schedules'])
    for (const part of teamParts) {
      assert.equal(findAll(part, n => n.props?.className === 'bt-part-head').length, 0, `part "${part.props['data-part']}" uses its own heading without duplicate outer title`)
    }

    // Team → Bots renders multi-select Main Bots pills (not a single-select dropdown) and keeps >= 1 Main Bot.
    const botsTree = renderPage('bots')
    const mainPills = findAll(botsTree, n => n.type === 'button' && n.props?.className === 'bt-main-pill')
    assert.equal(mainPills.length, 2)
    assert.equal(mainPills[0].props['aria-pressed'], true)
    assert.equal(mainPills[0].props.disabled, true, 'last remaining Main Bot cannot be unchecked')
    assert.equal(mainPills[1].props['aria-pressed'], false)
    assert.equal(mainPills[1].props.disabled, false)
    mainPills[1].props.onClick()
    assert.deepEqual(mainCalls, [['writer', true]])

    // With 2 Main Bots, both can be toggled and Primary tile SelectMenu chooses the first sidebar tile.
    const multiMainTree = renderPage('bots', null, { roster: { ...baseRoster, mainBotIds: ['chief', 'writer'] } })
    const multiPills = findAll(multiMainTree, n => n.type === 'button' && n.props?.className === 'bt-main-pill')
    assert.equal(multiPills[0].props.disabled, false)
    assert.equal(multiPills[1].props.disabled, false)
    const primaryPicker = findAll(multiMainTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Primary tile')[0]
    assert.ok(primaryPicker, 'Primary tile selector appears when multiple Main Bots are selected')
    assert.equal(primaryPicker.props['data-value'], 'chief')

    // Deep-linking `dsh` with `plugins:web-search` falls back to `Plugins → Engine plugins` when no dedicated `web-search` slot exists,
    // and routes directly to `Tools → Web search` when Desktop registers `web-search` + `engine-diagnostics`.
    const slotCalls = []
    const dshStub = {
      sections: [{ id: 'plugins', label: 'Plugins' }],
      items: [],
      renderSlot: (name, props, opts) => { slotCalls.push({ name, props, opts }); return null },
    }
    const plugTree = renderPage('dsh', 'plugins:web-search', { dsh: dshStub })
    assert.equal(textOf(findAll(plugTree, n => n.type === 'h2')[0]), 'Engine plugins')
    assert.equal(findAll(plugTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Back to Plugins').length, 1)
    const sectionCall = slotCalls.find(c => c.name === 'settings.section')
    assert.equal(sectionCall.opts.only, 'plugins')
    assert.equal(sectionCall.props.subTarget, 'web-search')

    const desktopSlotCalls = []
    const desktopDshStub = {
      ownWindow: true,
      pluginSubTarget: true,
      sections: [
        { id: 'account', label: 'Account' },
        { id: 'web-search', label: 'Web search' },
        { id: 'plugins', label: 'Plugins' },
        { id: 'engine-diagnostics', label: 'Engine diagnostics' },
        { id: 'agent-presets', label: 'Agent presets' },
      ],
      items: [],
      renderSlot: (name, props, opts) => { desktopSlotCalls.push({ name, props, opts }); return null },
    }
    const accountTree = renderPage('account', null, { dsh: desktopDshStub })
    const accountNavLabels = findAll(
      findAll(accountTree, n => n.type === 'nav' && n.props?.className === 'bt-settings-nav')[0],
      n => n.props?.className === 'bt-settings-label',
    ).map(textOf)
    assert.deepEqual(accountNavLabels.slice(0, 3), ['Overview', 'Account', 'General'])
    assert.deepEqual(accountNavLabels.slice(-2), ['Agent presets', 'About DS Bot'])
    assert.equal(textOf(findAll(accountTree, n => n.type === 'h2')[0]), 'Account')
    const accountCall = desktopSlotCalls.find(c => c.name === 'settings.section' && c.opts.only === 'account')
    assert.ok(accountCall, 'Account renders its settings.section slot')
    assert.equal(typeof accountCall.props.openModels, 'function', 'Account passes openModels callback')

    desktopSlotCalls.length = 0
    const legacyAccountTree = renderPage('dsh', 'account', { dsh: desktopDshStub })
    assert.equal(textOf(findAll(legacyAccountTree, n => n.type === 'h2')[0]), 'Account')
    assert.ok(desktopSlotCalls.some(c => c.name === 'settings.section' && c.opts.only === 'account'))

    desktopSlotCalls.length = 0
    const toolsTree = renderPage('dsh', 'plugins:web-search', { dsh: desktopDshStub })
    assert.equal(textOf(findAll(toolsTree, n => n.type === 'h2')[0]), 'Tools')
    assert.deepEqual(
      findAll(anchorsOf(toolsTree), n => n.type === 'button').map(textOf),
      ['Computer use', 'Browser', 'Web search', 'Capabilities', 'Secrets'],
    )
    assert.ok(desktopSlotCalls.some(c => c.name === 'settings.section' && c.opts.only === 'web-search'))

    desktopSlotCalls.length = 0
    const diagTree = renderPage('plugins', 'diagnostics:shell', { dsh: desktopDshStub })
    assert.equal(textOf(findAll(diagTree, n => n.type === 'h2')[0]), 'Plugins')
    const diagCall = desktopSlotCalls.find(c => c.name === 'settings.section' && c.opts.only === 'engine-diagnostics')
    assert.ok(diagCall, 'Plugins renders engine-diagnostics slot')
    assert.equal(diagCall.props.subTarget, 'shell')
    assert.ok(diagCall.props.openToken > 0, 'diagnostics deep link opens Engine diagnostics')

    desktopSlotCalls.length = 0
    const legacyDiagTree = renderPage('dsh', 'plugins:agent-loop', { dsh: desktopDshStub })
    assert.equal(textOf(findAll(legacyDiagTree, n => n.type === 'h2')[0]), 'Plugins')
    const legacyDiagCall = desktopSlotCalls.find(c => c.name === 'settings.section' && c.opts.only === 'engine-diagnostics')
    assert.equal(legacyDiagCall?.props?.subTarget, 'agent-loop')

    // A drilled-down Bot hides the anchors and leads back to Bots.
    const botDetail = renderPage('bots', 'chief')
    assert.equal(anchorsOf(botDetail), undefined)
    assert.ok(findAll(botDetail, n => n.type === 'button' && n.props['aria-label'] === 'Back to Bots').length === 1)
    // `bots/new` drills into a dedicated New Bot subpage with a Back to Bots bar.
    const newBotButton = tree => findAll(tree, n => n.type === 'button' && n.props?.['data-tour'] === 'new-bot')
    assert.equal(newBotButton(renderPage('bots')).length, 1)
    const creatingTree = renderPage('bots', 'new')
    assert.equal(anchorsOf(creatingTree), undefined, 'New Bot subpage hides Team anchors')
    assert.equal(textOf(findAll(creatingTree, n => n.type === 'h2')[0]), 'New Bot')
    assert.equal(findAll(creatingTree, n => n.type === 'button' && n.props['aria-label'] === 'Back to Bots').length, 1)
    assert.equal(newBotButton(creatingTree).length, 0, 'the form replaces its button')
    harness.unmount()
  })
})

test('Settings search opens as a palette from the rail or ⌘K, finds settings, Bots and models, and Escape closes it before Settings', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async (listeners) => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports

    let closed = 0
    const opened = []
    let currentPage = 'general'
    let currentId = null
    const actions = {
      openSettings: (page, id) => { opened.push([page, id ?? null]); currentPage = page; currentId = id ?? null },
      closeSettings: () => { closed += 1 },
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      folders: () => Promise.resolve({ team: '/work' }),
      setPrefs: () => Promise.resolve(),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
      page: currentPage, id: currentId, roster: baseRoster, actions, useUpdate: sel => sel({}),
    }))
    const fire = event => { for (const fn of Array.from(listeners)) fn({ isComposing: false, preventDefault() {}, stopPropagation() {}, ...event }) }
    // ⌘K on a Mac, Ctrl+K elsewhere; the other one is left to the text fields.
    const mac = /mac|iphone|ipad/i.test(globalThis.navigator?.platform ?? globalThis.navigator?.userAgent ?? '')
    const primary = mac ? { metaKey: true } : { ctrlKey: true }
    const other = mac ? { ctrlKey: true } : { metaKey: true }

    let tree = draw()
    const searchInput = () => findAll(tree, n => n.type === 'input' && n.props?.className === 'bt-set-search-input')[0]
    const hits = () => findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search-hit')
    const type = (value) => { searchInput().props.onChange({ target: { value } }); tree = draw() }
    assert.equal(searchInput(), undefined, 'the palette stays closed until asked for')

    // The rail's search button opens the palette with immediate quick-jump suggestions.
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search')[0].props.onClick()
    tree = draw()
    assert.ok(searchInput())
    assert.ok(hits().length > 0, 'empty query should show quick-jump pages and Bots')

    // Title/group matches rank ahead of keyword-only hits ("model" ranks Default model / Bot models ahead of Providers / keywords).
    type('model')
    const modelTitles = hits().map(h => textOf(findAll(h, n => n.props?.className === 'bt-set-search-title')[0]))
    assert.ok(modelTitles.indexOf('Default model') >= 0 && modelTitles.indexOf('Bot models') >= 0 && modelTitles.indexOf('Providers') >= 0)
    assert.ok(modelTitles.indexOf('Default model') < modelTitles.indexOf('Providers'), 'title match must outrank group/keyword hit')
    assert.ok(modelTitles.indexOf('Bot models') < modelTitles.indexOf('Providers'), 'title match must outrank group/keyword hit')

    // Searching "模型" surfaces Default model / Providers / Bot models without irrelevant General ahead of them.
    type('模型')
    const zhModelTitles = hits().map(h => textOf(findAll(h, n => n.props?.className === 'bt-set-search-title')[0]))
    assert.ok(zhModelTitles.includes('Default model') && zhModelTitles.includes('Providers') && zhModelTitles.includes('Bot models'))
    assert.equal(zhModelTitles.includes('General'), false)

    // Chinese keywords reach IM.
    type('微信')
    assert.equal(hits().length, 1)
    assert.match(textOf(hits()[0]), /IM/)

    // IME composition Enter & Escape (isComposing and legacy keyCode 229) must not navigate or close.
    searchInput().props.onKeyDown({ key: 'Enter', isComposing: true, preventDefault() {}, stopPropagation() {} })
    searchInput().props.onKeyDown({ key: 'Enter', isComposing: false, keyCode: 229, preventDefault() {}, stopPropagation() {} })
    searchInput().props.onKeyDown({ key: 'Escape', isComposing: true, preventDefault() {}, stopPropagation() {} })
    assert.deepEqual(opened, [])
    tree = draw()
    assert.equal(searchInput().props.value, '微信')

    // Escape from outside the field closes the palette, not Settings; a second one closes Settings.
    fire({ key: 'Escape', keyCode: 27 })
    assert.equal(closed, 0)
    tree = draw()
    assert.equal(searchInput(), undefined)
    fire({ key: 'Escape', keyCode: 27 })
    assert.equal(closed, 1)

    // ⌘K (or Ctrl+K) opens it again from anywhere in Settings; plain K and the other
    // platform's modifier do nothing.
    fire({ key: 'k' })
    fire({ key: 'k', ...other })
    tree = draw()
    assert.equal(searchInput(), undefined)
    fire({ key: 'k', ...primary })
    tree = draw()
    assert.ok(searchInput())

    // Exact visible control labels match.
    for (const q of ['Show thinking', 'Bot animation', 'Bring up related memory', 'Background commands', 'Bubble width']) {
      type(q)
      assert.ok(hits().length >= 1, `search should match "${q}"`)
    }

    // Bots and group chats are found by name and open their own settings.
    type('writer')
    const botHit = hits().find(hit => textOf(hit).includes('Writer'))
    assert.ok(botHit)
    botHit.props.onClick()
    assert.deepEqual(opened.at(-1), ['bots', 'writer'])
    tree = draw()
    assert.equal(searchInput(), undefined, 'picking a hit closes the palette')

    // A model offers the batch switch, which opens Bot models with the model preset.
    fire({ key: 'k', ...primary })
    tree = draw()
    type('deepseek chat')
    const switchHit = hits().find(hit => textOf(hit).startsWith('Switch Bots to DeepSeek Chat'))
    assert.ok(switchHit)
    switchHit.props.onClick()
    assert.deepEqual(opened.at(-1), ['bot-models', 'deepseek/deepseek-chat'])
    tree = draw()
    const offer = findAll(tree, n => n.props?.className === 'bt-set-row bt-bm-offer')[0]
    assert.ok(offer, 'Bot models asks before switching')
    assert.match(textOf(offer), /Switch Chief, Writer to DeepSeek Chat\?/)

    // Searching "memory" opens General with Advanced expanded; a later Advanced hit re-expands it.
    fire({ key: 'k', ...primary })
    tree = draw()
    type('memory')
    hits()[0].props.onClick()
    assert.deepEqual(opened.at(-1), ['general', null])
    draw()
    tree = draw()
    let collapseBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-row bt-set-collapse')[0]
    assert.equal(collapseBtn.props['aria-expanded'], true, 'jumping to Memory via search must auto-expand Advanced')
    collapseBtn.props.onClick()
    tree = draw()
    collapseBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-row bt-set-collapse')[0]
    assert.equal(collapseBtn.props['aria-expanded'], false, 'manual click collapses Advanced')

    fire({ key: 'k', ...primary })
    tree = draw()
    type('Background commands')
    hits()[0].props.onClick()
    draw()
    tree = draw()
    collapseBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-row bt-set-collapse')[0]
    assert.equal(collapseBtn.props['aria-expanded'], true, 'second Advanced search hit must re-expand Advanced')
    harness.unmount()
  })
})

test('SettingsTour auto-runs once on first open, catches Escape before Settings, and replays from About and per-section header', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'; export { TOUR_SEEN_KEY, placeCard, stepsForTour } from './src/client/settings-tour.js'")
  await withGlobals(async (listeners) => {
    const store = new Map()
    globalThis.window.localStorage = {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, val) => { store.set(key, String(val)) },
    }
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog, TOUR_SEEN_KEY, placeCard, stepsForTour } = mod.exports

    let closed = 0
    const opened = []
    let currentPage = 'general'
    const actions = {
      openSettings: (page, id) => { opened.push([page, id ?? null]); currentPage = page },
      closeSettings: () => { closed += 1 },
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      deepseekServices: () => Promise.resolve(null),
      folders: () => Promise.resolve({ team: '/work' }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
      diagnostics: () => Promise.resolve({ entries: [], total: 0, markdown: '' }),
      repoStars: () => Promise.resolve(null),
      setPrefs: () => Promise.resolve(),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
      page: currentPage, id: null, roster: baseRoster, actions, useUpdate: sel => sel({}),
    }))

    // First open: full walkthrough starts automatically with a top-right Close (×) button.
    let tree = draw()
    let tourLayer = findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0]
    assert.ok(tourLayer, 'full walkthrough should auto-start on first open')
    assert.equal(tourLayer.props['data-tour-mode'], 'full')
    assert.equal(tourLayer.props['data-tour-step'], 'search')
    const tourCloseBtn = findAll(tourLayer, n => n.type === 'button' && n.props?.className === 'bt-tour-close')[0]
    assert.ok(tourCloseBtn, 'tour card must expose a crisp × close button')
    assert.equal(tourCloseBtn.props['aria-label'], 'Close')

    // Next advances step and navigates to Models.
    const nextBtn = () => findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-send bt-soft-sm')[0]
    nextBtn().props.onClick()
    tree = draw()
    assert.equal(currentPage, 'models')
    tree = draw()
    tourLayer = findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0]
    assert.equal(tourLayer.props['data-tour-step'], 'provider-list')

    // Pressing Escape dismisses the walkthrough (priority 1) WITHOUT closing Settings and marks seen.
    for (const fn of Array.from(listeners)) fn({ key: 'Escape', isComposing: false, keyCode: 27, preventDefault() {}, stopPropagation() {} })
    assert.equal(closed, 0, 'Escape while tour is active must not close Settings')
    assert.equal(store.get(TOUR_SEEN_KEY), '1', 'dismissing full tour persists seen flag')
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer')).length, 0)

    // Re-mounting Settings on General does NOT auto-start a second time.
    harness.unmount()
    currentPage = 'general'
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer')).length, 0)

    // Per-section header Guide button launches that section's focused walkthrough.
    const headerGuide = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-tour-trigger'))[0]
    assert.ok(headerGuide, 'General page should have header Guide button')
    headerGuide.props.onClick()
    tree = draw()
    tourLayer = findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0]
    assert.ok(tourLayer)
    assert.equal(tourLayer.props['data-tour-mode'], 'general')
    assert.equal(tourLayer.props['data-tour-step'], 'default-model')

    // About page exposes Settings guide replay row that starts the full walkthrough again.
    harness.unmount()
    currentPage = 'about'
    tree = draw()
    const aboutStart = findAll(tree, n => n.type === 'button' && textOf(n).includes('Start'))[0]
    assert.ok(aboutStart, 'About page should have Start button for Settings guide')
    aboutStart.props.onClick()
    tree = draw()
    assert.equal(currentPage, 'overview')
    tree = draw()
    tourLayer = findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0]
    assert.ok(tourLayer)
    assert.equal(tourLayer.props['data-tour-mode'], 'full')

    // Smart card placement keeps popover inside dialog bounds on desktop and mobile.
    const railPos = placeCard({ left: 10, top: 16, width: 192, height: 32, dialogW: 1100, dialogH: 780 }, 304, 140)
    assert.ok(railPos.left > 202, 'left-rail target places card to the right')
    const belowPos = placeCard({ left: 240, top: 80, width: 500, height: 100, dialogW: 1100, dialogH: 780 }, 304, 140)
    assert.ok(belowPos.top >= 190, 'upper content target places card below')
    const abovePos = placeCard({ left: 240, top: 600, width: 500, height: 120, dialogW: 1100, dialogH: 780 }, 304, 140)
    assert.ok(abovePos.top <= 450, 'bottom content target places card above')
    const mobilePos = placeCard({ left: 16, top: 120, width: 340, height: 80, dialogW: 390, dialogH: 844 }, 304, 140)
    assert.equal(mobilePos.bottom, 12, 'mobile target near top docks card at bottom')

    // Every data-tour target referenced by settings-tour.js exists in client source.
    const clientDir = join(repoRoot, 'ds-bot/src/client')
    const allClientSource = readdirSync(clientDir).filter(f => f.endsWith('.js') && f !== 'settings-tour.js').map(f => readFileSync(join(clientDir, f), 'utf8')).join('\n')
    const modes = ['full', 'general', 'appearance', 'models', 'bot-models', 'local-agents', 'deepseek-services', 'bots', 'groups', 'schedules', 'connectors', 'im', 'phone', 'api', 'computer', 'browser', 'capabilities', 'secrets', 'usage']
    for (const mode of modes) {
      for (const step of stepsForTour(mode, { hasProviders: true, hasAdvancedModels: true })) {
        const present = allClientSource.includes(`'${step.target}'`) || allClientSource.includes(`"${step.target}"`)
        assert.ok(present, `tour target "${step.target}" (${mode}) must exist in client source`)
      }
    }

    // Wrapped card rows (e.g. .bt-secret-item > .bt-set-row) must not get unscoped :first-child/:last-child corners.
    const stylesSrc = readFileSync(join(clientDir, 'styles.js'), 'utf8')
    assert.ok(!stylesSrc.includes('\n.bt-set-row:first-child{'), 'unscoped .bt-set-row:first-child causes notched hover corners on wrapped rows')
    assert.ok(!stylesSrc.includes('\n.bt-set-row:last-child{'), 'unscoped .bt-set-row:last-child causes notched hover corners on wrapped rows')
    assert.ok(stylesSrc.includes('.bt-set-card{flex-shrink:0;container-type:inline-size;border:.5px solid var(--bt-glass-rim);border-radius:12px;background:var(--bt-card);box-shadow:var(--bt-card-shadow);display:flex;flex-direction:column;overflow:clip}'))
    assert.ok(stylesSrc.includes('button.bt-select{display:inline-flex;align-items:center;'))
    harness.unmount()
  })
})

test('SettingsTour replays from step 0 without unmounting, ends when search opens, and avoids snap-back', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'; export { SettingsTour, TOUR_SEEN_KEY } from './src/client/settings-tour.js'")
  await withGlobals(async () => {
    const store = new Map()
    globalThis.window.localStorage = {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, val) => { store.set(key, String(val)) },
    }
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog, SettingsTour, TOUR_SEEN_KEY } = mod.exports

    let currentPage = 'general'
    const opened = []
    const actions = {
      openSettings: (page, id) => { opened.push([page, id ?? null]); currentPage = page },
      closeSettings() {},
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      deepseekServices: () => Promise.resolve(null),
      folders: () => Promise.resolve({ team: '/work' }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
      diagnostics: () => Promise.resolve({ entries: [], total: 0, markdown: '' }),
      repoStars: () => Promise.resolve(null),
      setPrefs: () => Promise.resolve(),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
      page: currentPage, id: null, roster: baseRoster, actions, useUpdate: sel => sel({}),
    }))

    // First-run full tour starts on step 0 (search).
    let tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'search')

    // The search step's target opens the search palette; the walkthrough ends there (and is
    // marked seen) so the field takes the keyboard.
    const searchButton = findAll(tree, n => n.type === 'button' && n.props?.['data-tour'] === 'search')[0]
    assert.ok(searchButton, '[data-tour="search"] must be the rail search button')
    searchButton.props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer')).length, 0, 'opening search ends the walkthrough')
    assert.equal(store.get(TOUR_SEEN_KEY), '1', 'opening search during the full walkthrough marks it seen')
    const searchInput = () => findAll(tree, n => n.type === 'input' && n.props?.className === 'bt-set-search-input')[0]
    searchInput().props.onChange({ target: { value: '微信' } })
    tree = draw()
    assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search-hit').length, 1)

    // Picking a hit goes to IM and stays there.
    searchInput().props.onKeyDown({ key: 'Enter', isComposing: false, preventDefault() {}, stopPropagation() {} })
    tree = draw()
    tree = draw()
    assert.equal(currentPage, 'im', 'picking IM search hit must not snap back')

    // Replay the same section guide without unmounting: advance, skip, then start again → must start at step 0.
    currentPage = 'general'
    tree = draw()
    const guideBtn = () => findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-tour-trigger'))[0]
    guideBtn().props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'default-model')
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-send bt-soft-sm')[0].props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'locations')
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-tour-skip')[0].props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer')).length, 0)
    guideBtn().props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'default-model', 'replaying dismissed section guide must start at step 0')

    // Replay full guide from About without unmounting: advance to Models, skip, start again → must start at step 0 (search).
    currentPage = 'about'
    tree = draw()
    const startFull = () => findAll(tree, n => n.type === 'button' && textOf(n).includes('Start'))[0]
    startFull().props.onClick()
    tree = draw()
    tree = draw()
    assert.equal(currentPage, 'overview')
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'search')
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-send bt-soft-sm')[0].props.onClick()
    tree = draw()
    tree = draw()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'provider-list')
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-tour-skip')[0].props.onClick()
    tree = draw()
    currentPage = 'about'
    tree = draw()
    startFull().props.onClick()
    tree = draw()
    tree = draw()
    assert.equal(currentPage, 'overview')
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'search', 'replaying dismissed full guide must start at step 0')
    harness.unmount()

    // Standalone SettingsTour: changing currentPage externally must not snap back; schedules tour falls back to open-plugins when new-task is absent.
    const navCalls = []
    let standalonePage = 'overview'
    const openPluginsEl = {
      getBoundingClientRect: () => ({ left: 400, top: 260, right: 520, bottom: 292, width: 120, height: 32 }),
      closest: () => null,
      scrollIntoView() {},
    }
    const dialogEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1100, bottom: 780, width: 1100, height: 780 }),
      querySelector: sel => (sel === '[data-tour="open-plugins"]' ? openPluginsEl : null),
      addEventListener() {},
      removeEventListener() {},
    }
    const drawStandalone = (tour) => harness.render(harness.React.createElement(SettingsTour, {
      tour,
      currentPage: standalonePage,
      dialogRef: { current: dialogEl },
      hasProviders: true,
      hasAdvancedModels: false,
      onNavigate: p => { navCalls.push(p); standalonePage = p },
      onDismiss() {},
    }))
    drawStandalone({ mode: 'full', nonce: 1 })
    assert.deepEqual(navCalls, [])
    standalonePage = 'im'
    drawStandalone({ mode: 'full', nonce: 1 })
    assert.deepEqual(navCalls, [], 'external page change while staying on step 0 must not snap back')

    standalonePage = 'schedules'
    drawStandalone({ mode: 'schedules', nonce: 2 })
    const fallbackTree = drawStandalone({ mode: 'schedules', nonce: 2 })
    const schedLayer = findAll(fallbackTree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0]
    assert.equal(schedLayer.props['data-tour-step'], 'open-plugins')
    assert.equal(schedLayer.props['aria-label'], 'Turn on scheduled tasks')
    assert.equal(findAll(fallbackTree, n => n.props?.className === 'bt-tour-spot').length, 1)
    harness.unmount()
  })
})

test('SettingsTour scrolls off-screen targets into view before clipping, tracks async mounts, and guards Arrow keys', async () => {
  const code = await loadBundle("export { SettingsTour, measureSpotlight } from './src/client/settings-tour.js'")
  await withGlobals(async (listeners) => {
    const observers = []
    const prevMO = globalThis.MutationObserver
    const prevRaf = globalThis.requestAnimationFrame
    globalThis.MutationObserver = class {
      constructor(cb) { this.cb = cb; observers.push(this) }
      observe() {}
      disconnect() {}
    }
    globalThis.requestAnimationFrame = fn => { fn(); return 1 }
    globalThis.window.innerWidth = 390
    try {
      const harness = makeStatefulReact()
      const mod = { exports: {} }
      new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
        id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
      ))
      const { SettingsTour, measureSpotlight } = mod.exports

      // Simulate a scrolled-off-screen target inside .bt-settings-scroll (below bottom edge 780).
      let targetTop = 920
      let scrolledCalls = 0
      let mounted = false
      const scrollBox = { getBoundingClientRect: () => ({ left: 212, top: 80, right: 1100, bottom: 780, width: 888, height: 700 }) }
      const targetEl = {
        getBoundingClientRect: () => ({ left: 240, top: targetTop, right: 1060, bottom: targetTop + 90, width: 820, height: 90 }),
        closest: sel => (sel === '.bt-settings-scroll' ? scrollBox : null),
        scrollIntoView: () => { scrolledCalls += 1; targetTop = 520 },
      }
      const dialogEl = {
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 1100, bottom: 780, width: 1100, height: 780 }),
        querySelector: sel => (mounted && sel === '[data-tour="default-model"]' ? targetEl : null),
        addEventListener() {},
        removeEventListener() {},
      }
      const dialogRef = { current: dialogEl }
      const renderTour = () => harness.render(harness.React.createElement(SettingsTour, {
        tour: { mode: 'general', nonce: 1 },
        currentPage: 'general',
        dialogRef,
        hasProviders: true,
        hasAdvancedModels: false,
        onNavigate() {},
        onDismiss() {},
      }))

      // First render while target is not yet mounted (async page) → mobile fallback stays bounded left & right.
      let tree = renderTour()
      const fallbackCard = findAll(tree, n => n.props?.className === 'bt-tour-card')[0]
      assert.deepEqual(fallbackCard.props.style, { left: 12, right: 12, bottom: 12 })

      // Target mounts off-screen → MutationObserver triggers sync → scrollIntoView runs BEFORE clipping → spotlight locks on.
      mounted = true
      assert.ok(observers.length >= 1)
      observers[observers.length - 1].cb([{ target: dialogEl }])
      tree = renderTour()
      assert.equal(scrolledCalls, 1, 'off-screen target must be scrolled into view before clipping')
      const spotNode = findAll(tree, n => n.props?.className === 'bt-tour-spot')[0]
      assert.ok(spotNode, 'spotlight must appear after off-screen target scrolls into view')
      assert.equal(spotNode.props.style.top, 514)

      // Clip check: a tall target extending above scrollBox.top (80) clips at clipTop + 2 (82).
      targetTop = 40
      const clipped = measureSpotlight(dialogEl, 'default-model')
      assert.equal(clipped.top, 82)

      // ArrowRight with Ctrl/Meta or inside an INPUT must NOT advance step; plain ArrowRight DOES advance.
      for (const fn of Array.from(listeners)) fn({ key: 'ArrowRight', ctrlKey: true, preventDefault() {} })
      for (const fn of Array.from(listeners)) fn({ key: 'ArrowRight', target: { tagName: 'INPUT' }, preventDefault() {} })
      tree = renderTour()
      assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'default-model')

      for (const fn of Array.from(listeners)) fn({ key: 'ArrowRight', preventDefault() {} })
      tree = renderTour()
      assert.equal(findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-tour-layer'))[0].props['data-tour-step'], 'locations')
      harness.unmount()
    } finally {
      globalThis.MutationObserver = prevMO
      globalThis.requestAnimationFrame = prevRaf
    }
  })
})

test('PhonePage supports 4 connection modes, one-click Turn on & pair, and relay/Tailscale/SSH controls', async () => {
  const code = await loadBundle("export { PhonePage } from './src/client/phone-page.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : harness.React
    ))
    const { PhonePage } = mod.exports

    const Section = ({ title, children }) => harness.React.createElement('section', null, harness.React.createElement('h3', null, title), children)
    const Row = ({ label, hint, children }) => harness.React.createElement('div', null, harness.React.createElement('span', null, label), hint ? harness.React.createElement('span', null, hint) : null, children)

    const calls = []
    const actions = {
      phoneSet: patch => { calls.push(['set', patch]); return Promise.resolve() },
      phonePair: () => { calls.push(['pair']); return Promise.resolve() },
      phonePairCancel: () => Promise.resolve(),
      phoneRemove: () => Promise.resolve(),
      phoneProbe: () => { calls.push(['probe']); return Promise.resolve() },
      phoneTest: url => { calls.push(['test', url]); return Promise.resolve({ ok: true, latencyMs: 24, authMode: 'off' }) },
    }

    let phone = { mode: 'official', on: false, status: 'off', server: 'wss://relay.dsbot.app/v1/link', customServer: '', phones: [], pairing: null }
    const draw = () => harness.render(harness.React.createElement(PhonePage, {
      roster: { phone }, actions, Section, Row,
    }))

    let tree = draw()
    assert.equal(findAll(tree, n => n.type === 'a' && textOf(n) === 'Download').length, 1)
    // Official mode keeps custom relay input hidden.
    assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Server').length, 0)

    // Switch to Custom relay via Segmented mode picker.
    const customBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Custom relay')[0]
    assert.ok(customBtn)
    customBtn.props.onClick()
    assert.deepEqual(calls, [['set', { mode: 'custom-relay' }]])
    calls.length = 0

    phone = { ...phone, mode: 'custom-relay' }
    tree = draw()
    const serverInput = findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Server')[0]
    assert.ok(serverInput)
    serverInput.props.onChange({ target: { value: 'wss://my-relay.example/v1/link' } })
    tree = draw()
    const testBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Test')[0]
    assert.ok(testBtn)
    testBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = draw()
    assert.deepEqual(calls, [['test', 'wss://my-relay.example/v1/link']])
    assert.match(textOf(tree), /Reachable \(24 ms\)/)
    calls.length = 0

    // Click Turn on & pair while phone access is off.
    const pairBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Turn on & pair')[0]
    assert.ok(pairBtn)
    assert.equal(pairBtn.props.disabled, false)
    pairBtn.props.onClick()
    assert.deepEqual(calls, [['set', { on: true }]])

    // Once phone comes online, pairing starts automatically.
    phone = { ...phone, on: true, status: 'online' }
    tree = draw()
    assert.deepEqual(calls, [['set', { on: true }], ['pair']])
    // Relay online with 0 connected phones reads Ready, not Phone online.
    assert.match(textOf(tree), /Ready/)
    assert.doesNotMatch(textOf(tree), /Phone online/)
    calls.length = 0

    // Tailscale mode triggers probe automatically when probe is missing and renders HTTPS toggle.
    phone = {
      ...phone,
      mode: 'tailscale',
      tailscale: { useServe: true, servePort: 8443, localPort: 8789, publicUrl: '' },
      server: 'wss://mac.tail123.ts.net:8443/v1/link',
      webSupported: false,
    }
    tree = draw()
    assert.deepEqual(calls, [['probe']])
    assert.match(textOf(tree), /Tailscale HTTPS/)
    assert.match(textOf(tree), /wss:\/\/mac\.tail123\.ts\.net:8443\/v1\/link/)

    // SSH mode displays copyable ssh command and reverse tunnel toggle.
    phone = {
      ...phone,
      mode: 'ssh',
      ssh: {
        managed: true,
        target: 'alice@vps.example',
        sshPort: 22,
        identityFile: '',
        remoteBind: '127.0.0.1',
        remotePort: 8787,
        localPort: 8789,
        publicUrl: 'wss://bot.example/v1/link',
        commands: {
          localForward: 'ssh -N -L 8789:127.0.0.1:8789 desk',
          reverseForward: 'ssh -N -R 127.0.0.1:8787:127.0.0.1:8789 alice@vps.example',
        },
      },
      probe: { tailscale: { running: false }, ssh: { available: true } },
    }
    tree = draw()
    assert.match(textOf(tree), /Reverse tunnel/)
    assert.match(textOf(tree), /ssh -N -R 127\.0\.0\.1:8787:127\.0\.0\.1:8789 alice@vps\.example/)

    // Failed phoneSet clears wantPair and keeps error visible.
    harness.unmount()
    const failingActions = {
      phoneSet: () => Promise.reject(new Error('host locked')),
      phonePair: () => Promise.resolve(),
      phonePairCancel: () => Promise.resolve(),
      phoneRemove: () => Promise.resolve(),
    }
    phone = { mode: 'custom-relay', on: false, status: 'off', server: '', customServer: '', phones: [], pairing: null }
    const drawFail = () => harness.render(harness.React.createElement(PhonePage, {
      roster: { phone }, actions: failingActions, Section, Row,
    }))
    let failTree = drawFail()
    findAll(failTree, n => n.type === 'input' && n.props?.['aria-label'] === 'Server')[0].props.onChange({ target: { value: 'wss://bad.example' } })
    failTree = drawFail()
    findAll(failTree, n => n.type === 'button' && textOf(n) === 'Save')[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    failTree = drawFail()
    assert.equal(findAll(failTree, n => n.type === 'input' && n.props?.['aria-label'] === 'Server').length, 1, 'failed save must keep server input visible')
    assert.match(textOf(failTree), /host locked/)

    findAll(failTree, n => n.type === 'button' && textOf(n) === 'Turn on & pair')[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    failTree = drawFail()
    assert.ok(findAll(failTree, n => n.type === 'button' && textOf(n) === 'Turn on & pair').length === 1, 'failed phoneSet must clear wantPair')

    // Browser pairing retains relay trust warning in relay mode.
    harness.unmount()
    phone = {
      mode: 'custom-relay',
      on: true,
      status: 'online',
      server: 'wss://relay.example/v1/link',
      customServer: 'wss://relay.example/v1/link',
      webSupported: true,
      phones: [{ id: 'p1', name: 'Pixel', connected: true, pairedAt: Date.now() }],
      pairing: { uri: 'dsbot://pair?t=1', browserUri: '#pair=1', expiresAt: Date.now() + 60_000 },
    }
    const pairTree = draw()
    assert.match(textOf(pairTree), /Phone online/)
    assert.match(textOf(pairTree), /Only use a Server you trust/)
    const download = findAll(pairTree, n => n.type === 'a' && textOf(n) === 'Download')
    assert.equal(download.length, 1)
    assert.equal(download[0].props.href, 'https://github.com/Fei-Craft/DS-Bot/releases/latest')
    assert.equal(findAll(pairTree, n => n.props?.['aria-label'] === 'Pairing QR code').length, 1)
    harness.unmount()
  })
})

test('BrowserPage collapses Allow an action form behind Allow action toggle and uses Segmented duration', async () => {
  const code = await loadBundle("export { BrowserPage } from './src/client/browser-settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { BrowserPage } = mod.exports

    const Section = ({ title, action, children }) => harness.React.createElement('section', null, harness.React.createElement('h3', null, title), action, children)
    const Row = ({ label, hint, children }) => harness.React.createElement('div', null, harness.React.createElement('span', null, label), hint ? harness.React.createElement('span', null, hint) : null, children)

    const draw = () => harness.render(harness.React.createElement(BrowserPage, {
      roster: baseRoster, actions: { updateBot: () => Promise.resolve() }, run: p => p, Section, Row,
    }))

    let tree = draw()
    assert.equal(findAll(tree, n => n.type === 'form').length, 0, 'form should be collapsed initially')
    const toggleBtn = () => findAll(tree, n => n.type === 'button' && textOf(n).includes('Allow action'))[0]
    assert.ok(toggleBtn())
    toggleBtn().props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => n.type === 'form').length, 1)
    assert.equal(findAll(tree, n => n.type === 'select').length, 0, 'BrowserPage must use custom SelectMenu, not raw <select>')
    assert.ok(findAll(tree, n => n.props?.className?.includes('bt-seg')).length >= 1, 'Duration should use Segmented')

    // Editing bot, site, actions, and duration then clicking Cancel must discard the draft on reopen.
    const botPicker = () => findAll(tree, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'listbox' && n.props?.['aria-label'] === 'Bot')[0]
    assert.equal(botPicker().props['data-value'], 'chief')
    botPicker().props.onClick({ detail: 1 })
    tree = draw()
    findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n) === 'Writer')[0].props.onClick()
    findAll(tree, n => n.type === 'input' && n.props?.className?.includes('bt-browser-site'))[0].props.onChange({ target: { value: 'example.com' } })
    assert.equal(findAll(tree, n => n.type === 'input' && n.props?.type === 'checkbox').length, 0, 'BrowserPage must use custom aria-pressed action pills, not native checkboxes')
    const actionPills = () => findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-browser-action-choice')
    assert.equal(actionPills().length, 4)
    actionPills()[1].props.onClick()
    const permBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Permanent')[0]
    permBtn.props.onClick()
    tree = draw()
    assert.equal(botPicker().props['data-value'], 'writer')
    assert.equal(findAll(tree, n => n.type === 'input' && n.props?.className?.includes('bt-browser-site'))[0].props.value, 'example.com')
    assert.deepEqual(actionPills().map(b => b.props['aria-pressed']), [true, true, false, false])
    assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Permanent')[0].props['aria-pressed'], true)

    findAll(tree, n => n.type === 'button' && textOf(n) === 'Cancel')[0].props.onClick()
    tree = draw()
    assert.equal(findAll(tree, n => n.type === 'form').length, 0)

    toggleBtn().props.onClick()
    tree = draw()
    assert.equal(botPicker().props['data-value'], 'chief')
    assert.equal(findAll(tree, n => n.type === 'input' && n.props?.className?.includes('bt-browser-site'))[0].props.value, '')
    assert.deepEqual(actionPills().map(b => b.props['aria-pressed']), [true, false, false, false])
    assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === '1 hour')[0].props['aria-pressed'], true)
    assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Permanent')[0].props['aria-pressed'], false)
    harness.unmount()
  })
})

test('Overview fixes a missing API key in place, marks the Bots it stops, and sums the last 7 days', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports
    const bots = [
      { id: 'chief', name: 'Chief', model: 'deepseek/deepseek-chat' },
      { id: 'writer', name: 'Writer', model: 'anthropic/claude-sonnet' },
    ]
    const roster = {
      ...baseRoster,
      bots,
      byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
      models: [
        { ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', providerName: 'DeepSeek' },
        { ref: 'anthropic/claude-sonnet', name: 'Claude Sonnet', provider: 'anthropic', providerName: 'Anthropic', needsKey: true },
      ],
    }
    const keys = []
    const now = '2026-11-21 10'
    const actions = {
      openSettings() {},
      closeSettings() {},
      setPrefs: () => Promise.resolve(),
      providers: () => Promise.resolve({
        available: true, revision: 1, addable: [],
        providers: [
          { id: 'deepseek', name: 'DeepSeek', key: { configured: true, writable: true }, models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }] },
          { id: 'anthropic', name: 'Anthropic', key: { configured: false, writable: true }, models: [{ ref: 'anthropic/claude-sonnet', name: 'Claude Sonnet' }] },
        ],
      }),
      setProviderKey: (provider, value) => { keys.push([provider, value]); return Promise.resolve({ providers: [] }) },
      // Hourly rows: [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls].
      usage: () => Promise.resolve({ now, scanning: false, rows: [[now, 'chief', 'deepseek/deepseek-chat', 'chat', 1000, 0, 0, 500, 1], ['2026-11-19 09', 'chief', 'deepseek/deepseek-chat', 'chat', 2000, 0, 0, 0, 1]] }),
      schedules: () => Promise.resolve({ available: true, tasks: [{ id: 't1', status: 'active', kind: 'daily', time: '09:00', scheduledAt: '2099-01-01T09:00:00Z' }] }),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, { page: 'overview', id: null, roster, actions, useUpdate: sel => sel({}) }))
    draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    let tree = draw()

    const alerts = findAll(tree, n => n.props?.className === 'bt-ov-alert')
    assert.equal(alerts.length, 1, 'only the provider a Bot uses and lacks a key asks for one')
    assert.match(textOf(alerts[0]), /Anthropic needs an API key/)
    assert.match(textOf(alerts[0]), /Used by Writer/)
    const field = findAll(alerts[0], n => n.type === 'input' && n.props?.className === 'bt-secret-input')[0]
    field.props.onChange({ target: { value: 'sk-test' } })
    tree = draw()
    const save = findAll(findAll(tree, n => n.props?.className === 'bt-ov-alert')[0], n => n.type === 'button' && textOf(n) === 'Save')[0]
    save.props.onClick()
    assert.deepEqual(keys, [['anthropic', 'sk-test']])

    // The Bot on the keyless model wears a warning dot; the other does not.
    const faces = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-ov-bot')
    const dotted = faces.filter(face => findAll(face, n => n.props?.className === 'bt-ov-face-dot').length > 0).map(face => textOf(findAll(face, n => n.props?.className === 'bt-ov-bot-name')[0]))
    assert.deepEqual(dotted, ['Writer'])

    // Models counts what can run now; usage sums seven days; one scheduled task is active.
    const tiles = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-ov-tile')
    const value = at => textOf(findAll(tiles[at], n => n.props?.className === 'bt-ov-value')[0])
    assert.equal(value(0), '1models')
    assert.equal(value(3), '3.5Ktokens')
    assert.equal(value(4), '1active')

    // Bot models' offer lists only the Bots that would move, and none shows when none would.
    const offerOf = ref => {
      harness.unmount()
      const page = harness.render(harness.React.createElement(SettingsDialog, { page: 'bot-models', id: ref, roster, actions, useUpdate: sel => sel({}) }))
      return findAll(page, n => n.props?.className === 'bt-set-row bt-bm-offer')[0]
    }
    assert.match(textOf(offerOf('deepseek/deepseek-chat')), /^Switch Writer to DeepSeek Chat\?/)
    const allOn = { ...roster, bots: bots.map(bot => ({ ...bot, model: 'deepseek/deepseek-chat' })) }
    harness.unmount()
    const none = harness.render(harness.React.createElement(SettingsDialog, { page: 'bot-models', id: 'deepseek/deepseek-chat', roster: { ...allOn, byId: Object.fromEntries(allOn.bots.map(bot => [bot.id, bot])) }, actions, useUpdate: sel => sel({}) }))
    assert.equal(findAll(none, n => n.props?.className === 'bt-set-row bt-bm-offer').length, 0)
    harness.unmount()
  })
})

test('Overview lists a Bot the model stopped once, and the Bots list shows engine, privacy, fix and model from the roster', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports
    const bots = [
      { id: 'chief', name: 'Chief', model: 'deepseek/deepseek-chat' },
      { id: 'writer', name: 'Writer', model: 'anthropic/claude-sonnet', blocked: { code: 'auth', status: 401, at: 1 } },
      { id: 'coder', name: 'Coder', model: 'deepseek/deepseek-chat', engine: 'local-codex-cli', private: true, blocked: { code: 'quota', at: 2 } },
    ]
    const roster = {
      ...baseRoster,
      bots,
      byId: Object.fromEntries(bots.map(bot => [bot.id, bot])),
      models: [
        { ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', providerName: 'DeepSeek', served: true },
        { ref: 'anthropic/claude-sonnet', name: 'Claude Sonnet', provider: 'anthropic', providerName: 'Anthropic', needsKey: true },
      ],
    }
    const calls = []
    const actions = {
      openSettings() {},
      closeSettings() { calls.push(['closeSettings']) },
      openSession(id) { calls.push(['openSession', id]) },
      setPrefs: () => Promise.resolve(),
      providers: () => Promise.resolve({
        available: true, revision: 1, addable: [],
        providers: [
          { id: 'deepseek', name: 'DeepSeek', key: { configured: true, writable: true }, models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }] },
          { id: 'anthropic', name: 'Anthropic', key: { configured: false, writable: true }, models: [{ ref: 'anthropic/claude-sonnet', name: 'Claude Sonnet' }] },
        ],
      }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
    }
    const draw = (page, extra = actions) => harness.render(harness.React.createElement(SettingsDialog, { page, id: null, roster, actions: extra, useUpdate: sel => sel({}) }))
    // Before the providers answer, keyless Writer waits for its key row instead of showing a failure.
    const first = findAll(draw('overview'), n => n.props?.className === 'bt-ov-alert')
    assert.deepEqual(first.map(alert => textOf(findAll(alert, n => n.props?.className === 'bt-ov-alert-title')[0])), ['Coder'])
    await new Promise(resolve => setTimeout(resolve, 0))
    draw('overview')
    await new Promise(resolve => setTimeout(resolve, 0))
    const tree = draw('overview')

    // Writer lacks a key and is blocked: the key row names it, so it gets no row of its own.
    const alerts = findAll(tree, n => n.props?.className === 'bt-ov-alert')
    assert.equal(alerts.length, 2)
    assert.match(textOf(alerts[0]), /Anthropic needs an API key/)
    assert.match(textOf(alerts[0]), /Used by Writer/)
    const titles = alerts.map(alert => textOf(findAll(alert, n => n.props?.className === 'bt-ov-alert-title')[0]))
    assert.deepEqual(titles, ['Anthropic needs an API key', 'Coder'])
    assert.equal(textOf(findAll(alerts[1], n => n.props?.className === 'bt-ov-alert-meta')[0]), 'The model failed (quota)')
    const open = findAll(alerts[1], n => n.type === 'button' && textOf(n) === 'Open chat')[0]
    open.props.onClick()
    assert.deepEqual(calls, [['closeSettings'], ['openSession', 'coder']])

    // Without a way to open a chat the row still shows, with no button.
    harness.unmount()
    const noOpen = { ...actions, openSession: undefined }
    draw('overview', noOpen)
    await new Promise(resolve => setTimeout(resolve, 0))
    draw('overview', noOpen)
    await new Promise(resolve => setTimeout(resolve, 0))
    const bare = findAll(draw('overview', noOpen), n => n.props?.className === 'bt-ov-alert')
    assert.equal(bare.length, 2)
    assert.equal(findAll(bare[1], n => n.type === 'button').length, 0)
    assert.equal(findAll(bare[1], n => n.props?.className === 'bt-badge bt-badge-main').length, 0)

    // A stopped Main Bot wears its star in the row.
    harness.unmount()
    roster.mainBotIds = ['chief', 'coder']
    draw('overview')
    await new Promise(resolve => setTimeout(resolve, 0))
    draw('overview')
    await new Promise(resolve => setTimeout(resolve, 0))
    const starred = findAll(draw('overview'), n => n.props?.className === 'bt-ov-alert')
    assert.equal(findAll(starred[1], n => n.props?.className === 'bt-badge bt-badge-main').length, 1)
    roster.mainBotIds = ['chief']

    harness.unmount()
    const list = draw('bots')
    const rows = findAll(list, n => n.type === 'button' && n.props?.className === 'bt-set-row')
    const rowOf = name => rows.find(row => textOf(findAll(row, n => n.props?.className === 'bt-row-title')[0]) === name)
    const tagsOf = row => findAll(row, n => n.props?.className === 'bt-tag').map(textOf)
    const coder = rowOf('Coder')
    assert.equal(findAll(coder, n => n.props?.className === 'bt-agent-badge').length, 1)
    assert.deepEqual(tagsOf(coder), ['Private', 'Needs fix'])
    assert.equal(findAll(coder, n => n.props?.['data-tone'] === 'warn').length, 1)
    assert.equal(textOf(findAll(coder, n => n.props?.className === 'bt-set-hint bt-set-bot-model')[0]), 'DeepSeek Chat')
    const chief = rowOf('Chief')
    assert.equal(findAll(chief, n => n.props?.className === 'bt-agent-badge').length, 0)
    assert.deepEqual(tagsOf(chief), ['Main Bot'])
    assert.deepEqual(tagsOf(rowOf('Writer')), ['Needs fix'])
    const stylesSrc = readFileSync(join(repoRoot, 'ds-bot/src/client/styles.js'), 'utf8')
    assert.ok(!/^[.]bt-set-model[{]/m.test(stylesSrc), 'General page model rows share .bt-set-model and must not get the Bots-list width cap')
    assert.ok(stylesSrc.includes('.bt-set-bot .bt-tag{flex:0 1 auto;min-width:0}'), 'Bots-list tags shrink in narrow rows')
    harness.unmount()
  })
})

test('General Locations shows Data location from folders() fallback when dsBotApp is absent', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const prevApp = globalThis.dsBotApp
    delete globalThis.dsBotApp
    try {
      const harness = makeStatefulReact()
      const mod = { exports: {} }
      new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
        id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
      ))
      const { SettingsDialog } = mod.exports
      const actions = {
        openSettings() {},
        closeSettings() {},
        folders: () => Promise.resolve({ team: '/tmp/team-ws', data: '/tmp/dsh-data' }),
        setPrefs: () => Promise.resolve(),
      }
      const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
        page: 'general', id: null, roster: baseRoster, actions, useUpdate: sel => sel({}),
      }))
      draw()
      await new Promise(resolve => setTimeout(resolve, 0))
      const tree = draw()
      const text = textOf(tree)
      assert.match(text, /Data location/)
      assert.match(text, /\/tmp\/dsh-data/)
      harness.unmount()
    } finally {
      if (prevApp !== undefined) globalThis.dsBotApp = prevApp
    }
  })
})

test('a part keeps the request it opened with while the user moves between anchors of its domain', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports
    let route = ['schedules', 'chief']
    const actions = {
      openSettings: (page, id) => { route = [page, id ?? null] },
      closeSettings() {},
      setPrefs: () => Promise.resolve(),
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, { page: route[0], id: route[1], roster: baseRoster, actions, useUpdate: sel => sel({}) }))
    const anchorBtn = (tree, label) => findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-anchor' && textOf(n) === label)[0]
    const panel = (tree, key) => findAll(tree, n => n.props?.className === 'bt-set-part' && n.props?.['data-part'] === key)[0]
    const newTaskButton = tree => findAll(panel(tree, 'schedules'), n => n.type === 'button' && n.props?.['data-tour'] === 'new-task')
    draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    let tree = draw()
    assert.equal(newTaskButton(tree).length, 0, 'a new-task link opens the form')
    // Moving to Bots anchor and back keeps the open request on the shared scrolling page.
    anchorBtn(tree, 'Bots').props.onClick()
    tree = draw()
    assert.ok(panel(tree, 'schedules'), 'all parts of Team stay mounted in the scrolling page')
    anchorBtn(tree, 'Scheduled tasks').props.onClick()
    tree = draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    tree = draw()
    assert.equal(newTaskButton(tree).length, 0, 'returning via anchor keeps the open request')
    // Another domain starts clean: back on Team → Scheduled tasks without a request, the form is closed.
    route = ['models', null]
    draw()
    route = ['schedules', null]
    tree = draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    tree = draw()
    assert.equal(newTaskButton(tree).length, 1)
    harness.unmount()
  })
})

test('Scheduled tasks "Show all" clears a Bot filter, while an anchor round trip keeps it', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports
    let route = ['schedules', 'bot:chief']
    const actions = {
      openSettings: (page, id) => { route = [page, id ?? null] },
      closeSettings() {},
      setPrefs: () => Promise.resolve(),
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, { page: route[0], id: route[1], roster: baseRoster, actions, useUpdate: sel => sel({}) }))
    const part = tree => findAll(tree, n => n.props?.className === 'bt-set-part' && n.props?.['data-part'] === 'schedules')[0]
    const showAll = tree => findAll(part(tree), n => n.type === 'button' && textOf(n) === 'Show all')
    draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    let tree = draw()
    assert.equal(showAll(tree).length, 1, "a Bot's link filters to that Bot")

    // Move anchor to Bots and back: still filtered.
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-anchor' && textOf(n) === 'Bots')[0].props.onClick()
    tree = draw()
    findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-anchor' && textOf(n) === 'Scheduled tasks')[0].props.onClick()
    tree = draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    tree = draw()
    assert.equal(showAll(tree).length, 1, 'an anchor round trip keeps the filter')

    // "Show all" routes to the part without an owner: every Bot's tasks.
    showAll(tree)[0].props.onClick()
    tree = draw()
    await new Promise(resolve => setTimeout(resolve, 0))
    tree = draw()
    assert.equal(showAll(tree).length, 0, '"Show all" lifts the filter')

    // A new task after "Show all" targets a real Bot, not the filter string.
    findAll(part(tree), n => n.type === 'button' && n.props?.['data-tour'] === 'new-task')[0].props.onClick()
    tree = draw()
    assert.equal(findAll(part(tree), n => n.type === 'select').length, 0)
    const target = findAll(part(tree), n => n.type === 'button' && n.props?.['aria-haspopup'] === 'listbox' && n.props?.className?.includes('bt-task-bot'))[0]
    assert.equal(target.props['data-value'], 'chief')
    harness.unmount()
  })
})

test('search names a model by provider when two share a name, and offers no switch when no Bot would move', async () => {
  const code = await loadBundle("export { searchHits } from './src/client/settings-palette.js'")
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => makeStatefulReact().React)
  const { searchHits } = mod.exports
  const models = [
    { ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', providerName: 'DeepSeek' },
    { ref: 'router/deepseek-chat', name: 'DeepSeek Chat', providerName: 'Router' },
  ]
  const bots = [{ id: 'a', name: 'A', model: 'deepseek/deepseek-chat' }]
  const titles = searchHits('deepseek chat', { roster: { bots, rooms: [], models } }).filter(hit => hit.kind === 'action').map(hit => hit.title)
  // A is already on DeepSeek's model, so only the Router one would move it.
  assert.deepEqual(titles, ['Switch Bots to DeepSeek Chat · Router…'])
  const local = [{ id: 'l', name: 'L', model: 'local-codex-cli/default' }]
  assert.equal(searchHits('deepseek chat', { roster: { bots: local, rooms: [], models } }).filter(hit => hit.kind === 'action').length, 0)
})

test('searchHits finds the team Agent preset setting in General', async () => {
  const code = await loadBundle("export { searchHits } from './src/client/settings-palette.js'")
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => makeStatefulReact().React)
  const { searchHits } = mod.exports
  const extra = [{ id: 'agent-presets', label: 'Agent presets' }]
  for (const query of ['new bot preset', 'agent preset']) {
    const hit = searchHits(query, { roster: baseRoster, extra })[0]
    assert.equal(hit?.title, 'Agent preset', query)
    assert.equal(hit?.page, 'general', query)
  }
})

test('searchHits indexes Engine settings subpages when DSH plugins/models sections exist and respects surfaceMode', async () => {
  const code = await loadBundle("export { searchHits } from './src/client/settings-palette.js'")
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => makeStatefulReact().React)
  const { searchHits } = mod.exports
  const roster = { bots: [], rooms: [], models: [] }
  const dshBot = {
    ownWindow: true,
    pluginSubTarget: true,
    surfaceMode: 'bot',
    sections: [
      { id: 'account', label: 'Account' },
      { id: 'plugins', label: 'Plugins' },
      { id: 'agent-presets', label: 'Agent presets' },
    ],
  }
  const extra = dshBot.sections.filter(s => s.id !== 'plugins')

  const loopHits = searchHits('agent loop', { roster, extra, dsh: dshBot })
  assert.ok(loopHits.some(h => h.page === 'plugins' && h.target === 'dsh:agent-loop'), 'Agent loop indexed in settings search')

  const shellHits = searchHits('shell', { roster, extra, dsh: dshBot })
  assert.ok(shellHits.some(h => h.page === 'plugins' && h.target === 'dsh:shell'), 'Shell indexed in settings search')

  const webHits = searchHits('web search', { roster, extra, dsh: dshBot })
  assert.ok(webHits.some(h => h.page === 'plugins' && h.target === 'dsh:web-search'), 'Web search indexed in settings search')

  const engPlugHits = searchHits('engine plugins', { roster, extra, dsh: dshBot })
  assert.ok(engPlugHits.some(h => h.page === 'plugins' && h.target === 'dsh'), 'Engine plugins indexed in settings search')

  const subBotHits = searchHits('subagents', { roster, extra, dsh: dshBot })
  assert.equal(subBotHits.some(h => h.target === 'dsh:subagent'), false, 'Subagents hidden in Bot mode search')

  // Native DSH Web surface (no ownWindow / pluginSubTarget) keeps Engine plugins root but omits unsupported detail links.
  const dshNativeWeb = { sections: dshBot.sections }
  assert.ok(searchHits('engine plugins', { roster, extra, dsh: dshNativeWeb }).some(h => h.page === 'plugins' && h.target === 'dsh'))
  assert.equal(searchHits('shell', { roster, extra, dsh: dshNativeWeb }).some(h => h.target === 'dsh:shell'), false)
  assert.equal(searchHits('agent loop', { roster, extra, dsh: dshNativeWeb }).some(h => h.target === 'dsh:agent-loop'), false)

  const dshAgent = { ...dshBot, surfaceMode: 'agent', sections: [...dshBot.sections, { id: 'models', label: 'Models' }] }
  const subAgentHits = searchHits('subagents', { roster, extra, dsh: dshAgent })
  assert.ok(subAgentHits.some(h => h.page === 'plugins' && h.target === 'dsh:subagent'), 'Subagents indexed in Classic Agent mode search')

  // DS Bot edits model providers itself; a search for the old DSH page lands on Providers.
  const advModelsHits = searchHits('advanced settings', { roster, extra, dsh: dshAgent })
  assert.equal(advModelsHits.some(h => h.target === 'advanced'), false)
  assert.ok(advModelsHits.some(h => h.page === 'models' && h.id === 'models'), 'Providers found by the old page name')

  const dshDesktop = {
    ownWindow: true,
    pluginSubTarget: true,
    surfaceMode: 'bot',
    sections: [
      { id: 'account', label: 'Account' },
      { id: 'web-search', label: 'Web search' },
      { id: 'plugins', label: 'Plugins' },
      { id: 'engine-diagnostics', label: 'Engine diagnostics' },
      { id: 'agent-presets', label: 'Agent presets' },
    ],
  }
  const desktopExtra = dshDesktop.sections.filter(s => !['account', 'plugins', 'web-search', 'engine-diagnostics'].includes(s.id))

  const accountDesktopHits = searchHits('account', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.ok(accountDesktopHits.some(h => h.page === 'account' && !h.dshId), 'Account indexed as top-level setting')
  assert.equal(accountDesktopHits.some(h => h.id === 'dsh:account'), false, 'Account not duplicated under Engine')
  assert.ok(searchHits('账号', { roster, extra: desktopExtra, dsh: dshDesktop }).some(h => h.page === 'account'), 'Chinese Account keyword hits top-level Account')
  assert.equal(
    searchHits('account', { roster, extra: desktopExtra, dsh: dshDesktop, pageAvailable: p => p !== 'account' }).some(h => h.page === 'account'),
    false,
    'Account search hit respects pageAvailable("account")',
  )

  const webDesktopHits = searchHits('web search', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.ok(webDesktopHits.some(h => h.page === 'web-search' && !h.target), 'Web search indexed under Tools')
  assert.equal(webDesktopHits.some(h => h.target === 'dsh:web-search'), false, 'legacy Engine web-search hit omitted when Tools Web search exists')

  const diagDesktopHits = searchHits('engine diagnostics', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.ok(diagDesktopHits.some(h => h.page === 'plugins' && h.target === 'diagnostics'), 'Engine diagnostics indexed under Plugins')

  const invDesktopHits = searchHits('plugin list', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.ok(invDesktopHits.some(h => h.page === 'plugins' && h.target === 'diagnostics:inventory'), 'Plugin list routes to Engine diagnostics inventory')

  const shellDesktopHits = searchHits('shell', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.ok(shellDesktopHits.some(h => h.page === 'plugins' && h.target === 'diagnostics:shell'), 'Shell routes to Engine diagnostics')

  const loopDesktopHits = searchHits('agent loop', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.ok(loopDesktopHits.some(h => h.page === 'plugins' && h.target === 'diagnostics:agent-loop'), 'Agent loop routes to Engine diagnostics')

  const defModelHits = searchHits('default model', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.equal(defModelHits.some(h => h.id === 'engine:default-model'), false, 'duplicate Engine default-model search entry removed')

  const subDesktopBot = searchHits('subagents', { roster, extra: desktopExtra, dsh: dshDesktop })
  assert.equal(subDesktopBot.some(h => h.target === 'diagnostics:subagent'), false, 'Subagents hidden in Bot mode search')

  const subDesktopAgent = searchHits('subagents', { roster, extra: desktopExtra, dsh: { ...dshDesktop, surfaceMode: 'agent' } })
  assert.ok(subDesktopAgent.some(h => h.page === 'plugins' && h.target === 'diagnostics:subagent'), 'Subagents indexed under diagnostics in Classic Agent mode')

  // Respects pageAvailable('plugins') === false symmetrically with models.
  assert.equal(
    searchHits('engine plugins', { roster, extra, dsh: dshBot, pageAvailable: p => p !== 'plugins' }).some(h => h.page === 'plugins'),
    false,
    'engine plugin hits respect pageAvailable("plugins")',
  )
})

test('PrivacyPage displays Saved confirmation when session log upload succeeds and clears stale Saved on subsequent failure', async () => {
  const code = await loadBundle("export { PrivacyPage } from './src/client/privacy-page.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  const { PrivacyPage } = mod.exports

  let current = { usage: false, errors: false, noticeAccepted: true, dshSessionLog: false, dshFeedbackTelemetry: false, anonId: 'a1', anonMonth: '2026-11', recentSent: [] }
  let failNext = false
  const errors = []
  const actions = {
    telemetryStatus: async () => current,
    telemetryUpdate: async (patch) => {
      if (failNext) throw new Error('write failed')
      current = { ...current, ...patch }
      return current
    },
  }
  const run = p => Promise.resolve(p).catch(err => { errors.push(err.message) })
  const Section = ({ title, children }) => harness.React.createElement('section', null, title, ...(children ?? []))
  const Row = ({ label, children }) => harness.React.createElement('div', null, label, ...(children ?? []))
  const draw = () => harness.render(harness.React.createElement(PrivacyPage, { actions, run, Section, Row }))

  draw()
  await new Promise(r => setTimeout(r, 0))
  let tree = draw()
  const logSwitch = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Upload Session Log to DeepSeek API')[0]
  assert.ok(logSwitch)
  logSwitch.props.onClick()
  await new Promise(r => setTimeout(r, 0))
  tree = draw()
  assert.ok(findAll(tree, n => n.props?.role === 'status' && textOf(n).includes('Saved')).length === 1, 'shows Saved status after toggling session log upload')

  failNext = true
  findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Upload Session Log to DeepSeek API')[0].props.onClick()
  await new Promise(r => setTimeout(r, 0))
  tree = draw()
  assert.deepEqual(errors, ['write failed'])
  assert.equal(findAll(tree, n => n.props?.role === 'status' && textOf(n).includes('Saved')).length, 0, 'clears stale Saved status when next save fails')
  harness.unmount()
})

test('SettingsDialog passes dsh?.ownWindow to PluginsPage so plugin fallback without dsh keeps all DSH bundles visible while desktop hides disabled ones', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const prevApp = globalThis.dsBotApp
    delete globalThis.dsBotApp
    try {
      const pluginsView = {
        managerAvailable: true,
        slots: { browser: { active: null, desired: null, status: 'idle', choices: [] } },
        catalog: { offline: false, sources: [], errors: [] },
        plugins: [
          {
            id: 'dsh:@deepseek-ai/dsh-experimental-inspector-profile',
            name: 'Developer tools',
            description: 'Web inspector',
            category: 'dev',
            slot: null,
            kind: 'dsh',
            installed: true,
            enabled: false,
            active: false,
            status: 'inactive',
            packageName: '@deepseek-ai/dsh-experimental-inspector-profile',
          },
          {
            id: 'dsh:@deepseek-ai/dsh-experimental-liveshare',
            name: 'Live share',
            description: 'Active liveshare',
            category: 'tools',
            slot: null,
            kind: 'dsh',
            installed: true,
            enabled: true,
            active: true,
            status: 'ready',
            packageName: '@deepseek-ai/dsh-experimental-liveshare',
          },
        ],
      }
      const mountDialog = async (dsh) => {
        const harness = makeStatefulReact()
        const mod = { exports: {} }
        new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
        const { SettingsDialog } = mod.exports
        const actions = {
          openSettings: () => {},
          closeSettings: () => {},
          providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
          folders: () => Promise.resolve({ team: '/work' }),
          pluginsList: () => Promise.resolve(pluginsView),
        }
        const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
          page: 'plugins', id: null, roster: baseRoster, actions, dsh, useUpdate: sel => sel({}),
        }))
        draw()
        await new Promise(r => setTimeout(r, 0))
        const tree = draw()
        const out = textOf(tree)
        harness.unmount()
        return out
      }

      // Plugin fallback (dsh === undefined, no globalThis.dsBotApp): disabled DSH Web bundle stays visible.
      const fallbackText = await mountDialog(undefined)
      assert.match(fallbackText, /Developer tools/, 'plugin fallback with dsh=undefined must keep disabled DSH bundles visible')
      assert.match(fallbackText, /Live share/)

      // Desktop (dsh.ownWindow === true): disabled desktop-unsupported bundle is hidden, enabled one stays visible.
      const desktopText = await mountDialog({ ownWindow: true, sections: [], renderSlot: () => null })
      assert.doesNotMatch(desktopText, /Developer tools/, 'desktop hides disabled desktop-unsupported bundles')
      assert.match(desktopText, /Live share/, 'desktop keeps already-enabled bundles visible')
    } finally {
      if (prevApp === undefined) delete globalThis.dsBotApp
      else globalThis.dsBotApp = prevApp
    }
  })
})

test('readOnly roster disables mutating controls across all Settings pages while preserving navigation and inspection', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const readOnlyRoster = {
      ...baseRoster,
      readOnly: 'locked',
      bots: [
        {
          id: 'chief', name: 'Chief', role: 'Lead', workDir: '/work/chief', extraDirs: ['/extra'],
          instructions: 'Lead the team', capabilities: ['docs'], computer: { level: 'background', apps: { safari: { name: 'Safari' } } },
          browserGrants: [{ site: 'example.com', kinds: ['post'], until: Date.now() + 3_600_000 }],
        },
        { id: 'writer', name: 'Writer', workDir: '/work/writer' },
      ],
      byId: {
        chief: {
          id: 'chief', name: 'Chief', role: 'Lead', workDir: '/work/chief', extraDirs: ['/extra'],
          instructions: 'Lead the team', capabilities: ['docs'], computer: { level: 'background', apps: { safari: { name: 'Safari' } } },
          browserGrants: [{ site: 'example.com', kinds: ['post'], until: Date.now() + 3_600_000 }],
        },
        writer: { id: 'writer', name: 'Writer', workDir: '/work/writer' },
      },
      rooms: [{ id: 'r1', name: 'Design', named: true, notice: 'Be kind', members: ['chief', 'writer'], admin: 'chief', mode: 'admin', permission: 'workspace-write', extraDirs: ['/extra'] }],
      roomsById: { r1: { id: 'r1', name: 'Design', named: true, notice: 'Be kind', members: ['chief', 'writer'], admin: 'chief', mode: 'admin', permission: 'workspace-write', extraDirs: ['/extra'] } },
      permissions: { defaultPreset: 'workspace-write', options: [{ value: 'read-only', name: 'Read only' }, { value: 'workspace-write', name: 'Workspace' }] },
      privateArchives: [{ id: 'priv-1', name: 'Vault', workDir: '/work/vault' }],
      capabilities: [{ name: 'docs', kind: 'mcp', transport: 'stdio', approved: false, description: 'Docs server' }],
      computer: { enabled: true, macos: true, provider: { state: 'ready' } },
      connectors: { connectors: [{ id: 'github', name: 'GitHub', category: 'dev', state: 'off', auth: { kind: 'oauth' } }], mail: { accounts: [] } },
      im: { connections: [{ id: 'tg-1', platform: 'telegram', enabled: true, botId: 'chief', requests: [{ id: 'req-1', name: 'Alice' }], paired: [], chats: {} }], platforms: ['telegram'] },
      imStatus: { 'tg-1': { state: 'ready' } },
      phone: { on: true, status: 'online', server: '', phones: [{ id: 'p1', name: 'Pixel', pairedAt: Date.now(), connected: false }], pairing: null },
      secrets: [{ name: 'GH_TOKEN', scope: 'all', purpose: 'GitHub', createdAt: Date.now() }],
      secretStore: { mode: 'plaintext' },
      prefs: {
        theme: 'custom-1',
        themes: { 'custom-1': { label: 'My Theme', light: { accent: '#2563eb', bg: '#ffffff', text: '#111111', sidebar: '#f5f5f5', bubble: '#eef2ff', card: '#ffffff', user: '#2563eb', userText: '#ffffff' }, dark: { accent: '#60a5fa', bg: '#111111', text: '#f5f5f5', sidebar: '#181818', bubble: '#1e293b', card: '#1f2937', user: '#2563eb', userText: '#ffffff' } } },
        defaultBotModel: 'deepseek-official/deepseek-flash',
        approvalModel: 'deepseek-official/deepseek-flash',
        appearance: { background: { kind: 'color', color: '#223344', dim: 10, surface: 90 } },
      },
    }
    const mountPage = async (page, id = null) => {
      const harness = makeStatefulReact()
      const mod = { exports: {} }
      new Function('module', 'exports', 'require', code)(mod, mod.exports, dep => (
        dep === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : dep === 'react-dom' ? { createPortal: el => el } : harness.React
      ))
      const { SettingsDialog } = mod.exports
      const actions = {
        openSettings: () => {},
        closeSettings: () => {},
        openMemory: () => {},
        openSession: () => {},
        setPrefs: () => Promise.resolve(),
        setMain: () => Promise.resolve(),
        updateBot: () => Promise.resolve(),
        updateRoom: () => Promise.resolve(),
        deleteBot: () => Promise.resolve(),
        deleteRoom: () => Promise.resolve(),
        duplicateBot: () => Promise.resolve({ id: 'copy' }),
        setFlags: () => Promise.resolve(),
        setChatBackground: () => Promise.resolve(),
        releasePrivate: () => Promise.resolve(),
        folders: () => Promise.resolve({ team: '/work', data: '/data' }),
        presets: () => Promise.resolve({ presets: [] }),
        providers: () => Promise.resolve({
          available: true,
          revision: 1,
          providers: [{ id: 'deepseek', name: 'DeepSeek', key: { configured: false, writable: true }, models: [{ id: 'deepseek-chat', ref: 'deepseek/deepseek-chat' }] }],
        }),
        schedules: () => Promise.resolve({
          available: true,
          canPause: true,
          tasks: [{ id: 't1', sessionId: 'chief', botId: 'chief', title: 'Daily', prompt: 'Check', kind: 'daily', time: '09:00', status: 'active', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }],
        }),
        schedulePause: () => Promise.resolve({ available: true, tasks: [] }),
        scheduleDelete: () => Promise.resolve({ available: true, tasks: [] }),
        telemetryStatus: () => Promise.resolve({
          noticeAccepted: true, usage: true, errors: false, dshSessionLog: true, dshFeedbackTelemetry: false,
          anonId: 'anon-1', anonMonth: '2026-11', envDisabled: false, recentSent: [{ type: 'daily' }],
        }),
        telemetryUpdate: () => Promise.resolve(),
        telemetryResetId: () => Promise.resolve(),
        telemetryClearLog: () => Promise.resolve(),
        diagnostics: () => Promise.resolve({}),
        diagnosticsLog: () => Promise.resolve({ entries: [] }),
        repoStars: () => Promise.resolve(0),
      }
      const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
        page, id, roster: readOnlyRoster, actions, dsh: { ownWindow: true, sections: [], renderSlot: () => null }, useUpdate: sel => sel({}),
      }))
      draw()
      await new Promise(r => setTimeout(r, 0))
      const tree = draw()
      return { tree, unmount: () => harness.unmount() }
    }

    const mounted = []
    const open = async (page, id = null) => {
      const m = await mountPage(page, id)
      mounted.push(m)
      return m
    }
    try {
      // Overview: New Bot disabled, missing-key Attention renders read-only Open button instead of inline KeyEditor.
      const ov = await open('overview')
      assert.equal(findAll(ov.tree, n => n.type === 'button' && n.props?.className === 'bt-ov-bot bt-ov-new')[0]?.props?.disabled, true, 'Overview New Bot disabled')
      assert.equal(findAll(ov.tree, n => n.type === 'input' && n.props?.type === 'password').length, 0, 'Overview hides inline KeyEditor in readOnly')

      // General: switches, number inputs, Reset disabled.
      const gen = await open('general')
      assert.equal(findAll(gen.tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Enter sends message')[0]?.props?.disabled, true)
      assert.equal(findAll(gen.tree, n => n.type === 'button' && textOf(n) === 'Reset')[0]?.props?.disabled, true)

      // Appearance: theme cards, swatches, color/range/file inputs, textarea, switches, Restore all disabled; Export & mode inspection stay enabled.
      const app = await open('appearance')
      const appPage = findAll(app.tree, n => n.props?.['data-page'] === 'appearance')[0]
      for (const input of findAll(appPage, n => n.type === 'input' || n.type === 'textarea')) {
        assert.equal(input.props?.disabled, true, `Appearance input ${input.props?.['aria-label'] ?? input.props?.type} should be disabled in readOnly`)
      }
      for (const sw of findAll(appPage, n => n.type === 'button' && n.props?.role === 'switch')) {
        assert.equal(sw.props?.disabled, true, `Appearance switch ${sw.props?.['aria-label']} should be disabled in readOnly`)
      }
      assert.equal(findAll(appPage, n => n.type === 'button' && textOf(n) === 'New theme')[0]?.props?.disabled, true)
      assert.equal(findAll(appPage, n => n.type === 'button' && textOf(n) === 'Restore')[0]?.props?.disabled, true)
      assert.equal(findAll(appPage, n => n.type === 'button' && textOf(n) === 'Derive')[0]?.props?.disabled, true)
      assert.equal(findAll(appPage, n => n.type === 'button' && textOf(n) === 'Export')[0]?.props?.disabled, undefined, 'Export theme stays enabled in readOnly')
      assert.equal(findAll(appPage, n => n.type === 'button' && n.props?.className === 'bt-set-row bt-look-more')[0]?.props?.disabled, undefined, 'More settings toggle stays enabled in readOnly')

      // Team (Bots, Groups, Schedules, KeptPrivateSection): New Bot, Create group, New task, Pause/Delete task, Remove protection disabled.
      const team = await open('bots')
      assert.equal(findAll(team.tree, n => n.type === 'button' && n.props?.['data-tour'] === 'new-bot')[0]?.props?.disabled, true)
      assert.equal(findAll(team.tree, n => n.type === 'button' && n.props?.['data-tour'] === 'new-group')[0]?.props?.disabled, true)
      assert.equal(findAll(team.tree, n => n.type === 'button' && n.props?.['data-tour'] === 'new-task')[0]?.props?.disabled, true)
      assert.equal(findAll(team.tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Pause task')[0]?.props?.disabled, true)
      assert.equal(findAll(team.tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Delete task')[0]?.props?.disabled, true)
      assert.equal(findAll(team.tree, n => n.type === 'button' && textOf(n) === 'Remove protection')[0]?.props?.disabled, true)

      // Bot detail form: avatar, inputs, textarea, switches, menus, capabilities, computer level/revoke, new task, duplicate/delete disabled; Memory stays enabled.
      const botDetail = await open('bots', 'chief')
      const botForm = findAll(botDetail.tree, n => n.props?.className === 'bt-bs')[0]
      for (const input of findAll(botForm, n => n.type === 'input' || n.type === 'textarea')) {
        assert.equal(input.props?.disabled, true, `Bot form input ${input.props?.['aria-label'] ?? input.props?.type} disabled in readOnly`)
      }
      for (const sw of findAll(botForm, n => n.type === 'button' && n.props?.role === 'switch')) {
        assert.equal(sw.props?.disabled, true, `Bot form switch ${sw.props?.['aria-label']} disabled in readOnly`)
      }
      assert.equal(findAll(botForm, n => n.type === 'button' && n.props?.className === 'bt-avatar-trigger')[0]?.props?.disabled, true)
      assert.equal(findAll(botForm, n => n.type === 'button' && textOf(n).includes('Duplicate'))[0]?.props?.disabled, true)
      assert.equal(findAll(botForm, n => n.type === 'button' && textOf(n) === 'Revoke')[0]?.props?.disabled, true)
      assert.equal(findAll(botForm, n => n.type === 'button' && textOf(n).includes('New task'))[0]?.props?.disabled, true)
      assert.equal(findAll(botForm, n => n.type === 'button' && n.props?.['aria-label']?.includes("Chief's memory"))[0]?.props?.disabled, undefined, 'Memory navigation stays enabled')

      // Group detail form: avatar, inputs, Who answers, folder, permissions, Unset/Make admin, Add member, sidebar switches, Delete group disabled; member chat nav enabled.
      const groupDetail = await open('groups', 'r1')
      const groupForm = findAll(groupDetail.tree, n => n.props?.className === 'bt-bs')[0]
      for (const input of findAll(groupForm, n => n.type === 'input' || n.type === 'textarea')) {
        assert.equal(input.props?.disabled, true, `Group form input ${input.props?.['aria-label'] ?? input.props?.type} disabled in readOnly`)
      }
      for (const sw of findAll(groupForm, n => n.type === 'button' && n.props?.role === 'switch')) {
        assert.equal(sw.props?.disabled, true, `Group form switch ${sw.props?.['aria-label']} disabled in readOnly`)
      }
      assert.equal(findAll(groupForm, n => n.type === 'button' && n.props?.className === 'bt-avatar-trigger')[0]?.props?.disabled, true)
      assert.equal(findAll(groupForm, n => n.type === 'button' && textOf(n) === 'Unset')[0]?.props?.disabled, true)
      assert.equal(findAll(groupForm, n => n.type === 'button' && textOf(n) === 'Make admin')[0]?.props?.disabled, true)
      assert.equal(findAll(groupForm, n => n.type === 'button' && textOf(n).includes('Delete group'))[0]?.props?.disabled, true)
      assert.equal(findAll(groupForm, n => n.type === 'button' && n.props?.className === 'bt-gs-who')[0]?.props?.disabled, undefined, 'Member chat navigation stays enabled')

      // Connect & Tools pages: mutating controls disabled while search/filter/show stay enabled.
      const conn = await open('connectors')
      assert.equal(findAll(conn.tree, n => n.type === 'button' && textOf(n).includes('Custom'))[0]?.props?.disabled, true)
      assert.equal(findAll(conn.tree, n => n.type === 'button' && textOf(n) === 'Allow')[0]?.props?.disabled, true, 'IM Allow disabled')
      assert.equal(findAll(conn.tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Phone access')[0]?.props?.disabled, true)

      const tools = await open('computer')
      assert.equal(findAll(tools.tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Let Bots use the computer')[0]?.props?.disabled, true)
      assert.equal(findAll(tools.tree, n => n.type === 'button' && n.props?.['data-tour'] === 'browser-allow')[0]?.props?.disabled, true)
      assert.equal(findAll(tools.tree, n => n.type === 'button' && n.props?.['data-tour'] === 'cap-add')[0]?.props?.disabled, true)
      assert.equal(findAll(tools.tree, n => n.type === 'button' && n.props?.['data-tour'] === 'secret-add')[0]?.props?.disabled, true)
      assert.equal(findAll(tools.tree, n => n.type === 'button' && textOf(n) === 'Encrypt keys at rest')[0]?.props?.disabled, true)

      // Privacy: switches & Clear disabled; Show inspection stays enabled.
      const priv = await open('privacy')
      const privSwitches = findAll(priv.tree, n => n.type === 'button' && n.props?.role === 'switch')
      assert.ok(privSwitches.length >= 4, 'Privacy switches render')
      assert.equal(privSwitches.every(s => s.props?.disabled === true), true, 'all Privacy switches disabled in readOnly')
      assert.equal(findAll(priv.tree, n => n.type === 'button' && textOf(n) === 'Clear')[0]?.props?.disabled, true)
      assert.equal(findAll(priv.tree, n => n.type === 'button' && textOf(n) === 'Show')[0]?.props?.disabled, false)
    } finally {
      for (const m of mounted) m.unmount()
    }
  })
})

test('⌘K Advanced jump stays anchored when ResizeObserver fires past 450 ms and works when parts === null after prior scroll', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const origRO = globalThis.ResizeObserver
    const roCallbacks = []
    globalThis.ResizeObserver = class {
      constructor(cb) { this.cb = cb; roCallbacks.push(cb) }
      observe() {}
      disconnect() { this.disconnected = true }
    }
    try {
      const harness = makeStatefulReact()
      const mod = { exports: {} }
      new Function('module', 'exports', 'require', code)(mod, mod.exports, dep => (
        dep === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : dep === 'react-dom' ? { createPortal: el => el } : harness.React
      ))
      const { SettingsDialog } = mod.exports

      let currentPage = 'bots'
      const scrollCalls = []
      const makeBox = () => ({
        scrollTop: 0,
        clientHeight: 500,
        scrollHeight: 1800,
        getBoundingClientRect: () => ({ top: 0 }),
        querySelector: (sel) => (sel === '[data-tour="advanced"]'
          ? { getBoundingClientRect: () => ({ top: 640 }) }
          : sel === '[data-part="general"]'
            ? { getBoundingClientRect: () => ({ top: 0 }) }
            : null),
        querySelectorAll: () => [{ dataset: { part: 'general' }, getBoundingClientRect: () => ({ top: 0 }) }],
        scrollTo: (opts) => { scrollCalls.push(opts.top) },
      })
      const box = makeBox()
      const actions = {
        openSettings: (page) => { currentPage = page },
        closeSettings: () => {},
        providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
        folders: () => Promise.resolve({ team: '/work' }),
        schedules: () => Promise.resolve({ available: true, tasks: [] }),
        setPrefs: () => Promise.resolve(),
      }
      const draw = () => {
        const tree = harness.render(harness.React.createElement(SettingsDialog, {
          page: currentPage, id: null, roster: baseRoster, actions, dsh: { ownWindow: true, sections: [], renderSlot: () => null }, useUpdate: sel => sel({}),
        }))
        const scroller = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-settings-scroll'))[0]
        if (scroller?.props?.ref) scroller.props.ref.current = box
        const dialog = findAll(tree, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-settings'))[0]
        if (dialog?.props?.ref) dialog.props.ref.current = { querySelector: sel => (sel === '.bt-settings-scroll' ? box : null) }
        return tree
      }

      // Simulate user scrolling on another page before opening ⌘K.
      let tree = draw()
      const scroller = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-settings-scroll'))[0]
      scroller.props.onWheel?.()

      // Open search palette, pick Memory (General → Advanced).
      const searchBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-tour'] === 'search')[0]
      searchBtn.props.onClick()
      tree = draw()
      const paletteInput = findAll(tree, n => n.type === 'input' && n.props?.role === 'combobox')[0]
      paletteInput.props.onChange({ target: { value: 'Memory' } })
      tree = draw()
      const memHit = findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n).includes('Memory'))[0]
      assert.ok(memHit, 'Memory search hit found')
      memHit.props.onClick()
      tree = draw()
      assert.equal(currentPage, 'general')

      // Wait > 500 ms (past the old 450 ms timer race), then fire ResizeObserver as if a sibling expanded.
      await new Promise(r => setTimeout(r, 520))
      scrollCalls.length = 0
      for (const cb of roCallbacks) cb()
      assert.ok(scrollCalls.length > 0, 'ResizeObserver still re-anchors after 450 ms')
      assert.ok(scrollCalls.every(top => top > 0), `expected Advanced scroll (>0), never snapping back to 0: ${JSON.stringify(scrollCalls)}`)
      // Clicking a card inside .bt-settings-scroll yields scroll control so subsequent ResizeObserver ticks do not snap back.
      scrollCalls.length = 0
      const childClickTarget = { tagName: 'BUTTON' }
      findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-settings-scroll'))[0]?.props?.onPointerDownCapture?.({ target: childClickTarget, currentTarget: box })
      for (const cb of roCallbacks) cb()
      assert.equal(scrollCalls.length, 0, 'child pointerdown inside settings scroller must stop settle ResizeObserver from yanking scroll')
      // Also verify single-part General (parts === null, e.g. when Shortcuts is unavailable) scrolls to Advanced even after prior scroll.
      currentPage = 'bots'
      tree = draw()
      findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-settings-scroll'))[0]?.props?.onWheel?.()
      const drawSinglePart = () => {
        const t2 = harness.render(harness.React.createElement(SettingsDialog, {
          page: currentPage, id: null, roster: baseRoster, actions, dsh: { ownWindow: false, sections: [], renderSlot: () => null }, useUpdate: sel => sel({}),
        }))
        const scroller2 = findAll(t2, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-settings-scroll'))[0]
        if (scroller2?.props?.ref) scroller2.props.ref.current = box
        const dialog2 = findAll(t2, n => String(n.props?.className ?? '').split(/\s+/).includes('bt-settings'))[0]
        if (dialog2?.props?.ref) dialog2.props.ref.current = { querySelector: sel => (sel === '.bt-settings-scroll' ? box : null) }
        return t2
      }
      scrollCalls.length = 0
      tree = drawSinglePart()
      findAll(tree, n => n.type === 'button' && n.props?.['data-tour'] === 'search')[0].props.onClick()
      tree = drawSinglePart()
      findAll(tree, n => n.type === 'input' && n.props?.role === 'combobox')[0].props.onChange({ target: { value: 'Memory' } })
      tree = drawSinglePart()
      findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n).includes('Memory'))[0].props.onClick()
      tree = drawSinglePart()
      await new Promise(r => setTimeout(r, 480))
      assert.ok(scrollCalls.some(top => top > 0), `single-part General should scroll to Advanced after prior scroll: ${JSON.stringify(scrollCalls)}`)
      harness.unmount()
    } finally {
      globalThis.ResizeObserver = origRO
    }
  })
})

test('Overview tiles/links and anchor bar goPart dismiss an active walkthrough tour', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, dep => (
      dep === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : dep === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports

    let currentPage = 'overview'
    let currentId = null
    const actions = {
      openSettings: (page, id) => { currentPage = page; currentId = id ?? null },
      closeSettings: () => {},
      providers: () => Promise.resolve({ available: true, providers: [], revision: 1 }),
      folders: () => Promise.resolve({ team: '/work' }),
      schedules: () => Promise.resolve({ available: true, tasks: [] }),
      diagnostics: () => Promise.resolve({ entries: [], total: 0, markdown: '' }),
      telemetryStatus: () => Promise.resolve(null),
      repoStars: () => Promise.resolve(0),
      setPrefs: () => Promise.resolve(),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
      page: currentPage, id: currentId, roster: baseRoster, actions, dsh: { ownWindow: true, sections: [], renderSlot: () => null }, useUpdate: sel => sel({}),
    }))

    // Start tour from About → Settings guide, then return to Overview and click a tile.
    try {
      currentPage = 'about'
      let tree = draw()
      const startBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('Start'))[0]
      assert.ok(startBtn, 'Settings guide Start button renders')
      startBtn.props.onClick()
      currentPage = 'overview'
      tree = draw()
      const ovLink = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-ov-link')[0]
      assert.ok(ovLink, 'Overview team link renders')
      ovLink.props.onClick()
      assert.equal(currentPage, 'bots', 'Overview team link navigates to bots')
      tree = draw()
      // Tour should be dismissed (no tour card rendered).
      assert.equal(findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-tour-card')).length, 0, 'Overview navigation dismissed active tour')

      // Start section tour on bots, then click anchor tab `groups` (goPart).
      const guideBtn = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-tour-trigger'))[0]
      assert.ok(guideBtn, 'Guide button renders on bots')
      guideBtn.props.onClick()
      tree = draw()
      const groupsAnchor = findAll(tree, n => n.type === 'button' && n.props?.id === 'bt-anchor-groups')[0]
      assert.ok(groupsAnchor, 'Groups anchor tab renders')
      groupsAnchor.props.onClick()
      assert.equal(currentPage, 'groups')
      tree = draw()
      assert.equal(findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-tour-card')).length, 0, 'goPart dismissed active tour')
    } finally {
      harness.unmount()
    }
  })
})

test('General and Shortcuts switch as discrete tabs instead of stacking on one scrolling page', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, dep => (
      dep === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : dep === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports

    let currentPage = 'general'
    const opened = []
    const actions = {
      openSettings: (page, id) => { currentPage = page; opened.push([page, id ?? null]) },
      closeSettings: () => {},
      folders: () => Promise.resolve({ team: '/work' }),
      setPrefs: () => Promise.resolve(),
    }
    const draw = () => harness.render(harness.React.createElement(SettingsDialog, {
      page: currentPage, id: null, roster: baseRoster, actions, dsh: { ownWindow: true, sections: [], renderSlot: () => null }, useUpdate: sel => sel({}),
    }))

    try {
      let tree = draw()
      const tablist = findAll(tree, n => n.props?.role === 'tablist' && n.props?.className === 'bt-settings-anchors')[0]
      assert.ok(tablist, 'General domain renders a tablist instead of stacked scroll anchors')
      const tabs = findAll(tablist, n => n.type === 'button' && n.props?.role === 'tab')
      assert.deepEqual(tabs.map(textOf), ['General', 'Shortcuts'])
      assert.equal(tabs[0].props['aria-selected'], true)
      assert.equal(tabs[0].props.tabIndex, 0)
      assert.equal(tabs[0].props['aria-controls'], 'bt-tabpanel-general')
      assert.equal(tabs[1].props['aria-selected'], false)
      assert.equal(tabs[1].props.tabIndex, -1)
      assert.equal(tabs[1].props['aria-controls'], undefined)
      assert.equal(findAll(tree, n => n.props?.className === 'bt-set-part').length, 0, 'General must not stack Shortcuts on the same scrolling page')
      assert.equal(findAll(tree, n => n.props?.role === 'tabpanel')[0]?.props?.id, 'bt-tabpanel-general')
      assert.equal(findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-sc-page')).length, 0, 'ShortcutsPage is not rendered on the General tab')

      // Clicking the Shortcuts tab switches cleanly to Shortcuts without rendering GeneralPage.
      tabs[1].props.onClick()
      assert.equal(currentPage, 'shortcuts')
      tree = draw()
      const tabsAfter = findAll(tree, n => n.type === 'button' && n.props?.role === 'tab')
      assert.equal(tabsAfter[0].props['aria-selected'], false)
      assert.equal(tabsAfter[0].props.tabIndex, -1)
      assert.equal(tabsAfter[0].props['aria-controls'], undefined)
      assert.equal(tabsAfter[1].props['aria-selected'], true)
      assert.equal(tabsAfter[1].props.tabIndex, 0)
      assert.equal(tabsAfter[1].props['aria-controls'], 'bt-tabpanel-shortcuts')
      assert.equal(findAll(tree, n => n.props?.className === 'bt-set-part').length, 0)
      assert.equal(findAll(tree, n => n.props?.role === 'tabpanel')[0]?.props?.id, 'bt-tabpanel-shortcuts')
      assert.equal(findAll(tree, n => n.props?.['data-tour'] === 'advanced').length, 0, 'GeneralPage is not rendered on the Shortcuts tab')
      assert.ok(findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-sc-page')).length > 0, 'ShortcutsPage renders on the Shortcuts tab')

      // ArrowLeft on the tablist switches back to General.
      opened.length = 0
      const tablistAfter = findAll(tree, n => n.props?.role === 'tablist')[0]
      tablistAfter.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
      assert.deepEqual(opened, [['general', null]])
    } finally {
      harness.unmount()
    }
  })
})

test('SettingsDialog only embeds inline windowPlugins slot on desktop ownWindow, never in DSH Web', async () => {
  const code = await loadBundle("export { SettingsDialog } from './src/client/settings.js'")
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { SettingsDialog } = mod.exports

    const actions = {
      openSettings: () => {},
      closeSettings: () => {},
      pluginsList: () => Promise.resolve({ available: true, managerAvailable: true, plugins: [], slots: {} }),
    }

    const webCalls = []
    const webDsh = {
      ownWindow: false,
      sections: [{ id: 'plugins', label: 'Plugins' }],
      renderSlot: (name, props, opts) => {
        webCalls.push({ name, props, opts })
        return harness.React.createElement('div', { 'data-slot-only': opts?.only }, 'upstream-plugins')
      },
    }
    try {
      const webTree = harness.render(harness.React.createElement(SettingsDialog, {
        page: 'plugins', id: null, roster: baseRoster, actions, dsh: webDsh, useUpdate: sel => sel({}),
      }))
      assert.equal(
        webCalls.some(c => c.opts?.only === 'plugins' && c.props?.onlyWindowPlugins === true),
        false,
        'DSH Web must not invoke plugins slot with desktop-only onlyWindowPlugins prop',
      )
      assert.equal(
        findAll(webTree, n => n.props?.['data-slot-only'] === 'plugins').length,
        0,
        'DSH Web must not embed upstream plugins section inside PluginsPage',
      )
    } finally {
      harness.unmount()
    }

    const desktopHarness = makeStatefulReact()
    const desktopMod = { exports: {} }
    new Function('module', 'exports', 'require', code)(desktopMod, desktopMod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : desktopHarness.React
    ))
    const desktopCalls = []
    const desktopDsh = {
      ownWindow: true,
      sections: [{ id: 'plugins', label: 'Plugins' }],
      renderSlot: (name, props, opts) => {
        desktopCalls.push({ name, props, opts })
        if (name === 'settings.section' && opts?.only === 'plugins' && props?.onlyWindowPlugins === true) {
          return desktopHarness.React.createElement('div', { 'data-window-plugins-slot': '1' }, 'window-plugins')
        }
        return null
      },
    }
    try {
      const desktopTree = desktopHarness.render(desktopHarness.React.createElement(desktopMod.exports.SettingsDialog, {
        page: 'plugins', id: null, roster: baseRoster, actions, dsh: desktopDsh, useUpdate: sel => sel({}),
      }))
      assert.equal(
        desktopCalls.some(c => c.opts?.only === 'plugins' && c.props?.onlyWindowPlugins === true),
        true,
        'Desktop ownWindow renders plugins slot with onlyWindowPlugins: true on PluginsPage',
      )
      assert.equal(
        findAll(desktopTree, n => n.props?.['data-window-plugins-slot'] === '1').length,
        1,
        'Desktop PluginsPage embeds windowPlugins slot',
      )
    } finally {
      desktopHarness.unmount()
    }
  })
})
