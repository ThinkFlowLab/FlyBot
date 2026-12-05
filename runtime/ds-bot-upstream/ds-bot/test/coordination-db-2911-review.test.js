import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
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

// A database one schema version ahead of this host, with nothing else in it.
function newerDatabase(dbPath) {
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('CREATE TABLE works (work_id TEXT PRIMARY KEY)')
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
  } finally {
    raw.close()
  }
  return dbPath
}

// #2911 review: the refusal message carries the database path, and `isCorruptSqliteError` reads any
// message for the word "corrupt". A profile folder called `corrupt-backup` must not turn a healthy
// newer database into "damaged": that path backs the file up and replaces it with an empty one.
test('a path that mentions corrupt does not get a newer database replaced (#2911)', () => {
  const root = tempDir('dsb-coord-review-')
  const dir = join(root, 'corrupt-backup-notes')
  mkdirSync(dir, { recursive: true })
  const dbPath = newerDatabase(join(dir, 'coordination.sqlite'))
  const before = statSync(dbPath).size

  assert.throws(() => openCoordinationDb({ path: dbPath }), (error) => {
    assert.equal(error instanceof CoordinationError, true, 'a structured refusal, not a crash')
    assert.equal(error.code, 'coordination/schema_newer')
    return true
  })

  assert.equal(existsSync(dbPath), true, 'the database is still there')
  assert.equal(statSync(dbPath).size, before, 'and not rewritten')
  const check = new DatabaseSync(dbPath)
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 1, 'still the newer version')
  } finally {
    check.close()
  }
})

// #2911 review: refusing a database must not touch it. Switching to WAL rewrites the header
// (bytes 18/19 become 2) and leaves `-wal`/`-shm` beside it, and this host retries on every hot
// path. The header is the durable witness: a checkpoint on close removes the sidecar files.
test('a refused database is left exactly as the newer DS Bot wrote it (#2911)', () => {
  const dir = tempDir('dsb-coord-untouched-')
  const dbPath = newerDatabase(join(dir, 'coordination.sqlite'))
  const before = readFileSync(dbPath)
  assert.deepEqual([before[18], before[19]], [1, 1], 'the fixture starts in rollback-journal mode')

  for (let at = 0; at < 3; at += 1) {
    assert.throws(() => openCoordinationDb({ path: dbPath }), err => err?.code === 'coordination/schema_newer')
  }

  const after = readFileSync(dbPath)
  assert.deepEqual([after[18], after[19]], [1, 1], 'the journal mode is still the one the newer DS Bot wrote')
  assert.equal(after.length, before.length, 'no header rewrite')
  assert.equal(existsSync(`${dbPath}-wal`), false, 'no write-ahead log left behind')
  assert.equal(existsSync(`${dbPath}-shm`), false, 'no shared-memory file left behind')
})

// #2911 review: the "already reported" memory has to clear wherever the error memory clears, or a
// database put back at the same path is reported silently.
test('a failure reports again after the database was moved away and back (#2911)', () => {
  const dir = tempDir('dsb-coord-rearm-')
  const dbPath = join(dir, 'coordination.sqlite')

  const warnings = []
  const rt = makeRt(dir, warnings)
  install(rt)

  newerDatabase(dbPath)
  assert.equal(rt.existingCoordDb(), null)
  assert.equal(warnings.length, 1, 'the first failure is reported')

  // The database goes away: nothing is wrong any more, so the memory of it clears.
  rmSync(dbPath, { force: true })
  assert.equal(rt.existingCoordDb(), null)

  // The same failure comes back and must be heard again.
  newerDatabase(dbPath)
  assert.equal(rt.existingCoordDb(), null)
  assert.equal(warnings.length, 2, 'a database put back at the same path reports again')
})
