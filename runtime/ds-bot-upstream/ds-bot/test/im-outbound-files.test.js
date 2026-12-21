import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { within } from '../src/host/folders.js'
import { resolveOutboundFile } from '../src/host/im/outbound-files.js'

const real = path => realpath(path).catch(() => resolve(path))

const makeRt = ({ home, workspace, sessionDir = workspace, workDirs = {}, room, extraDirs = [] }) => {
  const inData = async (path) => {
    const team = workspace === undefined ? undefined : await real(workspace)
    for (const root of [join(home, 'dsh'), home]) {
      const data = await real(root)
      if (within(path, data) && !(team !== undefined && within(path, team) && team !== data && within(team, data))) return true
    }
    return false
  }
  return {
    home,
    dshHome: join(home, 'dsh'),
    groupOwners: new Map(),
    pastOwners: new Map(),
    chatOwners: new Map([['s', 'a']]),
    taskOwners: new Map(),
    roomOf: () => room,
    botOf: id => (id === 'a' || id === 'b' ? { id, private: id === 'b' } : undefined),
    agentOf: () => undefined,
    resolveAgent: async () => ({ session: { id: 's' } }),
    sessionFolder: () => sessionDir,
    workDirOf: ({ botId } = {}) => workDirs[botId ?? 'a'] ?? workDirs.a ?? workspace,
    teamFolder: () => workspace,
    defaultTeamFolder: () => join(home, 'workspace'),
    extraDirsOf: () => extraDirs,
    partsOf: () => [],
    real,
    inData,
  }
}

const fixture = (t, name) => {
  const root = mkdtempSync(join(tmpdir(), `dsb-im-outfile-${name}-`))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

const symlink = (target, path, t) => {
  try {
    symlinkSync(target, path, 'file')
    return true
  } catch (error) {
    t.skip(`symlink unavailable: ${error.message}`)
    return false
  }
}

test('resolveOutboundFile allows the default nested workspace but blocks data files and sensitive symlinks', async (t) => {
  const root = fixture(t, 'nested')
  const home = join(root, 'ds-bot-home')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'report.pdf'), '%PDF-1.4 nested')
  writeFileSync(join(home, 'state.json'), '{}')
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousHome = process.env[homeKey]
  process.env[homeKey] = root
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = previousHome
  })
  const directSensitive = join(root, '.dsh')
  mkdirSync(directSensitive, { recursive: true })
  writeFileSync(join(directSensitive, 'secret.pdf'), '%PDF-1.4 dsh')
  const sensitiveReal = join(root, 'actual-ds-bot-data')
  mkdirSync(sensitiveReal, { recursive: true })
  writeFileSync(join(sensitiveReal, 'secret.pdf'), '%PDF-1.4 sensitive')
  const rt = makeRt({ home, workspace, extraDirs: [directSensitive, sensitiveReal] })

  const got = await resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' })
  assert.equal(Buffer.isBuffer(got.bytes), true)
  assert.equal(got.bytes.toString(), '%PDF-1.4 nested')
  assert.equal(got.mime, 'application/pdf')
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: '../state.json', trustedAuthorId: 'a' }),
    /File outside workspace/,
  )
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: join(directSensitive, 'secret.pdf'), trustedAuthorId: 'a' }),
    /File outside workspace/,
  )

  const link = join(workspace, 'dsbot-link.pdf')
  try {
    symlinkSync(sensitiveReal, join(root, '.ds-bot'), 'dir')
  } catch (error) {
    t.skip(`directory symlink unavailable: ${error.message}`)
    return
  }
  if (symlink(join(root, '.ds-bot', 'secret.pdf'), link, t)) {
    await assert.rejects(
      () => resolveOutboundFile(rt, { sessionId: 's', path: link, trustedAuthorId: 'a' }),
      /File outside workspace/,
    )
  }
})

test('resolveOutboundFile checks the resolved symlink target extension', async (t) => {
  const root = fixture(t, 'symlink')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(workspace, '.env'), 'SECRET=1')
  if (!symlink('.env', join(workspace, 'report.pdf'), t)) return
  const rt = makeRt({ home, workspace })
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' }),
    /Unsupported file format/,
  )
})

test('resolveOutboundFile rejects network file URLs and UNC paths before runtime or filesystem access', async () => {
  for (const path of [
    'file://attacker.example/share/a.pdf',
    'file:////attacker.example/share/a.pdf',
    '\\\\attacker.example\\share\\a.pdf',
    '//attacker.example/share/a.pdf',
    '\\/attacker.example\\share\\a.pdf',
    '/\\attacker.example\\share\\a.pdf',
    '%5C%5Cattacker.example%5Cshare%5Ca.pdf',
    '%5C%2Fattacker.example%2Fshare%2Fa.pdf',
    'file://%5C%5Cevil/share/a.pdf?bad=%ZZ',
    '//evil/share/a.pdf?bad=%ZZ',
    String.raw`\\%5Cevil\share\a.pdf#bad=%ZZ`,
  ]) {
    await assert.rejects(
      () => resolveOutboundFile({}, { sessionId: 's', path, trustedAuthorId: 'a' }),
      /Unsupported file scheme/,
    )
  }
})

test('resolveOutboundFile uses the live DM session folder rather than a stale default Bot folder', async (t) => {
  const root = fixture(t, 'dm-live')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const activeDir = join(root, 'active')
  const staleDir = join(root, 'stale')
  for (const dir of [home, workspace, activeDir, staleDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(activeDir, 'report.pdf'), 'active working directory')
  writeFileSync(join(staleDir, 'report.pdf'), 'stale default directory')
  const rt = makeRt({ home, workspace, sessionDir: activeDir, workDirs: { a: staleDir } })

  const got = await resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' })
  assert.equal(got.bytes.toString(), 'active working directory')
})

test('resolveOutboundFile does not widen a group file lookup to a private non-member Bot folder', async (t) => {
  const root = fixture(t, 'group-private')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const groupDir = join(root, 'group')
  const privateDir = join(root, 'private')
  for (const dir of [home, workspace, groupDir, privateDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(groupDir, 'report.pdf'), 'group file')
  writeFileSync(join(privateDir, 'report.pdf'), 'private file')
  const room = { id: 'r1', members: ['a'], parts: [] }
  const rt = makeRt({ home, workspace, sessionDir: groupDir, workDirs: { a: workspace, b: privateDir }, room })

  const got = await resolveOutboundFile(rt, { sessionId: 'grp-r1-b', path: './report.pdf', trustedAuthorId: 'b' })
  assert.equal(got.bytes.toString(), 'group file')
})

test('resolveOutboundFile enforces the byte cap without reading beyond it', async (t) => {
  const root = fixture(t, 'cap')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(workspace, 'report.pdf'), '123456')
  const rt = makeRt({ home, workspace })
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a', maxBytes: 5 }),
    /5-byte limit/,
  )
})

test('resolveOutboundFile rejects a real FIFO immediately without blocking', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX mkfifo unavailable')
    return
  }
  const root = fixture(t, 'fifo')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  const fifo = join(workspace, 'report.pdf')
  try {
    execFileSync('mkfifo', [fifo])
  } catch (error) {
    t.skip(`mkfifo unavailable: ${error.message}`)
    return
  }
  const rt = makeRt({ home, workspace })
  const started = Date.now()
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' }),
    /File not found/,
  )
  assert.ok(Date.now() - started < 1000, 'FIFO open blocked the host')
})

test('resolveOutboundFile rejects an approved extra folder replaced by a symlink', async (t) => {
  const root = fixture(t, 'extra-swap')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const approved = join(root, 'approved-extra')
  const redirected = join(root, 'redirected')
  for (const dir of [home, workspace, approved, redirected]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(redirected, 'report.pdf'), 'redirected secret')
  const approvedReal = realpathSync.native(approved)
  rmSync(approvedReal, { recursive: true, force: true })
  try {
    symlinkSync(redirected, approvedReal, 'dir')
  } catch (error) {
    t.skip(`directory symlink unavailable: ${error.message}`)
    return
  }
  const rt = makeRt({ home, workspace, extraDirs: [approvedReal] })
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: join(approvedReal, 'report.pdf'), trustedAuthorId: 'a' }),
    /File outside workspace/,
  )
})


test('resolveOutboundFile rejects an intermediate symlink inside an authorized workspace', async (t) => {
  const root = fixture(t, 'intermediate-link')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const realDir = join(workspace, 'real')
  mkdirSync(realDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(realDir, 'report.pdf'), 'through link')
  try {
    symlinkSync(realDir, join(workspace, 'link'), 'dir')
  } catch (error) {
    t.skip(`directory symlink unavailable: ${error.message}`)
    return
  }
  const rt = makeRt({ home, workspace })
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: './link/report.pdf', trustedAuthorId: 'a' }),
    /File outside workspace/,
  )
})

test('resolveOutboundFile reads archived part folders through readSessionFolder without waking agents', async (t) => {
  const root = fixture(t, 'archived-part')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const archivedDir = join(root, 'archived-part-dir')
  const currentDir = join(root, 'current-part-dir')
  for (const dir of [home, workspace, archivedDir, currentDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(archivedDir, 'deliverable.pdf'), 'archived part file')
  const rt = makeRt({ home, workspace, sessionDir: currentDir })
  const archivedError = Object.assign(new Error('session "part-archived" is no longer resumable'), { code: 'session/not-found', archived: true })
  let resolveAgentCalls = 0
  rt.resolveAgent = async (id) => {
    resolveAgentCalls += 1
    if (id === 'part-archived') throw archivedError
    return { session: { id } }
  }
  rt.readSessionFolder = async (id) => ({ 'part-archived': archivedDir, s: currentDir })[id]
  rt.partsOf = (botId, roomId) => (botId === 'a' && roomId === undefined ? [{ sessionId: 'part-archived' }] : [])

  const got = await resolveOutboundFile(rt, { sessionId: 's', path: join(archivedDir, 'deliverable.pdf'), trustedAuthorId: 'a' })
  assert.equal(got.bytes.toString(), 'archived part file')
  assert.equal(resolveAgentCalls, 0)
})

test('resolveOutboundFile never falls back to resolveAgent when readSessionFolder exists but returns undefined', async (t) => {
  const root = fixture(t, 'no-wake-undefined')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(workspace, 'report.pdf'), 'workspace file')
  const rt = makeRt({ home, workspace })
  let resolveAgentCalls = 0
  rt.resolveAgent = async (id) => {
    resolveAgentCalls += 1
    return { session: { id } }
  }
  rt.readSessionFolder = async () => undefined

  const got = await resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' })
  assert.equal(got.bytes.toString(), 'workspace file')
  assert.equal(resolveAgentCalls, 0)

  // Empty strings, whitespace, relative paths, non-strings, and sync/async errors from
  // readSessionFolder must also fall back to the Bot/team workspace without waking agents
  // or authorizing process.cwd().
  for (const stub of [
    async () => '',
    async () => '   ',
    async () => '.',
    async () => 'relative/sub',
    async () => 42,
    () => { throw new Error('sync readSessionFolder failure') },
    async () => { throw new Error('async readSessionFolder failure') },
  ]) {
    rt.readSessionFolder = stub
    const res = await resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' })
    assert.equal(res.bytes.toString(), 'workspace file')
    assert.equal(resolveAgentCalls, 0)
  }

  // A relative path from readSessionFolder must never turn process.cwd() into an allowed root.
  const cwdFile = join(process.cwd(), 'package.json')
  rt.readSessionFolder = async () => '.'
  rt.partsOf = () => [{ sessionId: 'part-rel' }]
  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: cwdFile, trustedAuthorId: 'a' }),
    /File outside workspace/,
  )
  assert.equal(resolveAgentCalls, 0)
})

test('resolveOutboundFile keeps working for legacy stubs without readSessionFolder', async (t) => {
  const root = fixture(t, 'legacy-stub')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const partDir = join(root, 'live-part-dir')
  const currentDir = join(root, 'current-part-dir')
  for (const dir of [home, workspace, partDir, currentDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(partDir, 'deliverable.pdf'), 'live part file')
  const rt = makeRt({ home, workspace, sessionDir: currentDir })
  const archivedError = Object.assign(new Error('session "part-archived" is no longer resumable'), { code: 'session/not-found', archived: true })
  let resolveAgentCalls = 0
  rt.resolveAgent = async (id) => {
    resolveAgentCalls += 1
    if (id === 'part-archived') throw archivedError
    return { session: { id } }
  }
  rt.sessionFolder = (session) => ({ 'part-live': partDir, s: currentDir })[session?.id]
  rt.partsOf = (botId, roomId) => (botId === 'a' && roomId === undefined ? [{ sessionId: 'part-archived' }, { sessionId: 'part-live' }] : [])

  const got = await resolveOutboundFile(rt, { sessionId: 's', path: join(partDir, 'deliverable.pdf'), trustedAuthorId: 'a' })
  assert.equal(got.bytes.toString(), 'live part file')
  assert.ok(resolveAgentCalls > 0, 'legacy stub must resolve through resolveAgent')
})

test('resolveOutboundFile treats no Bot as self when checking private ownership in a group', async (t) => {
  const root = fixture(t, 'group-self')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const groupDir = join(root, 'group')
  const privateDir = join(root, 'private')
  for (const dir of [home, workspace, groupDir, privateDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(privateDir, 'report.pdf'), 'private file')
  const room = { id: 'r1', members: ['a'], parts: [] }
  const rt = makeRt({ home, workspace, sessionDir: groupDir, workDirs: { a: privateDir }, room })
  const realPrivate = realpathSync.native(privateDir)
  const seen = []
  rt.privateOwnerOf = async (target, options = {}) => {
    seen.push(options.self)
    if (options.self !== 'a' && within(target, realPrivate)) return { id: 'a' }
    return undefined
  }

  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 'grp-r1', path: join(privateDir, 'report.pdf'), trustedAuthorId: 'a' }),
    /File outside workspace/,
  )
  assert.ok(seen.length > 0, 'privateOwnerOf must be consulted')
  assert.ok(seen.every(self => self === undefined), `group reads must not pass a self, got ${JSON.stringify(seen)}`)

  // Archived/deleted group sessions (`pastOwners`) and group task sessions (`taskOwners`)
  // also treat no Bot as self even when the room is no longer present in `rt.roomOf`.
  for (const [label, extra] of [
    ['pastOwner', { pastOwners: new Map([['old-grp-sess', { roomId: 'deleted-r', botId: 'a' }]]) }],
    ['taskOwner', { taskOwners: new Map([['task-grp-sess', { roomId: 'r-task' }]]), chatOwners: new Map([['task-grp-sess', 'a']]) }],
  ]) {
    const staleRt = makeRt({ home, workspace, sessionDir: groupDir, workDirs: { a: privateDir } })
    Object.assign(staleRt, extra)
    const staleSeen = []
    staleRt.privateOwnerOf = async (target, options = {}) => {
      staleSeen.push(options.self)
      if (options.self !== 'a' && within(target, realPrivate)) return { id: 'a' }
      return undefined
    }
    const sid = label === 'pastOwner' ? 'old-grp-sess' : 'task-grp-sess'
    await assert.rejects(
      () => resolveOutboundFile(staleRt, { sessionId: sid, path: join(privateDir, 'report.pdf'), trustedAuthorId: 'a' }),
      /File outside workspace/,
    )
    assert.ok(staleSeen.length > 0, `${label}: privateOwnerOf must be consulted`)
    assert.ok(staleSeen.every(self => self === undefined), `${label}: must pass self=undefined, got ${JSON.stringify(staleSeen)}`)
  }
})

test('resolveOutboundFile still lets a Bot serve its own private folder in a DM', async (t) => {
  const root = fixture(t, 'dm-self')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const privateDir = join(root, 'private')
  for (const dir of [home, workspace, privateDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(privateDir, 'report.pdf'), 'own private file')
  const rt = makeRt({ home, workspace, sessionDir: privateDir, workDirs: { a: privateDir } })
  const realPrivate = realpathSync.native(privateDir)
  const seen = []
  rt.privateOwnerOf = async (target, options = {}) => {
    seen.push(options.self)
    if (options.self !== 'a' && within(target, realPrivate)) return { id: 'a' }
    return undefined
  }

  const got = await resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' })
  assert.equal(got.bytes.toString(), 'own private file')
  assert.ok(seen.length > 0 && seen.every(self => self === 'a'), `DM reads must pass the Bot as self, got ${JSON.stringify(seen)}`)
})

test('resolveOutboundFile checks private ownership against the open path when it diverges from the real path', async (t) => {
  const root = fixture(t, 'divergent-open-path')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const nestedPrivate = join(workspace, 'nested-b')
  for (const dir of [home, workspace, nestedPrivate]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(nestedPrivate, 'report.pdf'), 'nested private file')
  const rt = makeRt({ home, workspace })
  const realWorkspace = realpathSync.native(workspace)
  const lexicalTarget = resolve(realWorkspace, 'nested-b', 'report.pdf')
  // Model a symlink or case-only spelling divergence: the real target sits
  // outside the private spelling while the opened chain stays inside it.
  rt.realBeyond = async (path) => (path === lexicalTarget ? resolve(realWorkspace, 'elsewhere', 'report.pdf') : real(path))
  rt.privateOwnerOf = async (target) => (within(target, realpathSync.native(nestedPrivate)) ? { id: 'b' } : undefined)

  await assert.rejects(
    () => resolveOutboundFile(rt, { sessionId: 's', path: './nested-b/report.pdf', trustedAuthorId: 'a' }),
    /File outside workspace/,
  )
})

test('resolveOutboundFile does not pin a platform-sized slab for a tiny file', async (t) => {
  const root = fixture(t, 'tiny-buffer')
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(workspace, 'report.pdf'), 'abc')
  const rt = makeRt({ home, workspace })
  const got = await resolveOutboundFile(rt, { sessionId: 's', path: './report.pdf', trustedAuthorId: 'a' })
  assert.equal(got.bytes.length, 3)
  assert.ok(got.bytes.buffer.byteLength < 128 * 1024, `backing store is ${got.bytes.buffer.byteLength} bytes`)
})
