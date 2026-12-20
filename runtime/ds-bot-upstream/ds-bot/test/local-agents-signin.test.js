import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES, signedInFor, signInFor } from '../src/host/local-agents/engines.js'
import { cmdkeyHasTarget, findExecutable, probeSignIn, refreshSearchDirs } from '../src/host/local-agents/discover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The sign-in row of the Local agents page, bundled once and rendered with a minimal
// React stand-in whose useState survives re-renders (#1083).
const { outputFiles } = await build({
  stdin: {
    contents: "export { AgentSignInRow, LocalAgentsPage } from './src/client/local-agents-page.js'\nexport { shortVersion, useLocalAgents } from './src/client/agent-cards.js'\nexport { AgentBadge } from './src/client/agent-badge.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const slots = []
let idx = 0
let concrete = null
let props = {}
const expand = (node) => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}
let active = () => expand(AgentSignInRow(props))
const rerender = () => { idx = 0; concrete = active() }
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
  Fragment: 'fragment',
  useEffect() {}, useLayoutEffect() {},
  useState: (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; rerender() }]
  },
  useMemo: make => make(),
  useRef: (current) => {
    const i = idx++
    if (!(i in slots)) slots[i] = { current }
    return slots[i]
  },
  useId: () => 'id',
}
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
// The clipboard is swapped per test: the row reads it when the button is clicked.
const nav = { clipboard: { writeText: async () => {} } }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  btoa, setTimeout, clearTimeout,
  document: dom.window.document,
  navigator: nav,
  window: { matchMedia: () => ({ matches: false }), dshDesktop: {}, open: () => null },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { AgentSignInRow, shortVersion, AgentBadge } = module.exports

// The settings Row the page passes in: label and hint on the left, controls on the right.
const Row = ({ label, hint, children }) => ({
  type: 'div',
  props: {
    className: 'bt-set-row',
    children: [
      { type: 'span', props: { className: 'bt-set-copy', children: [{ type: 'span', props: { children: label } }, hint ? { type: 'span', props: { className: 'bt-set-hint', children: hint } } : null] } },
      children,
    ],
  },
})
const agent = { route: 'local:cursor', name: 'Cursor', path: '/bench/bin/cursor-agent', version: '1.0.0', signIn: 'cursor-agent login', signedIn: false }

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}
const collect = (match, out = []) => {
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(concrete)
  return out
}
const click = (text) => {
  const button = collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
  assert.ok(button, `button "${text}"`)
  button.props.onClick?.()
}
const note = role => collect(n => n.props?.role === role)[0]
const text = node => flatten(node).join('')
const render = () => { slots.length = 0; active = () => expand(AgentSignInRow(props)); rerender() }
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

test('conflicted custom agents stay manageable but are absent from CLI choices', () => {
  const custom = [
    { id: 'taken', route: 'local-acp-taken', name: 'Taken', command: 'taken', available: false },
    { id: 'ready', route: 'local-acp-ready', name: 'Ready', command: 'ready', available: true },
    { id: 'legacy', route: 'local-acp-legacy', name: 'Legacy', command: 'legacy' },
  ]
  const view = { available: true, detected: [], custom }
  slots.length = 0
  slots.push(view, false)
  idx = 0
  const result = module.exports.useLocalAgents(false)
  assert.deepEqual(Array.from(result.agents, entry => entry.route), ['local-acp-ready', 'local-acp-legacy'])
  slots.length = 0
  slots.push(view, null)
  active = () => expand(module.exports.LocalAgentsPage({ run: () => {}, Row }))
  rerender()
  assert.match(text(concrete), /Taken/)
  assert.equal(collect(n => n.type === 'button' && text(n) === 'Edit').length, 3)
  assert.equal(collect(n => n.type === 'button' && n.props['aria-label'] === 'Remove').length, 3)
  slots.length = 0
  slots.push({ detected: [], custom: [] }, false)
  idx = 0
  assert.equal(module.exports.useLocalAgents(false).agents.length, 0)
})

test('LocalAgentsPage renders a loading state while scanning and Retry on error instead of a blank void', () => {
  slots.length = 0
  slots.push(null, null, null, false)
  active = () => expand(module.exports.LocalAgentsPage({ run: () => {}, Row }))
  rerender()
  assert.match(text(concrete), /Checking local agents…/)
  assert.equal(note('status') !== undefined, true)

  slots.length = 0
  slots.push(null, null, null, true)
  rerender()
  assert.match(text(concrete), /Could not load local agents\./)
  assert.equal(collect(n => n.type === 'button' && text(n) === 'Try again').length, 1)
})

test('clicking Sign in says the command was copied and where to run it', async () => {
  const written = []
  nav.clipboard = { writeText: async value => { written.push(value) } }
  props = { agent, Row }
  render()
  assert.equal(note('status'), undefined, 'no feedback before the click')
  click('Sign in')
  await flush()
  assert.deepEqual(written, ['cursor-agent login'])
  const line = note('status')
  assert.ok(line, 'a visible confirmation after the click')
  assert.match(text(line), /Sign-in command copied/)
  assert.match(text(line), /cursor-agent login/)
  assert.match(String(line.props.className), /bt-note/)
})

test('a refused clipboard write shows a visible error with the command', async () => {
  nav.clipboard = { writeText: async () => { throw new Error('Write permission denied') } }
  props = { agent, Row }
  render()
  click('Sign in')
  await flush()
  const line = note('alert')
  assert.ok(line, 'the failed copy is reported, not swallowed')
  assert.match(text(line), /Could not copy the sign-in command/)
  assert.match(text(line), /cursor-agent login/, 'the command is still shown so it can be typed')
  assert.match(String(line.props.className), /bt-danger/, 'the error reads as an error')
  assert.equal(note('status'), undefined, 'a failed copy does not claim success')
})

test('a browser without a clipboard shows the error instead of doing nothing', async () => {
  nav.clipboard = undefined
  props = { agent, Row }
  render()
  click('Sign in')
  await flush()
  const line = note('alert')
  assert.ok(line, 'no clipboard is reported')
  assert.match(text(line), /cursor-agent login/)
})

test('an agent that is already signed in shows Signed in without a Sign in button', async () => {
  props = {
    agent: { route: 'local-devin-cli', name: 'Devin CLI', path: '/bench/bin/devin', version: 'devin 3000.12.28 (91c3aec41579)', signIn: 'devin auth login', signedIn: true },
    Row,
  }
  render()
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 0, 'no Sign in button when already signed in')
  const state = collect(n => String(n.props?.className ?? '').includes('bt-la-state'))[0]
  assert.ok(state, 'shows sign-in state')
  assert.equal(text(state), 'Signed in')
  const logo = collect(n => n.type === 'img' && String(n.props?.className ?? '').includes('bt-cli-logo'))[0]
  assert.ok(logo, 'renders the agent logo')
  const ver = collect(n => String(n.props?.className ?? '').includes('bt-la-ver'))[0]
  assert.equal(text(ver), '3000.12.28')
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-la-path')).length, 0, 'path stays hidden until hover')
  const hoverRow = collect(n => String(n.props?.className ?? '').includes('bt-la-item'))[0]
  assert.ok(hoverRow?.props?.onMouseEnter, 'hover handler reveals unified detail popover')
  hoverRow.props.onMouseEnter({ target: { closest: () => null } })
  await new Promise(resolve => setTimeout(resolve, 500))
  const tip = collect(n => String(n.props?.className ?? '').includes('bt-la-q-pop'))[0]
  assert.ok(tip, 'unified detail popover renders on hover')
  assert.equal(text(tip), '/bench/bin/devin')
  collect(n => String(n.props?.className ?? '').includes('bt-la-item'))[0].props.onMouseLeave()
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-la-q-pop')).length, 0, 'path-only detail popover hides immediately on leave')
})

test('OpenCode reports a sign-in check and shows its Sign in button (#2918)', () => {
  assert.notEqual(ENGINES['local-opencode'].signedIn, undefined)
  // A probe answers true or null; "not signed in" is null, which shows Sign in and no state.
  props = {
    agent: { route: 'local-opencode', name: 'OpenCode', path: '/opt/homebrew/bin/opencode', version: 'opencode v2.2.5', signIn: 'opencode auth login', signedIn: null },
    Row,
  }
  render()
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 1, 'shows Sign in when signed out')
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-la-state')).length, 0, 'no state label when signedIn is null')
  assert.equal(shortVersion('opencode v2.2.5'), 'v2.2.5')
  assert.equal(shortVersion('codex-cli 0.166.0'), '0.166.0')
  assert.equal(shortVersion('1.5.9'), '1.5.9')
})

test('Antigravity with unknown sign-in renders its logo, Sign in button, no state label, and copies agy acp --login', async () => {
  assert.equal(ENGINES['local-antigravity'].signIn, 'agy acp --login')
  const written = []
  nav.clipboard = { writeText: async (value) => { written.push(value) } }
  props = {
    agent: { route: 'local-antigravity', name: 'Antigravity', path: '/usr/local/bin/agy', version: '1.5.9', signIn: 'agy acp --login', signedIn: null },
    Row,
  }
  render()
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-la-state')).length, 0, 'no status label when signedIn is unknown (null)')
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 1, 'shows Sign in button')
  const logo = collect(n => n.type === 'img' && String(n.props?.className ?? '').includes('bt-cli-logo'))[0]
  assert.ok(logo?.props?.src?.startsWith('data:image/png;base64,'), 'renders the Antigravity PNG logo')
  const ver = collect(n => String(n.props?.className ?? '').includes('bt-la-ver'))[0]
  assert.equal(text(ver), '1.5.9')
  click('Sign in')
  await flush()
  assert.deepEqual(written, ['agy acp --login'])
})

test('a CLI with no sign-in check shows Sign-in unknown instead of looking signed out (#2648)', () => {
  props = {
    agent: { route: 'local-copilot-cli', name: 'GitHub Copilot', path: '/opt/homebrew/bin/copilot', version: '1.0.0', signIn: 'copilot', signedIn: null, signInCheckable: false },
    Row,
  }
  render()
  const state = collect(n => String(n.props?.className ?? '').includes('bt-la-state'))[0]
  assert.ok(state, 'shows a sign-in state')
  assert.equal(text(state), 'Sign-in unknown')
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 1, 'keeps the Sign in action')
})

test('a CLI whose sign-in check answered null still reads as signed out, not unknown (#2648)', () => {
  props = {
    agent: { route: 'local-opencode', name: 'OpenCode', path: '/opt/homebrew/bin/opencode', version: 'v2.2.5', signIn: 'opencode auth login', signedIn: null, signInCheckable: true },
    Row,
  }
  render()
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-la-state')).length, 0, 'a check that answered null is not labelled unknown')
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 1, 'shows Sign in when signed out')
})

test('Antigravity detects sign-in via macOS Keychain, Windows Credential Manager, or file fallbacks (#2479, #2684)', async (t) => {
  const { signedIn } = ENGINES['local-antigravity']
  const agy = '/bench/bin/agy'
  const root = mkdtempSync(join(tmpdir(), 'dsb-antigravity-signin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const emptyHome = join(root, 'empty')
  const fromExit = code => t.mock.fn((_file, _args, options) => spawn(process.execPath, ['-e', `process.exit(${code})`], options))
  const fromStdout = (output, code = 0) => t.mock.fn((_file, _args, options) => spawn(
    process.execPath,
    ['-e', 'process.stdout.write(process.argv[1]); process.exit(Number(process.argv[2]))', output, String(code)],
    options,
  ))
  const hit = fromExit(0)
  const miss = fromExit(44) // security returns 44 for an item not found.
  const winMiss = fromStdout('\nCurrently stored credentials:\n\n* NONE *\n')
  const winHit = fromStdout('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: antigravity\n    Local machine persistence\n')
  const winHitZh = fromStdout('\n当前保存的凭据:\n\n    目标: LegacyGeneric:target=gemini:antigravity\n    类型: 普通\n    用户: antigravity\n')

  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'darwin', spawnKeychain: hit, spawnWinCred: winHit }), true)
  const [file, args, options] = hit.mock.calls[0].arguments
  assert.equal(file, '/usr/bin/security')
  assert.deepEqual(args, ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'])
  assert.equal(options.stdio, 'ignore')
  assert.equal(winHit.mock.callCount(), 0, 'darwin never invokes Windows cmdkey')
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'darwin', spawnKeychain: miss, spawnWinCred: winHit }), null)
  assert.equal(winHit.mock.callCount(), 0, 'darwin never invokes Windows cmdkey even after keychain miss')

  const unavailable = t.mock.fn((_file, _args, options) => spawn(join(process.execPath, 'missing'), [], options))
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'darwin', spawnKeychain: unavailable, spawnWinCred: winHit }), null)

  // Windows Credential Manager (`zalando/go-keyring` -> `gemini:antigravity`)
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, spawnKeychain: hit, spawnWinCred: winHit }), true)
  assert.equal(hit.mock.callCount(), 1, 'win32 never invokes macOS Keychain')
  const [winFile, winArgs, winOpts] = winHit.mock.calls[0].arguments
  assert.equal(winFile, 'C:\\Windows\\System32\\cmdkey.exe')
  assert.deepEqual(winArgs, ['/list'])
  assert.equal(winOpts.windowsHide, true)

  // Localized Chinese Windows output and fallback to bare cmdkey.exe when SystemRoot is absent
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'win32', env: {}, spawnKeychain: hit, spawnWinCred: winHitZh }), true)
  assert.equal(winHitZh.mock.calls[0].arguments[0], 'cmdkey.exe')

  // ENOENT on SystemRoot\System32\cmdkey.exe falls back to bare cmdkey.exe
  const enoentThenHit = t.mock.fn((cmd, _args, opts) => {
    if (cmd !== 'cmdkey.exe') return spawn(join(root, 'missing-cmdkey'), [], opts)
    return spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', '\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n'], opts)
  })
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, spawnWinCred: enoentThenHit }), true)
  assert.deepEqual(enoentThenHit.mock.calls.map(c => c.arguments[0]), ['C:\\Windows\\System32\\cmdkey.exe', 'cmdkey.exe'])

  // Non-zero exit or spawn error from cmdkey is inconclusive (null), never false
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'win32', env: {}, spawnWinCred: fromStdout('', 1) }), null)
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'win32', env: {}, spawnWinCred: unavailable }), null)

  // Linux never invokes either OS keychain helper
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'linux', spawnKeychain: hit, spawnWinCred: winHit }), null)
  assert.equal(hit.mock.callCount(), 1)
  assert.equal(winHit.mock.callCount(), 1)

  // Isolated profile never reads global Windows Credential Manager
  assert.equal(await probeSignIn(agy, signedIn, { home: emptyHome, platform: 'win32', isolated: true, spawnKeychain: hit, spawnWinCred: winHit }), null)
  assert.equal(winHit.mock.callCount(), 1)

  // File fallbacks: CLI `antigravity-oauth-token` and legacy `acp_token.json`
  const home = join(root, 'home')
  const cliTokenFile = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  const acpTokenFile = join(home, '.gemini', 'antigravity-acp', 'acp_token.json')
  mkdirSync(dirname(cliTokenFile), { recursive: true })
  mkdirSync(dirname(acpTokenFile), { recursive: true })
  for (const invalid of [
    '',
    'not json',
    'null',
    '[]',
    '{}',
    '{"access_token":"at-only"}',
    '{"refresh_token":""}',
    '{"refresh_token":"   "}',
    '{"refresh_token":123}',
    '{"refresh_token":true}',
    '{"refresh_token":{}}',
    '{"refresh_token":[]}',
    '{"refresh_token":null}',
    '{"token":{"refresh_token":""}}',
  ]) {
    writeFileSync(cliTokenFile, invalid)
    writeFileSync(acpTokenFile, invalid)
    assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'win32', spawnKeychain: hit, spawnWinCred: winMiss }), null, `rejects ${invalid}`)
  }

  // CLI file fallback (top-level refresh_token and nested token.refresh_token)
  writeFileSync(cliTokenFile, JSON.stringify({ token: { refresh_token: 'rt-cli' } }))
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'win32', spawnKeychain: hit, spawnWinCred: winMiss }), true)
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'linux', spawnKeychain: hit, spawnWinCred: winMiss }), true)
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'darwin', spawnKeychain: miss, spawnWinCred: winMiss }), true)
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'win32', isolated: true, spawnKeychain: hit, spawnWinCred: winMiss }), null, 'isolated profile never falls back to global CLI token file')

  // Clear CLI file and verify acp_token.json fallback still works (#2479)
  rmSync(cliTokenFile)
  writeFileSync(acpTokenFile, JSON.stringify({ refresh_token: 'rt-antigravity', access_token: 'at-antigravity' }))
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'win32', spawnKeychain: hit, spawnWinCred: winMiss }), true)
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'linux', spawnKeychain: hit, spawnWinCred: winMiss }), true)
  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'darwin', spawnKeychain: miss, spawnWinCred: winMiss }), true)
  assert.equal(hit.mock.callCount(), 1, 'non-darwin platforms never invoke macOS Keychain')

  assert.equal(await probeSignIn(agy, signedIn, { home, platform: 'win32', isolated: true, spawnKeychain: hit, spawnWinCred: winMiss }), null, 'isolated profile never falls back to global acp_token.json')
})

test('cmdkeyHasTarget matches exact Windows Credential Manager targets across locales and rejects spoofs (#2684)', () => {
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: antigravity\n', 'gemini:antigravity'), true)
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=GEMINI:ANTIGRAVITY\n    Type: Generic\n', 'gemini:antigravity'), true)
  assert.equal(cmdkeyHasTarget('\n当前保存的凭据:\n\n    目标: LegacyGeneric:target=gemini:antigravity\n    类型: 普通\n', 'gemini:antigravity'), true)
  // Simulated GBK/CP936 bytes decoded as UTF-8 (replacement chars before target)
  assert.equal(cmdkeyHasTarget('\n\ufffd\ufffd:\n\n    \ufffd\ufffd\ufffd\ufffdLegacyGeneric:target=gemini:antigravity\n    \ufffd\ufffd: \ufffd\ufffd\n', 'gemini:antigravity'), true)
  assert.equal(cmdkeyHasTarget('\nInformations d identification :\n\n    Cible : LegacyGeneric:target=gemini:antigravity\n    Type : Generique\n', 'gemini:antigravity'), true)
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: gemini:antigravity\n    Type: Generic\n', 'gemini:antigravity'), true)
  // Second entry after another credential block
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=git:https://github.com\n    Type: Generic\n    User: alice\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: antigravity\n', 'gemini:antigravity'), true)

  // Rejects misses, prefix/suffix collisions, and User-line spoofing
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n* NONE *\n', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('\n当前保存的凭据:\n\n* 无 *\n', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity-other\n    Type: Generic\n', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=other-gemini:antigravity\n    Type: Generic\n', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=unrelated:entry\n    Type: Generic\n    User: gemini:antigravity\n', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=unrelated:entry\n    Type: Generic\n    User: LegacyGeneric:target=gemini:antigravity\n', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('', 'gemini:antigravity'), false)
  assert.equal(cmdkeyHasTarget('    Target: LegacyGeneric:target=gemini:antigravity\n', ''), false)
})

test('Grok CLI shows a cached browser login and clears it after logout (#2648)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-grok-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const engine = ENGINES['local-grok-cli']
  const probe = () => probeSignIn(engine.command, engine.signedIn, { home, env: {}, platform: 'win32' })
  const dir = join(home, '.grok')
  const file = join(dir, 'auth.json')
  mkdirSync(dir)
  assert.equal(await probe(), null)
  for (const data of ['invalid json', '[]']) {
    writeFileSync(file, data)
    assert.equal(await probe(), null)
  }
  const old = '2020-01-01T00:00:00Z'
  const session = { auth_mode: 'oidc', key: 'fixture', user_id: 'fixture', create_time: old }
  const legacy = { ...session, auth_mode: 'web_login' }
  const setSession = entry => writeFileSync(file, JSON.stringify({ first: legacy, second: entry }))
  const refresh = { refresh_token: 'fixture', oidc_issuer: 'https://issuer.example', oidc_client_id: 'fixture' }
  for (const entry of [
    legacy, session, { ...session, ...refresh, key: ' ' }, { ...session, refresh_token: 'fixture' },
    { ...session, expires_at: old }, { ...session, expires_at: 'invalid' },
  ]) {
    setSession(entry)
    assert.equal(await probe(), null)
  }
  setSession({ ...session, create_time: new Date().toISOString() })
  assert.equal(await probe(), true)
  setSession({ ...session, expires_at: new Date(Date.now() + 86400000).toISOString() })
  assert.equal(await probe(), true)
  setSession({ ...session, ...refresh, expires_at: old })
  const signedIn = await probe()
  assert.equal(signedIn, true)
  props = { agent: { ...engine, signedIn }, Row }
  render()
  assert.equal(text(collect(n => n.props?.className === 'bt-la-state')[0]), 'Signed in')
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 0)
  writeFileSync(file, '{}')
  assert.equal(await probe(), null)
})

test('Grok CLI uses the selected auth file before GROK_HOME or the default home (#2648)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-grok-path-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const engine = ENGINES['local-grok-cli']
  const probe = (env, options = {}) => probeSignIn(engine.command, engine.signedIn, { home, env, platform: 'win32', ...options })
  const cache = JSON.stringify({ account: { auth_mode: 'oidc', key: 'fixture', user_id: 'fixture', create_time: new Date().toISOString() } })
  mkdirSync(join(home, '.grok'))
  writeFileSync(join(home, '.grok', 'auth.json'), cache)
  const alternate = join(home, 'alternate')
  mkdirSync(alternate)
  assert.equal(await probe({ GROK_HOME: alternate }), null)
  writeFileSync(join(alternate, 'auth.json'), cache)
  assert.equal(await probe({ grok_home: alternate }), true)
  const selected = join(home, 'selected.json')
  const env = { GROK_HOME: alternate, GROK_AUTH_PATH: selected }
  assert.equal(await probe(env), null)
  writeFileSync(selected, cache)
  assert.equal(await probe(env), true)
  assert.equal(await probe({ GROK_AUTH_PATH: 'relative.json' }), null)
  assert.equal(await probe({ GROK_AUTH_PATH: ' ' }), null)
  assert.equal(await probe(env, { isolated: true }), null)
  // An isolated profile must never honor GROK_AUTH_PATH: the single-file escape
  // hatch would let two named accounts share one auth store. PR 1a blocks the
  // override in profile env (BLOCKED_PROFILE_ENV) and isolated probes ignore it.
  assert.equal(await probe({}, { isolated: true, extraEnv: { GROK_AUTH_PATH: selected } }), null)
})

test('CodeBuddy Code is signed in while its session file holds a login and it has not logged out (#1835)', async (t) => {
  const { signedIn, signIn } = ENGINES['local-codebuddy']
  assert.equal(signIn, 'codebuddy', 'codebuddy has no login subcommand; it signs in on first start')
  const root = mkdtempSync(join(tmpdir(), 'dsb-codebuddy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cli = '/bench/bin/codebuddy'
  const dataDirs = { darwin: ['Library', 'Application Support'], win32: ['AppData', 'Local'], linux: ['.local', 'share'] }
  for (const [platform, dataDir] of Object.entries(dataDirs)) {
    const home = join(root, platform)
    const auth = join(home, ...dataDir, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    const session = join(auth, 'Tencent-Cloud.coding-copilot.info')
    assert.equal(await probeSignIn(cli, signedIn, { home, platform }), null, `${platform}: no session file says nothing`)
    mkdirSync(auth, { recursive: true })
    for (const unreadable of ['', 'not json', '{}', '{"auth":{},"account":{}}', '{"auth":{"accessToken":"enc:token"}}']) {
      writeFileSync(session, unreadable)
      assert.equal(await probeSignIn(cli, signedIn, { home, platform }), null, `${platform}: CodeBuddy rejects ${JSON.stringify(unreadable)}`)
    }
    writeFileSync(session, JSON.stringify({ auth: { accessToken: 'enc:token', domain: 'example.test' }, account: { uid: 'u1' } }))
    assert.equal(await probeSignIn(cli, signedIn, { home, platform }), true, `${platform}: a session with a token and an account is signed in`)
    writeFileSync(`${session}.logged-out`, '')
    assert.equal(await probeSignIn(cli, signedIn, { home, platform }), null, `${platform}: a logout marker wins over the file`)
  }
})

test('Local Agents detects Qoder CN sign-in without using its credential for global Qoder (#2179)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-qoder-'))
  const route = 'local-qoder'
  const qoder = ENGINES[route]
  const owner = new Context()
  const ctx = fakeContext({ services: { llm: new LlmRuntime(owner) } })
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    ENGINES[route] = qoder
    rmSync(home, { recursive: true, force: true })
  })

  const selectCli = (name) => {
    const cli = join(home, `${name}.cmd`)
    writeFileSync(cli, '')
    ENGINES[route] = { ...qoder, commands: [cli] }
  }
  selectCli('qoderclicn')
  const rt = { ctx, state: { bots: {} } }
  // Most probes resolve the real CLI file on disk; the backslash Windows path
  // regression below overrides the lookup for one iteration because such a path
  // cannot exist on POSIX. Restrict the fallback to the Qoder fixture commands
  // so refreshing does not probe unrelated real CLIs installed on the host.
  let pathOverride
  installLocalAgents(rt, {
    platform: 'win32',
    probeSignIn: (path, check, opts) => probeSignIn(path, check, { ...opts, home, platform: 'win32' }),
    probeVersion: async () => ({ version: '1.0.0' }),
    findExecutable: (name) => {
      if (pathOverride !== undefined) return name === pathOverride ? pathOverride : undefined
      return ENGINES[route].commands.includes(name) ? findExecutable(name) : undefined
    },
  })
  const refresh = async () => (await rt.localAgentsEndpoint('local-agent-refresh', {})).detected.find(entry => entry.route === route)
  const unknown = await refresh()
  assert.equal(unknown.signIn, 'qoderclicn')
  assert.equal(unknown.signedIn, null)

  const cnAuth = join(home, '.qoder-cn', '.auth')
  const intlAuth = join(home, '.qoder', '.auth')
  const writeCn = () => { mkdirSync(cnAuth, { recursive: true }); writeFileSync(join(cnAuth, 'user'), 'fixture') }
  const writeIntl = () => { mkdirSync(intlAuth, { recursive: true }); writeFileSync(join(intlAuth, 'user'), 'fixture') }
  writeCn()
  const signedIn = await refresh()
  assert.equal(signedIn.signedIn, true)
  assert.equal(signedIn.signInCheckable, true, 'CN command must be checkable through signedInBy')
  props = { agent: signedIn, Row }
  render()
  assert.equal(text(collect(n => n.props?.className === 'bt-la-state')[0]), 'Signed in')
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in').length, 0)

  for (const alias of ['qodercn', 'qoder-cn']) {
    selectCli(alias)
    assert.equal((await refresh()).signedIn, true, alias)
  }

  // The international commands are checkable too (#4139): without their own
  // credential they probe null (file existence says nothing more, like every
  // file-based engine) instead of staying uncheckable unknown forever.
  selectCli('qodercli')
  const intlWithoutCred = await refresh()
  assert.equal(intlWithoutCred.signInCheckable, true, 'international qodercli must not stay Sign-in unknown')
  assert.equal(intlWithoutCred.signedIn, null, 'qodercli must not read the CN credential')

  // With only the international credential the international commands sign in…
  writeIntl()
  rmSync(join(cnAuth, 'user'))
  assert.equal((await refresh()).signedIn, true, 'qodercli reads ~/.qoder/.auth/user')
  selectCli('qoder')
  assert.equal((await refresh()).signedIn, true, 'qoder reads ~/.qoder/.auth/user')

  // …while the CN commands keep preferring their own store and never fall back
  // to the international one, whichever file exists.
  for (const alias of ['qoderclicn', 'qodercn', 'qoder-cn']) {
    selectCli(alias)
    assert.equal((await refresh()).signedIn, null, `${alias} must not read the international credential`)
  }

  // Both editions installed side by side stay independent in both directions.
  writeCn()
  selectCli('qodercli')
  assert.equal((await refresh()).signedIn, true, 'qodercli stays signed in next to a CN credential')
  selectCli('qoderclicn')
  assert.equal((await refresh()).signedIn, true, 'qoderclicn stays signed in next to an international credential')

  // An empty international credential still counts as signed in (file presence
  // is the credential contract, identical to the CN variant), while a missing
  // one probes null without ever losing checkability.
  rmSync(join(intlAuth, 'user'))
  rmSync(join(cnAuth, 'user'))
  writeFileSync(join(intlAuth, 'user'), '')
  selectCli('qodercli')
  assert.equal((await refresh()).signedIn, true, 'file presence is the credential contract, even empty')
  rmSync(join(intlAuth, 'user'))
  const bare = await refresh()
  assert.equal(bare.signedIn, null, 'no international credential anywhere says nothing, never signed in')
  assert.equal(bare.signInCheckable, true, 'still checkable, never back to Sign-in unknown')

  // Mixed-case Windows CN executable names must still resolve through signedInBy:
  // the Windows filesystem is case-insensitive, so `QODERCLICN.CMD` is the CN
  // command and must never fall back to the international probe. Regression for
  // the case-folding hole Reviewer-Sec caught in R1.
  writeCn()
  for (const mixed of ['QODERCLICN.CMD', 'QoderCn.EXE', 'Qoder-Cn.Cmd']) {
    writeFileSync(join(home, mixed), '')
    ENGINES[route] = { ...qoder, commands: [join(home, mixed)] }
    assert.equal((await refresh()).signedIn, true, `${mixed} reads the CN credential through signedInBy`)
    rmSync(join(home, mixed))
  }

  // With only the international credential present, the same mixed-case variants
  // probe null through their own CN store instead of misreading ~/.qoder.
  rmSync(join(cnAuth, 'user'))
  writeIntl()
  for (const mixed of ['QODERCLICN.CMD', 'QoderCn.EXE', 'Qoder-Cn.Cmd']) {
    writeFileSync(join(home, mixed), '')
    ENGINES[route] = { ...qoder, commands: [join(home, mixed)] }
    const entry = await refresh()
    assert.equal(entry.signInCheckable, true, `${mixed} keeps checkability`)
    assert.equal(entry.signedIn, null, `${mixed} must not fall back to the international credential`)
    assert.equal(entry.signIn, 'qoderclicn', `${mixed} still signs in through the CN command`)
    rmSync(join(home, mixed))
  }

  // Backslash Windows paths normalize the same way, whatever the host platform.
  // Such a path cannot exist on POSIX, so the scan lookup is stubbed for this
  // one iteration to feed the discovered path into the end-to-end pipeline.
  const backslashPath = 'C:\\Users\\tester\\bin\\Qoder-Cn.Cmd'
  pathOverride = backslashPath
  ENGINES[route] = { ...qoder, commands: [backslashPath] }
  const backslashed = await refresh()
  assert.equal(backslashed.signInCheckable, true, 'backslashed CN path keeps checkability')
  assert.equal(backslashed.signedIn, null, 'backslashed CN path must not read the international credential')
  assert.equal(backslashed.signIn, 'qoderclicn', 'backslashed CN path signs in through the CN command')
  pathOverride = undefined
})

test('Qoder sign-in lookup keeps POSIX paths case-sensitive end to end (#4139 R2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-qoder-posix-'))
  const route = 'local-qoder'
  const qoder = ENGINES[route]
  const owner = new Context()
  const ctx = fakeContext({ services: { llm: new LlmRuntime(owner) } })
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    ENGINES[route] = qoder
    rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })

  let activeCli
  const selectCli = (name) => {
    // Use a synthetic POSIX path for command discovery so running this test on
    // Windows (where `join(home, name)` uses backslashes) still exercises the
    // `platform: 'linux'` posix.basename() pipeline; credential files under
    // `home` continue using native paths.
    const cli = `/fixture/${name}`
    activeCli = cli
    ENGINES[route] = { ...qoder, commands: [cli] }
  }
  selectCli('qoderclicn')
  const rt = { ctx, state: { bots: {} } }
  installLocalAgents(rt, {
    platform: 'linux',
    probeSignIn: (path, check, opts) => probeSignIn(path, check, { ...opts, home, platform: 'linux' }),
    probeVersion: async () => ({ version: '1.0.0' }),
    // Simulate POSIX executable discovery even on Windows where PATHEXT skips extensionless files.
    findExecutable: name => (name === activeCli ? activeCli : undefined),
  })
  const refresh = async () => (await rt.localAgentsEndpoint('local-agent-refresh', {})).detected.find(entry => entry.route === route)

  // The lowercase POSIX shim still strips its extension and hits the CN store.
  mkdirSync(join(home, '.qoder-cn', '.auth'), { recursive: true })
  writeFileSync(join(home, '.qoder-cn', '.auth', 'user'), 'fixture')
  assert.equal((await refresh()).signedIn, true, 'lowercase qoderclicn hits the CN credential on POSIX')

  // POSIX paths stay case-sensitive: an uppercase extensionless POSIX name is not
  // the CN command, so it falls back to the international probe like qodercli.
  rmSync(join(home, '.qoder-cn', '.auth', 'user'))
  mkdirSync(join(home, '.qoder', '.auth'), { recursive: true })
  writeFileSync(join(home, '.qoder', '.auth', 'user'), 'fixture')
  selectCli('QODERCLICN')
  const posixMixed = await refresh()
  assert.equal(posixMixed.signedIn, true, 'POSIX uppercase names keep case-sensitive semantics')
  assert.equal(posixMixed.signIn, 'qodercli', 'POSIX uppercase names fall back to the international sign-in')

  // R2-P2 regression: a POSIX file that legitimately ends in a Windows executable
  // extension must NOT be case-folded into the CN command. `/opt/bin/QODERCLICN.CMD`
  // keeps POSIX semantics and reads the international credential, never the CN one.
  rmSync(join(home, '.qoder', '.auth', 'user'))
  mkdirSync(join(home, '.qoder-cn', '.auth'), { recursive: true })
  writeFileSync(join(home, '.qoder-cn', '.auth', 'user'), 'fixture')
  selectCli('QODERCLICN.CMD')
  const posixExt = await refresh()
  assert.equal(posixExt.signInCheckable, true, 'POSIX uppercase .CMD name stays checkable through the international probe')
  assert.equal(posixExt.signedIn, null, 'POSIX uppercase .CMD name must never be case-folded into the CN store')
  assert.equal(posixExt.signIn, 'qodercli', 'POSIX uppercase .CMD name keeps the international sign-in')
  writeFileSync(join(home, '.qoder', '.auth', 'user'), 'fixture')
  assert.equal((await refresh()).signedIn, true, 'POSIX uppercase .CMD name reads the international credential')
})

test('executable command keys fold case strictly by platform, never by extension (#4139 R2)', () => {
  const spec = ENGINES['local-qoder']
  const win = { platform: 'win32' }
  const linux = { platform: 'linux' }
  const darwin = { platform: 'darwin' }

  // Windows semantics: mixed-case shims case-fold into the lowercase CN keys.
  for (const mixed of ['C:\\tools\\QODERCLICN.CMD', 'QoderCn.EXE', 'C:\\tools\\Qoder-Cn.Cmd', '/mnt/c/bin/qoderclicn.bat']) {
    assert.deepEqual(signedInFor(spec, mixed, win), { file: ['.qoder-cn', '.auth', 'user'] }, `win32 ${mixed} hits the CN signed-in check`)
    assert.equal(signInFor(spec, mixed, win), 'qoderclicn', `win32 ${mixed} signs in through the CN command`)
  }
  // With no CN spelling, Windows falls back to the international entries.
  assert.deepEqual(signedInFor(spec, 'qodercli', win), { file: ['.qoder', '.auth', 'user'] }, 'win32 qodercli uses the international check')
  assert.equal(signInFor(spec, 'qodercli', win), 'qodercli')

  // POSIX semantics: the same spellings keep their case and never hit the CN keys.
  for (const mixed of ['/opt/bin/QODERCLICN.CMD', 'QoderCn.EXE', '/usr/local/bin/Qoder-Cn.Cmd']) {
    assert.deepEqual(signedInFor(spec, mixed, linux), { file: ['.qoder', '.auth', 'user'] }, `linux ${mixed} must not case-fold into the CN store`)
    assert.equal(signInFor(spec, mixed, linux), 'qodercli', `linux ${mixed} keeps the international sign-in`)
    assert.deepEqual(signedInFor(spec, mixed, darwin), { file: ['.qoder', '.auth', 'user'] }, `darwin ${mixed} must not case-fold into the CN store`)
  }
  // Lowercase POSIX spellings still strip the extension and hit the CN keys.
  assert.deepEqual(signedInFor(spec, '/opt/bin/qoderclicn.cmd', linux), { file: ['.qoder-cn', '.auth', 'user'] }, 'linux lowercase .cmd shim hits the CN check')
  assert.deepEqual(signedInFor(spec, 'qodercn', linux), { file: ['.qoder-cn', '.auth', 'user'] })
  assert.equal(signInFor(spec, 'qoder-cn', linux), 'qoderclicn')
})

test('AgentBadge adapts dark monochrome SVG logos to theme ink and preserves brand colors', () => {
  const copilot = AgentBadge({ engine: 'local-copilot-cli' })
  const kimi = AgentBadge({ engine: 'local-kimi-cli' })
  const minimax = AgentBadge({ engine: 'local-minimax-code' })
  const mistral = AgentBadge({ engine: 'local-mistral-vibe' })
  assert.equal(copilot.props.style.color, 'var(--bt-ink, currentColor)')
  assert.equal(kimi.props.style.color, 'var(--bt-ink, currentColor)')
  assert.equal(minimax.props.style.color, '#E73562')
  assert.equal(mistral.props.style.color, '#FA520F')
})

test('probeSignIn parses JSON status, auth error phrases, and credential file fallback (#1439)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-signin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const makeScript = (name, body) => {
    const file = join(root, name)
    writeFileSync(file, `#!/usr/bin/env node\n${body}\n`)
    chmodSync(file, 0o755)
    if (process.platform === 'win32') {
      const cmd = `${file}.cmd`
      writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
      return cmd
    }
    return file
  }
  const okJson = makeScript('ok.mjs', 'console.log(JSON.stringify({ loggedIn: true }))')
  const noJson = makeScript('no.mjs', 'console.log(JSON.stringify({ loggedIn: false }))')
  const silent = makeScript('silent.mjs', 'console.log("ok")')
  const unauth = makeScript('unauth.mjs', 'console.error("Not authenticated")')

  assert.equal(await probeSignIn(okJson, { args: [] }), true)
  assert.equal(await probeSignIn(noJson, { args: [] }), false)
  assert.equal(await probeSignIn(unauth, { args: [] }), false)
  assert.equal(await probeSignIn(silent, { args: [], nonEmpty: true }), true)

  const home = join(root, 'home')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}')
  const check = { args: [], fallback: { file: ['.claude', '.credentials.json'] } }
  assert.equal(await probeSignIn(silent, check, { home }), true)
  assert.equal(await probeSignIn(silent, check, { home: join(root, 'empty-home') }), null)
})

test('Devin CLI falls back to credentials.toml on status timeout, while explicit logout still wins', async (t) => {
  const { signedIn } = ENGINES['local-devin-cli']
  const root = mkdtempSync(join(tmpdir(), 'dsb-devin-signin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const makeScript = (name, body) => {
    const file = join(root, name)
    writeFileSync(file, `#!/usr/bin/env node\n${body}\n`)
    chmodSync(file, 0o755)
    if (process.platform === 'win32') {
      const cmd = `${file}.cmd`
      writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
      return cmd
    }
    return file
  }
  const slow = makeScript('devin-slow.mjs', 'setTimeout(() => {}, 10_000)')
  const offline = makeScript('devin-offline.mjs', 'console.error("Timed out verifying account status.")')
  const loggedOut = makeScript('devin-out.mjs', 'console.log("Not logged in.\\nRun `devin auth login` to authenticate.")')
  const loggedIn = makeScript('devin-in.mjs', 'console.log("Logged in (via Devin).")')

  const home = join(root, 'home')
  const devinDir = join(home, '.local', 'share', 'devin')
  const creds = join(devinDir, 'credentials.toml')

  assert.equal(await probeSignIn(loggedIn, signedIn, { home, platform: 'linux', env: {} }), true)
  assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'linux', env: {} }), null, 'no credentials file stays unknown')

  mkdirSync(devinDir, { recursive: true })
  for (const invalid of [
    '',
    '# windsurf_api_key = "k"\n',
    'windsurf_api_key = ""\n',
    'windsurf_api_key = "   "\n',
    'windsurf_api_key = \'  \'\n',
    'windsurf_api_key = 123\n',
    'windsurf_api_key = "tok" trailing\n',
    '[backup]\nwindsurf_api_key = "tok-nested"\n',
    'api_server_url = "https://example.test"\n',
  ]) {
    writeFileSync(creds, invalid)
    assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'linux', env: {} }), null, `rejects ${JSON.stringify(invalid)}`)
  }

  for (const valid of [
    'windsurf_api_key = "tok-1"\n',
    'windsurf_api_key = \'tok-2\'\r\n',
    '  windsurf_api_key = "tok-3" # inline\n',
    'windsurf_api_key = "tok-\\"escaped\\""\n[other]\nkey = "v"\n',
  ]) {
    writeFileSync(creds, valid)
    assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'linux', env: {} }), true, `accepts ${JSON.stringify(valid)}`)
  }

  // Real subprocess timeout falls back to credentials.toml.
  assert.equal(await probeSignIn(slow, signedIn, { home, platform: 'linux', env: {}, timeoutMs: 150 }), true)
  assert.equal(await probeSignIn(loggedOut, signedIn, { home, platform: 'linux', env: {} }), false, 'explicit Not logged in beats credentials.toml')

  const xdg = join(root, 'xdg-data')
  mkdirSync(join(xdg, 'devin'), { recursive: true })
  writeFileSync(join(xdg, 'devin', 'credentials.toml'), 'windsurf_api_key = "tok-xdg"\n')
  const emptyHome = join(root, 'empty-home')
  assert.equal(await probeSignIn(offline, signedIn, { home: emptyHome, platform: 'linux', env: { XDG_DATA_HOME: xdg } }), true)
  assert.equal(await probeSignIn(offline, signedIn, { home: emptyHome, platform: 'linux', env: { XDG_DATA_HOME: 'relative/path' } }), null)

  // Windows (%APPDATA% case-insensitively, or ~/AppData/Roaming)
  const winHome = join(root, 'win')
  const winCreds = join(winHome, 'AppData', 'Roaming', 'devin', 'credentials.toml')
  mkdirSync(dirname(winCreds), { recursive: true })
  writeFileSync(winCreds, 'windsurf_api_key = "tok-win"\r\n')
  assert.equal(await probeSignIn(offline, signedIn, { home: winHome, platform: 'win32', env: {} }), true)

  const appData = join(root, 'appdata')
  mkdirSync(join(appData, 'devin'), { recursive: true })
  writeFileSync(join(appData, 'devin', 'credentials.toml'), 'windsurf_api_key = "tok-appdata"\r\n')
  assert.equal(await probeSignIn(offline, signedIn, { home: emptyHome, platform: 'win32', env: { AppData: appData } }), true)
})

test('Cursor CLI falls back to macOS Keychain then auth.json on timeout, while explicit logout wins', async (t) => {
  const { signedIn } = ENGINES['local-cursor-cli']
  const root = mkdtempSync(join(tmpdir(), 'dsb-cursor-signin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const makeScript = (name, body) => {
    const file = join(root, name)
    writeFileSync(file, `#!/usr/bin/env node\n${body}\n`)
    chmodSync(file, 0o755)
    if (process.platform === 'win32') {
      const cmd = `${file}.cmd`
      writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
      return cmd
    }
    return file
  }
  const slow = makeScript('cursor-slow.mjs', 'setTimeout(() => {}, 10_000)')
  const offline = makeScript('cursor-offline.mjs', 'console.error("Status check error: network unavailable")')
  const loggedOut = makeScript('cursor-out.mjs', 'console.log("Not logged in")')
  const partial = makeScript('cursor-partial.mjs', 'console.log("Partially authenticated (missing refresh token)")')
  const loggedIn = makeScript('cursor-in.mjs', 'console.log("✓ Logged in as user@example.test")')
  const keychainWith = services => t.mock.fn((_file, args) => {
    const child = new EventEmitter()
    const svc = args[args.indexOf('-s') + 1]
    queueMicrotask(() => child.emit('close', services.has(svc) ? 0 : 44))
    return child
  })
  const oauthHit = keychainWith(new Set(['cursor-access-token', 'cursor-refresh-token']))
  const partialKeychain = keychainWith(new Set(['cursor-access-token']))
  const apiKeyHit = keychainWith(new Set(['cursor-api-key']))
  const miss = keychainWith(new Set())

  const home = join(root, 'home')
  assert.equal(await probeSignIn(loggedIn, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: miss }), true)
  assert.equal(await probeSignIn(loggedOut, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: oauthHit }), false, 'explicit Not logged in beats Keychain')
  assert.equal(await probeSignIn(partial, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: oauthHit }), false, 'Partially authenticated is signed out and beats Keychain')
  assert.equal(oauthHit.mock.callCount(), 0)

  // Real subprocess timeout falls back to macOS Keychain metadata lookup requiring access + refresh tokens.
  assert.equal(await probeSignIn(slow, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: oauthHit, timeoutMs: 150 }), true)
  assert.equal(oauthHit.mock.callCount(), 2)
  for (const call of oauthHit.mock.calls) {
    const [file, args, options] = call.arguments
    assert.equal(file, '/usr/bin/security')
    assert.equal(args[0], 'find-generic-password')
    assert.equal(args[3], '-a')
    assert.equal(args[4], 'cursor-user')
    assert.equal(options.stdio, 'ignore')
    assert.ok(options.signal instanceof AbortSignal)
  }
  assert.deepEqual(oauthHit.mock.calls.map(c => c.arguments[1][2]).sort(), ['cursor-access-token', 'cursor-refresh-token'])

  // Partial Keychain (access token without refresh token) stays unknown, while cursor-api-key succeeds.
  assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: partialKeychain }), null)
  assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: apiKeyHit }), true)

  // macOS with Keychain miss chains to ~/.cursor/auth.json requiring (accessToken && refreshToken) or apiKey strings.
  const macAuth = join(home, '.cursor', 'auth.json')
  mkdirSync(dirname(macAuth), { recursive: true })
  for (const invalid of [
    '',
    'not json',
    '{}',
    '{"accessToken":""}',
    '{"accessToken":"tok-only"}',
    '{"refreshToken":"rt-only"}',
    '{"accessToken":{},"refreshToken":"rt"}',
    '{"accessToken":"tok","refreshToken":[]}',
    '{"apiKey":true}',
    '{"apiKey":123}',
    '{"accessToken":"   ","apiKey":null}',
  ]) {
    writeFileSync(macAuth, invalid)
    assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: miss }), null, `rejects ${invalid}`)
  }
  writeFileSync(macAuth, JSON.stringify({ accessToken: 'tok-mac', refreshToken: 'rt-mac' }))
  assert.equal(await probeSignIn(offline, signedIn, { home, platform: 'darwin', env: {}, spawnKeychain: miss }), true)

  // Linux ($XDG_CONFIG_HOME or ~/.config) and Windows (%APPDATA% or ~/AppData/Roaming)
  const linuxHome = join(root, 'linux')
  const linuxAuth = join(linuxHome, '.config', 'cursor', 'auth.json')
  mkdirSync(dirname(linuxAuth), { recursive: true })
  writeFileSync(linuxAuth, JSON.stringify({ apiKey: 'key-linux' }))
  assert.equal(await probeSignIn(offline, signedIn, { home: linuxHome, platform: 'linux', env: {}, spawnKeychain: oauthHit }), true)

  const xdgCfg = join(root, 'xdg-cfg')
  mkdirSync(join(xdgCfg, 'cursor'), { recursive: true })
  writeFileSync(join(xdgCfg, 'cursor', 'auth.json'), JSON.stringify({ accessToken: 'tok-xdg', refreshToken: 'rt-xdg' }))
  assert.equal(await probeSignIn(offline, signedIn, { home: join(root, 'empty'), platform: 'linux', env: { XDG_CONFIG_HOME: xdgCfg } }), true)

  const winHome = join(root, 'win')
  const winAuth = join(winHome, 'AppData', 'Roaming', 'Cursor', 'auth.json')
  mkdirSync(dirname(winAuth), { recursive: true })
  writeFileSync(winAuth, JSON.stringify({ accessToken: 'tok-win', refreshToken: 'rt-win' }))
  assert.equal(await probeSignIn(offline, signedIn, { home: winHome, platform: 'win32', env: {} }), true)

  const appData = join(root, 'appdata')
  mkdirSync(join(appData, 'Cursor'), { recursive: true })
  writeFileSync(join(appData, 'Cursor', 'auth.json'), JSON.stringify({ apiKey: 'key-appdata' }))
  assert.equal(await probeSignIn(offline, signedIn, { home: join(root, 'empty'), platform: 'win32', env: { AppData: appData } }), true)
})

test('probeSignIns retries inconclusive null after 20s, skips probe-less CLIs, deduplicates, and preserves refresh state', async (t) => {
  await refreshSearchDirs()
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  ENGINES['local-devin-cli'] = { ...saved['local-devin-cli'], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  ENGINES['local-minimax-code'] = { ...saved['local-minimax-code'], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  t.after(() => {
    for (const route of Object.keys(ENGINES)) delete ENGINES[route]
    Object.assign(ENGINES, saved)
  })

  let clock = 100_000
  let calls = 0
  let nextResult = null
  const gates = []
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const rt = { ctx, state: { bots: {}, localAgents: { custom: [], sessions: {} } }, save: async () => {} }
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })

  installLocalAgents(rt, {
    now: () => clock,
    probeSignIn: async () => {
      calls++
      if (gates.length > 0) return gates.shift()()
      return nextResult
    },
  })

  const devinOf = res => res.detected.find(entry => entry.route === 'local-devin-cli').signedIn
  const probeLessOf = res => res.detected.find(entry => entry.route === 'local-minimax-code').signedIn

  // Initial inconclusive null is cached for 20s (not 60s), and probe-less CLIs (MiniMax Code) never invoke probeSignIn.
  let list = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(devinOf(list), null)
  assert.equal(probeLessOf(list), null)
  assert.equal(calls, 1)

  clock += 19_000
  nextResult = true
  list = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(devinOf(list), null)
  assert.equal(calls, 1)

  clock += 2_000
  list = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(devinOf(list), true)
  assert.equal(calls, 2)

  // Definitive true stays cached for 60s.
  clock += 30_000
  nextResult = false
  list = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(devinOf(list), true)
  assert.equal(calls, 2)

  // Concurrent local-agents calls share one in-flight probe; refresh superseding it never causes earlier callers to return null.
  clock += 35_000
  const holdProbe = () => {
    const started = Promise.withResolvers()
    const result = Promise.withResolvers()
    gates.push(() => { started.resolve(); return result.promise })
    return { started: started.promise, release: result.resolve }
  }
  const first = holdProbe()
  const refresh = holdProbe()
  const p1 = rt.localAgentsEndpoint('local-agents', {})
  const p2 = rt.localAgentsEndpoint('local-agents', {})
  await first.started
  assert.equal(calls, 3, 'concurrent callers reuse the single in-flight probe')

  const refreshPromise = rt.localAgentsEndpoint('local-agent-refresh', {})
  await refresh.started
  assert.equal(calls, 4, 'refresh starts a superseding probe')

  // First probe settles BEFORE refresh completes: p1/p2 must wait for the superseding refresh rather than returning null.
  first.release(false)
  await new Promise(resolve => setTimeout(resolve, 20))
  refresh.release(true)
  const [r1, r2, refreshed] = await Promise.all([p1, p2, refreshPromise])
  assert.equal(devinOf(refreshed), true)
  assert.equal(devinOf(r1), true, 'superseded caller waits for refresh result instead of returning null')
  assert.equal(devinOf(r2), true)

  // Stale pre-refresh probe resolving AFTER refresh still cannot clobber refreshed state.
  const slow = holdProbe()
  clock += 65_000
  const staleCall = rt.localAgentsEndpoint('local-agents', {})
  await slow.started
  nextResult = true
  const fastRefresh = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(devinOf(fastRefresh), true)
  slow.release(false)
  await staleCall
  const after = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(devinOf(after), true, 'late pre-refresh probe cannot overwrite refreshed state')

  // A probe rejection degrades that entry to null instead of failing the endpoint.
  gates.push(() => { throw new Error('probe crashed') })
  const degraded = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(devinOf(degraded), null)
})

test('a detected CLI without a sign-in check reports signInCheckable=false so the page can say unknown (#2648)', async (t) => {
  await refreshSearchDirs()
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  ENGINES['local-devin-cli'] = { ...saved['local-devin-cli'], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  ENGINES['local-minimax-code'] = { ...saved['local-minimax-code'], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  t.after(() => {
    for (const route of Object.keys(ENGINES)) delete ENGINES[route]
    Object.assign(ENGINES, saved)
  })

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const rt = { ctx, state: { bots: {}, localAgents: { custom: [], sessions: {} } }, save: async () => {} }
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  installLocalAgents(rt, { probeSignIn: async () => null })

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const entryOf = route => list.detected.find(entry => entry.route === route)
  assert.equal(entryOf('local-devin-cli').signedIn, null)
  assert.equal(entryOf('local-devin-cli').signInCheckable, true, 'a CLI with a check is checkable')
  assert.equal(entryOf('local-minimax-code').signedIn, null)
  assert.equal(entryOf('local-minimax-code').signInCheckable, false, 'a CLI with no check is not checkable')
  assert.equal(ENGINES['local-minimax-code'].signedIn, undefined, 'the fixture really has no sign-in check')
})
