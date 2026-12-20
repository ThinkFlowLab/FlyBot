import assert from 'node:assert/strict'
import diagnosticsChannel from 'node:diagnostics_channel'
import { EventEmitter, errorMonitor } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { installH2IdleGuard, isH2IdleTimeout } from 'ds-bot/h2-idle-guard'
import { fakeContext } from './fake-ctx.js'

function makeIdleError(message = 'socket idle timeout') {
  const error = new Error(message)
  error.name = 'InformationalError'
  error.code = 'UND_ERR_INFO'
  return error
}

function makeTestChannel(name) {
  return diagnosticsChannel.channel(`ds-bot:test:h2-idle:${name}:${Math.random().toString(36).slice(2)}`)
}

test('isH2IdleTimeout matches only undici HTTP/2 idle timeout informational errors', () => {
  assert.equal(isH2IdleTimeout(makeIdleError()), true)
  assert.equal(isH2IdleTimeout(makeIdleError('HTTP/2 socket idle timeout')), true)
  assert.equal(isH2IdleTimeout(null), false)
  assert.equal(isH2IdleTimeout(undefined), false)
  assert.equal(isH2IdleTimeout('socket idle timeout'), false)
  assert.equal(isH2IdleTimeout(Object.assign(new Error('socket idle timeout'), { code: 'UND_ERR_INFO' })), false)
  assert.equal(isH2IdleTimeout(Object.assign(new Error('socket idle timeout'), { name: 'InformationalError', code: 'UND_ERR_SOCKET' })), false)
  assert.equal(isH2IdleTimeout(makeIdleError('HTTP/2: "GOAWAY" frame received with code 0')), false)
})

test('unhandled H2 idle timeout is suppressed without touching listenerCount while real errors still throw', t => {
  const channel = makeTestChannel('basic')
  t.after(installH2IdleGuard({ channel }))

  const h2ByAlpn = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  const h2ByVersion = new EventEmitter()
  const h1Socket = new EventEmitter()

  channel.publish({ socket: h2ByAlpn, connectParams: { version: 'h1' } })
  channel.publish({ socket: h2ByVersion, connectParams: { version: 'h2' } })
  channel.publish({ socket: h1Socket, connectParams: { version: 'h1' } })

  assert.equal(h2ByAlpn.listenerCount('error'), 0)
  assert.equal(h2ByVersion.listenerCount('error'), 0)

  assert.equal(h2ByAlpn.emit('error', makeIdleError()), false)
  assert.equal(h2ByVersion.emit('error', makeIdleError()), false)

  const realError = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  assert.throws(() => h2ByAlpn.emit('error', realError), err => err === realError)

  const otherInfo = makeIdleError('HTTP/2: "frameError" received')
  assert.throws(() => h2ByAlpn.emit('error', otherInfo), err => err === otherInfo)

  // Non-H2 connections are left completely untouched.
  const idleOnH1 = makeIdleError()
  assert.throws(() => h1Socket.emit('error', idleOnH1), err => err === idleOnH1)
})

test('when an error listener is attached, idle timeout is forwarded normally', t => {
  const channel = makeTestChannel('forwarded')
  t.after(installH2IdleGuard({ channel }))

  const socket = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  channel.publish({ socket, connectParams: { version: 'h2' } })

  const seen = []
  socket.on('error', err => seen.push(err))
  assert.equal(socket.listenerCount('error'), 1)

  const idleErr = makeIdleError()
  assert.equal(socket.emit('error', idleErr), true)
  assert.deepEqual(seen, [idleErr])
})

test('errorMonitor listeners still observe suppressed H2 idle timeouts and can attach an error listener for the same emit', t => {
  const channel = makeTestChannel('error-monitor')
  t.after(installH2IdleGuard({ channel }))

  const socket = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  channel.publish({ socket, connectParams: { version: 'h2' } })

  const monitored = []
  socket.on(errorMonitor, err => monitored.push(err))

  const idleErr = makeIdleError()
  assert.equal(socket.emit('error', idleErr), false)
  assert.deepEqual(monitored, [idleErr])

  // Node checks error listeners AFTER invoking errorMonitor; a listener added inside errorMonitor receives this error.
  const socket2 = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  channel.publish({ socket: socket2, connectParams: { version: 'h2' } })
  const received = []
  socket2.on(errorMonitor, () => {
    socket2.once('error', err => received.push(err))
  })
  const idleErr2 = makeIdleError()
  assert.equal(socket2.emit('error', idleErr2), true)
  assert.deepEqual(received, [idleErr2])
})

test('read-only configurable emit (own or inherited) is still guarded via Object.defineProperty and restored on release', t => {
  const channel = makeTestChannel('readonly-emit')
  const release = installH2IdleGuard({ channel })
  t.after(release)

  const ownReadonly = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  Object.defineProperty(ownReadonly, 'emit', {
    value: EventEmitter.prototype.emit,
    writable: false,
    configurable: true,
  })
  channel.publish({ socket: ownReadonly, connectParams: { version: 'h2' } })
  assert.equal(ownReadonly.emit('error', makeIdleError()), false)

  const proto = Object.create(EventEmitter.prototype)
  Object.defineProperty(proto, 'emit', {
    value: EventEmitter.prototype.emit,
    writable: false,
    configurable: true,
  })
  const inheritedReadonly = Object.assign(Object.create(proto), { alpnProtocol: 'h2' })
  EventEmitter.call(inheritedReadonly)
  channel.publish({ socket: inheritedReadonly, connectParams: { version: 'h2' } })
  assert.equal(inheritedReadonly.emit('error', makeIdleError()), false)

  release()
  assert.equal(Object.getOwnPropertyDescriptor(ownReadonly, 'emit')?.writable, false)
  assert.equal(ownReadonly.emit, EventEmitter.prototype.emit)
  assert.equal(Object.hasOwn(inheritedReadonly, 'emit'), false)
})

test('coexisting with a listenerCount<=1 error guard (e.g. DSH relay-h2-idle) never swallows real errors', async t => {
  const channel = makeTestChannel('coexist')
  t.after(installH2IdleGuard({ channel }))

  const socket = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  channel.publish({ socket, connectParams: { version: 'h2' } })

  // Mirror DSH relay-h2-idle's error listener behavior: rethrow when it is the sole error listener.
  const rethrown = []
  socket.on('error', (error) => {
    if (isH2IdleTimeout(error)) return
    if (socket.listenerCount('error') <= 1) rethrown.push(error)
  })

  socket.emit('error', makeIdleError())
  assert.deepEqual(rethrown, [])

  const realError = Object.assign(new Error('TLS handshake failed'), { code: 'ERR_TLS' })
  socket.emit('error', realError)
  assert.deepEqual(rethrown, [realError])
})

test('H2 Socket opened before guard activation is still protected via prototype guard and restored on release', async t => {
  const hadOwnBefore = Object.hasOwn(Socket.prototype, 'emit')
  // Create a Socket BEFORE installH2IdleGuard() — mirrors connections opened in DSH before ds-bot activates.
  const preExisting = new Socket()
  preExisting.alpnProtocol = 'h2'
  t.after(() => { if (!preExisting.destroyed) preExisting.destroy() })

  const release = installH2IdleGuard()
  t.after(release)

  const monitored = []
  preExisting.on(errorMonitor, err => monitored.push(err))
  const idleErr = makeIdleError()
  preExisting.destroy(idleErr)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(preExisting.destroyed, true)
  assert.deepEqual(monitored, [idleErr])

  // Real errors on a Socket still throw when unhandled.
  const otherSocket = new Socket()
  otherSocket.alpnProtocol = 'h2'
  t.after(() => otherSocket.destroy())
  const realErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  assert.throws(() => otherSocket.emit('error', realErr), err => err === realErr)

  // Non-H2 Socket is not affected even for an idle error shape.
  const h1Socket = new Socket()
  t.after(() => h1Socket.destroy())
  assert.throws(() => h1Socket.emit('error', makeIdleError()), { code: 'UND_ERR_INFO' })

  release()
  assert.equal(Object.hasOwn(Socket.prototype, 'emit'), hadOwnBefore)
})

test('two Cordis scopes share the guard and releasing both unsubscribes and restores transparency', async () => {
  const channel = makeTestChannel('scopes')
  const first = new Context()
  const second = new Context()
  first.effect(() => installH2IdleGuard({ channel }))
  second.effect(() => installH2IdleGuard({ channel }))

  const socket = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
  channel.publish({ socket, connectParams: { version: 'h2' } })
  assert.equal(channel.hasSubscribers, true)

  await first.fiber.dispose()
  assert.equal(channel.hasSubscribers, true)
  assert.equal(socket.emit('error', makeIdleError()), false)

  await second.fiber.dispose()
  assert.equal(channel.hasSubscribers, false)
  const idleErr = makeIdleError()
  assert.throws(() => socket.emit('error', idleErr), err => err === idleErr)
})

test('plugin activation installs the global guard and dispose restores Socket.prototype cleanly', async t => {
  const connected = diagnosticsChannel.channel('undici:client:connected')
  const hadBefore = connected.hasSubscribers
  const hadOwnEmitBefore = Object.hasOwn(Socket.prototype, 'emit')
  const plugin = await import('ds-bot')
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-h2-idle-'))
  const ctx = fakeContext()
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  try {
    await plugin.apply(ctx, { home })
    assert.equal(connected.hasSubscribers, true)
    assert.equal(Object.hasOwn(Socket.prototype, 'emit'), true)
    const socket = Object.assign(new EventEmitter(), { alpnProtocol: 'h2' })
    connected.publish({ socket, connectParams: { version: 'h2' } })
    assert.equal(socket.emit('error', makeIdleError()), false)
  } finally {
    await ctx.dispose()
  }
  assert.equal(connected.hasSubscribers, hadBefore)
  assert.equal(Object.hasOwn(Socket.prototype, 'emit'), hadOwnEmitBefore)
})
