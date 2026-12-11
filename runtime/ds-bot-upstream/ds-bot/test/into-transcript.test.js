import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const REPO = dirname(PLUGIN)
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

function requireReactPkg(specifier) {
  for (const anchor of [join(PLUGIN, 'package.json'), join(REPO, 'app', 'package.json')]) {
    try {
      return createRequire(anchor)(specifier)
    } catch { /* try next */ }
  }
  throw new Error(`Could not resolve ${specifier} from ds-bot or app node_modules`)
}

const { build } = requireReactPkg('esbuild')

const React = requireReactPkg('react')
const ReactDOM = requireReactPkg('react-dom')
const { createRoot } = requireReactPkg('react-dom/client')
const { act, createElement: h, useEffect, useState } = React

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { IntoTranscript, RequestTail } from './src/client/transcript-tail.js'",
      "export { defineRequestKinds, makeTailContext } from './src/client/request-registry.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', 'deep-view/*', '@deepseek-ai/*'],
})

function loadTailModule(win) {
  const mod = { exports: {} }
  const stubDeepView = {
    BlueprintCard: ({ title }) => h('div', { className: 'bt-q' }, title),
    ViewCard: ({ title }) => h('div', { className: 'bt-q' }, title),
  }
  const fn = new Function('module', 'exports', 'require', 'window', 'document', 'MutationObserver', 'HTMLElement', 'Node', outputFiles[0].text)
  fn(
    mod,
    mod.exports,
    (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      if (id.startsWith('deep-view')) return stubDeepView
      return {}
    },
    win,
    win.document,
    win.MutationObserver,
    win.HTMLElement,
    win.Node,
  )
  return mod.exports
}

function installDom(html = '<!doctype html><html><body></body></html>') {
  const dom = new JSDOM(html)
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Node = dom.window.Node
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const tailMod = loadTailModule(dom.window)
  return {
    dom,
    document: dom.window.document,
    ...tailMod,
    dispose() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k]
        else globalThis[k] = v
      }
      dom.window.close()
    },
  }
}

const flushMutations = () => new Promise(resolve => setTimeout(resolve, 10))

test('IntoTranscript preserves component instance, textarea value, and selection across blank -> flow migration with zero unmount', async () => {
  const env = installDom(`<!doctype html><html><body>
    <main data-bt-center="">
      <div data-composer-seat="">
        <div id="dock-mount"></div>
      </div>
    </main>
  </body></html>`)
  try {
    const { document, IntoTranscript } = env
    let mounts = 0
    let unmounts = 0

    function DraftCard() {
      const [val, setVal] = useState('initial')
      useEffect(() => {
        mounts += 1
        return () => { unmounts += 1 }
      }, [])
      return h('div', { className: 'bt-tail' },
        h('textarea', {
          id: 'draft-box',
          value: val,
          onChange: e => setVal(e.target.value),
        }))
    }

    const mountPoint = document.getElementById('dock-mount')
    const root = createRoot(mountPoint)
    const dshSelectors = {
      center: '[data-bt-center]',
      flow: '[data-bt-flow]',
      seat: '[data-composer-seat]',
    }
    await act(async () => {
      root.render(h(IntoTranscript, { blank: true, selectors: dshSelectors }, h(DraftCard)))
    })

    const center = document.querySelector('[data-bt-center]')
    const seat = document.querySelector('[data-composer-seat]')
    const hostBefore = center.querySelector('.bt-tail-host')
    assert.ok(hostBefore, 'persistent host should mount before composer seat in blank mode')
    assert.equal(hostBefore.style.display, 'contents')
    assert.equal(hostBefore.nextSibling, seat)
    assert.ok(hostBefore.classList.contains('bt-tail-blank-mode'))
    assert.equal(document.querySelectorAll('.bt-tail-blank').length, 0, 'no legacy .bt-tail-blank wrapper should exist')

    const taBefore = document.getElementById('draft-box')
    assert.ok(taBefore)
    taBefore.focus()
    taBefore.value = 'user typing draft'
    taBefore.selectionStart = 5
    taBefore.selectionEnd = 11
    assert.equal(document.activeElement, taBefore, 'textarea focused before migration')
    assert.equal(mounts, 1)
    assert.equal(unmounts, 0)

    // Simulate first message arriving: `[data-bt-flow]` appears inside this column.
    const flow = document.createElement('div')
    flow.setAttribute('data-bt-flow', '')
    center.insertBefore(flow, seat)
    await act(async () => { await flushMutations() })

    const hostAfter = flow.querySelector('.bt-tail-host')
    assert.equal(hostAfter, hostBefore, 'host DOM node must remain identical across blank -> flow migration')
    assert.equal(hostAfter.classList.contains('bt-tail-blank-mode'), false)
    assert.equal(mounts, 1, 'child component must NOT remount on blank -> flow migration')
    assert.equal(unmounts, 0, 'child component must NOT unmount on blank -> flow migration')
    const taAfter = document.getElementById('draft-box')
    assert.equal(taAfter, taBefore, 'textarea DOM instance must stay identical')
    assert.equal(document.activeElement, taAfter, 'focus must be preserved across blank -> flow reparenting')
    assert.equal(taAfter.value, 'user typing draft')
    assert.equal(taAfter.selectionStart, 5)
    assert.equal(taAfter.selectionEnd, 11)

    // Streaming fast path: appending messages to flow does not re-call flow.append(host).
    let hostReappends = 0
    const origAppend = flow.append.bind(flow)
    flow.append = (...nodes) => {
      if (nodes.includes(hostAfter)) hostReappends += 1
      return origAppend(...nodes)
    }
    const msg = document.createElement('div')
    msg.textContent = 'streaming chunk'
    origAppend(msg)
    await act(async () => { await flushMutations() })
    assert.equal(hostReappends, 0, 'O(1) streaming fast path must not re-append an already-attached host')

    // Unmount leaves zero `.bt-tail-host` or `.bt-tail-blank` orphans anywhere.
    await act(async () => { root.unmount() })
    assert.equal(document.querySelectorAll('.bt-tail-host').length, 0)
    assert.equal(document.querySelectorAll('.bt-tail-blank').length, 0)
  } finally {
    env.dispose()
  }
})

test('IntoTranscript never leaks across sibling columns via global document.querySelector', async () => {
  const env = installDom(`<!doctype html><html><body>
    <section id="col-a" data-bt-center="">
      <div id="flow-a" data-bt-flow=""></div>
    </section>
    <section id="col-b" data-bt-center="">
      <div data-composer-seat="">
        <div id="dock-b"></div>
      </div>
    </section>
  </body></html>`)
  try {
    const { document, IntoTranscript } = env
    const root = createRoot(document.getElementById('dock-b'))
    await act(async () => {
      root.render(h(IntoTranscript, { blank: false }, h('div', { id: 'card-b' }, 'Col B card')))
    })
    await act(async () => { await flushMutations() })

    const flowA = document.getElementById('flow-a')
    assert.equal(flowA.querySelector('#card-b'), null, 'Col B tail must NEVER project into Col A flow')
    assert.equal(flowA.querySelector('.bt-tail-host'), null)

    await act(async () => { root.unmount() })
    assert.equal(document.querySelectorAll('.bt-tail-host').length, 0)
  } finally {
    env.dispose()
  }
})

test('IntoTranscript never mounts into anchor parent (input dock) when no column center exists', async () => {
  const env = installDom(`<!doctype html><html><body>
    <div id="input-dock" data-slot="conversation.input.dock">
      <div id="dock-mount"></div>
    </div>
  </body></html>`)
  try {
    const { document, IntoTranscript } = env
    let mounts = 0
    let unmounts = 0
    function StrayCard() {
      useEffect(() => {
        mounts += 1
        return () => { unmounts += 1 }
      }, [])
      return h('div', { id: 'never-in-dock' }, 'Card')
    }
    const mountPoint = document.getElementById('dock-mount')
    const root = createRoot(mountPoint)
    await act(async () => {
      root.render(h(IntoTranscript, { blank: true }, h(StrayCard)))
    })
    const dock = document.getElementById('input-dock')
    assert.equal(dock.querySelector('#never-in-dock'), null, 'card must NEVER mount inside input dock')
    assert.equal(dock.querySelector('.bt-tail-host'), null, 'host must stay detached when no column center exists')
    assert.equal(mounts, 1, 'child stays mounted inside detached host until column appears')
    assert.equal(unmounts, 0)
    await act(async () => { root.unmount() })
  } finally {
    env.dispose()
  }
})

test('RequestTail isolates throwing request kinds per-kind without taking down sibling cards', async () => {
  const env = installDom('<!doctype html><html><body><div id="root"></div></body></html>')
  const origError = console.error
  console.error = () => {}
  try {
    const { document, RequestTail, defineRequestKinds, makeTailContext } = env
    function BrokenKind() { throw new Error('boom') }
    function HealthyKind() { return h('div', { className: 'healthy-card' }, 'Still alive') }

    const entries = defineRequestKinds([
      { kind: 'broken', order: 10, scope: 'any', render: () => h(BrokenKind) },
      { kind: 'healthy', order: 20, scope: 'any', render: () => h(HealthyKind) },
    ])
    const ctx = makeTailContext({ sessionId: 's1', isRoom: false })
    const root = createRoot(document.getElementById('root'))
    await act(async () => {
      root.render(h(RequestTail, { ctx, entries }))
    })

    const tail = document.querySelector('[data-bt-tail]')
    assert.ok(tail)
    assert.ok(tail.querySelector('[data-boundary="broken"]'), 'failing kind renders isolated fallback')
    assert.equal(tail.querySelector('.healthy-card')?.textContent, 'Still alive', 'sibling kind continues rendering cleanly')
    await act(async () => { root.unmount() })
  } finally {
    console.error = origError
    env.dispose()
  }
})
