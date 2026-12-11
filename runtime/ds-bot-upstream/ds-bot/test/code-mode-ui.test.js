import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const documentFixture = { body: { nodeName: 'BODY' }, hidden: false }

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/client/code-mode-menu.js'",
      "export { BotSettingsForm } from './src/client/bot-settings.js'",
      "export { ToolCell, isBotTool } from './src/client/cells.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let menusOpen = false
const portals = []
const Fragment = Symbol('Fragment')
const h = (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } })
const react = {
  createElement: h,
  Fragment,
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
  useState: (initial) => {
    const value = menusOpen && initial === null ? { left: 8, top: 40, width: 240 } : (typeof initial === 'function' ? initial() : initial)
    return [value, () => {}]
  },
  useEffect() {},
  useLayoutEffect() {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useRef: current => ({ current }),
  useId: () => 'id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  document: documentFixture,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, container) => { portals.push({ node, container }); return node } }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: ({ text }) => text }
    return {}
  },
})

const { CODE_MODE_OPTIONS, CodeModeMenu, codeModeHint, BotSettingsForm, ToolCell, isBotTool } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}

function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return typeof node === 'object' ? textOf(node.props?.children) : String(node)
}

const bot = { id: 'coder', name: 'Coder', role: 'Engineer', instructions: '' }
const roster = { bots: [bot], byId: { coder: bot }, mainBotIds: [], mainBotId: null, rooms: [], roomsById: {}, exchangeTurns: {}, models: [], memory: false }

test('CODE_MODE_OPTIONS lists Default, Off, Hybrid, Script, and Code only with descriptions', () => {
  assert.deepEqual(Array.from(CODE_MODE_OPTIONS, option => option.id), [null, 'off', 'hybrid', 'script', 'code-only'])
  assert.deepEqual(Array.from(CODE_MODE_OPTIONS, option => option.label), ['Default', 'Off', 'Hybrid', 'Script', 'Code only'])
  assert.equal(codeModeHint(undefined), 'Follow the profile setting (off unless enabled).')
  assert.equal(codeModeHint(null), 'Follow the profile setting (off unless enabled).')
  assert.equal(codeModeHint('unknown'), 'Follow the profile setting (off unless enabled).')
  assert.equal(codeModeHint('off'), 'Call each tool directly.')
  assert.equal(codeModeHint('hybrid'), 'Direct tools plus run_code; MCP tools run inside scripts.')
  assert.equal(codeModeHint('script'), 'Orchestrate tools via run_code; interactive tools stay direct.')
  assert.equal(codeModeHint('code-only'), 'Run all visible tools inside run_code.')
})

test('CodeModeMenu renders the active option, opens into document.body, and calls onPick on change', () => {
  menusOpen = true
  try {
    portals.length = 0
    const picked = []
    const tree = walk(CodeModeMenu({ value: 'hybrid', onPick: next => picked.push(next) }))
    const trigger = tree.find(node => String(node.props?.className ?? '').includes('bt-preset-trigger'))
    assert.ok(trigger)
    assert.equal(textOf(trigger), 'Hybrid')
    assert.equal(trigger.props['aria-label'], 'Code mode: Hybrid')

    assert.equal(portals.length, 1)
    assert.equal(portals[0].container, documentFixture.body)
    assert.match(String(portals[0].node.props.className), /bt-preset-menu/)

    const items = walk(portals[0].node).filter(node => node.props?.role === 'menuitemradio')
    assert.equal(items.length, 5)
    assert.deepEqual(items.map(item => item.props['aria-checked']), [false, false, true, false, false])

    // Re-picking the active option is a no-op; picking another option or Default emits the normalized value.
    items[2].props.onClick()
    items[3].props.onClick()
    items[0].props.onClick()
    assert.deepEqual(picked, ['script', null])

    // Unknown or missing values normalize to Default.
    portals.length = 0
    const fallbackTree = walk(CodeModeMenu({ value: 'invalid', onPick: () => {} }))
    const fallbackTrigger = fallbackTree.find(node => String(node.props?.className ?? '').includes('bt-preset-trigger'))
    assert.equal(textOf(fallbackTrigger), 'Default')
  } finally {
    menusOpen = false
  }
})

test('BotSettingsForm renders Code mode for model Bots and omits it for local-agent Bots', () => {
  const writes = []
  const actions = { updateBot: (id, patch) => { writes.push([id, patch]); return Promise.resolve() } }
  const modelTree = walk(BotSettingsForm({ bot: { ...bot, codeMode: 'script' }, roster, actions, run: value => value }))
  const picker = modelTree.find(node => node.type === CodeModeMenu)
  assert.ok(picker, 'model Bot settings render CodeModeMenu')
  assert.equal(picker.props.value, 'script')
  const row = modelTree.find(node => String(node.props?.className ?? '').includes('bt-bs-row')
    && walk(node).some(child => child.props?.className === 'bt-bs-label' && child.props?.children?.[0] === 'Code mode'))
  assert.ok(row, 'Code mode row is rendered')
  const hint = walk(row).find(node => node.props?.className === 'bt-set-hint')?.props?.children?.[0]
  assert.equal(hint, codeModeHint('script'))

  picker.props.onPick('code-only')
  picker.props.onPick(null)
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
    ['coder', { codeMode: 'code-only' }],
    ['coder', { codeMode: null }],
  ])

  const localTree = walk(BotSettingsForm({ bot: { ...bot, engine: 'codex' }, roster, actions, run: value => value }))
  assert.equal(localTree.some(node => node.type === CodeModeMenu), false)
})

test('cells.js marks wait_for_script as a Bot tool, leaves run_code native, and renders wait/status/kill states', () => {
  assert.equal(isBotTool('wait_for_script'), true)
  assert.equal(isBotTool('run_code'), false)

  const renderWait = (args, { running = false, isError = false } = {}) => {
    const root = running
      ? { phase: 'start', name: 'wait_for_script', callId: 'c1', argsRaw: JSON.stringify(args), subCalls: [], turn: 0 }
      : { kind: 'tool-result', name: 'wait_for_script', callId: 'c1', call: { name: 'wait_for_script', argsRaw: JSON.stringify(args) }, content: [{ type: 'text', text: '' }], isError, subCalls: [] }
    const out = expand(ToolCell({
      node: { key: 'n1', data: { root }, location: { turn: { turn: 0 } } },
      sessionId: 'coder',
      useRoster: select => select(roster),
      actions: {},
    }))
    return textOf(out)
  }

  // Default / wait
  assert.equal(renderWait({}, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }), 'Script finished')
  assert.equal(renderWait({ action: 'wait' }, { isError: true }), 'Script failed')

  // Status
  assert.equal(renderWait({ action: 'status' }, { running: true }), 'Checking script status…')
  assert.equal(renderWait({ action: 'status' }), 'Checked script status')
  assert.equal(renderWait({ action: 'status' }, { isError: true }), "Couldn't check script")

  // Kill
  assert.equal(renderWait({ action: 'kill' }, { running: true }), 'Stopping script…')
  assert.equal(renderWait({ action: 'kill' }), 'Stopped script')
  assert.equal(renderWait({ action: 'kill' }, { isError: true }), "Couldn't stop script")
})
