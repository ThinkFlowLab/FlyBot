// Guards DS Bot's canonical UI carrier architecture across `ds-bot/src/client/` and `app/ui/src/`.
// Every product interaction family must compose from `ds-bot/src/client/ui/`:
//   - Top surfaces / notices   -> `ui/island.js`           (DynamicIsland, IslandNotice, IslandPod, IslandPanel, IslandPager)
//   - Every request card       -> `ui/deep-view.js`        (DeepView, DeepViewRow, BlueprintSlot; `deep-view-blueprint.js` wires show_view)
//   - Declarative card blocks  -> `ui/deep-view-blocks.js` (DeepViewOptions, DeepViewFields, DeepViewCode, DeepViewDiff, DeepViewActions, DeepViewFileRows)
//   - Continuous & stepped     -> `ui/slider.js`           (Slider)
//   - Centered modals          -> `ui/dialog.js`           (Dialog)
//   - Anchored popovers/menus  -> `ui/popover.js`          (PopoverMenu, useAnchoredMenu, useInlineMenu, Collapse)
//   - Settings & form controls -> `ui/controls.js`         (Switch, SwitchRow, SettingSection, SettingCard, SettingRow,
//                                                           Choice, SelectMenu, Segmented, InlineText, StatusAlert,
//                                                           EmptyState, SearchInput)
//
// Detection is AST-based (`scripts/lib/ast-facts.mjs` over real `acorn` parses):
// regexes cannot see through `const RE = /a\/\//` truncation, multiline or
// templated classNames, computed keys, local const bindings, import aliases
// or `setAttribute('role', ...)`. A file that fails to parse throws with its
// name instead of silently passing. Checks keep the historical
// `(file, text)` signature; an optional third `facts` argument carries the
// single shared parse from `findViolations`.
//
// `test/ui-architecture-debt.json` records legacy counts that predate the guard; the CI test
// fails when any file introduces a new violation, and when an existing one is removed without
// lowering the baseline:
//
//   node scripts/ui-architecture-guard.mjs          prints current findings
//   node scripts/ui-architecture-guard.mjs --write  lowers test/ui-architecture-debt.json
//
// --write only lowers counts. Adding a new baseline entry must be done by hand so it shows in review.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyze } from './lib/ast-facts.mjs'

const PLUGIN = resolve(import.meta.dirname, '..')

function loadAcornOptional() {
  const repoDir = resolve(PLUGIN, '..')
  for (const anchor of [
    join(PLUGIN, 'package.json'),
    join(PLUGIN, 'dev', 'harness', 'package.json'),
    join(repoDir, 'app', 'package.json'),
  ]) {
    try {
      return createRequire(anchor)('acorn')
    } catch {
      // try next root
    }
  }
  return null
}

const acorn = loadAcornOptional()

function collectModuleSpecifiers(text) {
  if (acorn) {
    try {
      const ast = acorn.parse(text, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
      })
      const specs = []
      const walk = (node) => {
        if (!node || typeof node !== 'object') return
        if (
          (node.type === 'ImportDeclaration'
            || node.type === 'ExportNamedDeclaration'
            || node.type === 'ExportAllDeclaration')
          && node.source?.type === 'Literal'
          && typeof node.source.value === 'string'
        ) {
          specs.push(node.source.value)
        } else if (
          node.type === 'ImportExpression'
          && node.source?.type === 'Literal'
          && typeof node.source.value === 'string'
        ) {
          specs.push(node.source.value)
        } else if (
          node.type === 'ImportExpression'
          && node.source?.type === 'TemplateLiteral'
          && node.source.expressions.length === 0
          && node.source.quasis.length === 1
        ) {
          specs.push(node.source.quasis[0].value.cooked ?? node.source.quasis[0].value.raw ?? '')
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
          if (Array.isArray(v)) {
            for (const item of v) if (item && typeof item === 'object' && typeof item.type === 'string') walk(item)
          } else if (v && typeof v === 'object' && typeof v.type === 'string') {
            walk(v)
          }
        }
      }
      walk(ast)
      return specs
    } catch {
      // Fall through to multiline regex on partial snippet inputs in unit tests.
    }
  }
  const specs = []
  for (const m of text.matchAll(FORBIDDEN_DEEP_VIEW_IMPORTS_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? ''
    if (spec) specs.push(spec)
  }
  return specs
}
const REPO = resolve(PLUGIN, '..')
export const DEBT = join(PLUGIN, 'test', 'ui-architecture-debt.json')

const SCAN_ROOTS = [
  { prefix: 'ds-bot/src/client', dir: join(PLUGIN, 'src', 'client'), exts: ['.js'] },
  { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src'), exts: ['.js', '.css'] },
]

// Comments are not code. Strip JS/CSS line and block comments while preserving
// single-quoted, double-quoted, and template string literals (and URLs inside them).
export function stripComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  let state = 'code' // 'code' | 'single' | 'double' | 'template' | 'line' | 'block'
  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'code'
        out += ch
      }
      i += 1
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        out += ' '
        i += 2
      } else {
        if (ch === '\n') out += '\n'
        i += 1
      }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out += ch
      if (ch === '\\' && i + 1 < n) {
        out += next
        i += 2
        continue
      }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code'
      }
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      state = 'line'
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      state = 'block'
      i += 2
      continue
    }
    if (ch === "'") state = 'single'
    else if (ch === '"') state = 'double'
    else if (ch === '`') state = 'template'
    out += ch
    i += 1
  }
  return out
}

const isUiCarrier = file => file.startsWith('ds-bot/src/client/ui/')
const DEEP_VIEW_CARRIERS = new Set([
  'ds-bot/src/client/ui/deep-view.js',
  'ds-bot/src/client/ui/deep-view-blocks.js',
])
const PURE_DEEP_VIEW_LAYER = new Set([
  'ds-bot/src/client/ui/deep-view.js',
  'ds-bot/src/client/ui/deep-view-blocks.js',
  'ds-bot/src/client/request-registry.js',
  'ds-bot/src/client/transcript-tail.js',
])
const FORBIDDEN_DEEP_VIEW_IMPORTS_RE = /\b(?:import|export)\s+[^;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const FORBIDDEN_SPECIFIER_RE = /^(?:deep-view(?:\/.*)?|(?:\.\.?\/)+(?:questions|secret-card|connectors|handoff-card|computer|model-menu|learning-card|btw|widget-cell|approval-card|deep-view-blueprint|plugin-tail)\.js)$/
const squeeze = value => value.replace(/\s+/g, '')

const TOP_BANNER_RE = /\bdsb-conn-banner\b|\bbt-top-banner\b/g
const CURVE_RE = /\bcubic-bezier\([^)]*\)/g
const COMPOSER_DOCK_STRING_RE = /\b(dsb-todo-dock|dsb-goal-dock|data-todo-dock|data-goal-dock)\b/g
const CARD_COMPONENTS = new Set(['ActionCard', 'SettledCard', 'WidgetCard', 'CardFrame', 'SettledFrame'])
const CARD_SHELL_TOKENS = new Set(['bt-q-raised', 'bt-q-dock', 'bt-q-settled'])
const CARD_FRAME_TOKENS = new Set(['bt-q', 'dv-q', 'bt-mw-card', 'dsb-approval'])

function factsFor(file, text, facts) {
  return facts ?? analyze(file, text)
}

function classTokens(element) {
  const tokens = new Set()
  for (const value of element.classValues ?? []) {
    for (const token of value.split(/\s+/)) if (token) tokens.add(token)
  }
  return tokens
}

export const checks = {
  switches: (file, text, facts) => {
    if (file === 'ds-bot/src/client/ui/controls.js') return []
    const f = factsFor(file, text, facts)
    const out = []
    for (const el of f.elements) if (el.roleValues?.includes('switch')) out.push("role:'switch'")
    for (const v of f.roleValuesAll ?? []) if (v === 'switch') out.push("role:'switch'")
    return out
  },
  sliders: (file, text, facts) => {
    if (file === 'ds-bot/src/client/ui/slider.js') return []
    const f = factsFor(file, text, facts)
    const out = []
    for (const el of f.elements) {
      if (el.typeValues?.includes('range')) out.push("type:'range'")
      if (el.roleValues?.includes('slider')) out.push("role:'slider'")
    }
    for (const v of f.roleValuesAll ?? []) if (v === 'slider') out.push("role:'slider'")
    return out
  },
  selects: (file, text, facts) => {
    if (file === 'ds-bot/src/client/ui/controls.js') return []
    const f = factsFor(file, text, facts)
    return f.elements.filter(el => el.tag === 'select').map(() => "h('select')")
  },
  dialogs: (file, text, facts) => {
    if (file === 'ds-bot/src/client/ui/dialog.js') return []
    const f = factsFor(file, text, facts)
    const out = []
    for (const el of f.elements) {
      // Only the canonical Dialog carrier imported from `ui/dialog.js` or
      // `ui/index.js` may accept `role: 'dialog' | 'alertdialog'`; a local
      // fake `function Dialog()` or unrelated import is flagged.
      if (el.canonicalDialog) continue
      const hit = (el.roleValues ?? []).find(v => v === 'dialog' || v === 'alertdialog')
      if (hit) out.push(`role:'${hit}'`)
    }
    for (const v of f.standaloneDialogRoles ?? []) out.push(`role:'${v}'`)
    for (const v of f.roleValuesAll ?? []) {
      if (v === 'dialog' || v === 'alertdialog') out.push(`role:'${v}'`)
    }
    return out
  },
  dialogCarrierEscapes: (file, text, facts) => {
    if (file === 'ds-bot/src/client/ui/dialog.js') return []
    const f = factsFor(file, text, facts)
    const out = []
    for (const el of f.elements) {
      if (!(el.typeNames ?? []).includes('Dialog')) continue
      for (const key of el.carrierKeys ?? []) out.push(key)
      for (const v of el.layerValues ?? []) {
        if (v.includes('-') || v.endsWith('layer') || v.endsWith('mask')) out.push(`layer:'${v}'`)
      }
    }
    return out
  },
  cards: (file, text, facts) => {
    if (!file.endsWith('.js')) return []
    if (DEEP_VIEW_CARRIERS.has(file)) return []
    const f = factsFor(file, text, facts)
    const out = []
    for (const el of f.elements) {
      for (const token of classTokens(el)) if (CARD_SHELL_TOKENS.has(token)) out.push(token)
    }
    return out
  },
  cardComponents: (file, text, facts) => {
    if (!file.endsWith('.js')) return []
    if (DEEP_VIEW_CARRIERS.has(file)) return []
    const f = factsFor(file, text, facts)
    const out = []
    const seen = new Set()
    const push = (name) => { if (!seen.has(name)) { seen.add(name); out.push(name) } }
    for (const imp of f.imports ?? []) if (CARD_COMPONENTS.has(imp.imported)) push(imp.imported)
    for (const el of f.elements) {
      const hit = (el.typeNames ?? []).find(name => CARD_COMPONENTS.has(name))
      if (hit) push(hit)
    }
    return out
  },
  cardFrames: (file, text, facts) => {
    if (!file.endsWith('.js') || DEEP_VIEW_CARRIERS.has(file)) return []
    const f = factsFor(file, text, facts)
    const out = []
    for (const el of f.elements) {
      for (const token of classTokens(el)) if (CARD_FRAME_TOKENS.has(token)) out.push(`className:'${token}'`)
    }
    return out
  },
  deepViewImports: (file, text) => {
    if (!file.endsWith('.js') || !PURE_DEEP_VIEW_LAYER.has(file)) return []
    const bad = []
    for (const spec of collectModuleSpecifiers(text)) {
      const bare = spec.split(/[?#]/)[0]
      if (FORBIDDEN_SPECIFIER_RE.test(bare)) bad.push(`import:'${bare}'`)
    }
    return bad
  },
  approvalCards: (file, text, facts) => {
    if (!file.endsWith('.js') || file === 'ds-bot/src/client/approval-card.js') return []
    const f = factsFor(file, text, facts)
    return [...(f.approvalTranslationCalls ?? [])]
  },
  topBanners: (file, text, facts) => {
    if (file === 'ds-bot/src/client/ui/island.js') return []
    if (file.endsWith('.css')) return [...text.matchAll(TOP_BANNER_RE)].map(m => m[0])
    const f = factsFor(file, text, facts)
    const out = []
    for (const literal of f.stringLiterals ?? []) {
      for (const m of literal.matchAll(TOP_BANNER_RE)) out.push(m[0])
    }
    return out
  },
  composerStatusDocks: (file, text, facts) => {
    const out = []
    if (file.endsWith('.css')) {
      for (const m of text.matchAll(COMPOSER_DOCK_STRING_RE)) out.push(m[1])
      return out
    }
    const f = factsFor(file, text, facts)
    for (const name of ['TodoDock', 'ClassicGoalDock']) {
      if (f.identifierNames?.has(name)) out.push(name)
    }
    for (const literal of f.stringLiterals ?? []) {
      for (const m of literal.matchAll(COMPOSER_DOCK_STRING_RE)) out.push(m[1])
    }
    return out
  },
  curves: (file, text, facts) => {
    if (isUiCarrier(file) || file === 'ds-bot/src/client/motion.js' || file.startsWith('ds-bot/src/client/avatar/')) return []
    if (file.endsWith('.css')) return [...text.matchAll(CURVE_RE)].map(m => squeeze(m[0]))
    const f = factsFor(file, text, facts)
    const out = []
    for (const literal of f.stringLiterals ?? []) {
      for (const m of literal.matchAll(CURVE_RE)) out.push(squeeze(m[0]))
    }
    return out
  },
  layerSpecks: (file, text, facts) => {
    if (file.endsWith('ui/layers.js')) return []
    if (file.endsWith('.css')) {
      const out = []
      for (const m of text.matchAll(/z-index\s*:\s*(-?\d+(?:\.\d+)?)/gi)) {
        if (Number(m[1]) >= 45) out.push(`z-index:${m[1]}`)
      }
      return out
    }
    const f = factsFor(file, text, facts)
    const out = [...(f.zIndexSpecks ?? [])]
    // CSS-in-JS: a `z-index` inside a stylesheet string is still a layer speck.
    for (const literal of f.stringLiterals ?? []) {
      for (const m of literal.matchAll(/z-index\s*:\s*(-?\d+(?:\.\d+)?)/gi)) {
        if (Number(m[1]) >= 45) out.push(`z-index:${m[1]}`)
      }
    }
    return out
  },
}

export function findViolations(roots = SCAN_ROOTS) {
  const found = Object.fromEntries(Object.keys(checks).map(kind => [kind, {}]))
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    const files = readdirSync(root.dir, { recursive: true })
      .map(name => String(name).replaceAll('\\', '/'))
      .filter(name => root.exts.some(ext => name.endsWith(ext)))
    for (const rel of files) {
      const file = `${root.prefix}/${rel}`
      const raw = readFileSync(join(root.dir, rel), 'utf8')
      const text = stripComments(raw)
      const facts = analyze(file, raw)
      for (const [kind, check] of Object.entries(checks)) {
        for (const value of check(file, text, facts)) {
          const counts = (found[kind][file] ??= {})
          counts[value] = (counts[value] ?? 0) + 1
        }
      }
    }
  }
  return found
}

// Files whose className could not be statically resolved. Non-blocking
// audit: printed to stderr by the CLI so a human can eyeball the blind spot
// instead of the guard pretending it saw everything.
export function dynamicClassAudit(roots = SCAN_ROOTS) {
  const lines = []
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    const files = readdirSync(root.dir, { recursive: true })
      .map(name => String(name).replaceAll('\\', '/'))
      .filter(name => root.exts.some(ext => name.endsWith(ext)))
    for (const rel of files) {
      const file = `${root.prefix}/${rel}`
      const facts = analyze(file, readFileSync(join(root.dir, rel), 'utf8'))
      if (facts.dynamicClassNames > 0) lines.push(`${file}: ${facts.dynamicClassNames} dynamic className(s) not statically resolved`)
    }
  }
  return lines
}

export const readDebt = () => JSON.parse(readFileSync(DEBT, 'utf8'))

export function lowered(debt, found) {
  return Object.fromEntries(Object.keys(checks).map(kind => [kind, Object.fromEntries(Object.entries(debt[kind] ?? {})
    .map(([file, values]) => [file, Object.fromEntries(Object.entries(values)
      .map(([value, count]) => [value, Math.min(count, found[kind]?.[file]?.[value] ?? 0)])
      .filter(([, count]) => count > 0))])
    .filter(([, values]) => Object.keys(values).length > 0))]))
}

const sorted = item => (typeof item === 'object' && item !== null
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => [key, sorted(value)]))
  : item)
export const formatDebt = debt => `${JSON.stringify(sorted(debt), null, 2)}\n`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = findViolations()
  if (process.argv.includes('--init')) writeFileSync(DEBT, formatDebt(found))
  else if (process.argv.includes('--write')) writeFileSync(DEBT, formatDebt(lowered(readDebt(), found)))
  else {
    process.stdout.write(formatDebt(found))
    for (const line of dynamicClassAudit()) process.stderr.write(`ui-architecture-guard audit: ${line}\n`)
  }
}
