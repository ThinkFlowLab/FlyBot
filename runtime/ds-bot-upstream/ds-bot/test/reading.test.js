import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { makeStatefulReact } from './stateful-react.js'

// jsdom comes from the harness that test/harness-resolve.mjs found.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')
const dom = new JSDOM('<!doctype html><body></body>')
const { document } = dom.window

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/client/reading.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useEffect() {}, useLayoutEffect() {}, useRef: current => ({ current }), useState: init => [init, () => {}],
}
const module = { exports: {} }
const frames = new Map()
const reported = []
let frameId = 0
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, document, window: dom.window, getComputedStyle: node => dom.window.getComputedStyle(node),
  requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId },
  cancelAnimationFrame: id => frames.delete(id),
  reportError: error => reported.push(error),
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { fillsBand, followScroll, headingsIn, outlineOf: outlineIn, pillPlace: placeIn, readingBand: bandIn, sectionAt } = module.exports
// Values made in the bundle's context have its prototypes; compare them as plain data.
const plain = value => JSON.parse(JSON.stringify(value))
const outlineOf = headings => plain(outlineIn(headings))
const pillPlace = (rect, band, above) => plain(placeIn(rect, band, above))
const readingBand = scroller => plain(bandIn(scroller))

const reply = (html) => {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}

test('a reply lists its own headings, not those in a quote, a table or a folded detail', () => {
  const root = reply(`
    <h2>Plan</h2><p>…</p>
    <blockquote><h3>Quoted</h3></blockquote>
    <table><tr><td><h4>In a cell</h4></td></tr></table>
    <details><summary>More</summary><h3>Hidden</h3></details>
    <h3>  Step   one </h3><h5>Too deep</h5><h2> </h2><h3>Step two</h3>`)
  assert.deepEqual(plain(headingsIn(root).map(node => node.textContent.trim())), ['Plan', 'Step   one', 'Step two'])
})

test('the outline needs two sections and indents from the highest level the reply uses', () => {
  assert.deepEqual(outlineOf(headingsIn(reply('<h2>Only one</h2>'))), [])
  const outline = outlineOf(headingsIn(reply('<h2>A</h2><h3>A.1</h3><h4>A.1.a</h4><h2>B\n  part</h2>')))
  assert.deepEqual(outline, [
    { text: 'A', depth: 0 }, { text: 'A.1', depth: 1 }, { text: 'A.1.a', depth: 2 }, { text: 'B part', depth: 0 },
  ])
  assert.deepEqual(outlineOf(headingsIn(reply('<h1>Top</h1><h4>Deep</h4>'))).map(entry => entry.depth), [0, 2])
})

test('the section being read is the last heading at or above the reading line', () => {
  assert.equal(sectionAt([], 100), -1)
  assert.equal(sectionAt([150, 400], 100), -1)
  assert.equal(sectionAt([100, 400], 100), 0)
  assert.equal(sectionAt([-900, -20, 101], 100), 1)
  assert.equal(sectionAt([-900, -20, 90], 100), 2)
})

test('the pill shows only inside a reply taller than the band whose start has scrolled away', () => {
  const band = { top: 66, bottom: 700, left: 200, right: 1160 }
  const rect = (top, height, left = 240) => ({ top, bottom: top + height, height, left })
  // Fits the band: nothing to come back to.
  assert.equal(pillPlace(rect(-100, 600), band), null)
  // Its start is still in view.
  assert.equal(pillPlace(rect(60, 2000), band), null)
  // Too little of it is left under the pill.
  assert.equal(pillPlace(rect(-1900, 2000), band), null)
  assert.deepEqual(pillPlace(rect(-500, 2000), band), { top: 66, left: 240 })
  // A reply wider than the scroller keeps the pill inside it.
  assert.deepEqual(pillPlace(rect(-500, 2000, 150), band), { top: 66, left: 208 })
  // The "N new messages ↑" pill keeps its place; this one goes under it, or stays beside it.
  assert.deepEqual(pillPlace(rect(-500, 2000), band, { left: 400, right: 560, top: 66, bottom: 94 }), { top: 102, left: 240 })
  assert.deepEqual(pillPlace(rect(-500, 2000), band, { left: 640, right: 800, top: 66, bottom: 94 }), { top: 66, left: 240 })
  // Collapsed or zero-area bands hide the pill cleanly.
  assert.equal(pillPlace(rect(-500, 2000), { top: 66, bottom: 66, left: 200, right: 1160 }), null)
  assert.equal(pillPlace(rect(-500, 2000), { top: 66, bottom: 700, left: 200, right: 200 }), null)
})

test('pillPlace snaps to device pixels so half-pixel centered shifts do not jitter on HiDPI', () => {
  const prevDpr = dom.window.devicePixelRatio
  try {
    Object.defineProperty(dom.window, 'devicePixelRatio', { configurable: true, value: 2 })
    const band = { top: 66, bottom: 700, left: 200, right: 1160 }
    assert.deepEqual(pillPlace({ top: -500, bottom: 1500, height: 2000, left: 379.5 }, band), { top: 66, left: 379.5 })
    Object.defineProperty(dom.window, 'devicePixelRatio', { configurable: true, value: 1 })
    assert.deepEqual(pillPlace({ top: -500, bottom: 1500, height: 2000, left: 379.5 }, band), { top: 66, left: 380 })
  } finally {
    Object.defineProperty(dom.window, 'devicePixelRatio', { configurable: true, value: prevDpr })
  }
})

test('the band starts under DS Bot\'s header over the scroller and ends above DSH\'s composer', () => {
  const scroller = document.createElement('div')
  scroller.style.setProperty('--bt-composer-inset', '140px')
  const head = document.createElement('div')
  head.className = 'bt-head'
  document.body.append(scroller, head)
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 300, right: 1200, height: 800 })
  head.getBoundingClientRect = () => ({ top: 10, bottom: 50, left: 300, right: 1200, height: 40 })
  assert.deepEqual(readingBand(scroller), { top: 58, bottom: 660, left: 300, right: 1200 })
  // The desktop app's composer sits below its scroller, so nothing is taken off.
  scroller.style.removeProperty('--bt-composer-inset')
  // A header beside the scroller (another pane's) is not this chat's.
  head.getBoundingClientRect = () => ({ top: 10, bottom: 50, left: 0, right: 280, height: 40 })
  assert.deepEqual(readingBand(scroller), { top: 8, bottom: 800, left: 300, right: 1200 })
  scroller.remove()
  head.remove()
})

test('a reply follows the scroll by the band it is read in, not by the whole scroller', () => {
  // An 800px scroller under a 60px header, with a 180px composer inside it, shows 552px.
  const band = { top: 68, bottom: 620, left: 0, right: 900 }
  // Taller than the band, though under three quarters of the scroller.
  assert.equal(fillsBand(580, band), true)
  // Under the band, yet followed: the composer can grow past it.
  assert.equal(fillsBand(420, band), true)
  assert.equal(fillsBand(414, band), false)
})

test('scroll followers share listeners, frames and measurements until the last cleanup', (t) => {
  const scrollers = [document.createElement('div'), document.createElement('div')]
  const adds = scrollers.map(scroller => t.mock.method(scroller, 'addEventListener'))
  const removes = scrollers.map(scroller => t.mock.method(scroller, 'removeEventListener'))
  const resizeAdd = t.mock.method(dom.window, 'addEventListener')
  const resizeRemove = t.mock.method(dom.window, 'removeEventListener')
  const query = t.mock.method(document, 'querySelector')
  const news = document.createElement('div')
  news.className = 'bt-news'
  news.dataset.direction = 'up'
  document.body.append(news)
  const newsRect = { left: 0, right: 100, bottom: 40 }
  const newsMeasure = t.mock.method(news, 'getBoundingClientRect', () => newsRect)
  const measures = scrollers.map((scroller, index) => t.mock.method(scroller, 'getBoundingClientRect', () => ({ top: index * 10, bottom: 800, left: 0, right: 900 })))
  const calls = Array.from({ length: 10 }, () => [])
  const stops = calls.map((seen, index) => followScroll(scrollers[index % 2], (band, above) => seen.push({ band, above })))
  t.after(() => { news.remove(); t.mock.restoreAll() })
  assert.deepEqual(adds.map(add => add.mock.callCount()), [1, 1])
  assert.equal(adds[0].mock.calls[0].arguments[0], 'scroll')
  assert.equal(adds[0].mock.calls[0].arguments[2].passive, true)
  assert.equal(resizeAdd.mock.callCount(), 1)
  assert.equal(resizeAdd.mock.calls[0].arguments[0], 'resize')
  assert.equal(frames.size, 1)
  const flush = () => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach(callback => callback())
  }
  flush()
  assert.deepEqual(measures.map(measure => measure.mock.callCount()), [1, 1])
  assert.equal(query.mock.callCount(), 1)
  assert.equal(newsMeasure.mock.callCount(), 1)
  calls.forEach((seen, index) => {
    assert.equal(seen.length, 1)
    assert.deepEqual(plain(seen[0].band), { top: index % 2 * 10 + 8, bottom: 800, left: 0, right: 900 })
    assert.equal(seen[0].above, newsRect)
    assert.equal(seen[0].band, calls[index % 2][0].band)
  })
  const before = frameId
  scrollers.forEach(scroller => scroller.dispatchEvent(new dom.window.Event('scroll')))
  dom.window.dispatchEvent(new dom.window.Event('resize'))
  assert.equal(frameId - before, 1)
  flush()
  assert.ok(calls.every(seen => seen.length === 2))
  stops[0]()
  assert.equal(removes[0].mock.callCount(), 0)
  for (let index = 2; index < stops.length; index += 2) stops[index]()
  assert.equal(removes[0].mock.callCount(), 1)
  assert.equal(resizeRemove.mock.callCount(), 0)
  scrollers[0].dispatchEvent(new dom.window.Event('scroll'))
  assert.equal(frames.size, 0)
  news.remove()
  scrollers[1].dispatchEvent(new dom.window.Event('scroll'))
  flush()
  assert.equal(calls[1].at(-1).above, undefined)
  assert.equal(calls[0].length, 2)
  scrollers[1].dispatchEvent(new dom.window.Event('scroll'))
  assert.equal(frames.size, 1)
  for (let index = 1; index < stops.length; index += 2) stops[index]()
  assert.equal(removes[1].mock.callCount(), 1)
  assert.equal(resizeRemove.mock.callCount(), 1)
  assert.equal(frames.size, 0)
  dom.window.dispatchEvent(new dom.window.Event('resize'))
  scrollers[1].dispatchEvent(new dom.window.Event('scroll'))
  assert.equal(frames.size, 0)
  const stop = followScroll(scrollers[0], () => {})
  assert.equal(frames.size, 1)
  stop()
  assert.equal(frames.size, 0)
})

test('a failed scroll follower reports its error without stopping the next follower', (t) => {
  const scroller = document.createElement('div')
  const error = new Error('failed follower')
  let calls = 0
  const stops = [
    followScroll(scroller, () => { throw error }),
    followScroll(scroller, () => { calls += 1 }),
  ]
  t.after(() => { stops.forEach(stop => stop()); reported.length = 0 })
  const pending = [...frames.values()]
  frames.clear()
  assert.doesNotThrow(() => pending.forEach(callback => callback()))
  assert.equal(calls, 1)
  assert.deepEqual(reported, [error])
})

test('sidebar resize updates the mounted pill synchronously via ResizeObserver without rAF lag or React re-renders', () => {
  const localDom = new JSDOM('<!doctype html><body><div class="bt-head"></div><div id="sc" data-bt-scroll><div id="box"><h2>Intro</h2><p>a</p><h2>Details</h2><p>b</p></div></div></body>')
  const { document: doc } = localDom.window
  const head = doc.querySelector('.bt-head')
  const scroller = doc.getElementById('sc')
  const box = doc.getElementById('box')
  const [h1, h2] = box.querySelectorAll('h2')

  let scrollerRect = { top: 0, bottom: 800, left: 280, right: 1280, width: 1000, height: 800 }
  let boxRect = { top: -200, bottom: 1800, left: 320, right: 1200, width: 880, height: 2000 }
  let h1Top = 20
  let h2Top = 500
  head.getBoundingClientRect = () => ({ top: 10, bottom: 50, left: scrollerRect.left, right: scrollerRect.right, height: 40 })
  scroller.getBoundingClientRect = () => scrollerRect
  box.getBoundingClientRect = () => boxRect
  h1.getBoundingClientRect = () => ({ top: h1Top, bottom: h1Top + 24 })
  h2.getBoundingClientRect = () => ({ top: h2Top, bottom: h2Top + 24 })

  const observed = new Set()
  let roCallback = null
  class MockResizeObserver {
    constructor(cb) { roCallback = cb }
    observe(target) { observed.add(target) }
    unobserve(target) { observed.delete(target) }
    disconnect() { observed.clear() }
  }
  const localFrames = new Map()
  let nextFrame = 0
  let stateWrites = 0
  const stateful = makeStatefulReact()
  const baseUseState = stateful.React.useState
  stateful.React.useState = (init) => {
    const [val, set] = baseUseState(init)
    return [val, (next) => {
      set((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        if (!Object.is(resolved, prev)) stateWrites += 1
        return resolved
      })
    }]
  }

  const mutated = new Set()
  let moCallback = null
  class MockMutationObserver {
    constructor(cb) { moCallback = cb }
    observe(target) { mutated.add(target) }
    disconnect() { mutated.clear() }
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    document: doc,
    window: localDom.window,
    ResizeObserver: MockResizeObserver,
    MutationObserver: MockMutationObserver,
    getComputedStyle: node => localDom.window.getComputedStyle(node),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => { localFrames.set(++nextFrame, cb); return nextFrame },
    cancelAnimationFrame: (id) => localFrames.delete(id),
    reportError: (error) => { throw error },
    require: name => (name === 'react' ? stateful.React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ReplyGuide } = mod.exports

  const pillNode = doc.createElement('div')
  const findClass = (tree, cls) => {
    if (!tree || typeof tree !== 'object') return null
    if (tree.props?.className === cls) return tree
    for (const child of tree.children ?? []) {
      const hit = findClass(child, cls)
      if (hit) return hit
    }
    return null
  }
  const render = () => stateful.render(stateful.React.createElement(ReplyGuide, { box: { current: box }, active: true }), (tree) => {
    const pillTree = findClass(tree, 'bt-reading')
    if (pillTree?.props?.ref) pillTree.props.ref.current = pillNode
  })
  const flushRafs = () => {
    const pending = [...localFrames.values()]
    localFrames.clear()
    pending.forEach(cb => cb())
  }

  // Initial mount + ResizeObserver reports long reply -> followScroll runs.
  render()
  assert.ok(observed.has(box) && observed.has(scroller))
  roCallback([{ target: box }, { target: scroller }])
  render()
  flushRafs()
  const mounted = render()
  const initialPill = findClass(mounted, 'bt-reading')
  assert.ok(initialPill, 'pill should mount once scrolled into long reply')
  assert.equal(pillNode.style.top, '58px')
  assert.equal(pillNode.style.left, '320px')
  assert.equal(pillNode.style.maxWidth, '360px')
  assert.equal(pillNode.style.getPropertyValue('--bt-reading-max-w'), '360px')

  // Simulate dragging the left sidebar right (chat pane narrows and shifts right):
  // ResizeObserver must update pill geometry synchronously with zero rAF frames and zero state writes.
  stateWrites = 0
  const rafsBefore = nextFrame
  scrollerRect = { top: 0, bottom: 800, left: 420, right: 1280, width: 860, height: 800 }
  boxRect = { top: -200, bottom: 1800, left: 460, right: 1200, width: 740, height: 2000 }
  roCallback([{ target: scroller }])
  assert.equal(localFrames.size, 0, 'ResizeObserver sync must not wait for a deferred rAF')
  assert.equal(nextFrame, rafsBefore, 'ResizeObserver sync must not schedule an extra rAF')
  assert.equal(stateWrites, 0, 'geometry-only drag frames must not trigger React state updates')
  assert.equal(pillNode.style.left, '460px')
  assert.equal(pillNode.style.top, '58px')

  // Narrowing further clamps maxWidth and --bt-reading-max-w so pill and menu never overflow the pane.
  scrollerRect = { top: 0, bottom: 800, left: 420, right: 700, width: 280, height: 800 }
  boxRect = { top: -200, bottom: 1800, left: 440, right: 690, width: 250, height: 2000 }
  roCallback([{ target: scroller }])
  assert.equal(stateWrites, 0)
  assert.equal(pillNode.style.left, '440px')
  assert.equal(pillNode.style.maxWidth, '252px')
  assert.equal(pillNode.style.getPropertyValue('--bt-reading-max-w'), '252px')

  // If text reflow pushes the next heading past the reading line, React updates the label
  // AND keeps the latest drag geometry without snapping back.
  scrollerRect = { top: 0, bottom: 800, left: 360, right: 1280, width: 920, height: 800 }
  boxRect = { top: -200, bottom: 1800, left: 400, right: 1200, width: 800, height: 2000 }
  h2Top = 60
  roCallback([{ target: scroller }, { target: box }])
  assert.equal(stateWrites, 1, 'active heading change updates React state once')
  const updated = render()
  assert.equal(findClass(updated, 'bt-reading-label')?.children.join(''), 'Details')
  assert.equal(findClass(updated, 'bt-reading')?.props.style.left, 400)
  assert.equal(pillNode.style.left, '400px')

  // Equal-height heading replacement or in-place KaTeX update with ZERO resize and ZERO scroll
  // must still refresh the pill label and TOC menu via MutationObserver.
  assert.ok(mutated.has(box), 'visible pill must observe heading mutations inside the active reply')
  stateWrites = 0
  h2.textContent = 'Rendered Fraction 1/2'
  const h3 = localDom.window.document.createElement('h2')
  h3.textContent = 'Appendix'
  h3.getBoundingClientRect = () => ({ top: 900, bottom: 930, left: 400, right: 900 })
  box.appendChild(h3)
  moCallback([{ type: 'childList', target: box }])
  assert.equal(stateWrites, 1, 'heading mutation without resize/scroll must refresh React state')
  const refreshed = render()
  assert.equal(findClass(refreshed, 'bt-reading-label')?.children.join(''), 'Rendered Fraction 1/2')
  // Opening the menu shows both the updated heading text and the newly added section.
  findClass(refreshed, 'bt-reading-section').props.onClick()
  const withMenu = render()
  const menuLabels = []
  const collectMenu = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectMenu); return }
    if (node.props?.className === 'bt-menu-label') menuLabels.push(node.children.join(''))
    collectMenu(node.children)
  }
  collectMenu(withMenu)
  assert.deepEqual(menuLabels, ['Intro', 'Rendered Fraction 1/2', 'Appendix'])

  // Cleanup unobserves ResizeObserver targets and disconnects MutationObserver.
  stateful.unmount()
  assert.equal(observed.size, 0, 'unmount must unobserve all ResizeObserver targets')
  assert.equal(mutated.size, 0, 'unmount must disconnect MutationObserver')
})

test('measureScrollers batches all reads before any commit writes across multiple followers', () => {
  const localDom = new JSDOM('<!doctype html><body><div id="sc" data-bt-scroll></div></body>')
  const scroller = localDom.window.document.getElementById('sc')
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 200, right: 1000 })
  let roCallback = null
  class MockResizeObserver {
    constructor(cb) { roCallback = cb }
    observe() {}
    unobserve() {}
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    document: localDom.window.document,
    window: localDom.window,
    ResizeObserver: MockResizeObserver,
    getComputedStyle: node => localDom.window.getComputedStyle(node),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    reportError: (error) => { throw error },
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const order = []
  const stop1 = mod.exports.followScroll(scroller, () => {
    order.push('read-1')
    return () => { order.push('write-1') }
  })
  const stop2 = mod.exports.followScroll(scroller, () => {
    order.push('read-2')
    return () => { order.push('write-2') }
  })
  roCallback([{ target: scroller }])
  assert.deepEqual(order, ['read-1', 'read-2', 'write-1', 'write-2'])
  stop1()
  stop2()
})

test('the pill is a glass surface that pops in with the tap spring and stays still with reduced motion', () => {
  const bundle = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // The whole line: the rule's spring interpolates, so a brace does not end it.
  const rule = bundle.match(/\n\.bt-reading\{(.*)\r?\n/)?.[1]
  assert.ok(rule, 'no .bt-reading rule')
  assert.match(rule, /position:fixed/)
  assert.match(rule, /z-index:24\b/)
  assert.match(rule, /max-width:var\(--bt-reading-max-w\)/)
  assert.match(rule, /background:var\(--bt-glass-bg\)/)
  assert.match(rule, /animation:bt-pop-drop \$\{SPRING_TAP\.duration\}ms \$\{SPRING_TAP\.easing\}/)
  assert.match(bundle, /\.bt-reading\[data-leaving\]\{pointer-events:none;animation:bt-pop-out \.12s/)
  assert.match(bundle, /\.bt-reading>\.bt-reading-menu\{[^}]*max-width:var\(--bt-reading-max-w\)/)
  assert.match(bundle, /@media \(prefers-reduced-motion:reduce\)\{\.bt-reading\{animation:none\}\}/)
  // A Bot reply carries the guide, idle while it streams or is folded.
  assert.match(bundle, /\(ReplyGuide, \{ box: bubble, active: !live\d* && !folded \}\)/)
})
