// Host-side read-only detection, quarantine, and recovery guidance for corrupt DSH v4
// session logs (#2649, #2666).
//
// Strictly respects DSH's documented public APIs: resolves log paths via
// `ctx.sessionPersistence.stat(sessionId)` (falling back to DSH's own `(raw log: ...)`
// error annotation) and performs read-only fail-all inspection via `session-log-repair.js`.
// Never mutates, deletes, or overwrites DSH-owned session files or private caches.
import {
  extractRawLogPath,
  inspectSessionLogFile,
  isCorruptSessionError,
  summarizeViolations,
} from './session-log-repair.js'
import { serviceOf } from './services.js'

const GUIDANCE_MARKER = 'ds-bot repair-session'

function quotePath(filePath) {
  return `"${String(filePath).replaceAll('"', '\\"')}"`
}

function buildCommands(logPath) {
  if (typeof logPath !== 'string' || logPath.length === 0) {
    return {
      checkCommand: 'ds-bot repair-session --check <session.v4.jsonl.zstd>',
      recoveryCommand: 'ds-bot repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired',
    }
  }
  return {
    checkCommand: `ds-bot repair-session --check ${quotePath(logPath)}`,
    recoveryCommand: `ds-bot repair-session ${quotePath(logPath)} ${quotePath(`${logPath}.repaired`)}`,
  }
}

function buildGuidance({ logPath, status, repairable, violationSummary, checkCommand, recoveryCommand }) {
  const detail = violationSummary && violationSummary !== 'none' ? ` (${violationSummary})` : ''
  if (repairable) {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit DS Bot, keep a backup of ${logPath ?? 'the session log'}, and run: ${recoveryCommand} (or inspect all violations with: ${checkCommand}).`
  }
  if (status === 'unrepairable' || status === 'parse-error') {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Inspect all violations with: ${checkCommand}.`
  }
  return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Run ${checkCommand} or ${recoveryCommand} offline after quitting DS Bot.`
}

export function install(rt) {
  const { ctx } = rt
  const quarantined = new Map()
  const inFlight = new Map()
  let disposed = false

  ctx.effect?.(() => () => {
    disposed = true
    inFlight.clear()
    quarantined.clear()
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
        // Fall back to the path reported in DSH's own corruption error.
      }
    }
    return extractRawLogPath(error)
  }

  async function noteCorruptSession(sessionId, error) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return undefined
    const existing = inFlight.get(sessionId)
    if (existing !== undefined) return existing

    const run = (async () => {
      const prior = quarantined.get(sessionId)
      const logPath = await resolveLogPath(sessionId, error)
      let inspection
      if (typeof logPath === 'string' && logPath.length > 0) {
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
      }
      const violations = Array.isArray(inspection?.violations) ? inspection.violations : []
      const violationSummary = summarizeViolations(violations)
      const repairable = inspection?.status === 'repairable'
      const status = inspection?.status ?? 'unknown'
      const { checkCommand, recoveryCommand } = buildCommands(logPath)
      const guidance = buildGuidance({
        logPath,
        status,
        repairable,
        violationSummary,
        checkCommand,
        recoveryCommand,
      })
      const record = {
        sessionId,
        detectedAt: prior?.detectedAt ?? Date.now(),
        errorMessage: String(error?.message ?? error ?? 'Session log is corrupt'),
        ...(logPath === undefined ? {} : { logPath }),
        status,
        repairable,
        ...(inspection?.strategy === undefined ? {} : { strategy: inspection.strategy }),
        movedBlocks: inspection?.movedBlocks ?? 0,
        rehomedToolResults: inspection?.rehomedToolResults ?? 0,
        droppedOrphanToolResults: inspection?.droppedOrphanToolResults ?? 0,
        repairedUnresolvedToolCalls: inspection?.repairedUnresolvedToolCalls ?? 0,
        violations,
        violationSummary,
        checkCommand,
        recoveryCommand,
        guidance,
      }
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
      return record
    })()

    inFlight.set(sessionId, run)
    try {
      return await run
    } finally {
      if (inFlight.get(sessionId) === run) inFlight.delete(sessionId)
    }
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
    if (typeof sessionId === 'string' && sessionId !== '') quarantined.delete(sessionId)
  }

  Object.assign(rt, {
    isCorruptSessionError,
    noteCorruptSession,
    decorateCorruptSessionError,
    clearCorruptSession,
    corruptSessionOf: sessionId => quarantined.get(sessionId),
    corruptSessions: () => [...quarantined.values()],
  })
}
