import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { accentInk, accentIn, BUILT_IN_THEMES, darkAccent, derivePaletteTokens, DARK_INK, resolveInkColor, resolveThemes, rgba } from '../src/shared/theme-palette.js'
import { SPRINGS, springOf } from '../src/shared/motion-springs.js'
import { canCallEndpoint } from '../src/shared/browser-endpoints.js'
import { contrast } from '../src/shared/appearance.js'
import { themesOf, themeVars } from '../src/client/themes.js'

// The shared/ modules the phone imports must stay platform-pure: Metro and React
// Native have no Node builtins, and Node tests have no DOM. A leak either way breaks
// one side's bundle or test run.
const SHARED = ['theme-palette.js', 'motion-springs.js', 'browser-endpoints.js', 'learning-card-model.js', 'inks.js', 'appearance.js']
for (const name of SHARED) {
  test(`shared/${name} stays free of Node, React and DOM`, () => {
    // Comments may name what a module avoids; the code itself may not use it.
    const source = readFileSync(new URL(`../src/shared/${name}`, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    assert.doesNotMatch(source, /from\s+['"]node:/, 'no node builtins')
    assert.doesNotMatch(source, /from\s+['"]react['"]/, 'no react')
    assert.doesNotMatch(source, /\bwindow\b|\bdocument\b|\bCSS\b/, 'no DOM globals')
    assert.doesNotMatch(source, /require\s*\(/, 'pure ESM')
  })
}

test('the built-in themes in shared/ are exactly the themes the desktop serves', () => {
  const desktop = themesOf({})
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    assert.ok(desktop[id] !== undefined, `desktop has ${id}`)
    assert.equal(desktop[id].label, theme.label)
    for (const mode of ['light', 'dark']) {
      assert.deepEqual(
        Object.fromEntries(Object.entries(desktop[id][mode]).filter(([key]) => key !== 'base')),
        theme[mode],
        `${id}.${mode} colors`,
      )
    }
  }
})

test('derivePaletteTokens and the desktop themeVars carry the same colors for every built-in theme', () => {
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const [modeName, dark] of [['light', false], ['dark', true]]) {
      const tokens = derivePaletteTokens(theme[modeName], dark)
      const vars = themeVars(theme[modeName], dark)
      assert.equal(vars['--bt-ink'], tokens.ink, `${id}.${modeName} ink`)
      assert.equal(vars['--bt-ink-2'], tokens.ink2)
      assert.equal(vars['--bt-ink-3'], tokens.ink3)
      assert.equal(vars['--bt-bubble'], tokens.bubble)
      assert.equal(vars['--bt-line'], tokens.line)
      assert.equal(vars['--bt-line-2'], tokens.line2)
      assert.equal(vars['--bt-hover'], tokens.hover)
      assert.equal(vars['--bt-active'], tokens.active)
      assert.equal(vars['--bt-accent'], tokens.accent)
      assert.equal(vars['--bt-accent-ink'], tokens.accentInk)
      assert.equal(vars['--bt-user'], tokens.user)
      assert.equal(vars['--bt-user-ink'], tokens.userInk)
      assert.equal(vars['--bt-tag-bg'], tokens.tagBg)
      assert.equal(vars['--bt-tag-ink'], tokens.tagInk)
      assert.equal(vars['--bt-warn'], tokens.warn, `${id}.${modeName} warn`)
      // The desktop wraps its surfaces in skin fallbacks; the colors inside them are the tokens'.
      assert.ok(vars['--bt-sidebar'].includes(tokens.sidebar))
      assert.ok(vars['--bt-main'].includes(tokens.main))
      assert.ok(vars['--bt-card'].includes(tokens.card))
    }
  }
})

test('accentInk keeps white text on readable accents and goes dark only on bright ones', () => {
  // DeepSeek blue: white passes 4.2:1, so it stays white even though the luminance
  // heuristic alone would pick the dark ink.
  assert.equal(accentInk('#4d6bfe'), '#ffffff')
  assert.ok(contrast('#ffffff', '#4d6bfe') >= 4.2)
  // Mono dark accent is genuinely bright: dark ink.
  assert.equal(accentInk('#f4f4f4'), DARK_INK)
  assert.equal(accentInk('#ff8a2e'), DARK_INK)
  // Paper's orange reads better with dark ink than with white: dark ink wins.
  assert.equal(accentInk('#d97757'), DARK_INK)
  assert.equal(accentInk('#141414'), '#ffffff')
})

test('accentIn resolves the dark preset accent and falls back to the theme accent', () => {
  const theme = BUILT_IN_THEMES.deepseek
  // A preset accent saved as its light value takes the preset's dark value in dark
  // mode. Presets match the exact case Settings saves, like the desktop's darkAccent.
  assert.equal(darkAccent('#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(theme, 'dark', '#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(theme, 'light', '#4D6BFE'), '#4D6BFE')
  // A custom accent is the same in both modes; none picks the theme's own.
  assert.equal(accentIn(theme, 'dark', '#123456'), '#123456')
  assert.equal(accentIn(theme, 'dark', undefined), theme.dark.accent)
})

test('resolveInkColor maps renamed legacy ink ids through inkName instead of falling back to gray', () => {
  assert.equal(resolveInkColor('kimi', false), '#141416', 'legacy kimi resolves to charcoal light')
  assert.equal(resolveInkColor('kimi', true), '#F1F2F4', 'legacy kimi resolves to charcoal dark')
  assert.equal(resolveInkColor('zai', true), '#D6D6DA', 'legacy zai resolves to graphite dark')
  assert.equal(resolveInkColor('deepseek', false), '#4D6BFE')
  assert.equal(resolveInkColor('#123abc', true), '#123abc', 'hex colors pass through')
  assert.equal(resolveInkColor('nonsense', false), '#8A8F98', 'unknown names are gray light')
  assert.equal(resolveInkColor(undefined, false), '#8A8F98', 'unset colors use the fallback ink')
  assert.equal(resolveInkColor(undefined, false, 'rose'), '#EC2F6B', 'the fallback names another ink')
})

test('rgba and resolveThemes match the desktop behavior, including user themes', () => {
  assert.equal(rgba('#4d6bfe', 0.5), 'rgba(77,107,254,0.5)')
  const own = {
    label: 'Mine',
    light: { bg: '#ffffff', sidebar: '#f0f0f0', bubble: '#eeeeee', card: '#ffffff', text: '#111111', user: '#222222', userText: '#ffffff', accent: '#4d6bfe' },
    dark: { bg: '#111111', sidebar: '#181818', bubble: '#222222', card: '#1a1a1a', text: '#eeeeee', user: '#dddddd', userText: '#111111', accent: '#4d6bfe' },
  }
  const themes = resolveThemes({ themes: { 'my-test': own, 'not-a-user-theme': own, 'my-broken': { label: 'x' } } })
  assert.equal(themes['my-test'].label, 'Mine')
  assert.equal(themes['my-test'].own, true)
  assert.equal(themes['not-a-user-theme'], undefined, 'ids outside my-* stay out')
  assert.equal(themes['my-broken'], undefined, 'invalid themes are dropped')
  assert.deepEqual(Object.keys(themes).slice(0, 5), Object.keys(BUILT_IN_THEMES))
  // The desktop resolves the same user theme through its own path.
  assert.equal(themesOf({ themes: { 'my-test': own } })['my-test'].label, 'Mine')
})

test('motion-springs numbers are the desktop springs, and motion.js consumes them', () => {
  assert.deepEqual(SPRINGS.shape, { stiffness: 400, damping: 31.2 })
  assert.deepEqual(SPRINGS.tap, { stiffness: 900, damping: 48 })
  assert.deepEqual(SPRINGS.list, { stiffness: 484, damping: 35.2 })
  assert.deepEqual(SPRINGS.stretch, { stiffness: 320, damping: 20 })
  assert.deepEqual(SPRINGS.pop, { stiffness: 500, damping: 22 })
  assert.deepEqual(SPRINGS.lead, { stiffness: 784, damping: 48.2 })
  assert.deepEqual(SPRINGS.trail, { stiffness: 289, damping: 29.2 })
  assert.deepEqual(SPRINGS.glide, { stiffness: 1000, damping: 63 })
  assert.deepEqual(SPRINGS.slide, { stiffness: 784, damping: 56 })
  // springOf: ω² stiffness and 2ζω damping reproduce each spring from its physical parameters.
  assert.deepEqual(springOf(20, 0.78), { mass: 1, stiffness: 400, damping: 31.2 })
  assert.deepEqual(springOf(30, 0.8), { mass: 1, stiffness: 900, damping: 48 })
  assert.deepEqual(springOf(22, 0.8), { mass: 1, stiffness: 484, damping: 35.2 })
  assert.deepEqual(springOf(28, 1), { mass: 1, stiffness: 784, damping: 56 })
  // The desktop client must derive its easings from the shared numbers, not restate them.
  const motion = readFileSync(new URL('../src/client/motion.js', import.meta.url), 'utf8')
  for (const key of ['shape', 'tap', 'list', 'stretch', 'pop', 'lead', 'trail', 'glide', 'slide']) {
    assert.ok(
      motion.includes(`SPRINGS.${key}.stiffness, SPRINGS.${key}.damping`),
      `motion.js derives SPRING_${key.toUpperCase()} from shared/motion-springs.js`,
    )
  }
  assert.doesNotMatch(motion, /springEasing\(\d/, 'no hard-coded spring numbers left in motion.js')
})

test('canCallEndpoint allows everything natively and only allowlisted endpoints on the web', () => {
  assert.equal(canCallEndpoint('computer-stop', 'ios'), true)
  assert.equal(canCallEndpoint('computer-stop', 'android'), true)
  assert.equal(canCallEndpoint('computer-stop', 'web'), false)
  assert.equal(canCallEndpoint('computer-app-answer', 'web'), false)
  assert.equal(canCallEndpoint('answer-question', 'web'), true)
  assert.equal(canCallEndpoint('view-reply', 'web'), true)
  assert.equal(canCallEndpoint('browser-give-back', 'web'), true)
  assert.equal(canCallEndpoint('mail-send-answer', 'web'), false)
  assert.equal(canCallEndpoint('secret-set', 'web'), false)
  assert.equal(canCallEndpoint('secret-cancel', 'web'), true)
  assert.equal(canCallEndpoint('learning-answer', 'web'), false)
  assert.equal(canCallEndpoint('anything', undefined), true)
})
