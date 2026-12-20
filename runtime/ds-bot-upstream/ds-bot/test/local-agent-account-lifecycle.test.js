// Lifecycle regression tests for the CLI account center (Issue #2791),
// written against the simplified contract of 2026-12-02: the cleanup owns the
// DIRECT child the host launched and the managed POSIX process group — never
// arbitrary descendants, browsers or services the login does not own. Each
// test pins one finding against the real manager/adapter/host wiring with
// fake CLI fixtures only — no real CLI, credential, keychain, network or
// paid API anywhere.
//
//   1  profile update/remove during an active login first stops the login's
//      direct child; the endpoint does not resolve while the child is alive,
//      and no credential or invalidation lands late on a deleted route.
//   2  invalidation that cannot persist (rt.save rejecting) never publishes
//      `complete`, and a later round recovers once persistence heals.
//   3  cancel against a terminal-but-unsettled run (expired, child still
//      dying) must still wait for the child; when the wait cannot succeed it
//      must NOT report success — no fake idle.
//   4  the managed POSIX process group is part of the child the host owns: a
//      group member that ignores SIGTERM outliving its leader must not
//      survive cancel or dispose. (Detached strays outside that ownership
//      are NOT the login's business — the no-misfire pin lives in the
//      acceptance matrix, not here.)
//
// The completion-chain pins extend the same file: cancel/logout/profile
// mutations issued while the exiting login's probe or invalidation is still
// in flight must wait for that chain — none of them resolves, starts the
// logout CLI or mutates the profile before the previous round's session
// teardown has fully persisted.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { AccountManager } from '../src/host/local-agents/accounts.js'
import { spawnAgent } from '../src/host/local-agents/discover.js'
import { engineOf } from '../src/host/local-agents/engines.js'
import { fakeContext } from './fake-ctx.js'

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
const flatOf = snapshot => ({ ...snapshot?.challenge, ...snapshot })

// Runs `fn` through the production stop contract: a stop whose proof cannot
// land inside the settle budget surfaces as a RETRYABLE failure ("did not
// stop in time"), never a silent success — and the mutation that depended on
// the stop aborts with it. A real killed process does die, so the retry
// succeeds once the tree is down. This helper never papers over a missing
// kill: it retries only the exact error the contract declares retryable.
async function retryingStop(fn, { attempts = 6 } = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn()
    } catch (error) {
      if (!/did not stop in time/i.test(error?.message ?? '')) throw error
      lastError = error
      await delay(600)
    }
  }
  throw lastError
}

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

function swapEngines(t, root, specs) {
  const saved = {}
  for (const [route, patch] of Object.entries(specs)) {
    saved[route] = ENGINES[route]
    ENGINES[route] = { ...ENGINES[route], ...patch }
  }
  t.after(() => {
    for (const [route, spec] of Object.entries(saved)) ENGINES[route] = spec
  })
  return saved
}

function fakeCliSpec(root, kind) {
  const shim = writeCliShim(root, `fake-${kind}-bin`, LOGIN_FIXTURES[kind])
  const base = { claude: 'local-claude-code', codex: 'local-codex-cli', grok: 'local-grok-cli' }[kind]
  return { base, shim, patch: { command: shim, commands: [shim] } }
}

// Host-level harness mirroring local-agent-accounts.test.js: the full endpoint
// wiring with the fake CLIs swapped in. `save`/`catalog` are replaceable so a
// test can make persistence fail on demand.
function setupHost(t, root, { state = {}, installOptions = {}, saveImpl } = {}) {
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const realEffect = ctx.effect?.bind(ctx)
  ctx.effect = (fn, label) => (realEffect ? realEffect(fn, label) : fn())
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} },
      ...state,
    },
    save: saveImpl ?? (async () => {}),
    catalog: async () => [],
  }
  t.after(async () => {
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
  installLocalAgents(rt, {
    probeVersion: async () => ({ version: '9.9.9' }),
    probeSignIn: async () => null,
    ...installOptions,
  })
  return { rt, ctx, owner, llm, home }
}

// Manager-level harness with a fully controllable spawnCommand: the tree-shape
// tests need to decide exactly when (or whether) a child ever exits.
function setupManager(t, kind, { profiles = [], specEnv = {}, loginTimeoutMs, spawnCommand, invalidate } = {}) {
  const root = mkdtempSync(join(tmpdir(), `dsb-acctlc-${kind}-`))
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
    return spec
  }
  const livePids = []
  const invalidations = invalidate ?? []
  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: makeSpec,
    executableForBase: () => executable,
    versionForBase: () => '9.9.9',
    warn: () => {},
    invalidateRoute: async (route, outcome) => { invalidations.push({ route, outcome }) },
    loginTimeoutMs,
    spawnCommand: (exe, args, opts = {}) => {
      const child = spawnCommand !== undefined
        ? spawnCommand(exe, args, opts)
        : spawnAgent(exe, args, opts)
      if (child?.pid !== undefined && child.kill !== undefined && child.pid > 1) livePids.push(child.pid)
      return child
    },
    probeSignIn: async (_exe, _check, opts = {}) => {
      const dir = opts.extraEnv?.[HOME_ENV[kind]]
      if (typeof dir !== 'string' || dir === '') return null
      return existsSync(join(dir, CRED[kind]))
    },
  })
  t.after(async () => {
    await manager.dispose().catch(() => {})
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
  return { root, home, executable, manager, invalidations, livePids }
}

// ---------------------------------------------------------------------------
// Round-3 finding 1 — account mutation must first stop the route's live login.

test('r3-1: updating a profile during its active login waits for the login process tree to die before resolving', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-profupd-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const route = `${base}@work`
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  const marker = join(root, 'update-marker.log')
  withProcessEnv(t, {
    CODEX_FAKE_SCENARIO: 'hang',
    CODEX_FAKE_MARKER: marker,
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  const { rt } = setupHost(t, root, {
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route })
  const pid = await until(() => markerLines(marker).find(line => line.event === 'start')?.pid ?? null, 6000, 'login process start')
  const waiting = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'waiting' ? status : null
  }, 6000, 'live challenge before the update')
  assert.equal(waiting.state, 'waiting')
  assert.equal(pidAlive(pid), true, 'test sanity: the hung login is alive when the update starts')

  // The mutation: succeeds only once the login is fully stopped. Under load a
  // first stop attempt may outlive its settle budget — the contract answers a
  // retryable failure then, and the mutation aborts with it; the retry is the
  // designed continuation. The decisive assertion is at resolution time: the
  // child must already be dead.
  await retryingStop(() => rt.localAgentsEndpoint('local-agent-profile-update', { route, name: 'Work Renamed' }))
  assert.equal(pidAlive(pid), false,
    'the profile update resolved while the login process was still alive — the mutation raced the credential writer it was supposed to stop first')

  // No late write-back: even the completion trigger arriving afterwards must
  // not produce a credential or revive the run — the generation is dead.
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  await delay(700)
  assert.equal(existsSync(join(triggerDir, 'auth.json')), false, 'a stopped login generation never writes its credential late')
  const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
  assert.notEqual(status?.state, 'waiting', 'no live login run survives the update')
  assert.notEqual(status?.state, 'complete', 'a cancelled generation never completes')
})

test('r3-1: removing a profile during its active login stops the tree first and no late credential or backfill lands', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-profrem-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const route = `${base}@work`
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  const marker = join(root, 'remove-marker.log')
  withProcessEnv(t, {
    CODEX_FAKE_SCENARIO: 'hang',
    CODEX_FAKE_MARKER: marker,
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  const { rt } = setupHost(t, root, {
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route })
  const pid = await until(() => markerLines(marker).find(line => line.event === 'start')?.pid ?? null, 6000, 'login process start')
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'live challenge before the removal')
  assert.equal(pidAlive(pid), true, 'test sanity: the hung login is alive when the removal starts')

  await retryingStop(() => rt.localAgentsEndpoint('local-agent-profile-remove', { route }))
  assert.equal(pidAlive(pid), false,
    'the profile removal resolved while its login process still lived — the deleted account kept writing credentials behind the removal')
  assert.equal(rt.state.localAgents.retiredProfiles.includes(route), true, 'the route is retired after the removal completes')

  // A completion trigger after the fact changes nothing: no credential write,
  // no signed-in backfill on any surviving view.
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  await delay(700)
  assert.equal(existsSync(join(triggerDir, 'auth.json')), false, 'no late credential write after the account is gone')
  const view = await rt.localAgentsEndpoint('local-agent-accounts', {}).catch(() => null)
  const rows = view?.accounts ?? view ?? []
  const row = Array.isArray(rows) ? rows.find(entry => entry.route === route) : undefined
  assert.equal(row?.loginState === 'signed-in', false, 'no signed-in backfill for a removed account')

  // Cleanup on a removed route must never crash on route resolution: cancel is
  // either a clean idle/not-found or an explicit refusal — but not an
  // unhandled route-resolution explosion, and never a revived run.
  const cancel = await rt.localAgentsEndpoint('local-agent-login-cancel', { route })
    .then(value => ({ value }), error => ({ error }))
  if (cancel.value !== undefined) {
    assert.notEqual(cancel.value.state, 'waiting', 'cancel on the removed route never resurrects a live run')
  }
})

// ---------------------------------------------------------------------------
// Round-3 finding 2 — an invalidation that cannot persist never completes.

test('r3-2: a login whose invalidation cannot persist never publishes complete, and a later round recovers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-savefail-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const homeDir = join(root, 'cli-home')
  const codexHome = join(homeDir, '.codex')
  let failSave = true
  const saveCalls = []
  withProcessEnv(t, {
    HOME: homeDir, USERPROFILE: homeDir,
    CODEX_HOME: codexHome,
  })
  const { rt } = setupHost(t, root, {
    saveImpl: async () => {
      saveCalls.push(Date.now())
      if (failSave) throw new Error('simulated persistence failure')
    },
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'first challenge live')
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'codex-complete.trigger'), 'done')

  // Give the whole exit-0 → probe → invalidation chain ample time to settle.
  await delay(2500)
  const blob = []
  for (let i = 0; i < 4; i += 1) {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    if (status !== null) blob.push(status)
    await delay(250)
  }
  assert.equal(blob.some(status => status.state === 'complete' || status.state === 'completed'), false,
    `persistence failure must NEVER publish a completed login (states seen: ${blob.map(status => status.state).join(', ') || 'none'})`)

  // Recovery path: once persistence heals, a fresh login round must be able to
  // complete — the failure is recoverable, not a poisoned account.
  failSave = false
  rmSync(join(codexHome, 'codex-complete.trigger'), { force: true })
  rmSync(join(codexHome, 'auth.json'), { force: true })
  await rt.localAgentsEndpoint('local-agent-login-cancel', { route: base }).catch(() => {})
  const second = await rt.localAgentsEndpoint('local-agent-login-begin', { route: base }).then(() => true, () => false)
  assert.equal(second, true, 'a retry after the persistence failure is accepted — the failure path is recoverable')
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'second challenge live')
  writeFileSync(join(codexHome, 'codex-complete.trigger'), 'done')
  const done = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'complete' || status?.state === 'completed' ? status : null
  }, 8000, 'second login completion once persistence works')
  assert.ok(done, 'with persistence healthy the same account completes normally')
})

// ---------------------------------------------------------------------------
// Round-3 finding 3 — terminal cancel still owes the child its settlement.

test('r3-3: cancel on an expired run whose child never settles never reports success and keeps the run retryable', async (t) => {
  // Deterministic seam: a child double that accepts a kill but never exits.
  // The run expires (killRun fires against it), and the cancel that follows
  // finds the terminal run with a live child. Production must still owe that
  // child its settlement: succeeding here would license concurrent writes to
  // the same credential store. A fake-success cancel returns `{state:'idle'}`
  // and drops the run — both are forbidden.
  const hangingChild = () => {
    const child = new EventEmitter()
    child.pid = 424242000 + Math.floor(Math.random() * 1000)
    child.exitCode = null
    child.signalCode = null
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { write: () => true, end: () => {}, on: () => {} }
    child.kill = () => true
    child.unref = () => {}
    return child
  }
  const { manager } = setupManager(t, 'codex', {
    loginTimeoutMs: 350,
    spawnCommand: () => hangingChild(),
  })

  await manager.beginLogin(BASE.codex)
  // The challenge arrives only through parsed output, which the double never
  // emits — expiry without a challenge reads 'failed'. Either terminal state
  // exercises the same branch; what matters is done===true with a live child.
  await until(() => {
    const run = manager.runs.get(BASE.codex)
    return run?.done === true ? true : null
  }, 4000, 'the run reaching its terminal state with the child still unsettled')

  const outcome = await manager.cancelLogin(BASE.codex).then(
    value => ({ value }),
    error => ({ error }),
  )
  if (outcome.value !== undefined) {
    assert.notEqual(outcome.value.state, 'idle',
      'a cancel that could not prove the child dead must not answer as if nothing were running — that is the fake success Hiro flagged')
    assert.equal(outcome.value.ok === true && outcome.value.settled !== false ? false : true, true,
      'any successful-looking cancel answer must carry proof of settlement')
  }
  // The run survives for a retry either way: it is not dropped on a failed stop.
  await delay(300)
  const run = manager.runs.get(BASE.codex)
  assert.equal(run !== undefined || outcome.error !== undefined, true,
    'the failed stop leaves a retryable state — the run is either preserved or the caller got an explicit failure, never a silent drop-and-succeed')
})

test('r3-3: cancel on an expired run whose real child is slow to die still waits for the process before answering', async (t) => {
  // Real-process variant: the fake CLI hangs forever; the login timeout kills
  // it, and the cancel lands inside the settle window. On Windows taskkill is
  // forceful, so the child always dies — what this pins cross-platform is the
  // ordering: when cancel resolves, no login process of that route is alive.
  const markerDir = mkdtempSync(join(tmpdir(), 'dsb-acctlc-termwait-'))
  t.after(() => rmSync(markerDir, { recursive: true, force: true, maxRetries: 8 }))
  const marker = join(markerDir, 'marker.log')
  const { manager } = setupManager(t, 'grok', {
    // Allow ample headroom for the Node child to boot and write its start marker
    // under CI load before the login-expiry kill fires.
    loginTimeoutMs: 1500,
    specEnv: {
      GROK_FAKE_SCENARIO: 'hang',
      GROK_FAKE_MARKER: marker,
      GROK_FAKE_TIMEOUT_MS: '30000',
    },
  })
  await manager.beginLogin(BASE.grok)
  const pid = await until(() => markerLines(marker).find(line => line.event === 'start')?.pid ?? null, 5000, 'login child start')
  await until(() => {
    const run = manager.runs.get(BASE.grok)
    return run?.done === true ? true : null
  }, 5000, 'the expiring run reaching its terminal state')

  await manager.cancelLogin(BASE.grok)
  assert.equal(pidAlive(pid), false,
    'cancel on the terminal run answered while its child was still alive — the settle wait was skipped')
})

// ---------------------------------------------------------------------------
// Round-3 finding 4 — the process TREE must be dead, not only the leader.

test('r3-4: cancel cleans what the host owns — a SIGTERM-ignoring POSIX group member outliving its leader does not survive', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-stubcan-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8 }))
  const shim = writeCliShim(root, 'stubborn-cli', FIXTURE('stubborn-tree-login.mjs'))
  const marker = join(root, 'tree-marker.log')
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })

  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: (route) => {
      const found = engineOf(route, [], [], { home })
      if (found === undefined) return undefined
      const spec = { ...found }
      spec.env = {
        ...found.env,
        CODEX_HOME: join(root, 'global-home'),
        STUBBORN_TREE_MARKER: marker,
        // POSIX regression shape: the leader leaves by itself almost at once;
        // only its descendant lives on, ignoring SIGTERM. Windows plays the
        // real cleanup shape instead — the leader stays alive until taskkill
        // hits it, so /T tree semantics decide the descendant's fate.
        ...(process.platform === 'win32' ? {} : { STUBBORN_LEADER_EXIT_MS: '350' }),
      }
      return spec
    },
    executableForBase: () => shim,
    versionForBase: () => '9.9.9',
    warn: () => {},
    invalidateRoute: async () => {},
    spawnCommand: (exe, args, opts = {}) => spawnAgent(exe, args, opts),
    probeSignIn: async () => null,
  })
  t.after(async () => {
    await manager.dispose().catch(() => {})
    // Last-resort hygiene: a failed pre-fix run leaves the descendant behind
    // on purpose — that IS the reproduction — so teardown takes it down hard.
    for (const line of markerLines(marker)) {
      if (pidAlive(line.pid)) {
        try { process.kill(line.pid, 'SIGKILL') } catch {}
        if (process.platform === 'win32') {
          try {
            const { execSync } = await import('node:child_process')
            execSync(`taskkill /pid ${line.pid} /T /F`, { stdio: 'ignore' })
          } catch {}
        }
      }
    }
  })

  await manager.beginLogin(BASE.codex)
  const pids = await until(() => {
    const lines = markerLines(marker)
    const leader = lines.find(line => line.event === 'start')?.pid
    const descendant = lines.find(line => line.event === 'descendant')?.pid
    return leader !== undefined && descendant !== undefined ? { leader, descendant } : null
  }, 6000, 'both tree members started')
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge live')
  if (process.platform === 'win32') {
    // Windows plays the real cleanup shape: the leader is alive when taskkill
    // hits and /T must take the whole tree. The descendant may already be gone
    // through console or taskkill ordering — the assertion after cancel is the
    // one that counts.
    assert.equal(pidAlive(pids.leader), true, 'test sanity: the leader is alive when the cancel starts')
    assert.equal(pidAlive(pids.descendant), true, 'test sanity: the descendant is alive when the cancel starts')
  } else {
    // POSIX regression shape: the leader exits on its own timer (~350ms); the
    // cancel hits exactly Hiro's shape — leader dead, SIGTERM-ignoring
    // descendant alive in the orphaned process group.
    await until(() => !pidAlive(pids.leader), 5000, 'leader self-exit')
    assert.equal(pidAlive(pids.descendant), true, 'test sanity: the stubborn descendant outlives its leader')
  }

  await manager.cancelLogin(BASE.codex)
  await until(() => !pidAlive(pids.descendant), 6000, 'descendant death after cancel')
  assert.equal(pidAlive(pids.descendant), false,
    `a managed POSIX group member that ignores SIGTERM must not survive the cancel (pid ${pids.descendant}) — cleanup keyed on the leader alone is exactly what the group semantics exist for`)
})

test('r3-4: dispose resolves only once the owned process cleanup is done — the SIGTERM-ignoring group member included', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-stubdisp-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8 }))
  const shim = writeCliShim(root, 'stubborn-cli', FIXTURE('stubborn-tree-login.mjs'))
  const marker = join(root, 'tree-marker.log')
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })

  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: (route) => {
      const found = engineOf(route, [], [], { home })
      if (found === undefined) return undefined
      const spec = { ...found }
      spec.env = {
        ...found.env,
        CODEX_HOME: join(root, 'global-home'),
        STUBBORN_TREE_MARKER: marker,
        // Same platform split as the cancel test: leader-exit is the POSIX
        // regression shape; Windows disposes the live-leader tree through
        // taskkill /T.
        ...(process.platform === 'win32' ? {} : { STUBBORN_LEADER_EXIT_MS: '350' }),
      }
      return spec
    },
    executableForBase: () => shim,
    versionForBase: () => '9.9.9',
    warn: () => {},
    invalidateRoute: async () => {},
    spawnCommand: (exe, args, opts = {}) => spawnAgent(exe, args, opts),
    probeSignIn: async () => null,
  })
  // No manager.dispose() in t.after here: the test itself owns disposal. The
  // hygiene sweep still applies to anything the reproduction leaves behind.
  t.after(async () => {
    for (const line of markerLines(marker)) {
      if (pidAlive(line.pid)) {
        try { process.kill(line.pid, 'SIGKILL') } catch {}
        if (process.platform === 'win32') {
          try {
            const { execSync } = await import('node:child_process')
            execSync(`taskkill /pid ${line.pid} /T /F`, { stdio: 'ignore' })
          } catch {}
        }
      }
    }
  })

  await manager.beginLogin(BASE.codex)
  const pids = await until(() => {
    const lines = markerLines(marker)
    const leader = lines.find(line => line.event === 'start')?.pid
    const descendant = lines.find(line => line.event === 'descendant')?.pid
    return leader !== undefined && descendant !== undefined ? { leader, descendant } : null
  }, 6000, 'both tree members started')
  if (process.platform === 'win32') {
    assert.equal(pidAlive(pids.leader), true, 'test sanity: the leader is alive when disposal starts')
    assert.equal(pidAlive(pids.descendant), true, 'test sanity: the descendant is alive when disposal starts')
  } else {
    await until(() => !pidAlive(pids.leader), 5000, 'leader self-exit')
    assert.equal(pidAlive(pids.descendant), true, 'test sanity: the stubborn descendant outlives its leader')
  }

  const settled = manager.dispose()
  assert.equal(typeof settled?.then, 'function', 'dispose() must return a waitable promise of process settlement')
  await settled
  if (process.platform === 'win32') {
    assert.equal(pidAlive(pids.descendant), false,
      `once dispose resolves, everything inside the terminated direct child is gone — taskkill takes the non-detached descendant with it (pid ${pids.descendant})`)
  } else {
    assert.equal(pidAlive(pids.descendant), false,
      `once dispose resolves, the POSIX process GROUP must be dead — the SIGTERM-ignoring group member (pid ${pids.descendant}) is exactly what leader-only waiting misses`)
  }
})

// ---------------------------------------------------------------------------
// Round-4 finding 2 — cancel/logout/profile-mutation must wait for the
// completion chain of an exiting login. The seam: rt.save is parked exactly
// once, so the login's exit-0 invalidation provably sits INSIDE its
// persistence step when the competing operation starts. Anything that does
// not wait is visible immediately: it resolves, starts the logout CLI or
// mutates the profile while the save gate is still closed.

function parkedFirstSave() {
  let release
  const gate = {
    entered: 0,
    finished: 0,
    release() { if (release !== undefined) release() },
    impl: null,
  }
  gate.impl = async () => {
    gate.entered += 1
    if (gate.entered > 1) { gate.finished += 1; return }
    await new Promise(resolve => { release = resolve })
    gate.finished += 1
  }
  return gate
}

test('r4-2: cancel during the exiting login\u2019s persisted invalidation waits for the completion chain before resolving', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-cxlwait-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const gate = parkedFirstSave()
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  const codexHome = join(triggerDir, 'home')
  mkdirSync(codexHome, { recursive: true })
  withProcessEnv(t, { CODEX_HOME: codexHome })
  const { rt } = setupHost(t, root, {
    saveImpl: gate.impl,
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], profiles: [],
        sessions: { 'sess-old': { route: base, cliSessionId: 'cli-1' } },
      },
    },
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(codexHome, 'codex-complete.trigger'), 'done')
  // Park proof: the invalidation has entered its save and sits there — the
  // completion chain is mid-flight, exactly the window Hiro described.
  await until(() => gate.entered > 0, 6000, 'the invalidation entering its parked save')

  let cancelResolved = false
  const cancelP = rt.localAgentsEndpoint('local-agent-login-cancel', { route: base })
    .then(value => { cancelResolved = true; return { value } }, error => { cancelResolved = true; return { error } })
  await delay(250)
  assert.equal(cancelResolved, false,
    'cancel resolved while the round\u2019s invalidation was still unpersisted — it answered before the completion chain it must wait for (Hiro round-4 finding 2)')

  gate.release()
  const outcome = await cancelP
  assert.equal(outcome.error, undefined, `cancel must not explode once the chain settles: ${outcome.error?.message}`)
  assert.equal(gate.finished > 0, true, 'sanity: the invalidation save finished before cancel resolution was observed')
  assert.notEqual(outcome.value?.state, 'waiting', 'the resolved cancel never reports a live login')
  assert.notEqual(outcome.value?.state, 'starting', 'the resolved cancel never reports a live login')

  // Late-clearing pin: a session of this route that comes into existence once
  // cancel has answered belongs to the NEW era of the route. The old round\u2019s
  // teardown — already finished, per the contract — must never reach forward
  // and delete it.
  rt.state.localAgents.sessions['sess-new'] = { route: base, cliSessionId: 'cli-2' }
  await delay(400)
  assert.equal(rt.state.localAgents.sessions['sess-new'] !== undefined, true,
    'the old round\u2019s invalidation reached forward past its own settlement and cleared a session created after cancel resolved')
})

test('r4-2: logout issued during the exiting login\u2019s persisted invalidation does not start the logout CLI before the chain settles', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-lgtwait-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const gate = parkedFirstSave()
  const codexHome = join(root, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  withProcessEnv(t, { CODEX_HOME: codexHome })
  const { rt } = setupHost(t, root, { saveImpl: gate.impl })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(codexHome, 'codex-complete.trigger'), 'done')
  await until(() => gate.entered > 0, 6000, 'the invalidation entering its parked save')
  assert.equal(existsSync(join(codexHome, 'auth.json')), true, 'test sanity: the login credential exists before logout')

  let logoutResolved = false
  const logoutP = rt.localAgentsEndpoint('local-agent-logout', { route: base })
    .then(value => { logoutResolved = true; return { value } }, error => { logoutResolved = true; return { error } })
  await delay(300)
  // The observable start of the logout CLI is the credential file disappearing.
  assert.equal(existsSync(join(codexHome, 'auth.json')), true,
    'the logout CLI started while the previous round\u2019s invalidation was still unpersisted — two writers raced the same credential store (Hiro round-4 finding 2)')
  assert.equal(logoutResolved, false,
    'logout resolved before the previous round\u2019s completion chain settled')

  gate.release()
  const outcome = await logoutP
  assert.equal(outcome.error, undefined, `logout must not explode once the chain settles: ${outcome.error?.message}`)
  assert.equal(existsSync(join(codexHome, 'auth.json')), false, 'once logout completes, the credential is gone')
})

test('r4-2: a profile update issued during the exiting login\u2019s persisted invalidation does not mutate before the chain settles', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctlc-updwait-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const gate = parkedFirstSave()
  const route = `${base}@work`
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  // The profile spec carries no CODEX_HOME of its own, so the child inherits
  // the process one; an explicit trigger path removes any doubt about where
  // completion lands.
  withProcessEnv(t, {
    CODEX_HOME: join(triggerDir, 'home'),
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  mkdirSync(join(triggerDir, 'home'), { recursive: true })
  const { rt } = setupHost(t, root, {
    saveImpl: gate.impl,
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  await until(() => gate.entered > 0, 6000, 'the invalidation entering its parked save')

  let updateResolved = false
  const updateP = rt.localAgentsEndpoint('local-agent-profile-update', { route, name: 'Work Renamed' })
    .then(value => { updateResolved = true; return { value } }, error => { updateResolved = true; return { error } })
  await delay(300)
  const entryBefore = rt.state.localAgents.profiles.find(profile => profile.id === 'work')
  assert.equal(entryBefore?.name, 'Work',
    'the profile mutation landed while the previous round\u2019s invalidation was still unpersisted — the update raced the chain it must wait for (Hiro round-4 finding 2)')
  assert.equal(updateResolved, false,
    'the profile update resolved before the completion chain of the exiting login settled')

  gate.release()
  const outcome = await updateP
  assert.equal(outcome.error, undefined, `the update must not explode once the chain settles: ${outcome.error?.message}`)
  const entryAfter = rt.state.localAgents.profiles.find(profile => profile.id === 'work')
  assert.equal(entryAfter?.name, 'Work Renamed', 'once the update completes, the mutation is in place')
})
