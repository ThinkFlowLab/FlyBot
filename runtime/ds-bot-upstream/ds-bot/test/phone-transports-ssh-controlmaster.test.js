import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { SshTunnelBridge, buildSshCommands } from '../src/host/phone-transports.js'

function makeFakeChild({ streamStderr = false } = {}) {
  const child = new EventEmitter()
  child.stderr = streamStderr ? new PassThrough() : new EventEmitter()
  child.exitCode = null
  child.killed = false
  child.kill = (sig) => {
    child.killed = true
    child.exitCode = 0
    queueMicrotask(() => {
      child.emit('exit', 0, sig ?? 'SIGTERM')
      if (streamStderr) {
        child.stderr.end()
        child.emit('close', 0, sig ?? 'SIGTERM')
      }
    })
    return true
  }
  return child
}

function collectDashOOptions(args) {
  const options = new Map()
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--') break
    if (args[i] === '-o' && i + 1 < args.length) {
      const pair = args[i + 1]
      const eq = pair.indexOf('=')
      if (eq > 0) {
        options.set(pair.slice(0, eq).toLowerCase(), pair.slice(eq + 1))
      }
      i += 1
    }
  }
  return options
}

function parseSshGOutput(stdout) {
  const map = new Map()
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const sep = line.indexOf(' ')
    if (sep <= 0) continue
    const key = line.slice(0, sep).toLowerCase()
    const value = line.slice(sep + 1).trim()
    const list = map.get(key) ?? []
    list.push(value)
    map.set(key, list)
  }
  return map
}

function probeLocalSshG() {
  try {
    const stdout = execFileSync('ssh', ['-G', '-F', 'none', 'localhost'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    })
    const parsed = parseSshGOutput(stdout)
    return {
      available: parsed.has('hostname'),
      supportsForkAfterAuth: parsed.has('forkafterauthentication'),
    }
  } catch {
    return { available: false, supportsForkAfterAuth: false }
  }
}

test('SshTunnelBridge.buildArgs disables ControlMaster, ControlPath, ControlPersist, and ForkAfterAuthentication', () => {
  const bridge = new SshTunnelBridge({
    target: 'tunnel-alias',
    sshPort: 2222,
    identityFile: '~/.ssh/id_ed25519',
    remoteBind: '127.0.0.1',
    remotePort: 9001,
    localPort: 8789,
  })
  const args = bridge.buildArgs()
  const opts = collectDashOOptions(args)

  assert.equal(opts.get('controlmaster'), 'no')
  assert.equal(opts.get('controlpath'), 'none')
  assert.equal(opts.get('controlpersist'), 'no')
  assert.equal(opts.get('forkafterauthentication'), 'no')
  assert.equal(opts.get('batchmode'), 'yes')
  assert.equal(opts.get('exitonforwardfailure'), 'yes')

  // Must not clear our own -R forward or clobber the user's IgnoreUnknown config.
  assert.equal(opts.has('clearallforwardings'), false)
  assert.equal(opts.has('ignoreunknown'), false)

  const sepIdx = args.indexOf('--')
  assert.ok(sepIdx > 0)
  assert.equal(args[sepIdx + 1], 'tunnel-alias')
  assert.ok(args.indexOf('ControlMaster=no') < sepIdx)
  assert.ok(args.indexOf('ControlPath=none') < sepIdx)
  assert.ok(args.indexOf('ControlPersist=no') < sepIdx)
  assert.ok(args.indexOf('ForkAfterAuthentication=no') < sepIdx)

  const rIdx = args.indexOf('-R')
  assert.ok(rIdx >= 0 && rIdx < sepIdx)
  assert.equal(args[rIdx + 1], '127.0.0.1:9001:127.0.0.1:8789')
  assert.equal(args[args.indexOf('-p') + 1], '2222')
  assert.equal(args[args.indexOf('-i') + 1], '~/.ssh/id_ed25519')

  // Manual copyable command stays clean and unchanged for users managing their own ssh invocation.
  const manual = buildSshCommands({
    localPort: 8789,
    remoteBind: '127.0.0.1',
    remotePort: 9001,
    target: 'tunnel-alias',
  })
  assert.equal(manual.reverseForward, 'ssh -N -R 127.0.0.1:9001:127.0.0.1:8789 -- tunnel-alias')
})

test('SshTunnelBridge spawns managed ssh with multiplexing disabled across start -> stop -> start cycles', async (t) => {
  const spawned = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    remoteBind: '127.0.0.1',
    remotePort: 8787,
    localPort: 8789,
    readyGraceMs: 5_000,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeChild()
      spawned.push({ cmd, args, opts, child })
      return child
    },
  })
  t.after(() => bridge.stop())

  bridge.start()
  assert.equal(spawned.length, 1)
  const firstOpts = collectDashOOptions(spawned[0].args)
  assert.equal(firstOpts.get('controlmaster'), 'no')
  assert.equal(firstOpts.get('controlpath'), 'none')
  assert.equal(firstOpts.get('controlpersist'), 'no')
  assert.equal(firstOpts.get('forkafterauthentication'), 'no')

  spawned[0].child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:8787, connect 127.0.0.1:8789\n')
  assert.equal(bridge.status, 'online')

  await bridge.stop()
  assert.equal(spawned[0].child.killed, true)
  assert.equal(bridge.status, 'stopped')

  bridge.start()
  assert.equal(spawned.length, 2)
  const secondOpts = collectDashOOptions(spawned[1].args)
  assert.equal(secondOpts.get('controlmaster'), 'no')
  assert.equal(secondOpts.get('controlpath'), 'none')
  assert.equal(secondOpts.get('controlpersist'), 'no')
  assert.equal(secondOpts.get('forkafterauthentication'), 'no')
})

test('SshTunnelBridge verifies OpenSSH < 8.7 via isolated ssh -G probe, including late chunked stderr after exit', async (t) => {
  const spawned = []
  const statuses = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    remoteBind: '127.0.0.1',
    remotePort: 8787,
    localPort: 8789,
    readyGraceMs: 5_000,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args) => {
      const child = makeFakeChild({ streamStderr: true })
      spawned.push({ cmd, args, child })
      return child
    },
    onStatus: s => statuses.push(s),
  })
  t.after(() => bridge.stop())

  bridge.start()
  assert.equal(spawned.length, 1)
  assert.equal(collectDashOOptions(spawned[0].args).get('forkafterauthentication'), 'no')

  // Simulate Node's legal exit -> late chunked stderr -> close order on OpenSSH < 8.7.
  spawned[0].child.exitCode = 255
  spawned[0].child.emit('exit', 255, null)
  assert.equal(spawned.length, 1, 'must wait for stderr drain and close before deciding')
  assert.equal(bridge.status, 'connecting')

  spawned[0].child.stderr.write('command-line: line 0: Bad configuration ')
  spawned[0].child.stderr.end('option: forkafterauthentication\n')
  await new Promise(resolve => setImmediate(resolve))
  spawned[0].child.emit('close', 255, null)

  // Triggers isolated local `ssh -G -F none` probe on the same ssh executable.
  assert.equal(spawned.length, 2)
  assert.deepEqual(spawned[1].args, ['-G', '-F', 'none', '-o', 'ForkAfterAuthentication=no', 'localhost'])
  assert.deepEqual(statuses, ['connecting'])

  // Local probe confirms OpenSSH < 8.7 rejects ForkAfterAuthentication (also with exit -> late stderr -> close).
  spawned[1].child.exitCode = 255
  spawned[1].child.emit('exit', 255, null)
  spawned[1].child.stderr.write('command-line: line 0: Bad configuration ')
  spawned[1].child.stderr.end('option: forkafterauthentication\n')
  await new Promise(resolve => setImmediate(resolve))
  spawned[1].child.emit('close', 255, null)

  // Retries immediately without ForkAfterAuthentication, never flashing offline, while keeping Control* disabled.
  assert.equal(spawned.length, 3)
  assert.deepEqual(statuses, ['connecting'])
  const fallbackOpts = collectDashOOptions(spawned[2].args)
  assert.equal(fallbackOpts.has('forkafterauthentication'), false)
  assert.equal(fallbackOpts.get('controlmaster'), 'no')
  assert.equal(fallbackOpts.get('controlpath'), 'none')
  assert.equal(fallbackOpts.get('controlpersist'), 'no')

  spawned[2].child.stderr.write('debug1: remote forward success for: listen 127.0.0.1:8787, connect 127.0.0.1:8789\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bridge.status, 'online')
  assert.deepEqual(statuses, ['connecting', 'online'])

  // Subsequent stop -> start remembers the verified local ssh capability.
  await bridge.stop()
  bridge.start()
  assert.equal(spawned.length, 4)
  assert.equal(collectDashOOptions(spawned[3].args).has('forkafterauthentication'), false)
  assert.equal(collectDashOOptions(spawned[3].args).get('controlmaster'), 'no')
})

test('SshTunnelBridge never lets remote banners or proxy stderr disable ForkAfterAuthentication', async (t) => {
  const spawned = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    remoteBind: '127.0.0.1',
    remotePort: 8787,
    localPort: 8789,
    readyGraceMs: 5_000,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args) => {
      const child = makeFakeChild()
      spawned.push({ cmd, args, child })
      return child
    },
  })
  t.after(() => bridge.stop())

  // Case 1: Remote banner prints matching text before/after going online -> next start MUST keep ForkAfterAuthentication=no.
  bridge.start()
  assert.equal(spawned.length, 1)
  spawned[0].child.stderr.emit('data', 'Welcome! Bad configuration option: forkafterauthentication\n')
  spawned[0].child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:8787, connect 127.0.0.1:8789\n')
  assert.equal(bridge.status, 'online')

  await bridge.stop()
  bridge.start()
  assert.equal(spawned.length, 2)
  assert.equal(collectDashOOptions(spawned[1].args).get('forkafterauthentication'), 'no')

  // Case 2: Pre-online exit with spoofed proxy stderr, but isolated local `ssh -G -F none` probe succeeds (code 0).
  spawned[1].child.stderr.emit('data', 'proxy: Bad configuration option: forkafterauthentication\n')
  spawned[1].child.exitCode = 255
  spawned[1].child.emit('exit', 255, null)

  assert.equal(spawned.length, 3)
  assert.deepEqual(spawned[2].args, ['-G', '-F', 'none', '-o', 'ForkAfterAuthentication=no', 'localhost'])
  spawned[2].child.exitCode = 0
  spawned[2].child.emit('exit', 0, null)

  // Local ssh supports ForkAfterAuthentication -> must stay enabled and transition to offline (normal retry).
  assert.equal(spawned.length, 3)
  assert.equal(bridge.status, 'offline')
  assert.equal(collectDashOOptions(bridge.buildArgs()).get('forkafterauthentication'), 'no')

  await bridge.stop()
  bridge.start()
  assert.equal(spawned.length, 4)
  assert.equal(collectDashOOptions(spawned[3].args).get('forkafterauthentication'), 'no')
})

test('SshTunnelBridge bounds post-exit stderr wait when a descendant holds stderr open and ignores late online after signal exit', async (t) => {
  const spawned = []
  const statuses = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    readyGraceMs: 5_000,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args) => {
      const child = makeFakeChild({ streamStderr: true })
      spawned.push({ cmd, args, child })
      return child
    },
    onStatus: s => statuses.push(s),
  })
  t.after(() => bridge.stop())

  bridge.start()
  assert.equal(spawned.length, 1)

  // Process terminates by signal (`exitCode` remains null), while a ProxyCommand
  // descendant keeps stderr open so `close` never arrives.
  spawned[0].child.emit('exit', null, 'SIGTERM')

  // Late forward-success output after signal exit must never mark the dead child online.
  spawned[0].child.stderr.write('debug1: remote forward success for: listen 127.0.0.1:8787, connect 127.0.0.1:8789\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(bridge.status, 'online')
  assert.equal(statuses.includes('online'), false)

  // Bounded post-exit drain timer settles offline and schedules retry even without `close`.
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(bridge.status, 'offline')
  assert.equal(statuses.includes('online'), false)
  assert.ok(bridge.retryTimer !== null, 'must schedule reconnect retry')

  // Late close after timer settlement must be a no-op (no double settlement).
  spawned[0].child.stderr.end()
  spawned[0].child.emit('close', null, 'SIGTERM')
  assert.equal(bridge.status, 'offline')
})

test('SshTunnelBridge stale probe close cannot clear a newer probe timeout across stop -> start', async (t) => {
  const spawned = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    readyGraceMs: 5_000,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args) => {
      const child = makeFakeChild()
      // Let test control when the first probe emits close/exit manually.
      if (args[0] === '-G') {
        child.kill = () => { child.killed = true; return true }
      }
      spawned.push({ cmd, args, child })
      return child
    },
  })
  t.after(() => bridge.stop())

  bridge.start()
  spawned[0].child.stderr.emit('data', 'Bad configuration option: forkafterauthentication\n')
  spawned[0].child.exitCode = 255
  spawned[0].child.emit('exit', 255, null)
  assert.equal(spawned.length, 2)
  const staleProbe = spawned[1].child

  // Stop & start again before staleProbe emits close.
  await bridge.stop()
  bridge.start()
  assert.equal(spawned.length, 3)
  spawned[2].child.stderr.emit('data', 'Bad configuration option: forkafterauthentication\n')
  spawned[2].child.exitCode = 255
  spawned[2].child.emit('exit', 255, null)
  assert.equal(spawned.length, 4)
  const freshProbe = spawned[3].child

  // Stale probe closes late: must NOT cancel freshProbe's timeout or flip state.
  staleProbe.emit('close', 255, null)
  assert.equal(bridge.status, 'connecting')

  // Fresh probe stays hanging and must still time out cleanly (within ~2.5s) -> offline + retry.
  await new Promise(resolve => setTimeout(resolve, 2_300))
  assert.equal(freshProbe.killed, true)
  assert.equal(bridge.status, 'offline')
  assert.equal(collectDashOOptions(bridge.buildArgs()).get('forkafterauthentication'), 'no')
})

test('SshTunnelBridge does not drop ForkAfterAuthentication on unrelated SSH exit errors', async (t) => {
  const spawned = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    readyGraceMs: 5_000,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args) => {
      const child = makeFakeChild()
      spawned.push({ cmd, args, child })
      return child
    },
  })
  t.after(() => bridge.stop())

  bridge.start()
  assert.equal(spawned.length, 1)
  spawned[0].child.stderr.emit('data', 'Permission denied (publickey).\n')
  spawned[0].child.exitCode = 255
  spawned[0].child.emit('exit', 255, null)

  assert.equal(spawned.length, 1)
  assert.equal(bridge.status, 'offline')
  assert.equal(collectDashOOptions(bridge.buildArgs()).get('forkafterauthentication'), 'no')
})

test('real ssh -G verifies managed args override ~/.ssh/config multiplexing/forking while preserving user host config', (t) => {
  const probe = probeLocalSshG()
  if (!probe.available) {
    t.skip('ssh -G is not available on PATH in this environment')
    return
  }

  const dir = mkdtempSync(join(tmpdir(), 'dsb-ssh-cm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const forkConfigLine = probe.supportsForkAfterAuth ? '  ForkAfterAuthentication yes\n' : ''
  const configPath = join(dir, 'ssh_config')
  writeFileSync(
    configPath,
    [
      'IgnoreUnknown DsBotCustomConfigOption',
      '',
      'Host tunnel-alias',
      '  HostName 203.0.113.10',
      '  User alice',
      '  Port 2222',
      '  IdentityFile ~/.ssh/dsbot_custom_key',
      '  ProxyJump jumpbox.example.com',
      '  ControlMaster auto',
      '  ControlPath /tmp/dsb-test-cm-%C',
      '  ControlPersist yes',
      ...(forkConfigLine ? [forkConfigLine.trimEnd()] : []),
      '',
      'Host proxycmd-alias',
      '  HostName 203.0.113.11',
      '  User bob',
      '  ProxyCommand ssh -W %h:%p bastion.example.com',
      '  ControlMaster yes',
      '  ControlPath /tmp/dsb-test-pc-%C',
      '  ControlPersist 10m',
      ...(forkConfigLine ? [forkConfigLine.trimEnd()] : []),
      '',
      'Host ignoreunknown-alias',
      '  HostName 203.0.113.12',
      '  User carol',
      '  DsBotCustomConfigOption enabled',
      '  ControlMaster auto',
      '  ControlPath /tmp/dsb-test-iu-%C',
      '  ControlPersist yes',
      '',
      'Match all',
      '  ControlMaster autoask',
      '  ControlPath /tmp/dsb-test-match-%C',
      '  ControlPersist 600',
      ...(forkConfigLine ? [forkConfigLine.trimEnd()] : []),
      '',
    ].join('\n'),
  )

  // Baseline control check: without SshTunnelBridge's overrides (just `-N`), the config enables multiplexing & forking.
  const baselineOut = execFileSync('ssh', ['-G', '-F', configPath, '-N', '--', 'tunnel-alias'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  })
  const baseline = parseSshGOutput(baselineOut)
  assert.equal(baseline.get('controlmaster')?.[0], 'auto')
  assert.match(baseline.get('controlpath')?.[0] ?? '', /^\/tmp\/dsb-test-cm-/)
  assert.equal(baseline.get('controlpersist')?.[0], 'yes')
  if (probe.supportsForkAfterAuth) {
    assert.equal(baseline.get('forkafterauthentication')?.[0], 'yes')
  }

  // Managed SshTunnelBridge args override ControlMaster/ControlPath/ControlPersist/ForkAfterAuthentication
  // while preserving HostName, User, Port, ProxyJump, IdentityFile, and the -R reverse forward.
  const bridge = new SshTunnelBridge({
    target: 'tunnel-alias',
    remoteBind: '127.0.0.1',
    remotePort: 8787,
    localPort: 8789,
  })
  if (!probe.supportsForkAfterAuth) {
    bridge.disableForkOption = false
  }
  const managedOut = execFileSync('ssh', ['-G', '-F', configPath, ...bridge.buildArgs()], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  })
  const managed = parseSshGOutput(managedOut)

  assert.match(managed.get('controlmaster')?.[0] ?? '', /^(?:no|false)$/i)
  const resolvedControlPath = managed.get('controlpath')?.[0]
  assert.ok(
    resolvedControlPath === undefined || /^none$/i.test(resolvedControlPath),
    `expected ControlPath to be unset/none, got: ${resolvedControlPath}`,
  )
  assert.match(managed.get('controlpersist')?.[0] ?? '', /^(?:no|false)$/i)
  if (probe.supportsForkAfterAuth) {
    assert.match(managed.get('forkafterauthentication')?.[0] ?? '', /^(?:no|false)$/i)
  }

  assert.equal(managed.get('hostname')?.[0], '203.0.113.10')
  assert.equal(managed.get('user')?.[0], 'alice')
  assert.equal(managed.get('port')?.[0], '2222')
  assert.equal(managed.get('proxyjump')?.[0], 'jumpbox.example.com')
  assert.ok(
    (managed.get('identityfile') ?? []).some(entry => entry.endsWith('/.ssh/dsbot_custom_key')),
    `expected custom IdentityFile to be preserved, got: ${JSON.stringify(managed.get('identityfile'))}`,
  )
  assert.ok(
    (managed.get('remoteforward') ?? []).some(entry => entry.includes('8787') && entry.includes('8789')),
    `expected -R forward to be preserved, got: ${JSON.stringify(managed.get('remoteforward'))}`,
  )

  // Verify ProxyCommand is preserved while Control* / ForkAfterAuthentication are overridden.
  const proxyBridge = new SshTunnelBridge({
    target: 'proxycmd-alias',
    remoteBind: '127.0.0.1',
    remotePort: 8787,
    localPort: 8789,
  })
  if (!probe.supportsForkAfterAuth) {
    proxyBridge.disableForkOption = false
  }
  const proxyOut = execFileSync('ssh', ['-G', '-F', configPath, ...proxyBridge.buildArgs()], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  })
  const proxy = parseSshGOutput(proxyOut)
  assert.match(proxy.get('controlmaster')?.[0] ?? '', /^(?:no|false)$/i)
  assert.ok(proxy.get('controlpath') === undefined || /^none$/i.test(proxy.get('controlpath')[0]))
  assert.match(proxy.get('controlpersist')?.[0] ?? '', /^(?:no|false)$/i)
  if (probe.supportsForkAfterAuth) {
    assert.match(proxy.get('forkafterauthentication')?.[0] ?? '', /^(?:no|false)$/i)
  }
  assert.equal(proxy.get('user')?.[0], 'bob')
  assert.equal(proxy.get('proxycommand')?.[0], 'ssh -W %h:%p bastion.example.com')

  // Verify user's IgnoreUnknown in ~/.ssh/config is not broken by our managed CLI options.
  const ignoreBridge = new SshTunnelBridge({
    target: 'ignoreunknown-alias',
    remoteBind: '127.0.0.1',
    remotePort: 8787,
    localPort: 8789,
  })
  if (!probe.supportsForkAfterAuth) {
    ignoreBridge.disableForkOption = false
  }
  const ignoreOut = execFileSync('ssh', ['-G', '-F', configPath, ...ignoreBridge.buildArgs()], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  })
  const ignore = parseSshGOutput(ignoreOut)
  assert.equal(ignore.get('user')?.[0], 'carol')
  assert.match(ignore.get('controlmaster')?.[0] ?? '', /^(?:no|false)$/i)
  assert.ok(ignore.get('controlpath') === undefined || /^none$/i.test(ignore.get('controlpath')[0]))
  assert.match(ignore.get('controlpersist')?.[0] ?? '', /^(?:no|false)$/i)
})
