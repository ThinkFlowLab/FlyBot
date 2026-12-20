// Shared bounded archive, encoding, and binary-signature helpers for workspace
// file previews. Supports standard + ZIP64 central-directory reading, POSIX/PAX/GNU
// TAR (+ GZIP) archives, UTF-16 / GB18030 / Windows-1252 text decoding, safe
// magic-byte sniffing, and bounded Hex + ASCII inspection.
import { posix } from 'node:path'
import { createGunzip, inflateRawSync } from 'node:zlib'

export const MAX_ZIP_ENTRIES = 2_000
export const MAX_ARCHIVE_LIST_ENTRIES = 1_000
export const MAX_ENTRY_BYTES = 24 * 1024 * 1024
export const MAX_TOTAL_DECOMPRESSED_BYTES = 48 * 1024 * 1024
export const MAX_TAR_DECOMPRESSED_BYTES = 32 * 1024 * 1024
export const MAX_HEX_PREVIEW_BYTES = 4096

const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
let gb18030FatalDecoder = null
let gb18030LenientDecoder = null
try {
  gb18030FatalDecoder = new TextDecoder('gb18030', { fatal: true })
  gb18030LenientDecoder = new TextDecoder('gb18030')
} catch {
  gb18030FatalDecoder = null
  gb18030LenientDecoder = null
}
const latin1Decoder = new TextDecoder('windows-1252')

export function normalizeArchivePath(rawName) {
  const raw = String(rawName ?? '')
  if (raw === '' || raw.includes('\0')) {
    throw new Error(`Unsafe archive member path: ${rawName}`)
  }
  const normalizedSlashes = raw.replace(/\\/g, '/')
  if (normalizedSlashes.startsWith('/') || /^[A-Za-z]:/.test(normalizedSlashes)) {
    throw new Error(`Unsafe archive member path: ${rawName}`)
  }
  const slashed = normalizedSlashes.replace(/^(?:\.\/)+/, '')
  const trimmed = slashed.replace(/\/+$/, '')
  if (trimmed === '' || trimmed === '.') return ''
  const parts = trimmed.split('/')
  if (parts.includes('..')) throw new Error(`Unsafe archive member path: ${rawName}`)
  const norm = posix.normalize(trimmed).replace(/^(?:\.\/)+/, '')
  if (norm === '' || norm === '.' || norm.startsWith('..')) {
    throw new Error(`Unsafe archive member path: ${rawName}`)
  }
  return norm
}

function decodeArchiveMemberName(rawBytes, utf8Flag) {
  if (utf8Flag) return rawBytes.toString('utf8')
  try {
    return utf8FatalDecoder.decode(rawBytes)
  } catch {
    if (gb18030FatalDecoder) {
      try {
        return gb18030FatalDecoder.decode(rawBytes)
      } catch { /* fall through */ }
    }
    return latin1Decoder.decode(rawBytes)
  }
}

function dosDateTimeToMs(dosTime, dosDate) {
  if (!dosDate) return null
  const year = ((dosDate >> 9) & 0x7f) + 1980
  const month = ((dosDate >> 5) & 0x0f) - 1
  const day = dosDate & 0x1f
  const hour = (dosTime >> 11) & 0x1f
  const minute = (dosTime >> 5) & 0x3f
  const second = (dosTime & 0x1f) * 2
  if (month < 0 || month > 11 || day < 1 || day > 31) return null
  const ts = Date.UTC(year, month, day, hour, minute, second)
  return Number.isFinite(ts) ? ts : null
}

function readUInt64LEAsSafe(buf, offset) {
  if (offset < 0 || offset + 8 > buf.length) throw new Error('Truncated ZIP64 field')
  const big = buf.readBigUInt64LE(offset)
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('ZIP64 offset exceeds safe integer range')
  return Number(big)
}

function parseZip64Extra(extraBuf, { needUncomp, needComp, needLfh }) {
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos)
    const dataSize = extraBuf.readUInt16LE(pos + 2)
    pos += 4
    if (pos + dataSize > extraBuf.length) break
    if (headerId === 0x0001) {
      const slice = extraBuf.subarray(pos, pos + dataSize)
      let cursor = 0
      const out = {}
      if (needUncomp) {
        out.uncompSize = readUInt64LEAsSafe(slice, cursor)
        cursor += 8
      }
      if (needComp) {
        out.compSize = readUInt64LEAsSafe(slice, cursor)
        cursor += 8
      }
      if (needLfh) {
        out.lfhOffset = readUInt64LEAsSafe(slice, cursor)
      }
      return out
    }
    pos += dataSize
  }
  return null
}

function findEocd(buf) {
  const minPos = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue
    const commentLen = buf.readUInt16LE(i + 20)
    if (i + 22 + commentLen === buf.length) return i
  }
  return -1
}

/**
 * Reads a ZIP (including ZIP64) central directory into a bounded Map keyed by normalized POSIX path.
 * Directories are skipped unless `includeDirs: true`.
 */
export function readZipDirectory(buf, maxEntryBytes = MAX_ENTRY_BYTES, { maxEntries = MAX_ZIP_ENTRIES, includeDirs = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('Not a valid ZIP archive')
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('ZIP end-of-central-directory record not found')

  let diskNumber = buf.readUInt16LE(eocd + 4)
  let cdDisk = buf.readUInt16LE(eocd + 6)
  let entryCount = buf.readUInt16LE(eocd + 10)
  let cdSize = buf.readUInt32LE(eocd + 12)
  let cdOffset = buf.readUInt32LE(eocd + 16)

  const needsZip64 = diskNumber === 0xffff
    || cdDisk === 0xffff
    || entryCount === 0xffff
    || cdSize === 0xffffffff
    || cdOffset === 0xffffffff

  let cdLimit = eocd
  if (needsZip64) {
    const locPos = eocd - 20
    if (locPos < 0 || buf.readUInt32LE(locPos) !== ZIP64_EOCD_LOCATOR_SIG) {
      throw new Error('Corrupt ZIP64 end-of-central-directory locator')
    }
    const zip64Off = readUInt64LEAsSafe(buf, locPos + 8)
    if (zip64Off + 56 > locPos || buf.readUInt32LE(zip64Off) !== ZIP64_EOCD_SIG) {
      throw new Error('Corrupt ZIP64 end-of-central-directory record')
    }
    diskNumber = buf.readUInt32LE(zip64Off + 16)
    cdDisk = buf.readUInt32LE(zip64Off + 20)
    entryCount = readUInt64LEAsSafe(buf, zip64Off + 32)
    cdSize = readUInt64LEAsSafe(buf, zip64Off + 40)
    cdOffset = readUInt64LEAsSafe(buf, zip64Off + 48)
    cdLimit = zip64Off
  }

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported')
  }
  if (entryCount > maxEntries) {
    throw new Error('Archive has too many entries to preview')
  }
  if (cdOffset + cdSize > cdLimit) throw new Error('Corrupt ZIP central directory')

  const entries = new Map()
  let pos = cdOffset
  for (let i = 0; i < entryCount && pos + 46 <= cdOffset + cdSize; i += 1) {
    if (buf.readUInt32LE(pos) !== CD_SIG) throw new Error('Corrupt ZIP central directory entry')
    const flags = buf.readUInt16LE(pos + 8)
    const method = buf.readUInt16LE(pos + 10)
    const modTime = buf.readUInt16LE(pos + 12)
    const modDate = buf.readUInt16LE(pos + 14)
    let compSize = buf.readUInt32LE(pos + 20)
    let uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    let lfhOffset = buf.readUInt32LE(pos + 42)
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdOffset + cdSize) throw new Error('Truncated ZIP central directory entry')

    const rawNameBytes = buf.subarray(pos + 46, pos + 46 + nameLen)
    const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)
    pos = headerEnd

    const needUncomp = uncompSize === 0xffffffff
    const needComp = compSize === 0xffffffff
    const needLfh = lfhOffset === 0xffffffff
    if (needUncomp || needComp || needLfh) {
      const z64 = parseZip64Extra(extraBuf, { needUncomp, needComp, needLfh })
      if (!z64) throw new Error('Missing ZIP64 extra field in archive entry')
      if (needUncomp) uncompSize = z64.uncompSize
      if (needComp) compSize = z64.compSize
      if (needLfh) lfhOffset = z64.lfhOffset
    }

    const rawName = decodeArchiveMemberName(rawNameBytes, (flags & 0x0800) !== 0)
    const isDir = rawName.endsWith('/') || rawName.endsWith('\\') || rawName === '.'
    if (isDir && !includeDirs) continue
    const name = normalizeArchivePath(rawName)
    if (name === '') continue

    const mtimeMs = dosDateTimeToMs(modTime, modDate)
    if (isDir) {
      if (!entries.has(name)) {
        entries.set(name, {
          name,
          isDir: true,
          method: 0,
          compSize: 0,
          uncompSize: 0,
          dataStart: 0,
          dataEnd: 0,
          encrypted: false,
          oversized: false,
          mtimeMs,
        })
      }
      continue
    }

    if (lfhOffset + 30 > buf.length || buf.readUInt32LE(lfhOffset) !== LFH_SIG) {
      throw new Error(`Corrupt local file header for ${name}`)
    }
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26)
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28)
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen
    const dataEnd = dataStart + compSize
    if (dataStart > buf.length || dataEnd > buf.length) {
      throw new Error(`Truncated archive data for ${name}`)
    }
    const encrypted = (flags & 0x0001) !== 0
    if (!encrypted) {
      if (method === 0 && compSize !== uncompSize) {
        throw new Error(`Stored size mismatch for ${name}`)
      }
      if (method !== 0 && method !== 8) {
        if (!includeDirs) throw new Error(`Unsupported compression method ${method} for ${name}`)
      }
    }
    entries.set(name, {
      name,
      isDir: false,
      method,
      compSize,
      uncompSize,
      dataStart,
      dataEnd,
      encrypted,
      oversized: uncompSize > maxEntryBytes,
      mtimeMs,
    })
  }
  return entries
}

/**
 * Inflates a single ZIP member into a bounded Buffer, enforcing per-entry and total budgets.
 */
export function readZipEntryBuffer(buf, entry, budget = { inflated: 0, maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES }, maxEntryBytes = MAX_ENTRY_BYTES) {
  if (!entry || entry.isDir) throw new Error('Archive entry is not a file')
  if (entry.encrypted) throw new Error(`Archive entry ${entry.name} is encrypted`)
  if (entry.oversized || entry.uncompSize > maxEntryBytes) {
    throw new Error(`Archive entry ${entry.name} exceeds preview size limit`)
  }
  if (budget.inflated + entry.uncompSize > budget.maxTotalBytes) {
    throw new Error('Archive decompressed size exceeds preview limit')
  }
  const raw = buf.subarray(entry.dataStart, entry.dataEnd)
  let data
  if (entry.method === 0) {
    if (raw.length !== entry.uncompSize || raw.length > maxEntryBytes) {
      throw new Error(`Stored size mismatch for ${entry.name}`)
    }
    data = Buffer.from(raw)
  } else if (entry.method === 8) {
    try {
      const cap = Math.min(maxEntryBytes, Math.max(entry.uncompSize, 1))
      data = inflateRawSync(raw, { maxOutputLength: cap })
    } catch (err) {
      if (err instanceof RangeError || err?.code === 'ERR_OUT_OF_RANGE') {
        throw new Error(`Archive entry ${entry.name} inflates past its declared size`)
      }
      throw new Error(`Corrupt compressed data in ${entry.name}`)
    }
    if (data.length !== entry.uncompSize) {
      throw new Error(`Decompressed size mismatch for ${entry.name}`)
    }
  } else {
    throw new Error(`Unsupported compression method ${entry.method} for ${entry.name}`)
  }
  budget.inflated += data.length
  return data
}

export function readZipEntryText(buf, entry, budget, maxEntryBytes = MAX_ENTRY_BYTES) {
  return readZipEntryBuffer(buf, entry, budget, maxEntryBytes).toString('utf8')
}

/**
 * Streams a GZIP buffer into a bounded output Buffer, stopping immediately if `maxBytes` is exceeded.
 */
export function gunzipBounded(buf, maxBytes = MAX_TAR_DECOMPRESSED_BYTES) {
  return new Promise((resolveGz, rejectGz) => {
    const gunzip = createGunzip({ chunkSize: 64 * 1024 })
    const chunks = []
    let total = 0
    let truncated = false
    let settled = false
    const doneOk = (out) => {
      if (settled) return
      settled = true
      resolveGz(out)
    }
    const doneErr = (err) => {
      if (settled) return
      settled = true
      try { gunzip.destroy() } catch { /* ignore */ }
      rejectGz(err)
    }
    gunzip.on('data', (chunk) => {
      if (settled || truncated) return
      if (total + chunk.length > maxBytes) {
        const take = Math.max(0, maxBytes - total)
        if (take > 0) {
          chunks.push(chunk.subarray(0, take))
          total += take
        }
        truncated = true
        try { gunzip.destroy() } catch { /* ignore */ }
        doneOk({ bytes: Buffer.concat(chunks, total), truncated: true })
        return
      }
      chunks.push(chunk)
      total += chunk.length
    })
    gunzip.on('end', () => {
      doneOk({ bytes: Buffer.concat(chunks, total), truncated })
    })
    gunzip.on('close', () => {
      if (!settled && truncated) doneOk({ bytes: Buffer.concat(chunks, total), truncated: true })
    })
    gunzip.on('error', (err) => {
      if (truncated) {
        doneOk({ bytes: Buffer.concat(chunks, total), truncated: true })
        return
      }
      doneErr(err)
    })
    gunzip.end(buf)
  })
}

function readTarString(buf, start, length) {
  let end = start + length
  for (let i = start; i < end; i += 1) {
    if (buf[i] === 0) {
      end = i
      break
    }
  }
  return buf.subarray(start, end).toString('utf8')
}

function readTarNumber(buf, start, length, { allowNegative = false } = {}) {
  if (length <= 0 || start + length > buf.length) return 0
  // GNU base-256 numeric encoding: 0x80..0xbf positive, 0xff two's-complement negative.
  if ((buf[start] & 0x80) !== 0) {
    if (buf[start] === 0xff) {
      if (!allowNegative) return -1
      let val = -1n
      for (let i = start + 1; i < start + length; i += 1) {
        val = (val << 8n) | BigInt(buf[i])
      }
      const num = Number(val)
      return Number.isSafeInteger(num) ? num : 0
    }
    let val = buf[start] & 0x7f
    for (let i = start + 1; i < start + length; i += 1) {
      val = val * 256 + buf[i]
      if (!Number.isSafeInteger(val)) return -1
    }
    return val
  }
  const raw = readTarString(buf, start, length).trim()
  if (raw === '') return 0
  const parsed = Number.parseInt(raw, 8)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1
}

function validTarChecksum(block) {
  const expected = readTarNumber(block, 148, 8)
  if (expected < 0) return false
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 32 : block[i]
    unsignedSum += byte
    signedSum += byte < 128 ? byte : byte - 256
  }
  return expected === unsignedSum || expected === signedSum
}

function parsePaxRecords(data) {
  const out = {}
  let pos = 0
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos)
    if (space <= pos) break
    const len = Number.parseInt(data.subarray(pos, space).toString('ascii'), 10)
    if (!Number.isInteger(len) || len <= 0 || pos + len > data.length) break
    const record = data.subarray(space + 1, pos + len).toString('utf8').replace(/\n$/, '')
    const eq = record.indexOf('=')
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1)
    pos += len
  }
  return out
}

/**
 * Parses a POSIX ustar / PAX / GNU TAR buffer into a bounded entry Map.
 */
export function readTarDirectory(buf, { maxEntries = MAX_ZIP_ENTRIES, allowTruncated = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 512) throw new Error('Not a valid TAR archive')
  const entries = new Map()
  entries.truncated = false
  let pos = 0
  let nextLongName = null
  let nextPax = null
  let count = 0
  let zeroBlocks = 0

  while (pos + 512 <= buf.length) {
    const header = buf.subarray(pos, pos + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) { allZero = false; break }
    }
    if (allZero) {
      zeroBlocks += 1
      pos += 512
      if (zeroBlocks >= 2) break
      continue
    }
    zeroBlocks = 0
    if (!validTarChecksum(header)) {
      if (allowTruncated && entries.size > 0) { entries.truncated = true; break }
      throw new Error('Corrupt TAR header checksum')
    }

    const typeByte = header[156]
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const headerSize = readTarNumber(header, 124, 12)
    const mtimeSec = readTarNumber(header, 136, 12, { allowNegative: true })
    if (headerSize < 0) throw new Error('Invalid TAR entry size')

    const dataStart = pos + 512

    if (typeFlag === 'L' || typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'K') {
      const metaEnd = dataStart + headerSize
      if (metaEnd > buf.length) {
        if (allowTruncated) { entries.truncated = true; break }
        throw new Error('Truncated TAR archive entry')
      }
      const metaNextPos = dataStart + Math.ceil(headerSize / 512) * 512
      if (typeFlag === 'L' && headerSize <= 4096) {
        nextLongName = readTarString(buf, dataStart, headerSize)
      } else if (typeFlag === 'x' && headerSize <= 64 * 1024) {
        nextPax = parsePaxRecords(buf.subarray(dataStart, metaEnd))
      }
      pos = metaNextPos
      continue
    }

    let effectiveSize = headerSize
    if (nextPax?.size !== undefined) {
      const paxSize = Number(nextPax.size)
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new Error('Invalid PAX TAR entry size')
      }
      effectiveSize = paxSize
    }
    const dataEnd = dataStart + effectiveSize
    if (dataEnd > buf.length) {
      if (allowTruncated) { entries.truncated = true; break }
      throw new Error('Truncated TAR archive entry')
    }
    const nextPos = dataStart + Math.ceil(effectiveSize / 512) * 512

    const baseName = readTarString(header, 0, 100)
    const prefix = readTarString(header, 345, 155)
    const rawName = nextPax?.path ?? nextLongName ?? (prefix ? `${prefix}/${baseName}` : baseName)
    nextLongName = null
    nextPax = null

    if (rawName === '' || rawName === '.' || rawName === './') {
      pos = nextPos
      continue
    }
    const isDir = typeFlag === '5' || rawName.endsWith('/') || rawName.endsWith('\\')
    const isRegular = typeFlag === '0' || typeFlag === '\0'
    let norm
    try {
      norm = normalizeArchivePath(rawName)
    } catch {
      pos = nextPos
      continue
    }
    if (norm === '') {
      pos = nextPos
      continue
    }
    count += 1
    if (count > maxEntries) throw new Error('Archive has too many entries to preview')

    entries.set(norm, {
      name: norm,
      isDir,
      isRegular,
      size: isDir ? 0 : effectiveSize,
      dataStart,
      dataEnd: dataStart + effectiveSize,
      mtimeMs: Number.isSafeInteger(mtimeSec) ? mtimeSec * 1000 : null,
    })
    pos = nextPos
  }
  if (allowTruncated && zeroBlocks < 2 && pos < buf.length) {
    entries.truncated = true
  }
  return entries
}

/**
 * Formats a ZIP or TAR directory Map into a bounded, sorted listing payload for ArchivePreview.
 */
export function buildArchiveListing(entriesMap, { format, truncated = false, maxEntries = MAX_ARCHIVE_LIST_ENTRIES, maxPreviewBytes = MAX_ENTRY_BYTES } = {}) {
  const list = []
  let totalUncompressedSize = 0
  let totalCompressedSize = 0
  let fileCount = 0
  let dirCount = 0

  for (const entry of entriesMap.values()) {
    const isDir = entry.isDir === true
    const size = isDir ? 0 : (entry.uncompSize ?? entry.size ?? 0)
    const compSize = isDir ? 0 : (entry.compSize ?? size)
    if (isDir) dirCount += 1
    else {
      fileCount += 1
      totalUncompressedSize += size
      totalCompressedSize += compSize
    }
    const parts = entry.name.split('/')
    const base = parts[parts.length - 1] || entry.name
    const previewable = !isDir
      && entry.encrypted !== true
      && (entry.isRegular === undefined || entry.isRegular === true)
      && (entry.method === undefined || entry.method === 0 || entry.method === 8)
      && size <= maxPreviewBytes
    list.push({
      path: entry.name,
      name: base,
      kind: isDir ? 'dir' : 'file',
      size,
      ...(entry.compSize !== undefined ? { compressedSize: compSize } : {}),
      ...(Number.isFinite(entry.mtimeMs) ? { mtimeMs: entry.mtimeMs } : {}),
      ...(entry.encrypted ? { encrypted: true } : {}),
      previewable,
    })
  }

  list.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }))
  const listTruncated = truncated || list.length > maxEntries
  return {
    kind: 'archive',
    format,
    totalEntries: list.length,
    fileCount,
    dirCount,
    totalUncompressedSize,
    ...(totalCompressedSize > 0 ? { totalCompressedSize } : {}),
    truncated: listTruncated,
    entries: listTruncated ? list.slice(0, maxEntries) : list,
  }
}

// ---- Text encoding detection & decoding ----

function trimIncompleteUtf8Tail(bytes) {
  const len = bytes.length
  if (len === 0) return bytes
  let back = 0
  while (back < 3 && back < len && (bytes[len - 1 - back] & 0xc0) === 0x80) {
    back += 1
  }
  if (back >= len) return bytes
  const leadIndex = len - 1 - back
  const lead = bytes[leadIndex]
  let expected = 1
  if ((lead & 0x80) === 0x00) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return bytes
  const actual = back + 1
  return actual < expected && leadIndex > 0 ? bytes.subarray(0, leadIndex) : bytes
}

function isPrintableAsciiOrWs(byte) {
  return byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e)
}

function detectBomlessUtf16(bytes) {
  const sampleLen = Math.min(bytes.length, 4096) & ~1
  if (sampleLen < 8) return null
  const pairs = sampleLen / 2
  let evenZero = 0
  let oddZero = 0
  let evenPrintable = 0
  let oddPrintable = 0
  let bothZero = 0
  for (let i = 0; i < sampleLen; i += 2) {
    const a = bytes[i]
    const b = bytes[i + 1]
    if (a === 0 && b === 0) bothZero += 1
    if (a === 0) evenZero += 1
    if (b === 0) oddZero += 1
    if (isPrintableAsciiOrWs(a)) evenPrintable += 1
    if (isPrintableAsciiOrWs(b)) oddPrintable += 1
  }
  if (bothZero > 0) return null
  if (oddZero / pairs >= 0.4 && evenZero / pairs <= 0.02 && evenPrintable / pairs >= 0.6) return 'utf-16le'
  if (evenZero / pairs >= 0.4 && oddZero / pairs <= 0.02 && oddPrintable / pairs >= 0.6) return 'utf-16be'
  return null
}

function controlByteRatio(bytes) {
  const len = Math.min(bytes.length, 8192)
  if (len === 0) return 0
  let bad = 0
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i]
    if (b === 0) return 1
    // Allow TAB, LF, VT, FF, CR, ESC, and printable ASCII / high bytes.
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0b && b !== 0x0c && b !== 0x0d && b !== 0x1b) {
      bad += 1
    }
  }
  return bad / len
}

/**
 * Decodes bounded file bytes into text while detecting UTF-8, UTF-16 LE/BE (with or
 * without BOM), GB18030/GBK, and Windows-1252, returning `{ isBinary: true }` only
 * when the bytes are genuinely binary.
 */
function trimUtf16Tail(bytes, encoding, truncated) {
  if (!truncated) return bytes
  let usable = bytes.length & ~1
  if (usable >= 4) {
    const lastUnit = encoding === 'utf-16be'
      ? bytes.readUInt16BE(usable - 2)
      : bytes.readUInt16LE(usable - 2)
    // Back up 2 bytes if the chunk ends on an unpaired high surrogate so emoji/SMP pairs stay intact.
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      usable -= 2
    }
  }
  // Never make zero progress on tiny byteLimits (e.g. byteLimit === 1).
  return usable > 0 ? bytes.subarray(0, usable) : bytes
}

export function decodeTextBytes(rawBytes, { offset = 0, truncated = false, encodingHint = '' } = {}) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
    return { isBinary: false, encoding: encodingHint || 'utf-8', text: '', usedBytes: 0 }
  }

  // Continuation chunk: preserve the established encoding (defaulting to UTF-8 when omitted)
  // and never re-run offset-0 BOM/binary classification.
  if (offset > 0) {
    const enc = encodingHint || 'utf-8'
    if (enc === 'utf-16le' || enc === 'utf-16be') {
      const slice = trimUtf16Tail(rawBytes, enc, truncated)
      const decoder = new TextDecoder(enc)
      return { isBinary: false, encoding: enc, text: decoder.decode(slice), usedBytes: slice.length }
    }
    if (enc === 'gb18030' && gb18030FatalDecoder) {
      const maxTrim = truncated ? Math.min(3, Math.max(0, rawBytes.length - 1)) : 0
      for (let trim = 0; trim <= maxTrim; trim += 1) {
        const slice = rawBytes.subarray(0, rawBytes.length - trim)
        try {
          return { isBinary: false, encoding: 'gb18030', text: gb18030FatalDecoder.decode(slice), usedBytes: slice.length }
        } catch { /* retry with trimmed tail */ }
      }
      if (gb18030LenientDecoder) {
        return { isBinary: false, encoding: 'gb18030', text: gb18030LenientDecoder.decode(rawBytes), usedBytes: rawBytes.length }
      }
    }
    if (enc === 'windows-1252') {
      return { isBinary: false, encoding: 'windows-1252', text: latin1Decoder.decode(rawBytes), usedBytes: rawBytes.length }
    }
    const slice = truncated ? trimIncompleteUtf8Tail(rawBytes) : rawBytes
    const safeSlice = slice.length > 0 ? slice : rawBytes
    return { isBinary: false, encoding: 'utf-8', text: safeSlice.toString('utf8'), usedBytes: safeSlice.length }
  }

  // Offset 0: detect BOM first.
  if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
    const body = rawBytes.subarray(3)
    const slice = truncated ? trimIncompleteUtf8Tail(body) : body
    const probe = slice.subarray(0, Math.min(slice.length, 8192))
    if (probe.includes(0)) return { isBinary: true }
    return { isBinary: false, encoding: 'utf-8', text: slice.toString('utf8'), usedBytes: 3 + slice.length }
  }
  if (rawBytes.length >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) {
    // Reject UTF-32 LE BOM (FF FE 00 00) unless handled explicitly.
    const isUtf32Le = rawBytes.length >= 4 && rawBytes[2] === 0x00 && rawBytes[3] === 0x00
    if (!isUtf32Le) {
      const body = rawBytes.subarray(2)
      const slice = trimUtf16Tail(body, 'utf-16le', truncated)
      const text = new TextDecoder('utf-16le').decode(slice)
      return { isBinary: false, encoding: 'utf-16le', text, usedBytes: 2 + slice.length }
    }
  }
  if (rawBytes.length >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
    const body = rawBytes.subarray(2)
    const slice = trimUtf16Tail(body, 'utf-16be', truncated)
    const text = new TextDecoder('utf-16be').decode(slice)
    return { isBinary: false, encoding: 'utf-16be', text, usedBytes: 2 + slice.length }
  }

  // Probe for NUL bytes; allow BOM-less UTF-16 text files before classifying as binary.
  const probe = rawBytes.subarray(0, Math.min(rawBytes.length, 8192))
  if (probe.includes(0)) {
    const utf16 = detectBomlessUtf16(rawBytes)
    if (utf16) {
      const slice = trimUtf16Tail(rawBytes, utf16, truncated)
      const text = new TextDecoder(utf16).decode(slice)
      return { isBinary: false, encoding: utf16, text, usedBytes: slice.length }
    }
    return { isBinary: true }
  }

  // Try strict UTF-8 first (covers all ASCII & standard UTF-8 files).
  const utf8Slice = truncated ? trimIncompleteUtf8Tail(rawBytes) : rawBytes
  try {
    const text = utf8FatalDecoder.decode(utf8Slice)
    return { isBinary: false, encoding: 'utf-8', text, usedBytes: utf8Slice.length }
  } catch {
    // Non-UTF-8 without NUL bytes: reject high-control-byte binary blobs.
    if (controlByteRatio(rawBytes) > 0.05) {
      return { isBinary: true }
    }
    if (gb18030FatalDecoder) {
      const maxTrim = truncated ? Math.min(3, Math.max(0, rawBytes.length - 1)) : 0
      for (let trim = 0; trim <= maxTrim; trim += 1) {
        const slice = rawBytes.subarray(0, rawBytes.length - trim)
        try {
          const text = gb18030FatalDecoder.decode(slice)
          return { isBinary: false, encoding: 'gb18030', text, usedBytes: slice.length }
        } catch { /* retry with trimmed tail */ }
      }
    }
    return { isBinary: false, encoding: 'windows-1252', text: latin1Decoder.decode(rawBytes), usedBytes: rawBytes.length }
  }
}

// ---- Magic-byte sniffing & Hex Inspector ----

function startsWithAscii(buf, str, offset = 0) {
  if (buf.length < offset + str.length) return false
  for (let i = 0; i < str.length; i += 1) {
    if (buf[offset + i] !== str.charCodeAt(i)) return false
  }
  return true
}

/**
 * Inspects file magic bytes to identify previewable formats (even without an extension)
 * and label common binary formats in the Binary Inspector.
 */
export function sniffFileSignature(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null
  if (startsWithAscii(buf, '%PDF-')) {
    return { kind: 'pdf', mime: 'application/pdf', label: 'PDF document' }
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { kind: 'image', mime: 'image/png', label: 'PNG image' }
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'image', mime: 'image/jpeg', label: 'JPEG image' }
  }
  if (buf.length >= 6 && (startsWithAscii(buf, 'GIF87a') || startsWithAscii(buf, 'GIF89a'))) {
    return { kind: 'image', mime: 'image/gif', label: 'GIF image' }
  }
  if (buf.length >= 12 && startsWithAscii(buf, 'RIFF') && startsWithAscii(buf, 'WEBP', 8)) {
    return { kind: 'image', mime: 'image/webp', label: 'WebP image' }
  }
  if (buf.length >= 12 && startsWithAscii(buf, 'ftyp', 4)) {
    const brand = buf.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') {
      return { kind: 'image', mime: 'image/avif', label: 'AVIF image' }
    }
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1') {
      return { kind: 'binary', label: 'HEIF / HEIC image' }
    }
    return { kind: 'binary', label: 'ISO Base Media (MP4 / MOV)' }
  }
  if (buf.length >= 16 && startsWithAscii(buf, 'SQLite format 3\0')) {
    return { kind: 'sqlite', label: 'SQLite 3 database' }
  }
  if (startsWithAscii(buf, 'wOF2')) return { kind: 'font', mime: 'font/woff2', label: 'WOFF2 font' }
  if (startsWithAscii(buf, 'wOFF')) return { kind: 'font', mime: 'font/woff', label: 'WOFF font' }
  if (startsWithAscii(buf, 'OTTO')) return { kind: 'font', mime: 'font/otf', label: 'OpenType font' }
  if (buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
    return { kind: 'binary', label: 'WebAssembly binary' }
  }
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return { kind: 'binary', label: 'ELF binary' }
  }
  if (
    (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf))
    || ((buf[0] === 0xce || buf[0] === 0xcf) && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe)
  ) {
    return { kind: 'binary', label: 'Mach-O binary' }
  }
  if (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe) {
    // Java class files use major version >= 45 at bytes 6..7; Mach-O fat binaries hold nfat_arch (small count).
    const maybeVersion = buf.length >= 8 ? buf.readUInt16BE(6) : 0
    return { kind: 'binary', label: maybeVersion >= 45 ? 'Java bytecode (.class)' : 'Mach-O universal binary' }
  }
  if (buf[0] === 0x4d && buf[1] === 0x5a && buf.length >= 64) {
    return { kind: 'binary', label: 'Windows PE executable / DLL' }
  }
  if (buf.length >= 8 && startsWithAscii(buf, 'bplist00')) {
    return { kind: 'binary', label: 'Apple binary property list' }
  }
  if (startsWithAscii(buf, 'PAR1')) return { kind: 'binary', label: 'Apache Parquet data' }
  if (startsWithAscii(buf, 'GGUF')) return { kind: 'binary', label: 'GGUF ML model' }
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf && buf[4] === 0x27 && buf[5] === 0x1c) {
    return { kind: 'binary', label: '7-Zip archive' }
  }
  if (buf.length >= 7 && startsWithAscii(buf, 'Rar!\x1a\x07')) {
    return { kind: 'binary', label: 'RAR archive' }
  }
  if (buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) {
    return { kind: 'binary', label: 'Zstandard compressed data' }
  }
  if (buf.length >= 6 && buf[0] === 0xfd && buf[1] === 0x37 && buf[2] === 0x7a && buf[3] === 0x58 && buf[4] === 0x5a && buf[5] === 0x00) {
    return { kind: 'binary', label: 'XZ compressed data' }
  }
  if (buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68) {
    return { kind: 'binary', label: 'BZip2 compressed data' }
  }
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    return { kind: 'gzip', label: 'GZIP compressed data' }
  }
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05) && (buf[3] === 0x04 || buf[3] === 0x06)) {
    return { kind: 'zip', label: 'ZIP archive' }
  }
  if (buf.length >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) {
    return { kind: 'binary', label: 'Microsoft Compound File (OLE2)' }
  }
  if (buf.length >= 12 && startsWithAscii(buf, 'RIFF') && startsWithAscii(buf, 'WAVE', 8)) {
    return { kind: 'audio', mime: 'audio/wav', label: 'WAV audio' }
  }
  if (startsWithAscii(buf, 'fLaC')) return { kind: 'audio', mime: 'audio/flac', label: 'FLAC audio' }
  if (startsWithAscii(buf, 'OggS')) return { kind: 'binary', label: 'Ogg container' }
  if (startsWithAscii(buf, 'ID3')) return { kind: 'audio', mime: 'audio/mpeg', label: 'MP3 audio' }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'binary', label: 'Matroska / WebM container' }
  }
  return null
}

/**
 * Formats the leading bytes of a binary file into bounded 16-byte Hex + ASCII rows.
 */
export function buildHexPreview(bytes, maxBytes = MAX_HEX_PREVIEW_BYTES) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return { rows: [], shownBytes: 0 }
  const len = Math.min(bytes.length, maxBytes)
  const rows = []
  for (let offset = 0; offset < len; offset += 16) {
    const slice = bytes.subarray(offset, Math.min(len, offset + 16))
    const hexParts = []
    let ascii = ''
    for (let i = 0; i < 16; i += 1) {
      if (i < slice.length) {
        const b = slice[i]
        hexParts.push(b.toString(16).padStart(2, '0'))
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.'
      } else {
        hexParts.push('  ')
        ascii += ' '
      }
    }
    rows.push({
      offset: offset.toString(16).padStart(8, '0'),
      hex: `${hexParts.slice(0, 8).join(' ')}  ${hexParts.slice(8).join(' ')}`,
      ascii,
    })
  }
  return { rows, shownBytes: len }
}
