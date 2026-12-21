// Host-side read-only detection, quarantine, and recovery guidance for corrupt DSH v4
// session logs (#2649, #2666, #3093).
//
// Strictly respects DSH's documented public APIs: resolves log paths via
// `ctx.sessionPersistence.stat(sessionId)` (falling back only to DSH's own `(raw log: ...)`
// error annotation on host-side errors — never client-supplied strings) and performs
// read-only fail-all inspection via `session-log-repair.js`.
// Never mutates, deletes, or overwrites DSH-owned session files or private caches.
import {
  buildSessionRecoveryCommands,
  isCorruptSessionError,
} from '../shared/session-corruption.js'
import {
  extractRawLogPath,
  inspectSessionLogFile,
  summarizeViolations,
} from './session-log-repair.js'
import { serviceOf } from './services.js'

const GUIDANCE_MARKER = 'ds-bot repair-session'
const SESSION_ID_RE = /^[\w-]{1,128}$/
const UNVERIFIED_REASON = 'Structural check found no known pattern, but DeepSeek Harness could not open this session. Run the strict check command offline to inspect the exact format error.'

function buildGuidance({ logPath, status, repairable, violationSummary, checkCommand, repairCommand }) {
  const detail = violationSummary && violationSummary !== 'none' ? ` (${violationSummary})` : ''
  if (repairable) {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit DS Bot and any DSH instances using the same data folder, keep a backup of ${logPath ?? 'the session log'}, and run: ${repairCommand} (or inspect all violations with: ${checkCommand}).`
  }
  if (status === 'unrepairable' || status === 'parse-error' || status === 'unverified') {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit DS Bot and inspect all violations with: ${checkCommand}.`
  }
  return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit DS Bot and run ${checkCommand} or ${repairCommand} offline.`
}

function sameRecord(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.sessionId === b.sessionId
    && a.logPath === b.logPath
    && a.status === b.status
    && a.repairable === b.repairable
    && a.strategy === b.strategy
    && a.violationSummary === b.violationSummary
    && a.reason === b.reason
    && a.checkCommand === b.checkCommand
    && a.repairCommand === b.repairCommand
    && a.recoveryCommand === b.recoveryCommand
    && a.shell === b.shell
    && a.violations?.length === b.violations?.length
}

function summarizeRecordForClient(record) {
  if (!record) return null
  return {
    sessionId: record.sessionId,
    detectedAt: record.detectedAt,
    ...(record.logPath === undefined ? {} : { logPath: record.logPath }),
    status: record.status,
    repairable: record.repairable,
    ...(record.strategy === undefined ? {} : { strategy: record.strategy }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    movedBlocks: record.movedBlocks,
    rehomedToolResults: record.rehomedToolResults,
    droppedOrphanToolResults: record.droppedOrphanToolResults,
    repairedUnresolvedToolCalls: record.repairedUnresolvedToolCalls,
    violationCount: Array.isArray(record.violations) ? record.violations.length : 0,
    violationSummary: record.violationSummary,
    shell: record.shell,
    hasPath: record.hasPath,
    checkCommand: record.checkCommand,
    repairCommand: record.repairCommand,
    recoveryCommand: record.recoveryCommand,
    docsUrl: record.docsUrl,
    guidance: record.guidance,
  }
}

export function install(rt) {
  const { ctx } = rt
  const quarantined = new Map()
  // Track in-flight inspections paired with their generation so a `clearCorruptSession`
  // triggered by a successful DSH read always invalidates older slow checks.
  const inFlight = new Map()
  const generations = new Map()
  let disposed = false

  const generationOf = sessionId => generations.get(sessionId) ?? 0
  const bumpGeneration = (sessionId) => {
    const next = generationOf(sessionId) + 1
    generations.set(sessionId, next)
    return next
  }

  ctx.effect?.(() => () => {
    disposed = true
    inFlight.clear()
    quarantined.clear()
    generations.clear()
  }, 'ds-bot: session recovery')

  async function resolveLogPath(sessionId, error) {
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.stat === 'function') {
      try {
        const snapshot = await persistence.stat(sessionId)
        if (typeof snapshot?.location?.path === 'string' && snapshot.location.path.length > 0) {
          return snapshot.location.path
        }
      } catch {
        // Fall back to the path reported in DSH's own host-side corruption error.
      }
    }
    return error === undefined ? undefined : extractRawLogPath(error)
  }

  async function inspectAndRecord(sessionId, error, { publish = true, preInspected } = {}) {
    if (disposed || typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return undefined
    const gen = generationOf(sessionId)
    const active = inFlight.get(sessionId)
    if (active !== undefined && active.gen === gen) return active.promise

    const promise = (async () => {
      const prior = quarantined.get(sessionId)
      const logPath = preInspected !== undefined ? preInspected.logPath : await resolveLogPath(sessionId, error)
      if (disposed || generationOf(sessionId) !== gen) return undefined

      let inspection = preInspected?.inspection
      if (inspection === undefined && typeof logPath === 'string' && logPath.length > 0) {
        try {
          inspection = await inspectSessionLogFile(logPath)
        } catch (inspectError) {
          const detail = inspectError?.message ?? String(inspectError)
          inspection = {
            status: 'unrepairable',
            violations: [{ code: 'inspection-error', seq: -1, type: 'session', message: detail }],
            reason: detail,
          }
        }
        if (disposed || generationOf(sessionId) !== gen) return undefined
      }

      // Structural inspection is narrower than DSH's strict format catalog validator.
      // When DSH failed to open a session yet structural inspection reports `ok`, never
      // mark it healthy or clear quarantine — report `unverified` so the user runs the
      // strict offline `--check` command against DSH's catalog.
      const rawStatus = inspection?.status ?? 'unknown'
      const unverified = rawStatus === 'ok'
      const status = unverified ? 'unverified' : rawStatus
      const violations = Array.isArray(inspection?.violations) ? inspection.violations : []
      const violationSummary = summarizeViolations(violations)
      const repairable = status === 'repairable'
      const reason = unverified
        ? UNVERIFIED_REASON
        : (typeof inspection?.reason === 'string' && inspection.reason.length > 0 ? inspection.reason : undefined)
      const commands = buildSessionRecoveryCommands(logPath, { platform: process.platform })
      const guidance = buildGuidance({
        logPath,
        status,
        repairable,
        violationSummary,
        checkCommand: commands.checkCommand,
        repairCommand: commands.repairCommand,
      })

      const record = {
        sessionId,
        detectedAt: prior?.detectedAt ?? Date.now(),
        errorMessage: String(error?.message ?? error ?? prior?.errorMessage ?? 'Session log is corrupt'),
        ...(logPath === undefined ? {} : { logPath }),
        status,
        repairable,
        ...(repairable && inspection?.strategy !== undefined ? { strategy: inspection.strategy } : {}),
        ...(reason === undefined ? {} : { reason }),
        movedBlocks: repairable ? (inspection?.movedBlocks ?? 0) : 0,
        rehomedToolResults: repairable ? (inspection?.rehomedToolResults ?? 0) : 0,
        droppedOrphanToolResults: repairable ? (inspection?.droppedOrphanToolResults ?? 0) : 0,
        repairedUnresolvedToolCalls: repairable ? (inspection?.repairedUnresolvedToolCalls ?? 0) : 0,
        violations,
        violationSummary,
        shell: commands.shell,
        hasPath: commands.hasPath,
        checkCommand: commands.checkCommand,
        repairCommand: commands.repairCommand,
        recoveryCommand: commands.recoveryCommand,
        docsUrl: commands.docsUrl,
        guidance,
      }

      if (disposed || generationOf(sessionId) !== gen) return undefined
      const changed = !sameRecord(prior, record)
      quarantined.set(sessionId, record)
      if (prior === undefined) {
        rt.warn?.(
          'ds-bot: quarantined corrupt session %s (%s; %d violation(s): %s). %s',
          sessionId,
          status,
          violations.length,
          violationSummary,
          guidance,
        )
      }
      if (publish && changed) rt.publishLocalFeed?.('live', {})
      return record
    })()

    const entry = { gen, promise }
    inFlight.set(sessionId, entry)
    try {
      return await promise
    } finally {
      if (inFlight.get(sessionId) === entry) inFlight.delete(sessionId)
    }
  }

  async function noteCorruptSession(sessionId, error, options) {
    return inspectAndRecord(sessionId, error, options)
  }

  // On-demand host inspection requested by a local window (e.g. DSH Desktop plugin mode)
  // when DSH's client session store reports a corrupt open error. Never accepts a file path
  // or error text from the client, and never quarantines a healthy or missing session:
  // without an existing quarantine record, first verifies host-side DSH corruption via a
  // passive cold-safe `sessionController.events` read (falling back to structural violations
  // only when `sessionController.events` is absent).
  async function inspectCorruptSession(sessionId) {
    if (disposed || typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return undefined
    const existing = quarantined.get(sessionId)
    if (existing !== undefined) return existing

    const gen = generationOf(sessionId)
    const controller = serviceOf(ctx, 'sessionController')
    if (typeof controller?.events === 'function') {
      try {
        await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 1 })
        if (!disposed && generationOf(sessionId) === gen) clearCorruptSession(sessionId)
        return undefined
      } catch (probeError) {
        if (disposed || generationOf(sessionId) !== gen) return undefined
        if (!isCorruptSessionError(probeError)) return undefined
        return inspectAndRecord(sessionId, probeError, { publish: true })
      }
    }

    const logPath = await resolveLogPath(sessionId)
    if (disposed || generationOf(sessionId) !== gen || typeof logPath !== 'string' || logPath.length === 0) {
      return undefined
    }
    let inspection
    try {
      inspection = await inspectSessionLogFile(logPath)
    } catch {
      return undefined
    }
    if (disposed || generationOf(sessionId) !== gen) return undefined
    const explicitCorrupt = inspection?.status === 'repairable'
      || inspection?.status === 'unrepairable'
      || inspection?.status === 'parse-error'
    if (!explicitCorrupt) return undefined
    return inspectAndRecord(sessionId, undefined, { publish: true, preInspected: { logPath, inspection } })
  }

  async function decorateCorruptSessionError(sessionId, error) {
    const record = await noteCorruptSession(sessionId, error)
    const rawMessage = String(error?.message ?? 'Session unavailable')
    const message = record !== undefined && !rawMessage.includes(GUIDANCE_MARKER)
      ? `${rawMessage}\n${record.guidance}`
      : rawMessage
    const decorated = Object.assign(new Error(message, { cause: error }), {
      ...(error?.name ? { name: error.name } : {}),
      ...(error?.code !== undefined ? { code: error.code } : {}),
      ...(record === undefined ? {} : { corruptSession: record }),
    })
    return decorated
  }

  function clearCorruptSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    bumpGeneration(sessionId)
    inFlight.delete(sessionId)
    if (quarantined.delete(sessionId)) {
      rt.publishLocalFeed?.('live', {})
    }
  }

  function corruptSessionsView() {
    const out = {}
    for (const [sessionId, record] of quarantined.entries()) {
      out[sessionId] = summarizeRecordForClient(record)
    }
    return out
  }

  Object.assign(rt, {
    isCorruptSessionError,
    noteCorruptSession,
    inspectCorruptSession,
    decorateCorruptSessionError,
    clearCorruptSession,
    corruptSessionOf: sessionId => quarantined.get(sessionId),
    corruptSessions: () => [...quarantined.values()],
    corruptSessionsView,
  })
}

export function sessionRecoveryRoutes(rt) {
  return {
    'session-recovery': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (remote) {
          throw Object.assign(new Error('Session recovery is only available on this computer'), { code: 'bot/refused' })
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (!SESSION_ID_RE.test(sessionId)) {
          throw Object.assign(new Error('A valid Session id is needed'), { code: 'bot/invalid' })
        }
        await rt.load?.()
        const record = await rt.inspectCorruptSession?.(sessionId)
        return {
          sessionId,
          record: summarizeRecordForClient(record),
        }
      },
    },
  }
}
