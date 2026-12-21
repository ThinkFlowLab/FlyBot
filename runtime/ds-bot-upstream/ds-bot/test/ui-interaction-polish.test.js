import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export * from './src/client/ui/index.js'
  export * from './src/client/icons.js'
  export { SHELL_CSS } from './src/client/styles.js'
  export { ESCAPE_PRIORITY, useEscape } from './src/client/overlay-hooks.js'
  export { AboutPage } from './src/client/about.js'
  export { ChangesCard } from './src/client/changes-card.js'
  export { SecretToolCell } from './src/client/secret-card.js'
`)

function makeListenerHub() {
  const map = new Map()
  return {
    add: (type, fn, opts) => {
      const key = `${type}:${Boolean(opts)}`
      if (!map.has(key)) map.set(key, new Set())
      map.get(key).add(fn)
    },
    remove: (type, fn, opts) => {
      map.get(`${type}:${Boolean(opts)}`)?.delete(fn)
    },
    emit: (type, event, capture) => {
      for (const fn of [...(map.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
    },
  }
}

function loadBundle(extraGlobals = {}) {
  const fake = makeStatefulReact()
  fake.React.isValidElement = node => Boolean(node && typeof node === 'object' && 'type' in node && 'props' in node)
  fake.React.cloneElement = (el, extra) => ({ ...el, props: { ...el.props, ...extra } })
  const mod = { exports: {} }
  const docHub = makeListenerHub()
  const winHub = makeListenerHub()
  const dispatchKey = (key) => {
    const event = {
      key,
      isComposing: false,
      keyCode: key === 'Escape' ? 27 : 0,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() {},
      stopImmediatePropagation() {},
    }
    docHub.emit('keydown', event, true)
    if (!event.defaultPrevented) winHub.emit('keydown', event, false)
    return event
  }
  const globals = {
    document: { activeElement: null, body: {}, addEventListener: docHub.add, removeEventListener: docHub.remove },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      addEventListener: winHub.add,
      removeEventListener: winHub.remove,
    },
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    ResizeObserver: undefined,
    MutationObserver: undefined,
    ...extraGlobals,
  }
  const ReactDOM = { createPortal: node => node }
  const fn = new Function(
    'module', 'exports', 'require', 'document', 'window', 'requestAnimationFrame',
    'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'ResizeObserver', 'MutationObserver', code,
  )
  fn(
    mod, mod.exports, id => (id === 'react-dom' ? ReactDOM : fake.React),
    globals.document, globals.window, globals.requestAnimationFrame, globals.cancelAnimationFrame,
    globals.setTimeout, globals.clearTimeout, globals.ResizeObserver, globals.MutationObserver,
  )
  const render = (Component, props, ...children) => fake.render(fake.React.createElement(Component, props, ...children))
  return { mod: mod.exports, fake, h: fake.React.createElement, render, dispatchKey }
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('createHoverGroup warms on first claim, yields previous sibling, ignores inactive cool:false, and cools after resetMs', async () => {
  const { mod } = loadBundle()
  const group = mod.createHoverGroup(40)
  assert.equal(group.isWarm(), false)

  let yielded = 0
  const a = { yield: () => { yielded += 1 } }
  const b = { yield: () => {} }
  const c = { yield: () => {} }

  group.claim(a)
  assert.equal(group.isWarm(), true)
  assert.equal(yielded, 0)

  // Inactive sibling releasing with cool:false must not clear warmth while `a` is active.
  group.release(c, { cool: false })
  assert.equal(group.isWarm(), true)

  // Claiming sibling immediately yields the previously active member while staying warm.
  group.claim(b)
  assert.equal(yielded, 1)
  assert.equal(group.isWarm(), true)

  // Releasing last active member stays warm until resetMs elapses.
  group.release(b)
  assert.equal(group.isWarm(), true)
  await wait(60)
  assert.equal(group.isWarm(), false)

  // Active member releasing with cool:false resets warmth immediately.
  group.claim(a)
  assert.equal(group.isWarm(), true)
  group.release(a, { cool: false })
  assert.equal(group.isWarm(), false)
})

test('useHoverIntent keeps stable controller identity, delays cold entry, opens warmed peers at 0ms, supports leave grace, and skips touch', async () => {
  // Pointer device
  {
    const { mod, render } = loadBundle()
    const group = mod.createHoverGroup(60)
    const events = []
    let ctlA = null
    let ctlB = null

    function Harness() {
      ctlA = mod.useHoverIntent({
        group,
        openDelay: 50,
        closeDelay: 40,
        onOpen: r => events.push(`A:open:${r}`),
        onClose: r => events.push(`A:close:${r}`),
      })
      ctlB = mod.useHoverIntent({
        group,
        openDelay: 50,
        closeDelay: 40,
        onOpen: r => events.push(`B:open:${r}`),
        onClose: r => events.push(`B:close:${r}`),
      })
      return null
    }
    render(Harness, {})
    const firstCtlA = ctlA
    render(Harness, {})
    assert.equal(ctlA, firstCtlA, 'useHoverIntent controller identity stays stable across re-renders')

    // Cold entry does not open before openDelay.
    ctlA.scheduleOpen(false)
    await wait(20)
    assert.deepEqual(events, [])
    await wait(45)
    assert.deepEqual(events, ['A:open:hover'])

    // Moving to sibling while warm opens at 0ms and yields A.
    ctlB.scheduleOpen(false)
    assert.deepEqual(events, ['A:open:hover', 'A:close:yield', 'B:open:hover'])

    // Leave grace can be cancelled before closeDelay fires (pointer crossed gap into popover).
    ctlB.scheduleClose()
    await wait(15)
    ctlB.cancelClose()
    await wait(45)
    assert.equal(ctlB.isOpen(), true)

    // Leaving without cancelling closes after closeDelay.
    ctlB.scheduleClose()
    await wait(55)
    assert.equal(ctlB.isOpen(), false)
    assert.equal(events.at(-1), 'B:close:leave')
  }

  // Touch device (`hover: none`) ignores hover opens completely.
  {
    const { mod, render } = loadBundle({
      window: {
        innerWidth: 390,
        innerHeight: 844,
        matchMedia: query => ({ matches: query === '(hover: none)' }),
        addEventListener() {},
        removeEventListener() {},
      },
    })
    let opened = 0
    let ctl = null
    function TouchHarness() {
      ctl = mod.useHoverIntent({ openDelay: 10, onOpen: () => { opened += 1 } })
      return null
    }
    render(TouchHarness, {})
    ctl.scheduleOpen(false)
    await wait(25)
    assert.equal(opened, 0)
  }
})

test('HoverTip attaches aria-describedby to child button, respects disabled and touch, clamps wide labels, and isolates Escape from outer dialogs', async () => {
  const { mod, h, render, dispatchKey } = loadBundle()
  const group = mod.createHoverGroup(80)
  let outerEscaped = 0

  function Scene({ disabled = false }) {
    mod.useEscape(() => { outerEscaped += 1 }, true, { priority: mod.ESCAPE_PRIORITY.DIALOG })
    return h('div', null,
      h(mod.HoverTip, { label: 'Antwort hinzufügen (sehr lang)', group, openDelay: 25, disabled },
        h('button', { type: 'button', 'aria-label': 'Reply' }, 'R')))
  }

  let tree = render(Scene, { disabled: false })
  const wrap = findAll(tree, n => String(n.props?.className ?? '').includes('bt-tip-wrap'))[0]
  wrap.props.ref.current = { getBoundingClientRect: () => ({ left: 1230, right: 1254, top: 200, bottom: 224, width: 24, height: 24 }) }

  // Hover opens after openDelay and attaches aria-describedby onto the child button, not the wrapper span.
  wrap.props.onMouseEnter()
  await wait(40)
  tree = render(Scene, { disabled: false })
  const tip = findAll(tree, n => n.props?.role === 'tooltip')[0]
  assert.ok(tip, 'tooltip renders after openDelay')
  const btn = findAll(tree, n => n.type === 'button')[0]
  const updatedWrap = findAll(tree, n => String(n.props?.className ?? '').includes('bt-tip-wrap'))[0]
  assert.equal(updatedWrap.props['aria-describedby'], undefined, 'aria-describedby must not sit on non-focusable wrapper span')
  assert.equal(btn.props['aria-describedby'], tip.props.id, 'aria-describedby links directly on the focusable button')

  // First Escape dismisses tooltip at higher priority without closing the underlying dialog.
  const firstEsc = dispatchKey('Escape')
  tree = render(Scene, { disabled: false })
  assert.equal(firstEsc.defaultPrevented, true)
  assert.equal(outerEscaped, 0, 'Escape consumed by tooltip must not leak to outer dialog')

  // Once tooltip is closed, a second Escape reaches the outer dialog normally.
  const secondEsc = dispatchKey('Escape')
  assert.equal(secondEsc.defaultPrevented, true)
  assert.equal(outerEscaped, 1)

  // Disabled tip (e.g., when a sibling popover panel is open) never opens.
  tree = render(Scene, { disabled: true })
  const disabledWrap = findAll(tree, n => String(n.props?.className ?? '').includes('bt-tip-wrap'))[0]
  disabledWrap.props.onMouseEnter()
  await wait(40)
  tree = render(Scene, { disabled: true })
  assert.equal(findAll(tree, n => n.props?.role === 'tooltip').length, 0)

  // When tooltip label duplicates child's exact aria-label, omit aria-describedby so screen readers don't speak it twice.
  const dup = loadBundle()
  let dupTree = dup.render(() => dup.h(dup.mod.HoverTip, { label: 'Reply', openDelay: 10 },
    dup.h('button', { type: 'button', 'aria-label': 'Reply' }, 'R')), {})
  const dupWrap = findAll(dupTree, n => String(n.props?.className ?? '').includes('bt-tip-wrap'))[0]
  dupWrap.props.ref.current = { getBoundingClientRect: () => ({ left: 40, right: 64, top: 200, bottom: 224, width: 24, height: 24 }) }
  dupWrap.props.onMouseEnter()
  await wait(25)
  dupTree = dup.render(() => dup.h(dup.mod.HoverTip, { label: 'Reply', openDelay: 10 },
    dup.h('button', { type: 'button', 'aria-label': 'Reply' }, 'R')), {})
  assert.equal(findAll(dupTree, n => n.props?.role === 'tooltip').length, 1)
  assert.equal(findAll(dupTree, n => n.type === 'button')[0].props['aria-describedby'], undefined)

  // Touch-only devices never show hover tooltips.
  const touch = loadBundle({
    window: {
      innerWidth: 390,
      innerHeight: 844,
      matchMedia: query => ({ matches: query === '(hover: none)' }),
      addEventListener() {},
      removeEventListener() {},
    },
  })
  let touchTree = touch.render(() => touch.h(touch.mod.HoverTip, { label: 'Reply', openDelay: 10 },
    touch.h('button', { type: 'button' }, 'R')), {})
  const touchWrap = findAll(touchTree, n => String(n.props?.className ?? '').includes('bt-tip-wrap'))[0]
  touchWrap.props.ref.current = { getBoundingClientRect: () => ({ left: 40, right: 64, top: 200, bottom: 224, width: 24, height: 24 }) }
  touchWrap.props.onMouseEnter()
  await wait(25)
  touchTree = touch.render(() => touch.h(touch.mod.HoverTip, { label: 'Reply', openDelay: 10 },
    touch.h('button', { type: 'button' }, 'R')), {})
  assert.equal(findAll(touchTree, n => n.props?.role === 'tooltip').length, 0)
})

test('HoverTip sibling sweeps across gaps show at most 1 tooltip, skip warm bounce, and cancel leaving ghosts immediately', async () => {
  const { mod, h, render } = loadBundle()
  const group = mod.createHoverGroup(300)

  function Toolbar() {
    return h('div', { className: 'bt-tools' },
      h(mod.HoverTip, { label: 'Add reaction', group, openDelay: 25 }, h('button', { type: 'button' }, 'S')),
      h(mod.HoverTip, { label: 'Reply', group, openDelay: 25 }, h('button', { type: 'button' }, 'R')),
      h(mod.HoverTip, { label: 'More', group, openDelay: 25 }, h('button', { type: 'button' }, 'M')))
  }

  let tree = render(Toolbar, {})
  const wraps = () => findAll(tree, n => String(n.props?.className ?? '').includes('bt-tip-wrap'))
  wraps().forEach((w, idx) => {
    w.props.ref.current = { getBoundingClientRect: () => ({ left: 700 + idx * 26, right: 724 + idx * 26, top: 380, bottom: 404, width: 24, height: 24 }) }
  })

  // Cold enter first button: opens after openDelay without data-warm.
  wraps()[0].props.onMouseEnter()
  await wait(40)
  tree = render(Toolbar, {})
  let tips = findAll(tree, n => n.props?.role === 'tooltip')
  assert.equal(tips.length, 1)
  assert.equal(textOf(tips[0]), 'Add reaction')
  assert.equal(tips[0].props['data-warm'], undefined)

  // Fast sweep across 2px gap into sibling 2 (within 65ms group gap grace): still exactly 1 tooltip, warm handoff, zero overlap.
  wraps()[0].props.onMouseLeave()
  await wait(15)
  wraps()[1].props.onMouseEnter()
  tree = render(Toolbar, {})
  tips = findAll(tree, n => n.props?.role === 'tooltip')
  assert.equal(tips.length, 1, 'sibling sweep across 2px gap must never overlap two tooltips')
  assert.equal(textOf(tips[0]), 'Reply')
  assert.equal(tips[0].props['data-warm'], '', 'warm sibling handoff sets data-warm to suppress vertical bounce')

  // Fast sweep across 2px gap into sibling 3: still strictly 1 tooltip.
  wraps()[1].props.onMouseLeave()
  await wait(15)
  wraps()[2].props.onMouseEnter()
  tree = render(Toolbar, {})
  tips = findAll(tree, n => n.props?.role === 'tooltip')
  assert.equal(tips.length, 1, 'third sibling sweep must never stack leaving ghosts')
  assert.equal(textOf(tips[0]), 'More')
  assert.equal(tips[0].props['data-warm'], '')

  // Leave >65ms so sibling 3 enters its 100ms leaving fade, then enter sibling 1 within 300ms warm window:
  // sibling 3's leaving ghost must be cancelled immediately so still strictly 1 tooltip.
  wraps()[2].props.onMouseLeave()
  await wait(80)
  tree = render(Toolbar, {})
  tips = findAll(tree, n => n.props?.role === 'tooltip')
  assert.equal(tips.length, 1)
  assert.equal(tips[0].props['data-leaving'], '')

  wraps()[0].props.onMouseEnter()
  tree = render(Toolbar, {})
  tips = findAll(tree, n => n.props?.role === 'tooltip')
  assert.equal(tips.length, 1, 'entering a sibling during a peer leave fade must cancel the leaving ghost immediately')
  assert.equal(textOf(tips[0]), 'Add reaction')
  assert.equal(tips[0].props['data-warm'], '')
})

test('measureTipPlace flips below near top viewport edge and clamps wide tooltips using rendered width', () => {
  const { mod } = loadBundle()
  const normal = mod.measureTipPlace({ left: 400, right: 424, top: 200, bottom: 224, width: 24, height: 24 }, 'top', 60)
  assert.equal(normal.side, 'top')
  assert.equal(normal.left, 412)

  const nearTopLeft = mod.measureTipPlace({ left: 10, right: 34, top: 8, bottom: 32, width: 24, height: 24 }, 'top', 180)
  assert.equal(nearTopLeft.side, 'bottom')
  assert.equal(nearTopLeft.left, 102, 'left edge clamps by margin (12) + half tip width (90)')

  const nearRight = mod.measureTipPlace({ left: 1244, right: 1268, top: 200, bottom: 224, width: 24, height: 24 }, 'top', 220)
  assert.equal(nearRight.left, 1158, 'right edge clamps by vw (1280) - margin (12) - half tip width (110)')
})

test('measureScrollFade and useScrollFade react to scroll, syncKey node swaps, and MutationObserver child changes', () => {
  let mutationCb = null
  class FakeMutationObserver {
    constructor(cb) { mutationCb = cb }
    observe() {}
    disconnect() {}
  }
  const { mod, render } = loadBundle({ MutationObserver: FakeMutationObserver })

  assert.equal(mod.measureScrollFade(null, 'y'), '')
  assert.equal(mod.measureScrollFade({ scrollHeight: 200, clientHeight: 200, scrollTop: 0 }, 'y'), '')
  assert.equal(mod.measureScrollFade({ scrollHeight: 400, clientHeight: 200, scrollTop: 0 }, 'y'), 'bottom')
  assert.equal(mod.measureScrollFade({ scrollHeight: 400, clientHeight: 200, scrollTop: 80 }, 'y'), 'both')
  assert.equal(mod.measureScrollFade({ scrollHeight: 400, clientHeight: 200, scrollTop: 200 }, 'y'), 'top')

  assert.equal(mod.measureScrollFade({ scrollWidth: 200, clientWidth: 200, scrollLeft: 0 }, 'x'), '')
  assert.equal(mod.measureScrollFade({ scrollWidth: 500, clientWidth: 200, scrollLeft: 0 }, 'x'), 'end')
  assert.equal(mod.measureScrollFade({ scrollWidth: 500, clientWidth: 200, scrollLeft: 100 }, 'x'), 'both')
  assert.equal(mod.measureScrollFade({ scrollWidth: 500, clientWidth: 200, scrollLeft: 300 }, 'x'), 'start')

  // Test hook binding across syncKey swaps and MutationObserver updates.
  const makeEl = (scrollWidth, clientWidth) => {
    const attrs = new Map()
    return {
      scrollWidth,
      clientWidth,
      scrollLeft: 0,
      children: [],
      attrs,
      setAttribute(k, v) { attrs.set(k, v) },
      removeAttribute(k) { attrs.delete(k) },
      addEventListener() {},
      removeEventListener() {},
    }
  }
  const ref = { current: makeEl(200, 200) }
  function Strip({ syncKey }) {
    mod.useScrollFade(ref, { axis: 'x', active: true, syncKey })
    return null
  }
  render(Strip, { syncKey: 'n:a,b' })
  assert.equal(ref.current.attrs.get('data-fade-x'), undefined)

  // Dynamic text expansion observed via MutationObserver updates fade immediately.
  ref.current.scrollWidth = 360
  mutationCb()
  assert.equal(ref.current.attrs.get('data-fade-x'), 'end')

  // Swapping to a new DOM element with a new syncKey re-binds and syncs immediately.
  ref.current = makeEl(420, 200)
  ref.current.scrollLeft = 50
  render(Strip, { syncKey: 't:x,y,z' })
  assert.equal(ref.current.attrs.get('data-fade-x'), 'both')
})

test('splitMiddleEllipsis and MiddleEllipsis preserve distinguishing suffixes, bare filename extensions, and full copyable text', () => {
  const { mod, render } = loadBundle()

  // Short text is kept whole without splitting.
  assert.deepEqual(mod.splitMiddleEllipsis('README.md'), { head: 'README.md', tail: '' })

  // Path keeps the final segment intact.
  const path = 'ds-bot/src/client/ui/popover.js'
  const splitPath = mod.splitMiddleEllipsis(path, { kind: 'path' })
  assert.equal(splitPath.head + splitPath.tail, path)
  assert.equal(splitPath.tail, '/popover.js')

  // Very long leaf filename keeps extension + trailing distinguishing characters.
  const longLeaf = '/workspace/releases/report-2026-12-09-final-signed-v2.pdf'
  const splitLeaf = mod.splitMiddleEllipsis(longLeaf, { kind: 'path' })
  assert.equal(splitLeaf.head + splitLeaf.tail, longLeaf)
  assert.ok(splitLeaf.tail.endsWith('.pdf'))

  // Bare long filename with no path separator still keeps its extension intact.
  const bareLong = 'quarterly-financial-report-2026-final-signed-v2.pdf'
  const splitBare = mod.splitMiddleEllipsis(bareLong, { kind: 'path' })
  assert.equal(splitBare.head + splitBare.tail, bareLong)
  assert.ok(splitBare.tail.endsWith('.pdf'))

  // Secret/identifier keeps trailing segment after separator.
  const key = 'DEEPSEEK_PRODUCTION_API_KEY_V2'
  const splitKey = mod.splitMiddleEllipsis(key, { kind: 'id' })
  assert.equal(splitKey.head + splitKey.tail, key)
  assert.ok(splitKey.tail.endsWith('_V2'))

  // Rendered DOM text concatenates to the exact original string (copy & search safe).
  const tree = render(mod.MiddleEllipsis, { text: path, kind: 'path' })
  assert.equal(textOf(tree), path)
  assert.equal(tree.props.title, path)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-mid-head').length, 1)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-mid-tail').length, 1)

  // title:null suppresses duplicate title when parent button owns title.
  const noDupTitle = render(mod.MiddleEllipsis, { text: path, kind: 'path', title: null })
  assert.equal(noDupTitle.props.title, undefined)
})

test('useStableBusyWidth locks pre-busy minWidth during async work and releases when idle', () => {
  const { mod, h, render } = loadBundle()

  function AsyncBtn({ busy }) {
    const stable = mod.useStableBusyWidth(busy)
    return h('button', {
      ref: stable.ref,
      type: 'button',
      style: stable.style,
      disabled: busy,
      'aria-busy': busy || undefined,
      onClick: () => stable.capture(),
    }, busy ? 'Checking…' : 'Check for updates')
  }

  let tree = render(AsyncBtn, { busy: false })
  assert.equal(textOf(tree), 'Check for updates')
  assert.equal(tree.props.style, undefined)

  // Simulate DOM measurement on click before busy flips true.
  tree.props.ref.current = { offsetWidth: 132, getBoundingClientRect: () => ({ width: 131.4 }) }
  tree.props.onClick()

  tree = render(AsyncBtn, { busy: true })
  assert.equal(textOf(tree), 'Checking…')
  assert.equal(tree.props['aria-busy'], true)
  assert.equal(tree.props.style?.minWidth, '132px')

  // Settling back to idle releases the locked minWidth.
  tree = render(AsyncBtn, { busy: false })
  assert.equal(textOf(tree), 'Check for updates')
  assert.equal(tree.props.style, undefined)
})

test('AboutPage and SecretCard wire useStableBusyWidth and MiddleEllipsis cleanly', async () => {
  const { mod, h, render } = loadBundle()

  // 1. AboutPage "Check for updates" button locks minWidth and sets aria-busy while checking.
  let updateState = { source: 'registry', checkedAt: Date.now(), latest: '0.2.1', checking: false }
  const aboutProps = {
    useUpdate: sel => sel(updateState),
    actions: { repoStars: async () => null, openSettings() {}, checkUpdate: async () => {} },
    run: p => p,
    Section: ({ children }) => h('section', null, children),
    Row: ({ children }) => h('div', null, children),
  }
  let aboutTree = render(mod.AboutPage, aboutProps)
  const checkBtn = findAll(aboutTree, n => n.type === 'button' && textOf(n) === 'Check for updates')[0]
  assert.ok(checkBtn, 'AboutPage renders Check for updates button')
  checkBtn.props.ref.current = { offsetWidth: 142, getBoundingClientRect: () => ({ width: 141.6 }) }
  checkBtn.props.onClick()
  updateState = { ...updateState, checking: true }
  aboutTree = render(mod.AboutPage, aboutProps)
  const busyCheckBtn = findAll(aboutTree, n => n.type === 'button' && textOf(n) === 'Checking…')[0]
  assert.equal(busyCheckBtn.props['aria-busy'], true)
  assert.equal(busyCheckBtn.props.style?.minWidth, '142px')

  // 2. SecretCard uses MiddleEllipsis on long secret name and locks Allow button minWidth during submit.
  let resolveGrant = null
  const secretName = 'DEEPSEEK_PRODUCTION_API_KEY_V2'
  const bot = { id: 'bot-1', name: 'Helper', kind: 'bot' }
  const secretProps = {
    sessionId: 'bot-1',
    callId: 'call-1',
    name: secretName,
    done: false,
    content: '',
    roster: {
      byId: { 'bot-1': bot },
      bots: [bot],
      secrets: [{ name: secretName, scope: 'all' }],
      secretRequests: {
        'bot-1': [{ id: 'req-1', callId: 'call-1', sessionId: 'bot-1', kind: 'allow', status: 'pending', name: secretName, purpose: 'Call API' }],
      },
    },
    actions: {
      secretAllow: () => new Promise(resolve => { resolveGrant = resolve }),
      secretCancel: async () => {},
    },
  }
  let secretTree = render(mod.SecretToolCell, secretProps)
  assert.equal(findAll(secretTree, n => n.props?.className === 'bt-mid-ellipsis').length, 1, 'SecretCard renders MiddleEllipsis for long secret name')
  const allowBtn = findAll(secretTree, n => n.type === 'button' && textOf(n) === 'Allow')[0]
  assert.ok(allowBtn, 'SecretCard renders Allow button')
  allowBtn.props.ref.current = { offsetWidth: 84, getBoundingClientRect: () => ({ width: 83.2 }) }
  allowBtn.props.onClick()
  secretTree = render(mod.SecretToolCell, secretProps)
  const allowingBtn = findAll(secretTree, n => n.type === 'button' && textOf(n) === 'Allowing…')[0]
  assert.equal(allowingBtn.props['aria-busy'], true)
  assert.equal(allowingBtn.props.style?.minWidth, '84px')
  resolveGrant?.()
  await wait(0)

  // 3. Unified ChangesCard (DeepViewRow + DeepViewFileRows) uses MiddleEllipsis on long paths.
  const longPath = 'ds-bot/src/client/ui/deep-view-blocks.js'
  const changesTree = render(mod.ChangesCard, {
    changes: { total: 1, added: 4, deleted: 2, files: [{ path: longPath, index: 0 }] },
    actions: { openChanges() {} },
  })
  assert.equal(findAll(changesTree, n => n.props?.className === 'bt-mid-ellipsis').length, 1, 'ChangesCard renders MiddleEllipsis inside DeepViewFileRows')
  assert.ok(textOf(changesTree).includes(longPath))
})

test('SHELL_CSS and icons enforce PopoverMenu specificity, unmasked anchor divider, rounded quota body, exact hover bridge, code exemption, and gated icon motion', () => {
  const { mod, render } = loadBundle()

  // PopoverMenu scroll reset must NOT be wrapped in :where() so it beats .bt-menu{padding:6px;overflow-y:auto}.
  assert.match(mod.SHELL_CSS, /(?:^|\n)\.bt-menu:has\(>\.bt-menu-scroll\)\{padding:0;overflow:hidden\}/)
  assert.doesNotMatch(mod.SHELL_CSS, /:where\(\.bt-menu:has\(>\.bt-menu-scroll\)\)/)
  assert.match(mod.SHELL_CSS, /\.bt-menu-scroll\{/)
  assert.match(mod.SHELL_CSS, /\.bt-hover-tip\{[^}]*z-index:var\(--bt-z-palette\)/)
  assert.match(mod.SHELL_CSS, /\.bt-mid-ellipsis\{/)

  // Anchor strip divider sits on outer wrap so inner horizontal mask never fades the hairline, and scroll padding clears the 22px fade band.
  assert.match(mod.SHELL_CSS, /\.bt-settings-anchors-wrap\{[^}]*border-bottom:\.5px solid var\(--bt-line\)/)
  assert.doesNotMatch(mod.SHELL_CSS, /\.bt-settings-anchors\{[^}]*border-bottom:/)
  assert.match(mod.SHELL_CSS, /\.bt-settings-anchors\{[^}]*scroll-padding-inline:22px/)
  assert.match(mod.SHELL_CSS, /\.bt-settings-anchors\[data-fade-x=both\]/)
  assert.match(mod.SHELL_CSS, /@media \(prefers-reduced-motion:reduce\)\{\.bt-hover-tip,\.bt-hover-tip\[data-side=bottom\]\{animation:bt-fade \.08s ease-out\}/)

  // Quota popover uses flex column + inner border-radius:inherit and exact 7px bridge over 6px gap.
  assert.match(mod.SHELL_CSS, /\.bt-la-q-pop\{[^}]*display:flex;flex-direction:column[^}]*overflow:visible/)
  assert.match(mod.SHELL_CSS, /\.bt-la-q-body\{[^}]*flex:1 1 auto;min-height:0;overflow-y:auto[^}]*border-radius:inherit/)
  assert.match(mod.SHELL_CSS, /\.bt-la-q-pop::before\{[^}]*top:-7px;height:7px/)
  assert.match(mod.SHELL_CSS, /\.bt-la-q-pop\[data-side=top\]::before\{top:auto;bottom:-7px\}/)

  // Scroll-edge fade masks apply to inner scroll containers, never outer bordered menu shell.
  assert.match(mod.SHELL_CSS, /:is\(\.bt-menu-scroll,\.bt-sel-list,\.bt-la-q-body\)\[data-fade=bottom\]/)

  // CJK typography rules + comprehensive code & secret name exemption.
  assert.match(mod.SHELL_CSS, /text-wrap:balance/)
  assert.match(mod.SHELL_CSS, /text-spacing-trim:trim-start/)
  assert.match(mod.SHELL_CSS, /\.bt-q-detail[^}]*:is\(pre,code,kbd,samp\),\.bt-secret-name\{text-autospace:no-autospace;text-spacing-trim:space-all\}/)

  // Peer-consistent icon micro-motions: standalone CTAs only (zero overshoot), never leaking into menus, nav rails, or tight .bt-tools bars.
  assert.match(mod.SHELL_CSS, /\.bt-hover-tip\[data-warm\]\{animation:none\}/)
  assert.match(mod.SHELL_CSS, /\.bt-react-strip button:hover\{background:var\(--bt-hover\)\}/)
  assert.doesNotMatch(mod.SHELL_CSS, /\.bt-react-strip button:hover\{[^}]*scale\(/, 'reaction strip hover must keep hit-boxes steady without bouncy scaling')
  assert.match(mod.SHELL_CSS, /@media \(hover:hover\) and \(prefers-reduced-motion:no-preference\)/)
  assert.match(mod.SHELL_CSS, /body:not\(\[data-bt-effects=reduced\]\):not\(\[data-bt-effects=off\]\) :is\(\.bt-ico-send,\.bt-ico-reset,\.bt-ico-copy-front\)\{[^}]*transition:color \.14s ease,/)
  assert.doesNotMatch(mod.SHELL_CSS, /:is\(button,a,\[role=button\]\)[^}]*\.bt-ico-/, 'icon motion must never bind globally across arbitrary buttons/menus/nav items')
  assert.doesNotMatch(mod.SHELL_CSS, /\.bt-ico-(?:gear|smile|reply|dot-l|dot-r)/, 'menus, Settings nav, and tight .bt-tools bars must stay visually calm without jittering icons')

  assert.equal(render(mod.ArrowUpIcon, {}).props.className, 'bt-ico-send')
  assert.equal(render(mod.ResetIcon, {}).props.className, 'bt-ico-reset')
  assert.equal(render(mod.SmileIcon, {}).props.className, undefined)
  assert.equal(render(mod.ReplyIcon, {}).props.className, undefined)
  assert.equal(render(mod.DotsIcon, {}).props.className, undefined)
  assert.equal(render(mod.GearIcon, {}).props.className, undefined)
  assert.equal(findAll(render(mod.CopyIcon, {}), n => n.props?.className === 'bt-ico-copy-front').length, 1)
})
