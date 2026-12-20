// Direct AccountManager integration tests for PR 1a. These run the real manager
// against the fake official CLI binaries and temporary per-account config dirs.
// They do not wait for channel endpoint wiring, do not read real credentials,
// and do not use network or a paid API.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { ACCOUNT_ADAPTERS, AccountManager, extractAccountIdentity, readFileAccountIdentity } from '../src/host/local-agents/accounts.js'
import { spawnAgent } from '../src/host/local-agents/discover.js'
import { engineOf } from '../src/host/local-agents/engines.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const LOGIN_FIXTURES = {
  claude: FIXTURE('fake-claude-login.mjs'),
  codex: FIXTURE('fake-codex-login.mjs'),
  grok: FIXTURE('fake-grok-login.mjs'),
}
const BASE = { claude: 'local-claude-code', codex: 'local-codex-cli', grok: 'local-grok-cli' }
const HOME_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', grok: 'GROK_HOME' }
const CRED = { claude: '.credentials.json', codex: 'auth.json', grok: 'auth.json' }
const UPPER = { claude: 'CLAUDE', codex: 'CODEX', grok: 'GROK' }

function writeCliShim(root, name, script) {
  if (process.platform === 'win32') {
    const cmd = join(root, `${name}.cmd`)
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return cmd
  }
  const shim = join(root, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, timeoutMs = 8000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(40)
  }
}
// The cancel contract since round 3: a stop whose proof misses the settle
// budget is a retryable failure, never a silent success. Under suite load the
// tree kill can exceed that budget once; the retry is the designed continuation.
async function cancelWithRetry(manager, route, { attempts = 6 } = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await manager.cancelLogin(route)
    } catch (error) {
      if (!/did not stop in time/i.test(error?.message ?? '')) throw error
      lastError = error
      await delay(600)
    }
  }
  throw lastError
}
function markerLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => {
    const [event, pid] = line.split(' ')
    return { event, pid: Number(pid) }
  })
}

// Creates a manager whose specs are the real engine-derived route specs, with
// only test-only fake knobs added to their environment. The real credential
// isolation variables (CODEX_HOME etc.) therefore travel exactly as production
// intends; FAKE_* knobs only steer the stand-in CLI.
function setupManager(t, kind, { profiles = [], specEnv = {}, invalidate = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), `dsb-acctmgr-${kind}-`))
  const executable = writeCliShim(root, `fake-${kind}-cli`, LOGIN_FIXTURES[kind])
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const effects = []
  const upper = UPPER[kind]
  // cleanEnv inherits process.env, so a scenario knob exported here would leak
  // into later tests of this file. Snapshot and restore every fake knob.
  const envBackup = {}
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(`${upper}_FAKE_`)) envBackup[key] = process.env[key]
  }
  const makeSpec = (route) => {
    const found = engineOf(route, [], profiles, { home })
    if (found === undefined) return undefined
    // engineOf returns the shared ENGINES entry for a base route; cloning keeps
    // one test's knobs out of every later spec built from the same module.
    const spec = { ...found }
    spec.env = { ...found.env, ...specEnv }
    if (spec.profile === true && spec.profileDir) {
      mkdirSync(spec.profileDir, { recursive: true })
      // The real profile spec already carries CODEX_HOME/CLAUDE_CONFIG_DIR/GROK_HOME.
      // Test defaults live under it so the fake can derive its trigger path.
      spec.env[`${upper}_FAKE_TIMEOUT_MS`] ??= '30000'
    } else {
      const accountHome = join(root, 'global-home')
      spec.env[HOME_ENV[kind]] ??= accountHome
      mkdirSync(accountHome, { recursive: true })
      spec.env[`${upper}_FAKE_TIMEOUT_MS`] ??= '30000'
    }
    return spec
  }
  const livePids = []
  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: makeSpec,
    executableForBase: () => executable,
    effect: fn => { effects.push(fn) },
    warn: () => {},
    invalidateRoute: async (route) => { invalidate.push(route) },
    // Tests exercise the modern-CLI path: version-dependent isolation gates
    // (grok named-account leader sockets) would otherwise fail closed before
    // the behavior under test is reached.
    versionForBase: () => '9.9.9',
    // The production spawner handles Windows .cmd shims; never reproduce a naive spawn.
    // Every spawned pid is recorded so teardown can prove none survives the test.
    spawnCommand: (exe, args, opts = {}) => {
      const child = spawnAgent(exe, args, opts)
      if (child?.pid !== undefined) livePids.push(child.pid)
      return child
    },
    probeSignIn: async (_exe, _check, opts = {}) => {
      const dir = opts.extraEnv?.[HOME_ENV[kind]]
      if (typeof dir !== 'string' || dir === '') return null
      return existsSync(join(dir, CRED[kind]))
    },
  })
  t.after(async () => {
    // Real disposal: terminateChild on every live login process, not a bare flag.
    manager.dispose()
    // Wait for every child observed running to actually leave the process table
    // before the temp tree is removed; a failed assertion must never leak a CLI.
    const deadline = Date.now() + 8000
    for (const pid of livePids) {
      while (Date.now() < deadline) {
        try { process.kill(pid, 0) } catch { break }
        await new Promise(resolve => setTimeout(resolve, 60))
      }
    }
    for (const key of Object.keys(process.env)) {
      if (key.startsWith(`${upper}_FAKE_`)) delete process.env[key]
    }
    Object.assign(process.env, envBackup)
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return { root, home, executable, manager, effects, invalidate, livePids }
}

function flatChallenge(snapshot) {
  // The exact endpoint projection is still being unified. The manager currently
  // nests challenge fields; tests read either spelling so this suite can pin
  // behavior while the wire shape decision happens in one place.
  return { ...snapshot.challenge, ...snapshot }
}

test('manager device login parses stderr/ANSI/chunked output, completes, verifies credentials and invalidates the route', async (t) => {
  const kind = 'codex'
  const invalidated = []
  const { root, manager } = setupManager(t, kind, {
    invalidate: invalidated,
    specEnv: {
      CODEX_FAKE_STREAM: 'stderr',
      CODEX_FAKE_ANSI: '1',
      CODEX_FAKE_CHUNKED: '1',
    },
  })
  const begin = await manager.beginLogin(BASE.codex)
  const first = flatChallenge(begin)
  assert.equal(first.state === 'starting' || first.state === 'waiting', true)
  const challenge = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' && typeof status.url === 'string' && typeof status.userCode === 'string' ? status : null
  }, 5000, 'device challenge')
  assert.equal(challenge.flow, 'device')
  assert.equal(new URL(challenge.url).protocol, 'https:')
  assert.equal(challenge.userCode, 'FCOD-E42A', 'bare user code on the line after the instruction is captured')
  assert.equal(challenge.acceptsCode, false)

  const confDir = join(root, 'global-home')
  const trigger = join(confDir, 'codex-complete.trigger')
  mkdirSync(dirname(trigger), { recursive: true })
  writeFileSync(trigger, 'done')
  const final = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return ['completed', 'complete'].includes(status.state) ? status : null
  }, 12000, 'login completion')
  assert.ok(final)
  assert.equal(existsSync(join(confDir, 'auth.json')), true, 'fake credential persisted in the isolated home')
  assert.deepEqual(invalidated, [BASE.codex], 'identity change invalidates the route exactly once')
  const blob = JSON.stringify(final)
  assert.equal(blob.includes('access_token'), false)
  assert.equal(blob.includes('refresh_token'), false)
})

test('manager Claude login accepts a manually pasted code through stdin and rejects a wrong code', async (t) => {
  const kind = 'claude'
  const { manager } = setupManager(t, kind, {
    specEnv: {
      CLAUDE_FAKE_ACCEPTS_CODE: '1',
      CLAUDE_FAKE_EXPECT_CODE: 'right-code-123',
    },
  })
  const begin = await manager.beginLogin(BASE.claude)
  assert.ok(begin)
  const waiting = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'waiting' ? status : null
  }, 5000, 'Claude challenge')
  assert.equal(waiting.flow, 'browser')
  assert.equal(waiting.acceptsCode, true)
  assert.match(waiting.url ?? '', /^https:\/\//)

  const wrong = await manager.submitLoginCode(BASE.claude, 'wrong-code-999')
  assert.equal(['submitting', 'waiting'].includes(wrong.state), true)
  const failed = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'failed' ? status : null
  }, 5000, 'wrong code failure')
  assert.match(failed.error ?? '', /invalid authorization code|login failed/i)

  // A fresh attempt with the right code completes.
  await manager.beginLogin(BASE.claude)
  await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'waiting' ? status : null
  }, 5000, 'second Claude challenge')
  await manager.submitLoginCode(BASE.claude, 'right-code-123')
  // Since round 4 completion carries process-tree proof: publishing can cost
  // real time, so the budget follows the semantic wait, not the old best case.
  const done = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return ['completed', 'complete'].includes(status.state) ? status : null
  }, 12000, 'right code completion')
  assert.ok(done)
})

test('submitLoginCode serializes under withLock and refuses cancelled or already-submitting runs', async (t) => {
  const kind = 'claude'
  const { manager } = setupManager(t, kind, {
    specEnv: {
      CLAUDE_FAKE_ACCEPTS_CODE: '1',
      CLAUDE_FAKE_EXPECT_CODE: 'right-code-123',
    },
  })
  await manager.beginLogin(BASE.claude)
  await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'waiting' ? status : null
  }, 5000, 'Claude challenge')

  const run = manager.runs.get(BASE.claude)
  assert.ok(run)
  run.cancelled = true
  await assert.rejects(
    () => manager.submitLoginCode(BASE.claude, 'right-code-123'),
    /No login is waiting for a code/,
  )

  run.cancelled = false
  run.state = 'submitting'
  await assert.rejects(
    () => manager.submitLoginCode(BASE.claude, 'right-code-123'),
    /already being submitted/,
  )
  await manager.cancelLogin(BASE.claude).catch(() => {})
})

test('manager cancel terminates the login process and records cancelled state', async (t) => {
  const kind = 'grok'
  const marker = join(mkdtempSync(join(tmpdir(), 'dsb-acctmgr-marker-parent-')), 'marker.log')
  const { manager } = setupManager(t, kind, {
    specEnv: { GROK_FAKE_MARKER: marker },
  })
  await manager.beginLogin(BASE.grok)
  await until(() => markerLines(marker).some(line => line.event === 'start'), 5000, 'login child start')
  const pid = markerLines(marker).find(line => line.event === 'start').pid
  const cancel = await cancelWithRetry(manager, BASE.grok)
  assert.equal(cancel.state, 'cancelled')
  await until(() => {
    if (markerLines(marker).some(line => line.event === 'end' && line.pid === pid)) return true
    try { process.kill(pid, 0); return false } catch { return true }
  }, 5000, 'login child death')
  rmSync(dirname(marker), { recursive: true, force: true, maxRetries: 5 })
})

test('manager per-account single-flight serializes concurrent begins for one route', async (t) => {
  const kind = 'codex'
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctmgr-lock-'))
  const marker = join(root, 'marker.log')
  const { manager } = setupManager(t, kind, {
    specEnv: { CODEX_FAKE_MARKER: marker },
  })
  const [a, b] = await Promise.all([
    manager.beginLogin(BASE.codex),
    manager.beginLogin(BASE.codex),
  ])
  assert.ok(a)
  assert.ok(b)
  // The invariant is deduplication, not spawn speed: under full-suite load a
  // Windows child process can take far longer than any fixed delay to start.
  // Wait until the one legitimate child has actually started, then give any
  // forbidden second spawn ample room to betray itself.
  await until(() => markerLines(marker).some(line => line.event === 'start'), 8000, 'the single deduplicated login child start')
  await delay(800)
  const starts = markerLines(marker).filter(line => line.event === 'start')
  assert.equal(starts.length, 1, `one account means one official login process; saw ${starts.length}`)
  await cancelWithRetry(manager, BASE.codex)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

test('manager dangerous URLs never enter a challenge or its error text (strict leak scan)', async (t) => {
  const kind = 'grok'
  const { manager } = setupManager(t, kind, {
    specEnv: { GROK_FAKE_SCENARIO: 'invalid-url', GROK_FAKE_TIMEOUT_MS: '600' },
  })
  await manager.beginLogin(BASE.grok)
  const final = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.grok))
    return ['failed', 'expired'].includes(status.state) ? status : null
  }, 5000, 'invalid-url login failure')
  const blob = JSON.stringify(final)
  assert.equal(blob.includes('javascript:'), false, 'dangerous protocol never reaches state or error text (spec §4.4)')
  assert.equal(blob.includes('169.254.169.254'), false, 'metadata endpoint never reaches state or error text')
  assert.equal(/http:\/\/(?!localhost|127\.|::1)/i.test(blob), false, 'non-loopback http never reaches state or error text')
  assert.equal(blob.includes('access_token'), false)
  assert.equal(blob.includes('refresh_token'), false)
})

test('manager two Grok named accounts run in isolated GROK_HOME dirs with distinct leader sockets', async (t) => {
  const profiles = [
    { id: 'work', baseRoute: BASE.grok, name: 'Work' },
    { id: 'personal', baseRoute: BASE.grok, name: 'Personal' },
  ]
  const invalidated = []
  const { home, manager } = setupManager(t, 'grok', { profiles, invalidate: invalidated })
  const workRoute = `${BASE.grok}@work`
  const personalRoute = `${BASE.grok}@personal`
  const [w, p] = await Promise.all([
    manager.beginLogin(workRoute),
    manager.beginLogin(personalRoute),
  ])
  assert.ok(w)
  assert.ok(p)
  const workDir = join(home, 'cli-profiles', 'grok-cli-work')
  const personalDir = join(home, 'cli-profiles', 'grok-cli-personal')
  await until(() => existsSync(workDir) && existsSync(personalDir), 4000, 'profile dirs')
  writeFileSync(join(workDir, 'grok-complete.trigger'), 'done')
  const done = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(workRoute))
    return ['completed', 'complete'].includes(status.state) ? status : null
  }, 12000, 'work login completion')
  assert.ok(done)
  await delay(250)
  assert.equal(existsSync(join(workDir, 'auth.json')), true, 'work credential written')
  assert.equal(existsSync(join(personalDir, 'auth.json')), false, 'personal account unaffected')
  assert.deepEqual(invalidated, [workRoute], 'only the completed account is invalidated')
  await cancelWithRetry(manager, personalRoute).catch(() => {})

  const workSpec = engineOf(workRoute, [], profiles, { home })
  const personalSpec = engineOf(personalRoute, [], profiles, { home })
  assert.notEqual(workSpec.env.GROK_HOME, personalSpec.env.GROK_HOME)
  const socketAt = workSpec.args.indexOf('--leader-socket')
  const otherSocketAt = personalSpec.args.indexOf('--leader-socket')
  assert.ok(socketAt >= 0 && otherSocketAt >= 0)
  assert.notEqual(workSpec.args[socketAt + 1], personalSpec.args[otherSocketAt + 1])
  assert.equal(workSpec.env.GROK_AUTH_PATH, undefined)
  assert.equal(personalSpec.env.GROK_AUTH_PATH, undefined)
})

test('manager logout removes only the route account credentials and invalidates that route', async (t) => {
  const profiles = [{ id: 'work', baseRoute: BASE.codex, name: 'Work' }]
  const invalidated = []
  const { root, home, manager } = setupManager(t, 'codex', { profiles, invalidate: invalidated })
  const route = `${BASE.codex}@work`
  const workDir = join(home, 'cli-profiles', 'codex-cli-work')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))
  const globalDir = join(root, 'global-home')
  mkdirSync(globalDir, { recursive: true })
  writeFileSync(join(globalDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))

  const result = await manager.logout(route)
  assert.equal(result.ok, true)
  assert.equal(existsSync(join(workDir, 'auth.json')), false, 'profile logout removes profile credentials')
  assert.equal(existsSync(join(globalDir, 'auth.json')), true, 'global credentials are not touched')
  assert.deepEqual(invalidated, [route], 'logout invalidates only the profile route')
})

test('parseLine captures real Codex 0.174 multi-line one-time device code output', (t) => {
  const { manager } = setupManager(t, 'codex')
  const run = {
    route: BASE.codex,
    done: false,
    flow: 'device',
    adapter: { loginFlow: { authHosts: ['auth.openai.com'], acceptsCode: false } },
    lineBytes: 0,
    lines: [],
    expectCodeLines: 0,
  }
  const realLines = [
    'Welcome to Codex [v0.174.0]',
    "OpenAI's command-line coding agent",
    'Follow these steps to sign in with ChatGPT using device code authorization:',
    '1. Open this link in your browser and sign in to your account',
    '   https://auth.openai.com/codex/device',
    '2. Enter this one-time code (expires in 15 minutes)',
    '   MSKB-AIGFV',
  ]
  for (const line of realLines) manager.parseLine(run, line)
  assert.equal(run.challenge?.url, 'https://auth.openai.com/codex/device')
  assert.equal(run.challenge?.userCode, 'MSKB-AIGFV')
  assert.equal(typeof run.challenge?.expiresAt, 'number')
})

test('account identity extraction reads Codex JWT, Devin/Cursor/Claude status, and blocks secrets', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-identity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    email: 'alice@example.invalid',
    'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
  })).toString('base64url')
  writeFileSync(join(root, 'auth.json'), JSON.stringify({
    tokens: { id_token: `${header}.${payload}.sig`, access_token: 'sk-secret-token' },
  }))
  assert.deepEqual(
    readFileAccountIdentity({ id: 'codex-cli', profile: true, profileDir: root }),
    { accountLabel: 'alice@example.invalid', plan: 'Plus' },
  )

  const agyProfile = join(root, 'agy')
  mkdirSync(join(agyProfile, 'antigravity-acp'), { recursive: true })
  writeFileSync(join(agyProfile, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'at-secret', refresh_token: 'rt-secret', token_type: 'Bearer' },
    auth_method: 'oauth-personal',
    id_token_email: 'agy@example.invalid',
    writer_id: 'test',
  }))
  assert.deepEqual(
    readFileAccountIdentity({ id: 'antigravity', profile: true, profileDir: agyProfile }),
    { accountLabel: 'agy@example.invalid', plan: null },
  )

  assert.deepEqual(
    extractAccountIdentity('devin-cli', '\x1b[32mUser:\x1b[0m\n  Email:             dev@example.invalid\nAccount:\n  Plan:              Max\n'),
    { accountLabel: 'dev@example.invalid', plan: 'Max' },
  )
  assert.deepEqual(
    extractAccountIdentity('cursor-cli', '✓ Logged in as cursor@example.invalid\n'),
    { accountLabel: 'cursor@example.invalid', plan: null },
  )
  assert.deepEqual(
    extractAccountIdentity('claude-code', JSON.stringify({ email: 'claude@example.invalid', subscriptionType: 'pro' })),
    { accountLabel: 'claude@example.invalid', plan: 'Pro' },
  )
  assert.deepEqual(
    extractAccountIdentity('cursor-cli', `Logged in as ${'sk'}-blocked-token`),
    { accountLabel: null, plan: null },
  )
})

test('Devin, Cursor, and Antigravity adapters expose verified platform capabilities and args', () => {
  assert.equal(ACCOUNT_ADAPTERS['devin-cli'].capabilities({ isGlobal: true, platform: 'darwin', find: () => '/usr/bin/python3' }).namedAccounts, true)
  assert.deepEqual(ACCOUNT_ADAPTERS['devin-cli'].capabilities({ isGlobal: true, platform: 'darwin', find: () => '/usr/bin/python3' }).loginFlows, ['browser'])
  assert.deepEqual(ACCOUNT_ADAPTERS['devin-cli'].capabilities({ isGlobal: true, platform: 'win32' }).loginFlows, [], 'Devin guided login is honestly unavailable on Windows')
  assert.deepEqual(ACCOUNT_ADAPTERS['devin-cli'].capabilities({ isGlobal: true, platform: 'linux', find: () => undefined }).loginFlows, [], 'Devin guided login is honestly unavailable without python3')
  assert.equal(ACCOUNT_ADAPTERS['devin-cli'].capabilities({ isGlobal: true, platform: 'win32' }).logout, true)
  assert.deepEqual(ACCOUNT_ADAPTERS['devin-cli'].loginArgs({ id: 'devin-cli' }), ['auth', 'login', '--process-model', 'in-process', '--force-manual-token-flow'])
  assert.deepEqual(ACCOUNT_ADAPTERS['devin-cli'].logoutArgs({ id: 'devin-cli' }), ['auth', 'logout', '--process-model', 'in-process'])

  assert.equal(ACCOUNT_ADAPTERS['cursor-cli'].capabilities({ isGlobal: true, platform: 'darwin' }).namedAccounts, false, 'macOS Cursor CLI cannot isolate auth.json')
  assert.equal(ACCOUNT_ADAPTERS['cursor-cli'].capabilities({ isGlobal: true, platform: 'linux' }).namedAccounts, true)
  assert.equal(ACCOUNT_ADAPTERS['cursor-cli'].capabilities({ isGlobal: true, platform: 'win32' }).namedAccounts, true)
  assert.equal(ACCOUNT_ADAPTERS['cursor-cli'].capabilities({ isGlobal: true }).logout, true)
  assert.deepEqual(ACCOUNT_ADAPTERS['cursor-cli'].loginArgs({ id: 'cursor-cli' }), ['login'])
  assert.deepEqual(ACCOUNT_ADAPTERS['cursor-cli'].logoutArgs({ id: 'cursor-cli' }), ['logout'])

  assert.equal(ACCOUNT_ADAPTERS.antigravity.capabilities({ isGlobal: true }).namedAccounts, true)
  assert.equal(ACCOUNT_ADAPTERS.antigravity.capabilities({ isGlobal: true }).logout, false, 'global Antigravity does not offer logout over shared OS keyring')
  assert.equal(ACCOUNT_ADAPTERS.antigravity.capabilities({ isGlobal: false }).logout, true, 'named Antigravity profile supports isolated file logout')
  assert.deepEqual(ACCOUNT_ADAPTERS.antigravity.loginArgs({ id: 'antigravity' }), ['acp', '--login'])
  assert.deepEqual(
    ACCOUNT_ADAPTERS.antigravity.loginArgs({ id: 'antigravity', profile: true, profileDir: '/tmp/agy-p1' }),
    ['acp', '--gemini-dir', '/tmp/agy-p1', '--app-data-dir', 'antigravity-acp', '--login'],
  )
})

test('manager Antigravity profile accepts long callback URL (>512 chars), verifies token file, reads email, and logs out safely', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-agy-login-'))
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })
  const fakeScript = join(root, 'fake-agy.mjs')
  writeFileSync(fakeScript, `
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'
const args = process.argv.slice(2)
const dirIdx = args.indexOf('--gemini-dir')
const appIdx = args.indexOf('--app-data-dir')
const dir = dirIdx >= 0 ? args[dirIdx + 1] : ''
const appDir = appIdx >= 0 ? args[appIdx + 1] : 'antigravity-acp'
if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') {
  console.error('missing AGY_CLI_FORCE_FILE_TOKEN_STORAGE')
  process.exit(2)
}
console.log('Open this link in a browser to log in with Google:')
console.log('  https://accounts.google.com/o/oauth2/auth?client_id=test&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback')
console.log('Then paste the authorization code, or the full URL of the page you land on, and press Enter:')
const rl = readline.createInterface({ input: process.stdin })
rl.once('line', (line) => {
  if (!line.includes('antigravity.google/oauth-callback')) process.exit(3)
  const target = join(dir, appDir)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'at-agy-work', refresh_token: 'rt-agy-work', token_type: 'Bearer' },
    auth_method: 'oauth-personal',
    id_token_email: 'agy-work@example.invalid',
  }))
  rl.close()
  process.exit(0)
})
`)
  const shim = writeCliShim(root, 'fake-agy', fakeScript)
  const profiles = [{ id: 'work', baseRoute: 'local-antigravity', name: 'Work' }]
  const invalidated = []
  const manager = new AccountManager({
    specForRoute: route => engineOf(route, [], profiles, { home }),
    executableForBase: base => (base === 'local-antigravity' ? shim : undefined),
    invalidateRoute: async (route) => { invalidated.push(route) },
    spawnCommand: spawnAgent,
  })
  t.after(async () => {
    await manager.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const route = 'local-antigravity@work'
  const profileDir = join(home, 'cli-profiles', 'antigravity-work')
  mkdirSync(join(profileDir, 'antigravity-acp'), { recursive: true })
  writeFileSync(join(profileDir, 'antigravity-acp', 'keep.txt'), 'do-not-delete')

  await manager.beginLogin(route)
  const waiting = await until(async () => {
    const snap = await manager.loginStatus(route)
    return snap.state === 'waiting' ? snap : null
  }, 5000, 'antigravity waiting')
  assert.match(waiting.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/)
  assert.equal(waiting.acceptsCode, true)

  // Submit a realistic >512-char Google OAuth callback URL
  const longUrl = `https://antigravity.google/oauth-callback?state=${'s'.repeat(64)}&code=${'c'.repeat(500)}&scope=openid`
  assert.ok(longUrl.length > 512)
  await manager.submitLoginCode(route, longUrl)
  const done = await until(async () => {
    const snap = await manager.loginStatus(route)
    return snap.state === 'complete' || snap.state === 'failed' ? snap : null
  }, 5000, 'antigravity complete')
  assert.equal(done.state, 'complete')
  assert.equal(done.verified, true)
  assert.equal(existsSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token')), true)
  assert.deepEqual(
    await manager.readAccountIdentity(route, { force: true }),
    { accountLabel: 'agy-work@example.invalid', plan: null },
  )

  const out = await manager.logout(route)
  assert.equal(out.ok, true)
  assert.equal(out.verified, true)
  assert.equal(existsSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token')), false, 'token file removed')
  assert.equal(existsSync(join(profileDir, 'antigravity-acp', 'keep.txt')), true, 'unrelated profile files untouched')
  assert.deepEqual(invalidated, [route, route])

  // Global Antigravity logout must remain refused
  await assert.rejects(() => manager.logout('local-antigravity'), /no guided logout/i)

  // Symlinked token file inside profile must be refused on logout
  if (process.platform !== 'win32') {
    const outside = join(root, 'outside.json')
    writeFileSync(outside, JSON.stringify({ token: { refresh_token: 'keep-me' } }))
    symlinkSync(outside, join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'))
    await assert.rejects(() => manager.logout(route), /non-regular credential entry/i)
    assert.equal(existsSync(outside), true, 'symlink target outside profile must never be deleted')
  }
})

test('manager Cursor global login and Devin profile login handle isolated env, PTY requirement, and status parsing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-cursor-devin-'))
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })

  const cursorScript = join(root, 'fake-cursor.mjs')
  writeFileSync(cursorScript, `
const args = process.argv.slice(2)
if (args[0] === 'login') {
  if (process.env.NO_OPEN_BROWSER !== '1') process.exit(2)
  console.log('Open a browser and navigate to this link:')
  console.log('  https://cursor.com/loginDeepControl?challenge=abc123')
  setTimeout(() => process.exit(0), 150)
} else if (args[0] === 'status') {
  console.log('✓ Logged in as cursor-global@example.invalid')
  process.exit(0)
}
`)
  const cursorShim = writeCliShim(root, 'fake-cursor', cursorScript)

  const devinScript = join(root, 'fake-devin.mjs')
  writeFileSync(devinScript, `
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'
const args = process.argv.slice(2)
const dataDir = process.env.XDG_DATA_HOME || process.env.APPDATA
if (args[0] === 'auth' && args[1] === 'login') {
  if (!args.includes('--force-manual-token-flow') || !args.includes('--process-model') || !dataDir) process.exit(2)
  console.log('Visit https://app.devin.ai/auth/cli/continue?state=s1&prompt=select_account&code_challenge=c1&code_challenge_method=S256 to sign in, then copy the code and paste it below.')
  const rl = readline.createInterface({ input: process.stdin })
  rl.once('line', () => {
    const dir = join(dataDir, 'devin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'credentials.toml'), 'windsurf_api_key = "k-1"\\n')
    rl.close()
    process.exit(0)
  })
} else if (args[0] === 'auth' && args[1] === 'status') {
  console.log('User:\\n  Email: devin-work@example.invalid\\nAccount:\\n  Plan: Max')
  process.exit(0)
}
`)
  const devinShim = writeCliShim(root, 'fake-devin', devinScript)

  const profiles = [{ id: 'work', baseRoute: 'local-devin-cli', name: 'Work' }]
  const manager = new AccountManager({
    specForRoute: route => engineOf(route, [], profiles, { home }),
    executableForBase: base => (base === 'local-cursor-cli' ? cursorShim : base === 'local-devin-cli' ? devinShim : undefined),
    invalidateRoute: async () => {},
    spawnCommand: spawnAgent,
  })
  t.after(async () => {
    await manager.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  // Cursor global browser login (works on all platforms including macOS)
  await manager.beginLogin('local-cursor-cli')
  const cursorDone = await until(async () => {
    const snap = await manager.loginStatus('local-cursor-cli')
    return snap.state === 'complete' || snap.state === 'failed' ? snap : null
  }, 5000, 'cursor complete')
  assert.equal(cursorDone.state, 'complete')
  assert.equal(cursorDone.url, 'https://cursor.com/loginDeepControl?challenge=abc123')
  assert.deepEqual(
    await manager.readAccountIdentity('local-cursor-cli', { force: true }),
    { accountLabel: 'cursor-global@example.invalid', plan: null },
  )

  // Missing python3 must fail Devin guided login upfront instead of spawning a broken pipe
  const noPtyManager = new AccountManager({
    specForRoute: route => engineOf(route, [], profiles, { home }),
    executableForBase: base => (base === 'local-devin-cli' ? devinShim : undefined),
    findExecutable: () => undefined,
    invalidateRoute: async () => {},
    spawnCommand: spawnAgent,
  })
  t.after(async () => { await noPtyManager.dispose() })
  await assert.rejects(
    () => noPtyManager.beginLogin('local-devin-cli@work'),
    /POSIX terminal|requires python3/i,
  )

  // Devin manual-token login via POSIX PTY bridge
  if (process.platform !== 'win32') {
    await manager.beginLogin('local-devin-cli@work')
    const devinWait = await until(async () => {
      const snap = await manager.loginStatus('local-devin-cli@work')
      return snap.state === 'waiting' ? snap : null
    }, 5000, 'devin waiting')
    assert.match(devinWait.url, /^https:\/\/app\.devin\.ai\/auth\/cli\/continue\?/)
    assert.equal(devinWait.acceptsCode, true)
    await manager.submitLoginCode('local-devin-cli@work', 'devin-code-123')
    const devinDone = await until(async () => {
      const snap = await manager.loginStatus('local-devin-cli@work')
      return snap.state === 'complete' || snap.state === 'failed' ? snap : null
    }, 5000, 'devin complete')
    assert.equal(devinDone.state, 'complete')
    assert.deepEqual(
      await manager.readAccountIdentity('local-devin-cli@work', { force: true }),
      { accountLabel: 'devin-work@example.invalid', plan: 'Max' },
    )
  }
})
