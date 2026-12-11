import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/member-status.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, setTimeout, clearTimeout,
  require: (name) => {
    const platform = {
      react: { createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx }, useContext: ctx => ctx.value, useMemo: make => make(), useCallback: fn => fn, useId: () => 'dv-id', useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), useState: initial => [initial, () => {}], useEffect: () => {}, useRef: initial => ({ current: initial }), useLayoutEffect: () => {}, Fragment: 'fragment' },
      'react-dom': {},
      '@deepseek-ai/dsh-client-ui-primitives': {},
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
})
const { busyMembers, summaryText, MemberWorkIslandPod, memberWorkIslandModel, memberWorkCount, MemberState, StopMemberWork, StopRoomWork, memberWork, roomApprovals } = module.exports
// Values from the bundle's realm compare by content only.
const plain = value => JSON.parse(JSON.stringify(value))
const expand = (node) => {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type({ ...(node.props ?? {}), children: node.children }))
  return { ...node, children: (node.children ?? []).map(expand) }
}
const findAll = (node, pred, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}
// The island pod bar in an expanded element tree.
const podBarOf = (node) => findAll(expand(node), item => String(item.props?.className ?? '').includes('bt-mw-island-bar'))[0] ?? null

test('the members line names who waits for an approval first, then who is at work', () => {
  const names = { a: 'Anvil', b: 'Flint', c: 'Prism', d: 'Quill', e: 'King', f: 'Comet' }
  const roster = { byId: Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { id, name }])) }
  const room = { id: 'r1', members: ['e', 'd', 'a', 'b', 'c', 'f'] }
  const work = {
    bots: { d: { since: 1, tool: 'edit' }, a: { since: 1, tool: 'pwsh' }, f: { since: 1 } },
    rooms: { r1: [{ botId: 'd', since: 1, tool: 'edit' }, { botId: 'f', since: 1 }] },
    approvals: [{ botId: 'a' }, { botId: 'b' }, { botId: 'c' }],
  }
  const busy = busyMembers(room, work, roster)
  assert.deepEqual(plain(busy.map(entry => [entry.bot.name, entry.state])), [['Anvil', 'ask'], ['Flint', 'ask'], ['Prism', 'ask'], ['Quill', 'work'], ['Comet', 'work']])
  assert.deepEqual(plain(summaryText(busy)), { waiting: 'Anvil, Flint and 1 more are waiting for your approval', doing: 'Quill · Writing changes… +1' })
  assert.deepEqual(plain(summaryText(busy.slice(1, 3))), { waiting: 'Flint and Prism are waiting for your approval', doing: '' })
  assert.deepEqual(plain(summaryText(busy.slice(4))), { waiting: '', doing: 'Comet · Thinking about it…' })
  assert.equal(busyMembers(room, { bots: {}, approvals: [] }, roster).length, 0)
})

const names = { a: 'Anvil', b: 'Flint', c: 'Prism', d: 'Quill' }
const team = {
  byId: Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { id, name }])),
  roomsById: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c', 'd'] }, r2: { id: 'r2', name: 'Docs', members: ['a', 'b'] } },
}

// #156: a member waiting for an approval keeps its work here, so Stop stays.
test('a member waiting for approval in this group can still be stopped', async () => {
  const stopped = []
  const room = team.roomsById.r1
  const entry = busyMembers(room, { rooms: { r1: [{ botId: 'a', since: 1 }] }, approvals: [{ botId: 'a', roomId: 'r1', at: 1 }] }, team)[0]
  assert.equal(entry.state, 'ask')
  const node = StopMemberWork({ entry, bot: team.byId.a, room, actions: { stopMemberWork: (...args) => stopped.push(args) } })
  assert.ok(node, 'waiting for approval must not hide Stop')
  node.props.onClick()
  await Promise.resolve()
  assert.deepEqual(stopped, [['r1', 'a']])
})

test('an approval for work elsewhere never offers to stop work in this group', () => {
  const room = team.roomsById.r1
  const entry = busyMembers(room, { rooms: { r2: [{ botId: 'a', since: 1 }] }, approvals: [{ botId: 'a', roomId: 'r2', at: 1 }] }, team)[0]
  assert.equal(StopMemberWork({ entry, bot: team.byId.a, room, actions: {} }), null)
  // Work here stays stoppable while it runs.
  const working = busyMembers(room, { rooms: { r1: [{ botId: 'a', since: 1 }] }, approvals: [] }, team)[0]
  assert.ok(StopMemberWork({ entry: working, bot: team.byId.a, room, actions: {} }))
})

test('a failed stop is reported and never answers the approval', async () => {
  const reported = []
  const room = team.roomsById.r1
  const entry = busyMembers(room, { rooms: { r1: [{ botId: 'a', since: 1 }] }, approvals: [{ botId: 'a', roomId: 'r1', at: 1 }] }, team)[0]
  const node = StopMemberWork({ entry, bot: team.byId.a, room, actions: {
    stopMemberWork: () => Promise.reject(new Error('connection lost')),
    reportError: (error, action) => reported.push([error.message, action]),
  } })
  assert.ok(node)
  node.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(reported, [['connection lost', 'stop']])
})
// #592: DSH's own stop reaches only the round; a member the round moved on from kept working.
test('the stop button of a group\'s details stops all work there, and shows only while work is here', async () => {
  const stopped = []
  const room = team.roomsById.r1
  const actions = { stopRoomWork: id => stopped.push(id) }
  const shown = work => StopRoomWork({ room, entries: memberWork(room, work), actions })
  const button = shown({ bots: {}, rooms: { r1: [{ botId: 'a', since: 1, tool: 'pwsh' }] }, approvals: [] })
  assert.equal(button.props['aria-label'], 'Stop all work in this group')
  button.props.onClick()
  await Promise.resolve()
  assert.deepEqual(stopped, ['r1'])
  // Members busy only in their own chats or in another group have nothing here to stop.
  assert.equal(shown({ bots: { a: { since: 1, tool: 'pwsh' }, b: { since: 1, roomId: 'r2' } }, rooms: { r2: [{ botId: 'b', since: 1 }] }, approvals: [] }), null)
  assert.equal(shown({ bots: {}, rooms: { r2: [{ botId: 'a', since: 1 }] }, approvals: [{ botId: 'a', roomId: 'r2', at: 1 }] }), null)
  // A turn waiting for an approval here still holds its work.
  assert.ok(shown({ bots: {}, rooms: { r1: [{ botId: 'a', since: 1 }] }, approvals: [{ botId: 'a', roomId: 'r1', at: 1 }] }))
})

test('a failed stop of a group\'s work is reported', async () => {
  const reported = []
  const room = team.roomsById.r1
  const button = StopRoomWork({ room, entries: memberWork(room, { bots: {}, rooms: { r1: [{ botId: 'a', since: 1 }] }, approvals: [] }), actions: {
    stopRoomWork: () => Promise.reject(new Error('connection lost')),
    reportError: (error, action) => reported.push([error.message, action]),
  } })
  button.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(reported, [['connection lost', 'stop']])
})
// The island pod bar's label and what a click on it asks for.
const pod = (sessionId, work, { computer, open = false, onToggle, onClose, extraActions = {} } = {}) => {
  const calls = []
  const actions = {
    showDetails: id => calls.push(['details', id]),
    openSession: id => calls.push(['session', id]),
    openGroupActivity: (...args) => calls.push(['activity', ...args]),
    stopMemberWork: (...args) => calls.push(['stop', ...args]),
    ...extraActions,
  }
  const tree = expand(MemberWorkIslandPod({
    sessionId,
    roster: team,
    work,
    computer,
    open,
    onToggle: onToggle ?? (() => calls.push(['toggle'])),
    onClose: onClose ?? (() => calls.push(['close'])),
    actions,
  }))
  const bar = podBarOf(tree)
  if (!bar) return null
  bar.props.onClick()
  return { label: bar.props['aria-label'], expandable: bar.props['aria-expanded'] !== undefined, calls, tree }
}

test('the group member pod excludes the round speaker and deduplicates approvals already shown by ApprovalIslandPod', () => {
  // Single non-speaking worker opens group activity directly (no expand toggle needed).
  const single = pod('r1', {
    bots: { a: { since: 1, tool: 'pwsh' }, b: { since: 1, roomId: 'r2', tool: 'edit' } },
    rooms: { r1: [{ botId: 'a', since: 1, tool: 'write' }, { botId: 'd', since: 1, speaking: true }], r2: [{ botId: 'b', since: 1, tool: 'edit' }] },
    approvals: [{ id: 'ap1', botId: 'c', roomId: 'r1', answerable: true }],
  })
  assert.deepEqual(plain({ label: single.label, expandable: single.expandable, calls: single.calls }), {
    label: 'Anvil · Writing changes…',
    expandable: false,
    calls: [['activity', 'r1', 'a', 1, false]],
  })
  // Falls back to group details when openGroupActivity is absent.
  const fallback = pod('r1', {
    bots: {},
    rooms: { r1: [{ botId: 'a', since: 1, tool: 'write' }] },
    approvals: [],
  }, { extraActions: { openGroupActivity: undefined } })
  assert.deepEqual(plain(fallback.calls), [['details', 'r1']])
  // Speaking member alone renders nothing.
  assert.equal(pod('r1', { bots: {}, rooms: { r1: [{ botId: 'd', since: 1, speaking: true }] }, approvals: [] }), null)
  // Answerable room approval alone is already owned by ApprovalIslandPod -> no duplicate pod.
  assert.equal(pod('r1', { bots: {}, rooms: {}, approvals: [{ id: 'ap1', botId: 'c', roomId: 'r1', answerable: true }] }), null)
  // Non-answerable approval (not in ApprovalIslandPod) still surfaces with working members.
  const mixed = pod('r1', {
    bots: {},
    rooms: { r1: [{ botId: 'a', since: 1, tool: 'write' }] },
    approvals: [{ id: 'ap2', botId: 'c', roomId: 'r1', answerable: false }],
  })
  assert.deepEqual(plain({ label: mixed.label, expandable: mixed.expandable, calls: mixed.calls }), {
    label: 'Prism is waiting for your approval · Anvil · Writing changes…',
    expandable: true,
    calls: [['toggle']],
  })
})

test('multiple working members in a group expand an island panel with direct activity and stop controls', () => {
  const work = {
    bots: {},
    rooms: { r1: [{ botId: 'a', since: 10, tool: 'write' }, { botId: 'b', since: 20, tool: 'pwsh' }] },
    approvals: [],
  }
  const rendered = pod('r1', work, { open: true })
  assert.equal(rendered.expandable, true)
  assert.equal(rendered.label, 'Anvil · Writing changes… +1')
  const rows = findAll(rendered.tree, node => node.props?.className === 'bt-mw-island-btn')
  assert.equal(rows.length, 2)
  rows[1].props.onClick()
  assert.deepEqual(plain(rendered.calls.slice(1)), [['close'], ['activity', 'r1', 'b', 20, false]])
  const stops = findAll(rendered.tree, node => node.props?.className === 'bt-member-stop')
  assert.equal(stops.length, 2)
  stops[0].props.onClick()
  assert.deepEqual(plain(rendered.calls.at(-1)), ['stop', 'r1', 'a'])
})

test('a Bot\'s own chat shows the groups it is at work in, unless its own chat runs', () => {
  const singleAway = { bots: { a: { since: 1, roomId: 'r1', tool: 'pwsh' } }, rooms: { r1: [{ botId: 'a', since: 1, tool: 'pwsh' }] }, approvals: [] }
  const single = pod('a', singleAway)
  assert.deepEqual(plain({ label: single.label, expandable: single.expandable, calls: single.calls }), {
    label: 'in Ops · Running shell commands…',
    expandable: false,
    calls: [['session', 'r1']],
  })
  const multiAway = { bots: { a: { since: 1, roomId: 'r1', tool: 'pwsh' } }, rooms: { r1: [{ botId: 'a', since: 1, tool: 'pwsh' }], r2: [{ botId: 'a', since: 2 }] }, approvals: [] }
  const multi = pod('a', multiAway, { open: true })
  assert.deepEqual(plain({ label: multi.label, expandable: multi.expandable, calls: multi.calls }), {
    label: 'in Ops · Running shell commands… +1',
    expandable: true,
    calls: [['toggle']],
  })
  const groupBtns = findAll(multi.tree, node => node.props?.className === 'bt-mw-island-btn')
  assert.equal(groupBtns.length, 2)
  groupBtns[1].props.onClick()
  assert.deepEqual(plain(multi.calls.slice(1)), [['close'], ['session', 'r2']])
  assert.equal(pod('a', { ...multiAway, bots: { a: { since: 1 } } }), null)
  assert.equal(pod('b', multiAway), null)
})

test('the island pod says what a member does in its call\'s own words, and that it moves to a fresh conversation', () => {
  const label = doing => pod('r1', { bots: {}, rooms: { r1: [{ botId: 'a', since: 1, ...doing }] }, approvals: [] }).label
  assert.equal(label({ tool: 'pwsh', note: 'Download Ghidra 12.1.4 and check its hash.' }), 'Anvil · Download Ghidra 12.1.4 and check its hash…')
  assert.equal(label({ tool: 'read', target: 'dump.py' }), 'Anvil · Opening a file · dump.py…')
  assert.equal(label({ switching: true }), 'Anvil · Moving to a fresh conversation…')
  assert.equal(label({ switching: true, folder: true }), 'Anvil · Switching working folder…')
  assert.equal(label({ tool: 'pwsh', said: '解压 Ghidra，顺便写脚本。', note: 'Expand-Archive' }), 'Anvil · 解压 Ghidra，顺便写脚本…')
})

test('memberWorkCount matches memberWorkIslandModel across room work, approvals, computer asks, and DM away work', () => {
  const room = team.roomsById.r1
  const cases = [
    { room, roomWork: [], roomApprovalsRaw: [], roomComputerAsksRaw: [] },
    { room, roomWork: [{ botId: 'd', since: 1, speaking: true }], roomApprovalsRaw: [], roomComputerAsksRaw: [] },
    { room, roomWork: [{ botId: 'a', since: 1, tool: 'write' }], roomApprovalsRaw: [], roomComputerAsksRaw: [] },
    { room, roomWork: [{ botId: 'a', since: 1, tool: 'write' }], roomApprovalsRaw: [{ id: 't1', botId: 'a', roomId: 'r1', answerable: true }], roomComputerAsksRaw: [] },
    { room, roomWork: [{ botId: 'a', since: 1, tool: 'write' }], roomApprovalsRaw: [], roomComputerAsksRaw: [{ id: 'c1', botId: 'a', roomId: 'r1' }] },
    { room, roomWork: [{ botId: 'a', since: 1, tool: 'write' }, { botId: 'b', since: 2, tool: 'pwsh' }], roomApprovalsRaw: [{ id: 't2', botId: 'c', roomId: 'r1', answerable: false }], roomComputerAsksRaw: [] },
  ]
  for (const input of cases) {
    const count = memberWorkCount({ ...input, roster: team })
    const model = memberWorkIslandModel({ sessionId: room.id, roster: team, ...input })
    assert.equal(count, model ? model.items.length : 0)
  }
  assert.equal(memberWorkCount({ bot: team.byId.a, botAwayWork: [{ room, doing: { tool: 'pwsh' }, since: 1 }], roster: team }), 1)
  assert.equal(memberWorkCount({ bot: team.byId.a, botAwayWork: [], roster: team }), 0)

  // Duplicate member IDs in room.members must deduplicate identically in count and model.
  const dupRoom = { id: 'r1', name: 'Ops', members: ['a', 'a', 'b'] }
  const dupRoster = { ...team, roomsById: { r1: dupRoom } }
  const dupInput = { room: dupRoom, roomWork: [{ botId: 'a', since: 1, tool: 'write' }], roomApprovalsRaw: [], roomComputerAsksRaw: [] }
  assert.equal(memberWorkCount({ ...dupInput, roster: dupRoster }), 1)
  const dupModel = memberWorkIslandModel({ sessionId: 'r1', roster: dupRoster, ...dupInput })
  assert.equal(dupModel.items.length, 1)
  assert.equal(dupModel.expandable, false)
})

test('a member\'s line runs a clock from its turn\'s start or its approval\'s', () => {
  // The clock renders as `{since}` here; it ticks on its own.
  const flat = node => (node === null || node === '' ? '' : typeof node === 'string' ? node
    : node.props.at !== undefined ? `{${node.props.at}}` : node.children.map(flat).join(''))
  const stateText = entry => flat(MemberState({ entry, bot: { id: 'a', name: 'Anvil' }, room: { id: 'r1' }, roster: team }))
  assert.equal(stateText({ state: 'work', doing: { roomId: 'r1', tool: 'pwsh', since: 1_000 } }), 'Running shell commands…{1000}')
  assert.equal(stateText({ state: 'ask', approvals: [{ at: 2_000 }] }), 'Waiting for your approval{2000}')
  assert.equal(flat(MemberState({ entry: { state: 'idle' }, bot: { id: 'a', name: 'Anvil', role: 'Writer' }, room: { id: 'r1' }, roster: team })), 'Writer')
})

// The board's open tasks of an idle member, the most urgent first; never another
// member's, another group's or a finished one.
test('an idle member\'s line shows its most urgent open task in this group, or else its role', () => {
  const flat = node => (node === null || node === '' ? '' : typeof node === 'string' ? node
    : node.props.at !== undefined ? `{${node.props.at}}` : node.children.map(flat).join(''))
  const writer = { id: 'a', name: 'Anvil', role: 'Writer' }
  const line = (tasks, entry = { state: 'idle' }) => MemberState({ entry, bot: writer, room: { id: 'r1', tasks }, roster: team })
  const tasks = {
    t1: { id: 't1', botId: 'a', status: 'active', goal: 'Draft the intro', startedAt: 100, updatedAt: 5_000 },
    t2: { id: 't2', botId: 'a', status: 'blocked', goal: 'Fix the build', startedAt: 200, updatedAt: 5_000, blocked: { at: 900, cause: 'stopped' } },
    t3: { id: 't3', botId: 'a', status: 'review', goal: 'Check the links', startedAt: 300, updatedAt: 5_000 },
  }
  const blocked = line(tasks)
  assert.equal(flat(blocked), 'Blocked · Fix the build+2{900}')
  assert.equal(blocked.props.className, 'bt-member-state bt-mw-ask')
  const { t2: _blocked, ...rest } = tasks
  assert.equal(flat(line(rest)), 'Awaiting review · Check the links+1{300}')
  assert.equal(line(rest).props.className, 'bt-member-state')
  // The count sits outside the cut text, so a long goal never hides it.
  assert.deepEqual(plain(line(rest).children[1]), plain({ type: 'span', props: { className: 'bt-member-more' }, children: ['+1'] }))
  // A block the Bot reported itself runs its clock from the task's start.
  assert.equal(flat(line({ t4: { id: 't4', botId: 'a', status: 'blocked', goal: 'Wait for keys', startedAt: 400, updatedAt: 5_000 } })), 'Blocked · Wait for keys{400}')
  const elsewhere = {
    t5: { id: 't5', botId: 'b', status: 'active', goal: 'Not mine', startedAt: 100 },
    t6: { id: 't6', botId: 'a', status: 'done', goal: 'Finished', startedAt: 100 },
    t7: { id: 't7', botId: 'a', status: 'cancelled', goal: 'Dropped', startedAt: 100 },
  }
  assert.equal(flat(line(elsewhere)), 'Writer')
  assert.equal(MemberState({ entry: { state: 'idle' }, bot: { id: 'a', name: 'Anvil' }, room: { id: 'r1', tasks: elsewhere } }), null)
  // Work and approvals here still say what the member does now.
  assert.equal(flat(line(tasks, { state: 'work', doing: { roomId: 'r1', tool: 'pwsh', since: 1_000 } })), 'Running shell commands…{1000}')
  assert.equal(flat(line(tasks, { state: 'ask', approvals: [{ at: 2_000 }] })), 'Waiting for your approval{2000}')
})

test('roomApprovals combines this group\'s tool approvals and computer app asks in order without cross-room leakage (#1623)', () => {
  const room = team.roomsById.r1
  const work = {
    approvals: [
      { id: 't1', botId: 'a', roomId: 'r1', answerable: true, at: 200, tool: 'bash' },
      { id: 't2', botId: 'a', roomId: 'r2', answerable: true, at: 50, tool: 'bash' },
      { id: 't3', botId: 'b', answerable: true, at: 100, tool: 'bash' },
    ],
  }
  const computer = {
    asks: {
      c1: { id: 'c1', botId: 'b', roomId: 'r1', appName: 'Notes', at: 150 },
      c2: { id: 'c2', botId: 'a', roomId: 'r2', appName: 'Safari', at: 80 },
      c3: { id: 'c3', botId: 'a', appName: 'Terminal', at: 90 },
    },
  }
  const items = roomApprovals(room, work, computer, team)
  assert.deepEqual(plain(items.map(item => [item.kind, item.id, item.bot.name])), [
    ['computer-app', 'c1', 'Flint'],
    ['tool', 't1', 'Anvil'],
  ])
  // Approvals already surfaced by roomApprovals/ApprovalIslandPod are not duplicated in MemberWorkIslandPod.
  assert.equal(pod('r1', { bots: {}, rooms: {}, ...work }, { computer }), null)
})

test('an idle member\'s open tasks of one status show the oldest first, as on the board', () => {
  const flat = node => (node === null || node === '' ? '' : typeof node === 'string' ? node
    : node.props.at !== undefined ? `{${node.props.at}}` : node.children.map(flat).join(''))
  const tasks = {
    t1: { id: 't1', botId: 'a', status: 'active', goal: 'Newer', startedAt: 700, updatedAt: 100 },
    t2: { id: 't2', botId: 'a', status: 'active', goal: 'Older', startedAt: 300, updatedAt: 9_000 },
  }
  const line = MemberState({ entry: { state: 'idle' }, bot: { id: 'a', name: 'Anvil' }, room: { id: 'r1', tasks }, roster: team })
  assert.equal(flat(line), 'In progress · Older+1{300}')
})
