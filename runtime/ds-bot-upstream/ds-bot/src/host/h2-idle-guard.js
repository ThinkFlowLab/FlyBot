import diagnosticsChannel from 'node:diagnostics_channel'
import { errorMonitor } from 'node:events'
import { Socket } from 'node:net'
import { TLSSocket } from 'node:tls'

const CONNECTED_CHANNEL = 'undici:client:connected'
// The desktop Host and its loaded plugin can resolve different copies of this package.
const GLOBAL_STATE = Symbol.for('ds-bot.h2IdleGuard.state')
const ACQUIRE = Symbol.for('ds-bot.h2IdleGuard.acquire')
const channelStates = new WeakMap()

export function isH2IdleTimeout(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false
  return error.name === 'InformationalError'
    && error.code === 'UND_ERR_INFO'
    && typeof error.message === 'string'
    && error.message.includes('socket idle timeout')
}

function isH2Connection(message) {
  if (message === null || typeof message !== 'object') return false
  const { socket, connectParams } = message
  if (socket === null || typeof socket !== 'object' || typeof socket.emit !== 'function') return false
  return socket.alpnProtocol === 'h2' || connectParams?.version === 'h2'
}

function hasListener(emitter, event) {
  try {
    return typeof emitter?.listenerCount === 'function' && emitter.listenerCount(event) > 0
  } catch {
    return false
  }
}

function defineEmit(target, fn) {
  try {
    Object.defineProperty(target, 'emit', {
      value: fn,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    return true
  } catch {
    return false
  }
}

function restoreEmit(target, hadOwn, previousDescriptor) {
  try {
    if (hadOwn) Object.defineProperty(target, 'emit', previousDescriptor)
    else delete target.emit
  } catch {
    // Best-effort restore on non-configurable exotic targets.
  }
}

// Wrap `emit` on Socket/TLSSocket prototypes (plus any non-Socket emitter announced on
// `undici:client:connected`) rather than attaching a socket `'error'` listener:
// - covers HTTP/2 TLS sockets that were already open before the plugin activated (via
//   `socket.alpnProtocol === 'h2'`), as well as newly connected h2/h2c sockets;
// - leaves `socket.listenerCount('error')` untouched, so other guards (e.g. DSH's
//   `relay-h2-idle` listener) still observe the true listener count and never suppress
//   real socket errors;
// - preserves Node's `EventEmitter.errorMonitor` contract before suppressing an unhandled
//   informational idle timeout that would otherwise kill the Host (#3466).
function installEmitGuard(target, isTargetH2) {
  const original = target?.emit
  if (typeof original !== 'function') return () => {}
  if (original[ACQUIRE]) return original[ACQUIRE]()

  const hadOwn = Object.hasOwn(target, 'emit')
  const previousDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(target, 'emit') : undefined
  const owners = new Set()

  function acquire() {
    const release = () => {
      if (owners.delete(release) && owners.size === 0 && target.emit === guardedEmit) {
        restoreEmit(target, hadOwn, previousDescriptor)
      }
    }
    owners.add(release)
    return release
  }

  function guardedEmit(event, ...args) {
    if (
      event === 'error'
      && owners.size > 0
      && isH2IdleTimeout(args[0])
      && isTargetH2(this)
      && !hasListener(this, 'error')
    ) {
      if (hasListener(this, errorMonitor)) {
        original.call(this, errorMonitor, ...args)
        if (hasListener(this, 'error')) {
          for (const listener of this.rawListeners('error')) {
            if (typeof listener.listener === 'function') {
              this.removeListener('error', listener)
              listener.listener.apply(this, args)
            } else {
              listener.apply(this, args)
            }
          }
          return true
        }
      }
      return false
    }
    return original.apply(this, arguments)
  }

  Object.defineProperty(guardedEmit, ACQUIRE, { value: acquire })
  if (!defineEmit(target, guardedEmit)) return () => {}
  return acquire()
}

function createState(channel, guardPrototypes) {
  const h2Sockets = new WeakSet()
  const wrappedEmitters = new WeakSet()
  const instanceCleanups = new Set()
  const isTrackedH2 = (socket) => socket?.alpnProtocol === 'h2' || h2Sockets.has(socket)

  const state = {
    channel,
    guardPrototypes,
    h2Sockets,
    owners: new Set(),
    prototypeReleases: [],
    instanceCleanups,
    subscribed: false,
    onConnected(message) {
      if (state.owners.size === 0 || !isH2Connection(message)) return
      const { socket } = message
      h2Sockets.add(socket)
      if (guardPrototypes && socket instanceof Socket) return
      if (wrappedEmitters.has(socket)) return
      const original = socket.emit
      if (typeof original !== 'function') return
      const hadOwn = Object.hasOwn(socket, 'emit')
      const previousDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(socket, 'emit') : undefined
      wrappedEmitters.add(socket)
      function guardedInstanceEmit(event, ...args) {
        if (
          event === 'error'
          && state.owners.size > 0
          && isH2IdleTimeout(args[0])
          && isTrackedH2(this)
          && !hasListener(this, 'error')
        ) {
          if (hasListener(this, errorMonitor)) {
            original.call(this, errorMonitor, ...args)
            if (hasListener(this, 'error')) {
              for (const listener of this.rawListeners('error')) {
                if (typeof listener.listener === 'function') {
                  this.removeListener('error', listener)
                  listener.listener.apply(this, args)
                } else {
                  listener.apply(this, args)
                }
              }
              return true
            }
          }
          return false
        }
        return original.apply(this, arguments)
      }
      if (!defineEmit(socket, guardedInstanceEmit)) {
        wrappedEmitters.delete(socket)
        return
      }
      const ref = new WeakRef(socket)
      const cleanup = () => {
        const target = ref.deref()
        if (target !== undefined) {
          if (target.emit === guardedInstanceEmit) restoreEmit(target, hadOwn, previousDescriptor)
          wrappedEmitters.delete(target)
        }
      }
      instanceCleanups.add(cleanup)
    },
  }
  return state
}

function stateFor(channel) {
  if (channel === undefined) {
    let state = globalThis[GLOBAL_STATE]
    if (state === undefined) {
      state = createState(diagnosticsChannel.channel(CONNECTED_CHANNEL), true)
      globalThis[GLOBAL_STATE] = state
    }
    return state
  }
  let state = channelStates.get(channel)
  if (state === undefined) {
    state = createState(channel, false)
    channelStates.set(channel, state)
  }
  return state
}

function armPrototypes(state) {
  if (!state.guardPrototypes || state.prototypeReleases.length > 0) return
  const isTrackedH2 = (socket) => socket?.alpnProtocol === 'h2' || state.h2Sockets.has(socket)
  state.prototypeReleases.push(installEmitGuard(Socket.prototype, isTrackedH2))
  if (TLSSocket && Object.hasOwn(TLSSocket.prototype, 'emit')) {
    state.prototypeReleases.push(installEmitGuard(TLSSocket.prototype, isTrackedH2))
  }
}

function disarmPrototypes(state) {
  for (const release of state.prototypeReleases) release()
  state.prototypeReleases.length = 0
  for (const cleanup of state.instanceCleanups) cleanup()
  state.instanceCleanups.clear()
}

export function installH2IdleGuard(options = {}) {
  const state = stateFor(options.channel)
  if (!state.subscribed) {
    state.channel.subscribe(state.onConnected)
    state.subscribed = true
  }
  armPrototypes(state)
  const release = () => {
    if (!state.owners.delete(release)) return
    if (state.owners.size === 0) {
      if (state.subscribed) {
        state.channel.unsubscribe(state.onConnected)
        state.subscribed = false
      }
      disarmPrototypes(state)
    }
  }
  state.owners.add(release)
  return release
}
