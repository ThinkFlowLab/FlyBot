import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { install as installFolders } from '../src/host/folders.js'
import { install as installSessionControls } from '../src/host/session-controls.js'
import { install as installWorkspacePanel } from '../src/host/workspace-panel.js'
import { flushDrafts, keepDraft, readDraftText } from '../src/client/draft-keep.js'

function createControlsRuntime(rootDir, { dshHome, bots, rooms, agents, liveAgents, fileReferences, sessionController, sessionPersistence, resolveAgentSpy } = {}) {
  const botMap = bots ?? { b1: { id: 'b1', name: 'Chief', sessionId: 'b1' } }
  const roomMap = rooms ?? { r1: { id: 'r1', name: 'Launch', sessionId: 'r1', members: ['b1'] } }
  const agentMap = agents ?? {}
  const chatMap = new Map(Object.values(botMap).map(b => [b.sessionId ?? b.id, b.id]))
  const groupMap = new Map(Object.values(roomMap).map(r => [r.sessionId ?? r.id, r.id]))
  const services = new Map()
  services.set('agents', { get: id => liveAgents?.get(id) })
  if (fileReferences) services.set('fileReferences', fileReferences)
  if (sessionPersistence) services.set('sessionPersistence', sessionPersistence)
  const ctx = {
    get: name => services.get(name),
    ...(sessionController ? { sessionController } : {}),
    workspaceRegistry: {
      get: id => (id === 'ws-1' ? { id: 'ws-1', path: rootDir, title: 'Team' } : undefined),
      list: () => [{ id: 'ws-1', path: rootDir, title: 'Team' }],
    },
    sessions: { get: () => undefined },
    on: () => () => {},
    effect: () => () => {},
    connection: { fetch: { register: () => () => {} } },
  }
  const rt = {
    ctx,
    config: {},
    dshHome,
    home: join(dshHome, 'bot'),
    state: { revision: 1, workspaceId: 'ws-1', bots: botMap, rooms: roomMap, agents: agentMap },
    load: async () => {},
    onSaved: () => () => {},
    botOf: id => botMap[id],
    agentOf: id => Object.values(agentMap).find(a => a.sessions?.includes(id)),
    selfOf: id => chatMap.get(id),
    chatOwners: chatMap,
    roomOf: id => roomMap[id],
    groupOwners: groupMap,
    taskOwners: new Map(),
    pastOwners: new Map(),
    publishFeed: () => {},
    publishLocalFeed: () => {},
    resolveAgent: async (id) => {
      resolveAgentSpy?.(id)
      throw new Error(`unexpected resolveAgent(${id})`)
    },
  }
  installFolders(rt)
  installWorkspacePanel(rt)
  installSessionControls(rt)
  return { rt }
}

test('W6 PR C: sessionFiles never wakes cold Bot/group sessions, excludes protected DS Bot/DSH data, and rejects symlink escapes', async (t) => {
  const parentDir = mkdtempSync(join(tmpdir(), 'dsb-sf-parent-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-sf-out-'))
  // Put dshHome INSIDE the workspace root (e.g. user chose $HOME as workspace) to verify
  // protected data exclusion works even when data lives inside the workspace tree.
  const dshHome = join(parentDir, '.dsh')
  t.after(() => {
    rmSync(parentDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  mkdirSync(join(parentDir, 'src'), { recursive: true })
  mkdirSync(join(dshHome, 'bot'), { recursive: true })
  writeFileSync(join(parentDir, 'README.md'), '# Repo\n')
  writeFileSync(join(parentDir, 'src', 'app.js'), 'export const ok = true\n')
  writeFileSync(join(dshHome, 'bot', 'secrets.enc'), 'TOP_SECRET_CIPHERTEXT')
  writeFileSync(join(dshHome, 'auth.json'), '{"token":"secret"}')
  writeFileSync(join(outsideDir, 'outside.txt'), 'outside')
  try {
    symlinkSync(join(outsideDir, 'outside.txt'), join(parentDir, 'escape-file.txt'))
    symlinkSync(outsideDir, join(parentDir, 'escape-dir'))
    symlinkSync(parentDir, join(parentDir, 'src', 'loop-root'))
  } catch { /* Windows without symlink privilege */ }

  const wakeCalls = []
  const { rt } = createControlsRuntime(parentDir, {
    dshHome,
    resolveAgentSpy: id => wakeCalls.push(id),
  })

  // 1. Bot DM and group sessions list workspace files without waking any cold agent.
  const botRes = await rt.sessionControlsEndpoint('files', { sessionId: 'b1', query: '' })
  const roomRes = await rt.sessionControlsEndpoint('files', { sessionId: 'r1', query: 'app' })
  assert.deepEqual(wakeCalls, [], 'listFiles must NEVER call resolveAgent for cold Bot/group sessions')
  const botPaths = botRes.files.map(f => f.path)
  assert.ok(botPaths.includes('README.md'))
  assert.ok(botPaths.includes('src/app.js'))
  assert.equal(botPaths.some(p => p.includes('escape-file') || p.includes('escape-dir') || p.includes('outside')), false, 'symlink escapes must be excluded')
  assert.equal(botPaths.some(p => p.includes('.dsh') || p.includes('secrets.enc') || p.includes('auth.json')), false, 'protected DS Bot/DSH data must be excluded')
  assert.deepEqual(roomRes.files.map(f => f.path), ['src/app.js'])

  // 2. Even an explicit dot-query for `.dsh` or `secrets` cannot expose protected data.
  const dotRes = await rt.sessionControlsEndpoint('files', { sessionId: 'b1', query: '.dsh' })
  assert.deepEqual(dotRes.files, [], 'dot-query must still never expose protected .dsh/secrets data')

  // 3. Live Classic Agent session filters protected/escaping entries returned by fileReferences.list.
  const classicSessionId = 'classic-s1'
  const liveAgents = new Map([[classicSessionId, { id: classicSessionId }]])
  const { rt: classicRt } = createControlsRuntime(parentDir, {
    dshHome,
    agents: { a1: { id: 'a1', sessions: [classicSessionId], workDir: parentDir } },
    liveAgents,
    fileReferences: {
      list: async () => [
        { path: 'src/app.js', kind: 'file' },
        { path: '.dsh/bot/secrets.enc', kind: 'file' },
        { path: 'escape-file.txt', kind: 'file' },
        { path: join(outsideDir, 'outside.txt'), kind: 'file' },
      ],
    },
    resolveAgentSpy: id => wakeCalls.push(id),
  })
  const classicRes = await classicRt.sessionControlsEndpoint('files', { sessionId: classicSessionId, query: '' })
  assert.deepEqual(classicRes.files, [{ path: 'src/app.js', kind: 'file' }])
  assert.deepEqual(wakeCalls, [])

  // 4. Cold Classic session in a separate project workspace lists that project's files
  // passively (without waking the agent), and never falls back to the team workspace
  // when no passive cwd is available.
  const projectDir = mkdtempSync(join(tmpdir(), 'dsb-sf-proj-'))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  writeFileSync(join(projectDir, 'PROJECT_ONLY.md'), '# Project\n')

  const coldWithCwd = 'classic-cold-proj'
  const coldNoCwd = 'classic-cold-unknown'
  const { rt: coldRt } = createControlsRuntime(parentDir, {
    dshHome,
    agents: { a1: { id: 'a1', sessions: [coldWithCwd, coldNoCwd] } },
    sessionController: {
      list: async () => ({
        items: [
          { sessionId: coldWithCwd, cwd: projectDir },
          { sessionId: coldNoCwd },
        ],
      }),
    },
    resolveAgentSpy: id => wakeCalls.push(id),
  })
  const coldProjRes = await coldRt.sessionControlsEndpoint('files', { sessionId: coldWithCwd, query: '' })
  assert.deepEqual(coldProjRes.files, [{ path: 'PROJECT_ONLY.md', kind: 'file' }])
  const coldUnknownRes = await coldRt.sessionControlsEndpoint('files', { sessionId: coldNoCwd, query: '' })
  assert.deepEqual(coldUnknownRes.files, [], 'cold Classic session without recoverable cwd must not leak team workspace files')
  assert.deepEqual(wakeCalls, [])
})

test('W6 PR C: readDraftText reads un-flushed debounced drafts from in-memory cache immediately', () => {
  const store = new Map()
  const storage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: key => { store.delete(key) },
  }
  keepDraft({ chatId: 'b1', part: 'b1', text: 'typed quickly', files: [] }, storage, { deferMs: 5000 })
  // Not flushed to localStorage yet, but readDraftText sees it immediately via cache.
  assert.equal(storage.getItem('ds-bot:drafts'), null)
  assert.equal(readDraftText('b1', storage), 'typed quickly')
  flushDrafts(storage)
  assert.equal(readDraftText('b1', storage), 'typed quickly')
})

test('W6 PR C: Settings General hides DS Bot Enter-while-running row when DSH owns composer-enter (plugin mode) and shows it in desktop own-window mode', async () => {
  const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const { outputFiles } = await build({
    stdin: {
      contents: `export { GeneralPage } from './src/client/settings.js'`,
      resolveDir: pluginDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const react = {
    Fragment: 'fragment',
    memo: fn => fn,
    createContext: v => ({ _v: v, Provider: ({ children }) => children }),
    useContext: c => c?._v,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useEffect() {},
    useLayoutEffect() {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id-1',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    Intl,
    Date,
    TextEncoder,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { body: { dataset: {}, style: { setProperty() {} } }, documentElement: { dataset: {} } },
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: n => n }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Button: ({ children }) => children, InlineNotice: ({ children }) => children }
      throw new Error(`unexpected require ${name}`)
    },
  })
  const { GeneralPage } = mod.exports

  const expand = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
    return { ...node, children: expand(node.children) }
  }
  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join(' ')
    return textOf(node.children)
  }

  const baseProps = {
    roster: { ready: true, prefs: {}, models: [], bots: [], byId: {}, rooms: [], roomsById: {} },
    actions: { setPrefs: async () => {}, openLocations: () => {} },
    run: () => {},
  }

  // Desktop own-window mode: dsh has no `composer-enter` -> renders DS Bot's `Enter while running` row.
  const dshOf = ids => ({ items: ids.map(id => ({ id })), renderSlot: (_slot, _props, opts) => `DSH:${opts?.only ?? ''}` })
  const desktopTree = expand(GeneralPage({ ...baseProps, dsh: dshOf(['language']) }))
  const desktopText = textOf(desktopTree)
  assert.match(desktopText, /Enter while running/)
  assert.equal(desktopText.includes('DSH:composer-enter'), false)

  // Plugin mode (`dsh web` / DSH Desktop): dsh exposes `composer-enter` -> renders ONLY DSH's item, not DS Bot's duplicate.
  const pluginTree = expand(GeneralPage({ ...baseProps, dsh: dshOf(['language', 'composer-enter']) }))
  const pluginText = textOf(pluginTree)
  assert.equal(pluginText.includes('Enter while running'), false, 'plugin mode must not render duplicate DS Bot Enter-while-running row')
  assert.equal(pluginText.includes('DSH:composer-enter'), true, 'plugin mode must keep DSH composer-enter control')
})
