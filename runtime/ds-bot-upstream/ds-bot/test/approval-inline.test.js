import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import {
  approvalCallKey,
  approvalCardKey,
  approvalNoteKeys,
  approvalViewOf,
  foregroundApprovalsOf,
  interactionApprovalOf,
  interactionQuestionOf,
  isApprovalDrawnInAny,
  isApprovalDrawnInSession,
  matchCallApprovals,
} from '../src/client/approval-match.js'
import { approvalQuestionTitle } from '../src/client/approval-card.js'

const { outputFiles } = await build({
  stdin: {
    contents: `export { ToolCell } from './src/client/cells.js'`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'cells-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'c-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'c-stub' }, () => ({
        contents: `
          export const MarkdownText = ({ text }) => text ?? null
          export const writeClipboard = async () => true
          export const fileExtension = () => ''
          export const fileSizeText = () => ''
        `,
        loader: 'js',
      }))
    },
  }],
})

function loadToolCellHarness() {
  let active = null
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  })
  const reactStub = {
    createElement,
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      render() { return this.props.children ?? null }
    },
    createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
    useContext: ctx => ctx?._currentValue,
    memo: fn => fn,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    useRef(init) {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = { current: init }
      return active.s[i]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.s[i] = { deps, val: fn() }
      }
      return active.s[i].val
    },
    useCallback: fn => fn,
    useId: () => 'cell-ap-id',
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useLayoutEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: { activeElement: null, querySelector: () => null },
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react' ? reactStub : id === 'react-dom' ? { createPortal: n => n } : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  function mount(Comp, initialProps) {
    let props = initialProps
    const state = new Map()
    const renderNode = (node, path) => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}.${idx}`))
      if (typeof node.type === 'function') {
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const inst = new node.type(node.props ?? {})
          return renderNode(inst.render(), `${path}:cls`)
        }
        const key = `${path}:${node.type.name || 'fn'}`
        const st = state.get(key) ?? { s: [] }
        state.set(key, st)
        const prev = active
        active = { i: 0, s: st.s, e: [] }
        const out = node.type(node.props ?? {})
        const queued = active.e
        active = prev
        for (const item of queued) {
          if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
          const cleanup = item.fn()
          st.s[item.i] = { deps: item.deps, cleanup }
        }
        return renderNode(out, `${key}:r`)
      }
      return { ...node, props: { ...(node.props ?? {}), children: renderNode(node.props?.children ?? [], `${path}:c`) } }
    }
    return {
      render(nextProps = props) {
        props = nextProps
        return renderNode(createElement(Comp, props), 'root')
      },
      unmount() {
        for (const st of state.values()) {
          for (const slot of st.s) if (typeof slot?.cleanup === 'function') slot.cleanup()
        }
      },
    }
  }
  const all = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) all(child, pred, out); return out }
    if (pred(node)) out.push(node)
    all(node.props?.children, pred, out)
    return out
  }
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join(' ')
    return textOf(node.props?.children)
  }
  return { ToolCell: sandbox.module.exports.ToolCell, mount, all, textOf }
}

test('approvalViewOf normalizes host `tool` and DSH `toolName` payloads into one canonical shape', () => {
  const fromHost = approvalViewOf({
    id: 'apv-1',
    callId: 'call-1',
    tool: 'bash',
    reason: 'Run build',
    detail: { code: 'npm run build' },
    alwaysAllow: { scope: 'session', label: 'bash' },
  })
  assert.equal(fromHost.tool, 'bash')
  assert.equal(fromHost.callId, 'call-1')
  assert.equal(fromHost.detail.code, 'npm run build')
  assert.equal(fromHost.answerable, true)

  const fromDsh = approvalViewOf({
    key: 'approval:7',
    toolName: 'write_file',
    toolCallId: 'call-7',
    message: 'Write config',
    command: 'echo ok > cfg',
  })
  assert.equal(fromDsh.id, 'approval:7')
  assert.equal(fromDsh.tool, 'write_file')
  assert.equal(fromDsh.callId, 'call-7')
  assert.equal(fromDsh.reason, 'Write config')
  assert.equal(fromDsh.detail.code, 'echo ok > cfg')
  assert.equal(approvalViewOf(null), null)
})

test('interactionApprovalOf adapts real DSH PendingApproval class (private fields + decision mapping)', async () => {
  const recorded = []
  class FakePendingApproval {
    #settled = false
    constructor() {
      this.kind = 'approval'
      this.key = 'approval:42'
      this.toolName = 'exec_shell'
      this.callId = 'call-42'
      this.reason = 'Execute shell command'
      this.displayReason = { en: 'Execute shell command' }
    }
    get answerable() { return !this.#settled }
    async answer(decision) {
      if (this.#settled) throw new Error('already settled')
      this.#settled = true
      recorded.push(decision)
    }
  }

  const pi = new FakePendingApproval()
  const adapted = interactionApprovalOf(pi)
  assert.ok(adapted)
  assert.equal(adapted.tool, 'exec_shell')
  assert.equal(adapted.callId, 'call-42')
  assert.equal(adapted.approval.tool, 'exec_shell')
  assert.equal(adapted.approval.callId, 'call-42')
  assert.equal(adapted.approval.answerable, true)

  // Calling adapted.answer('allow') must bind `this` to `pi` (accessing `#settled`) and map to 'allowed-once'.
  await adapted.answer('allow')
  assert.deepEqual(recorded, ['allowed-once'])
  assert.equal(pi.answerable, false)

  // Verify 'reject' maps to 'rejected' on a fresh PendingApproval instance.
  const pi2 = new FakePendingApproval()
  const adapted2 = interactionApprovalOf(pi2)
  await adapted2.answer('reject')
  assert.deepEqual(recorded, ['allowed-once', 'rejected'])

  // Non-approval interactions return null; questions match interactionQuestionOf.
  const q = { kind: 'question', key: 'q1', questions: [{ id: '1', prompt: 'Pick one' }] }
  assert.equal(interactionApprovalOf(q), null)
  assert.equal(interactionQuestionOf(q), q)
  assert.equal(interactionQuestionOf(pi), null)
})

test('inline approval dedup matches both callId and id, guards cross-session callId collisions, and fails open when callId is absent', () => {
  const entryWithCall = { id: 'apv-10', callId: 'call-10', tool: 'bash' }
  assert.deepEqual(approvalNoteKeys(entryWithCall), [
    approvalCallKey('call-10'),
    approvalCardKey('apv-10'),
  ])

  const cardsByCall = { s1: { [approvalCallKey('call-10')]: 1 } }
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: 'other-id', callId: 'call-10' }), true)
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's2', { id: 'other-id', callId: 'call-10' }), false)
  // Cross-session callId collision: a subagent approval on session s-sub must NOT be suppressed by s1's call-10.
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: 'apv-sub', sessionId: 's-sub', callId: 'call-10' }), false)

  const cardsById = { s1: { [approvalCardKey('apv-10')]: 1 } }
  assert.equal(isApprovalDrawnInSession(cardsById, 's1', { id: 'apv-10' }), true)
  // Globally unique approval id still matches across rolled-over part buckets.
  assert.equal(isApprovalDrawnInSession(cardsById, 's1', { id: 'apv-10', sessionId: 's1-part-2' }), true)

  // Fail-open safety invariant: when callId is missing and id does not match, NEVER suppress!
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: 'apv-missing-call' }), false)
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: '', callId: '' }), false)

  // DynamicIsland dedup checks across active session + part IDs.
  assert.equal(isApprovalDrawnInAny(cardsByCall, ['s0', 's1'], entryWithCall), true)
  assert.equal(isApprovalDrawnInAny(cardsByCall, ['s0', 's2'], entryWithCall), false)
})

test('foregroundApprovalsOf isolates foreground DM / Classic / subagent approvals from group and background tasks', () => {
  const approvals = [
    { id: 'dm-fg', botId: 'b1', answerable: true },
    { id: 'dm-bg', botId: 'b1', taskId: 'task-1', answerable: true },
    { id: 'room-apv', botId: 'b1', roomId: 'r1', answerable: true },
    { id: 'classic-fg', sessionId: 'c1', answerable: true },
    { id: 'classic-sub', sessionId: 'sub-1', answerable: true },
    { id: 'unanswerable', botId: 'b1', answerable: false },
  ]
  assert.deepEqual(foregroundApprovalsOf(approvals, 'b1', 's1').map(a => a.id), ['dm-fg'])
  assert.deepEqual(foregroundApprovalsOf(approvals, undefined, 'c1', null).map(a => a.id), ['classic-fg'])
  assert.deepEqual(foregroundApprovalsOf(approvals, undefined, 'c1', 'sub-1').map(a => a.id), ['classic-fg', 'classic-sub'])
})

test('approvalQuestionTitle produces natural question copy for shell, file, and generic tools', () => {
  assert.equal(approvalQuestionTitle({ tool: 'bash' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalQuestionTitle({ tool: 'pwsh' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalQuestionTitle({ tool: 'bash' }, ''), 'Allow running this command?')
  assert.equal(approvalQuestionTitle({ tool: 'write' }, 'Chief'), 'Allow Chief to edit this file?')
  assert.equal(approvalQuestionTitle({ tool: 'edit' }, ''), 'Allow editing this file?')
  assert.equal(approvalQuestionTitle({ tool: 'apply_patch' }, 'Writer'), 'Allow Writer to edit this file?')
  assert.equal(approvalQuestionTitle({ tool: 'browser' }, 'Chief'), 'Allow Chief to use browser?')
  assert.equal(approvalQuestionTitle({ tool: 'browser' }, ''), 'Allow using browser?')
  assert.equal(approvalQuestionTitle({}, 'Chief'), 'Allow Chief to continue?')
  assert.equal(approvalQuestionTitle({}, ''), 'Waiting for approval')
})

test('matchCallApprovals requires exact sessionId and scopes by callId, ownership, and callTurn', () => {
  const approvals = [
    { id: 'ap-1', botId: 'b1', sessionId: 'b1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-2', botId: 'b1', sessionId: 'b1', callId: 'call_0', callTurn: 5, tool: 'write', answerable: true },
    { id: 'ap-sub', botId: 'b1', sessionId: 'sub-b1', ownerSessionId: 'b1', callId: 'call_0', tool: 'bash', answerable: true },
    { id: 'ap-group', botId: 'b1', sessionId: 'g1', roomId: 'r1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-task', botId: 'b1', sessionId: 't1', taskId: 'k1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-classic', sessionId: 'c1', callId: 'call_c1', callTurn: 2, tool: 'bash', answerable: true },
    { id: 'ap-classic-sub', sessionId: 'c1-sub', ownerSessionId: 'c1', callId: 'call_c1', tool: 'bash', answerable: true },
    { id: 'ap-noturn', botId: 'b1', sessionId: 'b1', callId: 'call_legacy', tool: 'bash', answerable: true },
  ]

  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0', turn: 5 }).map(e => e.id),
    ['ap-1', 'ap-2'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0', turn: 2 }),
    [],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'sub-b1', botId: 'b1', callId: 'call_0' }).map(e => e.id),
    ['ap-sub'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'c1', callId: 'call_c1', turn: 2 }).map(e => e.id),
    ['ap-classic'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'c1-sub', callId: 'call_c1' }).map(e => e.id),
    ['ap-classic-sub'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_legacy', turn: 3 }).map(e => e.id),
    ['ap-noturn'],
  )
  assert.equal(approvalCardKey('ap-1'), 'approval:id:ap-1')
  assert.equal(approvalCallKey('call_0'), 'approval:call:call_0')
})

test('ToolCell renders inline approval for non-DRAWN running call, toggles approvalNoteKeys on mount/unmount, respects readOnly, and skips settled/hidden turns', () => {
  const { ToolCell, mount, all, textOf } = loadToolCellHarness()
  const cards = {}
  const roster = {
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    exchangeTurns: { b1: [9] },
    closedCards: {},
    readOnly: false,
  }
  const approval = {
    id: 'ap-dm-1',
    botId: 'b1',
    sessionId: 'b1',
    callId: 'call-bash-1',
    callTurn: 4,
    tool: 'bash',
    detail: { code: 'echo ok', text: 'Write outside workspace' },
    alwaysAllow: { kind: 'extra-dir', dirs: ['/tmp/out'], scope: 'bot' },
    answerable: true,
  }
  const actions = {
    noteCards(sessionId, ids, delta) {
      const bucket = cards[sessionId] ?? (cards[sessionId] = {})
      for (const id of ids) bucket[id] = (bucket[id] ?? 0) + delta
    },
    noteLive() {},
    answerApproval() {},
  }
  const baseProps = {
    sessionId: 'b1',
    useRoster: sel => sel(roster),
    useUi: sel => sel({}),
    useWork: sel => sel({ approvals: [approval] }),
    useHeldCards: () => undefined,
    actions,
  }

  // Running bash call in turn 4 renders the unified inline DeepView approval card and notes both keys.
  const runningInst = mount(ToolCell, {
    ...baseProps,
    node: { key: 'k1', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-call', phase: 'start', turn: 4 } }, location: { turn: { turn: 4 } } },
  })
  const runningTree = runningInst.render()
  assert.equal(all(runningTree, n => n.props?.['data-approval-card'] === '').length, 1)
  assert.match(textOf(runningTree), /Allow Chief to run this command\?/)
  assert.match(textOf(runningTree), /echo ok/)
  assert.equal(cards.b1[approvalCallKey('call-bash-1')], 1)
  assert.equal(cards.b1[approvalCardKey('ap-dm-1')], 1)
  runningInst.unmount()
  assert.equal(cards.b1[approvalCallKey('call-bash-1')], 0)
  assert.equal(cards.b1[approvalCardKey('ap-dm-1')], 0)

  // Read-only roster disables inline approval buttons and hides Always allow.
  const roRoster = { ...roster, readOnly: true }
  const roInst = mount(ToolCell, {
    ...baseProps,
    useRoster: sel => sel(roRoster),
    node: { key: 'k-ro', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-call', phase: 'start', turn: 4 } }, location: { turn: { turn: 4 } } },
  })
  const roTree = roInst.render()
  const roBtns = all(roTree, n => n.type === 'button')
  assert.equal(roBtns.length, 2)
  assert.equal(roBtns.every(btn => btn.props?.disabled === true), true)
  assert.doesNotMatch(textOf(roTree), /Always allow/)
  roInst.unmount()

  // Settled bash call (kind: 'tool-result') MUST NOT render a live approval card.
  const settledInst = mount(ToolCell, {
    ...baseProps,
    node: { key: 'k2', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-result', phase: 'result', turn: 4 } }, location: { turn: { turn: 4 } } },
  })
  assert.equal(all(settledInst.render(), n => n.props?.['data-approval-card'] === '').length, 0)
  settledInst.unmount()

  // Hidden Bot-to-Bot turn (turn 9) MUST NOT render inline approval.
  const hiddenApproval = { ...approval, id: 'ap-hid', callTurn: 9 }
  const hiddenInst = mount(ToolCell, {
    ...baseProps,
    useWork: sel => sel({ approvals: [hiddenApproval] }),
    node: { key: 'k3', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-call', phase: 'start', turn: 9 } }, location: { turn: { turn: 9 } } },
  })
  assert.equal(all(hiddenInst.render(), n => n.props?.['data-approval-card'] === '').length, 0)
  hiddenInst.unmount()
})
