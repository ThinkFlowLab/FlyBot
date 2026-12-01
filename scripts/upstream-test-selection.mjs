#!/usr/bin/env node
// The vendored upstream tree (runtime/ds-bot-upstream/) is upstream's `ds-bot/` package plus
// the files its suite reaches, taken path by path and pinned in
// runtime/ds-bot-upstream.pin.json. Upstream's own `npm test` is the glob `test/*.test.js`.
//
// One of those files cannot run from the vendored copy: test/ci-workflows.test.js reads the
// upstream *repository* root (.github/workflows/*.yml, CHANGELOG.md, mobile/src/*), which FlyBot
// does not take and should not take. It tests upstream's release pipeline, not the Bot runtime.
// That one file is excluded below, versioned in scripts/upstream-test-exclusions.json.
//
// Nothing else is excluded, and this script is what keeps that true:
//   - an excluded file that no longer exists is stale -> fail
//   - a selected test that reaches a file the pin does not vendor -> fail
//     (vendor it, or exclude it here with a reason; do not widen a glob)
//   - upstream's `test` script changing shape -> fail (the CI step replicates its flags)
//
//   node scripts/upstream-test-selection.mjs           # run the guards, print the counts
//   node scripts/upstream-test-selection.mjs --list    # same, then print the selected files
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const VENDOR = join(ROOT, 'runtime', 'ds-bot-upstream')
const DSBOT = join(VENDOR, 'ds-bot')
const PIN_PATH = join(ROOT, 'runtime', 'ds-bot-upstream.pin.json')
const EXCLUSIONS_PATH = join(ROOT, 'scripts', 'upstream-test-exclusions.json')

// The `test` script this CI step stands in for, minus its glob. Kept here so a flag change
// upstream cannot silently weaken the run.
const EXPECTED_TEST_SCRIPT = 'node --import ./test/harness-resolve.mjs --test --test-timeout=120000 --test-force-exit "test/*.test.js"'

const problems = []
const fail = (message) => problems.push(message)
const rel = (file) => relative(ROOT, file).split(sep).join('/')

const pin = JSON.parse(readFileSync(PIN_PATH, 'utf8'))
const pinned = Object.keys(pin.paths ?? {})
const isPinned = (upstreamPath) => pinned.some(path => upstreamPath === path || upstreamPath.startsWith(`${path}/`))
const vendored = (file) => {
  const upstreamPath = relative(VENDOR, file).split(sep).join('/')
  return !upstreamPath.startsWith('..') && isPinned(upstreamPath)
}

// Upstream's glob is `test/*.test.js`: one directory, no subdirectories.
const allTests = readdirSync(join(DSBOT, 'test'))
  .filter(name => name.endsWith('.test.js') && statSync(join(DSBOT, 'test', name)).isFile())
  .sort()
  .map(name => `test/${name}`)

const exclusionDoc = JSON.parse(readFileSync(EXCLUSIONS_PATH, 'utf8'))
const exclusions = exclusionDoc.exclude ?? {}
for (const [path, reason] of Object.entries(exclusions)) {
  if (typeof reason !== 'string' || reason.trim() === '') fail(`exclusion ${path} has no reason`)
  if (!allTests.includes(path)) fail(`exclusion ${path} is not a test file any more; drop it from ${rel(EXCLUSIONS_PATH)}`)
}
const selected = allTests.filter(path => !(path in exclusions))

const testScript = JSON.parse(readFileSync(join(DSBOT, 'package.json'), 'utf8')).scripts?.test
if (testScript !== EXPECTED_TEST_SCRIPT) {
  fail(`ds-bot/package.json test script is ${JSON.stringify(testScript)}, expected ${JSON.stringify(EXPECTED_TEST_SCRIPT)}; update the CI step and EXPECTED_TEST_SCRIPT together`)
}

const candidates = (base) => [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.json`, join(base, 'index.js'), join(base, 'index.mjs')]
const resolveSpecifier = (from, specifier) => candidates(resolve(dirname(from), specifier)).find(candidate => existsSync(candidate) && statSync(candidate).isFile())

// Tests also build fixture sources in strings and template literals (`contents: "export { X } from
// './src/x.js'"`), so a regular expression over the file text reports imports that are not there.
// Static imports are therefore read from the parser itself (vm.SourceTextModule, run in a child
// process so this file needs no flag), and only `import('...')` calls, which the parser does not
// list, are matched by text - on lines whose prefix holds no quote, so a fixture string is skipped.
const PARSE = `
const vm = require('node:vm')
const fs = require('node:fs')
const files = JSON.parse(fs.readFileSync(0, 'utf8'))
const out = {}
for (const file of files) {
  try {
    out[file] = new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { identifier: file }).dependencySpecifiers
  } catch (error) {
    out[file] = { error: String(error && error.message ? error.message : error) }
  }
}
process.stdout.write(JSON.stringify(out))
`
const parse = (files) => {
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '-e', PARSE], {
    input: JSON.stringify(files),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) fail(`could not parse the selected tests: ${result.stderr.trim() || result.status}`)
  return result.status === 0 ? JSON.parse(result.stdout) : {}
}

const DYNAMIC = /(?:^|[^.\w$])import\s*\(\s*(['"])([^'"\n]+)\1/g
const dynamicSpecifiers = (source) => {
  const found = []
  for (const line of source.split('\n')) {
    for (const match of line.matchAll(DYNAMIC)) {
      const prefix = line.slice(0, match.index)
      if (!prefix.includes("'") && !prefix.includes('"') && !prefix.includes('`')) found.push(match[2])
    }
  }
  return found
}

const seen = new Set()
let resolvedSpecifiers = 0
const pending = []
const visit = (file, specifiers) => {
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.')) continue
    resolvedSpecifiers += 1
    const target = resolveSpecifier(file, specifier)
    if (target === undefined) {
      fail(`${rel(file)} imports ${specifier}, which does not exist in the vendored tree`)
      continue
    }
    if (!vendored(target)) {
      fail(`${rel(file)} imports ${specifier} (${rel(target)}), which is outside the pin; vendor it in runtime/ds-bot-upstream.pin.json or exclude the test`)
      continue
    }
    if (!seen.has(target)) pending.push(target)
  }
}

// Only JavaScript is parsed. A pinned file of another type (.json data, TypeScript source that a
// test reads as text) is walked no further: its own presence in the pin is already proven above.
const isJavaScript = (file) => /\.(?:js|mjs|cjs)$/.test(file)

for (const path of selected) pending.push(join(DSBOT, path))
while (pending.length > 0) {
  const batch = pending.splice(0).filter(file => !seen.has(file))
  for (const file of batch) seen.add(file)
  const parsed = parse(batch.filter(isJavaScript))
  for (const file of batch) {
    const specifiers = parsed[file]
    if (specifiers === undefined) continue
    if (!Array.isArray(specifiers)) {
      fail(`${rel(file)} could not be parsed: ${specifiers.error}`)
      continue
    }
    visit(file, [...specifiers, ...dynamicSpecifiers(readFileSync(file, 'utf8'))])
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`upstream-test-selection: ${problem}`)
  process.exit(1)
}

console.error(`upstream-test-selection: running ${selected.length} of ${allTests.length} (${Object.keys(exclusions).length} excluded), ${resolvedSpecifiers} relative imports inside the pin`)
for (const [path, reason] of Object.entries(exclusions)) console.error(`upstream-test-selection: excluded ${path} - ${reason}`)

if (process.argv.includes('--list')) for (const path of selected) console.log(path)
