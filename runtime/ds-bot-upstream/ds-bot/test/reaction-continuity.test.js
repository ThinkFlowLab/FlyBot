import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { claimsFor } from '../src/host/claims.js'
import { roomItems } from '../src/host/mobile.js'
import { install as installParts } from '../src/host/parts.js'

// Recorded real DSH 0.2.2-rc.1 session stream (same fixture used by `app/test/session-chat.test.mjs`).
const recordedSession = JSON.parse(readFileSync(
  new URL('./fixtures/recorded/dsh-follow-0.2.2-rc.1.json', import.meta.url),
  'utf8',
))
const recordedEvents = [
  ...(recordedSession.page?.records ?? []).map(record => record.event),
  ...recordedSession.live.flatMap(frame => (
    frame.data?.records
      ? frame.data.records.map(record => record.event)
      : frame.data?.event ? [frame.data.event] : []
  )),
].filter(Boolean)

// Bundle real DS Bot client modules + real DSH `conversationContextKey` and `assistantDefinition`
// from `dev/harness/node_modules` so plugin live node shapes match real DSH runtime behavior.
const bundle = await build({
  stdin: {
    contents: `
      export { AssistantCell, Bubbles, ChatRows, EarlierParts, GroupMessage, TriggerCell, ToolCell, claimLines } from './src/client/cells.js'
      export { botReactionIdentity, postReactionIdentity, firstPendingLegacyKey, migrateReactionKeys, readReactionsFor, assistantStepContextKey } from './src/client/reaction-key.js'
      export { toggleReaction } from './src/client/shared-map.js'
      export { conversationContextKey } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/contract/conversation.ts'
      export { assistantDefinition } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/assistant.ts'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'mock-api-for-earlier-attachments',
    setup(bundler) {
      bundler.onResolve({ filter: /\/api\.js$/ }, () => ({ path: 'api.js', namespace: 'rc-api' }))
      bundler.onLoad({ filter: /.*/, namespace: 'rc-api' }, () => ({
        contents: `export const call = (...args) => globalThis.__testCall(...args)`,
        loader: 'js',
      }))
    },
  }],
})

let current
let effects = []
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}
const react = {
  Fragment: 'fragment',
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useId: () => 'rc-id',
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: (fn, deps) => {
    const cell = slot(() => ({ deps: null, cleanup: null }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      effects.push(() => {
        cell.cleanup?.()
        const clean = fn()
        cell.cleanup = typeof clean === 'function' ? clean : null
      })
    }
  },
  useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
  useMemo: (make, deps) => {
    const cell = slot(() => ({ deps: null, value: undefined }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      cell.value = make()
    }
    return cell.value
  },
}

const sandbox = {
  module: { exports: {} },
  exports: {},
  Intl,
  Date,
  TextEncoder,
  queueMicrotask,
  setTimeout: () => 0,
  clearTimeout() {},
  __testCall: async () => null,
  document: {
    body: {},
    addEventListener() {},
    removeEventListener() {},
  },
  window: {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  },
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        MarkdownText: ({ text }) => react.createElement('div', { className: 'md_markdown' }, text),
        writeClipboard: async () => true,
        fileExtension: name => /\.([^./\\]+)$/.exec(String(name ?? ''))?.[1] ?? '',
        fileSizeText: bytes => (Number.isFinite(bytes) ? `${bytes} B` : ''),
      }
    }
    throw new Error(`unexpected require ${name}`)
  },
}
sandbox.exports = sandbox.module.exports
runInNewContext(bundle.outputFiles[0].text, sandbox)

const {
  AssistantCell,
  ChatRows,
  TriggerCell,
  ToolCell,
  botReactionIdentity,
  postReactionIdentity,
  firstPendingLegacyKey,
  migrateReactionKeys,
  toggleReaction,
  assistantStepContextKey,
  conversationContextKey,
  assistantDefinition,
} = sandbox.module.exports

function mount(Component, initialProps) {
  const states = new Map()
  let props = initialProps
  const runEffects = () => {
    const batch = effects
    effects = []
    for (const eff of batch) eff()
  }
  const expand = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}.${idx}`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}`
      const st = states.get(key) ?? { slots: [] }
      states.set(key, st)
      const prev = current
      current = { slots: st.slots, index: 0 }
      try {
        return expand(node.type(node.props), `${key}:fn`)
      } finally {
        current = prev
      }
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}:c`) } }
  }
  return {
    render(nextProps = props) {
      props = nextProps
      const tree = expand(react.createElement(Component, props), 'root')
      runEffects()
      return tree
    },
    unmount() {
      for (const st of states.values()) {
        for (const s of st.slots) s?.cleanup?.()
      }
      states.clear()
    },
  }
}

const all = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...all(node.props?.children, match)]
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = v => JSON.parse(JSON.stringify(v))

// Project a real DSH `assistant/message` event through the real DSH `assistantDefinition`
// (`@deepseek-ai/dsh-client-ui-chat`) so `node.key` and `node.data.finalNode` are exact.
function buildRealDshAssistantNode(stepStartEvent, assistantMsgEvent) {
  const matchId = `${assistantMsgEvent.data.turn}:${assistantMsgEvent.data.step}`
  const contextKey = conversationContextKey('assistant-step', matchId)
  const stepData = new Map()
  const location = {
    kind: 'step',
    turn: { turn: assistantMsgEvent.data.turn, status: 'closed', data: new Map() },
    step: { step: assistantMsgEvent.data.step, status: 'closed', data: stepData },
  }
  const startMatch = { event: stepStartEvent, location }
  const msgMatch = { event: assistantMsgEvent, location }
  let state = assistantDefinition.start({ key: contextKey, id: matchId, matches: [startMatch], start: startMatch }, startMatch)
  state = assistantDefinition.update({ key: contextKey, id: matchId, state, matches: [startMatch, msgMatch], start: startMatch }, msgMatch)
  const ctx = {
    key: contextKey,
    id: matchId,
    state,
    matches: [startMatch, msgMatch],
    start: startMatch,
    current: new Map(),
  }
  const locData = assistantDefinition.buildLocationData(ctx, 'step')
  stepData.set(locData.key, locData.value)
  return assistantDefinition.buildViewNode(ctx)
}

function makeEarlierPartsHost({ botId = 'b1', segments, currentSessionId, eventsByPart }) {
  const bot = { id: botId, name: 'Chief', createdAt: 1, sessionId: currentSessionId, segments }
  const pastOwners = new Map(segments.map(seg => [seg.sessionId, { botId }]))
  const rt = {
    ctx: {
      on() {},
      effect() {},
      get() {},
      sessionController: {
        page: async ({ address }) => ({
          records: (eventsByPart[address.sessionId] ?? []).map(event => ({ event })),
          hasMore: false,
        }),
      },
    },
    config: {},
    state: { exchangeTurns: {}, closedCards: {}, closedCardSeqs: {}, views: {} },
    chatOwners: new Map([[currentSessionId, botId]]),
    pastOwners,
    botOf: id => (id === botId ? bot : undefined),
    roomOf: () => undefined,
    chatOf: () => currentSessionId,
    resolveAgent: async id => ({ session: { id, seq: 9999 } }),
  }
  installParts(rt)
  return rt
}

test('P1-1: real DSH AssistantCell live reaction survives rollover through real parts.js into EarlierParts, and pre-PR DSH context-key reactions migrate idempotently', async () => {
  // Use the real recorded DSH 0.2.2-rc.1 turn-1 step-1 events (`seq: 17`, `turn: 1`, `step: 1`).
  const stepStart = recordedEvents.find(ev => ev.type === 'step/start' && ev.data?.turn === 1 && ev.data?.step === 1)
  const asstMsg = recordedEvents.find(ev => ev.type === 'assistant/message' && ev.seq === 17)
  assert.ok(stepStart && asstMsg, 'recorded fixture must include real step/start and assistant/message seq=17')

  const realNode = buildRealDshAssistantNode(stepStart, asstMsg)
  assert.equal(realNode.key, '14:assistant-step1:1')
  assert.equal(realNode.data.seq, undefined, 'real DSH AssistantChatData has no top-level seq')
  assert.equal(realNode.data.finalNode.seq, 17, 'real DSH finalNode carries durable event seq')
  assert.equal(assistantStepContextKey(1, 1), realNode.key, 'derived DSH context key must match real DSH conversationContextKey')

  // 1) Add reaction on LIVE plugin segment `b1-part1`.
  const uiState = { reactions: {} }
  const actions = {
    noteLive() {},
    openSession() {},
    quote() {},
    toggleReaction: (key, index, emoji, legacyKeys) => {
      uiState.reactions = toggleReaction(migrateReactionKeys(uiState.reactions, key, legacyKeys), key, index, emoji)
    },
    migrateReactions: (key, legacyKeys) => {
      uiState.reactions = migrateReactionKeys(uiState.reactions, key, legacyKeys)
    },
  }
  const botLive = { id: 'b1', name: 'Chief', sessionId: 'b1-part1', parts: [] }
  const rosterLive = { bots: [botLive], byId: { b1: botLive, 'b1-part1': botLive }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const liveInst = mount(AssistantCell, {
    node: realNode,
    sessionId: 'b1-part1',
    useRoster: select => select(rosterLive),
    useUi: select => select(uiState),
    useTurnSteps: () => [realNode.data],
    useTurnContext: () => [],
    actions,
  })
  let liveTree = liveInst.render()
  // Open reaction menu on bubble 0 and click 👍.
  const reactOpenBtn = all(liveTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Add reaction')[0]
  assert.ok(reactOpenBtn, 'live settled plugin bubble must render Add reaction button')
  reactOpenBtn.props.onClick({ currentTarget: {
    ownerDocument: { body: {} },
    closest: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 24, bottom: 124 }),
  } })
  liveTree = liveInst.render()
  const thumbsUp = all(liveTree, n => n.type === 'button' && n.props?.['aria-label'] === '👍')[0]
  assert.ok(thumbsUp)
  thumbsUp.props.onClick()
  assert.deepEqual(plain(uiState.reactions), { 'b1-part1:msg:17': { 0: ['👍'] } })

  // 2) Roll over to `b1-part2` via real `parts.js` `earlierPage` -> reaction MUST still render!
  const host = makeEarlierPartsHost({
    segments: [{ sessionId: 'b1-part1', endedAt: 2_000_000_000_000 }],
    currentSessionId: 'b1-part2',
    eventsByPart: { 'b1-part1': recordedEvents },
  })
  const page = await host.earlierPage('b1-part2')
  const rolledBotItems = page.items.filter(item => item.kind === 'bot')
  assert.equal(rolledBotItems.length, 2, 'recorded session has two text-bearing assistant messages (seq 17 and seq 32)')
  assert.equal(rolledBotItems[0].seq, 17)
  assert.equal(rolledBotItems[0].step, 1)
  assert.equal(rolledBotItems[1].seq, 32)
  assert.equal(rolledBotItems[1].step, 2)

  const botRolled = { id: 'b1', name: 'Chief', sessionId: 'b1-part2', parts: ['b1-part1'] }
  const rosterRolled = { bots: [botRolled], byId: { b1: botRolled, 'b1-part1': botRolled, 'b1-part2': botRolled }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const earlierInst = mount(ChatRows, {
    items: page.items,
    sessionId: 'b1-part2',
    roster: rosterRolled,
    actions,
    useUi: select => select(uiState),
  })
  const earlierTree = earlierInst.render()
  assert.match(textOf(earlierTree), /👍/, 'reaction added on live plugin AssistantCell must survive rollover into EarlierParts')

  // 3) Pre-PR plugin live key (`${part}:${turn}:14:assistant-step${turn}:${step}`) migrates idempotently!
  const prePrPluginKey = `b1-part1:2:${conversationContextKey('assistant-step', '2:2')}`
  uiState.reactions = { [prePrPluginKey]: { 0: ['🔥'] } }
  const migrateInst = mount(ChatRows, {
    items: page.items,
    sessionId: 'b1-part2',
    roster: rosterRolled,
    actions,
    useUi: select => select(uiState),
  })
  const migratedTree = migrateInst.render()
  assert.match(textOf(migratedTree), /🔥/, 'pre-PR plugin context-key reaction must still display after rollover')
  assert.deepEqual(plain(uiState.reactions), { 'b1-part1:msg:32': { 0: ['🔥'] } }, 'migration must fold legacy plugin key into canonical key and remove legacy key')
  // Second migration pass is a no-op (exact reference identity).
  const snapshot = uiState.reactions
  assert.equal(migrateReactionKeys(snapshot, 'b1-part1:msg:32', [prePrPluginKey]), snapshot)
})

test('P1-1: consecutive distinct assistant messages stay separate rows so non-first message reactions survive rollover, while same-seq blocks still merge', async () => {
  // Multi-step turn in `b1-part1`: step 1 (seq 17, 2 text blocks) -> hidden tool -> step 2 (seq 32, 1 text block),
  // with NO visible user row between them (contiguous bot items in `earlierPage`).
  const multiStepEvents = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run check' }] } },
    { type: 'assistant/message', seq: 17, time: 1010, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Step 1 part A' }, { type: 'text', text: 'Step 1 part B' }] } } },
    { type: 'tool/call', seq: 20, time: 1020, data: { turn: 1, step: 1, callId: 't1', name: 'list_bots' } },
    { type: 'tool/result', seq: 21, time: 1025, data: { turn: 1, step: 1, message: { toolCallId: 't1', content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'assistant/message', seq: 32, time: 1050, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Step 2 final answer' }] } } },
  ]
  const host = makeEarlierPartsHost({
    segments: [{ sessionId: 'b1-part1', endedAt: 2000 }],
    currentSessionId: 'b1-part2',
    eventsByPart: { 'b1-part1': multiStepEvents },
  })
  const page = await host.earlierPage('b1-part2')
  const uiState = {
    reactions: {
      'b1-part1:msg:17': { 1: ['👍'] }, // 2nd bubble of step 1
      'b1-part1:msg:32': { 0: ['🎉'] }, // non-first consecutive bot message (step 2)
    },
  }
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1-part2', parts: ['b1-part1'] }
  const roster = { bots: [bot], byId: { b1: bot, 'b1-part1': bot, 'b1-part2': bot }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const inst = mount(ChatRows, {
    items: page.items,
    sessionId: 'b1-part2',
    roster,
    actions: { openSession() {}, quote() {}, toggleReaction() {}, migrateReactions() {} },
    useUi: select => select(uiState),
  })
  const tree = inst.render()
  const stacks = all(tree, n => n.props?.className === 'bt-astack')
  assert.equal(stacks.length, 2, 'distinct assistant messages (seq 17 and seq 32) must stay two separate Bubbles stacks')
  assert.equal(all(stacks[0], n => n.props?.className === 'bt-msg').length, 2, 'same-seq blocks still merge into 2 bubbles')
  assert.match(textOf(stacks[0]), /👍/)
  assert.equal(all(stacks[1], n => n.props?.className === 'bt-msg').length, 1)
  assert.match(textOf(stacks[1]), /🎉/, 'reaction on non-first consecutive bot message must survive rollover')
})

test('P1-1 regression: pre-upgrade combined-stack reactions distribute across split consecutive bot messages with adjusted indices', async () => {
  // Pre-upgrade ChatRows merged consecutive bot messages (seq 17: 2 bubbles, seq 32: 2 bubbles)
  // into one 4-bubble stack under `${sessionId}:${firstItem.time}` (`b1-part2:1010` after rollover).
  const multiStepEvents = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1001, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run check' }] } },
    {
      type: 'assistant/message',
      seq: 17,
      time: 1010,
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Step 1 part A' }, { type: 'text', text: 'Step 1 part B' }] } },
    },
    { type: 'tool/call', seq: 20, time: 1020, data: { turn: 1, step: 1, callId: 't1', name: 'list_bots' } },
    { type: 'tool/result', seq: 21, time: 1025, data: { turn: 1, step: 1, message: { toolCallId: 't1', content: [{ type: 'text', text: 'ok' }] } } },
    {
      type: 'assistant/message',
      seq: 32,
      time: 1050,
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Step 2 part A' }, { type: 'text', text: 'Step 2 part B' }] } },
    },
  ]
  const host = makeEarlierPartsHost({
    segments: [{ sessionId: 'b1-part1', endedAt: 2000 }],
    currentSessionId: 'b1-part2',
    eventsByPart: { 'b1-part1': multiStepEvents },
  })
  const page = await host.earlierPage('b1-part2')
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1-part2', parts: ['b1-part1'] }
  const roster = { bots: [bot], byId: { b1: bot, 'b1-part1': bot, 'b1-part2': bot }, roomsById: {}, exchangeTurns: {}, prefs: {} }

  // 1) Read-before-migration path (no-op migrateReactions): every split bubble renders its exact legacy reaction.
  const preMigrateUi = {
    reactions: {
      'b1-part2:1010': { 0: ['👍'], 1: ['🔥'], 2: ['🎉'], 3: ['❤️'] },
    },
  }
  const readOnlyInst = mount(ChatRows, {
    items: page.items,
    sessionId: 'b1-part2',
    roster,
    actions: { openSession() {}, quote() {}, toggleReaction() {}, migrateReactions() {} },
    useUi: select => select(preMigrateUi),
  })
  const readOnlyTree = readOnlyInst.render()
  const roStacks = all(readOnlyTree, n => n.props?.className === 'bt-astack')
  assert.equal(roStacks.length, 2)
  const roMsg1Bubbles = all(roStacks[0], n => n.props?.className === 'bt-msg')
  const roMsg2Bubbles = all(roStacks[1], n => n.props?.className === 'bt-msg')
  assert.match(textOf(roMsg1Bubbles[0]), /👍/)
  assert.match(textOf(roMsg1Bubbles[1]), /🔥/)
  assert.equal(textOf(roStacks[0]).includes('🎉'), false, 'msg 1 must not display msg 2 legacy reaction')
  assert.match(textOf(roMsg2Bubbles[0]), /🎉/, 'msg 2 bubble 0 must read flat index 2 before migration')
  assert.match(textOf(roMsg2Bubbles[1]), /❤️/, 'msg 2 bubble 1 must read flat index 3 before migration')

  // 2) Full migration path: distributes all reactions into per-seq canonical keys with 0-based indices
  //    BEFORE deleting the legacy key, and leaves subsequent passes idempotent.
  const uiState = {
    reactions: {
      'b1-part2:1010': { 0: ['👍'], 1: ['🔥'], 2: ['🎉'], 3: ['❤️'] },
    },
  }
  const actions = {
    openSession() {},
    quote() {},
    toggleReaction: (key, index, emoji, legacyKeys) => {
      uiState.reactions = toggleReaction(migrateReactionKeys(uiState.reactions, key, legacyKeys), key, index, emoji)
    },
    migrateReactions: (key, legacyKeys) => {
      uiState.reactions = migrateReactionKeys(uiState.reactions, key, legacyKeys)
    },
  }
  const migInst = mount(ChatRows, {
    items: page.items,
    sessionId: 'b1-part2',
    roster,
    actions,
    useUi: select => select(uiState),
  })
  migInst.render()
  assert.deepEqual(plain(uiState.reactions), {
    'b1-part1:msg:17': { 0: ['👍'], 1: ['🔥'] },
    'b1-part1:msg:32': { 0: ['🎉'], 1: ['❤️'] },
  }, 'migration must distribute flattened legacy indices across both split messages and delete the legacy key')
  assert.equal(Object.hasOwn(uiState.reactions, 'b1-part2:1010'), false)

  // Re-render after migration: reactions still render on the exact right bubbles and storage is untouched.
  const snapshotAfter = uiState.reactions
  const afterTree = migInst.render()
  assert.equal(uiState.reactions, snapshotAfter, 'post-migration render must be an idempotent no-op')
  const afterStacks = all(afterTree, n => n.props?.className === 'bt-astack')
  const afterMsg1Bubbles = all(afterStacks[0], n => n.props?.className === 'bt-msg')
  const afterMsg2Bubbles = all(afterStacks[1], n => n.props?.className === 'bt-msg')
  assert.match(textOf(afterMsg1Bubbles[0]), /👍/)
  assert.match(textOf(afterMsg1Bubbles[1]), /🔥/)
  assert.match(textOf(afterMsg2Bubbles[0]), /🎉/)
  assert.match(textOf(afterMsg2Bubbles[1]), /❤️/)

  // 3) Toggle-before-migration on msg 2 preserves msg 1's legacy reactions while toggling msg 2 cleanly.
  const toggleUi = {
    reactions: {
      'b1-part1:1010': { 0: ['👍'], 2: ['🎉'] },
    },
  }
  const toggleActions = {
    openSession() {},
    quote() {},
    toggleReaction: (key, index, emoji, legacyKeys) => {
      toggleUi.reactions = toggleReaction(migrateReactionKeys(toggleUi.reactions, key, legacyKeys), key, index, emoji)
    },
    // Intentionally no-op migrateReactions so we test clicking a reaction button before effect migration runs.
    migrateReactions() {},
  }
  const toggleInst = mount(ChatRows, {
    items: page.items,
    sessionId: 'b1-part2',
    roster,
    actions: toggleActions,
    useUi: select => select(toggleUi),
  })
  const toggleTree = toggleInst.render()
  const removePartyBtn = all(toggleTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Remove reaction 🎉')[0]
  assert.ok(removePartyBtn, 'msg 2 legacy reaction button must be rendered before migration')
  removePartyBtn.props.onClick()
  assert.deepEqual(plain(toggleUi.reactions), {
    'b1-part1:msg:17': { 0: ['👍'] },
  }, 'toggling msg 2 before migration must preserve msg 1 reactions on its canonical key and remove legacy key')
})

test('P1-1 regression: split-run migration retains unmatched legacy buckets past a settled view and stops polling', () => {
  // Legacy 3-bubble stack `{ 0, 1, 2 }` under `b1-part1:1010`, where archived history inserts a settled view
  // between msg B (seq 32) and msg C (seq 45) so ChatRows only collects prefix indices `0..1` into the split run.
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1-part2', parts: ['b1-part1'] }
  const roster = { bots: [bot], byId: { b1: bot, 'b1-part1': bot, 'b1-part2': bot }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const segments = [
    { seq: 17, time: 1010, offset: 0, count: 1 },
    { seq: 32, time: 1020, offset: 1, count: 1 },
  ]
  const idA = botReactionIdentity({
    partSessionId: 'b1-part1',
    sessionId: 'b1-part2',
    roster,
    seq: 17,
    time: 1010,
    legacyRun: { time: 1010, offset: 0, count: 1, segments },
  })
  const idB = botReactionIdentity({
    partSessionId: 'b1-part1',
    sessionId: 'b1-part2',
    roster,
    seq: 32,
    time: 1020,
    legacyRun: { time: 1010, offset: 1, count: 1, segments },
  })

  const initial = { 'b1-part1:1010': { 0: ['👍'], 1: ['🔥'], 2: ['🎉'] } }
  assert.equal(firstPendingLegacyKey(initial, idA.key, idA.legacy), 'b1-part1:1010')
  assert.equal(firstPendingLegacyKey(initial, idB.key, idB.legacy), 'b1-part1:1010')

  const migrated = migrateReactionKeys(initial, idA.key, idA.legacy)
  assert.deepEqual(plain(migrated), {
    'b1-part1:msg:17': { 0: ['👍'] },
    'b1-part1:msg:32': { 0: ['🔥'] },
    'b1-part1:1010': { 2: ['🎉'] },
  }, 'indices 0..1 must migrate to canonical keys while unmatched index 2 stays under the legacy key')

  // Once only unmatched index 2 remains, neither split row considers the legacy key pending and migration is a no-op.
  assert.equal(firstPendingLegacyKey(migrated, idA.key, idA.legacy), null)
  assert.equal(firstPendingLegacyKey(migrated, idB.key, idB.legacy), null)
  assert.equal(migrateReactionKeys(migrated, idA.key, idA.legacy), migrated)
  assert.equal(migrateReactionKeys(migrated, idB.key, idB.legacy), migrated)

  // End-to-end ChatRows check: a settled view splits msg C out of the run; migrateReactions runs once and never loops.
  const uiState = { reactions: { 'b1-part1:1010': { 0: ['👍'], 1: ['🔥'], 2: ['🎉'] } } }
  let migrateCalls = 0
  const actions = {
    openSession() {},
    quote() {},
    toggleReaction() {},
    migrateReactions: (key, legacyKeys) => {
      migrateCalls += 1
      uiState.reactions = migrateReactionKeys(uiState.reactions, key, legacyKeys)
    },
  }
  const items = [
    { kind: 'bot', sessionId: 'b1-part1', seq: 17, turn: 1, step: 1, time: 1010, text: 'Message A' },
    { kind: 'bot', sessionId: 'b1-part1', seq: 32, turn: 1, step: 2, time: 1020, text: 'Message B' },
    { kind: 'view', id: 'v1', card: { title: 'Settled view', body: 'done' }, settled: true, time: 1025 },
    { kind: 'bot', sessionId: 'b1-part1', seq: 45, turn: 1, step: 3, time: 1030, text: 'Message C' },
  ]
  const inst = mount(ChatRows, {
    items,
    sessionId: 'b1-part2',
    roster,
    actions,
    useUi: select => select(uiState),
  })
  inst.render()
  assert.deepEqual(plain(uiState.reactions), {
    'b1-part1:msg:17': { 0: ['👍'] },
    'b1-part1:msg:32': { 0: ['🔥'] },
    'b1-part1:1010': { 2: ['🎉'] },
  })
  const callsAfterFirst = migrateCalls
  const snapshotAfter = uiState.reactions
  const secondTree = inst.render()
  assert.equal(migrateCalls, callsAfterFirst, 'retained unmatched legacy bucket must not trigger repeat migrations')
  assert.equal(uiState.reactions, snapshotAfter)
  assert.match(textOf(secondTree), /👍/)
  assert.match(textOf(secondTree), /🔥/)
})

test('P1-1: legacy reactions from 2+ rollovers ago recover via bot.parts chain and migrate idempotently', () => {
  // Bot rolled over 3 times: p0 -> p1 -> p2 -> p3 (current).
  // Reaction on p0's message (seq 17, time 1010) was saved by pre-PR ChatRows while p1 was active (`p1:1010`).
  const bot = { id: 'b1', name: 'Chief', sessionId: 'p3', parts: ['p0', 'p1', 'p2'] }
  const roster = { bots: [bot], byId: { b1: bot, p0: bot, p1: bot, p2: bot, p3: bot }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const id = botReactionIdentity({ partSessionId: 'p0', sessionId: 'p3', roster, seq: 17, turn: 1, step: 1, time: 1010 })
  assert.equal(id.key, 'p0:msg:17')
  assert.ok(id.legacy.includes('p1:1010'), 'must look up intermediate segment p1 across 2+ rollovers')
  assert.ok(id.legacy.includes('p2:1010'))
  assert.ok(id.legacy.includes('p3:1010'))

  const migrated = migrateReactionKeys({ 'p1:1010': { 0: ['❤️'] } }, id.key, id.legacy)
  assert.deepEqual(plain(migrated), { 'p0:msg:17': { 0: ['❤️'] } })
  assert.equal(migrateReactionKeys(migrated, id.key, id.legacy), migrated, 'migration must be idempotent')
})

test('P1-1: group_relay & standalone post reaction keys align across plugin live (GroupReplies/TriggerCell), plugin earlier (parts.js), and desktop (roomItems) without cross-part seq collision', async () => {
  const room = { id: 'r1', name: 'Launch', members: ['b1', 'b2'], sessionId: 'r1-part2', ownParts: ['r1-part1'] }
  const b2 = { id: 'b2', name: 'Writer', sessionId: 'b2' }
  const roster = { bots: [b2], byId: { b2 }, rooms: [room], roomsById: { r1: room, 'r1-part1': room, 'r1-part2': room }, exchangeTurns: {}, prefs: {} }

  // 1) Ledger-backed group_relay reply has identical canonical key in plugin live, plugin earlier, and desktop.
  const relayReply = { botId: 'b2', name: 'Writer', text: 'Status update', time: 5000, roomSeq: 42 }
  const liveId = postReactionIdentity({ partSessionId: 'r1-part1', sessionId: 'r1-part1', roster, callId: 'c-1', index: 0, messageId: 'line:42', time: 5000 })
  const desktopItems = roomItems([
    { type: 'turn/start', seq: 1, time: 4990, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 4995, data: { callId: 'c-1', name: 'group_relay' } },
    { type: 'tool/result', seq: 3, time: 5000, data: { message: { toolCallId: 'c-1', content: [{ type: 'text', text: JSON.stringify({ replies: [relayReply] }) }] } } },
  ]).items
  const desktopId = postReactionIdentity({ partSessionId: 'r1-part1', sessionId: 'r1-part2', roster, seq: desktopItems[0].id, messageId: desktopItems[0].messageId, time: desktopItems[0].time })
  assert.equal(liveId.key, 'r1-part1:post:line:42')
  assert.equal(desktopId.key, liveId.key)
  assert.ok(liveId.legacy.includes('r1-part1:c-1:0'), 'old plugin GroupReplies key must be recognized for migration')

  // 2) Collision protection: r1-part1 seq=1 with NO reaction must NOT steal r1-part2 seq=1's reaction.
  const uiState = { reactions: { 'r1-part2:post:1': { 0: ['🎉'] } } }
  const rowsInst = mount(ChatRows, {
    items: [
      { kind: 'post', sessionId: 'r1-part1', seq: 1, botId: 'b2', text: 'Part 1 unreacted', time: 1000 },
      { kind: 'post', sessionId: 'r1-part2', seq: 1, botId: 'b2', text: 'Part 2 reacted', time: 2000 },
    ],
    sessionId: 'r1-part2',
    roster,
    actions: { openSession() {}, quote() {}, toggleReaction() {}, migrateReactions() {} },
    useUi: select => select(uiState),
  })
  const tree = rowsInst.render()
  const posts = all(tree, n => n.props?.className === 'bt-group-msg')
  assert.equal(posts.length, 2)
  assert.equal(textOf(posts[0]).includes('🎉'), false, 'part 1 seq=1 must NOT inherit part 2 seq=1 reaction')
  assert.equal(textOf(posts[1]).includes('🎉'), true, 'part 2 seq=1 keeps its own reaction')
})

test('P1-2: real claimsFor object renders in plugin TriggerCell and GroupReplies', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-claims-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const text = '正在导出报告到 [report](./out/report.pptx)，稍后汇报。'
  const claims = claimsFor({ text, base: root, worked: false, subagents: false, runningJobs: 0, calledPeer: false })
  assert.deepEqual(claims, { missingFiles: ['./out/report.pptx'], inProgress: true })

  const b2 = { id: 'b2', name: 'Writer', sessionId: 'b2' }
  const room = { id: 'r1', name: 'Launch', members: ['b2'], sessionId: 'r1' }
  const roster = { bots: [b2], byId: { b2 }, rooms: [room], roomsById: { r1: room }, exchangeTurns: {}, prefs: {} }

  // Plugin standalone post (TriggerCell).
  const trig = mount(TriggerCell, {
    node: {
      key: 'post:1',
      data: {
        seq: 10,
        time: 1000,
        source: { kind: 'bot', role: 'post', senderSessionId: 'b2', senderName: 'Writer', claims },
        content: [{ type: 'text', text: `[Group post from Writer]\n${text}` }],
      },
    },
    sessionId: 'r1',
    useRoster: select => select(roster),
    useSessions: select => select({ byId: {} }),
    useTurnClock: select => select({}),
    useUi: select => select({}),
    actions: { openSession() {}, quote() {} },
  })
  const trigText = textOf(trig.render())
  assert.match(trigText, /No background work detected/)
  assert.match(trigText, /File not found: \.\/out\/report\.pptx/)

  // Plugin group_relay (ToolCell -> GroupReplies).
  const tool = mount(ToolCell, {
    node: {
      key: 'tc:1',
      data: {
        root: {
          kind: 'tool-result',
          callId: 'c-relay-1',
          name: 'group_relay',
          content: [{ type: 'text', text: JSON.stringify({ replies: [{ botId: 'b2', name: 'Writer', text, time: 1000, roomSeq: 5, claims }] }) }],
        },
      },
      location: { turn: { turn: 1 } },
    },
    sessionId: 'r1',
    useRoster: select => select(roster),
    useUi: select => select({}),
    useWork: select => select({ bots: {}, approvals: [] }),
    actions: { openSession() {}, quote() {}, noteLive() {}, noteCards() {} },
  })
  const toolText = textOf(tool.render())
  assert.match(toolText, /No background work detected/)
  assert.match(toolText, /File not found: \.\/out\/report\.pptx/)
})

test('P1-3: plugin TriggerCell handoff mounts EarlierParts with useUi reactions, active-session Reply, and rich user file + image attachments', async () => {
  const imageCalls = []
  sandbox.__testCall = async (endpoint, body) => {
    imageCalls.push([endpoint, body])
    if (endpoint === 'image') {
      return { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', preview: true }
    }
    return null
  }

  // Real `parts.js` earlierPage output for a part containing user image + file attachments and a bot reply.
  const host = makeEarlierPartsHost({
    segments: [{ sessionId: 'b1-part1', endedAt: 5000 }],
    currentSessionId: 'b1-part2',
    eventsByPart: {
      'b1-part1': [
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
        {
          type: 'user/message',
          seq: 2,
          time: 1001,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: 'Please check these' },
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'chart.png' } },
              { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.pdf', bytes: 2048 } },
            ],
          },
        },
        {
          type: 'assistant/message',
          seq: 3,
          time: 1010,
          data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Checked both attachments.' }] } },
        },
      ],
    },
  })

  const uiState = { reactions: { 'b1-part1:msg:3': { 0: ['👍'] } } }
  const quoted = []
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1-part2', parts: ['b1-part1'] }
  const roster = { bots: [bot], byId: { b1: bot, 'b1-part1': bot, 'b1-part2': bot }, roomsById: {}, exchangeTurns: {}, closedCards: {}, prefs: {} }
  const actions = {
    earlier: (sid, cursor) => host.earlierPage(sid, cursor),
    quote: (sid, text) => quoted.push([sid, text]),
    toggleReaction: (key, index, emoji, legacyKeys) => {
      uiState.reactions = toggleReaction(migrateReactionKeys(uiState.reactions, key, legacyKeys), key, index, emoji)
    },
    migrateReactions: (key, legacyKeys) => {
      uiState.reactions = migrateReactionKeys(uiState.reactions, key, legacyKeys)
    },
    openSession() {},
  }

  const inst = mount(TriggerCell, {
    node: { key: 'handoff:1', data: { seq: 1, time: 6000, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '[Handoff]' }] } },
    sessionId: 'b1-part2',
    openFile() {},
    useRoster: select => select(roster),
    useSessions: select => select({ byId: {} }),
    useTurnClock: select => select({}),
    useUi: select => select(uiState),
    actions,
  })
  inst.render()
  await tick()
  await tick()
  let tree = inst.render()
  await tick()
  await tick()
  tree = inst.render()

  const text = textOf(tree)
  assert.match(text, /Checked both attachments\./)
  assert.match(text, /👍/, 'plugin earlier-part bot message must render saved reactions via useUi')

  // Reply button exists and targets active `b1-part2`.
  const replyBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Reply')[0]
  assert.ok(replyBtn, 'plugin earlier-part bot message must render Reply button')
  replyBtn.props.onClick()
  assert.deepEqual(quoted, [['b1-part2', 'Checked both attachments.']])

  // Rich attachments: file card (`spec.pdf`) + loaded image thumbnail (`chart.png`) fetched against `b1-part1`.
  assert.equal(all(tree, n => n.props?.className === 'bt-uattach').length, 1, 'plugin earlier-part user row must render rich .bt-uattach container')
  assert.match(text, /spec\.pdf/)
  assert.match(text, /PDF/)
  const img = all(tree, n => n.type === 'img' && n.props?.className === 'bt-uimg')[0]
  assert.ok(img, 'plugin earlier-part user image must load via image endpoint and render thumbnail')
  assert.match(img.props.src, /^data:image\/png;base64,/)
  assert.deepEqual(plain(imageCalls[0]), ['image', { sessionId: 'b1-part1', attachmentId: 'img-1', preview: true }])
})
