import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  BINARY_RELAY_HEADER_BYTES,
  BINARY_RELAY_VERSION,
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_BYTES_PER_SECOND,
  MAX_RELAY_FRAMES_PER_SECOND,
  MAX_RELAY_FRAME_BYTES,
  PROTOCOL_VERSION,
  RELAY_BINARY_CAPABILITY,
  RELAY_CAPABILITY,
  createControlFrame,
  decodeControlFrame,
  uuidBytesToHex,
  uuidToBytes,
  type ConnectAcceptedPayload,
  type ConnectRequestPayload,
  type ControlFrame,
  type HelloPayload,
  type RelayPayload,
  type SecureHandshakePayload,
} from '../src/frames.ts'
import { deviceIdFor } from '../src/keys.ts'
import { closeSocketWithHardDeadline } from '../src/socket-close.ts'
import { createUpgradeRejector, type UpgradeRejector } from '../src/upgrade-reject.ts'
import type { AccountAuthenticator } from './auth.ts'
import { DeviceStore, LinkError } from './store.ts'

interface Peer {
  /** Unique control-socket key; one phone may overlap two sockets while a reconnect authenticates. */
  key: string
  /** Protocol device id, not unique across overlapping reconnect sockets. */
  id: string
  ws: WebSocket
  role: 'host' | 'client'
  capabilities: string[]
  binaryRelay: boolean
  lastPong: number
  nonce?: string
  accountId?: string
  bucket: number
  queuedBytes: number
  pausedAt: number
  pausedBy: Set<Peer>
  pausing: Set<Peer>
  idleTimer?: ReturnType<typeof setTimeout>
}

interface Link {
  id: string
  idHex?: string
  binary: boolean
  hostKey: string
  clientKey: string
  hostDeviceId: string
  clientDeviceId: string
  stage: 'pending' | 'accepted' | 'handshake' | 'ready'
  created: number
  counters: Map<string, number>
}

export interface GatewayOptions {
  store: DeviceStore
  serverVersion: string
  accountAuth?: AccountAuthenticator
  maxSockets?: number
  maxLinks?: number
  /** Open sockets from one address. Phones behind carrier NAT share addresses, so keep this generous. */
  maxSocketsPerAddress?: number
  /** Devices one address may register per hour, so nobody can fill the device table. */
  maxNewDevicesPerHour?: number
  /** Bytes one address may send per hour, so nobody can turn the relay into a bulk tunnel. */
  maxBytesPerHour?: number
  /** Hard per-socket buffered bytes cap before closing a slow consumer (default 2 MiB). */
  maxSocketBufferedBytes?: number
  /** Soft per-socket high-water mark that pauses the paired sender's socket reads (default 256 KiB). */
  backpressureHighWaterBytes?: number
  /** Global buffered bytes cap across all sockets to prevent OOM on low-RAM relay hosts (default 64 MiB). */
  maxTotalBufferedBytes?: number
  /** Pre-ready links one computer may have inbound at once before the Relay rejects more clients itself. */
  maxPendingLinksPerHost?: number
  /** Sustained rate of new inbound connect requests forwarded to one computer. */
  maxConnectRequestsPerHostPerSecond?: number
  /** Burst allowance of new inbound connect requests forwarded to one computer. */
  connectRequestBurstPerHost?: number
  /** Idle time allowed for a client control socket that has no link. Host control channels are exempt. */
  clientIdleTimeoutMs?: number
  /** Take the client address from the last X-Forwarded-For entry. Only behind a proxy that sets it. */
  trustProxy?: boolean
  /** Forget devices not seen for this long. */
  deviceTtlMs?: number
  /** Grace period before a rejected upgrade socket is destroyed when the peer never finishes the close handshake (default 1000 ms). */
  upgradeRejectTimeoutMs?: number
}

const HEARTBEAT_MS = 25_000
const HEARTBEAT_BUCKETS = 25
const HEARTBEAT_TICK_MS = HEARTBEAT_MS / HEARTBEAT_BUCKETS
const HOUR_MS = 3_600_000
const DEFAULT_MAX_BYTES_PER_HOUR = 512 * 1024 * 1024
const DEFAULT_MAX_SOCKET_BUFFERED_BYTES = 2 * 1024 * 1024
const DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES = 256 * 1024
const DEFAULT_MAX_TOTAL_BUFFERED_BYTES = 64 * 1024 * 1024
const BACKPRESSURE_STALL_MS = 15_000
const MIN_NOISE_CIPHERTEXT_BYTES = 16
const DEFAULT_MAX_PENDING_LINKS_PER_HOST = 32
const DEFAULT_CONNECT_REQUESTS_PER_HOST_PER_SECOND = 8
const DEFAULT_CONNECT_REQUEST_BURST_PER_HOST = 32
const CLIENT_IDLE_TIMEOUT_MS = 15_000
const SOCKET_CLOSE_DEADLINE_MS = 1_000

/**
 * Pairs a phone's control socket with its computer's and forwards their frames.
 * It checks who may send what, in which order, but it cannot read the messages:
 * they are encrypted end to end.
 */
export class Gateway {
  private readonly peers = new Map<string, Peer>()
  private readonly peersByDevice = new Map<string, Set<Peer>>()
  // Spread pings across 25 1-second buckets so thousands of idle sockets do not wake up
  // in lockstep and allocate TLS buffers all at once behind a reverse proxy.
  private readonly buckets: Set<Peer>[] = Array.from({ length: HEARTBEAT_BUCKETS }, () => new Set())
  private tickCursor = 0
  private nextBucket = 0
  private readonly links = new Map<string, Link>()
  private readonly linksByHex = new Map<string, Link>()
  private readonly stalledPeers = new Set<Peer>()
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_FRAME_BYTES, perMessageDeflate: false })
  private readonly heartbeat: ReturnType<typeof setInterval>
  private readonly options: GatewayOptions
  private readonly upgradeRejector: UpgradeRejector
  private closed = false
  private readonly sockets = new Map<string, number>()
  private readonly registrations = new Map<string, { start: number; count: number }>()
  private readonly traffic = new Map<string, { start: number; bytes: number }>()
  private readonly connectBudgets = new Map<string, { updated: number; tokens: number }>()
  private lastPrune = 0
  private totalQueuedBytes = 0

  constructor(options: GatewayOptions) {
    this.options = options
    this.upgradeRejector = createUpgradeRejector(options.upgradeRejectTimeoutMs)
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_TICK_MS)
    this.heartbeat.unref()
    this.prune()
  }

  handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    if (socket.destroyed || socket.closed) return
    if (this.closed) {
      socket.on('error', () => {})
      try { socket.destroy() } catch {}
      return
    }
    const address = this.addressOf(req)
    const open = this.sockets.get(address) ?? 0
    if (this.wss.clients.size >= (this.options.maxSockets ?? 1024) || !sameOrigin(req)) {
      this.upgradeRejector.reject(socket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    if (open >= (this.options.maxSocketsPerAddress ?? 256)) {
      this.upgradeRejector.reject(socket, 'HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      return
    }
    if (socket.destroyed || socket.closed) return
    this.sockets.set(address, open + 1)
    // Count the TCP socket, not the WebSocket: a failed upgrade closes the socket without one.
    socket.once('close', () => this.release(address))
    this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, address))
  }

  close(): void {
    this.closed = true
    clearInterval(this.heartbeat)
    for (const peer of this.peers.values()) {
      if (peer.idleTimer !== undefined) clearTimeout(peer.idleTimer)
    }
    this.upgradeRejector.destroyAll()
    for (const ws of this.wss.clients) ws.terminate()
    this.wss.close()
  }

  private addressOf(req: IncomingMessage): string {
    const forwarded = req.headers['x-forwarded-for']
    if (this.options.trustProxy && typeof forwarded === 'string') {
      const last = forwarded.split(',').at(-1)?.trim()
      if (last) return last
    }
    return req.socket.remoteAddress ?? 'unknown'
  }

  private release(address: string): void {
    const open = (this.sockets.get(address) ?? 1) - 1
    if (open > 0) this.sockets.set(address, open)
    else this.sockets.delete(address)
  }

  private registerNew(address: string): void {
    const now = Date.now()
    let window = this.registrations.get(address)
    if (window === undefined || now - window.start >= HOUR_MS) {
      window = { start: now, count: 0 }
      this.registrations.set(address, window)
    }
    if (window.count >= (this.options.maxNewDevicesPerHour ?? 20)) throw new LinkError('RATE_LIMITED')
    window.count += 1
  }

  private chargeBytes(address: string, size: number): void {
    const now = Date.now()
    let window = this.traffic.get(address)
    if (window === undefined || now - window.start >= HOUR_MS) {
      window = { start: now, bytes: 0 }
      this.traffic.set(address, window)
    }
    window.bytes += size
    if (window.bytes > (this.options.maxBytesPerHour ?? DEFAULT_MAX_BYTES_PER_HOUR)) throw new LinkError('RATE_LIMITED')
  }

  private prune(): void {
    const now = Date.now()
    for (const [address, window] of this.registrations) if (now - window.start >= HOUR_MS) this.registrations.delete(address)
    for (const [address, window] of this.traffic) if (now - window.start >= HOUR_MS) this.traffic.delete(address)
    for (const [hostDeviceId] of this.connectBudgets) {
      if (!this.hasDeviceRole(hostDeviceId, 'host')) this.connectBudgets.delete(hostDeviceId)
    }
    if (this.options.deviceTtlMs === undefined || now - this.lastPrune < HOUR_MS) return
    this.lastPrune = now
    this.options.store.prune(this.options.deviceTtlMs, now)
  }

  private beat(): void {
    const now = Date.now()
    const bucketIdx = this.tickCursor
    this.tickCursor = (this.tickCursor + 1) % HEARTBEAT_BUCKETS
    if (bucketIdx === 0) {
      this.prune()
      for (const link of this.links.values()) {
        if (link.stage !== 'ready' && now - link.created > 30_000) this.drop(link, 'CONNECTION_FAILED')
      }
    }
    for (const peer of [...this.stalledPeers]) {
      if (this.peers.get(peer.key) !== peer) { this.stalledPeers.delete(peer); continue }
      if (peer.pausedAt > 0 && now - peer.pausedAt > BACKPRESSURE_STALL_MS) {
        this.disconnectPeer(peer, 'SLOW_CONSUMER')
      }
    }
    for (const peer of [...this.buckets[bucketIdx]]) {
      if (now - peer.lastPong > 3 * HEARTBEAT_MS) { this.disconnectPeer(peer, 'CONNECTION_FAILED'); continue }
      peer.nonce = randomUUID()
      this.send(peer, createControlFrame('ping', { nonce: peer.nonce }))
    }
  }

  private maxSocketBufferedBytes(): number {
    return this.options.maxSocketBufferedBytes ?? DEFAULT_MAX_SOCKET_BUFFERED_BYTES
  }

  private backpressureHighWaterBytes(): number {
    return Math.min(
      this.options.backpressureHighWaterBytes ?? DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES,
      Math.max(16 * 1024, Math.floor(this.maxSocketBufferedBytes() / 2)),
    )
  }

  private maxTotalBufferedBytes(): number {
    return this.options.maxTotalBufferedBytes ?? DEFAULT_MAX_TOTAL_BUFFERED_BYTES
  }

  private markStalled(receiver: Peer): void {
    if (receiver.pausedAt === 0) receiver.pausedAt = Date.now()
    this.stalledPeers.add(receiver)
  }

  private clearStalled(receiver: Peer): void {
    receiver.pausedAt = 0
    this.stalledPeers.delete(receiver)
  }

  private pauseSender(sender: Peer, receiver: Peer): void {
    this.markStalled(receiver)
    // Never pause a multiplexed host socket: one slow phone must not freeze other phones or host pongs.
    if (sender.role === 'host') return
    if (sender.pausedBy.has(receiver)) return
    const wasPaused = sender.pausedBy.size > 0
    sender.pausedBy.add(receiver)
    receiver.pausing.add(sender)
    if (!wasPaused) {
      const sock = (sender.ws as unknown as { _socket?: { pause?: () => void } })._socket
      sock?.pause?.()
    }
  }

  private resumeSendersFor(receiver: Peer): void {
    this.clearStalled(receiver)
    if (receiver.pausing.size === 0) return
    for (const sender of receiver.pausing) {
      sender.pausedBy.delete(receiver)
      if (sender.pausedBy.size === 0 && sender.ws.readyState === WebSocket.OPEN) {
        const sock = (sender.ws as unknown as { _socket?: { resume?: () => void } })._socket
        sock?.resume?.()
      }
    }
    receiver.pausing.clear()
  }

  private clearBackpressure(peer: Peer): void {
    this.resumeSendersFor(peer)
    for (const receiver of peer.pausedBy) {
      receiver.pausing.delete(peer)
      if (receiver.pausing.size === 0 && receiver.queuedBytes <= Math.floor(this.backpressureHighWaterBytes() / 2)) {
        this.clearStalled(receiver)
      }
    }
    peer.pausedBy.clear()
  }

  private evictSlowestConsumersFor(neededBytes: number, protectedKey?: string): void {
    const maxTotal = this.maxTotalBufferedBytes()
    if (this.totalQueuedBytes + neededBytes <= maxTotal) return
    const candidates = [...this.peers.values()]
      .filter(candidate => candidate.queuedBytes > 0 && candidate.key !== protectedKey)
      .sort((a, b) => b.queuedBytes - a.queuedBytes)
    for (const victim of candidates) {
      if (this.totalQueuedBytes + neededBytes <= maxTotal) break
      this.disconnectPeer(victim, 'SLOW_CONSUMER')
    }
  }

  private sendRaw(peer: Peer, data: string | Buffer, isBinary: boolean, byteLength: number, sender?: Peer): void {
    if (peer.ws.readyState !== WebSocket.OPEN) return
    const isControl = sender === undefined
    const maxSocket = this.maxSocketBufferedBytes()
    const maxTotal = this.maxTotalBufferedBytes()
    const currentBuffered = Math.max(peer.queuedBytes, peer.ws.bufferedAmount)
    if (isControl) {
      // Control/error frames never trigger cross-peer victim eviction (avoiding cascade
      // disconnects), but still enforce a strict per-socket cap and a finite global cap.
      const maxControlSocket = Math.min(maxSocket, 256 * 1024)
      const maxControlGlobal = maxTotal + Math.min(maxTotal, 8 * 1024 * 1024)
      if (currentBuffered + byteLength > maxControlSocket) {
        this.disconnectPeer(peer, 'SLOW_CONSUMER')
        return
      }
      if (this.totalQueuedBytes + byteLength > maxControlGlobal) {
        if (currentBuffered > 0) this.disconnectPeer(peer, 'SLOW_CONSUMER')
        return
      }
    } else {
      if (currentBuffered + byteLength > maxSocket) {
        this.disconnectPeer(peer, 'SLOW_CONSUMER')
        return
      }
      if (this.totalQueuedBytes + byteLength > maxTotal) {
        this.evictSlowestConsumersFor(byteLength, sender.key)
        if (peer.ws.readyState !== WebSocket.OPEN || this.peers.get(peer.key) !== peer) return
        if (this.totalQueuedBytes + byteLength > maxTotal) {
          if (peer.queuedBytes > 0 || byteLength > maxTotal) {
            this.disconnectPeer(peer, 'SLOW_CONSUMER')
            return
          }
          this.evictSlowestConsumersFor(byteLength)
          if (this.totalQueuedBytes + byteLength > maxTotal) return
        }
      }
    }
    peer.queuedBytes += byteLength
    this.totalQueuedBytes += byteLength
    const highWater = this.backpressureHighWaterBytes()
    const lowWater = Math.floor(highWater / 2)
    if (sender !== undefined && Math.max(peer.queuedBytes, peer.ws.bufferedAmount) >= highWater) {
      this.pauseSender(sender, peer)
    }
    let settled = false
    const onFlushed = () => {
      if (settled) return
      settled = true
      const release = Math.min(byteLength, peer.queuedBytes)
      peer.queuedBytes -= release
      this.totalQueuedBytes = Math.max(0, this.totalQueuedBytes - release)
      if ((peer.pausing.size > 0 || peer.pausedAt > 0) && Math.max(peer.queuedBytes, peer.ws.bufferedAmount) <= lowWater) {
        this.resumeSendersFor(peer)
      }
    }
    try {
      peer.ws.send(data, isBinary ? { binary: true } : { binary: false }, onFlushed)
    } catch {
      onFlushed()
    }
  }

  private send(peer: Peer, frame: ControlFrame): void {
    if (peer.ws.readyState !== WebSocket.OPEN) return
    const text = JSON.stringify(frame)
    this.sendRaw(peer, text, false, Buffer.byteLength(text))
  }

  private drop(link: Link, code: string): void {
    if (!this.links.delete(link.id)) return
    if (link.idHex !== undefined) this.linksByHex.delete(link.idHex)
    for (const key of [link.hostKey, link.clientKey]) {
      const peer = this.peers.get(key)
      if (peer !== undefined) this.send(peer, createControlFrame('error', { code, message: code, connectionId: link.id, retryable: true }))
    }
    const client = this.peers.get(link.clientKey)
    if (client !== undefined) this.updateClientIdle(client)
  }

  private disconnectPeer(peer: Peer, code: string): void {
    if (this.peers.get(peer.key) !== peer) return
    this.peers.delete(peer.key)
    this.removeDevicePeer(peer)
    this.buckets[peer.bucket].delete(peer)
    this.clearBackpressure(peer)
    if (peer.queuedBytes > 0) {
      this.totalQueuedBytes = Math.max(0, this.totalQueuedBytes - peer.queuedBytes)
      peer.queuedBytes = 0
    }
    if (peer.idleTimer !== undefined) {
      clearTimeout(peer.idleTimer)
      peer.idleTimer = undefined
    }
    for (const link of [...this.links.values()]) {
      if (link.hostKey === peer.key || link.clientKey === peer.key) this.drop(link, code)
    }
    closeSocketWithHardDeadline(peer.ws, code === 'CONNECTION_REPLACED' ? 4003 : 4001, code, SOCKET_CLOSE_DEADLINE_MS)
  }

  private accept(ws: WebSocket, address: string): void {
    let peer: Peer | undefined
    let authenticating = false
    let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(() => ws.terminate(), 5_000)
    deadline.unref()
    const clearDeadline = () => {
      if (deadline !== undefined) {
        clearTimeout(deadline)
        deadline = undefined
      }
    }
    let windowStart = Date.now()
    let frames = 0
    let bytes = 0
    ws.on('error', () => {})
    ws.on('close', () => {
      clearDeadline()
      if (peer !== undefined && this.peers.get(peer.key) === peer) this.disconnectPeer(peer, 'CONNECTION_FAILED')
    })
    const failSocket = (code: string, message: string, retryable = false, closeCode = 4001) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(createControlFrame('error', { code, message, retryable })))
      }
      if (peer !== undefined) this.disconnectPeer(peer, code)
      else closeSocketWithHardDeadline(ws, closeCode, code, SOCKET_CLOSE_DEADLINE_MS)
    }
    ws.on('message', (raw: RawData, binary: boolean) => {
      if (ws.readyState !== WebSocket.OPEN) return
      let frame: ControlFrame | undefined
      try {
        const size = rawByteLength(raw)
        if (Date.now() - windowStart >= 1_000) { windowStart = Date.now(); frames = 0; bytes = 0 }
        if (++frames > MAX_RELAY_FRAMES_PER_SECOND || (bytes += size) > MAX_RELAY_BYTES_PER_SECOND) throw new LinkError('RATE_LIMITED')
        this.chargeBytes(peer?.accountId ? `acct:${peer.accountId}` : address, size)
        if (binary) {
          if (peer === undefined || !peer.binaryRelay) throw new LinkError('INVALID_MESSAGE')
          if (this.peers.get(peer.key) !== peer) throw new LinkError('AUTH_INVALID')
          this.handleBinaryRelay(peer, toBuffer(raw))
          return
        }
        const text = raw.toString()
        frame = decodeControlFrame(text, { maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES, maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES })
        if (peer === undefined) {
          if (authenticating) throw new LinkError('INVALID_MESSAGE')
          const parsedHello = this.validateHello(frame)
          const auth = this.options.accountAuth
          if (auth === undefined || auth.mode === 'off') {
            peer = this.completeHello(ws, parsedHello, address, undefined)
            clearDeadline()
            return
          }
          authenticating = true
          // Hello arrived on time: give async JWKS / JWT verification its own bounded budget
          // so cold JWKS fetches do not eat into the 5 s hello-receipt deadline.
          clearDeadline()
          deadline = setTimeout(() => ws.terminate(), 10_000)
          deadline.unref()
          void auth.verify(parsedHello.accountToken)
            .then((result) => {
              authenticating = false
              if (ws.readyState !== WebSocket.OPEN) return
              if (!result.ok) {
                clearDeadline()
                failSocket(result.code, result.message, result.code === 'ACCOUNT_AUTH_EXPIRED', 4002)
                return
              }
              try {
                peer = this.completeHello(ws, parsedHello, address, result.accountId)
                clearDeadline()
              } catch (err) {
                clearDeadline()
                const code = err instanceof LinkError ? err.code : 'INVALID_MESSAGE'
                failSocket(code, code, false, 4001)
              }
            })
            .catch(() => {
              authenticating = false
              if (ws.readyState !== WebSocket.OPEN) return
              clearDeadline()
              failSocket('ACCOUNT_AUTH_INVALID', 'Account verification failed.', true, 4002)
            })
          return
        }
        if (this.peers.get(peer.key) !== peer) throw new LinkError('AUTH_INVALID')
        this.handle(peer, frame, text, size)
      } catch (error) {
        const code = error instanceof LinkError ? error.code : 'INVALID_MESSAGE'
        // A fault in one link must not close the computer's other phones.
        const connectionId = (error as { connectionId?: unknown } | undefined)?.connectionId
          ?? (frame?.payload as { connectionId?: unknown } | undefined)?.connectionId
        if (peer !== undefined && typeof connectionId === 'string' && code !== 'RATE_LIMITED') {
          const link = this.links.get(connectionId)
          if (link !== undefined && (link.hostKey === peer.key || link.clientKey === peer.key)) this.drop(link, code)
          else this.send(peer, createControlFrame('error', { code, message: code, connectionId, retryable: false }))
          return
        }
        failSocket(code, code, false, 4001)
      }
    })
  }

  private validateHello(frame: ControlFrame): HelloPayload {
    if (frame.type !== 'hello') throw new LinkError('AUTH_REQUIRED')
    const p = frame.payload as Partial<HelloPayload>
    if ((p.role !== 'host' && p.role !== 'client') || typeof p.deviceId !== 'string' || typeof p.identityKey !== 'string'
      || typeof p.accessToken !== 'string' || p.accessToken.length < 32 || p.accessToken.length > 256
      || (p.accountToken !== undefined && typeof p.accountToken !== 'string')
      || !Array.isArray(p.protocols) || !Array.isArray(p.capabilities)
      || !p.capabilities.every(item => typeof item === 'string')) {
      throw new LinkError('AUTH_INVALID')
    }
    let derived: string | undefined
    try { derived = deviceIdFor(p.identityKey) } catch {}
    if (derived !== p.deviceId) throw new LinkError('AUTH_INVALID')
    if (!p.protocols.includes(PROTOCOL_VERSION)) throw new LinkError('UNSUPPORTED_VERSION')
    return p as HelloPayload
  }

  private completeHello(ws: WebSocket, p: HelloPayload, address: string, accountId: string | undefined): Peer {
    if (this.options.store.get(p.deviceId) === undefined) this.registerNew(accountId ? `acct:${accountId}` : address)
    this.options.store.admit(p.deviceId, p.role, p.identityKey, p.accessToken)
    if (p.role === 'host') {
      // A host owns its tunnel state and drops every tunnel while reconnecting, so overlapping
      // host control sockets have no useful generation to preserve.
      for (const old of [...this.devicePeers(p.deviceId)]) this.disconnectPeer(old, 'CONNECTION_REPLACED')
    }
    const bucket = this.nextBucket
    this.nextBucket = (this.nextBucket + 1) % HEARTBEAT_BUCKETS
    const hasRelay = p.capabilities.includes(RELAY_CAPABILITY)
    const hasBinaryRelay = hasRelay && p.capabilities.includes(RELAY_BINARY_CAPABILITY)
    const peer: Peer = {
      key: randomUUID(),
      ws,
      id: p.deviceId,
      role: p.role,
      capabilities: p.capabilities,
      binaryRelay: hasBinaryRelay,
      lastPong: Date.now(),
      bucket,
      queuedBytes: 0,
      pausedAt: 0,
      pausedBy: new Set(),
      pausing: new Set(),
      ...(accountId !== undefined ? { accountId } : {}),
    }
    this.peers.set(peer.key, peer)
    this.addDevicePeer(peer)
    this.buckets[bucket].add(peer)
    const negotiatedCapabilities: string[] = []
    if (hasRelay) negotiatedCapabilities.push(RELAY_CAPABILITY)
    if (hasBinaryRelay) negotiatedCapabilities.push(RELAY_BINARY_CAPABILITY)
    const authInfo = this.options.accountAuth?.info()
    this.send(peer, createControlFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: this.options.serverVersion,
      connectionSessionId: randomUUID(),
      heartbeatIntervalMs: HEARTBEAT_MS,
      maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES,
      capabilities: negotiatedCapabilities,
      ...(authInfo ? authInfo : {}),
      ...(accountId !== undefined ? { accountId } : {}),
    }))
    this.updateClientIdle(peer)
    return peer
  }

  private addDevicePeer(peer: Peer): void {
    let set = this.peersByDevice.get(peer.id)
    if (set === undefined) {
      set = new Set()
      this.peersByDevice.set(peer.id, set)
    }
    set.add(peer)
  }

  private removeDevicePeer(peer: Peer): void {
    const set = this.peersByDevice.get(peer.id)
    if (set === undefined) return
    set.delete(peer)
    if (set.size === 0) this.peersByDevice.delete(peer.id)
  }

  private devicePeers(deviceId: string): Set<Peer> {
    return this.peersByDevice.get(deviceId) ?? new Set()
  }

  private hasDeviceRole(deviceId: string, role: 'host' | 'client'): boolean {
    for (const peer of this.devicePeers(deviceId)) if (peer.role === role) return true
    return false
  }

  private hostForDevice(deviceId: string): Peer | undefined {
    for (const peer of this.devicePeers(deviceId)) if (peer.role === 'host') return peer
    return undefined
  }

  private clientHasLink(peer: Peer): boolean {
    for (const link of this.links.values()) if (link.clientKey === peer.key) return true
    return false
  }

  private updateClientIdle(peer: Peer): void {
    if (peer.idleTimer !== undefined) {
      clearTimeout(peer.idleTimer)
      peer.idleTimer = undefined
    }
    if (peer.role !== 'client' || this.peers.get(peer.key) !== peer || this.clientHasLink(peer)) return
    const timeoutMs = positiveLimit(this.options.clientIdleTimeoutMs, CLIENT_IDLE_TIMEOUT_MS)
    peer.idleTimer = setTimeout(() => {
      peer.idleTimer = undefined
      if (!this.clientHasLink(peer)) this.disconnectPeer(peer, 'IDLE_TIMEOUT')
    }, timeoutMs)
    peer.idleTimer.unref()
  }

  private preReadyLinksForHost(hostDeviceId: string): number {
    let count = 0
    for (const link of this.links.values()) {
      if (link.hostDeviceId === hostDeviceId && link.stage !== 'ready') count += 1
    }
    return count
  }

  private connectRejectionFor(host: Peer): string | undefined {
    if (this.preReadyLinksForHost(host.id) >= positiveLimit(this.options.maxPendingLinksPerHost, DEFAULT_MAX_PENDING_LINKS_PER_HOST)) {
      return 'HOST_BUSY'
    }
    const rate = positiveNumber(this.options.maxConnectRequestsPerHostPerSecond, DEFAULT_CONNECT_REQUESTS_PER_HOST_PER_SECOND)
    const burst = positiveLimit(this.options.connectRequestBurstPerHost, DEFAULT_CONNECT_REQUEST_BURST_PER_HOST)
    const now = Date.now()
    let budget = this.connectBudgets.get(host.id)
    if (budget === undefined) {
      budget = { updated: now, tokens: burst }
      this.connectBudgets.set(host.id, budget)
    }
    budget.tokens = Math.min(burst, budget.tokens + (now - budget.updated) * rate / 1000)
    budget.updated = now
    if (budget.tokens < 1) return 'RATE_LIMITED'
    budget.tokens -= 1
    return undefined
  }

  private rejectConnectRequest(peer: Peer, code: string): void {
    this.send(peer, createControlFrame('connect.rejected', {
      connectionId: randomUUID(),
      code,
      message: code,
      retryable: code !== 'HOST_BUSY',
    }))
  }

  /**
   * Zero-copy binary relay forwarding: reads the 26-byte header directly from the Buffer,
   * validates link state and monotonic counter, and forwards the original Buffer untouched.
   */
  private handleBinaryRelay(peer: Peer, buf: Buffer): void {
    if (buf.byteLength < BINARY_RELAY_HEADER_BYTES + MIN_NOISE_CIPHERTEXT_BYTES
      || buf.byteLength > MAX_RELAY_FRAME_BYTES
      || buf[0] !== BINARY_RELAY_VERSION
      || buf[1] !== 0) {
      throw new LinkError('INVALID_MESSAGE')
    }
    const connHex = buf.toString('hex', 2, 18)
    const link = this.linksByHex.get(connHex)
    if (link === undefined) {
      throw Object.assign(new LinkError('CONNECTION_NOT_FOUND'), { connectionId: hexToUuid(connHex) })
    }
    if (!link.binary || (peer.key !== link.hostKey && peer.key !== link.clientKey)) {
      throw new LinkError('CONNECTION_NOT_FOUND')
    }
    const otherKey = peer.key === link.hostKey ? link.clientKey : link.hostKey
    const other = this.peers.get(otherKey)
    if (other === undefined) throw Object.assign(new LinkError('CONNECTION_FAILED'), { connectionId: link.id })
    const counter = buf.readUInt32BE(18) * 0x1_0000_0000 + buf.readUInt32BE(22)
    if (link.stage !== 'ready' || !Number.isSafeInteger(counter) || counter <= (link.counters.get(peer.key) ?? -1)) {
      throw Object.assign(new LinkError('INVALID_MESSAGE'), { connectionId: link.id })
    }
    link.counters.set(peer.key, counter)
    this.sendRaw(other, buf, true, buf.byteLength, peer)
  }

  private handle(peer: Peer, frame: ControlFrame, rawText: string, rawBytes: number): void {
    const p = frame.payload as Record<string, unknown>
    if (frame.type === 'ping') { this.send(peer, createControlFrame('pong', { nonce: p.nonce })); return }
    if (frame.type === 'pong') {
      if (peer.nonce !== undefined && p.nonce === peer.nonce) { peer.lastPong = Date.now(); peer.nonce = undefined }
      return
    }
    if (frame.type === 'connect.request') { this.connectRequest(peer, frame.payload as Partial<ConnectRequestPayload>); return }
    const link = typeof p.connectionId === 'string' ? this.links.get(p.connectionId) : undefined
    if (link === undefined || (peer.key !== link.hostKey && peer.key !== link.clientKey)) throw new LinkError('CONNECTION_NOT_FOUND')
    const otherKey = peer.key === link.hostKey ? link.clientKey : link.hostKey
    const other = this.peers.get(otherKey)
    if (other === undefined) throw new LinkError('CONNECTION_FAILED')
    if (frame.type === 'connect.accepted') {
      if (peer.key !== link.hostKey || link.stage !== 'pending') throw new LinkError('INVALID_MESSAGE')
      link.stage = 'accepted'
      const accepted = frame.payload as Partial<ConnectAcceptedPayload>
      if (link.binary && accepted.binary !== true) {
        link.binary = false
        if (link.idHex !== undefined) {
          this.linksByHex.delete(link.idHex)
          link.idHex = undefined
        }
      }
      this.send(other, createControlFrame('connect.accepted', {
        connectionId: link.id,
        ...(link.binary ? { binary: true } : {}),
      }))
      return
    }
    if (frame.type === 'connect.rejected') {
      // The computer may end a link at any stage, for example when a pairing fails.
      if (peer.key !== link.hostKey) throw new LinkError('INVALID_MESSAGE')
      this.links.delete(link.id)
      if (link.idHex !== undefined) this.linksByHex.delete(link.idHex)
      this.send(other, frame)
      const client = this.peers.get(link.clientKey)
      if (client !== undefined) this.updateClientIdle(client)
      return
    }
    if (p.targetDeviceId !== (peer.key === link.hostKey ? link.clientDeviceId : link.hostDeviceId)) throw new LinkError('CONNECTION_NOT_FOUND')
    if (frame.type === 'secure.handshake') {
      const { step, data } = frame.payload as Partial<SecureHandshakePayload>
      if (typeof data !== 'string') throw new LinkError('INVALID_MESSAGE')
      if (step === 1 && peer.key === link.clientKey && link.stage === 'accepted') link.stage = 'handshake'
      else if (step === 2 && peer.key === link.hostKey && link.stage === 'handshake') link.stage = 'ready'
      else throw new LinkError('INVALID_MESSAGE')
      this.sendRaw(other, rawText, false, rawBytes, peer)
      return
    }
    if (frame.type === 'relay') {
      const { counter, ciphertext } = frame.payload as Partial<RelayPayload>
      if (link.stage !== 'ready' || !Number.isSafeInteger(counter) || typeof ciphertext !== 'string'
        || counter! <= (link.counters.get(peer.key) ?? -1)) {
        throw new LinkError('INVALID_MESSAGE')
      }
      link.counters.set(peer.key, counter!)
      // Forward the already-validated UTF-8 frame verbatim without JSON.stringify re-allocation.
      this.sendRaw(other, rawText, false, rawBytes, peer)
      return
    }
    throw new LinkError('INVALID_MESSAGE')
  }

  private connectRequest(peer: Peer, request: Partial<ConnectRequestPayload>): void {
    if (peer.role !== 'client') throw new LinkError('INVALID_MESSAGE')
    const host = typeof request.hostDeviceId === 'string' ? this.hostForDevice(request.hostDeviceId) : undefined
    if (host === undefined || host.role !== 'host') {
      this.send(peer, createControlFrame('error', { code: 'HOST_OFFLINE', message: 'The computer is offline.', retryable: true }))
      return
    }
    if (!peer.capabilities.includes(RELAY_CAPABILITY) || !host.capabilities.includes(RELAY_CAPABILITY)) {
      throw new LinkError('CAPABILITY_NOT_SUPPORTED')
    }
    for (const old of this.links.values()) {
      if (old.clientKey === peer.key) throw new LinkError('INVALID_MESSAGE')
    }
    if (this.links.size >= (this.options.maxLinks ?? 1024)) throw new LinkError('RATE_LIMITED')
    const rejection = this.connectRejectionFor(host)
    if (rejection !== undefined) {
      this.rejectConnectRequest(peer, rejection)
      return
    }
    const id = randomUUID()
    const canBinary = peer.binaryRelay && host.binaryRelay
    const idBytes = canBinary ? uuidToBytes(id) : undefined
    const idHex = idBytes === undefined ? undefined : uuidBytesToHex(idBytes)
    const link: Link = {
      id,
      idHex,
      binary: idHex !== undefined,
      hostKey: host.key,
      clientKey: peer.key,
      hostDeviceId: host.id,
      clientDeviceId: peer.id,
      stage: 'pending',
      created: Date.now(),
      counters: new Map(),
    }
    this.links.set(link.id, link)
    if (idHex !== undefined) this.linksByHex.set(idHex, link)
    this.updateClientIdle(peer)
    this.send(host, createControlFrame('connect.incoming', {
      connectionId: link.id,
      clientDeviceId: peer.id,
      clientIdentityKey: this.options.store.get(peer.id)!.identityKey,
      ...(link.binary ? { binary: true } : {}),
    }))
  }
}

function rawByteLength(raw: RawData): number {
  if (Buffer.isBuffer(raw)) return raw.byteLength
  if (raw instanceof ArrayBuffer) return raw.byteLength
  let total = 0
  for (const part of raw) total += part.byteLength
  return total
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof ArrayBuffer) return Buffer.from(raw)
  return Buffer.concat(raw)
}

function hexToUuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Phone apps send no Origin; a browser page may only connect from the Server's own origin. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === req.headers.host } catch { return false }
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}
