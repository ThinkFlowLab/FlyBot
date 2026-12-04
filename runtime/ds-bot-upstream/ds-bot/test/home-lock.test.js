import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { homeLock, pidAlive, processStartDefault, procStatStart, psLstart } from '../src/host/home-lock.js'
import { fakeContext } from './fake-ctx.js'

const tempHome = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-lock-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}

test('the first host takes the lock and a second live host only reads', (t) => {
  const path = join(tempHome(t), 'state.lock')
  const first = homeLock(path, { pid: 101, isAlive: () => true })
  const second = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => { first.release(); second.release() })
  assert.equal(first.claim(), undefined)
  assert.equal(first.owns(), true)
  assert.equal(second.claim().pid, 101)
  assert.equal(second.owns(), false)
  first.release()
  assert.equal(existsSync(path), false)
  assert.equal(second.claim(), undefined)
  assert.equal(second.owns(), true)
})

test('a lock whose same-host process has exited is taken over', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'gone' }))
  const dead = homeLock(path, { pid: 202, isAlive: () => false })
  t.after(() => dead.release())
  assert.equal(dead.claim(), undefined)
  assert.equal(dead.owns(), true)
  dead.release()
})

test('a same-host lock without a fresh heartbeat is taken over even while its pid lives', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'old' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  // A crashed holder's pid may be reused by an unrelated process; the stopped heartbeat,
  // not the pid, says the holder is gone.
  const late = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => late.release())
  assert.equal(late.claim(), undefined)
  assert.equal(late.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, 202)
})

test('a fresh same-host lock stays live while its process is alive', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'live' }))
  const late = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => late.release())
  assert.equal(late.claim().token, 'live')
  assert.equal(late.owns(), false)
})

test('an old lock from another host is taken over', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: 'elsewhere', token: 'far' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const near = homeLock(path, { pid: 202, isAlive: () => false })
  t.after(() => near.release())
  assert.equal(near.claim(), undefined)
  assert.equal(near.owns(), true)
})

test('a stale-lock recheck does not delete a new owner token', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'stale' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const originalRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = (file, ...args) => {
    const contents = originalRead(file, ...args)
    if (file === path && ++reads === 3) {
      writeFileSync(path, JSON.stringify({ pid: 303, host: hostname(), token: 'new-owner' }))
      return originalRead(file, ...args)
    }
    return contents
  }
  syncBuiltinESMExports()
  const late = homeLock(path, { pid: 202, isAlive: pid => pid === 303 })
  t.after(() => {
    late.release()
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  })
  assert.equal(late.claim().token, 'new-owner')
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'new-owner')
})

test('a holder that finds another token in the file knows it lost the lock', (t) => {
  const path = join(tempHome(t), 'state.lock')
  const lock = homeLock(path, { pid: 101 })
  t.after(() => lock.release())
  assert.equal(lock.claim(), undefined)
  writeFileSync(path, JSON.stringify({ pid: 303, host: hostname(), token: 'other' }))
  assert.equal(lock.owns(), false)
  lock.release()
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'other')
})

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 7,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', lab: 'deepseek', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

let rt
function start(t, home) {
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  call.ctx = ctx
  return call
}

test('while another dsh holds the team, the channel reads it, refuses changes, then takes over', async (t) => {
  const home = tempHome(t)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  // The test runner's parent process: alive, on this host, and not this process.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const call = start(t, home)

  const view = (await call('state', {})).value
  assert.deepEqual(view.bots.map(bot => bot.name), ['Chief'])
  assert.match(view.readOnly, new RegExp(`open in another dsh \\(Web or Desktop, pid ${process.ppid} on `))
  const refused = await call('set-prefs', { theme: 'dark' })
  assert.equal(refused.error.code, 'bot/read-only')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).prefs, undefined)

  // The other host saves a change: the reading host follows the file.
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, revision: 8, prefs: { theme: 'light' } }))
  const followed = (await call('state', {})).value
  assert.equal(followed.revision, 8)
  assert.equal(followed.prefs.theme, 'light')

  // The other host exits: the next request takes over and saves.
  rmSync(join(home, 'state.lock'))
  assert.equal((await call('set-prefs', { theme: 'dark' })).ok, true)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.prefs.theme, 'dark')
  assert.equal(saved.revision, 9)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.lock'), 'utf8')).pid, process.pid)
  assert.equal((await call('state', {})).value.readOnly, null)
})

test('a reading host follows the other host\'s keys, never writes them, and keeps them after taking over', async (t) => {
  const home = tempHome(t)
  const secretsPath = join(home, 'secrets.json')
  const key = (name, value) => ({ name, value, purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 })
  const writeKeys = (keys, revision) => {
    writeFileSync(secretsPath, JSON.stringify({ version: 1, secrets: keys }))
    writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, revision }))
  }
  writeKeys([key('FIRST_KEY', 'first-value-1')], 7)
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const call = start(t, home)
  const names = async () => (await call('state', {})).value.secrets.map(secret => secret.name)

  assert.deepEqual(await names(), ['FIRST_KEY'])
  assert.equal((await call('secret-set', { name: 'MINE', value: 'mine-value-1' })).error.code, 'bot/read-only')
  const asked = await rt.teamTools.find(d => d.name === 'request_secret').execute({ name: 'MINE', purpose: 'x' }, { agent: { id: 'm1' } })
  assert.match(asked, /^No card can be shown now\. The Bot team in .* is open in another dsh/)
  assert.deepEqual((await call('state', {})).value.secretRequests, {})

  // The other host saves a second key; this one follows instead of keeping its first copy.
  writeKeys([key('FIRST_KEY', 'first-value-1'), key('SECOND_KEY', 'second-value-2')], 8)
  assert.deepEqual(await names(), ['FIRST_KEY', 'SECOND_KEY'])

  // After taking over, a new key joins both instead of replacing the file with an old copy.
  writeKeys([key('FIRST_KEY', 'first-value-1'), key('SECOND_KEY', 'second-value-2'), key('THIRD_KEY', 'third-value-3')], 9)
  rmSync(join(home, 'state.lock'))
  assert.equal((await call('secret-set', { name: 'MINE', value: 'mine-value-1' })).ok, true)
  const saved = JSON.parse(readFileSync(secretsPath, 'utf8')).secrets.map(secret => secret.name).sort()
  assert.deepEqual(saved, ['FIRST_KEY', 'MINE', 'SECOND_KEY', 'THIRD_KEY'])
})

test('a claimed lock records the kernel identity of its process', (t) => {
  const home = tempHome(t)
  const path = join(home, 'state.lock')
  const lock = homeLock(path, { pid: 202, processStart: (platform, target) => target === 202 ? 'start-of-202' : undefined })
  t.after(() => lock.release())
  assert.equal(lock.claim(), undefined)
  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(written.pidStart, 'start-of-202')
})

test('a stalled same-host holder keeps its lock when the process identity matches', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'stalled', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => target === 101 ? 'start-of-101' : undefined })
  t.after(() => probe.release())
  const holder = probe.claim()
  assert.equal(holder?.token, 'stalled', 'the stalled but alive holder must keep the lock')
  assert.equal(probe.owns(), false)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'stalled')
})

test('a same-host lock whose pid was reused is taken over when the identity differs', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'crashed', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => target === 101 ? 'start-of-the-reuser' : undefined })
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined, 'pid reuse means the original holder is dead')
  assert.equal(probe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, 202)
})

test('a stale same-host lock whose identity cannot be read keeps its live pid safe', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'opaque', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  // The pid is alive but nothing answers its identity — a machine so loaded that ps or
  // PowerShell times out, restricted permissions. An unreadable identity is no evidence
  // of death, so the probe stays conservative and never takes the lock from a live pid;
  // once the pid truly dies, the aliveness check frees the lock without deadlock.
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: () => undefined })
  t.after(() => probe.release())
  assert.equal(probe.claim()?.token, 'opaque')
  assert.equal(probe.owns(), false)
})

test('a stale same-host lock held by a confirmed exited zombie is taken over immediately', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'zombie', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  // kill(pid, 0) still succeeds on an unreaped zombie, so isAlive returns true, but the
  // OS probe returns null (confirmed exited) rather than undefined (unreadable).
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => target === 101 ? null : 'start-of-202' })
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined, 'an exited zombie must not block takeover')
  assert.equal(probe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, 202)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pidStart, 'start-of-202')
})

test('non-positive pids are never treated as live and a holder exiting mid-probe frees its lock', (t) => {
  assert.equal(pidAlive(0), false)
  assert.equal(pidAlive(-1), false)
  assert.equal(pidAlive(1.5), false)
  assert.equal(processStartDefault(process.platform, 0), undefined)
  assert.equal(processStartDefault(process.platform, -1), undefined)

  // A malformed lock with pid 0 and pidStart must never deadlock via kill(0, 0).
  const malformed = join(tempHome(t), 'state.lock')
  writeFileSync(malformed, JSON.stringify({ pid: 0, host: hostname(), token: 'bad', pidStart: 'x' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(malformed, old, old)
  const recovery = homeLock(malformed, { pid: 202, processStart: () => undefined })
  t.after(() => recovery.release())
  assert.equal(recovery.claim(), undefined)
  assert.equal(recovery.owns(), true)

  // If the holder exits right after the initial isAlive check and before processStart
  // answers, rechecking isAlive when processStart returns undefined frees the lock at once.
  const race = join(tempHome(t), 'state.lock')
  writeFileSync(race, JSON.stringify({ pid: 101, host: hostname(), token: 'exiting', pidStart: 'start-of-101' }))
  utimesSync(race, old, old)
  let checks = 0
  const racer = homeLock(race, {
    pid: 202,
    isAlive: () => ++checks === 1,
    processStart: () => undefined,
  })
  t.after(() => racer.release())
  assert.equal(racer.claim(), undefined)
  assert.equal(racer.owns(), true)
})

test('the holder identity is probed only for stale locks, never on the fresh path', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'fresh', pidStart: 'start-of-101' }))
  const probes = []
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => { probes.push(target) } })
  t.after(() => probe.release())
  assert.equal(probe.claim().token, 'fresh')
  assert.deepEqual(probes.filter(target => target === 101), [], 'a fresh heartbeat must not pay for a process probe')
})

test('procStatStart reads the start time around any command in parentheses and flags zombies as exited', () => {
  // Fields after the last ')': state ppid pgrp session tty_nr tpgid flags minflt cminflt
  // majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
  const tail = ' S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 19 20'
  assert.equal(procStatStart(`101 (node)${tail}`, 101), '424242')
  assert.equal(procStatStart(`101 (DS Bot (v2))${tail}`, 101), '424242', 'spaces and parentheses in comm')
  assert.equal(procStatStart(`101 ((weird) comm)${tail}`, 101), '424242')
  assert.equal(procStatStart(`101 (node)${tail.replace(' S ', ' Z ')}`, 101), null, 'a Linux zombie is confirmed exited')
  assert.equal(procStatStart(`101 (node)${tail.replace(' S ', ' X ')}`, 101), null, 'a Linux dead task is confirmed exited')
  assert.equal(procStatStart(`101 (node)${tail}`, 102), undefined, 'a stat of another pid')
  assert.equal(procStatStart(`101 (node${tail}`, 101), undefined, 'no closing parenthesis at all')
  assert.equal(procStatStart('not a stat', 101), undefined)
  assert.equal(procStatStart(undefined, 101), undefined)
  const missing = ' S 1 2 3'
  assert.equal(procStatStart(`101 (node)${missing}`, 101), undefined, 'a truncated stat')
  assert.equal(procStatStart(`101 (node) Z 1 2 3`, 101), undefined, 'a truncated zombie stat stays malformed')
})

test('psLstart keeps the start time of a live process, flags zombies as exited, and drops empty answers', () => {
  assert.equal(psLstart('Ss+  Wed Dec  3 10:20:30 2025    \n'), 'Wed Dec  3 10:20:30 2025')
  assert.equal(psLstart('R    Wed Dec  3 10:20:30 2025\n'), 'Wed Dec  3 10:20:30 2025')
  assert.equal(psLstart('Z+   Wed Dec  3 10:20:30 2025    \n'), null, 'an unreaped macOS zombie is confirmed exited')
  assert.equal(psLstart('Z    Wed Dec  3 10:20:30 2025\n'), null)
  assert.equal(psLstart('\n'), undefined, 'a dead pid prints nothing')
  assert.equal(psLstart('   '), undefined)
  assert.equal(psLstart('Ss+\n'), undefined)
})

// A scripted stand-in for child_process.execFileSync: steps are strings it answers as
// stdout or Errors it throws, in call order, with every call recorded. app/test/import.test.mjs
// drives the mirrored probe in app/src/import.mjs through the same cases and asserts parity.
function fakeExecFile(steps) {
  const calls = []
  const execFile = (file, args, options) => {
    calls.push({ file, args, options })
    const step = steps[calls.length - 1]
    if (step instanceof Error) throw step
    if (typeof step === 'string') return step
    throw Object.assign(new Error(`spawnSync ${file} ENOENT`), { code: 'ENOENT' })
  }
  return { calls, execFile }
}

// #2706: on a loaded Windows CI runner the first PowerShell cold-starts the CLR and easily
// takes longer than a heartbeat-sized timeout, so the probe must carry a real cold-start
// budget and trim what startup work it can (-NoLogo, -NoProfile). Because these probes
// decide nothing but the rare lock claim, import check and stale-lock takeover — never a
// heartbeat — the budget can be generous without costing anything.
test('the Windows probe runs PowerShell without a profile or logo and with a cold-start timeout budget', (t) => {
  const saved = process.env.SystemRoot
  process.env.SystemRoot = 'C:\\Windows'
  t.after(() => {
    if (saved === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = saved
  })
  const { calls, execFile } = fakeExecFile(['133820577300000000\n'])
  assert.equal(processStartDefault('win32', 101, { execFile }), 'win:133820577300000000')
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'the absolute shell under SystemRoot goes first')
  assert.deepEqual(call.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
  assert.match(call.args[4], /Get-Process -Id 101/u)
  assert.equal(call.options.timeout >= 10_000, true, `a cold-starting PowerShell needs a generous budget, got ${call.options.timeout}`)
  assert.equal(call.options.windowsHide, true)
  assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore'])
})

test('the Windows probe maps the shell answer onto the process identity tri-state', (t) => {
  const saved = process.env.SystemRoot
  delete process.env.SystemRoot
  t.after(() => {
    if (saved === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = saved
  })
  for (const [stdout, expected, label] of [
    ['EXITED\n', null, 'an exited process is confirmed dead'],
    ['DENIED\n', null, 'a foreign elevated service is treated as dead'],
    ['133820577300000000\n', 'win:133820577300000000', 'a numeric filetime is the identity'],
    ['  133820577300000000\r\n  ', 'win:133820577300000000', 'surrounding whitespace is trimmed'],
    ['\n', undefined, 'an empty answer cannot be an identity'],
    ['   \n', undefined, 'a blank answer cannot be an identity'],
    ['not-a-filetime\n', undefined, 'a non-numeric answer cannot be an identity'],
    ['12x3\n', undefined, 'a partially numeric answer cannot be an identity'],
  ]) {
    const { calls, execFile } = fakeExecFile([stdout])
    assert.equal(processStartDefault('win32', 101, { execFile }), expected, label)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].file, 'powershell.exe', 'without SystemRoot the bare shell is the only candidate')
  }
})

test('a timed-out or killed Windows probe fails closed and never retries the bare shell', (t) => {
  const saved = process.env.SystemRoot
  process.env.SystemRoot = 'C:\\Windows'
  t.after(() => {
    if (saved === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = saved
  })
  for (const [makeError, label] of [
    [() => Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' }), 'an ETIMEDOUT timeout'],
    [() => Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), 'a probe killed on its timeout without a code'],
    [() => Object.assign(new Error('exit 1'), { status: 1 }), 'a non-zero exit'],
  ]) {
    // The second step must never be consumed: the bare shell is the fallback for a
    // missing shell only, and retrying a probe that answered badly or timed out would
    // only double the stall without telling anything new.
    const { calls, execFile } = fakeExecFile([makeError(), '133820577300000000\n'])
    assert.equal(processStartDefault('win32', 101, { execFile }), undefined, `${label} fails closed, never confirms death`)
    assert.equal(calls.length, 1, `${label} must not retry the bare shell`)
  }
})

test('a missing absolute PowerShell falls back to the bare shell exactly once', (t) => {
  const saved = process.env.SystemRoot
  process.env.SystemRoot = 'C:\\Windows'
  t.after(() => {
    if (saved === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = saved
  })
  const enoent = () => Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' })
  {
    const { calls, execFile } = fakeExecFile([enoent(), '133820577300000000\n'])
    assert.equal(processStartDefault('win32', 101, { execFile }), 'win:133820577300000000')
    assert.deepEqual(calls.map(call => call.file), [
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      'powershell.exe',
    ], 'the bare shell answers after the absolute one is missing')
  }
  {
    const { calls, execFile } = fakeExecFile([enoent(), enoent(), '133820577300000000\n'])
    assert.equal(processStartDefault('win32', 101, { execFile }), undefined, 'a missing bare shell fails closed')
    assert.equal(calls.length, 2, 'the fallback itself is never retried')
  }
  {
    // ENOENT from the bare shell while SystemRoot is set still ends the probe.
    const { calls, execFile } = fakeExecFile(['133820577300000000\n', enoent()])
    assert.equal(processStartDefault('win32', 101, { execFile }), 'win:133820577300000000')
    assert.equal(calls.length, 1, 'a working first probe never pays for the fallback')
  }
})

test('the Windows probe never spawns a shell for a malformed pid', () => {
  const { calls, execFile } = fakeExecFile(['133820577300000000\n'])
  for (const pid of [0, -1, 1.5, NaN]) {
    assert.equal(processStartDefault('win32', pid, { execFile }), undefined)
  }
  assert.deepEqual(calls, [])
})

test('the macOS probe pins UTC, waits a loaded-runner budget and fails closed on timeout', () => {
  {
    const { calls, execFile } = fakeExecFile(['Ss+  Wed Dec  3 10:20:30 2025\n'])
    assert.equal(processStartDefault('darwin', 101, { execFile }), 'Wed Dec  3 10:20:30 2025')
    assert.equal(calls.length, 1)
    const [call] = calls
    assert.equal(call.file, 'ps')
    assert.deepEqual(call.args, ['-o', 'state=,lstart=', '-p', '101'])
    assert.equal(call.options.timeout >= 3000, true, `ps on a loaded runner needs more than a heartbeat, got ${call.options.timeout}`)
    assert.equal(call.options.env.LC_ALL, 'C')
    assert.equal(call.options.env.TZ, 'UTC0', 'the identity must not depend on the machine timezone')
  }
  for (const step of [
    Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' }),
    '\n',
  ]) {
    const { calls, execFile } = fakeExecFile([step, 'Ss  Wed Dec  3 10:20:30 2025\n'])
    assert.equal(processStartDefault('darwin', 101, { execFile }), undefined, 'a timed-out or empty ps fails closed')
    assert.equal(calls.length, 1, 'ps is never retried')
  }
})

// A process identity must not depend on the machine's timezone: a user crossing timezones,
// or a DST jump, would otherwise print a different string for the very same process, and a
// live holder would be misread as a reused pid. Only macOS' ps output is timezone-shaped at
// all, but the rule is checked on every platform.
test('a process identity reads the same whatever timezone the machine is in', (t) => {
  const saved = process.env.TZ
  const identity = (zone) => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
    return processStartDefault(process.platform, process.pid)
  }
  t.after(() => {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  })
  const baseline = identity('UTC')
  assert.equal(typeof baseline, 'string')
  assert.equal(identity('America/Los_Angeles'), baseline)
  assert.equal(identity('Asia/Shanghai'), baseline)
  assert.equal(identity(undefined), baseline)
})

// A quit can end the process without the plugin's cleanup (a shutdown timeout, a
// handler that calls exit). The lock must still go with this process — and only
// while the file is still this host's.
const lockModule = new URL('../src/host/home-lock.js', import.meta.url).href
const runChild = code => new Promise((resolve, reject) => {
  execFile(process.execPath, ['--input-type=module', '-e', code], (error, stdout, stderr) => {
    if (error === null) resolve({ stdout, stderr })
    else reject(Object.assign(error, { stderr }))
  })
})

// The child claim and the stale-lock probe each pay one process-identity fork; on Windows
// that fork is a cold-starting PowerShell, so the wait budget must cover it.
function awaitOutput(child, stderr, ms = 30_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`the child produced no output within ${ms}ms: ${stderr()}`)), ms)
    child.stdout.once('data', () => { clearTimeout(timeout); resolve() })
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(`the child exited before claiming: ${stderr()}`)) })
  })
}

// #2549: a real child process takes the lock, then stops its event loop the way heavy load or
// a sleeping machine does, and the lock's mtime is set back two minutes. A second homeLock must
// refuse the takeover — the child is alive, only stalled — and once the child is killed, the same
// second homeLock must take over immediately, without waiting out the stale window. On Windows
// the refusal rests on the kernel start time PowerShell reports; the pid of the killed child is
// not going to be reused by the very machine the probe runs on during the test.
test('a live but stalled holder keeps the lock against a real probe, and its death frees it', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.stdout.write('held')
    // Stop the event loop the way an overloaded or freshly woken machine does: the
    // heartbeat timer never fires again, but the process is alive.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { child.kill('SIGKILL') })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  await awaitOutput(child, () => stderr)
  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(written.pid, child.pid)
  assert.equal(typeof written.pidStart, 'string', 'the real claim records the process identity')

  // Two minutes without a heartbeat: the heartbeat-only rule would take over here.
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path)
  t.after(() => probe.release())
  const holder = probe.claim()
  assert.equal(holder?.pid, child.pid, 'a stalled but alive holder must keep the lock')
  assert.equal(probe.owns(), false)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, child.pid, 'the lock file is untouched')

  // SIGKILL skips every exit handler: the lock file stays, as after a real crash.
  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  assert.equal(probe.claim(), undefined, 'the dead holder frees the lock at once')
  assert.equal(probe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, process.pid)
})

// The takeover half on its own: a pid that dies before the probe even looks must free the
// lock without waiting out the stale window.
test('a killed holder frees the lock at once, without waiting out the stale window', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.stdout.write('held')
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { child.kill('SIGKILL') })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  await awaitOutput(child, () => stderr)
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  const probe = homeLock(path)
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined, 'a dead pid must not hold the lock for the whole stale window')
  assert.equal(probe.owns(), true)
})

// A POSIX holder killed without cleanup whose parent has not reaped it yet stays in the
// process table as a zombie: kill(pid, 0) still succeeds and its start time is unchanged,
// so stale-lock takeover must see the exited state and free the lock immediately.
test('an exited holder that remains unreaped as a zombie frees its stale lock', { skip: process.platform === 'win32' }, async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const grandchild = `
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.stdout.write('held')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  `
  // The parent kills the grandchild with SIGKILL (skipping exit cleanup) and immediately
  // blocks its own event loop before libuv can call waitpid, holding the grandchild as a
  // real unreaped zombie until the test kills the parent.
  const parent = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { writeSync } from 'node:fs'
    const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stderr.pipe(process.stderr)
    child.stdout.once('data', () => {
      process.kill(child.pid, 'SIGKILL')
      writeSync(1, String(child.pid))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    })
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  let zombiePid
  t.after(async () => {
    parent.kill('SIGKILL')
    if (zombiePid !== undefined) {
      try { process.kill(zombiePid, 'SIGKILL') } catch {}
    }
    if (parent.exitCode === null && parent.signalCode === null) {
      await new Promise(resolve => parent.once('exit', resolve))
    }
  })
  let stderr = ''
  parent.stderr.on('data', chunk => { stderr += chunk })
  const pidText = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`the parent produced no zombie pid: ${stderr}`)), 15_000)
    parent.stdout.once('data', (chunk) => { clearTimeout(timeout); resolve(chunk.toString('utf8').trim()) })
    parent.once('exit', () => { clearTimeout(timeout); reject(new Error(`the parent exited early: ${stderr}`)) })
  })
  zombiePid = Number(pidText)
  assert.ok(Number.isSafeInteger(zombiePid) && zombiePid > 0)

  // Wait briefly for the kernel to finish transitioning the SIGKILLed grandchild to Z.
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline && processStartDefault(process.platform, zombiePid) !== null) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(pidAlive(zombiePid), true, 'the unreaped zombie still passes kill(pid, 0)')
  assert.equal(processStartDefault(process.platform, zombiePid), null, 'the kernel probe reports confirmed exit for the zombie')

  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(written.pid, zombiePid)
  assert.equal(typeof written.pidStart, 'string')
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)

  const probe = homeLock(path)
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined, 'an unreaped zombie must not block stale-lock takeover')
  assert.equal(probe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, process.pid)
})

test('a host that exits without its cleanup leaves no lock behind', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  await runChild(`
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.exit(0)
  `)
  assert.equal(existsSync(path), false)
})

test('a host that lost the lock does not delete the new holder\'s file on exit', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const theirs = JSON.stringify({ pid: 4242, host: 'other-host', token: 'theirs', since: Date.now() })
  await runChild(`
    import { writeFileSync } from 'node:fs'
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(theirs)})
    process.exit(0)
  `)
  assert.equal(readFileSync(path, 'utf8'), theirs)
})
