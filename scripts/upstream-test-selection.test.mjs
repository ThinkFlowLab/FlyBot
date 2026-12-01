// Guards for scripts/upstream-test-selection.mjs, the file list the upstream suite job runs.
//
// The real vendored tree must pass, and each guard must fail on a tree that breaks it: an
// exclusion that no longer names a test, a selected test reaching outside the pin, and
// upstream's `test` script changing shape. The regression cases run on small fixtures built
// from the same script, so they stay fast and do not touch the vendored tree.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'upstream-test-selection.mjs')
const DSBOT = join(ROOT, 'runtime', 'ds-bot-upstream', 'ds-bot')
const TEST_SCRIPT = 'node --import ./test/harness-resolve.mjs --test --test-timeout=120000 --test-force-exit "test/*.test.js"'

const run = (script, cwd, args = []) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })

const upstreamTests = () => readdirSync(join(DSBOT, 'test')).filter(name => name.endsWith('.test.js')).sort()

test('the vendored tree passes: one excluded test, the rest selected', () => {
  const all = upstreamTests()
  const { exclude } = JSON.parse(readFileSync(join(ROOT, 'scripts', 'upstream-test-exclusions.json'), 'utf8'))
  const excluded = Object.keys(exclude ?? {})
  const result = run(SCRIPT, ROOT)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, new RegExp(`running ${all.length - excluded.length} of ${all.length} \\(${excluded.length} excluded\\)`))
  // The walk reports how many relative imports it followed: a scanner that stopped seeing the
  // vendored tree would still print the counts above, so pin this down as well.
  const followed = Number(/ (\d+) relative imports inside the pin/.exec(result.stderr)?.[1])
  assert.ok(followed > 1000, `expected the walk to follow thousands of imports, saw ${followed}`)
  for (const path of excluded) assert.match(result.stderr, new RegExp(`excluded ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} - `))
})

test('--list prints exactly the tests the run would use, minus the exclusions', () => {
  const { exclude } = JSON.parse(readFileSync(join(ROOT, 'scripts', 'upstream-test-exclusions.json'), 'utf8'))
  const result = run(SCRIPT, ROOT, ['--list'])
  assert.equal(result.status, 0, result.stderr)
  const listed = result.stdout.split('\n').filter(Boolean)
  const expected = upstreamTests().map(name => `test/${name}`).filter(path => !(path in exclude))
  assert.deepEqual(listed, expected)
  for (const path of listed) assert.match(path, /^test\/[^/]+\.test\.js$/)
})

test('the excluded test is the release-pipeline one, and it never reaches the run', () => {
  const { exclude } = JSON.parse(readFileSync(join(ROOT, 'scripts', 'upstream-test-exclusions.json'), 'utf8'))
  assert.deepEqual(Object.keys(exclude), ['test/ci-workflows.test.js'])
  const listed = run(SCRIPT, ROOT, ['--list']).stdout
  assert.ok(!listed.includes('ci-workflows.test.js'))
})

// --- fixtures -----------------------------------------------------------------------------

const fixture = ({ tests, pin, exclude = {}, testScript = TEST_SCRIPT, files = {} }) => {
  const root = mkdtempSync(join(tmpdir(), 'upstream-test-selection-'))
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  write('scripts/upstream-test-selection.mjs', readFileSync(SCRIPT))
  write('scripts/upstream-test-exclusions.json', `${JSON.stringify({ exclude }, null, 2)}\n`)
  write('runtime/ds-bot-upstream.pin.json', `${JSON.stringify({ tag: 'v0.0.0-fixture', paths: pin }, null, 2)}\n`)
  write('runtime/ds-bot-upstream/ds-bot/package.json', `${JSON.stringify({ name: 'fixture', scripts: { test: testScript } })}\n`)
  for (const [name, source] of Object.entries(tests)) write(`runtime/ds-bot-upstream/ds-bot/test/${name}`, source)
  for (const [path, source] of Object.entries(files)) write(`runtime/ds-bot-upstream/ds-bot/${path}`, source)
  return root
}

const pinned = (...paths) => Object.fromEntries(paths.map(path => [path, { type: 'file', id: 'f'.repeat(40), mode: '100644' }]))

test('a fixture that keeps the pin clean passes', () => {
  const root = fixture({
    pin: pinned('ds-bot/test', 'ds-bot/lib/ok.js'),
    tests: {
      'a.test.js': "import { value } from '../lib/ok.js'\nexport const a = value\n",
      'b.test.js': 'export const b = 1\n',
    },
    files: { 'lib/ok.js': 'export const value = 1\n' },
  })
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /running 2 of 2 \(0 excluded\)/)
})

test('an exclusion that no longer names a test fails the run', () => {
  const root = fixture({ pin: pinned('ds-bot/test'), tests: { 'a.test.js': 'export const a = 1\n' }, exclude: { 'test/gone.test.js': 'was here once' } })
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /test\/gone\.test\.js is not a test file any more/)
})

test('an exclusion with no reason fails the run', () => {
  const root = fixture({ pin: pinned('ds-bot/test'), tests: { 'a.test.js': 'export const a = 1\n', 'b.test.js': 'export const b = 1\n' }, exclude: { 'test/b.test.js': '  ' } })
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /test\/b\.test\.js has no reason/)
})

test('a selected test reaching outside the pin fails the run', () => {
  const root = fixture({
    pin: pinned('ds-bot/test', 'ds-bot/lib/ok.js'),
    tests: { 'a.test.js': "import { value } from '../lib/outside.js'\nexport const a = value\n" },
    files: { 'lib/outside.js': 'export const value = 2\n' },
  })
  // Byte-for-byte present in the tree, but not in the pin: vendoring it is a one-line pin change,
  // widening the glob is not.
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /lib\/outside\.js\), which is outside the pin/)
})

test('a relative import that resolves to nothing fails the run', () => {
  const root = fixture({ pin: pinned('ds-bot/test', 'ds-bot/lib/ok.js'), tests: { 'a.test.js': "import { value } from '../lib/missing.js'\nexport const a = value\n" } })
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /does not exist in the vendored tree/)
})

test('a dynamic import reaching outside the pin fails the run', () => {
  const root = fixture({
    pin: pinned('ds-bot/test', 'ds-bot/lib/ok.js'),
    tests: { 'a.test.js': "const { value } = await import('../lib/outside.js')\nexport const a = value\n" },
    files: { 'lib/outside.js': 'export const value = 2\n' },
  })
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /lib\/outside\.js\), which is outside the pin/)
})

test("upstream's test script changing shape fails the run", () => {
  const root = fixture({ pin: pinned('ds-bot/test'), tests: { 'a.test.js': 'export const a = 1\n' }, testScript: 'node --test test/*.test.js' })
  const result = run(join(root, 'scripts/upstream-test-selection.mjs'), root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /test script is .*update the CI step and EXPECTED_TEST_SCRIPT together/)
})

test.after(() => {
  // Fixtures live in the OS temp directory; remove any that a failed assertion left behind.
  for (const name of readdirSync(tmpdir())) {
    if (name.startsWith('upstream-test-selection-')) rmSync(join(tmpdir(), name), { recursive: true, force: true })
  }
})
