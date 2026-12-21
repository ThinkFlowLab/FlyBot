import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { orderConversations, reorderIdList } from '../src/shared/conversation-order.js'
import { fakeContext } from './fake-ctx.js'
import { makeStatefulReact } from './stateful-react.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { ContextMenu } from './src/client/context-menu.js'\nexport { SIDEBAR_CSS, TeamSidebar } from './src/client/sidebar.js'\nexport { SHELL_CSS } from './src/client/styles.js'\nexport { SPRING_SLIDE } from './src/client/motion.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}
const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
  document: { body: {}, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
})
const { ContextMenu, SHELL_CSS, SIDEBAR_CSS, SPRING_SLIDE, TeamSidebar } = mod.exports

function start(saved) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sections-'))
  if (saved !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  const ctx = fakeContext()
  let sessions = 0
  Object.assign(ctx, {
    workspaceRegistry: {
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const tool = name => rt.teamTools.find(entry => entry.name === name)
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, tool, stop, home, rt }
}

const baseTeam = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
    writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Copy', instructions: '', createdAt: 2 },
    editor: { id: 'editor', sessionId: 'editor', name: 'Editor', role: 'Video', instructions: '', createdAt: 3 },
  },
  rooms: {
    r1: { id: 'r1', sessionId: 'r1', name: 'Video Room', named: true, members: ['chief', 'writer', 'editor'], admin: 'chief', mode: 'admin', notice: '', createdAt: 4 },
  },
})

test('sections can be created, renamed, colored, collapsed, reordered, and ungrouped without deleting Bots', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)

  const created = await call('section-save', { name: '短视频矩阵', color: 'orange', items: ['writer', 'r1'] })
  assert.equal(created.ok, true)
  const sec1 = created.value
  assert.equal(sec1.name, '短视频矩阵')
  assert.equal(sec1.color, 'orange')

  const created2 = await call('section-save', { name: '私域运营', color: 'green', items: ['editor'] })
  assert.equal(created2.ok, true)
  const sec2 = created2.value

  let state = (await call('state', {})).value
  assert.deepEqual(state.sections.map(s => s.name), ['短视频矩阵', '私域运营'])
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec1.id)
  assert.equal(state.rooms.find(r => r.id === 'r1').sectionId, sec1.id)
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, sec2.id)

  // Duplicate section name is refused
  const clash = await call('section-save', { id: sec2.id, name: '短视频矩阵' })
  assert.equal(clash.ok, false)

  // Collapse, rename, and clear color
  const updated = await call('section-save', { id: sec1.id, name: '短视频组', collapsed: true, color: null })
  assert.equal(updated.ok, true)
  assert.equal(updated.value.name, '短视频组')
  assert.equal(updated.value.collapsed, true)
  assert.equal(updated.value.color, undefined)

  // Reorder sections
  const reordered = await call('section-order', { ids: [sec2.id, sec1.id] })
  assert.equal(reordered.ok, true)
  assert.deepEqual(reordered.value.sections.map(s => s.id), [sec2.id, sec1.id])

  // Move via set-flags
  await call('set-flags', { id: 'writer', sectionId: sec2.id })
  state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec2.id)

  // Ungrouping a section keeps all Bots and rooms and clears their sectionId
  const del = await call('section-delete', { id: sec2.id })
  assert.equal(del.ok, true)
  assert.deepEqual(del.value.sections.map(s => s.id), [sec1.id])
  assert.equal(del.value.bots.find(b => b.id === 'writer').sectionId, undefined)
  assert.equal(del.value.bots.find(b => b.id === 'editor').sectionId, undefined)
})

test('a fold reply can include the matching section and roster revision', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const { value: { id } } = await call('section-save', { name: 'Work' })
  const first = (await call('section-save', { id, collapsed: true, withRevision: true })).value
  const latest = (await call('section-save', { id, collapsed: false, withRevision: true })).value
  const state = (await call('state', {})).value
  assert.equal(first.section.collapsed, true)
  assert.ok(first.revision < latest.revision)
  assert.deepEqual(latest, { section: state.sections[0], revision: state.revision })
  assert.equal(latest.section.collapsed, undefined)
})

test('a rejected section update leaves its name, color, and collapsed state unchanged', async (t) => {
  const { call, stop, home } = start(baseTeam())
  t.after(stop)

  const { value: section } = await call('section-save', { name: 'Video', color: 'orange' })
  const rejected = await call('section-save', {
    id: section.id, name: 'Publishing', collapsed: true, color: 'invalid',
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.message, 'Unknown section color')
  assert.deepEqual((await call('state', {})).value.sections, [section])

  assert.equal((await call('set-flags', { id: 'writer', pinned: true })).ok, true)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.sections, [section])
})

test('first Main Bot never joins a section, and duplicating a Bot keeps its sectionId', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)

  const sec = (await call('section-save', { name: '研发组', items: ['chief', 'writer'] })).value
  let state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'chief').sectionId, undefined)
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec.id)

  // Duplicating writer keeps sectionId on the copy
  const copy = (await call('duplicate-bot', { id: 'writer' })).value
  assert.equal(copy.sectionId, sec.id)

  // Promoting writer to first Main Bot clears its sectionId
  await call('set-main', { id: 'writer', main: true, primary: true })
  state = (await call('state', {})).value
  assert.equal(state.mainBotId, 'writer')
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, undefined)
})

test('Main Bot tools create_bot, update_bot, create_group, update_group, and list_bots support sections', async (t) => {
  const { call, tool, stop } = start(baseTeam())
  t.after(stop)
  const mainExec = { agent: { id: 'chief', session: { id: 'chief' } } }
  const workerExec = { agent: { id: 'writer', session: { id: 'writer' } } }

  // create_bot with section creates the section automatically
  const createOut = await tool('create_bot').execute({
    name: 'Designer',
    role: 'UI',
    instructions: 'Design UI.',
    section: '短视频线',
  }, mainExec)
  assert.match(createOut, /Created Designer/)

  let state = (await call('state', {})).value
  const sec = state.sections.find(s => s.name === '短视频线')
  assert.ok(sec)
  assert.equal(state.bots.find(b => b.name === 'Designer').sectionId, sec.id)

  // Non-Main Bot cannot move itself between sidebar sections
  const denied = await tool('update_bot').execute({ section: '短视频线' }, workerExec)
  assert.match(denied, /Only the user or a Main Bot can move/)

  // Main Bot moves Writer and Video Room into the section
  await tool('update_bot').execute({ bot: 'Writer', section: '短视频线' }, mainExec)
  const groupOut = await tool('update_group').execute({ group: 'Video Room', section: '短视频线' }, mainExec)
  assert.match(groupOut, /moved it to section "短视频线"/)

  // list_bots shows section tags
  const listed = await tool('list_bots').execute({}, mainExec)
  assert.match(listed, /Writer \(Copy, section "短视频线"/)
  assert.match(listed, /"Video Room" — members: .*section: 短视频线/)

  // Clearing section with empty string
  await tool('update_bot').execute({ bot: 'Writer', section: '' }, mainExec)
  await tool('update_group').execute({ group: 'Video Room', section: '' }, mainExec)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, undefined)
  assert.equal(state.rooms.find(r => r.id === 'r1').sectionId, undefined)
})

test('loading state.json drops orphan sectionIds that point to missing sections', async (t) => {
  const saved = {
    ...baseTeam(),
    sections: [{ id: 'sec-valid', name: 'Valid', collapsed: true, color: 'blue' }],
  }
  saved.bots.writer.sectionId = 'sec-valid'
  saved.bots.editor.sectionId = 'sec-missing'
  saved.bots.chief.sectionId = 'sec-valid'
  const { call, stop } = start(saved)
  t.after(stop)

  const state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, 'sec-valid')
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, undefined)
  assert.equal(state.bots.find(b => b.id === 'chief').sectionId, undefined)
})

test('section-add menu offers both creating a new Bot/group in the section and adding existing ones', async () => {
  const opened = []
  const flagged = []
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', sectionId: 'sec-1', createdAt: 2 }
  const editor = { id: 'editor', name: 'Editor', createdAt: 3 }
  const room = { id: 'r1', name: 'Video Room', members: ['writer', 'editor'], createdAt: 4 }
  const roster = {
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, writer, editor],
    rooms: [room],
    sections: [{ id: 'sec-1', name: '短视频矩阵', collapsed: true, color: 'orange' }],
    byId: { chief, writer, editor },
    roomsById: { r1: room },
    agentsById: {},
    exchangeTurns: {},
    ready: true,
  }
  const actions = {
    closeMenu() {},
    openNewChat: (mode, secId) => opened.push([mode, secId]),
    setFlags: (id, patch) => flagged.push([id, patch]),
    reportError() {},
  }
  const tree = ContextMenu({
    menu: { kind: 'section-add', id: 'sec-1', x: 100, y: 100 },
    roster,
    actions,
  })
  const buttons = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    if (typeof node.type === 'function' && node.type !== react.Fragment) {
      walk(node.type(node.props ?? {}))
      return
    }
    if (node.type === 'button' && node.props?.role === 'menuitem') buttons.push(node)
    walk(node.props?.children)
  }
  walk(tree)
  // 2 create buttons (Create new Bot, Create group chat) + 3 existing candidates (Writer, Editor, Video Room)
  assert.equal(buttons.length, 5)
  buttons[0].props.onClick()
  buttons[1].props.onClick()
  assert.deepEqual(opened, [['create', 'sec-1'], ['group', 'sec-1']])

  // Writer is already in sec-1, so clicking toggles it out (null); Editor is not, so clicking moves it into sec-1
  buttons[2].props.onClick()
  buttons[3].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(flagged)), [['writer', { sectionId: null }], ['editor', { sectionId: 'sec-1' }]])

  // Collapsed section in TeamSidebar keeps the active conversation peeking out
  // once, and marks the folded body inert + aria-hidden.
  const sidebarTree = TeamSidebar({
    wide: true,
    actions: { ...actions, openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id },
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {} }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: ['writer'], byId: { writer: { id: 'writer', retainedBy: { mainView: 1 } } } }),
    useSessionStatus: pick => pick(new Map()),
    useSessionRetainInfo: (id, pick) => pick(id === 'writer' ? { retainedBy: { mainView: 1 } } : {}),
    useActivity: pick => pick({}),
    useWork: pick => pick({}),
    useUpdate: () => ({}),
  })
  let peekFound = false
  let bodyInert = false
  let writerRows = 0
  let writerInBody = false
  const walkSidebar = (node, inBody = false) => {
    if (Array.isArray(node)) { node.forEach(child => walkSidebar(child, inBody)); return }
    if (!node || typeof node !== 'object') return
    if (typeof node.type === 'function' && node.type !== react.Fragment) {
      walkSidebar(node.type(node.props ?? {}), inBody)
      return
    }
    if (node.props?.className === 'bt-sec-peek') peekFound = true
    if (node.props?.className === 'bt-sec-body' && node.props?.inert === true && node.props?.['aria-hidden'] === true) bodyInert = true
    const here = inBody || node.props?.className === 'bt-sec-body'
    if (node.props?.['data-bot-id'] === 'writer') { writerRows += 1; writerInBody = here }
    walkSidebar(node.props?.children, here)
  }
  walkSidebar(sidebarTree)
  assert.equal(peekFound, false)
  assert.equal(bodyInert, true)
  assert.equal(writerRows, 1)
  assert.equal(writerInBody, true)
})

test('expanded section hover guide rail sits strictly inside the left gutter outside row pills', () => {
  const bodyRule = SIDEBAR_CSS.match(/\.bt-sec-body-in\{([^}]*)\}/)?.[1] ?? ''
  const railRule = SIDEBAR_CSS.match(/\.bt-sec\[data-collapsed=false\]:hover\s+\.bt-sec-body-in::before\{([^}]*)\}/)?.[1] ?? ''
  const paddingLeft = Number(bodyRule.match(/padding-left:\s*([\d.]+)px/)?.[1])
  const railLeft = Number(railRule.match(/left:\s*([\d.]+)px/)?.[1])
  const railWidth = Number(railRule.match(/width:\s*([\d.]+)px/)?.[1])
  assert.ok(Number.isFinite(paddingLeft) && paddingLeft > 0, 'section body must reserve a left gutter for the guide rail')
  assert.ok(Number.isFinite(railLeft) && railLeft >= 0, 'hover guide rail must specify a non-negative left offset')
  assert.ok(Number.isFinite(railWidth) && railWidth > 0, 'hover guide rail must specify a positive width')
  assert.ok(
    railLeft + railWidth + 2 <= paddingLeft,
    `hover guide rail (${railLeft}px + ${railWidth}px) must stay clear of row backgrounds starting at ${paddingLeft}px`,
  )
})

test('orderConversations respects pinOrder among pinned items and reorderIdList handles same-list and cross-list moves', () => {
  const ordered = orderConversations([
    { kind: 'bot', item: { id: 'u1', lastAt: 500, pinOrder: 0 } },
    { kind: 'bot', item: { id: 'p-unranked-old', lastAt: 100, pinned: true } },
    { kind: 'bot', item: { id: 'p-unranked-new', lastAt: 400, pinned: true } },
    { kind: 'room', item: { id: 'p-1', lastAt: 900, pinned: true, pinOrder: 1 } },
    { kind: 'bot', item: { id: 'p-0', lastAt: 50, pinned: true, pinOrder: 0 } },
    { kind: 'room', item: { id: 'u2', lastAt: 700 } },
  ], entry => entry.item.lastAt)
  assert.deepEqual(ordered.map(e => e.item.id), ['p-0', 'p-1', 'p-unranked-new', 'p-unranked-old', 'u2', 'u1'])

  assert.deepEqual(reorderIdList(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b'])
  assert.deepEqual(reorderIdList(['a', 'b', 'c'], 'a', 'b', 'after'), ['b', 'a', 'c'])
  assert.equal(reorderIdList(['a', 'b', 'c'], 'a', 'b', 'before'), null)
  assert.equal(reorderIdList(['a', 'b', 'c'], 'b', 'a', 'after'), null)
  assert.equal(reorderIdList(['a', 'b', 'c'], 'a', 'a', 'before'), null)
  assert.deepEqual(reorderIdList(['x', 'y'], 'a', 'y', 'before'), ['x', 'a', 'y'])
  assert.deepEqual(reorderIdList(['x', 'y'], 'a', 'y', 'after'), ['x', 'y', 'a'])
})

test('pin-order persists pinned order per section, supports cross-section insert, guards concurrent moves, preserves hidden rows, rolls back failed saves, and cleans up on unpin/main/section-delete/load', async (t) => {
  const { call, stop, rt } = start(baseTeam())
  t.after(stop)

  const sec1 = (await call('section-save', { name: 'Alpha' })).value
  const sec2 = (await call('section-save', { name: 'Beta' })).value

  // Pin writer, editor, and room r1 in ungrouped
  await call('set-flags', { id: 'writer', pinned: true })
  await call('set-flags', { id: 'editor', pinned: true })
  await call('set-flags', { id: 'r1', pinned: true })

  // Reorder pinned entries in ungrouped via ids mode (only reorders entries already in targetSec)
  const reordered = await call('pin-order', { ids: ['r1', 'chief', 'missing', 'writer'], sectionId: null })
  assert.equal(reordered.ok, true)
  const byId = Object.fromEntries([...reordered.value.bots, ...reordered.value.rooms].map(e => [e.id, e]))
  assert.equal(byId.r1.pinOrder, 0)
  assert.equal(byId.writer.pinOrder, 1)
  assert.equal(byId.editor.pinOrder, 2)
  assert.equal(byId.chief.pinOrder, undefined)

  // Reject invalid payloads cleanly
  assert.equal((await call('pin-order', { ids: 'bad' })).ok, false)
  assert.equal((await call('pin-order', { moveId: 'r1', targetId: 'writer', position: 'sideways' })).ok, false)
  assert.equal((await call('pin-order', { moveId: 'r1', targetId: 'writer', position: 'before', sectionId: 'sec-missing' })).ok, false)

  // Hidden pinned row keeps its leading slot when visible peers reorder via moveId/targetId/position
  await call('set-flags', { id: 'r1', hidden: true })
  const hiddenPreserved = await call('pin-order', { moveId: 'editor', targetId: 'writer', position: 'before', sectionId: null })
  assert.equal(hiddenPreserved.ok, true)
  const hiddenById = Object.fromEntries([...hiddenPreserved.value.bots, ...hiddenPreserved.value.rooms].map(e => [e.id, e]))
  assert.equal(hiddenById.r1.pinOrder, 0)
  assert.equal(hiddenById.editor.pinOrder, 1)
  assert.equal(hiddenById.writer.pinOrder, 2)
  await call('set-flags', { id: 'r1', hidden: false })

  // Move editor into sec1, then cross-section insert writer before editor atomically
  await call('set-flags', { id: 'editor', sectionId: sec1.id })
  const moved = await call('pin-order', { moveId: 'writer', targetId: 'editor', position: 'before', sectionId: sec1.id })
  assert.equal(moved.ok, true)
  const movedById = Object.fromEntries([...moved.value.bots, ...moved.value.rooms].map(e => [e.id, e]))
  assert.equal(movedById.writer.sectionId, sec1.id)
  assert.equal(movedById.writer.pinOrder, 0)
  assert.equal(movedById.editor.sectionId, sec1.id)
  assert.equal(movedById.editor.pinOrder, 1)

  // Concurrent race guard: if anchor moved to sec2 before client's drag landed in sec1, stale drag is a no-op
  await call('set-flags', { id: 'editor', sectionId: sec2.id })
  await call('pin-order', { moveId: 'writer', targetId: 'editor', position: 'after', sectionId: sec1.id })
  let state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, sec2.id)
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec1.id)
  // Stale ids list for sec1 never pulls editor back from sec2
  await call('pin-order', { ids: ['editor', 'writer'], sectionId: sec1.id })
  state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, sec2.id)
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec1.id)
  // Put editor back in sec1 after writer (writer: 0, editor: 1)
  await call('pin-order', { moveId: 'editor', targetId: 'writer', position: 'after', sectionId: sec1.id })

  // Failed save leaves in-memory state untouched (transactional stage/commit)
  const realSave = rt.save
  rt.save = async () => { throw new Error('disk full') }
  const failedPin = await call('pin-order', { moveId: 'editor', targetId: 'writer', position: 'before', sectionId: sec1.id })
  assert.equal(failedPin.ok, false)
  const failedSec = await call('section-order', { ids: [sec2.id, sec1.id] })
  assert.equal(failedSec.ok, false)
  rt.save = realSave
  state = (await call('state', {})).value
  assert.deepEqual(state.sections.map(s => s.id), [sec1.id, sec2.id])
  assert.equal(state.bots.find(b => b.id === 'writer').pinOrder, 0)
  assert.equal(state.bots.find(b => b.id === 'editor').pinOrder, 1)

  // Newly moving a pinned item into a ranked section lands at the top (min - 1)
  await call('set-flags', { id: 'r1', sectionId: sec1.id })
  state = (await call('state', {})).value
  assert.equal(state.rooms.find(r => r.id === 'r1').pinOrder, -1)

  // Unpinning clears pinOrder
  await call('set-flags', { id: 'r1', pinned: false })
  state = (await call('state', {})).value
  assert.equal(state.rooms.find(r => r.id === 'r1').pinOrder, undefined)

  // Dissolving sec1 when ungrouped has NO pinned entries preserves sec1's manual pinned order (writer: 0, editor: 1)
  await call('section-delete', { id: sec1.id })
  state = (await call('state', {})).value
  const afterDel = Object.fromEntries([...state.bots, ...state.rooms].map(e => [e.id, e]))
  assert.equal(afterDel.writer.sectionId, undefined)
  assert.equal(afterDel.editor.sectionId, undefined)
  assert.equal(afterDel.writer.pinOrder, 0)
  assert.equal(afterDel.editor.pinOrder, 1)

  // Promoting a pinned Bot to first Main Bot clears both sectionId and pinOrder
  await call('set-flags', { id: 'writer', sectionId: sec2.id })
  await call('set-main', { id: 'writer', main: true, primary: true })
  state = (await call('state', {})).value
  const promoted = state.bots.find(b => b.id === 'writer')
  assert.equal(promoted.sectionId, undefined)
  assert.equal(promoted.pinOrder, undefined)

  // Loading state.json drops invalid pinOrder AND drops section-local pinOrder when an orphan sectionId is removed
  const dirty = baseTeam()
  dirty.bots.chief.pinned = true
  dirty.bots.chief.pinOrder = 0
  dirty.bots.writer.pinned = false
  dirty.bots.writer.pinOrder = 1
  dirty.bots.editor.pinned = true
  dirty.bots.editor.sectionId = 'sec-missing'
  dirty.bots.editor.pinOrder = 0
  dirty.rooms.r1.pinned = true
  dirty.rooms.r1.pinOrder = 2
  const loaded = start(dirty)
  t.after(loaded.stop)
  const cleanState = (await loaded.call('state', {})).value
  assert.equal(cleanState.bots.find(b => b.id === 'chief').pinOrder, undefined)
  assert.equal(cleanState.bots.find(b => b.id === 'writer').pinOrder, undefined)
  assert.equal(cleanState.bots.find(b => b.id === 'editor').sectionId, undefined)
  assert.equal(cleanState.bots.find(b => b.id === 'editor').pinOrder, undefined)
  assert.equal(cleanState.rooms.find(r => r.id === 'r1').pinOrder, 2)
  const persisted = JSON.parse(readFileSync(join(loaded.home, 'state.json'), 'utf8'))
  assert.equal(persisted.bots.editor.pinOrder, undefined)
  assert.equal(persisted.bots.writer.pinOrder, undefined)
})

test('TeamSidebar drags section headers to reorder sections and pinned rows to reorder within or across sections', () => {
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const b1 = { id: 'b1', name: 'Pinned A', pinned: true, pinOrder: 0, createdAt: 2 }
  const b2 = { id: 'b2', name: 'Pinned B', pinned: true, pinOrder: 1, createdAt: 3 }
  const b3 = { id: 'b3', name: 'Unpinned C', createdAt: 4 }
  const r1 = { id: 'r1', name: 'Sec1 Pinned', pinned: true, pinOrder: 0, sectionId: 'sec-1', members: ['chief', 'b1'], createdAt: 5 }
  const r2 = { id: 'r2', name: 'Sec1 Pinned 2', pinned: true, pinOrder: 1, sectionId: 'sec-1', members: ['chief', 'b2'], createdAt: 6 }
  const sections = [
    { id: 'sec-1', name: 'One' },
    { id: 'sec-2', name: 'Two' },
    { id: 'sec-3', name: 'Three' },
  ]
  const makeRoster = (overrides = {}) => ({
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, b1, b2, b3],
    rooms: [r1, r2],
    agents: [],
    sections,
    byId: { chief, b1, b2, b3 },
    roomsById: { r1, r2 },
    agentsById: {},
    exchangeTurns: {},
    ready: true,
    ...overrides,
  })
  const calls = { sections: [], pins: [], flags: [] }
  const render = (roster) => {
    const actions = {
      openSession() {},
      openAgent() {},
      openAgentSession() {},
      newAgentSession() {},
      openMenu() {},
      closeMenu() {},
      reportError() {},
      saveSection() {},
      setFlags: (id, patch) => calls.flags.push([id, patch]),
      reorderSections: ids => calls.sections.push(ids),
      reorderPinned: payload => calls.pins.push(payload),
    }
    const tree = TeamSidebar({
      wide: true,
      actions,
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    const nodes = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { walk(node.type(node.props ?? {})); return }
      nodes.push(node)
      walk(node.props?.children)
    }
    walk(tree)
    return nodes
  }
  const dragEvent = (clientY, top = 0, height = 40) => ({
    clientY,
    dataTransfer: { setData() {}, effectAllowed: '', dropEffect: '' },
    currentTarget: { getBoundingClientRect: () => ({ top, height }) },
    preventDefault() {},
    stopPropagation() {},
  })

  const nodes = render(makeRoster())
  const secNodes = Object.fromEntries(nodes.filter(n => n.props?.['data-sec-id']).map(n => [n.props['data-sec-id'], n]))
  const secHeads = Object.fromEntries(
    Object.entries(secNodes).map(([id, secNode]) => {
      const found = []
      const walk = (n) => {
        if (Array.isArray(n)) { n.forEach(walk); return }
        if (!n || typeof n !== 'object') return
        if (n.props?.className === 'bt-sec-head') found.push(n)
        walk(n.props?.children)
      }
      walk(secNode)
      return [id, found[0]]
    }),
  )
  assert.equal(secHeads['sec-1'].props.draggable, true)

  // 1) Drag sec-3 onto top half of sec-1 -> ['sec-3', 'sec-1', 'sec-2']
  secHeads['sec-3'].props.onDragStart(dragEvent(10))
  secNodes['sec-1'].props.onDragOver(dragEvent(5, 0, 40))
  secNodes['sec-1'].props.onDrop(dragEvent(5, 0, 40))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.sections)), [['sec-3', 'sec-1', 'sec-2']])
  assert.equal(calls.flags.length, 0)

  // 2) Drag pinned b1 onto bottom half of pinned b2 in ungrouped -> intent payload with baseOrder
  const rowOf = id => nodes.find(n => n.props?.['data-bot-id'] === id || n.props?.['data-room-id'] === id)
  rowOf('b1').props.onDragStart(dragEvent(10))
  rowOf('b2').props.onDragOver(dragEvent(35, 0, 40))
  rowOf('b2').props.onDrop(dragEvent(35, 0, 40))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.pins[0])), { moveId: 'b1', targetId: 'b2', position: 'after', sectionId: null, baseOrder: ['b1', 'b2'] })

  // 3) Cross-section drag pinned b1 onto top half of pinned r2 inside sec-1 -> intent payload with target baseOrder
  rowOf('b1').props.onDragStart(dragEvent(10))
  rowOf('r2').props.onDragOver(dragEvent(5, 0, 40))
  rowOf('r2').props.onDrop(dragEvent(5, 0, 40))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.pins[1])), { moveId: 'b1', targetId: 'r2', position: 'before', sectionId: 'sec-1', baseOrder: ['r1', 'r2'] })

  // 3b) Keyboard Alt+ArrowDown on pinned row b1 and Alt+ArrowUp on section sec-2
  const keyEvent = key => ({ key, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} })
  rowOf('b1').props.onKeyDown(keyEvent('ArrowDown'))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.pins[2])), { moveId: 'b1', targetId: 'b2', position: 'after', sectionId: null, baseOrder: ['b1', 'b2'] })
  secHeads['sec-2'].props.onKeyDown(keyEvent('ArrowUp'))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.sections[1])), ['sec-2', 'sec-1', 'sec-3'])

  // 4) Dropping an entry onto its own section is a no-op; dropping onto another section updates sectionId
  rowOf('r1').props.onDragStart(dragEvent(10))
  secNodes['sec-1'].props.onDrop(dragEvent(20))
  assert.equal(calls.flags.length, 0)
  rowOf('b3').props.onDragStart(dragEvent(10))
  secNodes['sec-2'].props.onDrop(dragEvent(20))
  assert.deepEqual(JSON.parse(JSON.stringify(calls.flags)), [['b3', { sectionId: 'sec-2' }]])

  // 5) Read-only disables all dragging; with 0 sections only pinned rows (>=2) are draggable
  const roNodes = render(makeRoster({ readOnly: 'held' }))
  assert.equal(roNodes.some(n => n.props?.draggable === true), false)

  const noSecNodes = render(makeRoster({ sections: [], rooms: [] }))
  const noSecRow = id => noSecNodes.find(n => n.props?.['data-bot-id'] === id)
  assert.equal(noSecRow('b1').props.draggable, true)
  assert.equal(noSecRow('b2').props.draggable, true)
  assert.equal(noSecRow('b3').props.draggable, undefined)
})

test('concurrent pin-order/set-flags and section-order/section-delete never revert sibling moves or resurrect deleted sections, and first-time pin-order honors client activity baseOrder', async (t) => {
  const { call, stop, home, rt } = start(baseTeam())
  t.after(stop)

  const sec1 = (await call('section-save', { name: 'Left' })).value
  const sec2 = (await call('section-save', { name: 'Right' })).value

  // 1) First-time drag of unranked pinned items where displayed activity order (writer, editor)
  // differs from createdAt desc (editor: 3, writer: 2).
  await call('set-flags', { id: 'writer', pinned: true })
  await call('set-flags', { id: 'editor', pinned: true })
  const firstMove = await call('pin-order', {
    moveId: 'writer', targetId: 'editor', position: 'after', sectionId: null, baseOrder: ['writer', 'editor'],
  })
  assert.equal(firstMove.ok, true)
  let state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'editor').pinOrder, 0)
  assert.equal(state.bots.find(b => b.id === 'writer').pinOrder, 1)

  // 2) Concurrent pin-order in sec1 + set-flags moving peer editor from sec1 to sec2
  await call('set-flags', { id: 'r1', pinned: true, sectionId: sec1.id })
  await call('set-flags', { id: 'editor', pinned: true, sectionId: sec1.id })
  await call('set-flags', { id: 'writer', pinned: true, sectionId: sec1.id })
  const [pinRes, flagRes] = await Promise.all([
    call('pin-order', { moveId: 'writer', targetId: 'r1', position: 'before', sectionId: sec1.id }),
    call('set-flags', { id: 'editor', sectionId: sec2.id }),
  ])
  assert.equal(pinRes.ok, true)
  assert.equal(flagRes.ok, true)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, sec2.id)
  let disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.editor.sectionId, sec2.id)

  // 3) Concurrent section-order + section-delete never resurrects deleted sec2
  const [orderRes, delRes] = await Promise.all([
    call('section-order', { ids: [sec2.id, sec1.id] }),
    call('section-delete', { id: sec2.id }),
  ])
  assert.equal(orderRes.ok, true)
  assert.equal(delRes.ok, true)
  state = (await call('state', {})).value
  assert.deepEqual(state.sections.map(s => s.id), [sec1.id])
  disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(disk.sections.map(s => s.id), [sec1.id])

  // 4) Concurrent section-order + update-bot auto-creating a new section keeps the new section
  const sec3 = (await call('section-save', { name: 'Extra' })).value
  const [orderWithBot, botNewSec] = await Promise.all([
    call('section-order', { ids: [sec3.id, sec1.id] }),
    call('update-bot', { id: 'writer', section: 'FreshSection' }),
  ])
  assert.equal(orderWithBot.ok, true)
  assert.equal(botNewSec.ok, true)
  state = (await call('state', {})).value
  const freshSec = state.sections.find(s => s.name === 'FreshSection')
  assert.ok(freshSec, 'auto-created section must survive concurrent section-order')
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, freshSec.id)
  disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.ok(disk.sections.some(s => s.id === freshSec.id))

  // 5) Concurrent pin-order in sec1 (actually changing order: writer after r1) + update-bot moving pinned editor to sec3
  await call('set-flags', { id: 'writer', pinned: true, sectionId: sec1.id })
  await call('set-flags', { id: 'editor', pinned: true, sectionId: sec1.id })
  await call('set-flags', { id: 'r1', pinned: true, sectionId: sec1.id })
  await call('pin-order', { ids: ['writer', 'r1', 'editor'], sectionId: sec1.id })
  const [pinWithUpdate, moveWithUpdate] = await Promise.all([
    call('pin-order', { moveId: 'writer', targetId: 'r1', position: 'after', sectionId: sec1.id }),
    call('update-bot', { id: 'editor', sectionId: sec3.id }),
  ])
  assert.equal(pinWithUpdate.ok, true)
  assert.equal(moveWithUpdate.ok, true)
  state = (await call('state', {})).value
  assert.equal(state.rooms.find(r => r.id === 'r1').pinOrder, 0)
  assert.equal(state.bots.find(b => b.id === 'writer').pinOrder, 1)
  const movedEditor = state.bots.find(b => b.id === 'editor')
  assert.equal(movedEditor.sectionId, sec3.id)
  assert.equal(movedEditor.pinOrder, undefined, 'moved pinned bot in unranked sec3 must not receive sec1 pinOrder')
  disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.rooms.r1.pinOrder, 0)
  assert.equal(disk.bots.writer.pinOrder, 1)
  assert.equal(disk.bots.editor.sectionId, sec3.id)
  assert.equal(disk.bots.editor.pinOrder, undefined)

  // 6) Deleting room in deletingRooms must be ignored by pin-order (both as moveId and targetId)
  await call('set-flags', { id: 'r1', pinned: true, sectionId: sec1.id })
  await call('set-flags', { id: 'writer', pinned: true, sectionId: sec3.id })
  const prevRoomSection = rt.state.rooms.r1.sectionId
  const prevRoomPinOrder = rt.state.rooms.r1.pinOrder
  rt.deletingRooms.add('r1')
  try {
    const moveDeletingRes = await call('pin-order', { moveId: 'r1', targetId: 'writer', position: 'before', sectionId: sec3.id })
    assert.equal(moveDeletingRes.ok, true)
    assert.equal(rt.state.rooms.r1.sectionId, prevRoomSection, 'pin-order must not mutate sectionId of a deleting room')
    assert.equal(rt.state.rooms.r1.pinOrder, prevRoomPinOrder, 'pin-order must not mutate pinOrder of a deleting room')

    const targetDeletingRes = await call('pin-order', { moveId: 'writer', targetId: 'r1', position: 'after', sectionId: sec1.id })
    assert.equal(targetDeletingRes.ok, true)
    assert.equal(rt.state.bots.writer.sectionId, sec3.id, 'pin-order targeting a deleting room must be a no-op')
  } finally {
    rt.deletingRooms.delete('r1')
  }
  disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.rooms.r1.sectionId, prevRoomSection)
  assert.equal(disk.rooms.r1.pinOrder, prevRoomPinOrder)
  assert.equal(disk.bots.writer.sectionId, sec3.id)
})

test('ContextMenu collapses section moves into a secondary Move to section submenu for Bots, Rooms, and DSH Agents', async () => {
  const stateful = makeStatefulReact()
  const h = stateful.React.createElement
  const docListeners = new Map()
  const winListeners = new Map()
  const addL = map => (type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const remL = map => (type, fn) => map.get(type)?.delete(fn)
  const subMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: subMod,
    exports: subMod.exports,
    require: name => (name === 'react' ? stateful.React : name === 'react-dom' ? { createPortal: node => node } : {}),
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: addL(winListeners), removeEventListener: remL(winListeners) },
    document: { activeElement: null, body: {}, documentElement: { hasAttribute: () => false }, addEventListener: addL(docListeners), removeEventListener: remL(docListeners) },
    setTimeout,
    clearTimeout,
  })
  const { ContextMenu: StatefulMenu } = subMod.exports
  const pressEscape = () => {
    const event = { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    for (const fn of [...(docListeners.get('keydown') ?? [])]) fn(event)
    for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(event)
  }

  const walk = (node, pred, out = []) => {
    if (Array.isArray(node)) { node.forEach(child => walk(child, pred, out)); return out }
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    walk(node.children ?? node.props?.children, pred, out)
    return out
  }
  const labelOf = btn => walk(btn, n => n.props?.className === 'bt-menu-label')[0]?.children?.[0]

  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', createdAt: 2, sectionId: 'sec-1' }
  const room = { id: 'r1', name: 'Room', members: ['writer'], createdAt: 3 }
  const agent = { id: 'agent-1', name: 'DSH Agent', createdAt: 4, sectionId: 'sec-2' }
  const sections = [
    { id: 'sec-1', name: '产品设计', color: 'blue' },
    { id: 'sec-2', name: '研发工程', color: 'green' },
  ]
  const roster = {
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, writer],
    rooms: [room],
    sections,
    byId: { chief, writer },
    roomsById: { r1: room },
    agentsById: { 'agent-1': agent },
    exchangeTurns: {},
  }
  const calls = []
  const actions = {
    closeMenu: () => calls.push(['close']),
    setFlags: (id, patch) => calls.push(['flags', id, patch]),
    saveSection: async payload => { calls.push(['saveSection', payload]); return { id: 'sec-new' } },
    beginSectionRename: id => calls.push(['renameSection', id]),
    reportError: err => { throw err },
  }

  try {
    // 1) Bot menu with existing sections: main menu only has single "Move to section" trigger
    const botMenu = { kind: 'bot', id: 'writer', x: 100, y: 120 }
    let tree = stateful.render(h(StatefulMenu, { menu: botMenu, roster, actions }))
    let menus = walk(tree, n => n.type === 'div' && n.props?.role === 'menu')
    assert.equal(menus.length, 1, 'secondary popup stays closed until triggered')
    const mainLabels = walk(menus[0], n => n.type === 'button').map(labelOf)
    assert.ok(mainLabels.includes('Move to section'))
    assert.equal(mainLabels.includes('产品设计'), false, 'sections must not be listed flat in main menu')
    assert.equal(mainLabels.includes('Remove from section'), false)
    assert.equal(mainLabels.includes('Move to new section…'), false)

    // Hovering the trigger opens the sibling .bt-menu-sub popup
    const triggerBtn = walk(menus[0], n => n.type === 'button' && labelOf(n) === 'Move to section')[0]
    assert.equal(triggerBtn.props['aria-haspopup'], 'menu')
    assert.equal(triggerBtn.props['aria-expanded'], false)
    triggerBtn.props.onMouseEnter()

    tree = stateful.render(h(StatefulMenu, { menu: botMenu, roster, actions }))
    menus = walk(tree, n => n.type === 'div' && n.props?.role === 'menu')
    assert.equal(menus.length, 2, 'secondary popup renders as sibling role="menu"')
    const subMenu = menus[1]
    assert.match(subMenu.props.className, /\bbt-menu\b/)
    assert.match(subMenu.props.className, /\bbt-menu-sub\b/)
    const subBtns = walk(subMenu, n => n.type === 'button')
    assert.deepEqual(subBtns.map(labelOf), ['产品设计', '研发工程', 'Remove from section', 'Move to new section…'])
    assert.equal(subBtns[0].props['aria-checked'], true)
    assert.equal(subBtns[1].props['aria-checked'], false)

    // First Escape closes only the submenu; second Escape closes the main menu
    pressEscape()
    assert.deepEqual(calls, [], 'first Escape closes only submenu, not main menu')
    tree = stateful.render(h(StatefulMenu, { menu: botMenu, roster, actions }))
    assert.equal(walk(tree, n => n.type === 'div' && n.props?.role === 'menu').length, 1)
    pressEscape()
    assert.deepEqual(calls, [['close']], 'second Escape closes main menu')

    // Re-open submenu and click target section, Remove from section, and Move to new section…
    calls.length = 0
    walk(tree, n => n.type === 'button' && labelOf(n) === 'Move to section')[0].props.onMouseEnter()
    tree = stateful.render(h(StatefulMenu, { menu: botMenu, roster, actions }))
    const openSubBtns = walk(walk(tree, n => n.type === 'div' && n.props?.role === 'menu')[1], n => n.type === 'button')
    openSubBtns[1].props.onClick()
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['close'], ['flags', 'writer', { sectionId: 'sec-2' }]])

    calls.length = 0
    openSubBtns[2].props.onClick()
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['close'], ['flags', 'writer', { sectionId: null }]])

    calls.length = 0
    openSubBtns[3].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
      ['close'],
      ['saveSection', { items: ['writer'] }],
      ['renameSection', 'sec-new'],
    ])

    // 2) Ungrouped Room submenu omits "Remove from section"
    stateful.unmount()
    const roomMenu = { kind: 'room', id: 'r1', x: 100, y: 120 }
    tree = stateful.render(h(StatefulMenu, { menu: roomMenu, roster, actions }))
    const roomTrigger = walk(tree, n => n.type === 'button' && labelOf(n) === 'Move to section')[0]
    roomTrigger.props.onClick({ detail: 1 })
    tree = stateful.render(h(StatefulMenu, { menu: roomMenu, roster, actions }))
    const roomSubBtns = walk(walk(tree, n => n.type === 'div' && n.props?.role === 'menu')[1], n => n.type === 'button')
    assert.deepEqual(roomSubBtns.map(labelOf), ['产品设计', '研发工程', 'Move to new section…'])

    // 3) DSH Agent menu also collapses section moves into the secondary popup
    stateful.unmount()
    const agentMenu = { kind: 'agent', id: 'agent-1', x: 80, y: 80 }
    tree = stateful.render(h(StatefulMenu, { menu: agentMenu, roster, actions }))
    const agentTrigger = walk(tree, n => n.type === 'button' && labelOf(n) === 'Move to section')[0]
    assert.ok(agentTrigger, 'AgentMenu renders Move to section trigger')
    agentTrigger.props.onMouseEnter()
    tree = stateful.render(h(StatefulMenu, { menu: agentMenu, roster, actions }))
    const agentMenus = walk(tree, n => n.type === 'div' && n.props?.role === 'menu')
    assert.equal(agentMenus.length, 2)
    assert.deepEqual(walk(agentMenus[1], n => n.type === 'button').map(labelOf), ['产品设计', '研发工程', 'Remove from section', 'Move to new section…'])

    // 4) Zero sections renders direct 1-click "Move to new section…" in main menu without submenu
    stateful.unmount()
    const emptyRoster = { ...roster, sections: [], byId: { chief, writer: { ...writer, sectionId: undefined } } }
    const emptyTree = stateful.render(h(StatefulMenu, { menu: botMenu, roster: emptyRoster, actions }))
    const emptyLabels = walk(emptyTree, n => n.type === 'button').map(labelOf)
    assert.equal(emptyLabels.includes('Move to section'), false)
    assert.ok(emptyLabels.includes('Move to new section…'))

    // 5) When submenu flips to the left side near right viewport edge, ArrowRight closes it back to trigger
    stateful.unmount()
    const leftWinListeners = new Map()
    const leftDocListeners = new Map()
    const leftVpListeners = new Map()
    const leftDoc = { activeElement: null, body: {}, documentElement: { hasAttribute: () => false }, addEventListener: addL(leftDocListeners), removeEventListener: remL(leftDocListeners) }
    const leftMod = { exports: {} }
    const leftStateful = makeStatefulReact()
    const lh = leftStateful.React.createElement
    runInNewContext(outputFiles[0].text, {
      module: leftMod,
      exports: leftMod.exports,
      require: name => (name === 'react' ? leftStateful.React : name === 'react-dom' ? { createPortal: node => node } : {}),
      window: {
        innerWidth: 320,
        innerHeight: 800,
        visualViewport: { height: 800, offsetTop: 0, addEventListener: addL(leftVpListeners), removeEventListener: remL(leftVpListeners) },
        addEventListener: addL(leftWinListeners),
        removeEventListener: remL(leftWinListeners),
      },
      document: leftDoc,
      setTimeout,
      clearTimeout,
    })
    const { ContextMenu: LeftMenu } = leftMod.exports
    try {
      const rightEdgeMenu = { kind: 'bot', id: 'writer', x: 200, y: 120 }
      let lTree = leftStateful.render(lh(LeftMenu, { menu: rightEdgeMenu, roster, actions }))
      const lMenus = walk(lTree, n => n.type === 'div' && n.props?.role === 'menu')
      const lTrigger = walk(lMenus[0], n => n.type === 'button' && labelOf(n) === 'Move to section')[0]
      let triggerFocused = false
      const fakeTriggerEl = {
        getBoundingClientRect: () => ({ left: 120, right: 312, top: 150, bottom: 180, width: 192, height: 30 }),
        focus: () => { triggerFocused = true; leftDoc.activeElement = fakeTriggerEl },
      }
      lMenus[0].props.ref.current = { getBoundingClientRect: () => ({ left: 112, right: 312, top: 120, bottom: 320, width: 200, height: 200 }) }
      lTrigger.props.ref.current = fakeTriggerEl
      const sendKey = (key) => {
        const ev = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
        for (const fn of [...(leftWinListeners.get('keydown') ?? [])]) fn(ev)
        return ev
      }

      // Open via keyboard from the trigger: focus must wait until placement commits and submenu is visible
      leftDoc.activeElement = fakeTriggerEl
      let subFocusCount = 0
      const fakeSubItem = {
        focus: () => { subFocusCount += 1; leftDoc.activeElement = fakeSubItem },
      }
      const fakeSubEl = {
        getBoundingClientRect: () => ({ left: 0, right: 184, top: 0, bottom: 140, width: 184, height: 140 }),
        contains: el => el === fakeSubItem,
        querySelector: () => fakeSubItem,
      }
      sendKey('ArrowRight')
      lTree = leftStateful.render(lh(LeftMenu, { menu: rightEdgeMenu, roster, actions }))
      const lMenusOpen = walk(lTree, n => n.type === 'div' && n.props?.role === 'menu')
      assert.equal(lMenusOpen.length, 2)
      assert.equal(lMenusOpen[1].props.style.visibility, 'hidden', 'initial unplaced submenu starts hidden before measurement')
      assert.equal(subFocusCount, 0, 'must not focus submenu item while submenu is visibility: hidden')
      lMenusOpen[1].props.ref.current = fakeSubEl
      // Trigger visualViewport resize so useLayoutEffect measures populated refs and commits place state
      for (const fn of [...(leftVpListeners.get('resize') ?? [])]) fn()
      leftStateful.render(lh(LeftMenu, { menu: rightEdgeMenu, roster, actions }))
      lTree = leftStateful.render(lh(LeftMenu, { menu: rightEdgeMenu, roster, actions }))
      const lMenusPos = walk(lTree, n => n.type === 'div' && n.props?.role === 'menu')
      assert.equal(lMenusPos[1].props['data-side'], 'left', 'narrow right-edge viewport flips submenu to left side')
      assert.equal(lMenusPos[1].props.style.visibility, undefined, 'placed submenu is visible')
      assert.equal(subFocusCount, 1, 'keyboard open focuses first submenu item after placement makes it visible')
      assert.equal(leftDoc.activeElement, fakeSubItem)

      // From trigger while left-flipped submenu is open, ArrowLeft re-enters submenu
      leftDoc.activeElement = fakeTriggerEl
      sendKey('ArrowLeft')
      assert.equal(subFocusCount, 2, 'ArrowLeft from trigger enters already-open left-flipped submenu')
      assert.equal(leftDoc.activeElement, fakeSubItem)

      // Inside left-flipped submenu: ArrowLeft does not close; ArrowRight closes back to trigger
      sendKey('ArrowLeft')
      lTree = leftStateful.render(lh(LeftMenu, { menu: rightEdgeMenu, roster, actions }))
      assert.equal(walk(lTree, n => n.type === 'div' && n.props?.role === 'menu').length, 2, 'ArrowLeft must not close left-flipped submenu')
      sendKey('ArrowRight')
      lTree = leftStateful.render(lh(LeftMenu, { menu: rightEdgeMenu, roster, actions }))
      assert.equal(walk(lTree, n => n.type === 'div' && n.props?.role === 'menu').length, 1, 'ArrowRight closes left-flipped submenu')
      assert.equal(triggerFocused, true, 'closing left-flipped submenu restores focus to trigger')
      assert.equal(leftDoc.activeElement, fakeTriggerEl)
    } finally {
      leftStateful.unmount()
    }
  } finally {
    stateful.unmount()
  }
})

test('section header avoids accidental double-click rename, supports F2, and guards Escape+blur', () => {
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', sectionId: 'sec-1', createdAt: 2 }
  const roster = {
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, writer],
    rooms: [],
    agents: [],
    sections: [{ id: 'sec-1', name: 'RealAPIPricing', collapsed: true }],
    byId: { chief, writer },
    roomsById: {},
    agentsById: {},
    exchangeTurns: {},
    ready: true,
  }
  const renamed = []
  const saved = []
  let ended = 0
  const actions = {
    openSession: id => id,
    openAgent: id => id,
    openAgentSession: id => id,
    newAgentSession: id => id,
    openMenu() {},
    beginSectionRename: id => renamed.push(id),
    endSectionRename: () => { ended += 1 },
    saveSection: payload => { saved.push(payload); return Promise.resolve(payload) },
    reportError() {},
  }
  const render = (uiState) => TeamSidebar({
    wide: true,
    actions,
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {}, ...uiState }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }),
    useSessionStatus: pick => pick(new Map()),
    useSessionRetainInfo: (_id, pick) => pick({}),
    useActivity: pick => pick({}),
    useWork: pick => pick({}),
    useUpdate: () => ({}),
  })
  const findAll = (tree, pred) => {
    const out = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) {
        walk(node.type(node.props ?? {}))
        return
      }
      if (pred(node)) out.push(node)
      walk(node.props?.children)
    }
    walk(tree)
    return out
  }

  // Collapsed header: no double-click rename handler, F2 still starts rename.
  const head = findAll(render({}), n => n.type === 'button' && n.props?.className === 'bt-sec-head')[0]
  assert.ok(head)
  assert.equal(head.props.onDoubleClick, undefined, 'section header must not bind onDoubleClick to rename')
  let prevented = false
  let stopped = false
  head.props.onKeyDown({ key: 'F2', preventDefault: () => { prevented = true }, stopPropagation: () => { stopped = true } })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.deepEqual(renamed, ['sec-1'])

  // Escape followed by a trailing blur before unmount must not save the edited text.
  const input = findAll(render({ renameSection: 'sec-1' }), n => n.type === 'input')[0]
  assert.ok(input)
  input.props.ref.current = { value: 'Accidental Rename' }
  input.props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, preventDefault() {} })
  input.props.onBlur()
  assert.equal(ended, 1)
  assert.deepEqual(saved, [])

  // Rail mode renders exactly one [data-sec-id] node per section whether collapsed or expanded.
  for (const collapsed of [true, false]) {
    const railRoster = { ...roster, sections: [{ id: 'sec-1', name: 'RealAPIPricing', collapsed }] }
    const railTree = TeamSidebar({
      wide: false,
      actions,
      useRoster: pick => pick(railRoster),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useFrame: pick => pick({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0 }),
      useSidebarPref: pick => pick('rail'),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    const secNodes = findAll(railTree, n => n.props?.['data-sec-id'] === 'sec-1')
    assert.equal(secNodes.length, 1, `rail mode collapsed=${collapsed} must emit exactly one data-sec-id`)
  }
})

test('section expand/collapse CSS avoids overshoot, padding jumps, and sticky mouse focus actions', () => {
  const slideRule = `grid-template-rows ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing}`
  assert.ok(SIDEBAR_CSS.includes(`.bt-sec-body{display:grid;grid-template-rows:1fr;transition:${slideRule}}`))
  assert.ok(SIDEBAR_CSS.includes(`.bt-agent-sub{display:grid;grid-template-rows:0fr;transition:${slideRule}}`))
  assert.equal(SIDEBAR_CSS.includes('.bt-sec[data-collapsed=false] .bt-sec-body-in{padding-top:'), false)
  assert.equal(SIDEBAR_CSS.includes('.bt-agent-sub[data-open] .bt-agent-sub-in{padding-top:'), false)
  assert.ok(SIDEBAR_CSS.includes('.bt-sec-head-wrap:is(:hover,:has(:focus-visible)) .bt-sec-acts'))
  assert.ok(SIDEBAR_CSS.includes('.bt-sec-head-wrap:is(:hover,:has(:focus-visible)) .bt-sec-tail'))
  assert.equal(SIDEBAR_CSS.includes(':focus-within'), false)
  assert.equal(SIDEBAR_CSS.includes('bt-sec-count-hide'), false)
  assert.ok(SHELL_CSS.includes('.bt-list{position:relative;') && SHELL_CSS.includes('overscroll-behavior:contain'))
})

test('wide-mode section toggle does not run stale useListGlide WAAPI jumps, while reorders glide cleanly', async () => {
  let layoutEffects = []
  let refs = []
  let refCursor = 0
  let resizeCallback = null
  const statefulReact = {
    ...react,
    useRef: (initial) => {
      const idx = refCursor++
      if (idx >= refs.length) refs.push({ current: initial })
      return refs[idx]
    },
    useLayoutEffect: (fn, deps) => { layoutEffects.push({ fn, deps }) },
  }
  const mod2 = { exports: {} }
  const makeNode = (dataset, offsetTop, parent = null) => {
    const animations = []
    return {
      dataset,
      offsetTop,
      offsetParent: parent,
      closest: sel => (sel === '[data-sec-id]' && parent?.dataset?.secId ? parent : null),
      getAnimations: () => animations,
      animate: (frames, opts) => {
        const anim = { id: opts?.id, frames, opts, cancelled: false, cancel() { this.cancelled = true } }
        animations.push(anim)
        return anim
      },
      _animations: animations,
    }
  }
  const listNode = {
    children: [],
    _rows: [],
    querySelectorAll: () => listNode._rows,
    addEventListener() {},
    removeEventListener() {},
  }
  const secA = makeNode({ secId: 'sec-a' }, 400, listNode)
  const botA = makeNode({ botId: 'b1' }, 32, secA)
  const secB = makeNode({ secId: 'sec-b' }, 490, listNode)
  listNode._rows = [secA, botA, secB]
  listNode.children = [secA, secB]

  const fakeStyle = () => ({ id: '', dataset: {}, textContent: '', sheet: { cssRules: [{ style: { setProperty() {}, removeProperty() {} } }] }, setAttribute() {}, remove() {} })
  runInNewContext(outputFiles[0].text, {
    module: mod2,
    exports: mod2.exports,
    require: name => (name === 'react' ? statefulReact : name === 'react-dom' ? { createPortal: node => node } : {}),
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: {
      body: {},
      head: { appendChild() {}, querySelector: () => null },
      documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} },
      createElement: () => fakeStyle(),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    },
    ResizeObserver: class {
      constructor(cb) { resizeCallback = cb }
      observe() {}
      disconnect() {}
    },
  })

  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const b1 = { id: 'b1', name: 'Bot 1', sectionId: 'sec-a', createdAt: 2 }
  const b2 = { id: 'b2', name: 'Bot 2', sectionId: 'sec-b', createdAt: 3 }
  const actions = {
    openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id,
    openMenu() {}, reportError() {},
  }
  const prevDeps = new Map()
  const cleanups = new Map()
  const renderSidebar = (sections) => {
    refCursor = 0
    layoutEffects = []
    const roster = {
      mainBotId: 'chief', mainBotIds: ['chief'],
      bots: [chief, b1, b2], rooms: [], agents: [], sections,
      byId: { chief, b1, b2 }, roomsById: {}, agentsById: {}, exchangeTurns: {}, ready: true,
    }
    const tree = mod2.exports.TeamSidebar({
      wide: true, actions,
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    // Bind listRef on the rendered .bt-list div
    const bindList = (node) => {
      if (Array.isArray(node)) { node.forEach(bindList); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { bindList(node.type(node.props ?? {})); return }
      if (node.props?.className === 'bt-list' && node.props.ref) node.props.ref.current = listNode
      bindList(node.props?.children)
    }
    bindList(tree)
    layoutEffects.forEach((eff, i) => {
      const prev = prevDeps.get(i)
      const changed = !prev || !eff.deps || prev.length !== eff.deps.length || eff.deps.some((d, j) => !Object.is(d, prev[j]))
      if (changed) {
        cleanups.get(i)?.()
        const cleanup = eff.fn()
        if (typeof cleanup === 'function') cleanups.set(i, cleanup)
        prevDeps.set(i, eff.deps)
      }
    })
  }

  // 1. Initial mount captures baseline without animating
  renderSidebar([{ id: 'sec-a', name: 'A', collapsed: false }, { id: 'sec-b', name: 'B', collapsed: true }])
  assert.equal(secA._animations.length, 0)
  assert.equal(secB._animations.length, 0)

  // 2. Simulate DSH Agent expanding above (+140px) — ResizeObserver updates baseline
  secA.offsetTop = 540
  secB.offsetTop = 630
  resizeCallback?.()

  // 3. Toggling sec-b collapsed -> expanded in wide mode must NOT trigger useListGlide
  renderSidebar([{ id: 'sec-a', name: 'A', collapsed: false }, { id: 'sec-b', name: 'B', collapsed: false }])
  assert.equal(secA._animations.length, 0, 'section fold toggle must not trigger WAAPI jump on secA')
  assert.equal(secB._animations.length, 0, 'section fold toggle must not trigger WAAPI jump on secB')
  assert.equal(botA._animations.length, 0, 'section fold toggle must not trigger WAAPI jump on child bot')

  // 4. Reordering sections (sec-b moves above sec-a) glides sec-a and sec-b once without double-translating botA
  secB.offsetTop = 540
  secA.offsetTop = 630
  renderSidebar([{ id: 'sec-b', name: 'B', collapsed: false }, { id: 'sec-a', name: 'A', collapsed: false }])
  assert.equal(secA._animations.length, 1)
  assert.equal(secA._animations[0].frames[0].transform, 'translateY(-90px)')
  assert.equal(secB._animations.length, 1)
  assert.equal(secB._animations[0].frames[0].transform, 'translateY(90px)')
  assert.equal(botA._animations.length, 0, 'child row inside a gliding section must not double-translate')
})

// --- delete_section / deleteEmptySection: Main-Bot cleanup of empty sidebar sections ---

const sectionMainExec = { agent: { id: 'chief', session: { id: 'chief' } } }
const sectionWorkerExec = { agent: { id: 'writer', session: { id: 'writer' } } }

test('delete_section removes an empty section, refuses a non-empty one without moving entries, and answers a stale id without faking success', async (t) => {
  const { call, tool, stop, home } = start(baseTeam())
  t.after(stop)
  const empty = (await call('section-save', { name: 'Empty Bin' })).value
  const busy = (await call('section-save', { name: 'Busy Lane', items: ['writer'] })).value

  // A non-Main caller is refused up front.
  assert.equal(
    await tool('delete_section').execute({ section_id: empty.id }, sectionWorkerExec),
    'Only a Main Bot can delete sidebar sections.',
  )

  // A non-empty section is refused with its entry count, and its entries stay put.
  const refused = await tool('delete_section').execute({ section_id: busy.id }, sectionMainExec)
  assert.match(refused, /Not deleted: section \[.*\] still has 1 entry\./)
  let state = (await call('state', {})).value
  assert.ok(state.sections.find(s => s.id === busy.id), 'non-empty section must survive')
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, busy.id, 'delete_section must never move entries out')

  // An empty section is removed and the change is persisted.
  const removed = await tool('delete_section').execute({ section_id: empty.id }, sectionMainExec)
  assert.match(removed, /Deleted empty sidebar section "Empty Bin" \[.*\]\./)
  state = (await call('state', {})).value
  assert.equal(state.sections.find(s => s.id === empty.id), undefined)
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal((disk.sections ?? []).find(s => s.id === empty.id), undefined)

  // Unknown and already-deleted ids get a plain retry hint and change nothing.
  assert.match(await tool('delete_section').execute({ section_id: 'sec-missing' }, sectionMainExec), /Unknown section id\. Call list_bots again/)
  assert.match(await tool('delete_section').execute({ section_id: empty.id }, sectionMainExec), /Unknown section id\. Call list_bots again/)
  state = (await call('state', {})).value
  assert.deepEqual(state.sections.map(s => s.id), [busy.id])
})

test('delete_section counts hidden, private, and DSH Agent entries as occupying the section', async (t) => {
  const saved = baseTeam()
  saved.sections = [{ id: 'sec-mix', name: 'Mixed' }]
  saved.bots.writer.sectionId = 'sec-mix'
  saved.bots.writer.hidden = true
  saved.bots.editor.sectionId = 'sec-mix'
  saved.bots.editor.private = true
  saved.agents = { 'agent-1': { id: 'agent-1', name: 'Scout Agent', sectionId: 'sec-mix', createdAt: 9 } }
  const { call, tool, stop } = start(saved)
  t.after(stop)
  const out = await tool('delete_section').execute({ section_id: 'sec-mix' }, sectionMainExec)
  assert.match(out, /Not deleted: section \[sec-mix\] still has 3 entries\./)
  assert.ok((await call('state', {})).value.sections.find(s => s.id === 'sec-mix'))
})

test('delete_section keeps counting a group chat whose deletion is still pending', async (t) => {
  const { call, tool, stop, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Pending Lane' })).value
  await call('set-flags', { id: 'r1', sectionId: sec.id })
  rt.deletingRooms.add('r1')
  try {
    const out = await tool('delete_section').execute({ section_id: sec.id }, sectionMainExec)
    assert.match(out, /Not deleted: section .* still has 1 entry\./)
    assert.ok((await call('state', {})).value.sections.find(s => s.id === sec.id))
  } finally {
    rt.deletingRooms.delete('r1')
  }
})

test('deleteEmptySection treats an explicit undefined actorId as unauthorized, never as an internal host caller', async (t) => {
  const { call, stop, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Explicit Undefined' })).value
  await assert.rejects(rt.deleteEmptySection(sec.id, { actorId: undefined }), err => err.code === 'SECTION_FORBIDDEN')
  assert.ok((await call('state', {})).value.sections.find(s => s.id === sec.id), 'forbidden delete must leave the section in place')
})

test('deleteEmptySection answers forbidden before revealing whether a section exists or is occupied', async (t) => {
  const { call, stop, rt } = start(baseTeam())
  t.after(stop)
  const busy = (await call('section-save', { name: 'Occupied Secrets', items: ['writer'] })).value
  for (const actorId of ['writer', undefined]) {
    await assert.rejects(rt.deleteEmptySection('sec-missing', { actorId }), err => err.code === 'SECTION_FORBIDDEN')
    await assert.rejects(rt.deleteEmptySection(busy.id, { actorId }), err => err.code === 'SECTION_FORBIDDEN')
  }
  assert.ok((await call('state', {})).value.sections.find(s => s.id === busy.id), 'forbidden delete must leave the occupied section in place')
})

test('delete_section re-checks Main Bot rights inside the save transaction', async (t) => {
  const { call, tool, stop, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Guarded Lane' })).value

  // The host path refuses a non-Main actor even though the section is empty.
  await assert.rejects(rt.deleteEmptySection(sec.id, { actorId: 'writer' }), err => err.code === 'SECTION_FORBIDDEN')

  // A role revoked while the write waits must not carry a stale grant through.
  const realSave = rt.save
  let flipped = false
  rt.save = async (options) => {
    if (!flipped) { flipped = true; rt.state.mainBotIds = ['writer'] }
    return realSave(options)
  }
  const res = await tool('delete_section').execute({ section_id: sec.id }, sectionMainExec)
  rt.save = realSave
  rt.state.mainBotIds = ['chief']
  assert.equal(res, 'Only a Main Bot can delete sidebar sections.')
  assert.ok((await call('state', {})).value.sections.find(s => s.id === sec.id), 'reverted after the right loss')
})

test('delete_section rolls back when the save fails, leaving the section in place', async (t) => {
  const { call, tool, stop, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Fragile Lane' })).value
  const realSave = rt.save
  rt.save = async () => { throw new Error('disk full') }
  await assert.rejects(tool('delete_section').execute({ section_id: sec.id }, sectionMainExec), /disk full/)
  rt.save = realSave
  assert.ok((await call('state', {})).value.sections.find(s => s.id === sec.id), 'failed save must not remove the section')
})

test('delete_section refuses when an entry arrives between the precheck and the commit', async (t) => {
  const { call, tool, stop, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Racy Lane' })).value
  const realSave = rt.save
  let injected = false
  rt.save = async (options) => {
    if (!injected) { injected = true; rt.state.bots.writer.sectionId = sec.id }
    return realSave(options)
  }
  const res = await tool('delete_section').execute({ section_id: sec.id }, sectionMainExec)
  rt.save = realSave
  assert.match(res, /Not deleted: section .* still has 1 entry\./)
  const state = (await call('state', {})).value
  assert.ok(state.sections.find(s => s.id === sec.id), 'section survives the race')
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec.id)
})

test('delete_section on an empty section leaves sibling sections and unrelated pin order untouched', async (t) => {
  const { call, tool, stop } = start(baseTeam())
  t.after(stop)
  const a = (await call('section-save', { name: 'Alpha' })).value
  const b = (await call('section-save', { name: 'Beta' })).value
  const c = (await call('section-save', { name: 'Gamma' })).value
  await call('set-flags', { id: 'writer', pinned: true, sectionId: b.id })
  await call('pin-order', { ids: ['writer'], sectionId: b.id })
  const before = (await call('state', {})).value
  const writerPin = before.bots.find(x => x.id === 'writer').pinOrder
  await tool('delete_section').execute({ section_id: a.id }, sectionMainExec)
  const after = (await call('state', {})).value
  assert.deepEqual(after.sections.map(s => s.id), [b.id, c.id])
  assert.equal(after.bots.find(x => x.id === 'writer').pinOrder, writerPin)
  assert.equal(after.bots.find(x => x.id === 'writer').sectionId, b.id)
})

// The three tests below still call the real `store` transaction: they only wrap
// rt.save so a condition can be injected after `stage()` has applied the deletion
// (and the snapshot was taken) and before the write commits. Replacing rt.save
// outright would skip stage/revert/beforeCommit/rename entirely.

test('delete_section is refused at beforeCommit when Main Bot rights are revoked after staging, and rolls back', async (t) => {
  const { call, tool, stop, home, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Downgrade Window' })).value
  const realSave = rt.save
  rt.save = options => realSave({
    ...options,
    stage: () => {
      const revert = options.stage()
      // Rights are revoked after the staged delete and its snapshot, so only the
      // transaction's own beforeCommit re-check can catch it.
      rt.state.mainBotIds = ['writer']
      return revert
    },
  })
  let result
  try {
    result = await tool('delete_section').execute({ section_id: sec.id }, sectionMainExec)
  } finally {
    rt.save = realSave
    rt.state.mainBotIds = ['chief']
  }
  assert.equal(result, 'Only a Main Bot can delete sidebar sections.')
  const state = (await call('state', {})).value
  assert.ok(state.sections.find(s => s.id === sec.id), 'memory keeps the section after the refused commit')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.ok((disk.sections ?? []).find(s => s.id === sec.id), 'disk never lost the section')
})

test('delete_section is refused at beforeCommit when an entry moves in after staging, keeping member and section', async (t) => {
  const { call, tool, stop, home, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Move-In Window' })).value
  const realSave = rt.save
  rt.save = options => realSave({
    ...options,
    stage: () => {
      const revert = options.stage()
      // A concurrent move lands after the staged delete and its snapshot, so the
      // beforeCommit emptiness re-check is what has to stop the delete.
      rt.state.bots.writer.sectionId = sec.id
      return revert
    },
  })
  let result
  try {
    result = await tool('delete_section').execute({ section_id: sec.id }, sectionMainExec)
  } finally {
    rt.save = realSave
  }
  assert.match(result, /Not deleted: section .* still has 1 entry\./)
  const state = (await call('state', {})).value
  assert.ok(state.sections.find(s => s.id === sec.id), 'section survives the race')
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec.id, 'the moved-in member keeps its section')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.ok((disk.sections ?? []).find(s => s.id === sec.id), 'disk never lost the section')
})

test('delete_section rolls back when the commit fails after the temp file is written', async (t) => {
  const { call, tool, stop, home, rt } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'Temp Written' })).value
  const realSave = rt.save
  let beforeCommitCalls = 0
  rt.save = options => realSave({
    ...options,
    beforeCommit: () => {
      options.beforeCommit?.()
      beforeCommitCalls += 1
      // The first pass runs before the temp write; the second runs after it, at commit.
      if (beforeCommitCalls === 2) throw new Error('disk commit failed')
    },
  })
  await assert.rejects(tool('delete_section').execute({ section_id: sec.id }, sectionMainExec), /disk commit failed/)
  rt.save = realSave
  assert.equal(beforeCommitCalls, 2, 'the failure must land after the temp write, not before it')
  const state = (await call('state', {})).value
  assert.ok(state.sections.find(s => s.id === sec.id), 'memory keeps the section after the aborted commit')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.ok((disk.sections ?? []).find(s => s.id === sec.id), 'disk keeps the section after the aborted commit')
  assert.equal((disk.sections ?? []).length, state.sections.length, 'memory and disk agree')
})
