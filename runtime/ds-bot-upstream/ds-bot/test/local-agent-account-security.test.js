// Security regression tests for Hiro's independent review of PR 1a (Issue #2791,
// review of 2026-12-01). Every test in this file pins one review finding against
// the real manager/adapter/host wiring with the fake CLI fixtures. Items whose
// production fix is still pending are EXPECTED TO FAIL against the pre-fix tree;
// that failure is the evidence the finding is real, and the same test must pass
// unchanged once the owning fix lands. No real CLI, credential, keychain,
// network or paid API is involved anywhere.
//
//   1  challenge URLs confined to known provider authorization pages; callback
//      query/fragment/encoded parameters, JSON credentials and echoed codes
//      never reach state, views, errors or diagnostics.
//   2  named Grok child processes (login/logout/probe/ACP) never inherit the
//      host's GROK_AUTH_PATH — a test-global fake file proves read/write/delete.
//   3  identity switching: an active unconfirmed turn never writes its record
//      back after the route's sessions were cleared; a superseded login
//      generation never backfills signed-in after cancel/timeout/dispose.
//   4  dispose waits for the direct login children it launched to die; output
//      is bounded; an expiry line printed before any URL cannot crash the parser.
//   5  Grok named-account capability is fail-closed without version evidence;
//      an unsafe leader-socket directory is refused consistently.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AccountManager, ACCOUNT_ADAPTERS, accountIdOf, sanitizeLoginUrl } from '../src/host/local-agents/accounts.js'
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
const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

// Engines terminate children through an async taskkill /T /F spawn on Windows:
// close()/dispose() return before the target tree is reaped, and the child's
// cwd still carries an open directory handle. Cleanup that removes that cwd
// must first await the child's close event (bounded, so a wedged child never
// stalls the suite; the fallback timer is cleared as soon as close lands).
async function waitForChildClose(child, timeoutMs = 2_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      child.off?.('close', finish)
      child.off?.('error', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    child.once('close', finish)
    child.once('error', finish)
  })
}

// Collects every live child process an AcpEngine family can own, whichever
// process model the route uses: engines without cwdPerProcess/sessionPerProcess
// (usesWorkers === false, the common case — grok, the hang fixture) spawn their
// CLI directly and keep it on `engine.child` while `engine.workers` stays an
// empty Map; worker-based engines hold AcpEngine instances in `this.workers`,
// each of which carries its own `.child`. Reading only `workers` silently
// collects nothing for direct engines, so cleanup must always consult both.
function engineChildren(engine) {
  const children = []
  if (engine?.child) children.push(engine.child)
  for (const worker of engine?.workers?.values?.() ?? []) {
    if (worker?.child) children.push(worker.child)
  }
  return children
}

// Sets process env keys for the length of one test and restores them exactly.
function withProcessEnv(t, env) {
  const backup = {}
  for (const key of Object.keys(env)) backup[key] = process.env[key]
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key]
      else process.env[key] = backup[key]
    }
  })
}

// Manager harness mirroring local-agent-account-manager.test.js: real engine
// specs, fake CLI shims, and a credential-file probe keyed on the isolation env.
function setupManager(t, kind, { profiles = [], specEnv = {}, invalidate = [], loginTimeoutMs, specOverrides } = {}) {
  const root = mkdtempSync(join(tmpdir(), `dsb-acctsec-${kind}-`))
  const executable = writeCliShim(root, `fake-${kind}-cli`, LOGIN_FIXTURES[kind])
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const upper = UPPER[kind]
  const envBackup = {}
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(`${upper}_FAKE_`)) envBackup[key] = process.env[key]
  }
  const makeSpec = (route) => {
    const found = engineOf(route, [], profiles, { home })
    if (found === undefined) return undefined
    const spec = { ...found }
    spec.env = { ...found.env, ...specEnv }
    if (spec.profile === true && spec.profileDir) {
      mkdirSync(spec.profileDir, { recursive: true })
      spec.env[`${upper}_FAKE_TIMEOUT_MS`] ??= '30000'
    } else {
      const accountHome = join(root, 'global-home')
      spec.env[HOME_ENV[kind]] ??= accountHome
      mkdirSync(accountHome, { recursive: true })
      spec.env[`${upper}_FAKE_TIMEOUT_MS`] ??= '30000'
    }
    if (typeof specOverrides === 'function') specOverrides(spec, route)
    return spec
  }
  const livePids = []
  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: makeSpec,
    executableForBase: () => executable,
    // Pretend a modern CLI everywhere: version-dependent capability gates would
    // otherwise fail closed before the behavior under test is even reached.
    versionForBase: () => '9.9.9',
    warn: () => {},
    invalidateRoute: async (route, outcome) => { invalidate.push({ route, outcome }) },
    loginTimeoutMs,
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
    manager.dispose()
    const deadline = Date.now() + 8000
    for (const pid of livePids) {
      while (Date.now() < deadline && pidAlive(pid)) await delay(60)
    }
    for (const key of Object.keys(process.env)) {
      if (key.startsWith(`${upper}_FAKE_`)) delete process.env[key]
    }
    Object.assign(process.env, envBackup)
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return { root, home, executable, manager, invalidate, livePids }
}

const flatChallenge = snapshot => ({ ...snapshot?.challenge, ...snapshot })
const TERMINAL = ['complete', 'completed', 'failed', 'cancelled', 'canceled', 'expired']
async function waitTerminal(manager, route, timeoutMs = 8000) {
  return until(async () => {
    const status = flatChallenge(await manager.loginStatus(route))
    return TERMINAL.includes(status.state) ? status : null
  }, timeoutMs, `terminal state of ${route}`)
}

// ---------------------------------------------------------------------------
// Finding 1 — challenge URLs confined to official providers; no credential echo.

test('finding 1: an arbitrary https URL from CLI output never becomes the challenge (phishing confinement)', async (t) => {
  // The fake emits its ordinary device lines but swaps the verification URL for
  // an attacker-controlled host. A sanitizer that accepts "the first valid https
  // URL" hands the user a phishing page; only URLs of the CLI's own documented
  // authorization endpoints may survive.
  const { manager } = setupManager(t, 'grok', {
    specEnv: {
      GROK_FAKE_DEVICE_URL: 'https://evil-phish.example.com/device',
      GROK_FAKE_TIMEOUT_MS: '800',
    },
  })
  await manager.beginLogin(BASE.grok)
  const final = await waitTerminal(manager, BASE.grok, 6000)
  assert.equal(final.url, undefined, 'a URL outside the documented authorization endpoints must not be presented as the sign-in page')
  assert.equal(final.userCode, undefined, 'a user code without a valid authorization page is meaningless and must not render')
  const blob = JSON.stringify(final)
  assert.equal(blob.includes('evil-phish.example.com'), false, 'the phishing URL survives nowhere — not even in error text')
})

test('finding 1: encoded or fragment callback parameters are refused in the sanitizer itself', async () => {
  // The callback's code/token hides behind percent-encoding or a fragment: a
  // regex over the raw query string misses both, while URL decoding is the
  // exact operation a structured check performs. Hosts are passed so the
  // refusal cannot be discharged by the provider allowlist alone.
  const openai = ['auth.openai.com']
  const xai = ['accounts.x.ai']
  const claude = ['claude.ai']
  for (const [candidate, hosts] of [
    ['https://auth.openai.com/codex/device?code=4/0Araw', openai],
    ['https://auth.openai.com/codex/device?access_token=abc', openai],
    // The credential key itself is percent-encoded: only a structured parse
    // (which decodes keys) can see it; a raw-regex scan cannot.
    ['https://auth.openai.com/codex/device?%63ode=4/0Ahidden', openai],
    ['https://auth.openai.com/codex/device?%61ccess_token=abc', openai],
    ['https://accounts.x.ai/device#code=4/0Ahidden', xai],
    ['https://accounts.x.ai/device#access_token=hidden', xai],
    ['https://accounts.x.ai/device#%63ode=hidden', xai],
  ]) {
    assert.equal(sanitizeLoginUrl(candidate, hosts), undefined, `${candidate} carries a disguised credential parameter and must be refused`)
  }
  // The legitimate OAuth parameters a real challenge carries must survive.
  assert.equal(
    sanitizeLoginUrl('https://claude.ai/oauth/authorize?client_id=x&response_type=code&state=csrf-nonce&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fcallback', claude),
    'https://claude.ai/oauth/authorize?client_id=x&response_type=code&state=csrf-nonce&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fcallback',
    'client_id/response_type/state/redirect_uri are legitimate challenge parameters, not credentials',
  )
})

test('finding 1: leak scenario — terminal snapshot carries no token, JSON credential, encoded/fragment code or echoed paste code', async (t) => {
  // Waits for the definitive terminal state (never the transient 'starting'):
  // the failing CLI's output tail lands in the error text, which is exactly the
  // channel a secret dump would use to reach the UI or diagnostics.
  const { manager } = setupManager(t, 'codex', {
    specEnv: {
      CODEX_FAKE_SCENARIO: 'leak',
      CODEX_FAKE_TIMEOUT_MS: '900',
      CODEX_FAKE_COMPLETE: join('never', 'never.trigger'),
    },
  })
  await manager.beginLogin(BASE.codex)
  const final = await waitTerminal(manager, BASE.codex, 8000)
  assert.ok(['failed', 'expired'].includes(final.state), `the leak login ends in failure or expiry, got ${final.state}`)
  const blob = JSON.stringify(final)
  for (const forbidden of [
    'FAKELEAK-access-9x7q',
    'FAKELEAK-refresh-2m4z',
    'FAKELEAK-callback-code',
    'FAKELEAK-encoded-code',
    'FAKELEAK-fragment-code',
    'FAKELEAK-json-access',
    'FAKELEAK-json-refresh',
    'access_token',
    'refresh_token',
  ]) {
    assert.equal(blob.includes(forbidden), false, `"${forbidden}" never reaches the terminal payload (state, error or diagnostics)`)
  }
})

test('finding 1: a pasted authorization code the CLI echoes back never survives in the failure payload', async (t) => {
  // Claude's manual flow takes the pasted code on stdin; the fake echoes the
  // wrong code in its failure line exactly like a real CLI does. Whatever the
  // echo's shape, the submitted secret is scrubbed verbatim — the user pasted
  // it, and it must not end up in logs or the UI.
  const { manager } = setupManager(t, 'claude', {
    specEnv: {
      CLAUDE_FAKE_ACCEPTS_CODE: '1',
      CLAUDE_FAKE_EXPECT_CODE: 'right-code-123',
      CLAUDE_FAKE_TIMEOUT_MS: '30000',
    },
  })
  await manager.beginLogin(BASE.claude)
  await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.acceptsCode === true && (status.state === 'waiting' || status.state === 'starting') ? true : null
  }, 5000, 'the code-accepting challenge')
  await manager.submitLoginCode(BASE.claude, 'WRONG-PASTE-9988')
  const final = await waitTerminal(manager, BASE.claude, 6000)
  assert.equal(final.state, 'failed', 'the wrong code ends the login in failure')
  const blob = JSON.stringify(final)
  assert.equal(blob.includes('WRONG-PASTE-9988'), false, 'the echoed paste-back code is scrubbed from every payload field')
  assert.equal(blob.includes('right-code-123'), false, 'the expected code never leaks either')
})

// ---------------------------------------------------------------------------
// Finding 2 — GROK_AUTH_PATH never reaches named Grok children.

test('finding 2: named Grok login writes into GROK_HOME only and never touches the host GROK_AUTH_PATH file', async (t) => {
  const profiles = [{ id: 'work', baseRoute: BASE.grok, name: 'Work' }]
  const { home, manager } = setupManager(t, 'grok', { profiles })
  // The host's own environment carries GROK_AUTH_PATH, the exact situation of a
  // user who keeps the global account in a custom file. It points at a
  // test-owned fake global credential file that must survive untouched.
  const globalFake = join(home, 'global-auth-path.json')
  writeFileSync(globalFake, JSON.stringify({ fake: true, marker: 'global-file' }))
  withProcessEnv(t, { GROK_AUTH_PATH: globalFake })

  const route = `${BASE.grok}@work`
  const workDir = join(home, 'cli-profiles', 'grok-cli-work')
  await manager.beginLogin(route)
  await until(() => existsSync(workDir), 4000, 'profile dir')
  writeFileSync(join(workDir, 'grok-complete.trigger'), 'done')
  // Publishing costs real time (probe, invalidation and its persisted save all
  // settle inside completion), so the budget follows the semantic wait.
  const final = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(route))
    return TERMINAL.includes(status.state) ? status : null
  }, 12000, 'named grok login completion')
  assert.ok(final)
  assert.equal(existsSync(join(workDir, 'auth.json')), true, 'the credential lands in the isolated GROK_HOME')
  const untouched = JSON.parse(readFileSync(globalFake, 'utf8'))
  assert.equal(untouched.marker, 'global-file', 'the host GROK_AUTH_PATH file is never rewritten by a named login')
})

test('finding 2: named Grok logout deletes credentials only inside GROK_HOME, never the host GROK_AUTH_PATH file', async (t) => {
  const profiles = [{ id: 'work', baseRoute: BASE.grok, name: 'Work' }]
  const { home, manager } = setupManager(t, 'grok', { profiles })
  const globalFake = join(home, 'global-auth-path.json')
  writeFileSync(globalFake, JSON.stringify({ fake: true, marker: 'global-file' }))
  withProcessEnv(t, { GROK_AUTH_PATH: globalFake })

  const workDir = join(home, 'cli-profiles', 'grok-cli-work')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'grok' }))
  await manager.logout(`${BASE.grok}@work`)
  assert.equal(existsSync(join(workDir, 'auth.json')), false, 'the profile credential is removed')
  assert.equal(existsSync(globalFake), true, 'the host GROK_AUTH_PATH file still exists — logout did not delete the global account')
  assert.equal(JSON.parse(readFileSync(globalFake, 'utf8')).marker, 'global-file', 'the global file content is untouched')
})

test('finding 2: the ACP engine of a named Grok route spawns without GROK_AUTH_PATH in its environment', async (t) => {
  // The env-report fixture appends the child process's own environment on the
  // first prompt. If the engine inherits the host's GROK_AUTH_PATH, every model
  // turn of the named account silently reads and writes the GLOBAL account's
  // credentials.
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctsec-acpenv-'))
  const shim = writeCliShim(root, 'fake-grok-acp', FIXTURE('env-report-acp.mjs'))
  const reportFile = join(root, 'env-report.jsonl')
  const globalFake = join(root, 'global-auth-path.json')
  writeFileSync(globalFake, JSON.stringify({ fake: true, marker: 'global-file' }))
  withProcessEnv(t, {
    GROK_AUTH_PATH: globalFake,
    ENV_REPORT_NAMES: 'GROK_AUTH_PATH,GROK_HOME',
    ENV_REPORT_FILE: reportFile,
  })

  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const profiles = [{ id: 'work', baseRoute: BASE.grok, name: 'Work' }]
  const found = engineOf(`${BASE.grok}@work`, [], profiles, { home })
  assert.ok(found, 'the grok profile spec resolves')
  const spec = { ...found, command: shim, commands: [shim], args: [] }
  const { AcpEngine } = await import('../src/host/local-agents/acp.js')
  const engine = new AcpEngine(`${BASE.grok}@work`, spec, { findExecutable: () => shim })
  // The shim child runs with cwd inside root. engine.close() only fires the
  // (asynchronous on Windows) termination, so root must not be removed before
  // the engine child's close — or the rm races EPERM/EBUSY there. node:test
  // runs t.after hooks in FIFO registration order, so a split rm-first /
  // close-later hook pair would still rm first: this must be ONE hook whose
  // try/finally waits for close and only then removes root, safe even when
  // the test body throws before the engine ever started (engineChildren on
  // an unstarted engine yields nothing and close() is a no-op).
  t.after(async () => {
    try {
      const children = engineChildren(engine)
      const closing = Promise.all(children.map(child => waitForChildClose(child)))
      await engine.close?.().catch(() => {})
      await closing
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  })

  const session = await engine.open('s-envprobe', { cwd: root })
  await engine.prompt(session, [{ type: 'text', text: 'env' }])
  await until(() => existsSync(reportFile), 4000, 'env report file')
  const report = JSON.parse(readFileSync(reportFile, 'utf8').trim().split('\n')[0])
  assert.equal(report.GROK_AUTH_PATH, null, `GROK_AUTH_PATH must not reach the profile's ACP child (got ${report.GROK_AUTH_PATH})`)
  assert.equal(report.GROK_HOME, spec.env.GROK_HOME, 'the isolated GROK_HOME does reach the child')
})

// ---------------------------------------------------------------------------
// Finding 3 — identity switching: no rollback write-back, no generation backfill.

test('finding 3: closing a route with an active unconfirmed turn must not write the session record back after sessions were cleared', async (t) => {
  // Reproduces invalidateRouteIdentity's exact production ordering on a real
  // adapter and a hanging ACP turn: closeRoute runs FIRST — its interruption of
  // the unconfirmed turn is exactly what triggers the rollback write-back — and
  // the route's session records are cleared AFTER it, removing whatever final
  // version the rollback wrote. The record must stay gone once the fake's gate
  // releases: nothing of the old account's thread may resurrect afterwards.
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { AcpEngine } = await import('../src/host/local-agents/acp.js')
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctsec-rollback-'))
  const fixture = FIXTURE('hang-acp.mjs')
  const gate = join(root, 'turn-gate')
  const envBackup = { HANG_ACP_GATE: process.env.HANG_ACP_GATE }
  process.env.HANG_ACP_GATE = gate
  t.after(() => {
    if (envBackup.HANG_ACP_GATE === undefined) delete process.env.HANG_ACP_GATE
    else process.env.HANG_ACP_GATE = envBackup.HANG_ACP_GATE
  })

  const records = {
    's-victim': { route: 'local-acp-hangtest', cliSessionId: 'thr-old-account', cwd: root, model: 'default' },
  }
  const spawnedEngines = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    home: root,
    customAgents: () => [{ id: 'hangtest', name: 'Hang Test', command: process.execPath, args: [fixture] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      const engine = new AcpEngine(route, spec, { findExecutable: path => path })
      spawnedEngines.push(engine)
      return engine
    },
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => root,
    probeCwd: () => root,
    toolsFor: () => [],
  })
  // The fake CLI child runs with cwd = root. adapter.dispose() only fires the
  // (asynchronous on Windows) engine termination, so root must not be removed
  // before every spawned engine child's close — the ordering used to be
  // rm-first/dispose-later, a guaranteed EPERM race there. node:test runs
  // t.after hooks in FIFO registration order, so splitting this into an early
  // rm fallback hook plus a later dispose hook would still rm first: this is
  // ONE hook whose try/finally waits for the children and only then removes
  // root, safe even when the body throws before anything spawned. hangtest
  // spawns directly (usesWorkers === false), so the child lives on
  // engine.child — which closeRoute() clears synchronously in the test body,
  // long before this hook runs. The children are therefore captured early in
  // the body below while the turn is still active; the engineChildren() union
  // here only picks up anything spawned afterwards.
  const capturedChildren = []
  t.after(async () => {
    try {
      const children = [...new Set([...capturedChildren, ...spawnedEngines.flatMap(e => engineChildren(e))])]
      const closing = Promise.all(children.map(child => waitForChildClose(child)))
      await adapter.dispose().catch(() => {})
      await closing
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  })

  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const reading = (async () => {
    try {
      for await (const chunk of adapter.stream({ provider: 'local-acp-hangtest', model: 'default', sessionId: 's-victim', messages: [user('m1', 'hi')], tools: [] })) {
        if (chunk.type === 'error') break
      }
    } catch {}
  })()
  // Wait until the turn is genuinely active and unconfirmed: the CLI session
  // exists and the prompt is out, with no end-of-turn in sight (the gate file
  // never arrives in time). The record then carries the account's thread id.
  await until(() => records['s-victim']?.cliSessionId !== undefined ? true : null, 6000, 'unconfirmed active turn holding the thread id')
  await delay(400)

  // Capture the live engine children NOW, while the turn is still active:
  // closeRoute() below clears engine.child synchronously, so anything read in
  // the t.after hook alone would be empty and waitForChildClose would spin on
  // nothing — the rm would be exactly as racy as before the fix. Poll briefly
  // because the spawn can lag the moment the record gains its thread id.
  await until(() => {
    for (const engine of spawnedEngines) capturedChildren.push(...engineChildren(engine))
    return capturedChildren.length > 0 ? true : null
  }, 4000, 'spawned engine child process')
  const liveChildren = [...new Set(capturedChildren)].filter(child => child.exitCode === null && child.signalCode === null)
  assert.ok(
    liveChildren.length > 0,
    `the cleanup hook must capture at least one live child before closeRoute clears engine.child (captured ${capturedChildren.length}, live ${liveChildren.length})`,
  )

  // invalidateRouteIdentity's real production ordering (index.js): close the
  // route first — the interrupted turn's rollback may write its record back
  // during exactly this close — then clear the route's sessions, taking that
  // final rollback-written record with them.
  await adapter.closeRoute('local-acp-hangtest', 'the account on this route changed', { code: 'LOCAL_AGENT_EXIT' })
  delete records['s-victim']
  await reading
  writeFileSync(gate, 'done') // release the fake; nothing may use it anymore
  await delay(200)

  assert.equal(records['s-victim'], undefined, `the interrupted turn of the previous account must not write its record back after the route's sessions were cleared (rollback resurrected ${JSON.stringify(records['s-victim'] ?? null)})`)
})

test('finding 3: a login cancelled while its exit-0 probe is in flight never backfills signedIn on the account', async (t) => {
  // The fake completes its login and exits 0; the verification probe is slow.
  // The user cancels during that window. The old generation's probe resolution
  // must be inert — no invalidateIdentity({signedIn:true}) may fire for a
  // cancelled run, or the account row flips to signed-in behind the user's back.
  const invalidated = []
  let probeRelease
  let probeEntered = false
  const probeGate = new Promise(resolve => { probeRelease = resolve })
  const { root, manager } = setupManager(t, 'codex', { invalidate: invalidated })
  const originalProbe = manager.probeSignIn.bind(manager)
  manager.probeSignIn = async (run) => {
    probeEntered = true
    await probeGate
    return originalProbe(run)
  }
  await manager.beginLogin(BASE.codex)
  const confDir = join(root, 'global-home')
  await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  writeFileSync(join(confDir, 'codex-complete.trigger'), 'done')
  // The fake exits 0 as soon as it sees the trigger; cancel inside the probe
  // window. Since round 3 cancel waits for the whole close-started completion
  // chain — probe included — so awaiting the cancel before releasing the probe
  // gate deadlocks the test itself, not production. The gate therefore opens
  // on a timer while the cancel is still in flight: the cancel lands strictly
  // inside the probe window (probeEntered already true), exactly the shape
  // this pin needs.
  await until(() => probeEntered, 5000, 'the verification probe in flight')
  const cancelP = cancelWithRetry(manager, BASE.codex)
  // Keep ref'd while awaited by cancelP (Node 22 exits the event loop early if only
  // unref'd timers remain after the login child closes); cleared in finally.
  const releaser = setTimeout(() => probeRelease(), 150)
  try {
    await cancelP
  } finally {
    clearTimeout(releaser)
    probeRelease() // idempotent safety: never leave the chain parked if the timer lost a race
  }
  await delay(500)
  const backfilled = invalidated.filter(entry => entry.outcome?.signedIn === true)
  assert.equal(backfilled.length, 0, `a cancelled login generation must never invalidate the route with signedIn:true (saw ${JSON.stringify(backfilled)})`)
})

test('finding 3: a retry started after cancel is not closed by the previous generation finishing', async (t) => {
  // begin → cancel → begin again: the second run is a new generation. When the
  // first run's child finally dies, its close handler must not mark the new
  // run cancelled/failed or complete — the map lookup must distinguish rounds.
  const { manager } = setupManager(t, 'codex')
  await manager.beginLogin(BASE.codex)
  await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'first challenge')
  // The cancel contract since round 3: a stop whose proof misses the settle
  // budget is a retryable failure, never a silent success. Under suite load
  // the Windows tree kill can exceed that budget once; the retry is the
  // designed continuation, and a really dead child makes it succeed.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await manager.cancelLogin(BASE.codex)
      break
    } catch (error) {
      if (!/did not stop in time/i.test(error?.message ?? '') || attempt >= 5) throw error
      await delay(600)
    }
  }
  await manager.beginLogin(BASE.codex)
  // Generous budget: cancelLogin already settled the old generation, so the
  // wait here only absorbs process-spawn jitter under host load — the state
  // assertions below stay exactly as strict.
  const second = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? status : null
  }, 8000, 'second challenge after retry')
  assert.equal(second.state, 'waiting', 'the retried login is its own live generation')
  // Give any zombie close-handler of the cancelled generation ample time to
  // fire before concluding it stayed inert.
  await delay(800)
  const stillWaiting = flatChallenge(await manager.loginStatus(BASE.codex))
  assert.equal(stillWaiting.state, 'waiting', `the old generation's death must not poison the retry (got ${stillWaiting.state})`)
  await cancelWithRetry(manager, BASE.codex).catch(() => {})
})

// ---------------------------------------------------------------------------
// Finding 4 — disposal, parser robustness, output bounds.

test('finding 4: an expiry line printed before any URL does not crash the login parser', async (t) => {
  // Runs the manager in a subprocess: if the parser writes expiresAt onto a
  // challenge object that does not exist yet, the TypeError escapes the event
  // handler and kills that process — visible here as exit 1 with the TypeError
  // on stderr, instead of DRIVER-RESULT.
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctsec-expires-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8 }))
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const shim = writeCliShim(root, 'fake-codex-exp', LOGIN_FIXTURES.codex)
  const driver = FIXTURE('expires-first-driver.mjs')
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [driver, root, home], {
      env: { ...process.env, DRIVER_EXECUTABLE: shim },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` }))
    child.on('close', code => resolve({ code, stdout, stderr }))
    setTimeout(() => { try { child.kill() } catch {} }, 30_000).unref?.()
  })
  const line = result.stdout.split('\n').find(entry => entry.startsWith('DRIVER-RESULT'))
  assert.ok(line !== undefined, `the manager process survived the out-of-order output (exit ${result.code}); stderr tail: ${result.stderr.slice(-400)}`)
  const report = JSON.parse(line.slice('DRIVER-RESULT '.length))
  assert.equal(report.waiting, true, `the challenge still materializes after the early expiry line: ${line}`)
})

test('finding 4: a flooding CLI is cut off at the output bound instead of waiting out the login timeout', async (t) => {
  const { manager } = setupManager(t, 'codex', {
    loginTimeoutMs: 30_000,
    specEnv: { CODEX_FAKE_SCENARIO: 'flood', CODEX_FAKE_TIMEOUT_MS: '1000' },
  })
  const started = Date.now()
  await manager.beginLogin(BASE.codex)
  const final = await waitTerminal(manager, BASE.codex, 12_000)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 20_000, `the flooded login ended at the output bound in ${elapsed}ms, well before the 30s login timeout`)
  assert.ok(['failed', 'expired'].includes(final.state), `the flooded login fails closed, got ${final.state}`)
})

test('finding 4: manager.dispose() reports a waitable settlement and every login process the host launched is dead once it resolves', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctsec-tree-'))
  const marker = join(root, 'tree-marker.log')
  const { manager, livePids } = setupManager(t, 'grok', {
    specEnv: { GROK_FAKE_SCENARIO: 'hang', GROK_FAKE_MARKER: marker },
  })
  await manager.beginLogin(BASE.grok)
  await until(() => markerLines(marker).some(line => line.event === 'start'), 5000, 'hung login start')
  const pid = markerLines(marker).find(line => line.event === 'start').pid

  const settled = manager.dispose()
  // The contract this pins: disposal is a completion signal. Once it settles,
  // every direct login child the host launched is dead — not merely asked to
  // die. A synchronous void return cannot carry that guarantee; the assertion
  // below then proves nothing.
  assert.equal(typeof settled?.then, 'function', 'dispose() must return a waitable promise of process settlement')
  await settled
  assert.equal(pidAlive(pid), false, 'the login process itself is dead once disposal settles')
  for (const other of livePids) assert.equal(pidAlive(other), false, `no spawned login process survives disposal (pid ${other})`)
})

// ---------------------------------------------------------------------------
// Finding 5 — capability evidence and socket-directory safety.

test('finding 5: grok named-account capability is fail-closed without positive version evidence', async () => {
  const adapter = ACCOUNT_ADAPTERS['grok-cli']
  assert.ok(adapter, 'the grok adapter exists')
  for (const probe of [{}, { version: undefined }, { version: null }, { version: 'unknown' }]) {
    const caps = adapter.capabilities(probe)
    assert.notEqual(caps.namedAccounts, true, `without verified version evidence named accounts must not be claimed (${JSON.stringify(probe)})`)
    const claimsIsolation = (caps.notes ?? []).some(note => /isolate GROK_HOME|dedicated leader socket/i.test(note) && !/need|require|refused|cannot/i.test(note))
    assert.equal(claimsIsolation, false, 'no positive isolation promise may be made for an unverified CLI — a refusal note is fine, a promise is not')
  }
})

test('finding 5: a pre-existing file at the leader socket directory is refused by login, logout and ACP alike', async (t) => {
  const profiles = [{ id: 'work', baseRoute: BASE.grok, name: 'Work' }]
  // One shared socketDir for every entry point in this test: the manager's
  // login/logout and the ACP engine must agree on the verdict for the same path.
  const socketRoot = mkdtempSync(join(tmpdir(), 'dsb-acctsec-sock-'))
  t.after(() => rmSync(socketRoot, { recursive: true, force: true, maxRetries: 8 }))
  const socketDir = join(socketRoot, 'leader')
  writeFileSync(socketDir, 'i am a file, not a directory')

  const { manager } = setupManager(t, 'grok', {
    profiles,
    specOverrides: (spec) => {
      if (spec.profile === true) spec.socketDir = socketDir
    },
  })
  const login = await manager.beginLogin(`${BASE.grok}@work`).then(() => ({ ok: true }), error => ({ error }))
  assert.equal(login.error !== undefined, true, `login must refuse an unsafe socket directory instead of starting the CLI (it started: ${JSON.stringify(login)})`)
  await cancelWithRetry(manager, `${BASE.grok}@work`).catch(() => {})
  const logout = await manager.logout(`${BASE.grok}@work`).then(() => ({ ok: true }), error => ({ error }))
  assert.equal(logout.error !== undefined, true, 'logout must refuse the same unsafe socket directory')
  assert.equal(readFileSync(socketDir, 'utf8'), 'i am a file, not a directory', 'a refused or conflicted socket path is never destroyed as a side effect — deleting a foreign file to make room is data loss, not a fix')

  const found = engineOf(`${BASE.grok}@work`, [], profiles, { home: join(socketRoot, 'unused-home') })
  const spec = { ...found, socketDir, command: process.execPath, commands: [process.execPath], args: [FIXTURE('echo-acp-pid.mjs')] }
  const { AcpEngine } = await import('../src/host/local-agents/acp.js')
  const engine = new AcpEngine(`${BASE.grok}@work`, spec, { findExecutable: () => process.execPath })
  const acpStart = await engine.ensure().then(() => ({ ok: true }), error => ({ error }))
  assert.equal(acpStart.ok, undefined, 'ACP must refuse to bind a leader socket in a path occupied by a file')
  await engine.close?.().catch(() => {})
})

test('finding 5: a symlinked leader socket directory is refused on platforms with symlinks', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privileges on this Windows host; POSIX CI runs the real check')
    return
  }
  const profiles = [{ id: 'work', baseRoute: BASE.grok, name: 'Work' }]
  const home = join(mkdtempSync(join(tmpdir(), 'dsb-acctsec-socklink-')), 'dsbot-home')
  mkdirSync(home, { recursive: true })
  t.after(() => rmSync(dirname(home), { recursive: true, force: true, maxRetries: 8 }))
  const spec = engineOf(`${BASE.grok}@work`, [], profiles, { home })
  const outside = mkdtempSync(join(tmpdir(), 'dsb-acctsec-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 8 }))
  rmSync(spec.socketDir, { recursive: true, force: true })
  symlinkSync(outside, spec.socketDir, 'dir')

  const { AcpEngine } = await import('../src/host/local-agents/acp.js')
  const engine = new AcpEngine(`${BASE.grok}@work`, { ...spec, command: process.execPath, commands: [process.execPath], args: [FIXTURE('echo-acp-pid.mjs')] }, { findExecutable: () => process.execPath })
  const acpStart = await engine.ensure().then(() => ({ ok: true }), error => ({ error }))
  assert.equal(acpStart.ok, undefined, 'ACP must refuse a socket directory that is a symlink')
  await engine.close?.().catch(() => {})
})

// ---------------------------------------------------------------------------
// Finding 6 — account id derivation is collision-free (host half).

test('finding 6: a profile id of "global" never collides with the global account id', async () => {
  assert.equal(isValidGlobalIdInput(), true, 'test sanity: global is a valid profile id')
  const globalId = accountIdOf(BASE.codex)
  const namedId = accountIdOf(`${BASE.codex}@global`)
  assert.notEqual(namedId, globalId, `the named account "global" must derive a distinct id (both were ${globalId})`)
})
function isValidGlobalIdInput() {
  // `global` matches the profile-id grammar; the collision is real input, not a hypothetical.
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test('global')
}
