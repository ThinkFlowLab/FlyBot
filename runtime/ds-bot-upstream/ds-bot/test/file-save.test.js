import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const plugin = fileURLToPath(new URL('..', import.meta.url))

const bundle = await build({
  stdin: {
    contents: "export { SaveFileAction } from './src/client/file-save.js'",
    resolveDir: plugin,
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  external: ['react'],
})

const bundleCode = bundle.outputFiles[0].text

function createHarness(fetchImpl) {
  const states = []
  let hookIndex = 0
  const appended = []
  const removed = []
  const clicked = []
  const blobs = []
  const revoked = []
  const scheduled = []

  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
    }),
    useState(initial) {
      const idx = hookIndex++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
  }

  class MockBlob {
    constructor(parts, options) {
      this.parts = parts
      this.type = options?.type ?? ''
      blobs.push(this)
    }
  }

  const MockURL = Object.assign(function MockURL(...args) {
    return new URL(...args)
  }, {
    createObjectURL(blob) {
      return `blob:mock/${blobs.indexOf(blob)}`
    },
    revokeObjectURL(url) {
      revoked.push(url)
    },
  })

  const document = {
    createElement(tag) {
      const el = {
        tag,
        href: '',
        download: '',
        click() { clicked.push({ href: this.href, download: this.download }) },
        remove() { removed.push(this) },
      }
      return el
    },
    body: {
      append(el) { appended.push(el) },
    },
  }

  const mod = { exports: {} }
  runInNewContext(bundleCode, {
    module: mod,
    exports: mod.exports,
    require: (name) => {
      if (name === 'react') return react
      throw new Error(`unexpected module ${name}`)
    },
    URL: MockURL,
    URLSearchParams,
    Blob: MockBlob,
    AbortController,
    AbortSignal,
    Uint8Array,
    atob,
    btoa,
    fetch: fetchImpl,
    document,
    navigator: { onLine: true },
    setTimeout(fn, delay) {
      scheduled.push({ fn, delay })
      return scheduled.length
    },
    clearTimeout() {},
  })

  const { SaveFileAction } = mod.exports
  const render = (props) => {
    hookIndex = 0
    return SaveFileAction(props)
  }

  return { render, appended, removed, clicked, blobs, revoked, scheduled }
}

function findChild(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const match = findChild(child, predicate)
    if (match) return match
  }
  return null
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

test('Save stays enabled when DSH reports host.available === false (headless Linux) and downloads via file-download', async () => {
  const requests = []
  let releaseDownload
  const downloadGate = new Promise((resolve) => { releaseDownload = resolve })

  const harness = createHarness(async (route, init) => {
    const body = JSON.parse(init.body)
    requests.push({ route, body })
    await downloadGate
    const payload = Buffer.from('hello headless').toString('base64')
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          value: {
            name: 'report.txt',
            mime: 'text/plain',
            bytes: payload,
            size: 14,
            version: 'v1',
            nextOffset: 14,
            done: true,
          },
        }
      },
    }
  })

  const props = {
    actionUrl: 'api/present.open?sessionId=s1&seq=7&index=2',
    available: false,
    pending: false,
  }

  const initial = harness.render(props)
  const button = findChild(initial, n => n.type === 'button')
  assert.ok(button, 'Save button must render')
  assert.equal(button.props.disabled, false, 'Save button must stay enabled when host desktop is unavailable')
  assert.equal(button.children[0], 'Save')

  button.props.onClick()
  const whileBusy = harness.render(props)
  const busyButton = findChild(whileBusy, n => n.type === 'button')
  assert.equal(busyButton.props.disabled, true, 'Save button must disable while downloading')
  assert.equal(busyButton.children[0], 'Saving…')

  releaseDownload()
  await flushMicrotasks()

  assert.equal(requests.length, 1)
  assert.equal(requests[0].route, 'api/bot')
  assert.equal(requests[0].body.endpoint, 'file-download')
  assert.deepEqual(requests[0].body.payload, { sessionId: 's1', seq: 7, index: 2, offset: 0 })

  assert.equal(harness.blobs.length, 1)
  assert.equal(harness.blobs[0].type, 'text/plain')
  assert.equal(Buffer.concat(harness.blobs[0].parts).toString('utf8'), 'hello headless')
  assert.equal(harness.appended.length, 1)
  assert.deepEqual(harness.clicked, [{ href: 'blob:mock/0', download: 'report.txt' }])
  assert.equal(harness.removed.length, 1)
  assert.equal(harness.scheduled.length, 1)
  assert.equal(harness.scheduled[0].delay, 10_000)
  harness.scheduled[0].fn()
  assert.deepEqual(harness.revoked, ['blob:mock/0'])

  const afterDone = harness.render(props)
  const doneButton = findChild(afterDone, n => n.type === 'button')
  assert.equal(doneButton.props.disabled, false, 'Save button must re-enable after download completes')
  assert.equal(doneButton.children[0], 'Save')
  assert.equal(findChild(afterDone, n => n.props?.role === 'alert'), null)
})

test('Save disables when DSH reports pending === true regardless of host desktop availability', () => {
  const harness = createHarness(async () => { throw new Error('unexpected fetch') })
  const actionUrl = 'api/present.open?sessionId=s1&seq=4&index=0'

  for (const available of [false, true, undefined, null]) {
    const enabledTree = harness.render({ actionUrl, available, pending: false })
    assert.equal(findChild(enabledTree, n => n.type === 'button').props.disabled, false)

    const pendingTree = harness.render({ actionUrl, available, pending: true })
    assert.equal(findChild(pendingTree, n => n.type === 'button').props.disabled, true)
  }
})

test('Save surfaces file-download errors and re-enables on headless hosts', async () => {
  const harness = createHarness(async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: false,
        error: { code: 'bot/not-found', message: 'This file is no longer available' },
      }
    },
  }))

  const props = {
    actionUrl: 'api/present.open?sessionId=s1&seq=9&index=0',
    available: false,
    pending: false,
  }

  const button = findChild(harness.render(props), n => n.type === 'button')
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  await flushMicrotasks()

  const afterError = harness.render(props)
  assert.equal(findChild(afterError, n => n.type === 'button').props.disabled, false)
  const alert = findChild(afterError, n => n.props?.role === 'alert')
  assert.ok(alert, 'error message must render as alert')
  assert.equal(alert.children[0], 'This file is no longer available')
})

test('Save renders nothing for invalid or non-presented action URLs', () => {
  const harness = createHarness(async () => { throw new Error('unexpected fetch') })
  assert.equal(harness.render({ actionUrl: 'api/present.open', available: false, pending: false }), null)
  assert.equal(harness.render({ actionUrl: undefined, available: false, pending: false }), null)
})
