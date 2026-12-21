import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  attachMouseNavigation,
  createMouseNavDispatcher,
  mouseSideButtonDirection,
} from '../src/client/mouse-navigation.js'
import {
  canonicalNavigationTarget,
  createSessionHistory,
  isNavigationTargetReachable,
  isSessionNavigationBlocked,
} from '../src/client/session-history.js'
import { setShortcutRecording } from '../src/client/shortcuts-model.js'
import { indexRoster } from '../src/client/sources.js'

function makeRoster({
  bots = [
    { id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'], name: 'Alpha' },
    { id: 'bot-b', sessionId: 'bot-b-p2', parts: ['bot-b', 'bot-b-p2'], name: 'Beta' },
    { id: 'bot-c', sessionId: 'bot-c', parts: ['bot-c'], name: 'Gamma' },
  ],
  rooms = [
    { id: 'room-1', sessionId: 'room-1-p2', ownParts: ['room-1', 'room-1-p2'], name: 'Design', members: ['bot-a', 'bot-b'] },
  ],
  agents = [
    { id: 'agent-1', sessions: ['classic-1', 'classic-2'] },
  ],
  ready = true,
} = {}) {
  return { ...indexRoster({ bots, rooms, agents }), ready }
}

function makeMouseEvent(button, extra = {}) {
  let prevented = false
  return {
    button,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    preventDefault() { prevented = true },
    get defaultPrevented() { return prevented },
    ...extra,
  }
}

describe('canonicalNavigationTarget & isNavigationTargetReachable', () => {
  it('normalizes Bot and room part ids to stable entity ids and distinguishes Inbox / Classic sessions', () => {
    const roster = makeRoster()
    assert.deepEqual(
      canonicalNavigationTarget({ shownId: 'bot-b-p2', roster, ui: { inbox: false }, surfaceMode: 'bot' }),
      { kind: 'session', id: 'bot-b', surface: 'bot' },
    )
    assert.deepEqual(
      canonicalNavigationTarget({ shownId: 'room-1-p2', roster, ui: { inbox: false }, surfaceMode: 'bot' }),
      { kind: 'session', id: 'room-1', surface: 'bot' },
    )
    assert.deepEqual(
      canonicalNavigationTarget({ shownId: 'classic-1', roster, ui: { inbox: false }, surfaceMode: 'agent' }),
      { kind: 'session', id: 'classic-1', surface: 'agent' },
    )
    assert.deepEqual(
      canonicalNavigationTarget({ shownId: 'classic-1', roster, ui: { inbox: false }, surfaceMode: 'bot' }),
      { kind: 'session', id: 'classic-1', surface: 'bot' },
    )
    assert.deepEqual(
      canonicalNavigationTarget({ shownId: 'bot-a', roster, ui: { inbox: true }, surfaceMode: 'bot' }),
      { kind: 'inbox', surface: 'bot' },
    )
    assert.equal(
      canonicalNavigationTarget({ shownId: 'bot-a', roster: makeRoster({ ready: false }), ui: { inbox: false }, surfaceMode: 'bot' }),
      null,
    )
  })

  it('checks reachability against live roster entities', () => {
    const roster = makeRoster()
    assert.equal(isNavigationTargetReachable({ kind: 'session', id: 'bot-b', surface: 'bot' }, { roster }), true)
    assert.equal(isNavigationTargetReachable({ kind: 'session', id: 'room-1', surface: 'bot' }, { roster }), true)
    assert.equal(isNavigationTargetReachable({ kind: 'session', id: 'classic-2', surface: 'agent' }, { roster }), true)
    assert.equal(isNavigationTargetReachable({ kind: 'session', id: 'gone-bot', surface: 'bot' }, { roster }), false)
    assert.equal(isNavigationTargetReachable({ kind: 'inbox', surface: 'bot' }, { roster, canOpenInbox: true }), true)
    assert.equal(isNavigationTargetReachable({ kind: 'inbox', surface: 'bot' }, { roster, canOpenInbox: false }), false)
  })
})

describe('createSessionHistory', () => {
  it('supports back/forward traversal, consecutive deduplication, and forward-branch truncation', () => {
    let clock = 1000
    const history = createSessionHistory({ now: () => clock })
    const a = { kind: 'session', id: 'bot-a', surface: 'bot' }
    const b = { kind: 'session', id: 'room-1', surface: 'bot' }
    const c = { kind: 'session', id: 'bot-c', surface: 'bot' }
    const inbox = { kind: 'inbox', surface: 'bot' }

    assert.equal(history.record(a), true)
    assert.equal(history.record(a), false)
    assert.equal(history.record(b), true)
    assert.equal(history.record(inbox), true)
    assert.equal(history.snapshot().index, 2)

    assert.deepEqual(history.step('back'), b)
    history.sync(b)
    // Consecutive duplicate on current entry must not clear forward stack.
    assert.equal(history.sync(b), false)
    assert.equal(history.canGo('forward'), true)

    assert.deepEqual(history.step('back'), a)
    history.sync(a)
    assert.equal(history.step('back'), null)

    assert.deepEqual(history.step('forward'), b)
    history.sync(b)
    assert.deepEqual(history.step('forward'), inbox)
    history.sync(inbox)
    assert.equal(history.step('forward'), null)

    // Step back to room-1, then branch to bot-c: forward entry (inbox) is truncated.
    assert.deepEqual(history.step('back'), b)
    history.sync(b)
    assert.equal(history.record(c), true)
    assert.equal(history.canGo('forward'), false)
    assert.deepEqual(history.snapshot().entries, [a, b, c])
  })

  it('keeps part rollovers on the same canonical Bot/room without duplicating or clearing forward history', () => {
    const history = createSessionHistory()
    const rosterBefore = makeRoster({
      bots: [
        { id: 'bot-a', sessionId: 'bot-a-p1', parts: ['bot-a', 'bot-a-p1'], name: 'Alpha' },
        { id: 'bot-b', sessionId: 'bot-b-p1', parts: ['bot-b', 'bot-b-p1'], name: 'Beta' },
      ],
    })
    const rosterAfter = makeRoster({
      bots: [
        { id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p1', 'bot-a-p2'], name: 'Alpha' },
        { id: 'bot-b', sessionId: 'bot-b-p1', parts: ['bot-b', 'bot-b-p1'], name: 'Beta' },
      ],
    })
    history.sync(canonicalNavigationTarget({ shownId: 'bot-a-p1', roster: rosterBefore, surfaceMode: 'bot' }))
    history.sync(canonicalNavigationTarget({ shownId: 'bot-b-p1', roster: rosterBefore, surfaceMode: 'bot' }))
    const backTarget = history.step('back')
    assert.deepEqual(backTarget, { kind: 'session', id: 'bot-a', surface: 'bot' })
    history.sync(canonicalNavigationTarget({ shownId: 'bot-a-p1', roster: rosterBefore, surfaceMode: 'bot' }))

    // Part rollover while viewing bot-a must neither duplicate nor clear forward entry bot-b.
    assert.equal(
      history.sync(canonicalNavigationTarget({ shownId: 'bot-a-p2', roster: rosterAfter, surfaceMode: 'bot' })),
      false,
    )
    assert.equal(history.snapshot().entries.length, 2)
    assert.deepEqual(history.step('forward'), { kind: 'session', id: 'bot-b', surface: 'bot' })
  })

  it('skips deleted sessions and collapses newly adjacent duplicates', () => {
    const history = createSessionHistory()
    const x = { kind: 'session', id: 'bot-x', surface: 'bot' }
    const a = { kind: 'session', id: 'bot-a', surface: 'bot' }
    const b = { kind: 'session', id: 'bot-b', surface: 'bot' }

    history.record(x)
    history.record(a)
    history.record(b)
    history.record(a)

    // Delete bot-b: stepping back from the second bot-a must skip both dead bot-b and duplicate bot-a to reach bot-x.
    const alive = new Set(['bot-x', 'bot-a'])
    const isReachable = entry => alive.has(entry.id)

    assert.deepEqual(history.step('back', isReachable), x)
    assert.deepEqual(history.snapshot(), { entries: [x, a], index: 0 })
    assert.deepEqual(history.step('forward', isReachable), a)
    assert.deepEqual(history.snapshot(), { entries: [x, a], index: 1 })
  })

  it('enforces maxEntries cap by trimming oldest entries and adjusting cursor', () => {
    const history = createSessionHistory({ maxEntries: 3 })
    for (const id of ['b1', 'b2', 'b3', 'b4', 'b5']) {
      history.record({ kind: 'session', id, surface: 'bot' })
    }
    assert.deepEqual(history.snapshot(), {
      entries: [
        { kind: 'session', id: 'b3', surface: 'bot' },
        { kind: 'session', id: 'b4', surface: 'bot' },
        { kind: 'session', id: 'b5', surface: 'bot' },
      ],
      index: 2,
    })
  })

  it('ignores stale async syncs while traveling regardless of delay and settles on landing or fresh navigation', () => {
    const history = createSessionHistory()
    const a = { kind: 'session', id: 'bot-a', surface: 'bot' }
    const b = { kind: 'session', id: 'bot-b', surface: 'bot' }
    const c = { kind: 'session', id: 'bot-c', surface: 'bot' }
    const d = { kind: 'session', id: 'bot-d', surface: 'bot' }

    history.sync(a)
    history.sync(b)
    history.sync(c)

    // Single slow async Back (c -> b): repeated unrelated sync(c) ticks must NEVER corrupt history.
    assert.deepEqual(history.step('back'), b)
    assert.equal(history.sync(c), false)
    assert.equal(history.sync(c), false)
    assert.deepEqual(history.snapshot(), { entries: [a, b, c], index: 1 })
    // Host finally lands on b: settles cleanly without pushing a duplicate; next Back reaches a.
    assert.equal(history.sync(b), false)
    assert.deepEqual(history.snapshot(), { entries: [a, b, c], index: 1 })
    assert.deepEqual(history.step('forward'), c)
    assert.equal(history.sync(c), false)

    // Rapid double-back before async host finishes switching away from c.
    assert.deepEqual(history.step('back'), b)
    assert.deepEqual(history.step('back'), a)

    // Host emits stale syncs for c and intermediate b while transitioning: forward stack stays intact.
    assert.equal(history.sync(c), false)
    assert.equal(history.sync(b), false)
    assert.deepEqual(history.snapshot(), { entries: [a, b, c], index: 0 })

    // Host lands on a: settles pending travel cleanly.
    assert.equal(history.sync(a), false)
    assert.deepEqual(history.step('forward'), b)

    // If user actively navigates to a brand-new session d before b lands, pending clears and d records.
    assert.equal(history.sync(d), true)
    assert.deepEqual(history.snapshot(), { entries: [a, b, d], index: 2 })
  })
})

describe('mouseSideButtonDirection, modal blocking, and deduplication', () => {
  it('recognizes unmodified button 3/4 and ignores regular buttons, modifiers, and webview targets', () => {
    assert.equal(mouseSideButtonDirection(makeMouseEvent(3)), 'back')
    assert.equal(mouseSideButtonDirection(makeMouseEvent(4)), 'forward')
    assert.equal(mouseSideButtonDirection(makeMouseEvent(0)), null)
    assert.equal(mouseSideButtonDirection(makeMouseEvent(1)), null)
    assert.equal(mouseSideButtonDirection(makeMouseEvent(2)), null)
    assert.equal(mouseSideButtonDirection(makeMouseEvent(3, { ctrlKey: true })), null)
    assert.equal(mouseSideButtonDirection(makeMouseEvent(4, { metaKey: true })), null)
    assert.equal(mouseSideButtonDirection(makeMouseEvent(3, { shiftKey: true })), null)
    assert.equal(mouseSideButtonDirection(makeMouseEvent(3, { altKey: true })), null)
    assert.equal(
      mouseSideButtonDirection(makeMouseEvent(3, { target: { closest: sel => (sel === 'webview' ? {} : null) } })),
      null,
    )
  })

  it('deduplicates mouseup/auxclick in either order and pairs out-of-order cross-channel IPC echoes 1-to-1', () => {
    let clock = 100
    const calls = []
    const dispatcher = createMouseNavDispatcher({
      onNavigate: dir => calls.push(dir),
      now: () => clock,
      crossChannelWindowMs: 250,
      auxClickWindowMs: 200,
    })

    // Click 1: mousedown -> mouseup -> auxclick -> slow IPC echo at 180ms (must fire ONCE).
    const down1 = makeMouseEvent(3)
    const up1 = makeMouseEvent(3)
    const aux1 = makeMouseEvent(3)
    assert.equal(dispatcher.handleMouseDown(down1), true)
    assert.equal(down1.defaultPrevented, true)
    assert.equal(dispatcher.handleMouseUp(up1), true)
    assert.equal(up1.defaultPrevented, true)
    clock += 2
    assert.equal(dispatcher.handleAuxClick(aux1), true)
    assert.equal(aux1.defaultPrevented, true)
    clock += 178
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(calls, ['back'])

    // Rapid out-of-order double-click: dom1 (t+0), dom2 (t+60), late ipc1 (t+70), ipc2 (t+80) -> fires TWICE!
    clock += 300
    dispatcher.handleMouseDown(makeMouseEvent(3))
    dispatcher.handleMouseUp(makeMouseEvent(3))
    clock += 60
    dispatcher.handleMouseDown(makeMouseEvent(3))
    dispatcher.handleMouseUp(makeMouseEvent(3))
    clock += 10
    assert.equal(dispatcher.handleAppCommand('back'), false)
    clock += 10
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(calls, ['back', 'back', 'back'])

    // Click 4: app-command arrives BEFORE DOM mouseup (Windows reverse ordering) -> fires ONCE.
    clock += 300
    assert.equal(dispatcher.handleAppCommand('forward'), true)
    clock += 6
    dispatcher.handleMouseUp(makeMouseEvent(4))
    dispatcher.handleAuxClick(makeMouseEvent(4))
    assert.deepEqual(calls, ['back', 'back', 'back', 'forward'])

    // Click 5: auxclick fires BEFORE mouseup -> still fires ONCE.
    clock += 300
    const auxFirst = makeMouseEvent(4)
    const upSecond = makeMouseEvent(4)
    dispatcher.handleAuxClick(auxFirst)
    clock += 2
    dispatcher.handleMouseUp(upSecond)
    assert.equal(auxFirst.defaultPrevented, true)
    assert.equal(upSecond.defaultPrevented, true)
    assert.deepEqual(calls, ['back', 'back', 'back', 'forward', 'forward'])
  })

  it('prevents default browser navigation even while a modal blocks session switching', () => {
    let blocked = true
    const calls = []
    const listeners = new Map()
    let ipcHandler = null
    const win = {
      addEventListener(type, fn, capture) {
        listeners.set(`${type}:${capture ? 'c' : 'b'}`, fn)
      },
      removeEventListener(type, fn, capture) {
        if (listeners.get(`${type}:${capture ? 'c' : 'b'}`) === fn) listeners.delete(`${type}:${capture ? 'c' : 'b'}`)
      },
    }
    const bridge = {
      onNavigateHistory(fn) {
        ipcHandler = fn
        return () => { ipcHandler = null }
      },
    }
    const dispose = attachMouseNavigation({
      target: win,
      bridge,
      isBlocked: () => blocked,
      onNavigate: dir => calls.push(dir),
    })

    const down = makeMouseEvent(3)
    const up = makeMouseEvent(3)
    listeners.get('mousedown:c')(down)
    listeners.get('mouseup:c')(up)
    ipcHandler('back')
    assert.equal(down.defaultPrevented, true)
    assert.equal(up.defaultPrevented, true)
    assert.deepEqual(calls, [])

    blocked = false
    listeners.get('mouseup:c')(makeMouseEvent(4))
    assert.deepEqual(calls, ['forward'])

    dispose()
    assert.equal(listeners.size, 0)
    assert.equal(ipcHandler, null)
  })

  it('blocks foreground modals and shortcut recording while allowing Inbox navigation', () => {
    const inboxModal = {
      classList: { contains: name => name === 'bt-ib-page' },
      closest: sel => (sel === '.bt-ib-pane' ? {} : null),
    }
    const leavingModal = {
      classList: { contains: () => false },
      closest: sel => (sel === '[data-leaving]' ? {} : null),
    }
    const lightboxModal = {
      classList: { contains: () => false },
      closest: () => null,
    }
    const docWith = nodes => ({ querySelectorAll: () => nodes })

    assert.equal(isSessionNavigationBlocked({ ui: { inbox: true }, doc: docWith([inboxModal]) }), false)
    assert.equal(isSessionNavigationBlocked({ ui: {}, doc: docWith([leavingModal]) }), false)
    assert.equal(isSessionNavigationBlocked({ ui: {}, doc: docWith([lightboxModal]) }), true)
    assert.equal(isSessionNavigationBlocked({ ui: { settings: { page: 'overview' } }, doc: docWith([]) }), true)
    assert.equal(isSessionNavigationBlocked({ ui: { palette: { token: 1 } }, doc: docWith([]) }), true)
    assert.equal(isSessionNavigationBlocked({ ui: { shortcuts: true }, doc: docWith([]) }), true)
    assert.equal(isSessionNavigationBlocked({ ui: { memory: 'bot-a' }, doc: docWith([]) }), true)

    setShortcutRecording(true)
    try {
      assert.equal(isSessionNavigationBlocked({ ui: {}, doc: docWith([]) }), true)
    } finally {
      setShortcutRecording(false)
    }
    assert.equal(isSessionNavigationBlocked({ ui: {}, doc: docWith([]) }), false)
  })

  it('supports unified shortcut mode: honors custom bindings, unbinds, modal preventDefault, and recording forwarding', () => {
    let clock = 100
    const commands = []
    const recorded = []
    let recording = false
    let modal = null
    let overrides = {}
    const resolve = event => {
      const code = event.code ?? (event.button === 3 ? 'MouseBack' : event.button === 4 ? 'MouseForward' : '')
      if (!code) return { id: null, matchedId: null, bound: false }
      const backTarget = Object.prototype.hasOwnProperty.call(overrides, 'MouseBack') ? overrides.MouseBack : 'history-back'
      const matchedId = code === 'MouseBack' ? backTarget : null
      if (!matchedId) return { id: null, matchedId: null, bound: false }
      if (recording || modal === 'settings') return { id: null, matchedId, bound: true }
      return { id: matchedId, matchedId, bound: true }
    }
    const dispatcher = createMouseNavDispatcher({
      resolveEvent: resolve,
      onCommand: id => commands.push(id),
      isRecording: () => recording,
      recordFromAppCommand: binding => { recorded.push(binding); return true },
      now: () => clock,
    })

    // Default bound MouseBack triggers history-back once even with DOM + IPC echo.
    const down1 = makeMouseEvent(3)
    const up1 = makeMouseEvent(3)
    assert.equal(dispatcher.handleMouseDown(down1), true)
    assert.equal(down1.defaultPrevented, true)
    assert.equal(dispatcher.handleMouseUp(up1), true)
    assert.equal(up1.defaultPrevented, true)
    clock += 10
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(commands, ['history-back'])

    // Modal blocks command execution but still prevents default browser navigation.
    clock += 300
    modal = 'settings'
    const upModal = makeMouseEvent(3)
    assert.equal(dispatcher.handleMouseUp(upModal), true)
    assert.equal(upModal.defaultPrevented, true)
    assert.deepEqual(commands, ['history-back'])
    modal = null

    // Unbound MouseBack neither intercepts nor prevents default.
    clock += 300
    overrides = { MouseBack: null }
    const downUnbound = makeMouseEvent(3)
    const upUnbound = makeMouseEvent(3)
    assert.equal(dispatcher.handleMouseDown(downUnbound), false)
    assert.equal(downUnbound.defaultPrevented, false)
    assert.equal(dispatcher.handleMouseUp(upUnbound), false)
    assert.equal(upUnbound.defaultPrevented, false)
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(commands, ['history-back'])

    // Rebinding MouseBack to another command (e.g. browser) dispatches that command.
    clock += 300
    overrides = { MouseBack: 'browser' }
    dispatcher.handleMouseUp(makeMouseEvent(3))
    assert.deepEqual(commands, ['history-back', 'browser'])

    // Recording mode: DOM mouseup suppresses companion IPC echo; standalone IPC forwards to recorder.
    clock += 300
    recording = true
    const recUp = makeMouseEvent(3)
    assert.equal(dispatcher.handleMouseUp(recUp), true)
    assert.equal(recUp.defaultPrevented, true)
    clock += 5
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(recorded, [])

    clock += 300
    assert.equal(dispatcher.handleAppCommand('forward'), true)
    assert.deepEqual(recorded, [{ code: 'MouseForward', mod: false, ctrl: false, alt: false, shift: false }])
    recording = false
  })

  it('prevents modifier-blind Windows app-command echoes from firing on chord mismatch or clobbering modified bindings', () => {
    let clock = 100
    const commands = []
    const recorded = []
    let recording = false
    // Track required modifier: null = bare MouseBack -> history-back; 'ctrl' = Ctrl+MouseBack -> history-back.
    let requiredMod = null
    const resolve = (event) => {
      const code = event.code ?? (event.button === 3 ? 'MouseBack' : event.button === 4 ? 'MouseForward' : '')
      if (code !== 'MouseBack') return { id: null, matchedId: null, bound: false }
      const hasCtrl = Boolean(event.ctrlKey)
      const hasOther = Boolean(event.altKey || event.shiftKey || event.metaKey)
      const match = requiredMod === 'ctrl' ? (hasCtrl && !hasOther) : (!hasCtrl && !hasOther)
      if (!match) return { id: null, matchedId: null, bound: false }
      return { id: 'history-back', matchedId: 'history-back', bound: true }
    }
    const dispatcher = createMouseNavDispatcher({
      resolveEvent: resolve,
      onCommand: id => commands.push(id),
      isRecording: () => recording,
      recordFromAppCommand: binding => { recorded.push(binding); return true },
      now: () => clock,
    })

    // 1. Windows DOM-first: bare MouseBack bound, user holds Ctrl + clicks MouseBack.
    // DOM ignores chord mismatch, claims cross-channel pair, and absorbs trailing IPC echo.
    const down1 = makeMouseEvent(3, { ctrlKey: true })
    const up1 = makeMouseEvent(3, { ctrlKey: true })
    const aux1 = makeMouseEvent(3, { ctrlKey: true })
    assert.equal(dispatcher.handleMouseDown(down1), false)
    assert.equal(down1.defaultPrevented, false)
    assert.equal(dispatcher.handleMouseUp(up1), false)
    assert.equal(up1.defaultPrevented, false)
    assert.equal(dispatcher.handleAuxClick(aux1), false)
    clock += 10
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(commands, [])

    // 2. Windows IPC-first: bare MouseBack bound, user holds Ctrl + clicks MouseBack.
    // Pending modified mousedown makes IPC defer to imminent DOM mouseup.
    clock += 300
    assert.equal(dispatcher.handleMouseDown(makeMouseEvent(3, { ctrlKey: true })), false)
    clock += 5
    assert.equal(dispatcher.handleAppCommand('back'), false)
    clock += 5
    assert.equal(dispatcher.handleMouseUp(makeMouseEvent(3, { ctrlKey: true })), false)
    assert.deepEqual(commands, [])

    // 3. Windows IPC-first with custom Ctrl+MouseBack binding:
    // Non-matching bare IPC must not poison pendingPairs or swallow subsequent DOM Ctrl+MouseBack.
    clock += 300
    requiredMod = 'ctrl'
    assert.equal(dispatcher.handleMouseDown(makeMouseEvent(3, { ctrlKey: true })), true)
    clock += 5
    assert.equal(dispatcher.handleAppCommand('back'), false)
    clock += 5
    const upCtrl = makeMouseEvent(3, { ctrlKey: true })
    assert.equal(dispatcher.handleMouseUp(upCtrl), true)
    assert.equal(upCtrl.defaultPrevented, true)
    assert.deepEqual(commands, ['history-back'])

    // Even without mousedown, an unmatched bare IPC must not poison pendingPairs.
    clock += 300
    assert.equal(dispatcher.handleAppCommand('back'), false)
    clock += 5
    assert.equal(dispatcher.handleMouseUp(makeMouseEvent(3, { ctrlKey: true })), true)
    assert.deepEqual(commands, ['history-back', 'history-back'])

    // 4. Windows IPC-first during shortcut recording with physical Shift+MouseBack:
    // Pending mousedown makes IPC defer so DOM capture records Shift+MouseBack rather than bare.
    clock += 300
    recording = true
    assert.equal(dispatcher.handleMouseDown(makeMouseEvent(3, { shiftKey: true })), true)
    clock += 5
    assert.equal(dispatcher.handleAppCommand('back'), false)
    assert.deepEqual(recorded, [])
    clock += 5
    assert.equal(dispatcher.handleMouseUp(makeMouseEvent(3, { shiftKey: true })), true)

    // Blur clears abandoned mousedown so a subsequent hardware keyboard Back key still records.
    clock += 300
    assert.equal(dispatcher.handleMouseDown(makeMouseEvent(3, { shiftKey: true })), true)
    dispatcher.handleBlur()
    clock += 5
    assert.equal(dispatcher.handleAppCommand('back'), true)
    assert.deepEqual(recorded, [{ code: 'MouseBack', mod: false, ctrl: false, alt: false, shift: false }])
    recording = false
  })
})
