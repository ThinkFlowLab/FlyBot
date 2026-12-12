import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checks, findViolations, lowered, readDebt, stripComments } from '../scripts/ui-architecture-guard.mjs'

const found = findViolations()
const debt = readDebt()

function drift(kind) {
  const lines = []
  for (const file of new Set([...Object.keys(found[kind]), ...Object.keys(debt[kind] ?? {})])) {
    const now = found[kind][file] ?? {}
    const was = debt[kind]?.[file] ?? {}
    for (const value of new Set([...Object.keys(now), ...Object.keys(was)])) {
      const more = (now[value] ?? 0) - (was[value] ?? 0)
      if (more > 0) lines.push(`${file}: ${value}, ${more} new`)
      if (more < 0) lines.push(`${file}: ${value}, ${-more} gone; run node scripts/ui-architecture-guard.mjs --write`)
    }
  }
  return lines
}

function check(kind, advice) {
  const lines = drift(kind)
  assert.equal(lines.length, 0, `${lines.join('\n')}\n${advice}`)
}

test('switches compose from ui/controls.js', () => {
  check('switches', 'Use Switch or SwitchRow from ds-bot/src/client/ui/controls.js instead of a bare role="switch".')
})

test('sliders compose from ui/slider.js', () => {
  check('sliders', 'Use Slider from ds-bot/src/client/ui/slider.js instead of a bare range input or role="slider".')
})

test('dropdown selects compose from ui/controls.js', () => {
  check('selects', 'Use SelectMenu or Choice from ds-bot/src/client/ui/controls.js instead of a bare native <select>.')
})

test('centered modals compose from ui/dialog.js', () => {
  check('dialogs', 'Use Dialog from ds-bot/src/client/ui/dialog.js instead of a new hand-rolled role="dialog".')
})

test('interactive and settled cards compose from DeepView', () => {
  check('cards', 'Use DeepView from ds-bot/src/client/ui/deep-view.js instead of a bare bt-q-raised/dock/settled shell.')
})

test('DS Bot has one card component: DeepView', () => {
  check('cardComponents', 'Render every request card through DeepView (ds-bot/src/client/ui/deep-view.js; deep-view-blueprint.js wires show_view blueprints). Do not add ActionCard, SettledCard, deep-view WidgetCard or a second frame anywhere else; extend DeepView instead.')
  check('approvalCards', 'Draw tool approvals and app-access asks with ToolApprovalCard / AppAccessCard (ds-bot/src/client/approval-card.js) on every surface; do not hand-roll Allow once / Always allow / This time buttons.')
  check('cardFrames', "Do not draw the .bt-q card frame by hand; render DeepView (ds-bot/src/client/ui/deep-view.js) and put your content inside it.")
  check('deepViewImports', 'Keep ui/deep-view*.js, request-registry.js, and transcript-tail.js free of deep-view/* and business card imports.')
})

test('top notices and banners live inside DynamicIsland', () => {
  check('topBanners', 'Mount top banners and notices as pods/notices inside DynamicIsland (ds-bot/src/client/ui/island.js).')
  check('composerStatusDocks', 'Mount session todos and Classic goals as pods inside DynamicIsland (TodoIslandPod in ds-bot/src/client/todo-island.js; ClassicGoalIslandPod in app/ui/src/classic-goal-island.js), never as status docks above the composer.')
})

test('no new ad-hoc cubic-bezier curves outside motion.js', () => {
  check('curves', 'Use SPRING_* constants from ds-bot/src/client/motion.js (or ease/ease-out for color/opacity) instead of raw cubic-bezier().')
})

test('guard detectors catch disallowed patterns and allow canonical carriers', () => {
  assert.deepEqual(checks.cardComponents('ds-bot/src/client/foo.js', "import { ActionCard } from './ui/deep-view.js'"), ['ActionCard'])
  assert.deepEqual(checks.cardComponents('app/ui/src/foo.js', "h(WidgetCard, { view })"), ['WidgetCard'])
  assert.deepEqual(checks.cardComponents('ds-bot/src/client/foo.js', "import { CardFrame } from './ui/deep-view.js'"), ['CardFrame'])
  assert.deepEqual(checks.cardComponents('ds-bot/src/client/deep-view-blueprint.js', "import { CardFrame } from './ui/deep-view.js'"), ['CardFrame'])
  assert.deepEqual(checks.cardComponents('ds-bot/src/client/ui/deep-view.js', "function SettledFrame() {}"), [])
  assert.deepEqual(checks.cardComponents('ds-bot/src/client/foo.js', "h(DeepView, { title })"), [])
  assert.deepEqual(checks.cardFrames('ds-bot/src/client/foo.js', "h('div', { className: 'bt-q bt-model-key' })"), ["className:'bt-q'"])
  assert.deepEqual(checks.cardFrames('ds-bot/src/client/foo.js', "h('div', { className: 'bt-q-list' })"), [])
  assert.deepEqual(checks.cardFrames('ds-bot/src/client/foo.js', "h('div', { className: 'bt-mw-card' })"), ["className:'bt-mw-card'"])
  assert.deepEqual(checks.cardFrames('app/ui/src/foo.js', "h('div', { className: 'dv-q dv-view' })"), ["className:'dv-q'"])
  assert.deepEqual(checks.cardFrames('app/ui/src/foo.js', "h('div', { className: 'dsb-approval-dock' })"), [])
  assert.deepEqual(checks.cardFrames('ds-bot/src/client/ui/deep-view.js', "h('div', { className: 'bt-q' })"), [])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/ui/deep-view.js', "import { ViewCard } from 'deep-view/react'"), ["import:'deep-view/react'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/request-registry.js', "import { QuestionTail } from './questions.js'"), ["import:'./questions.js'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/transcript-tail.js', "import { visibleKinds } from './request-registry.js'"), [])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/deep-view-blueprint.js', "import { ViewCard } from 'deep-view/react'"), [])
  assert.deepEqual(checks.approvalCards('ds-bot/src/client/foo.js', "h('button', null, t('Allow once'))"), ['Allow once'])
  assert.deepEqual(checks.approvalCards('ds-bot/src/client/approval-card.js', "label: t('Allow once')"), [])
  assert.deepEqual(checks.switches('ds-bot/src/client/foo.js', "h('button', { role: 'switch' })"), ["role:'switch'"])
  assert.deepEqual(checks.switches('ds-bot/src/client/ui/controls.js', "h('button', { role: 'switch' })"), [])
  assert.deepEqual(checks.sliders('ds-bot/src/client/foo.js', "h('input', { type: 'range' })"), ["type:'range'"])
  assert.deepEqual(checks.sliders('ds-bot/src/client/ui/slider.js', "h('div', { role: 'slider' })"), [])
  assert.deepEqual(checks.selects('app/ui/src/foo.js', "h('select', {})"), ["h('select')"])
  assert.deepEqual(checks.selects('app/ui/src/foo.js', "createElement('select', {})"), ["h('select')"])
  assert.deepEqual(checks.selects('ds-bot/src/client/ui/controls.js', "h('select', {})"), [])
  assert.deepEqual(checks.dialogs('app/ui/src/foo.js', "h('div', { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs('app/ui/src/foo.js', "h('div', { role: 'alertdialog' })"), ["role:'alertdialog'"])
  assert.deepEqual(checks.dialogs('app/ui/src/foo.js', "el.closest('[role=\"dialog\"]')"), [])
  assert.deepEqual(checks.dialogs('ds-bot/src/client/ui/dialog.js', "h('div', { role: 'dialog' })"), [])
  assert.deepEqual(checks.cards('app/ui/src/foo.js', "h('div', { className: 'bt-q bt-q-raised' })"), ['bt-q-raised'])
  assert.deepEqual(checks.cards('app/ui/src/foo.js', "h('div', { className: inline ? 'bt-q-inline' : 'bt-q-dock' })"), ['bt-q-dock'])
  assert.deepEqual(checks.cards('ds-bot/src/client/ui/deep-view.js', "h('div', { className: 'bt-q bt-q-raised' })"), [])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/ui/deep-view.js', "import {\n  PendingQuestion,\n} from '../questions.js'"), ["import:'../questions.js'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/ui/deep-view.js', "import {\n  WidgetView,\n} from 'deep-view/react'"), ["import:'deep-view/react'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/request-registry.js', "import './questions.js'"), ["import:'./questions.js'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/request-registry.js', "export * from 'deep-view/core'"), ["import:'deep-view/core'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/request-registry.js', "import raw from './questions.js?raw'"), ["import:'./questions.js'"])
  assert.deepEqual(checks.deepViewImports('ds-bot/src/client/ui/deep-view.js', "import { t } from '../i18n.js'"), [])
  assert.deepEqual(checks.sliders('app/ui/src/foo.js', "el.closest('[role=\"slider\"]')"), [])
  assert.equal(stripComments("const url = 'https://example.com' /* inline */ + 1 // tail\n/* multi\nline */const x = 2"), "const url = 'https://example.com'   + 1 \n\n const x = 2")
  assert.deepEqual(checks.topBanners('app/ui/src/app.css', '.dsb-conn-banner{top:0}'), ['dsb-conn-banner'])
  assert.deepEqual(checks.composerStatusDocks('app/ui/src/composer-area.js', 'h(TodoDock, { todos })'), ['TodoDock'])
  assert.deepEqual(checks.composerStatusDocks('app/ui/src/composer-classic.css', '.dsb-todo-dock{margin:0}'), ['dsb-todo-dock'])
  assert.deepEqual(checks.composerStatusDocks('app/ui/src/classic-controls.js', 'export function ClassicGoalDock() {}'), ['ClassicGoalDock'])
  assert.deepEqual(checks.composerStatusDocks('ds-bot/src/client/todo-island.js', 'export function TodoIslandPod() {}'), [])
  assert.deepEqual(checks.curves('ds-bot/src/client/foo.js', "const s = 'transition:transform .2s cubic-bezier(.2,0,0,1)'"), ['cubic-bezier(.2,0,0,1)'])
  assert.deepEqual(checks.curves('ds-bot/src/client/motion.js', 'cubic-bezier(.2,0,0,1)'), [])
  assert.deepEqual(
    lowered({ switches: { 'a.js': { "role:'switch'": 2 } }, sliders: {}, selects: {}, dialogs: {}, cards: {}, topBanners: {}, curves: {} }, { switches: { 'a.js': { "role:'switch'": 1 } }, sliders: {}, selects: {}, dialogs: {}, cards: {}, topBanners: {}, curves: {} }).switches,
    { 'a.js': { "role:'switch'": 1 } },
  )
})

test('AST guard: §6.4 boundary cases (22)', () => {
  const F = 'ds-bot/src/client/foo.js'
  // 1. Regression: a regex containing `//` must not swallow the rest of the line.
  assert.deepEqual(checks.dialogs(F, "const RE = /a\\/\\//; h('div', { role: 'dialog' })"), ["role:'dialog'"])
  // 2. Block-commented code is not code.
  assert.deepEqual(checks.dialogs(F, "/* h('div', { role: 'dialog' }) */"), [])
  // 3. A string that merely looks like a role prop is data, not a prop.
  assert.deepEqual(checks.dialogs(F, `const s = "role: 'dialog'"`), [])
  // 4. Multiline string-concatenated className.
  assert.deepEqual(checks.cards(F, "h('div', { className: 'bt-q ' +\n 'bt-q-dock' })"), ['bt-q-dock'])
  // 5. Template-literal className keeps its static tokens.
  assert.deepEqual(checks.cards(F, "h('div', { className: `bt-q-dock ${x}` })"), ['bt-q-dock'])
  assert.deepEqual(checks.cardFrames(F, 'h(\'div\', { className: `bt-q ${x}` })'), ["className:'bt-q'"])
  // 6. Ternary role values resolve to one dialog site.
  assert.equal(checks.dialogs(F, "h('div', { role: alert ? 'alertdialog' : 'dialog' })").length, 1)
  // 7. Computed literal key.
  assert.deepEqual(checks.dialogs(F, "h('div', { ['role']: 'dialog' })"), ["role:'dialog'"])
  // 8. setAttribute role writes count.
  assert.deepEqual(checks.dialogs(F, "node.setAttribute('role', 'alertdialog')"), ["role:'alertdialog'"])
  // 9. Local const string binding folds into the prop.
  assert.deepEqual(checks.dialogs(F, "const R = 'dialog'; h('div', { role: R })"), ["role:'dialog'"])
  // 10. Import aliases resolve to the original component name (CardFrame stands in
  // for design §6.4's CardDock example: CardDock is still the canonical dock in
  // ui/card.js on this branch, so the alias proof uses a component from the set).
  assert.deepEqual(
    checks.cardComponents(F, "import { CardFrame as F2 } from './ui/card.js'\nh(F2, {})"),
    ['CardFrame'],
  )
  // 11. Hand-written mask on Dialog is a carrier escape.
  assert.deepEqual(checks.dialogCarrierEscapes(F, "h(Dialog, { maskClassName: 'x' })"), ['maskClassName'])
  assert.deepEqual(checks.dialogCarrierEscapes(F, "h(Dialog, { scrimClassName: 'x' })"), ['scrimClassName'])
  // 12. The variant API on canonical Dialog is clean; fake/unimported/mixed Dialog is flagged.
  assert.deepEqual(checks.dialogCarrierEscapes(F, "import { Dialog } from './ui/dialog.js'\nh(Dialog, { variant: 'palette' })"), [])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './ui/dialog.js'\nh(Dialog, { variant: 'inline', role: 'alertdialog' })"), [])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './ui/dialog.js'\nconst D = Dialog\nh(D, { variant: 'inline', role: 'dialog' })"), [])
  assert.deepEqual(checks.dialogs(F, "function Dialog() {}\nh(Dialog, { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './fake-dialog.js'\nh(Dialog, { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './ui/dialog.js'\nconst D = x ? Dialog : EvilDlg\nh(D, { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './ui/dialog.js'\nconst D = Dialog || EvilDlg\nh(D, { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './ui/dialog.js'\nlet D = Dialog; D = EvilDlg\nh(D, { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs(F, "import { Dialog } from './ui/dialog.js'\nconst D = x ? Dialog : getDlg()\nh(D, { role: 'dialog' })"), ["role:'dialog'"])
  // 13. Bare card frame class.
  assert.deepEqual(checks.cardFrames(F, "h('div', { className: 'bt-q' })"), ["className:'bt-q'"])
  // 14/15. Layer specks: numeric z-index flagged, token var() allowed.
  assert.deepEqual(checks.layerSpecks('app/ui/src/foo.css', '.x{z-index:90}'), ['z-index:90'])
  assert.deepEqual(checks.layerSpecks('app/ui/src/foo.css', '.x{z-index:var(--bt-z-lightbox)}'), [])
  assert.deepEqual(checks.layerSpecks(F, "h('div', { style: { zIndex: 1100 } })"), ['zIndex:1100'])
  assert.deepEqual(checks.layerSpecks(F, "h('div', { style: { zIndex: LAYER.SELECT } })"), [])
  // 16. Native select via h() and via JSX both count (JSX goes through the fallback extractor).
  assert.equal(checks.selects('app/ui/src/foo.js', "h('select', {})").length, 1)
  assert.equal(checks.selects('app/ui/src/foo.js', 'const x = <select />').length, 1)
  // 17. Syntax errors throw with the file name instead of passing silently.
  assert.throws(() => checks.dialogs(F, 'const = = 1'), /foo\.js/)
  // 18. Spread object literals are followed.
  assert.deepEqual(checks.dialogs(F, "h('div', { ...{ role: 'dialog' } })"), ["role:'dialog'"])
  // 19. Class fields are not element props.
  assert.deepEqual(checks.dialogs(F, "class X { role = 'dialog' }"), [])
  // 20. A regex full of quote characters does not break the parse.
  assert.deepEqual(checks.dialogs(F, "const R = /['\"]/g; h('div', { role: 'dialog' })"), ["role:'dialog'"])
  // 21. Regression: `//` inside a regex on the same line as a card className.
  assert.deepEqual(checks.cards(F, "const R = /a\\/\\//; h('div', { className: 'bt-q-dock' })"), ['bt-q-dock'])
  // 22. Line comments are not code.
  assert.deepEqual(checks.dialogs(F, "// role: 'dialog'\nconst x = 1"), [])
  // 23. Indirect props objects and spread variables cannot hide role:'dialog'.
  assert.deepEqual(checks.dialogs(F, "const p = { role: 'dialog' }; h('div', p)"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs(F, "const p = { role: 'alertdialog' }; h('div', { ...p })"), ["role:'alertdialog'"])
  // 24. Single-arg h('select'), aliased h, and jsx('select') are all caught.
  assert.equal(checks.selects(F, "h('select')").length, 1)
  assert.equal(checks.selects(F, "const el = h; el('select', {})").length, 1)
  assert.equal(checks.selects(F, "jsx('select', {})").length, 1)
  // 25. Numeric string zIndex, computed arithmetic, .style.zIndex assignment, and setProperty('z-index') are caught.
  assert.deepEqual(checks.layerSpecks(F, "h('div', { style: { zIndex: '1100' } })"), ['zIndex:1100'])
  assert.deepEqual(checks.layerSpecks(F, "h('div', { style: { zIndex: 1000 + 100 } })"), ['zIndex:1100'])
  assert.deepEqual(checks.layerSpecks(F, 'el.style.zIndex = 1100'), ['zIndex:1100'])
  assert.deepEqual(checks.layerSpecks(F, "el.style.setProperty('z-index', '95')"), ['zIndex:95'])
  // 26. approvalCards uses AST, so a `//` regex on the same line never hides `t('Allow once')`.
  assert.deepEqual(checks.approvalCards(F, "const R = /a\\/\\//; t('Allow once')"), ['Allow once'])
})

test('AST guard: dialog carrier escapes stay at zero in the repo', () => {
  check('dialogCarrierEscapes', 'Use Dialog variant/layer/scrim instead of maskClassName/scrimClassName hand-written layer classes.')
  check('layerSpecks', 'Use the LAYER ladder (ui/layers.js / --bt-z-*) instead of numeric z-index >= 45.')
})
