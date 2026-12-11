import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/client/bot-settings.js'; export { applyFolderOp } from './src/client/folder-menu.js'; export { registerShape } from './src/client/themes.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
  useRef: current => ({ current }), useId: () => 'id', Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, setTimeout, clearTimeout,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { AvatarEditor, BotSettingsForm, CharacterGrid, InlineText, applyFolderOp, deleteConsequences, registerShape } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}
function settings(bot, { main = false, rooms = [] } = {}) {
  const roster = { mainBotIds: main ? [bot.id] : [], mainBotId: main ? bot.id : null, rooms, models: [], memory: false }
  return walk(BotSettingsForm({ bot, roster, actions: {}, run: fn => fn }))
}
const bot = { id: 'b', name: 'Writer', role: 'Writer', instructions: '', capabilities: [] }

test('the primary Main Bot keeps its name and avatar editing controls', () => {
  const writes = []
  const chief = { ...bot, id: 'chief', name: 'Chief' }
  const roster = { mainBotId: chief.id, mainBotIds: [chief.id], rooms: [], models: [] }
  const actions = { updateBot: (id, patch) => writes.push([id, patch]) }
  const nodes = walk(BotSettingsForm({ bot: chief, roster, actions, run: value => value }))
  nodes.find(node => node.type === InlineText && node.props.label === 'Name').props.onSave('Captain')
  assert.equal(nodes.some(node => node.props?.['aria-label'] === 'Edit Bot avatar'), true)
  assert.equal(JSON.stringify(writes), JSON.stringify([['chief', { name: 'Captain' }]]))
  assert.equal(roster.mainBotId, chief.id)
})

test('group photo reset and removal only clear the group avatar', () => {
  const writes = []
  const actions = { updateRoom: (id, patch) => writes.push([id, patch]) }
  const room = { id: 'room', avatar: { image: 'data:image/png;base64,AA==' } }
  const nodes = walk(AvatarEditor({ room, actions, run: value => value, onClose() {} }))
  assert.equal(nodes.filter(node => node.props?.role === 'tab').length, 2)
  nodes.find(node => node.props?.className === 'bt-avedit-tab bt-avedit-reset').props.onClick()
  nodes.find(node => node.props?.children?.includes('Remove photo')).props.onClick()
  assert.equal(JSON.stringify(writes), JSON.stringify([['room', { avatar: null }], ['room', { avatar: null }]]))
})

test('the group library selection writes an image without Bot-only fields', () => {
  const real = react.useState
  let first = true
  react.useState = initial => [first ? (first = false, 'library') : initial, () => {}]
  const writes = []
  try {
    const nodes = walk(AvatarEditor({ room: { id: 'room' }, actions: { updateRoom: (id, patch) => writes.push([id, patch]) }, run: value => value, onClose() {} }))
    nodes.find(node => node.props?.onPick).props.onPick({ image: 'data:image/png;base64,AA==' })
    assert.equal(JSON.stringify(writes), JSON.stringify([['room', { avatar: { image: 'data:image/png;base64,AA==' } }]]))
  } finally { react.useState = real }
})

test('the Private switch is enabled only for a state the host accepts', () => {
  const noFolder = settings(bot).find(node => node.props?.label === 'Private')
  assert.equal(noFolder.props.disabled, true)
  assert.equal(noFolder.props.hint, 'Choose a working folder of its own first.')

  const grouped = settings({ ...bot, workDir: '/work' }, { rooms: [{ id: 'r', members: ['b'] }] }).find(node => node.props?.label === 'Private')
  assert.equal(grouped.props.disabled, true)
  assert.equal(grouped.props.hint, 'Leave its group chats before making it private.')

  const main = settings({ ...bot, workDir: '/work' }, { main: true }).find(node => node.props?.label === 'Private')
  assert.equal(main.props.disabled, true)
  assert.equal(main.props.hint, 'A Main Bot cannot be private.')

  const allowed = settings({ ...bot, workDir: '/work' }).find(node => node.props?.label === 'Private')
  assert.equal(allowed.props.disabled, false)
  assert.equal(allowed.props.on, false)
})

test('a private Bot can always turn privacy off, and cannot become Main or be duplicated', () => {
  const tree = settings({ ...bot, workDir: '/work', private: true })
  const privacy = tree.find(node => node.props?.label === 'Private')
  assert.equal(privacy.props.on, true)
  assert.equal(privacy.props.disabled, false)
  assert.equal(tree.find(node => node.props?.label === 'Main Bot').props.disabled, true)
  assert.equal(tree.some(node => node.props?.onClick && node.props.className === 'bt-set-row bt-bs-row' && JSON.stringify(node).includes('Duplicate')), false)
})

test('RunModeCard keeps Built-in engine row in global Settings while omitting redundant engine label in the right drawer', () => {
  // Global Settings modal (default drawer=false): preserves origin/dev Built-in engine / CLI label and row structure.
  const globalTree = settings(bot)
  const globalCard = globalTree.find(node => typeof node.type === 'function' && node.type.name === 'RunModeCard')
  assert.ok(globalCard, 'BotSettingsForm mounts RunModeCard')
  assert.equal(globalCard.props.drawer, false)
  const globalRendered = walk(globalCard.type(globalCard.props))
  const globalText = JSON.stringify(globalRendered)
  assert.match(globalText, /"title":"Model"/)
  assert.match(globalText, /Built-in engine/)
  assert.equal(globalRendered.some(node => node.props?.className === 'bt-bs-label'), true, 'global RunModeCard keeps original row label')
  assert.equal(globalRendered.some(node => typeof node.props?.className === 'string' && node.props.className.includes('bt-runmode-drawer')), false, 'global RunModeCard stays free of drawer-only classes')
  assert.match(globalText, /"allowEngineSwitch":true/)
  assert.doesNotMatch(globalText, /Answers with a model served by DS Bot/)
  assert.doesNotMatch(globalText, /Answers through this CLI/)

  // Bot right details drawer (drawer=true): omits redundant Built-in engine / duplicate CLI row label.
  const drawerTree = walk(BotSettingsForm({
    bot,
    roster: { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false },
    actions: {},
    run: fn => fn,
    drawer: true,
  }))
  const drawerCard = drawerTree.find(node => typeof node.type === 'function' && node.type.name === 'RunModeCard')
  assert.ok(drawerCard, 'drawer BotSettingsForm mounts RunModeCard')
  assert.equal(drawerCard.props.drawer, true)
  const drawerRendered = walk(drawerCard.type(drawerCard.props))
  const drawerText = JSON.stringify(drawerRendered)
  assert.match(drawerText, /"title":"Model"/)
  assert.doesNotMatch(drawerText, /Built-in engine/)
  assert.equal(drawerRendered.some(node => node.props?.className === 'bt-bs-label'), false, 'drawer RunModeCard omits redundant row label')
  assert.equal(drawerRendered.some(node => typeof node.props?.className === 'string' && node.props.className.includes('bt-runmode-drawer-row')), true, 'drawer RunModeCard uses drawer-scoped full-width row')

  const cliBot = { ...bot, model: 'local-claude-code/default', engine: 'local-claude-code' }
  const cliDrawerTree = walk(BotSettingsForm({
    bot: cliBot,
    roster: {
      mainBotIds: [], mainBotId: null, rooms: [], memory: false,
      models: [{ ref: 'local-claude-code/default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' }],
    },
    actions: {},
    run: fn => fn,
    drawer: true,
  }))
  const cliDrawerCard = cliDrawerTree.find(node => typeof node.type === 'function' && node.type.name === 'RunModeCard')
  const cliDrawerRendered = walk(cliDrawerCard.type(cliDrawerCard.props))
  assert.equal(cliDrawerRendered.some(node => node.props?.className === 'bt-bs-label'), false, 'drawer CLI RunModeCard omits duplicate CLI row label')
})

test('working folder uses a fixed-height staged multi-select picker without layout-shifting chips', async () => {
  const saved = []
  const actions = { updateBot: (id, patch) => { saved.push([id, patch]); return true } }
  const roster = { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false }
  const tree = walk(BotSettingsForm({ bot: { ...bot, workDir: '/work', extraDirs: ['/site', '/api'] }, roster, actions, run: fn => fn }))
  const picker = tree.find(node => node.props?.workDir === '/work' && typeof node.props.onChange === 'function')
  assert.ok(picker, 'BotSettingsForm renders unified WorkingFolders picker')
  assert.equal(picker.props.multiple, true)

  const rows = walk(picker.type(picker.props))
  // No chip list rendered underneath the trigger so toggling folders never shifts surrounding rows.
  assert.equal(rows.some(node => node.props?.className === 'bt-folder-chips'), false)
  const menu = rows.find(node => node.props?.multiple === true && typeof node.props.onCommit === 'function')
  assert.ok(menu, 'WorkingFolders wires FolderMenu with atomic onCommit')

  // Verify applyFolderOp semantics for staged multi-select (Team workspace toggle, add, promote, collapse).
  const plain = value => JSON.parse(JSON.stringify(value))
  let sel = { workDir: '', extraDirs: [] }
  sel = applyFolderOp(sel, { type: 'toggle', path: '/web', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '', extraDirs: ['/web'] }, 'adding a folder while on Team workspace keeps Team workspace selected')
  sel = applyFolderOp(sel, { type: 'toggleDefault', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/web', extraDirs: [] }, 'unchecking Team workspace promotes the first extra folder')
  sel = applyFolderOp(sel, { type: 'toggleDefault', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/web', extraDirs: ['/team'] }, 'checking Team workspace on a Bot with an explicit primary adds Team workspace as an extra without changing workDir')
  sel = applyFolderOp(sel, { type: 'toggleDefault', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/web', extraDirs: [] }, 'unchecking Team workspace when it is an extra removes it without changing workDir')
  sel = applyFolderOp(sel, { type: 'addMany', paths: ['/team', '/api', '/docs', '/web'], teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/web', extraDirs: ['/team', '/api', '/docs'] }, 'addMany keeps explicit primary workDir intact when Team workspace is included')
  sel = applyFolderOp(sel, { type: 'toggle', path: '/web', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '', extraDirs: ['/api', '/docs'] }, 'unchecking explicit primary when Team workspace is next promotes Team workspace back to default')
  sel = applyFolderOp(sel, { type: 'toggle', path: '/team', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/api', extraDirs: ['/docs'] })
  sel = applyFolderOp(sel, { type: 'toggle', path: '/api', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/docs', extraDirs: [] })
  sel = applyFolderOp(sel, { type: 'collapseSingle', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '/docs', extraDirs: [] })
  sel = applyFolderOp(sel, { type: 'pickSingle', path: '/team', teamPath: '/team' })
  assert.deepEqual(plain(sel), { workDir: '', extraDirs: [] })
  // Group mode (`teamPath: ''`) still toggles "Each Bot's own folder" by switching primary to ''.
  assert.deepEqual(plain(applyFolderOp({ workDir: '/web', extraDirs: [] }, { type: 'toggleDefault', teamPath: '' })), { workDir: '', extraDirs: ['/web'] })

  await Promise.all([
    menu.props.onCommit({ workDir: '/work', extraDirs: ['/api', '/docs'] }),
    menu.props.onCommit({ workDir: '/solo', extraDirs: [] }),
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [
    ['b', { workDir: '/work', extraDirs: ['/api', '/docs'] }],
    ['b', { workDir: '/solo', extraDirs: [] }],
  ])

  // Optimistic updates serialize commits, roll back on false/rejection, and clear when server state arrives early.
  const cells = []
  let slot = 0
  const realHooks = { useState: react.useState, useRef: react.useRef }
  react.useState = initial => { const mine = slot++; cells[mine] ??= { value: typeof initial === 'function' ? initial() : initial }; return [cells[mine].value, next => { cells[mine].value = typeof next === 'function' ? next(cells[mine].value) : next }] }
  react.useRef = initial => { const mine = slot++; cells[mine] ??= { value: { current: initial } }; return cells[mine].value }
  try {
    const writes = []
    let releaseFirst
    const onChange = (next) => {
      writes.push({ workDir: next.workDir, extraDirs: [...next.extraDirs] })
      if (writes.length === 1) return new Promise((resolve) => { releaseFirst = () => resolve(false) })
      return Promise.resolve(true)
    }
    const renderPicker = (workDir, extraDirs = []) => {
      slot = 0
      return walk(picker.type({ workDir, extraDirs, multiple: true, actions: {}, run: fn => fn, onChange }))
    }
    const menu1 = renderPicker(undefined, []).find(node => node.props?.multiple === true && typeof node.props.onCommit === 'function')
    const p1 = menu1.props.onCommit({ workDir: '/bad', extraDirs: [] })
    const p2 = menu1.props.onCommit({ workDir: '/good', extraDirs: ['/api'] })
    const duringFlight = renderPicker(undefined, []).find(node => node.props?.multiple === true && typeof node.props.onCommit === 'function')
    assert.equal(duringFlight.props.value, '/good')
    assert.deepEqual(JSON.parse(JSON.stringify(duringFlight.props.extraDirs)), ['/api'])
    await Promise.resolve()
    // Simulate SSE delivering normalized server state while commit is still in flight.
    renderPicker('/good', ['/api'])
    releaseFirst()
    assert.equal(await p1, false)
    assert.equal(await p2, true)
    // Optimistic state cleared cleanly so subsequent server changes are never masked.
    const afterExternal = renderPicker('/other', []).find(node => node.props?.multiple === true && typeof node.props.onCommit === 'function')
    assert.equal(afterExternal.props.value, '/other')
    assert.deepEqual(JSON.parse(JSON.stringify(afterExternal.props.extraDirs)), [])
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
      { workDir: '/bad', extraDirs: [] },
      { workDir: '/good', extraDirs: ['/api'] },
    ])
  } finally {
    Object.assign(react, realHooks)
  }

  // A Bot with extra folders clears them before it becomes private.
  const privacy = tree.find(node => node.props?.label === 'Private')
  assert.equal(privacy.props.disabled, true)
  assert.equal(privacy.props.hint, 'Remove its extra folders first.')
  // A local agent Bot also uses multi-select WorkingFolders.
  const local = settings({ ...bot, workDir: '/work', engine: 'local-codex', extraDirs: ['/site'] })
  assert.equal(local.some(node => node.props?.workDir === '/work' && node.props?.multiple === true), true)
  // A private Bot stays single-select.
  const closed = settings({ ...bot, workDir: '/work', private: true })
  assert.equal(closed.some(node => node.props?.workDir === '/work' && node.props?.multiple === false), true)
})

const named = (tree, name) => tree.find(node => typeof node.type === 'function' && node.type.name === name)

test('the settings form shows a Connectors card with one switch per ready connector', () => {
  const calls = []
  const actions = { connectorSet: (id, patch) => { calls.push([id, patch]); return 'sent' } }
  const connectors = { connectors: [{ id: 'gh', name: 'GitHub', state: 'ready', offFor: ['other'] }, { id: 'slack', name: 'Slack', state: 'error' }] }
  const roster = { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false, connectors }
  const card = named(walk(BotSettingsForm({ bot, roster, actions, run: value => value })), 'BotConnectors')
  assert.ok(card, 'BotSettingsForm mounts BotConnectors')
  const rendered = walk(card.type(card.props))
  assert.equal(rendered[0].props.title, 'Connectors')
  const rows = rendered.filter(node => node.props?.label !== undefined && typeof node.props.onChange === 'function' && node.props.hint === undefined && node.type.name === 'SwitchRow')
  assert.deepEqual(rows.map(row => [row.props.label, row.props.on, row.props.disabled]), [['GitHub', true, false]])
  rows[0].props.onChange(false)
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['gh', { offFor: ['other', 'b'] }]])
  const empty = named(walk(BotSettingsForm({ bot, roster: { ...roster, connectors: { connectors: [connectors.connectors[1]] } }, actions, run: fn => fn })), 'BotConnectors')
  assert.equal(empty.type(empty.props), null)
})

test('a read-only roster disables the connector switches', () => {
  const calls = []
  const actions = { connectorSet: (id, patch) => calls.push([id, patch]), updateBot: () => {} }
  const roster = { readOnly: true, mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false, connectors: { connectors: [{ id: 'gh', name: 'GitHub', state: 'ready' }] } }
  const tree = walk(BotSettingsForm({ bot, roster, actions, run: fn => fn }))
  assert.equal(named(tree, 'PermissionPicker'), undefined, 'the form leaves permissions to the drawer')
  const card = named(tree, 'BotConnectors')
  const row = walk(card.type(card.props)).find(node => node.props?.label === 'GitHub')
  assert.equal(row.props.disabled, true)
  row.props.onChange(false)
  assert.equal(calls.length, 0)
})

test('local CLI Bots hide inapplicable MCP connectors without a note while keeping Mailbox and bridged connectors interactive', () => {
  const calls = []
  const actions = { connectorSet: (id, patch) => { calls.push([id, patch]); return 'sent' } }
  const connectors = {
    connectors: [
      { id: 'github', name: 'GitHub', state: 'ready', offFor: [] },
      { id: 'notion', name: 'Notion', state: 'ready', offFor: ['other'] },
    ],
    mail: { accounts: [{ id: 'm1', address: 'me@example.com' }], offFor: ['other'] },
  }
  const baseRoster = { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false, connectors }

  for (const variant of [
    { ...bot, model: 'local-codex-cli/default', engine: 'local-codex-cli' },
    { ...bot, model: 'local-acp-custom/default' },
    { ...bot, model: 'local-claude-code@work/default' },
    { ...bot, appliedModel: 'local-codex-cli/default' },
    { ...bot, engine: 'local-codex-cli' },
  ]) {
    calls.length = 0
    const card = named(walk(BotSettingsForm({ bot: variant, roster: baseRoster, actions, run: value => value })), 'BotConnectors')
    assert.ok(card, 'BotSettingsForm mounts BotConnectors')
    const rendered = walk(card.type(card.props))
    const rows = rendered.filter(node => node.type?.name === 'SwitchRow')
    assert.deepEqual(
      rows.map(row => [row.props.label, row.props.on, row.props.disabled]),
      [['Mailbox', true, false]],
    )
    assert.equal(rendered.some(node => node.props?.className === 'bt-set-hint'), false)
    // Mailbox is bridged via rt.teamTools and stays interactive.
    rows[0].props.onChange(false)
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['mail', { offFor: ['other', 'b'] }]])
  }

  // When only unbridged MCP connectors exist and no Mailbox/bridged connectors are configured,
  // BotConnectors renders nothing (no empty Connectors card or stray note).
  const mcpOnlyCard = named(walk(BotSettingsForm({
    bot: { ...bot, model: 'local-codex-cli/default', engine: 'local-codex-cli' },
    roster: { ...baseRoster, connectors: { connectors: connectors.connectors, mail: { accounts: [] } } },
    actions,
    run: value => value,
  })), 'BotConnectors')
  assert.equal(mcpOnlyCard.type(mcpOnlyCard.props), null)

  // When only Mailbox is connected, no MCP warning note is shown.
  const mailOnlyCard = named(walk(BotSettingsForm({
    bot: { ...bot, model: 'local-codex-cli/default', engine: 'local-codex-cli' },
    roster: { ...baseRoster, connectors: { connectors: [], mail: connectors.mail } },
    actions,
    run: value => value,
  })), 'BotConnectors')
  const mailOnlyTree = walk(mailOnlyCard.type(mailOnlyCard.props))
  assert.equal(mailOnlyTree.some(node => node.props?.className === 'bt-set-hint'), false)
  assert.deepEqual(
    mailOnlyTree.filter(node => node.type?.name === 'SwitchRow').map(row => [row.props.label, row.props.on, row.props.disabled]),
    [['Mailbox', true, false]],
  )

  // Built-in and custom DSH model routes (including names like `local-constructor` that
  // collide with Object.prototype keys) keep all connectors enabled with no local note.
  for (const model of ['deepseek/deepseek-chat', 'local-constructor/default', 'local-toString/default']) {
    calls.length = 0
    const modelCard = named(walk(BotSettingsForm({
      bot: { ...bot, model },
      roster: baseRoster,
      actions,
      run: value => value,
    })), 'BotConnectors')
    const modelTree = walk(modelCard.type(modelCard.props))
    assert.equal(modelTree.some(node => node.props?.className === 'bt-set-hint'), false, `${model} must not show local-agent hint`)
    const modelRows = modelTree.filter(node => node.type?.name === 'SwitchRow')
    assert.deepEqual(
      modelRows.map(row => [row.props.label, row.props.on, row.props.disabled]),
      [['GitHub', true, false], ['Notion', true, false], ['Mailbox', true, false]],
    )
    modelRows[0].props.onChange(false)
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['github', { offFor: ['b'] }]])
  }
})

// One InlineText with working state, so a test can type into it, press keys and blur it.
function field(props) {
  const cells = []
  let slot = 0
  const real = { useState: react.useState, useRef: react.useRef }
  react.useState = initial => { const mine = slot++; cells[mine] ??= { value: initial }; return [cells[mine].value, next => { cells[mine].value = next }] }
  react.useRef = initial => { const mine = slot++; cells[mine] ??= { value: { current: initial } }; return cells[mine].value }
  const render = () => { slot = 0; return InlineText(props).props }
  const api = {
    props: render,
    type: text => render().onChange({ target: { value: text } }),
    blur: () => render().onBlur(),
    key: name => render().onKeyDown({ key: name, nativeEvent: {}, stopPropagation() {}, currentTarget: { blur: () => api.blur() } }),
  }
  return { api, restore: () => Object.assign(react, real) }
}
function editing(props, steps) {
  const log = []
  const { api, restore } = field({ ...props, onSave: next => log.push(['save', next]), onDone: () => log.push(['done']) })
  try { steps(api) } finally { restore() }
  return log
}

test('an inline field saves the trimmed text on blur and then reports the edit done', () => {
  assert.deepEqual(editing({ label: 'Label', value: 'Writer' }, (api) => { api.type('  Editor '); api.blur() }), [['save', 'Editor'], ['done']])
})

test('Enter in a single-line field saves; Enter in a multiline one adds a line', () => {
  assert.deepEqual(editing({ label: 'Label', value: 'Writer' }, (api) => { api.type('Editor'); api.key('Enter') }), [['save', 'Editor'], ['done']])
  assert.deepEqual(editing({ label: 'Instructions', value: '', multiline: true }, (api) => { api.type('A'); api.key('Enter') }), [])
})

test('Escape drops the typed text, still reports the edit done, and the saved value stays', () => {
  const log = editing({ label: 'Label', value: 'Writer' }, (api) => { api.type('Editor'); api.key('Escape') })
  assert.deepEqual(log, [['done']])
})

test('an unchanged or untouched field saves nothing but still reports done', () => {
  assert.deepEqual(editing({ label: 'Label', value: 'Writer' }, (api) => { api.type('Writer'); api.blur() }), [['done']])
  assert.deepEqual(editing({ label: 'Label', value: 'Writer' }, (api) => { api.blur() }), [['done']])
})

test('a required field never saves empty', () => {
  assert.deepEqual(editing({ label: 'Name', value: 'Ada', required: true }, (api) => { api.type('  '); api.blur() }), [['done']])
  assert.deepEqual(editing({ label: 'Label', value: 'Writer' }, (api) => { api.type(''); api.blur() }), [['save', ''], ['done']])
})

test('a failed save keeps the typed draft in the field and does not end the edit', async () => {
  const done = []
  const { api, restore } = field({ label: 'Instructions', value: 'Old', onSave: () => Promise.resolve(false), onDone: () => done.push('done') })
  try {
    api.type('Unsaved draft')
    api.blur()
    await Promise.resolve()
    assert.equal(api.props().value, 'Unsaved draft')
    assert.deepEqual(done, [])
  } finally {
    restore()
  }
})

test('a field takes its class from the page it sits in, and defaults to the Settings page look', () => {
  assert.equal(InlineText({ label: 'Label', value: '' }).props.className, 'bt-bs-input')
  assert.equal(InlineText({ label: 'Instructions', value: '', multiline: true }).props.className, 'bt-bs-input bt-bs-area')
  assert.equal(InlineText({ label: 'Label', value: '', className: 'bt-drawer-role-input' }).props.className, 'bt-drawer-role-input')
})

test('CharacterGrid stays a flat 20-button grid for legacy and aliased Bot shapes', () => {
  // Legacy render-only shapes do not append an extra 21st button to the picker.
  for (const legacy of ['ring', 'gem', 'magnet']) {
    const grid = walk(CharacterGrid({ look: { shape: legacy, color: 'blue' }, onShape() {}, onColor() {} }))
    const buttons = grid.filter(node => node.props?.className === 'bt-shape')
    assert.equal(buttons.length, 20, `${legacy} should not add a 21st picker button`)
    assert.equal(grid.some(node => node.props?.className === 'bt-shape-row'), false)
    assert.equal(buttons.some(node => node.props['aria-pressed']), false)
  }
  // Aliased shapes resolve through AvatarEditor and highlight their active target button.
  const editorNodes = walk(AvatarEditor({ bot: { id: 'old', name: 'Old', avatar: { shape: 'wave' }, color: 'red' }, actions: {}, run: v => v, onClose() {} }))
  const gridEl = editorNodes.find(node => node.type === CharacterGrid)
  assert.equal(gridEl.props.look.shape, 'octopus')
  const buttons = walk(CharacterGrid(gridEl.props)).filter(node => node.props?.className === 'bt-shape')
  assert.equal(buttons.length, 20)
  const pressed = buttons.filter(node => node.props['aria-pressed'])
  assert.equal(pressed.length, 1)
  assert.equal(pressed[0].props['aria-label'], 'Octopus')

  // Plugin-registered shapes overriding a retired legacy id still appear in the picker,
  // and disappear again when unregistered.
  const unregisterRing = registerShape('ring', {
    label: 'Custom Ring',
    body: paint => `<circle cx="50" cy="50" r="36" fill="${paint}"/>`,
    eyes: { at: [[40, 45], [60, 45]] },
  })
  try {
    const withCustom = walk(CharacterGrid({ look: { shape: 'ring', color: 'blue' }, onShape() {}, onColor() {} })).filter(node => node.props?.className === 'bt-shape')
    assert.equal(withCustom.length, 21)
    assert.equal(withCustom.some(node => node.props['aria-label'] === 'Custom Ring' && node.props['aria-pressed']), true)
  } finally {
    unregisterRing()
  }
  const afterUnregister = walk(CharacterGrid({ look: { shape: 'ring', color: 'blue' }, onShape() {}, onColor() {} })).filter(node => node.props?.className === 'bt-shape')
  assert.equal(afterUnregister.length, 20)
})

test('deleting a Bot lists the groups it leaves without an admin', () => {
  const rooms = [
    { id: 'r1', name: 'Research', admin: 'b', members: ['b', 'c'] },
    { id: 'r2', name: 'Ops', admin: 'b', members: ['c'] },
    { id: 'r3', name: 'Docs', admin: 'c', members: ['b', 'c'] },
    { id: 'r4', name: 'Design', admin: 'b', members: ['b'] },
  ]
  assert.equal(JSON.stringify(deleteConsequences(bot, { rooms: rooms.slice(0, 3) })), JSON.stringify(['Research will have no admin.']))
  assert.equal(JSON.stringify(deleteConsequences(bot, { rooms })), JSON.stringify(['Research, Design will have no admin.']))
  assert.equal(JSON.stringify(deleteConsequences(bot, { rooms: rooms.slice(1, 3) })), JSON.stringify([]))
  assert.equal(JSON.stringify(deleteConsequences(bot, {})), JSON.stringify([]))
})

test('BotSettingsForm omits redundant default hints on Label, Instructions, Pin, and resting Delete Bot', () => {
  const roster = { mainBotIds: ['other'], mainBotId: 'other', rooms: [], models: [], memory: false }
  const tree = walk(BotSettingsForm({ bot, roster, actions: { updateBot: () => {} }, run: fn => fn }))
  const hints = tree.flatMap(node => {
    const out = []
    if (typeof node.props?.hint === 'string') out.push(node.props.hint)
    if (node.props?.className === 'bt-set-hint') {
      const text = (Array.isArray(node.props.children) ? node.props.children : [node.props.children]).filter(c => typeof c === 'string').join('')
      if (text) out.push(text)
    }
    return out
  })
  for (const removed of [
    'Optional. Shown under the name.',
    "Its job on the team. Part of the Bot's system prompt.",
    'Kept above the other chats.',
    'Removes the Bot from the team.',
  ]) {
    assert.equal(hints.includes(removed), false, `should omit redundant hint: ${removed}`)
  }
})
