import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h, useSyncExternalStore } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const bundled = (await build({
  stdin: {
    contents: [
      "export { chatRoom } from './src/client/chat-room.js'",
      "export { TeamSidebar } from './src/client/sidebar.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

function loadBundle() {
  const Icon = props => h('svg', { 'data-icon': true, ...props })
  const primitives = {
    FishLogo: Icon,
    Button: ({ children, ...props }) => h('button', { type: 'button', ...props }, children),
    ConnectionIndicator: () => null,
    Modal: ({ open, children }) => (open === false ? null : h('div', { role: 'dialog' }, children)),
    Tooltip: ({ children }) => children ?? null,
    IconAgentPresetOutlineMedium: Icon,
    IconArchiveOutlineMedium: Icon,
    IconDownloadOutlineRegular: Icon,
    IconLoadingOutlineRegular: Icon,
    IconPersonalizationOutlineMedium: Icon,
    IconSettingsOutlineMedium: Icon,
    IconUserOutlineMedium: Icon,
  }
  const module = { exports: {} }
  runInNewContext(bundled, {
    module,
    exports: module.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    CSS: { escape: value => String(value) },
    ResizeObserver: globalThis.ResizeObserver,
    getComputedStyle: (...args) => globalThis.getComputedStyle(...args),
    requestAnimationFrame: (...args) => globalThis.requestAnimationFrame(...args),
    cancelAnimationFrame: (...args) => globalThis.cancelAnimationFrame(...args),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected module: ${id}`)
    },
  })
  return module.exports
}

function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      value = typeof next === 'function' ? next(value) : next
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

function makeSelectorHook(source) {
  return (pick = value => value) => useSyncExternalStore(
    source.subscribe,
    () => pick(source.getSnapshot()),
  )
}

function withDom(t, run) {
  const dom = new JSDOM('<!doctype html><html><body><div data-bt-center></div><div class="bt-pane" style="left:280px"></div><div id="m1"></div><div id="m2"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const rafQueue = new Map()
  let nextRaf = 1
  const fakeRaf = (cb) => {
    const id = nextRaf++
    rafQueue.set(id, cb)
    return id
  }
  const fakeCancelRaf = (id) => { rafQueue.delete(id) }
  const flushRaf = (ts) => {
    const pending = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of pending) cb(ts)
  }

  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.requestAnimationFrame = fakeRaf
  win.cancelAnimationFrame = fakeCancelRaf
  Object.defineProperty(win, 'innerWidth', { configurable: true, writable: true, value: 1280 })

  const keys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'Event', 'MouseEvent', 'KeyboardEvent', 'ResizeObserver', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const values = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: fakeRaf,
    cancelAnimationFrame: fakeCancelRaf,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  t.after(() => {
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })

  const readMarginLeft = () => {
    for (const style of win.document.head.querySelectorAll('style')) {
      const rule = style.sheet?.cssRules?.[0]
      if (rule?.selectorText === '[data-bt-center]') return rule.style.marginLeft
    }
    return ''
  }
  const readLeftInset = () => win.document.documentElement.style.getPropertyValue('--bt-left-inset')

  return run({ dom, win, document: win.document, rafQueue, flushRaf, readMarginLeft, readLeftInset })
}

function makeSidebarProps(prefSource, frameSource) {
  const main = { id: 'bot-main', name: 'Chief', sessionId: 'bot-main', createdAt: 1 }
  const roster = observable({
    ready: true,
    mainBotId: 'bot-main',
    mainBotIds: ['bot-main'],
    bots: [main],
    byId: { 'bot-main': main },
    rooms: [],
    roomsById: {},
    agents: [],
    agentsById: {},
    agentOf: {},
    exchangeTurns: {},
    sections: [],
    prefs: {},
  })
  const ui = observable({
    unread: {},
    leftDrawer: false,
    details: null,
    view: 'details',
    panelYield: false,
    bootFailed: false,
    renameSection: null,
    inbox: false,
    sectionFolds: {},
  })
  const sessions = observable({ ids: [], byId: {} })
  return {
    wide: prefSource.getSnapshot() === 'open',
    actions: {
      toggleSidebar() {},
      toggleLeftHidden() {},
      setLeftDrawer() {},
      setPanelYield() {},
      setSidebarWidth() {},
      setSidebarPref() {},
      openSession() {},
    },
    useRoster: makeSelectorHook(roster),
    useUi: makeSelectorHook(ui),
    useRegistry: () => 0,
    useSessions: makeSelectorHook(sessions),
    useSessionStatus: pick => pick(new Map()),
    useSessionRetainInfo: (_part, pick) => pick({ retainedBy: { mainView: 0 } }),
    useActivity: pick => pick({}),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
    useUpdate: pick => pick({ phase: 'idle' }),
    useBotCompletions: pick => pick({}),
    useFrame: makeSelectorHook(frameSource),
    useSidebarPref: makeSelectorHook(prefSource),
  }
}

test('chatRoom guards left offset by owner token while staying backward compatible without owner', async (t) => {
  await withDom(t, ({ document, readMarginLeft, readLeftInset }) => {
    const { chatRoom } = loadBundle()
    const center = document.querySelector('[data-bt-center]')
    const ownerA = {}
    const ownerB = {}

    // Null/undefined sentinels never claim, match, or release ownership.
    assert.equal(chatRoom.isLeftOwner(null), false)
    assert.equal(chatRoom.isLeftOwner(undefined), false)
    assert.equal(chatRoom.releaseLeft(null), false)
    assert.equal(chatRoom.releaseLeft(ownerA), false)

    // Backward-compatible unowned calls work as before.
    chatRoom.setLeft(240)
    chatRoom.setLeftInset(240)
    chatRoom.setColumnLeft(center, 180)
    assert.equal(readMarginLeft(), '240px')
    assert.equal(readLeftInset(), '240px')
    assert.equal(center.style.marginLeft, '180px')
    assert.equal(chatRoom.releaseLeft(), true)
    assert.equal(readMarginLeft(), '')
    assert.equal(readLeftInset(), '0px')
    assert.equal(center.style.marginLeft, '')

    // Owner A claims ownership, writes, and holds it; null token cannot disturb it.
    chatRoom.claimLeft(ownerA)
    chatRoom.setLeft(88, ownerA)
    chatRoom.setLeftInset(88, ownerA)
    assert.equal(chatRoom.isLeftOwner(ownerA), true)
    chatRoom.claimLeft(null)
    chatRoom.claimLeft(undefined)
    chatRoom.setLeft(0, null)
    chatRoom.setLeftInset(0, null)
    chatRoom.setColumnLeft(center, 0, null)
    assert.equal(chatRoom.isLeftOwner(ownerA), true)
    assert.equal(readMarginLeft(), '88px')
    assert.equal(readLeftInset(), '88px')

    // Superseding with owner B clears owner A's leftover inline column left margin (preserving margin-right).
    center.style.setProperty('margin-right', '320px', 'important')
    chatRoom.setColumnLeft(center, 72, ownerA)
    assert.equal(center.style.marginLeft, '72px')
    chatRoom.claimLeft(ownerB)
    assert.equal(chatRoom.isLeftOwner(ownerA), false)
    assert.equal(chatRoom.isLeftOwner(ownerB), true)
    assert.equal(center.style.marginLeft, '', 'claiming left over a previous owner clears stale inline column left')
    assert.equal(center.style.marginRight, '320px', 'claiming left must not touch right margin')

    // Stale owner A writes and releaseLeft are rejected.
    chatRoom.setLeft(280, ownerB)
    chatRoom.setLeftInset(280, ownerB)
    chatRoom.setLeft(0, ownerA)
    chatRoom.setLeftInset(0, ownerA)
    chatRoom.setColumnLeft(center, 12, ownerA)
    assert.equal(chatRoom.releaseLeft(ownerA), false)
    assert.equal(readMarginLeft(), '280px')
    assert.equal(readLeftInset(), '280px')
    assert.equal(center.style.marginLeft, '')

    // Active owner writing null keeps ownership until releaseLeft(ownerB).
    chatRoom.setLeft(null, ownerB)
    chatRoom.setLeft(200, ownerA)
    assert.equal(readMarginLeft(), '')
    assert.equal(chatRoom.isLeftOwner(ownerB), true)
    assert.equal(chatRoom.releaseLeft(ownerB), true)
    assert.equal(chatRoom.releaseLeft(ownerB), false)
    assert.equal(chatRoom.isLeftOwner(ownerB), false)
    assert.equal(chatRoom.isLeftOwner(null), false)
  })
})

test('concurrent TeamSidebar remount prevents stale spring frames and unmount from clearing active offset', async (t) => {
  await withDom(t, async ({ document, rafQueue, flushRaf, readMarginLeft, readLeftInset }) => {
    const { TeamSidebar } = loadBundle()
    const center = document.querySelector('[data-bt-center]')
    const sharedPane = document.querySelector('.bt-pane')
    const root1 = createRoot(document.getElementById('m1'))
    const root2 = createRoot(document.getElementById('m2'))
    const frame = observable({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })
    const pref1 = observable('rail')
    const pref2 = observable('open')

    try {
      // 1. Mount instance #1 in rail mode (88px) and start sliding to hidden.
      await act(async () => {
        root1.render(h(TeamSidebar, makeSidebarProps(pref1, frame)))
      })
      assert.equal(readMarginLeft(), '88px')
      assert.equal(readLeftInset(), '88px')

      await act(async () => {
        pref1.set('hidden')
      })
      assert.ok(rafQueue.size > 0, 'hiding instance #1 queues a spring frame')

      // Advance one frame while instance #1 still owns the room so it writes inline margin-left.
      const t0 = performance.now()
      await act(async () => {
        flushRaf(t0 + 16)
      })
      assert.notEqual(center.style.marginLeft, '', 'active spring writes inline column margin-left')

      // 2. Mount instance #2 in open mode (280px) before instance #1 settles or unmounts.
      await act(async () => {
        root2.render(h(TeamSidebar, makeSidebarProps(pref2, frame)))
      })
      assert.equal(center.style.marginLeft, '', 'instance #2 clears superseded inline margin-left')
      assert.equal(readMarginLeft(), '280px')
      assert.equal(readLeftInset(), '280px')
      sharedPane.style.left = '280px'

      // 3. Remaining stale spring frames (moving + settle) must not clobber instance #2.
      await act(async () => {
        flushRaf(t0 + 48)
        flushRaf(t0 + 96)
        flushRaf(t0 + 2000)
      })
      assert.equal(center.style.marginLeft, '')
      assert.equal(readMarginLeft(), '280px')
      assert.equal(readLeftInset(), '280px')
      assert.equal(sharedPane.style.left, '280px')

      // 4. Unmounting stale instance #1 must not clear instance #2's margin or inset.
      await act(async () => {
        root1.unmount()
      })
      assert.equal(readMarginLeft(), '280px')
      assert.equal(readLeftInset(), '280px')
      assert.equal(sharedPane.style.left, '280px')

      // 5. Unmounting active instance #2 releases both margin and --bt-left-inset.
      await act(async () => {
        root2.unmount()
      })
      assert.equal(readMarginLeft(), '')
      assert.equal(readLeftInset(), '0px')
    } finally {
      await act(async () => {
        root1.unmount()
        root2.unmount()
      })
    }
  })
})

test('superseded TeamSidebar edge drag cannot overwrite a newer instance offset on move, end, or unmount', async (t) => {
  await withDom(t, async ({ win, document, flushRaf, readMarginLeft, readLeftInset }) => {
    const { TeamSidebar, chatRoom } = loadBundle()
    const center = document.querySelector('[data-bt-center]')
    const sharedPane = document.querySelector('.bt-pane')
    const root1 = createRoot(document.getElementById('m1'))
    const root2 = createRoot(document.getElementById('m2'))
    const frame = observable({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })
    const sharedPref = observable('open')
    const sharedActions = {
      setPanelYieldCalls: 0,
      setLeftDrawerCalls: 0,
      setSidebarWidthCalls: 0,
      setSidebarPrefCalls: 0,
      setPanelYield() { sharedActions.setPanelYieldCalls += 1 },
      setLeftDrawer() { sharedActions.setLeftDrawerCalls += 1 },
      setSidebarWidth(w) {
        sharedActions.setSidebarWidthCalls += 1
        frame.set({ ...frame.getSnapshot(), sidebarWidth: w })
      },
      setSidebarPref(v) {
        sharedActions.setSidebarPrefCalls += 1
        sharedPref.set(v)
      },
    }
    const makeSharedProps = () => {
      const base = makeSidebarProps(sharedPref, frame)
      return {
        ...base,
        actions: {
          ...base.actions,
          setPanelYield: sharedActions.setPanelYield,
          setLeftDrawer: sharedActions.setLeftDrawer,
          setSidebarWidth: sharedActions.setSidebarWidth,
          setSidebarPref: sharedActions.setSidebarPref,
        },
      }
    }

    const readRoomTransition = () => {
      for (const style of document.head.querySelectorAll('style')) {
        const rule = style.sheet?.cssRules?.[0]
        if (rule?.selectorText === '[data-bt-center]') return rule.style.getPropertyValue('transition')
      }
      return ''
    }

    try {
      await act(async () => {
        root1.render(h(TeamSidebar, makeSharedProps()))
      })
      const grip1 = document.querySelector('.bt-leftcol-grip')
      assert.ok(grip1)

      // Start dragging instance #1 from a declarative 280px pane and move to 340px.
      sharedPane.style.left = '280px'
      await act(async () => {
        grip1.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
        grip1.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 340, bubbles: true }))
      })
      assert.equal(center.style.marginLeft, '340px')
      assert.equal(center.style.transition, 'none')
      assert.equal(sharedPane.style.left, '340px')
      assert.equal(readRoomTransition(), 'none')

      // Mount instance #2 while instance #1's drag is still live.
      // Taking over left ownership must release the superseded drag's hold & inline
      // transition AND restore the kept .bt-pane back to its pre-drag declarative left.
      await act(async () => {
        root2.render(h(TeamSidebar, makeSharedProps()))
      })
      assert.equal(center.style.marginLeft, '')
      assert.equal(center.style.transition, '')
      assert.equal(readRoomTransition(), '')
      assert.equal(readMarginLeft(), '280px')
      assert.equal(readLeftInset(), '280px')
      assert.equal(sharedPane.style.left, '280px')
      assert.equal(frame.getSnapshot().sidebarWidth, 280)
      assert.equal(sharedPref.getSnapshot(), 'open')
      assert.equal(sharedActions.setSidebarWidthCalls, 0)
      assert.equal(sharedActions.setSidebarPrefCalls, 0)
      assert.equal(sharedActions.setLeftDrawerCalls, 0)
      assert.equal(sharedActions.setPanelYieldCalls, 0)

      // Subsequent drag moves, release, and unmount on stale instance #1 must not clobber instance #2
      // or leave transition holds stuck.
      await act(async () => {
        grip1.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 360, bubbles: true }))
        grip1.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 360, bubbles: true }))
        root1.unmount()
      })
      assert.equal(center.style.marginLeft, '')
      assert.equal(center.style.transition, '')
      assert.equal(readRoomTransition(), '')
      assert.equal(readMarginLeft(), '280px')
      assert.equal(readLeftInset(), '280px')
      assert.equal(sharedPane.style.left, '280px')
      assert.equal(frame.getSnapshot().sidebarWidth, 280)
      assert.equal(sharedPref.getSnapshot(), 'open')
      assert.equal(sharedActions.setSidebarWidthCalls, 0)
      assert.equal(sharedActions.setSidebarPrefCalls, 0)
      assert.equal(sharedActions.setLeftDrawerCalls, 0)
      assert.equal(sharedActions.setPanelYieldCalls, 0)

      // If React already committed a newer declarative pane left before claimLeft runs,
      // superseding the old owner must keep React's fresh value instead of reverting it.
      const ownerP1 = Symbol('pane-1')
      const ownerP2 = Symbol('pane-2')
      chatRoom.claimLeft(ownerP1)
      sharedPane.style.left = '280px'
      chatRoom.setPaneLeft(sharedPane, 340, ownerP1)
      sharedPane.style.left = '240px'
      chatRoom.claimLeft(ownerP2)
      assert.equal(sharedPane.style.left, '240px')

      // Case 1: right-pane rule-only hold (resizing/view switch) survives left-owner supersession,
      // while the superseded left drag's inline column transition is cleared immediately.
      const ownerX = Symbol('left-x')
      const ownerY = Symbol('left-y')
      chatRoom.claimLeft(ownerX)
      chatRoom.hold(true) // unscoped right-pane rule hold only (no right inline drag)
      chatRoom.hold(true, ownerX)
      chatRoom.setColumnTransition(center, 'none', ownerX)
      chatRoom.claimLeft(ownerY)
      assert.equal(readRoomTransition(), 'none')
      assert.equal(center.style.transition, '')
      chatRoom.hold(false)
      flushRaf(16)
      flushRaf(32)
      assert.equal(readRoomTransition(), '')

      // Case 2: concurrent right-pane inline drag keeps inline column transition across
      // left-owner supersession until the right-pane drag itself finishes.
      const ownerZ = Symbol('left-z')
      chatRoom.claimLeft(ownerY)
      chatRoom.hold(true)
      chatRoom.setColumnTransition(center, 'none') // unscoped right-pane inline drag
      chatRoom.hold(true, ownerY)
      chatRoom.setColumnTransition(center, 'none', ownerY)
      chatRoom.claimLeft(ownerZ)
      assert.equal(readRoomTransition(), 'none')
      assert.equal(center.style.transition, 'none')
      chatRoom.clearColumnTransitions([center])
      chatRoom.hold(false)
      flushRaf(48)
      flushRaf(64)
      assert.equal(center.style.transition, '')
      assert.equal(readRoomTransition(), '')
    } finally {
      await act(async () => {
        root1.unmount()
        root2.unmount()
      })
    }
  })
})

test('committed drag pane left survives settle-window remount, superseded pointerdown cannot steal, and hidden sibling cannot clobber open owner', async (t) => {
  await withDom(t, async ({ win, document, flushRaf, readMarginLeft, readLeftInset }) => {
    const { TeamSidebar } = loadBundle()
    const sharedPane = document.querySelector('.bt-pane')
    const root1 = createRoot(document.getElementById('m1'))
    const root2 = createRoot(document.getElementById('m2'))
    const frame = observable({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })
    const sharedPref = observable('open')
    const makeProps = (pref = sharedPref) => {
      const base = makeSidebarProps(pref, frame)
      return {
        ...base,
        actions: {
          ...base.actions,
          setSidebarWidth(w) { frame.set({ ...frame.getSnapshot(), sidebarWidth: w }) },
          setSidebarPref(v) { pref.set(v) },
        },
      }
    }

    try {
      // 1. Committed open -> rail drag clears transient pane rollback immediately so remounting during settle keeps React's committed 88px.
      await act(async () => {
        root1.render(h(TeamSidebar, makeProps()))
      })
      const grip1 = document.querySelector('.bt-leftcol-grip')
      sharedPane.style.left = '280px'
      await act(async () => {
        grip1.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
        grip1.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 100, bubbles: true }))
        grip1.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 100, bubbles: true }))
      })
      assert.equal(sharedPref.getSnapshot(), 'rail')
      sharedPane.style.left = '88px' // React's committed declarative pane left
      await act(async () => {
        root2.render(h(TeamSidebar, makeProps()))
      })
      assert.equal(sharedPane.style.left, '88px', 'remount during settle window must not revert React committed 88px back to 280px')

      // 2. Superseded instance #1 cannot re-claim leftOwner via a fresh grip pointerdown.
      await act(async () => {
        grip1.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 88, bubbles: true }))
        grip1.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 320, bubbles: true }))
        grip1.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 320, bubbles: true }))
      })
      assert.equal(sharedPref.getSnapshot(), 'rail', 'superseded pointerdown must not hijack ownership or mutate shared store')
      assert.equal(readMarginLeft(), '88px')
      assert.equal(readLeftInset(), '88px')

      // 3. A hidden sibling instance mounting alongside an active visible owner must not steal ownership or zero its margin.
      await act(async () => {
        root1.unmount()
        sharedPref.set('open')
        root2.render(h(TeamSidebar, makeProps()))
      })
      assert.equal(readMarginLeft(), '280px')
      assert.equal(readLeftInset(), '280px')
      const hiddenPref = observable('hidden')
      const hiddenRoot = createRoot(document.getElementById('m1'))
      try {
        await act(async () => {
          hiddenRoot.render(h(TeamSidebar, makeProps(hiddenPref)))
        })
        assert.equal(readMarginLeft(), '280px', 'hidden sibling must not zero active open owner margin')
        assert.equal(readLeftInset(), '280px', 'hidden sibling must not zero active open owner inset')
      } finally {
        await act(async () => { hiddenRoot.unmount() })
      }

      // 4. Uncommitted cross-threshold drag flushed in its own act retains pane rollback baseline on remount before pointerup.
      sharedPane.style.left = '280px'
      const grip2 = document.querySelector('.bt-leftcol-grip')
      assert.ok(grip2)
      await act(async () => {
        grip2.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
        grip2.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 100, bubbles: true }))
      })
      assert.equal(sharedPane.style.left, '88px')
      const root3 = createRoot(document.getElementById('m1'))
      try {
        await act(async () => {
          root3.render(h(TeamSidebar, makeProps()))
        })
        assert.equal(sharedPane.style.left, '280px', 'remount before pointerup must restore pane to pre-drag 280px even after cross-threshold setDrag render')
      } finally {
        await act(async () => {
          root2.unmount()
          root3.unmount()
        })
      }

      // 5. Hidden sibling mounting FIRST (when leftOwner is null) is never adopted/blacklisted and can later open normally.
      const firstHiddenPref = observable('hidden')
      const visiblePref = observable('open')
      const firstHiddenRoot = createRoot(document.getElementById('m1'))
      const visibleRoot = createRoot(document.getElementById('m2'))
      try {
        await act(async () => {
          firstHiddenRoot.render(h(TeamSidebar, makeProps(firstHiddenPref)))
        })
        await act(async () => {
          visibleRoot.render(h(TeamSidebar, makeProps(visiblePref)))
        })
        assert.equal(readMarginLeft(), '280px')
        await act(async () => {
          visibleRoot.unmount()
        })
        await act(async () => {
          firstHiddenPref.set('open')
          firstHiddenRoot.render(h(TeamSidebar, makeProps(firstHiddenPref)))
        })
        for (let now = 16; now <= 1500; now += 16) flushRaf(now)
        assert.equal(readMarginLeft(), '280px', 'initially-hidden instance can claim leftOwner when later opened')
        assert.equal(readLeftInset(), '280px')

        // 6. Reverse unmount: when A and B are both open and newer B unmounts FIRST,
        // ownership and 280px layout automatically hand back to surviving A without re-rendering A.
        const visibleRoot2 = createRoot(document.getElementById('m2'))
        try {
          await act(async () => {
            visibleRoot2.render(h(TeamSidebar, makeProps(visiblePref)))
          })
          assert.equal(readMarginLeft(), '280px')
          await act(async () => {
            visibleRoot2.unmount()
          })
          assert.equal(readMarginLeft(), '280px', 'surviving older visible owner automatically restores margin on reverse unmount')
          assert.equal(readLeftInset(), '280px')
        } finally {
          await act(async () => { visibleRoot2.unmount() })
        }
      } finally {
        await act(async () => {
          visibleRoot.unmount()
          firstHiddenRoot.unmount()
        })
      }
    } finally {
      await act(async () => {
        root1.unmount()
        root2.unmount()
      })
    }
  })
})

test('correctRoom and ResizeObserver measure only the active owner column when an older open column precedes it in the DOM', async (t) => {
  await withDom(t, async ({ win, document, flushRaf, readMarginLeft, readLeftInset }) => {
    const center = document.querySelector('[data-bt-center]')
    const prevRO = globalThis.ResizeObserver
    const prevWinRO = win.ResizeObserver
    const observedByInstance = []
    class FakeResizeObserver {
      constructor(cb) {
        this.cb = cb
        this.targets = []
        observedByInstance.push(this)
      }
      observe(el) { this.targets.push(el) }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver
    win.ResizeObserver = FakeResizeObserver
    const { TeamSidebar } = loadBundle()

    const rootA = createRoot(document.getElementById('m1'))
    const rootB = createRoot(document.getElementById('m2'))
    const frame = observable({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })
    const prefA = observable('open')
    const prefB = observable('rail')
    const origCenterRect = center.getBoundingClientRect.bind(center)
    center.getBoundingClientRect = () => ({
      ...origCenterRect(),
      left: parseFloat(readMarginLeft()) || 0,
      top: 0,
      right: 1280,
      bottom: 800,
      width: 1280,
      height: 800,
    })

    try {
      // 1. Old open-width TeamSidebar A mounts first; its `.bt-leftcol` appears first in document.body.
      await act(async () => {
        rootA.render(h(TeamSidebar, makeSidebarProps(prefA, frame)))
      })
      const colsAfterA = [...document.querySelectorAll('.bt-leftcol')]
      assert.equal(colsAfterA.length, 1)
      const colA = colsAfterA[0]
      colA.getBoundingClientRect = () => ({ left: 0, right: 280, top: 0, bottom: 800, width: 280, height: 800 })
      assert.equal(readMarginLeft(), '280px')

      // 2. New rail-width TeamSidebar B mounts before A unmounts and becomes leftOwner.
      observedByInstance.length = 0
      await act(async () => {
        rootB.render(h(TeamSidebar, makeSidebarProps(prefB, frame)))
      })
      const colsAfterB = [...document.querySelectorAll('.bt-leftcol')]
      assert.equal(colsAfterB.length, 2)
      const colB = colsAfterB[1]
      assert.equal(document.querySelector('.bt-leftcol'), colA, 'precondition: old open colA is first in DOM')
      colB.getBoundingClientRect = () => ({ left: 0, right: 88, top: 0, bottom: 800, width: 88, height: 800 })

      // Flush springs so B settles at 88px and trigger B's ResizeObserver callback (correctRoom).
      for (let now = 16; now <= 1500; now += 16) flushRaf(now)
      const observerB = observedByInstance.find(obs => obs.targets.includes(colB))
      assert.ok(observerB, 'new owner B must observe its own column')
      assert.equal(observerB.targets.includes(colA), false, 'new owner B must NOT observe old column A')
      observerB.cb()

      // B must measure only colB (88px) and never widen finalMargin to colA's 280px.
      assert.equal(readMarginLeft(), '88px', 'correctRoom must not measure old open colA ahead of owner colB')
      assert.equal(readLeftInset(), '88px', 'chatRoom left inset must remain at owner colB width (88px)')

      // 3. Unmounting old A leaves B cleanly at 88px.
      await act(async () => {
        rootA.unmount()
      })
      observerB.cb()
      assert.equal(readMarginLeft(), '88px')
      assert.equal(readLeftInset(), '88px')
    } finally {
      globalThis.ResizeObserver = prevRO
      win.ResizeObserver = prevWinRO
      await act(async () => {
        rootA.unmount()
        rootB.unmount()
      })
    }
  })
})
