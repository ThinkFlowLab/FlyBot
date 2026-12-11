import {
  PROTOCOL_VERSION,
  RELAY_BINARY_CAPABILITY,
  RELAY_CAPABILITY,
  acceptNegotiatedCapabilities,
  createControlFrame,
  decodeBinaryRelayFrame,
  decodeControlFrame,
  encodeBinaryRelayFrame,
  encodeControlFrame,
  utf8ByteLength,
  uuidBytesToHex,
  uuidToBytes,
  type ConnectAcceptedPayload,
  type ConnectRequestPayload,
  type ControlFrameByteLimits,
  type ControlFrameType,
  type HelloAckPayload,
  type HelloPayload,
  type RelayPayload,
  type SecureHandshakePayload,
  type TransportStats,
} from './frames.ts'
import { fromBase64Url, toBase64Url } from './keys.ts'
import { BaseTransport, type SecureHandshakeTransport, waitForRelayCapacity } from './transport.ts'

export interface RelayTransportOptions {
  deviceId: string
  identityKey: string
  accessToken: string
  /** Optional cloud account JWT (or async provider) for auth-enabled Relay Servers. */
  accountToken?: string
  getAccountToken?: () => string | undefined | Promise<string | undefined>
  targetDeviceId: string
  capabilities?: string[]
  handshakeTimeoutMs?: number
  /** How often a ready socket's silence is checked; default 5 s. */
  watchdogIntervalMs?: number
  /** Silence after which a ready socket is probed; default 15 s. */
  watchdogSilenceMs?: number
  /** Silence after a probe that declares the link dead; default 10 s. */
  probeTimeoutMs?: number
  createSocket?: (url: string) => WebSocket
}

/** Client side of the Server's Relay: the Server only forwards ciphertext. */
export class RelayTransport extends BaseTransport implements SecureHandshakeTransport {
  private readonly handshakeHandlers = new Set<(step: number, data: Uint8Array) => void>()
  private socket?: WebSocket
  private bytesSent = 0
  private bytesReceived = 0
  private connectionId?: string
  private connectionIdBytes?: Uint8Array
  private connectionIdHex?: string
  private serverBinaryRelay = false
  private binaryRelay = false
  private relayCounter = 0
  private lastReceivedCounter = -1
  /** Why the Host or Server dropped a connection that was already set up, such as a phone no longer paired. */
  closeReason?: Error
  private readyResolve?: () => void
  private readyReject?: (error: Error) => void
  private handshakeTimer?: ReturnType<typeof setTimeout>
  private controlFrameLimits: ControlFrameByteLimits = {}
  private connectGen = 0
  private connecting = false
  private abortPreConnect?: () => void
  /** Last frame heard from the current socket, unanswered probe start/last ping timestamps (0 = none), and its timer. */
  private lastHeard = 0
  private probeAt = 0
  private pingSentAt = 0
  private probeDeadline = 0
  private probeTimer?: ReturnType<typeof setTimeout>
  /** Ends the current socket (reports its close once, without waiting for its close event). */
  private endCurrent?: (reason?: Error, emit?: boolean) => void
  private readonly url: string
  private readonly options: RelayTransportOptions

  constructor(url: string, options: RelayTransportOptions) {
    super()
    this.url = url
    this.options = options
  }

  async connect(): Promise<void> {
    if (this.socket !== undefined || this.connecting) return
    const gen = ++this.connectGen
    let prefetchedToken: string | undefined = this.options.accountToken
    if (this.options.getAccountToken !== undefined) {
      this.connecting = true
      try {
        const fetched = await new Promise<string | undefined>((resolve, reject) => {
          let settled = false
          const finish = (err?: Error, value?: string) => {
            if (settled) return
            settled = true
            if (this.abortPreConnect === onAbort) this.abortPreConnect = undefined
            if (err !== undefined) reject(err)
            else resolve(value)
          }
          const onAbort = () => finish(Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' }))
          this.abortPreConnect = onAbort
          void Promise.resolve()
            .then(() => this.options.getAccountToken!())
            .then(token => finish(undefined, token || this.options.accountToken))
            .catch(() => finish(undefined, this.options.accountToken))
        })
        if (this.connectGen !== gen) {
          throw Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' })
        }
        prefetchedToken = fetched
      } finally {
        if (this.connectGen === gen) this.connecting = false
      }
    }
    this.socket = this.options.createSocket?.(this.url) ?? new WebSocket(this.url)
    this.controlFrameLimits = {}
    this.relayCounter = 0
    this.lastReceivedCounter = -1
    this.serverBinaryRelay = false
    this.binaryRelay = false
    this.connectionIdBytes = undefined
    this.connectionIdHex = undefined
    this.closeReason = undefined
    this.socket.binaryType = 'arraybuffer'
    await new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
      this.handshakeTimer = setTimeout(
        () => this.failConnection(Object.assign(new Error('Relay control handshake timed out'), { code: 'SERVER_UNREACHABLE' })),
        this.options.handshakeTimeoutMs ?? 10_000,
      )
      const socket = this.socket!
      // Every event from this socket counts only while it is still the current
      // one: a timed-out or replaced socket may still deliver late events, and
      // a stale close must never clear the live connection.
      const stale = () => this.socket !== socket
      // Giving up on this socket reports its close at once — on a half-open
      // link the socket's own close event can take minutes to arrive.
      let ended = false
      let suspendGraceUsed = false
      let watchdog: ReturnType<typeof setInterval> | undefined
      const detachHandlers = () => {
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
      }
      const endSocket = (reason?: Error, emit = true) => {
        if (ended) return
        ended = true
        detachHandlers()
        if (reason !== undefined) this.closeReason = reason
        socket.close()
        if (this.socket === socket) {
          this.socket = undefined
          this.connectionId = undefined
          this.connectionIdBytes = undefined
          this.connectionIdHex = undefined
          this.binaryRelay = false
          this.endCurrent = undefined
        }
        if (watchdog !== undefined) clearInterval(watchdog)
        this.clearProbe()
        if (emit) this.emitClose()
      }
      this.endCurrent = endSocket
      this.lastHeard = Date.now()
      this.clearProbe()
      socket.onmessage = event => {
        if (!stale()) {
          this.lastHeard = Date.now()
          suspendGraceUsed = false
          this.clearProbe()
          this.handleSocketMessage(event.data)
        }
      }
      socket.onopen = () => {
        if (stale() || socket.readyState !== 1) return
        try {
          this.sendControl('hello', {
            role: 'client',
            deviceId: this.options.deviceId,
            identityKey: this.options.identityKey,
            accessToken: this.options.accessToken,
            ...(prefetchedToken ? { accountToken: prefetchedToken } : {}),
            protocols: [PROTOCOL_VERSION],
            capabilities: this.offeredCapabilities(),
          } satisfies HelloPayload)
        } catch (error) {
          this.failConnection(error instanceof Error ? error : new Error('Failed to send hello frame'))
        }
      }
      socket.onerror = () => { if (!stale()) this.failConnection(Object.assign(new Error(`RelayTransport failed to connect to ${this.url}`), { code: 'SERVER_UNREACHABLE' })) }
      socket.onclose = () => {
        if (ended) return
        // Only a newer socket makes this close stale: a socket that
        // failConnection or close() cleared still has to report the close.
        if (this.socket !== undefined && stale()) return
        ended = true
        detachHandlers()
        if (watchdog !== undefined) clearInterval(watchdog)
        this.clearProbe()
        if (this.readyReject !== undefined) this.failConnection(Object.assign(new Error('Relay control channel closed before it was ready'), { code: 'SERVER_UNREACHABLE' }))
        this.socket = undefined
        this.connectionId = undefined
        this.connectionIdBytes = undefined
        this.connectionIdHex = undefined
        this.binaryRelay = false
        this.emitClose()
      }
      const watchdogIntervalMs = this.options.watchdogIntervalMs ?? 5_000
      const probeTimeoutMs = this.options.probeTimeoutMs ?? 10_000
      const silenceMs = this.options.watchdogSilenceMs ?? 15_000
      const wakeGapMs = watchdogIntervalMs * 2
      const suspendJumpMs = Math.max(wakeGapMs, probeTimeoutMs)
      let lastTick = Date.now()
      watchdog = setInterval(() => {
        if (ended || this.socket !== socket) return
        const now = Date.now()
        const tickGap = now - lastTick
        lastTick = now
        if (this.connectionId === undefined) return
        // On mobile OSes (Android Doze / App Standby), timers freeze while the JS
        // thread is suspended and may fire before queued socket.onmessage frames.
        // Grant at most one wake grace probe per silence stretch so a repeatedly
        // throttled timer still declares a genuinely dead socket closed.
        // Mid-probe checks `wakeGapMs` (2 * interval) independently of `probeTimeoutMs`
        // so longer mobile probe windows (e.g. 5s interval / 15s probe) still detect
        // a 10s–14.9s stall instead of killing the socket immediately on wake.
        const stalledWhileProbing = this.probeAt > 0 && tickGap >= wakeGapMs
        if ((tickGap >= suspendJumpMs || stalledWhileProbing) && !suspendGraceUsed) {
          suspendGraceUsed = true
          if (this.probeTimer === undefined || now >= this.probeDeadline || stalledWhileProbing) {
            this.clearProbe()
            this.probe(probeTimeoutMs)
          }
          return
        }
        if (this.probeAt > 0) {
          if (now - Math.max(this.lastHeard, this.probeAt) >= probeTimeoutMs) {
            endSocket(Object.assign(new Error('The Server stopped answering'), { code: 'SERVER_UNREACHABLE' }))
          } else if (now - this.pingSentAt >= Math.max(1_000, Math.floor(probeTimeoutMs / 2))) {
            this.probeNow(now)
          }
          return
        }
        if (now - this.lastHeard >= silenceMs) this.probeNow(now)
      }, watchdogIntervalMs)
    })
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.socket?.readyState !== 1) throw new Error('relay transport is not connected')
    if (this.connectionId === undefined) throw new Error('relay connection has not been authorized')
    const socket = this.socket
    if (this.binaryRelay && this.connectionIdBytes !== undefined) {
      const frame = encodeBinaryRelayFrame(this.connectionIdBytes, this.relayCounter, data, this.controlFrameLimits)
      await waitForRelayCapacity(socket, frame.byteLength)
      if (this.socket !== socket || socket.readyState !== 1) throw new Error('relay transport is not connected')
      socket.send(frame)
    } else {
      const frame = encodeControlFrame(createControlFrame('relay', {
        connectionId: this.connectionId,
        targetDeviceId: this.options.targetDeviceId,
        counter: this.relayCounter,
        ciphertext: toBase64Url(data),
      } satisfies RelayPayload), this.controlFrameLimits)
      await waitForRelayCapacity(socket, utf8ByteLength(frame))
      if (this.socket !== socket || socket.readyState !== 1) throw new Error('relay transport is not connected')
      socket.send(frame)
    }
    this.bytesSent += data.byteLength
    this.relayCounter += 1
  }

  connectionInfo(): { connectionId: string; localDeviceId: string; remoteDeviceId: string } {
    if (this.connectionId === undefined) throw new Error('relay connection has not been authorized')
    return {
      connectionId: this.connectionId,
      localDeviceId: this.options.deviceId,
      remoteDeviceId: this.options.targetDeviceId,
    }
  }

  async sendHandshake(step: number, data: Uint8Array): Promise<void> {
    if (this.socket?.readyState !== 1 || this.connectionId === undefined) {
      throw new Error('relay connection has not been authorized')
    }
    this.sendControl('secure.handshake', {
      connectionId: this.connectionId,
      targetDeviceId: this.options.targetDeviceId,
      step,
      data: toBase64Url(data),
    } satisfies SecureHandshakePayload)
  }

  onHandshake(cb: (step: number, data: Uint8Array) => void): () => void {
    this.handshakeHandlers.add(cb)
    return () => this.handshakeHandlers.delete(cb)
  }

  /** Ask the Server for a liveness reply now; a dead socket ends itself promptly. */
  probe(timeoutMs?: number): void {
    const socket = this.socket
    if (socket === undefined || this.connectionId === undefined) return
    if (socket.readyState > 1) {
      this.endCurrent?.(Object.assign(new Error('The connection to the Server closed'), { code: 'SERVER_UNREACHABLE' }))
      return
    }
    if (socket.readyState !== 1) return
    const limit = timeoutMs ?? (this.options.probeTimeoutMs ?? 10_000)
    const now = Date.now()
    if (this.probeAt === 0 || now - this.pingSentAt >= Math.min(limit, 1_000)) this.probeNow(now)
    const deadline = now + limit
    if (this.probeTimer !== undefined && deadline >= this.probeDeadline) return
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer)
    this.probeDeadline = deadline
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined
      this.probeDeadline = 0
      if (this.socket !== socket || this.probeAt === 0) return
      // Incoming frames already clear probeAt via socket.onmessage; reaching this
      // deadline means zero bytes arrived since the first unanswered probe.
      this.endCurrent?.(Object.assign(new Error('The Server stopped answering'), { code: 'SERVER_UNREACHABLE' }))
    }, Math.max(0, limit))
  }

  private clearProbe(): void {
    this.probeAt = 0
    this.pingSentAt = 0
    this.probeDeadline = 0
    if (this.probeTimer !== undefined) {
      clearTimeout(this.probeTimer)
      this.probeTimer = undefined
    }
  }

  private probeNow(now = Date.now()): void {
    if (this.socket === undefined) return
    if (this.probeAt === 0) this.probeAt = now
    this.pingSentAt = now
    // Runs from a timer: a throw here would be uncaught (a redbox on the phone).
    try { this.sendControl('ping', { nonce: now }) }
    catch { this.endCurrent?.(Object.assign(new Error('The Server stopped answering'), { code: 'SERVER_UNREACHABLE' })) }
  }

  async close(): Promise<void> {
    this.connectGen += 1
    this.connecting = false
    this.abortPreConnect?.()
    if (this.readyReject !== undefined) {
      this.failConnection(Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' }))
      return
    }
    this.clearHandshake()
    this.clearProbe()
    const end = this.endCurrent
    if (end !== undefined) { end(); return }
    this.socket?.close()
    this.socket = undefined
    this.connectionId = undefined
  }

  getStats(): TransportStats {
    const connected = this.socket?.readyState === 1
    return { mode: connected ? 'Relay' : 'Disconnected', connected, bytesSent: this.bytesSent, bytesReceived: this.bytesReceived }
  }

  private offeredCapabilities(): string[] {
    return this.options.capabilities ?? [RELAY_CAPABILITY, RELAY_BINARY_CAPABILITY]
  }

  private handleSocketMessage(raw: unknown): void {
    try {
      if (typeof raw !== 'string') {
        if (!this.binaryRelay || this.connectionIdHex === undefined) {
          throw new Error('Relay control frames must be text JSON')
        }
        const bytes = toUint8Array(raw)
        if (bytes === undefined) throw new Error('Relay binary frame is invalid')
        const decoded = decodeBinaryRelayFrame(bytes, this.controlFrameLimits)
        if (decoded.connectionIdHex !== this.connectionIdHex || decoded.counter <= this.lastReceivedCounter) {
          throw new Error('Received a relay frame for an unknown connection')
        }
        this.lastReceivedCounter = decoded.counter
        this.bytesReceived += decoded.ciphertext.byteLength
        this.emit(decoded.ciphertext)
        return
      }
      const frame = decodeControlFrame(raw, this.controlFrameLimits)
      if (frame.type === 'hello.ack') {
        const payload = frame.payload as Partial<HelloAckPayload>
        if (payload.protocol !== PROTOCOL_VERSION) throw new Error('Server selected an unsupported protocol version')
        const negotiated = acceptNegotiatedCapabilities(this.offeredCapabilities(), payload.capabilities)
        this.controlFrameLimits = {
          maxControlFrameBytes: payload.maxControlFrameBytes,
          maxRelayFrameBytes: payload.maxRelayFrameBytes,
        }
        if (!negotiated.includes(RELAY_CAPABILITY)) throw new Error('Server did not negotiate the required Relay capability')
        this.serverBinaryRelay = negotiated.includes(RELAY_BINARY_CAPABILITY)
        this.sendControl('connect.request', { hostDeviceId: this.options.targetDeviceId } satisfies ConnectRequestPayload)
        return
      }
      if (frame.type === 'connect.accepted') {
        const payload = frame.payload as Partial<ConnectAcceptedPayload>
        if (typeof payload.connectionId !== 'string' || payload.connectionId.length === 0) {
          throw new Error('connect.accepted did not include a connectionId')
        }
        this.connectionId = payload.connectionId
        const idBytes = this.serverBinaryRelay && payload.binary === true ? uuidToBytes(payload.connectionId) : undefined
        this.connectionIdBytes = idBytes
        this.connectionIdHex = idBytes === undefined ? undefined : uuidBytesToHex(idBytes)
        this.binaryRelay = idBytes !== undefined
        this.finishConnection()
        return
      }
      if (frame.type === 'connect.rejected' || frame.type === 'error') {
        const payload = frame.payload as { message?: unknown; code?: unknown }
        const message = typeof payload.message === 'string' ? payload.message : 'Server rejected the relay connection'
        throw Object.assign(new Error(message), { code: payload.code })
      }
      if (frame.type === 'relay') {
        const payload = frame.payload as Partial<RelayPayload>
        if (payload.connectionId !== this.connectionId
          || payload.targetDeviceId !== this.options.deviceId
          || !Number.isSafeInteger(payload.counter)
          || typeof payload.ciphertext !== 'string') {
          throw new Error('Received a relay frame for an unknown connection')
        }
        const data = fromBase64Url(payload.ciphertext)
        this.bytesReceived += data.byteLength
        this.emit(data)
        return
      }
      if (frame.type === 'secure.handshake') {
        const payload = frame.payload as Partial<SecureHandshakePayload>
        if (payload.connectionId !== this.connectionId
          || payload.targetDeviceId !== this.options.deviceId
          || !Number.isSafeInteger(payload.step)
          || typeof payload.data !== 'string') {
          throw new Error('Received a secure handshake frame for an unknown connection')
        }
        const data = fromBase64Url(payload.data)
        for (const handler of this.handshakeHandlers) handler(payload.step!, data)
        return
      }
      if (frame.type === 'ping') this.sendControl('pong', frame.payload)
    } catch (error) {
      this.failConnection(error instanceof Error ? error : new Error('Invalid relay control frame'))
    }
  }

  private sendControl(type: ControlFrameType, payload: unknown): void {
    if (this.socket?.readyState !== 1) throw new Error('relay control socket is not open')
    this.socket.send(encodeControlFrame(createControlFrame(type, payload), this.controlFrameLimits))
  }

  private finishConnection(): void {
    this.clearHandshake()
    this.readyResolve?.()
    this.readyResolve = undefined
    this.readyReject = undefined
  }

  private failConnection(error: Error): void {
    this.clearHandshake()
    const reject = this.readyReject
    this.readyResolve = undefined
    this.readyReject = undefined
    if (reject === undefined) {
      // Already ready: giving up on the socket is a close, reported at once.
      const end = this.endCurrent
      if (end !== undefined) { end(error); return }
      this.closeReason = error
      this.socket?.close()
      this.socket = undefined
      this.connectionId = undefined
      return
    }
    reject(error)
    // A socket that never became ready is ended quietly — its late close
    // event must not be reported as a dropped connection.
    const end = this.endCurrent
    if (end !== undefined) { end(undefined, false); return }
    this.socket?.close()
    this.socket = undefined
    this.connectionId = undefined
  }

  private clearHandshake(): void {
    if (this.handshakeTimer !== undefined) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = undefined
  }
}

function toUint8Array(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}
