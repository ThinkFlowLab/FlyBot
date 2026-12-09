import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/composer.js', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
})

let current
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: effect,
  useLayoutEffect: effect,
  useMemo: (make, deps) => {
    const cell = slot(() => ({}))
    if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback: fn => fn,
}

const listeners = new Map()
const win = {
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${Boolean(capture)}`
    if (!listeners.has(key)) listeners.set(key, new Set())
    listeners.get(key).add(fn)
  },
  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${Boolean(capture)}`
    listeners.get(key)?.delete(fn)
  },
  dispatch(type, event = {}, capture = false) {
    for (const fn of [...(listeners.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
  },
}

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  window: win,
  document: { body: {} },
  navigator: { language: 'en-US' },
  setInterval,
  clearInterval,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: () => 1,
  cancelAnimationFrame: () => {},
  AbortController,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { ComposerVoice } = module.exports

function mount(props) {
  const inst = {
    slots: [],
    effects: [],
    props,
    render(next = inst.props) {
      inst.props = next
      inst.index = 0
      current = inst
      const out = ComposerVoice(next)
      current = undefined
      for (const run of inst.effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const cell of inst.slots) cell?.stop?.()
    },
  }
  return inst
}

function all(node, check) {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...all(node.children ?? [], check)]
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('ComposerVoice shows actionable missing-speech-model banner opening deepseek-services settings', async () => {
  delete win.SpeechRecognition
  delete win.webkitSpeechRecognition
  const openedSettings = []
  const inst = mount({
    sessionId: 'b1',
    actions: {
      hasPluginMic: () => false,
      speech: () => ({
        catalog: async () => ({ ok: true, value: { providers: [], selection: { providerId: 'sensevoice' } } }),
      }),
      openVoice() {},
      openSettings: tab => openedSettings.push(tab),
    },
    inputActions: { captureInsertion: () => ({ start: 0, end: 0 }), insertText() {} },
    useRoster: s => s({ byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {} }),
    useInput: s => s({ phase: 'plain', draft: '', attachmentIds: [], queue: [] }),
    useUi: s => s({}),
    useWork: s => s({ bots: {} }),
  })
  try {
    let tree = inst.render()
    const micBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0]
    assert.ok(micBtn, 'mic button rendered')
    micBtn.props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    const banner = all(tree, n => n.props?.className === 'bt-mic-note bt-mic-note-action')[0]
    assert.ok(banner, 'actionable missing-speech-model banner appears')
    const settingsBtn = all(banner, n => n.type === 'button' && n.props?.className === 'bt-mic-note-btn')[0]
    assert.ok(settingsBtn, 'Voice settings button rendered')
    settingsBtn.props.onClick()
    assert.deepEqual(openedSettings, ['deepseek-services'])
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-mic-note bt-mic-note-action').length, 0, 'banner dismisses after opening settings')
  } finally {
    inst.unmount()
  }
})

test('ComposerVoice renders inline recording bar with waveform, timer, Cancel/Stop buttons, and auto-cancels on Esc or window blur', async () => {
  let recCount = 0
  let lastRec = null
  win.webkitSpeechRecognition = class FakeRecognition {
    constructor() {
      recCount += 1
      this.stopped = 0
      this.aborted = 0
      lastRec = this
    }
    start() { this.onstart?.() }
    stop() { this.stopped += 1; this.onend?.() }
    abort() { this.aborted += 1; this.onend?.() }
  }
  const inserted = []
  const inst = mount({
    sessionId: 'b1',
    actions: {
      speech: () => undefined,
      openVoice() {},
      openSettings() {},
    },
    inputActions: {
      captureInsertion: () => ({ start: 0, end: 0 }),
      insertText: text => inserted.push(text),
    },
    useRoster: s => s({ byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {} }),
    useInput: s => s({ phase: 'plain', draft: '', attachmentIds: [], queue: [] }),
    useUi: s => s({}),
    useWork: s => s({ bots: {} }),
  })
  try {
    // 1. Start dictation -> inline recording bar renders with 5 waveform bars, timer, Cancel (×), and Stop (✓).
    let tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0].props.onClick()
    tree = inst.render()
    assert.equal(recCount, 1)
    const bar = all(tree, n => n.props?.className === 'bt-rec-bar')[0]
    assert.ok(bar, 'inline recording bar rendered while listening')
    assert.equal(all(bar, n => n.type === 'i').length, 5, '5 live waveform bars rendered')
    assert.ok(all(bar, n => n.props?.className === 'bt-rec-time')[0], 'elapsed timer rendered')
    const cancelBtn = all(bar, n => n.type === 'button' && n.props?.className === 'bt-rec-cancel')[0]
    const doneBtn = all(bar, n => n.type === 'button' && n.props?.className === 'bt-rec-done')[0]
    assert.ok(cancelBtn && doneBtn, 'separate Cancel and Stop/Transcribe buttons rendered')

    // 2. Clicking Cancel aborts dictation and hides recording bar.
    cancelBtn.props.onClick()
    tree = inst.render()
    assert.equal(lastRec.aborted, 1)
    assert.equal(all(tree, n => n.props?.className === 'bt-rec-bar').length, 0)

    // 3. Pressing Escape on window auto-cancels recording.
    all(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0].props.onClick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-rec-bar').length, 1)
    let escPrevented = false
    win.dispatch('keydown', { key: 'Escape', preventDefault() { escPrevented = true }, stopPropagation() {} }, true)
    tree = inst.render()
    assert.equal(escPrevented, true)
    assert.equal(lastRec.aborted, 1)
    assert.equal(all(tree, n => n.props?.className === 'bt-rec-bar').length, 0)

    // 4. Window blur auto-cancels recording.
    all(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0].props.onClick()
    tree = inst.render()
    win.dispatch('blur', {}, false)
    tree = inst.render()
    assert.equal(lastRec.aborted, 1)
    assert.equal(all(tree, n => n.props?.className === 'bt-rec-bar').length, 0)

    // 5. Clicking Stop/Transcribe finishes dictation cleanly via stop().
    all(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0].props.onClick()
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'bt-rec-done')[0].props.onClick()
    tree = inst.render()
    assert.equal(lastRec.stopped, 1)
    assert.equal(all(tree, n => n.props?.className === 'bt-rec-bar').length, 0)
  } finally {
    inst.unmount()
    delete win.webkitSpeechRecognition
  }
})
