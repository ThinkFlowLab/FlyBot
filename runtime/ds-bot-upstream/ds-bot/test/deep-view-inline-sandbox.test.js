import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CANVAS_HTML_EVENT,
  canvasResizeReportOf,
  createCaptureCode,
  createCaptureScript,
} from '../src/deep-view/react/canvas/capture.js'
import {
  SANDBOX_DESIGN_SYSTEM_CSS,
  SANDBOX_SANS_FONT_STACK,
} from '../src/deep-view/react/canvas/design-system.js'
import {
  INLINE_HTML_ROOT_ID,
  createStaticStreamingHtmlDocument,
  createStreamingHtmlDocument,
} from '../src/deep-view/react/canvas/stream-bootstrap.js'

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..')
const { JSDOM, VirtualConsole } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const NONCE = 'inline-sandbox-nonce'
const HOST_NONCE = 'inline-sandbox-host-nonce'

function openStreamPage() {
  return new JSDOM(createStreamingHtmlDocument({ nonce: NONCE, hostNonce: HOST_NONCE }), {
    url: 'https://sandbox.test/stream',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
  })
}

function openStaticStreamPage() {
  const hash = new URLSearchParams({ nonce: NONCE, hostNonce: HOST_NONCE }).toString()
  return new JSDOM(createStaticStreamingHtmlDocument(), {
    url: `https://sandbox.test/static#${hash}`,
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      const deny = () => { throw new win.DOMException('Storage disabled in opaque origin', 'SecurityError') }
      Object.defineProperty(win, 'localStorage', { configurable: true, get: deny })
    },
  })
}

const rootOf = (page) => page.window.document.getElementById(INLINE_HTML_ROOT_ID)
function feed(page, html, final) {
  page.window.postMessage({ type: CANVAS_HTML_EVENT, nonce: HOST_NONCE, html, final }, '*')
}
async function waitFor(page, predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
  }
}

test('design-system exports the sandbox sans font stack and .dvui-root uses it', () => {
  assert.equal(
    SANDBOX_SANS_FONT_STACK,
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  )
  assert.ok(SANDBOX_DESIGN_SYSTEM_CSS.includes(`font-family: ${SANDBOX_SANS_FONT_STACK};`))
  assert.doesNotMatch(SANDBOX_DESIGN_SYSTEM_CSS, /font-family:\s*inherit/)
})

test('capture script falls back to memory Storage and History in opaque sandboxes', () => {
  const script = createCaptureScript('nonce-storage', { sizing: 'content' })
  const html = `<!doctype html><html><head>${script}</head><body><div class="dvui-root"><script>
    localStorage.setItem('k', 'v1');
    localStorage.beta = 'v2';
    localStorage.setItem('drop', 'x');
    localStorage.removeItem('drop');
    sessionStorage.setItem('s', 'v3');
    history.replaceState(null, '', '/virtual');
    history.pushState(null, '', '/virtual-2');
    window.__result = {
      local: localStorage.getItem('k'),
      missing: localStorage.getItem('nope'),
      beta: localStorage.beta,
      keys: Object.keys(localStorage).join(','),
      entries: JSON.stringify(Object.entries(localStorage)),
      spread: JSON.stringify({ ...localStorage }),
      json: JSON.stringify(localStorage),
      length: localStorage.length,
      key0: localStorage.key(0),
      key1: localStorage.key(1),
      key9: localStorage.key(9),
      lengthEnumerable: Object.getOwnPropertyDescriptor(localStorage, 'length').enumerable,
      session: sessionStorage.getItem('s'),
      sessionLength: sessionStorage.length,
      deleted: (delete localStorage.beta, localStorage.length === 1 && localStorage.getItem('beta') === null && localStorage.beta === undefined),
      afterClear: (localStorage.clear(), localStorage.length === 0 && localStorage.getItem('k') === null),
    };
  </script></div></body></html>`
  const page = new JSDOM(html, {
    url: 'https://canvas.test/opaque',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      const deny = () => { throw new win.DOMException('Storage disabled in opaque origin', 'SecurityError') }
      Object.defineProperty(win, 'localStorage', { configurable: true, get: deny })
      Object.defineProperty(win, 'sessionStorage', { configurable: true, get: deny })
      win.history.replaceState = () => { throw new win.DOMException('History disabled in blob origin', 'SecurityError') }
      win.history.pushState = () => { throw new win.DOMException('History disabled in blob origin', 'SecurityError') }
    },
  })
  try {
    const r = page.window.__result
    assert.ok(r, 'inline script must run after the storage fallback installs')
    assert.equal(r.local, 'v1')
    assert.equal(r.missing, null)
    assert.equal(r.beta, 'v2')
    assert.equal(r.keys, 'k,beta')
    assert.equal(r.entries, '[["k","v1"],["beta","v2"]]')
    assert.equal(r.spread, '{"k":"v1","beta":"v2"}')
    assert.equal(r.json, '{"k":"v1","beta":"v2"}')
    assert.equal(r.length, 2)
    assert.equal(r.key0, 'k')
    assert.equal(r.key1, 'beta')
    assert.equal(r.key9, null)
    assert.equal(r.lengthEnumerable, false)
    assert.equal(r.session, 'v3')
    assert.equal(r.sessionLength, 1)
    assert.equal(r.deleted, true)
    assert.equal(r.afterClear, true)
    const sizingText = page.window.document.getElementById('dvui-sizing-bridge')?.textContent ?? ''
    const designText = page.window.document.getElementById('dvui-design-system')?.textContent ?? ''
    assert.ok(sizingText.startsWith('html{font-family:system-ui, -apple-system'))
    assert.ok(sizingText.includes('html :where(*,*::before,*::after){box-sizing:border-box}'))
    assert.ok(sizingText.includes('html[data-card-sizing="content"]{height:auto;overflow-y:hidden}'))
    assert.ok(sizingText.includes('html:where([data-card-sizing="content"])>:where(body){padding:12px}'))
    assert.ok(designText.includes('system-ui'))
    assert.ok(!designText.includes('font-family: inherit;'))
  } finally {
    page.window.close()
  }
})

test('capture script keeps native Storage, rethrows non-SecurityError history failures, and tolerates missing Proxy', () => {
  const script = createCaptureScript('nonce-storage-native', { sizing: 'content' })
  const html = `<!doctype html><html><head>${script}</head><body><script>
    window.__sameLocal = window.localStorage === window.__origLocal;
    window.__sameSession = window.sessionStorage === window.__origSession;
    window.localStorage.setItem('native', 'ok');
    window.__native = window.localStorage.getItem('native');
    try { history.replaceState(null, '', '/x'); window.__threw = 'none'; } catch (e) { window.__threw = e.message; }
  </script></body></html>`
  const page = new JSDOM(html, {
    url: 'https://canvas.test/native',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.__origLocal = win.localStorage
      win.__origSession = win.sessionStorage
      win.history.replaceState = () => { throw new Error('boom') }
    },
  })
  try {
    assert.equal(page.window.__sameLocal, true)
    assert.equal(page.window.__sameSession, true)
    assert.equal(page.window.__native, 'ok')
    assert.equal(page.window.__threw, 'boom')
  } finally {
    page.window.close()
  }

  const noProxyScript = createCaptureScript('nonce-storage-noproxy', { sizing: 'content' })
  const noProxyPage = new JSDOM(`<!doctype html><html><head>${noProxyScript}</head><body><script>
    localStorage.setItem('a', '1');
    window.__plain = localStorage.getItem('a') + ':' + localStorage.length + ':' + localStorage.key(0);
  </script></body></html>`, {
    url: 'https://canvas.test/noproxy',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      const deny = () => { throw new win.DOMException('opaque origin', 'SecurityError') }
      Object.defineProperty(win, 'localStorage', { configurable: true, get: deny })
      win.Proxy = undefined
    },
  })
  try {
    assert.equal(noProxyPage.window.__plain, '1:1:a')
  } finally {
    noProxyPage.window.close()
  }
})

test('content-mode ResizeObserver fuse stops 100vh growth loops until a real interaction or DOM mutation', async () => {
  let roCallback
  let mockHeight = 220
  const script = createCaptureScript('nonce-runaway', { sizing: 'content' })
  const page = new JSDOM(`<!doctype html><html><head>${script}</head><body><div id="box">hi</div></body></html>`, {
    url: 'https://canvas.test/runaway',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.ResizeObserver = class {
        constructor(cb) { roCallback = cb }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    },
  })
  try {
    const reports = []
    page.window.addEventListener('message', (ev) => {
      const report = canvasResizeReportOf(ev.data, 'nonce-runaway')
      if (report) reports.push(report)
    })
    Object.defineProperty(page.window.document.body, 'scrollHeight', { configurable: true, get: () => mockHeight })
    assert.equal(typeof roCallback, 'function')
    await new Promise(resolve => page.window.setTimeout(resolve, 65))

    for (let step = 0; step < 8; step++) {
      mockHeight += 48
      roCallback()
      await Promise.resolve()
    }
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    assert.ok(reports.length <= 4, `expected fuse after 3 monotonic steps, got ${reports.length} reports`)
    assert.ok(reports.at(-1).height < 600)
    // Once fused, html and body become scrollable instead of permanently clipping content.
    assert.equal(page.window.document.documentElement.style.overflowY, 'auto')
    assert.equal(page.window.document.body.style.overflowY, 'auto')

    // A genuine interaction resets the epoch so legitimate growth resumes and restores hidden overflow when under max height.
    const beforeInteraction = reports.length
    page.window.document.body.dispatchEvent(new page.window.Event('pointerdown', { bubbles: true }))
    mockHeight = 640
    roCallback()
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    assert.ok(reports.length > beforeInteraction)
    assert.equal(reports.at(-1).height, 640)
    assert.equal(page.window.document.documentElement.style.overflowY, 'hidden')
    assert.equal(page.window.document.body.style.overflowY, 'hidden')

    // Overflow transitions sync both html and body overflowY and report overflow.
    page.window.document.body.dispatchEvent(new page.window.Event('keydown', { bubbles: true }))
    mockHeight = 1700
    roCallback()
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    assert.equal(reports.at(-1).height, 1600)
    assert.equal(reports.at(-1).overflow, true)
    assert.equal(page.window.document.documentElement.style.overflowY, 'auto')
    assert.equal(page.window.document.body.style.overflowY, 'auto')

    page.window.document.body.dispatchEvent(new page.window.Event('click', { bubbles: true }))
    mockHeight = 500
    roCallback()
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    assert.equal(reports.at(-1).height, 500)
    assert.equal(reports.at(-1).overflow, undefined)
    assert.equal(page.window.document.documentElement.style.overflowY, 'hidden')
    assert.equal(page.window.document.body.style.overflowY, 'hidden')

    // A DOM mutation also resets the epoch after another monotonic loop builds up.
    for (let step = 0; step < 5; step++) {
      mockHeight += 48
      roCallback()
      await Promise.resolve()
    }
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    const frozenAt = reports.at(-1).height
    page.window.document.getElementById('box').appendChild(page.window.document.createElement('p'))
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    mockHeight = 900
    roCallback()
    await new Promise(resolve => page.window.setTimeout(resolve, 10))
    assert.ok(reports.at(-1).height > frozenAt)
    assert.equal(reports.at(-1).height, 900)
  } finally {
    page.window.close()
  }
})

test('stream runtime strips inline handlers and unsafe markup while streaming, then restores legitimate handlers before scripts run', async () => {
  const page = openStreamPage()
  try {
    const streamingBody = [
      '<div id="card" class="card" onclick="window.__clicked=(window.__clicked||0)+1" onmouseover="window.__hover=1" data-dvui-handlers=\'[["onclick","window.__forged=1"]]\'>',
      '<button id="btn" onclick="window.__clicked=2">x</button>',
      '<a id="link" href="javascript:alert(1)">link</a>',
      '<form id="form" action="javascript:alert(1)"><input id="field" oninput="window.__typed=1"></form>',
      '<img id="pic" src="x.png" onerror="window.__error=1">',
      '<div id="srcdoc-host" srcdoc="<p>x</p>"></div>',
      '<iframe id="frame" src="https://evil.test" srcdoc="<script>parent.__framed=1</script>"></iframe>',
      '<object id="obj" data="https://evil.test"></object>',
      '<embed id="emb" src="https://evil.test">',
      '<base href="https://evil.test/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.test">',
      '<svg><set attributeName="onmouseover" to="alert(1)"></set><animate attributeName="href" to="javascript:alert(1)"></animate></svg>',
      '<div id="forged" data-dvui-handlers=\'[["onclick","window.__forged=1"]]\'>forged</div>',
      '</div>',
    ].join('')
    feed(page, streamingBody, false)
    await waitFor(page, () => rootOf(page)?.querySelector('#card') !== null)
    const root = rootOf(page)
    assert.equal(root.querySelector('#card').hasAttribute('onclick'), false)
    assert.equal(root.querySelector('#card').hasAttribute('onmouseover'), false)
    assert.equal(root.querySelector('#btn').hasAttribute('onclick'), false)
    assert.equal(root.querySelector('#field').hasAttribute('oninput'), false)
    assert.equal(root.querySelector('#pic').hasAttribute('onerror'), false)
    assert.equal(root.querySelector('#card').hasAttribute('data-dvui-handlers'), false)
    assert.equal(root.querySelector('#forged').hasAttribute('data-dvui-handlers'), false)
    assert.equal(root.querySelector('#link').hasAttribute('href'), false)
    assert.equal(root.querySelector('#form').hasAttribute('action'), false)
    assert.equal(root.querySelector('#srcdoc-host').hasAttribute('srcdoc'), false)
    assert.equal(root.querySelector('#frame'), null)
    assert.equal(root.querySelector('#obj'), null)
    assert.equal(root.querySelector('#emb'), null)
    assert.equal(root.querySelector('base'), null)
    assert.equal(root.querySelectorAll('meta').length, 0)
    assert.equal(root.querySelectorAll('set,animate').length, 0)
    assert.equal(page.window.__clicked, undefined)
    assert.equal(page.window.__forged, undefined)

    const finalBody = [
      '<div id="card" class="card" onclick="window.__onCardClick()">',
      '<div id="forged" data-dvui-handlers=\'[["onclick","window.__forged=1"]]\'>forged</div>',
      '<div id="srcdoc-host" srcdoc="<p>x</p>"></div>',
      '</div>',
      '<button id="btn" onclick="window.__clicked=(window.__clicked||0)+1">x</button>',
      '<a id="link" href="javascript:alert(1)">link</a>',
      '<form id="form" action="javascript:alert(1)"></form>',
      '<iframe id="frame" src="https://evil.test"></iframe>',
      '<meta http-equiv="refresh" content="0;url=https://evil.test">',
      '<svg><set attributeName="onmouseover" to="alert(1)"></set></svg>',
      '<script>window.__onCardClick=function(){window.__clicked=(window.__clicked||0)+10};window.__scriptRan=true</script>',
    ].join('')
    feed(page, finalBody, true)
    await waitFor(page, () => typeof page.window.__onCardClick === 'function' && rootOf(page).querySelector('#card')?.getAttribute('onclick') === 'window.__onCardClick()')
    assert.equal(page.window.__scriptRan, true)
    assert.equal(rootOf(page).querySelector('#card').getAttribute('onclick'), 'window.__onCardClick()')
    assert.equal(rootOf(page).querySelector('#btn').getAttribute('onclick'), 'window.__clicked=(window.__clicked||0)+1')
    assert.equal(rootOf(page).querySelector('#forged').hasAttribute('onclick'), false)
    assert.equal(rootOf(page).querySelector('#forged').hasAttribute('data-dvui-handlers'), false)
    assert.equal(rootOf(page).querySelectorAll('[data-dvui-handlers]').length, 0)
    assert.equal(rootOf(page).querySelector('#link').hasAttribute('href'), false)
    assert.equal(rootOf(page).querySelector('#form').hasAttribute('action'), false)
    assert.equal(rootOf(page).querySelector('#srcdoc-host').hasAttribute('srcdoc'), false)
    assert.equal(rootOf(page).querySelector('#frame'), null)
    assert.equal(rootOf(page).querySelectorAll('meta').length, 0)
    assert.equal(rootOf(page).querySelectorAll('set').length, 0)
    assert.equal(page.window.__forged, undefined)

    rootOf(page).querySelector('#card').dispatchEvent(new page.window.Event('click', { bubbles: true }))
    assert.equal(page.window.__clicked, 10)
    rootOf(page).querySelector('#btn').dispatchEvent(new page.window.Event('click', { bubbles: true }))
    assert.equal(page.window.__clicked, 11)
  } finally {
    page.window.close()
  }
})

test('finalization restores inline handlers on a touched form control without losing its edited value', async () => {
  const page = openStreamPage()
  try {
    const body = '<input id="slider" type="range" min="0" max="10" value="2" oninput="window.__val=this.value">'
    feed(page, body, false)
    await waitFor(page, () => rootOf(page).querySelector('#slider') !== null)
    const slider = rootOf(page).querySelector('#slider')
    assert.equal(slider.hasAttribute('oninput'), false)
    slider.value = '7'
    slider.dispatchEvent(new page.window.Event('input', { bubbles: true }))

    feed(page, body, true)
    await waitFor(page, () => rootOf(page).querySelector('#slider')?.getAttribute('oninput') === 'window.__val=this.value')
    const finalSlider = rootOf(page).querySelector('#slider')
    assert.equal(finalSlider.value, '7')
    finalSlider.value = '9'
    finalSlider.dispatchEvent(new page.window.Event('input', { bubbles: true }))
    assert.equal(page.window.__val, '9')
  } finally {
    page.window.close()
  }
})

test('stream runtime syncs <body> class and style onto the sandbox root without matching script literals', async () => {
  const page = openStreamPage()
  try {
    feed(page, '<script>var tpl = \'<body class="fake" style="color: red">\';</script><div id="a">1</div>', false)
    await waitFor(page, () => rootOf(page).querySelector('#a') !== null)
    assert.equal(rootOf(page).getAttribute('class'), null)
    assert.equal(rootOf(page).getAttribute('style'), null)

    feed(page, '<!doctype html><html><body data-cmp="a > b" class="dvui-root custom-shell" style="padding: 8px"><div id="b">2</div></body></html>', false)
    await waitFor(page, () => rootOf(page).querySelector('#b') !== null)
    assert.ok(rootOf(page).classList.contains('dvui-root'))
    assert.ok(rootOf(page).classList.contains('custom-shell'))
    assert.equal(rootOf(page).style.padding, '8px')

    feed(page, '<!doctype html><html><body><div id="c">3</div></body></html>', true)
    await waitFor(page, () => rootOf(page).querySelector('#c') !== null)
    assert.equal(rootOf(page).getAttribute('class'), null)
    assert.equal(rootOf(page).getAttribute('style'), null)
  } finally {
    page.window.close()
  }
})

test('dynamic and static sandbox documents share the same hardened capture and stream runtime', async () => {
  const dynamic = createStreamingHtmlDocument({ nonce: NONCE, hostNonce: HOST_NONCE })
  const staticDoc = createStaticStreamingHtmlDocument()
  const escapedFontStack = SANDBOX_SANS_FONT_STACK.replaceAll('"', '\\"')
  for (const [name, doc] of [['dynamic', dynamic], ['static', staticDoc]]) {
    for (const marker of [
      'function makeMemStorage(){',
      "ensureStorage('localStorage');ensureStorage('sessionStorage');",
      'history[fn]=function(state,title,url)',
      'function bumpEpoch(){domEpoch++;runawaySteps=0}',
      'function hasRunningAnimation(){',
      'if(runawaySteps>=3){syncOverflow(true);return;}',
      'function findBodyTag(html){',
      'function extractBodyShell(html){',
      'function syncRootShell(shell){',
      'function scrub(node,final){',
      'function restoreHandlers(){',
      'data-dvui-handlers',
      escapedFontStack,
      'html :where(*,*::before,*::after){box-sizing:border-box}',
      'html[data-card-sizing=\\"content\\"]{height:auto;overflow-y:hidden}',
      'html:where([data-card-sizing=\\"content\\"])>:where(body){padding:12px}',
    ]) {
      assert.ok(doc.includes(marker), `${name} sandbox document is missing ${marker}`)
    }
  }
  assert.ok(staticDoc.includes('location.hash'))
  assert.ok(!staticDoc.includes(NONCE))

  const captureCode = createCaptureCode('nonce-parity', { sizing: 'content' })
  assert.ok(captureCode.startsWith('(function(nonce,sizing,initTheme,sizingCss,designCss,hostNonce){'))
  assert.ok(captureCode.includes('html{font-family:' + escapedFontStack + ';'))

  const page = openStaticStreamPage()
  try {
    page.window.localStorage.setItem('static-key', 'static-value')
    assert.equal(page.window.localStorage.getItem('static-key'), 'static-value')
    assert.ok(page.window.document.getElementById('dvui-sizing-bridge')?.textContent?.includes('system-ui'))
    feed(page, [
      '<!doctype html><html><body class="static-shell" style="padding: 6px">',
      '<button id="go" onclick="window.__go=(window.__go||0)+1">go</button>',
      '<div id="forged" data-dvui-handlers=\'[["onclick","window.__forged=1"]]\'>x</div>',
      '<script>window.__staticScript=true</script>',
      '</body></html>',
    ].join(''), true)
    await waitFor(page, () => rootOf(page)?.querySelector('#go')?.getAttribute('onclick') === 'window.__go=(window.__go||0)+1')
    assert.equal(rootOf(page).getAttribute('class'), 'static-shell')
    assert.equal(rootOf(page).style.padding, '6px')
    assert.equal(page.window.__staticScript, true)
    assert.equal(rootOf(page).querySelector('#forged').hasAttribute('onclick'), false)
    assert.equal(rootOf(page).querySelector('#forged').hasAttribute('data-dvui-handlers'), false)
    rootOf(page).querySelector('#go').dispatchEvent(new page.window.Event('click', { bubbles: true }))
    assert.equal(page.window.__go, 1)
  } finally {
    page.window.close()
  }
})

test('finalization restores inline handlers before scripts run so init scripts can synchronously click or override handlers', async () => {
  const page = openStreamPage()
  try {
    const html = [
      '<button id="auto" onclick="window.__autoClicks=(window.__autoClicks||0)+1">auto</button>',
      '<button id="override" onclick="window.__overrideSource=\'inline\'">override</button>',
      '<script>',
      '  document.getElementById("auto").click();',
      '  document.getElementById("override").onclick = function () { window.__overrideSource = "script"; };',
      '</script>',
    ].join('')
    feed(page, html, true)
    await waitFor(page, () => page.window.__autoClicks === 1 && typeof rootOf(page)?.querySelector('#override')?.onclick === 'function')
    assert.equal(page.window.__autoClicks, 1)
    rootOf(page).querySelector('#override').click()
    assert.equal(page.window.__overrideSource, 'script')
  } finally {
    page.window.close()
  }
})

test('memory Storage fallback supports the `in` operator consistently with native Storage', () => {
  const script = createCaptureScript('nonce-storage-has', { sizing: 'content' })
  const html = `<!doctype html><html><head>${script}</head><body><script>
    const beforeSet = 'theme' in localStorage;
    localStorage.setItem('theme', 'dark');
    const afterSet = 'theme' in localStorage;
    const missing = 'missing-key' in localStorage;
    const hasMethod = 'getItem' in localStorage;
    const hasLength = 'length' in localStorage;
    localStorage.removeItem('theme');
    const afterRemove = 'theme' in localStorage;
    window.__hasResult = { beforeSet, afterSet, missing, hasMethod, hasLength, afterRemove };
  </script></body></html>`
  const page = new JSDOM(html, {
    url: 'https://canvas.test/opaque-has',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      const deny = () => { throw new win.DOMException('Storage disabled in opaque origin', 'SecurityError') }
      Object.defineProperty(win, 'localStorage', { configurable: true, get: deny })
    },
  })
  try {
    const r = page.window.__hasResult
    assert.ok(r)
    assert.equal(r.beforeSet, false)
    assert.equal(r.afterSet, true)
    assert.equal(r.missing, false)
    assert.equal(r.hasMethod, true)
    assert.equal(r.hasLength, true)
    assert.equal(r.afterRemove, false)
  } finally {
    page.window.close()
  }
})

test('content-mode ResizeObserver allows multi-frame CSS transitions, animations, and async resource loads without tripping the fuse', async () => {
  let roCallback
  let mockHeight = 120
  let animations = []
  let resolveFontsReady
  const fontsReady = new Promise((resolve) => { resolveFontsReady = resolve })
  const script = createCaptureScript('nonce-anim', { sizing: 'content' })
  const page = new JSDOM(`<!doctype html><html><head>${script}</head><body><div id="panel">hi</div><img id="pic"></body></html>`, {
    url: 'https://canvas.test/anim',
    runScripts: 'dangerously',
    virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.ResizeObserver = class {
        constructor(cb) { roCallback = cb }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      win.document.getAnimations = () => animations
      Object.defineProperty(win.document, 'fonts', {
        configurable: true,
        value: { ready: fontsReady },
      })
    },
  })
  try {
    const reports = []
    page.window.addEventListener('message', (ev) => {
      const report = canvasResizeReportOf(ev.data, 'nonce-anim')
      if (report) reports.push(report)
    })
    Object.defineProperty(page.window.document.body, 'scrollHeight', { configurable: true, get: () => mockHeight })
    assert.equal(typeof roCallback, 'function')
    await new Promise(resolve => page.window.setTimeout(resolve, 65))

    // Simulate a 15-frame CSS transition / @keyframes expansion with no DOM mutations.
    animations = [{ playState: 'running', effect: { getTiming: () => ({ iterations: 1 }) } }]
    for (let step = 1; step <= 15; step++) {
      mockHeight = 120 + step * 40
      roCallback()
      await Promise.resolve()
    }
    animations = []
    mockHeight = 760
    page.window.document.getElementById('panel').dispatchEvent(new page.window.Event('transitionend', { bubbles: true }))
    await new Promise(resolve => page.window.setTimeout(resolve, 15))
    assert.equal(reports.at(-1).height, 760)
    assert.equal(page.window.document.documentElement.style.overflowY, 'hidden')
    assert.equal(page.window.document.body.style.overflowY, 'hidden')

    // An infinite background spinner does not mask a real 100vh runaway loop.
    animations = [{ playState: 'running', effect: { getTiming: () => ({ iterations: Infinity }) } }]
    const beforeRunaway = reports.length
    for (let step = 0; step < 8; step++) {
      mockHeight += 40
      roCallback()
      await Promise.resolve()
    }
    await new Promise(resolve => page.window.setTimeout(resolve, 15))
    assert.ok(reports.length - beforeRunaway <= 3, `expected infinite spinner not to disable runaway fuse, got ${reports.length - beforeRunaway} reports`)
    assert.equal(page.window.document.documentElement.style.overflowY, 'auto')
    assert.equal(page.window.document.body.style.overflowY, 'auto')

    // Capture-phase <img> load and document.fonts.ready recover cleanly with updated height.
    animations = []
    mockHeight = 980
    page.window.document.getElementById('pic').dispatchEvent(new page.window.Event('load', { bubbles: false }))
    await new Promise(resolve => page.window.setTimeout(resolve, 15))
    assert.equal(reports.at(-1).height, 980)
    assert.equal(page.window.document.documentElement.style.overflowY, 'hidden')

    mockHeight = 1040
    resolveFontsReady()
    await new Promise(resolve => page.window.setTimeout(resolve, 15))
    assert.equal(reports.at(-1).height, 1040)
  } finally {
    page.window.close()
  }
})

test('stream runtime skips repeated DOMParser calls and root attribute writes when <body> shell is unchanged', async () => {
  const page = openStreamPage()
  try {
    const root = rootOf(page)
    let parseCount = 0
    const OrigDOMParser = page.window.DOMParser
    page.window.DOMParser = class extends OrigDOMParser {
      parseFromString(str, type) {
        parseCount++
        return super.parseFromString(str, type)
      }
    }
    let setCalls = 0
    let removeCalls = 0
    const origSet = root.setAttribute.bind(root)
    const origRemove = root.removeAttribute.bind(root)
    root.setAttribute = (name, value) => {
      if (name === 'class' || name === 'style') setCalls++
      return origSet(name, value)
    }
    root.removeAttribute = (name) => {
      if (name === 'class' || name === 'style') removeCalls++
      return origRemove(name)
    }

    // Frame 1 introduces <body class/style>: parses once and writes class + style once.
    feed(page, '<!doctype html><html><body class="shell-a" style="padding: 10px"><div id="n1">1</div>', false)
    await waitFor(page, () => root.querySelector('#n1') !== null)
    assert.equal(parseCount, 1)
    assert.equal(setCalls, 2)
    assert.equal(removeCalls, 0)

    // Subsequent streaming frames with identical <body> skip DOMParser and attribute writes.
    feed(page, '<!doctype html><html><body class="shell-a" style="padding: 10px"><div id="n1">1</div><div id="n2">2</div>', false)
    await waitFor(page, () => root.querySelector('#n2') !== null)
    feed(page, '<!doctype html><html><body class="shell-a" style="padding: 10px"><div id="n1">1</div><div id="n2">2</div><div id="n3">3</div>', false)
    await waitFor(page, () => root.querySelector('#n3') !== null)
    assert.equal(parseCount, 1)
    assert.equal(setCalls, 2)
    assert.equal(removeCalls, 0)

    // Final frame with same <body> verifies once via DOMParser but avoids redundant attribute writes.
    feed(page, '<!doctype html><html><body class="shell-a" style="padding: 10px"><div id="n1">1</div><div id="n2">2</div><div id="n3">3</div><div id="n4">4</div></body></html>', true)
    await waitFor(page, () => root.querySelector('#n4') !== null)
    assert.equal(parseCount, 2)
    assert.equal(setCalls, 2)
    assert.equal(removeCalls, 0)
    assert.equal(root.getAttribute('class'), 'shell-a')
    assert.equal(root.style.padding, '10px')
  } finally {
    page.window.close()
  }
})
