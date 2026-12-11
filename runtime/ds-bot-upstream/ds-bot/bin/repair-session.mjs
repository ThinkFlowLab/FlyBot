import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import * as zlib from 'node:zlib'
import { sessionFormatCatalog as format } from '@deepseek-ai/dsh-session-format-catalog'
import {
  decompressZstdFrames,
  diagnoseV4Log,
  parseSessionLogBuffer,
  planSessionLogRepair,
  serializeSessionLogRows,
  summarizeViolations,
} from '../src/host/session-log-repair.js'

export { decompressZstdFrames, diagnoseV4Log, planSessionLogRepair, summarizeViolations }

function restore(header, rows, validation) {
  const reader = format.createRestore(header, { recovery: 'strict', validation })
  for (const row of rows) reader.decodeRow(row)
  return reader.finish()
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function backupTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
}

function writeExclusiveSynced(filePath, bytes) {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function createVerifiedBackup(logPath, originalBytes) {
  const stamp = backupTimestamp()
  const expectedDigest = sha256(originalBytes)
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt}`
    const backupPath = `${logPath}.corrupt-${stamp}${suffix}.bak`
    try {
      writeExclusiveSynced(backupPath, originalBytes)
      const verified = readFileSync(backupPath)
      if (verified.length !== originalBytes.length || sha256(verified) !== expectedDigest) {
        try { unlinkSync(backupPath) } catch { /* ignore */ }
        throw new Error(`Backup verification mismatch for ${backupPath}.`)
      }
      return backupPath
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`Could not allocate a unique backup filename beside ${logPath}.`)
}

function parseRawRows(rawBuffer, { compressed }) {
  // Re-extract raw JSON rows from the already-read buffer so DSH's strict restore sees the
  // exact physical encoding originally stored on disk without a second disk read.
  const decoded = compressed
    ? new TextDecoder('utf-8', { fatal: true }).decode(decompressZstdFrames(rawBuffer))
    : new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer)
  if (!decoded.endsWith('\n')) throw new Error('Session log ends with an incomplete record.')
  const [, ...lines] = decoded.slice(0, -1).split('\n')
  return lines.filter(line => line.length > 0).map(line => JSON.parse(line))
}

function validateBytesThroughDsh(bytes, { compressed }) {
  const roundTripped = parseSessionLogBuffer(bytes, { compressed })
  if (roundTripped.frameIssues.length > 0) {
    throw new Error(`Repaired log failed frame validation: ${roundTripped.frameIssues[0].message}`)
  }
  const decoded = compressed
    ? new TextDecoder('utf-8', { fatal: true }).decode(decompressZstdFrames(bytes))
    : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const [rawHeader, ...lines] = decoded.slice(0, -1).split('\n')
  const header = JSON.parse(rawHeader)
  const rows = lines.filter(line => line.length > 0).map(line => JSON.parse(line))
  restore(header, rows, 'current')
}

/**
 * Read-only fail-all check of a v4 session log file, combining full structural/lifecycle
 * diagnostics with DSH's own strict v4 restore validator and repairability preview.
 */
export function checkSessionLog(input) {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const originalBytes = readFileSync(input)
  let parsed
  try {
    parsed = parseSessionLogBuffer(originalBytes)
  } catch (error) {
    const message = error?.message ?? String(error)
    return {
      valid: false,
      repairable: false,
      status: 'parse-error',
      input,
      eventCount: 0,
      violations: [{ code: 'parse-error', seq: -1, type: 'session', message }],
      reason: message,
    }
  }
  if (parsed.header?.version !== 4 || format.currentVersion !== 4) {
    throw new Error('Session repair only supports v4 logs.')
  }

  const diag = diagnoseV4Log(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  let dshError
  try {
    const rawRows = parseRawRows(originalBytes, { compressed: parsed.compressed })
    restore(parsed.header, rawRows, 'current')
  } catch (error) {
    dshError = error
  }

  const violations = [...diag.violations]
  if (dshError !== undefined) {
    const dshMessage = dshError?.message ?? String(dshError)
    const alreadyCovered = violations.some(v => typeof v.message === 'string' && v.message.length > 0
      && (dshMessage.includes(v.message) || v.message.includes(dshMessage)))
    if (!alreadyCovered) {
      violations.push({
        code: dshError?.name === 'SessionFormatError' ? 'dsh-format-error' : 'dsh-restore-error',
        seq: -1,
        type: 'session',
        message: dshMessage,
      })
    }
  }

  if (violations.length === 0) {
    return {
      valid: true,
      repairable: false,
      status: 'ok',
      input,
      sessionId: parsed.header.id,
      eventCount: parsed.events.length,
      violations: [],
    }
  }

  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  let verifiedRepairable = false
  let verifyReason = plan.reason
  if (plan.status === 'repairable') {
    try {
      const repairedRows = plan.events.map(event => format.encodeCurrentEvent(event))
      restore(parsed.header, repairedRows, 'current')
      verifiedRepairable = true
    } catch (error) {
      verifyReason = error?.message ?? String(error)
    }
  }

  return {
    valid: false,
    repairable: verifiedRepairable,
    status: verifiedRepairable ? 'repairable' : 'unrepairable',
    input,
    sessionId: parsed.header.id,
    eventCount: parsed.events.length,
    violations,
    ...(verifiedRepairable
      ? {
          strategy: plan.strategy,
          movedBlocks: plan.movedBlocks,
          movedCount: plan.movedCount,
          rehomedToolResults: plan.rehomedToolResults ?? 0,
          droppedCount: plan.droppedCount,
          droppedOrphanToolResults: plan.droppedOrphanToolResults,
          repairedUnresolvedToolCalls: plan.repairedUnresolvedToolCalls ?? 0,
          seqGapFixed: plan.seqGapFixed,
          eventCountAfter: plan.eventCountAfter,
        }
      : { reason: verifyReason }),
  }
}

/**
 * Repair a corrupt v4 session log file and return a detailed summary.
 * - Default (`inPlace: false`): writes a validated repaired copy to `output` (`flag: 'wx'`)
 *   and never modifies `input`.
 * - Explicit `inPlace: true`: writes an fsynced SHA-256-verified `.corrupt-<timestamp>.bak`
 *   backup beside `input` before atomically replacing `input`.
 */
export function repairSessionDetailed(input, output, { inPlace = false } = {}) {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const originalBytes = readFileSync(input)
  const parsed = parseSessionLogBuffer(originalBytes)
  if (parsed.header?.version !== 4 || format.currentVersion !== 4) {
    throw new Error('Session repair only supports v4 logs.')
  }

  const rawRows = parseRawRows(originalBytes, { compressed: parsed.compressed })
  let dshValid = false
  let dshError
  try {
    restore(parsed.header, rawRows, 'current')
    dshValid = true
  } catch (error) {
    dshError = error
  }

  if (dshValid && parsed.frameIssues.length === 0) {
    return {
      repaired: false,
      status: 'ok',
      input,
      sessionId: parsed.header.id,
      movedBlocks: 0,
      movedCount: 0,
      rehomedToolResults: 0,
      droppedCount: 0,
      droppedOrphanToolResults: 0,
      repairedUnresolvedToolCalls: 0,
      seqGapFixed: false,
      eventCountBefore: parsed.events.length,
      eventCountAfter: parsed.events.length,
      violations: [],
    }
  }

  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  if (plan.status !== 'repairable') {
    const summary = plan.violations?.length > 0 ? ` (${summarizeViolations(plan.violations)})` : ''
    const message = plan.reason
      ? `${plan.reason}${summary}`
      : (dshError?.message ?? 'No recoverable corruption pattern found.')
    throw Object.assign(new Error(message), { violations: plan.violations ?? [] })
  }

  const repairedRows = plan.events.map(event => format.encodeCurrentEvent(event))
  restore(parsed.header, repairedRows, 'current')
  const bytes = serializeSessionLogRows(parsed.rawHeader, repairedRows, { compressed: parsed.compressed })
  validateBytesThroughDsh(bytes, { compressed: parsed.compressed })

  let backupPath
  let outputPath
  if (inPlace) {
    backupPath = createVerifiedBackup(input, originalBytes)
    const tempPath = `${input}.repair-${process.pid}-${randomBytes(4).toString('hex')}.tmp`
    try {
      writeExclusiveSynced(tempPath, bytes)
      renameSync(tempPath, input)
    } catch (error) {
      try { unlinkSync(tempPath) } catch { /* ignore */ }
      throw error
    }
    outputPath = input
  } else {
    if (typeof output !== 'string' || output.length === 0) {
      throw new Error('An output file path is required unless --in-place is passed.')
    }
    writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 })
    outputPath = output
  }

  return {
    repaired: true,
    status: 'repaired',
    strategy: plan.strategy,
    input,
    outputPath,
    ...(backupPath === undefined ? {} : { backupPath }),
    sessionId: parsed.header.id,
    movedBlocks: plan.movedBlocks,
    movedCount: plan.movedCount,
    rehomedToolResults: plan.rehomedToolResults ?? 0,
    droppedCount: plan.droppedCount,
    droppedOrphanToolResults: plan.droppedOrphanToolResults,
    repairedUnresolvedToolCalls: plan.repairedUnresolvedToolCalls ?? 0,
    seqGapFixed: plan.seqGapFixed,
    eventCountBefore: plan.eventCountBefore,
    eventCountAfter: plan.eventCountAfter,
    violations: plan.violations,
  }
}

export function repairSession(input, output) {
  const details = repairSessionDetailed(input, output)
  if (!details.repaired) return 0
  return details.movedBlocks > 0 ? details.movedBlocks : Math.max(1, details.droppedOrphanToolResults)
}
