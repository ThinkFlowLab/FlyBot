// Static AST guard for host ESM import cycles (docs/plans/2026-12-04-architecture-hardening.md, #3140).
//
// Parses `ds-bot/index.js` and `ds-bot/src/host/**/*.{js,mjs}` with acorn, builds the
// static relative `import` / `export ... from` dependency graph, and computes Tarjan
// strongly connected components (SCCs) to enforce zero circular dependencies.
//
// Usage:
//   node scripts/host-cycles.mjs          prints summary and exits 1 if any cycle exists
//   node scripts/host-cycles.mjs --check  same as above (explicit CI check flag)
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_ROOT = resolve(import.meta.dirname, '..')
const JS_EXTENSIONS = ['.js', '.mjs']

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

function loadAcorn(pluginDir = PLUGIN_ROOT) {
  if (cachedAcorn !== null) return cachedAcorn
  const repoRoot = resolve(pluginDir, '..')
  const anchors = [
    join(pluginDir, 'package.json'),
    join(pluginDir, 'dev', 'harness', 'package.json'),
    join(repoRoot, 'app', 'package.json'),
    join(PLUGIN_ROOT, 'package.json'),
    join(PLUGIN_ROOT, 'dev', 'harness', 'package.json'),
    join(resolve(PLUGIN_ROOT, '..'), 'app', 'package.json'),
  ]
  const harness = findHarnessRoot(pluginDir)
  if (harness) anchors.unshift(join(harness, 'package.json'))
  for (const anchor of anchors) {
    if (!existsSync(anchor)) continue
    try {
      const req = createRequire(anchor)
      cachedAcorn = req('acorn')
      return cachedAcorn
    } catch {
      // try next anchor
    }
  }
  throw new Error('host-cycles: could not locate acorn in DSH_HARNESS, dev/harness, or app/node_modules')
}

function isJsModuleFile(name) {
  return JS_EXTENSIONS.some(ext => name.endsWith(ext))
}

function listHostModuleFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listHostModuleFiles(full))
    else if (entry.isFile() && isJsModuleFile(entry.name)) out.push(full)
  }
  return out
}

function toPosixRelative(rootDir, absPath) {
  return relative(rootDir, absPath).replaceAll('\\', '/')
}

function resolveRelativeModule(fromAbs, specifier) {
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
  for (const ext of JS_EXTENSIONS) {
    const withExt = `${base}${ext}`
    if (existsSync(withExt) && statSync(withExt).isFile()) return withExt
  }
  for (const ext of JS_EXTENSIONS) {
    const indexFile = join(base, `index${ext}`)
    if (existsSync(indexFile) && statSync(indexFile).isFile()) return indexFile
  }
  return base
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, visit)
    } else if (child && typeof child.type === 'string') {
      walkAst(child, visit)
    }
  }
}

/**
 * Extract relative ESM import / re-export specifiers from one JS/MJS source string.
 * When `includeDynamic` is true, also includes string-literal `import('./...')` calls.
 * @param {string} source
 * @param {string} [pluginDir]
 * @param {{ includeDynamic?: boolean }} [options]
 * @returns {string[]}
 */
export function extractRelativeImports(source, pluginDir = PLUGIN_ROOT, { includeDynamic = false } = {}) {
  const acorn = loadAcorn(pluginDir)
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
  const specifiers = new Set()
  const add = (spec) => {
    if (typeof spec === 'string' && (spec.startsWith('./') || spec.startsWith('../'))) {
      specifiers.add(spec)
    }
  }
  for (const node of ast.body) {
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportAllDeclaration'
        || (node.type === 'ExportNamedDeclaration' && node.source !== null))
      && node.source?.type === 'Literal'
    ) {
      add(node.source.value)
    }
  }
  if (includeDynamic) {
    walkAst(ast, (node) => {
      if (node.type === 'ImportExpression' && node.source?.type === 'Literal') {
        add(node.source.value)
      }
    })
  }
  return [...specifiers]
}

export function extractStaticRelativeImports(source, pluginDir = PLUGIN_ROOT) {
  return extractRelativeImports(source, pluginDir, { includeDynamic: false })
}

function normalizeAdjacency(graph) {
  const entries = graph instanceof Map ? [...graph.entries()] : Object.entries(graph ?? {})
  const nodeSet = new Set()
  const materialized = new Map()
  for (const [node, targets] of entries) {
    nodeSet.add(node)
    const unique = [...new Set(targets ?? [])].sort((a, b) => a.localeCompare(b))
    materialized.set(node, unique)
    for (const target of unique) nodeSet.add(target)
  }
  const nodes = [...nodeSet].sort((a, b) => a.localeCompare(b))
  const adj = new Map()
  for (const node of nodes) adj.set(node, materialized.get(node) ?? [])
  return { nodes, adj }
}

/**
 * Find one shortest closed cycle starting and ending at `start` within `memberSet`.
 * @param {string} start
 * @param {Set<string>} memberSet
 * @param {Map<string, string[]>} adj
 * @returns {string[]}
 */
function findShortestCyclePath(start, memberSet, adj) {
  const queue = []
  const parent = new Map()
  for (const next of adj.get(start) ?? []) {
    if (!memberSet.has(next)) continue
    if (next === start) return [start, start]
    if (!parent.has(next)) {
      parent.set(next, start)
      queue.push(next)
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    for (const next of adj.get(cur) ?? []) {
      if (!memberSet.has(next)) continue
      if (next === start) {
        const path = [start]
        let step = cur
        while (step !== start) {
          path.push(step)
          step = parent.get(step)
        }
        path.push(start)
        path.reverse()
        return path
      }
      if (!parent.has(next)) {
        parent.set(next, cur)
        queue.push(next)
      }
    }
  }
  return [...memberSet].sort((a, b) => a.localeCompare(b))
}

/**
 * Compute all cyclic strongly connected components via Tarjan's SCC algorithm.
 * Includes both multi-node SCCs (`members.length > 1`) and self-loops (`a -> a`).
 * @param {Map<string, Iterable<string>> | Record<string, Iterable<string>>} graph
 * @returns {{ members: string[], path: string[] }[]}
 */
export function findCycles(graph) {
  const { nodes, adj } = normalizeAdjacency(graph)
  let nextIndex = 0
  const index = new Map()
  const lowlink = new Map()
  const stack = []
  const onStack = new Set()
  const cycles = []

  function strongConnect(v) {
    index.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)

    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), index.get(w)))
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const scc = []
      let w
      do {
        w = stack.pop()
        onStack.delete(w)
        scc.push(w)
      } while (w !== v)

      scc.sort((a, b) => a.localeCompare(b))
      const isSelfLoop = scc.length === 1 && (adj.get(scc[0]) ?? []).includes(scc[0])
      if (scc.length > 1 || isSelfLoop) {
        const memberSet = new Set(scc)
        cycles.push({
          members: scc,
          path: findShortestCyclePath(scc[0], memberSet, adj),
        })
      }
    }
  }

  for (const node of nodes) {
    if (!index.has(node)) strongConnect(node)
  }

  cycles.sort((a, b) => a.members[0].localeCompare(b.members[0]))
  return cycles
}

/**
 * Scan `index.js` and all `.js`/`.mjs` files under `src/host/` in `pluginDir`
 * (plus any relative in-repo modules reachable from them, so indirect cycles
 * through `src/shared/` or sibling files cannot slip past the guard).
 * @param {string} [pluginDir]
 */
export function scanHostCycles(pluginDir = PLUGIN_ROOT) {
  const rootDir = resolve(pluginDir)
  const entryFiles = []
  const indexFile = join(rootDir, 'index.js')
  if (existsSync(indexFile)) entryFiles.push(indexFile)
  entryFiles.push(...listHostModuleFiles(join(rootDir, 'src', 'host')))

  const graph = new Map()
  const queue = [...new Set(entryFiles)].sort((a, b) => a.localeCompare(b))
  const seen = new Set(queue)
  let edgeCount = 0

  for (let i = 0; i < queue.length; i += 1) {
    const abs = queue[i]
    const rel = toPosixRelative(rootDir, abs)
    const source = readFileSync(abs, 'utf8')
    const specifiers = extractStaticRelativeImports(source, rootDir)
    const targets = []
    for (const spec of specifiers) {
      const targetAbs = resolveRelativeModule(abs, spec)
      if (!existsSync(targetAbs) || !statSync(targetAbs).isFile()) continue
      const targetRel = toPosixRelative(rootDir, targetAbs)
      // Stay inside the scanned plugin root (skip parent-dir escapes or node_modules).
      if (targetRel.startsWith('../') || targetRel.startsWith('node_modules/') || targetRel.includes('/node_modules/')) {
        continue
      }
      targets.push(targetRel)
      if (!seen.has(targetAbs) && isJsModuleFile(targetAbs)) {
        seen.add(targetAbs)
        queue.push(targetAbs)
      }
    }
    const uniqueTargets = [...new Set(targets)].sort((a, b) => a.localeCompare(b))
    graph.set(rel, uniqueTargets)
    edgeCount += uniqueTargets.length
  }

  const cycles = findCycles(graph)
  return {
    files: [...graph.keys()].sort((a, b) => a.localeCompare(b)),
    edgeCount,
    graph,
    cycles,
  }
}

export function scanModuleCycles({
  roots,
  baseDir = resolve(PLUGIN_ROOT, '..'),
  pluginDir = PLUGIN_ROOT,
  includeDynamic = false,
} = {}) {
  const rootDir = resolve(baseDir)
  const entryFiles = []
  for (const dir of roots ?? []) {
    const abs = resolve(dir)
    if (!existsSync(abs)) continue
    if (statSync(abs).isFile()) {
      if (isJsModuleFile(abs)) entryFiles.push(abs)
    } else {
      entryFiles.push(...listHostModuleFiles(abs))
    }
  }

  const graph = new Map()
  const queue = [...new Set(entryFiles)].sort((a, b) => a.localeCompare(b))
  const seen = new Set(queue)
  let edgeCount = 0

  for (let i = 0; i < queue.length; i += 1) {
    const abs = queue[i]
    const rel = toPosixRelative(rootDir, abs)
    const source = readFileSync(abs, 'utf8')
    const specifiers = extractRelativeImports(source, pluginDir, { includeDynamic })
    const targets = []
    for (const spec of specifiers) {
      const targetAbs = resolveRelativeModule(abs, spec)
      if (!existsSync(targetAbs) || !statSync(targetAbs).isFile()) continue
      const targetRel = toPosixRelative(rootDir, targetAbs)
      if (targetRel.startsWith('../') || targetRel.startsWith('node_modules/') || targetRel.includes('/node_modules/')) {
        continue
      }
      targets.push(targetRel)
      if (!seen.has(targetAbs) && isJsModuleFile(targetAbs)) {
        seen.add(targetAbs)
        queue.push(targetAbs)
      }
    }
    const uniqueTargets = [...new Set(targets)].sort((a, b) => a.localeCompare(b))
    graph.set(rel, uniqueTargets)
    edgeCount += uniqueTargets.length
  }

  const cycles = findCycles(graph)
  return {
    files: [...graph.keys()].sort((a, b) => a.localeCompare(b)),
    edgeCount,
    graph,
    cycles,
  }
}

export function formatCycle(cycle) {
  const pathText = cycle.path.join(' -> ')
  if (cycle.members.length <= cycle.path.length - 1) return pathText
  return `${pathText} (SCC of ${cycle.members.length} modules: ${cycle.members.join(', ')})`
}

function main() {
  const report = scanHostCycles()
  if (report.cycles.length === 0) {
    console.log(`host-cycles: ${report.files.length} files, ${report.edgeCount} static edges, 0 cycles`)
    return
  }
  console.error(`host-cycles: found ${report.cycles.length} circular dependency SCC(s) across ${report.files.length} files:`)
  for (const cycle of report.cycles) {
    console.error(`  - ${formatCycle(cycle)}`)
  }
  process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
