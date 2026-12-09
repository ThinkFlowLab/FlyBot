import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { cliStartFolder, firstExistingFolder } from '../src/host/local-agents/engines.js'
import { fakeContext } from './fake-ctx.js'

// #3103: a local Agent runs its CLI in the folder DS Bot gives it. DSH creates that Session with
// the team folder, so `header.cwd` used to win over the Bot's own or the group's folder.
async function start(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-folder-3103-'))
  const team = join(home, 'team')
  const mine = join(home, 'mine')
  const group = join(home, 'group')
  const old = join(home, 'old')
  const member = join(home, 'member')
  const projected = join(home, 'projected')
  const state = {
    version: 1,
    workspaceId: 'w1',
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: {
        id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', workDir: mine, model: 'local-antigravity/default', createdAt: 2,
        // The segment ran in `old`; the Bot has worked in `mine` since, so the two must differ.
        segments: [{ sessionId: 'b-old', fallback: 'whole' }],
      },
      c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', workDir: mine, createdAt: 3 },
    },
    rooms: {
      r1: {
        id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, workDir: group,
        sessions: { b: 'gb', c: 'gc' }, memberDirs: { b: member }, segments: { b: [{ sessionId: 'gb-old' }] }, log: [], seq: 0, seen: {},
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services: { workspaceRegistry: { get: id => (id === 'w1' ? { id: 'w1', path: team } : undefined) } } })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  // DSH's own `workingDirectory` projection, stubbed so it can disagree with the header.
  const projectTo = (value) => {
    const get = ctx.get.bind(ctx)
    ctx.get = name => (name === 'workingDirectory' ? { get: () => value } : get(name))
  }
  return { rt, team, mine, group, old, member, projected, projectTo }
}

test('a local Agent Bot works in its own folder, not the team folder DSH reported (#3103)', async (t) => {
  const { rt, team, mine } = await start(t)
  assert.equal(rt.isLocalAgentSession('b'), true, 'the fixture really is a local Agent session')
  assert.equal(rt.sessionFolder({ id: 'b', header: { cwd: team } }), mine)
})

test('a local Agent Bot in a group works in the group folder (#3103)', async (t) => {
  const { rt, team, group } = await start(t)
  assert.equal(rt.isLocalAgentSession('gb'), true)
  assert.equal(rt.sessionFolder({ id: 'gb', header: { cwd: team } }), group)
})

test('a host model Bot keeps the folder DSH reported (#3103)', async (t) => {
  const { rt, team } = await start(t)
  assert.equal(rt.isLocalAgentSession('c'), false)
  assert.equal(rt.sessionFolder({ id: 'c', header: { cwd: team } }), team)
})

// An archived segment keeps the folder it really ran in: its files are there, and its Bot has
// moved on since. The Bot's own chat segment and a group member's both keep their own cwd.
test('an archived local Agent segment keeps the folder it ran in (#3103)', async (t) => {
  const { rt, mine, group, old, member } = await start(t)
  assert.equal(rt.pastOwners.has('b-old'), true, 'the fixture has an archived own-chat segment')
  // The Bot works in `mine` now and the segment ran in `old`: only the header can answer `old`.
  assert.notEqual(old, mine)
  assert.equal(rt.sessionFolder({ id: 'b-old', header: { cwd: old } }), old, 'the segment keeps the folder it ran in')
  assert.equal(rt.pastOwners.has('gb-old'), true, 'and an archived group segment')
  assert.equal(rt.sessionFolder({ id: 'gb-old', header: { cwd: group } }), group, 'the group segment keeps the group folder')
  // A member's own pick inside the group applies once the group has no folder of its own.
  delete rt.state.rooms.r1.workDir
  assert.equal(rt.sessionFolder({ id: 'gb', header: { cwd: group } }), member, 'the member directory wins when the group has none')
})

// The header shortcut also reads DSH's `workingDirectory` projection. For a local Agent both come
// from the Session DSH made with the team folder, so the Bot's or the group's own folder has to win;
// a host model Bot keeps the projection, which is where DSH runs it.
test('a local Agent ignores the workingDirectory projection, a host model keeps it (#3103)', async (t) => {
  const { rt, team, mine, projected, projectTo } = await start(t)
  projectTo(projected)
  assert.equal(rt.sessionFolder({ id: 'b', header: { cwd: team } }), mine, 'the local Agent keeps its own folder')
  assert.equal(rt.sessionFolder({ id: 'c', header: { cwd: team } }), projected, 'the host model Bot follows the projection')
})

// #3103 review: a configured folder that no longer exists would make spawn fail with ENOENT, so the
// CLI starts where the Session really is, then in the team folder.
test('a missing folder falls back to the Session folder and then the team folder (#3103)', async () => {
  const existing = new Set(['/team', '/header', '/mine'])
  const isFolder = async path => existing.has(path)
  assert.equal(await firstExistingFolder(['/gone', '/header', '/team'], isFolder), '/header', 'the Session folder wins over the team folder')
  assert.equal(await firstExistingFolder(['/mine', '/header', '/team'], isFolder), '/mine', 'an existing folder is used as it is')
  assert.equal(await firstExistingFolder(['/gone', '/also-gone', '/team'], isFolder), '/team', 'nothing configured works, so the team folder')
  assert.equal(await firstExistingFolder(['/gone', undefined, ''], isFolder), '/gone', 'with nothing left, the caller still gets a path')
  assert.equal(await firstExistingFolder([], isFolder), undefined)
  assert.equal(await firstExistingFolder(['/anywhere'], undefined), '/anywhere', 'a host without isFolder keeps the old answer')
  assert.equal(await firstExistingFolder(['/boom', '/team'], async () => { throw new Error('denied') }), '/team', 'a failing check counts as missing')
})

// #3103 review: the folder a CLI starts in goes through `cwdFor`, so a configured folder that is
// gone must be replaced there — passing it to spawn is an ENOENT that ends the turn. Everything
// here is real: a real runtime, the real `sessionFolder`, and a real folder that does not exist.
test('cwdFor starts the CLI in a folder that exists (#3103)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cwd-for-3103-'))
  const team = join(home, 'team')
  const headerDir = join(home, 'header')
  const gone = join(home, 'gone-dir')
  mkdirSync(team, { recursive: true })
  mkdirSync(headerDir, { recursive: true })
  const state = {
    version: 1,
    workspaceId: 'w1',
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      // The configured folder is never created, which is the case spawn cannot survive.
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', workDir: gone, model: 'local-antigravity/default', createdAt: 2 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const registry = { get: id => (id === 'w1' ? { id: 'w1', path: team } : undefined) }
  const ctx = fakeContext({ services: { workspaceRegistry: registry } })
  // The folders module reads the registry from the context object itself.
  ctx.workspaceRegistry = registry
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const start = (header) => cliStartFolder({
    sessionId: 'b',
    session: { id: 'b', header },
    sessionFolder: rt.sessionFolder,
    isFolder: rt.isFolder,
    fallbacks: [rt.teamFolder(), tmpdir()],
  })
  assert.equal(await rt.isFolder(gone), false, 'the configured folder really is missing')
  assert.equal(await rt.sessionFolder({ id: 'b', header: { cwd: headerDir } }), gone, 'and it is what DS Bot would hand the CLI')
  assert.equal(await start({ cwd: headerDir }), headerDir, 'so the CLI starts where the Session really is')
  assert.equal(await start({ cwd: gone }), team, 'and in the team folder when the Session folder is gone too')
  assert.equal(await start(undefined), team, 'and when the Session reports no folder at all')
})
