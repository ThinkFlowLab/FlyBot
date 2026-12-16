import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection, type AddressInfo } from 'node:net'
import { isAbsolute } from 'node:path'
import { AccountAuthenticator, type AccountAuthConfig } from './auth.ts'
import { Gateway, type GatewayOptions } from './gateway.ts'
import { DeviceStore } from './store.ts'
import { LINK_PATH } from '../src/frames.ts'
import { createUpgradeRejector, normalizeUpgradeRejectTimeoutMs } from '../src/upgrade-reject.ts'
import { serveWeb } from './web.ts'

export { LINK_PATH }
export type { AccountAuthConfig, AuthMode } from './auth.ts'

export interface RelayServerOptions extends Omit<GatewayOptions, 'store' | 'serverVersion' | 'accountAuth'> {
  port?: number
  host?: string
  /**
   * Optional POSIX Unix domain socket path; avoids loopback TCP overhead behind a local TLS proxy.
   * Must be an absolute path that round-trips cleanly through `ws+unix://<path>:/v1/link` without
   * percent-encoding or `:` separators, and fits within the platform `sun_path` limit.
   * Pair with `trustProxy: true` and `X-Forwarded-For` so per-address rate limits do not collapse to `"unknown"`.
   */
  socketPath?: string
  /** File mode applied to `socketPath` on POSIX hosts (default 0o660; confine parent directory permissions). */
  socketMode?: number
  dataFile?: string
  webDir?: string
  accountAuth?: AccountAuthConfig
}

export interface RelayServer {
  /** The WebSocket address phones and computers connect to. */
  url: string
  close(): Promise<void>
}

const VERSION = 'ds-bot-link/0.1.0'
const SOCKET_PROBE_TIMEOUT_MS = 500
const DEFAULT_LAST_SEEN_TOUCH_MS = 3_600_000

function validateSocketPath(socketPath: string): void {
  if (process.platform === 'win32') {
    throw new Error('Unix domain socket listening is only supported on POSIX platforms.')
  }
  const maxBytes = process.platform === 'darwin' ? 103 : 107
  if (Buffer.byteLength(socketPath, 'utf8') > maxBytes) {
    throw new Error(`Invalid Unix socket path "${socketPath}": exceeds ${maxBytes}-byte sun_path limit.`)
  }
  const expectedPathname = `${socketPath}:${LINK_PATH}`
  let parsedPathname = ''
  try {
    parsedPathname = new URL(`ws+unix://${expectedPathname}`).pathname
  } catch { /* fall through to validation error */ }
  const unencodedPath = /^[A-Za-z0-9\-._~!$&'()*+,;=@/]+$/.test(socketPath)
  if (!isAbsolute(socketPath) || socketPath.includes(':') || !unencodedPath || parsedPathname !== expectedPathname) {
    throw new Error(`Invalid Unix socket path "${socketPath}": must be absolute, contain no ":", and require no URL percent-encoding.`)
  }
}

function probeLiveSocket(socketPath: string): Promise<'live' | 'stale' | 'unknown'> {
  return new Promise(resolve => {
    const conn = createConnection({ path: socketPath })
    let settled = false
    const done = (result: 'live' | 'stale' | 'unknown'): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      conn.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => done('unknown'), SOCKET_PROBE_TIMEOUT_MS)
    timer.unref()
    conn.once('connect', () => done('live'))
    conn.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') done('stale')
      else done('unknown')
    })
  })
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  let stat
  try {
    stat = lstatSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isSocket()) {
    throw new Error(`Refusing to remove non-socket path: ${socketPath}`)
  }
  const state = await probeLiveSocket(socketPath)
  if (state === 'live') {
    throw Object.assign(new Error(`Unix socket is already in use: ${socketPath}`), { code: 'EADDRINUSE' })
  }
  if (state !== 'stale') {
    throw new Error(`Refusing to remove socket with unknown state: ${socketPath}`)
  }
  try {
    unlinkSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function removeOwnSocket(socketPath: string, expectedIno: number): void {
  let stat
  try {
    stat = lstatSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isSocket() || stat.ino !== expectedIno) return
  unlinkSync(socketPath)
}

export async function startRelayServer(options: RelayServerOptions = {}): Promise<RelayServer> {
  const { port: listenPort, host, socketPath, socketMode, upgradeRejectTimeoutMs, dataFile, webDir, accountAuth: authConfig, ...limits } = options
  const rejectDestroyMs = normalizeUpgradeRejectTimeoutMs(upgradeRejectTimeoutMs)
  if (socketPath) {
    validateSocketPath(socketPath)
    if (!limits.trustProxy) {
      console.warn('DS Bot link Server: socketPath is enabled without trustProxy=true; all clients will share one per-address rate-limit bucket ("unknown").')
    }
    await prepareSocketPath(socketPath)
  }
  const accountAuth = authConfig ? new AccountAuthenticator(authConfig) : undefined
  const lastSeenTouchMs = limits.deviceTtlMs !== undefined
    ? Math.min(DEFAULT_LAST_SEEN_TOUCH_MS, Math.max(0, Math.floor(limits.deviceTtlMs / 2)))
    : undefined
  const store = new DeviceStore(dataFile, lastSeenTouchMs !== undefined ? { lastSeenTouchMs } : undefined)
  const gateway = new Gateway({ ...limits, upgradeRejectTimeoutMs: rejectDestroyMs, store, serverVersion: VERSION, accountAuth })
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
      return
    }
    if (req.method === 'GET' && pathname === '/v1/auth-info') {
      const info = accountAuth?.info() ?? { authMode: 'off' }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }).end(JSON.stringify(info))
      return
    }
    if (webDir && serveWeb(req, res, webDir, { authOrigin: accountAuth?.authOrigin })) return
    res.writeHead(404).end()
  })
  const upgradeRejector = createUpgradeRejector(rejectDestroyMs)
  let closed = false
  server.on('upgrade', (req, socket, head) => {
    if (socket.destroyed || socket.closed) return
    if (closed) {
      socket.on('error', () => {})
      try { socket.destroy() } catch {}
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://local').pathname
    } catch {
      upgradeRejector.reject(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    if (pathname !== LINK_PATH) {
      upgradeRejector.reject(socket, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    gateway.handleUpgrade(req, socket, head)
  })
  let url: string
  let socketIno: number | undefined
  try {
    if (socketPath) {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => { server.off('error', reject); resolve() })
      })
      // Capture the inode before chmod: if chmod (or anything else below) throws, the
      // catch block must still be able to remove the socket file this listen created.
      socketIno = lstatSync(socketPath).ino
      chmodSync(socketPath, socketMode ?? 0o660)
      url = `ws+unix://${socketPath}:${LINK_PATH}`
    } else {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(listenPort ?? 0, host ?? '127.0.0.1', () => { server.off('error', reject); resolve() })
      })
      const { address, port } = server.address() as AddressInfo
      const shown = address.includes(':') ? `[${address}]` : address
      url = `ws://${shown}:${port}${LINK_PATH}`
    }
  } catch (error) {
    closed = true
    gateway.close()
    upgradeRejector.destroyAll()
    if (server.listening) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    if (socketPath && socketIno !== undefined) {
      try { removeOwnSocket(socketPath, socketIno) } catch { /* best-effort cleanup */ }
    }
    throw error
  }
  return {
    url,
    async close() {
      if (closed) return
      closed = true
      gateway.close()
      try {
        store.flush()
      } finally {
        upgradeRejector.destroyAll()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
        if (socketPath && socketIno !== undefined) {
          try { removeOwnSocket(socketPath, socketIno) } catch { /* best-effort cleanup */ }
        }
      }
    },
  }
}
