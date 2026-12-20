import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import {
  CHART_KINDS,
  checkShownView,
  compileDeepUiLang,
  compileFormula,
  createScope,
  evaluate,
  resolve,
  resolveViewInput,
  validateViewAnswer,
  viewAnswerText,
  viewInputs,
  viewScope,
} from '../src/deep-view/core.js'
import * as coreLite from '../src/deep-view/core-lite.js'
import {
  DEEP_VIEW_FENCE_LANGUAGES,
  DEEP_VIEW_HTML_FENCE_LANGUAGES,
  compileDeepUi,
  parseDeepUi,
} from '../src/deep-view/parser.js'
import { readLegacyFence } from '../src/deep-view/legacy.js'
import { DEEP_VIEW_CSS } from '../src/deep-view/styles.js'
import { imViewChoices } from '../src/host/im/view-choices.js'
import { imViewFormText, parseImViewForm } from '../src/host/im/view-form.js'

test('upgraded formula engine supports aggregates, strings, math functions, powers, and constants', () => {
  const evalExpr = (expr, scopeObj = {}) => {
    const compiled = compileFormula(expr)
    assert.equal('error' in compiled, false, `${expr}: ${compiled.error}`)
    const out = evaluate(compiled.tree, createScope(new Map(Object.entries(scopeObj)), new Map()))
    assert.equal('error' in out, false, `${expr}: ${out.error}`)
    return out.value
  }
  assert.equal(evalExpr('sum(xs)', { xs: [10, 20, 30] }), 60)
  assert.equal(evalExpr('mean(xs)', { xs: [10, 20, 30] }), 20)
  assert.equal(evalExpr('avg(xs)', { xs: [2, 4, 6] }), 4)
  assert.equal(evalExpr('count(xs)', { xs: [1, 2, 3, 4] }), 4)
  assert.equal(evalExpr('length("deepview")'), 8)
  assert.equal(evalExpr('join(tags, ", ")', { tags: ['a', 'b', 'c'] }), 'a, b, c')
  assert.equal(evalExpr('contains("hello world", "world")'), true)
  assert.equal(evalExpr('2 ** 3'), 8)
  assert.equal(evalExpr('2 ^ 4'), 16)
  assert.ok(Math.abs(evalExpr('sin(PI / 2)') - 1) < 1e-9)
  assert.ok(Math.abs(evalExpr('cos(0)') - 1) < 1e-9)
  assert.ok(Math.abs(evalExpr('ln(E)') - 1) < 1e-9)
  assert.equal(evalExpr('log2(8)'), 3)
  assert.equal(evalExpr('log(100)'), 2)
})

test('JSON strings follow object validation and remain distinct from language patches', () => {
  const view = { type: 'text', text: 'Hello' }
  const encoded = JSON.stringify(view)
  assert.deepEqual(resolveViewInput('Card', '  ' + encoded), resolveViewInput('Card', view))
  assert.equal(coreLite.viewCardText({ title: 'Card', view: encoded }), coreLite.viewCardText({ title: 'Card', view }))
  assert.match(resolveViewInput('', JSON.stringify({ ...view, text: 'x'.repeat(9000) })).error, /8192/)
  assert.ok(resolveViewInput('', encoded.slice(0, -1)).error)
  assert.ok(resolveViewInput('', JSON.stringify(encoded)).error)
  const base = resolveViewInput('', 'root = Text("Original")')
  assert.ok(resolveViewInput('', encoded, base).error)
})

test('deepui-lang compiles complete, partial streaming, and patched views through resolveViewInput', () => {
  const dsl = [
    'title = "Quarterly KPI"',
    'root = Stack([kpi, steps])',
    'kpi = Row([Metric("Revenue", 1200, "$"), Badge("On Track", "good")])',
    'steps = Steps([{ label: "Collect", status: "done" }, { label: "Verify", status: "active" }])',
  ].join('\n')

  const first = resolveViewInput(undefined, dsl)
  assert.equal(first.error, undefined, first.error)
  assert.equal(first.shown.title, 'Quarterly KPI')
  assert.equal(first.shown.interactive, false)
  assert.equal(first.shown.view.type, 'stack')
  assert.equal(first.shown.view.children[0].type, 'row')
  assert.equal(first.shown.view.children[0].children[1].type, 'badge')
  assert.equal(first.shown.view.children[1].type, 'steps')

  // Statement patch updates one symbol while preserving untouched statements.
  const patch = 'kpi = Row([Metric("Revenue", 1500, "$"), Badge("Ahead", "good")])'
  const patched = resolveViewInput(undefined, patch, { ...first.shown, revision: 1, source: first.source })
  assert.equal(patched.error, undefined, patched.error)
  assert.equal(patched.shown.title, 'Quarterly KPI')
  assert.equal(patched.shown.view.children[0].children[0].value, 1500)
  assert.equal(patched.shown.view.children[1].type, 'steps')

  // Streaming partial prefix yields a partial view + skeleton placeholders for forward refs.
  const partial = compileDeepUiLang('title = "Live"\nroot = Stack([Metric("Done", 3), pendingChart])\n', false)
  assert.equal(partial.state, 'partial')
  assert.equal(partial.shown.title, 'Live')
  assert.ok(Array.isArray(partial.skeletons) && partial.skeletons.length >= 1)
})

test('all 9 chart kinds plus tabs, input, badge, image, steps, flow, math, and map validate cleanly', () => {
  for (const kind of CHART_KINDS) {
    const chart = kind === 'scatter'
      ? { type: 'chart', kind: 'scatter', id: 'pts', xKey: 'x', yKey: 'y', data: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }
      : { type: 'chart', kind, categories: ['Q1', 'Q2'], series: [{ name: 'A', values: [10, 20] }] }
    const checked = checkShownView('Chart', chart)
    assert.equal(checked.error, undefined, `chart kind ${kind}: ${checked.error}`)
  }

  const rich = checkShownView('Rich Workspace', {
    type: 'tabs',
    label: 'Views',
    children: [
      {
        type: 'stack',
        label: 'Overview',
        children: [
          { type: 'badge', text: 'v0.4.0', tone: 'accent' },
          { type: 'image', src: 'https://example.com/chart.png', alt: 'Chart' },
          { type: 'input', id: 'note', label: 'Note', value: 'initial', multiline: true },
          { type: 'choice', id: 'tags', label: 'Tags', multi: true, allowCustom: true, options: ['API', 'UI'] },
          { type: 'submit', id: 'save', label: 'Save' },
        ],
      },
      {
        type: 'stack',
        label: 'Pipeline',
        children: [{
          type: 'flow',
          id: 'pipe',
          nodes: [{ id: 'a', label: 'Ingest' }, { id: 'b', label: 'Serve' }],
          edges: [{ from: 'a', to: 'b', label: 'sync' }],
        }],
      },
      {
        type: 'stack',
        label: 'Curve',
        children: [{
          type: 'math',
          id: 'plot',
          mathPoints: [{ id: 'p', x: 1, y: 0 }],
          curves: [{ expression: 'sin(x)', label: 'sine' }],
        }],
      },
      {
        type: 'stack',
        label: 'Region',
        children: [{
          type: 'map',
          id: 'geo',
          center: [121.47, 31.23],
          zoom: 10,
          locations: [{ id: 'sh', lat: 31.23, lng: 121.47, label: 'Shanghai' }],
        }],
      },
    ],
  })
  assert.equal(rich.error, undefined, rich.error)
  assert.equal(rich.interactive, true)
  const inputs = viewInputs(rich.view)
  assert.ok(inputs.some(n => n.id === 'note'))
  assert.ok(inputs.some(n => n.id === 'tags'))

  // Validate multi-choice + custom value + text input answer.
  const ans = validateViewAnswer(rich.view, 'save', { inputs: { note: 'looks good', tags: ['API', 'CustomTag'] } })
  assert.equal(ans.error, undefined, ans.error)
  assert.deepEqual(ans.inputs.tags, ['API', 'CustomTag'])
  assert.match(viewAnswerText(rich.view, { action: 'save', values: ans }), /looks good/)

  // Flow layout auto-positions nodes with dagre in full core, and also works in zero-dep core-lite.
  const flowNode = rich.view.children[1].children[0]
  assert.ok(flowNode.nodes.every(n => typeof n.x === 'number' && typeof n.y === 'number'))
  const liteFlow = coreLite.checkShownView('Lite Flow', {
    type: 'flow',
    id: 'lf',
    nodes: [{ id: 'n1', label: 'A' }, { id: 'n2', label: 'B' }],
    edges: [{ from: 'n1', to: 'n2' }],
  })
  assert.equal(liteFlow.error, undefined, liteFlow.error)
})

test('DS Bot backward compatibility: confirm, form, html, and IM helpers keep working', () => {
  const formView = checkShownView('Report', {
    type: 'stack',
    children: [
      { type: 'html', html: '<b>Preview</b>', summary: 'HTML preview' },
      {
        type: 'form',
        id: 'send',
        submitLabel: 'Send',
        cancelLabel: 'Discard',
        fields: [
          { id: 'subject', label: 'Subject', value: 'Hello' },
          { id: 'body', label: 'Body', value: 'Line 1', multiline: true },
        ],
      },
    ],
  })
  assert.equal(formView.error, undefined, formView.error)
  assert.equal(formView.interactive, true)
  const formAns = validateViewAnswer(formView.view, 'send', { fields: { subject: 'Hi', body: 'World' } })
  assert.equal(formAns.error, undefined)

  const confirmView = checkShownView('Deploy', {
    type: 'confirm',
    id: 'go',
    confirmLabel: 'Ship',
    cancelLabel: 'Hold',
  })
  assert.equal(confirmView.error, undefined)
  assert.equal(imViewChoices(confirmView.view).length, 2)

  // New input & choice.multi nodes inside tabs are handled by IM form helpers.
  const imInputView = checkShownView('Prefs', {
    type: 'tabs',
    children: [
      {
        type: 'stack',
        label: 'Main',
        children: [
          { type: 'input', id: 'memo', label: 'Memo', value: 'hi' },
          { type: 'choice', id: 'modes', label: 'Modes', multi: true, options: ['Fast', 'Safe'] },
          { type: 'submit', id: 'ok', label: 'Apply' },
        ],
      },
      {
        type: 'stack',
        label: 'Info',
        children: [{ type: 'text', text: 'Extra details' }],
      },
    ],
  })
  assert.equal(imInputView.error, undefined, imInputView.error)
  assert.deepEqual(imViewChoices(imInputView.view), [])
  const promptText = imViewFormText(imInputView.view, 'AB12')
  assert.match(promptText, /1: Memo/)
  assert.match(promptText, /2: Modes/)
  const parsed = parseImViewForm(imInputView.view, '\n1: updated memo\n2: 1, 2')
  assert.equal(parsed.error, undefined, parsed.error)
  assert.equal(parsed.values.inputs.memo, 'updated memo')
  assert.deepEqual(parsed.values.inputs.modes, ['Fast', 'Safe'])
})

test('inline fences (deepui / deepui-html), legacy fallback, and pure-JS DEEP_VIEW_CSS work', () => {
  assert.ok(DEEP_VIEW_FENCE_LANGUAGES.includes('deepui'))
  assert.ok(DEEP_VIEW_FENCE_LANGUAGES.includes('deep-view'))
  assert.ok(DEEP_VIEW_HTML_FENCE_LANGUAGES.includes('deepui-html'))

  const md = 'Intro\n\n```deepui\ntitle = "Summary"\nroot = Metric("Score", 98, "%")\n```\n\nOutro'
  const parts = parseDeepUi(md)
  assert.equal(parts.length, 3)
  assert.equal(parts[1].kind, 'view')
  assert.equal(parts[1].shown.title, 'Summary')
  assert.equal(parts[1].shown.view.type, 'metric')

  const jsonFence = compileDeepUi('{"title":"Budget","view":{"type":"metric","label":"Total","value":42}}', true)
  assert.equal(jsonFence.state, 'complete')
  assert.equal(jsonFence.shown.title, 'Budget')

  const legacy = readLegacyFence('{"title":"Old","view":{"type":"kanban","columns":[]}}')
  assert.ok(legacy !== null)
  assert.ok(legacy.types.includes('kanban'))

  assert.ok(typeof DEEP_VIEW_CSS === 'string' && DEEP_VIEW_CSS.includes('.dvui-root') && DEEP_VIEW_CSS.includes('--dsw-alias-label-primary'))
})

test('React DeepViewFence, DeepViewHtmlFence, and new WidgetView nodes render cleanly', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { WidgetView, DeepViewFence, DeepViewHtmlFence } from './src/deep-view/react.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const Fragment = Symbol('Fragment')
  const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } })
  const react = {
    createElement: h,
    Fragment,
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: current => ({ current }),
    useMemo: make => make(),
    useCallback: fn => fn,
    useEffect() {},
    useLayoutEffect() {},
    useId: () => 'dv-id',
    useSyncExternalStore: (_sub, snap) => snap(),
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : {}),
    URL,
    TextEncoder,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Map,
    Set,
    RegExp,
    JSON,
    Date,
    Promise,
    Error,
    RangeError,
    TypeError,
    Intl,
    console,
  })
  const { WidgetView, DeepViewFence, DeepViewHtmlFence } = mod.exports
  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
    return { ...node, props: { ...(node.props ?? {}), children: expand(node.props?.children) } }
  }
  const findAll = (node, pred, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(item => findAll(item, pred, out)); return out }
    if (pred(node)) out.push(node)
    findAll(node.props?.children, pred, out)
    return out
  }

  // Render DeepViewFence with deepui-lang tabs + badge + steps + sparkline + input
  const code = [
    'title = "Status Board"',
    'root = Tabs("Board", [ops, notes])',
    'ops = Stack([Badge("Healthy", "good"), Steps([{ label: "Build", status: "done" }]), Chart("sparkline", ["1", "2", "3"], [{ name: "CPU", values: [10, 40, 25] }])], { label: "Ops" })',
    'notes = Stack([Input("note", "Note", { value: "ok" })], { label: "Notes" })',
  ].join('\n')
  const fenceTree = expand(DeepViewFence({ code, streaming: false }))
  assert.equal(findAll(fenceTree, n => n.props?.role === 'tab').length, 2)
  assert.ok(findAll(fenceTree, n => n.props?.className === 'dvui-badge').length >= 1)
  assert.ok(findAll(fenceTree, n => n.props?.className === 'dvui-steps').length >= 1)
  assert.ok(findAll(fenceTree, n => n.type === 'svg' && n.props?.className === 'dvui-chart-svg').length >= 1)

  // Streaming empty DeepViewHtmlFence renders a quiet pending placeholder.
  const htmlPending = expand(DeepViewHtmlFence({ code: '  ', streaming: true }))
  assert.ok(findAll(htmlPending, n => typeof n.props?.className === 'string' && n.props.className.includes('dvui-fence-pending')).length === 1)

  // WidgetView resolves upgraded formulas in live scope.
  const calc = checkShownView('Calc', {
    type: 'stack',
    let: { total: 'pow(a, 2) + 5' },
    children: [
      { type: 'slider', id: 'a', label: 'A', min: 0, max: 50, value: 5 },
      { type: 'metric', label: 'Total', value: { '=': 'total' } },
    ],
  })
  assert.equal(resolve(calc.view.children[1].value, viewScope(calc.view)), 30)
  const calcTree = expand(WidgetView({ view: calc.view }))
  assert.ok(findAll(calcTree, n => typeof n.props?.className === 'string' && n.props.className.includes('dv-widget-metric-value')).length === 1)
})

test('concurrent streaming compileDeepUi calls isolate per-owner parser state', () => {
  const ownerA = {}
  const ownerB = {}
  const a1 = 'title = "Card A"\nroot = Stack([Metric("A", 1), nextA])\n'
  const b1 = 'title = "Card B"\nroot = Stack([Metric("B", 2), nextB])\n'
  const resA1 = compileDeepUi(a1, false, ownerA)
  const resB1 = compileDeepUi(b1, false, ownerB)
  assert.equal(resA1.state, 'partial')
  assert.equal(resB1.state, 'partial')
  assert.equal(resA1.shown.title, 'Card A')
  assert.equal(resB1.shown.title, 'Card B')

  // Advancing ownerA after interleaved ownerB still resolves incrementally and preserves ownerB.
  const a2 = `${a1}nextA = Badge("OK", "good")\n`
  const b2 = `${b1}nextB = Badge("Live", "accent")\n`
  const resA2 = compileDeepUi(a2, false, ownerA)
  const resB2 = compileDeepUi(b2, false, ownerB)
  assert.equal(resA2.state, 'complete')
  assert.equal(resB2.state, 'complete')
  assert.equal(resA2.shown.title, 'Card A')
  assert.equal(resB2.shown.title, 'Card B')
})

test('HtmlFrame enforces strict frame nonce and clamps reported height to 1600px', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { HtmlFrame, frameDocument } from './src/deep-view/react/frame.jsx'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })
  const listeners = new Map()
  let lastHeight = null
  const contentWindow = {}
  let effectFn = null
  const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } })
  const react = {
    createElement: h,
    createContext: (initial) => ({ value: initial }),
    useContext: ctx => ctx.value,
    useState: (init) => {
      const value = typeof init === 'function' ? init() : init
      return [value, (next) => { lastHeight = next }]
    },
    useRef: current => ({ current: current === null ? { contentWindow } : current }),
    useMemo: make => make(),
    useEffect: (fn) => { effectFn = fn },
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : {}),
    window: {
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: (ev) => listeners.delete(ev),
    },
    document: { body: null, documentElement: null },
    Math,
    Object,
    Array,
    String,
    Number,
    JSON,
  })
  const tinyEl = mod.exports.HtmlFrame({ node: { html: '<p>hi</p>', summary: 'tiny', height: 2 } })
  const tinyIframe = typeof tinyEl.type === 'function' ? tinyEl.type(tinyEl.props) : tinyEl
  assert.equal(tinyIframe.props.style.height, '24px', 'initial node.height must clamp to MIN_HEIGHT before any message arrives')
  const el = mod.exports.HtmlFrame({ node: { html: '<p>hi</p>', summary: 'demo', height: 999999 } })
  const iframeEl = typeof el.type === 'function' ? el.type(el.props) : el
  assert.equal(iframeEl.props.style.height, '1600px', 'initial node.height must clamp to MAX_HEIGHT before any message arrives')
  const doc = mod.exports.frameDocument('<meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test"><iframe src="https://evil.test"></iframe><p>safe</p>', {}, 'n1')
  assert.doesNotMatch(doc, /http-equiv\s*=\s*["']?refresh/i)
  assert.doesNotMatch(doc, /<base\b/i)
  assert.doesNotMatch(doc, /<iframe\b/i)
  assert.match(doc, /window\.open=\(\)=>null/)
  assert.match(doc, /connect-src 'none'/)
  const nonce = iframeEl.props['data-dv-nonce']
  assert.ok(typeof nonce === 'string' && nonce.startsWith('dvf-'))
  effectFn()
  const onMessage = listeners.get('message')
  assert.equal(typeof onMessage, 'function')

  // Missing or wrong nonce must be ignored.
  onMessage({ source: contentWindow, data: { type: 'dv-view-height', height: 500 } })
  assert.equal(lastHeight, null)
  onMessage({ source: contentWindow, data: { type: 'dv-view-height', nonce: 'wrong', height: 500 } })
  assert.equal(lastHeight, null)
  // Valid nonce clamps extreme height at 1600.
  onMessage({ source: contentWindow, data: { type: 'dv-view-height', nonce, height: 99999 } })
  assert.equal(lastHeight, 1600)
})

test('deep-view-assets serves /api/bot/deep-view-rich.js and /api/bot/deep-view-html-frame.html with ETag 304 and strict CSP', async () => {
  const { readFileSync } = await import('node:fs')
  const {
    DEEP_VIEW_HTML_FRAME_ROUTE,
    DEEP_VIEW_RICH_FILE,
    DEEP_VIEW_RICH_ROUTE,
    createDeepViewRichRoute,
    install,
  } = await import('../src/host/deep-view-assets.js')
  const { bundleDeepViewRich } = await import('../scripts/build-client.mjs')

  const built = await bundleDeepViewRich()
  const committed = readFileSync(DEEP_VIEW_RICH_FILE, 'utf8').replace(/\r\n/g, '\n')
  assert.equal(committed, built, 'assets/deep-view-rich.js is stale: run `npm run build` in ds-bot and commit it')
  assert.doesNotMatch(committed, /\.deps-cache/, 'deep-view-rich.js must not embed symlink cache paths')

  const routes = new Map()
  const ctx = {
    effect: (fn) => fn(),
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {} } } },
  }
  install({ ctx })
  assert.equal(routes.size, 2)
  const route = routes.get(`/${DEEP_VIEW_RICH_ROUTE}`)
  assert.ok(route, 'deep-view rich asset route registered')
  assert.deepEqual(route.methods, ['GET'])

  const htmlRoute = routes.get(`/${DEEP_VIEW_HTML_FRAME_ROUTE}`)
  assert.ok(htmlRoute, 'deep-view html frame route registered')
  assert.deepEqual(htmlRoute.methods, ['GET'])
  const htmlRes = await htmlRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_HTML_FRAME_ROUTE}?inject=<script>alert(1)</script>`))
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.match(htmlRes.headers.get('content-security-policy') || '', /connect-src 'none'/)
  assert.doesNotMatch(htmlRes.headers.get('content-security-policy') || '', /navigate-to/)
  assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer')
  const htmlBody = await htmlRes.text()
  assert.doesNotMatch(htmlBody, /alert\(1\)/, 'static html frame must never reflect query parameters')
  assert.match(htmlBody, /dvui-inline-html-root/)
  const htmlEtag = htmlRes.headers.get('etag')
  assert.ok(htmlEtag)
  const html304 = await htmlRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_HTML_FRAME_ROUTE}`, {
    headers: { 'if-none-match': htmlEtag },
  }))
  assert.equal(html304.status, 304)

  const res = await route.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/javascript; charset=utf-8')
  assert.equal(res.headers.get('cache-control'), 'no-cache')
  assert.equal(await res.text(), committed)
  const etag = res.headers.get('etag')
  assert.ok(etag)
  const res304 = await route.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`, { headers: { 'if-none-match': etag } }))
  assert.equal(res304.status, 304)
  // Missing asset path fails closed with 404 through the real route handler.
  const missingRoute = createDeepViewRichRoute(new URL('../../assets/nonexistent-deep-view-rich.js', import.meta.url))
  const res404 = await missingRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`))
  assert.equal(res404.status, 404)
})

test('fillComposerDraft degrades safely when action methods are missing and fills/appends cleanly when present', async () => {
  const { fillComposerDraft } = await import('../src/deep-view/draft.js')
  assert.equal(fillComposerDraft({ draft: '', phase: 'plain' }, undefined, 'hi', false), false)
  assert.equal(fillComposerDraft({ draft: '', phase: 'plain' }, {}, 'hi', false), false)
  assert.equal(fillComposerDraft({ draft: 'existing', phase: 'plain' }, { setDraft: () => {} }, 'hi', false), false)

  const calls = []
  const actions = {
    setDraft: (text) => calls.push(['setDraft', text]),
    captureInsertion: () => ({ start: 0, end: 0 }),
    insertText: (text, span) => { calls.push(['insertText', text, span]); return true },
    persistDraft: () => calls.push(['persistDraft']),
  }
  assert.equal(fillComposerDraft({ draft: '', phase: 'plain' }, actions, 'hello', false), true)
  assert.equal(fillComposerDraft({ draft: 'hello', phase: 'plain' }, actions, 'world', false), true)
  assert.equal(fillComposerDraft({ draft: 'hello', phase: 'plain' }, actions, 'replaced', true), true)
  assert.deepEqual(calls, [
    ['setDraft', 'hello'],
    ['persistDraft'],
    ['insertText', '\n\nworld', { start: 5, end: 5 }],
    ['persistDraft'],
    ['setDraft', 'replaced'],
    ['persistDraft'],
  ])
})

test('rich-lazy-plugin createRichHostRequire provides react/jsx-runtime and instantiates assets/deep-view-rich.js in vm', async () => {
  const { readFileSync } = await import('node:fs')
  const { runInNewContext } = await import('node:vm')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: "export { createRichHostRequire } from './src/deep-view/react/rich-lazy-plugin.jsx'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })
  const react = {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    forwardRef: fn => fn,
    memo: fn => fn,
    createContext: initial => ({ value: initial, Provider: () => null }),
    useContext: ctx => ctx.value,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: make => make(),
    useCallback: fn => fn,
    useRef: current => ({ current }),
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const reactDom = { createPortal: node => node, flushSync: fn => fn() }
  const helperMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: helperMod,
    exports: helperMod.exports,
    require: id => (id === 'react' ? react : id === 'react-dom' ? reactDom : {}),
    Object,
    Array,
    String,
    Number,
    Symbol,
  })
  const hostRequire = helperMod.exports.createRichHostRequire(react, reactDom)
  const jsxRuntime = hostRequire('react/jsx-runtime')
  const el = jsxRuntime.jsxs('div', { id: 'a', children: ['x', 'y'] }, 'k1')
  assert.equal(el.props.key, 'k1')
  assert.deepEqual(el.children, ['x', 'y'])

  const richSource = readFileSync(new URL('../assets/deep-view-rich.js', import.meta.url), 'utf8')
  const sandbox = { globalThis: null, self: null, window: null, navigator: { userAgent: '' }, document: { createElement: () => ({ style: {} }) }, URL, Math, Object, Array, String, Number, Boolean, Symbol, Map, Set, WeakMap, WeakSet, Promise, RegExp, Date, JSON, Error, TypeError, RangeError, Float32Array, Float64Array, Int32Array, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView, console, setTimeout, clearTimeout }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  sandbox.window = sandbox
  runInNewContext(richSource, sandbox)
  const richMod = sandbox.__dsBotDeepViewRich__(hostRequire)
  assert.equal(typeof richMod.FlowView, 'function')
  assert.equal(typeof richMod.MathView, 'function')
  assert.equal(typeof richMod.MapView, 'function')
})

test('show_view base_revision statement patches persist in state.resolvedViews for cross-page replay and WidgetCell', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dv-patch-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const bot = { id: 'b1', name: 'Chief', sessionId: 's1', parts: [], createdAt: 1 }
  rt.state.bots.b1 = bot
  rt.chatOwners.set('s1', 'b1')

  const base = resolveViewInput('Metrics', 'm = Metric("Latency", 120)\nroot = Stack(m)\n')
  assert.equal(base.error, undefined)
  const patched = resolveViewInput('Metrics', 'm = Metric("Latency", 42)\n', { ...base.shown, revision: 1, source: base.source })
  assert.equal(patched.error, undefined)
  assert.equal(patched.shown.view.children[0].value, 42)
  // Without base snapshot, the patch snippet alone would fail with "no root statement".
  const orphan = resolveViewInput('Metrics', 'm = Metric("Latency", 42)\n')
  assert.notEqual(orphan.error, undefined)

  // Persisting the resolved patch snapshot in state.resolvedViews lets single-event
  // (cross-page / incremental) displayItems projection render the patched card cleanly.
  rt.state.resolvedViews.s1 = {
    'call-patch-2': { title: patched.shown.title, view: patched.shown.view, interactive: patched.shown.interactive },
  }
  const items = rt.displayItems('s1', [
    {
      type: 'tool/call',
      seq: 20,
      time: 1000,
      data: {
        name: 'show_view',
        callId: 'call-patch-2',
        arguments: { view_id: 'dash', base_revision: 1, title: 'Metrics', view: 'm = Metric("Latency", 42)\n', await_reply: false },
      },
    },
  ], null, 1)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'view')
  assert.equal(items[0].title, 'Metrics')
  assert.equal(items[0].view.children[0].value, 42)
})

test('DEEP_VIEW_CSS bridges every referenced --dsw-* token and styles .dv-view-frame', async () => {
  const { DEEP_VIEW_CSS } = await import('../src/deep-view/styles.js')
  assert.match(DEEP_VIEW_CSS, /\.dv-view-frame\b/, 'HtmlFrame stylesheet must be included in DEEP_VIEW_CSS')
  const used = new Set([...DEEP_VIEW_CSS.matchAll(/var\((--dsw-[a-z0-9-]+)\)/g)].map(m => m[1]))
  const defined = new Set([...DEEP_VIEW_CSS.matchAll(/(--dsw-[a-z0-9-]+)\s*:/g)].map(m => m[1]))
  const missing = [...used].filter(token => !defined.has(token))
  assert.deepEqual(missing, [], `undefined --dsw-* tokens in DEEP_VIEW_CSS: ${missing.join(', ')}`)
})




