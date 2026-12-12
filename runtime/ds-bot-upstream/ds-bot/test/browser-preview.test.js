import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import {
  CONSOLE_ERRORS_VISIBLE_LIMIT,
  ELEMENT_PICKER_CANCEL_SCRIPT,
  ELEMENT_PICKER_START_SCRIPT,
  PREVIEW_VIEWPORTS,
  formatConsoleErrorsMessage,
  formatPickedElementMessage,
  isLocalPreviewUrl,
  nextAppearance,
  nextZoom,
  pickedElementLabel,
  sanitizeErrorSource,
  sanitizePreviewUrl,
} from '../src/client/browser-preview.js'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/browser-pane.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const { outputFiles: hooksFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/overlay-hooks.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react'],
})

function createHarness() {
  let current
  const listeners = new Map()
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
  const stubReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: (v) => ({ Provider: () => null, _currentValue: v }),
    useContext: (ctx) => ctx?._currentValue,
    useState: (initial) => {
      const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: (initial) => slot(() => ({ current: initial })),
    useEffect: effect,
    useLayoutEffect: effect,
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    memo: (c) => c,
    forwardRef: (c) => c,
  }
  const fakeWindow = {
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
  }
  const mod = { exports: {} }
  const hooksMod = { exports: {} }
  const ctx = {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === 'react') return stubReact
      if (id === 'react-dom') return { createPortal: (node) => node }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return { useDshLocale: () => 'en' }
      throw new Error(`unexpected require: ${id}`)
    },
    window: fakeWindow,
    document: { body: {}, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    performance: { now: () => 0 },
    console,
    URL,
    Promise,
  }
  runInNewContext(hooksFiles[0].text, { ...ctx, module: hooksMod, exports: hooksMod.exports })
  runInNewContext(outputFiles[0].text, ctx)

  const mount = (Component, initialProps) => {
    const state = { slots: [], props: initialProps }
    const render = (nextProps) => {
      if (nextProps !== undefined) state.props = nextProps
      current = { slots: state.slots, index: 0, effects: [] }
      const tree = Component(state.props)
      const effects = current.effects
      current = null
      for (const run of effects) run()
      return tree
    }
    const unmount = () => {
      for (const cell of state.slots) cell?.stop?.()
      state.slots.length = 0
    }
    return { render, unmount }
  }
  return { exports: mod.exports, window: fakeWindow, mount }
}

function allNodes(node, match, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) allNodes(item, match, out)
    return out
  }
  if (match(node)) out.push(node)
  allNodes(node.props?.children, match, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

test('isLocalPreviewUrl detects loopback and explicit-port LAN dev servers while excluding public sites', () => {
  for (const url of [
    'http://localhost:5173',
    'http://localhost:3000/dashboard',
    'https://app.localhost:8443/',
    'http://127.0.0.1:8080',
    'http://127.0.1.1:4173/test',
    'http://[::1]:5173',
    'http://0.0.0.0:3000',
    'http://192.168.1.24:5173',
    'http://10.0.0.8:3000',
    'http://172.16.0.5:8080',
  ]) {
    assert.equal(isLocalPreviewUrl(url), true, `expected local preview url: ${url}`)
  }

  for (const url of [
    '',
    null,
    'https://example.com',
    'https://localhost.example.com:5173',
    'http://192.168.1.24',
    'http://192.168.1.24:80',
    'https://10.0.0.8:443',
    'http://172.32.0.1:5173',
    'file:///tmp/demo/index.html',
    'javascript:alert(1)',
    'about:blank',
  ]) {
    assert.equal(isLocalPreviewUrl(url), false, `expected non-local url: ${url}`)
  }
})

test('preview preset cyclers and message formatters produce clean chat context', () => {
  assert.equal(nextAppearance('system'), 'light')
  assert.equal(nextAppearance('light'), 'dark')
  assert.equal(nextAppearance('dark'), 'system')
  assert.equal(nextZoom(100), 150)
  assert.equal(nextZoom(150), 200)
  assert.equal(nextZoom(200), 100)
  assert.deepEqual(PREVIEW_VIEWPORTS.map(([id]) => id), ['fit', 'desktop', 'tablet', 'phone'])

  const picked = {
    tag: 'button',
    id: 'save-btn',
    classes: ['primary', 'rounded', 'extra'],
    selector: '#save-btn',
    component: 'SaveButton',
    source: 'src/Toolbar.tsx:42',
    text: 'Save changes',
    rect: { x: 10, y: 20, width: 120, height: 36 },
    styles: { backgroundColor: 'rgb(77, 107, 254)', fontSize: '14px' },
    html: '<button id="save-btn">Save `now`</button>',
    url: 'http://localhost:5173/settings?token=secret123#access_token=xyz',
  }
  assert.equal(sanitizePreviewUrl('http://user:pass@localhost:5173/settings?token=secret#frag'), 'http://localhost:5173/settings')
  assert.equal(pickedElementLabel(picked), 'button#save-btn.primary.rounded')
  const msg = formatPickedElementMessage(picked, 'Make the corners rounder')
  assert.match(msg, /\[Browser element\] `<button#save-btn\.primary\.rounded>` \(SaveButton · src\/Toolbar\.tsx:42\)/)
  assert.match(msg, /- Page: http:\/\/localhost:5173\/settings\n/)
  assert.equal(msg.includes('secret123'), false, 'query params must be stripped from page URL')
  assert.equal(msg.includes('access_token'), false, 'hash fragments must be stripped from page URL')
  assert.match(msg, /- Selector: `#save-btn`/)
  assert.match(msg, /- Size: 120×36 px/)
  assert.match(msg, /- Text: "Save changes"/)
  assert.match(msg, /- Styles: background-color: rgb\(77, 107, 254\); font-size: 14px/)
  assert.match(msg, /- HTML: `<button id="save-btn">Save 'now'<\/button>`/)
  assert.match(msg, /\n\nMake the corners rounder$/)

  const manyErrors = Array.from({ length: 12 }, (_, idx) => ({
    message: `Error #${idx + 1}`,
    source: `http://localhost:5173/src/app.js?sig=redactme-${idx}#frag`,
    line: idx + 1,
  }))
  assert.equal(sanitizeErrorSource('http://localhost:5173/app.js?k=1#top'), 'http://localhost:5173/app.js')
  assert.equal(sanitizeErrorSource('src/app.js?v=2#line'), 'src/app.js')
  const errMsg = formatConsoleErrorsMessage(manyErrors, 'http://localhost:5173/app?k=leak')
  const errLines = errMsg.split('\n')
  assert.equal(errLines[0], '[Browser console errors] (http://localhost:5173/app)')
  assert.equal(errLines.length - 1, CONSOLE_ERRORS_VISIBLE_LIMIT)
  assert.match(errLines[1], /Error #5 \(http:\/\/localhost:5173\/src\/app\.js:5\)/)
  assert.equal(errMsg.includes('redactme'), false, 'console error source query params must be stripped')
  assert.match(errLines.at(-1), /Error #12/)
  assert.equal(formatConsoleErrorsMessage([]), '')
})

test('element picker scripts parse cleanly, redact password inputs, and support Escape cancel', async () => {
  assert.doesNotThrow(() => new Function(ELEMENT_PICKER_START_SCRIPT))
  assert.doesNotThrow(() => new Function(ELEMENT_PICKER_CANCEL_SCRIPT))

  const createFakeEl = (tag, { id = '', attrs = {}, classes = [], text = '', rect = { left: 12, top: 24, width: 120, height: 32 }, outerHTML } = {}) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id,
      classList: classes,
      innerText: text,
      value: attrs.value ?? '',
      style: { setProperty(k, v) { this[k] = v } },
      children: [],
      parentElement: null,
      getAttribute: (name) => attrs[name] ?? null,
      getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
      cloneNode: () => {
        const clonedAttrs = { ...attrs }
        return {
          removeAttribute(name) { delete clonedAttrs[name] },
          get outerHTML() {
            if (outerHTML && !('value' in attrs)) return outerHTML
            const attrStr = Object.entries(clonedAttrs).map(([k, v]) => ` ${k}="${v}"`).join('')
            return `<${tag}${id ? ` id="${id}"` : ''}${attrStr}></${tag}>`
          },
        }
      },
      appendChild(child) { this.children.push(child); return child },
      contains(target) { return target === this || this.children.includes(target) },
      remove() { this.removed = true },
      attachShadow() {
        const shadowChildren = []
        return {
          children: shadowChildren,
          appendChild(child) { shadowChildren.push(child); return child },
        }
      },
    }
    return el
  }

  const runPicker = async (targetEl, action) => {
    const winListeners = new Map()
    const docEl = createFakeEl('html')
    const fakeWindow = {
      innerWidth: 800,
      innerHeight: 600,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
      getComputedStyle: () => ({
        borderRadius: '8px',
        getPropertyValue: (prop) => (prop === 'display' ? 'flex' : prop === 'font-size' ? '14px' : ''),
      }),
    }
    let blurred = false
    const fakeDocument = {
      title: 'Demo App',
      documentElement: docEl,
      activeElement: { blur() { blurred = true } },
      getElementById: () => null,
      createElement: (tag) => createFakeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: t }),
      elementFromPoint: () => targetEl,
      querySelectorAll: () => [targetEl],
    }
    const sandbox = {
      window: fakeWindow,
      document: fakeDocument,
      location: { href: 'http://localhost:5173/demo?session=private#hash' },
      requestAnimationFrame: (fn) => { fn(); return 1 },
      cancelAnimationFrame() {},
      CSS: { escape: (v) => String(v) },
      URL,
      Promise,
      Math,
      Object,
      String,
    }
    const promise = runInNewContext(ELEMENT_PICKER_START_SCRIPT, sandbox)
    action(winListeners, sandbox)
    return { result: await promise, sandbox, winListeners, blurred }
  }

  // Case 1: Pick a React-annotated button (non-allowlisted attribute & URL query stripped, Enter blocked, activeElement blurred)
  const btn = createFakeEl('button', {
    id: 'cta',
    classes: ['primary'],
    attrs: { id: 'cta', class: 'primary', 'data-csrf': 'redact-me', onclick: 'steal()' },
    text: 'Deploy now',
  })
  btn.__reactFiber$test = {
    type: Object.assign(function DeployButton() {}, { displayName: 'DeployButton' }),
    _debugSource: { fileName: '/app/src/DeployButton.tsx', lineNumber: 19 },
    return: null,
  }
  let enterPrevented = false
  let enterStopped = false
  const pickedRun = await runPicker(btn, (winListeners) => {
    // Non-Escape keys like Enter must be blocked without ending picking.
    for (const fn of winListeners.get('keydown') ?? []) {
      fn({ key: 'Enter', preventDefault() { enterPrevented = true }, stopImmediatePropagation() { enterStopped = true } })
    }
    // Synthetic keyboard click at (0,0) with detail=0 must be ignored.
    for (const fn of winListeners.get('click') ?? []) {
      fn({ detail: 0, clientX: 0, clientY: 0, preventDefault() {}, stopImmediatePropagation() {} })
    }
    // Real pointer click selects the target.
    for (const fn of winListeners.get('click') ?? []) {
      fn({ detail: 1, clientX: 20, clientY: 30, preventDefault() {}, stopImmediatePropagation() {} })
    }
  })
  assert.equal(pickedRun.blurred, true)
  assert.equal(enterPrevented, true)
  assert.equal(enterStopped, true)
  assert.equal(pickedRun.result.cancelled, false)
  assert.equal(pickedRun.result.selector, '#cta')
  assert.equal(pickedRun.result.component, 'DeployButton')
  assert.equal(pickedRun.result.source, '/app/src/DeployButton.tsx:19')
  assert.equal(pickedRun.result.text, 'Deploy now')
  assert.equal(pickedRun.result.url, 'http://localhost:5173/demo')
  assert.equal(pickedRun.result.html.includes('redact-me'), false)
  assert.equal(pickedRun.result.html.includes('onclick'), false)
  assert.equal(pickedRun.result.styles.display, 'flex')
  assert.equal(pickedRun.sandbox.window.__dsbPickerCancel, undefined)

  // Case 2: Sensitive inputs redact id, ariaLabel, selector, text, and value
  const pwd = createFakeEl('input', {
    id: 'user-password-field',
    attrs: { type: 'password', 'aria-label': 'Master Pass', value: 'hidden-val-1' },
    text: 'hidden-val-1',
  })
  const pwdRun = await runPicker(pwd, (winListeners) => {
    for (const fn of winListeners.get('click') ?? []) {
      fn({ detail: 1, clientX: 20, clientY: 30, preventDefault() {}, stopImmediatePropagation() {} })
    }
  })
  assert.equal(pwdRun.result.id, '')
  assert.equal(pwdRun.result.ariaLabel, '')
  assert.equal(pwdRun.result.selector, 'input[type="password"]')
  assert.equal(pwdRun.result.text, '')
  assert.equal(pwdRun.result.html, '<input type="password" value="[redacted]">')

  const apiKeyInput = createFakeEl('input', {
    id: 'bearer-box',
    attrs: { type: 'text', name: 'api_key', value: 'hidden-val-2', placeholder: 'Enter key' },
  })
  const apiKeyRun = await runPicker(apiKeyInput, (winListeners) => {
    for (const fn of winListeners.get('click') ?? []) {
      fn({ detail: 1, clientX: 20, clientY: 30, preventDefault() {}, stopImmediatePropagation() {} })
    }
  })
  assert.equal(apiKeyRun.result.id, '')
  assert.equal(apiKeyRun.result.selector, 'input[type="text"]')
  assert.equal(apiKeyRun.result.text, '')
  assert.equal(apiKeyRun.result.html, '<input type="text" value="[redacted]">')

  const plainInput = createFakeEl('input', {
    attrs: { type: 'text', name: 'username', value: 'alice@example.invalid', placeholder: 'Your name' },
  })
  const plainInputRun = await runPicker(plainInput, (winListeners) => {
    for (const fn of winListeners.get('click') ?? []) {
      fn({ detail: 1, clientX: 20, clientY: 30, preventDefault() {}, stopImmediatePropagation() {} })
    }
  })
  assert.equal(plainInputRun.result.text, 'Your name')
  assert.equal(plainInputRun.result.html.includes('alice@example.invalid'), false)

  // Case 3: Escape cancels cleanly
  const escRun = await runPicker(btn, (winListeners) => {
    for (const fn of winListeners.get('keydown') ?? []) {
      fn({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} })
    }
  })
  assert.equal(escRun.result.cancelled, true)
})

test('BrowserView auto-detects localhost preview, picks elements to chat, toggles viewport/appearance/zoom, and handles console errors', async () => {
  const h = createHarness()
  const { BrowserView } = h.exports
  const executed = []
  const previewCalls = []
  const focused = []
  const drafted = []
  const sent = []
  const clearedErrors = []
  let resolvePick

  const baseProps = (page) => ({
    bot: { id: 'b1', name: 'Bot' },
    ownerId: 'b1',
    sessionId: 'b1',
    tabId: 'tab-1',
    leaving: false,
    landed: true,
    hold: null,
    useBrowserPages: (sel) => sel({ 'tab-1': page }),
    actions: {
      browserShow() {},
      browserNavigate: async () => true,
      browserFocus: (tabId) => focused.push(tabId),
      browserCommand() {},
      browserNewTab() {},
      browserExecute: (tabId, script) => {
        executed.push({ tabId, script })
        if (script === ELEMENT_PICKER_START_SCRIPT) {
          return new Promise((resolve) => { resolvePick = resolve })
        }
        return Promise.resolve(true)
      },
      browserPreview: (tabId, options) => {
        previewCalls.push({ tabId, options })
        return Promise.resolve(true)
      },
      browserClearErrors: (tabId) => clearedErrors.push(tabId),
      draftInsert: (sessionId, text) => drafted.push({ sessionId, text }),
      send: (sessionId, text) => { sent.push({ sessionId, text }); return Promise.resolve(true) },
    },
  })

  // External page hides preview bar by default, manual toggle reveals it.
  const extPage = { url: 'https://example.com', title: 'Example', loading: false, canGoBack: false, canGoForward: false, error: null, consoleErrors: [] }
  const inst = h.mount(BrowserView, baseProps(extPage))
  let tree = inst.render()
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-preview-bar').length, 0)
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-local-dot').length, 0)

  const toggleBtn = allNodes(tree, n => n.type === 'button' && n.props?.className?.includes('bt-browser-preview-toggle'))[0]
  assert.ok(toggleBtn)
  toggleBtn.props.onClick()
  tree = inst.render()
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-preview-bar').length, 1)

  // Navigating to localhost auto-detects preview mode and shows local indicator + console error badge.
  const localPage = {
    url: 'http://localhost:5173/app',
    title: 'Local App',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: null,
    consoleErrors: [{ message: 'ReferenceError: foo is not defined', source: 'main.js', line: 9, at: 1 }],
  }
  tree = inst.render(baseProps(localPage))
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-local-dot').length, 1)
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-preview-bar').length, 1)

  // Viewport, appearance, and zoom controls update state and call browserPreview.
  const phoneBtn = allNodes(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Phone (390px)')[0]
  phoneBtn.props.onClick()
  tree = inst.render(baseProps(localPage))
  const frameEl = allNodes(tree, n => n.props?.className === 'bt-browser-frame')[0]
  const vpEl = allNodes(tree, n => n.props?.className === 'bt-browser-viewport')[0]
  assert.equal(frameEl.props['data-viewport'], 'phone')
  assert.equal(vpEl.props.style?.width, 'min(100%, 390px)')

  const appearanceBtn = allNodes(tree, n => n.type === 'button' && String(n.props?.['aria-label'] || '').startsWith('Appearance:'))[0]
  appearanceBtn.props.onClick()
  tree = inst.render(baseProps(localPage))
  assert.deepEqual(JSON.parse(JSON.stringify(previewCalls.at(-1))), { tabId: 'tab-1', options: { appearance: 'light' } })

  const zoomBtn = allNodes(tree, n => n.type === 'button' && String(n.props?.['aria-label'] || '').startsWith('Zoom:'))[0]
  zoomBtn.props.onClick()
  tree = inst.render(baseProps(localPage))
  assert.deepEqual(JSON.parse(JSON.stringify(previewCalls.at(-1))), { tabId: 'tab-1', options: { zoom: 1.5 } })

  // Start element picker, resolve with a picked element, type a note, and insert/send to chat.
  const pickBtn = allNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-preview-pick')[0]
  pickBtn.props.onClick()
  tree = inst.render(baseProps(localPage))
  assert.equal(focused.at(-1), 'tab-1')
  assert.equal(executed.at(-1).script, ELEMENT_PICKER_START_SCRIPT)

  resolvePick({
    cancelled: false,
    tag: 'button',
    id: 'submit',
    classes: ['primary'],
    selector: '#submit',
    component: 'SubmitBtn',
    text: 'Submit',
    rect: { x: 0, y: 0, width: 100, height: 36 },
    styles: { color: 'rgb(255, 255, 255)' },
    html: '<button id="submit">Submit</button>',
    url: 'http://localhost:5173/app',
  })
  await Promise.resolve()
  await Promise.resolve()
  tree = inst.render(baseProps(localPage))
  const pickedRegion = allNodes(tree, n => n.props?.className === 'bt-browser-picked')[0]
  assert.ok(pickedRegion, 'selected element action bar should render after pick resolves')
  assert.match(textOf(pickedRegion), /SubmitBtn/)
  assert.match(textOf(pickedRegion), /<button#submit\.primary>/)

  const noteInput = allNodes(pickedRegion, n => n.type === 'input')[0]
  noteInput.props.onChange({ target: { value: 'Increase padding' } })
  tree = inst.render(baseProps(localPage))
  const addBtn = allNodes(tree, n => n.type === 'button' && textOf(n) === 'Add to chat')[0]
  addBtn.props.onClick()
  assert.equal(drafted.length, 1)
  assert.equal(drafted[0].sessionId, 'b1')
  assert.match(drafted[0].text, /Increase padding/)
  assert.match(drafted[0].text, /#submit/)

  // Console errors drawer can fix with Bot or clear errors.
  tree = inst.render(baseProps(localPage))
  const errBadge = allNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-preview-err-btn')[0]
  assert.ok(errBadge)
  errBadge.props.onClick()
  tree = inst.render(baseProps(localPage))
  const fixBtn = allNodes(tree, n => n.type === 'button' && textOf(n) === 'Fix with Bot')[0]
  assert.ok(fixBtn)
  fixBtn.props.onClick()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /ReferenceError: foo is not defined/)

  tree = inst.render(baseProps(localPage))
  allNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-preview-err-btn')[0].props.onClick()
  tree = inst.render(baseProps(localPage))
  const clearBtn = allNodes(tree, n => n.type === 'button' && textOf(n) === 'Clear')[0]
  clearBtn.props.onClick()
  assert.deepEqual(clearedErrors, ['tab-1'])

  // Navigating within the same localhost origin clears stale picked elements.
  allNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-preview-pick')[0].props.onClick()
  tree = inst.render(baseProps(localPage))
  resolvePick({
    cancelled: false,
    tag: 'h1',
    id: '',
    classes: [],
    selector: 'h1',
    text: 'Page A',
    rect: { x: 0, y: 0, width: 200, height: 32 },
    styles: {},
    html: '<h1>Page A</h1>',
    url: 'http://localhost:5173/app',
  })
  await Promise.resolve()
  await Promise.resolve()
  tree = inst.render(baseProps(localPage))
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-picked').length, 1)
  tree = inst.render(baseProps({ ...localPage, url: 'http://localhost:5173/other' }))
  tree = inst.render(baseProps({ ...localPage, url: 'http://localhost:5173/other' }))
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-browser-picked').length, 0)

  // Active picker cancels cleanly on unmount.
  allNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-preview-pick')[0].props.onClick()
  tree = inst.render(baseProps(localPage))
  inst.unmount()
  assert.equal(executed.at(-1).script, ELEMENT_PICKER_CANCEL_SCRIPT)

  // Remounting BrowserView restores per-tab preview prefs directly from page store,
  // and Classic mode (no bot) falls back to Copy instead of calling Bot-only draftInsert/send.
  const classicInst = h.mount(BrowserView, {
    ...baseProps({
      ...localPage,
      previewViewport: 'tablet',
      previewAppearance: 'dark',
      previewZoom: 200,
    }),
    bot: undefined,
    ownerId: 'classic',
    sessionId: 'classic-session-1',
  })
  let classicTree = classicInst.render()
  assert.equal(allNodes(classicTree, n => n.props?.className === 'bt-browser-frame')[0].props['data-viewport'], 'tablet')
  const classicZoom = allNodes(classicTree, n => n.type === 'button' && String(n.props?.['aria-label'] || '').startsWith('Zoom:'))[0]
  assert.equal(textOf(classicZoom), '200%')
  allNodes(classicTree, n => n.type === 'button' && n.props?.className === 'bt-preview-err-btn')[0].props.onClick()
  classicTree = classicInst.render()
  assert.equal(allNodes(classicTree, n => n.type === 'button' && textOf(n) === 'Fix with Bot').length, 0)
  assert.equal(allNodes(classicTree, n => n.type === 'button' && textOf(n) === 'Copy').length, 1)
  classicInst.unmount()
})
