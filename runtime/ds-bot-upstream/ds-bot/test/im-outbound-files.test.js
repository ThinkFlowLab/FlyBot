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
  const approvedReal = realpathSync(approved)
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
