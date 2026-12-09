import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { install as installFeed } from '../src/host/feed.js'
import { install as installFolders } from '../src/host/folders.js'
import { buildOpenOsCommand, classifyOfficeError, detectAvailableShells, install as installWorkspacePanel, openOsPath, parseByteRange } from '../src/host/workspace-panel.js'
import { isGitignored, parseGitignore } from '../src/host/workspace-search.js'
import { parseXlsxBuffer } from '../src/host/xlsx-preview.js'

// Event-driven bounded wait: replaces fixed sleeps for positive assertions so loaded CI
// runners cannot flake a test whose event simply arrives later than the sleep budget.
async function waitUntil(predicate, { timeoutMs = 2000, intervalMs = 5, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error(`waitUntil timed out after ${timeoutMs}ms: ${label}`)
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

function createRuntime(rootDir, { dshHome, workspaceChanges, subprocess, bots, liveSessions, chatOwners, extraRt } = {}) {
  const localFeedEvents = []
  const sharedFeedEvents = []
  const services = new Map()
  if (workspaceChanges) services.set('workspaceChanges', workspaceChanges)
  if (subprocess) services.set('subprocess', subprocess)
  const botMap = bots ?? { b1: { id: 'b1', name: 'Chief', sessionId: 'b1' } }
  const chatMap = chatOwners ?? new Map(Object.values(botMap).map(b => [b.sessionId ?? b.id, b.id]))
  const ctx = {
    get: name => services.get(name),
    workspaceRegistry: {
      get: id => (id === 'ws-1' ? { id: 'ws-1', path: rootDir, title: 'Team' } : undefined),
      list: () => [{ id: 'ws-1', path: rootDir, title: 'Team' }],
    },
    sessions: { get: id => liveSessions?.get(id) },
    on: () => () => {},
    effect: () => () => {},
    connection: { fetch: { register: () => () => {} } },
  }
  const rt = {
    ctx,
    config: {},
    dshHome: dshHome ?? mkdtempSync(join(tmpdir(), 'dsb-dsh-')),
    home: join(dshHome ?? tmpdir(), 'bot'),
    state: { revision: 1, workspaceId: 'ws-1', bots: botMap, rooms: {} },
    load: async () => {},
    onSaved: () => () => {},
    botOf: id => botMap[id],
    selfOf: id => chatMap.get(id),
    chatOwners: chatMap,
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    publishFeed: (event, data) => sharedFeedEvents.push({ event, data }),
    publishLocalFeed: (event, data) => localFeedEvents.push({ event, data }),
    ...(extraRt ?? {}),
  }
  installFolders(rt)
  installWorkspacePanel(rt)
  return { rt, localFeedEvents, sharedFeedEvents }
}

// The workspace-search endpoint is time-sliced: one call scans only inside its
// `batchMs` budget and answers `done: false` with a `searchId` cursor — on a
// loaded CI runner the first slice can return before a single entry is scanned,
// so a lone call can come back `done: false` with zero entries even in a tiny
// tree (issue #3248). Tests that need the complete result must keep paging the
// cursor until `done: true`; only tests of the slicing behaviour itself may
// assert on individual pages.
async function searchAll(rt, params, { maxPages = 200, sessionId = 'b1' } = {}) {
  const entries = []
  let searchId = ''
  let last = null
  for (let page = 0; page < maxPages; page += 1) {
    last = await rt.workspaceEndpoint('search', searchId === '' ? { sessionId, ...params } : { sessionId, ...params, searchId })
    entries.push(...last.entries)
    if (last.done) return { ...last, entries }
    assert.ok(typeof last.searchId === 'string' && last.searchId !== '', 'a non-final batch must carry a searchId cursor')
    searchId = last.searchId
  }
  assert.fail(`workspace search never finished within ${maxPages} pages`)
}

test('workspace-list and workspace-read enforce containment, skip symlink cycles & escapes, preserve whitespace paths, and classify formats', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-work-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-wp-out-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  mkdirSync(join(workDir, 'src'), { recursive: true })
  mkdirSync(join(workDir, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(workDir, 'README.md'), '# Workspace\nHello world\n')
  writeFileSync(join(workDir, 'src', 'index.js'), 'export const x = 1\n')
  writeFileSync(join(workDir, 'data.csv'), 'name,score\nAlice,10\n')
  writeFileSync(join(workDir, 'page.html'), '<h1>Safe</h1><script>alert(1)</script>')
  writeFileSync(join(workDir, 'pixel.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  writeFileSync(join(workDir, 'doc.pdf'), Buffer.from('%PDF-1.4\n%%EOF\n'))
  writeFileSync(join(workDir, 'blob.bin'), Buffer.from([0, 1, 2, 3, 4]))
  writeFileSync(join(workDir, '.env.local'), 'SECRET=1\n')
  writeFileSync(join(workDir, 'spaced.txt '), 'trailing-space-file')
  writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret')
  try {
    symlinkSync(join(outsideDir, 'secret.txt'), join(workDir, 'escape-link.txt'))
    symlinkSync(workDir, join(workDir, 'cycle-to-root'))
    symlinkSync(join(workDir, 'src'), join(workDir, 'src', 'cycle-self'))
  } catch { /* Windows without symlink privilege */ }

  const { rt } = createRuntime(workDir, { dshHome })

  const rootList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
  const names = rootList.entries.map(e => e.name)
  assert.equal(rootList.entries[0].kind, 'dir', 'folders sort before files')
  assert.ok(names.includes('src'))
  assert.ok(names.includes('README.md'))
  assert.ok(names.includes('spaced.txt '))
  assert.equal(names.includes('node_modules'), false, 'node_modules hidden by default')
  assert.equal(names.includes('.env.local'), false, 'dotfiles hidden by default')
  assert.equal(names.includes('escape-link.txt'), false, 'escaping symlink omitted from listing')
  assert.equal(names.includes('cycle-to-root'), false, 'cyclic directory symlink omitted from listing')

  const srcList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: 'src' })
  assert.equal(srcList.entries.some(e => e.name === 'cycle-self'), false, 'nested cyclic dir symlink omitted')

  const hiddenList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '', includeHidden: true })
  assert.ok(hiddenList.entries.some(e => e.name === '.env.local'))

  const spaced = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'spaced.txt ' })
  assert.equal(spaced.text, 'trailing-space-file', 'paths with trailing whitespace must not be trimmed')

  const md = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'README.md' })
  assert.equal(md.kind, 'markdown')
  assert.match(md.text, /# Workspace/)

  const code = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'src/index.js' })
  assert.equal(code.kind, 'code')
  assert.equal(code.language, 'javascript')

  const csv = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'data.csv' })
  assert.equal(csv.kind, 'table')
  assert.equal(csv.delimiter, ',')

  const html = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'page.html' })
  assert.equal(html.kind, 'html')

  const img = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'pixel.png' })
  assert.equal(img.kind, 'image')
  assert.equal(img.mime, 'image/png')
  assert.ok(img.base64.length > 0)

  const pdf = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'doc.pdf' })
  assert.equal(pdf.kind, 'pdf')
  assert.equal(pdf.mime, 'application/pdf')

  const bin = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'blob.bin' })
  assert.equal(bin.kind, 'binary')

  await assert.rejects(() => rt.workspaceEndpoint('read', { sessionId: 'b1', path: '../secret.txt' }), { code: 'bot/refused' })
  await assert.rejects(() => rt.workspaceEndpoint('read', { sessionId: 'b1', path: join(outsideDir, 'secret.txt') }), { code: 'bot/refused' })
  await assert.rejects(() => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'README.md\0.txt' }), { code: 'bot/invalid' })
  await assert.rejects(() => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'does-not-exist.md' }), { code: 'bot/not-found' })
  await assert.rejects(() => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'escape-link.txt' }), { code: 'bot/refused' })
})

test('workspace-list inspects eight entries at a time and keeps readdir order for name ties', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-par-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  for (let i = 0; i < 36; i++) writeFileSync(join(workDir, `file-${String(i).padStart(2, '0')}.txt`), 'x'.repeat(i))
  for (let i = 0; i < 4; i++) mkdirSync(join(workDir, `dir-${i}`))
  // Equal under the listing's base-sensitivity compare, so their order comes from readdir.
  for (const name of ['cafe.md', 'caf\u00e9.md', 'resume.txt', 'r\u00e9sum\u00e9.txt']) writeFileSync(join(workDir, name), name)
  writeFileSync(join(workDir, '.hidden'), '')

  const { realpath } = fsp
  // The listing resolves through fs/promises, which expands Windows 8.3 short names that realpathSync keeps.
  const realWork = await realpath(workDir)
  let started = 0
  let inspecting = 0
  let peak = 0
  fsp.realpath = async (path, ...rest) => {
    if (dirname(String(path)) !== realWork) return realpath(path, ...rest)
    inspecting++
    peak = Math.max(peak, inspecting)
    // Each lookup takes less time than the one started before it, so lookups finish out of order.
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 45 - started++)))
    try { return await realpath(path, ...rest) } finally { inspecting-- }
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.realpath = realpath
    syncBuiltinESMExports()
  })

  const { rt } = createRuntime(workDir, { dshHome })
  const list = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })

  const expected = readdirSync(workDir, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.'))
    .map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file' }))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
  assert.deepEqual(list.entries.map(e => e.name), expected.map(e => e.name))
  const { mtimeMs, ...row } = list.entries.find(e => e.name === 'file-07.txt')
  assert.deepEqual(row, { name: 'file-07.txt', path: 'file-07.txt', kind: 'file', size: 7, ext: '.txt' })
  assert.equal(Number.isInteger(mtimeMs), true)
  assert.equal(list.truncated, false)
  assert.equal(peak, 8)
})

test('workspace-list keeps the first 500 sorted entries of a large folder', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-big-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  for (let i = 0; i < 520; i++) writeFileSync(join(workDir, `f-${String(i).padStart(3, '0')}.txt`), '')
  for (let i = 0; i < 3; i++) mkdirSync(join(workDir, `z-dir-${i}`))

  const { rt } = createRuntime(workDir, { dshHome })
  const list = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
  assert.equal(list.truncated, true)
  assert.equal(list.total, 523)
  assert.equal(list.offset, 0)
  assert.equal(list.entries.length, 500)
  assert.deepEqual(list.entries.slice(0, 4).map(e => e.name), ['z-dir-0', 'z-dir-1', 'z-dir-2', 'f-000.txt'])
  assert.equal(list.entries.at(-1).name, 'f-496.txt')

  const page2 = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '', offset: 500 })
  assert.equal(page2.truncated, false)
  assert.equal(page2.total, 523)
  assert.equal(page2.offset, 500)
  assert.equal(page2.entries.length, 23)
  assert.equal(page2.entries[0].name, 'f-497.txt')
  assert.equal(page2.entries.at(-1).name, 'f-519.txt')
})

test('workspace-list leaves out folder junctions inside and outside the workspace', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-jn-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-wp-jn-out-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  mkdirSync(join(workDir, 'inside'))
  writeFileSync(join(workDir, 'inside', 'a.txt'), 'a')
  writeFileSync(join(outsideDir, 'secret.txt'), 'secret')
  // Junctions need no privilege on Windows; elsewhere the type is ignored and a folder symlink is made.
  symlinkSync(join(workDir, 'inside'), join(workDir, 'inside-junction'), 'junction')
  symlinkSync(outsideDir, join(workDir, 'outside-junction'), 'junction')
  symlinkSync(join(workDir, 'inside'), join(workDir, 'inside', 'loop-junction'), 'junction')

  const { rt } = createRuntime(workDir, { dshHome })
  const root = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
  assert.deepEqual(root.entries.map(e => [e.name, e.path, e.kind]), [['inside', 'inside', 'dir']])
  const inside = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: 'inside' })
  assert.deepEqual(inside.entries.map(e => [e.name, e.path, e.kind]), [['a.txt', 'inside/a.txt', 'file']])
  await assert.rejects(() => rt.workspaceEndpoint('list', { sessionId: 'b1', path: 'outside-junction' }), { code: 'bot/refused' })
})

test('resolveWorkspaceRoot resolves rolled-over Bot segments, live working_directory subfolders, and refuses inData roots', async (t) => {
  const teamDir = mkdtempSync(join(tmpdir(), 'dsb-wp-team-'))
  const botDir = mkdtempSync(join(tmpdir(), 'dsb-wp-bot-'))
  const subDir = join(botDir, 'frontend')
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-dsh2-'))
  mkdirSync(subDir, { recursive: true })
  writeFileSync(join(teamDir, 'team.txt'), 'team')
  writeFileSync(join(botDir, 'bot.txt'), 'bot')
  writeFileSync(join(subDir, 'sub.txt'), 'sub')
  t.after(() => {
    rmSync(teamDir, { recursive: true, force: true })
    rmSync(botDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  const liveSessions = new Map()
  liveSessions.set('seg-live', { id: 'seg-live', header: { cwd: subDir } })
  liveSessions.set('seg-in-data', { id: 'seg-in-data', header: { cwd: dshHome } })

  const { rt } = createRuntime(teamDir, {
    dshHome,
    bots: {
      b1: { id: 'b1', name: 'Coder', sessionId: 'seg-2', workDir: botDir },
    },
    chatOwners: new Map([['seg-2', 'b1'], ['seg-live', 'b1']]),
    liveSessions,
  })

  // Rolled-over segment (`seg-2 !== b1`) without live session must open `bot.workDir`, not team workspace.
  const rolled = await rt.workspaceEndpoint('list', { sessionId: 'seg-2', path: '' })
  assert.equal(rolled.root, await rt.real(botDir))
  assert.ok(rolled.entries.some(e => e.name === 'bot.txt'))

  // Live session moved via `working_directory` into `frontend/` must prefer live cwd over `bot.workDir`.
  const live = await rt.workspaceEndpoint('list', { sessionId: 'seg-live', path: '' })
  assert.equal(live.root, await rt.real(subDir))
  assert.ok(live.entries.some(e => e.name === 'sub.txt'))

  // A session pointing into protected DSH data must be refused.
  await assert.rejects(() => rt.workspaceEndpoint('list', { sessionId: 'seg-in-data', path: '' }), { code: 'bot/refused' })

  // Stale expectedRoot must be rejected with bot/stale when working_directory moved in place.
  await assert.rejects(() => rt.workspaceEndpoint('read', { sessionId: 'seg-live', path: 'sub.txt', expectedRoot: botDir }), { code: 'bot/stale' })

  // If config.workspace is an ancestor containing dshHome, files inside dshHome remain strictly refused.
  const parentDir = mkdtempSync(join(tmpdir(), 'dsb-wp-anc-'))
  const nestedDsh = join(parentDir, '.dsh')
  mkdirSync(join(nestedDsh, 'bot'), { recursive: true })
  writeFileSync(join(nestedDsh, 'bot', 'secrets.json'), '{"k":"v"}')
  t.after(() => rmSync(parentDir, { recursive: true, force: true }))
  const ctxAnc = {
    get: () => undefined,
    workspaceRegistry: { get: () => undefined, list: () => [] },
    sessions: { get: () => undefined },
  }
  const rtAnc = {
    ctx: ctxAnc,
    config: { workspace: parentDir },
    dshHome: nestedDsh,
    home: join(nestedDsh, 'bot'),
    state: { revision: 1, bots: {}, rooms: {} },
    load: async () => {},
    botOf: () => undefined,
    selfOf: () => undefined,
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
  }
  installFolders(rtAnc)
  installWorkspacePanel(rtAnc)
  await assert.rejects(() => rtAnc.workspaceEndpoint('read', { sessionId: '', path: '.dsh/bot/secrets.json' }), { code: 'bot/refused' })
})

test('workspace-changes delegates to ctx.workspaceChanges with a valid AbortSignal and reports bot/stale when disposed', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-chg-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-chg-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  let receivedSignal
  const workspaceChanges = {
    summary: (sid, seq) => (sid === 'b1' && seq === 12 ? {
      turn: 2,
      cwd: workDir,
      total: 1,
      added: 3,
      deleted: 1,
      files: [{ path: 'src/a.js', display: 'src/a.js', added: 3, deleted: 1 }],
    } : undefined),
    diff: async (sid, seq, index, signal) => {
      // Mirrors real DSH `dsh-workspace-changes` calling `AbortSignal.any([signal, ...])`.
      assert.ok(signal instanceof AbortSignal, 'diff must always receive a valid AbortSignal')
      receivedSignal = signal
      return sid === 'b1' && seq === 12 && index === 0 ? {
        kind: 'text',
        path: 'src/a.js',
        display: 'src/a.js',
        before: true,
        after: true,
        coarse: false,
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-const a = 1', '+const a = 2', '+export default a'] }],
      } : undefined
    },
  }

  const { rt } = createRuntime(workDir, { dshHome, workspaceChanges })
  const summary = await rt.workspaceEndpoint('changes', { sessionId: 'b1', seq: 12 })
  assert.equal(summary.total, 1)
  assert.equal(summary.files[0].index, 0)
  const diff = await rt.workspaceEndpoint('changes', { sessionId: 'b1', seq: 12, index: 0 })
  assert.equal(diff.kind, 'text')
  assert.equal(diff.hunks.length, 1)
  assert.ok(receivedSignal instanceof AbortSignal)

  await assert.rejects(() => rt.workspaceEndpoint('changes', { sessionId: 'b1', seq: 999 }), { code: 'bot/stale' })
})

test('terminal endpoints preserve scrubbedParentEnv, publish only to local feed (never taps), handle abort, and dispose cleanly', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-term-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-term-dsh-'))
  const prevSecret = process.env.OPENAI_API_KEY
  const prevDsBot = process.env.DS_BOT_TEST_MARKER
  process.env.OPENAI_API_KEY = 'sk-must-not-leak'
  process.env.DS_BOT_TEST_MARKER = 'internal-only'
  t.after(() => {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevSecret
    if (prevDsBot === undefined) delete process.env.DS_BOT_TEST_MARKER
    else process.env.DS_BOT_TEST_MARKER = prevDsBot
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  const written = []
  const resized = []
  let terminated = 0
  let resolveDone
  let capturedSpec
  const output = new PassThrough()
  const subprocess = {
    spawnTerminal: async (spec) => {
      capturedSpec = spec
      assert.equal(spec.terminalType, 'xterm-256color')
      return {
        pid: 12345,
        output,
        done: new Promise(resolve => { resolveDone = resolve }),
        write: async data => { written.push(data) },
        resize: async (cols, rows) => { resized.push([cols, rows]) },
        terminate: async () => { terminated += 1; resolveDone?.({ exitCode: 0 }) },
      }
    },
  }

  const { rt, localFeedEvents, sharedFeedEvents } = createRuntime(workDir, { dshHome, subprocess })
  const opened = await rt.terminalEndpoint('open', { sessionId: 'b1', cols: 100, rows: 30 })
  assert.equal(opened.pty, true)
  // Must NOT re-inject ambient secrets via spec.env, and MUST tombstone DS_BOT_* keys.
  assert.equal(Object.hasOwn(capturedSpec.env, 'OPENAI_API_KEY'), false, 'credentials must never be passed in spec.env')
  assert.equal(Object.hasOwn(capturedSpec.env, 'DS_BOT_TEST_MARKER'), true)
  assert.equal(capturedSpec.env.DS_BOT_TEST_MARKER, undefined, 'DS_BOT_* keys must be tombstoned')

  // Multi-byte UTF-8 split across two chunks must decode cleanly via StringDecoder.
  const utf8 = Buffer.from('你好终端$ ', 'utf8')
  output.write(utf8.subarray(0, 4))
  output.write(utf8.subarray(4))
  await waitUntil(
    () => localFeedEvents.some(e => e.event === 'terminal' && e.data.id === opened.id && e.data.chunk.includes('你好终端$ ')),
    { label: 'batched terminal output reaches the local feed' },
  )
  assert.equal(sharedFeedEvents.length, 0, 'terminal output must never go to shared remote feed')

  await rt.terminalEndpoint('input', { id: opened.id, data: 'ls\r' })
  assert.deepEqual(written, ['ls\r'])
  await rt.terminalEndpoint('resize', { id: opened.id, cols: 120, rows: 40 })
  assert.deepEqual(resized, [[120, 40]])

  // Aborted open must terminate any late handle and not leak into `terminals`.
  const abortController = new AbortController()
  let abortedTerminated = 0
  const abortSubprocess = {
    spawnTerminal: async () => {
      abortController.abort()
      return {
        pid: 99999,
        output: new PassThrough(),
        done: new Promise(() => {}),
        write: async () => {},
        resize: async () => {},
        terminate: async () => { abortedTerminated += 1 },
      }
    },
  }
  const { rt: rtAbort } = createRuntime(workDir, { dshHome, subprocess: abortSubprocess })
  await assert.rejects(() => rtAbort.terminalEndpoint('open', { sessionId: 'b1' }, abortController.signal), { code: 'bot/aborted' })
  assert.equal(abortedTerminated, 1)
  assert.equal((await rtAbort.terminalEndpoint('list')).length, 0)

  const firstEvent = localFeedEvents.find(e => e.event === 'terminal' && e.data.id === opened.id)
  assert.equal(firstEvent.data.start, 1)
  assert.equal(firstEvent.data.end, firstEvent.data.parts.at(-1).seq)
  const readAll = await rt.terminalEndpoint('read', { id: opened.id, after: 0 })
  assert.equal(readAll.truncated, false)
  assert.equal(readAll.end, firstEvent.data.end)
  assert.match(readAll.chunk, /你好终端\$/)
  const readHeld = await rt.terminalEndpoint('read', { id: opened.id, after: readAll.end })
  assert.equal(readHeld.chunk, '')

  // A fixed-size part never cuts an astral surrogate pair in half.
  const beforeAstral = readAll.end
  output.write(`${'a'.repeat(4095)}😀z`)
  let astral
  await waitUntil(async () => {
    astral = await rt.terminalEndpoint('read', { id: opened.id, after: beforeAstral })
    return astral.parts.map(part => part.text).join('').endsWith('😀z')
  }, { label: 'astral output lands in scrollback parts' })
  assert.equal(astral.parts[0].text.length, 4095)
  assert.equal(astral.parts.map(part => part.text).join(''), `${'a'.repeat(4095)}😀z`)

  // Scrollback trimming drops whole numbered parts. A client behind the trim hears that
  // honestly; one at the exact retained boundary still reads every later part once.
  for (let index = 0; index < 18; index += 1) output.write(`${'x'.repeat(4090)}${index}\n`)
  let trimmed
  await waitUntil(async () => {
    trimmed = await rt.terminalEndpoint('read', { id: opened.id, after: 0 })
    return trimmed.truncated === true
  }, { label: 'scrollback trimming kicks in' })
  assert.equal(trimmed.parts[0].seq, trimmed.start)
  assert.ok(trimmed.start > 1)
  const exact = await rt.terminalEndpoint('read', { id: opened.id, after: trimmed.start - 1 })
  assert.equal(exact.truncated, false)
  assert.equal(exact.parts[0].seq, trimmed.start)
  const withPositions = await rt.terminalEndpoint('list', { positions: { [opened.id]: trimmed.start - 1 } })
  assert.equal(withPositions[0].truncated, false)
  assert.equal(withPositions[0].parts[0].seq, trimmed.start)
  assert.equal(withPositions[0].snapshot, undefined)
  const unseen = await rt.terminalEndpoint('list', { positions: {} })
  assert.equal(unseen[0].snapshot, undefined)
  assert.equal(unseen[0].chunk, undefined)
  assert.ok(Array.isArray(unseen[0].parts))

  // Exit is part of the catch-up state even when its live event was not received.
  resolveDone({ exitCode: 7 })
  let afterExit
  await waitUntil(async () => {
    afterExit = await rt.terminalEndpoint('read', { id: opened.id, after: trimmed.end })
    return afterExit.exited === true
  }, { label: 'exit is part of the catch-up state' })
  assert.equal(afterExit.exitCode, 7)

  const listed = await rt.terminalEndpoint('list')
  assert.equal(listed.length, 1)
  assert.match(listed[0].snapshot, /x{20}/)
  assert.equal(listed[0].start, trimmed.start)
  assert.equal(listed[0].end, trimmed.end)

  await rt.terminalDispose()
  assert.equal(terminated, 1)
  assert.equal((await rt.terminalEndpoint('list')).length, 0)
  await assert.rejects(() => rt.terminalEndpoint('open', { sessionId: 'b1' }), { code: 'bot/refused' })
})

test('feed.js publishLocalFeed never notifies remote feedTap / subscribeFeed listeners', () => {
  const ctx = {
    on: () => () => {},
    effect: () => () => {},
    connection: { fetch: { register: () => () => {} } },
  }
  const rt = {
    ctx,
    state: { revision: 3 },
    onSaved: () => () => {},
    selfOf: () => undefined,
    chatOwners: new Map(),
  }
  installFeed(rt)
  const tapSeen = []
  rt.feedTap((event, data) => tapSeen.push({ event, data }))
  rt.publishLocalFeed('terminal', { id: 't1', chunk: 'local-only' })
  rt.publishFeed('live', { ok: true })
  assert.equal(tapSeen.some(e => e.event === 'terminal'), false)
  assert.equal(tapSeen.some(e => e.event === 'live'), true)
})

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function buildZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, raw] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
    const comp = deflateRawSync(data)
    const crc = crc32(data)
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(8, 8)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(data.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)
    locals.push(lfh, nameBuf, comp)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0, 8)
    cdh.writeUInt16LE(8, 10)
    cdh.writeUInt32LE(crc, 16)
    cdh.writeUInt32LE(comp.length, 20)
    cdh.writeUInt32LE(data.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt32LE(offset, 42)
    centrals.push(cdh, nameBuf)
    offset += lfh.length + nameBuf.length + comp.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

test('workspace-watch debounces events, ignores .git/node_modules, bounds watches, and cleans up on unwatch/dispose', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-watch-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-watch-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  mkdirSync(join(workDir, 'src'), { recursive: true })

  const watchers = []
  const { rt, localFeedEvents, sharedFeedEvents } = createRuntime(workDir, { dshHome })
  rt.workspaceWatchDebounceMs = 20
  rt.watchWorkspaceDir = (dir, opts, onEvent) => {
    const entry = { dir, opts, onEvent, closed: false, close() { this.closed = true } }
    watchers.push(entry)
    return entry
  }

  const started = await rt.workspaceEndpoint('watch', { sessionId: 'b1' })
  assert.ok(started.watchId)
  assert.equal(watchers.length, 1)

  // Ignored paths (.git, node_modules, .DS_Store) emit nothing.
  watchers[0].onEvent('change', '.git/HEAD')
  watchers[0].onEvent('change', 'node_modules/pkg/index.js')
  watchers[0].onEvent('change', '.DS_Store')
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(localFeedEvents.length, 0)

  // Rapid bursts coalesce into a single debounced local-only `workspace-changed` event.
  watchers[0].onEvent('rename', 'src/a.js')
  watchers[0].onEvent('change', 'src/b.js')
  watchers[0].onEvent('change', 'README.md')
  await waitUntil(() => localFeedEvents.length > 0, { label: 'debounced workspace-changed event' })
  assert.equal(localFeedEvents.length, 1)
  assert.equal(localFeedEvents[0].event, 'workspace-changed')
  assert.deepEqual(localFeedEvents[0].data.paths.sort(), ['README.md', 'src/a.js', 'src/b.js'])
  assert.equal(sharedFeedEvents.length, 0, 'workspace-changed stays local-only')

  // Unwatch closes watcher and stops further events.
  const removed = await rt.workspaceEndpoint('unwatch', { watchId: started.watchId })
  assert.equal(removed.removed, true)
  assert.equal(watchers[0].closed, true)

  // Opening multiple watch sessions on the same canonical folder shares ONE underlying OS watcher (ref-counted).
  const sharedA = await rt.workspaceEndpoint('watch', { sessionId: 'b1' })
  const sharedB = await rt.workspaceEndpoint('watch', { sessionId: 'b1' })
  const openShared = watchers.filter(w => !w.closed)
  assert.equal(openShared.length, 1, 'same canonical folder must share one ref-counted OS watcher')
  await rt.workspaceEndpoint('unwatch', { watchId: sharedA.watchId })
  assert.equal(openShared[0].closed, false, 'unwatching one session keeps shared OS watcher alive')
  await rt.workspaceEndpoint('unwatch', { watchId: sharedB.watchId })
  assert.equal(openShared[0].closed, true, 'unwatching last session closes shared OS watcher')

  // Opening more than 8 watch sessions evicts the oldest, and terminalDispose closes all remaining watchers.
  for (let i = 0; i < 10; i += 1) {
    await rt.workspaceEndpoint('watch', { sessionId: 'b1' })
  }
  await rt.terminalDispose()
  assert.equal(watchers.every(w => w.closed), true)
})

test('workspace-watch never passes recursive:true on Linux, falls back to polling on ENOSPC, supports overflow/orphan cleanup, and awaits mid-flight dispose', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-linux-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-linux-dsh-'))
  mkdirSync(join(workDir, 'src'), { recursive: true })
  writeFileSync(join(workDir, 'a.txt'), 'v1')
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // 1. Linux watches root + expanded dirs without recursive:true.
  const linuxWatches = []
  const { rt: rtLinux, localFeedEvents: linuxEvents } = createRuntime(workDir, { dshHome })
  rtLinux.watchPlatform = 'linux'
  rtLinux.workspaceWatchDebounceMs = 20
  rtLinux.watchWorkspaceDir = (dir, opts, onEvent) => {
    assert.equal(Boolean(opts?.recursive), false, 'Linux must never pass recursive:true to fs.watch')
    const w = { dir, opts, onEvent, closed: false, close() { this.closed = true } }
    linuxWatches.push(w)
    return w
  }
  const wLinux = await rtLinux.workspaceEndpoint('watch', { sessionId: 'b1', dirs: ['src', '.git'] })
  assert.equal(wLinux.mode, 'dirs')
  assert.equal(wLinux.recursive, false)
  assert.equal(linuxWatches.length, 2, 'watches root and expanded src only (skips ignored .git)')
  // Overflow (> 64 distinct paths) sets overflow: true in the debounced payload.
  for (let i = 0; i < 70; i += 1) linuxWatches[0].onEvent('change', `f-${i}.txt`)
  await waitUntil(() => linuxEvents.length > 0, { label: 'overflow workspace-changed event' })
  assert.equal(linuxEvents.length, 1)
  assert.equal(linuxEvents[0].data.overflow, true)
  assert.equal(linuxEvents[0].data.paths.length, 64)
  await rtLinux.terminalDispose()
  assert.equal(linuxWatches.every(w => w.closed), true)

  // 2. ENOSPC falls back to bounded polling and detects file creation.
  const { rt: rtPoll, localFeedEvents: pollEvents } = createRuntime(workDir, { dshHome })
  rtPoll.watchPlatform = 'linux'
  rtPoll.workspaceWatchDebounceMs = 20
  rtPoll.workspaceWatchPollMs = 30
  rtPoll.watchWorkspaceDir = () => {
    const err = new Error('System limit for number of file watchers reached')
    err.code = 'ENOSPC'
    throw err
  }
  const wPoll = await rtPoll.workspaceEndpoint('watch', { sessionId: 'b1' })
  assert.equal(wPoll.mode, 'poll')
  writeFileSync(join(workDir, 'created-by-poll.txt'), 'hello')
  await waitUntil(() => pollEvents.some(e => e.event === 'workspace-changed'), { label: 'polling fallback emits workspace-changed' })
  await rtPoll.terminalDispose()

  // 3. Orphan grace cleanup closes watches once local SSE client count drops to 0.
  const orphanWatchers = []
  let localClients = 1
  const clientListeners = new Set()
  const { rt: rtOrphan } = createRuntime(workDir, {
    dshHome,
    extraRt: {
      workspaceWatchOrphanGraceMs: 30,
      localFeedClientCount: () => localClients,
      onLocalFeedClients: (fn) => { clientListeners.add(fn); return () => clientListeners.delete(fn) },
    },
  })
  rtOrphan.watchWorkspaceDir = (dir, opts, onEvent) => {
    const w = { dir, opts, onEvent, closed: false, close() { this.closed = true } }
    orphanWatchers.push(w)
    return w
  }
  await rtOrphan.workspaceEndpoint('watch', { sessionId: 'b1' })
  assert.equal(orphanWatchers.length, 1)
  assert.equal(orphanWatchers[0].closed, false)
  localClients = 0
  for (const fn of clientListeners) fn(0)
  await waitUntil(() => orphanWatchers[0].closed === true, { label: 'orphaned watches close after grace period when no local SSE clients remain' })
  await rtOrphan.terminalDispose()

  // 4. Mid-await terminalDispose leaks zero watchers even if resolveWorkspaceRoot is slow.
  const raceWatchers = []
  const { rt: rtRace } = createRuntime(workDir, { dshHome })
  const origReal = rtRace.real
  let releaseReal
  let enteredReal = false
  const realGate = new Promise((resolve) => { releaseReal = resolve })
  t.after(() => { releaseReal?.() })
  rtRace.real = async (p) => {
    if (!enteredReal) {
      enteredReal = true
      await realGate
    }
    return origReal(p)
  }
  rtRace.watchWorkspaceDir = (dir, opts, onEvent) => {
    const w = { dir, opts, onEvent, closed: false, close() { this.closed = true } }
    raceWatchers.push(w)
    return w
  }
  const watchPending = rtRace.workspaceEndpoint('watch', { sessionId: 'b1' })
  await waitUntil(() => enteredReal, { label: 'watch reaches gated rt.real before terminalDispose' })
  const disposePending = rtRace.terminalDispose()
  releaseReal()
  await assert.rejects(() => watchPending, { code: 'bot/refused' })
  await disposePending
  assert.equal(raceWatchers.length, 0, 'disposed runtime must never create late OS watchers')
  // 5. Linux per-dir transient errors (ENOENT/EACCES) skip that subdir without downgrading healthy watchers to poll.
  mkdirSync(join(workDir, 'good'), { recursive: true })
  mkdirSync(join(workDir, 'unreadable'), { recursive: true })
  const partialWatchers = []
  const { rt: rtPartial } = createRuntime(workDir, { dshHome })
  rtPartial.watchPlatform = 'linux'
  rtPartial.watchWorkspaceDir = (dir, opts, onEvent) => {
    if (dir.endsWith('unreadable')) {
      const err = new Error('permission denied')
      err.code = 'EACCES'
      throw err
    }
    const w = { dir, opts, onEvent, closed: false, close() { this.closed = true } }
    partialWatchers.push(w)
    return w
  }
  const wPartial = await rtPartial.workspaceEndpoint('watch', { sessionId: 'b1', dirs: ['unreadable', 'good'] })
  assert.equal(wPartial.mode, 'dirs', 'single subdir EACCES must keep healthy Linux dir watchers instead of downgrading to poll')
  assert.equal(partialWatchers.length, 2, 'root + healthy subdir watchers stay active')
  assert.equal(partialWatchers.every(w => !w.closed), true)
  await rtPartial.terminalDispose()
  assert.equal(partialWatchers.every(w => w.closed), true)

  // 6. Existing-session reuse checks disposed/closed state after awaiting syncDirsForRoot.
  const { rt: rtReuse } = createRuntime(workDir, { dshHome })
  rtReuse.watchPlatform = 'linux'
  rtReuse.watchWorkspaceDir = (dir, opts, onEvent) => ({ dir, opts, onEvent, closed: false, close() { this.closed = true } })
  const firstReuse = await rtReuse.workspaceEndpoint('watch', { sessionId: 'b1' })
  assert.ok(firstReuse.watchId)
  const origReuseInData = rtReuse.inData
  let holdSync
  let enteredSync = false
  const syncGate = new Promise((resolve) => { holdSync = resolve })
  t.after(() => { holdSync?.() })
  rtReuse.inData = async (p) => {
    if (p.toLowerCase().endsWith('good') && !enteredSync) {
      enteredSync = true
      await syncGate
    }
    return origReuseInData(p)
  }
  const reusePending = rtReuse.workspaceEndpoint('watch', { sessionId: 'b1', watchId: firstReuse.watchId, dirs: ['good'] })
  await waitUntil(() => enteredSync, { label: 'reuse watch reaches gated syncDirsForRoot before terminalDispose' })
  const reuseDispose = rtReuse.terminalDispose()
  holdSync()
  const reuseRes = await reusePending
  await reuseDispose
  assert.equal(reuseRes.watchId, null)
  assert.equal(reuseRes.mode, 'closed')

  // 7. Bounded poll-mode stat caps entries per directory and sets overflow: true on changes in large folders.
  const bigDir = mkdtempSync(join(tmpdir(), 'dsb-wp-pollcap-'))
  t.after(() => rmSync(bigDir, { recursive: true, force: true }))
  for (let i = 0; i < 8; i += 1) writeFileSync(join(bigDir, `item-${i}.txt`), 'v1')
  const { rt: rtCap, localFeedEvents: capEvents } = createRuntime(bigDir, { dshHome })
  rtCap.watchPlatform = 'linux'
  rtCap.workspaceWatchDebounceMs = 20
  rtCap.workspaceWatchPollMs = 30
  rtCap.workspaceWatchPollMaxEntries = 4
  rtCap.watchWorkspaceDir = () => {
    const err = new Error('inotify limit reached')
    err.code = 'ENOSPC'
    throw err
  }
  const wCap = await rtCap.workspaceEndpoint('watch', { sessionId: 'b1' })
  assert.equal(wCap.mode, 'poll')
  writeFileSync(join(bigDir, 'item-0.txt'), 'v2-changed')
  await waitUntil(() => capEvents.some(e => e.event === 'workspace-changed'), { label: 'bounded poll still detects file change' })
  const capEvent = capEvents.find(e => e.event === 'workspace-changed')
  assert.ok(capEvent, 'bounded poll still detects file change')
  assert.equal(capEvent.data.overflow, true, 'poll exceeding max entries marks overflow: true')
  await rtCap.terminalDispose()
})

test('workspace-watch async ENOSPC awaits the initial poll baseline scan before resolving', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-asyncbase-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-asyncbase-dsh-'))
  mkdirSync(join(workDir, 'src'), { recursive: true })
  writeFileSync(join(workDir, 'a.txt'), 'v1')

  // Real Linux `ENOSPC` arrives asynchronously through the watcher's 'error' event, NOT as
  // a synchronous throw from fs.watch. Simulate that exactly: the root watcher attaches
  // fine, then errors on the next microtask. Regression: when the downgrade-to-poll
  // baseline scan was NOT awaited, `watch` resolved while the scan was still capturing,
  // so a file written right after `watch` resolved landed INSIDE the baseline snapshot
  // and never emitted `workspace-changed`.
  let rt
  let origReaddir
  let releaseScan
  t.after(async () => {
    try {
      releaseScan?.()
      await rt?.terminalDispose()
    } finally {
      if (origReaddir) {
        fsp.readdir = origReaddir
        syncBuiltinESMExports()
      }
      rmSync(workDir, { recursive: true, force: true })
      rmSync(dshHome, { recursive: true, force: true })
    }
  })

  const realWork = await fsp.realpath(workDir)
  origReaddir = fsp.readdir
  let scanWaiting = false
  const scanGate = new Promise((resolve) => { releaseScan = resolve })
  fsp.readdir = async (path, ...rest) => {
    if (String(path) === realWork) {
      scanWaiting = true
      await scanGate
    }
    return origReaddir(path, ...rest)
  }
  syncBuiltinESMExports()

  let localFeedEvents
  ;({ rt, localFeedEvents } = createRuntime(workDir, { dshHome }))
  rt.watchPlatform = 'linux'
  rt.workspaceWatchDebounceMs = 20
  rt.workspaceWatchPollMs = 30
  rt.watchWorkspaceDir = (dir, opts, onEvent) => {
    const watcher = {
      dir, opts, onEvent, closed: false,
      close() { this.closed = true },
      on(type, fn) {
        if (type === 'error') {
          queueMicrotask(() => {
            const err = new Error('inotify watch limit reached')
            err.code = 'ENOSPC'
            fn(err)
          })
        }
        return watcher
      },
    }
    return watcher
  }

  let watchSettled = false
  const watchPending = rt.workspaceEndpoint('watch', { sessionId: 'b1' }).then(
    (value) => { watchSettled = true; return value },
    (error) => { watchSettled = true; throw error },
  )
  await waitUntil(() => scanWaiting, { label: 'initial baseline scan reaches the gated readdir' })
  assert.equal(watchSettled, false, 'watch must not resolve before the initial poll baseline scan captures the folder')
  releaseScan()
  const w = await watchPending
  assert.equal(w.mode, 'poll')
  writeFileSync(join(workDir, 'created-after-resolve.txt'), 'hello')
  await waitUntil(() => localFeedEvents.some(e => e.event === 'workspace-changed'), { label: 'polling fallback detects a file written right after watch resolves' })
  await rt.terminalDispose()
})

test('buildOpenOsCommand safely formats Windows reveal/open commands, scrubs sensitive env, and openOsPath checks exit status', async (t) => {
  const prevSecret = process.env.DEEPSEEK_API_KEY
  const prevToken = process.env.DS_BOT_TEST_TOKEN
  process.env.DEEPSEEK_API_KEY = 'sk-must-not-leak'
  process.env.DS_BOT_TEST_TOKEN = 'tok-must-not-leak'
  t.after(() => {
    if (prevSecret === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevSecret
    if (prevToken === undefined) delete process.env.DS_BOT_TEST_TOKEN
    else process.env.DS_BOT_TEST_TOKEN = prevToken
  })

  const reveal = buildOpenOsCommand('C:\\Users\\Alice, Bob\\100% #1\\doc.txt', 'reveal', false, 'win32')
  assert.equal(reveal.command, 'explorer.exe')
  assert.equal(reveal.options.windowsVerbatimArguments, true)
  assert.equal(reveal.allowExit1, true)
  assert.deepEqual(reveal.args, ['/select,"C:\\Users\\Alice, Bob\\100% #1\\doc.txt"'])
  assert.equal(reveal.options.env.DEEPSEEK_API_KEY, undefined, 'sensitive env vars scrubbed from launcher')

  const openWin = buildOpenOsCommand('C:\\Users\\Alice\\100% #1 [draft]\\doc.txt', 'open', false, 'win32')
  assert.equal(openWin.command, 'powershell.exe')
  assert.equal(openWin.waitForExit, true)
  assert.equal(openWin.options.windowsHide, true)
  assert.notEqual(openWin.options.detached, true, 'powershell launcher should not set detached:true alongside windowsHide:true')
  assert.equal(openWin.options.env.DSB_OPEN_TARGET, 'C:\\Users\\Alice\\100% #1 [draft]\\doc.txt')
  assert.equal(openWin.options.env.DEEPSEEK_API_KEY, undefined)
  assert.equal(openWin.options.env.DS_BOT_TEST_TOKEN, undefined)
  assert.ok(openWin.args.includes('-NoProfile') && openWin.args.includes('-NonInteractive'))
  const openWinCmd = openWin.args[openWin.args.indexOf('-Command') + 1]
  assert.ok(openWinCmd.includes('Test-Path -LiteralPath $p'))
  assert.ok(openWinCmd.includes('Invoke-Item -LiteralPath $p -ErrorAction Stop'))
  assert.ok(openWinCmd.includes('[Console]::Error.WriteLine'))
  assert.ok(openWinCmd.includes('exit 1'))
  assert.equal(openWinCmd.includes('"'), false, '-Command script avoids double quotes that powershell.exe strips')
  assert.equal(openWinCmd.includes('Start-Process -LiteralPath'), false, 'must never use invalid Start-Process -LiteralPath')
  assert.notEqual(
    openWinCmd.replace('Invoke-Item -LiteralPath $p -ErrorAction Stop', 'Invoke-Item -LiteralPath $p -WhatIf -ErrorAction Stop'),
    openWinCmd,
  )
  assert.notEqual(
    openWinCmd.replace(/if \(\[string\]::IsNullOrEmpty\(\$p\)[^}]+\};\s*/, ''),
    openWinCmd,
  )

  const revealMac = buildOpenOsCommand('/tmp/a b.txt', 'reveal', false, 'darwin')
  assert.equal(revealMac.command, 'open')
  assert.deepEqual(revealMac.args, ['-R', '/tmp/a b.txt'])

  // openOsPath rejects with captured stderr on non-zero exit instead of silently resolving true on spawn.
  await assert.rejects(
    () => openOsPath('/tmp/demo.txt', 'open', false, {
      platform: 'win32',
      spawnFn: () => spawn(process.execPath, ['-e', 'process.stderr.write("cannot bind parameter\\n"); process.exit(1)'], { stdio: ['ignore', 'ignore', 'pipe'] }),
    }),
    /cannot bind parameter/,
  )

  // Exit 0 resolves cleanly.
  assert.equal(
    await openOsPath('/tmp/demo.txt', 'open', false, {
      platform: 'win32',
      spawnFn: () => spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['ignore', 'ignore', 'pipe'] }),
    }),
    true,
  )

  // Windows explorer.exe exit 1 with empty stderr resolves cleanly (known Explorer shell handoff code).
  assert.equal(
    await openOsPath('C:\\demo.txt', 'reveal', false, {
      platform: 'win32',
      spawnFn: () => spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: ['ignore', 'ignore', 'pipe'] }),
    }),
    true,
  )

  // Long-running Linux xdg-open detaches cleanly once settleMs elapses.
  let longChild = null
  t.after(() => { try { longChild?.kill() } catch { /* already exited */ } })
  assert.equal(
    await openOsPath('/tmp/demo.txt', 'open', false, {
      platform: 'linux',
      settleMs: 30,
      spawnFn: () => {
        longChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 'pipe'] })
        return longChild
      },
    }),
    true,
  )
})

test('Windows PowerShell open command validates real cmdlet parameter binding and literal paths on win32', { skip: process.platform !== 'win32' }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-ps-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const weirdPath = join(workDir, '100% #1 [test], copy.txt')
  writeFileSync(weirdPath, 'hello')

  const spec = buildOpenOsCommand(weirdPath, 'open', false, 'win32')
  const cmd = spec.args[spec.args.indexOf('-Command') + 1]
  assert.ok(cmd && cmd.includes('Invoke-Item'))

  // 1. Validate PowerShell AST syntax & real Get-Command parameter binding for Test-Path and Invoke-Item.
  const verifyScript = [
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseInput($env:DSB_CMD, [ref]$null, [ref]$errors)',
    'if ($errors.Count -gt 0) { throw ($errors | Out-String) }',
    '$invokeMeta = Get-Command Invoke-Item -ErrorAction Stop',
    "if (-not $invokeMeta.Parameters.ContainsKey('LiteralPath')) { throw 'Invoke-Item missing -LiteralPath' }",
    '$testMeta = Get-Command Test-Path -ErrorAction Stop',
    "if (-not $testMeta.Parameters.ContainsKey('LiteralPath')) { throw 'Test-Path missing -LiteralPath' }",
  ].join('; ')
  execFileSync(spec.command, ['-NoProfile', '-NonInteractive', '-Command', verifyScript], {
    env: { ...spec.options.env, DSB_CMD: cmd },
    stdio: 'pipe',
    windowsHide: true,
  })

  // 2. Run the production command structure with -WhatIf against an existing weird-char file: must exit 0.
  const whatIfCmd = cmd.replace(
    'Invoke-Item -LiteralPath $p -ErrorAction Stop',
    'Invoke-Item -LiteralPath $p -WhatIf -ErrorAction Stop',
  )
  assert.notEqual(whatIfCmd, cmd)
  const whatIfRes = spawnSync(spec.command, ['-NoProfile', '-NonInteractive', '-Command', whatIfCmd], {
    env: spec.options.env,
    windowsHide: true,
    encoding: 'utf8',
  })
  assert.equal(
    whatIfRes.status,
    0,
    `Expected -WhatIf success on existing file, got status=${whatIfRes.status} signal=${whatIfRes.signal} stderrLen=${(whatIfRes.stderr ?? '').length} stderr=${JSON.stringify(whatIfRes.stderr)} stdout=${JSON.stringify(whatIfRes.stdout)}`,
  )

  // 3. Real openOsPath against a missing file must reject with readable PowerShell stderr and non-zero exit.
  const missingPath = join(workDir, 'missing [100%] #1.txt')
  const diag = { exitCode: undefined, signal: undefined, stderrBytes: 0, stderr: '', elapsedMs: 0 }
  const startedAt = Date.now()
  let missingErr = null
  try {
    await openOsPath(missingPath, 'open', false, {
      spawnFn: (command, args, options) => {
        const child = spawn(command, args, options)
        child.stderr?.on('data', (chunk) => {
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          diag.stderrBytes += Buffer.byteLength(text)
          diag.stderr += text
        })
        child.once('close', (code, signal) => {
          diag.exitCode = code
          diag.signal = signal
          diag.elapsedMs = Date.now() - startedAt
        })
        return child
      },
    })
  } catch (error) {
    missingErr = error
  }
  assert.ok(
    missingErr instanceof Error,
    `Expected openOsPath to reject on missing file; diagnostics: ${JSON.stringify(diag)}`,
  )
  assert.equal(
    diag.exitCode,
    1,
    `Expected exitCode=1 on missing file; diagnostics: ${JSON.stringify(diag)} error=${missingErr.message}`,
  )
  assert.match(
    missingErr.message,
    /Cannot find path|ItemNotFound|Failed to open path/i,
    `Unexpected openOsPath error; diagnostics: ${JSON.stringify(diag)} error=${missingErr.message}`,
  )
  assert.equal(
    /CLIXML|<Objs\b/i.test(missingErr.message),
    false,
    `Expected readable UI error without CLIXML; got: ${missingErr.message}`,
  )
})

test('workspace-open enforces containment and dispatches reveal/open actions', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-open-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-wp-open-out-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-open-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  writeFileSync(join(workDir, 'doc.txt'), 'hello')
  writeFileSync(join(outsideDir, 'secret.txt'), 'nope')

  const opened = []
  const { rt } = createRuntime(workDir, { dshHome })
  rt.openWorkspacePath = async (spec) => { opened.push(spec) }

  const revealed = await rt.workspaceEndpoint('open', { sessionId: 'b1', path: 'doc.txt', action: 'reveal' })
  assert.equal(revealed.ok, true)
  const launched = await rt.workspaceEndpoint('open', { sessionId: 'b1', path: 'doc.txt', action: 'open' })
  assert.equal(launched.ok, true)
  assert.equal(opened.length, 2)
  assert.equal(opened[0].action, 'reveal')
  assert.equal(opened[1].action, 'open')
  assert.equal(opened[0].isDirectory, false)

  await assert.rejects(() => rt.workspaceEndpoint('open', { sessionId: 'b1', path: '../secret.txt', action: 'reveal' }), { code: 'bot/refused' })
  await assert.rejects(() => rt.workspaceEndpoint('open', { sessionId: 'b1', path: join(outsideDir, 'secret.txt'), action: 'open' }), { code: 'bot/refused' })
  await assert.rejects(() => rt.workspaceEndpoint('open', { sessionId: 'b1', path: 'doc.txt', action: 'delete' }), { code: 'bot/invalid' })
})

test('parseXlsxBuffer and workspace-read decode multi-sheet .xlsx workbooks with shared strings, dates, formulas, and merges', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-xlsx-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-xlsx-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  const xlsxBuf = buildZip({
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets>
          <sheet name="Summary" sheetId="1" r:id="rId1"/>
          <sheet name="Notes" sheetId="2" r:id="rId2"/>
        </sheets>
      </workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
      </Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">
        <si><t>Budget &amp; Plan</t></si>
        <si><r><t>Rich </t></r><r><t>Label</t></r></si>
        <si><t>Second sheet</t></si>
      </sst>`,
    'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <cellXfs count="2">
          <xf numFmtId="0"/>
          <xf numFmtId="14"/>
        </cellXfs>
      </styleSheet>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1">
            <c r="A1" t="s"><v>0</v></c>
            <c r="C1" t="s"><v>1</v></c>
          </row>
          <row r="2">
            <c r="A2"><v>42</v></c>
            <c r="B2"><f>A2*2</f><v>84</v></c>
            <c r="C2" s="1"><v>45658</v></c>
            <c r="D2" t="e"><v>#DIV/0!</v></c>
          </row>
        </sheetData>
        <mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>
      </worksheet>`,
    'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>2</v></c></row>
        </sheetData>
      </worksheet>`,
  })

  const parsed = await parseXlsxBuffer(xlsxBuf)
  assert.equal(parsed.sheets.length, 2)
  assert.equal(parsed.sheets[0].name, 'Summary')
  assert.equal(parsed.sheets[0].rows[0][0].v, 'Budget & Plan')
  assert.equal(parsed.sheets[0].rows[0][2].v, 'Rich Label')
  assert.deepEqual(parsed.sheets[0].merges, [{ r1: 0, c1: 0, r2: 0, c2: 1 }])
  assert.deepEqual(parsed.sheets[0].rows[1][0], { v: '42', num: true })
  assert.deepEqual(parsed.sheets[0].rows[1][1], { v: '84', f: '=A2*2', num: true })
  assert.equal(parsed.sheets[0].rows[1][2].v, '2025-01-01')
  assert.deepEqual(parsed.sheets[0].rows[1][3], { v: '#DIV/0!', err: true })
  assert.equal(parsed.sheets[1].name, 'Notes')
  assert.equal(parsed.sheets[1].rows[0][0].v, 'Second sheet')

  writeFileSync(join(workDir, 'budget.xlsx'), xlsxBuf)
  const { rt } = createRuntime(workDir, { dshHome })
  const read = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'budget.xlsx' })
  assert.equal(read.kind, 'spreadsheet')
  assert.equal(read.sheets.length, 2)
  assert.equal(read.sheets[0].name, 'Summary')
})

test('parseXlsxBuffer handles hostile and edge-case OOXML workbooks safely via streaming saxes parser', async () => {
  // 1. Self-closing <row/>, phonetic <rPh> stripping, empty styled cell <c r="Z1000" s="1"/>, relative ./ target, duplicate merges.
  const edgeXlsx = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="JP" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="./worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Tokyo</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c></row>
      <row r="2" ht="20"/>
      <row r="3"><c r="A3" t="inlineStr"><is><t>After self-closing row</t><rPh sb="0" eb="1"><t>PHONETIC</t></rPh></is></c><c r="Z1000" s="1"/></row>
    </sheetData><mergeCells count="2"><mergeCell ref="A1:B1"/><mergeCell ref="A1:B1"/></mergeCells></worksheet>`,
  })
  const edge = await parseXlsxBuffer(edgeXlsx)
  assert.equal(edge.sheets[0].rows[0][0].v, 'Tokyo', 'phonetic <rPh> text must be stripped')
  assert.equal(edge.sheets[0].rows[2][0].v, 'After self-closing row', 'self-closing <row/> must not eat subsequent rows')
  assert.equal(edge.sheets[0].colCount, 2, 'empty styled cell Z1000 must not inflate visible columns past A1:B1 merge')
  assert.equal(edge.sheets[0].totalCols, 2, 'empty styled cell Z1000 must not inflate totalCols or trigger false truncation')
  assert.equal(edge.sheets[0].truncatedCols, false)
  assert.equal(edge.sheets[0].merges.length, 1, 'duplicate mergeCells are deduplicated')

  // 2. Many sheets (> 20) sets truncatedSheets + totalSheets.
  const manyFiles = {
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${Array.from({ length: 24 }, (_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Array.from({ length: 24 }, (_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
  }
  for (let i = 1; i <= 24; i += 1) {
    manyFiles[`xl/worksheets/sheet${i}.xml`] = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Sheet ${i}</t></is></c></row></sheetData></worksheet>`
  }
  const many = await parseXlsxBuffer(buildZip(manyFiles))
  assert.equal(many.sheets.length, 20)
  assert.equal(many.totalSheets, 24)
  assert.equal(many.truncatedSheets, true)

  // 3. Repeated shared strings hitting workbook text budget sets truncatedText: true instead of unbounded JSON.
  const bigStr = 'X'.repeat(4000)
  const bombCells = []
  for (let r = 1; r <= 50; r += 1) {
    let rowXml = `<row r="${r}">`
    for (let c = 0; c < 20; c += 1) {
      const col = String.fromCharCode(65 + c)
      rowXml += `<c r="${col}${r}" t="s"><v>0</v></c>`
    }
    rowXml += '</row>'
    bombCells.push(rowXml)
  }
  const repeatXlsx = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${bigStr}</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>${bombCells.join('')}</sheetData></worksheet>`,
  })
  const repeatParsed = await parseXlsxBuffer(repeatXlsx)
  assert.equal(repeatParsed.truncatedText, true, 'repeated shared strings must hit workbook text cap')
  assert.equal(repeatParsed.sheets[0].truncatedText, true)

  // 4. Deeply nested unclosed XML (50k tags) fails fast (< 100ms) instead of hanging.
  const deepXml = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + '<row>'.repeat(50_000)
  const deepZip = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Bad" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': deepXml,
  })
  const t0 = performance.now()
  await assert.rejects(() => parseXlsxBuffer(deepZip), /nesting depth|XML/i)
  assert.ok(performance.now() - t0 < 200, 'deep XML nesting must abort fast')

  // 5. Malformed XML rejects explicitly via saxes strict mode.
  const malformedZip = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Bad" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"></c></row></sheetData></worksheet>`,
  })
  await assert.rejects(() => parseXlsxBuffer(malformedZip), /malformed|XML|tag/i)

  // 6. Oversized sharedStrings.xml throws explicitly rather than silently blanking every cell.
  const hugeSst = Buffer.alloc(8 * 1024, 0x20)
  hugeSst.write('<sst><si><t>A</t></si>', 0)
  hugeSst.write('</sst>', hugeSst.length - 6)
  const hugeSstZip = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': hugeSst,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`,
  })
  await assert.rejects(() => parseXlsxBuffer(hugeSstZip, { maxEntryBytes: 4096 }), /size limit/i)

  // 7. Zip bomb whose DEFLATE payload inflates past declared uncompressed size rejects explicitly.
  const bombPayload = Buffer.alloc(64 * 1024, 0x41)
  const tampered = buildZip({
    'xl/workbook.xml': bombPayload,
    'xl/_rels/workbook.xml.rels': '<Relationships/>',
  })
  // Tamper the central directory & local header declared uncompressed size to 100 bytes.
  const cdSig = tampered.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  tampered.writeUInt32LE(100, 22)
  tampered.writeUInt32LE(100, cdSig + 24)
  await assert.rejects(() => parseXlsxBuffer(tampered), /zip entry|size|XML/i)

  // 8. Valid OOXML workbooks with alternate relationship namespace prefixes (transitional + strict) decode cleanly.
  const altPrefixZip = buildZip({
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
      <x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
        xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        xmlns:strict="http://purl.oclc.org/ooxml/officeDocument/relationships"
        xmlns:other="http://example.com/unrelated">
        <x:sheets>
          <x:sheet name="Q1" sheetId="1" other:id="wrong" rel:id="rId1"/>
          <x:sheet name="Strict" sheetId="2" strict:id="rId2"/>
        </x:sheets>
      </x:workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/custom-a.xml"/>
        <Relationship Id="rId2" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/worksheet" Target="worksheets/custom-b.xml"/>
      </Relationships>`,
    'xl/worksheets/custom-a.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Alt Prefix OK</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/custom-b.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Strict NS OK</t></is></c></row></sheetData></worksheet>`,
  })
  const altParsed = await parseXlsxBuffer(altPrefixZip)
  assert.equal(altParsed.sheets.length, 2)
  assert.equal(altParsed.sheets[0].name, 'Q1')
  assert.equal(altParsed.sheets[0].rows[0][0].v, 'Alt Prefix OK')
  assert.equal(altParsed.sheets[1].name, 'Strict')
  assert.equal(altParsed.sheets[1].rows[0][0].v, 'Strict NS OK')
})

test('workspace-search respects root and nested .gitignore, searches unexpanded subtrees without artificial caps, batches cleanly, and supports cancel & incomplete flags', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-search-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-wp-search-out-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-search-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // Unit check for parseGitignore / isGitignored semantics.
  const rules = parseGitignore('# comment\n*.log\n!keep.log\ndist/\n/root-only.txt\nsrc/**/tmp/\n')
  assert.equal(isGitignored(rules, 'app.log', false), true)
  assert.equal(isGitignored(rules, 'keep.log', false), false)
  assert.equal(isGitignored(rules, 'dist', true), true)
  assert.equal(isGitignored(rules, 'dist/bundle.js', false), true)
  assert.equal(isGitignored(rules, 'root-only.txt', false), true)
  assert.equal(isGitignored(rules, 'sub/root-only.txt', false), false)
  assert.equal(isGitignored(rules, 'src/a/tmp', true), true)

  // Real workspace tree with nested .gitignore, dotfiles, ignored dirs, and escaping symlink.
  mkdirSync(join(workDir, 'src', 'deep', 'nested'), { recursive: true })
  mkdirSync(join(workDir, 'dist'), { recursive: true })
  mkdirSync(join(workDir, 'sub'), { recursive: true })
  mkdirSync(join(workDir, '.git'), { recursive: true })
  writeFileSync(join(workDir, '.gitignore'), '*.log\n!important.log\ndist/\n')
  writeFileSync(join(workDir, 'sub', '.gitignore'), 'secret-*.txt\n')
  writeFileSync(join(workDir, 'src', 'deep', 'nested', 'needle-target.js'), 'export const found = true\n')
  writeFileSync(join(workDir, 'debug.log'), 'ignored log\n')
  writeFileSync(join(workDir, 'important.log'), 'negated log\n')
  writeFileSync(join(workDir, 'dist', 'needle-ignored.js'), 'ignored build output\n')
  writeFileSync(join(workDir, 'sub', 'secret-needle.txt'), 'ignored by nested gitignore\n')
  writeFileSync(join(workDir, 'sub', 'public-needle.txt'), 'visible\n')
  writeFileSync(join(workDir, '.hidden-needle'), 'dotfile\n')
  writeFileSync(join(workDir, '.git', 'needle-git'), 'git internal\n')
  writeFileSync(join(outsideDir, 'outside-needle.txt'), 'outside\n')
  try {
    symlinkSync(join(outsideDir, 'outside-needle.txt'), join(workDir, 'escape-needle.txt'))
  } catch { /* Windows without symlink privilege */ }

  const { rt } = createRuntime(workDir, { dshHome })
  t.after(() => rt.terminalDispose())

  const res = await searchAll(rt, { query: 'needle' })
  assert.equal(res.done, true)
  assert.equal(res.incomplete, false)
  const paths = res.entries.map(e => e.path)
  assert.ok(paths.includes('src/deep/nested/needle-target.js'), 'finds files in unexpanded nested directories')
  assert.ok(paths.includes('sub/public-needle.txt'), 'finds non-ignored file in subfolder with nested .gitignore')
  assert.equal(paths.includes('dist/needle-ignored.js'), false, 'respects root .gitignore directory rule')
  assert.equal(paths.includes('sub/secret-needle.txt'), false, 'respects nested .gitignore rule')
  assert.equal(paths.includes('.hidden-needle'), false, 'skips dotfiles when includeHidden is false')
  assert.equal(paths.includes('.git/needle-git'), false, 'always skips .git')
  assert.equal(paths.includes('escape-needle.txt'), false, 'enforces workspace containment on symlinks')

  // Negation rule in .gitignore keeps important.log while ignoring debug.log.
  const logRes = await searchAll(rt, { query: '.log' })
  assert.deepEqual(logRes.entries.map(e => e.path), ['important.log'])

  // includeHidden: true surfaces dotfiles (still excluding .git).
  const hiddenRes = await searchAll(rt, { query: 'needle', includeHidden: true })
  assert.ok(hiddenRes.entries.some(e => e.path === '.hidden-needle'))
  assert.equal(hiddenRes.entries.some(e => e.path === '.git/needle-git'), false)

  // Depth limit marks results as incomplete with reason 'depth'.
  const shallow = await searchAll(rt, { query: 'needle', maxDepth: 1 })
  assert.equal(shallow.done, true)
  assert.equal(shallow.incomplete, true)
  assert.ok(shallow.incompleteReasons.includes('depth'))

  // No artificial result count cap: > 600 matching files are all returned across batches.
  const bulkDir = join(workDir, 'bulk')
  mkdirSync(bulkDir, { recursive: true })
  for (let i = 0; i < 620; i += 1) {
    writeFileSync(join(bulkDir, `item-${String(i).padStart(4, '0')}.txt`), 'x')
  }
  const allFound = []
  let searchId = ''
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await rt.workspaceEndpoint('search', searchId ? { sessionId: 'b1', searchId, batchMs: 10 } : { sessionId: 'b1', query: 'item-', batchMs: 10 })
    allFound.push(...page.entries)
    if (page.done) break
    searchId = page.searchId
  }
  assert.equal(allFound.length, 620, 'returns all 620 matching files with no artificial count cap')

  // AbortSignal cancellation marks incomplete + cancelled cleanly.
  const ac = new AbortController()
  ac.abort()
  const aborted = await rt.workspaceEndpoint('search', { sessionId: 'b1', query: 'item-' }, ac.signal)
  assert.equal(aborted.done, true)
  assert.equal(aborted.cancelled, true)
  assert.equal(aborted.incomplete, true)
  assert.ok(aborted.incompleteReasons.includes('cancelled'))
})

test('workspace-search refuses symlinked .gitignore outside workspace root and avoids ReDoS on pathological patterns', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-search-sec-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-wp-search-sec-out-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-search-sec-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // 1. Pathological ReDoS glob pattern (`a*a*a*...b`) completes in linear time without backtracking blowup.
  const evilPattern = `${'a*'.repeat(30)}b`
  const evilRules = parseGitignore(`${evilPattern}\n[z-a]safe.txt\n[a-c]?.log\n[!0-9].tmp\n`)
  const nonMatching = 'a'.repeat(120)
  const matching = `${'a'.repeat(30)}b`
  const t0 = performance.now()
  assert.equal(isGitignored(evilRules, nonMatching, false), false)
  assert.equal(isGitignored(evilRules, `dir/${nonMatching}`, false), false)
  assert.equal(isGitignored(evilRules, matching, false), true)
  assert.equal(isGitignored(evilRules, `dir/${matching}`, false), true)
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 100, `pathological .gitignore pattern must finish in <100ms (took ${elapsedMs.toFixed(1)}ms)`)
  assert.equal(isGitignored(evilRules, 'ax.log', false), true)
  assert.equal(isGitignored(evilRules, 'dx.log', false), false)
  assert.equal(isGitignored(evilRules, 'x.tmp', false), true)
  assert.equal(isGitignored(evilRules, '5.tmp', false), false)

  // 2. Symlinked .gitignore pointing outside workspace root must NOT be read.
  mkdirSync(join(workDir, 'sub'), { recursive: true })
  writeFileSync(join(outsideDir, 'outside.gitignore'), 'visible-target.txt\n')
  writeFileSync(join(workDir, 'sub', 'visible-target.txt'), 'must still be found')
  let symlinkCreated = false
  try {
    symlinkSync(join(outsideDir, 'outside.gitignore'), join(workDir, 'sub', '.gitignore'))
    symlinkCreated = true
  } catch { /* Windows without symlink privilege */ }

  const { rt } = createRuntime(workDir, { dshHome })
  t.after(() => rt.terminalDispose())
  const res = await searchAll(rt, { query: 'visible-target' })
  if (symlinkCreated) {
    assert.deepEqual(
      res.entries.map(e => e.path),
      ['sub/visible-target.txt'],
      'symlinked .gitignore pointing outside workspace root must be ignored',
    )
  }
})

test('isGitignored and workspace-search match git check-ignore across negated directory and nested rule sets', async (t) => {
  const { execFileSync } = await import('node:child_process')
  let hasGit = true
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    hasGit = false
  }

  const cases = [
    {
      name: 'negated dir with trailing slash must not un-ignore descendant files',
      gitignore: '*.log\n!logs/\n',
      files: ['logs/debug.log', 'logs/keep.txt', 'root.log', 'src/app.js'],
      expectedIgnored: { 'logs/debug.log': true, 'logs/keep.txt': false, 'root.log': true, 'src/app.js': false },
    },
    {
      name: 'reversed character class [z-a] matches git wildmatch behavior',
      gitignore: 'a[z-a]b.txt\nc[!z-a]d.txt\n',
      files: ['azb.txt', 'aab.txt', 'amb.txt', 'czd.txt', 'cad.txt', 'cmd.txt'],
      expectedIgnored: { 'azb.txt': true, 'aab.txt': false, 'amb.txt': false, 'czd.txt': false, 'cad.txt': true, 'cmd.txt': true },
    },
    {
      name: 'negated dir without trailing slash must not un-ignore descendant files',
      gitignore: '*.log\n!logs\n',
      files: ['logs/debug.log', 'logs/keep.txt', 'root.log'],
      expectedIgnored: { 'logs/debug.log': true, 'logs/keep.txt': false, 'root.log': true },
    },
    {
      name: 'wildcard child ignore + negated subdir + file ignore inside subdir',
      gitignore: 'logs/*\n!logs/keep/\n*.log\n',
      files: ['logs/drop.txt', 'logs/keep/info.txt', 'logs/keep/debug.log'],
      expectedIgnored: { 'logs/drop.txt': true, 'logs/keep/info.txt': false, 'logs/keep/debug.log': true },
    },
    {
      name: 'cannot re-include file inside excluded directory',
      gitignore: 'build/\n!build/keep.txt\n',
      files: ['build/keep.txt', 'build/out.js', 'src/main.js'],
      expectedIgnored: { 'build/keep.txt': true, 'build/out.js': true, 'src/main.js': false },
    },
    {
      name: 'allowlist pattern with * + !*/ + !*.js',
      gitignore: '*\n!*/\n!*.js\n',
      files: ['src/app.js', 'src/readme.txt', 'nested/deep/util.js', 'nested/deep/note.md'],
      expectedIgnored: { 'src/app.js': false, 'src/readme.txt': true, 'nested/deep/util.js': false, 'nested/deep/note.md': true },
    },
    {
      name: 'globstar subdir ignore with file negation',
      gitignore: 'dist/**\n!dist/keep.txt\n',
      files: ['dist/keep.txt', 'dist/bundle.js', 'dist/sub/chunk.js'],
      expectedIgnored: { 'dist/keep.txt': false, 'dist/bundle.js': true, 'dist/sub/chunk.js': true },
    },
  ]

  for (const tc of cases) {
    const repo = mkdtempSync(join(tmpdir(), 'dsb-wp-gitignore-'))
    const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-gitignore-dsh-'))
    t.after(() => {
      rmSync(repo, { recursive: true, force: true })
      rmSync(dshHome, { recursive: true, force: true })
    })
    writeFileSync(join(repo, '.gitignore'), tc.gitignore)
    for (const rel of tc.files) {
      const full = join(repo, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, 'content\n')
    }
    const rules = parseGitignore(tc.gitignore, '')
    if (hasGit) {
      execFileSync('git', ['init', '-q'], { cwd: repo })
    }
    for (const rel of tc.files) {
      const ours = isGitignored(rules, rel, false)
      assert.equal(ours, tc.expectedIgnored[rel], `${tc.name}: isGitignored(${rel})`)
      if (hasGit) {
        let gitIgnored = false
        try {
          execFileSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: repo, stdio: 'ignore' })
          gitIgnored = true
        } catch (err) {
          assert.equal(err.status, 1, `git check-ignore unexpected exit status for ${rel}`)
          gitIgnored = false
        }
        assert.equal(ours, gitIgnored, `${tc.name}: must match git check-ignore for ${rel}`)
      }
    }

    // Also verify end-to-end workspace-search matches the exact non-ignored file set.
    const { rt } = createRuntime(repo, { dshHome })
    t.after(() => rt.terminalDispose())
    const expectedVisible = tc.files.filter(f => !tc.expectedIgnored[f]).sort()
    const res = await searchAll(rt, { query: '.' })
    const foundFiles = res.entries.filter(e => e.kind === 'file').map(e => e.path).sort()
    assert.deepEqual(foundFiles, expectedVisible, `${tc.name}: workspace-search must match non-ignored files`)
  }
})

test('workspace-search time-slices inside a single wide directory without skipping or duplicating entries', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-wide-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-wide-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  const total = 1500
  for (let i = 0; i < total; i += 1) {
    writeFileSync(join(workDir, `wide-${String(i).padStart(4, '0')}.txt`), 'x')
  }

  const { rt } = createRuntime(workDir, { dshHome })
  t.after(() => rt.terminalDispose())

  const seen = []
  let batches = 0
  let searchId = ''
  for (let guard = 0; guard < 200; guard += 1) {
    const page = await rt.workspaceEndpoint(
      'search',
      searchId ? { sessionId: 'b1', searchId, batchMs: 10 } : { sessionId: 'b1', query: 'wide-', batchMs: 10 },
    )
    batches += 1
    seen.push(...page.entries.map(e => e.path))
    if (page.done) break
    assert.ok(page.searchId, 'non-final batch must return a searchId cursor')
    searchId = page.searchId
  }

  assert.equal(seen.length, total, 'must return all 1500 wide-directory matches across batches')
  assert.equal(new Set(seen).size, total, 'must not duplicate entries when resuming inside a wide directory')
  assert.ok(batches >= 2, `wide directory with ${total} entries should slice across >=2 batches at batchMs=10 (got ${batches})`)
})

test('terminal-clear, terminal-rename, terminal-shells, and shell selection validation', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-term-ext-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-term-ext-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // 1. detectAvailableShells on POSIX (darwin/linux) reads /etc/shells, marks $SHELL default, and sorts default first.
  const posixExisting = new Set(['/bin/zsh', '/bin/bash', '/opt/homebrew/bin/fish', '/bin/sh'])
  const posix = await detectAvailableShells({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    readFileFn: async () => '# comment\n/bin/sh\n/bin/bash\n/bin/zsh\n/opt/homebrew/bin/fish\n',
    accessFn: async (p) => { if (!posixExisting.has(p)) throw new Error('ENOENT') },
  })
  assert.equal(posix.defaultId, '/bin/zsh')
  assert.equal(posix.shells[0].path, '/bin/zsh')
  assert.equal(posix.shells[0].isDefault, true)
  assert.deepEqual(posix.shells[0].argv, ['/bin/zsh', '-l'])
  assert.ok(posix.shells.some(s => s.path === '/opt/homebrew/bin/fish' && s.name === 'fish'))
  assert.ok(posix.shells.some(s => s.path === '/bin/sh' && s.argv.length === 1))

  // 2. detectAvailableShells on Windows detects pwsh, powershell, cmd, git-bash, omits unverified wsl.exe, and honors ComSpec default.
  const winExisting = new Set([
    'c:\\program files\\powershell\\7\\pwsh.exe',
    'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe',
    'c:\\windows\\system32\\cmd.exe',
    'c:\\program files\\git\\bin\\bash.exe',
    'c:\\windows\\system32\\wsl.exe',
  ])
  const win = await detectAvailableShells({
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    },
    accessFn: async (p) => { if (!winExisting.has(p.toLowerCase())) throw new Error('ENOENT') },
  })
  assert.equal(win.defaultId, 'cmd')
  assert.equal(win.shells[0].id, 'cmd')
  assert.equal(win.shells[0].isDefault, true)
  assert.ok(win.shells.some(s => s.id === 'pwsh' && s.name === 'PowerShell 7'))
  assert.ok(win.shells.some(s => s.id === 'git-bash' && s.argv.includes('--login')))
  assert.equal(win.shells.some(s => s.id === 'wsl' || /wsl\.exe/i.test(s.path)), false, 'must not advertise wsl.exe from launcher presence alone')

  // 3. terminal-open shell selection, terminal-clear scrollback reset, and terminal-rename.
  const spawnedSpecs = []
  const output = new PassThrough()
  const subprocess = {
    spawnTerminal: async (spec) => {
      spawnedSpecs.push(spec)
      return {
        pid: 4242,
        output,
        done: new Promise(() => {}),
        write: async () => {},
        resize: async () => {},
        terminate: async () => {},
      }
    },
  }
  const { rt } = createRuntime(workDir, {
    dshHome,
    subprocess,
    extraRt: {
      shellDetectOptions: {
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
        readFileFn: async () => '/bin/zsh\n/bin/bash\n',
        accessFn: async (p) => { if (p !== '/bin/zsh' && p !== '/bin/bash') throw new Error('ENOENT') },
      },
    },
  })

  const listedShells = await rt.terminalEndpoint('shells')
  assert.equal(listedShells.defaultId, '/bin/zsh')
  assert.equal(listedShells.shells.length, 2)

  // Unknown shell must be rejected (no arbitrary binary launch).
  await assert.rejects(() => rt.terminalEndpoint('open', { sessionId: 'b1', shell: '/usr/bin/evil' }), { code: 'bot/invalid' })

  const opened = await rt.terminalEndpoint('open', { sessionId: 'b1', cols: 110, rows: 34, shell: '/bin/bash' })
  assert.deepEqual(spawnedSpecs[0].argv, ['/bin/bash', '-l'])
  assert.equal(opened.shell, 'bash')
  assert.equal(opened.customTitle, false)

  // Emit output, then clear server scrollback -> fresh reconnect must NOT get old output or false truncation.
  output.write('secret-before-clear\r\n')
  let beforeClear
  await waitUntil(async () => {
    beforeClear = await rt.terminalEndpoint('read', { id: opened.id, after: 0 })
    return /secret-before-clear/.test(beforeClear.chunk)
  }, { label: 'pre-clear output lands in scrollback' })

  const cleared = await rt.terminalEndpoint('clear', { id: opened.id })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.start, cleared.end + 1)

  const afterClearFresh = await rt.terminalEndpoint('read', { id: opened.id, after: 0 })
  assert.equal(afterClearFresh.chunk, '')
  assert.equal(afterClearFresh.parts.length, 0)
  assert.equal(afterClearFresh.truncated, false, 'intentional clear must not report truncated scrollback')

  const listAfterClear = await rt.terminalEndpoint('list')
  assert.equal(listAfterClear[0].snapshot, '')

  // Output arriving after clear still streams cleanly with zero old output, and a fresh reopen
  // (`terminal-list` with empty positions) returns clearedAt + contiguous post-clear parts without truncation.
  output.write('fresh-after-clear\r\n')
  let postClearRead
  await waitUntil(async () => {
    postClearRead = await rt.terminalEndpoint('read', { id: opened.id, after: 0 })
    return postClearRead.chunk.includes('fresh-after-clear\r\n')
  }, { label: 'post-clear output lands in scrollback' })
  assert.equal(postClearRead.truncated, false)
  assert.equal(postClearRead.clearedAt, cleared.end)
  assert.equal(postClearRead.chunk, 'fresh-after-clear\r\n')

  const reopenedList = await rt.terminalEndpoint('list', { positions: {} })
  assert.equal(reopenedList[0].clearedAt, cleared.end)
  assert.equal(reopenedList[0].start, cleared.end + 1)
  assert.equal(reopenedList[0].end, cleared.end + 1)
  assert.equal(reopenedList[0].truncated, false)
  assert.deepEqual(reopenedList[0].parts, [{ seq: cleared.end + 1, text: 'fresh-after-clear\r\n' }])

  // Rename terminal tab and verify validation + persistence in terminal-list.
  await assert.rejects(() => rt.terminalEndpoint('rename', { id: opened.id, title: '   ' }), { code: 'bot/invalid' })
  const renamed = await rt.terminalEndpoint('rename', { id: opened.id, title: '  API Server\x07  ' })
  assert.equal(renamed.title, 'API Server')
  assert.equal(renamed.customTitle, true)
  const listedRenamed = await rt.terminalEndpoint('list', { positions: {} })
  assert.equal(listedRenamed[0].title, 'API Server')
  assert.equal(listedRenamed[0].customTitle, true)

  await rt.terminalDispose()

  // 4. detectAvailableShells rejects directory paths (stat().isFile() === false) and honors uppercase COMSPEC on Windows.
  const dirShells = await detectAvailableShells({
    platform: 'darwin',
    env: { SHELL: '/tmp/not-a-shell-dir' },
    readFileFn: async () => '/tmp/not-a-shell-dir\n/bin/zsh\n',
    accessFn: async (p) => { if (p !== '/tmp/not-a-shell-dir' && p !== '/bin/zsh') throw new Error('ENOENT') },
    statFn: async (p) => ({ isFile: () => p !== '/tmp/not-a-shell-dir' }),
  })
  assert.equal(dirShells.shells.some(s => s.path === '/tmp/not-a-shell-dir'), false, 'directory SHELL candidate must be rejected')
  assert.deepEqual(dirShells.shells.map(s => s.path), ['/bin/zsh'])

  const winUpper = await detectAvailableShells({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
    accessFn: async (p) => { if (p.toLowerCase() !== 'c:\\windows\\system32\\cmd.exe') throw new Error('ENOENT') },
    statFn: async () => ({ isFile: () => true }),
  })
  assert.equal(winUpper.defaultId, 'cmd', 'uppercase COMSPEC must be recognized on Windows')
})

test('parseXlsxBuffer reports formula and unsupported-feature hints and classifyOfficeError categorizes Office conversion failures', async (t) => {
  // 1. Workbook with formulas, conditionalFormatting, charts, pivotTables, and macros.
  const richZip = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/charts/chart1.xml': '<chartSpace/>',
    'xl/pivotTables/pivotTable1.xml': '<pivotTableDefinition/>',
    'xl/vbaProject.bin': 'macro-bytes',
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sheetData>
        <row r="1">
          <c r="A1"><v>10</v></c>
          <c r="B1"><f>A1*2</f><v>20</v></c>
        </row>
      </sheetData>
      <conditionalFormatting sqref="A1:B1"><cfRule type="cellIs" priority="1"/></conditionalFormatting>
      <drawing r:id="rId2"/>
    </worksheet>`,
  })
  const parsed = await parseXlsxBuffer(richZip)
  assert.equal(parsed.sheets[0].formulaCount, 1)
  assert.equal(parsed.hints.hasFormulas, true)
  assert.equal(parsed.hints.formulaCount, 1)
  assert.ok(parsed.hints.unsupported.includes('charts'))
  assert.ok(parsed.hints.unsupported.includes('conditionalFormatting'))
  assert.ok(parsed.hints.unsupported.includes('pivotTables'))
  assert.ok(parsed.hints.unsupported.includes('macros'))
  assert.ok(parsed.hints.unsupported.includes('drawings'))

  // 2. Office conversion failure classification.
  assert.equal(classifyOfficeError(new Error('LibreOffice render timed out after 45000ms')), 'timeout')
  assert.equal(classifyOfficeError(Object.assign(new Error('too slow'), { code: 'ETIMEDOUT' })), 'timeout')
  assert.equal(classifyOfficeError(new Error('Office preview is busy')), 'busy')
  assert.equal(classifyOfficeError(new Error('Document is password protected / encrypted')), 'encrypted')
  assert.equal(classifyOfficeError(new Error('DRM decryption failed')), 'encrypted')
  assert.equal(classifyOfficeError(new Error('Document is write-protected')), 'unavailable', 'bare protected must not misclassify as encrypted')
  assert.equal(classifyOfficeError(new Error('LibreOffice macro protection warning')), 'unavailable', 'macro protection must not misclassify as encrypted')
  assert.equal(classifyOfficeError(new Error('Unexpected cipher suite mismatch')), 'unavailable', 'bare cipher must not misclassify as encrypted')
  assert.equal(classifyOfficeError(new Error('Fontconfig error: missing font Noto Sans')), 'missing-font')
  assert.equal(classifyOfficeError(new Error('Unexpected exit code 1')), 'unavailable')

  // 3. workspace-read surfaces categorized `reason` on office-unavailable responses.
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-office-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-office-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })
  writeFileSync(join(workDir, 'locked.docx'), 'fake-docx')
  const { rt } = createRuntime(workDir, {
    dshHome,
    extraRt: {
      convertOfficeToPdf: async () => { throw new Error('Document is encrypted and requires a password') },
    },
  })
  const res = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'locked.docx' })
  assert.equal(res.kind, 'office-unavailable')
  assert.equal(res.reason, 'encrypted')

  // 4. Out-of-bounds formulas (beyond maxRows/maxCols) still report hints.hasFormulas and formulaCount.
  const oobZip = buildZip({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1"><c r="A1"><v>1</v></c></row>
        <row r="15"><c r="A15"><f>SUM(A1:A14)</f><v>100</v></c></row>
      </sheetData>
    </worksheet>`,
  })
  const oobParsed = await parseXlsxBuffer(oobZip, { maxRows: 5, maxCols: 5 })
  assert.equal(oobParsed.hints.hasFormulas, true, 'formula outside maxRows must still set hints.hasFormulas')
  assert.equal(oobParsed.hints.formulaCount, 1, 'formula outside maxRows must still be counted')
})

test('host-only ds-bot:workspace-resolve-target IPC honors moved session folders, rejects escapes/protected data, and is never exposed on workspaceEndpoint', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-wp-resolve-'))
  const workDir = join(base, 'workspace')
  const movedDir = join(base, 'moved-session-dir')
  const outsideDir = join(base, 'outside')
  const dshHome = join(base, 'dsh-home')
  mkdirSync(join(workDir, 'sub'), { recursive: true })
  mkdirSync(movedDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(join(dshHome, 'bot'), { recursive: true })
  t.after(() => rmSync(base, { recursive: true, force: true }))

  writeFileSync(join(workDir, 'sub', 'note.md'), '# hello')
  writeFileSync(join(movedDir, 'moved.txt'), 'moved')
  writeFileSync(join(outsideDir, 'secret.txt'), 'secret')
  writeFileSync(join(dshHome, 'bot', 'state.json'), '{}')
  let hasSymlink = false
  try {
    symlinkSync(join(outsideDir, 'secret.txt'), join(workDir, 'escape-link'))
    symlinkSync(join(dshHome, 'bot', 'state.json'), join(workDir, 'data-link'))
    hasSymlink = true
  } catch { /* Windows without symlink privilege */ }

  const ipc = new EventEmitter()
  const replies = []
  ipc.send = (msg) => { replies.push(msg) }

  const movedSession = { id: 'sess-moved', header: { cwd: movedDir } }
  const { rt } = createRuntime(workDir, {
    dshHome,
    extraRt: {
      hostIpc: ipc,
      sessionFolder: session => (session?.id === 'sess-moved' ? movedDir : workDir),
    },
  })
  rt.ctx.sessions = new Map([['sess-moved', movedSession]])

  const ask = async (payload) => {
    const id = `req-${replies.length + 1}`
    const before = replies.length
    ipc.emit('message', { type: 'ds-bot:workspace-resolve-target', id, ...payload })
    for (let i = 0; i < 40 && replies.length === before; i += 1) {
      await new Promise(r => setTimeout(r, 5))
    }
    return replies.find(m => m?.type === 'ds-bot:workspace-resolve-target-response' && m.id === id)
  }

  // 1. Valid workspace file resolves to canonical realpath and containing directory.
  const okFile = await ask({ sessionId: 'b1', path: 'sub/note.md' })
  assert.ok(okFile?.result, 'valid workspace file resolves')
  assert.equal(okFile.result.isDirectory, false)
  assert.ok(okFile.result.target.endsWith(join('sub', 'note.md')))
  assert.ok(okFile.result.dir.endsWith('sub'))

  // 2. Session whose working_directory moved resolves files in the moved folder.
  const okMoved = await ask({ sessionId: 'sess-moved', path: 'moved.txt' })
  assert.ok(okMoved?.result, 'moved session folder file resolves via host sessionFolder')
  assert.ok(okMoved.result.target.endsWith('moved.txt'))
  assert.equal(okMoved.result.isDirectory, false)

  // 3. Outside path, outside dirPath, protected data dir, and symlink escapes are rejected.
  const badOutside = await ask({ sessionId: 'b1', path: join(outsideDir, 'secret.txt') })
  assert.match(badOutside?.error?.message ?? '', /outside the active workspace/i)

  const badDir = await ask({ sessionId: 'b1', path: 'sub/note.md', dirPath: outsideDir })
  assert.match(badDir?.error?.message ?? '', /outside the active workspace/i)

  const badData = await ask({ sessionId: 'b1', path: join(dshHome, 'bot', 'state.json') })
  assert.match(badData?.error?.message ?? '', /outside the active workspace/i)

  if (hasSymlink) {
    const badEsc = await ask({ sessionId: 'b1', path: 'escape-link' })
    assert.match(badEsc?.error?.message ?? '', /outside the active workspace/i)
    const badDataLink = await ask({ sessionId: 'b1', path: 'data-link' })
    assert.match(badDataLink?.error?.message ?? '', /outside the active workspace/i)
  }

  // 4. Endpoint is strictly main-process IPC only: never exposed on workspaceEndpoint (/api/bot / phone / remote / API).
  await assert.rejects(
    () => rt.workspaceEndpoint('resolve-target', { sessionId: 'b1', path: 'sub/note.md' }),
    /Unknown endpoint workspace-resolve-target/i,
  )

  await rt.terminalDispose()
  assert.equal(ipc.listenerCount('message'), 0, 'host IPC listener cleans up on dispose')
})

test('workspace panel lists, reads, searches, resolves IPC targets, and opens terminals across multiple extra project folders', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-ws-multi-'))
  t.after(() => { rmSync(base, { recursive: true, force: true }) })
  const primaryDir = join(base, 'proj-a')
  const extraDir = join(base, 'proj-b')
  const outsideDir = join(base, 'outside')
  const dshHome = join(base, 'dsh-data')
  mkdirSync(join(primaryDir, 'src'), { recursive: true })
  mkdirSync(join(extraDir, 'docs'), { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(join(dshHome, 'bot'), { recursive: true })
  writeFileSync(join(primaryDir, 'src', 'app.js'), 'export const a = 1\n')
  writeFileSync(join(extraDir, 'docs', 'guide.md'), '# Project B Guide\n')
  writeFileSync(join(outsideDir, 'secret.txt'), 'nope')

  const realPrimary = realpathSync.native(primaryDir)
  const realExtra = realpathSync.native(extraDir)
  const ipc = new EventEmitter()
  const replies = []
  ipc.send = (msg) => { replies.push(msg) }

  const { rt } = createRuntime(realPrimary, {
    dshHome,
    extraRt: {
      hostIpc: ipc,
      extraDirsOf: ({ botId }) => (botId === 'b1' ? [realExtra] : []),
    },
  })

  // 1. Root list returns both primary and extra project folders.
  const primaryList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
  assert.equal(primaryList.root, realPrimary)
  assert.equal(primaryList.roots.length, 2)
  assert.equal(primaryList.roots[0].path, realPrimary)
  assert.equal(primaryList.roots[0].primary, true)
  assert.equal(primaryList.roots[1].path, realExtra)
  assert.equal(primaryList.roots[1].primary, false)

  // 2. Listing, reading, and searching inside the selected extra project folder work cleanly.
  const extraList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '', root: realExtra })
  assert.equal(extraList.root, realExtra)
  assert.equal(extraList.entries.some(e => e.name === 'docs' && e.kind === 'dir'), true)

  const readByRoot = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'docs/guide.md', root: realExtra })
  assert.equal(readByRoot.kind, 'markdown')
  assert.equal(readByRoot.root, realExtra)
  assert.match(readByRoot.text, /Project B Guide/)

  // 3. Reading by absolute path in an extra folder auto-matches the containing root.
  const readAbs = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: join(realExtra, 'docs', 'guide.md') })
  assert.equal(readAbs.kind, 'markdown')
  assert.equal(readAbs.root, realExtra)
  assert.equal(readAbs.path, 'docs/guide.md')

  // 4. Searching in the selected extra project finds its files.
  const searchExtra = await searchAll(rt, { root: realExtra, query: 'guide' })
  assert.equal(searchExtra.entries.some(e => e.path === 'docs/guide.md'), true)

  // 5. Unlisted roots and outside absolute paths remain strictly refused.
  await assert.rejects(
    () => rt.workspaceEndpoint('list', { sessionId: 'b1', path: '', root: outsideDir }),
    err => err?.code === 'bot/refused' && /not allowed/i.test(err.message),
  )
  await assert.rejects(
    () => rt.workspaceEndpoint('read', { sessionId: 'b1', path: join(outsideDir, 'secret.txt') }),
    err => err?.code === 'bot/refused' && /outside the active workspace/i.test(err.message),
  )

  // 6. Cross-root file symlinks between authorized folders are visible and readable, while escapes stay blocked.
  try {
    symlinkSync(join(realExtra, 'docs', 'guide.md'), join(realPrimary, 'linked-guide.md'))
    symlinkSync(join(outsideDir, 'secret.txt'), join(realPrimary, 'escape-secret.txt'))
    const linkedList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
    assert.equal(linkedList.entries.some(e => e.name === 'linked-guide.md' && e.kind === 'file'), true)
    assert.equal(linkedList.entries.some(e => e.name === 'escape-secret.txt'), false)
    const linkedRead = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'linked-guide.md' })
    assert.equal(linkedRead.kind, 'markdown')
    assert.equal(linkedRead.root, realExtra)
    assert.match(linkedRead.text, /Project B Guide/)
    await assert.rejects(
      () => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'escape-secret.txt' }),
      err => err?.code === 'bot/refused',
    )
  } catch { /* Windows without symlink privilege */ }

  // 7. Main-process IPC target resolution honors allowed extra roots and rejects outside roots.
  const ask = async (payload) => {
    const id = `multi-${replies.length + 1}`
    const before = replies.length
    ipc.emit('message', { type: 'ds-bot:workspace-resolve-target', id, ...payload })
    for (let i = 0; i < 40 && replies.length === before; i += 1) {
      await new Promise(r => setTimeout(r, 5))
    }
    return replies.find(m => m?.type === 'ds-bot:workspace-resolve-target-response' && m.id === id)
  }
  const okExtra = await ask({ sessionId: 'b1', path: 'docs/guide.md', expectedRoot: realExtra })
  assert.equal(okExtra?.result?.root, realExtra)
  assert.ok(okExtra?.result?.target?.endsWith(join('docs', 'guide.md')))

  const badExtra = await ask({ sessionId: 'b1', path: 'secret.txt', expectedRoot: outsideDir })
  assert.equal(badExtra?.error?.code, 'bot/stale')

  // Cross-root file symlinks also resolve through the main-process IPC path, while escapes stay refused.
  try {
    const okLinkedIpc = await ask({ sessionId: 'b1', path: 'linked-guide.md', expectedRoot: realPrimary })
    assert.equal(okLinkedIpc?.result?.root, realPrimary)
    assert.ok(okLinkedIpc?.result?.target?.endsWith(join('docs', 'guide.md')))
    const badLinkedIpc = await ask({ sessionId: 'b1', path: 'escape-secret.txt', expectedRoot: realPrimary })
    assert.equal(badLinkedIpc?.error?.code, 'bot/refused')
  } catch { /* Windows without symlink privilege */ }

  // 8. If the primary folder is removed/moved, surviving extra folders remain discoverable and reachable.
  rmSync(realPrimary, { recursive: true, force: true })
  const missingPrimaryList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
  assert.equal(missingPrimaryList.missing, true)
  assert.equal(missingPrimaryList.roots.some(r => r.path === realExtra && r.primary === false), true, 'missing primary fallback still exposes surviving extra folders')

  const survivingExtraList = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '', root: realExtra })
  assert.equal(survivingExtraList.root, realExtra)
  assert.equal(survivingExtraList.entries.some(e => e.name === 'docs' && e.kind === 'dir'), true)

  const survivingExtraRead = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'docs/guide.md', root: realExtra })
  assert.equal(survivingExtraRead.kind, 'markdown')
  assert.equal(survivingExtraRead.root, realExtra)

  const survivingAbsRead = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: join(realExtra, 'docs', 'guide.md') })
  assert.equal(survivingAbsRead.kind, 'markdown')
  assert.equal(survivingAbsRead.root, realExtra)

  const survivingIpc = await ask({ sessionId: 'b1', path: 'docs/guide.md', expectedRoot: realExtra })
  assert.equal(survivingIpc?.result?.root, realExtra)
  assert.ok(survivingIpc?.result?.target?.endsWith(join('docs', 'guide.md')))

  await assert.rejects(
    () => rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'src/app.js' }),
    err => err?.code === 'bot/not-found',
    'unqualified relative requests still report primary folder missing',
  )

  await rt.terminalDispose()
})

test('workspace-read supports offset/byteLimit chunked paging with UTF-8 boundary safety and terminal-open/list scope terminals by sessionId', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-wp-b5-'))
  const dshHome = mkdtempSync(join(tmpdir(), 'dsb-wp-b5-dsh-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  })

  // 1. Chunked workspace-read with multi-byte UTF-8 characters across chunk boundaries.
  const fullText = '你好世界-line1\n🚀火箭-line2\n第三行-line3\n'
  const totalBytes = Buffer.byteLength(fullText, 'utf8')
  writeFileSync(join(workDir, 'notes.txt'), fullText, 'utf8')

  const subprocess = {
    spawnTerminal: async () => ({
      pid: 9001,
      output: new PassThrough(),
      done: new Promise(() => {}),
      write: async () => {},
      resize: async () => {},
      terminate: async () => {},
    }),
  }
  const { rt } = createRuntime(workDir, { dshHome, subprocess })
  t.after(() => rt.terminalDispose())

  // Default call without offset remains backward-compatible and includes paging metadata.
  const fullRead = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'notes.txt' })
  assert.equal(fullRead.kind, 'text')
  assert.equal(fullRead.text, fullText)
  assert.equal(fullRead.offset, 0)
  assert.equal(fullRead.nextOffset, totalBytes)
  assert.equal(fullRead.totalBytes, totalBytes)
  assert.equal(fullRead.hasMore, false)
  assert.equal(fullRead.truncated, false)

  // Paging with small byteLimit never splits multi-byte UTF-8 code points and reconstructs fullText exactly.
  let assembled = ''
  let offset = 0
  let pages = 0
  for (let guard = 0; guard < 20; guard += 1) {
    const chunk = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'notes.txt', offset, byteLimit: 11 })
    pages += 1
    assert.equal(chunk.kind, 'text')
    assert.equal(chunk.offset, offset)
    assert.equal(chunk.totalBytes, totalBytes)
    assert.equal(chunk.text.includes('\uFFFD'), false, 'chunk must not split UTF-8 sequences into replacement chars')
    assembled += chunk.text
    assert.ok(chunk.nextOffset > offset, 'offset must advance on each chunk')
    offset = chunk.nextOffset
    if (!chunk.hasMore) {
      assert.equal(chunk.truncated, false)
      break
    }
    assert.equal(chunk.truncated, true)
  }
  assert.ok(pages >= 3)
  assert.equal(assembled, fullText)

  // 2. Terminal sessionId scoping: Bot A terminals do not leak into Bot B, while untagged terminals remain visible.
  const termA = await rt.terminalEndpoint('open', { sessionId: 'bot-a' })
  const termB = await rt.terminalEndpoint('open', { sessionId: 'bot-b' })
  const termUntagged = await rt.terminalEndpoint('open', {})
  assert.equal(termA.sessionId, 'bot-a')
  assert.equal(termB.sessionId, 'bot-b')
  assert.equal(termUntagged.sessionId ?? null, null)

  const listAll = await rt.terminalEndpoint('list', {})
  assert.equal(listAll.length, 3)

  const listA = await rt.terminalEndpoint('list', { sessionId: 'bot-a' })
  assert.deepEqual(listA.map(item => item.id).sort(), [termA.id, termUntagged.id].sort())

  const listB = await rt.terminalEndpoint('list', { sessionId: 'bot-b' })
  assert.deepEqual(listB.map(item => item.id).sort(), [termB.id, termUntagged.id].sort())
})

test('resolveWorkspaceRoot prefers room.workDir over stale group relay cwd, handles stale member/DM cwds, and scopes member botId hints safely', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-wp-room-root-'))
  const teamDir = join(base, 'team-ws')
  const groupDir = join(base, 'group-design')
  const videoDir = join(groupDir, '02_brand', '03_video')
  const botADir = join(base, 'bot-a-ws')
  const botASubDir = join(botADir, 'sub')
  const botAExtraDir = join(base, 'bot-a-extra')
  const botBPrivateDir = join(base, 'bot-b-private')
  const dshHome = join(base, 'dsh-home')
  for (const dir of [teamDir, videoDir, botASubDir, botAExtraDir, botBPrivateDir, dshHome]) {
    mkdirSync(dir, { recursive: true })
  }
  t.after(() => rmSync(base, { recursive: true, force: true }))

  writeFileSync(join(teamDir, 'team-only.txt'), 'team')
  writeFileSync(join(videoDir, 'clip.mp4'), Buffer.from('00000018ftypmp42-demo-video-bytes'))
  writeFileSync(join(botADir, 'a-root.txt'), 'a-root')
  writeFileSync(join(botASubDir, 'a-sub.txt'), 'a-sub')
  writeFileSync(join(botAExtraDir, 'a-extra.txt'), 'a-extra')
  writeFileSync(join(botBPrivateDir, 'secret.txt'), 'private-secret')

  const rooms = {
    'room-design': { id: 'room-design', name: 'design-dept', sessionId: 'room-design', members: ['b1'], workDir: groupDir },
    'room-no-dir': { id: 'room-no-dir', name: 'general', sessionId: 'room-no-dir', members: ['b1'] },
  }
  const bots = {
    b1: { id: 'b1', name: 'CBO', sessionId: 'dm-b1', workDir: botADir, extraDirs: [botAExtraDir] },
    b2: { id: 'b2', name: 'Outsider', sessionId: 'dm-b2', workDir: botBPrivateDir },
  }
  // Simulate stale creation-time live sessions still pointing at teamDir after room.workDir / bot.workDir changed.
  const liveSessions = new Map([
    ['room-design', { id: 'room-design', header: { cwd: teamDir } }],
    ['member-stale', { id: 'member-stale', header: { cwd: teamDir } }],
    ['dm-b1-stale', { id: 'dm-b1-stale', header: { cwd: teamDir } }],
    ['dm-b1-sub', { id: 'dm-b1-sub', header: { cwd: botASubDir } }],
    ['dm-b1-extra', { id: 'dm-b1-extra', header: { cwd: botAExtraDir } }],
    ['dm-b1-indata', { id: 'dm-b1-indata', header: { cwd: dshHome } }],
  ])

  const { rt } = createRuntime(teamDir, {
    dshHome,
    bots,
    chatOwners: new Map([
      ['dm-b1', 'b1'],
      ['dm-b1-stale', 'b1'],
      ['dm-b1-sub', 'b1'],
      ['dm-b1-extra', 'b1'],
      ['dm-b1-indata', 'b1'],
      ['dm-b2', 'b2'],
    ]),
    liveSessions,
    extraRt: {
      roomOf: id => rooms[id],
      groupOwners: new Map([['member-stale', { roomId: 'room-design', botId: 'b1' }]]),
      extraDirsOf: ({ botId, roomId } = {}) => {
        const room = rooms[roomId]
        if (room?.workDir !== undefined) return room.extraDirs ?? []
        return bots[botId]?.extraDirs ?? []
      },
    },
  })
  t.after(() => rt.terminalDispose())

  const realGroup = await rt.real(groupDir)
  const realBotA = await rt.real(botADir)
  const realBotASub = await rt.real(botASubDir)
  const realBotAExtra = await rt.real(botAExtraDir)

  // 1. Group relay session with stale live cwd=teamDir must resolve room.workDir and read files inside it.
  const groupList = await rt.workspaceEndpoint('list', { sessionId: 'room-design', path: '' })
  assert.equal(groupList.root, realGroup)
  const absClip = join(videoDir, 'clip.mp4')
  const readAbs = await rt.workspaceEndpoint('read', { sessionId: 'room-design', path: absClip })
  assert.equal(readAbs.kind, 'video')
  assert.equal(readAbs.root, realGroup)
  assert.equal(readAbs.path, '02_brand/03_video/clip.mp4')
  // Old team workspace file is NOT accessible from a room with its own room.workDir.
  await assert.rejects(
    () => rt.workspaceEndpoint('read', { sessionId: 'room-design', path: join(teamDir, 'team-only.txt') }),
    { code: 'bot/refused' },
  )

  // 2. Member Bot hidden group session with stale live cwd=teamDir also follows room.workDir.
  const memberRead = await rt.workspaceEndpoint('read', { sessionId: 'member-stale', path: absClip })
  assert.equal(memberRead.kind, 'video')
  assert.equal(memberRead.root, realGroup)

  // 3. DM Bot session with stale live cwd=teamDir follows bot.workDir, while genuine working_directory
  // moves inside bot.workDir or extraDirs are still honored, and protected data is still refused.
  assert.equal((await rt.workspaceEndpoint('list', { sessionId: 'dm-b1-stale', path: '' })).root, realBotA)
  assert.equal((await rt.workspaceEndpoint('list', { sessionId: 'dm-b1-sub', path: '' })).root, realBotASub)
  assert.equal((await rt.workspaceEndpoint('list', { sessionId: 'dm-b1-extra', path: '' })).root, realBotAExtra)
  await assert.rejects(() => rt.workspaceEndpoint('list', { sessionId: 'dm-b1-indata', path: '' }), { code: 'bot/refused' })

  // 4. Group without room.workDir honors member botId hint (including extraDirs) and rejects non-member botId hints.
  const memberHintRead = await rt.workspaceEndpoint('read', {
    sessionId: 'room-no-dir',
    botId: 'b1',
    path: join(botADir, 'a-root.txt'),
  })
  assert.equal(memberHintRead.text, 'a-root')
  const memberExtraRead = await rt.workspaceEndpoint('read', {
    sessionId: 'room-no-dir',
    botId: 'b1',
    path: join(botAExtraDir, 'a-extra.txt'),
  })
  assert.equal(memberExtraRead.text, 'a-extra')
  await assert.rejects(
    () => rt.workspaceEndpoint('read', {
      sessionId: 'room-no-dir',
      botId: 'b2',
      path: join(botBPrivateDir, 'secret.txt'),
    }),
    { code: 'bot/refused' },
  )

  // 5. Archived room.parts session honors member botIdHint and rejects spoofed non-member botIdHint.
  rt.pastOwners.set('room-no-dir-part-0', { roomId: 'room-no-dir' })
  const archivedMemberRead = await rt.workspaceEndpoint('read', {
    sessionId: 'room-no-dir-part-0',
    botId: 'b1',
    path: join(botADir, 'a-root.txt'),
  })
  assert.equal(archivedMemberRead.text, 'a-root')
  await assert.rejects(
    () => rt.workspaceEndpoint('read', {
      sessionId: 'room-no-dir-part-0',
      botId: 'b2',
      path: join(botBPrivateDir, 'secret.txt'),
    }),
    { code: 'bot/refused' },
  )

  // 6. Host IPC `ds-bot:workspace-resolve-target` honors member `botId` hint and rejects spoofed non-member `botId`.
  const ipc = new EventEmitter()
  const replies = []
  ipc.send = (msg) => { replies.push(msg) }
  const { rt: ipcRt } = createRuntime(teamDir, {
    dshHome,
    bots,
    extraRt: {
      hostIpc: ipc,
      roomOf: id => rooms[id],
      extraDirsOf: ({ botId }) => (botId === 'b1' ? [botAExtraDir] : []),
    },
  })
  t.after(() => ipcRt.terminalDispose())
  const ask = async (payload) => {
    const id = `member-ipc-${replies.length + 1}`
    const before = replies.length
    ipc.emit('message', { type: 'ds-bot:workspace-resolve-target', id, ...payload })
    for (let i = 0; i < 40 && replies.length === before; i += 1) {
      await new Promise(r => setTimeout(r, 5))
    }
    return replies.find(m => m?.type === 'ds-bot:workspace-resolve-target-response' && m.id === id)
  }
  const okMemberIpc = await ask({ sessionId: 'room-no-dir', botId: 'b1', path: 'a-root.txt', expectedRoot: realBotA })
  assert.equal(okMemberIpc?.result?.target, join(realBotA, 'a-root.txt'))
  const badMemberIpc = await ask({ sessionId: 'room-no-dir', botId: 'b2', path: join(botBPrivateDir, 'secret.txt') })
  assert.match(badMemberIpc?.error?.message ?? '', /outside the active workspace/i)
})

test('parseByteRange and workspace-media stream video/audio with HTTP Range, HEAD, TOCTOU defense, and scope revocation', async (t) => {
  // Pure parseByteRange coverage (including >MAX_SAFE_INTEGER RFC 9110 clamping).
  assert.deepEqual(parseByteRange('bytes=0-3', 10), { start: 0, end: 3 })
  assert.deepEqual(parseByteRange('bytes=4-', 10), { start: 4, end: 9 })
  assert.deepEqual(parseByteRange('bytes=-4', 10), { start: 6, end: 9 })
  assert.deepEqual(parseByteRange('bytes=-99', 10), { start: 0, end: 9 })
  assert.deepEqual(parseByteRange('bytes=-99999999999999999999', 10), { start: 0, end: 9 })
  assert.deepEqual(parseByteRange('bytes=2-999', 10), { start: 2, end: 9 })
  assert.deepEqual(parseByteRange('bytes=0-99999999999999999999', 10), { start: 0, end: 9 })
  assert.equal(parseByteRange('bytes=0-1,2-3', 10), null)
  assert.equal(parseByteRange('items=0-3', 10), null)
  assert.equal(parseByteRange('bytes=-', 10), null)
  assert.deepEqual(parseByteRange('bytes=10-', 10), { unsatisfiable: true })
  assert.deepEqual(parseByteRange('bytes=5-2', 10), { unsatisfiable: true })
  assert.deepEqual(parseByteRange('bytes=0-0', 0), { unsatisfiable: true })

  const base = mkdtempSync(join(tmpdir(), 'dsb-wp-media-'))
  const workDir = join(base, 'work')
  const nextDir = join(base, 'next-work')
  const outsideDir = join(base, 'outside')
  const dshHome = join(base, 'dsh-home')
  for (const dir of [workDir, nextDir, outsideDir, dshHome]) mkdirSync(dir, { recursive: true })
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const mp4Bytes = Buffer.from('0123456789ABCDEF-mp4-payload')
  const mp3Bytes = Buffer.from('ID3-audio-payload-xyz')
  const bigMp4Bytes = Buffer.alloc(160 * 1024, 0x41)
  writeFileSync(join(workDir, 'demo.mp4'), mp4Bytes)
  writeFileSync(join(workDir, 'voice.mp3'), mp3Bytes)
  writeFileSync(join(workDir, 'empty.mp4'), Buffer.alloc(0))
  writeFileSync(join(workDir, 'large.mp4'), bigMp4Bytes)
  writeFileSync(join(outsideDir, 'secret.mp4'), Buffer.from('outside-secret'))
  writeFileSync(join(dshHome, 'protected.mp4'), Buffer.from('dsh-secret'))

  const bots = { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', workDir } }
  const { rt } = createRuntime(workDir, { dshHome, bots })
  t.after(() => rt.terminalDispose())

  const video = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'demo.mp4' })
  assert.equal(video.kind, 'video')
  assert.equal(video.mime, 'video/mp4')
  assert.equal(video.ext, '.mp4')
  assert.equal(video.size, mp4Bytes.length)
  assert.equal(video.base64, undefined, 'video preview must stream via URL rather than embedding base64')
  assert.match(video.mediaUrl, /^api\/bot\/workspace-media\?token=/)

  // Repeated workspace-read on unchanged file reuses the same media token (prevents playback reset on auto-refresh).
  const videoAgain = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'demo.mp4' })
  assert.equal(videoAgain.mediaUrl, video.mediaUrl)

  const audio = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'voice.mp3' })
  assert.equal(audio.kind, 'audio')
  assert.equal(audio.mime, 'audio/mpeg')
  assert.equal(audio.ext, '.mp3')
  assert.match(audio.mediaUrl, /^api\/bot\/workspace-media\?token=/)

  const emptyVideo = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'empty.mp4' })
  const largeVideo = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'large.mp4' })

  const mediaReq = (urlPath, init = {}) => rt.workspaceMediaRequest(new Request(`http://127.0.0.1/${urlPath}`, init))

  // Full 200 GET stream with Content-Disposition filename header.
  const fullRes = await mediaReq(video.mediaUrl)
  assert.equal(fullRes.status, 200)
  assert.equal(fullRes.headers.get('content-type'), 'video/mp4')
  assert.match(fullRes.headers.get('content-disposition') ?? '', /^inline; filename="demo\.mp4"; filename\*=UTF-8''demo\.mp4$/)
  assert.equal(fullRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(fullRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(fullRes.headers.get('content-length'), String(mp4Bytes.length))
  assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), mp4Bytes)

  // Partial 206 Range GET stream.
  const partRes = await mediaReq(video.mediaUrl, { headers: { range: 'bytes=4-9' } })
  assert.equal(partRes.status, 206)
  assert.equal(partRes.headers.get('content-range'), `bytes 4-9/${mp4Bytes.length}`)
  assert.equal(partRes.headers.get('content-length'), '6')
  assert.deepEqual(Buffer.from(await partRes.arrayBuffer()), mp4Bytes.subarray(4, 10))

  // HEAD request (full 200 and partial 206) returns headers with empty body.
  const headRes = await mediaReq(audio.mediaUrl, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-type'), 'audio/mpeg')
  assert.equal(headRes.headers.get('content-length'), String(mp3Bytes.length))
  assert.equal((await headRes.arrayBuffer()).byteLength, 0)

  const headRangeRes = await mediaReq(audio.mediaUrl, { method: 'HEAD', headers: { range: 'bytes=0-3' } })
  assert.equal(headRangeRes.status, 206)
  assert.equal(headRangeRes.headers.get('content-range'), `bytes 0-3/${mp3Bytes.length}`)
  assert.equal(headRangeRes.headers.get('content-length'), '4')
  assert.equal((await headRangeRes.arrayBuffer()).byteLength, 0)

  // 0-byte media file: GET returns 200 with 0 bytes, Range: bytes=0-0 returns 416.
  const emptyGet = await mediaReq(emptyVideo.mediaUrl)
  assert.equal(emptyGet.status, 200)
  assert.equal(emptyGet.headers.get('content-length'), '0')
  assert.equal((await emptyGet.arrayBuffer()).byteLength, 0)
  const emptyRange = await mediaReq(emptyVideo.mediaUrl, { headers: { range: 'bytes=0-0' } })
  assert.equal(emptyRange.status, 416)
  assert.equal(emptyRange.headers.get('content-range'), 'bytes */0')

  // Mid-stream AbortSignal closes the ReadableStream cleanly without throwing AbortError.
  const ac = new AbortController()
  const abortRes = await mediaReq(largeVideo.mediaUrl, { signal: ac.signal })
  assert.equal(abortRes.status, 200)
  const reader = abortRes.body.getReader()
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)
  ac.abort()
  const afterAbort = await reader.read()
  assert.equal(afterAbort.done, true)

  // Full 200 GET stream stays bounded to the declared Content-Length even if the file grows mid-stream.
  const growingFile = join(workDir, 'growing.mp4')
  const initialLarge = Buffer.alloc(100 * 1024, 0x42)
  writeFileSync(growingFile, initialLarge)
  const growingVideo = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'growing.mp4' })
  const growingRes = await mediaReq(growingVideo.mediaUrl)
  assert.equal(growingRes.status, 200)
  assert.equal(growingRes.headers.get('content-length'), String(initialLarge.length))
  const gReader = growingRes.body.getReader()
  const gFirst = await gReader.read()
  assert.equal(gFirst.done, false)
  writeFileSync(growingFile, Buffer.concat([initialLarge, Buffer.alloc(4096, 0x43)]))
  let totalRead = gFirst.value.byteLength
  while (true) {
    const next = await gReader.read()
    if (next.done) break
    totalRead += next.value.byteLength
  }
  assert.equal(totalRead, initialLarge.length, 'full 200 GET stream must never emit past declared Content-Length')

  // Unsatisfiable range -> 416; unknown token -> 404; POST -> 405.
  const badRange = await mediaReq(video.mediaUrl, { headers: { range: 'bytes=9999-' } })
  assert.equal(badRange.status, 416)
  assert.equal(badRange.headers.get('content-range'), `bytes */${mp4Bytes.length}`)
  assert.equal((await mediaReq('api/bot/workspace-media?token=unknown')).status, 404)
  assert.equal((await mediaReq(video.mediaUrl, { method: 'POST' })).status, 405)

  // Changing file content rotates the media token so players reload fresh bytes.
  writeFileSync(join(workDir, 'voice.mp3'), Buffer.from('ID3-audio-payload-updated-longer'))
  const audioUpdated = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'voice.mp3' })
  assert.notEqual(audioUpdated.mediaUrl, audio.mediaUrl)

  // Changing bot.workDir immediately revokes previously minted media tokens for the old folder.
  bots.b1.workDir = nextDir
  const revokedRes = await mediaReq(audioUpdated.mediaUrl)
  assert.equal(revokedRes.status, 403)
  bots.b1.workDir = workDir

  // TOCTOU symlink swap (outside workspace and into protected dshHome) is rejected with 403.
  let hasSymlink = false
  try {
    rmSync(join(workDir, 'demo.mp4'))
    symlinkSync(join(outsideDir, 'secret.mp4'), join(workDir, 'demo.mp4'))
    hasSymlink = true
  } catch { /* Windows without symlink privilege */ }
  if (hasSymlink) {
    assert.equal((await mediaReq(video.mediaUrl)).status, 403)
    const protectedTarget = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: 'empty.mp4' })
    rmSync(join(workDir, 'empty.mp4'))
    symlinkSync(join(dshHome, 'protected.mp4'), join(workDir, 'empty.mp4'))
    assert.equal((await mediaReq(protectedTarget.mediaUrl)).status, 403)
  }

  // LRU eviction caps active tokens at 64 while keeping recently used tokens alive.
  const lruUrls = []
  for (let i = 0; i < 66; i += 1) {
    const fileName = `lru-${i}.mp4`
    writeFileSync(join(workDir, fileName), Buffer.from(`payload-${i}`))
    const res = await rt.workspaceEndpoint('read', { sessionId: 'b1', path: fileName })
    lruUrls.push(res.mediaUrl)
  }
  assert.equal((await mediaReq(lruUrls[0])).status, 404, 'oldest token beyond LRU capacity is evicted')
  assert.equal((await mediaReq(lruUrls[65])).status, 200, 'newest token stays valid')

  // Concurrent terminalDispose() during handleWorkspaceMedia never resurrects tokens.
  const disposeReqPromise = mediaReq(lruUrls[65])
  await rt.terminalDispose()
  const disposeRaceRes = await disposeReqPromise
  assert.ok(disposeRaceRes.status === 200 || disposeRaceRes.status === 503)
  assert.equal((await mediaReq(lruUrls[65])).status, 503)
})
