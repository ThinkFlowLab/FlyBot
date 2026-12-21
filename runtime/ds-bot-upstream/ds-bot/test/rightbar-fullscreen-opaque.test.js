import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { appearanceCss, backgroundShown } from '../src/client/appearance.js'
import { parseColor, skinSurfaceVars } from '../src/client/skin.js'
import { DSH_SHELL_CSS } from '../src/client/styles-dsh.js'
import { SHELL_CSS, botOwnCss } from '../src/client/styles.js'
import { allThemes, shellTokens, surfaceColors, themeCss, themeVars } from '../src/client/themes.js'
import { derivePaletteTokens } from '../src/shared/theme-palette.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const harness = process.env.DSH_HARNESS
  ?? (existsSync(join(PLUGIN, 'dev', 'harness', 'node_modules'))
    ? join(PLUGIN, 'dev', 'harness')
    : join(PLUGIN, '..', 'deepseek-harness'))
const { JSDOM } = createRequire(join(harness, 'package.json'))('jsdom')

// Extract CSS custom-property declarations from a single-line rule block.
const parseVars = (css, selector) => {
  const line = css.split('\n').find(entry => entry.startsWith(`${selector}{`))
  assert.ok(line, `missing rule for ${selector}`)
  const body = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'))
  return Object.fromEntries(body.split(';').filter(Boolean).map((decl) => {
    const at = decl.indexOf(':')
    return [decl.slice(0, at).trim(), decl.slice(at + 1).trim()]
  }))
}

const cssRulesOf = (css) => {
  const { window } = new JSDOM(`<!doctype html><html><head><style>${css}</style></head><body></body></html>`)
  const out = []
  const visit = (list) => {
    for (const rule of list) {
      if (rule.selectorText) out.push(rule)
      if (rule.cssRules?.length) visit(rule.cssRules)
    }
  }
  visit(window.document.styleSheets[0].cssRules)
  return out
}

// #3917: custom backgrounds (through=true) override --dsw-alias-bg-base to transparent so
// the main conversation pane shows the picture, and --bt-main becomes 94% translucent via
// --bt-skin-main. Surfaces that must occlude the conversation underneath (DSH fullscreen
// rightbar preview) need a strictly opaque token (alpha = 1) in both light and dark modes.
test('themeVars exposes --bt-solid-main as strictly opaque (alpha = 1) for every theme in light and dark modes', () => {
  const themes = allThemes()
  for (const [id, theme] of Object.entries(themes)) {
    for (const [modeName, dark] of [['light', false], ['dark', true]]) {
      const tokens = derivePaletteTokens(theme[modeName], dark)
      const vars = themeVars(theme[modeName], dark)
      const solid = vars['--bt-solid-main']
      assert.equal(solid, tokens.main, `${id}.${modeName} --bt-solid-main matches tokens.main`)
      assert.doesNotMatch(solid, /transparent|rgba?\(|var\(/i, `${id}.${modeName} --bt-solid-main is a direct opaque color`)
      const parsed = parseColor(solid)
      assert.ok(parsed !== undefined && parsed.a === 1, `${id}.${modeName} --bt-solid-main alpha must be 1, got ${solid}`)
    }
  }

  // Base SHELL_CSS defaults also provide strictly opaque light and dark --bt-solid-main fallbacks.
  const baseLight = parseVars(SHELL_CSS, 'body')['--bt-solid-main']
  const baseDark = parseVars(SHELL_CSS, 'body[data-ds-dark-theme]')['--bt-solid-main']
  assert.equal(parseColor(baseLight)?.a, 1, `base light --bt-solid-main: ${baseLight}`)
  assert.equal(parseColor(baseDark)?.a, 1, `base dark --bt-solid-main: ${baseDark}`)
  assert.notEqual(baseLight, baseDark)
})

test('--bt-solid-main stays opaque under both through=true custom backgrounds and through=false solid mode', () => {
  const theme = allThemes().deepseek
  const customAppearance = { background: { kind: 'color', color: '#112233', surface: 80 } }
  assert.equal(backgroundShown({ appearance: customAppearance }), true)
  assert.equal(backgroundShown({ appearance: {} }), false)

  // Under through=true, DSH shell base becomes transparent and --bt-skin-main is translucent (0.94),
  // while themeCss still emits strictly opaque --bt-solid-main and appearanceCss never overrides it.
  const throughTokens = shellTokens(theme, surfaceColors(theme))
  assert.equal(throughTokens['--dsw-alias-bg-base'].light, 'transparent')
  assert.equal(throughTokens['--dsw-alias-bg-base'].dark, 'transparent')

  const solidTokens = shellTokens(theme)
  assert.equal(parseColor(solidTokens['--dsw-alias-bg-base'].light)?.a, 1)
  assert.equal(parseColor(solidTokens['--dsw-alias-bg-base'].dark)?.a, 1)

  const themeSheet = themeCss(theme)
  const throughLook = appearanceCss({ appearance: customAppearance, theme })
  const solidLook = appearanceCss({ appearance: {}, theme })

  for (const [selector, expected] of [
    ['html body', theme.light.bg],
    ['html body[data-ds-dark-theme]', theme.dark.bg],
  ]) {
    const vars = parseVars(themeSheet, selector)
    assert.equal(vars['--bt-solid-main'], expected)
    assert.equal(parseColor(vars['--bt-solid-main'])?.a, 1)
  }
  assert.doesNotMatch(throughLook, /--bt-solid-main/, 'custom background surfaceVars must not make --bt-solid-main translucent')
  assert.doesNotMatch(solidLook, /--bt-solid-main/)

  // Third-party translucent skins never touch --bt-solid-main either.
  const skinVars = skinSurfaceVars({
    main: 'rgba(252,252,252,0.4)',
    sidebar: 'rgba(247,247,247,0.4)',
    colors: { main: theme.light.bg, sidebar: theme.light.sidebar, card: theme.light.card },
  })
  assert.equal('--bt-solid-main' in skinVars, false)
})

test('DSH_SHELL_CSS restores opaque --bt-solid-main for fullscreen rightbar without affecting push mode, collapsed fullscreen wrapper, or center column', () => {
  const rules = cssRulesOf(DSH_SHELL_CSS)
  const tokenRule = rules.find(rule => rule.style.getPropertyValue('--dsw-alias-bg-base').trim() === 'var(--bt-solid-main)')
  const bgRule = rules.find(rule => /var\(--bt-solid-main\)/.test(rule.style.getPropertyValue('background') || rule.style.getPropertyValue('background-color')))
  assert.ok(tokenRule, 'DSH_SHELL_CSS re-scopes --dsw-alias-bg-base to var(--bt-solid-main) in fullscreen rightbar')
  assert.ok(bgRule, 'DSH_SHELL_CSS sets explicit var(--bt-solid-main) background for fullscreen rightbar surfaces')

  // DOM fixture mirroring real DSH 0.2.x / 0.3.x AppFrame + SidebarRight + DockLayout markup.
  const buildFrame = ({ frameAttrs = '', panelMode = 'push', panelOpen = true } = {}) => {
    const { window } = new JSDOM(`<!doctype html><html><body>
      <div class="_frame_x" ${frameAttrs}>
        <div class="_sidebarCol_x"></div>
        <div class="_centerCol_x" id="center"></div>
        <div class="_rightbarCol_x" data-rightbar-col id="col">
          <div class="_panel_x" data-sidebar-right-panel="${panelMode}" ${panelOpen ? 'data-sidebar-right-open="true"' : ''} id="panel">
            <div data-dockkit-surface="true">
              <div data-dockkit-host="dock" data-dockkit-column="0">
                <section class="_tabHost_x _pane_x" data-dockkit-pane="p1" id="pane"></section>
              </div>
              <div class="_emptyTabHost_x" data-dockkit-empty id="empty"></div>
              <div data-dockkit-host="float">
                <section class="_tabHost_x _float_x" data-dockkit-float="f1" id="float"></section>
              </div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`)
    const doc = window.document
    return {
      center: doc.getElementById('center'),
      col: doc.getElementById('col'),
      panel: doc.getElementById('panel'),
      pane: doc.getElementById('pane'),
      empty: doc.getElementById('empty'),
      float: doc.getElementById('float'),
    }
  }

  // 1. Steady-state fullscreen (DSH React renders data-rightbar-fullscreen="true", also support empty boolean attr).
  for (const frameAttrs of ['data-rightbar-fullscreen="true"', 'data-rightbar-fullscreen=""']) {
    const dom = buildFrame({ frameAttrs, panelMode: 'fullscreen', panelOpen: true })
    assert.equal(dom.col.matches(tokenRule.selectorText), true, `${frameAttrs}: rightbarCol re-scopes --dsw-alias-bg-base`)
    assert.equal(dom.panel.matches(tokenRule.selectorText), true, `${frameAttrs}: fullscreen panel re-scopes --dsw-alias-bg-base`)
    assert.equal(dom.col.matches(bgRule.selectorText), true, `${frameAttrs}: rightbarCol gets opaque background`)
    assert.equal(dom.pane.matches(bgRule.selectorText), true, `${frameAttrs}: docked pane gets opaque background`)
    assert.equal(dom.empty.matches(bgRule.selectorText), true, `${frameAttrs}: empty pane host gets opaque background`)
    assert.equal(dom.panel.matches(bgRule.selectorText), false, `${frameAttrs}: .panel wrapper itself must not paint background (preserves slide & Windows corner)`)
    assert.equal(dom.float.matches(bgRule.selectorText), false, `${frameAttrs}: floating pane keeps its elevated layer-2 surface`)
    assert.equal(dom.center.matches(tokenRule.selectorText), false, `${frameAttrs}: center conversation keeps transparent through=true base`)
    assert.equal(dom.center.matches(bgRule.selectorText), false)
  }

  // 2. Fullscreen slide-in transition (panelMode='fullscreen' + open BEFORE AppFrame receives data-rightbar-fullscreen).
  const entering = buildFrame({ frameAttrs: '', panelMode: 'fullscreen', panelOpen: true })
  assert.equal(entering.panel.matches(tokenRule.selectorText), true, 'entering fullscreen re-scopes --dsw-alias-bg-base immediately')
  assert.equal(entering.pane.matches(bgRule.selectorText), true, 'entering fullscreen docked pane is already opaque during slide')
  assert.equal(entering.empty.matches(bgRule.selectorText), true, 'entering fullscreen empty host is already opaque during slide')
  assert.equal(entering.col.matches(bgRule.selectorText), false, 'rightbarCol waits for settled fullscreen so it does not flash before slide')

  // 3. Collapsed auto-fullscreen (<768px) or collapsed after fullscreen: panel stays 100vw offscreen wrapper and must not paint.
  const collapsedFs = buildFrame({ frameAttrs: 'data-rightbar-collapsed="true"', panelMode: 'fullscreen', panelOpen: false })
  assert.equal(collapsedFs.panel.matches(bgRule.selectorText), false, 'collapsed fullscreen .panel wrapper never paints an opaque wall over chat')
  assert.equal(collapsedFs.col.matches(bgRule.selectorText), false)
  assert.equal(collapsedFs.center.matches(tokenRule.selectorText), false)

  // 4. Normal side-by-side push mode and explicit data-rightbar-fullscreen="false": stay transparent over custom background wash.
  for (const frameAttrs of ['', 'data-rightbar-fullscreen="false"']) {
    const push = buildFrame({ frameAttrs, panelMode: 'push', panelOpen: true })
    assert.equal(push.col.matches(tokenRule.selectorText), false, `${frameAttrs || 'push'}: push rightbarCol keeps --dsw-alias-bg-base`)
    assert.equal(push.panel.matches(tokenRule.selectorText), false, `${frameAttrs || 'push'}: push panel keeps --dsw-alias-bg-base`)
    assert.equal(push.col.matches(bgRule.selectorText), false)
    assert.equal(push.pane.matches(bgRule.selectorText), false)
    assert.equal(push.empty.matches(bgRule.selectorText), false)
  }

  // 5. Agent/classic mode settings extraction strips DSH-private rightbar selectors.
  assert.doesNotMatch(botOwnCss(DSH_SHELL_CSS), /data-rightbar-fullscreen|data-sidebar-right-panel/)
})
