import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, DeviceRecord>
      for (const [id, record] of Object.entries(saved)) this.devices.set(id, record)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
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
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = `${this.file}.tmp`
    writeFileSync(temp, `${JSON.stringify(Object.fromEntries(this.devices))}\n`, { mode: 0o600 })
    renameSync(temp, this.file)
    this.dirty = false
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

function hash(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
