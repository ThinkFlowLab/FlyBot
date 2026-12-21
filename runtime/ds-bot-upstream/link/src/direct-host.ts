import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  LINK_PATH,
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES,
  PROTOCOL_VERSION,
  RELAY_BINARY_CAPABILITY,
  RELAY_CAPABILITY,
  SecureMessageCodec,
  createControlFrame,
  createMessage,
  decodeBinaryRelayFrame,
  decodeControlFrame,
  decodeMessageWithBinary,
  encodeBinaryRelayFrame,
  encodeControlFrame,
  encodeMessage,
  isBinaryReply,
  utf8ByteLength,
  uuidBytesToHex,
  uuidToBytes,
  type ConnectRequestPayload,
  type ControlFrame,
  type ControlFrameByteLimits,
  type ControlFrameType,
  type HelloAckPayload,
  type HelloPayload,
  type RelayPayload,
  type RemoteMessage,
  type RpcRequestPayload,
  type SecureHandshakePayload,
} from './frames.ts'
import type { HostLinkStatus, HostRequest } from './host.ts'
import { deviceIdFor, fromBase64Url, toBase64Url } from './keys.ts'
import { NoiseIkSession, createNoisePrologue } from './noise.ts'
import { BINARY_RPC_FEATURE, decodeHandshakeHello, encodeHandshakeHello, type HandshakeHello } from './pairing.ts'
import type { DeviceIdentity } from './secure-transport.ts'
import { waitForRelayCapacity } from './transport.ts'
import { closeSocketWithHardDeadline } from './socket-close.ts'
import { createUpgradeRejector, type UpgradeRejector } from './upgrade-reject.ts'

export interface DirectHostLinkOptions {
  /** Interface IP to bind to (e.g. '127.0.0.1' for SSH/Tailscale Serve, or Tailscale IP '100.x.y.z'). */
  host: string
  /** TCP port to listen on (0 picks an ephemeral port). */
  port: number
  identity: DeviceIdentity
  name?: string
  /** Whether a device may start a handshake. */
  admits(deviceId: string, identityKey: string): boolean
  /** The final check, with what the phone sent inside the encrypted handshake. */
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean | Promise<boolean>
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  maxTunnels?: number
  /** Half-open Noise handshakes across the listener; a full pool evicts the oldest. */
  maxPendingTunnels?: number
  /** Half-open Noise handshakes claiming one device; a full bucket evicts the oldest. */
  maxPendingTunnelsPerDevice?: number
  maxSocketsPerAddress?: number
  handshakeTimeoutMs?: number
  connectTimeoutMs?: number
  /** Grace period before a rejected upgrade socket is destroyed when the peer never finishes the close handshake (default 1000 ms). */
  upgradeRejectTimeoutMs?: number
  onStatus?: (status: HostLinkStatus) => void
  onReadyCount?: (count: number) => void
}

interface DirectTunnel {
  connectionId: string
  connectionIdBytes?: Uint8Array
  connectionIdHex?: string
  binaryRelay: boolean
  binaryRpc: boolean
  ws: WebSocket
  deviceId: string
  identityKey: string
  noise: NoiseIkSession
  stage: 'accepted' | 'handshake' | 'ready'
  incoming: SecureMessageCodec
  outgoing: SecureMessageCodec
  counter: number
  lastCounter: number
  sendTail: Promise<void>
  calls: Map<string, AbortController>
  handshakeTimer?: ReturnType<typeof setTimeout>
  readyReserved?: boolean
  emitPending?: number
}

interface ClientPeer {
  ws: WebSocket
  address: string
  deviceId?: string
  identityKey?: string
  helloDone: boolean
  binaryRelay: boolean
  lastPong: number
  acceptedAt: number
  retired: boolean
  record: PhysicalSocket
  nonce?: string
  helloTimer?: ReturnType<typeof setTimeout>
  connectTimer?: ReturnType<typeof setTimeout>
  tunnel?: DirectTunnel
}

interface PhysicalSocket {
  socket: Duplex
  address: string
  openedAt: number
  admissionOverdraft: boolean
  generation: number
}
const SERVER_VERSION = 'ds-bot-direct/0.1.0'
const MAX_CALLS_PER_TUNNEL = 32
const MAX_EMIT_PENDING = 256
const HEARTBEAT_MS = 25_000
const HELLO_TIMEOUT_MS = 10_000
const CONNECT_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 15_000
const SOCKET_CLOSE_DEADLINE_MS = 250
const DEFAULT_MAX_PENDING_TUNNELS = 32
const DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE = 4
const LIMITS: ControlFrameByteLimits = {
  maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
  maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES,
}

class DirectError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * Direct host-side `/v1/link` listener for Tailscale, SSH tunnels, and local networks.
 * Speaks the exact same control + Noise IK E2E encrypted protocol as the Relay path
 * without needing an external Relay Server.
 */
export class DirectHostLink {
  private readonly options: DirectHostLinkOptions
  private upgradeRejector: UpgradeRejector
  private server?: Server
  private wss?: WebSocketServer
  private heartbeat?: ReturnType<typeof setInterval>
  private readonly peers = new Set<ClientPeer>()
  private readonly pendingTunnels = new Map<string, DirectTunnel>()
  private readonly readyTunnels = new Map<string, DirectTunnel>()
  private readonly socketsByAddr = new Map<string, number>()
  private readonly physicalSockets = new Set<PhysicalSocket>()
  private admissionOverdrafts = 0
  private generation = 0
  private running = false
  private currentStatus: HostLinkStatus = 'stopped'
  private lastError?: string
  private boundHost?: string
  private boundPort?: number
  private startPromise?: Promise<void>
  private stopPromise?: Promise<void>
  private readonly statusWaiters = new Set<() => void>()

  constructor(options: DirectHostLinkOptions) {
    if (typeof options.host !== 'string' || options.host.trim() === '') {
      throw new Error('DirectHostLink requires an explicit bind host (e.g. 127.0.0.1 or a Tailscale IP).')
    }
    if (deviceIdFor(options.identity.publicKey) !== options.identity.deviceId) {
      throw new Error('The computer\'s device id does not match its identity key.')
    }
    this.options = { ...options, host: options.host.trim() }
    this.upgradeRejector = createUpgradeRejector(options.upgradeRejectTimeoutMs)
  }

  get status(): HostLinkStatus { return this.currentStatus }
  get error(): string | undefined { return this.lastError }
  get authError(): string | undefined { return undefined }
  get listeningHost(): string | undefined { return this.boundHost }
  get listeningPort(): number | undefined { return this.boundPort }

  get url(): string | undefined {
    if (this.boundHost === undefined || this.boundPort === undefined) return undefined
    const shown = this.boundHost.includes(':') ? `[${this.boundHost}]` : this.boundHost
    return `ws://${shown}:${this.boundPort}${LINK_PATH}`
  }

  reconnectNow(): void {
    // Direct listener stays bound; nothing to reconnect unless stopped.
  }

  start(): void {
    if (this.running) return
    const gen = ++this.generation
    this.running = true
    this.stopPromise = undefined
    this.lastError = undefined
    this.setStatus('connecting')
    this.startPromise = this.listen(gen)
  }

  async waitOnline(timeoutMs = 10_000): Promise<void> {
    const started = Date.now()
    while (this.currentStatus !== 'online') {
      if (this.currentStatus === 'offline' || this.currentStatus === 'stopped') {
        throw new Error(this.lastError ?? 'The direct listener could not start.')
      }
      const left = timeoutMs - (Date.now() - started)
      if (left <= 0) throw new Error('The direct listener did not start in time.')
      await new Promise<void>(resolve => {
        const done = (): void => {
          clearTimeout(timer)
          this.statusWaiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, left)
        this.statusWaiters.add(done)
      })
    }
  }

  async stop(): Promise<void> {
    if (!this.running && this.stopPromise !== undefined) return this.stopPromise
    const stoppedGen = this.generation
    const stopToken = ++this.generation
    this.running = false
    const pending = this.startPromise
    this.startPromise = undefined
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
    for (const peer of [...this.peers]) {
      if (peer.record.generation <= stoppedGen) this.closePeer(peer)
    }
    const rejector = this.upgradeRejector
    this.upgradeRejector = createUpgradeRejector(this.options.upgradeRejectTimeoutMs)
    rejector.destroyAll()
    this.destroyPhysicalSockets(stoppedGen)
    const wss = this.wss
    this.wss = undefined
    wss?.close()
    const server = this.server
    this.server = undefined
    this.boundHost = undefined
    this.boundPort = undefined

    const closing = (async () => {
      if (server !== undefined) {
        server.closeAllConnections()
        await new Promise<void>(resolve => {
          if (!server.listening) {
            try { server.close(() => resolve()) } catch { resolve() }
            return
          }
          server.close(() => resolve())
        })
      }
      if (pending !== undefined) await pending.catch(() => {})
      for (const peer of [...this.peers]) {
        if (peer.record.generation <= stoppedGen) this.closePeer(peer)
      }
      rejector.destroyAll()
      this.destroyPhysicalSockets(stoppedGen)
      if (this.generation === stopToken) {
        this.boundHost = undefined
        this.boundPort = undefined
        this.setStatus('stopped')
      }
    })()

    this.stopPromise = closing
    try {
      await closing
    } finally {
      if (this.stopPromise === closing) this.stopPromise = undefined
    }
  }

  private cleanupListener(
    gen: number,
    server: Server | undefined,
    wss: WebSocketServer | undefined,
    rejector: UpgradeRejector | undefined,
  ): void {
    for (const peer of [...this.peers]) {
      if (peer.record.generation === gen) this.closePeer(peer)
    }
    rejector?.destroyAll()
    this.destroyPhysicalSockets(gen, true)
    if (this.wss === wss) this.wss = undefined
    try { wss?.close() } catch {}
    if (this.server === server) this.server = undefined
    if (server !== undefined) {
      try { server.closeAllConnections() } catch {}
      try { server.close() } catch {}
    }
    if (this.generation === gen) {
      if (this.heartbeat !== undefined) {
        clearInterval(this.heartbeat)
        this.heartbeat = undefined
      }
      this.boundHost = undefined
      this.boundPort = undefined
    }
  }

  private destroyPhysicalSockets(generation: number, exact = false): void {
    for (const record of [...this.physicalSockets]) {
      if (exact ? record.generation !== generation : record.generation > generation) continue
      this.releasePhysicalSocket(record)
      if (!record.socket.destroyed) {
        if (record.socket.listenerCount('error') === 0) record.socket.on('error', () => {})
        try { record.socket.destroy() } catch {}
      }
    }
  }

  connectedDevices(): string[] {
    return [...new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))]
  }

  disconnect(deviceId: string): void {
    for (const tunnel of [...this.pendingTunnels.values(), ...this.readyTunnels.values()]) {
      if (tunnel.deviceId === deviceId) this.dropTunnel(tunnel, 'DEVICE_REVOKED')
    }
  }

  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    let shared: Uint8Array | undefined
    for (const tunnel of this.readyTunnels.values()) {
      if ((tunnel.emitPending ?? 0) >= MAX_EMIT_PENDING) {
        this.dropTunnel(tunnel, 'SEND_FAILED')
        continue
      }
      const message = forDevice === undefined
        ? (shared ??= encodeMessage(createMessage('event', { event, data })))
        : encodeMessage(createMessage('event', { event, data: forDevice(tunnel.deviceId) }))
      tunnel.emitPending = (tunnel.emitPending ?? 0) + 1
      void this.sendSecure(tunnel, message)
        .catch(() => this.dropTunnel(tunnel, 'SEND_FAILED'))
        .finally(() => { if (tunnel.emitPending !== undefined) tunnel.emitPending -= 1 })
    }
  }

  private tunnelFor(connectionId: string): DirectTunnel | undefined {
    return this.pendingTunnels.get(connectionId) ?? this.readyTunnels.get(connectionId)
  }

  private readyLimit(): number {
    return positiveLimit(this.options.maxTunnels, 16)
  }

  private readyReservationUnion(): Set<string> {
    const devices = new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))
    for (const tunnel of this.pendingTunnels.values()) {
      if (tunnel.readyReserved === true) devices.add(tunnel.deviceId)
    }
    return devices
  }

  private reserveReadySlot(tunnel: DirectTunnel): boolean {
    // A replacement reservation follows the device even if its old ready tunnel is
    // dropped while authorization is still unresolved; otherwise another device could
    // take that slot and the proven reconnect would commit above the ready quota.
    const devices = this.readyReservationUnion()
    if (!devices.has(tunnel.deviceId) && devices.size >= this.readyLimit()) return false
    tunnel.readyReserved = true
    return true
  }

  private releaseReadySlot(tunnel: DirectTunnel): void {
    tunnel.readyReserved = undefined
  }

  private notifyReadyCount(): void {
    try { this.options.onReadyCount?.(this.connectedDevices().length) } catch {}
  }

  private makePendingRoom(deviceId: string): void {
    const perDevice = positiveLimit(this.options.maxPendingTunnelsPerDevice, DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE)
    const sameDevice = [...this.pendingTunnels.values()].filter(tunnel => tunnel.deviceId === deviceId)
    for (let index = 0; index <= sameDevice.length - perDevice; index += 1) {
      this.dropTunnel(sameDevice[index]!, 'PENDING_EVICTED')
    }
    const maxPending = positiveLimit(this.options.maxPendingTunnels, DEFAULT_MAX_PENDING_TUNNELS)
    while (this.pendingTunnels.size >= maxPending) {
      const oldest = this.pendingTunnels.values().next().value
      if (oldest === undefined) break
      this.dropTunnel(oldest, 'PENDING_EVICTED')
    }
  }

  private setStatus(status: HostLinkStatus): void {
    if (status === this.currentStatus) return
    this.currentStatus = status
    for (const waiter of [...this.statusWaiters]) waiter()
    this.statusWaiters.clear()
    this.options.onStatus?.(status)
  }

  private maxPhysicalSockets(): number {
    return this.readyLimit() * 4
  }

  private maxAdmissionOverdrafts(): number {
    return Math.min(4, this.maxPhysicalSockets())
  }

  private admitPhysicalSocket(address: string): boolean {
    const maxPerAddr = positiveLimit(this.options.maxSocketsPerAddress, 32)
    const totalFull = this.physicalSockets.size >= this.maxPhysicalSockets()
    const addressFull = (this.socketsByAddr.get(address) ?? 0) >= maxPerAddr
    if (!totalFull && !addressFull) return true
    // A close still owns its FD until the operating system reports close. Admission is
    // therefore a bounded overdraft: at most four closing pre-auth peers, each with a
    // hard terminate deadline, never a ready tunnel.
    let evicted = false
    if (addressFull) {
      if (!this.evictReclaimableForAdmission(address)) return false
      evicted = true
    }
    if (totalFull && !evicted && !this.evictReclaimableForAdmission(undefined)) return false
    return true
  }

  private evictReclaimableForAdmission(address?: string): boolean {
    if (this.admissionOverdrafts >= this.maxAdmissionOverdrafts()) return false
    const candidate = this.oldestReclaimablePeer(address)
    if (candidate === undefined) return false
    if (!candidate.record.admissionOverdraft) {
      candidate.record.admissionOverdraft = true
      this.admissionOverdrafts += 1
    }
    this.gracefulClosePeer(candidate, 4001, 'PREAUTH_EVICTED')
    return true
  }

  private oldestReclaimablePeer(address?: string): ClientPeer | undefined {
    let best: ClientPeer | undefined
    let bestWeight = 0
    for (const peer of this.peers) {
      if (peer.retired || (address !== undefined && peer.address !== address)) continue
      const tunnel = peer.tunnel
      const pending = tunnel !== undefined && this.pendingTunnels.get(tunnel.connectionId) === tunnel
      if (tunnel !== undefined && !pending) continue
      const weight = tunnel === undefined ? 0 : 1
      if (best === undefined || weight < bestWeight || (weight === bestWeight && peer.acceptedAt < best.acceptedAt)) {
        best = peer
        bestWeight = weight
      }
    }
    return best
  }

  private releasePhysicalSocket(record: PhysicalSocket): void {
    if (!this.physicalSockets.delete(record)) return
    if (record.admissionOverdraft) this.admissionOverdrafts = Math.max(0, this.admissionOverdrafts - 1)
    const current = this.socketsByAddr.get(record.address) ?? 0
    if (current <= 1) this.socketsByAddr.delete(record.address)
    else this.socketsByAddr.set(record.address, current - 1)
  }

  private async listen(gen: number): Promise<void> {
    let wss: WebSocketServer | undefined
    let server: Server | undefined
    let rejector: UpgradeRejector | undefined
    try {
      wss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_RELAY_FRAME_BYTES,
        perMessageDeflate: false,
      })
      rejector = createUpgradeRejector(this.options.upgradeRejectTimeoutMs)
      server = createServer((req, res) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (req.method === 'GET' && pathname === '/healthz') {
          res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
          return
        }
        if (req.method === 'GET' && pathname === '/v1/auth-info') {
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          }).end(JSON.stringify({ authMode: 'off' }))
          return
        }
        res.writeHead(404).end()
      })
      const activeWss = wss
      const activeServer = server
      const activeRejector = rejector
      activeServer.on('upgrade', (req, socket, head) => {
        if (socket.destroyed || socket.closed) return
        if (!this.running || this.generation !== gen || this.server !== activeServer) {
          socket.on('error', () => {})
          try { socket.destroy() } catch {}
          return
        }
        let pathname = ''
        try {
          pathname = new URL(req.url ?? '/', 'http://local').pathname
        } catch {
          activeRejector.reject(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
          return
        }
        if (pathname !== LINK_PATH) {
          activeRejector.reject(socket, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          return
        }
        // DirectHostLink serves no /web/ page, so any browser-supplied Origin is refused
        // to prevent DNS-rebinding or cross-origin pages from probing the local listener.
        if (req.headers.origin !== undefined) {
          activeRejector.reject(socket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          return
        }
        const address = req.socket.remoteAddress ?? 'unknown'
        if (!this.admitPhysicalSocket(address)) {
          const status = this.physicalSockets.size >= this.maxPhysicalSockets() ? '503 Service Unavailable' : '429 Too Many Requests'
          activeRejector.reject(socket, `HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
          return
        }
        if (socket.destroyed || socket.closed) return
        const record: PhysicalSocket = { socket, address, openedAt: Date.now(), admissionOverdraft: false, generation: gen }
        this.physicalSockets.add(record)
        this.socketsByAddr.set(address, (this.socketsByAddr.get(address) ?? 0) + 1)
        socket.once('close', () => this.releasePhysicalSocket(record))
        activeWss.handleUpgrade(req, socket, head, ws => {
          if (!this.running || this.generation !== gen || this.server !== activeServer) {
            this.releasePhysicalSocket(record)
            try { ws.terminate() } catch {}
            return
          }
          this.acceptPeer(ws, address, record)
        })
      })

      this.wss = activeWss
      this.server = activeServer
      this.upgradeRejector = activeRejector

      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          activeServer.off('error', onError)
          activeServer.off('listening', onListening)
          activeServer.off('close', onClose)
        }
        const onError = (error: Error): void => {
          cleanup()
          reject(error)
        }
        const onListening = (): void => {
          cleanup()
          resolve()
        }
        const onClose = (): void => {
          cleanup()
          resolve()
        }
        activeServer.once('error', onError)
        activeServer.once('listening', onListening)
        activeServer.once('close', onClose)
        activeServer.listen(this.options.port, this.options.host)
      })

      if (!this.running || this.generation !== gen || this.server !== activeServer || !activeServer.listening) {
        this.cleanupListener(gen, activeServer, activeWss, activeRejector)
        return
      }

      const addr = activeServer.address() as AddressInfo
      this.boundHost = addr.address
      this.boundPort = addr.port
      this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS)
      this.heartbeat.unref()
      this.lastError = undefined
      this.setStatus('online')
    } catch (error: unknown) {
      this.cleanupListener(gen, server, wss, rejector)
      if (!this.running || this.generation !== gen) return
      this.running = false
      this.lastError = error instanceof Error ? error.message : String(error)
      this.setStatus('offline')
    }
  }

  private beat(): void {
    const now = Date.now()
    for (const peer of [...this.peers]) {
      if (now - peer.lastPong > HEARTBEAT_MS * 2.5) {
        this.closePeer(peer)
        continue
      }
      if (peer.helloDone && peer.ws.readyState === WebSocket.OPEN) {
        peer.nonce = randomUUID()
        try {
          this.sendControl(peer.ws, 'ping', { nonce: peer.nonce })
        } catch {
          this.closePeer(peer)
        }
      }
    }
  }

  private acceptPeer(ws: WebSocket, address: string, record: PhysicalSocket): void {
    const peer: ClientPeer = {
      ws,
      address,
      helloDone: false,
      binaryRelay: false,
      lastPong: Date.now(),
      acceptedAt: record.openedAt,
      retired: false,
      record,
    }
    this.peers.add(peer)
    peer.helloTimer = setTimeout(() => {
      peer.helloTimer = undefined
      if (!peer.helloDone) this.closePeer(peer)
    }, HELLO_TIMEOUT_MS)
    peer.helloTimer.unref()

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (peer.retired || !this.peers.has(peer)) return
      peer.lastPong = Date.now()
      this.onPeerMessage(peer, data, isBinary)
    })
    ws.on('close', () => this.cleanupPeer(peer))
    ws.on('error', () => this.cleanupPeer(peer))
  }

  private onPeerMessage(peer: ClientPeer, raw: RawData, isBinary: boolean): void {
    if (peer.retired || !this.peers.has(peer)) return
    try {
      if (isBinary) {
        if (!peer.helloDone || !peer.binaryRelay || peer.tunnel === undefined || !peer.tunnel.binaryRelay) {
          throw new DirectError('INVALID_MESSAGE', 'Control frames must be text JSON.')
        }
        this.handleBinaryRelay(peer.tunnel, rawToUint8Array(raw))
        return
      }
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.concat(raw as Buffer[]).toString('utf8')
      const frame = decodeControlFrame(text, LIMITS)
      if (!peer.helloDone) {
        if (frame.type !== 'hello') throw new DirectError('INVALID_MESSAGE', 'Expected hello first.')
        this.handleHello(peer, frame.payload as Partial<HelloPayload>)
        return
      }
      this.handleFrame(peer, frame)
    } catch (error) {
      const code = error instanceof DirectError ? error.code : 'INVALID_MESSAGE'
      const message = error instanceof Error ? error.message : String(error)
      if (peer.tunnel !== undefined) {
        this.dropTunnel(peer.tunnel, code)
      } else {
        try { this.sendControl(peer.ws, 'error', { code, message }) } catch {}
      }
      this.gracefulClosePeer(peer, 4001, code)
    }
  }

  private handleHello(peer: ClientPeer, payload: Partial<HelloPayload>): void {
    if (payload.role !== 'client') throw new DirectError('INVALID_MESSAGE', 'Direct listener only accepts client connections.')
    if (!Array.isArray(payload.protocols) || !payload.protocols.includes(PROTOCOL_VERSION)) {
      throw new DirectError('UNSUPPORTED_PROTOCOL', 'Protocol version is not supported.')
    }
    if (!Array.isArray(payload.capabilities) || !payload.capabilities.includes(RELAY_CAPABILITY)) {
      throw new DirectError('CAPABILITY_NOT_SUPPORTED', 'Required relay capability missing.')
    }
    const { deviceId, identityKey } = payload
    let validKey = false
    try { validKey = typeof identityKey === 'string' && typeof deviceId === 'string' && deviceIdFor(identityKey) === deviceId } catch {}
    if (!validKey) throw new DirectError('AUTH_INVALID', 'Invalid device identity.')

    const hasBinaryRelay = payload.capabilities.includes(RELAY_BINARY_CAPABILITY)
    peer.deviceId = deviceId
    peer.identityKey = identityKey
    peer.helloDone = true
    peer.binaryRelay = hasBinaryRelay
    if (peer.helloTimer !== undefined) {
      clearTimeout(peer.helloTimer)
      peer.helloTimer = undefined
    }
    const connectTimeoutMs = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    if (Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
      peer.connectTimer = setTimeout(() => {
        peer.connectTimer = undefined
        if (peer.tunnel === undefined) this.gracefulClosePeer(peer, 4001, 'CONNECT_TIMEOUT')
      }, connectTimeoutMs)
      peer.connectTimer.unref()
    }
    this.sendControl(peer.ws, 'hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: SERVER_VERSION,
      connectionSessionId: randomUUID(),
      heartbeatIntervalMs: HEARTBEAT_MS,
      maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES,
      capabilities: hasBinaryRelay ? [RELAY_CAPABILITY, RELAY_BINARY_CAPABILITY] : [RELAY_CAPABILITY],
      authMode: 'off',
    } satisfies HelloAckPayload)
  }

  private handleFrame(peer: ClientPeer, frame: ControlFrame): void {
    const payload = frame.payload as Record<string, unknown>
    if (frame.type === 'ping') {
      this.sendControl(peer.ws, 'pong', { nonce: payload.nonce })
      return
    }
    if (frame.type === 'pong') {
      if (peer.nonce !== undefined && payload.nonce === peer.nonce) {
        peer.lastPong = Date.now()
        peer.nonce = undefined
      }
      return
    }
    if (frame.type === 'connect.request') {
      this.handleConnectRequest(peer, frame.payload as Partial<ConnectRequestPayload>)
      return
    }
    const tunnel = peer.tunnel
    if (tunnel === undefined || payload.connectionId !== tunnel.connectionId) {
      throw new DirectError('CONNECTION_NOT_FOUND', 'Unknown connection.')
    }
    if (payload.targetDeviceId !== this.options.identity.deviceId) {
      throw new DirectError('INVALID_MESSAGE', 'Frame targets another host.')
    }
    if (frame.type === 'secure.handshake') {
      void this.handleHandshake(tunnel, frame.payload as Partial<SecureHandshakePayload>)
      return
    }
    if (frame.type === 'relay') {
      this.handleRelay(tunnel, frame.payload as Partial<RelayPayload>)
      return
    }
    throw new DirectError('INVALID_MESSAGE', 'Unexpected frame type.')
  }

  private handleConnectRequest(peer: ClientPeer, payload: Partial<ConnectRequestPayload>): void {
    if (payload.hostDeviceId !== this.options.identity.deviceId) {
      this.sendControl(peer.ws, 'error', { code: 'HOST_OFFLINE', message: 'The computer is offline.', retryable: true })
      return
    }
    const clientDeviceId = peer.deviceId!
    const clientIdentityKey = peer.identityKey!
    if (peer.tunnel !== undefined) {
      this.dropTunnel(peer.tunnel, 'INVALID_MESSAGE')
      return
    }
    // Do NOT evict other peers' active tunnels for clientDeviceId before Noise IK
    // proof-of-possession succeeds in handleHandshake().
    const connectionId = randomUUID()
    if (!this.options.admits(clientDeviceId, clientIdentityKey)) {
      this.sendControl(peer.ws, 'connect.rejected', { connectionId, code: 'NOT_PAIRED', message: 'NOT_PAIRED' })
      return
    }
    if (peer.connectTimer !== undefined) {
      clearTimeout(peer.connectTimer)
      peer.connectTimer = undefined
    }
    this.makePendingRoom(clientDeviceId)
    const { identity } = this.options
    const idBytes = peer.binaryRelay ? uuidToBytes(connectionId) : undefined
    const idHex = idBytes === undefined ? undefined : uuidBytesToHex(idBytes)
    const tunnel: DirectTunnel = {
      connectionId,
      connectionIdBytes: idBytes,
      connectionIdHex: idHex,
      binaryRelay: idBytes !== undefined,
      binaryRpc: false,
      ws: peer.ws,
      deviceId: clientDeviceId,
      identityKey: clientIdentityKey,
      noise: new NoiseIkSession({
        role: 'responder',
        localPrivateKey: identity.privateKey,
        localPublicKey: identity.publicKey,
        remotePublicKey: clientIdentityKey,
        prologue: createNoisePrologue(connectionId, identity.deviceId, clientDeviceId),
      }),
      stage: 'accepted',
      incoming: new SecureMessageCodec(),
      outgoing: new SecureMessageCodec(),
      counter: 0,
      lastCounter: -1,
      sendTail: Promise.resolve(),
      calls: new Map(),
    }
    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    if (Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0) {
      tunnel.handshakeTimer = setTimeout(() => {
        tunnel.handshakeTimer = undefined
        if (tunnel.stage !== 'ready') this.dropTunnel(tunnel, 'HANDSHAKE_TIMEOUT')
      }, handshakeTimeoutMs)
      tunnel.handshakeTimer.unref()
    }
    peer.tunnel = tunnel
    this.pendingTunnels.set(connectionId, tunnel)
    this.sendControl(peer.ws, 'connect.accepted', { connectionId, ...(tunnel.binaryRelay ? { binary: true } : {}) })
  }

  private async handleHandshake(tunnel: DirectTunnel, payload: Partial<SecureHandshakePayload>): Promise<void> {
    try {
      if (payload.step !== 1 || tunnel.stage !== 'accepted' || typeof payload.data !== 'string') {
        throw new DirectError('INVALID_MESSAGE', 'Handshake out of order.')
      }
      tunnel.stage = 'handshake'
      const hello = decodeHandshakeHello(tunnel.noise.readHandshake(fromBase64Url(payload.data)))
      if (!this.reserveReadySlot(tunnel)) throw new DirectError('HOST_BUSY', 'The computer has no free phone slot.')
      let allowed: boolean
      try {
        if (this.pendingTunnels.get(tunnel.connectionId) !== tunnel) return
        allowed = await this.options.authorize(tunnel.deviceId, tunnel.identityKey, hello)
      } catch (error) {
        this.dropTunnel(tunnel, 'HANDSHAKE_FAILED')
        throw error
      }
      if (this.pendingTunnels.get(tunnel.connectionId) !== tunnel) return
      if (!allowed) throw new DirectError('NOT_PAIRED', 'The phone is not paired.')
      tunnel.binaryRpc = hello.features?.includes(BINARY_RPC_FEATURE) === true
      const replyHello: HandshakeHello = {
        ...(this.options.name === undefined ? {} : { name: this.options.name }),
        ...(tunnel.binaryRpc ? { features: [BINARY_RPC_FEATURE] } : {}),
      }
      const reply = tunnel.noise.writeHandshake(encodeHandshakeHello(replyHello))
      if (tunnel.handshakeTimer !== undefined) {
        clearTimeout(tunnel.handshakeTimer)
        tunnel.handshakeTimer = undefined
      }
      // Only a device that proved its private key may occupy a ready slot. Put the
      // replacement into the ready map first so observers never see a vanished device.
      const replacing = [...this.readyTunnels.values()].filter(existing => existing.deviceId === tunnel.deviceId)
      this.pendingTunnels.delete(tunnel.connectionId)
      this.releaseReadySlot(tunnel)
      tunnel.stage = 'ready'
      this.readyTunnels.set(tunnel.connectionId, tunnel)
      this.notifyReadyCount()
      this.sendControl(tunnel.ws, 'secure.handshake', {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.deviceId,
        step: 2,
        data: toBase64Url(reply),
      } satisfies SecureHandshakePayload)
      for (const existing of replacing) this.dropTunnel(existing, 'CONNECTION_REPLACED')
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof DirectError ? error.code : 'HANDSHAKE_FAILED')
    }
  }

  private handleBinaryRelay(tunnel: DirectTunnel, bytes: Uint8Array): void {
    if (tunnel.stage !== 'ready' || tunnel.connectionIdHex === undefined) {
      throw new DirectError('INVALID_MESSAGE', 'Binary relay frame received before tunnel was ready.')
    }
    const decoded = decodeBinaryRelayFrame(bytes, LIMITS)
    if (decoded.connectionIdHex !== tunnel.connectionIdHex || decoded.counter <= tunnel.lastCounter) {
      throw new DirectError('INVALID_MESSAGE', 'Binary relay frame out of order.')
    }
    tunnel.lastCounter = decoded.counter
    const plain = tunnel.incoming.decode(tunnel.noise.decrypt(decoded.ciphertext))
    if (plain === undefined) return
    const { message, binary } = decodeMessageWithBinary(plain)
    void this.serve(tunnel, message, binary)
  }

  private handleRelay(tunnel: DirectTunnel, payload: Partial<RelayPayload>): void {
    if (tunnel.stage !== 'ready' || !Number.isSafeInteger(payload.counter) || payload.counter! <= tunnel.lastCounter
      || typeof payload.ciphertext !== 'string') {
      throw new DirectError('INVALID_MESSAGE', 'Relay frame out of order.')
    }
    tunnel.lastCounter = payload.counter!
    const plain = tunnel.incoming.decode(tunnel.noise.decrypt(fromBase64Url(payload.ciphertext)))
    if (plain === undefined) return
    const { message, binary } = decodeMessageWithBinary(plain)
    void this.serve(tunnel, message, binary)
  }

  private async serve(tunnel: DirectTunnel, message: RemoteMessage, binary?: Uint8Array): Promise<void> {
    if (message.type !== 'rpc.request' || tunnel.calls.has(message.id)) return
    const { method, params } = message.payload as Partial<RpcRequestPayload>
    const requestId = message.id
    let reply: RemoteMessage
    let replyBinary: Uint8Array | undefined
    if (typeof method !== 'string' || method.length === 0) {
      reply = createMessage('rpc.error', { requestId, code: 'INVALID_REQUEST', message: 'The call has no method.' })
    } else if (tunnel.calls.size >= MAX_CALLS_PER_TUNNEL) {
      reply = createMessage('rpc.error', { requestId, code: 'RATE_LIMITED', message: 'Too many calls at once.', retryable: true })
    } else {
      const controller = new AbortController()
      tunnel.calls.set(requestId, controller)
      try {
        const rawResult = await this.options.handle(method, params, {
          deviceId: tunnel.deviceId,
          signal: controller.signal,
          ...(binary !== undefined ? { binary } : {}),
          supportsBinary: tunnel.binaryRpc,
        })
        if (isBinaryReply(rawResult) && tunnel.binaryRpc) {
          reply = createMessage('rpc.response', { requestId, result: rawResult.value ?? null })
          replyBinary = rawResult.binary
        } else {
          reply = createMessage('rpc.response', { requestId, result: (isBinaryReply(rawResult) ? rawResult.value : rawResult) ?? null })
        }
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'HOST_ERROR'
        reply = createMessage('rpc.error', { requestId, code, message: error instanceof Error ? error.message : String(error) })
      } finally {
        tunnel.calls.delete(requestId)
      }
      if (controller.signal.aborted) return
    }
    if (this.tunnelFor(tunnel.connectionId) !== tunnel) return
    await this.sendSecure(tunnel, encodeMessage(reply, replyBinary)).catch(() => this.dropTunnel(tunnel, 'SEND_FAILED'))
  }

  private sendSecure(tunnel: DirectTunnel, data: Uint8Array): Promise<void> {
    const run = tunnel.sendTail.then(async () => {
      for (const plaintext of tunnel.outgoing.encode(data)) {
        if (this.tunnelFor(tunnel.connectionId) !== tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
          throw new Error('The tunnel closed.')
        }
        const ciphertext = tunnel.noise.encrypt(plaintext)
        if (tunnel.binaryRelay && tunnel.connectionIdBytes !== undefined) {
          const frame = encodeBinaryRelayFrame(tunnel.connectionIdBytes, tunnel.counter, ciphertext, LIMITS)
          await waitForRelayCapacity(tunnel.ws, frame.byteLength)
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
            throw new Error('The tunnel closed.')
          }
          tunnel.ws.send(frame, { binary: true })
        } else {
          const frame = encodeControlFrame(createControlFrame('relay', {
            connectionId: tunnel.connectionId,
            targetDeviceId: tunnel.deviceId,
            counter: tunnel.counter,
            ciphertext: toBase64Url(ciphertext),
          } satisfies RelayPayload), LIMITS)
          await waitForRelayCapacity(tunnel.ws, utf8ByteLength(frame))
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
            throw new Error('The tunnel closed.')
          }
          tunnel.ws.send(frame)
        }
        tunnel.counter += 1
      }
    })
    tunnel.sendTail = run.catch(() => undefined)
    return run
  }

  private dropTunnel(tunnel: DirectTunnel, code: string | undefined): void {
    const wasPending = this.pendingTunnels.get(tunnel.connectionId) === tunnel
    const wasReady = this.readyTunnels.get(tunnel.connectionId) === tunnel
    if (!wasPending && !wasReady) return
    if (tunnel.handshakeTimer !== undefined) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = undefined
    }
    this.releaseReadySlot(tunnel)
    if (wasPending) this.pendingTunnels.delete(tunnel.connectionId)
    if (wasReady) this.readyTunnels.delete(tunnel.connectionId)
    for (const peer of this.peers) {
      if (peer.tunnel === tunnel) peer.tunnel = undefined
    }
    if (wasReady) this.notifyReadyCount()
    for (const controller of tunnel.calls.values()) controller.abort(new Error('The phone link closed.'))
    tunnel.calls.clear()
    tunnel.noise.destroy()
    tunnel.incoming.reset()
    tunnel.outgoing.reset()
    if (code !== undefined && tunnel.ws.readyState === WebSocket.OPEN) {
      try { this.sendControl(tunnel.ws, 'connect.rejected', { connectionId: tunnel.connectionId, code, message: code }) } catch {}
    }
    if (code !== undefined) {
      const owningPeer = [...this.peers].find(peer => peer.ws === tunnel.ws)
      if (owningPeer !== undefined) this.gracefulClosePeer(owningPeer, 4001, code)
    }
  }

  private gracefulClosePeer(peer: ClientPeer, closeCode: number, reason: string): void {
    this.cleanupPeer(peer)
    closeSocketWithHardDeadline(peer.ws, closeCode, reason, SOCKET_CLOSE_DEADLINE_MS)
  }

  private cleanupPeer(peer: ClientPeer): void {
    if (!this.peers.has(peer)) return
    peer.retired = true
    this.peers.delete(peer)
    if (peer.helloTimer !== undefined) {
      clearTimeout(peer.helloTimer)
      peer.helloTimer = undefined
    }
    if (peer.connectTimer !== undefined) {
      clearTimeout(peer.connectTimer)
      peer.connectTimer = undefined
    }
    if (peer.tunnel !== undefined) {
      const tunnel = peer.tunnel
      peer.tunnel = undefined
      this.dropTunnel(tunnel, undefined)
    }
  }

  private closePeer(peer: ClientPeer): void {
    this.cleanupPeer(peer)
    try { peer.ws.terminate() } catch {}
  }

  private sendControl(ws: WebSocket, type: ControlFrameType, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) throw new Error('The client connection is not open.')
    ws.send(encodeControlFrame(createControlFrame(type, payload), LIMITS))
  }
}

function rawToUint8Array(raw: RawData): Uint8Array {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return Buffer.concat(raw)
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}
