// Static AST guard for the host `rt` service-locator contract (docs/plans/2026-12-04-architecture-hardening.md).
//
// Scans `ds-bot/index.js` and `ds-bot/src/host/**/*.js` with acorn to enforce:
//   1. Every `rt.<member>` read has a host provider or is registered as an external/test hook.
//   2. Multi-provider `rt.<member>` overwrites only shrink against `test/rt-contract-baseline.json`.
//   3. No stale entries remain in `externalHooks`.
//
// Usage:
//   node scripts/rt-contract.mjs               prints summary & any contract drift
//   node scripts/rt-contract.mjs --check       exits 1 if any invariant fails
//   node scripts/rt-contract.mjs --write       ratchets baseline down and updates src/host/rt-types.d.ts
//   node scripts/rt-contract.mjs --write-types regenerates src/host/rt-types.d.ts only
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(import.meta.dirname, '..')
export const BASELINE_PATH = join(PLUGIN_ROOT, 'test', 'rt-contract-baseline.json')
export const TYPES_PATH = join(PLUGIN_ROOT, 'src', 'host', 'rt-types.d.ts')

let cachedParsers = null

function findHarnessRoot(pluginDir = PLUGIN_ROOT) {
  const candidates = [
    process.env.DSH_HARNESS,
    join(pluginDir, 'dev', 'harness'),
    join(pluginDir, '..', 'deepseek-harness'),
  ]
  try {
    const common = execFileSync('git', ['-C', pluginDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
    candidates.push(join(dirname(common), 'deepseek-harness'))
  } catch {}
  return candidates.find(dir => dir && existsSync(join(dir, 'node_modules', 'acorn', 'package.json')))
}

function loadParsers(pluginDir = PLUGIN_ROOT) {
  if (cachedParsers !== null) return cachedParsers
  const harness = findHarnessRoot(pluginDir)
  if (!harness) {
    throw new Error('rt-contract: could not locate acorn in DSH_HARNESS or dev/harness; run `npm run harness` first')
  }
  const req = createRequire(join(harness, 'package.json'))
  cachedParsers = { acorn: req('acorn'), walk: req('acorn-walk') }
  return cachedParsers
}

function listJsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

function propKeyNames(prop) {
  if (!prop || prop.type !== 'Property') return null
  if (!prop.computed) {
    if (prop.key?.type === 'Identifier') return [prop.key.name]
    if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return [prop.key.value]
    return null
  }
  return extractStaticStringKeys(prop.key)
}

function extractStaticStringKeys(expr) {
  if (!expr) return null
  if (expr.type === 'Literal' && typeof expr.value === 'string') return [expr.value]
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    const cooked = expr.quasis[0]?.value?.cooked
    return typeof cooked === 'string' ? [cooked] : null
  }
  if (expr.type === 'ConditionalExpression') {
    const left = extractStaticStringKeys(expr.consequent)
    const right = extractStaticStringKeys(expr.alternate)
    if (left === null || right === null) return null
    return [...left, ...right]
  }
  if (expr.type === 'LogicalExpression' && (expr.operator === '||' || expr.operator === '??')) {
    const left = extractStaticStringKeys(expr.left)
    const right = extractStaticStringKeys(expr.right)
    if (left === null || right === null) return null
    return [...left, ...right]
  }
  return null
}

function isNullishLiteral(expr) {
  return (expr?.type === 'Literal' && expr.value === null)
    || (expr?.type === 'Identifier' && expr.name === 'undefined')
}

function locString(relPath, node) {
  const line = node?.loc?.start?.line
  return Number.isInteger(line) ? `${relPath}:${line}` : relPath
}

function collectObjectKeys(expr, out, dynamicAccesses, relPath, contextLabel) {
  if (!expr || isNullishLiteral(expr)) return
  if (expr.type === 'ObjectExpression') {
    for (const prop of expr.properties) {
      if (prop.type === 'Property') {
        const names = propKeyNames(prop)
        if (names !== null) {
          for (const name of names) out.add(name)
        } else {
          dynamicAccesses.push(`${locString(relPath, prop)}: dynamic property key in ${contextLabel}`)
        }
      } else if (prop.type === 'SpreadElement') {
        collectObjectKeys(prop.argument, out, dynamicAccesses, relPath, `${contextLabel} spread`)
      }
    }
    return
  }
  if (expr.type === 'ConditionalExpression') {
    collectObjectKeys(expr.consequent, out, dynamicAccesses, relPath, contextLabel)
    collectObjectKeys(expr.alternate, out, dynamicAccesses, relPath, contextLabel)
    return
  }
  if (expr.type === 'LogicalExpression') {
    if (expr.operator === '&&') {
      collectObjectKeys(expr.right, out, dynamicAccesses, relPath, contextLabel)
    } else {
      collectObjectKeys(expr.left, out, dynamicAccesses, relPath, contextLabel)
      collectObjectKeys(expr.right, out, dynamicAccesses, relPath, contextLabel)
    }
    return
  }
  dynamicAccesses.push(`${locString(relPath, expr)}: non-static ${expr.type} in ${contextLabel}`)
}

function addSet(map, key, value) {
  let set = map.get(key)
  if (set === undefined) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.hasOwn(obj, key)
}

function scanRtObjectPattern(pattern, consumed, dynamicAccesses, relPath) {
  for (const prop of pattern.properties) {
    if (prop.type === 'RestElement') {
      dynamicAccesses.push(`${locString(relPath, prop)}: rest destructuring on rt`)
      continue
    }
    const names = propKeyNames(prop)
    if (names !== null) {
      for (const name of names) consumed.add(name)
    } else {
      dynamicAccesses.push(`${locString(relPath, prop)}: dynamic destructuring key on rt`)
    }
  }
}

/**
 * Extract all `rt.*` provided and consumed member names from one source string.
 * Fails closed on dynamic `rt[expr]` accesses, non-static `Object.assign(rt, expr)`,
 * `Object.defineProperty(rt, expr, ...)`, `Object.defineProperties(rt, expr)`,
 * `Reflect.*(rt, ...)`, destructuring rest/dynamic keys (declaration or assignment),
 * and whole-object copies (`{ ...rt }`, `Object.assign(target, rt)`).
 * @param {string} relPath - POSIX path relative to `ds-bot/` (e.g. `src/host/store.js`).
 * @param {string} source
 * @param {string} [pluginDir]
 */
export function scanSourceRtUsage(relPath, source, pluginDir = PLUGIN_ROOT) {
  const { acorn, walk } = loadParsers(pluginDir)
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true })
  const provided = new Set()
  const consumed = new Set()
  const dynamicAccesses = []

  walk.ancestor(ast, {
    VariableDeclarator(node) {
      if (relPath === 'index.js' && node.id?.type === 'Identifier' && node.id.name === 'rt' && node.init?.type === 'ObjectExpression') {
        collectObjectKeys(node.init, provided, dynamicAccesses, relPath, 'const rt = {...}')
      }
      if (node.id?.type === 'ObjectPattern' && node.init?.type === 'Identifier' && node.init.name === 'rt') {
        scanRtObjectPattern(node.id, consumed, dynamicAccesses, relPath)
      }
    },
    AssignmentExpression(node) {
      if (node.left?.type === 'ObjectPattern' && node.right?.type === 'Identifier' && node.right.name === 'rt') {
        scanRtObjectPattern(node.left, consumed, dynamicAccesses, relPath)
        return
      }
      if (node.left?.type !== 'MemberExpression' || node.left.object?.type !== 'Identifier' || node.left.object.name !== 'rt') return
      if (!node.left.computed) {
        if (node.left.property?.type === 'Identifier') provided.add(node.left.property.name)
        return
      }
      const keys = extractStaticStringKeys(node.left.property)
      if (keys !== null) {
        for (const key of keys) provided.add(key)
      } else {
        dynamicAccesses.push(`${locString(relPath, node.left)}: dynamic computed write on rt`)
      }
    },
    ObjectExpression(node) {
      for (const prop of node.properties) {
        if (prop.type === 'SpreadElement' && prop.argument?.type === 'Identifier' && prop.argument.name === 'rt') {
          dynamicAccesses.push(`${locString(relPath, prop)}: whole-object spread copy of rt`)
        }
      }
    },
    CallExpression(node) {
      if (node.callee?.type !== 'MemberExpression' || node.callee.computed) return
      const objName = node.callee.object?.type === 'Identifier' ? node.callee.object.name : null
      const method = node.callee.property?.type === 'Identifier' ? node.callee.property.name : null
      const target = node.arguments[0]

      if (objName === 'Object' && method === 'assign') {
        for (const arg of node.arguments.slice(1)) {
          if (arg?.type === 'Identifier' && arg.name === 'rt') {
            dynamicAccesses.push(`${locString(relPath, arg)}: whole-object Object.assign copy from rt`)
          }
        }
      }

      if (target?.type !== 'Identifier' || target.name !== 'rt') return

      if (objName === 'Object') {
        if (method === 'assign') {
          for (const arg of node.arguments.slice(1)) {
            if (arg?.type === 'Identifier' && arg.name === 'rt') continue
            collectObjectKeys(arg, provided, dynamicAccesses, relPath, 'Object.assign(rt, ...)')
          }
        } else if (method === 'defineProperty') {
          const keys = extractStaticStringKeys(node.arguments[1])
          if (keys !== null) {
            for (const key of keys) provided.add(key)
          } else {
            dynamicAccesses.push(`${locString(relPath, node)}: dynamic key in Object.defineProperty(rt, ...)`)
          }
        } else if (method === 'defineProperties') {
          collectObjectKeys(node.arguments[1], provided, dynamicAccesses, relPath, 'Object.defineProperties(rt, ...)')
        } else if (method === 'getOwnPropertyDescriptor') {
          const keys = extractStaticStringKeys(node.arguments[1])
          if (keys !== null) {
            for (const key of keys) consumed.add(key)
          } else {
            dynamicAccesses.push(`${locString(relPath, node)}: dynamic key in Object.getOwnPropertyDescriptor(rt, ...)`)
          }
        }
      } else if (objName === 'Reflect') {
        if (method === 'get' || method === 'has' || method === 'getOwnPropertyDescriptor' || method === 'deleteProperty') {
          const keys = extractStaticStringKeys(node.arguments[1])
          if (keys !== null) {
            for (const key of keys) consumed.add(key)
          } else {
            dynamicAccesses.push(`${locString(relPath, node)}: dynamic key in Reflect.${method}(rt, ...)`)
          }
        } else if (method === 'set' || method === 'defineProperty') {
          const keys = extractStaticStringKeys(node.arguments[1])
          if (keys !== null) {
            for (const key of keys) provided.add(key)
          } else {
            dynamicAccesses.push(`${locString(relPath, node)}: dynamic key in Reflect.${method}(rt, ...)`)
          }
        } else {
          dynamicAccesses.push(`${locString(relPath, node)}: unsupported Reflect.${method ?? '?'}(rt, ...) access`)
        }
      }
    },
    MemberExpression(node, ancestors) {
      if (node.object?.type !== 'Identifier' || node.object.name !== 'rt') return
      const parent = ancestors[ancestors.length - 2]
      // Plain `rt.x = ...` or `rt[k] = ...` is a write; compound assignments (`+=`, `??=`) also read.
      if (parent?.type === 'AssignmentExpression' && parent.left === node && parent.operator === '=') return
      if (!node.computed) {
        if (node.property?.type === 'Identifier') consumed.add(node.property.name)
        return
      }
      const keys = extractStaticStringKeys(node.property)
      if (keys !== null) {
        for (const key of keys) consumed.add(key)
      } else {
        dynamicAccesses.push(`${locString(relPath, node)}: dynamic computed read on rt`)
      }
    },
  })

  return { provided, consumed, dynamicAccesses }
}

function toSortedObject(map) {
  const out = Object.create(null)
  for (const key of [...map.keys()].sort((a, b) => a.localeCompare(b))) {
    out[key] = [...map.get(key)].sort((a, b) => a.localeCompare(b))
  }
  return out
}

export function scanRtContract(pluginDir = PLUGIN_ROOT) {
  const files = [join(pluginDir, 'index.js'), ...listJsFiles(join(pluginDir, 'src', 'host'))]
    .map(abs => ({ abs, rel: relative(pluginDir, abs).replaceAll('\\', '/') }))
    .sort((a, b) => a.rel.localeCompare(b.rel))

  const providesMap = new Map()
  const consumesMap = new Map()
  const dynamicAccesses = []

  for (const { abs, rel } of files) {
    const { provided, consumed, dynamicAccesses: fileDynamic } = scanSourceRtUsage(rel, readFileSync(abs, 'utf8'), pluginDir)
    for (const key of provided) addSet(providesMap, key, rel)
    for (const key of consumed) addSet(consumesMap, key, rel)
    dynamicAccesses.push(...fileDynamic)
  }

  const provides = toSortedObject(providesMap)
  const consumes = toSortedObject(consumesMap)
  const overwrites = Object.create(null)
  for (const [key, owners] of Object.entries(provides)) {
    if (owners.length > 1) overwrites[key] = owners
  }
  const unprovided = Object.create(null)
  for (const [key, readers] of Object.entries(consumes)) {
    if (!hasOwn(provides, key)) unprovided[key] = readers
  }

  return {
    files: files.map(f => f.rel),
    provides,
    consumes,
    overwrites,
    unprovided,
    dynamicAccesses: dynamicAccesses.sort((a, b) => a.localeCompare(b)),
  }
}

export function readBaseline(baselinePath = BASELINE_PATH) {
  return JSON.parse(readFileSync(baselinePath, 'utf8'))
}

/**
 * Evaluate the live AST scan against the committed baseline.
 * Returns arrays of actionable violation messages per invariant.
 */
export function evaluateRtContract(scan, baseline) {
  const externalHooks = baseline?.externalHooks ?? Object.create(null)
  const baselineOverwrites = baseline?.overwrites ?? Object.create(null)
  const provides = scan.provides ?? Object.create(null)
  const consumes = scan.consumes ?? Object.create(null)
  const overwrites = scan.overwrites ?? Object.create(null)
  const unprovided = scan.unprovided ?? Object.create(null)

  const dynamicAccesses = [...(scan.dynamicAccesses ?? [])].sort((a, b) => a.localeCompare(b))

  const danglingReads = []
  for (const [key, readers] of Object.entries(unprovided)) {
    if (!hasOwn(externalHooks, key)) {
      danglingReads.push(`rt.${key} has no provider in src/host/ (read in: ${readers.join(', ')})`)
    }
  }

  const staleExternalHooks = []
  for (const key of Object.keys(externalHooks).sort((a, b) => a.localeCompare(b))) {
    if (hasOwn(provides, key)) {
      staleExternalHooks.push(`rt.${key} is now provided by ${provides[key].join(', ')}; remove it from externalHooks`)
    } else if (!hasOwn(consumes, key)) {
      staleExternalHooks.push(`rt.${key} is listed in externalHooks but never read in src/host/; remove it`)
    }
  }

  const newOverwrites = []
  const resolvedOverwrites = []
  for (const key of new Set([...Object.keys(overwrites), ...Object.keys(baselineOverwrites)])) {
    const liveOwners = hasOwn(overwrites, key) ? overwrites[key] : []
    const allowedOwners = hasOwn(baselineOverwrites, key) ? baselineOverwrites[key] : []
    if (liveOwners.length === 0) {
      resolvedOverwrites.push(`rt.${key} is no longer overwritten; run \`node scripts/rt-contract.mjs --write\` to tighten baseline`)
      continue
    }
    const extra = liveOwners.filter(owner => !allowedOwners.includes(owner))
    if (allowedOwners.length === 0) {
      newOverwrites.push(`rt.${key} has multiple providers (${liveOwners.join(', ')}); do not add new rt overwrites`)
    } else if (extra.length > 0) {
      newOverwrites.push(`rt.${key} gained new provider(s) (${extra.join(', ')}); allowed baseline: ${allowedOwners.join(', ')}`)
    } else if (liveOwners.length < allowedOwners.length) {
      resolvedOverwrites.push(`rt.${key} reduced providers (${allowedOwners.join(', ')} -> ${liveOwners.join(', ')}); run \`node scripts/rt-contract.mjs --write\``)
    }
  }

  return {
    dynamicAccesses,
    danglingReads: danglingReads.sort((a, b) => a.localeCompare(b)),
    staleExternalHooks: staleExternalHooks.sort((a, b) => a.localeCompare(b)),
    newOverwrites: newOverwrites.sort((a, b) => a.localeCompare(b)),
    resolvedOverwrites: resolvedOverwrites.sort((a, b) => a.localeCompare(b)),
  }
}

export function loweredBaseline(baseline, scan) {
  const srcOverwrites = baseline?.overwrites ?? Object.create(null)
  const srcExternal = baseline?.externalHooks ?? Object.create(null)
  const provides = scan.provides ?? Object.create(null)
  const consumes = scan.consumes ?? Object.create(null)
  const overwrites = scan.overwrites ?? Object.create(null)

  const nextOverwrites = Object.create(null)
  for (const key of Object.keys(srcOverwrites).sort((a, b) => a.localeCompare(b))) {
    if (!hasOwn(overwrites, key)) continue
    const live = overwrites[key]
    const allowed = Array.isArray(srcOverwrites[key]) ? srcOverwrites[key] : []
    const kept = live.filter(owner => allowed.includes(owner))
    if (kept.length > 1) nextOverwrites[key] = kept
  }
  const nextExternal = Object.create(null)
  for (const key of Object.keys(srcExternal).sort((a, b) => a.localeCompare(b))) {
    if (!hasOwn(provides, key) && hasOwn(consumes, key)) {
      nextExternal[key] = srcExternal[key]
    }
  }
  return {
    ...baseline,
    overwrites: nextOverwrites,
    externalHooks: nextExternal,
  }
}

function formatTsKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key)
}

export function generateRtTypes(scan, baseline) {
  const externalHooks = baseline?.externalHooks ?? Object.create(null)
  const provides = scan.provides ?? Object.create(null)
  const lines = [
    '// Generated by `node scripts/rt-contract.mjs --write-types`. Do not hand-edit.',
    '// Canonical ownership map for the host `rt` service-locator surface (#3140).',
    '',
    'export interface HostRuntime {',
  ]
  for (const key of Object.keys(provides).sort((a, b) => a.localeCompare(b))) {
    const owners = provides[key]
    const tag = owners.length > 1
      ? `@owner ${owners.join(', ')} (legacy overwrite)`
      : `@owner ${owners[0]}`
    lines.push(`  /** ${tag} */`)
    lines.push(`  ${formatTsKey(key)}: any`)
  }
  const externalKeys = Object.keys(externalHooks).sort((a, b) => a.localeCompare(b))
  if (externalKeys.length > 0) {
    lines.push('')
    lines.push('  // Documented external / host / test injection seams')
    for (const key of externalKeys) {
      const note = String(externalHooks[key] ?? '').replaceAll('*/', '* /')
      lines.push(`  /** @externalHook ${note} */`)
      lines.push(`  ${formatTsKey(key)}?: any`)
    }
  }
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

export function isRtTypesFresh(scan, baseline, typesPath = TYPES_PATH) {
  if (!existsSync(typesPath)) return false
  return readFileSync(typesPath, 'utf8').replaceAll('\r\n', '\n') === generateRtTypes(scan, baseline)
}

function main() {
  const args = new Set(process.argv.slice(2))
  const scan = scanRtContract()
  const baseline = existsSync(BASELINE_PATH) ? readBaseline() : { overwrites: {}, externalHooks: {} }

  if (args.has('--write')) {
    const next = loweredBaseline(baseline, scan)
    writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`)
    writeFileSync(TYPES_PATH, generateRtTypes(scan, next))
    console.log(`rt-contract: updated ${relative(PLUGIN_ROOT, BASELINE_PATH)} and ${relative(PLUGIN_ROOT, TYPES_PATH)} (${Object.keys(scan.provides).length} members, ${Object.keys(next.overwrites).length} overwrites, ${Object.keys(next.externalHooks).length} external hooks)`)
    return
  }

  if (args.has('--write-types')) {
    writeFileSync(TYPES_PATH, generateRtTypes(scan, baseline))
    console.log(`rt-contract: wrote ${relative(PLUGIN_ROOT, TYPES_PATH)} (${Object.keys(scan.provides).length} members)`)
    return
  }

  const report = evaluateRtContract(scan, baseline)
  const staleTypes = isRtTypesFresh(scan, baseline)
    ? []
    : [`${relative(PLUGIN_ROOT, TYPES_PATH)} is out of date; run \`node scripts/rt-contract.mjs --write-types\``]
  const problems = [
    ...report.dynamicAccesses,
    ...report.danglingReads,
    ...report.staleExternalHooks,
    ...report.newOverwrites,
    ...report.resolvedOverwrites,
    ...staleTypes,
  ]

  console.log(`rt-contract: ${scan.files.length} files, ${Object.keys(scan.provides).length} provided members, ${Object.keys(scan.consumes).length} consumed, ${Object.keys(scan.overwrites).length} overwrites, ${Object.keys(scan.unprovided).length} external hooks`)
  for (const line of problems) console.log(`  - ${line}`)
  if (args.has('--check') && problems.length > 0) process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
