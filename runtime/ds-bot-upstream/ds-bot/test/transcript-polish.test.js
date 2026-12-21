import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "import './src/client/locales/all.js'",
      "export { EventGroup, compactChatRows, compactGroupReplies, summarizeEventGroup, turnErrorSignature } from './src/client/transcript-grouping.js'",
      "export { ChangesCard, CHANGES_CSS } from './src/client/changes-card.js'",
      "export { FailureCell, GroupFailureEvent, TURN_ERROR_CSS } from './src/client/turn-error.js'",
      "export { CONVERSATION_CSS } from './src/client/styles.js'",
      "export { DSH_CONVERSATION_CSS } from './src/client/styles-dsh.js'",
      "export { installLocale } from './src/client/i18n.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const stateSlots = new Map()
let scope = ''
let cursor = 0
const hook = (make) => {
  if (!stateSlots.has(scope)) stateSlots.set(scope, [])
  const list = stateSlots.get(scope)
  const idx = cursor++
  if (list[idx] === undefined) list[idx] = make()
  return list[idx]
}
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } }),
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const cell = hook(() => ({ v: typeof initial === 'function' ? initial() : initial }))
    return [cell.v, (next) => { cell.v = typeof next === 'function' ? next(cell.v) : next }]
  },
  useRef: initial => hook(() => ({ current: initial })),
  useEffect() {},
  useLayoutEffect() {},
  useMemo: fn => fn(),
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, get) => get(),
  useId: () => 'tp-id',
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  URL,
  URLSearchParams,
  navigator: { clipboard: { writeText: async () => {} } },
  document: { hidden: false },
  require: name => (
    name === 'react' ? react
      : name === 'react-dom' ? { createPortal: n => n }
        : { MarkdownText: () => null }
  ),
})

const {
  EventGroup,
  compactChatRows,
  compactGroupReplies,
  summarizeEventGroup,
  turnErrorSignature,
  ChangesCard,
  CHANGES_CSS,
  FailureCell,
  GroupFailureEvent,
  TURN_ERROR_CSS,
  CONVERSATION_CSS,
  DSH_CONVERSATION_CSS,
  installLocale,
} = mod.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type !== 'function') {
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const prev = [scope, cursor]
  scope = `${scope}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
  cursor = 0
  try {
    return { ...node, props: { ...node.props, children: [expand(node.type(node.props))] } }
  } finally {
    [scope, cursor] = prev
  }
}

const walk = (node, pred, out = []) => {
  if (Array.isArray(node)) { node.forEach(c => walk(c, pred, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  walk(node.props?.children, pred, out)
  return out
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const roster = {
  byId: {
    self: { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' },
    b1: { id: 'b1', name: 'Architect', color: 'purple', sessionId: 'b1' },
    b2: { id: 'b2', name: 'Coder', color: 'green', sessionId: 'b2' },
  },
  bots: [
    { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' },
    { id: 'b1', name: 'Architect', color: 'purple', sessionId: 'b1' },
    { id: 'b2', name: 'Coder', color: 'green', sessionId: 'b2' },
  ],
  rooms: [],
  roomsById: {},
  exchangeTurns: {},
}

test('EventGroup summarizes participating bots and latest preview, and toggles aria-expanded on click', () => {
  const summary = summarizeEventGroup([
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
  ], { roster })
  assert.deepEqual([...summary.bots.map(b => b.id)], ['b1', 'b2'])
  assert.match(summary.preview, /Note from Coder/)

  stateSlots.clear()
  scope = ''
  cursor = 0
  const render = () => expand(react.createElement(
    EventGroup,
    { count: 3, bots: [roster.byId.b1, roster.byId.b2], preview: 'Delegated to Coder' },
    react.createElement('div', { className: 'bt-event', key: 'a' }, 'Reply from Architect'),
    react.createElement('div', { className: 'bt-event', key: 'b' }, 'Cancelled work for Coder'),
    react.createElement('div', { className: 'bt-event', key: 'c' }, 'Delegated to Coder'),
  ))

  const collapsed = render()
  const btn = walk(collapsed, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.ok(btn)
  assert.equal(btn.props['aria-expanded'], false)
  assert.match(textOf(btn), /3 activity updates/)
  assert.match(textOf(btn), /Delegated to Coder/)
  assert.equal(walk(collapsed, n => n.props?.className === 'bt-event-group-list').length, 0)

  btn.props.onClick()
  const expanded = render()
  const btnOpen = walk(expanded, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.equal(btnOpen.props['aria-expanded'], true)
  const list = walk(expanded, n => n.props?.className === 'bt-event-group-list')[0]
  assert.ok(list)
  assert.equal(walk(list, n => n.props?.className === 'bt-event').length, 3)

  // Keyed EventGroup preserves expanded state across unmount/remount (e.g. list virtualization).
  const renderKeyed = () => expand(react.createElement(
    EventGroup,
    { groupKey: 'persist-group-1', count: 2, bots: [roster.byId.b1], preview: 'Note from Coder' },
    react.createElement('div', { className: 'bt-event', key: 'x' }, 'Note from Coder'),
  ))
  stateSlots.clear(); scope = ''; cursor = 0
  const k1 = renderKeyed()
  walk(k1, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0].props.onClick()
  // Simulate full unmount + remount by wiping React state slots.
  stateSlots.clear(); scope = ''; cursor = 0
  const kRemounted = renderKeyed()
  const kBtn = walk(kRemounted, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.equal(kBtn.props['aria-expanded'], true, 'keyed EventGroup preserves expanded state across remount')
  kBtn.props.onClick()
})

test('turnErrorSignature preserves distinct raw messages without exposing auth secrets', () => {
  const errA = { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in required' }
  const errASameReqId = { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in required (request_id: req_99)' }
  const errADiffMsg = { code: 'LOCAL_AGENT_SIGNIN', message: 'different raw' }
  const errB = { code: 'RATE_LIMIT', status: 429, message: 'slow down' }
  const authAudit = { code: 'AUTH', status: 403, message: 'Content audit blocked this request' }
  const authBadKey = { code: 'AUTH', status: 403, message: 'Invalid API key sk-example-token-123' }
  const authBadKeySame = { code: 'AUTH', status: 403, message: 'Invalid API key sk-example-token-123 [x-request-id: req_2]' }

  assert.equal(turnErrorSignature(errA), turnErrorSignature(errASameReqId))
  assert.notEqual(turnErrorSignature(errA), turnErrorSignature(errADiffMsg), 'distinct raw messages must not collide')
  assert.notEqual(turnErrorSignature(errA), turnErrorSignature(errB))
  assert.notEqual(turnErrorSignature(authAudit), turnErrorSignature(authBadKey), 'AUTH 403 content audit must not merge with AUTH 403 rejected API key')
  assert.equal(turnErrorSignature(authBadKey), turnErrorSignature(authBadKeySame), 'identical AUTH 403 errors with different request_id still merge')
  assert.equal(turnErrorSignature(authBadKey).includes('sk-example-token-123'), false, 'signature must hash non-detail-bearing messages instead of echoing raw secrets')
})

test('FailureCell and GroupFailureEvent render ×N badge with visual-only count and .bt-sr localized text', () => {
  const renderCell = (later) => {
    stateSlots.clear()
    scope = ''
    cursor = 0
    return expand(react.createElement(FailureCell, {
      node: { data: { code: 'LOCAL_AGENT_SIGNIN', turn: 2, repeatCount: 3 } },
      sessionId: 'self',
      useRoster: sel => sel({
        byId: { self: { id: 'self', name: 'Lead', sessionId: 'self', model: 'codex/o3' } },
        rooms: [],
        models: [],
        defaultModel: null,
        exchangeTurns: {},
      }),
      useTurnClock: sel => sel({ self: later ? { 2: { first: 1 }, 3: { first: 2 } } : { 2: { first: 1 } } }),
      actions: { resume: async () => {}, showDetails: () => {} },
    }))
  }

  const assertBadge = (badge, visible, sr) => {
    assert.ok(badge, 'repeat count badge must render')
    assert.equal(badge.props['aria-label'], undefined, 'generic span must not carry aria-label')
    assert.equal(badge.props.title, sr)
    const visNode = walk(badge, n => n.type === 'span' && n.props?.['aria-hidden'] === true)[0]
    const srNode = walk(badge, n => n.type === 'span' && n.props?.className === 'bt-sr')[0]
    assert.equal(textOf(visNode), visible)
    assert.equal(textOf(srNode), sr)
  }

  const active = renderCell(false)
  assertBadge(walk(active, n => n.props?.className === 'bt-fail-count')[0], '×3', 'Repeated 3 times')

  const settled = renderCell(true)
  assertBadge(walk(settled, n => n.props?.className === 'bt-fail-count')[0], '×3', 'Repeated 3 times')

  stateSlots.clear(); scope = ''; cursor = 0
  const groupFail = expand(react.createElement(GroupFailureEvent, {
    reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', repeatCount: 4, text: 'timed out' },
    bot: roster.byId.b1,
  }))
  assertBadge(walk(groupFail, n => n.props?.className === 'bt-fail-count')[0], '×4', 'Repeated 4 times')

  const dicts = new Map()
  const resetLocale = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`)) : text
    },
  })
  try {
    const zhSettled = renderCell(true)
    const zhBadge = walk(zhSettled, n => typeof n.type === 'string' && n.props?.className === 'bt-fail-count')[0]
    assertBadge(zhBadge, '×3', '连续出现 3 次')
    assert.match(textOf(zhSettled), /本地 Agent 需要先登录才能运行/)
  } finally {
    resetLocale()
  }
})

test('ChatRows and GroupReplies enforce 30m split, distinct AUTH messages, unread watermarks, and schedule text retention', () => {
  const GAP = 30 * 60 * 1000
  const chatItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
    { kind: 'relay', time: 1500, reply: { kind: 'failed', botId: 'b1', code: 'LOCAL_AGENT_SIGNIN', text: 'sign in' } },
    { kind: 'relay', time: 1700, reply: { kind: 'failed', botId: 'b1', code: 'LOCAL_AGENT_SIGNIN', text: 'sign in' } },
  ]
  const compactedChat = compactChatRows(chatItems, { clock: true })
  assert.equal(compactedChat.length, 2)
  assert.equal(compactedChat[0].kind, 'event-group')
  assert.equal(compactedChat[0].items.length, 2)
  assert.equal(compactedChat[1].kind, 'relay')
  assert.equal(compactedChat[1].reply.repeatCount, 2)

  // P1-1: Earlier-part ChatRows (clock: false) still enforces 30m split on both events and failures.
  const earlierGapItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 0 },
    { kind: 'event', role: 'note', botId: 'b2', time: GAP - 1 },
    { kind: 'event', role: 'note', botId: 'b2', time: GAP - 1 + GAP },
    { kind: 'relay', time: 10_000, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 10_000 + GAP, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
  ]
  const earlierCompacted = compactChatRows(earlierGapItems, { clock: false })
  assert.equal(earlierCompacted.length, 4, 'clock:false must still split events and failures separated by >= 30m')
  assert.equal(earlierCompacted[0].kind, 'event-group')
  assert.equal(earlierCompacted[0].items.length, 2)
  assert.equal(earlierCompacted[1].kind, 'event')
  assert.equal(earlierCompacted[2].reply.repeatCount, undefined)
  assert.equal(earlierCompacted[3].reply.repeatCount, undefined)

  // P1-2: AUTH 403 content audit vs API key rejection never merge in ChatRows or GroupReplies.
  const distinctAuth = [
    { kind: 'relay', time: 1000, reply: { kind: 'failed', botId: 'b1', code: 'AUTH', status: 403, text: 'content audit blocked' } },
    { kind: 'relay', time: 1200, reply: { kind: 'failed', botId: 'b1', code: 'AUTH', status: 403, text: 'invalid api key' } },
  ]
  const authOut = compactChatRows(distinctAuth, { clock: true })
  assert.equal(authOut.length, 2, 'distinct AUTH 403 messages must remain separate rows')

  // P1-3: ChatRows failure compaction splits cleanly across unread watermark so NewDivider is never swallowed.
  const unreadChatItems = [
    { kind: 'relay', time: 1000, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 1200, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 2000, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 2200, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
  ]
  const unreadOut = compactChatRows(unreadChatItems, { clock: true, visit: { seen: 1500, entered: 3000 } })
  assert.equal(unreadOut.length, 2, 'read and unread identical failures must split at unread watermark')
  assert.equal(unreadOut[0].time, 1000)
  assert.equal(unreadOut[0].reply.repeatCount, 2)
  assert.equal(unreadOut[1].time, 2000, 'unread group must preserve first unread timestamp for NewDivider')
  assert.equal(unreadOut[1].reply.repeatCount, 2)

  // P2: Schedule reminder with text is excluded from ChatRows quiet-event folding.
  const schedItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'schedule', text: 'Check PR queue', time: 1100 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
  ]
  assert.equal(compactChatRows(schedItems).length, 3, 'schedule reminder with text must not fold into event-group')

  // P1-1: GroupReplies enforces 30m gap when timestamps are present while grouping adjacent/untimed entries.
  const stacked = [
    { index: 0, time: 1000, reply: { kind: 'working', botId: 'b1', time: 1000 } },
    { index: 1, time: 1200, reply: { kind: 'lookup', botId: 'b2', text: 'docs', time: 1200 } },
    { index: 2, time: 1200 + GAP, reply: { kind: 'lookup', botId: 'b2', text: 'later', time: 1200 + GAP } },
    { index: 3, reply: { kind: 'done', botId: 'b2', changes: { files: [{ path: 'a.js' }] } } },
    { index: 4, time: 2000, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT', time: 2000 } },
    { index: 5, time: 2100, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT', time: 2100 } },
    { index: 6, time: 2100 + GAP, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT', time: 2100 + GAP } },
  ]
  const compactedReplies = compactGroupReplies(stacked)
  assert.equal(compactedReplies.length, 5)
  assert.equal(compactedReplies[0].kind, 'event-group')
  assert.equal(compactedReplies[0].items.length, 2)
  assert.equal(compactedReplies[1].reply.text, 'later')
  assert.equal(compactedReplies[2].reply.kind, 'done')
  assert.equal(compactedReplies[3].reply.repeatCount, 2)
  assert.equal(compactedReplies[4].reply.repeatCount, undefined)
})

test('ChangesCard renders separated file chips with dir/base parts, DM flush-left alignment, and attaches to owning assistant reply', () => {
  stateSlots.clear()
  scope = ''
  cursor = 0
  const node = expand(react.createElement(ChangesCard, {
    changes: {
      sessionId: 'self',
      seq: 5,
      turn: 2,
      total: 3,
      added: 24,
      deleted: 6,
      files: [
        { path: 'ds-bot/src/client/changes-card.js', added: 10, deleted: 2 },
        { path: 'ds-bot/src/client/turn-error.js', added: 8, deleted: 2 },
        { path: 'app/ui/src/app.css', added: 6, deleted: 2 },
      ],
    },
    actions: { openChanges: () => {} },
  }))
  const headBtn = walk(node, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-changes'))[0]
  assert.ok(headBtn)
  assert.equal(headBtn.props['aria-expanded'], undefined, 'ChangesCard review button must not emit aria-expanded')
  const chips = walk(node, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-changes-file-btn'))
  assert.equal(chips.length, 3)
  assert.equal(textOf(chips[0]), 'ds-bot/src/client/changes-card.js')
  assert.equal(walk(chips[0], n => typeof n.type === 'string' && String(n.props?.className ?? '').includes('bt-changes-dir')).length, 1)
  assert.equal(walk(chips[0], n => typeof n.type === 'string' && String(n.props?.className ?? '').includes('bt-changes-base')).length, 1)

  // Default DM margin is 0 (flush with bubble); 30px indent applies only inside non-flat GroupMessage.
  assert.match(CHANGES_CSS, /\.bt-changes-row\{[^}]*margin:4px 0 0\}/)
  assert.match(CHANGES_CSS, /body:not\(\[data-bt-layout=flat\]\) \.bt-group-msg>\.bt-changes-row\{margin:4px 0 0 30px\}/)
  assert.doesNotMatch(CHANGES_CSS, /margin:-1px -4px/)
})

test('top DynamicIsland fade mask, tightened wide-screen measure, softened New divider, and settled error framing stay intact', () => {
  const appCss = readFileSync(new URL('../../app/ui/src/app.css', import.meta.url), 'utf8')
  // Pain point 2: soft top fade mask + scroll-padding-top synced to DynamicIsland clearance
  assert.match(appCss, /\.dsb-main:not\(\[data-classic\]\) \.dsb-scroll:not\(\[data-empty-hero\]\)\{[^}]*mask-image:linear-gradient\(to bottom,transparent 0%/)
  assert.match(appCss, /body\[data-bt-goal\] \.dsb-main:not\(\[data-classic\]\) \.dsb-head::before\{height:calc\(112px/)
  assert.match(DSH_CONVERSATION_CSS, /mask-image:linear-gradient\(to bottom,transparent 0%/)
  assert.match(DSH_CONVERSATION_CSS, /html\.dsh-native-mobile-active \[class\*="_scroll"\]:has\(> \[class\*="_column"\]\),body:has\(\[data-dsh-mobile-header\]\) \[class\*="_scroll"\]:has\(> \[class\*="_column"\]\)\{-webkit-mask-image:none;mask-image:none\}/)

  // Pain point 4: settled turn errors have restrained left-aligned framing & count badge style
  assert.match(TURN_ERROR_CSS, /\.bt-fail\[data-settled\]\{[^}]*padding:8px 12px;border-radius:12px/)
  assert.match(TURN_ERROR_CSS, /\.bt-fail-count\{[^}]*border-radius:999px/)

  // Pain point 5: wide-screen reading column aligned with composer + softened tapered unread divider
  assert.match(appCss, /\.dsb-main\{[^}]*--bt-chat-w:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-column\{max-width:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-composer-wrap\{[^}]*max-width:min\(812px,100%\)/)
  assert.match(DSH_CONVERSATION_CSS, /--bt-chat-w:min\(780px,100%\)/)
  assert.match(DSH_CONVERSATION_CSS, /max-width:min\(812px,100%\)!important/)
  assert.match(CONVERSATION_CSS, /\.bt-new-sep>span\{[^}]*border-radius:999px/)
  assert.match(CONVERSATION_CSS, /\.bt-new-sep::before\{background:linear-gradient\(to right,transparent 0%/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group-toggle\{[^}]*border-radius:999px/)
})
