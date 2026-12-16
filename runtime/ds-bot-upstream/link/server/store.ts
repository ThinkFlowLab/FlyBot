import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class LinkError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

export interface DeviceRecord {
  role: 'host' | 'client'
  identityKey: string
  tokenHash: string
  firstSeen: number
  lastSeen: number
}

const MAX_DEVICES = 100_000
const LAST_SEEN_TOUCH_MS = 3_600_000
const SAVE_DEBOUNCE_MS = 30_000

export interface DeviceStoreOptions {
  /** Only persist lastSeen updates after this interval so reconnects do not rewrite the full table. */
  lastSeenTouchMs?: number
  /** Debounce interval before flushing dirty state to disk. */
  saveDebounceMs?: number
}

/**
 * The devices the Server has seen. A device claims its id with its first token;
 * later connections must bring the same token. The Server holds no account and
 * no message content.
 */
export class DeviceStore {
  private readonly devices = new Map<string, DeviceRecord>()
  private readonly file?: string
  private readonly lastSeenTouchMs: number
  private readonly saveDebounceMs: number
  private saveTimer?: ReturnType<typeof setTimeout>
  private dirty = false

  constructor(file?: string, options: DeviceStoreOptions = {}) {
    this.file = file
    this.lastSeenTouchMs = options.lastSeenTouchMs ?? LAST_SEEN_TOUCH_MS
    this.saveDebounceMs = options.saveDebounceMs ?? SAVE_DEBOUNCE_MS
    if (file === undefined) return
    let saved: unknown
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as unknown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return
    }
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) {
      throw corruptStoreError(file, 'top level is not a JSON object of device records')
    }
    for (const [id, record] of Object.entries(saved)) {
      this.devices.set(id, validateDeviceRecord(record, file, id))
    }
  }

  get(deviceId: string): DeviceRecord | undefined { return this.devices.get(deviceId) }

  /** Forgets devices not seen for `maxAgeMs`. A forgotten device claims its id again on its next hello. */
  prune(maxAgeMs: number, now = Date.now()): number {
    let removed = 0
    for (const [id, record] of this.devices) {
      if (now - record.lastSeen > maxAgeMs) { this.devices.delete(id); removed += 1 }
    }
    if (removed > 0) this.scheduleSave()
    return removed
  }

  /** Checks a hello and records the device on first sight. */
  admit(deviceId: string, role: 'host' | 'client', identityKey: string, accessToken: string, now = Date.now()): DeviceRecord {
    const tokenHash = hash(accessToken)
    const known = this.devices.get(deviceId)
    if (known !== undefined) {
      if (known.role !== role || known.identityKey !== identityKey || !sameHash(known.tokenHash, tokenHash)) {
        throw new LinkError('AUTH_INVALID')
      }
      if (now - known.lastSeen >= this.lastSeenTouchMs) {
        known.lastSeen = now
        this.scheduleSave()
      }
      return known
    }
    if (this.devices.size >= MAX_DEVICES) throw new LinkError('SERVER_FULL')
    const record: DeviceRecord = { role, identityKey, tokenHash, firstSeen: now, lastSeen: now }
    this.devices.set(deviceId, record)
    this.scheduleSave()
    return record
  }

  flush(): void {
    if (this.saveTimer !== undefined) clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    if (this.file === undefined || !this.dirty) return
    const file = this.file
    mkdirSync(dirname(file), { recursive: true })
    // Pick up a leftover fixed-name temp from before unique temp names existed. A
    // pre-created regular file or symlink there is stale garbage (or a squatting
    // attack: writeFileSync would have followed the symlink and inherited loose
    // permissions on device token hashes), so it is unlinked; anything that refuses
    // to unlink — a directory, a permission problem — is an anomaly in the data
    // directory and fails the flush loudly with dirty kept true, exactly like a
    // failed write, so the debounce retry keeps surfacing it.
    try {
      unlinkSync(`${file}.tmp`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Unique per-process temp written with O_EXCL: a pre-existing or symlinked path
    // can never be followed or reused with loose permissions, flush:true fsyncs the
    // payload before the rename publishes it, and the parent directory fsync below
    // makes the rename itself durable across a power loss.
    const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(Object.fromEntries(this.devices))}\n`, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, file)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* the temp file may never have been created */ }
      throw error
    }
    // The rename already published the file, so the store is clean from here on even
    // if the durability fsync below is unsupported on this platform or filesystem.
    this.dirty = false
    if (process.platform !== 'win32') {
      try {
        const dirFd = openSync(dirname(file), 'r')
        try {
          fsyncSync(dirFd)
        } finally {
          closeSync(dirFd)
        }
      } catch { /* fsync of a directory is best-effort durability, never a flush failure */ }
    }
  }

  private scheduleSave(): void {
    this.dirty = true
    if (this.file === undefined || this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      try {
        this.flush()
      } catch (error) {
        console.warn('DS Bot link Server: failed to persist device store; will retry:', error instanceof Error ? error.message : String(error))
        // Keep dirty=true and retry on the next debounce window rather than crashing the relay.
        this.scheduleSave()
      }
    }, this.saveDebounceMs)
    this.saveTimer.unref()
  }
}

function corruptStoreError(file: string, detail: string): Error {
  return new Error(`Invalid device store file ${file}: ${detail}. Move the file aside to start with an empty device table.`)
}

function validateDeviceRecord(record: unknown, file: string, id: string): DeviceRecord {
  const bad = (detail: string): Error => corruptStoreError(file, `entry ${JSON.stringify(id)} ${detail}`)
  if (typeof record !== 'object' || record === null || Array.isArray(record)) throw bad('is not an object')
  const candidate = record as Record<string, unknown>
  if (candidate.role !== 'host' && candidate.role !== 'client') throw bad('has no valid role')
  if (typeof candidate.identityKey !== 'string' || candidate.identityKey.length === 0) throw bad('has no identityKey string')
  if (typeof candidate.tokenHash !== 'string' || candidate.tokenHash.length === 0) throw bad('has no tokenHash string')
  if (typeof candidate.firstSeen !== 'number' || !Number.isFinite(candidate.firstSeen)) throw bad('has no finite firstSeen')
  if (typeof candidate.lastSeen !== 'number' || !Number.isFinite(candidate.lastSeen)) throw bad('has no finite lastSeen')
  const { role, identityKey, tokenHash, firstSeen, lastSeen } = candidate as unknown as DeviceRecord
  return { role, identityKey, tokenHash, firstSeen, lastSeen }
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
