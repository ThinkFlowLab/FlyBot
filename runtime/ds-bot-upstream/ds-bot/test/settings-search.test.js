import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = join(__dirname, '..')
const REPO_ROOT = join(PLUGIN_DIR, '..')

async function loadBundle(contents) {
  const result = await build({
    stdin: { contents, resolveDir: PLUGIN_DIR },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return result.outputFiles[0].text
}

function makeStatefulReact() {
  const slotsByPath = new Map()
  let active = null
  let pendingEffects = []
  const slot = () => {
    const idx = active.cursor++
    return { map: active.slots, idx }
  }
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      setState(update) { Object.assign(this.state, typeof update === 'function' ? update(this.state, this.props) : update) }
    },
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
      return { type, props: props ?? {}, children: flat }
    },
    useState(init) {
      const { map, idx } = slot()
      if (!map.has(idx)) map.set(idx, typeof init === 'function' ? init() : init)
      const set = (next) => { map.set(idx, typeof next === 'function' ? next(map.get(idx)) : next) }
      return [map.get(idx), set]
    },
    useRef(init) {
      const { map, idx } = slot()
      if (!map.has(idx)) map.set(idx, { current: init })
      return map.get(idx)
    },
    useMemo(fn, deps) {
      const { map, idx } = slot()
      const prev = map.get(idx)
      if (!prev || !deps || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))) {
        map.set(idx, { deps: deps ?? [], value: fn() })
      }
      return map.get(idx).value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const { map, idx } = slot()
      const prev = map.get(idx)
      const changed = !prev || !deps || !prev.deps || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))
      if (changed) {
        const record = { deps, cleanup: prev?.cleanup }
        map.set(idx, record)
        pendingEffects.push({ record, fn })
      }
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useId() { const { idx } = slot(); return `:r${idx}:` },
    useSyncExternalStore(_sub, snap) { return snap() },
  }
  const expand = (node, path = '0') => {
    if (Array.isArray(node)) return node.map((item, i) => expand(item, `${path}.${i}`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      if (node.type.prototype?.render) {
        const inst = new node.type({ ...node.props, children: node.children })
        return expand(inst.render(), key)
      }
      let slots = slotsByPath.get(key)
      if (!slots) { slots = new Map(); slotsByPath.set(key, slots) }
      const prev = active
      active = { slots, cursor: 0 }
      let out
      try { out = node.type({ ...node.props, children: node.children }) } finally { active = prev }
      return expand(out, key)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => expand(child, `${path}.${i}`)) }
  }
  const render = (el) => {
    pendingEffects = []
    const tree = expand(el, 'root')
    const queue = pendingEffects
    pendingEffects = []
    for (const item of queue) {
      item.record.cleanup?.()
      item.record.cleanup = item.fn() || undefined
    }
    return tree
  }
  return { React, render }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const item of node) findAll(item, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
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
  RiskConfirmation: () => null,
}

const baseRoster = {
  bots: [{ id: 'a', name: 'Writer', model: 'deepseek/deepseek-chat' }],
  byId: { a: { id: 'a', name: 'Writer', model: 'deepseek/deepseek-chat' } },
  mainBotIds: ['a'],
  rooms: [],
  roomsById: {},
  models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', providerName: 'DeepSeek' }],
  prefs: {},
}

function makeTestLocale(active = 'zh') {
  const dicts = new Map()
  let current = active
  const service = {
    dicts,
    setActive(next) { current = next },
    register(ns, lang, map) {
      let byLang = dicts.get(ns)
      if (!byLang) { byLang = new Map(); dicts.set(ns, byLang) }
      byLang.set(String(lang).toLowerCase(), map)
      return () => byLang.delete(String(lang).toLowerCase())
    },
    getLocale() { return { active: current, locales: [{ id: 'en', label: 'English' }, { id: 'zh', label: '简体中文' }] } },
    bind(ns) {
      return (key, params) => {
        const map = dicts.get(ns)?.get(String(current).toLowerCase())
        let text = map?.[key] ?? key
        if (params) text = text.replace(/\{(\w+)\}/g, (_, name) => (name in params ? String(params[name]) : `{${name}}`))
        return text
      }
    },
  }
  return service
}

test('searchHits finds real granular settings across pages in both Chinese and English', async () => {
  const code = await loadBundle(`
    import './src/client/locales/all.js'
    export { installLocale } from './src/client/i18n.js'
    export { searchHits, SEARCH_ENTRIES } from './src/client/settings-palette.js'
  `)
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => makeStatefulReact().React)
  const { searchHits, installLocale } = mod.exports
  const locale = makeTestLocale('zh')
  const uninstall = installLocale(locale)
  const setLocale = lang => locale.setActive(lang)
  try {

  const dshDesktop = {
    ownWindow: true,
    pluginSubTarget: true,
    surfaceMode: 'bot',
    sections: [
      { id: 'account', label: 'Account' },
      { id: 'web-search', label: 'Web search' },
      { id: 'plugins', label: 'Plugins' },
      { id: 'engine-diagnostics', label: 'Engine diagnostics' },
    ],
    items: [
      { id: 'language' },
      { id: 'notifications' },
      { id: 'permission' },
      { id: 'transcript-view' },
      { id: 'developer-tools' },
    ],
  }
  const roster = { ...baseRoster, memoryReviewAvailable: true }

  setLocale('zh')
  const zhCases = [
    ['字号', 'font-size', 'appearance', 'font-size'],
    ['字体大小', 'font-size', 'appearance', 'font-size'],
    ['修改字体大小', 'font-size', 'appearance', 'font-size'],
    ['把字体调大', 'font-size', 'appearance', 'font-size'],
    ['字太小', 'font-size', 'appearance', 'font-size'],
    ['深色模式', 'color-mode', 'appearance', 'color-mode'],
    ['黑色主题', 'color-mode', 'appearance', 'color-mode'],
    ['改语言', 'language', 'general', 'language'],
    ['界面字体', 'ui-font', 'appearance', 'ui-font'],
    ['代码字体', 'code-font', 'appearance', 'code-font'],
    ['显示思考过程', 'show-thinking', 'appearance', 'show-thinking'],
    ['窗口材质', 'window-material', 'appearance', 'window-material'],
    ['自定义样式表', 'custom-css', 'appearance', 'custom-css'],
    ['恢复默认外观', 'restore-appearance', 'appearance', 'restore-appearance'],
    ['语言', 'language', 'general', 'language'],
    ['审批模型', 'approval-model', 'general', 'approval-model'],
    ['总工作区', 'team-workspace', 'general', 'team-workspace'],
    ['数据位置', 'data-location', 'general', 'data-location'],
    ['群记忆上限', 'memory-limit-group', 'general', 'memory-limit-group'],
    ['朗读回复', 'svc-tts', 'deepseek-services', 'svc-tts'],
    ['语音识别', 'svc-asr', 'deepseek-services', 'svc-asr'],
    ['导入 Cookie', 'browser-cookies', 'browser', 'browser-cookies'],
    ['搜索提供方', 'ws-search-provider', 'web-search', 'ws-search-provider'],
    ['抓取提供方', 'ws-fetch-provider', 'web-search', 'ws-fetch-provider'],
    ['静态加密', 'secret-encrypt', 'secrets', 'secret-encrypt'],
    ['自动更新', 'auto-update', 'about', 'auto-update'],
    ['关闭自动更新', 'auto-update', 'about', 'auto-update'],
    ['更新通道', 'update-channel', 'about', 'update-channel'],
    ['匿名使用统计', 'privacy-usage', 'privacy', 'privacy-usage'],
    ['错误日志', 'feedback-error-log', 'feedback', 'feedback-error-log'],
    ['打开终端', 'shortcut:terminal', 'shortcuts', 'shortcut:terminal'],
    ['对话视图', 'dsh-item:transcript-view', 'general', 'transcript-view'],
  ]
  for (const [query, expectedId, expectedPage, expectedSettingId] of zhCases) {
    const hits = searchHits(query, { roster, dsh: dshDesktop, hasSurface: true })
    assert.ok(hits.length > 0, `expected hits for "${query}"`)
    const hit = hits.find(h => h.id === expectedId)
    assert.ok(hit, `expected "${query}" to find id "${expectedId}", got: ${hits.map(h => h.id).join(', ')}`)
    assert.equal(hit.page, expectedPage, `page mismatch for "${query}"`)
    assert.equal(hit.settingId, expectedSettingId, `settingId mismatch for "${query}"`)
  }

  // Specific setting item outranks the broad page wrapper when searching by control name.
  const fontHits = searchHits('字号', { roster, dsh: dshDesktop })
  assert.equal(fontHits[0].id, 'font-size', 'Font size control must rank first for "字号"')
  assert.ok(fontHits[0].meta.includes('›'), 'granular hit meta should show breadcrumb path')

  // Searching the exact page name still puts the page first.
  const appearanceHits = searchHits('外观', { roster, dsh: dshDesktop })
  assert.equal(appearanceHits[0].id, 'appearance', 'exact page query "外观" ranks Appearance page first')

  // English queries work symmetrically.
  setLocale('en')
  assert.equal(searchHits('show thinking', { roster, dsh: dshDesktop })[0]?.id, 'show-thinking')
  assert.equal(searchHits('update channel', { roster, dsh: dshDesktop })[0]?.id, 'update-channel')
  assert.equal(searchHits('approval model', { roster, dsh: dshDesktop })[0]?.id, 'approval-model')
  assert.equal(searchHits('openai compatibility', { roster, dsh: dshDesktop })[0]?.id, 'api-openai-compat')
  assert.equal(searchHits('toggle sidebar', { roster, dsh: dshDesktop })[0]?.id, 'shortcut:sidebar')

  // Desktop-only items stay hidden when ownWindow is false, unless hosted by a matching DSH item.
  const webDsh = { ...dshDesktop, ownWindow: false, items: [{ id: 'language' }] }
  assert.equal(searchHits('color mode', { roster, dsh: webDsh }).some(h => h.id === 'color-mode'), false)
  assert.equal(searchHits('window material', { roster, dsh: webDsh }).some(h => h.id === 'window-material'), false)
  assert.equal(searchHits('automatic updates', { roster, dsh: webDsh }).some(h => h.id === 'auto-update'), false)
  assert.equal(searchHits('notifications', { roster, dsh: webDsh }).some(h => h.id === 'notifications'), false)
  assert.equal(searchHits('permission', { roster, dsh: webDsh }).some(h => h.id === 'permission'), false)

  // DSH plugin mode exposes color-mode / font-size when DSH provides those look items.
  const webDshWithLook = { ...webDsh, items: [{ id: 'appearance' }, { id: 'font-size' }] }
  assert.equal(searchHits('color mode', { roster, dsh: webDshWithLook }).some(h => h.id === 'color-mode'), true)
  assert.equal(searchHits('font size', { roster, dsh: webDshWithLook }).some(h => h.id === 'font-size'), true)

  // Text width is only shown in flat message layout.
  assert.equal(searchHits('text width', { roster, dsh: dshDesktop }).some(h => h.id === 'text-width'), false)
  assert.equal(
    searchHits('text width', { roster: { ...roster, prefs: { layout: 'flat' } }, dsh: dshDesktop }).some(h => h.id === 'text-width'),
    true,
  )

  // Classic Agent mode hides Bot-only shortcuts; browser === false hides browser shortcut.
  const classicDsh = { ...dshDesktop, surfaceMode: 'agent' }
  assert.equal(searchHits('open inbox', { roster, dsh: classicDsh }).some(h => h.id === 'shortcut:inbox'), false)
  assert.equal(searchHits('open memory', { roster, dsh: classicDsh }).some(h => h.id === 'shortcut:memory'), false)
  assert.equal(searchHits('toggle browser', { roster: { ...roster, browser: false }, dsh: dshDesktop }).some(h => h.id === 'shortcut:browser'), false)

  // DSH dynamic general items preserve localized host labels.
  const dshWithLocalizedItem = { ...dshDesktop, items: [{ id: 'transcript-view', label: '对话视图' }] }
  setLocale('zh')
  const tvHit = searchHits('对话视图', { roster, dsh: dshWithLocalizedItem }).find(h => h.id === 'dsh-item:transcript-view')
  assert.equal(tvHit?.title, '对话视图')

  // Edge queries (empty, punctuation-only, CSS/regex metacharacters) never throw.
  for (const q of ['', '   ', ':::', '[a](b)"\\', '---']) {
    assert.ok(Array.isArray(searchHits(q, { roster, dsh: dshDesktop })))
  }
  } finally {
    uninstall()
  }
})

test('every settingId declared in SEARCH_ENTRIES has a matching anchor in client source', async () => {
  const code = await loadBundle(`export { SEARCH_ENTRIES } from './src/client/settings-palette.js'`)
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => makeStatefulReact().React)
  const { SEARCH_ENTRIES } = mod.exports

  const sourceFiles = [
    'ds-bot/src/client/settings.js',
    'ds-bot/src/client/appearance-page.js',
    'ds-bot/src/client/shortcuts-page.js',
    'ds-bot/src/client/services-settings.js',
    'ds-bot/src/client/computer.js',
    'ds-bot/src/client/browser-settings.js',
    'ds-bot/src/client/secret-card.js',
    'ds-bot/src/client/phone-page.js',
    'ds-bot/src/client/api-page.js',
    'ds-bot/src/client/about.js',
    'ds-bot/src/client/privacy-page.js',
    'ds-bot/src/client/feedback.js',
    'ds-bot/src/client/cloud-account.js',
    'app/ui/src/engine-settings/web-search.js',
  ]
  const corpus = sourceFiles.map(rel => readFileSync(join(REPO_ROOT, rel), 'utf8')).join('\n')
  // Dynamic DSH general items use `data-item="..."` and template-based ids use `${...}`.
  const dshItemIds = new Set(['language', 'permission', 'notifications'])
  const templatedIds = new Set([
    'memory-limit-group', 'memory-limit-bot', 'memory-limit-team',
    'color-bg', 'color-text', 'color-sidebar', 'color-bubble', 'color-card', 'color-user', 'color-userText',
  ])

  const seenIds = new Set()
  for (const entry of SEARCH_ENTRIES) {
    assert.equal(seenIds.has(entry.id), false, `duplicate SEARCH_ENTRIES id "${entry.id}"`)
    seenIds.add(entry.id)
    if (!entry.settingId) continue
    if (dshItemIds.has(entry.settingId) || templatedIds.has(entry.settingId)) continue
    const found = corpus.includes(`settingId: '${entry.settingId}'`)
      || corpus.includes(`'data-setting': '${entry.settingId}'`)
    assert.ok(found, `SEARCH_ENTRIES "${entry.id}" declares settingId "${entry.settingId}" but no matching anchor exists in source`)
  }
})

test('SettingsDialog scrolls to exact data-setting anchor, expands collapsed sections, and highlights match', async () => {
  const code = await loadBundle(`
    import './src/client/locales/all.js'
    export { installLocale } from './src/client/i18n.js'
    export { SettingsDialog } from './src/client/settings.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, dep => (
    dep === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : dep === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SettingsDialog, installLocale } = mod.exports
  const locale = makeTestLocale('zh')
  const uninstall = installLocale(locale)
  const hadDocument = 'document' in globalThis
  const prevDocument = globalThis.document
  const hadWindow = 'window' in globalThis
  const prevWindow = globalThis.window
  const hadRaf = 'requestAnimationFrame' in globalThis
  const prevRaf = globalThis.requestAnimationFrame
  const hadCancelRaf = 'cancelAnimationFrame' in globalThis
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const rafQueue = []
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length }
  globalThis.cancelAnimationFrame = () => {}
  const flushRaf = () => {
    while (rafQueue.length > 0) rafQueue.shift()?.()
  }
  globalThis.document = {
    body: { hasAttribute: () => false },
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  }
  try {

  let currentPage = 'overview'
  const scrollCalls = []
  const focusedAttrs = []
  const box = {
    scrollTop: 0,
    clientHeight: 500,
    scrollHeight: 2000,
    getBoundingClientRect: () => ({ left: 200, top: 80, right: 860, bottom: 580, width: 660, height: 500 }),
    querySelector: sel => targets[sel] ?? null,
    querySelectorAll: () => [],
    scrollTo: (opts) => { box.scrollTop = opts.top; scrollCalls.push(opts.top) },
  }
  const makeTarget = (docTop) => ({
    offsetWidth: 420,
    closest: sel => (sel === '.bt-settings-scroll' ? box : null),
    getBoundingClientRect: () => {
      const top = 80 + docTop - box.scrollTop
      return { left: 220, top, right: 640, bottom: top + 56, width: 420, height: 56 }
    },
    setAttribute: (k, v) => { if (k === 'data-search-focus') focusedAttrs.push({ top: docTop, set: true, v }) },
    removeAttribute: () => {},
  })
  const targets = {
    '[data-setting="show-thinking"]': makeTarget(920),
    '[data-setting="color-sidebar"]': makeTarget(540),
    '[data-setting="memory-limit-group"]': makeTarget(780),
    '[data-setting="shortcut:terminal"]': makeTarget(460),
    '[data-setting="shortcut\\:terminal"]': makeTarget(460),
  }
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
    if (dialog?.props?.ref) {
      dialog.props.ref.current = {
        querySelector: sel => (sel === '.bt-settings-scroll' ? box : null),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 860, bottom: 720, width: 860, height: 720 }),
        addEventListener: () => {},
        removeEventListener: () => {},
      }
    }
    return tree
  }

  let tree = draw()
  // Open search palette, search "显示思考过程", verify highlight mark, and pick it.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search')[0].props.onClick()
  tree = draw()
  const input = () => findAll(tree, n => n.type === 'input' && n.props?.className === 'bt-set-search-input')[0]
  input().props.onChange({ target: { value: '显示思考' } })
  tree = draw()
  const marks = findAll(tree, n => n.type === 'mark' && n.props?.className === 'bt-set-search-mark')
  assert.ok(marks.some(m => textOf(m) === '显示思考'), 'matched query text is highlighted with <mark>')

  const thinkingHit = findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n).includes('显示思考过程'))[0]
  assert.ok(thinkingHit, 'Show thinking hit rendered')
  thinkingHit.props.onClick()
  tree = draw()
  assert.equal(currentPage, 'appearance')
  assert.ok(scrollCalls.some(top => top > 700), `expected scroll to show-thinking anchor, got ${JSON.stringify(scrollCalls)}`)
  assert.ok(focusedAttrs.some(entry => entry.top === 920), 'show-thinking anchor received data-search-focus highlight')
  // Re-render and flush first-frame rAF track() to observe the shared SettingsTour spotlight ring.
  flushRaf()
  tree = draw()
  const spotEl = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-tour-spot') && n.props.className.includes('bt-search-spot'))[0]
  assert.ok(spotEl, 'renders shared SettingsTour spotlight ring (.bt-tour-spot.bt-search-spot) around matched setting')
  assert.ok(spotEl.props.style.width > 0 && spotEl.props.style.height > 0, 'spotlight ring has non-zero geometry')

  // Switching to a different page clears the spotlight ring so no ghost ring lingers across pages.
  currentPage = 'overview'
  tree = draw()
  tree = draw()
  const ghostSpot = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-search-spot'))[0]
  assert.equal(ghostSpot, undefined, 'spotlight ring clears immediately when navigating to another page')
  currentPage = 'appearance'
  tree = draw()

  // Pick a folded color setting ("侧栏") -> expands ColorsSection more settings and scrolls to color-sidebar.
  scrollCalls.length = 0
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search')[0].props.onClick()
  tree = draw()
  input().props.onChange({ target: { value: '侧栏颜色' } })
  tree = draw()
  const sidebarHit = findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n).includes('侧栏'))[0]
  assert.ok(sidebarHit, 'Sidebar color hit rendered')
  sidebarHit.props.onClick()
  tree = draw()
  tree = draw()
  const moreBtn = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-look-more'))[0]
  assert.equal(moreBtn?.props?.['aria-expanded'], true, 'Colors "More settings" auto-expanded when picking Sidebar color')
  assert.ok(focusedAttrs.some(entry => entry.top === 540), 'color-sidebar anchor received data-search-focus highlight')

  // Pick a folded General → Advanced setting ("群记忆上限") -> expands Advanced and scrolls to memory-limit-group.
  scrollCalls.length = 0
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search')[0].props.onClick()
  tree = draw()
  input().props.onChange({ target: { value: '群记忆上限' } })
  tree = draw()
  const memLimitHit = findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n).includes('群记忆容量'))[0]
  assert.ok(memLimitHit, 'Group memory size hit rendered')
  memLimitHit.props.onClick()
  tree = draw()
  tree = draw()
  assert.equal(currentPage, 'general')
  const advBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-tour'] === 'advanced')[0]
  assert.equal(advBtn?.props?.['aria-expanded'], true, 'General Advanced auto-expanded when picking Group memory size')
  assert.ok(focusedAttrs.some(entry => entry.top === 780), 'memory-limit-group anchor received data-search-focus highlight')

  // Picking a shortcut hit while ShortcutsPage has an active local filter clears the filter and highlights the row.
  currentPage = 'shortcuts'
  tree = draw()
  const filterInput = () => findAll(tree, n => n.type === 'input' && typeof n.props?.className === 'string' && n.props.className.includes('bt-sc-search'))[0]
  assert.ok(filterInput(), 'ShortcutsPage filter input rendered')
  filterInput().props.onChange({ target: { value: 'zzzz-hide-all' } })
  tree = draw()
  assert.equal(filterInput().props.value, 'zzzz-hide-all')
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-set-search')[0].props.onClick()
  tree = draw()
  input().props.onChange({ target: { value: '打开终端' } })
  tree = draw()
  const termHit = findAll(tree, n => n.type === 'button' && n.props?.role === 'option' && textOf(n).includes('打开终端'))[0]
  assert.ok(termHit, 'Open terminal shortcut hit rendered')
  termHit.props.onClick()
  tree = draw()
  tree = draw()
  assert.equal(filterInput().props.value, '', 'picking shortcut hit resets ShortcutsPage local filter')
  assert.ok(focusedAttrs.some(entry => entry.top === 460), 'shortcut:terminal anchor received data-search-focus highlight')
  } finally {
    if (hadDocument) globalThis.document = prevDocument
    else delete globalThis.document
    if (hadWindow) globalThis.window = prevWindow
    else delete globalThis.window
    if (hadRaf) globalThis.requestAnimationFrame = prevRaf
    else delete globalThis.requestAnimationFrame
    if (hadCancelRaf) globalThis.cancelAnimationFrame = prevCancelRaf
    else delete globalThis.cancelAnimationFrame
    uninstall()
  }
})
