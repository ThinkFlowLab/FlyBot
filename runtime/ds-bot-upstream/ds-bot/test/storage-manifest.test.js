import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRuntime } from '../index.js'
import {
  PRIVACY_CLASSES,
  PRIVACY_TIERS,
  SQLITE_SIDECAR_SUFFIXES,
  STORAGE_KINDS,
  STORAGE_MANIFEST,
  STORAGE_SCOPES,
  WRITE_DISCIPLINES,
  derivePrivacyLists,
  manifestEntry,
} from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

const DS_BOT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    whaleStored: true,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Launch',
        named: true,
        members: ['m1', 'b2'],
        admin: 'm1',
        mode: 'everyone',
        notice: '',
        sessions: { m1: 'g1', b2: 'g2' },
        seq: 1,
        log: [{ who: 'User', text: 'Hello group', seq: 1 }],
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    ...extra,
  }
}

function startHost(t, { home = mkdtempSync(join(tmpdir(), 'ds-bot-manifest-')), team = makeTeam(), lockHolder } = {}) {
  mkdirSync(home, { recursive: true })
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (lockHolder !== undefined) {
    writeFileSync(join(home, 'state.lock'), JSON.stringify(lockHolder))
  }
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, memoryReview: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const tool = (name, args, sessionId = 'm1') => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  return { ctx, home, rt, call, tool }
}

function writeOtherHostLock(home, token = 'other-owner') {
  writeFileSync(join(home, 'state.lock'), JSON.stringify({
    pid: process.ppid,
    host: hostname(),
    token,
    since: Date.now(),
  }))
}

function patchFspOnce(t, method, match, onHit) {
  const original = fsp[method]
  let hit = false
  t.mock.method(fsp, method, async (targetPath, ...args) => {
    if (!hit && match(String(targetPath))) {
      hit = true
      await onHit(String(targetPath), ...args)
    }
    return original.call(fsp, targetPath, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

test('storage-manifest is a zero-dependency pure module with valid, unique entries and real owners', () => {
  const source = readFileSync(join(DS_BOT_ROOT, 'src/host/storage-manifest.js'), 'utf8')
  assert.doesNotMatch(source, /^\s*import\s+/m, 'storage-manifest.js must have zero imports to guarantee 0 host cycles')
  assert.doesNotMatch(source, /\brequire\s*\(/, 'storage-manifest.js must not call require()')

  assert.ok(Object.isFrozen(STORAGE_MANIFEST))
  assert.ok(STORAGE_MANIFEST.length >= 40, `expected comprehensive manifest, got ${STORAGE_MANIFEST.length}`)

  const seen = new Set()
  const scopes = new Set(STORAGE_SCOPES)
  const kinds = new Set(STORAGE_KINDS)
  const disciplines = new Set(WRITE_DISCIPLINES)
  const classes = new Set(PRIVACY_CLASSES)
  const tiers = new Set(PRIVACY_TIERS)

  for (const item of STORAGE_MANIFEST) {
    assert.ok(Object.isFrozen(item), `${item.name} must be frozen`)
    assert.equal(typeof item.name, 'string')
    assert.ok(item.name.length > 0, 'manifest entry name must be non-empty')
    assert.ok(scopes.has(item.scope), `invalid scope for ${item.name}: ${item.scope}`)
    assert.ok(kinds.has(item.kind), `invalid kind for ${item.name}: ${item.kind}`)
    assert.ok(disciplines.has(item.writeDiscipline), `invalid writeDiscipline for ${item.name}: ${item.writeDiscipline}`)
    assert.equal(typeof item.writeLeaseRequired, 'boolean', `writeLeaseRequired must be boolean for ${item.name}`)
    assert.equal(typeof item.recovery, 'string', `recovery must be string for ${item.name}`)
    assert.ok(item.recovery.trim().length > 0, `recovery must be non-empty for ${item.name}`)
    assert.equal(typeof item.rebuildable, 'boolean', `rebuildable must be boolean for ${item.name}`)
    assert.equal(typeof item.hideFromBots, 'boolean', `hideFromBots must be boolean for ${item.name}`)
    assert.equal(typeof item.moveWithData, 'boolean', `moveWithData must be boolean for ${item.name}`)
    assert.ok(classes.has(item.privacyClass), `invalid privacyClass for ${item.name}: ${item.privacyClass}`)
    assert.ok(tiers.has(item.privacyTier), `invalid privacyTier for ${item.name}: ${item.privacyTier}`)

    const key = `${item.scope}:${item.name}`
    assert.equal(seen.has(key), false, `duplicate manifest entry: ${key}`)
    seen.add(key)

    assert.equal(typeof item.owner, 'string')
    assert.ok(item.owner.startsWith('src/host/'), `owner must be relative path under src/host/: ${item.owner}`)
    assert.equal(existsSync(join(DS_BOT_ROOT, item.owner)), true, `owner file does not exist for ${item.name}: ${item.owner}`)
  }

  // Verify key persistence disciplines are accurately classified (no false append-only labels).
  assert.equal(manifestEntry('ledger')?.writeDiscipline, 'append-only')
  assert.equal(manifestEntry('ledger')?.writeLeaseRequired, true)
  assert.equal(manifestEntry('chat-index.sqlite')?.writeDiscipline, 'mutable-index')
  assert.equal(manifestEntry('chat-index.sqlite')?.rebuildable, true)
  assert.equal(manifestEntry('usage.sqlite')?.writeDiscipline, 'mutable-aggregate')
  assert.equal(manifestEntry('usage.sqlite')?.rebuildable, true)
  assert.equal(manifestEntry('coordination.sqlite')?.writeDiscipline, 'sqlite-tx')
  assert.equal(manifestEntry('coordination.sqlite')?.writeLeaseRequired, true)
  assert.equal(manifestEntry('coordination.sqlite')?.rebuildable, false)
  assert.equal(manifestEntry('state.json')?.writeDiscipline, 'atomic-replace')
  assert.equal(manifestEntry('state.json')?.writeLeaseRequired, true)
  assert.equal(manifestEntry('secrets.json')?.writeDiscipline, 'atomic-replace')
  assert.equal(manifestEntry('secrets.json')?.writeLeaseRequired, true)
  assert.equal(manifestEntry('phone.json')?.hideFromBots, true)
  assert.equal(manifestEntry('phone.json')?.writeLeaseRequired, true)
  assert.equal(manifestEntry('state.lock')?.moveWithData, false)
  assert.equal(manifestEntry('inflight.json')?.moveWithData, false)
  assert.equal(manifestEntry('workspace')?.moveWithData, false)
  assert.equal(manifestEntry('browser-profiles/*/cookies.json')?.owner, 'src/host/browser/session.js')
  assert.equal(manifestEntry('plugin-catalog-cache.json')?.rebuildable, true)
  assert.equal(manifestEntry('plugin-kill-list.json')?.hideFromBots, true)
})

test('privacy.js derives host protection lists from storage-manifest.js and protects all critical artifacts', async (t) => {
  const privacySrc = readFileSync(join(DS_BOT_ROOT, 'src/host/privacy.js'), 'utf8')
  assert.match(privacySrc, /import\s*\{\s*derivePrivacyLists\s*\}\s*from\s*'\.\/storage-manifest\.js'/)
  assert.match(privacySrc, /const API_FILE_NAMES = PRIVACY_LISTS\.apiFileNames/)
  assert.match(privacySrc, /const HOST_UNAMBIGUOUS_FILES = PRIVACY_LISTS\.hostUnambiguousFiles/)
  assert.match(privacySrc, /const HOME_GENERIC_FILES = PRIVACY_LISTS\.homeGenericFiles/)
  assert.match(privacySrc, /const DSH_GENERIC_FILES = PRIVACY_LISTS\.dshGenericFiles/)

  const lists = derivePrivacyLists()
  for (const name of ['api-endpoint.json', 'api-tokens.json', 'api-token-usage.json', 'api-audit.jsonl', 'api-config.json', 'api-runs.json', 'api-uploads']) {
    assert.ok(lists.apiFileNames.includes(name), `apiFileNames missing ${name}`)
  }
  for (const db of ['chat-index.sqlite', 'usage.sqlite']) {
    for (const suffix of ['', ...SQLITE_SIDECAR_SUFFIXES]) {
      assert.ok(lists.hostProtectedBotHomeFiles.includes(`${db}${suffix}`), `hostProtectedBotHomeFiles missing ${db}${suffix}`)
      assert.ok(lists.sharedBotHomeFiles.includes(`${db}${suffix}`), `sharedBotHomeFiles missing ${db}${suffix}`)
    }
  }
  for (const suffix of ['', ...SQLITE_SIDECAR_SUFFIXES]) {
    assert.ok(lists.apiProtectedFiles.includes(`coordination.sqlite${suffix}`), `apiProtectedFiles missing coordination.sqlite${suffix}`)
  }
  for (const file of ['state.json', 'state.lock', 'secrets.json', 'secrets.lock', 'phone.json', 'plugin-kill-list.json', 'ui-plugin-consent.json', '.env']) {
    assert.ok(lists.hostProtectedBotHomeFiles.includes(file), `hostProtectedBotHomeFiles missing ${file}`)
  }
  assert.equal(manifestEntry('connectors')?.privacyTier, 'host', 'connector credential stores are host-owned in every team')
  assert.equal(manifestEntry('connectors')?.privacyClass, 'home-generic', 'connectors must be a home-generic name so inline-interpreter dynamic paths are anchored')
  assert.equal(manifestEntry('connectors')?.bareKnownHostDir, true, 'connectors must be a bare-known host dir like credentials')
  assert.ok(lists.hostProtectedBotHomeDirs.includes('connectors'), 'hostProtectedBotHomeDirs missing connectors')
  assert.ok(lists.sharedBotHomeDirs.includes('connectors'), 'sharedBotHomeDirs keeps connectors fenced in private teams')
  assert.ok(lists.homeGenericFiles.includes('connectors'), 'homeGenericFiles missing connectors')
  assert.ok(lists.hostGenericFiles.includes('connectors'), 'hostGenericFiles missing connectors')
  assert.equal(lists.hostRunCodeHomeFileNames.includes('.env'), false, '.env stays excluded from bare run_code fallback')
  assert.ok(lists.hostRunCodeHomeFileNames.includes('phone.json'))
  assert.ok(lists.hostRunCodeHomeFileNames.includes('plugin-kill-list.json'))
  assert.ok(lists.hostRunCodeHomeFileNames.includes('ui-plugin-consent.json'))
  assert.ok(lists.hostRunCodeHomeFileNames.includes('connectors'), 'hostRunCodeHomeFileNames covers host-owned dirs, mirroring hostRunCodeDshFileNames')
  assert.ok(lists.hostRunCodeDshFileNames.includes('credentials'), 'hostRunCodeDshFileNames covers the credentials dir')
  for (const dir of ['credentials', 'secret-refs', 'secret-files', 'api-uploads', 'connectors']) {
    assert.ok(lists.bareKnownHostDirs.includes(dir), `bareKnownHostDirs missing ${dir}`)
  }
  for (const dir of ['api-uploads', 'task-reports', 'reports', 'transfer-wal', 'im', 'group-lines', 'group-logs', 'handoff-results', 'segment-notes', 'ledger', 'logs']) {
    assert.ok(lists.sharedBotHomeDirs.includes(dir), `sharedBotHomeDirs missing ${dir}`)
  }

  // Real runtime check: Bots cannot read <home>/phone.json or <home>/plugin-kill-list.json,
  // while an unrelated workspace file named phone.json stays readable.
  const workspace = mkdtempSync(join(tmpdir(), 'ds-bot-manifest-ws-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(workspace, 'phone.json'), '{"example":true}')

  const { ctx, home, call } = startHost(t, { team: makeTeam({ prefs: { workspace } }) })
  await call('state')
  writeFileSync(join(home, 'phone.json'), '{"secret":"relay-token"}')
  writeFileSync(join(home, 'plugin-kill-list.json'), '{"issuedAt":"2026-12-04T00:00:00Z","entries":[]}')

  const middleware = ctx.listeners.get('tools/execute')
  assert.ok(Array.isArray(middleware) && middleware.length > 0, 'tools/execute middleware must be registered')
  const runRead = async (filePath) => {
    let ran = false
    const exec = { name: 'read', arguments: { file_path: filePath }, agent: { id: 'b2', session: { id: 'b2', cwd: workspace } } }
    let idx = 0
    const next = async () => {
      if (idx < middleware.length) return middleware[idx++](exec, next)
      ran = true
      return { ok: true }
    }
    try {
      await next()
      return { ran }
    } catch (error) {
      return { ran, error: error?.message ?? String(error) }
    }
  }

  const blockedPhone = await runRead(join(home, 'phone.json'))
  assert.equal(blockedPhone.ran, false, '<home>/phone.json must be blocked')
  assert.match(blockedPhone.error, /cannot read or modify DS Bot host state/i)
  const blockedKillList = await runRead(join(home, 'plugin-kill-list.json'))
  assert.equal(blockedKillList.ran, false, '<home>/plugin-kill-list.json must be blocked')
  assert.match(blockedKillList.error, /cannot read or modify DS Bot host state/i)
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b2.json'), '{"session":"b2","lastAt":1,"preview":"private preview"}')
  const blockedTail = await runRead(join(home, 'chat-tails', 'b2.json'))
  assert.equal(blockedTail.ran, false, '<home>/chat-tails/<botId>.json must be blocked even in a default non-private team')
  assert.match(blockedTail.error, /cannot read or modify DS Bot host state/i)

  // Connector credential stores are host-owned in every team: a Bot in a
  // default non-private team can never read the X connector's Grok CLI
  // auth.json — the same fence .credentials.yaml and secrets.json carry.
  mkdirSync(join(home, 'connectors', 'x', 'grok'), { recursive: true })
  writeFileSync(join(home, 'connectors', 'x', 'grok', 'auth.json'), '{"grok":{"key":"connector-session"}}')
  const blockedConnectorAuth = await runRead(join(home, 'connectors', 'x', 'grok', 'auth.json'))
  assert.equal(blockedConnectorAuth.ran, false, '<home>/connectors/x/grok/auth.json must be blocked in a non-private team')
  assert.match(blockedConnectorAuth.error, /cannot read or modify DS Bot host state/i)
  const blockedConnectorDir = await runRead(join(home, 'connectors', 'x'))
  assert.equal(blockedConnectorDir.ran, false, '<home>/connectors must be blocked in a non-private team')
  assert.match(blockedConnectorDir.error, /cannot read or modify DS Bot host state/i)

  const allowedWorkspace = await runRead(join(workspace, 'phone.json'))
  assert.equal(allowedWorkspace.ran, true, `unrelated workspace phone.json must stay readable (got: ${allowedWorkspace.error})`)
})

test('secrets.js rejects commit on read-only, lock loss, and mid-write lease invalidation without modifying secrets.json', async (t) => {
  // 1. Read-only host rejects and does not modify secrets.json.
  const roHome = mkdtempSync(join(tmpdir(), 'ds-bot-manifest-sec-ro-'))
  const originalSecrets = JSON.stringify({ version: 1, secrets: [{ name: 'EXISTING', value: 'keep-me-1234', purpose: 'orig', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 }] }, null, 2)
  writeFileSync(join(roHome, 'secrets.json'), originalSecrets)
  const ro = startHost(t, {
    home: roHome,
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-ro', since: Date.now() },
  })
  await ro.call('state')
  const roRes = await ro.call('secret-set', { name: 'NEW_KEY', value: 'should-not-write-1234', purpose: 'test' })
  assert.equal(roRes.error.code, 'bot/read-only')
  assert.equal(readFileSync(join(roHome, 'secrets.json'), 'utf8'), originalSecrets)

  // 2. Lock loss before persist (rt.readOnly() still undefined before refresh) rejects with ELOCKLOST.
  const lost = startHost(t)
  await lost.call('state')
  writeFileSync(join(lost.home, 'secrets.json'), originalSecrets)
  writeOtherHostLock(lost.home, 'stolen-before-secret')
  assert.equal(lost.rt.readOnly(), undefined)
  await assert.rejects(
    lost.rt.secretEndpoint('secret-set', { name: 'STOLEN_KEY', value: 'should-not-write-5678', purpose: 'test' }),
    { code: 'ELOCKLOST' },
  )
  assert.equal(readFileSync(join(lost.home, 'secrets.json'), 'utf8'), originalSecrets)

  // 3. Mid-write lock loss while temp file is being written rejects and preserves disk bytes + cleans up temp.
  const mid = startHost(t)
  await mid.call('state')
  const initRes = await mid.call('secret-set', { name: 'BASE_KEY', value: 'initial-secret-value', purpose: 'base' })
  assert.equal(initRes.error, undefined)
  const beforeBytes = readFileSync(join(mid.home, 'secrets.json'), 'utf8')

  patchFspOnce(
    t,
    'writeFile',
    p => p.startsWith(join(mid.home, 'secrets.json.')),
    async () => {
      writeOtherHostLock(mid.home, 'stolen-mid-secret')
    },
  )
  const midRes = await mid.call('secret-set', { name: 'MID_KEY', value: 'never-lands-on-disk', purpose: 'mid' })
  assert.ok(midRes.error, 'secret-set must fail when lock is lost mid-write')
  assert.match(midRes.error.message, /lost the state lock/i)
  assert.equal(readFileSync(join(mid.home, 'secrets.json'), 'utf8'), beforeBytes)
  assert.deepEqual(
    readdirSync(mid.home).filter(name => name.startsWith('secrets.json.') && name.endsWith('.tmp')),
    [],
    'failed secrets temp file must be unlinked',
  )
})

test('ledger.js rejects append/merge on read-only, lock loss, and mid-flight lease loss without modifying ledger files', async (t) => {
  // 1. Read-only host rejects append via written() and leaves disk untouched.
  const roHome = mkdtempSync(join(tmpdir(), 'ds-bot-manifest-led-ro-'))
  mkdirSync(join(roHome, 'ledger'), { recursive: true })
  const bookPath = join(roHome, 'ledger', 'group-r1.jsonl')
  const initialBook = `${JSON.stringify({ seq: 1, text: 'hello' })}\n`
  writeFileSync(bookPath, initialBook)
  const ro = startHost(t, {
    home: roHome,
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-ledger', since: Date.now() },
  })
  await ro.call('state')
  ro.rt.ledger.append('group-r1', { seq: 2, text: 'blocked-readonly' })
  await assert.rejects(ro.rt.ledger.written('group-r1'), { code: 'bot/read-only' })
  await ro.rt.ledger.flush('group-r1')
  assert.equal(readFileSync(bookPath, 'utf8'), initialBook)
  assert.equal(ro.rt.ledger.records('group-r1').length, 1)

  // 2. Lock loss before append rejects with ELOCKLOST and leaves disk untouched.
  const lost = startHost(t)
  await lost.call('state')
  lost.rt.ledger.append('group-r1', { seq: 2, text: 'committed' })
  await lost.rt.ledger.written('group-r1')
  const lostBookPath = join(lost.home, 'ledger', 'group-r1.jsonl')
  const committedBytes = readFileSync(lostBookPath, 'utf8')
  const committedCount = lost.rt.ledger.records('group-r1').length

  writeOtherHostLock(lost.home, 'stolen-ledger')
  lost.rt.ledger.append('group-r1', { seq: 3, text: 'after-lock-loss' })
  await assert.rejects(lost.rt.ledger.written('group-r1'), { code: 'ELOCKLOST' })
  await lost.rt.ledger.flush('group-r1')
  assert.equal(readFileSync(lostBookPath, 'utf8'), committedBytes)
  assert.equal(lost.rt.ledger.records('group-r1').length, committedCount)

  // mergeRecords also refuses without touching disk after lock loss.
  assert.equal(await lost.rt.ledger.mergeRecords('group-r1', [{ id: 'legacy-1', seq: 0, text: 'old' }]), false)
  assert.equal(readFileSync(lostBookPath, 'utf8'), committedBytes)

  // 3. Mid-flight lock loss between mkdir and appendFile rejects with ELOCKLOST and leaves disk untouched.
  const mid = startHost(t)
  await mid.call('state')
  mid.rt.ledger.append('group-r1', { seq: 2, text: 'first' })
  await mid.rt.ledger.written('group-r1')
  const midBookPath = join(mid.home, 'ledger', 'group-r1.jsonl')
  const midBefore = readFileSync(midBookPath, 'utf8')
  const midCount = mid.rt.ledger.records('group-r1').length

  patchFspOnce(
    t,
    'mkdir',
    p => p === join(mid.home, 'ledger'),
    async () => {
      writeOtherHostLock(mid.home, 'stolen-mid-ledger')
    },
  )
  mid.rt.ledger.append('group-r1', { seq: 3, text: 'mid-loss' })
  await assert.rejects(mid.rt.ledger.written('group-r1'), { code: 'ELOCKLOST' })
  await mid.rt.ledger.flush('group-r1')
  assert.equal(readFileSync(midBookPath, 'utf8'), midBefore)
  assert.equal(mid.rt.ledger.records('group-r1').length, midCount)
})

test('memory.js rejects commit on read-only, lock loss, and lockEpoch change without modifying memory files', async (t) => {
  // 1. Read-only host rejects memory write and writes nothing.
  const roHome = mkdtempSync(join(tmpdir(), 'ds-bot-manifest-mem-ro-'))
  const ro = startHost(t, {
    home: roHome,
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-mem', since: Date.now() },
  })
  await ro.call('state')
  await assert.rejects(
    ro.tool('bot_remember', { text: 'Should never be saved read-only' }, 'm1'),
    /Memory cannot change now/,
  )
  await assert.rejects(
    ro.rt.memoryAdd({ botId: 'm1', text: 'Direct read-only write' }),
    { code: 'bot/read-only' },
  )
  assert.equal(existsSync(join(roHome, 'memory', 'bots', 'm1', 'MEMORY.md')), false)
  assert.equal(existsSync(join(roHome, 'memory', 'journal.jsonl')), false)

  // 2. Lock loss before commit rejects with ELOCKLOST and leaves existing MEMORY.md + journal untouched.
  const lost = startHost(t)
  await lost.call('state')
  await lost.tool('bot_remember', { text: 'Initial durable preference' }, 'm1')
  const memPath = join(lost.home, 'memory', 'bots', 'm1', 'MEMORY.md')
  const journalPath = join(lost.home, 'memory', 'journal.jsonl')
  const beforeMem = readFileSync(memPath, 'utf8')
  const beforeJournal = readFileSync(journalPath, 'utf8')

  writeOtherHostLock(lost.home, 'stolen-mem')
  await assert.rejects(
    lost.rt.memoryAdd({ botId: 'm1', text: 'Direct lock-lost write' }),
    { code: 'ELOCKLOST' },
  )
  await assert.rejects(
    lost.tool('bot_remember', { text: 'After lock loss should fail' }, 'm1'),
    /lost the state lock/i,
  )
  assert.equal(readFileSync(memPath, 'utf8'), beforeMem)
  assert.equal(readFileSync(journalPath, 'utf8'), beforeJournal)
  assert.equal(existsSync(join(lost.home, 'memory', 'pending.json')), false)

  // 3. Mid-commit lock loss while staging pending.json rejects with ELOCKLOST and leaves disk untouched.
  const mid = startHost(t)
  await mid.call('state')
  await mid.tool('bot_remember', { text: 'Baseline memory entry' }, 'm1')
  const midMemPath = join(mid.home, 'memory', 'bots', 'm1', 'MEMORY.md')
  const midJournalPath = join(mid.home, 'memory', 'journal.jsonl')
  const midBeforeMem = readFileSync(midMemPath, 'utf8')
  const midBeforeJournal = readFileSync(midJournalPath, 'utf8')

  patchFspOnce(
    t,
    'writeFile',
    p => p.includes('.pending.json.'),
    async () => {
      writeOtherHostLock(mid.home, 'stolen-mid-mem')
    },
  )
  await assert.rejects(
    mid.rt.memoryAdd({ botId: 'm1', text: 'Mid-write stolen lock entry' }),
    { code: 'ELOCKLOST' },
  )
  assert.equal(readFileSync(midMemPath, 'utf8'), midBeforeMem)
  assert.equal(readFileSync(midJournalPath, 'utf8'), midBeforeJournal)
  assert.equal(existsSync(join(mid.home, 'memory', 'pending.json')), false)

  // 4. Mid-commit lockEpoch change (lock lost + external state.json edit + refresh/adopt) rejects with ELOCKLOST.
  const epochHost = startHost(t)
  await epochHost.call('state')
  await epochHost.tool('bot_remember', { text: 'Epoch baseline entry' }, 'm1')
  const epMemPath = join(epochHost.home, 'memory', 'bots', 'm1', 'MEMORY.md')
  const epJournalPath = join(epochHost.home, 'memory', 'journal.jsonl')
  const epBeforeMem = readFileSync(epMemPath, 'utf8')
  const epBeforeJournal = readFileSync(epJournalPath, 'utf8')

  patchFspOnce(
    t,
    'writeFile',
    p => p.includes('.pending.json.'),
    async () => {
      // Simulate lock disappearing + external state update + reclaim adopting new state (bumps lockEpoch & serial).
      rmSync(join(epochHost.home, 'state.lock'), { force: true })
      const externalTeam = makeTeam({ revision: 99 })
      writeFileSync(join(epochHost.home, 'state.json'), JSON.stringify(externalTeam))
      await epochHost.rt.refresh()
    },
  )
  await assert.rejects(
    epochHost.rt.memoryAdd({ botId: 'm1', text: 'Stale epoch entry' }),
    { code: 'ELOCKLOST' },
  )
  assert.equal(readFileSync(epMemPath, 'utf8'), epBeforeMem)
  assert.equal(readFileSync(epJournalPath, 'utf8'), epBeforeJournal)
  assert.equal(existsSync(join(epochHost.home, 'memory', 'pending.json')), false)
})
