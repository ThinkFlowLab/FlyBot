import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export * from './src/client/ui/index.js'
  export { BlueprintCard } from './src/client/deep-view-blueprint.js'
`)

function loadUi(extraGlobals = {}) {
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  const globals = {
    document: { activeElement: null, body: null, addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    ...extraGlobals,
  }
  const ReactDOM = { createPortal: node => node }
  const fn = new Function('module', 'exports', 'require', 'document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame', code)
  fn(mod, mod.exports, id => (id === 'react-dom' ? ReactDOM : fake.React), globals.document, globals.window, globals.requestAnimationFrame, globals.cancelAnimationFrame)
  const render = (Component, props, ...children) => fake.render(fake.React.createElement(Component, props, ...children))
  return { ui: mod.exports, fake, h: fake.React.createElement, render }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

test('UI_CSS bundles all canonical carrier stylesheets', () => {
  const { ui } = loadUi()
  assert.match(ui.UI_CSS, /\.bt-island-pod-bar/)
  assert.match(ui.UI_CSS, /\.bt-q\{/)
  assert.match(ui.UI_CSS, /\.bt-q-error\{/)
  assert.doesNotMatch(ui.UI_CSS, /\.bt-q-dock\b/)
  assert.doesNotMatch(ui.UI_CSS, /\.bt-q-raised\b/)
  assert.doesNotMatch(ui.UI_CSS, /\.bt-card-dock\b/)
  assert.match(ui.UI_CSS, /\.bt-slider-row/)
  assert.match(ui.UI_CSS, /\.bt-ui-dialog-mask/)
  assert.match(ui.UI_CSS, /\.bt-ui-search/)
})

test('DeepView renders one card anatomy for host cards, settled cards and show_view blueprints', () => {
  const { ui, render } = loadUi()
  const clicks = []
  let dismissed = 0
  const tree = render(ui.DeepView, {
    title: 'Confirm action',
    detail: 'Runs a command',
    error: 'Failed once',
    onDismiss: () => { dismissed += 1 },
    buttons: [
      { label: 'Cancel', variant: 'secondary', onClick: () => clicks.push('cancel') },
      { label: 'Allow', variant: 'primary', onClick: () => clicks.push('allow') },
    ],
  })
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-q-dock')).length, 0)
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-q-raised')).length, 0)
  assert.equal(textOf(findAll(tree, n => n.props?.className === 'bt-q-title')[0]), 'Confirm action')
  assert.equal(textOf(findAll(tree, n => n.props?.className === 'bt-q-error')[0]), 'Failed once')
  const dismissBtn = findAll(tree, n => n.props?.className === 'bt-q-x')[0]
  dismissBtn.props.onClick()
  assert.equal(dismissed, 1)
  const allowBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Allow')[0]
  allowBtn.props.onClick()
  assert.deepEqual(clicks, ['allow'])

  const settled = render(ui.DeepView, {
    settled: true,
    expandable: true,
    title: 'Action approved',
    checked: true,
    answered: true,
    headerAction: { type: 'button', props: { type: 'button', className: 'bt-extra' }, children: ['Extra'] },
  })
  assert.equal(findAll(settled, n => String(n.props?.className ?? '').includes('bt-q-settled')).length, 1)
  assert.equal(findAll(settled, n => n.props?.className === 'bt-q-check').length, 1)
  // SettledFrame head uses <div role="button"> (never nested <button> / <p>) with headerAction as sibling.
  const settledHead = findAll(settled, n => /(^| )bt-q-head( |$)/.test(String(n.props?.className ?? '')))[0]
  assert.equal(settledHead.type, 'div')
  assert.equal(settledHead.props.role, 'button')
  assert.equal(findAll(settledHead, n => n.type === 'button').length, 0, 'no nested <button> inside settled head')

  // A show_view blueprint wears the very same DeepView frame via BlueprintCard.
  let viewDismissed = 0
  const blueprint = render(ui.BlueprintCard, {
    title: 'Pick a lane',
    view: { type: 'options', id: 'lane', options: ['Fast', 'Careful'] },
    onDismiss: () => { viewDismissed += 1 },
  })
  const frame = findAll(blueprint, n => /(^| )bt-q( |$)/.test(String(n.props?.className ?? '')))
  assert.equal(frame.length, 1)
  assert.match(frame[0].props.className, /bt-view-card/)
  assert.equal(textOf(findAll(blueprint, n => n.props?.className === 'bt-q-title')[0]), 'Pick a lane')
  assert.equal(findAll(blueprint, n => /(^| )dv-q( |$)/.test(String(n.props?.className ?? ''))).length, 0, 'no second card frame inside')
  assert.equal(findAll(blueprint, n => String(n.props?.className || '').split(/\s+/).includes('dv-q-opt')).length, 2)
  findAll(blueprint, n => n.props?.className === 'bt-q-x')[0].props.onClick()
  assert.equal(viewDismissed, 1)
})

test('Slider supports both continuous numeric mode and discrete stops mode without double-firing onCommit', () => {
  const { ui, render } = loadUi()
  const changes = []
  const commits = []
  let focused = 0
  const continuous = render(ui.Slider, {
    label: 'Font size',
    value: 14,
    min: 12,
    max: 20,
    step: 2,
    delay: 0,
    onChange: v => changes.push(v),
    onCommit: v => commits.push(v),
  })
  const sliderEl = findAll(continuous, n => n.props?.role === 'slider')[0]
  assert.equal(sliderEl.props['aria-valuenow'], 14)
  sliderEl.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} })
  sliderEl.props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(changes, [16, 20])
  assert.deepEqual(commits, [16, 20])

  const target = { focus() { focused += 1 }, setPointerCapture() {} }
  sliderEl.props.onPointerDown({ button: 0, pointerId: 1, clientX: 50, preventDefault() {}, currentTarget: target })
  sliderEl.props.onPointerUp({ pointerId: 1 })
  assert.equal(focused, 1, 'onPointerDown focuses the slider track for keyboard navigation')
  assert.equal(commits.length, 3, 'continuous slider with delay=0 commits once per interaction without double-firing on pointerup')

  const picked = []
  const stepped = render(ui.Slider, {
    label: 'Thinking',
    headerLabel: 'Thinking',
    stops: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
    value: 'low',
    onChange: v => picked.push(v),
    onReset: () => picked.push('reset'),
  })
  const stepSlider = findAll(stepped, n => n.props?.role === 'slider')[0]
  assert.equal(stepSlider.props['aria-valuetext'], 'Low')
  stepSlider.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} })
  const resetBtn = findAll(stepped, n => String(n.props?.className ?? '').includes('bt-slider-reset'))[0]
  resetBtn.props.onClick()
  assert.deepEqual(picked, ['high', 'reset'])
})

test('Dialog provides primary-button backdrop close, scrim isolation, frameless mask marker, and ARIA dialog semantics', () => {
  const { ui, render } = loadUi()
  let closed = 0
  const tree = render(ui.Dialog, {
    open: true,
    label: 'Example dialog',
    title: 'Settings',
    onClose: () => { closed += 1 },
  })
  const mask = findAll(tree, n => n.props?.['data-bt-dialog-mask'] === '')[0]
  assert.ok(mask, 'Dialog renders data-bt-dialog-mask')
  const dlg = findAll(tree, n => n.props?.role === 'dialog')[0]
  assert.equal(dlg.props['aria-modal'], true)
  assert.equal(dlg.props['aria-label'], 'Example dialog')
  mask.props.onMouseDown({ button: 2, target: mask, currentTarget: mask })
  assert.equal(closed, 0, 'right-click on backdrop does not close dialog')
  mask.props.onMouseDown({ button: 0, target: mask, currentTarget: mask })
  assert.equal(closed, 1)
  assert.equal(render(ui.Dialog, { open: false, leaving: false, label: 'Hidden' }), null)

  let scrimClosed = 0
  const scrimTree = render(ui.Dialog, {
    open: true,
    scrimClassName: 'bt-scrim',
    label: 'Scrim dialog',
    onClose: () => { scrimClosed += 1 },
  })
  const scrimMask = findAll(scrimTree, n => n.props?.['data-has-scrim'] === '')[0]
  assert.ok(scrimMask, 'Dialog marks data-has-scrim when scrimClassName is set')
  const scrimEl = findAll(scrimTree, n => n.props?.['data-bt-dialog-scrim'] === '')[0]
  assert.ok(scrimEl)
  scrimEl.props.onClick()
  assert.equal(scrimClosed, 1)
})

test('DynamicIsland omits top pill wrapper when pill is null and IslandPager ignores modified/typing arrows', () => {
  const winListeners = {}
  const { ui, h, render } = loadUi({
    window: {
      addEventListener(type, fn) { winListeners[type] = fn },
      removeEventListener(type) { delete winListeners[type] },
    },
  })
  const standalone = render(ui.DynamicIsland, {
    pill: null,
    pods: [{ id: 'conn', node: h(ui.IslandPod, { dotTone: 'warn', label: 'Reconnecting…', expandable: false }) }],
  })
  assert.equal(findAll(standalone, n => n.props?.className === 'bt-island-top').length, 0)
  assert.equal(findAll(standalone, n => n.props?.['data-no-pill'] === '').length, 1)

  let steps = 0
  render(ui.IslandPager, { count: 3, index: 0, onStep: delta => { steps += delta } })
  assert.equal(typeof winListeners.keydown, 'function')
  winListeners.keydown({ key: 'ArrowLeft', altKey: true, target: { tagName: 'INPUT' }, preventDefault() {} })
  winListeners.keydown({ key: 'ArrowRight', metaKey: true, target: { tagName: 'BODY' }, preventDefault() {} })
  assert.equal(steps, 0, 'modified or typing Arrow keys do not step IslandPager')
  winListeners.keydown({ key: 'ArrowRight', target: { tagName: 'BODY' }, preventDefault() {} })
  assert.equal(steps, 1)
})

test('DynamicIsland, IslandPod, IslandPanel, and IslandPager compose cleanly', () => {
  const { ui, h, render } = loadUi()
  let podClicks = 0
  let page = 0
  const tree = render(ui.DynamicIsland, {
    expanded: true,
    pill: h('span', { className: 'bt-pill' }, 'Bot'),
    pods: [{
      id: 'review',
      open: true,
      node: h(ui.IslandPod, {
        dotTone: 'star',
        label: 'Suggestions',
        count: 3,
        open: true,
        onClick: () => { podClicks += 1 },
        panel: h(ui.IslandPanel, {
          label: 'Suggestions',
          footer: h(ui.IslandPager, {
            index: 0,
            count: 3,
            onStep: delta => { page += delta },
          }),
        }, 'Body'),
      }),
    }],
  })
  assert.ok(findAll(tree, n => n.props?.['data-open'] === true).length >= 1)
  const podBtn = findAll(tree, n => String(n.props?.className ?? '').includes('bt-island-pod-bar'))[0]
  podBtn.props.onClick()
  assert.equal(podClicks, 1)
  const nextBtn = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next')[0]
  nextBtn.props.onClick()
  assert.equal(page, 1)
})

test('useIslandExit keeps the closing panel in the same .bt-island-slot without remounting and clears inert on reopen', () => {
  const { ui, h, render } = loadUi()
  const prevElement = globalThis.Element
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  const fakeNode = { inert: false, offsetWidth: 520 }
  function Harness({ open, panel }) {
    return ui.useIslandExit(open, panel)
  }
  try {
    globalThis.Element = { prototype: { animate() {} } }
    globalThis.setTimeout = (cb) => {
      const id = nextTimerId++
      timers.set(id, cb)
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Open state mounts panel inside .bt-island-slot (not closing, inert=false)
    const openTree = render(Harness, { open: true, panel: h('div', { className: 'bt-island-panel' }, 'Live') })
    assert.equal(openTree.type, 'div')
    assert.equal(openTree.props.className, 'bt-island-slot')
    assert.equal(openTree.props['data-closing'], undefined)
    openTree.props.ref(fakeNode)
    assert.equal(fakeNode.inert, false)
    // Re-open cycle lets useLayoutEffect observe slotRef.current.offsetWidth after ref attachment
    render(Harness, { open: false, panel: null })
    for (const cb of [...timers.values()]) cb()
    render(Harness, { open: true, panel: h('div', { className: 'bt-island-panel' }, 'Live') })

    // 2. Close keeps the EXACT same .bt-island-slot wrapper type with data-closing, frozen width, + inert=true
    const closeTree = render(Harness, { open: false, panel: null })
    assert.equal(closeTree.type, 'div')
    assert.equal(closeTree.props.className, 'bt-island-slot')
    assert.equal(closeTree.props['data-closing'], true)
    assert.equal(closeTree.props['aria-hidden'], true)
    assert.equal(closeTree.props.style?.['--bt-slot-w'], '520px')
    assert.equal(textOf(closeTree), 'Live')
    closeTree.props.ref(fakeNode)
    assert.equal(fakeNode.inert, true)
    assert.equal(timers.size, 1)

    // 3. CSS defines --bt-slot-w, hides non-last closing slots, and reverses smoothly via transition
    assert.match(ui.ISLAND_CSS, /:where\(\.bt-island-slot\)\{--bt-slot-w:100%;[^}]*transition:opacity \.2s ease-out,translate \.2s ease-out/)
    assert.match(ui.ISLAND_CSS, /:where\(\.bt-island-slot\[data-closing\]:not\(:last-child\)\)\{display:none\}/)

    // 4. Re-opening mid-close cancels the exit timer and clears inert & data-closing
    const reopenTree = render(Harness, { open: true, panel: h('div', { className: 'bt-island-panel' }, 'Live2') })
    assert.equal(reopenTree.props.className, 'bt-island-slot')
    assert.equal(reopenTree.props['data-closing'], undefined)
    reopenTree.props.ref(fakeNode)
    assert.equal(fakeNode.inert, false)
    assert.equal(timers.size, 0)

    // 5. Close again and let the exit timer settle -> unmounts cleanly
    render(Harness, { open: false, panel: null })
    assert.equal(timers.size, 1)
    for (const cb of [...timers.values()]) cb()
    const settledTree = render(Harness, { open: false, panel: null })
    assert.equal(settledTree, null)

    // 6. Opening with null panel clears stale lastPanel so a subsequent close does not flash old content
    render(Harness, { open: true, panel: h('div', null, 'Old') })
    render(Harness, { open: true, panel: null })
    const afterNullClose = render(Harness, { open: false, panel: null })
    assert.equal(afterNullClose, null)
  } finally {
    if (prevElement === undefined) delete globalThis.Element
    else globalThis.Element = prevElement
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('controls.js primitives (Switch, SettingSection, SettingRow, StatusAlert, SearchInput) work cleanly', () => {
  const { ui, render } = loadUi()
  const toggled = []
  const sw = render(ui.Switch, { on: false, label: 'Auto approve', onChange: v => toggled.push(v) })
  const swBtn = findAll(sw, n => n.props?.role === 'switch')[0]
  assert.equal(swBtn.props['aria-checked'], false)
  swBtn.props.onClick()
  assert.deepEqual(toggled, [true])

  const queries = []
  const search = render(ui.SearchInput, { value: 'hello', onChange: v => queries.push(v) })
  assert.equal(search.type, 'div', 'SearchInput uses div container rather than label wrapping a clear button')
  const clearBtn = findAll(search, n => n.type === 'button')[0]
  clearBtn.props.onClick()
  assert.deepEqual(queries, [''])

  const alert = render(ui.StatusAlert, { error: 'Offline' })
  assert.equal(findAll(alert, n => n.props?.role === 'alert').length, 1)
})
