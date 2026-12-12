import {
  CipherError,
  NqHandshake,
  chachaPoly,
  noiseIk,
  sha256H,
  type TransportState,
} from '@lukeburns/clatterjs'
import { randomBytes } from '@noble/ciphers/webcrypto'
import { fromBase64Url } from './keys.ts'

export const NOISE_IK_PROTOCOL = 'Noise_IK_25519_ChaChaPoly_SHA256' as const

// Load Node's native OpenSSL crypto synchronously via process.getBuiltinModule (Node 22.3+/24)
// without introducing a static `node:crypto` import that browser/RN bundlers cannot resolve.
// Accelerates ChaCha20-Poly1305 and SHA-256 by 20x-60x on desktop hosts while staying 100%
// wire-identical to `@lukeburns/clatterjs`'s pure-JS fallback.
type NodeCrypto = typeof import('node:crypto')
const nodeCrypto: NodeCrypto | undefined = (() => {
  try {
    const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule
    const mod = typeof getBuiltin === 'function' ? getBuiltin('node:crypto') as NodeCrypto | undefined : undefined
    if (
      mod
      && typeof mod.createCipheriv === 'function'
      && typeof mod.createHash === 'function'
      && (typeof mod.getCiphers !== 'function' || mod.getCiphers().includes('chacha20-poly1305'))
    ) return mod
  } catch {
    // Browser / React Native / restricted runtime — fall back to pure JS.
  }
  return undefined
})()

const NONCE_BUF = new Uint8Array(12)
const NONCE_VIEW = new DataView(NONCE_BUF.buffer)

function writeChaChaNonce(nonce: bigint): Uint8Array {
  NONCE_VIEW.setUint32(0, 0, true)
  NONCE_VIEW.setBigUint64(4, nonce, true)
  return NONCE_BUF
}

function asCipherError(error: unknown, op: 'Encrypt' | 'Decrypt'): CipherError {
  if (error instanceof CipherError) return error
  return new CipherError(op, error instanceof Error ? error.message : String(error))
}

const activeCipher: typeof chachaPoly = nodeCrypto === undefined
  ? chachaPoly
  : {
      name: 'ChaChaPoly',
      keyLen: 32,
      tagLen: 16,
      encrypt(key, nonce, ad, plaintext, out) {
        try {
          const cipher = nodeCrypto.createCipheriv('chacha20-poly1305', key, writeChaChaNonce(nonce), { authTagLength: 16 })
          if (ad.byteLength > 0) cipher.setAAD(ad, { plaintextLength: plaintext.byteLength })
          const enc = cipher.update(plaintext)
          const fin = cipher.final()
          const tag = cipher.getAuthTag()
          out.set(enc, 0)
          if (fin.byteLength > 0) out.set(fin, enc.byteLength)
          out.set(tag, enc.byteLength + fin.byteLength)
        } catch (error) {
          throw asCipherError(error, 'Encrypt')
        }
      },
      encryptInPlace(key, nonce, ad, inOut, plaintextLen) {
        const pt = inOut.subarray(0, plaintextLen)
        try {
          const cipher = nodeCrypto.createCipheriv('chacha20-poly1305', key, writeChaChaNonce(nonce), { authTagLength: 16 })
          if (ad.byteLength > 0) cipher.setAAD(ad, { plaintextLength: pt.byteLength })
          const enc = cipher.update(pt)
          const fin = cipher.final()
          const tag = cipher.getAuthTag()
          inOut.set(enc, 0)
          if (fin.byteLength > 0) inOut.set(fin, enc.byteLength)
          inOut.set(tag, enc.byteLength + fin.byteLength)
          return enc.byteLength + fin.byteLength + tag.byteLength
        } catch (error) {
          throw asCipherError(error, 'Encrypt')
        }
      },
      decrypt(key, nonce, ad, ciphertext, out) {
        if (ciphertext.byteLength < 16) throw new CipherError('Decrypt', 'ciphertext shorter than tag')
        const bodyLen = ciphertext.byteLength - 16
        try {
          const decipher = nodeCrypto.createDecipheriv('chacha20-poly1305', key, writeChaChaNonce(nonce), { authTagLength: 16 })
          if (ad.byteLength > 0) decipher.setAAD(ad, { plaintextLength: bodyLen })
          decipher.setAuthTag(ciphertext.subarray(bodyLen))
          const dec = decipher.update(ciphertext.subarray(0, bodyLen))
          const fin = decipher.final()
          out.set(dec, 0)
          if (fin.byteLength > 0) out.set(fin, dec.byteLength)
        } catch (error) {
          throw asCipherError(error, 'Decrypt')
        }
      },
      decryptInPlace(key, nonce, ad, inOut, ciphertextLen) {
        if (ciphertextLen < 16) throw new CipherError('Decrypt', 'ciphertext shorter than tag')
        const bodyLen = ciphertextLen - 16
        try {
          const decipher = nodeCrypto.createDecipheriv('chacha20-poly1305', key, writeChaChaNonce(nonce), { authTagLength: 16 })
          if (ad.byteLength > 0) decipher.setAAD(ad, { plaintextLength: bodyLen })
          decipher.setAuthTag(inOut.subarray(bodyLen, ciphertextLen))
          const dec = decipher.update(inOut.subarray(0, bodyLen))
          const fin = decipher.final()
          inOut.set(dec, 0)
          if (fin.byteLength > 0) inOut.set(fin, dec.byteLength)
          return dec.byteLength + fin.byteLength
        } catch (error) {
          throw asCipherError(error, 'Decrypt')
        }
      },
      rekey(key) {
        return chachaPoly.rekey(key)
      },
    }

const ONE_BYTE = new Uint8Array([1])
const TWO_BYTE = new Uint8Array([2])
const THREE_BYTE = new Uint8Array([3])

const activeHash: typeof sha256H = nodeCrypto === undefined
  ? sha256H
  : (() => {
      const doHash = (data: Uint8Array): Uint8Array => Uint8Array.from(nodeCrypto.createHash('sha256').update(data).digest())
      const hmac1 = (key: Uint8Array, data: Uint8Array): Uint8Array => Uint8Array.from(nodeCrypto.createHmac('sha256', key).update(data).digest())
      const hmacMany = (key: Uint8Array, parts: Uint8Array[]): Uint8Array => {
        const h = nodeCrypto.createHmac('sha256', key)
        for (const part of parts) h.update(part)
        return Uint8Array.from(h.digest())
      }
      return {
        name: 'SHA256',
        hashLen: 32,
        blockLen: 64,
        hash: doHash,
        hmac: hmac1,
        hmacMany,
        hkdf(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
          const temp = hmac1(ck, ikm)
          const o1 = hmac1(temp, ONE_BYTE)
          const o2 = hmacMany(temp, [o1, TWO_BYTE])
          return [o1, o2]
        },
        hkdf3(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
          const temp = hmac1(ck, ikm)
          const o1 = hmac1(temp, ONE_BYTE)
          const o2 = hmacMany(temp, [o1, TWO_BYTE])
          const o3 = hmacMany(temp, [o2, THREE_BYTE])
          return [o1, o2, o3]
        },
        newOutput() {
          return new Uint8Array(32)
        },
      }
    })()

export interface NoiseIkSessionOptions {
  role: 'initiator' | 'responder'
  localPrivateKey: string
  localPublicKey: string
  remotePublicKey: string
  prologue: Uint8Array
  random?: (length: number) => Uint8Array
}

/**
 * Noise IK with one fixed suite. The remote static key must match the paired
 * key before any transport message can be read or written.
 */
export class NoiseIkSession {
  private readonly handshake: NqHandshake
  private readonly expectedRemoteStatic: Uint8Array
  private transport?: TransportState
  private destroyed = false

  constructor(options: NoiseIkSessionOptions) {
    const localPrivate = requireKey(options.localPrivateKey, 'local private key')
    const localPublic = requireKey(options.localPublicKey, 'local public key')
    this.expectedRemoteStatic = requireKey(options.remotePublicKey, 'remote public key')
    const initiator = options.role === 'initiator'
    this.handshake = new NqHandshake(noiseIk(), {
      prologue: Uint8Array.from(options.prologue),
      initiator,
      s: { secretKey: localPrivate, publicKey: localPublic },
      ...(initiator ? { rs: Uint8Array.from(this.expectedRemoteStatic) } : {}),
      cipher: activeCipher,
      hash: activeHash,
      rng: options.random ?? randomBytes,
    })
    if (this.handshake.getName() !== NOISE_IK_PROTOCOL) {
      throw new NoiseSessionError('NOISE_SUITE_MISMATCH', 'The Noise provider selected an unexpected cipher suite.')
    }
  }

  get complete(): boolean { return this.transport !== undefined }

  writeHandshake(payload: Uint8Array = new Uint8Array()): Uint8Array {
    this.assertHandshake(false)
    const output = new Uint8Array(payload.byteLength + this.handshake.getNextMessageOverhead())
    const length = this.handshake.writeMessage(payload, output)
    this.finishIfReady()
    return output.slice(0, length)
  }

  readHandshake(message: Uint8Array): Uint8Array {
    this.assertHandshake(true)
    const output = new Uint8Array(message.byteLength)
    const length = this.handshake.readMessage(message, output)
    this.verifyRemoteStatic()
    this.finishIfReady()
    return output.slice(0, length)
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    return this.requireTransport().sendVec(plaintext)
  }

  decrypt(ciphertext: Uint8Array): Uint8Array {
    return this.requireTransport().receiveVec(ciphertext)
  }

  destroy(): void {
    this.destroyed = true
    this.expectedRemoteStatic.fill(0)
    this.transport = undefined
  }

  private requireTransport(): TransportState {
    this.assertLive()
    if (this.transport === undefined) throw new NoiseSessionError('NOISE_NOT_READY', 'The Noise handshake is not complete.')
    return this.transport
  }

  private finishIfReady(): void {
    if (!this.handshake.isFinished()) return
    this.verifyRemoteStatic()
    this.transport = this.handshake.finalize()
  }

  private verifyRemoteStatic(): void {
    const actual = this.handshake.getRemoteStatic()
    if (actual === undefined || !constantTimeEqual(actual, this.expectedRemoteStatic)) {
      this.destroy()
      throw new NoiseSessionError('PEER_IDENTITY_MISMATCH', 'The peer key does not match the paired key.')
    }
  }

  private assertHandshake(reading: boolean): void {
    this.assertLive()
    if (this.complete) throw new NoiseSessionError('NOISE_ALREADY_READY', 'The Noise handshake is already complete.')
    if (this.handshake.isWriteTurn() === reading) {
      throw new NoiseSessionError('NOISE_HANDSHAKE_ORDER', 'The Noise handshake message arrived out of order.')
    }
  }

  private assertLive(): void {
    if (this.destroyed) throw new NoiseSessionError('NOISE_DESTROYED', 'The Noise session is closed.')
  }
}

export class NoiseSessionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/** Binds the handshake to one connection between two known devices. */
export function createNoisePrologue(connectionId: string, hostDeviceId: string, clientDeviceId: string): Uint8Array {
  for (const [name, value] of Object.entries({ connectionId, hostDeviceId, clientDeviceId })) {
    if (value.length === 0 || value.includes('\0')) throw new TypeError(`${name} is not safe for a Noise prologue`)
  }
  return new TextEncoder().encode(
    `DS-BOT-LINK\0v=1\0connection=${connectionId}\0host=${hostDeviceId}\0client=${clientDeviceId}`,
  )
}

function requireKey(value: string, label: string): Uint8Array {
  const key = fromBase64Url(value)
  if (key.byteLength !== 32) throw new NoiseSessionError('INVALID_KEY', `${label} must be a 32-byte X25519 key.`)
  return Uint8Array.from(key)
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  let different = 0
  for (let index = 0; index < left.byteLength; index += 1) different |= left[index]! ^ right[index]!
  return different === 0
}
