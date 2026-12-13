// Shared acorn loading/parsing for the architecture guards.
//
// `acorn` is not a dependency of `ds-bot/` itself; it is available in
// `ds-bot/dev/harness/node_modules` (and usually in `app/node_modules`).
// Resolution tries each package root in turn so the guards run under both
// the plugin test harness and the desktop app test runner.
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const LIB_DIR = resolve(import.meta.dirname)
const PLUGIN = resolve(LIB_DIR, '..', '..')
const REPO = resolve(PLUGIN, '..')

let cachedAcorn = null

export function loadAcorn() {
  if (cachedAcorn) return cachedAcorn
  const roots = [
    join(PLUGIN, 'package.json'),
    join(PLUGIN, 'dev', 'harness', 'package.json'),
    join(REPO, 'app', 'package.json'),
  ]
  for (const anchor of roots) {
    try {
      const req = createRequire(anchor)
      cachedAcorn = req('acorn')
      return cachedAcorn
    } catch {
      // try next root
    }
  }
  throw new Error('acorn is required (expected in ds-bot/dev/harness/node_modules or app/node_modules)')
}

// Parse an ES module. Parse failures always throw, and the error carries the
// file name so a broken source file can never silently pass a guard.
export function parseModule(source, file = '<anonymous>') {
  const acorn = loadAcorn()
  try {
    return acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowHashBang: true,
    })
  } catch (error) {
    throw new Error(`failed to parse ${file}: ${error.message}`)
  }
}

// Depth-first walk over every AST node. The visitor may return `false` to
// prune the subtree. `enterFunction: false` stops descent into nested
// function bodies (the walk still visits the function node itself).
export function walkAst(node, visitor, { enterFunction = true } = {}) {
  if (!node || typeof node !== 'object') return
  const stop = visitor(node)
  if (stop === false) return
  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    if (!enterFunction && key === 'body' && (
      node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
    )) {
      continue
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walkAst(item, visitor, { enterFunction })
        }
      }
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      walkAst(value, visitor, { enterFunction })
    }
  }
}

export function unwrapExpr(node) {
  let cur = node
  while (cur && (cur.type === 'ChainExpression' || cur.type === 'ParenthesizedExpression')) {
    cur = cur.expression
  }
  return cur
}
