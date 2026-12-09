import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { errorCode as channelErrorCode } from '../src/host/channel.js'
import { errorCode, isInternalError } from '../src/host/errors.js'
import {
  extractStaticRelativeImports,
  findCycles,
  formatCycle,
  scanHostCycles,
} from '../scripts/host-cycles.mjs'

test('host static ESM import graph (index.js + src/host/) has zero circular dependencies', () => {
  const report = scanHostCycles()
  assert.ok(report.files.includes('index.js'), 'expected index.js in scanned graph')
  assert.ok(report.files.includes('src/host/errors.js'), 'expected src/host/errors.js in scanned graph')
  assert.ok(report.files.includes('src/host/legacy.mjs'), 'expected .mjs host files to be scanned')
  assert.equal(
    report.cycles.length,
    0,
    `Found circular dependencies in host modules:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
  assert.equal(report.graph.get('src/host/tools.js')?.includes('src/host/parts.js'), false)
  assert.equal(report.graph.get('src/host/session-follow.js')?.includes('src/host/channel.js'), false)
})

test('channel.js re-exports errorCode from zero-dependency errors.js leaf', () => {
  assert.equal(channelErrorCode, errorCode)
  assert.equal(isInternalError(new TypeError('bad')), true)
  assert.equal(isInternalError(Object.assign(new Error('missing'), { code: 'ENOENT' })), true)
  assert.equal(isInternalError(new Error('refused')), false)
  assert.equal(errorCode(Object.assign(new Error('ro'), { code: 'bot/read-only' })), 'bot/read-only')
  assert.equal(errorCode(new RangeError('boom')), 'bot/internal')
  assert.equal(errorCode(new Error('Unknown Bot')), 'bot/refused')
})

test('findCycles passes acyclic DAGs (chains, diamonds, disconnected components)', () => {
  const dag = {
    'index.js': ['a.js', 'b.js'],
    'a.js': ['c.js', 'd.js'],
    'b.js': ['c.js', 'e.js'],
    'c.js': ['leaf.js'],
    'd.js': ['leaf.js'],
    'e.js': [],
    'isolated.js': [],
  }
  assert.deepEqual(findCycles(dag), [])
})

test('findCycles detects 2-node, multi-node, disjoint, and self-loop cycles accurately', () => {
  const twoNode = findCycles({
    'a.js': ['b.js'],
    'b.js': ['a.js'],
    'leaf.js': [],
  })
  assert.equal(twoNode.length, 1)
  assert.deepEqual(twoNode[0].members, ['a.js', 'b.js'])
  assert.deepEqual(twoNode[0].path, ['a.js', 'b.js', 'a.js'])
  assert.equal(formatCycle(twoNode[0]), 'a.js -> b.js -> a.js')

  const multiNode = findCycles({
    'entry.js': ['b.js'],
    'b.js': ['c.js'],
    'c.js': ['d.js', 'exit.js'],
    'd.js': ['b.js'],
    'exit.js': [],
    'self.js': ['self.js'],
    'x.js': ['y.js'],
    'y.js': ['x.js'],
  })
  assert.equal(multiNode.length, 3)
  assert.deepEqual(multiNode.map(c => c.members), [
    ['b.js', 'c.js', 'd.js'],
    ['self.js'],
    ['x.js', 'y.js'],
  ])
  assert.deepEqual(multiNode[0].path, ['b.js', 'c.js', 'd.js', 'b.js'])
  assert.deepEqual(multiNode[1].path, ['self.js', 'self.js'])
  assert.deepEqual(multiNode[2].path, ['x.js', 'y.js', 'x.js'])
})

test('extractStaticRelativeImports parses ESM imports/re-exports and ignores comments, strings, packages, and dynamic import()', () => {
  const source = `
    import { a } from './a.js'
    import './side-effect.mjs'
    import fs from 'node:fs'
    import { viewCardText } from 'deep-view/core'
    export { b } from '../shared/b.js'
    export * from './c.js'
    // import './commented.js'
    const text = "import './in-string.js'"
    export async function lazy() {
      return await import('./dynamic-only.js')
    }
    export { a, fs, viewCardText, text }
  `
  const specs = extractStaticRelativeImports(source)
  assert.deepEqual(specs.sort(), ['../shared/b.js', './a.js', './c.js', './side-effect.mjs'])
})

test('scanHostCycles detects cycles across .js and .mjs re-exports in a temp fixture and passes once broken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-host-cycles-'))
  try {
    mkdirSync(join(dir, 'src', 'host'), { recursive: true })
    writeFileSync(join(dir, 'index.js'), `import './src/host/a.js'\n`)
    writeFileSync(join(dir, 'src', 'host', 'a.js'), `export { b } from './b.mjs'\n`)
    writeFileSync(join(dir, 'src', 'host', 'b.mjs'), `import './c.js'\nexport const b = 1\n`)
    writeFileSync(join(dir, 'src', 'host', 'c.js'), `import './a.js'\n`)

    const cyclic = scanHostCycles(dir)
    assert.equal(cyclic.cycles.length, 1)
    assert.deepEqual(cyclic.cycles[0].members, ['src/host/a.js', 'src/host/b.mjs', 'src/host/c.js'])
    assert.deepEqual(cyclic.cycles[0].path, ['src/host/a.js', 'src/host/b.mjs', 'src/host/c.js', 'src/host/a.js'])

    // Break the cycle by removing the back-edge.
    writeFileSync(join(dir, 'src', 'host', 'c.js'), `export const c = 2\n`)
    const acyclic = scanHostCycles(dir)
    assert.equal(acyclic.cycles.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findCycles consumes single-pass iterators only once (including self-loops)', () => {
  function* once(items) {
    yield* items
  }
  const graph = new Map([
    ['a.js', once(['b.js'])],
    ['b.js', once(['a.js'])],
    ['self.js', once(['self.js'])],
  ])
  const cycles = findCycles(graph)
  assert.equal(cycles.length, 2)
  assert.deepEqual(cycles.map(c => c.members), [['a.js', 'b.js'], ['self.js']])
  assert.deepEqual(cycles[0].path, ['a.js', 'b.js', 'a.js'])
  assert.deepEqual(cycles[1].path, ['self.js', 'self.js'])
})

test('scanHostCycles resolves relative specifiers with query, hash, and percent-encoding across host and shared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-host-cycles-url-'))
  try {
    mkdirSync(join(dir, 'src', 'host'), { recursive: true })
    mkdirSync(join(dir, 'src', 'shared'), { recursive: true })
    writeFileSync(join(dir, 'src', 'host', 'entry.js'), `import '../shared/my%20helper.js?v=1#top'\n`)
    writeFileSync(join(dir, 'src', 'shared', 'my helper.js'), `import '../host/entry.js?from=shared'\n`)

    const report = scanHostCycles(dir)
    assert.equal(report.cycles.length, 1)
    assert.deepEqual(report.cycles[0].members, ['src/host/entry.js', 'src/shared/my helper.js'])
    assert.deepEqual(report.cycles[0].path, ['src/host/entry.js', 'src/shared/my helper.js', 'src/host/entry.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
