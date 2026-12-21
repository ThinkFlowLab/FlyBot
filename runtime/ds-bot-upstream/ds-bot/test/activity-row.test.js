import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { makeStatefulReact } from './stateful-react.js'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The activity row and the diagnostics it reports into, bundled once and run with a
// minimal React stand-in; the row's DOM helpers only read `document` at call time.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { findHost, releaseHost, rowVisible, pickActivity, freshInputAt, backgroundActivity, serverTurnStart, serverSteeredAt } from './src/client/activity-row.js'",
      "export { clientErrors } from './src/client/diagnostics.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  document: dom.window.document,
  window: { matchMedia: () => ({ matches: false }) },
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: fn => setTimeout(fn, 0),
  cancelAnimationFrame: id => clearTimeout(id),
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { findHost, releaseHost, rowVisible, pickActivity, freshInputAt, backgroundActivity, serverTurnStart, serverSteeredAt, clientErrors } = module.exports

// The shell renders its running status inside the flow, before the pending steering
// rows, so hosting the row there puts it above an interjection's echo until the echo
// commits to the transcript — the row first sits between two user messages and then
// jumps below the new one. The row mounts at the flow (the column around the shell's
// slot), where it stays after those rows, even under an extra wrapper.
test('the activity row mounts at the flow around the running slot, not at the slot', () => {
  dom.window.document.body.innerHTML = '<div data-bt-flow id="flow"><div class="wrap"><div data-bt-running id="slot"></div></div></div>'
  const host = findHost()
  assert.equal(host?.id, 'flow')
})

test('the activity row stays after a pending steer echo, and after the message once it commits', () => {
  dom.window.document.body.innerHTML = [
    '<div data-bt-flow id="flow">',
    '<div data-bt-slot="conversation.chat.flow">',
    '<div data-bt-flow-key="u1" data-bt-flow-kind="user" id="first">first message</div>',
    '<div data-bt-running id="slot"></div>',
    '<div data-bt-flow-key="s1" data-bt-flow-kind="steering" id="echo">a steer</div>',
    '</div>',
    '</div>',
  ].join('')
  const doc = dom.window.document
  const row = doc.createElement('div')
  row.className = 'bt-typing'
  findHost().appendChild(row)
  const echo = doc.getElementById('echo')
  const first = doc.getElementById('first')
  // Document order is what the eye reads: the pending echo draws before the row.
  assert.ok(echo.compareDocumentPosition(row) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING, 'the pending steer draws above the row')
  assert.ok(first.compareDocumentPosition(echo) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING)
  // The echo commits into the transcript: the row must still come after it.
  echo.remove()
  const committed = doc.createElement('div')
  committed.id = 'committed'
  committed.setAttribute('data-bt-flow-key', 's1')
  committed.setAttribute('data-bt-flow-kind', 'steering')
  doc.getElementById('slot').before(committed)
  assert.ok(committed.compareDocumentPosition(row) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING, 'the committed steer still draws above the row')
})

test('without the running slot the row mounts at the flow tail', () => {
  dom.window.document.body.innerHTML = '<div data-bt-flow id="flow"><div data-bt-flow-key="1"></div></div>'
  const host = findHost()
  assert.equal(host?.id, 'flow')
})

// The search walks the whole transcript, so it runs again only when the slot it found
// leaves its flow.
test('the activity row keeps its flow while the slot stays, and follows the slot when it leaves', () => {
  const doc = dom.window.document
  doc.body.innerHTML = '<div data-bt-flow id="one"><div data-bt-running id="slot"></div></div><div data-bt-flow id="two"></div>'
  assert.equal(findHost()?.id, 'one')
  const query = doc.querySelector
  let queries = 0
  doc.querySelector = (selector) => { queries += 1; return query.call(doc, selector) }
  try {
    for (let i = 0; i < 5; i++) assert.equal(findHost()?.id, 'one')
    assert.equal(queries, 0)
    doc.getElementById('two').appendChild(doc.getElementById('slot'))
    assert.equal(findHost()?.id, 'two')
    doc.getElementById('slot').remove()
    assert.equal(findHost()?.id, 'one')
    doc.getElementById('one').insertAdjacentHTML('beforeend', '<div data-bt-running></div>')
    assert.equal(findHost()?.id, 'one')
  } finally {
    delete doc.querySelector
  }
})

test('a slot that stops running or a released row searches again', () => {
  const doc = dom.window.document
  doc.body.innerHTML = '<div data-bt-flow id="one"></div><div data-bt-flow id="two"><div data-bt-running id="slot"></div></div>'
  assert.equal(findHost()?.id, 'two')
  doc.getElementById('slot').removeAttribute('data-bt-running')
  assert.equal(findHost()?.id, 'one')
  doc.getElementById('slot').setAttribute('data-bt-running', '')
  assert.equal(findHost()?.id, 'two')
  const query = doc.querySelector
  let queries = 0
  doc.querySelector = (selector) => { queries += 1; return query.call(doc, selector) }
  try {
    releaseHost()
    assert.equal(findHost()?.id, 'two')
    assert.equal(queries, 1)
  } finally {
    delete doc.querySelector
  }
})

test('a missing chat flow is reported once per page, not on every retry', () => {
  dom.window.document.body.innerHTML = '<div></div>'
  const before = clientErrors().filter(entry => entry.text.startsWith('activity row:')).length
  assert.equal(findHost(), null)
  assert.equal(findHost(), null)
  const entries = clientErrors().filter(entry => entry.text.startsWith('activity row:'))
  assert.equal(entries.length, before + 1)
  assert.match(entries.at(-1).text, /activity row:/)
})

// The row hides while a reply streams — but a turn that streams first and runs a
// tool after keeps the row once the tool starts.
test('the row shows while a turn runs, also when text streamed before a tool', () => {
  const bot = {}
  const cases = [
    [{ running: true, streaming: false, tools: [], relaying: false, bot }, true],
    [{ running: true, streaming: true, tools: [], relaying: false, bot }, false],
    [{ running: true, streaming: true, tools: [{ label: 'x' }], relaying: false, bot }, true],
    [{ running: true, streaming: false, tools: [{ label: 'x' }], relaying: false, bot }, true],
    [{ running: false, streaming: false, tools: [{ label: 'x' }], relaying: false, bot }, false],
    [{ running: false, preparing: true, streaming: false, tools: [], relaying: false, bot }, true],
    [{ running: true, streaming: true, tools: [{ relay: true }], relaying: true, bot }, false],
    [{ running: true, streaming: false, tools: [{ relay: true }], relaying: true, bot }, false],
    [{ running: true, streaming: false, tools: [], relaying: false }, false],
    [{ running: true, streaming: false, tools: [], relaying: false, room: {} }, true],
  ]
  for (const [input, expected] of cases) assert.equal(rowVisible(input), expected, JSON.stringify(input))
})

// Only host-confirmed steeredAt (set once the Bot actually reads a mid-turn steer)
// restarts the activity row; optimistic/unread pendingSubmissions never fake a new clock.
test('freshInputAt ignores optimistic/unread submissions and uses only host-confirmed steeredAt', () => {
  const submissions = [
    { placement: 'queued', time: 300 },
    { placement: 'steering', time: 100 },
    { placement: 'direct', time: 250 },
    { placement: 'transcript', time: 200 },
  ]
  assert.equal(freshInputAt(submissions, undefined), 0)
  assert.equal(freshInputAt(submissions, 400), 400)
  assert.equal(freshInputAt(submissions, 50), 50)
  assert.equal(freshInputAt([{ placement: 'queued', time: 300 }], undefined), 0)
  assert.equal(freshInputAt(undefined, 400), 400)
  assert.equal(freshInputAt([], undefined), 0)
  assert.equal(serverSteeredAt({
    sessionId: 'b1',
    bot: { id: 'b1', sessionId: 'b1-part-2' },
    work: { steered: { 'b1-part-2': 500 } },
  }), 500)
})

test('pickActivity prefers a newer host activity over an older chat note and hides host-only work while streaming', () => {
  const olderTool = { label: 'Opening a file', state: 'searching', at: 100 }
  const newerHost = { label: 'Running shell commands', state: 'working' }
  const picked = pickActivity({ tools: [olderTool], localNote: newerHost, localAt: 200, streaming: false })
  assert.equal(picked?.source, 'local')
  assert.equal(picked?.label, 'Running shell commands')
  assert.equal(picked?.at, 200)

  // A newer chat tool still wins over an older host activity.
  const newerTool = { label: 'Writing changes', state: 'working', at: 300 }
  const toolPicked = pickActivity({ tools: [newerTool], localNote: newerHost, localAt: 200, streaming: false })
  assert.equal(toolPicked?.source, 'tool')
  assert.equal(toolPicked?.label, 'Writing changes')

  // Host status alone stays hidden while reply text is already streaming.
  assert.equal(pickActivity({ tools: [], localNote: newerHost, localAt: 200, streaming: true }), undefined)

  // Waiting on an async local-CLI subagent stays hidden while text is actively streaming
  // (e.g. during the final answer), and surfaces once streaming pauses during a silent wait.
  const waitingSubagent = { label: 'Waiting on subagent · Probe Reader', state: 'waiting', waiting: true }
  assert.equal(pickActivity({ tools: [], localNote: waitingSubagent, localAt: 250, streaming: true, streamPaused: false }), undefined)
  const pickedWait = pickActivity({ tools: [], localNote: waitingSubagent, localAt: 250, streaming: true, streamPaused: true })
  assert.equal(pickedWait?.source, 'local')
  assert.equal(pickedWait?.label, 'Waiting on subagent · Probe Reader')
  assert.equal(pickedWait?.state, 'waiting')
  assert.equal(rowVisible({ running: true, streaming: true, tools: [pickedWait], relaying: false, bot: { id: 'b1' } }), true)
  // Ordinary non-waiting host status stays hidden even if streamPaused is true.
  assert.equal(pickActivity({ tools: [], localNote: newerHost, localAt: 200, streaming: true, streamPaused: true }), undefined)

  // Once the host clears the CLI's tool action, no stale host candidate remains:
  // the row's caller falls back to its ordinary thinking phrase.
  assert.equal(pickActivity({ tools: [], localNote: null, localAt: 200, streaming: false }), undefined)
})

// The move-to-background action stays invisible and borderless at rest so the
// activity row remains quiet, reveals smoothly on hover/focus/touch-open/busy
// (except while exiting), keeps :disabled dimmed, and respects reduced motion.
test('activity-row background action stays hidden and borderless at rest, with valid cascade and reduced-motion rules', async () => {
  const { outputFiles: styleFiles } = await build({
    stdin: { contents: "export { CONVERSATION_CSS } from './src/client/styles.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const styleMod = { exports: {} }
  runInNewContext(styleFiles[0].text, {
    module: styleMod, exports: styleMod.exports,
    require: () => react,
  })
  const styleDom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
  const styleEl = styleDom.window.document.createElement('style')
  styleEl.textContent = styleMod.exports.CONVERSATION_CSS
  styleDom.window.document.head.appendChild(styleEl)
  const rules = [...styleEl.sheet.cssRules]
  const rowRule = rules.find(rule => rule.selectorText === '.bt-typing')
  const bgRule = rules.find(rule => rule.selectorText === '.bt-typing-bg')
  const wrapRule = rules.find(rule => rule.selectorText === '.bt-typing-bg-wrap')
  const revealSel = '.bt-typing:is(:focus-within,[data-bg-open],[data-bg-busy]):not([data-exiting])'
  const revealWrapRule = rules.find(rule => rule.selectorText === `${revealSel}>.bt-typing-bg-wrap`)
  const revealBgRule = rules.find(rule => rule.selectorText === `${revealSel} .bt-typing-bg`)
  const revealDisabledRule = rules.find(rule => rule.selectorText === `${revealSel} .bt-typing-bg:disabled`)
  const hoverBlock = rules.find(rule => rule.conditionText?.replace(/\s+/g, '') === '(hover:hover)'
    && [...rule.cssRules].some(inner => inner.selectorText?.includes('.bt-typing:hover:not([data-exiting])')))
  const reducedBlock = rules.find(rule => rule.conditionText?.replace(/\s+/g, '') === '(prefers-reduced-motion:reduce)'
    && [...rule.cssRules].some(inner => inner.selectorText?.includes('.bt-typing-bg')))
  const offTransformRule = rules.find(rule => rule.selectorText?.includes('body[data-bt-effects=off]')
    && rule.selectorText.includes('.bt-typing-bg:hover:not(:disabled) .bt-typing-bg-ico'))
  const offScaleRule = rules.find(rule => rule.selectorText === 'body[data-bt-effects=off] .bt-typing-bg:active:not(:disabled)')
  assert.ok(rowRule && bgRule && wrapRule && revealWrapRule && revealBgRule && revealDisabledRule && hoverBlock && reducedBlock && offTransformRule && offScaleRule)
  // Unconditional reveal must not include :hover so touch sticky-hover cannot block tap dismissal.
  assert.equal(rules.some(r => r.selectorText?.includes('.bt-typing') && r.selectorText.includes(':hover') && r.selectorText.includes('.bt-typing-bg-wrap')), false)
  assert.equal(rowRule.style.getPropertyValue('box-sizing'), 'border-box')
  assert.equal(bgRule.style.getPropertyValue('border-width') || bgRule.style.getPropertyValue('border'), '0px')
  assert.equal(bgRule.style.getPropertyValue('opacity'), '0')
  assert.equal(bgRule.style.getPropertyValue('pointer-events'), 'none')
  assert.equal(wrapRule.style.getPropertyValue('grid-template-columns'), '0fr')
  assert.equal(revealWrapRule.style.getPropertyValue('grid-template-columns'), '1fr')
  assert.equal(revealBgRule.style.getPropertyValue('opacity'), '1')
  assert.equal(revealBgRule.style.getPropertyValue('pointer-events'), 'auto')
  assert.equal(Number(revealDisabledRule.style.getPropertyValue('opacity')), 0.55)
  const hoverInner = [...hoverBlock.cssRules]
  assert.ok(hoverInner.some(r => r.selectorText === '.bt-typing:hover:not([data-exiting])>.bt-typing-bg-wrap' && r.style.getPropertyValue('grid-template-columns') === '1fr'))
  assert.ok(hoverInner.some(r => r.selectorText === '.bt-typing:hover:not([data-exiting]) .bt-typing-bg' && r.style.getPropertyValue('opacity') === '1' && r.style.getPropertyValue('pointer-events') === 'auto'))
  assert.ok(hoverInner.some(r => r.selectorText === '.bt-typing:hover:not([data-exiting]) .bt-typing-bg:disabled' && Number(r.style.getPropertyValue('opacity')) === 0.55))
  const reducedInner = [...reducedBlock.cssRules]
  assert.ok(reducedInner.some(r => r.selectorText?.includes('.bt-typing-bg:hover:not(:disabled) .bt-typing-bg-ico') && r.style.getPropertyValue('transform') === 'none'))
  assert.ok(reducedInner.some(r => r.selectorText === '.bt-typing-bg:active:not(:disabled)' && r.style.getPropertyValue('scale') === 'none'))
  assert.ok(reducedInner.some(r => r.selectorText?.includes('.bt-typing-task') && r.style.getPropertyValue('transition') === 'none'))
  assert.ok(reducedInner.some(r => r.selectorText === '.bt-typing-task:active:not(:disabled)' && r.style.getPropertyValue('scale') === 'none'))
  const offTaskTransitionRule = rules.find(rule => rule.selectorText?.includes('body[data-bt-effects=off]') && rule.selectorText.includes('.bt-typing-task') && rule.style.getPropertyValue('transition') === 'none')
  const offTaskScaleRule = rules.find(rule => rule.selectorText === 'body[data-bt-effects=off] .bt-typing-task:active:not(:disabled)')
  assert.ok(offTaskTransitionRule && offTaskScaleRule)
  assert.equal(offTransformRule.style.getPropertyValue('transform'), 'none')
  assert.equal(offScaleRule.style.getPropertyValue('scale'), 'none')
  assert.equal(offTaskScaleRule.style.getPropertyValue('scale'), 'none')
})

test('ActivityIndicator omits retired background button and backgroundActivity returns null (#2808)', async () => {
  assert.equal(backgroundActivity(undefined), null)
  assert.equal(backgroundActivity({
    id: 'b1',
    tasks: [{ id: 't1', title: 'Review open PRs', status: 'running', startedAt: 5000 }],
  }), null)
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
  const deferredEffects = []
  const React = {
    ...baseReact,
    useEffect: (fn, deps) => baseReact.useEffect(() => {
      let cleanup
      deferredEffects.push(() => { cleanup = fn() })
      return () => { if (typeof cleanup === 'function') cleanup() }
    }, deps),
  }
  const render = (el) => {
    const tree = baseRender(el)
    while (deferredEffects.length > 0) deferredEffects.shift()()
    return tree
  }
  const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"><div data-bt-running></div></div></body>')
  const compMod = { exports: {} }
  runInNewContext(compFiles[0].text, {
    module: compMod, exports: compMod.exports,
    document: compDom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    Element: compDom.window.Element,
    MutationObserver: compDom.window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout, clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ActivityIndicator } = compMod.exports
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const props = {
    sessionId: 's1',
    useRoster: sel => sel({ byId: { s1: { id: 'b1', name: 'Chief', tasks: [{ id: 't1', status: 'running', title: 'Old' }] } }, roomsById: {} }),
    useSessionStatus: sel => sel(new Map([['s1', { running: true }]])),
    useSession: sel => sel({ pendingSubmissions: [] }),
    useLive: sel => sel({}),
    useWork: sel => sel({ canBackground: {}, turns: { s1: 1000 } }),
    actions: { clearLive() {}, reportError() {} },
  }
  try {
    let tree = render(React.createElement(ActivityIndicator, props))
    tree = render(React.createElement(ActivityIndicator, props))
    const row = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.ok(row)
    assert.equal(findNode(row, n => n.props?.className === 'bt-typing-bg'), null, 'retired Move to background button must not render')
  } finally {
    unmount()
  }
})

// Hovering the activity row's live 3D canvas mark must not apply a CSS filter
// (which forces an offscreen Gaussian-blur RenderPass every frame), and animated
// shimmer/live-canvas surfaces stay isolated on their own layers so ticks do not
// repaint the full transcript scroll container.
test('activity-row avoids hover filter on live marks and isolates shimmer/canvas layers', async () => {
  const { outputFiles: styleFiles } = await build({
    stdin: { contents: "export { SHELL_CSS, CONVERSATION_CSS } from './src/client/styles.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const styleMod = { exports: {} }
  runInNewContext(styleFiles[0].text, {
    module: styleMod, exports: styleMod.exports,
    require: () => react,
  })
  const styleDom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
  const shellEl = styleDom.window.document.createElement('style')
  shellEl.textContent = styleMod.exports.SHELL_CSS
  const convEl = styleDom.window.document.createElement('style')
  convEl.textContent = styleMod.exports.CONVERSATION_CSS
  styleDom.window.document.head.append(shellEl, convEl)

  const flattenRules = (list) => {
    const out = []
    for (const rule of list) {
      out.push(rule)
      if (rule.cssRules?.length) out.push(...flattenRules(rule.cssRules))
    }
    return out
  }
  const shellRules = [...shellEl.sheet.cssRules]
  const convRules = [...convEl.sheet.cssRules]
  const allRules = [...flattenRules(shellRules), ...flattenRules(convRules)]

  assert.equal(
    allRules.some(r => r.selectorText?.includes('.bt-typing') && r.selectorText.includes('.bt-mark') && r.selectorText.includes(':hover') && r.style?.getPropertyValue('filter')),
    false,
    'hovering .bt-typing .bt-mark must not apply a CSS filter over the live canvas',
  )
  assert.equal(
    allRules.some(r => r.selectorText?.includes('.bt-typing') && r.selectorText.includes('.bt-mark') && r.style?.getPropertyValue('transition')?.includes('filter')),
    false,
    '.bt-typing .bt-mark must not transition filter on hover',
  )

  const typingRule = convRules.find(r => r.selectorText === '.bt-typing')
  assert.ok(typingRule?.style.getPropertyValue('contain').includes('layout'))
  assert.ok(typingRule?.style.getPropertyValue('contain').includes('style'))
  assert.equal(typingRule?.style.getPropertyValue('contain').includes('paint'), false, '.bt-typing must not clip overflowing live avatar canvas')

  const shimmerRule = convRules.find(r => r.selectorText === '.bt-shimmer')
  assert.equal(shimmerRule?.style.getPropertyValue('display'), 'inline-block')
  assert.equal(shimmerRule?.style.getPropertyValue('contain'), 'paint')
  assert.equal(shimmerRule?.style.getPropertyValue('will-change'), 'transform')

  const reducedBlock = convRules.find(r => r.conditionText?.replace(/\s+/g, '') === '(prefers-reduced-motion:reduce)'
    && [...r.cssRules].some(inner => inner.selectorText === '.bt-shimmer'))
  const reducedInner = [...(reducedBlock?.cssRules ?? [])]
  assert.equal(reducedInner.find(r => r.selectorText === '.bt-shimmer')?.style.getPropertyValue('will-change'), 'auto')
  assert.equal(reducedInner.find(r => r.selectorText === '.bt-typing .bt-mark-live')?.style.getPropertyValue('will-change'), 'auto')

  const effectsOffShimmer = shellRules.find(r => r.selectorText === 'body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-shimmer')
  assert.equal(effectsOffShimmer?.style.getPropertyValue('will-change'), 'auto')
  const effectsOffLiveCanvas = shellRules.find(r => r.selectorText === 'body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-typing .bt-mark-live')
  assert.equal(effectsOffLiveCanvas?.style.getPropertyValue('will-change'), 'auto')

  // Scope canvas layer promotion to the active typing row so idle sidebar marks do not hold GPU layers.
  const globalLiveCanvas = shellRules.find(r => r.selectorText === '.bt-mark-live')
  assert.equal(globalLiveCanvas?.style.getPropertyValue('will-change'), '')
  const typingLiveCanvas = convRules.find(r => r.selectorText === '.bt-typing .bt-mark-live')
  assert.equal(typingLiveCanvas?.style.getPropertyValue('will-change'), 'transform')

  const composerRule = convRules.find(r => r.selectorText === '[data-bt-composer]')
  assert.equal(composerRule?.style.getPropertyValue('backdrop-filter'), '')
  assert.equal(composerRule?.style.getPropertyValue('-webkit-backdrop-filter'), '')
})

test('serverTurnStart resolves server timestamps for group chats, rolled-over parts, DMs, and classic agents (#2656)', () => {
  const room = { id: 'r1', sessionId: 'r1-p2', name: 'Launch', members: ['b1', 'b2'], parts: ['r1', 'r1-p2'] }
  // Direct work.turns hit wins.
  assert.equal(serverTurnStart({
    sessionId: 'r1-p2',
    room,
    work: { turns: { 'r1-p2': 10_000 }, rooms: { r1: [{ botId: 'b1', since: 12_000 }] } },
  }), 10_000)

  // Group chat with no room-session turn in work.turns anchors to earliest non-task active member.
  assert.equal(serverTurnStart({
    sessionId: 'r1',
    room,
    work: {
      turns: {},
      rooms: {
        r1: [
          { botId: 'b0', since: 5_000, tool: 'task' },
          { botId: 'b1', since: 15_000 },
          { botId: 'b2', since: 12_000 },
          { botId: 'b3', since: 9_000, switching: true },
        ],
      },
    },
  }), 12_000)

  // Rolled-over group where sessionId is room.id falls back to work.turns[currentPart(room)].
  assert.equal(serverTurnStart({
    sessionId: 'r1',
    room,
    work: { turns: { 'r1-p2': 11_000 }, rooms: {} },
  }), 11_000)

  // DM Bot with subagent-only work (no live turn in work.turns) anchors to work.bots[bot.id].since.
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: { id: 'b1', name: 'Chief' },
    work: { turns: {}, bots: { b1: { since: 18_000, tool: 'subagent' } } },
  }), 18_000)

  // Bot work belonging to a group does NOT leak into the Bot's 1:1 DM timer.
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: { id: 'b1', name: 'Chief' },
    work: { turns: {}, bots: { b1: { since: 18_000, roomId: 'r1' } } },
  }), undefined)

  // Classic agent falls back to work.agents[agentId].since.
  assert.equal(serverTurnStart({
    sessionId: 's-classic',
    agentId: 'ag1',
    work: { turns: {}, agents: { ag1: { since: 21_000 } } },
  }), 21_000)
})

test('ActivityIndicator keeps server-anchored elapsed timer when leaving and re-entering a running group chat (#2656)', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const makeEnv = () => {
    const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
    const deferredEffects = []
    const React = {
      ...baseReact,
      useEffect: (fn, deps) => baseReact.useEffect(() => {
        let cleanup
        deferredEffects.push(() => { cleanup = fn() })
        return () => { if (typeof cleanup === 'function') cleanup() }
      }, deps),
    }
    const render = (el) => {
      const tree = baseRender(el)
      while (deferredEffects.length > 0) deferredEffects.shift()()
      return tree
    }
    const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"></div></body>')
    const compMod = { exports: {} }
    runInNewContext(compFiles[0].text, {
      module: compMod, exports: compMod.exports,
      document: compDom.window.document,
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      Element: compDom.window.Element,
      MutationObserver: compDom.window.MutationObserver,
      requestAnimationFrame: fn => setTimeout(fn, 0),
      cancelAnimationFrame: id => clearTimeout(id),
      setTimeout: () => 1, clearTimeout: () => {},
      require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
    })
    return { React, render, unmount, ActivityIndicator: compMod.exports.ActivityIndicator }
  }

  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }

  const serverStartedAt = Date.now() - 14_000
  const makeProps = () => ({
    sessionId: 'r1',
    away: false,
    useRoster: sel => sel({
      byId: { b1: { id: 'b1', name: 'Alpha' } },
      roomsById: { r1: { id: 'r1', name: 'Launch', members: ['b1'] } },
    }),
    useSessionStatus: sel => sel(new Map([['r1', { running: true }]])),
    useSession: sel => sel({ pendingSubmissions: [] }),
    useLive: sel => sel({}),
    useWork: sel => sel({
      turns: {},
      rooms: { r1: [{ botId: 'b1', since: serverStartedAt }] },
      bots: { b1: { since: serverStartedAt, roomId: 'r1' } },
      approvals: [],
    }),
    actions: { clearLive() {}, reportError() {} },
  })

  // First visit to the group chat.
  const firstVisit = makeEnv()
  try {
    let tree = firstVisit.render(firstVisit.React.createElement(firstVisit.ActivityIndicator, makeProps()))
    tree = firstVisit.render(firstVisit.React.createElement(firstVisit.ActivityIndicator, makeProps()))
    const elapsed = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.ok(elapsed, 'group chat activity row renders elapsed clock')
    assert.match(elapsed.children.join(''), /^· (14|15)s$/, 'first visit displays real server elapsed seconds')
  } finally {
    firstVisit.unmount()
  }

  // Re-entering the group chat remounts ActivityIndicator: timer must continue from serverStartedAt, not reset to 1s.
  const secondVisit = makeEnv()
  try {
    let tree = secondVisit.render(secondVisit.React.createElement(secondVisit.ActivityIndicator, makeProps()))
    tree = secondVisit.render(secondVisit.React.createElement(secondVisit.ActivityIndicator, makeProps()))
    const elapsed = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.ok(elapsed, 're-entered group chat activity row renders elapsed clock')
    assert.match(elapsed.children.join(''), /^· (14|15)s$/, 're-entering group chat continues from server start timestamp instead of resetting to 1s')
  } finally {
    secondVisit.unmount()
  }
})

test('ActivityIndicator keeps the real turn clock and tool label while a steer or queued send is unread, and clears steeredAt across turns', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
  const deferredEffects = []
  const React = {
    ...baseReact,
    useEffect: (fn, deps) => baseReact.useEffect(() => {
      let cleanup
      deferredEffects.push(() => { cleanup = fn() })
      return () => { if (typeof cleanup === 'function') cleanup() }
    }, deps),
  }
  const render = (el) => {
    const tree = baseRender(el)
    while (deferredEffects.length > 0) deferredEffects.shift()()
    return tree
  }
  const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"><div data-bt-running></div></div></body>')
  const compMod = { exports: {} }
  runInNewContext(compFiles[0].text, {
    module: compMod, exports: compMod.exports,
    document: compDom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    Element: compDom.window.Element,
    MutationObserver: compDom.window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout: () => 1, clearTimeout: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ActivityIndicator } = compMod.exports
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  const now = Date.now()
  const turn1Start = now - 45_000
  const unreadSendAt = now - 3_000
  const committedSteerAt = now - 5_000
  const turn2Start = now - 20_000

  let state = {
    running: true,
    pendingSubmissions: [
      { placement: 'steering', time: unreadSendAt },
      { placement: 'direct', time: unreadSendAt },
      { placement: 'queued', time: unreadSendAt },
    ],
    live: { b1: { tool1: { label: 'Running shell commands', state: 'working', at: turn1Start + 1000 } } },
    work: { turns: { b1: turn1Start }, steered: {}, bots: { b1: { since: turn1Start } } },
  }
  const makeProps = () => ({
    sessionId: 'b1',
    away: false,
    useRoster: sel => sel({ byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {} }),
    useSessionStatus: sel => sel(new Map([['b1', { running: state.running }]])),
    useSession: sel => sel({ pendingSubmissions: state.pendingSubmissions }),
    useLive: sel => sel(state.live),
    useWork: sel => sel(state.work),
    actions: { clearLive() {}, reportError() {} },
  })

  try {
    // 1. Unread steer/direct/queued submissions while turn 1 is still running must keep turn 1's real 45s clock and tool label.
    let tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const elapsed1 = findNode(tree, n => n.props?.className === 'bt-typing-time')
    const label1 = findNode(tree, n => n.props?.className === 'bt-typing-label')
    assert.match(textOf(elapsed1), /^· (45|46)s$/, 'unread steer must not reset turn 1 elapsed clock')
    assert.match(textOf(label1), /Running shell commands/, 'unread steer must not hide active tool label')

    // 2. Once host commits/reads the mid-turn steer (work.steered), clock advances to the host read time.
    state = { ...state, work: { turns: { b1: turn1Start }, steered: { b1: committedSteerAt }, bots: { b1: { since: turn1Start } } } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const elapsed2 = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.match(textOf(elapsed2), /^· (5|6)s$/, 'host-confirmed mid-turn steer updates elapsed clock')

    // 3. After turn 1 ends and turn 2 runs with an older timestamp than turn 1's steer (no stale inputRef leak).
    state = { ...state, running: false, work: { turns: {}, steered: {}, bots: {} } }
    render(React.createElement(ActivityIndicator, makeProps()))
    state = {
      running: true,
      pendingSubmissions: [],
      live: {},
      work: { turns: { b1: turn2Start }, steered: {}, bots: { b1: { since: turn2Start } } },
    }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const elapsed3 = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.match(textOf(elapsed3), /^· (20|21)s$/, 'next turn uses its own server start without leaking previous steeredAt')
  } finally {
    unmount()
  }
})

test('ActivityIndicator renders localized DM Preparing tools before running becomes true and hides immediately on release', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: {
      contents: [
        "import './src/client/locales/all.js'",
        "export { ActivityIndicator } from './src/client/activity-row.js'",
        "export { installLocale } from './src/client/i18n.js'",
      ].join('\n'),
      resolveDir: PLUGIN,
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
  const deferredEffects = []
  const pendingTimers = []
  const React = {
    ...baseReact,
    useEffect: (fn, deps) => baseReact.useEffect(() => {
      let cleanup
      deferredEffects.push(() => { cleanup = fn() })
      return () => { if (typeof cleanup === 'function') cleanup() }
    }, deps),
  }
  const render = (el) => {
    const tree = baseRender(el)
    while (deferredEffects.length > 0) deferredEffects.shift()()
    return tree
  }
  const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"></div></body>')
  const compMod = { exports: {} }
  runInNewContext(compFiles[0].text, {
    module: compMod, exports: compMod.exports,
    document: compDom.window.document,
    window: { matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {} },
    Element: compDom.window.Element,
    MutationObserver: compDom.window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout: (fn, ms = 0) => { pendingTimers.push({ fn, ms }); return pendingTimers.length },
    clearTimeout: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ActivityIndicator, installLocale } = compMod.exports
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  let activeLocale = 'en'
  const dicts = new Map()
  const offLocale = installLocale({
    getLocale: () => ({ active: activeLocale, locales: [{ id: 'en', label: 'English' }, { id: 'zh', label: '中文' }] }),
    subscribe: () => () => {},
    addLanguage: () => () => {},
    register: (ns, locOrMap, dict) => {
      const pairs = typeof locOrMap === 'string' ? [[locOrMap, dict]] : Object.entries(locOrMap ?? {})
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      for (const [loc, d] of pairs) dicts.get(ns).set(loc.toLowerCase(), d)
      return () => {}
    },
    bind: ns => (key) => (activeLocale !== 'en' ? dicts.get(ns)?.get(activeLocale.toLowerCase())?.[key] : undefined) ?? key,
  })

  const prepSince = Date.now() - 3_000
  let state = {
    running: false,
    work: { turns: {}, steered: {}, bots: { b1: { since: prepSince, tool: 'capabilities' } } },
  }
  const makeProps = () => ({
    sessionId: 'b1-part-2',
    away: false,
    useRoster: sel => sel({
      byId: { b1: { id: 'b1', sessionId: 'b1-part-2', name: 'Chief' }, 'b1-part-2': { id: 'b1', sessionId: 'b1-part-2', name: 'Chief' } },
      roomsById: {},
    }),
    useSessionStatus: sel => sel(new Map([['b1-part-2', { running: state.running }]])),
    useSession: sel => sel({ pendingSubmissions: [] }),
    useLive: sel => sel(state.live ?? {}),
    useWork: sel => sel(state.work),
    actions: { clearLive() {}, reportError() {} },
  })

  try {
    // 1. Pre-turn DM preparation (running: false, no [data-bt-running] slot yet) renders Preparing tools in English.
    let tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const rowEn = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.ok(rowEn, 'DM ActivityIndicator must render during pre-turn capabilities preparation even while running is false')
    assert.equal(textOf(findNode(rowEn, n => n.props?.className === 'bt-typing-label')), 'Preparing tools…')
    assert.match(textOf(findNode(rowEn, n => n.props?.className === 'bt-typing-time')), /^· (3|4)s$/)

    // 2. Switching locale to Chinese localizes the preparation phrase without host hardcoding.
    activeLocale = 'zh'
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const rowZh = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.equal(textOf(findNode(rowZh, n => n.props?.className === 'bt-typing-label')), '正在准备工具…')

    // 3. Once preparation releases while still idle (running: false), the row hides immediately.
    state = { running: false, work: { turns: {}, steered: {}, bots: {} } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    for (const timer of pendingTimers.splice(0)) {
      if (timer.ms <= 200) timer.fn()
    }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing'), null, 'DM ActivityIndicator must hide after preparation clears')

    // 4. Group-scoped capabilities preparation (roomId set) must NOT leak into the Bot's 1:1 DM activity row.
    state = { running: false, work: { turns: {}, steered: {}, bots: { b1: { since: prepSince, tool: 'capabilities', roomId: 'r1' } } } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing'), null, 'group preparation must not leak into 1:1 DM activity row')

    // 5. Transition from DM preparing (running: false) directly into a live turn (running: true, prep cleared)
    // switches immediately off "Preparing tools" and uses the live turn's own start time.
    activeLocale = 'en'
    state = { running: false, work: { turns: {}, steered: {}, bots: { b1: { since: prepSince, tool: 'capabilities' } } } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    assert.equal(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), 'Preparing tools…')

    const liveTurnStart = Date.now() - 12_000
    state = {
      running: true,
      live: { 'b1-part-2': { c1: { kind: 'tool', label: 'Running shell', at: liveTurnStart + 1000 } } },
      work: { turns: { 'b1-part-2': liveTurnStart }, steered: {}, bots: {} },
    }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const rowLive = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.ok(rowLive, 'ActivityIndicator stays visible when transitioning from prepare to live turn')
    const liveLabel = textOf(findNode(rowLive, n => n.props?.className === 'bt-typing-label'))
    assert.equal(liveLabel, 'Running shell…', 'live turn switches label off Preparing tools to running tool status')
    assert.match(textOf(findNode(rowLive, n => n.props?.className === 'bt-typing-time')), /^· (12|13)s$/, 'live turn keeps its own start time after prepare clears')
  } finally {
    offLocale()
    unmount()
  }
})
