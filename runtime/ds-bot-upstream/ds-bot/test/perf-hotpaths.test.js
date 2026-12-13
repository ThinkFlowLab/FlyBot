import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { redactor } from '../src/host/secrets.js'
import { homeLock } from '../src/host/home-lock.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { createWorkspaceSearcher, isGitignored, parseGitignore } from '../src/host/workspace-search.js'
import { mentionSpans } from '../src/shared/mentions.js'
import { createSource } from '../src/client/sources.js'
import { teamActions } from '../src/client/team-core/actions.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const tempDirs = []
after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) } catch {}
  }
})
const makeTemp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

// Reference brute-force pendingAt from before the bucketed optimization.
function referencePendingAt(needles, text) {
  let hold = text.length
  for (const needle of needles) {
    for (let i = Math.max(0, text.length - needle.length); i < hold; i += 1) {
      if (needle.startsWith(text.slice(i))) hold = i
    }
  }
  for (let previous = -1; previous !== hold;) {
    previous = hold
    for (const needle of needles) {
      for (let i = Math.max(0, hold - needle.length + 1); i < hold; i += 1) {
        if (text.startsWith(needle, i) && i + needle.length >= hold) hold = i
      }
    }
  }
  return hold
}

test('secrets.js pendingAt strictly matches reference on exact boundary and randomized overlap inputs', () => {
  // Exact regression for needles ["xyzxyz", "bc"] on "abcx": "bc" ends at hold=3 without crossing it.
  const exact = redactor([{ name: 'A', value: 'xyzxyz' }, { name: 'B', value: 'bc' }], { anonymous: true })
  assert.equal(exact.pendingAt('abcx'), 3)
  assert.equal(exact.pendingAt('abcx'), referencePendingAt(['xyzxyz', 'bc'], 'abcx'))

  // Randomized differential check across overlapping needles (pure ASCII lowercase so JSON/URL encodings don't add extra variants).
  const needles = ['abcdef', 'cde', 'efgh', 'bc', 'fghij', 'ab', 'xxyy']
  const mask = redactor(needles.map((value, i) => ({ name: `K${i}`, value })), { anonymous: true })
  const alphabet = 'abcdefghijxy'
  let seed = 0x13579bdf
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  for (let t = 0; t < 1500; t += 1) {
    const len = nextRand() % 18
    let s = ''
    for (let i = 0; i < len; i += 1) s += alphabet[nextRand() % alphabet.length]
    assert.equal(mask.pendingAt(s), referencePendingAt(needles, s), `mismatch on "${s}"`)
  }
})

test('mentions.js sortedBotsCache detects in-place name mutations and handles null/empty entries', () => {
  const bots = [null, { id: 'b1', name: 'Alpha' }, { id: 'b2', name: '' }, { id: 'b3', name: 'Alpha Pro' }]
  const first = mentionSpans('ping @Alpha Pro and @Alpha and a@b.com and `code @Alpha`', bots)
  assert.deepEqual(first.map(s => s.bot.id), ['b3', 'b1'])

  // Mutate bot name in place: WeakMap cache must invalidate and match the new name.
  bots[1].name = 'Gamma'
  const second = mentionSpans('ping @Gamma and @Alpha', bots)
  assert.deepEqual(second.map(s => s.bot.id), ['b1'])
  assert.deepEqual(mentionSpans('no at sign here at all', bots), [])
})

test('sources.js setBatched updates snapshot synchronously, coalesces microtask notifications, and cancels stale queued flush after sync set()', async () => {
  const src = createSource({})
  let calls = 0
  src.subscribe(() => { calls += 1 })

  const actions = teamActions({
    call: async () => ({}),
    after: p => p,
    partFor: id => id,
    roster: createSource({ byId: {}, roomsById: {} }),
    ui: createSource({}),
    live: createSource({}),
    cards: createSource({}),
    heldCards: createSource({}),
    turnClock: src,
  })
  for (let t = 0; t < 100; t += 1) {
    actions.noteTurnTime('s1', t, 'first', 1_700_000_000_000 + t * 1000)
    actions.noteTurnTime('s1', t, 'end', 1_700_000_000_500 + t * 1000)
  }
  assert.equal(Object.keys(src.getSnapshot().s1).length, 100, 'snapshot updates synchronously')
  assert.equal(calls, 0, 'notifications coalesce until microtask flush')
  await Promise.resolve()
  assert.equal(calls, 1, '200 batched updates emit exactly 1 notification')

  // Queue a batched update then perform a synchronous set(): only 1 sync notification should fire, no trailing microtask duplicate.
  calls = 0
  src.setBatched(prev => ({ ...prev, a: 1 }))
  assert.equal(calls, 0)
  src.set(prev => ({ ...prev, b: 2 }))
  assert.equal(calls, 1)
  await Promise.resolve()
  assert.equal(calls, 1, 'synchronous set() must supersede queued microtask flush')
})

test('reading.js IntersectionObserver gates off-screen replies away from ResizeObserver until intersecting', async () => {
  const dom = new JSDOM(
    '<!doctype html><body><div data-bt-scroll id="sc"><div id="box"><h2>Title</h2></div></div></body>',
    { url: 'http://localhost/' },
  )
  const { window } = dom
  const { document } = window
  const scroller = document.getElementById('sc')
  const box = document.getElementById('box')
  scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500 })
  box.getBoundingClientRect = () => ({ left: 20, top: 0, right: 700, bottom: 900, width: 680, height: 900 })

  const roObserved = new Set()
  const ioListeners = new Map()
  class MockResizeObserver {
    observe(el) { roObserved.add(el) }
    unobserve(el) { roObserved.delete(el) }
    disconnect() { roObserved.clear() }
  }
  class MockIntersectionObserver {
    constructor(cb) { this.cb = cb }
    observe(el) { ioListeners.set(el, this.cb) }
    unobserve(el) { ioListeners.delete(el) }
    disconnect() { ioListeners.clear() }
  }

  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/reading.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })
  const mod = { exports: {} }
  const cleanups = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) },
    useLayoutEffect: () => {},
  }
  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    ResizeObserver: MockResizeObserver,
    IntersectionObserver: MockIntersectionObserver,
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    require: (name) => (name === 'react' ? react : { createPortal: n => n }),
  })

  mod.exports.ReplyGuide({ box: { current: box }, active: true })
  assert.equal(roObserved.size, 0, 'off-screen reply must not attach ResizeObserver before intersecting')
  assert.equal(ioListeners.has(box), true, 'reply registers with shared IntersectionObserver')

  // Enter viewport -> ResizeObserver attaches.
  ioListeners.get(box)([{ target: box, isIntersecting: true }])
  assert.equal(roObserved.has(box) && roObserved.has(scroller), true)

  // Leave viewport -> ResizeObserver detaches.
  ioListeners.get(box)([{ target: box, isIntersecting: false }])
  assert.equal(roObserved.size, 0, 'leaving viewport must detach ResizeObserver')

  while (cleanups.length > 0) cleanups.pop()()
  assert.equal(ioListeners.size, 0)
})

test('capabilities.js capabilityStatusesView tolerates null capabilities and tracks in-place mutations', async () => {
  const ctx = fakeContext()
  const rt = {
    ctx,
    home: makeTemp('dsb-cap-null-'),
    state: {
      bots: { a: { id: 'a', name: 'A', sessionId: 'a', capabilities: null } },
      rooms: {},
      capabilities: { items: { c1: { name: 'c1', kind: 'mcp', command: 'echo' } }, packs: {} },
    },
    load: async () => {},
    loadSecrets: async () => {},
    readOnly: () => undefined,
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: id => id,
    isBotSession: () => false,
    hasSecret: () => false,
    warn() {},
  }
  installCapabilities(rt)
  const v1 = rt.capabilityStatusesView()
  assert.deepEqual(v1, { a: {} })
  assert.equal(rt.capabilityStatusesView(), v1, 'unchanged state hits cached view')

  // In-place edit invalidates cache immediately.
  rt.state.bots.a.capabilities = ['c1']
  const v2 = rt.capabilityStatusesView()
  assert.notEqual(v2, v1)
  await ctx.dispose()
})

test('home-lock.js owns() stays accurate after external replacement and unlink', () => {
  const dir = makeTemp('dsb-lock-cache-')
  const lockPath = join(dir, 'state.lock')
  const lock = homeLock(lockPath, { beatMs: 600_000 })
  assert.equal(lock.claim(), undefined)
  assert.equal(lock.owns(), true)
  assert.equal(lock.owns(), true)

  // External process unlinks and replaces lock file.
  unlinkSync(lockPath)
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid + 12345, host: 'other', token: 'other-tok', at: Date.now() }))
  assert.equal(lock.owns(), false)
  lock.release()
})

test('workspace-search.js fast gitignore rules match semantics and still block escaping symlinks', async () => {
  const rules = parseGitignore('dist/\n*.log\n!keep.log\n/root-only.txt\n')
  assert.equal(isGitignored(rules, 'dist', true), true)
  assert.equal(isGitignored(rules, 'dist', false), false)
  assert.equal(isGitignored(rules, 'a/b/debug.log', false), true)
  assert.equal(isGitignored(rules, 'a/b/keep.log', false), false)
  assert.equal(isGitignored(rules, 'root-only.txt', false), true)
  assert.equal(isGitignored(rules, 'sub/root-only.txt', false), false)

  const wsDir = makeTemp('dsb-ws-sec-')
  const outside = makeTemp('dsb-ws-out-')
  writeFileSync(join(outside, 'secret-target.txt'), 'secret')
  writeFileSync(join(wsDir, 'normal-target.txt'), 'ok')
  writeFileSync(join(wsDir, 'other.txt'), 'ok')
  symlinkSync(join(outside, 'secret-target.txt'), join(wsDir, 'escape-target.txt'))

  const realRoot = realpathSync.native(wsDir)
  const searcher = createWorkspaceSearcher({
    withinRoot: (p, r) => p === r || p.startsWith(`${r}${sep}`),
    isProtectedData: async () => false,
  })
  const res = await searcher.search({ realRoot, query: 'target', batchMs: 2000 })
  assert.deepEqual(res.entries.map(e => e.name), ['normal-target.txt'])
  searcher.dispose()
})
