import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { ENGINES, signedInFor } from '../src/host/local-agents/engines.js'
import { probeSignIn } from '../src/host/local-agents/discover.js'

const writeAt = (home, parts, content) => {
  const file = join(home, ...parts)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

// The `credential` table as OpenCode 2.x creates it, filled the way its INSERT does — note the
// INSERT never names `active`, which is why a probe cannot filter on it.
const credentialDb = (file, rows) => {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec('DROP TABLE IF EXISTS credential')
    db.exec(`CREATE TABLE credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT,
      label TEXT NOT NULL,
      value TEXT NOT NULL,
      connector_id TEXT,
      method_id TEXT,
      active INTEGER,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    )`)
    for (let at = 0; at < rows; at += 1) {
      db.prepare('INSERT INTO credential (id, integration_id, label, value, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)')
        .run(`c${at}`, 'anthropic', 'Anthropic', 'encrypted-value', 1, 1)
    }
  } finally {
    db.close()
  }
  return file
}

const opencode = () => signedInFor(ENGINES['local-opencode'], '/usr/local/bin/opencode')
const kimi = () => signedInFor(ENGINES['local-kimi-cli'], '/usr/local/bin/kimi')
// An empty environment by default: on Windows `LOCALAPPDATA` is always set, and inheriting it would
// send every win32 case to the runner's real profile instead of the fixture.
const probe = (check, home, extra = {}) => probeSignIn('/usr/local/bin/cli', check, { home, env: {}, ...extra })
const SESSION = { anthropic: { type: 'oauth', access: 'a', refresh: 'r' } }
const TOKENS = { access_token: 'a', refresh_token: 'r' }

test('OpenCode reads its credential through XDG_DATA_HOME and needs a real value (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-open-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = opencode()
  assert.notEqual(check, undefined, 'opencode must have a signedIn probe')

  // No file yet.
  assert.equal(await probe(check, home, { platform: 'linux' }), null)

  // ~/.local/share/opencode/auth.json, the fallback when XDG_DATA_HOME is unset.
  const file = writeAt(home, ['.local', 'share', 'opencode', 'auth.json'], JSON.stringify(SESSION))
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(await probe(check, home, { platform }), true, `the same path on ${platform}`)
  }

  // XDG_DATA_HOME wins when it is set and absolute.
  const dataHome = mkdtempSync(join(tmpdir(), 'dsb-2918-xdg-'))
  t.after(() => rmSync(dataHome, { recursive: true, force: true }))
  assert.equal(await probe(check, home, { platform: 'linux', env: { XDG_DATA_HOME: dataHome } }), null, 'an explicit data dir is the only place read')
  writeAt(dataHome, ['opencode', 'auth.json'], JSON.stringify(SESSION))
  assert.equal(await probe(check, home, { platform: 'linux', env: { XDG_DATA_HOME: dataHome } }), true)

  // An isolated profile never falls back to the shared home dir.
  assert.equal(await probe(check, home, { platform: 'linux', isolated: true }), null)

  // Present but not a session: an empty map, an empty entry, a torn write, or the wrong shape.
  for (const content of ['{}', '{"anthropic": {}}', '{"anthropic": {"type": "oauth", "access": ""}}', '{"anthropic":', '[]', 'null', '"token"']) {
    writeFileSync(file, content)
    assert.equal(await probe(check, home, { platform: 'linux' }), null, `not a session: ${content}`)
  }
})

test('a Kimi Code 2.x home ignores the 1.x share dir left behind (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-kimi2-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = kimi()
  const write = parts => writeAt(home, parts, JSON.stringify(TOKENS))

  // A 1.x install: no 2.x home, so the share dir is the login.
  write(['.kimi', 'credentials', 'kimi-code.json'])
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'the 1.x share dir answers when there is no 2.x home')

  // A 2.x home exists but holds no credential — the leftover 1.x file must not speak for it.
  mkdirSync(join(home, '.kimi-code'), { recursive: true })
  assert.equal(
    await probe(check, home, { platform: 'linux' }),
    null,
    'a 2.x home that signed out is not undone by the 1.x file',
  )

  // And once the 2.x home holds a credential, that is the answer.
  write(['.kimi-code', 'credentials', 'kimi-code.json'])
  assert.equal(await probe(check, home, { platform: 'linux' }), true)
})

test('OpenCode 2.x answers from its own database and ignores the leftover auth.json (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-ocdb-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = opencode()

  // A v1 install: no 2.x database, the login is the file.
  const authJson = writeAt(home, ['.local', 'share', 'opencode', 'auth.json'], JSON.stringify(SESSION))
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'v1 answers from auth.json')

  // A 2.x database with a credential answers even though auth.json says nothing new.
  const dbPath = credentialDb(join(home, '.local', 'share', 'opencode', 'opencode.db'), 1)
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'a stored credential is a login')

  // Signed out in 2.x: the table is empty, and the v1 file left behind must not answer for it.
  credentialDb(dbPath, 0)
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'a 2.x logout is not undone by the v1 file')

  // A database that cannot be read is unknown, and still not a reason to trust the v1 file.
  writeFileSync(dbPath, 'not a database at all')
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'an unreadable 2.x database stays unknown')

  // A preview channel keeps its own database file. The v1 file goes away first, so finding the
  // channel database is the only way this can answer `true`.
  rmSync(dbPath, { force: true })
  rmSync(authJson, { force: true })
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'nothing to read yet')
  credentialDb(join(home, '.local', 'share', 'opencode', 'opencode-dev.db'), 2)
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'a channel database is found too')

  // OpenCode resolves its data directory through xdg-basedir everywhere: one path, three platforms.
  rmSync(join(home, '.local', 'share', 'opencode', 'opencode-dev.db'), { force: true })
  const xdgDb = credentialDb(join(home, '.local', 'share', 'opencode', 'opencode.db'), 1)
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(await probe(check, home, { platform }), true, `${platform} reads the same XDG path`)
  }
  assert.equal(xdgDb.endsWith('opencode.db'), true)
  assert.equal(authJson.endsWith('auth.json'), true)
})

test('an auth.json written with a byte-order mark still counts (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-bom-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = opencode()
  const file = join(home, '.local', 'share', 'opencode', 'auth.json')

  // Windows editors and PowerShell write this BOM; JSON.parse rejects it.
  writeAt(home, ['.local', 'share', 'opencode', 'auth.json'], `\uFEFF${JSON.stringify(SESSION)}`)
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'a BOM does not hide a session')

  // An empty map is still signed out, BOM or not.
  writeFileSync(file, `\uFEFF{}`)
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'a BOM does not make an empty map a session')
})

test('a 1.x database without a credential table still falls back to auth.json (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-oc1x-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = opencode()
  const authJson = writeAt(home, ['.local', 'share', 'opencode', 'auth.json'], JSON.stringify(SESSION))

  // OpenCode 1.2+ creates opencode.db for sessions while its login is still auth.json.
  const dbPath = join(home, '.local', 'share', 'opencode', 'opencode.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
  db.close()
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'a database without the table says nothing about a login')

  // Once the app starts keeping credentials, an empty table is a signed-out 2.x install.
  credentialDb(dbPath, 0)
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'a 2.x table that is empty is not undone by the v1 file')
  assert.equal(authJson.endsWith('auth.json'), true)
})

test('a relative data-directory override is unknown rather than the default home (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-ocrel-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = opencode()
  credentialDb(join(home, '.local', 'share', 'opencode', 'opencode.db'), 1)

  // The login is right there under the default home, but the override says otherwise and cannot
  // be resolved — guessing would report a login the CLI never reads.
  assert.equal(await probe(check, home, { platform: 'linux', env: { XDG_DATA_HOME: 'relative/data' } }), null)
  assert.equal(await probe(check, home, { platform: 'win32', env: { XDG_DATA_HOME: 'relative\\data' } }), null)
  // An absolute override is honoured.
  const elsewhere = mkdtempSync(join(tmpdir(), 'dsb-2918-ocabs-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  credentialDb(join(elsewhere, 'opencode', 'opencode.db'), 1)
  assert.equal(await probe(check, home, { platform: 'linux', env: { XDG_DATA_HOME: elsewhere } }), true)

  // Kimi's 1.x share dir follows the same rule.
  writeAt(home, ['.kimi', 'credentials', 'kimi-code.json'], JSON.stringify(TOKENS))
  assert.equal(await probe(kimi(), home, { platform: 'linux', env: { KIMI_SHARE_DIR: 'relative/kimi' } }), null)
})

test('XDG_DATA_HOME moves the database directory on every platform (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-ocwin-'))
  const dataHome = mkdtempSync(join(tmpdir(), 'dsb-2918-ocwin-xdg-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  t.after(() => rmSync(dataHome, { recursive: true, force: true }))
  const check = opencode()

  // The database under the overridden directory is the one read, on macOS and Windows too.
  credentialDb(join(dataHome, 'opencode', 'opencode.db'), 1)
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(
      await probe(check, home, { platform, env: { XDG_DATA_HOME: dataHome } }),
      true,
      `${platform} follows XDG_DATA_HOME`,
    )
  }
  assert.equal(await probe(check, home, { platform: 'win32', env: { XDG_DATA_HOME: join(home, 'nowhere') } }), null)

  // LOCALAPPDATA is not a source of the data directory. The fixture sits exactly where a Windows
  // branch would look, so this case fails on its own if such a branch comes back.
  const localAppData = mkdtempSync(join(tmpdir(), 'dsb-2918-ocwin-local-'))
  t.after(() => rmSync(localAppData, { recursive: true, force: true }))
  credentialDb(join(localAppData, 'opencode', 'Data', 'opencode.db'), 1)
  assert.equal(
    await probe(check, home, { platform: 'win32', env: { LOCALAPPDATA: localAppData } }),
    null,
    'a database under LOCALAPPDATA is not read',
  )
  // With LOCALAPPDATA holding no database at all, only XDG_DATA_HOME can produce a session, so a
  // Windows branch that reads LOCALAPPDATA first would answer null here.
  const emptyLocalAppData = mkdtempSync(join(tmpdir(), 'dsb-2918-ocwin-empty-'))
  t.after(() => rmSync(emptyLocalAppData, { recursive: true, force: true }))
  assert.equal(
    await probe(check, home, { platform: 'win32', env: { LOCALAPPDATA: emptyLocalAppData, XDG_DATA_HOME: dataHome } }),
    true,
    'XDG_DATA_HOME is what decides, even on Windows',
  )
})

test('OPENCODE_DB names the database, and an isolated profile reads no global one (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-ocenv-'))
  const elsewhere = mkdtempSync(join(tmpdir(), 'dsb-2918-ocdb2-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const check = opencode()

  // A v1 file would answer, but the override points at a 2.x database that says otherwise.
  writeAt(home, ['.local', 'share', 'opencode', 'auth.json'], JSON.stringify(SESSION))
  const custom = credentialDb(join(elsewhere, 'custom.db'), 0)
  assert.equal(
    await probe(check, home, { platform: 'linux', env: { OPENCODE_DB: custom } }),
    null,
    'the override decides, and an empty table is not a login',
  )
  credentialDb(custom, 1)
  assert.equal(await probe(check, home, { platform: 'linux', env: { OPENCODE_DB: custom } }), true)

  // A plain relative override is joined onto the data directory, as the CLI resolves it — not cwd.
  assert.equal(await probe(check, home, { platform: 'linux', env: { OPENCODE_DB: 'relative.db' } }), null, 'nothing there yet')
  credentialDb(join(home, '.local', 'share', 'opencode', 'relative.db'), 1)
  assert.equal(
    await probe(check, home, { platform: 'linux', env: { OPENCODE_DB: 'relative.db' } }),
    true,
    'a relative name resolves under the data directory',
  )

  // A relative name that a channel database would also match is still just that one file.
  credentialDb(join(home, '.local', 'share', 'opencode', 'opencode-dev.db'), 1)
  assert.equal(await probe(check, home, { platform: 'linux', env: { OPENCODE_DB: 'opencode-dev.db' } }), true)

  // `:memory:` and a Windows drive-relative path are not files we can read.
  assert.equal(await probe(check, home, { platform: 'linux', env: { OPENCODE_DB: ':memory:' } }), null)
  assert.equal(await probe(check, home, { platform: 'win32', env: { OPENCODE_DB: 'C:custom.db' } }), null)

  // An isolated profile reads no global data directory.
  assert.equal(await probe(check, home, { platform: 'linux', isolated: true }), null)
})

// A 1.x database next to an unreadable one must not hand the answer back to the v1 file: the
// unreadable one could be the 2.x database that holds the real login.
test('an unreadable database beside a 1.x one stays unknown (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-ocmix-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = opencode()
  const dir = join(home, '.local', 'share', 'opencode')
  writeAt(home, ['.local', 'share', 'opencode', 'auth.json'], JSON.stringify(SESSION))

  // A 1.x database (no `credential` table) and a file that is not a database at all.
  const legacy = new DatabaseSync(join(dir, 'opencode.db'))
  try {
    legacy.exec('CREATE TABLE session (id TEXT PRIMARY KEY)')
  } finally {
    legacy.close()
  }
  writeFileSync(join(dir, 'opencode-dev.db'), 'not a database at all')
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'the unreadable one keeps the v1 file out')

  // Without it, the 1.x database alone still lets the v1 file answer.
  rmSync(join(dir, 'opencode-dev.db'), { force: true })
  assert.equal(await probe(check, home, { platform: 'linux' }), true)
})

test('Kimi CLI covers both installs, and an explicit KIMI_CODE_HOME stands alone (#2918)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2918-kimi-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const check = kimi()
  assert.notEqual(check, undefined, 'kimi-cli must have a signedIn probe')
  const at = parts => writeAt(home, parts, JSON.stringify(TOKENS))

  assert.equal(await probe(check, home, { platform: 'win32' }), null)

  // Kimi Code 2.x: ~/.kimi-code/credentials/kimi-code.json.
  at(['.kimi-code', 'credentials', 'kimi-code.json'])
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(await probe(check, home, { platform }), true, `Kimi Code home on ${platform}`)
  }

  // Kimi CLI 1.x: ~/.kimi/credentials/kimi-code.json, used when the 2.x home is empty.
  const codeHome = join(home, '.kimi-code')
  rmSync(codeHome, { recursive: true, force: true })
  assert.equal(await probe(check, home, { platform: 'linux' }), null, 'nothing in either home yet')
  at(['.kimi', 'credentials', 'kimi-code.json'])
  assert.equal(await probe(check, home, { platform: 'linux' }), true, 'the 1.x share dir counts')

  // KIMI_SHARE_DIR moves the 1.x home.
  const shareDir = mkdtempSync(join(tmpdir(), 'dsb-2918-share-'))
  t.after(() => rmSync(shareDir, { recursive: true, force: true }))
  writeAt(shareDir, ['credentials', 'kimi-code.json'], JSON.stringify(TOKENS))
  rmSync(join(home, '.kimi'), { recursive: true, force: true })
  assert.equal(await probe(check, home, { platform: 'linux', env: { KIMI_SHARE_DIR: shareDir } }), true)

  // An explicit KIMI_CODE_HOME is the whole answer: the 1.x login is not borrowed.
  const codeDir = mkdtempSync(join(tmpdir(), 'dsb-2918-code-'))
  t.after(() => rmSync(codeDir, { recursive: true, force: true }))
  assert.equal(
    await probe(check, home, { platform: 'linux', env: { KIMI_CODE_HOME: codeDir, KIMI_SHARE_DIR: shareDir } }),
    null,
    'an explicit 2.x home does not fall back to the 1.x share dir',
  )
  writeAt(codeDir, ['credentials', 'kimi-code.json'], JSON.stringify(TOKENS))
  assert.equal(await probe(check, home, { platform: 'linux', env: { KIMI_CODE_HOME: codeDir, KIMI_SHARE_DIR: shareDir } }), true)

  // An isolated profile reads no shared home, and a file without a token is no session.
  rmSync(codeDir, { recursive: true, force: true })
  assert.equal(await probe(check, home, { platform: 'linux', isolated: true }), null)
  at(['.kimi-code', 'credentials', 'kimi-code.json'])
  for (const content of ['{}', '{"access_token": "", "refresh_token": ""}', '{"expires_at": 1}', '[]', 'null']) {
    writeFileSync(join(home, '.kimi-code', 'credentials', 'kimi-code.json'), content)
    assert.equal(await probe(check, home, { platform: 'linux' }), null, `not a session: ${content}`)
  }
})
