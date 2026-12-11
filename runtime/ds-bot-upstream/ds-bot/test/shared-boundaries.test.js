// Architectural boundary guard for ds-bot/src/shared/ (docs/plans/2026-12-04-architecture-hardening.md, #3140).
//
// Uses acorn AST parsing (with esbuild TS/TSX stripping for mobile/src) to enforce:
//   1. Zero host -> client imports (`ds-bot/index.js` + `ds-bot/src/host/` never import `src/client/`).
//   2. `ds-bot/src/shared/` purity (no imports of `src/host/`, `src/client/`, `react`, `react-dom`, or `electron`).
//   3. Ratchet on `mobile/src/` -> `ds-bot/src/client/` imports (only the explicit remaining allowlist;
//      may shrink, never grow, and stale entries fail so the allowlist stays tight).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'

import * as clientAgentLogos from '../src/client/agent-logos.js'
import * as clientAgentRoutes from '../src/client/agent-routes.js'
import * as clientCharacters from '../src/client/characters.js'
import * as clientInboxText from '../src/client/inbox-text.js'
import * as clientInks from '../src/client/inks.js'
import * as clientLearningCardModel from '../src/client/learning-card-model.js'
import * as clientLru from '../src/client/lru.js'
import * as clientMarkStates from '../src/client/mark-states.js'
import * as clientMotionRest from '../src/client/motion-rest.js'
import * as clientProviderLogoData from '../src/client/provider-logo-data.js'
import * as clientUsageData from '../src/client/usage-data.js'
import * as sharedAgentLogos from '../src/shared/agent-logos.js'
import * as sharedAgentRoutes from '../src/shared/agent-routes.js'
import * as sharedCharacters from '../src/shared/characters.js'
import * as sharedInboxText from '../src/shared/inbox-text.js'
import * as sharedInks from '../src/shared/inks.js'
import * as sharedLearningCardModel from '../src/shared/learning-card-model.js'
import * as sharedLru from '../src/shared/lru.js'
import * as sharedMarkStates from '../src/shared/mark-states.js'
import * as sharedMotionRest from '../src/shared/motion-rest.js'
import * as sharedProviderLogoData from '../src/shared/provider-logo-data.js'
import * as sharedUsageData from '../src/shared/usage-data.js'

const PLUGIN_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..')
const JS_EXTS = ['.js', '.mjs']
const MOBILE_EXTS = ['.ts', '.tsx', '.js', '.mjs']

// Remaining `ds-bot/src/client/` modules still imported by `mobile/src/` (deferred out of P1-3 slice 1:
// avatar rendering closure and zh locale dictionary; `themes.js` migrated to `src/shared/theme-palette.js`).
// This set may only shrink.
const ALLOWED_MOBILE_CLIENT_IMPORTS = new Set([
  'ds-bot/src/client/avatar/engine.js',
  'ds-bot/src/client/avatar/render.js',
  'ds-bot/src/client/avatar/rig.js',
  'ds-bot/src/client/avatar/stage.js',
  'ds-bot/src/client/locales/zh.js',
])

const FORBIDDEN_SHARED_PACKAGES = ['react', 'react-dom', 'electron']
const FORBIDDEN_SHARED_DSBOT_EXPORTS = new Set(['ds-bot/client', 'ds-bot/plugin-sdk', 'ds-bot/browser-provider'])

let cachedAcorn = null

function findHarnessRoot(pluginDir = PLUGIN_ROOT) {
  const roots = [...new Set([pluginDir, PLUGIN_ROOT])]
  const candidates = [process.env.DSH_HARNESS]
  for (const dir of roots) {
    candidates.push(join(dir, 'dev', 'harness'), join(dir, '..', 'deepseek-harness'))
    try {
      const common = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      candidates.push(join(dirname(common), 'deepseek-harness'))
    } catch {}
  }
  return candidates.find(dir => dir && existsSync(join(dir, 'node_modules', 'acorn', 'package.json')))
}

function loadAcorn() {
  if (cachedAcorn !== null) return cachedAcorn
  const harness = findHarnessRoot()
  if (!harness) {
    throw new Error('shared-boundaries: could not locate acorn in DSH_HARNESS or dev/harness; run `npm run harness` first')
  }
  const req = createRequire(join(harness, 'package.json'))
  cachedAcorn = req('acorn')
  return cachedAcorn
}

function walkFiles(dir, exts) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, exts))
    else if (entry.isFile() && exts.includes(extname(entry.name))) out.push(full)
  }
  return out.sort((a, b) => a.localeCompare(b))
}

function toPosixRelative(rootDir, absPath) {
  return relative(rootDir, absPath).replaceAll('\\', '/')
}

function staticStringValue(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw
  }
  return null
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const key in node) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (let i = 0; i < child.length; i += 1) {
        const item = child[i]
        if (item && typeof item === 'object' && typeof item.type === 'string') walkAst(item, visit)
      }
    } else if (child && typeof child === 'object' && typeof child.type === 'string') {
      walkAst(child, visit)
    }
  }
}

/**
 * Extract all module specifiers from static `import`, `export ... from`, dynamic `import('...')`,
 * and `require('...')` calls via AST traversal. Supports `.js`, `.mjs`, `.ts`, and `.tsx`.
 * @param {string} source
 * @param {string} [filename]
 * @returns {string[]}
 */
function extractImportSpecifiers(source, filename = 'module.js') {
  const ext = extname(filename)
  let jsSource = source
  if (ext === '.ts' || ext === '.tsx') {
    jsSource = transformSync(source, {
      loader: ext === '.tsx' ? 'tsx' : 'ts',
      jsx: 'transform',
      target: 'esnext',
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    }).code
  }
  const acorn = loadAcorn()
  const ast = acorn.parse(jsSource, { ecmaVersion: 'latest', sourceType: 'module' })
  const specifiers = new Set()

  walkAst(ast, (node) => {
    if (
      node.type === 'ImportDeclaration'
      || node.type === 'ExportAllDeclaration'
      || (node.type === 'ExportNamedDeclaration' && node.source !== null)
    ) {
      const spec = staticStringValue(node.source)
      if (spec !== null) specifiers.add(spec)
      return
    }
    if (node.type === 'ImportExpression') {
      const spec = staticStringValue(node.source)
      if (spec !== null) specifiers.add(spec)
      return
    }
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'require'
      && node.arguments.length >= 1
    ) {
      const spec = staticStringValue(node.arguments[0])
      if (spec !== null) specifiers.add(spec)
    }
  })

  return [...specifiers].sort((a, b) => a.localeCompare(b))
}

function resolveRelativeModule(fromAbs, specifier, exts = JS_EXTS) {
  let base
  try {
    const resolvedUrl = new URL(specifier, pathToFileURL(fromAbs))
    resolvedUrl.search = ''
    resolvedUrl.hash = ''
    base = fileURLToPath(resolvedUrl)
  } catch {
    const stripped = specifier.split(/[?#]/, 1)[0]
    base = resolve(dirname(fromAbs), stripped)
  }
  if (existsSync(base) && statSync(base).isFile()) return base
  for (const ext of exts) {
    const withExt = `${base}${ext}`
    if (existsSync(withExt) && statSync(withExt).isFile()) return withExt
  }
  for (const ext of exts) {
    const indexFile = join(base, `index${ext}`)
    if (existsSync(indexFile) && statSync(indexFile).isFile()) return indexFile
  }
  return base
}

function isRelativeSpecifier(spec) {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')
}

function matchesPackage(spec, pkg) {
  return spec === pkg || spec.startsWith(`${pkg}/`)
}

function scanHostClientImports(pluginDir = PLUGIN_ROOT) {
  const rootDir = resolve(pluginDir)
  const files = []
  const indexFile = join(rootDir, 'index.js')
  if (existsSync(indexFile)) files.push(indexFile)
  files.push(...walkFiles(join(rootDir, 'src', 'host'), JS_EXTS))

  const violations = []
  for (const abs of files) {
    const fromRel = toPosixRelative(rootDir, abs)
    const specs = extractImportSpecifiers(readFileSync(abs, 'utf8'), abs)
    for (const spec of specs) {
      if (spec === 'ds-bot/client' || spec.startsWith('ds-bot/src/client/')) {
        violations.push({ from: fromRel, spec, resolved: spec })
        continue
      }
      if (!isRelativeSpecifier(spec)) continue
      const targetRel = toPosixRelative(rootDir, resolveRelativeModule(abs, spec, JS_EXTS))
      if (targetRel === 'src/client' || targetRel.startsWith('src/client/') || targetRel === 'client.js') {
        violations.push({ from: fromRel, spec, resolved: targetRel })
      }
    }
  }
  return { files: files.map(f => toPosixRelative(rootDir, f)), violations }
}

function scanSharedPurity(pluginDir = PLUGIN_ROOT) {
  const rootDir = resolve(pluginDir)
  const files = walkFiles(join(rootDir, 'src', 'shared'), JS_EXTS)
  const violations = []

  for (const abs of files) {
    const fromRel = toPosixRelative(rootDir, abs)
    const specs = extractImportSpecifiers(readFileSync(abs, 'utf8'), abs)
    for (const spec of specs) {
      if (FORBIDDEN_SHARED_PACKAGES.some(pkg => matchesPackage(spec, pkg))) {
        violations.push({ from: fromRel, spec, reason: 'forbidden runtime package in src/shared/' })
        continue
      }
      if (FORBIDDEN_SHARED_DSBOT_EXPORTS.has(spec) || spec.startsWith('ds-bot/src/host/') || spec.startsWith('ds-bot/src/client/')) {
        violations.push({ from: fromRel, spec, reason: 'forbidden ds-bot host/client export in src/shared/' })
        continue
      }
      if (!isRelativeSpecifier(spec)) continue
      const targetRel = toPosixRelative(rootDir, resolveRelativeModule(abs, spec, JS_EXTS))
      if (targetRel === 'src/host' || targetRel.startsWith('src/host/') || targetRel === 'index.js' || targetRel === 'plugin.js') {
        violations.push({ from: fromRel, spec, reason: `imports host module (${targetRel})` })
      } else if (targetRel === 'src/client' || targetRel.startsWith('src/client/') || targetRel === 'client.js') {
        violations.push({ from: fromRel, spec, reason: `imports client module (${targetRel})` })
      } else if (!targetRel.startsWith('src/shared/')) {
        violations.push({ from: fromRel, spec, reason: `escapes src/shared/ (${targetRel})` })
      }
    }
  }
  return { files: files.map(f => toPosixRelative(rootDir, f)), violations }
}

function scanMobileClientImports(repoDir = REPO_ROOT) {
  const rootDir = resolve(repoDir)
  const mobileSrcDir = join(rootDir, 'mobile', 'src')
  const files = walkFiles(mobileSrcDir, MOBILE_EXTS)
  const importsByTarget = new Map()

  for (const abs of files) {
    const fromRel = toPosixRelative(rootDir, abs)
    const specs = extractImportSpecifiers(readFileSync(abs, 'utf8'), abs)
    for (const spec of specs) {
      let targetRel = null
      if (spec === 'ds-bot/client' || spec.startsWith('ds-bot/src/client/')) {
        targetRel = spec
      } else if (isRelativeSpecifier(spec)) {
        const resolvedRel = toPosixRelative(rootDir, resolveRelativeModule(abs, spec, JS_EXTS))
        if (resolvedRel === 'ds-bot/src/client' || resolvedRel.startsWith('ds-bot/src/client/')) {
          targetRel = resolvedRel
        }
      }
      if (targetRel === null) continue
      const callers = importsByTarget.get(targetRel) ?? []
      callers.push(fromRel)
      importsByTarget.set(targetRel, callers)
    }
  }

  return { files: files.map(f => toPosixRelative(rootDir, f)), importsByTarget }
}

test('boundary 1: host modules (index.js + src/host/) have zero imports from src/client/', () => {
  const report = scanHostClientImports()
  assert.ok(report.files.includes('index.js'), 'expected index.js in scanned host files')
  assert.ok(report.files.includes('src/host/roster.js'), 'expected src/host/roster.js in scanned host files')
  assert.deepEqual(
    report.violations,
    [],
    `Found forbidden host -> client imports:\n${report.violations.map(v => `  - ${v.from} -> ${v.spec} (${v.resolved})`).join('\n')}`,
  )
})

test('boundary 2: src/shared/ modules stay pure (no host/client/react/react-dom/electron imports)', () => {
  const report = scanSharedPurity()
  assert.ok(report.files.includes('src/shared/agent-routes.js'), 'expected src/shared/agent-routes.js to be scanned')
  assert.ok(report.files.includes('src/shared/motion-rest.js'), 'expected src/shared/motion-rest.js to be scanned')
  assert.ok(report.files.includes('src/shared/characters.js'), 'expected src/shared/characters.js to be scanned')
  assert.deepEqual(
    report.violations,
    [],
    `Found forbidden imports in src/shared/:\n${report.violations.map(v => `  - ${v.from} -> ${v.spec}: ${v.reason}`).join('\n')}`,
  )
})

test('boundary 3: mobile/src/ imports from ds-bot/src/client/ only shrink (locked by explicit allowlist)', () => {
  const mobileSrcDir = join(REPO_ROOT, 'mobile', 'src')
  assert.ok(existsSync(mobileSrcDir), 'expected mobile/src directory to exist')
  const report = scanMobileClientImports()
  assert.ok(report.files.length > 0, 'expected mobile/src files to be scanned')

  const unexpected = []
  for (const [target, callers] of [...report.importsByTarget.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!ALLOWED_MOBILE_CLIENT_IMPORTS.has(target)) {
      unexpected.push(`${target} (imported by ${callers.join(', ')})`)
    }
  }
  assert.deepEqual(
    unexpected,
    [],
    `mobile/src/ introduced non-allowlisted imports from ds-bot/src/client/ (move pure logic to ds-bot/src/shared/ instead):\n${unexpected.map(u => `  - ${u}`).join('\n')}`,
  )

  const stale = [...ALLOWED_MOBILE_CLIENT_IMPORTS]
    .filter(target => !report.importsByTarget.has(target))
    .sort((a, b) => a.localeCompare(b))
  assert.deepEqual(
    stale,
    [],
    `Remove migrated entries from ALLOWED_MOBILE_CLIENT_IMPORTS so the mobile -> client boundary only shrinks:\n${stale.map(s => `  - ${s}`).join('\n')}`,
  )
})

test('client compatibility shims re-export the exact same bindings as src/shared/', () => {
  const pairs = [
    ['agent-logos.js', clientAgentLogos, sharedAgentLogos],
    ['agent-routes.js', clientAgentRoutes, sharedAgentRoutes],
    ['characters.js', clientCharacters, sharedCharacters],
    ['inbox-text.js', clientInboxText, sharedInboxText],
    ['inks.js', clientInks, sharedInks],
    ['learning-card-model.js', clientLearningCardModel, sharedLearningCardModel],
    ['lru.js', clientLru, sharedLru],
    ['mark-states.js', clientMarkStates, sharedMarkStates],
    ['provider-logo-data.js', clientProviderLogoData, sharedProviderLogoData],
    ['usage-data.js', clientUsageData, sharedUsageData],
  ]
  for (const [name, clientMod, sharedMod] of pairs) {
    assert.deepEqual(Object.keys(clientMod).sort(), Object.keys(sharedMod).sort(), `${name} export names match`)
    for (const key of Object.keys(sharedMod)) {
      assert.strictEqual(clientMod[key], sharedMod[key], `${name} re-exports exact ${key} binding`)
    }
  }
  assert.strictEqual(clientMotionRest.REST_MS, sharedMotionRest.REST_MS)
  assert.equal(typeof clientMotionRest.installMotionRest, 'function')
  assert.equal('installMotionRest' in sharedMotionRest, false)
})

test('AST boundary scanners catch static, re-export, dynamic, and require violations while ignoring comments/strings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-shared-boundaries-'))
  try {
    mkdirSync(join(dir, 'ds-bot', 'src', 'host'), { recursive: true })
    mkdirSync(join(dir, 'ds-bot', 'src', 'shared'), { recursive: true })
    mkdirSync(join(dir, 'ds-bot', 'src', 'client'), { recursive: true })
    mkdirSync(join(dir, 'mobile', 'src'), { recursive: true })

    writeFileSync(join(dir, 'ds-bot', 'src', 'client', 'ui.js'), 'export const x = 1\n')
    writeFileSync(join(dir, 'ds-bot', 'src', 'host', 'ok.js'), `// import '../client/ui.js'\nconst note = "import '../client/ui.js'"\nexport { note }\n`)
    writeFileSync(join(dir, 'ds-bot', 'src', 'host', 'bad.js'), `export async function load() { return import('../client/ui.js') }\n`)
    writeFileSync(join(dir, 'ds-bot', 'src', 'shared', 'bad.js'), `import React from 'react'\nimport { x } from '../client/ui.js'\nconst e = require('electron')\nexport { React, x, e }\n`)
    writeFileSync(join(dir, 'mobile', 'src', 'screen.tsx'), `import { x } from '../../ds-bot/src/client/ui.js'\n// import '../../ds-bot/src/client/commented.js'\nexport const View = () => <div>{x}</div>\n`)

    const hostReport = scanHostClientImports(join(dir, 'ds-bot'))
    assert.equal(hostReport.violations.length, 1)
    assert.equal(hostReport.violations[0].from, 'src/host/bad.js')
    assert.equal(hostReport.violations[0].resolved, 'src/client/ui.js')

    const sharedReport = scanSharedPurity(join(dir, 'ds-bot'))
    assert.equal(sharedReport.violations.length, 3)
    assert.deepEqual(
      sharedReport.violations.map(v => v.spec).sort(),
      ['../client/ui.js', 'electron', 'react'],
    )

    const mobileReport = scanMobileClientImports(dir)
    assert.deepEqual([...mobileReport.importsByTarget.keys()], ['ds-bot/src/client/ui.js'])
    assert.deepEqual(mobileReport.importsByTarget.get('ds-bot/src/client/ui.js'), ['mobile/src/screen.tsx'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
