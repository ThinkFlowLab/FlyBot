import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { install as installPrivacy } from '../src/host/privacy.js'
import {
  TYPES_PATH,
  evaluateRtContract,
  generateRtTypes,
  isRtTypesFresh,
  loweredBaseline,
  readBaseline,
  scanRtContract,
  scanSourceRtUsage,
} from '../scripts/rt-contract.mjs'

const scan = scanRtContract()
const baseline = readBaseline()
const report = evaluateRtContract(scan, baseline)

test('no unanalyzable dynamic rt accesses exist in host code', () => {
  assert.deepEqual(
    report.dynamicAccesses,
    [],
    `Found non-static dynamic rt accesses:\n${report.dynamicAccesses.join('\n')}\nUse direct rt.<member> access or static string literals so the AST contract guard can verify ownership.`,
  )
})

test('every rt.<member> read in host code has a provider or documented external hook', () => {
  assert.deepEqual(
    report.danglingReads,
    [],
    `Found dangling rt.* reads:\n${report.danglingReads.join('\n')}\nFix the caller, export the member from its owning host module, or document a genuine host/test injection seam in test/rt-contract-baseline.json.`,
  )
})

test('no stale entries remain in rt-contract externalHooks', () => {
  assert.deepEqual(
    report.staleExternalHooks,
    [],
    `Found stale externalHooks entries:\n${report.staleExternalHooks.join('\n')}\nRun \`node scripts/rt-contract.mjs --write\` to clean them.`,
  )
})

test('no new multi-provider rt.* overwrites are introduced', () => {
  assert.deepEqual(
    report.newOverwrites,
    [],
    `Found new rt.* multi-provider overwrites:\n${report.newOverwrites.join('\n')}\nUse an explicit event/hook or separate member name instead of overwriting an existing rt property.`,
  )
})

test('resolved legacy rt.* overwrites ratchet down the baseline', () => {
  assert.deepEqual(
    report.resolvedOverwrites,
    [],
    `Legacy rt.* overwrites were reduced:\n${report.resolvedOverwrites.join('\n')}`,
  )
})

test('committed src/host/rt-types.d.ts matches generated HostRuntime ownership map', () => {
  assert.equal(
    isRtTypesFresh(scan, baseline),
    true,
    'src/host/rt-types.d.ts is stale; run `node scripts/rt-contract.mjs --write-types` and commit it.',
  )
  const committed = readFileSync(TYPES_PATH, 'utf8').replaceAll('\r\n', '\n')
  assert.equal(committed, generateRtTypes(scan, baseline))
  assert.match(committed, /\/\*\* @owner /)
})

test('production pack tools register rt.usePack and rt.dropPack as consumed members', () => {
  assert.ok(scan.consumes.usePack?.includes('src/host/tools.js'), 'expected src/host/tools.js to consume rt.usePack')
  assert.ok(scan.consumes.dropPack?.includes('src/host/tools.js'), 'expected src/host/tools.js to consume rt.dropPack')
})

test('rt-contract AST scanner handles assignments, Object.assign, spreads, defineProperty, destructuring, static computed keys, and reads', () => {
  const sample = scanSourceRtUsage('src/host/sample.js', `
    export function install(rt, cond) {
      const { alpha, beta } = rt
      let gamma
      ;({ gamma } = rt)
      rt.direct = 1
      rt['staticWrite'] = 2
      rt.compound += 2
      rt.optionalRead?.()
      rt['staticRead']()
      rt[cond ? 'branchA' : 'branchB']()
      Reflect.getOwnPropertyDescriptor(rt, 'descRead')
      Reflect.deleteProperty(rt, 'delRead')
      Object.assign(rt, {
        assigned: true,
        ...(typeof rt.condProvided === 'function' ? {} : { condProvided: () => {} }),
      })
      Object.defineProperty(rt, 'definedProp', { get() { return 1 } })
      Object.defineProperties(rt, { definedPropsA: { value: 1 } })
      return alpha + beta + gamma
    }
  `)
  assert.deepEqual(sample.dynamicAccesses, [])
  assert.deepEqual(
    [...sample.provided].sort(),
    ['assigned', 'compound', 'condProvided', 'definedProp', 'definedPropsA', 'direct', 'staticWrite'],
  )
  assert.deepEqual(
    [...sample.consumed].sort(),
    ['alpha', 'beta', 'branchA', 'branchB', 'compound', 'condProvided', 'delRead', 'descRead', 'gamma', 'optionalRead', 'staticRead'],
  )
})

test('rt-contract AST scanner fails closed on non-static dynamic rt accesses', () => {
  const sample = scanSourceRtUsage('src/host/dynamic.js', `
    export function install(rt, key, extra) {
      const { ...rest } = rt
      let a, b
      ;({ [key]: a } = rt)
      ;({ ...b } = rt)
      const spreadCopy = { ...rt }
      const assignCopy = Object.assign({}, rt)
      rt[key]()
      rt[key] = 1
      Object.assign(rt, extra)
      Object.defineProperty(rt, key, { value: 1 })
      Object.defineProperties(rt, extra)
      Reflect.deleteProperty(rt, key)
      Reflect.getOwnPropertyDescriptor(rt, key)
      Reflect.ownKeys(rt)
      return [rest, a, b, spreadCopy, assignCopy]
    }
  `)
  assert.equal(sample.dynamicAccesses.length, 13)
  assert.ok(sample.dynamicAccesses.some(m => m.includes('rest destructuring')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('dynamic destructuring key')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('whole-object spread copy')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('whole-object Object.assign copy')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('dynamic computed read')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('dynamic computed write')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('Object.assign(rt, ...)')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('Object.defineProperty(rt, ...)')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('Object.defineProperties(rt, ...)')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('Reflect.deleteProperty(rt, ...)')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('Reflect.getOwnPropertyDescriptor(rt, ...)')))
  assert.ok(sample.dynamicAccesses.some(m => m.includes('unsupported Reflect.ownKeys(rt, ...)')))
})

test('rt-contract evaluator rejects Object.prototype member names instead of leaking inherited properties', () => {
  const sample = scanSourceRtUsage('src/host/proto.js', `
    export function install(rt) {
      return [rt.constructor, rt.toString, rt.hasOwnProperty, rt['__proto__']]
    }
  `)
  const consumes = Object.create(null)
  const unprovided = Object.create(null)
  for (const key of sample.consumed) {
    consumes[key] = ['src/host/proto.js']
    unprovided[key] = ['src/host/proto.js']
  }
  const res = evaluateRtContract(
    { provides: {}, consumes, overwrites: {}, unprovided, dynamicAccesses: [] },
    { overwrites: {}, externalHooks: {} },
  )
  assert.equal(res.danglingReads.length, 4)
  assert.ok(res.danglingReads.some(m => m.includes('rt.constructor')))
  assert.ok(res.danglingReads.some(m => m.includes('rt.toString')))
  assert.ok(res.danglingReads.some(m => m.includes('rt.hasOwnProperty')))
  assert.ok(res.danglingReads.some(m => m.includes('rt.__proto__')))
})

test('rt-contract evaluator detects dangling reads, new overwrites, stale hooks, dynamic accesses, and ratchets', () => {
  const syntheticScan = {
    provides: {
      foo: ['src/host/a.js'],
      dup: ['src/host/a.js', 'src/host/b.js'],
      legacy: ['src/host/a.js'],
    },
    consumes: {
      foo: ['src/host/c.js'],
      typo: ['src/host/c.js'],
      validExt: ['src/host/c.js'],
    },
    overwrites: {
      dup: ['src/host/a.js', 'src/host/b.js'],
    },
    unprovided: {
      typo: ['src/host/c.js'],
      validExt: ['src/host/c.js'],
    },
    dynamicAccesses: ['src/host/c.js:10: dynamic computed read on rt'],
  }
  const syntheticBaseline = {
    overwrites: {
      legacy: ['src/host/a.js', 'src/host/b.js'],
    },
    externalHooks: {
      validExt: 'test hook',
      unusedExt: 'never read',
      foo: 'now provided',
    },
  }

  const res = evaluateRtContract(syntheticScan, syntheticBaseline)
  assert.equal(res.dynamicAccesses.length, 1)
  assert.equal(res.danglingReads.length, 1)
  assert.match(res.danglingReads[0], /rt\.typo/)
  assert.equal(res.newOverwrites.length, 1)
  assert.match(res.newOverwrites[0], /rt\.dup/)
  assert.equal(res.resolvedOverwrites.length, 1)
  assert.match(res.resolvedOverwrites[0], /rt\.legacy/)
  assert.equal(res.staleExternalHooks.length, 2)

  const tightened = loweredBaseline(syntheticBaseline, syntheticScan)
  assert.equal(Object.getPrototypeOf(tightened.overwrites), null)
  assert.equal(Object.getPrototypeOf(tightened.externalHooks), null)
  assert.deepEqual({ ...tightened.overwrites }, {})
  assert.deepEqual({ ...tightened.externalHooks }, { validExt: 'test hook' })
})

test('privacy.install exports rt.isPrivacyScopedWork for groups visibility filtering', () => {
  const rt = {
    ctx: { on: () => () => {} },
    state: {
      bots: {
        priv: { id: 'priv', name: 'Priv', private: true },
        pub: { id: 'pub', name: 'Pub', private: false },
      },
      rooms: {},
      privateArchives: [],
    },
    home: '/tmp/dsb-rt-contract-test-home',
    dshHome: '/tmp/dsb-rt-contract-test-dsh',
    botOf: id => rt.state.bots[id],
    isMain: () => false,
  }
  installPrivacy(rt)
  assert.equal(typeof rt.isPrivacyScopedWork, 'function')
  assert.equal(rt.isPrivacyScopedWork(undefined), false)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'pub', visibility: 'room' }), false)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'pub', visibility: 'room', privacyScoped: true }), true)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'pub', visibility: 'private' }), true)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'priv', visibility: 'room' }), true)
})
