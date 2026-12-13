import {
  PROTOCOL_VERSION,
  RELAY_BINARY_CAPABILITY,
  RELAY_CAPABILITY,
  SecureMessageCodec,
  acceptNegotiatedCapabilities,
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
  type ConnectIncomingPayload,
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
import { deviceIdFor, fromBase64Url, toBase64Url } from './keys.ts'
import { NoiseIkSession, createNoisePrologue } from './noise.ts'
import { BINARY_RPC_FEATURE, decodeHandshakeHello, encodeHandshakeHello, type HandshakeHello } from './pairing.ts'
import type { DeviceIdentity } from './secure-transport.ts'
import { waitForRelayCapacity } from './transport.ts'
import { closeSocketWithHardDeadline } from './socket-close.ts'

export interface HostRequest {
  deviceId: string
  signal: AbortSignal
  /** Raw binary payload attached to this RPC call, when the peer used DSBB framing. */
  binary?: Uint8Array
  /** Whether the peer negotiated raw binary RPC replies (`withBinary`). */
  supportsBinary: boolean
}

export interface HostLinkOptions {
  url: string
  identity: DeviceIdentity
  accessToken: string
  /** Optional cloud account JWT (or async provider) for auth-enabled Relay Servers. */
  accountToken?: string
  getAccountToken?: (options?: { forceRefresh?: boolean }) => string | undefined | Promise<string | undefined>
  onAuthError?: (code: string, message: string) => void
  name?: string
  /** Whether a device may start a handshake. */
  admits(deviceId: string, identityKey: string): boolean
  /** The final check, with what the phone sent inside the encrypted handshake. */
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean | Promise<boolean>
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  createSocket?: (url: string) => WebSocket
  maxTunnels?: number
  /** Half-open Noise handshakes across the Relay control channel; a full pool evicts the oldest. */
  maxPendingTunnels?: number
  /** Half-open Noise handshakes claiming one device; a full bucket evicts the oldest. */
  maxPendingTunnelsPerDevice?: number
  handshakeTimeoutMs?: number
  retryMs?: readonly [number, number]
  onStatus?: (status: HostLinkStatus) => void
  /** How many phones hold a ready tunnel, fired on each change. */
  onReadyCount?: (count: number) => void
}

export type HostLinkStatus = 'stopped' | 'connecting' | 'online' | 'offline'

interface Tunnel {
  connectionId: string
  connectionIdBytes?: Uint8Array
  connectionIdHex?: string
  binaryRelay: boolean
  binaryRpc: boolean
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
  // Unsettled emit() sends; a phone too far behind gets dropped and reconnects.
  emitPending?: number
}

const MAX_CALLS_PER_TUNNEL = 32
const MAX_EMIT_PENDING = 256
const SERVER_SILENCE_MS = 75_000
const HOST_WATCHDOG_INTERVAL_MS = 10_000
const HOST_PROBE_SILENCE_MS = 35_000
const HOST_PROBE_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 15_000
const SOCKET_CLOSE_DEADLINE_MS = 1_000
const DEFAULT_MAX_PENDING_TUNNELS = 32
const DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE = 4

class TunnelError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * The computer's side of the link: it keeps one control connection to the Server,
 * answers phones as the Noise responder, and runs their calls. It sends a reply once
 * and never repeats a call.
 */
export class HostLink {
  private readonly options: HostLinkOptions
  private readonly pendingTunnels = new Map<string, Tunnel>()
  private readonly readyTunnels = new Map<string, Tunnel>()
  private readonly tunnelsByHex = new Map<string, Tunnel>()
  private socket?: WebSocket
  private limits: ControlFrameByteLimits = {}
  private serverBinaryRelay = false
  private running = false
  private loopDone?: Promise<void>
  private wake?: () => void
  private endAttempt?: () => void
  private currentStatus: HostLinkStatus = 'stopped'
  private lastError?: string
  private lastAuthError?: string
  private forceRefreshNext = false
  private immediateReconnect = false
  private readonly statusWaiters = new Set<() => void>()

  constructor(options: HostLinkOptions) {
    if (deviceIdFor(options.identity.publicKey) !== options.identity.deviceId) {
      throw new Error('The computer\'s device id does not match its identity key.')
    }
    this.options = options
  }

  get status(): HostLinkStatus { return this.currentStatus }

  /** Why the last connect attempt failed, kept for surfaces that show 'offline'. */
  get error(): string | undefined { return this.lastError }

  /** Set when the Server rejected the cloud account token (e.g. ACCOUNT_AUTH_REQUIRED). */
  get authError(): string | undefined { return this.lastAuthError }

  /** Wakes or restarts the reconnect loop immediately, e.g. right after the user signs in or out. */
  reconnectNow(): void {
    this.lastAuthError = undefined
    this.forceRefreshNext = false
    if (!this.running) return
    this.immediateReconnect = true
    if (this.wake !== undefined) {
      this.wake()
      return
    }
    if (this.socket !== undefined) closeSocketWithHardDeadline(this.socket, 1000, 'reconnect', SOCKET_CLOSE_DEADLINE_MS)
    this.endAttempt?.()
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.loopDone = this.loop()
  }

  async stop(): Promise<void> {
    this.running = false
    this.wake?.()
    if (this.socket !== undefined) closeSocketWithHardDeadline(this.socket, 1000, 'stop', SOCKET_CLOSE_DEADLINE_MS)
    // A socket closed while it is still connecting may never report its close, so
    // the attempt is ended here too.
    this.endAttempt?.()
    await this.loopDone
    this.loopDone = undefined
  }

  async waitOnline(timeoutMs = 10_000): Promise<void> {
    const started = Date.now()
    while (this.currentStatus !== 'online') {
      const left = timeoutMs - (Date.now() - started)
      if (left <= 0) throw new Error('The computer did not reach the Server in time.')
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

  /** Phones with a finished handshake. */
  connectedDevices(): string[] {
    return [...new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))]
  }

  /** Ends every link of a device, for example when the user removes it. */
  disconnect(deviceId: string): void {
    for (const tunnel of [...this.pendingTunnels.values(), ...this.readyTunnels.values()]) {
      if (tunnel.deviceId === deviceId) this.dropTunnel(tunnel, 'DEVICE_REVOKED')
    }
  }

  /** Tells every connected phone that something changed. */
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

  private tunnelFor(connectionId: string): Tunnel | undefined {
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

  private reserveReadySlot(tunnel: Tunnel): boolean {
    // A replacement reservation follows the device even if its old ready tunnel is
    // dropped while authorization is still unresolved; otherwise another device could
    // take that slot and the proven reconnect would commit above the ready quota.
    const devices = this.readyReservationUnion()
    if (!devices.has(tunnel.deviceId) && devices.size >= this.readyLimit()) return false
    tunnel.readyReserved = true
    return true
  }

  private releaseReadySlot(tunnel: Tunnel): void {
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

  private async loop(): Promise<void> {
    const [min, max] = this.options.retryMs ?? [1_000, 60_000]
    let delay = min
    while (this.running) {
      this.immediateReconnect = false
      this.setStatus('connecting')
      const reachedServer = await this.connectOnce().catch(() => false)
      this.dropAll()
      if (!this.running) break
      if (this.immediateReconnect) {
        this.immediateReconnect = false
        this.lastAuthError = undefined
        delay = min
        continue
      }
      this.setStatus('offline')
      if (reachedServer) delay = min
      // Immediate retry once on ACCOUNT_AUTH_EXPIRED after triggering a forced refresh;
      // back off to max when sign-in is required so we do not hammer the Relay.
      const waitMs = this.forceRefreshNext
        ? min
        : (this.lastAuthError === 'ACCOUNT_AUTH_REQUIRED' || this.lastAuthError === 'ACCOUNT_AUTH_INVALID')
          ? max
          : delay
      await new Promise<void>(resolve => {
        const done = (): void => {
          clearTimeout(timer)
          if (this.wake === done) this.wake = undefined
          resolve()
        }
        const timer = setTimeout(done, waitMs * (0.8 + Math.random() * 0.4))
        this.wake = done
      })
      delay = (this.forceRefreshNext || this.immediateReconnect) ? min : Math.min(delay * 2, max)
    }
    this.setStatus('stopped')
  }

  /** One control connection; resolves when it closes, with whether the Server accepted us. */
  private async connectOnce(): Promise<boolean> {
    const forceRefresh = this.forceRefreshNext
    this.forceRefreshNext = false
    let prefetchedToken: string | undefined = this.options.accountToken
    if (this.options.getAccountToken !== undefined) {
      let aborted = false
      prefetchedToken = await new Promise<string | undefined>(resolve => {
        let settled = false
        const finish = (token: string | undefined): void => {
          if (settled) return
          settled = true
          if (this.endAttempt === abort) this.endAttempt = undefined
          resolve(token)
        }
        const abort = (): void => {
          aborted = true
          finish(undefined)
        }
        this.endAttempt = abort
        void Promise.resolve()
          .then(() => this.options.getAccountToken!({ forceRefresh }))
          .then(token => finish(token || this.options.accountToken))
          .catch(() => finish(this.options.accountToken))
      })
      if (aborted || !this.running || this.immediateReconnect) return false
    }
    return await new Promise(resolve => {
      let accepted = false
      let ended = false
      let lastHeard = Date.now()
      let lastTick = lastHeard
      let probeAt = 0
      let suspendGraceUsed = false
      const socket = this.options.createSocket?.(this.options.url) ?? new WebSocket(this.options.url)
      socket.binaryType = 'arraybuffer'
      this.socket = socket
      this.limits = {}
      this.serverBinaryRelay = false
      let watchdog: ReturnType<typeof setInterval> | undefined
      const end = (): void => {
        if (ended) return
        ended = true
        if (watchdog !== undefined) clearInterval(watchdog)
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
        if (this.socket === socket) this.socket = undefined
        if (this.endAttempt === end) this.endAttempt = undefined
        resolve(accepted)
      }
      this.endAttempt = end
      const closeAndEnd = (): void => {
        closeSocketWithHardDeadline(socket, 1000, 'close', SOCKET_CLOSE_DEADLINE_MS)
        end()
      }
      const probeServer = (now: number): void => {
        if (this.socket !== socket || socket.readyState !== 1) {
          closeAndEnd()
          return
        }
        probeAt = now
        try {
          this.sendControl('ping', { nonce: now })
        } catch {
          closeAndEnd()
        }
      }
      watchdog = setInterval(() => {
        const now = Date.now()
        const tickGap = now - lastTick
        lastTick = now
        if (!accepted) {
          if (now - lastHeard > SERVER_SILENCE_MS) closeAndEnd()
          return
        }
        if (tickGap >= HOST_WATCHDOG_INTERVAL_MS * 3 && !suspendGraceUsed) {
          suspendGraceUsed = true
          probeServer(now)
          return
        }
        if (probeAt > 0) {
          if (now - Math.max(lastHeard, probeAt) >= HOST_PROBE_TIMEOUT_MS) closeAndEnd()
          return
        }
        if (now - lastHeard >= HOST_PROBE_SILENCE_MS) probeServer(now)
      }, HOST_WATCHDOG_INTERVAL_MS)
      ;(watchdog as { unref?: () => void }).unref?.()
      socket.onopen = () => {
        if (this.socket !== socket || socket.readyState !== 1) return
        try {
          this.sendControl('hello', {
            role: 'host',
            deviceId: this.options.identity.deviceId,
            identityKey: this.options.identity.publicKey,
            accessToken: this.options.accessToken,
            ...(prefetchedToken ? { accountToken: prefetchedToken } : {}),
            protocols: [PROTOCOL_VERSION],
            capabilities: [RELAY_CAPABILITY, RELAY_BINARY_CAPABILITY],
          } satisfies HelloPayload)
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error)
          closeAndEnd()
        }
      }
      socket.onmessage = event => {
        lastHeard = Date.now()
        probeAt = 0
        suspendGraceUsed = false
        try {
          if (typeof event.data !== 'string') {
            if (!accepted || !this.serverBinaryRelay) throw new Error('Control frames must be text.')
            const bytes = toUint8Array(event.data)
            if (bytes === undefined) throw new Error('Binary relay frame is invalid.')
            this.handleBinaryRelay(bytes)
            return
          }
          const frame = decodeControlFrame(event.data, this.limits)
          if (frame.type === 'hello.ack') {
            this.acceptHello(frame.payload as Partial<HelloAckPayload>)
            accepted = true
            this.lastError = undefined
            this.lastAuthError = undefined
            this.forceRefreshNext = false
            this.setStatus('online')
            return
          }
          if (!accepted) {
            if (frame.type === 'error') {
              const payload = frame.payload as { code?: unknown; message?: unknown }
              const code = typeof payload.code === 'string' ? payload.code : 'AUTH_INVALID'
              const message = typeof payload.message === 'string' && payload.message !== '' ? payload.message : code
              if (code === 'ACCOUNT_AUTH_EXPIRED') {
                this.forceRefreshNext = true
                this.lastAuthError = code
                this.lastError = message
                this.options.onAuthError?.(code, message)
              } else if (code === 'ACCOUNT_AUTH_REQUIRED' || code === 'ACCOUNT_AUTH_INVALID') {
                this.lastAuthError = code
                this.lastError = message
                this.options.onAuthError?.(code, message)
              }
              throw new Error(message)
            }
            throw new Error('The Server did not answer hello first.')
          }
          this.handleFrame(frame)
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error)
          closeAndEnd()
        }
      }
      // An error ends the attempt here: on Node 22's WebSocket, close() on a socket that
      // failed while connecting fires error again and no close, so it is called once.
      let closing = false
      socket.onerror = () => {
        this.lastError = 'The Server did not answer the connection.'
        if (closing) return
        closing = true
        closeSocketWithHardDeadline(socket, 1000, 'error', SOCKET_CLOSE_DEADLINE_MS)
        end()
      }
      socket.onclose = () => {
        if (!accepted && this.lastError === undefined) this.lastError = 'The Server closed the connection.'
        end()
      }
    })
  }

  private acceptHello(payload: Partial<HelloAckPayload>): void {
    if (payload.protocol !== PROTOCOL_VERSION) throw new Error('The Server chose an unsupported protocol.')
    const negotiated = acceptNegotiatedCapabilities([RELAY_CAPABILITY, RELAY_BINARY_CAPABILITY], payload.capabilities)
    if (!negotiated.includes(RELAY_CAPABILITY)) {
      throw new Error('The Server does not relay.')
    }
    this.serverBinaryRelay = negotiated.includes(RELAY_BINARY_CAPABILITY)
    this.limits = { maxControlFrameBytes: payload.maxControlFrameBytes, maxRelayFrameBytes: payload.maxRelayFrameBytes }
  }

  private handleBinaryRelay(bytes: Uint8Array): void {
    const decoded = decodeBinaryRelayFrame(bytes, this.limits)
    const tunnel = this.tunnelsByHex.get(decoded.connectionIdHex)
    if (tunnel === undefined) return
    try {
      if (!tunnel.binaryRelay || tunnel.stage !== 'ready' || decoded.counter <= tunnel.lastCounter) {
        throw new TunnelError('INVALID_MESSAGE', 'Relay frame out of order.')
      }
      tunnel.lastCounter = decoded.counter
      const plain = tunnel.incoming.decode(tunnel.noise.decrypt(decoded.ciphertext))
      if (plain === undefined) return
      const { message, binary } = decodeMessageWithBinary(plain)
      void this.serve(tunnel, message, binary)
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'INVALID_MESSAGE')
    }
  }

  private handleFrame(frame: ControlFrame): void {
    const payload = frame.payload as Record<string, unknown>
    if (frame.type === 'ping') { this.sendControl('pong', payload); return }
    if (frame.type === 'connect.incoming') { this.incoming(payload as Partial<ConnectIncomingPayload>); return }
    if (frame.type === 'error') {
      const tunnel = typeof payload.connectionId === 'string' ? this.tunnelFor(payload.connectionId) : undefined
      if (tunnel !== undefined) this.dropTunnel(tunnel, undefined)
      return
    }
    if (frame.type !== 'secure.handshake' && frame.type !== 'relay') return
    const tunnel = typeof payload.connectionId === 'string' ? this.tunnelFor(payload.connectionId) : undefined
    if (tunnel === undefined) return
    try {
      if (payload.targetDeviceId !== this.options.identity.deviceId) throw new TunnelError('INVALID_MESSAGE', 'Frame for another device.')
      if (frame.type === 'secure.handshake') void this.handshake(tunnel, payload as Partial<SecureHandshakePayload>)
      else this.relay(tunnel, payload as Partial<RelayPayload>)
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'INVALID_MESSAGE')
    }
  }

  private incoming(payload: Partial<ConnectIncomingPayload>): void {
    const { connectionId, clientDeviceId, clientIdentityKey } = payload
    if (typeof connectionId !== 'string' || connectionId.length === 0) return
    const reject = (code: string) => this.sendControl('connect.rejected', { connectionId, code, message: code })
    let validKey = false
    try { validKey = typeof clientIdentityKey === 'string' && deviceIdFor(clientIdentityKey) === clientDeviceId } catch {}
    if (!validKey || this.tunnelFor(connectionId) !== undefined) { reject('INVALID_MESSAGE'); return }
    if (!this.options.admits(clientDeviceId!, clientIdentityKey!)) { reject('NOT_PAIRED'); return }
    this.makePendingRoom(clientDeviceId!)
    const { identity } = this.options
    const idBytes = this.serverBinaryRelay && payload.binary === true ? uuidToBytes(connectionId) : undefined
    const idHex = idBytes === undefined ? undefined : uuidBytesToHex(idBytes)
    const tunnel: Tunnel = {
      connectionId,
      connectionIdBytes: idBytes,
      connectionIdHex: idHex,
      binaryRelay: idBytes !== undefined,
      binaryRpc: false,
      deviceId: clientDeviceId!,
      identityKey: clientIdentityKey!,
      noise: new NoiseIkSession({
        role: 'responder',
        localPrivateKey: identity.privateKey,
        localPublicKey: identity.publicKey,
        remotePublicKey: clientIdentityKey!,
        prologue: createNoisePrologue(connectionId, identity.deviceId, clientDeviceId!),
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
      ;(tunnel.handshakeTimer as { unref?: () => void }).unref?.()
    }
    this.pendingTunnels.set(connectionId, tunnel)
    if (idHex !== undefined) this.tunnelsByHex.set(idHex, tunnel)
    this.sendControl('connect.accepted', { connectionId, ...(tunnel.binaryRelay ? { binary: true } : {}) })
  }

  private async handshake(tunnel: Tunnel, payload: Partial<SecureHandshakePayload>): Promise<void> {
    try {
      if (payload.step !== 1 || tunnel.stage !== 'accepted' || typeof payload.data !== 'string') {
        throw new TunnelError('INVALID_MESSAGE', 'Handshake out of order.')
      }
      tunnel.stage = 'handshake'
      const hello = decodeHandshakeHello(tunnel.noise.readHandshake(fromBase64Url(payload.data)))
      if (!this.reserveReadySlot(tunnel)) throw new TunnelError('HOST_BUSY', 'The computer has no free phone slot.')
      let allowed: boolean
      try {
        if (this.pendingTunnels.get(tunnel.connectionId) !== tunnel) return
        allowed = await this.options.authorize(tunnel.deviceId, tunnel.identityKey, hello)
      } catch (error) {
        this.dropTunnel(tunnel, 'HANDSHAKE_FAILED')
        throw error
      }
      if (this.pendingTunnels.get(tunnel.connectionId) !== tunnel) return
      if (!allowed) throw new TunnelError('NOT_PAIRED', 'The phone is not paired.')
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
      this.sendControl('secure.handshake', {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.deviceId,
        step: 2,
        data: toBase64Url(reply),
      } satisfies SecureHandshakePayload)
      for (const existing of replacing) this.dropTunnel(existing, 'CONNECTION_REPLACED')
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'HANDSHAKE_FAILED')
    }
  }

  private relay(tunnel: Tunnel, payload: Partial<RelayPayload>): void {
    if (tunnel.stage !== 'ready' || !Number.isSafeInteger(payload.counter) || payload.counter! <= tunnel.lastCounter
      || typeof payload.ciphertext !== 'string') {
      throw new TunnelError('INVALID_MESSAGE', 'Relay frame out of order.')
    }
    tunnel.lastCounter = payload.counter!
    const plain = tunnel.incoming.decode(tunnel.noise.decrypt(fromBase64Url(payload.ciphertext)))
    if (plain === undefined) return
    const { message, binary } = decodeMessageWithBinary(plain)
    void this.serve(tunnel, message, binary)
  }

  private async serve(tunnel: Tunnel, message: RemoteMessage, binary?: Uint8Array): Promise<void> {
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

  /** Noise counters are not re-entrant, so each tunnel sends one message at a time. */
  private sendSecure(tunnel: Tunnel, data: Uint8Array): Promise<void> {
    const run = tunnel.sendTail.then(async () => {
      for (const plaintext of tunnel.outgoing.encode(data)) {
        if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.socket === undefined) throw new Error('The tunnel closed.')
        const ciphertext = tunnel.noise.encrypt(plaintext)
        const socket = this.socket
        if (tunnel.binaryRelay && tunnel.connectionIdBytes !== undefined) {
          const frame = encodeBinaryRelayFrame(tunnel.connectionIdBytes, tunnel.counter, ciphertext, this.limits)
          await waitForRelayCapacity(socket, frame.byteLength)
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.socket !== socket || socket.readyState !== 1) {
            throw new Error('The tunnel closed.')
          }
          socket.send(frame)
        } else {
          const frame = encodeControlFrame(createControlFrame('relay', {
            connectionId: tunnel.connectionId,
            targetDeviceId: tunnel.deviceId,
            counter: tunnel.counter,
            ciphertext: toBase64Url(ciphertext),
          } satisfies RelayPayload), this.limits)
          await waitForRelayCapacity(socket, utf8ByteLength(frame))
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.socket !== socket || socket.readyState !== 1) {
            throw new Error('The tunnel closed.')
          }
          socket.send(frame)
        }
        tunnel.counter += 1
      }
    })
    tunnel.sendTail = run.catch(() => undefined)
    return run
  }

  private dropTunnel(tunnel: Tunnel, code: string | undefined): void {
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
    if (tunnel.connectionIdHex !== undefined) this.tunnelsByHex.delete(tunnel.connectionIdHex)
    if (wasReady) this.notifyReadyCount()
    for (const controller of tunnel.calls.values()) controller.abort(new Error('The phone link closed.'))
    tunnel.calls.clear()
    tunnel.noise.destroy()
    tunnel.incoming.reset()
    tunnel.outgoing.reset()
    if (code !== undefined) {
      try { this.sendControl('connect.rejected', { connectionId: tunnel.connectionId, code, message: code }) } catch {}
    }
  }

  private dropAll(): void {
    for (const tunnel of [...this.pendingTunnels.values(), ...this.readyTunnels.values()]) this.dropTunnel(tunnel, undefined)
  }

  private sendControl(type: ControlFrameType, payload: unknown): void {
    if (this.socket?.readyState !== 1) throw new Error('The Server connection is not open.')
    this.socket.send(encodeControlFrame(createControlFrame(type, payload), this.limits))
  }
}

function toUint8Array(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}
