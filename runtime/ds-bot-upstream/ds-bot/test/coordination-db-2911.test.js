import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { CoordinationError, SCHEMA_VERSION, install, openCoordinationDb } from '../src/host/coordination-db.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makeRt = (home, warnings) => ({
  home,
  readOnly: () => undefined,
  hasLoaded: () => true,
  onAdopted: () => () => {},
  ctx: { effect: () => () => {} },
  warn: (...args) => warnings.push(args.map(String).join(' ')),
})

// #2911: a database written by a newer DS Bot cannot be read by this one, and a schema number
// alone leaves the reader stuck. Both guards name the way out and keep their code and details.
test('a newer schema names the way out in both guards (#2911)', () => {
  const dir = tempDir('dsb-coord-newer-')
  const dbPath = join(dir, 'coordination.sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
  raw.close()

  const guided = (error) => {
    assert.equal(error instanceof CoordinationError, true, 'a structured error, not a bare one')
    assert.equal(error.code, 'coordination/schema_newer')
    assert.deepEqual(error.details, { version: SCHEMA_VERSION + 1, supported: SCHEMA_VERSION })
    // What is wrong, and the two ways out — with no data loss the reader did not ask for.
    assert.match(error.message, /newer DS Bot/, 'names the cause')
    assert.match(error.message, /Run the DS Bot version that wrote it/, 'offers the upgrade')
    assert.match(error.message, /move coordination\.sqlite aside — together with its -wal, -shm and -journal files if they exist/, 'names every file to move')
    assert.match(error.message, /coordination history/, 'says what moving them aside costs')
    assert.match(error.message, /Nothing is deleted automatically/, 'promises no silent data loss')
    return true
  }
  assert.throws(() => openCoordinationDb({ path: dbPath, readonly: true }), guided)
  assert.throws(() => openCoordinationDb({ path: dbPath }), guided)
})

// The host sits on every claim, hand-off and IM relay, so one persistent failure must not log
// once per call — and a different failure must still be heard.
test('a persistent failure is reported once per reason, and a new reason reports again (#2911)', () => {
  const dir = tempDir('dsb-coord-warn-')
  const dbPath = join(dir, 'coordination.sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
  raw.close()

  const warnings = []
  const rt = makeRt(dir, warnings)
  install(rt)
  for (let at = 0; at < 5; at += 1) assert.equal(rt.existingCoordDb(), null)
  assert.equal(warnings.length, 1, `one warning for one reason, got ${warnings.length}`)
  assert.match(warnings[0], /coordination database unavailable/)
  assert.match(warnings[0], new RegExp(`schema version ${SCHEMA_VERSION + 1}`), 'the warning carries the actionable message')

  // A different version is a different reason: it must be reported, not swallowed as a repeat.
  const bumped = new DatabaseSync(dbPath)
  bumped.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2}`)
  bumped.close()
  for (let at = 0; at < 3; at += 1) assert.equal(rt.existingCoordDb(), null)
  assert.equal(warnings.length, 2, 'a new reason reports once more')
  assert.match(warnings[1], new RegExp(`schema version ${SCHEMA_VERSION + 2}`))
})

// #2911 review: a failure can be followed by a healthy database without the file ever going
// away (an in-place restore of a compatible backup, or a lock regained through a refresh). That
// success must clear the remembered reason too, or the next identical failure is swallowed.
test('a failure after a successful open reports again without the file going missing (#2911)', () => {
  const dir = tempDir('dsb-coord-reopen-')
  const dbPath = join(dir, 'coordination.sqlite')
  const warnings = []
  const rt = makeRt(dir, warnings)
  install(rt)

  const newer = () => {
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    } finally {
      raw.close()
    }
  }
  // A compatible database to swap in, built away from the watched path.
  const goodDir = tempDir('dsb-coord-reopen-good-')
  const goodPath = join(goodDir, 'coordination.sqlite')
  const good = makeRt(goodDir, [])
  install(good)
  good.coordDb.close()

  newer()
  assert.equal(rt.existingCoordDb(), null)
  assert.equal(warnings.length, 1, 'the first failure is reported')

  // Replaced in place: the path never stops existing, so no missing-file poll clears the memory.
  copyFileSync(goodPath, dbPath)
  const opened = rt.existingCoordDb()
  assert.ok(opened !== null, 'the compatible database opens')
  opened.close()

  // The same failure comes back with the same words: it is a new event, not a repeat.
  newer()
  assert.equal(rt.existingCoordDb(), null)
  assert.equal(warnings.length, 2, 'a failure after a successful open is reported again')
})

// The upgrade a healthy older database takes must not have changed.
test('an older schema still upgrades in place without a warning (#2911)', () => {
  const dir = tempDir('dsb-coord-older-')
  const dbPath = join(dir, 'coordination.sqlite')

  // A real v4 database, then the one additive column and the version removed: v3.
  const first = makeRt(dir, [])
  install(first)
  first.coordDb.close()
  const raw = new DatabaseSync(dbPath)
  raw.exec('ALTER TABLE works DROP COLUMN claimed_from_seq')
  raw.exec('PRAGMA user_version = 3')
  raw.close()

  const warnings = []
  const rt = makeRt(dir, warnings)
  install(rt)
  const db = rt.coordDb
  assert.ok(db !== undefined && db !== null, 'the older database opens')
  assert.equal(db.schemaVersion(), SCHEMA_VERSION)
  assert.equal(db.isClosed(), false)
  db.close()
  assert.deepEqual(warnings, [], 'a healthy upgrade reports nothing')

  const check = new DatabaseSync(dbPath)
  try {
    const columns = new Set(check.prepare('PRAGMA table_info(works)').all().map(column => column.name))
    assert.equal(columns.has('claimed_from_seq'), true, 'the v4 column is added back')
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  } finally {
    check.close()
  }
})
