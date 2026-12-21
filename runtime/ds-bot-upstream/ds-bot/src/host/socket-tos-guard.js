import { Socket } from 'node:net'
import { constants } from 'node:os'
import { TLSSocket } from 'node:tls'

// The desktop Host and its loaded plugin can have different copies of this package.
const ACQUIRE = Symbol.for('ds-bot.socketTosGuard.acquire')
const METHODS = ['setTypeOfService', 'setTOS']
const TOS_CODES = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOPROTOOPT'])
const TOS_ERRNOS = new Set()
for (const code of TOS_CODES) {
  const errno = constants.errno[code]
  if (typeof errno === 'number') {
    TOS_ERRNOS.add(errno)
    TOS_ERRNOS.add(-errno)
  }
}
const SYSCALLS = new Set(['setTypeOfService', 'setTOS'])
const MESSAGE = /^(?:setTypeOfService|setTOS) (?:EINVAL|ENOTSUP|EOPNOTSUPP|ENOPROTOOPT)\b/u

function tolerable(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false
  const message = typeof error.message === 'string' ? error.message : ''
  const messageMatches = MESSAGE.test(message)
  if (typeof error.syscall === 'string' && !SYSCALLS.has(error.syscall)) return false
  if (typeof error.syscall !== 'string' && !messageMatches) return false
  if (typeof error.code === 'string' && !TOS_CODES.has(error.code)) return false
  if (typeof error.errno === 'number' && !TOS_ERRNOS.has(error.errno)) return false
  return TOS_CODES.has(error.code) || TOS_ERRNOS.has(error.errno) || messageMatches
}

// Node caches a requested TOS value in a private symbol and applies it again when the
// connection opens. A best-effort value that failed must not be retried there: the retry
// emits a socket error outside the setter this guard wraps.
function clearCachedTypeOfService(socket) {
  if (socket === null || (typeof socket !== 'object' && typeof socket !== 'function')) return
  for (const key of Object.getOwnPropertySymbols(socket)) {
    if (key.description === 'kSetTOS') socket[key] = undefined
  }
}

function installMethodGuard(target, method) {
  const original = target?.[method]
  if (typeof original !== 'function') return () => {}
  if (original[ACQUIRE]) return original[ACQUIRE]()

  const owners = new Set()
  function acquire() {
    const release = () => {
      if (owners.delete(release) && owners.size === 0 && target[method] === guarded) {
        target[method] = original
      }
    }
    owners.add(release)
    return release
  }

  // Node's bundled Undici sets TOS while writing an HTTP/1.1 request. On macOS
  // the socket option can fail even though the request can proceed (#2051, #3038, #3070).
  function guarded(tos) {
    try {
      return original.call(this, tos)
    } catch (error) {
      // A later wrapper may still call this one after the last owner has unloaded.
      if (owners.size > 0 && tolerable(error)) {
        clearCachedTypeOfService(this)
        return this
      }
      throw error
    }
  }
  Object.defineProperty(guarded, ACQUIRE, { value: acquire })
  target[method] = guarded
  return acquire()
}

function installTargetGuard(target) {
  const releases = METHODS.map(method => installMethodGuard(target, method))
  return () => { for (const release of releases) release() }
}

export function installSocketTosGuard(target) {
  if (target !== undefined) return installTargetGuard(target)
  if (process.platform !== 'darwin') return () => {}

  // TLSSocket normally inherits Socket.prototype. Some runtime versions give it an own
  // setter instead, so guard that override as well rather than assuming the chain shape.
  const tlsMethods = TLSSocket ? METHODS.filter(method => Object.hasOwn(TLSSocket.prototype, method)) : []
  const releases = [installTargetGuard(Socket.prototype)]
  for (const method of tlsMethods) releases.push(installMethodGuard(TLSSocket.prototype, method))
  return () => { for (const release of releases) release() }
}
