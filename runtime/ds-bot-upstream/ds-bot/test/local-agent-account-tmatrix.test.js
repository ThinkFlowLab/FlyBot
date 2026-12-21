// Account-lifecycle acceptance matrix (Issue #2791), written against the
// simplified contract of 2026-12-02: what a login round may promise is the
// official CLI's own success plus the old identity's invalidation persisted —
// never a proof about arbitrary descendant processes, external browsers or
// credential services the login does not own. What it must never do is lie:
// no complete/cancelled/idle while the DIRECT child the host launched is
// still running, and no terminal flip after the fact.
//
//   T1  a normal exit-0 login completes once the direct child is gone, the
//       probe agrees, the configuration still matches and the invalidation
//       has SAVED — the route hold releases only with that save. During the
//       switch the production manager→adapter wiring bars new sessions on
//       EVERY entry point that starts or reuses a CLI (liveFor, ask,
//       askModels, forkSession) on the affected route, while an unrelated
//       route serves normally.
//   T2  a terminal state reached before close(0) never flips: the business
//       outcome is frozen. Duplicate events repeat no save and no release.
//       The run whose direct child never died stays findable as the
//       recovery entry — the display linger may not throw it away, and
//       neither relogin nor profile removal bypasses it.
//   T5  identity-switch concurrency with a parked/failing save: every
//       competing operation waits; a failed save never publishes complete;
//       healing restores the entry point.
//   No-misfire: a detached stray descendant of the login process — the
//       shape of a browser or helper the login does not own — survives the
//       completion untouched: nothing in the cleanup scans or kills what it
//       cannot attribute.
//
// Evidence discipline: assertions carry test ids, shapes and sanitized
// categories only — never raw CLI output, challenges or credentials. No real
// account, keychain, network or paid API anywhere.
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
const STUBBORN_TREE = FIXTURE('stubborn-tree-login.mjs')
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
const flatOf = snapshot => (snapshot == null ? snapshot : { ...snapshot?.challenge, ...snapshot })

function swapEngines(t, root, replacements) {
  const originals = new Map()
  for (const [key, patch] of Object.entries(replacements)) {
    originals.set(key, ENGINES[key])
    ENGINES[key] = { ...ENGINES[key], ...patch }
  }
  t.after(() => {
    for (const [key, original] of originals) ENGINES[key] = original
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
}
function fakeCliSpec(root, kind) {
  const shim = writeCliShim(root, `fake-${kind}-bin`, LOGIN_FIXTURES[kind])
  return { shim, base: BASE[kind], patch: { command: shim, commands: [shim] } }
}
function withProcessEnv(t, env) {
  const backup = {}
  for (const [key, value] of Object.entries(env)) {
    backup[key] = process.env[key]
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

// Host-level harness mirroring local-agent-accounts.test.js: the full endpoint
// wiring with the fake CLIs swapped in. `save`/`catalog` are replaceable so a
// test can park or fail persistence on demand.
function setupHost(t, root, { state = {}, installOptions = {}, saveImpl } = {}) {
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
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
  const exposed = installLocalAgents(rt, {
    probeVersion: async () => ({ version: '2.0.0' }),
    probeSignIn: async () => null,
    ...installOptions,
  })
  if (exposed !== undefined && typeof exposed === 'object') Object.assign(rt, exposed)
  return { rt, ctx, owner, llm, home }
}

// Manager-level harness: real engine specs over fake CLI shims, a
// credential-file probe keyed on the isolation env, and a fully controllable
// spawnCommand when the test must own the child object.
function setupManager(t, kind, { profiles = [], specEnv = {}, invalidate = [], loginTimeoutMs, fixture, spawnCommand, specOverrides } = {}) {
  const root = mkdtempSync(join(tmpdir(), `dsb-acctmx-${kind}-`))
  const executable = writeCliShim(root, `fake-${kind}-cli`, fixture ?? LOGIN_FIXTURES[kind])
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
    versionForBase: () => '9.9.9',
    warn: () => {},
    invalidateRoute: async (route, outcome) => { invalidate.push({ route, outcome }) },
    loginTimeoutMs,
    spawnCommand: (exe, args, opts = {}) => {
      const child = spawnCommand !== undefined ? spawnCommand(exe, args, opts) : spawnAgent(exe, args, opts)
      if (child?.pid !== undefined && typeof child.kill === 'function' && child.kill !== noopKill && child.pid > 1 && child.pid < 500_000_000) livePids.push(child.pid)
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
  return { root, home, executable, manager, invalidate, livePids }
}
const noopKill = () => true

async function sweepMarkerPids(marker) {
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
}

// A child-process double under the test's full control: it prints whatever
// the script says and exits exactly when told. `kill` records the request and
// — unless the script says the process ignores termination — closes the fake.
// Never any real process; the behavior the contract pins is decided by the
// test, not by platform timing.
function scriptedChild({ ignoresKill = false } = {}) {
  const child = new EventEmitter()
  child.pid = 900_000_000 + Math.floor(Math.random() * 50_000_000)
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { write() {}, end() {}, on() {} }
  child.killed = false
  child.kill = (signal) => {
    child.killed = true
    if (!ignoresKill) {
      queueMicrotask(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.signalCode = typeof signal === 'string' ? signal : 'SIGTERM'
          child.emit('close', null, child.signalCode)
        }
      })
    }
    return true
  }
  child.say = (text) => child.stdout.emit('data', Buffer.from(text))
  child.exit = (code = 0) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.exitCode = code
    child.emit('close', code, null)
  }
  return child
}

const CODEX_CHALLENGE = 'Device authorization requested.\nOpen https://auth.openai.com/codex/device in a browser and enter the code\nFCOD-E42A\nWaiting for device authorization…\n'

// The scripted child is a double — it writes nothing. The close chain's
// verification probe reads the credential file, so the test writes exactly
// what a successful CLI would have persisted before its exit 0.
function writeFakeCredential(root) {
  const dir = join(root, 'global-home')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))
}

// ---------------------------------------------------------------------------
// T1 — the positive contract: a normal exit-0 login completes, and the route
// hold releases only with the invalidation's persisted save. During the
// switch, every CLI-starting entry point of the affected route is barred by
// the production gate wiring while an unrelated route serves.

test('T1: exit 0 with the direct child gone publishes complete once the invalidation saves — no descendant proof required', async (t) => {
  const childHolder = { child: undefined }
  const { manager, root } = setupManager(t, 'codex', {
    spawnCommand: () => {
      const child = scriptedChild()
      childHolder.child = child
      return child
    },
  })
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  assert.ok(child, 'sanity: the scripted child was spawned')
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  writeFakeCredential(root)
  child.exit(0)
  const final = await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return ['complete', 'completed', 'failed', 'cancelled'].includes(status.state) ? status : null
  }, 8000, 'the round reaching its terminal state')
  assert.equal(final.state, 'complete',
    `T1: exit 0 with the direct child gone, the probe agreeing and the save succeeding IS the complete the contract promises (got '${final.state}') — nothing about arbitrary descendants may hold it back`)
})

test('T1: the route hold releases only with the invalidation save — never before it, and never as a mere side effect of the probe', async (t) => {
  const childHolder = { child: undefined }
  const releases = []
  const holds = []
  const invalidations = []
  let parkInvalidation = true
  let releaseInvalidation
  const invalidationParked = new Promise(resolve => { releaseInvalidation = resolve })
  const { manager, root } = setupManager(t, 'codex', {
    invalidate: invalidations,
    spawnCommand: () => {
      const child = scriptedChild()
      childHolder.child = child
      return child
    },
  })
  // The invalidation itself is the deterministic gate point: while it is
  // parked the save provably has not happened, so anything released in that
  // window is evidence of the wrong ordering.
  manager.deps.invalidateRoute = async (route, outcome) => {
    invalidations.push({ route, outcome })
    if (parkInvalidation) await invalidationParked
  }
  manager.deps.holdRoute = (route) => {
    holds.push(route)
    let released = false
    const release = () => {
      if (released) return
      released = true
      releases.push(route)
    }
    return release
  }
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  writeFakeCredential(root)
  child.exit(0)
  await until(() => invalidations.length > 0, 5000, 'the invalidation starting')
  await delay(300)
  assert.equal(releases.length, 0,
    'T1: the route hold released while the invalidation save was still unpersisted — new sessions would cross into the old identity\u2019s threads')
  releaseInvalidation()
  parkInvalidation = false
  await until(() => {
    const run = manager.runs.get(BASE.codex)
    return run?.done ? true : null
  }, 8000, 'the round reaching its terminal state')
  await until(() => releases.length > 0, 5000, 'the hold releasing once the save persisted')
  const final = flatOf(await manager.loginStatus(BASE.codex))
  assert.equal(final.state, 'complete', `T1: the round completes after the save (got '${final.state}')`)
})

test('T1: during the identity switch every CLI entry point of the affected route is barred — liveFor, ask, askModels, forkSession — while the unrelated route serves', async (t) => {
  // The REAL production adapter and the EXACT wiring index.js installs:
  // manager.deps.holdRoute = route => adapter.gateRoute(route). While the
  // invalidation of route A is parked mid-save, a new session on any entry
  // point of A must not reach a CLI spawn — the gate is the one place every
  // entry funnels through — while route B spawns normally. The observable is
  // the spawn call, never an internal boolean.
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const root = mkdtempSync(join(tmpdir(), 'dsb-t1host-'))
  t.after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) })
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const { base, patch } = fakeCliSpec(root, 'codex')
  const originalEngine = ENGINES[base]
  ENGINES[base] = { ...ENGINES[base], ...patch }
  t.after(() => { ENGINES[base] = originalEngine })
  const routeA = `${base}@work`
  const profileDef = { id: 'work', baseRoute: base, name: 'Work' }

  const spawnRecords = []
  const records = {
    'sess-src': { route: routeA, cliSessionId: 'cli-src-1', cwd: root, model: 'default' },
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, home },
    home,
    customAgents: () => [],
    profiles: () => [profileDef],
    findExecutable: candidate => candidate,
    spawnEngine: (kind, route) => {
      spawnRecords.push({ kind, route })
      // The bridge object never opens inside these entry points before the
      // gate: engine construction IS the observable refusal line.
      return {}
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-t1cwd-')),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-t1probe-')),
    toolsFor: () => [],
  })
  t.after(async () => { await adapter.dispose().catch(() => {}) })

  const childHolder = { child: undefined }
  let releaseInvalidation
  const invalidationParked = new Promise(resolve => { releaseInvalidation = resolve })
  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: route => adapter.specOf(route),
    executableForBase: () => join(root, 'fake-codex-bin.cmd'),
    versionForBase: () => '9.9.9',
    warn: () => {},
    invalidateRoute: async () => { await invalidationParked },
    // The exact production wiring of index.js: the close chain's hold IS the
    // adapter's identity-change gate over the same route.
    holdRoute: route => adapter.gateRoute(route),
    loginTimeoutMs: 30_000,
    spawnCommand: () => {
      const child = scriptedChild()
      childHolder.child = child
      return child
    },
    probeSignIn: async (_exe, _check, opts = {}) => {
      const dir = opts.extraEnv?.CODEX_HOME
      if (typeof dir !== 'string' || dir === '') return null
      return existsSync(join(dir, 'auth.json'))
    },
  })
  t.after(() => { manager.dispose() })

  await manager.beginLogin(routeA)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(routeA))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  const profileDir = join(home, 'cli-profiles', 'codex-cli-work')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))
  child.exit(0)
  // The deterministic gate point: the invalidation provably sits inside its
  // unpersisted save — entry attempts below race nothing.
  await until(() => {
    const run = manager.runs.get(routeA)
    return run?.releaseHold !== undefined || (adapter.routeGates.get(routeA) ?? []).length > 0 ? true : null
  }, 8000, 'the identity-change gate being taken')

  // Route B serves normally throughout: the gate is per-route, never a
  // global freeze.
  const liveB = await adapter.liveFor({ sessionId: 'sess-b', provider: base, model: 'default', tools: [] })
  assert.ok(liveB, 'the unrelated route must serve during the switch')
  assert.equal(spawnRecords.some(entry => entry.route === base), true, 'route B actually reached its CLI spawn')

  // Every entry point of route A that can start or reuse a CLI session. The
  // production shape distinguishes two classes, and the assertions must too:
  //   - WAITERS (liveFor, ask, forkSession): hold behind the gate — no spawn,
  //     no settlement — and proceed once it lifts.
  //   - FAIL-FAST (askModels): must NOT wait — the invalidation chain itself
  //     awaits rt.catalog, which reaches askModels through model resolution;
  //     waiting here is a deadlock cycle. While the gate holds it returns []
  //     without spawning (the probe degrades to "models unknown", a browse
  //     consequence, never a write-through).
  const spawnCountA = () => spawnRecords.filter(entry => entry.route === routeA).length
  const waiters = {
    liveFor: () => adapter.liveFor({ sessionId: 'sess-a', provider: routeA, model: 'default', tools: [] }),
    ask: () => adapter.ask('sess-ask', { system: 's', prompt: 'p', route: routeA, model: 'default' }),
    forkSession: () => adapter.forkSession('sess-src', 'sess-forked', {}),
  }
  const pending = []
  for (const [name, start] of Object.entries(waiters)) {
    const before = spawnCountA()
    const outcome = Promise.resolve().then(start).then(
      value => ({ name, value }),
      error => ({ name, error }),
    )
    pending.push({ name, before, outcome })
  }
  const modelsBefore = spawnCountA()
  const modelsOutcome = adapter.askModels(routeA).then(
    value => ({ value }),
    error => ({ error }),
  )
  await delay(1200)
  for (const { name, before, outcome } of pending) {
    assert.equal(spawnCountA() - before, 0,
      `T1: ${name} on the route mid-identity-switch reached a CLI spawn — an entry point that bypasses the route gate is exactly the old-threads race the contract forbids`)
    const settled = await Promise.race([outcome.then(() => true), Promise.resolve(false)])
    assert.equal(settled, false,
      `T1: ${name} even RESOLVED on the barred route — it must wait behind the gate, never serve`)
  }
  // askModels must settle FAST with the degraded empty answer — no spawn, no
  // wait, because the invalidation chain itself depends on it completing.
  const modelsResult = await Promise.race([modelsOutcome, delay(400).then(() => 'timeout')])
  assert.notEqual(modelsResult, 'timeout',
    'T1: askModels must fail fast while the gate holds — the invalidation chain awaits the model catalog through it, so waiting here deadlocks the chain it is meant to protect')
  if (modelsResult !== 'timeout') {
    assert.equal(modelsResult.error, undefined, `T1: askModels degrades honestly (empty), it does not explode: ${modelsResult.error?.message}`)
    assert.deepEqual(modelsResult.value ?? [], [],
      `T1: askModels during the identity switch returns the degraded empty probe — got ${JSON.stringify(modelsResult.value)}`)
  }
  assert.equal(spawnCountA() - modelsBefore, 0,
    'T1: askModels during the identity switch must never spawn the CLI — the degraded answer carries no thread risk')

  // Healing: the save lands, the gate releases, and the waiting entries of
  // route A may proceed — the wait was the hold, not a deadlock.
  const spawnsBeforeRelease = spawnCountA()
  releaseInvalidation()
  await until(() => (adapter.routeGates.get(routeA) ?? []).length === 0, 5000, 'the gate releasing after the save')
  for (const { outcome } of pending) {
    await outcome.catch(() => {})
  }
  await until(() => spawnCountA() > spawnsBeforeRelease, 4000, 'a waiting entry reaching its CLI spawn after the gate lifts — proof the hold was a hold, not a permanent refusal')
})

// ---------------------------------------------------------------------------
// T2 — terminal-first integrity: no late flip, no duplicate settlement, and
// the recovery entry survives the display linger while the direct child is
// still out there.

test('T2: a late close(0) after the terminal state never flips the round — deterministic cross-platform shape', async (t) => {
  const childHolder = { child: undefined }
  const { manager } = setupManager(t, 'codex', {
    loginTimeoutMs: 700,
    spawnCommand: () => {
      const child = scriptedChild({ ignoresKill: true })
      childHolder.child = child
      return child
    },
  })
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  const terminal = await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return ['expired', 'failed'].includes(status.state) ? status : null
  }, 8000, 'terminal state from the timeout')
  // Only NOW does the leader finally exit — 0, the T2 late-close shape.
  child.exit(0)
  await delay(500)
  const after = flatOf(await manager.loginStatus(BASE.codex))
  assert.notEqual(after.state, 'complete',
    `T2: close(0) arriving after the terminal state must never flip the round to success (was '${terminal.state}', became '${after.state}')`)
  assert.notEqual(after.state, 'completed', 'T2: no internal success spelling either')
  assert.equal(after.state, terminal.state, `T2: the terminal spelling itself must not move (was '${terminal.state}', became '${after.state}')`)
})

test('T2: a terminal state reached before close(0) never flips to success when the late exit arrives — POSIX real-process shape', { skip: process.platform === 'win32' ? 'the ignored-SIGTERM late-close shape is POSIX-only: Windows termination is forceful and nothing survives to write after the kill' : false }, async (t) => {
  const markerDir = mkdtempSync(join(tmpdir(), 'dsb-t2mark-'))
  const credDir = mkdtempSync(join(tmpdir(), 'dsb-t2cred-'))
  t.after(() => {
    rmSync(markerDir, { recursive: true, force: true, maxRetries: 8 })
    rmSync(credDir, { recursive: true, force: true, maxRetries: 8 })
  })
  const marker = join(markerDir, 'marker.log')
  const cred = join(credDir, 'auth.json')
  const { manager } = setupManager(t, 'codex', {
    fixture: FIXTURE('stubborn-oauth-login.mjs'),
    loginTimeoutMs: 900,
    specEnv: {
      STUBBORN_OAUTH_MARKER: marker,
      STUBBORN_OAUTH_CRED: cred,
      STUBBORN_OAUTH_AFTER_KILL: 'credential-then-exit0',
      // The write lands strictly after the 900ms login timeout: close(0)
      // arrives once the round is already terminal, which is the T2 shape.
      STUBBORN_OAUTH_AFTER_KILL_MS: '2500',
    },
  })
  t.after(async () => { await sweepMarkerPids(marker) })
  await manager.beginLogin(BASE.codex)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  const terminal = await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return ['expired', 'failed', 'cancelled'].includes(status.state) ? status : null
  }, 8000, 'terminal state from the timeout')
  assert.equal(['expired', 'failed'].includes(terminal.state), true, `the timeout terminal is expired/failed, got '${terminal.state}'`)
  await until(() => markerLines(marker).some(line => line.event === 'leader-exit'), 6000, 'the ignored-kill leader writing and exiting 0')
  await delay(400)
  const after = flatOf(await manager.loginStatus(BASE.codex))
  assert.notEqual(after.state, 'complete',
    `T2: close(0) arriving after the terminal state must never flip the round to success (got '${after.state}')`)
  assert.notEqual(after.state, 'completed', 'T2: no internal success spelling either')
})

test('T2: duplicate terminal events repeat neither the save nor the hold release — the settlement happens exactly once', async (t) => {
  const childHolder = { child: undefined }
  const releases = []
  const invalidations = []
  const { manager, root } = setupManager(t, 'codex', {
    invalidate: invalidations,
    spawnCommand: () => {
      const child = scriptedChild()
      childHolder.child = child
      return child
    },
  })
  manager.deps.holdRoute = () => {
    const release = () => { releases.push(true) }
    return release
  }
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  writeFakeCredential(root)
  child.exit(0)
  await until(() => {
    const run = manager.runs.get(BASE.codex)
    return run?.done ? true : null
  }, 8000, 'the round reaching its terminal state')
  await until(() => releases.length > 0, 4000, 'the hold releasing once the save persisted')
  const savesAfterFirst = invalidations.length
  const releasesAfterFirst = releases.length
  // A duplicated close — the same event arriving again, exactly what a
  // repeated IPC or a doubly-attached listener produces — must be a no-op.
  child.emit('close', 0, null)
  child.exit(0)
  await delay(500)
  assert.equal(invalidations.length, savesAfterFirst,
    `T2: a duplicated close re-ran the invalidation (${invalidations.length} saves vs ${savesAfterFirst}) — repeated events must not repeat the settlement`)
  assert.equal(releases.length, releasesAfterFirst,
    `T2: a duplicated close re-released the hold (${releases.length} vs ${releasesAfterFirst})`)
})

test('T2: past the display linger, the run whose direct child never died stays findable — relogin must not bypass it', async (t) => {
  // The direct child ignores termination and never exits. Mocked timers drive
  // the login timeout and the 5-minute display linger deterministically: the
  // run record is the ONLY recovery entry, and dropping it while the writer
  // is still out there is the contract breach — whatever the platform.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  let timersReset = false
  const resetTimers = () => {
    if (timersReset) return
    timersReset = true
    t.mock.timers.reset()
  }
  const tick = async (ms) => {
    let left = ms
    while (left > 0) {
      const slice = Math.min(left, 200)
      t.mock.timers.tick(slice)
      left -= slice
      for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
    }
  }
  const driven = async (pending, maxTicks = 24) => {
    for (let i = 0; i < maxTicks; i += 1) {
      await tick(500)
      const outcome = await Promise.race([
        pending.then(() => 'settled', () => 'settled'),
        Promise.resolve('pending'),
      ])
      if (outcome === 'settled') return pending
    }
    return pending
  }
  try {
    const childHolder = { child: undefined }
    const { manager } = setupManager(t, 'codex', {
      loginTimeoutMs: 900,
      spawnCommand: () => {
        const child = scriptedChild({ ignoresKill: true })
        childHolder.child = child
        return child
      },
    })
    await manager.beginLogin(BASE.codex)
    const child = childHolder.child
    child.say(CODEX_CHALLENGE)
    await tick(0)
    const live = flatOf(await manager.loginStatus(BASE.codex))
    assert.equal(live.state, 'waiting', `sanity: the challenge is live before expiry (got '${live.state}')`)

    // Past the 900ms login timeout: terminal, kill sent — and the direct
    // child ignores it. This is the shape the honest-failure rule covers.
    await tick(1000)
    const terminal = flatOf(await manager.loginStatus(BASE.codex))
    assert.equal(['expired', 'failed'].includes(terminal.state), true,
      `sanity: the round went terminal from the timeout (got '${terminal.state}')`)

    // The cancel cannot kill what ignores termination: it must fail honestly
    // and keep the run as the recovery entry — never report success.
    const cancelP = manager.cancelLogin(BASE.codex).then(
      value => ({ value }),
      error => ({ error }),
    )
    await driven(cancelP)
    const firstCancel = await cancelP
    assert.notEqual(firstCancel.error, undefined,
      `T2: cancel over a direct child that never died must fail honestly, got a silent success '${firstCancel.value?.state}'`)

    // Past the display linger the run must still be there: the UI row may
    // fade, the recovery entry may not.
    await tick(5 * 60_000 + 1500)
    const statusAfterLinger = flatOf(await manager.loginStatus(BASE.codex))
    assert.notEqual(statusAfterLinger.state, 'idle',
      `T2: the display linger dropped the run whose direct child is still out there — the recovery entry is gone and the writer may still hold the credential store`)

    // And no relogin starts a second CLI over the live writer.
    const retryP = manager.beginLogin(BASE.codex).then(
      value => ({ value }),
      error => ({ error }),
    )
    await driven(retryP)
    const retry = await retryP
    assert.equal(retry.value?.state === 'starting' || retry.value?.state === 'waiting', false,
      'T2: a relogin must never start a new CLI while the predecessor\u2019s direct child is still out there')
  } finally {
    resetTimers()
  }
})

// ---------------------------------------------------------------------------
// No-misfire: a detached stray the login does not own survives the
// completion untouched. The stubborn-tree fixture deliberately spawns a
// DETACHED descendant — outside every taskkill tree on Windows, the exact
// shape of a browser or helper process — then the leader writes its
// credential and exits 0. The descendant must still be alive afterwards:
// nothing in the cleanup scans or kills what it cannot attribute.

test('no-misfire: a detached stray descendant of the login survives the completion untouched', { skip: process.platform !== 'win32' ? 'the detached-stray shape is the Windows attribution boundary; POSIX exercises its managed process group instead' : false }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-nomisfire-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8 }))
  const shim = writeCliShim(root, 'stubborn-cli', STUBBORN_TREE)
  const marker = join(root, 'tree-marker.log')
  const { manager, root: mgrRoot } = setupManager(t, 'codex', {
    specEnv: {
      STUBBORN_TREE_MARKER: marker,
      STUBBORN_DETACHED_DESCENDANT: '1',
      // The leader exits 0 on its own timer — the ordinary successful exit —
      // while the DETACHED stray lives on outside every taskkill tree.
      STUBBORN_LEADER_EXIT_MS: '700',
    },
    spawnCommand: (exe, args, opts) => spawnAgent(shim, [], opts),
  })
  t.after(async () => { await sweepMarkerPids(marker) })
  await manager.beginLogin(BASE.codex)
  const pids = await until(() => {
    const lines = markerLines(marker)
    const leader = lines.find(line => line.event === 'start')?.pid
    const descendant = lines.find(line => line.event === 'descendant')?.pid
    return leader !== undefined && descendant !== undefined ? { leader, descendant } : null
  }, 6000, 'the leader and its detached stray')
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge live')
  // Credentials on disk exactly where a successful CLI would put them; the
  // leader then exits 0 on its own timer, the ordinary success shape.
  writeFakeCredential(mgrRoot)
  await until(() => !pidAlive(pids.leader), 5000, 'the leader exiting 0 on its own')
  assert.equal(pidAlive(pids.descendant), true, 'test sanity: the detached stray outlives its leader')
  const final = await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return ['complete', 'completed', 'failed', 'cancelled'].includes(status.state) ? status : null
  }, 8000, 'the round reaching its terminal state')
  assert.equal(final.state, 'complete', `the login completes normally (got '${final.state}')`)
  assert.equal(pidAlive(pids.descendant), true,
    `no-misfire: the detached stray (pid ${pids.descendant}) was killed by the login cleanup — a browser or helper the login does not own must never be scanned down or terminated; only the direct child and the managed POSIX group belong to the round`)
  await sweepMarkerPids(marker)
})

// ---------------------------------------------------------------------------
// T5 — identity-switch concurrency with a parked/failing save: every
// competing operation waits; a failed save never publishes complete; healing
// restores the entry point.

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

test('T5: profile remove issued during the parked invalidation save waits for the chain before deleting anything', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-t5rmwait-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const gate = parkedFirstSave()
  const route = `${base}@work`
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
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

  let removeResolved = false
  const removeP = rt.localAgentsEndpoint('local-agent-profile-remove', { route })
    .then(value => { removeResolved = true; return { value } }, error => { removeResolved = true; return { error } })
  await delay(300)
  assert.equal(rt.state.localAgents.profiles.some(profile => profile.id === 'work'), true,
    'T5: the profile was deleted while the previous round\u2019s invalidation was still unpersisted — remove raced the chain it must wait for')
  assert.equal(removeResolved, false, 'T5: profile remove resolved before the completion chain settled')

  gate.release()
  const outcome = await removeP
  assert.equal(outcome.error, undefined, `remove must not explode once the chain settles: ${outcome.error?.message}`)
  assert.equal(rt.state.localAgents.profiles.some(profile => profile.id === 'work'), false, 'once remove completes, the profile is gone')
})

test('T5: an injected save failure never publishes complete, and healing restores the entry point', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-t5savefail-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  let failSaves = true
  const saveImpl = async () => {
    if (failSaves) throw new Error('injected save failure')
  }
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  withProcessEnv(t, {
    CODEX_HOME: join(triggerDir, 'home'),
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  mkdirSync(join(triggerDir, 'home'), { recursive: true })
  const { rt } = setupHost(t, root, { saveImpl })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  const final = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return ['complete', 'completed', 'failed', 'cancelled'].includes(status?.state) ? status : null
  }, 12000, 'the round reaching its terminal state')
  assert.notEqual(final.state, 'complete', 'T5: a round whose cleanup never persisted must never read complete')
  assert.notEqual(final.state, 'completed', 'T5: internal success spelling neither')
  assert.equal(final.state, 'failed', `T5: the honest terminal for an unpersisted cleanup is failed (got '${final.state}')`)

  // Healing: saves succeed again. The documented recovery entry is the retry
  // of a login or logout — the next round must be able to start.
  failSaves = false
  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base }).catch(() => null)
  const recovered = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status !== null && ['waiting', 'starting'].includes(status?.state) ? status : null
  }, 12000, 'the retried login reaching its own live round')
  assert.ok(recovered, 'T5: the documented entry point recovers once the fault is gone')
})

test('T5: cancel and logout issued during the parked invalidation save both wait for the chain — a late event of the old run never pollutes the next round', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-t5cxlgt-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const gate = parkedFirstSave()
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  const codexHome = join(triggerDir, 'home')
  mkdirSync(codexHome, { recursive: true })
  withProcessEnv(t, {
    CODEX_HOME: codexHome,
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  const { rt } = setupHost(t, root, { saveImpl: gate.impl })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  await until(() => gate.entered > 0, 6000, 'the invalidation entering its parked save')

  let cancelResolved = false
  const cancelP = rt.localAgentsEndpoint('local-agent-login-cancel', { route: base })
    .then(value => { cancelResolved = true; return { value } }, error => { cancelResolved = true; return { error } })
  await delay(250)
  assert.equal(cancelResolved, false,
    'T5: cancel resolved while the round\u2019s invalidation was still unpersisted — it answered before the completion chain it must wait for')

  gate.release()
  const outcome = await cancelP
  assert.equal(outcome.error, undefined, `cancel must not explode once the chain settles: ${outcome.error?.message}`)
  const final = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
  assert.notEqual(final?.state, 'waiting', 'T5: after the cancel resolves, no live login remains')
  assert.notEqual(final?.state, 'starting', 'T5: after the cancel resolves, no live login remains')
})

// ---------------------------------------------------------------------------
// Hiro round-5 pins — four logic holes inside the simplified contract, none
// of them a revived process-tree proof. Each pins an invariant the business
// semantics of accounts cannot survive without:
//
//   H1  a configuration change mid-login invalidates the round: exit 0 must
//       never publish complete for a config that no longer exists, and the
//       signed-in verdict must never backfill into the NEW configuration.
//   H2  exit 0 means the credentials may already be written: the old-session
//       invalidation ALWAYS runs — probe false, a terminal state reached
//       first, or a racing cancel change the terminal spelling, never the
//       cleanup. Duplicated events repeat it never.
//   H3  a native fork that waited behind the identity gate must re-read its
//       source after the release: a source the invalidation cleared means
//       the old thread chain is gone, and the fork falls back to a fresh
//       session instead of resurrecting it into the NEW account.
//   H4  a profile mutation whose save fails never ends usable-but-diverged:
//       either the mutation is rolled back or the route stays barred — memory
//       and disk never tell different stories behind a released gate.

test('H1: a config change mid-login never completes — exit 0 fails honestly and nothing backfills into the new configuration', async (t) => {
  const childHolder = { child: undefined }
  const mutableEnv = { CODEX_HOME: join(mkdtempSync(join(tmpdir(), 'dsb-h1cfg-')), 'home') }
  mkdirSync(mutableEnv.CODEX_HOME, { recursive: true })
  const invalidations = []
  const { manager } = setupManager(t, 'codex', {
    invalidate: invalidations,
    spawnCommand: () => {
      const child = scriptedChild({ ignoresKill: true })
      childHolder.child = child
      return child
    },
    specEnv: mutableEnv,
  })
  const route = BASE.codex
  await manager.beginLogin(route)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(route))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  // The credentials a successful CLI would have written — the probe reads
  // exactly this directory through the spec env.
  writeFileSync(join(mutableEnv.CODEX_HOME, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))
  // The mutation lands while the round is in flight: the spec the exit will
  // be judged against is no longer the spec the round started with.
  mutableEnv.CODEX_FAKE_DRIFT = 'changed-mid-login'
  child.exit(0)
  const final = await until(async () => {
    const status = flatOf(await manager.loginStatus(route))
    return ['complete', 'completed', 'failed', 'cancelled'].includes(status.state) ? status : null
  }, 8000, 'the round reaching its terminal state')
  assert.notEqual(final.state, 'complete',
    `H1: exit 0 of a round whose configuration was replaced mid-flight must never publish complete — the probe answered about the OLD configuration (got '${final.state}')`)
  assert.notEqual(final.state, 'completed', 'H1: internal success spelling neither')
  // The old sessions still die — cleanup is not optional — but the signed-in
  // verdict belongs to the replaced configuration and must never be written
  // into the new one's state.
  await until(() => invalidations.length > 0, 4000, 'the invalidation still running')
  assert.equal(invalidations.some(entry => entry.outcome?.signedIn === true), false,
    'H1: a config-mismatched round backfilled signedIn=true — the new configuration inherited the old identity\u2019s verdict')
})

test('H2: probe=false contradicting exit 0 still runs the old-session invalidation before failing', async (t) => {
  const childHolder = { child: undefined }
  const invalidations = []
  const { manager } = setupManager(t, 'codex', {
    invalidate: invalidations,
    spawnCommand: () => {
      const child = scriptedChild()
      childHolder.child = child
      return child
    },
    // A definitive contradiction: signed-out where exit 0 claims success.
    specOverrides: (spec) => { spec.env.CODEX_HOME = join(mkdtempSync(join(tmpdir(), 'dsb-h2probe-')), 'home') },
  })
  // No credential file anywhere: the file probe answers a definitive false.
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  child.exit(0)
  const final = await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return ['complete', 'completed', 'failed', 'cancelled'].includes(status.state) ? status : null
  }, 8000, 'the round reaching its terminal state')
  assert.equal(final.state, 'failed', `H2: a contradicted exit 0 fails (got '${final.state}')`)
  assert.equal(invalidations.length > 0, true,
    'H2: probe=false skipped the old-session invalidation — exit 0 means the credentials may already be on disk, so the cleanup must run BEFORE the contradiction fails the round')
})

test('H2: a terminal state reached before close(0) never skips the invalidation — expired and racing-cancel shapes, duplicates settle once', async (t) => {
  const childHolder = { child: undefined }
  const invalidations = []
  const { manager } = setupManager(t, 'codex', {
    invalidate: invalidations,
    loginTimeoutMs: 700,
    spawnCommand: () => {
      const child = scriptedChild({ ignoresKill: true })
      childHolder.child = child
      return child
    },
  })
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  // Expiry first: the round is terminal BEFORE the exit arrives.
  const terminal = await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return ['expired', 'failed'].includes(status.state) ? status : null
  }, 8000, 'terminal state from the timeout')
  // Only now the CLI finishes what the kill could not stop in time — exit 0,
  // credentials possibly written. Whatever the terminal spelling, the old
  // sessions of this route must still die exactly once.
  child.exit(0)
  await delay(600)
  assert.equal(invalidations.length, 1,
    `H2: a late close(0) after '${terminal.state}' ran the invalidation ${invalidations.length} times — never skipped (the CLI may have written), never duplicated (events idempotent)`)
  child.emit('close', 0, null)
  child.exit(0)
  await delay(400)
  assert.equal(invalidations.length, 1,
    `H2: duplicated close events re-ran the invalidation (${invalidations.length} times) — the settlement happens exactly once`)
  const after = flatOf(await manager.loginStatus(BASE.codex))
  assert.notEqual(after.state, 'complete', 'H2: the late exit never flips the terminal state to success')
  assert.notEqual(after.state, 'completed', 'H2: internal success spelling neither')
})

test('H2: a cancel racing exit 0 still runs the invalidation — the cleanup is a security requirement, not a login outcome', async (t) => {
  const childHolder = { child: undefined }
  const invalidations = []
  const { manager } = setupManager(t, 'codex', {
    invalidate: invalidations,
    spawnCommand: () => {
      const child = scriptedChild({ ignoresKill: true })
      childHolder.child = child
      return child
    },
  })
  await manager.beginLogin(BASE.codex)
  const child = childHolder.child
  child.say(CODEX_CHALLENGE)
  await until(async () => {
    const status = flatOf(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' ? true : null
  }, 5000, 'challenge waiting')
  const cancelP = manager.cancelLogin(BASE.codex).then(
    value => ({ value }),
    error => ({ error }),
  )
  await until(() => invalidations.length === 0 && child.killed ? true : null, 4000, 'the cancel landing its kill')
  // The CLI exits 0 despite the kill — its final write may already be on
  // disk. The cancel suppresses the backfill, never the session cleanup.
  child.exit(0)
  await until(() => invalidations.length > 0, 5000, 'the invalidation running despite the cancel')
  const outcome = await cancelP
  const final = flatOf(await manager.loginStatus(BASE.codex))
  assert.notEqual(final.state, 'complete', 'H2: a cancelled round never reads complete')
  assert.notEqual(final.state, 'completed', 'H2: internal success spelling neither')
  assert.equal(invalidations.every(entry => entry.outcome?.signedIn !== true), true,
    'H2: a cancelled round must never backfill signedIn — the user asked it to never happen')
  assert.equal(outcome.error, undefined, `the cancel itself settles once the cleanup lands: ${outcome.error?.message}`)
})

test('H3: a native fork released from the identity gate must not resurrect a cleared source thread into the new account', async (t) => {
  // Production chain: manager close-chain hold IS adapter.gateRoute. While
  // the fork waits behind the gate, the invalidation wipes the source
  // session record — the thread chain belongs to the dead account. After the
  // release the fork must fall back, never fork the old cliSessionId into
  // the NEW account's engine.
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const root = mkdtempSync(join(tmpdir(), 'dsb-h3host-'))
  t.after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) })
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const { base, patch } = fakeCliSpec(root, 'codex')
  const originalEngine = ENGINES[base]
  ENGINES[base] = { ...ENGINES[base], ...patch }
  t.after(() => { ENGINES[base] = originalEngine })

  const forkCalls = []
  const records = {
    'sess-src': { route: base, cliSessionId: 'cli-OLD-thread', cwd: root, model: 'default' },
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, home },
    home,
    customAgents: () => [],
    profiles: () => [],
    findExecutable: candidate => candidate,
    spawnEngine: () => ({
      fork: async (cliSessionId) => {
        forkCalls.push(cliSessionId)
        return { cliSessionId: `fork-of-${cliSessionId}` }
      },
    }),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async () => root,
    probeCwd: () => root,
    toolsFor: () => [],
  })
  t.after(async () => { await adapter.dispose().catch(() => {}) })

  const release = adapter.gateRoute(base)
  // The fork enters while the gate is up: it reads the OLD source record,
  // then waits — exactly the window Hiro pinned.
  const forkP = adapter.forkSession('sess-src', 'sess-forked', {})
  await until(() => (adapter.routeGates.get(base) ?? []).length > 0, 3000, 'the gate being up')
  await delay(150)
  // The invalidation lands while the fork waits: the route's sessions are
  // wiped (clearRouteSessions semantics) — the old thread chain is dead.
  delete records['sess-src']
  release()
  const forked = await forkP.catch(() => 'error')
  assert.equal(forkCalls.includes('cli-OLD-thread'), false,
    `H3: the fork passed the OLD account's cliSessionId to the new engine — a thread chain of the dead identity resurrected into the fresh account (calls: ${JSON.stringify(forkCalls)})`)
  assert.notEqual(forked?.cliSessionId, 'fork-of-cli-OLD-thread',
    'H3: the fork returned the dead thread chain — it must fall back to a fresh session instead')
  assert.notEqual(records['sess-forked']?.cliSessionId, 'cli-OLD-thread',
    'H3: the forked record carries the dead thread chain')
})

test('H4: a profile update whose save fails never ends usable-but-diverged — rolled back or barred, never both mutated and open', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-h4upd-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  let failSave = true
  const { rt } = setupHost(t, root, {
    saveImpl: async () => { if (failSave) throw new Error('injected save failure') },
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const route = `${base}@work`
  const outcome = await rt.localAgentsEndpoint('local-agent-profile-update', { route, name: 'Renamed' }).then(
    value => ({ value }),
    error => ({ error }),
  )
  // Whatever the endpoint answers, memory must never diverge from disk behind
  // a released gate: either the mutation rolled back (memory still says the
  // original name) or the operation failed honestly AND the route does not
  // stand open for new sessions as if nothing happened.
  const entry = rt.state.localAgents.profiles.find(profile => profile.id === 'work')
  if (outcome.error === undefined) {
    assert.fail('H4: a profile update whose persistence failed answered success — memory mutated, disk unchanged, gate released: the next restart resurrects the old profile over live sessions')
  }
  // The honest failure leaves a coherent memory: either the mutation rolled
  // back entirely (the original name survives) or the route carries its
  // recovery evidence. What must never happen is the silent divergence —
  // memory renamed, disk original, gate open — already failed above.
  assert.equal(entry?.name, 'Work',
    `H4: the failed update left memory renamed to '${entry?.name}' while disk never persisted — memory and disk now diverge behind a released gate`)
})

test('H4: a profile remove whose save fails never leaves the profile half-deleted behind a released gate', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-h4rm-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  let failSave = true
  const { rt } = setupHost(t, root, {
    saveImpl: async () => { if (failSave) throw new Error('injected save failure') },
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const route = `${base}@work`
  const outcome = await rt.localAgentsEndpoint('local-agent-profile-remove', { route }).then(
    value => ({ value }),
    error => ({ error }),
  )
  const stillThere = rt.state.localAgents.profiles.some(profile => profile.id === 'work')
  if (outcome.error === undefined) {
    assert.fail('H4: a profile remove whose persistence failed answered success — the profile is gone in memory, present on disk, and the route reopened: the retirement never persisted')
  }
  // The honest failure leaves a coherent memory: with the save failed the
  // profile must still be there — otherwise memory and disk diverge and the
  // profile itself, the only recovery entry of this route, is gone while
  // every disk read still resurrects it.
  assert.equal(stillThere, true,
    'H4: with the save failed the profile must still be in memory — otherwise memory and disk diverge and the only recovery entry (the profile itself) is gone')
})

test('H4: a successful profile save releases the gates a failed login cleanup parked — mutation is a recovery path, never a permanent deadlock', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-h4rec-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  let failSaves = true
  const saveImpl = async () => { if (failSaves) throw new Error('injected save failure') }
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  withProcessEnv(t, {
    CODEX_HOME: join(triggerDir, 'home'),
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  mkdirSync(join(triggerDir, 'home'), { recursive: true })
  const { rt } = setupHost(t, root, {
    saveImpl,
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const route = `${base}@work`
  // Round one: the login completes its CLI side but the invalidation save
  // fails — the route gate is parked (T5 shape), the round honestly failed.
  await rt.localAgentsEndpoint('local-agent-login-begin', { route })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'failed' ? true : null
  }, 12000, 'the round failing honestly on the unpersisted cleanup')
  // Healing plus a successful mutation: the route must not stay barred
  // forever — a successful profile operation is one of the documented ways
  // the route's parked cleanup completes.
  failSaves = false
  const update = await rt.localAgentsEndpoint('local-agent-profile-update', { route, name: 'Healed' }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.equal(update.error, undefined, `H4: the recovery mutation must complete once saves heal: ${update.error?.message}`)
  // The decisive observation: new sessions on the route must be able to
  // proceed — a permanently parked gate would bar them forever. The login
  // begin is the observable stand-in for route usability here.
  const relogin = await rt.localAgentsEndpoint('local-agent-login-begin', { route }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.equal(relogin.error, undefined,
    `H4: after the healing mutation the route still refuses use — the parked gate became a permanent deadlock: ${relogin.error?.message}`)
  await rt.localAgentsEndpoint('local-agent-login-cancel', { route }).catch(() => {})
})

// Hiro round-5 H4-race: the endpoint must never persist the mutation first and
// heal second — a heal save failing after the mutation save succeeded used to
// roll memory back BEHIND the persisted disk and release the gate over the
// divergence. The contract: heal first (a heal that cannot persist aborts the
// mutation untouched), then mutate, then save exactly once. A failed mutation
// save rolls memory back to the HEALED baseline — which is what disk carries —
// never behind it. The save interceptor below arms deterministically: the
// first armed save passes, every armed save carrying the mutation after that
// fails. Under the old shape (mutation saves first, heal second) the passing
// first save IS the mutation and the failing second one the heal — Hiro's race
// itself. Under the contract shape the passing first save is the heal and the
// failing one the mutation's only save — the honest rollback. One rule, both
// readings, no timing anywhere.
function h4RaceSaveControl({ carriesMutation }) {
  const control = {
    failAll: true,
    armed: false,
    priorOk: false,
    attempts: [],
    successes: [],
  }
  const capture = agents => JSON.stringify({
    profiles: agents?.profiles ?? [],
    sessions: agents?.sessions ?? {},
    retiredProfiles: agents?.retiredProfiles ?? [],
  })
  const saveImpl = async function () {
    const agents = this?.state?.localAgents
    const serialized = capture(agents)
    const attempt = { serialized, mutated: carriesMutation(agents) }
    control.attempts.push(attempt)
    if (control.failAll) throw new Error('injected save failure')
    if (control.armed && control.priorOk && attempt.mutated) throw new Error('injected mutation-save failure')
    control.priorOk = true
    control.successes.push(attempt)
  }
  return { control, saveImpl, capture }
}

// Parks the route's gate exactly like the H4 recovery test: the login's CLI
// side completes, the invalidation save fails, the round fails honestly and
// the hold is parked. Returns the route once parked.
async function h4ParkRoute(rt, route, triggerDir) {
  await rt.localAgentsEndpoint('local-agent-login-begin', { route })
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'waiting' ? true : null
  }, 6000, 'challenge live')
  writeFileSync(join(triggerDir, 'codex-complete.trigger'), 'done')
  await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route }).catch(() => null))
    return status?.state === 'failed' ? true : null
  }, 12000, 'the round failing honestly on the unpersisted cleanup')
}

test('H4-race: a profile update never persists the mutation ahead of the heal — the failing save rolls back to the healed disk, never behind it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-h4race-upd-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const marker = 'Race-Renamed'
  const { control, saveImpl, capture } = h4RaceSaveControl({
    carriesMutation: agents => (agents?.profiles ?? []).some(profile => profile?.id === 'work' && profile?.name === marker),
  })
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  withProcessEnv(t, {
    CODEX_HOME: join(triggerDir, 'home'),
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  mkdirSync(join(triggerDir, 'home'), { recursive: true })
  const { rt } = setupHost(t, root, {
    saveImpl,
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const route = `${base}@work`
  const memory = () => capture(rt.state.localAgents)
  const lastSuccess = () => control.successes[control.successes.length - 1]?.serialized

  await h4ParkRoute(rt, route, triggerDir)

  // Phase A — the heal itself cannot persist: the mutation must never start.
  // The one save carrying the mutation is exactly what the old shape attempted
  // first; under the contract no such attempt exists while the heal fails.
  const beforeA = control.attempts.length
  const healedOut = await rt.localAgentsEndpoint('local-agent-profile-update', { route, name: marker }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.notEqual(healedOut.error, undefined,
    'H4-race/A: an update whose heal cannot persist answered success — the mutation was committed over an unsaved cleanup')
  const mutatingAttemptsA = control.attempts.slice(beforeA).filter(attempt => attempt.mutated).length
  assert.equal(mutatingAttemptsA, 0,
    'H4-race/A: a save carrying the mutation was attempted while the heal could not persist — the mutation precedes the heal, the exact ordering Hiro pinned')
  const entryA = rt.state.localAgents.profiles.find(profile => profile.id === 'work')
  assert.equal(entryA?.name, 'Work',
    `H4-race/A: the profile mutated to '${entryA?.name}' although the heal never persisted — the operation must abort before touching anything`)

  // Phase B — heal saves fine, the mutation's own single save fails: memory
  // must land exactly where the healed disk stands. In the old shape this same
  // interceptor fails the heal's save AFTER the mutation save succeeded — and
  // the rollback then resurrects what disk already dropped.
  control.failAll = false
  control.armed = true
  control.priorOk = false
  const raced = await rt.localAgentsEndpoint('local-agent-profile-update', { route, name: marker }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.notEqual(raced.error, undefined,
    'H4-race/B: an update whose final save failed answered success — memory would diverge from disk behind a released gate')
  assert.ok(control.successes.length > 0, 'H4-race/B: the heal never persisted — the race setup itself is broken')
  assert.equal(memory(), lastSuccess(),
    'H4-race/B: after the failed mutation save, memory no longer matches the persisted state — either the mutation stayed in memory or the rollback resurrected what the healed disk already dropped (memory renamed/disk diverged)')
  assert.equal(control.successes.some(attempt => attempt.mutated), false,
    'H4-race/B: a save carrying the mutation SUCCEEDED — the mutation reached disk although the operation failed')

  // Phase C — saves healthy: heal, mutate, persist once, route usable. The
  // healing outcome is the contract's recovery path, not a permanent deadlock.
  control.armed = false
  const healed = await rt.localAgentsEndpoint('local-agent-profile-update', { route, name: marker }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.equal(healed.error, undefined, `H4-race/C: the update must complete once saves are healthy: ${healed.error?.message}`)
  const entryC = rt.state.localAgents.profiles.find(profile => profile.id === 'work')
  assert.equal(entryC?.name, marker, 'H4-race/C: the successful update lost its mutation')
  assert.equal(memory(), lastSuccess(),
    'H4-race/C: after the successful update, memory and persisted state diverge')
  const relogin = await rt.localAgentsEndpoint('local-agent-login-begin', { route }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.equal(relogin.error, undefined,
    `H4-race/C: after the healed update the route still refuses use — the parked gate became a permanent deadlock: ${relogin.error?.message}`)
  await rt.localAgentsEndpoint('local-agent-login-cancel', { route }).catch(() => {})
})

test('H4-race: a profile remove never persists the removal ahead of the heal — the failing save rolls back to the healed disk, never behind it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-h4race-rm-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const { control, saveImpl, capture } = h4RaceSaveControl({
    carriesMutation: agents => !(agents?.profiles ?? []).some(profile => profile?.id === 'work'),
  })
  const triggerDir = join(root, 'triggers')
  mkdirSync(triggerDir, { recursive: true })
  withProcessEnv(t, {
    CODEX_HOME: join(triggerDir, 'home'),
    CODEX_FAKE_COMPLETE: join(triggerDir, 'codex-complete.trigger'),
  })
  mkdirSync(join(triggerDir, 'home'), { recursive: true })
  const { rt } = setupHost(t, root, {
    saveImpl,
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const route = `${base}@work`
  const memory = () => capture(rt.state.localAgents)
  const lastSuccess = () => control.successes[control.successes.length - 1]?.serialized

  await h4ParkRoute(rt, route, triggerDir)

  // Phase A — the heal cannot persist: the removal must never start, the
  // profile — this route's only recovery entry — stays exactly where it is.
  const beforeA = control.attempts.length
  const healedOut = await rt.localAgentsEndpoint('local-agent-profile-remove', { route }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.notEqual(healedOut.error, undefined,
    'H4-race/A: a removal whose heal cannot persist answered success — the profile is gone over an unsaved cleanup')
  const mutatingAttemptsA = control.attempts.slice(beforeA).filter(attempt => attempt.mutated).length
  assert.equal(mutatingAttemptsA, 0,
    'H4-race/A: a save carrying the removal was attempted while the heal could not persist — the mutation precedes the heal, the exact ordering Hiro pinned')
  assert.equal(rt.state.localAgents.profiles.some(profile => profile.id === 'work'), true,
    'H4-race/A: the profile left memory although the heal never persisted — the route lost its only recovery entry over an unsaved cleanup')

  // Phase B — heal saves fine, the removal's own single save fails: memory
  // must land exactly where the healed disk stands — the profile present, no
  // resurrected sessions, memory equal to the persisted state. In the old
  // shape the failing save is the heal's, AFTER the removal already persisted:
  // the rollback then reinserts the profile disk no longer carries.
  control.failAll = false
  control.armed = true
  control.priorOk = false
  const raced = await rt.localAgentsEndpoint('local-agent-profile-remove', { route }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.notEqual(raced.error, undefined,
    'H4-race/B: a removal whose final save failed answered success — memory would diverge from disk behind a released gate')
  assert.ok(control.successes.length > 0, 'H4-race/B: the heal never persisted — the race setup itself is broken')
  assert.equal(memory(), lastSuccess(),
    'H4-race/B: after the failed removal save, memory no longer matches the persisted state — either the removal stayed in memory or the rollback resurrected what the healed disk already dropped (profile present in memory, removed on disk)')
  assert.equal(control.successes.some(attempt => attempt.mutated), false,
    'H4-race/B: a save carrying the removal SUCCEEDED — the removal reached disk although the operation failed')

  // Phase C — saves healthy: the removal completes, the persisted state and
  // memory agree, and the removal itself is the route's final heal.
  control.armed = false
  const healed = await rt.localAgentsEndpoint('local-agent-profile-remove', { route }).then(
    value => ({ value }),
    error => ({ error }),
  )
  assert.equal(healed.error, undefined, `H4-race/C: the removal must complete once saves are healthy: ${healed.error?.message}`)
  assert.equal(rt.state.localAgents.profiles.some(profile => profile.id === 'work'), false,
    'H4-race/C: the successful removal left the profile in memory')
  assert.equal(memory(), lastSuccess(),
    'H4-race/C: after the successful removal, memory and persisted state diverge')
})
