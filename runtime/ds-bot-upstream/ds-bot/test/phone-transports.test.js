import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  parsePairingUri,
  randomToken,
} from '../link.js'
import {
  SshTunnelBridge,
  TailscaleServeBridge,
  buildSshCommands,
  isTailscaleIp,
  normalizeWsServerUrl,
  probeSsh,
  probeTailscale,
  testRelayServer,
  validateIdentityFile,
  validateSshTarget,
} from '../src/host/phone-transports.js'
import { install as installPhone, remoteState } from '../src/host/phone.js'
import { fakeContext } from './fake-ctx.js'
import { makeFakeTailscale, rejectServeWrites, serveCallsOnly, timeoutAfterServeWrites } from './fake-tailscale.js'

function makeFakeChild() {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.killed = false
  child.kill = (sig) => {
    child.killed = true
    child.exitCode = 0
    queueMicrotask(() => child.emit('exit', 0, sig ?? 'SIGTERM'))
    return true
  }
  return child
}

async function until(read, check) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out')
}

function connectPhone(offer, hello, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(offer.server, {
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: token,
    targetDeviceId: offer.hostDeviceId,
  })
  const secure = new SecureTransport(relay, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, {
    hello,
    handshakeTimeoutMs: 3_000,
  })
  return new RpcClient(secure, 5_000)
}

test('isTailscaleIp, normalizeWsServerUrl, and SSH validators enforce strict bounds', () => {
  assert.equal(isTailscaleIp('100.64.0.1'), true)
  assert.equal(isTailscaleIp('100.100.100.100'), true)
  assert.equal(isTailscaleIp('100.127.255.254'), true)
  assert.equal(isTailscaleIp('100.63.255.255'), false)
  assert.equal(isTailscaleIp('100.128.0.1'), false)
  assert.equal(isTailscaleIp('192.168.1.10'), false)
  assert.equal(isTailscaleIp('not-an-ip'), false)

  assert.equal(normalizeWsServerUrl('wss://relay.example.com'), 'wss://relay.example.com/v1/link')
  assert.equal(normalizeWsServerUrl('wss://relay.example.com/custom'), 'wss://relay.example.com/custom')
  assert.throws(() => normalizeWsServerUrl('https://relay.example.com'), /ws:\/\/ or wss:\/\//)
  assert.throws(() => normalizeWsServerUrl('wss://user:pass@relay.example.com'), /ws:\/\/ or wss:\/\/|credentials/)

  assert.equal(validateSshTarget('alice@vps.example.com'), 'alice@vps.example.com')
  assert.equal(validateSshTarget('my-vps'), 'my-vps')
  assert.throws(() => validateSshTarget('-oProxyCommand=evil'), /leading dash/)
  assert.throws(() => validateSshTarget('alice@-vps.example.com'), /leading dash/)
  assert.throws(() => validateSshTarget('alice@host/path'), /without spaces/)
  assert.throws(() => validateSshTarget('alice@host evil'), /without spaces/)
  assert.throws(() => validateIdentityFile('-f'), /invalid/)
  assert.equal(validateIdentityFile('~/.ssh/id_ed25519'), '~/.ssh/id_ed25519')

  const cmds = buildSshCommands({
    localPort: 8789,
    remoteBind: '127.0.0.1',
    remotePort: 9001,
    target: 'alice@vps.example.com',
    sshPort: 2222,
    identityFile: '~/.ssh/my key',
    hostLabel: 'macbook.local',
  })
  assert.equal(
    cmds.reverseForward,
    "ssh -N -R 127.0.0.1:9001:127.0.0.1:8789 -p 2222 -i ~/'.ssh/my key' -- alice@vps.example.com",
  )
  assert.equal(cmds.localForward, 'ssh -N -L 8789:127.0.0.1:8789 -- macbook.local')
})

test('probeTailscale parses CLI JSON and falls back to CGNAT interfaces when CLI is missing', async () => {
  const fromCli = await probeTailscale({
    execFileFn: async (bin, args) => {
      assert.deepEqual(args, ['status', '--json'])
      return {
        stdout: JSON.stringify({
          BackendState: 'Running',
          CertDomains: ['studio.tail1234.ts.net'],
          Self: {
            HostName: 'studio',
            DNSName: 'studio.tail1234.ts.net.',
            TailscaleIPs: ['100.88.1.42', 'fd7a:115c:a1e0::1'],
          },
        }),
      }
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(fromCli.installed, true)
  assert.equal(fromCli.running, true)
  assert.equal(fromCli.ip, '100.88.1.42')
  assert.equal(fromCli.dnsName, 'studio.tail1234.ts.net')
  assert.equal(fromCli.httpsEnabled, true)

  // Without CLI, non-Tailscale CGNAT interfaces (e.g. ISP en0, generic utun, or non-exact substring names) must NOT be misidentified.
  const ignoredCgnat = await probeTailscale({
    execFileFn: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    networkInterfacesFn: () => ({
      en0: [{ address: '100.64.10.5', family: 'IPv4', internal: false }],
      utun4: [{ address: '100.99.2.3', family: 'IPv4', internal: false }],
      'not-tailscale-vpn': [{ address: '100.88.7.6', family: 'IPv4', internal: false }],
    }),
  })
  assert.equal(ignoredCgnat.installed, false)
  assert.equal(ignoredCgnat.running, false)

  // Explicitly named tailscale0 interface still works when CLI is absent.
  const fromIface = await probeTailscale({
    execFileFn: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    networkInterfacesFn: () => ({
      en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
      tailscale0: [{ address: '100.99.2.3', family: 'IPv4', internal: false }],
    }),
  })
  assert.equal(fromIface.installed, true)
  assert.equal(fromIface.cliPath, null)
  assert.equal(fromIface.running, true)
  assert.equal(fromIface.ip, '100.99.2.3')
  assert.equal(fromIface.httpsEnabled, false)

  const missing = await probeTailscale({
    execFileFn: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(missing.installed, false)
  assert.equal(missing.running, false)

  const sshOk = await probeSsh({
    execFileFn: async () => ({ stdout: '', stderr: 'OpenSSH_9.9p2, LibreSSL 3.3.6\n' }),
  })
  assert.equal(sshOk.available, true)
  assert.match(sshOk.version, /OpenSSH/)
})

test('probeTailscale injects TERM=dumb for the CLI when the environment has no terminal type', async () => {
  // The macOS Tailscale CLI falls back to launching its GUI (and prints plain text instead of
  // JSON) when TERM is unset — the default for a Finder/Dock-launched Electron main process.
  const validStatus = JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['100.64.0.1'] } })
  for (const [label, baseEnv, expectedTerm] of [
    ['missing TERM', { PATH: '/usr/bin', DS_TEST_MARK: 'kept' }, 'dumb'],
    ['undefined TERM', { PATH: '/usr/bin', TERM: undefined }, 'dumb'],
    ['empty TERM', { PATH: '/usr/bin', TERM: '' }, 'dumb'],
    ['whitespace TERM', { PATH: '/usr/bin', TERM: '   ' }, 'dumb'],
    ['non-string TERM', { PATH: '/usr/bin', TERM: 123 }, 'dumb'],
    ['real TERM', { PATH: '/usr/bin', TERM: 'xterm-256color' }, 'xterm-256color'],
  ]) {
    const seen = []
    const probe = await probeTailscale({
      env: baseEnv,
      execFileFn: async (bin, args, options) => {
        seen.push({ bin, args, options })
        return { stdout: validStatus }
      },
      networkInterfacesFn: () => ({}),
    })
    assert.equal(probe.running, true, label)
    assert.equal(seen.length, 1, `${label}: the first candidate answers`)
    assert.equal(seen[0].options.env.TERM, expectedTerm, label)
    assert.equal(seen[0].options.env.PATH, '/usr/bin', `${label}: other variables survive`)
    assert.notEqual(seen[0].options.env, baseEnv, `${label}: the CLI receives a copy, never the caller object`)
  }

  const env = { PATH: '/usr/bin' }
  await probeTailscale({
    env,
    execFileFn: async () => ({ stdout: validStatus }),
    networkInterfacesFn: () => ({}),
  })
  assert.deepEqual(env, { PATH: '/usr/bin' }, 'never mutates the caller environment')

  // Passing env: null falls back to process.env rather than dropping PATH.
  let nullEnvSeen = null
  await probeTailscale({
    env: null,
    execFileFn: async (_bin, _args, options) => {
      nullEnvSeen = options.env
      return { stdout: validStatus }
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(nullEnvSeen.PATH, process.env.PATH, 'env: null preserves process.env')
  assert.ok(typeof nullEnvSeen.TERM === 'string' && nullEnvSeen.TERM.trim() !== '', 'env: null still guarantees TERM')

  // On win32, case-insensitive Term/term keys are deduplicated so neither duplicates nor
  // blank mixed-case keys shadow the injected TERM=dumb.
  let winKept = null
  await probeTailscale({
    platform: 'win32',
    env: { Path: 'C:\\Windows', Term: 'xterm-256color' },
    execFileFn: async (_bin, _args, options) => {
      winKept = options.env
      return { stdout: validStatus }
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(winKept.TERM, 'xterm-256color')
  assert.equal('Term' in winKept, false, 'win32 removes mixed-case duplicate Term key')

  let winBlank = null
  await probeTailscale({
    platform: 'win32',
    env: { Path: 'C:\\Windows', Term: '', term: '   ' },
    execFileFn: async (_bin, _args, options) => {
      winBlank = options.env
      return { stdout: validStatus }
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(winBlank.TERM, 'dumb')
  assert.equal('Term' in winBlank, false)
  assert.equal('term' in winBlank, false)
})

test('probeTailscale reports readable CLI text instead of raw JSON parse errors', async () => {
  const guiError = 'The Tailscale GUI failed to start: Cannot run Tailscale GUI. Another instance is already running.'

  // Exit code 0 with plain-text stdout: the exact TERM-less macOS GUI fallback of issue #3943.
  const gui = await probeTailscale({
    execFileFn: async () => ({ stdout: `${guiError}\n`, stderr: '' }),
    networkInterfacesFn: () => ({}),
  })
  assert.equal(gui.installed, true)
  assert.equal(gui.running, false)
  assert.equal(gui.error, guiError)
  assert.ok(!/Unexpected token|not valid JSON/.test(gui.error), 'never leaks the raw SyntaxError')

  // Non-zero exit whose only useful output sits on stdout while stderr is empty.
  const stdoutOnly = await probeTailscale({
    execFileFn: async () => {
      throw Object.assign(new Error('Command failed: tailscale status --json'), { code: 1, stdout: `${guiError}\n`, stderr: '' })
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(stdoutOnly.installed, true)
  assert.equal(stdoutOnly.running, false)
  assert.equal(stdoutOnly.error, guiError)

  // Multi-line output reports the first line only.
  const multiline = await probeTailscale({
    execFileFn: async () => ({ stdout: 'first line of noise\nsecond line\n', stderr: '' }),
    networkInterfacesFn: () => ({}),
  })
  assert.equal(multiline.error, 'first line of noise')

  // stderr still wins over stdout on a non-zero exit.
  const stderrWins = await probeTailscale({
    execFileFn: async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stdout: 'stdout noise\n', stderr: 'failed to connect to local tailscaled\n' })
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(stderrWins.error, 'failed to connect to local tailscaled')

  // Structurally invalid JSON statuses (array, primitive, null, empty) never crash the probe
  // and never surface `Unexpected token`.
  for (const badStdout of ['[]', '"text"', '42', 'null', '']) {
    const probe = await probeTailscale({
      execFileFn: async () => ({ stdout: badStdout, stderr: '' }),
      networkInterfacesFn: () => ({}),
    })
    assert.equal(probe.installed, true, JSON.stringify(badStdout))
    assert.equal(probe.running, false, JSON.stringify(badStdout))
    assert.equal(typeof probe.error, 'string', JSON.stringify(badStdout))
    assert.ok(!/Unexpected token|not valid JSON/.test(probe.error), `${JSON.stringify(badStdout)} must not leak the raw SyntaxError`)
  }
  const empty = await probeTailscale({
    execFileFn: async () => ({ stdout: '', stderr: '' }),
    networkInterfacesFn: () => ({}),
  })
  assert.equal(empty.error, 'Tailscale returned invalid status output')

  // A non-zero exit whose stdout LOOKS like JSON but is an array or broken must not be adopted
  // as a status either.
  for (const badStdout of ['[]', '{broken']) {
    const probe = await probeTailscale({
      execFileFn: async () => {
        throw Object.assign(new Error('Command failed'), { code: 1, stdout: badStdout, stderr: 'tailscaled stopped\n' })
      },
      networkInterfacesFn: () => ({}),
    })
    assert.equal(probe.running, false, JSON.stringify(badStdout))
    assert.equal(probe.error, 'tailscaled stopped', JSON.stringify(badStdout))
  }

  // Whitespace-only or empty-Buffer stderr must fall through to stdout rather than masking
  // it or returning an empty error string.
  const blankStderrExit0 = await probeTailscale({
    execFileFn: async () => ({ stdout: `${guiError}\n`, stderr: '   \n' }),
    networkInterfacesFn: () => ({}),
  })
  assert.equal(blankStderrExit0.error, guiError)

  const blankStderrNonZero = await probeTailscale({
    execFileFn: async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stdout: `${guiError}\n`, stderr: '  \n' })
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(blankStderrNonZero.error, guiError)

  const bufferStderrNonZero = await probeTailscale({
    execFileFn: async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stdout: `${guiError}\n`, stderr: Buffer.alloc(0) })
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(bufferStderrNonZero.error, guiError)

  // All-blank error fields fall back to the default message rather than empty string "".
  const allBlankError = await probeTailscale({
    execFileFn: async () => {
      throw { code: 1, stdout: ' \n', stderr: '\n', message: '   ', toString: () => '   ' }
    },
    networkInterfacesFn: () => ({}),
  })
  assert.equal(allBlankError.error, 'Tailscale is not running')

  // ANSI color escapes, control-only leading lines, and oversized lines are sanitized cleanly.
  const ansiAndControl = await probeTailscale({
    execFileFn: async () => ({ stdout: '\x00\n  \n\x1b[31mThe Tailscale GUI failed\x1b[0m\nnext line\n', stderr: '' }),
    networkInterfacesFn: () => ({}),
  })
  assert.equal(ansiAndControl.error, 'The Tailscale GUI failed')

  const longLine = await probeTailscale({
    execFileFn: async () => ({ stdout: `${'x'.repeat(300)}\n`, stderr: '' }),
    networkInterfacesFn: () => ({}),
  })
  assert.equal(longLine.error.length, 241)
  assert.ok(longLine.error.endsWith('…'))

  // The interface fallback still applies unchanged when the CLI answers with non-JSON text.
  const iface = await probeTailscale({
    execFileFn: async () => ({ stdout: `${guiError}\n`, stderr: '' }),
    networkInterfacesFn: () => ({
      tailscale0: [{ address: '100.99.2.3', family: 'IPv4', internal: false }],
    }),
  })
  assert.equal(iface.installed, true)
  assert.equal(iface.running, true)
  assert.equal(iface.ip, '100.99.2.3')
})

test('TailscaleServeBridge passes TERM=dumb and preserves the environment on every CLI call', async () => {
  const fake = makeFakeTailscale()
  const seen = []
  const env = { PATH: '/usr/bin', DS_TEST_MARK: 'kept' }
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    env,
    execFileFn: async (bin, args, options) => {
      seen.push({ args, options })
      return fake.execFileFn(bin, args)
    },
  })
  await bridge.start()
  await bridge.stop()
  assert.deepEqual(serveCallsOnly(fake.state), [
    ['serve', 'status', '--json'],
    ['serve', '--bg', '--https=8443', '--set-path=/', 'http://127.0.0.1:8789'],
    ['serve', 'status', '--json'],
    ['serve', '--https=8443', '--set-path=/', 'off'],
  ])
  assert.equal(seen.length, 4, 'status, write, status, off')
  for (const call of seen) {
    assert.equal(call.options.env.TERM, 'dumb', `TERM injected for ${call.args.join(' ')}`)
    assert.equal(call.options.env.DS_TEST_MARK, 'kept', 'other variables survive')
    assert.equal(call.options.env.PATH, '/usr/bin')
  }
  assert.deepEqual(env, { PATH: '/usr/bin', DS_TEST_MARK: 'kept' }, 'never mutates the caller environment')

  // An existing non-empty TERM is preserved verbatim on every call.
  const second = makeFakeTailscale()
  const terms = []
  const preserved = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    env: { TERM: 'xterm-256color' },
    execFileFn: async (bin, args, options) => {
      terms.push(options.env.TERM)
      return second.execFileFn(bin, args)
    },
  })
  await preserved.start()
  await preserved.stop()
  assert.equal(terms.length, 4)
  assert.ok(terms.every(term => term === 'xterm-256color'), 'existing TERM preserved on every call')
})

test('TailscaleServeBridge really spawns the CLI with TERM=dumb when the environment has none', { skip: process.platform === 'win32' ? 'POSIX shell shim' : false }, async (t) => {
  // End-to-end proof with the real defaultExecFile: a shimmed `tailscale` executable records
  // the TERM it actually receives in its own child process environment.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-tailscale-term-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const log = join(dir, 'terms.log')
  const script = join(dir, 'fake-tailscale.mjs')
  writeFileSync(script, [
    'import { appendFileSync } from \'node:fs\'',
    `appendFileSync(${JSON.stringify(log)}, (process.env.TERM ?? '') + '\\n')`,
    'const args = process.argv.slice(2)',
    'if (args[1] === \'status\') process.stdout.write(\'null\\n\')',
    'process.exit(0)',
    '',
  ].join('\n'))
  const cli = join(dir, 'tailscale')
  const shQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`
  writeFileSync(cli, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`)
  chmodSync(cli, 0o755)

  // Phase 1: no TERM anywhere — every real child process must still see TERM=dumb.
  const bridge = new TailscaleServeBridge({
    cliPath: cli,
    servePort: 8443,
    localPort: 8789,
    env: {},
  })
  await bridge.start()
  await bridge.stop()
  const terms = readFileSync(log, 'utf8').trim().split('\n')
  assert.ok(terms.length >= 2, 'the real CLI child processes ran')
  assert.ok(terms.every(term => term === 'dumb'), `every real child saw TERM=dumb, got: ${JSON.stringify(terms)}`)

  // Phase 2: an existing TERM survives end-to-end.
  rmSync(log, { force: true })
  const preserved = new TailscaleServeBridge({
    cliPath: cli,
    servePort: 8443,
    localPort: 8789,
    env: { TERM: 'xterm-256color' },
  })
  await preserved.start()
  await preserved.stop()
  const preservedTerms = readFileSync(log, 'utf8').trim().split('\n')
  assert.ok(preservedTerms.length >= 2)
  assert.ok(preservedTerms.every(term => term === 'xterm-256color'), `real children kept TERM, got: ${JSON.stringify(preservedTerms)}`)
})

test('TailscaleServeBridge fails closed with readable CLI text when serve status prints non-JSON', async () => {
  const guiError = 'The Tailscale GUI failed to start: Cannot run Tailscale GUI. Another instance is already running.'
  for (const bad of [guiError, 'not json at all']) {
    const broken = makeFakeTailscale()
    const execFileFn = async (bin, args) => {
      if (args[1] === 'status') return { stdout: `${bad}\n`, stderr: '' }
      return broken.execFileFn(bin, args)
    }
    const bridge = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn })
    const error = await bridge.start().then(() => null, err => err)
    assert.ok(error instanceof Error, 'start must fail closed')
    assert.match(error.message, /Could not verify existing Tailscale Serve routes/)
    assert.ok(error.message.includes(bad), `the readable CLI first line is reported, got: ${error.message}`)
    assert.ok(!/Unexpected token|not valid JSON/.test(error.message), 'never leaks the raw SyntaxError')
    assert.equal(serveCallsOnly(broken.state).length, 0, 'no write attempted against unverifiable routes')
    await bridge.stop()
  }

  // Non-zero `serve status --json` error with text only on stdout (and blank stderr) surfaces
  // the CLI stdout line instead of `Command failed: ...`.
  const nonZeroStdoutBridge = new TailscaleServeBridge({
    cliPath: 'tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: async () => {
      throw Object.assign(new Error('Command failed: tailscale serve status --json'), {
        code: 1,
        stdout: `${guiError}\n`,
        stderr: '  \n',
      })
    },
  })
  const nonZeroErr = await nonZeroStdoutBridge.start().then(() => null, err => err)
  assert.ok(nonZeroErr instanceof Error)
  assert.ok(nonZeroErr.message.includes(guiError), `expected stdout error line, got: ${nonZeroErr.message}`)
  assert.ok(!nonZeroErr.message.includes('Command failed'))

  // Exit 0 with empty stdout and readable stderr still fails closed and reports stderr.
  const emptyStdoutWithStderrBridge = new TailscaleServeBridge({
    cliPath: 'tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: async () => ({ stdout: '', stderr: 'tailscaled is not running\n' }),
  })
  const emptyStdoutErr = await emptyStdoutWithStderrBridge.start().then(() => null, err => err)
  assert.ok(emptyStdoutErr instanceof Error)
  assert.ok(emptyStdoutErr.message.includes('tailscaled is not running'), `got: ${emptyStdoutErr.message}`)

  // Teardown stays fail closed too: a non-JSON status on stop() means nothing is removed.
  const running = makeFakeTailscale()
  const noisy = async (bin, args) => {
    if (args[1] === 'status' && noisy.corrupted) return { stdout: `${guiError}\n`, stderr: '' }
    return running.execFileFn(bin, args)
  }
  const active = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn: noisy })
  await active.start()
  noisy.corrupted = true
  await active.stop()
  assert.equal(serveCallsOnly(running.state).some(args => args[args.length - 1] === 'off'), false, 'stop never runs serve off unverified')
  assert.ok(running.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], 'route left in place for the user or a retry')
})

test('TailscaleServeBridge uses private serve (never funnel) and cleans up on stop', async () => {
  const { state, execFileFn } = makeFakeTailscale()
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn,
  })
  await bridge.start()
  await bridge.stop()
  await bridge.stop() // idempotent
  assert.deepEqual(serveCallsOnly(state), [
    ['serve', 'status', '--json'],
    ['serve', '--bg', '--https=8443', '--set-path=/', 'http://127.0.0.1:8789'],
    ['serve', 'status', '--json'],
    ['serve', '--https=8443', '--set-path=/', 'off'],
  ])
  assert.equal(state.config.Web, undefined, 'stop removes the only handler and the empty Web entry')
  assert.equal(state.config.TCP?.['8443'], undefined, 'stop drops the TCP entry when no handlers remain')
  assert.ok(serveCallsOnly(state).every(args => !args.includes('funnel')))
})

test('TailscaleServeBridge refuses to overwrite a foreign `/` handler on the port', async () => {
  const foreignConfigs = [
    // user proxying their own app at /
    { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } },
    // user serving files at / (no Proxy field at all)
    { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Path: '/srv/site' } } } } },
    // localhost variant of our own port is NOT ours: only the exact target counts
    { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://localhost:8789' } } } } },
    // foreign `/` left under a renamed-away host key still blocks (fail closed)
    { TCP: { 8443: { HTTPS: true } }, Web: { 'oldname.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } },
  ]
  for (const config of foreignConfigs) {
    const { state, execFileFn } = makeFakeTailscale({ config })
    const bridge = new TailscaleServeBridge({
      cliPath: '/usr/local/bin/tailscale',
      servePort: 8443,
      localPort: 8789,
      execFileFn,
    })
    await assert.rejects(() => bridge.start(), /already serves another app at \//)
    assert.deepEqual(serveCallsOnly(state), [['serve', 'status', '--json']], 'never runs serve --bg over a foreign route')
    await bridge.stop()
    assert.deepEqual(serveCallsOnly(state), [['serve', 'status', '--json']], 'stop never runs serve off for a route it does not own')
    assert.deepEqual(state.config.Web, config.Web, 'user route untouched')
  }
})

test('TailscaleServeBridge refuses ports used by TCP forwarding or plain HTTP serving', async () => {
  const tcpForward = makeFakeTailscale({
    config: { TCP: { 8443: { TCPForward: '127.0.0.1:22' } } },
  })
  const bridgeA = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn: tcpForward.execFileFn })
  await assert.rejects(() => bridgeA.start(), /already forwards TCP/)
  assert.deepEqual(serveCallsOnly(tcpForward.state), [['serve', 'status', '--json']])

  const plainHttp = makeFakeTailscale({
    config: { TCP: { 8443: { HTTP: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } },
  })
  const bridgeB = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn: plainHttp.execFileFn })
  await assert.rejects(() => bridgeB.start(), /already serves plain HTTP/)
  assert.deepEqual(serveCallsOnly(plainHttp.state), [['serve', 'status', '--json']])
})

test('TailscaleServeBridge scopes mount / so sibling mounts are never overwritten or deleted', async () => {
  const { state, execFileFn } = makeFakeTailscale({
    config: {
      TCP: { 8443: { HTTPS: true } },
      Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/app': { Proxy: 'http://127.0.0.1:3000' } } } },
    },
  })
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn,
  })
  await bridge.start()
  assert.deepEqual(serveCallsOnly(state), [
    ['serve', 'status', '--json'],
    ['serve', '--bg', '--https=8443', '--set-path=/', 'http://127.0.0.1:8789'],
  ])
  assert.deepEqual(state.config.Web['desk.tail99.ts.net:8443'].Handlers['/app'], { Proxy: 'http://127.0.0.1:3000' }, 'sibling /app untouched by start')

  await bridge.stop()
  assert.deepEqual(serveCallsOnly(state).slice(2), [
    ['serve', 'status', '--json'],
    ['serve', '--https=8443', '--set-path=/', 'off'],
  ])
  assert.deepEqual(state.config.Web['desk.tail99.ts.net:8443'].Handlers, { '/app': { Proxy: 'http://127.0.0.1:3000' } }, 'sibling /app survives stop')
  assert.ok(state.config.TCP['8443'], 'TCP entry stays while the user still has handlers on the port')
})

test('TailscaleServeBridge adopts a stale handler of its own and removes only that mount', async () => {
  const { state, execFileFn } = makeFakeTailscale({
    config: {
      TCP: { 8443: { HTTPS: true } },
      Web: {
        'desk.tail99.ts.net:8443': {
          Handlers: {
            '/': { Proxy: 'http://127.0.0.1:8789' },
            '/app': { Proxy: 'http://127.0.0.1:3000' },
          },
        },
      },
    },
  })
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn,
  })
  await bridge.start()
  await bridge.stop()
  assert.deepEqual(state.config.Web['desk.tail99.ts.net:8443'].Handlers, { '/app': { Proxy: 'http://127.0.0.1:3000' } })
  assert.equal(serveCallsOnly(state).filter(args => args.includes('--bg')).length, 1)
  assert.equal(serveCallsOnly(state).filter(args => args[args.length - 1] === 'off').length, 1)
})

test('TailscaleServeBridge never deletes a route the user swapped in while it was running', async () => {
  const { state, execFileFn } = makeFakeTailscale()
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn,
  })
  await bridge.start()
  // User reconfigures `/` to their own app while the bridge is active.
  state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'] = { Proxy: 'http://127.0.0.1:9999' }
  await bridge.stop()
  assert.deepEqual(serveCallsOnly(state).slice(2), [['serve', 'status', '--json']], 'no serve off against the user route')
  assert.deepEqual(state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: 'http://127.0.0.1:9999' }, 'user replacement survives')

  // Same protection when the user replaces `/` with a non-proxy handler.
  const again = makeFakeTailscale()
  const bridgeB = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn: again.execFileFn })
  await bridgeB.start()
  again.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'] = { Text: 'mine' }
  await bridgeB.stop()
  assert.deepEqual(serveCallsOnly(again.state).slice(2), [['serve', 'status', '--json']])
  assert.deepEqual(again.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Text: 'mine' })
})

test('TailscaleServeBridge fails closed when serve status cannot be verified', async () => {
  const failing = makeFakeTailscale({ failStatus: true })
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: failing.execFileFn,
  })
  await assert.rejects(() => bridge.start(), /Could not verify existing Tailscale Serve routes/)
  assert.deepEqual(serveCallsOnly(failing.state), [['serve', 'status', '--json']], 'never writes when verification fails')

  for (const badStdout of ['', 'not json', '[]']) {
    const broken = makeFakeTailscale()
    const execFileFn = async (bin, args) => {
      if (args[1] === 'status') return { stdout: badStdout, stderr: '' }
      return broken.execFileFn(bin, args)
    }
    const probe = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn })
    await assert.rejects(() => probe.start(), /Could not verify existing Tailscale Serve routes/, `stdout ${JSON.stringify(badStdout)} fails closed`)
    assert.equal(serveCallsOnly(broken.state).length, 0, 'no write attempted')
  }

  // Teardown also fails closed: a broken status query means nothing is removed.
  const running = makeFakeTailscale()
  const active = new TailscaleServeBridge({ cliPath: 'tailscale', servePort: 8443, localPort: 8789, execFileFn: running.execFileFn })
  await active.start()
  running.state.failStatus = true
  await active.stop()
  assert.ok(!serveCallsOnly(running.state).some(args => args[args.length - 1] === 'off'), 'stop never runs serve off unverified')
  assert.ok(running.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], 'route left in place for the user or a retry')
})

test('SshTunnelBridge passes -- before target, transitions online, and surfaces stderr on exit', async (t) => {
  const spawned = []
  const statuses = []
  const bridge = new SshTunnelBridge({
    target: 'alice@vps.example.com',
    sshPort: 2222,
    identityFile: '~/.ssh/id_ed25519',
    remoteBind: '127.0.0.1',
    remotePort: 9000,
    localPort: 8789,
    readyGraceMs: 25,
    retryMs: [5_000, 10_000],
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeChild()
      spawned.push({ cmd, args, opts, child })
      return child
    },
    onStatus: s => statuses.push(s),
  })
  t.after(() => bridge.stop())

  bridge.start()
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].cmd, 'ssh')
  assert.equal(spawned[0].opts.shell, false)
  const args = spawned[0].args
  assert.equal(args[args.length - 2], '--')
  assert.equal(args[args.length - 1], 'alice@vps.example.com')
  assert.ok(args.includes('-R'))
  assert.ok(args.includes('127.0.0.1:9000:127.0.0.1:8789'))
  assert.ok(args.includes('LogLevel=VERBOSE'))

  // Real verbose stderr confirmation transitions online immediately.
  spawned[0].child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:9000, connect 127.0.0.1:8789\n')
  await until(() => bridge.status, s => s === 'online')
  assert.equal(bridge.error, undefined)

  // Simulate remote disconnect with debug lines + real error line.
  spawned[0].child.stderr.emit('data', 'Warning: remote port forwarding failed for listen port 9000\ndebug1: Exit status -1\n')
  spawned[0].child.exitCode = 255
  spawned[0].child.emit('exit', 255, null)
  assert.equal(bridge.status, 'offline')
  assert.match(bridge.error, /remote port forwarding failed/)

  await bridge.stop()
  assert.equal(bridge.status, 'stopped')
})

test('testRelayServer checks /v1/auth-info and falls back to /healthz', async () => {
  const authOk = await testRelayServer('wss://my-relay.example.com', {
    fetchFn: async (url) => {
      assert.equal(url, 'https://my-relay.example.com/v1/auth-info')
      return new Response(JSON.stringify({ authMode: 'off' }), { status: 200 })
    },
  })
  assert.equal(authOk.ok, true)
  assert.equal(authOk.authMode, 'off')
  assert.equal(authOk.url, 'wss://my-relay.example.com/v1/link')
  assert.ok(authOk.latencyMs >= 1)

  const fallback = await testRelayServer('wss://legacy.example.com/v1/link', {
    fetchFn: async (url) => {
      if (url.endsWith('/v1/auth-info')) return new Response('not found', { status: 404 })
      assert.equal(url, 'https://legacy.example.com/healthz')
      return new Response('ok\n', { status: 200 })
    },
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.authMode, 'off')

  const bad = await testRelayServer('http://not-ws.example.com')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /ws:\/\/ or wss:\/\//)

  // Non-relay server returning 200 HTML must NOT pass as reachable relay.
  const htmlServer = await testRelayServer('wss://not-a-relay.example.com', {
    fetchFn: async () => new Response('<html>hello</html>', { status: 200 }),
  })
  assert.equal(htmlServer.ok, false)
  assert.match(htmlServer.error, /valid DS Bot relay/)
})

test('host phone module supports SSH manual direct pairing, Tailscale Serve lifecycle, and legacy migration', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-transports-'))
  // Seed a legacy phone.json with a custom relay URL and no `mode` field.
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    on: false,
    server: 'wss://legacy-relay.example/v1/link',
    devices: [],
  }))
  const ctx = fakeContext()
  const serveCalls = []
  const fakeTailscale = makeFakeTailscale()
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(rt, {
    probeTailscaleFn: async () => ({
      installed: true,
      cliPath: '/usr/local/bin/tailscale',
      running: true,
      backendState: 'Running',
      ip: '100.77.8.9',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      httpsEnabled: true,
    }),
    probeSshFn: async () => ({ available: true, version: 'OpenSSH_9.9' }),
    execFileFn: async (bin, args) => {
      serveCalls.push([bin, args])
      return fakeTailscale.execFileFn(bin, args)
    },
  })
  rt.phoneServe(async (endpoint) => ({ ok: true, value: { endpoint, ok: true } }))
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Legacy phone.json migrates seamlessly to custom-relay mode.
  const initial = rt.phoneView()
  assert.equal(initial.mode, 'custom-relay')
  assert.equal(initial.server, 'wss://legacy-relay.example/v1/link')
  assert.equal(initial.customServer, 'wss://legacy-relay.example/v1/link')

  // Switch to SSH manual mode with ephemeral local port 0, pair directly over 127.0.0.1!
  await rt.phoneEndpoint('phone-set', { mode: 'ssh', ssh: { managed: false, localPort: 0 }, on: true })
  const sshView = await until(async () => rt.phoneView(), v => v.status === 'online')
  assert.equal(sshView.mode, 'ssh')
  assert.equal(sshView.webSupported, false)
  assert.equal(sshView.listening.host, '127.0.0.1')
  assert.ok(sshView.listening.port > 0)
  assert.equal(sshView.server, `ws://127.0.0.1:${sshView.listening.port}/v1/link`)

  const paired = await rt.phoneEndpoint('phone-pair', {})
  assert.equal(paired.pairing.browserUri, undefined, 'direct mode omits browserUri when no /web/ server is attached')
  const offer = parsePairingUri(paired.pairing.uri)
  assert.equal(offer.server, sshView.server)

  const client = connectPhone(offer, { name: 'SSH Phone', pairingCode: offer.code })
  t.after(() => client.close())
  await client.connect()
  const reply = await client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.deepEqual(reply, { ok: true, value: { endpoint: 'hello', ok: true } })
  await client.close()

  // Remote state strips local-only ssh/tailscale/probe/listening/pairing fields.
  const sanitized = remoteState({ phone: paired })
  assert.equal(sanitized.phone.pairing, undefined)
  assert.equal(sanitized.phone.ssh, undefined)
  assert.equal(sanitized.phone.tailscale, undefined)
  assert.equal(sanitized.phone.probe, undefined)
  assert.equal(sanitized.phone.listening, undefined)

  // Switch to Tailscale Serve mode: verifies ownership, then runs
  // `tailscale serve --bg --https=8443 --set-path=/ http://127.0.0.1:<port>`.
  await rt.phoneEndpoint('phone-set', {
    mode: 'tailscale',
    tailscale: { useServe: true, servePort: 8443, localPort: 0 },
    on: true,
  })
  const tsView = await until(async () => rt.phoneView(), v => v.status === 'online')
  assert.equal(tsView.mode, 'tailscale')
  assert.equal(tsView.server, 'wss://desk.tail99.ts.net:8443/v1/link')
  assert.equal(tsView.listening.host, '127.0.0.1')
  assert.equal(serveCalls.length, 2)
  assert.deepEqual(serveCalls[0][1], ['serve', 'status', '--json'])
  assert.deepEqual(serveCalls[1][1].slice(0, 4), ['serve', '--bg', '--https=8443', '--set-path=/'])
  assert.match(serveCalls[1][1][4], /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.deepEqual(
    fakeTailscale.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: serveCalls[1][1][4] },
    'bridge mounted its own loopback proxy at /',
  )

  // Turning off re-verifies ownership, then removes only the `/` mount.
  await rt.phoneEndpoint('phone-set', { on: false })
  await until(async () => serveCalls.length, n => n >= 4)
  assert.deepEqual(serveCalls[2][1], ['serve', 'status', '--json'])
  assert.deepEqual(serveCalls[3][1], ['serve', '--https=8443', '--set-path=/', 'off'])
  assert.equal(fakeTailscale.state.config.Web, undefined, 'teardown removed the owned mount')

  // If another app has Funnel enabled on port 8443 (even with only `/app`), phone-set fails cleanly
  // into offline with a clear error, never touches Funnel or `/app`, and leaves no listener behind.
  fakeTailscale.state.config = {
    TCP: { '8443': { HTTPS: true } },
    AllowFunnel: { 'desk.tail99.ts.net:8443': true },
    Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/app': { Proxy: 'http://127.0.0.1:3000' } } } },
  }
  const callsBeforeFunnel = serveCalls.length
  await rt.phoneEndpoint('phone-set', {
    mode: 'tailscale',
    tailscale: { useServe: true, servePort: 8443, localPort: 0 },
    on: true,
  })
  const funnelView = await until(async () => rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(funnelView.error, /Funnel/i)
  assert.equal(funnelView.listening, undefined, 'failed tailscale serve must not leave a listening port')
  assert.equal(serveCalls.slice(callsBeforeFunnel).some(([, args]) => args.includes('--bg') || args.includes('off')), false)
  assert.equal(fakeTailscale.state.config.AllowFunnel['desk.tail99.ts.net:8443'], true, 'Funnel stays enabled')
  assert.deepEqual(fakeTailscale.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/app'], { Proxy: 'http://127.0.0.1:3000' })
  await rt.phoneEndpoint('phone-set', { on: false })

  // Turning back on with invalid SSH target rejects cleanly via phone-set validation.
  await assert.rejects(
    () => rt.phoneEndpoint('phone-set', { mode: 'ssh', ssh: { managed: true, target: '-oProxyCommand=bad' } }),
    /leading dash/,
  )

  // Managed loopback SSH reverse tunnel without publicUrl must NOT emit an unreachable 127.0.0.1 pairing URL.
  const managedHome = mkdtempSync(join(tmpdir(), 'dsb-phone-ssh-loopback-'))
  const managedCtx = fakeContext()
  const managedRt = {
    home: managedHome,
    ctx: managedCtx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(managedRt, {
    spawnFn: () => {
      const child = makeFakeChild()
      queueMicrotask(() => child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:8787\n'))
      return child
    },
    sshReadyGraceMs: 50,
  })
  managedRt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => {
    await managedCtx.dispose()
    rmSync(managedHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await managedRt.phoneEndpoint('phone-set', {
    mode: 'ssh',
    ssh: { managed: true, target: 'alice@vps.example', remoteBind: '127.0.0.1', remotePort: 8787, localPort: 0, publicUrl: '' },
    on: true,
  })
  const managedView = await until(async () => managedRt.phoneView(), v => v.status === 'online')
  assert.equal(managedView.server, '', 'loopback managed reverse tunnel without publicUrl leaves server empty')
  await assert.rejects(
    () => managedRt.phoneEndpoint('phone-pair', {}),
    /Public address/,
  )
})

test('TailscaleServeBridge refuses Funnel and Foreground ports, cleans up after partial timeout, and handles concurrent stop', async () => {
  // 1. Funnel enabled on port 8443 with only sibling `/app`: must refuse without clearing AllowFunnel.
  const funnelFake = makeFakeTailscale({
    config: {
      TCP: { '8443': { HTTPS: true } },
      AllowFunnel: { 'desk.tail99.ts.net:8443': true },
      Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/app': { Proxy: 'http://127.0.0.1:3000' } } } },
    },
  })
  const funnelBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: funnelFake.execFileFn,
  })
  await assert.rejects(() => funnelBridge.start(), /Funnel/i)
  await funnelBridge.stop()
  assert.deepEqual(serveCallsOnly(funnelFake.state), [['serve', 'status', '--json']])
  assert.equal(funnelFake.state.config.AllowFunnel['desk.tail99.ts.net:8443'], true)

  // 2. Foreground serve session on port 8443: must refuse before calling `serve --bg`.
  const fgFake = makeFakeTailscale({
    config: {
      Foreground: {
        'sess-1': {
          TCP: { '8443': { HTTPS: true } },
          Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/dev': { Proxy: 'http://127.0.0.1:5173' } } } },
        },
      },
    },
  })
  const fgBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: fgFake.execFileFn,
  })
  await assert.rejects(() => fgBridge.start(), /foreground/i)
  await fgBridge.stop()
  assert.deepEqual(serveCallsOnly(fgFake.state), [['serve', 'status', '--json']])

  // 3. Partial timeout: tailscaled persists our `/` route before the CLI times out; stop() still cleans it up.
  const partialFake = makeFakeTailscale()
  const partialBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8791,
    execFileFn: async (bin, args) => {
      const result = await partialFake.execFileFn(bin, args)
      if (args.includes('--bg')) throw new Error('ETIMEDOUT waiting for tailscale CLI')
      return result
    },
  })
  await assert.rejects(() => partialBridge.start(), /ETIMEDOUT/)
  assert.deepEqual(
    partialFake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:8791' },
  )
  await partialBridge.stop()
  assert.equal(partialFake.state.config.Web, undefined, 'stop() cleaned up our partial-timeout route')

  // 4. Concurrent stop() during in-flight start() write tears down the route once write settles.
  const concFake = makeFakeTailscale()
  let releaseWrite
  const writeStarted = new Promise(resolve => {
    const orig = concFake.execFileFn
    concFake.execFileFn = async (bin, args) => {
      if (args.includes('--bg')) {
        resolve()
        await new Promise(r => { releaseWrite = r })
      }
      return orig(bin, args)
    }
  })
  const concBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8792,
    execFileFn: (...a) => concFake.execFileFn(...a),
  })
  const starting = concBridge.start()
  await writeStarted
  const stopping = concBridge.stop()
  releaseWrite()
  await Promise.all([starting, stopping])
  assert.equal(concFake.state.config.Web, undefined, 'concurrent stop() left no leaked route')
})

test('TailscaleServeBridge never deletes a pre-existing matching route when its write is rejected', async () => {
  // `/` already points at this exact target (e.g. an operator configured it by hand,
  // or an earlier bridge run adopted it). A rejected start must leave it untouched:
  // this start never created anything, so stop() has nothing to tear down.
  const preexisting = { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8789' } } } } }
  const { state, execFileFn } = makeFakeTailscale({ config: preexisting })
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: rejectServeWrites(execFileFn),
  })
  await assert.rejects(() => bridge.start(), /access denied/)
  await bridge.stop()
  assert.equal(
    serveCallsOnly(state).some(args => args[args.length - 1] === 'off'),
    false,
    'stop() never runs serve off for a route this start did not create',
  )
  assert.deepEqual(
    state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:8789' },
    'pre-existing matching route survives a rejected start',
  )

  // Same protection when the write times out: the identical target was already live,
  // so the timeout cannot have leaked anything this run must clean up.
  const timeoutFake = makeFakeTailscale({ config: preexisting })
  const timeoutBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: timeoutAfterServeWrites(timeoutFake.execFileFn),
  })
  await assert.rejects(() => timeoutBridge.start(), /ETIMEDOUT/)
  await timeoutBridge.stop()
  assert.equal(
    serveCallsOnly(timeoutFake.state).some(args => args[args.length - 1] === 'off'),
    false,
    'a timeout over a pre-existing identical route is not ownership either',
  )
  assert.deepEqual(
    timeoutFake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:8789' },
  )

  // Meanwhile a partial timeout on a FRESH creation still cleans up: ownership was
  // claimed before the write because `/` was empty.
  const freshFake = makeFakeTailscale()
  const freshBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: timeoutAfterServeWrites(freshFake.execFileFn),
  })
  await assert.rejects(() => freshBridge.start(), /ETIMEDOUT/)
  await freshBridge.stop()
  assert.equal(freshFake.state.config.Web, undefined, 'partial-timeout route on a fresh port is still cleaned up')
})

test('TailscaleServeBridge adopts previousTargets, preserves them on rejected writes, and reports lifecycle hooks', async () => {
  // 1. Unclean-exit recovery: the port still proxies a previous run's ephemeral port.
  // It is recognized as ours, replaced with the current target, and removed on stop.
  const stale = { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } }
  const recover = makeFakeTailscale({ config: stale })
  const events = []
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: recover.execFileFn,
    previousTargets: ['http://127.0.0.1:40001'],
    onBeforeWrite: target => events.push(['before', target]),
    onWriteSucceeded: target => events.push(['succeeded', target]),
    onRouteRemoved: () => events.push(['removed']),
  })
  await bridge.start()
  assert.deepEqual(
    recover.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:40002' },
    'stale previous-target route is replaced with the current target instead of blocking recovery',
  )
  assert.deepEqual(events, [['before', 'http://127.0.0.1:40002'], ['succeeded', 'http://127.0.0.1:40002']])
  await bridge.stop()
  assert.equal(recover.state.config.Web, undefined, 'the adopted route is removed on stop')
  assert.deepEqual(events.at(-1), ['removed'], 'teardown confirms removal to the host')

  // 2. Rejected replacement: the write never lands, so the stale 40001 route — and
  //    the persisted record keeping it adoptable — must survive for the next retry.
  const rejected = makeFakeTailscale({ config: stale })
  const rejectedEvents = []
  const rejectingBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: rejectServeWrites(rejected.execFileFn),
    previousTargets: ['http://127.0.0.1:40001'],
    onBeforeWrite: target => rejectedEvents.push(['before', target]),
    onWriteSucceeded: target => rejectedEvents.push(['succeeded', target]),
    onRouteRemoved: () => rejectedEvents.push(['removed']),
  })
  await assert.rejects(() => rejectingBridge.start(), /access denied/)
  await rejectingBridge.stop()
  assert.deepEqual(
    rejected.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:40001' },
    'rejected replacement leaves the stale previous-target route in place',
  )
  assert.equal(
    serveCallsOnly(rejected.state).some(args => args[args.length - 1] === 'off'),
    false,
    'teardown never deletes an untouched previous-generation target',
  )
  assert.deepEqual(rejectedEvents, [['before', 'http://127.0.0.1:40002']], 'no success and no removal: the host keeps its previous targets')

  // 3. Write applied but timed out: 40001 was already overwritten with 40002, so the
  //    leaked 40002 mount IS this run's — stop() cleans it up and reports removal.
  const timed = makeFakeTailscale({ config: stale })
  const timedEvents = []
  const timedBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: timeoutAfterServeWrites(timed.execFileFn),
    previousTargets: ['http://127.0.0.1:40001'],
    onBeforeWrite: target => timedEvents.push(['before', target]),
    onWriteSucceeded: target => timedEvents.push(['succeeded', target]),
    onRouteRemoved: () => timedEvents.push(['removed']),
  })
  await assert.rejects(() => timedBridge.start(), /ETIMEDOUT/)
  await timedBridge.stop()
  assert.equal(timed.state.config.Web, undefined, 'a write that landed before timing out is torn down')
  assert.deepEqual(timedEvents.at(-1), ['removed'])
  assert.equal(timedEvents.some(([kind]) => kind === 'succeeded'), false, 'a timed-out write never reports success')

  // 4. Removal the bridge cannot verify must not clear the host's record: when `off`
  //    itself fails, nothing is confirmed gone.
  const failing = makeFakeTailscale()
  const failEvents = []
  const failingBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: async (bin, args) => {
      if (args[args.length - 1] === 'off') throw Object.assign(new Error('tailscaled restarting'), { stderr: 'error: tailscaled restarting\n' })
      return failing.execFileFn(bin, args)
    },
    onRouteRemoved: () => failEvents.push(['removed']),
  })
  await failingBridge.start()
  await failingBridge.stop()
  assert.deepEqual(failEvents, [], 'failed removal keeps the ownership record for recovery')
  assert.deepEqual(failing.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: 'http://127.0.0.1:40002' })

  // 5. No `/` at all after a rejected write (nothing was ever persisted anywhere):
  //    the empty port confirms the record moot, so removal is reported.
  const empty = makeFakeTailscale()
  const emptyEvents = []
  const emptyBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: rejectServeWrites(empty.execFileFn),
    onBeforeWrite: target => emptyEvents.push(['before', target]),
    onRouteRemoved: () => emptyEvents.push(['removed']),
  })
  await assert.rejects(() => emptyBridge.start(), /access denied/)
  await emptyBridge.stop()
  assert.deepEqual(emptyEvents, [['before', 'http://127.0.0.1:40002'], ['removed']], 'an empty port confirms nothing remains to recover')
})

test('TailscaleServeBridge still refuses foreign `/` apps despite previousTargets', async () => {
  // The user replaced `/` with their own app while the bridge was down: the persisted
  // record must not authorize overwriting it. previousTargets are the bridge's own
  // earlier proxies only, so a foreign target never matches them.
  const foreign = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9000' } } } } },
  })
  const bridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: foreign.execFileFn,
    previousTargets: ['http://127.0.0.1:40001'],
  })
  await assert.rejects(() => bridge.start(), /already serves another app at \//)
  assert.deepEqual(serveCallsOnly(foreign.state), [['serve', 'status', '--json']], 'never writes over the user app')
  await bridge.stop()
  assert.deepEqual(serveCallsOnly(foreign.state), [['serve', 'status', '--json']], 'never deletes it either')
  assert.deepEqual(foreign.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: 'http://127.0.0.1:9000' })

  // The bridge trusts previousTargets to belong to its own serve port; binding the
  // persisted record to its port is the host's job (covered in phone.test.js).
})

test('TailscaleServeBridge rejects non-loopback previousTargets, skips onBeforeWrite on pre-existing matching routes, guards foreground teardown, and awaits in-flight timed-out writes on stop', async () => {
  // 1. Malformed/external previousTargets (e.g. https://example.com) must never authorize overwriting `/`.
  const extFake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'https://example.com' } } } } },
  })
  const extBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 40002,
    execFileFn: extFake.execFileFn,
    previousTargets: ['https://example.com', 'http://localhost:40001', 'http://127.0.0.1:99999'],
  })
  await assert.rejects(() => extBridge.start(), /already serves another app at \//)
  assert.deepEqual(serveCallsOnly(extFake.state), [['serve', 'status', '--json']])

  // 2. Rejected write over a pre-existing matching route must NOT invoke onBeforeWrite (never claims operator route).
  const preEvents = []
  const preFake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8789' } } } } },
  })
  const preBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8789,
    execFileFn: rejectServeWrites(preFake.execFileFn),
    onBeforeWrite: t => preEvents.push(['before', t]),
    onWriteSucceeded: t => preEvents.push(['succeeded', t]),
    onRouteRemoved: () => preEvents.push(['removed']),
  })
  await assert.rejects(() => preBridge.start(), /access denied/)
  await preBridge.stop()
  assert.deepEqual(preEvents, [], 'rejected write over a pre-existing matching route must not record ownership')

  // 3. teardownOwnedRoute() refuses to run `off` if a foreground session appeared on the port.
  const fgTeardownFake = makeFakeTailscale()
  const fgTeardownBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8793,
    execFileFn: fgTeardownFake.execFileFn,
  })
  await fgTeardownBridge.start()
  fgTeardownFake.state.config.Foreground = {
    'fg-1': { TCP: { 8443: { HTTPS: true } } },
  }
  await fgTeardownBridge.stop()
  assert.equal(
    serveCallsOnly(fgTeardownFake.state).some(args => args[args.length - 1] === 'off'),
    false,
    'teardown never runs off while a foreground session occupies the port',
  )

  // 4. Concurrent stop() while an in-flight write lands and then times out still cleans up after waiting for writePromise.
  const raceFake = makeFakeTailscale()
  let releaseTimedWrite
  const writeInFlightStarted = new Promise(resolve => {
    const orig = raceFake.execFileFn
    raceFake.execFileFn = async (bin, args) => {
      if (args.includes('--bg')) {
        resolve()
        await new Promise(r => { releaseTimedWrite = r })
        await orig(bin, args)
        throw new Error('ETIMEDOUT after tailscaled persisted route')
      }
      return orig(bin, args)
    }
  })
  const raceEvents = []
  const raceBridge = new TailscaleServeBridge({
    cliPath: '/usr/local/bin/tailscale',
    servePort: 8443,
    localPort: 8794,
    execFileFn: (...a) => raceFake.execFileFn(...a),
    onRouteRemoved: () => raceEvents.push('removed'),
  })
  const raceStart = raceBridge.start()
  await writeInFlightStarted
  const raceStop = raceBridge.stop()
  releaseTimedWrite()
  await assert.rejects(() => raceStart, /ETIMEDOUT/)
  await raceStop
  assert.equal(raceFake.state.config.Web, undefined, 'stop() waited for in-flight timed-out write and cleaned up the leaked route')
  assert.deepEqual(raceEvents, ['removed'])
})
