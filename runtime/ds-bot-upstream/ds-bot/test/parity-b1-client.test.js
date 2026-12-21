import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { appearanceCss } from '../src/client/appearance.js'
import { CONVERSATION_CSS, SHELL_CSS } from '../src/client/styles.js'
import { themesOf } from '../src/client/themes.js'
import { presetRows, presetState } from '../src/client/agent-preset.js'
import { persistPrefs, readSavedPrefs } from '../src/client/team-core/store.js'
import { clientFacts } from '../src/client/diagnostics.js'
import { acquireInert, releaseInert } from '../src/client/overlay-hooks.js'

const PLUGIN_DIR = fileURLToPath(new URL('..', import.meta.url))

async function loadSettingsPalette() {
  const { outputFiles } = await build({
    stdin: { contents: "export { searchHits } from './src/client/settings-palette.js'", resolveDir: PLUGIN_DIR },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const primitives = new Proxy({}, { get: () => () => null })
  runInNewContext(
    `(function(require, module, exports){${outputFiles[0].text}})`,
    { console, URL, URLSearchParams, Map, Set, Object, Array, String, Number, Boolean, RegExp, Date, Math, JSON, Error, Promise },
  )(id => (id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : {}), mod, mod.exports)
  return mod.exports
}

test('appearanceCss exposes --bt-line-height and Bot/User bubbles honor it over calc fallback', () => {
  const theme = themesOf({}).deepseek
  const css = appearanceCss({ appearance: { lineHeight: 1.8, fontSize: 16 }, theme, fonts: true })
  assert.match(css, /--bt-line-height:1\.8/)
  assert.match(css, /html body \.bt-md,html body \.md_markdown\{line-height:1\.8\}/)
  assert.match(SHELL_CSS, /\.bt-bubble\{[^}]*line-height:var\(--bt-line-height,calc\(var\(--bt-content-fs,14px\) \+ 10px\)\)/)
  assert.match(CONVERSATION_CSS, /\.bt-ububble\{[^}]*line-height:var\(--bt-line-height,calc\(var\(--bt-content-fs,14px\) \+ 10px\)\)/)
  assert.match(SHELL_CSS, /\.bt-look-chat\{[^}]*line-height:var\(--bt-line-height,1\.57\)/)
})

test('settings palette indexes Notifications under General -> Advanced and Default permissions under General', async () => {
  const { searchHits } = await loadSettingsPalette()
  const roster = { bots: [], rooms: [], models: [] }
  const notifEn = searchHits('notifications', { roster })
  assert.ok(notifEn.some(hit => hit.id === 'notifications' && hit.page === 'general' && hit.expandAdvanced === true))
  const notifZh = searchHits('通知', { roster })
  assert.ok(notifZh.some(hit => hit.id === 'notifications' && hit.page === 'general' && hit.expandAdvanced === true))
  const perm = searchHits('permission', { roster })
  assert.ok(perm.some(hit => hit.id === 'permission' && hit.label === 'Default permissions' && hit.page === 'general' && !hit.expandAdvanced))
  const permZh = searchHits('默认权限', { roster })
  assert.ok(permZh.some(hit => hit.id === 'permission' && hit.page === 'general' && !hit.expandAdvanced))
})

test('agent-preset falls back to localized names & descriptions instead of raw IDs when host namespace is absent', () => {
  const bare = ['standard', 'ptc', 'minimal', 'cordis'].map(id => ({ id }))
  const rows = presetRows(null, bare).slice(1)
  assert.deepEqual(rows.map(r => r.name), ['Standard mode', 'PTC mode', 'Minimal mode', 'Creator mode'])
  for (const row of rows) {
    assert.ok(typeof row.description === 'string' && row.description.length > 10, `expected description for ${row.id}`)
  }
  assert.equal(presetState('unknown', [{ id: 'unknown' }]).name, 'unknown')
})

test('persistPrefs caches light/dark appearance.mode for cold start and omits system mode', () => {
  const map = new Map()
  const storage = {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)) },
  }
  persistPrefs({ theme: 'deepseek', appearance: { mode: 'dark', radius: 50 } }, storage)
  assert.deepEqual(readSavedPrefs(storage).appearance, { mode: 'dark' })

  persistPrefs({ theme: 'deepseek', appearance: { mode: 'light' } }, storage)
  assert.deepEqual(readSavedPrefs(storage).appearance, { mode: 'light' })

  persistPrefs({ theme: 'deepseek', appearance: { mode: 'system' } }, storage)
  assert.equal(readSavedPrefs(storage).appearance, undefined)
})

test('clientFacts reports DS Bot Web when running standalone app/ui without Electron dsBotApp', () => {
  const prevApp = globalThis.dsBotApp
  const prevPlugins = globalThis.dsBotPlugins
  const prevWin = globalThis.window
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    delete globalThis.dsBotApp
    globalThis.dsBotPlugins = { id: 'runtime' }
    globalThis.window = {}
    if (!globalThis.navigator) {
      Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'test-agent' }, configurable: true })
    }
    assert.equal(clientFacts().surface, 'DS Bot Web')

    globalThis.dsBotApp = {}
    assert.equal(clientFacts().surface, 'DS Bot Desktop')

    delete globalThis.dsBotApp
    delete globalThis.dsBotPlugins
    globalThis.window = { dshDesktop: {} }
    assert.equal(clientFacts().surface, 'DSH Desktop')

    globalThis.window = {}
    assert.equal(clientFacts().surface, 'DSH Web')
  } finally {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
    if (prevPlugins === undefined) delete globalThis.dsBotPlugins
    else globalThis.dsBotPlugins = prevPlugins
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
  }
})

test('CommandPalette uses ESCAPE_PRIORITY.PALETTE and ReleaseNotesDialog uses ref-counted inert locks', () => {
  const paletteSrc = readFileSync(new URL('../src/client/palette.js', import.meta.url), 'utf8')
  assert.match(paletteSrc, /h\(Dialog,\s*\{[\s\S]*?variant:\s*'palette'/)

  const rnSrc = readFileSync(new URL('../src/client/release-notes-dialog.js', import.meta.url), 'utf8')
  assert.match(rnSrc, /h\(Dialog,\s*\{[\s\S]*?focusTrap:\s*true/)
  assert.equal(rnSrc.includes('savedInert'), false)

  const dialogSrc = readFileSync(new URL('../src/client/ui/dialog.js', import.meta.url), 'utf8')
  assert.match(dialogSrc, /palette:\s*mask\([^)]*ESCAPE_PRIORITY\.PALETTE\)/)
  assert.match(dialogSrc, /useModalFocusTrap\(/)

  const hooksSrc = readFileSync(new URL('../src/client/overlay-hooks.js', import.meta.url), 'utf8')
  assert.match(hooksSrc, /acquireInert\(el\)/)
  assert.match(hooksSrc, /releaseInert\(el\)/)

  // Sanity check ref-counted inert lock behavior directly.
  const el = { inert: false }
  acquireInert(el)
  acquireInert(el)
  assert.equal(el.inert, true)
  releaseInert(el)
  assert.equal(el.inert, true, 'still inert while another modal holds a lock')
  releaseInert(el)
  assert.equal(el.inert, false, 'restored when final lock releases')
})
