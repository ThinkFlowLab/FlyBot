export const PROTOCOL_VERSION = 1
// Where the Relay Server listens; a bare relay host means this path.
export const LINK_PATH = '/v1/link'
export const RELAY_CAPABILITY = 'transport.relay'
export const RELAY_BINARY_CAPABILITY = 'transport.relay.binary'
export const MAX_CONTROL_FRAME_BYTES = 64 * 1024
export const MAX_RELAY_FRAME_BYTES = 1024 * 1024
export const SECURE_FRAGMENT_CHUNK_BYTES = 48 * 1024
export const MAX_RELAY_BYTES_PER_SECOND = 8 * MAX_RELAY_FRAME_BYTES
export const MAX_RELAY_FRAMES_PER_SECOND = 512
export const MAX_SECURE_MESSAGE_BYTES = 4 * 1024 * 1024

export const BINARY_RELAY_VERSION = 1
export const BINARY_RELAY_HEADER_BYTES = 26

const SECURE_FRAGMENT_MAGIC = new Uint8Array([0x44, 0x53, 0x42, 0x46]) // DSBF
const SECURE_FRAGMENT_VERSION = 1
const SECURE_FRAGMENT_HEADER_BYTES = 17
const BINARY_MESSAGE_MAGIC = new Uint8Array([0x44, 0x53, 0x42, 0x42]) // DSBB
const BINARY_MESSAGE_VERSION = 1
const BINARY_MESSAGE_HEADER_BYTES = 9
const MAX_IN_FLIGHT_SECURE_MESSAGES = 8
export const SECURE_ASSEMBLY_TTL_MS = 30_000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()
const fatalTextDecoder = new TextDecoder('utf-8', { fatal: true })

export function utf8ByteLength(value: string): number {
  return typeof Buffer !== 'undefined' ? Buffer.byteLength(value, 'utf8') : textEncoder.encode(value).byteLength
}

export const controlFrameTypes = [
  'hello',
  'hello.ack',
  'connect.request',
  'connect.incoming',
  'connect.accepted',
  'connect.rejected',
  'secure.handshake',
  'relay',
  'ping',
  'pong',
  'error',
] as const
export type ControlFrameType = typeof controlFrameTypes[number]

export const messageTypes = ['rpc.request', 'rpc.response', 'rpc.error', 'event'] as const
export type MessageType = typeof messageTypes[number]

export interface ControlFrame<TPayload = unknown> {
  v: typeof PROTOCOL_VERSION
  id: string
  type: ControlFrameType
  timestamp: number
  payload: TPayload
}

export interface ControlFrameByteLimits {
  maxControlFrameBytes?: number
  maxRelayFrameBytes?: number
}

export interface HelloPayload {
  role: 'host' | 'client'
  deviceId: string
  identityKey: string
  accessToken: string
  /** Optional cloud account JWT (Ed25519) for auth-enabled Relay Servers. */
  accountToken?: string
  protocols: number[]
  capabilities: string[]
  clientVersion?: string
}

export interface HelloAckPayload {
  protocol: typeof PROTOCOL_VERSION
  serverVersion: string
  connectionSessionId: string
  heartbeatIntervalMs: number
  maxControlFrameBytes: number
  maxRelayFrameBytes: number
  capabilities?: string[]
  authMode?: 'off' | 'optional' | 'required'
  authIssuer?: string
  accountId?: string
}

export interface ConnectRequestPayload {
  hostDeviceId: string
}

export interface ConnectIncomingPayload {
  connectionId: string
  clientDeviceId: string
  clientIdentityKey: string
  binary?: boolean
}

export interface ConnectAcceptedPayload {
  connectionId: string
  binary?: boolean
}

export interface ConnectRejectedPayload {
  connectionId: string
  code?: string
  message?: string
}

export interface SecureHandshakePayload {
  connectionId: string
  targetDeviceId: string
  step: number
  data: string
}

export interface RelayPayload {
  connectionId: string
  targetDeviceId: string
  counter: number
  ciphertext: string
}

export interface ControlErrorPayload {
  code: string
  message: string
  retryable?: boolean
  connectionId?: string
}

export interface RemoteMessage<TPayload = unknown> {
  v: typeof PROTOCOL_VERSION
  id: string
  type: MessageType
  timestamp: number
  payload: TPayload
}

export interface RpcRequestPayload<TParams = unknown> {
  method: string
  params: TParams
}

export interface RpcResponsePayload<TResult = unknown> {
  requestId: string
  result: TResult
}

export interface RpcErrorPayload {
  requestId: string
  code: string
  message: string
  details?: unknown
  retryable?: boolean
}

export interface EventPayload<TData = unknown> {
  event: string
  data: TData
  seq?: number
}

export interface TransportStats {
  mode: 'Relay' | 'Disconnected'
  connected: boolean
  bytesSent: number
  bytesReceived: number
}

/** Keeps only the capabilities both sides offered, in the order this side offered them. */
export function acceptNegotiatedCapabilities(offered: readonly string[], selected: unknown): string[] {
  if (!Array.isArray(selected) || !selected.every(item => typeof item === 'string')) return []
  const chosen = new Set(selected)
  return offered.filter(item => chosen.has(item))
}

export function createControlFrame<TPayload>(type: ControlFrameType, payload: TPayload, id = randomId()): ControlFrame<TPayload> {
  return { v: PROTOCOL_VERSION, id, type, timestamp: Date.now(), payload }
}

export function createMessage<TPayload>(type: MessageType, payload: TPayload, id = randomId()): RemoteMessage<TPayload> {
  return { v: PROTOCOL_VERSION, id, type, timestamp: Date.now(), payload }
}

export function createRpcRequest<TParams>(method: string, params: TParams, id?: string): RemoteMessage<RpcRequestPayload<TParams>> {
  return createMessage('rpc.request', { method, params }, id)
}

export function encodeControlFrame(frame: ControlFrame, limits: ControlFrameByteLimits = {}): string {
  const encoded = JSON.stringify(parseControlFrame(frame))
  assertControlFrameSize(utf8ByteLength(encoded), frame.type, limits)
  return encoded
}

export function decodeControlFrame(data: Uint8Array | string, limits: ControlFrameByteLimits = {}): ControlFrame {
  const byteLength = typeof data === 'string' ? utf8ByteLength(data) : data.byteLength
  if (byteLength > MAX_RELAY_FRAME_BYTES) throw new Error('Control frame exceeds the Relay frame limit.')
  const text = typeof data === 'string' ? data : fatalTextDecoder.decode(data)
  const frame = parseControlFrame(JSON.parse(text))
  assertControlFrameSize(byteLength, frame.type, limits)
  return frame
}

const BINARY_REPLY_TAG = Symbol.for('dsbot.link.binaryReply')

export interface BinaryReply<TValue = unknown> {
  readonly [BINARY_REPLY_TAG]: true
  readonly value: TValue
  readonly binary: Uint8Array
}

/** Wraps an RPC return value with a raw binary sidecar so the link skips base64 encoding. */
export function withBinary<TValue>(value: TValue, binary: Uint8Array): BinaryReply<TValue> {
  return { [BINARY_REPLY_TAG]: true, value, binary }
}

export function isBinaryReply(value: unknown): value is BinaryReply {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[BINARY_REPLY_TAG] === true
}

export function encodeMessage(message: RemoteMessage, binary?: Uint8Array): Uint8Array {
  const jsonBytes = textEncoder.encode(JSON.stringify(message))
  if (binary === undefined) return jsonBytes
  const out = new Uint8Array(BINARY_MESSAGE_HEADER_BYTES + jsonBytes.byteLength + binary.byteLength)
  out.set(BINARY_MESSAGE_MAGIC, 0)
  out[4] = BINARY_MESSAGE_VERSION
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(5, jsonBytes.byteLength)
  out.set(jsonBytes, BINARY_MESSAGE_HEADER_BYTES)
  out.set(binary, BINARY_MESSAGE_HEADER_BYTES + jsonBytes.byteLength)
  return out
}

export function decodeMessageWithBinary(data: Uint8Array | string): { message: RemoteMessage; binary?: Uint8Array } {
  if (typeof data !== 'string' && isBinaryMessage(data)) {
    if (data.byteLength < BINARY_MESSAGE_HEADER_BYTES || data[4] !== BINARY_MESSAGE_VERSION) {
      throw new Error('Binary remote message header is invalid.')
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const metaLen = view.getUint32(5)
    const binStart = BINARY_MESSAGE_HEADER_BYTES + metaLen
    if (metaLen === 0 || binStart > data.byteLength) {
      throw new Error('Binary remote message length is invalid.')
    }
    const metaText = textDecoder.decode(data.subarray(BINARY_MESSAGE_HEADER_BYTES, binStart))
    const message = parseRemoteMessage(JSON.parse(metaText))
    return { message, binary: data.subarray(binStart) }
  }
  return { message: decodeMessage(data) }
}

export function decodeMessage(data: Uint8Array | string): RemoteMessage {
  const text = typeof data === 'string' ? data : textDecoder.decode(data)
  return parseRemoteMessage(JSON.parse(text))
}

function parseRemoteMessage(value: unknown): RemoteMessage {
  if (!isEnvelope(value) || !(messageTypes as readonly string[]).includes(value.type)) {
    throw new Error('Remote message is invalid.')
  }
  return value as RemoteMessage
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Parses a canonical 36-char UUID into 16 raw bytes, or returns undefined if not a UUID. */
export function uuidToBytes(uuid: string): Uint8Array | undefined {
  if (!UUID_RE.test(uuid)) return undefined
  const hex = uuid.replace(/-/g, '')
  const out = new Uint8Array(16)
  for (let i = 0; i < 16; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

const HEX = '0123456789abcdef'

/** Formats 16 raw UUID bytes as a 32-char lowercase hex lookup key without allocations beyond one string. */
export function uuidBytesToHex(bytes: Uint8Array, offset = 0): string {
  let out = ''
  for (let i = 0; i < 16; i += 1) {
    const b = bytes[offset + i]!
    out += HEX[b >> 4]! + HEX[b & 0x0f]!
  }
  return out
}

export function encodeBinaryRelayFrame(
  connectionIdBytes: Uint8Array,
  counter: number,
  ciphertext: Uint8Array,
  limits: ControlFrameByteLimits = {},
): Uint8Array<ArrayBuffer> {
  if (connectionIdBytes.byteLength !== 16) throw new Error('Binary relay connection id must be 16 bytes.')
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('Binary relay counter is invalid.')
  const total = BINARY_RELAY_HEADER_BYTES + ciphertext.byteLength
  assertControlFrameSize(total, 'relay', limits)
  const frame = new Uint8Array(total)
  frame[0] = BINARY_RELAY_VERSION
  frame[1] = 0
  frame.set(connectionIdBytes, 2)
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  view.setUint32(18, Math.floor(counter / 0x1_0000_0000))
  view.setUint32(22, counter >>> 0)
  frame.set(ciphertext, BINARY_RELAY_HEADER_BYTES)
  return frame
}

export interface DecodedBinaryRelayFrame {
  connectionIdHex: string
  counter: number
  ciphertext: Uint8Array
}

export function decodeBinaryRelayFrame(
  data: Uint8Array,
  limits: ControlFrameByteLimits = {},
): DecodedBinaryRelayFrame {
  assertControlFrameSize(data.byteLength, 'relay', limits)
  if (data.byteLength < BINARY_RELAY_HEADER_BYTES || data[0] !== BINARY_RELAY_VERSION || data[1] !== 0) {
    throw new Error('Binary relay frame header is invalid.')
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const counter = view.getUint32(18) * 0x1_0000_0000 + view.getUint32(22)
  if (!Number.isSafeInteger(counter)) throw new Error('Binary relay counter is invalid.')
  return {
    connectionIdHex: uuidBytesToHex(data, 2),
    counter,
    ciphertext: data.subarray(BINARY_RELAY_HEADER_BYTES),
  }
}

function isBinaryMessage(frame: Uint8Array): boolean {
  if (frame.byteLength < BINARY_MESSAGE_MAGIC.byteLength) return false
  for (let index = 0; index < BINARY_MESSAGE_MAGIC.byteLength; index += 1) {
    if (frame[index] !== BINARY_MESSAGE_MAGIC[index]) return false
  }
  return true
}

function parseControlFrame(value: unknown): ControlFrame {
  if (!isEnvelope(value) || !(controlFrameTypes as readonly string[]).includes(value.type)) {
    throw new Error('Control frame is invalid.')
  }
  return value as ControlFrame
}

function isEnvelope(value: unknown): value is { v: number; id: string; type: string; timestamp: number; payload: unknown } {
  if (typeof value !== 'object' || value === null) return false
  const frame = value as Record<string, unknown>
  return frame.v === PROTOCOL_VERSION
    && typeof frame.id === 'string' && frame.id.length > 0
    && typeof frame.type === 'string'
    && typeof frame.timestamp === 'number'
    && typeof frame.payload === 'object' && frame.payload !== null
}

interface FragmentAssembly {
  total: number
  totalBytes: number
  receivedBytes: number
  updatedAt: number
  chunks: Uint8Array[]
}

export interface SecureMessageCodecOptions {
  assemblyTtlMs?: number
  now?: () => number
}

/**
 * Splits plaintext before Noise encryption and joins it after decryption.
 * One Noise transport message holds at most 65,535 bytes.
 */
export class SecureMessageCodec {
  private nextMessageId = 1
  private readonly assemblies = new Map<number, FragmentAssembly>()
  private readonly assemblyTtlMs: number
  private readonly now: () => number

  constructor(options: SecureMessageCodecOptions = {}) {
    this.assemblyTtlMs = options.assemblyTtlMs ?? SECURE_ASSEMBLY_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  encode(message: Uint8Array): Uint8Array[] {
    if (message.byteLength > MAX_SECURE_MESSAGE_BYTES) throw new Error('Secure message exceeds the reassembly limit.')
    if (message.byteLength <= SECURE_FRAGMENT_CHUNK_BYTES) return [message]

    const messageId = this.nextMessageId
    this.nextMessageId = messageId === 0xffff_ffff ? 1 : messageId + 1
    const total = Math.ceil(message.byteLength / SECURE_FRAGMENT_CHUNK_BYTES)
    const frames: Uint8Array[] = []
    for (let index = 0; index < total; index += 1) {
      const start = index * SECURE_FRAGMENT_CHUNK_BYTES
      const chunk = message.subarray(start, Math.min(message.byteLength, start + SECURE_FRAGMENT_CHUNK_BYTES))
      const frame = new Uint8Array(SECURE_FRAGMENT_HEADER_BYTES + chunk.byteLength)
      frame.set(SECURE_FRAGMENT_MAGIC)
      frame[4] = SECURE_FRAGMENT_VERSION
      const view = new DataView(frame.buffer)
      view.setUint32(5, messageId)
      view.setUint16(9, index)
      view.setUint16(11, total)
      view.setUint32(13, message.byteLength)
      frame.set(chunk, SECURE_FRAGMENT_HEADER_BYTES)
      frames.push(frame)
    }
    return frames
  }

  decode(frame: Uint8Array): Uint8Array | undefined {
    const currentTime = this.now()
    if (this.assemblies.size > 0) this.sweepExpired(currentTime)
    if (!isSecureFragment(frame)) return frame
    if (frame.byteLength < SECURE_FRAGMENT_HEADER_BYTES || frame[4] !== SECURE_FRAGMENT_VERSION) {
      throw new Error('Secure fragment header is invalid.')
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    const messageId = view.getUint32(5)
    const index = view.getUint16(9)
    const total = view.getUint16(11)
    const totalBytes = view.getUint32(13)
    if (messageId === 0 || total < 2 || index >= total || totalBytes <= SECURE_FRAGMENT_CHUNK_BYTES
      || totalBytes > MAX_SECURE_MESSAGE_BYTES
      || total !== Math.ceil(totalBytes / SECURE_FRAGMENT_CHUNK_BYTES)) {
      throw new Error('Secure fragment metadata is invalid.')
    }
    const expectedChunkBytes = Math.min(SECURE_FRAGMENT_CHUNK_BYTES, totalBytes - index * SECURE_FRAGMENT_CHUNK_BYTES)
    const chunk = frame.subarray(SECURE_FRAGMENT_HEADER_BYTES)
    if (chunk.byteLength !== expectedChunkBytes) throw new Error('Secure fragment length is invalid.')

    let assembly = this.assemblies.get(messageId)
    if (assembly === undefined) {
      if (index !== 0 || this.assemblies.size >= MAX_IN_FLIGHT_SECURE_MESSAGES) {
        throw new Error('Secure fragment sequence is invalid.')
      }
      assembly = { total, totalBytes, receivedBytes: 0, updatedAt: currentTime, chunks: [] }
      this.assemblies.set(messageId, assembly)
    }
    if (assembly.total !== total || assembly.totalBytes !== totalBytes || index !== assembly.chunks.length) {
      this.assemblies.delete(messageId)
      throw new Error('Secure fragment sequence is invalid.')
    }
    assembly.chunks.push(Uint8Array.from(chunk))
    assembly.receivedBytes += chunk.byteLength
    assembly.updatedAt = currentTime
    if (assembly.chunks.length < total) return undefined
    this.assemblies.delete(messageId)
    if (assembly.receivedBytes !== totalBytes) throw new Error('Secure message length is invalid.')
    const message = new Uint8Array(totalBytes)
    let offset = 0
    for (const part of assembly.chunks) {
      message.set(part, offset)
      offset += part.byteLength
    }
    return message
  }

  private sweepExpired(now: number): void {
    if (!Number.isFinite(this.assemblyTtlMs) || this.assemblyTtlMs <= 0) return
    for (const [messageId, assembly] of this.assemblies) {
      if (now - assembly.updatedAt > this.assemblyTtlMs) this.assemblies.delete(messageId)
    }
  }

  reset(): void {
    this.nextMessageId = 1
    this.assemblies.clear()
  }
}

function isSecureFragment(frame: Uint8Array): boolean {
  if (frame.byteLength < SECURE_FRAGMENT_MAGIC.byteLength) return false
  for (let index = 0; index < SECURE_FRAGMENT_MAGIC.byteLength; index += 1) {
    if (frame[index] !== SECURE_FRAGMENT_MAGIC[index]) return false
  }
  return true
}

function assertControlFrameSize(bytes: number, type: ControlFrameType, limits: ControlFrameByteLimits): void {
  const configured = type === 'relay' ? limits.maxRelayFrameBytes : limits.maxControlFrameBytes
  const protocolMaximum = type === 'relay' ? MAX_RELAY_FRAME_BYTES : MAX_CONTROL_FRAME_BYTES
  const maximum = configured === undefined ? protocolMaximum : Math.min(protocolMaximum, configured)
  if (!Number.isSafeInteger(maximum) || maximum <= 0) throw new Error('Control frame limit is invalid.')
  if (bytes > maximum) throw new Error(`${type === 'relay' ? 'Relay' : 'Control'} frame exceeds its limit.`)
}

function randomId(): string {
  return globalThis.crypto.randomUUID()
}
