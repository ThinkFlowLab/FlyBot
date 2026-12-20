import { randomUUID } from 'node:crypto'
import { isAbsolute, sep } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { cleanText } from './diagnostics.js'
import { REFERENCE_KIND, REPLY_KIND, VAULT_SHELL_TOOL } from './constants.js'
import {
  MANDATORY_EVIDENCE_KINDS,
  ReviewError,
  copyFor,
  isMandatoryApproval,
  isMandatoryApprovalTool,
  mandatoryManualReasonCode,
  reviewApproval,
  reviewContext,
  reviewError,
  reviewSessionIds,
  reverifyInspections,
  REVIEW_TIMEOUT_MS,
} from './approval-review.js'
import { isFileTool, resolveFileTargets } from './native-targets.js'
import { ESCALATION } from './extra-folders.js'
import { hostShutdownSignal } from './resume.js'

const OUTCOMES = { allow: 'allowed-once', reject: 'rejected' }
const TERMINAL_WORK_STATUSES = new Set(['done', 'failed', 'stopped'])
const FILE_ESCALATION_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const sessionOf = agent => agent?.session?.id ?? agent?.id
const keyOf = (agent, callId) => JSON.stringify([sessionOf(agent), callId])
const own = (table, key) => (table != null && typeof table === 'object' && Object.hasOwn(table, key) ? table[key] : undefined)
const nonEmptyId = value => (typeof value === 'string' && value !== '' ? value : undefined)

function isPrivacyCoordWaitMeta(meta) {
  if (!meta || typeof meta !== 'object') return false
  return meta.privacy === true
    || meta.kind === 'privacy'
    || meta.evidenceKind === 'privacy'
    || meta.category === 'privacy'
    || meta.evidence?.kind === 'privacy'
}

function isProtectedCoordWaitMeta(meta) {
  if (!meta || typeof meta !== 'object') return true
  if (meta.localHumanOnly === true || isPrivacyCoordWaitMeta(meta)) return true
  if (
    MANDATORY_EVIDENCE_KINDS.has(meta.evidenceKind)
    || MANDATORY_EVIDENCE_KINDS.has(meta.kind)
    || MANDATORY_EVIDENCE_KINDS.has(meta.category)
    || MANDATORY_EVIDENCE_KINDS.has(meta.evidence?.kind)
  ) {
    return true
  }
  if (isMandatoryApprovalTool(meta.tool) || isMandatoryApprovalTool(meta.evidence?.tool)) return true
  // Legacy pre-upgrade coordDb rows lack an explicit boolean `localHumanOnly` classification
  // and store truncated reasons that cannot reliably distinguish third-party browser/folder
  // tools; fail closed so unverified legacy rows are only answerable locally.
  if (typeof meta.localHumanOnly !== 'boolean') return true
  return false
}

function cleanDisplayReason(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const [lang, text] of Object.entries(raw)) {
    if (typeof lang === 'string' && lang.length <= 16 && typeof text === 'string' && text.trim() !== '') {
      out[lang] = text.slice(0, 500)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

async function nativeEvidence(ctx, exec) {
  const evidence = { kind: 'tool', tool: exec.name, arguments: JSON.parse(JSON.stringify(exec.arguments ?? {})) }
  if (!exec.agent?.session) return evidence
  if (isFileTool(exec.name)) {
    // File tools escalate when they reach outside the writable roots: the review
    // needs the real target paths and their workspace ownership, not the raw
    // argument the model typed. Targets that cannot be bound stay absent, which
    // the review treats as unknown instead of guessing.
    const targets = await resolveFileTargets(ctx, { name: exec.name, args: evidence.arguments, agent: exec.agent, signal: exec.signal }).catch(() => undefined)
    let sessionCwd
    try { sessionCwd = await ctx.get?.('workingDirectory')?.ensure?.(exec.agent, exec.signal) } catch { sessionCwd = undefined }
    const cwd = typeof sessionCwd === 'string' && isAbsolute(sessionCwd) ? sessionCwd : undefined
    return { ...evidence, ...(targets === undefined ? {} : { targets }), ...(cwd === undefined ? {} : { sessionCwd: cwd, cwd }) }
  }
  if (!['bash', 'pwsh', VAULT_SHELL_TOOL].includes(exec.name)) return evidence
  const directories = ctx.get?.('workingDirectory')
  const shell = ctx.get?.('shell')
  const fs = ctx.get?.('fs')
  if (!directories?.ensure || !shell?.resolve || !fs?.resolve || !fs?.processPath || !fs?.stat) return evidence
  const sessionCwd = await directories.ensure(exec.agent, exec.signal)
  if (typeof sessionCwd !== 'string' || !isAbsolute(sessionCwd)) return evidence
  const args = evidence.arguments
  if (args.workdir !== undefined && typeof args.workdir !== 'string') return evidence
  // Match the native tools' relative override, then let the execution backend resolve it.
  const workdir = args.workdir === undefined ? sessionCwd : isAbsolute(args.workdir) ? args.workdir : `${sessionCwd}${sep}${args.workdir}`
  const spec = shell.resolve({ command: args.command, workdir })
  if (typeof spec.workdir !== 'string' || !isAbsolute(spec.workdir)) return evidence
  const target = await fs.resolve(spec.workdir, { signal: exec.signal })
  if ((await fs.stat(target, exec.signal))?.type !== 'directory') return evidence
  const cwd = fs.processPath(target)
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return evidence
  const enriched = { ...evidence, sessionCwd, workdir: spec.workdir, cwd }
  // The admission shape carries its operand: bind the diagnostic target through
  // the host's own filesystem service, resolved exactly as the shell would from
  // the execution directory. The review never trusts the typed path — a
  // missing target or anything but a plain file or directory stays unbound,
  // and the shape of the result is what the drift re-check compares.
  try {
    const operand = extractDiagnosticOperand(args.command)
    if (operand !== undefined) {
      const resolved = await fs.resolve(isAbsolute(operand) ? operand : `${cwd}${sep}${operand}`, { signal: exec.signal })
      const info = await fs.stat(resolved, exec.signal)
      const processPath = fs.processPath(resolved)
      if (typeof processPath === 'string' && typeof info?.type === 'string') {
        enriched.diagnosticTarget = { path: processPath, type: info.type }
      }
    }
  } catch (error) {
    void error // unbound target: the review treats it as unknown
  }
  return enriched
}

// The single operand of an admitted read-only diagnostic, quoted the way the
// scanner strips it. Returns undefined when the command is not one of those
// forms — the target then simply stays unbound.
function extractDiagnosticOperand(command) {
  if (typeof command !== 'string') return undefined
  const match = command.match(/^\s*(?:get-item|test-path|get-content|resolve-path)(?:\s+-(?:literalpath|lit|l))?\s+(.+?)\s*$/i)
  if (!match) return undefined
  let operand = match[1]
  if ((operand.startsWith('"') && operand.endsWith('"')) || (operand.startsWith("'") && operand.endsWith("'"))) {
    operand = operand.slice(1, -1)
  }
  if (operand === '' || /[*?]/.test(operand)) return undefined
  return operand
}

export function install(rt) {
  const { ctx } = rt
  const pending = new Map()
  // Set while the plugin tears down: a shutdown leaves its approval waits open for the next start.
  let shuttingDown = false
  // Bounded in-process records of privacy and local-only approval IDs so post-settlement
  // lookups (e.g. scrubbing legacy IM `a:` cards or rejecting late external callbacks)
  // stay fail-closed even without coordDb.
  const recentPrivacyIds = new Set()
  const recentLocalOnlyIds = new Set()
  const rememberBoundedId = (set, id) => {
    if (set.size >= 256) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }
  const rememberPrivacyId = id => rememberBoundedId(recentPrivacyIds, id)
  const rememberLocalOnlyId = id => rememberBoundedId(recentLocalOnlyIds, id)
  const executions = new Map()
  const actionScope = new AsyncLocalStorage()
  const approvalListeners = new Set()
  const clean = text => cleanText(text, { redact: rt.redactSecrets }).slice(0, 1000)
  const writableCoordDb = () => (rt.coordDb && !rt.coordDb.readonly && !rt.coordDb.isClosed?.() ? rt.coordDb : null)
  const readableCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))

  const emit = (kind, data) => {
    for (const listener of approvalListeners) {
      try { listener(kind, data) } catch (error) { rt.warn('ds-bot: approval listener failed: %s', error) }
    }
  }
  // Notify Code Mode (and any host wait observer) when a direct-local approval pauses or
  // resumes without entering DSH's `approval/request` waterfall.
  const notifyLocalApprovalWait = (action, id, context) => {
    if (typeof ctx.emit !== 'function') return
    try {
      ctx.emit('ds-bot/local-approval-wait', { action, id, ...context })
    } catch (error) {
      rt.warn?.('ds-bot: local approval wait listener failed: %s', error)
    }
  }
  const view = ({ answer, cancelReview, toManual, isAborted, ownerSessionId, lineageSessionIds, prepareAlways, isActiveOwner: _isActiveOwner, archived: _archived, answering, coordWait: _coordWait, activityTurn: _activityTurn, privacy: _, localHumanOnly: _localHumanOnly, evidenceKind: _evidenceKind, ...entry }) => {
    const taskSessionId = rt.taskOwners?.has(entry.sessionId) ? entry.sessionId : ownerSessionId ?? entry.sessionId
    const liveTask = entry.taskId === undefined ? rt.taskOwners?.get(taskSessionId) : undefined
    const liveEntry = liveTask === undefined ? undefined : rt.taskBySession?.(taskSessionId)?.task
    const liveTitle = entry.taskTitle ?? liveEntry?.title
    const liveRoomId = entry.roomId === undefined ? (liveTask?.roomId ?? liveEntry?.roomId) : undefined
    return {
      ...entry,
      ...(ownerSessionId !== undefined && ownerSessionId !== entry.sessionId ? { ownerSessionId } : {}),
      ...(liveRoomId !== undefined ? { roomId: liveRoomId } : {}),
      ...(liveTask ? { taskId: liveTask.taskId, ...(liveTitle ? { taskTitle: liveTitle } : {}) } : {}),
      answerable: answer !== undefined,
    }
  }
  const changed = entry => emit('updated', view(entry))
  // Masks approval text by the owner's resolved Bot and room, not only its Session: a
  // retired or switching part (and its subagents) may no longer map to the group in the
  // vault's Session indexes, yet its reason and detail still belong to that room.
  const redactForOwner = (owner, value) => {
    if (value === undefined || value === null) return value
    if (typeof rt.redactGroupVaultScope === 'function') {
      return rt.redactGroupVaultScope({ sessionId: owner.ownerSessionId ?? owner.sessionId, botId: owner.botId, roomId: owner.roomId }, value)
    }
    return rt.redactGroupVault?.(owner.ownerSessionId ?? owner.sessionId, value) ?? value
  }

  // Resolve the active coordination-db work that owns this approval request.
  const coordWorkOf = (owner) => {
    const db = writableCoordDb()
    if (!db) return undefined
    try {
      if (owner.taskId !== undefined && owner.archived !== true) {
        const byTask = db.getWork(`task:${owner.taskId}`) ?? db.getWork(owner.taskId)
        if (byTask && !TERMINAL_WORK_STATUSES.has(byTask.status)) return byTask
      }
      for (const sid of [owner.sessionId, owner.ownerSessionId, ...(owner.lineageSessionIds ?? [])]) {
        if (!sid) continue
        const bySid = db.getWorkBySessionId(sid)
        if (!bySid || TERMINAL_WORK_STATUSES.has(bySid.status)) continue
        // A retired or switching segment gets no new turn from the scheduler, so only a Work
        // still running there owns this turn. A waiting or queued one left behind would take
        // a later desktop turn's approval, and its saved IM origin with it. The foreground
        // row does not follow its turns, so its status says nothing either way.
        if (owner.archived === true && bySid.status !== 'running' && bySid.kind !== 'foreground') continue
        return bySid
      }
      // Avoid attaching a retired/switching segment's wait to a newer active task, room, or
      // foreground work (which could yield it or pin a new foreground row to a retired id).
      if (owner.archived === true) return undefined
      if (owner.roomId !== undefined && owner.botId !== undefined) {
        const byAddr = db.getWorkByLogicalAddress(`room:${owner.roomId}:${owner.botId}`)
        if (byAddr && !TERMINAL_WORK_STATUSES.has(byAddr.status)) return byAddr
      }
      if (owner.botId !== undefined && owner.roomId === undefined && owner.taskId === undefined) {
        const fg = db.getForegroundWork(owner.botId)
          ?? db.ensureForegroundWork({ botId: owner.botId, sessionId: owner.ownerSessionId ?? owner.sessionId }).work
        if (fg && !TERMINAL_WORK_STATUSES.has(fg.status)) return fg
      }
    } catch { /* best-effort */ }
    return undefined
  }

  const openCoordWait = (entry, owner) => {
    const db = writableCoordDb()
    if (!db) return undefined
    const work = coordWorkOf(owner)
    if (!work) return undefined
    const waitId = `wt_appr_${entry.id}`
    try {
      db.addWait({
        waitId,
        workId: work.workId,
        kind: 'approval',
        targetId: `approval:${entry.id}`,
        required: true,
        meta: {
          approvalId: entry.id,
          tool: entry.tool,
          reason: entry.reason,
          sessionId: entry.sessionId,
          ownerSessionId: entry.ownerSessionId,
          ...(entry.botId !== undefined ? { botId: entry.botId } : {}),
          ...(entry.roomId !== undefined ? { roomId: entry.roomId } : {}),
          ...(entry.taskId !== undefined ? { taskId: entry.taskId, ...(entry.taskTitle ? { taskTitle: entry.taskTitle } : {}) } : {}),
          ...(owner.archived === true ? { archived: true } : {}),
          ...(entry.privacy === true ? { privacy: true } : {}),
          localHumanOnly: entry.localHumanOnly === true,
          ...(entry.evidenceKind !== undefined ? { evidenceKind: entry.evidenceKind } : {}),
          at: entry.at,
        },
      })
      return { waitId, workId: work.workId, botId: work.botId }
    } catch (error) {
      rt.warn?.('ds-bot: failed to record approval wait %s: %s', entry.id, error?.message ?? error)
      return undefined
    }
  }

  const settleCoordWait = (coordWait, entry, outcome, reviewed) => {
    const db = writableCoordDb()
    if (!db || !coordWait) return
    try {
      db.transaction(() => {
        const summary = `[Approval ${outcome}] ${entry.tool || 'tool'}${entry.reason ? `: ${entry.reason}` : ''}`
        const inboxMessage = outcome === 'cancelled'
          ? undefined
          : {
              kind: 'answer',
              senderAddress: reviewed ? 'approval-review' : 'user',
              dedupKey: `approval:${entry.id}`,
              bodyPreview: summary,
              payload: {
                approvalId: entry.id,
                tool: entry.tool,
                outcome,
                reviewed,
                role: 'approval',
                text: summary,
              },
            }
        // A live in-process approval (`pending.has(id)`) resumes the executing DSH tool
        // directly when its Promise resolves. Pass `wake: false` and mark ONLY this
        // single audit inbox row read (`ackInboxSeq`) so it never fires a duplicate
        // `kickScheduler` followup into the live session or touches concurrent unread rows.
        const res = db.resolveWait({
          waitId: coordWait.waitId,
          status: outcome === 'cancelled' ? 'cancelled' : 'resolved',
          resolution: { approvalId: entry.id, outcome, reviewed },
          inboxMessage,
          wake: false,
        })
        if (res?.message?.seq !== undefined) {
          db.ackInboxSeq(coordWait.workId, res.message.seq)
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: failed to settle approval wait %s: %s', entry.id, error?.message ?? error)
    }
  }

  // Queued user input is not a user/message until the pending tool yields.
  ctx.on('session/event', (session, event) => {
    const input = event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(message => ['user', REFERENCE_KIND, REPLY_KIND].includes(message.source?.kind))
    if (!input && event.type !== 'working-directory/change' && event.type !== 'workspace-root/change') return
    for (const entry of pending.values()) {
      if (reviewSessionIds(rt, entry).includes(session.id)) entry.cancelReview()
    }
  })

  // Capture immutable tool arguments before any pre-execute policy asks. Result
  // events release both successful and rejected calls, including PTC sub-calls.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const owner = await ownerOf(exec.agent, exec.signal)
    if (!owner) return next()
    if (enabled(owner)) {
      if (exec.callId !== undefined) {
        const key = keyOf(exec.agent, exec.callId)
        const readEvidence = () => nativeEvidence(ctx, exec)
        const evidence = await readEvidence().catch(() => ({ kind: 'tool', tool: exec.name }))
        executions.set(key, { evidence, readEvidence })
        if (executions.size > 1000) executions.delete(executions.keys().next().value)
      }
    } else if (owner.archived !== true && FILE_ESCALATION_TOOLS.has(exec.name) && exec.arguments?.sandbox_permissions !== undefined && exec.callId !== undefined) {
      // Capture only the file-tool arguments needed to evaluate "Always allow" extra-folder eligibility,
      // never touching workingDirectory.ensure when automatic review is off.
      const key = keyOf(exec.agent, exec.callId)
      const evidence = { kind: 'tool', tool: exec.name, arguments: JSON.parse(JSON.stringify(exec.arguments ?? {})) }
      executions.set(key, { evidence })
      if (executions.size > 1000) executions.delete(executions.keys().next().value)
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/result', exec => {
    executions.delete(keyOf(exec.agent, exec.callId))
    if (exec.name === 'ask_user_question') {
      for (const entry of pending.values()) if (reviewSessionIds(rt, entry).includes(sessionOf(exec.agent))) entry.cancelReview()
    }
  })

  // Only single-session local execution explicitly opting in via `allowFullAccess: true`
  // (or `approve_agent_action` external-CLI local prompts) may auto-allow under Full access.
  // Mandatory human-approval boundaries — privacy cross-Bot/team sharing, plugin_manager
  // writes, ungranted browser writes, persistent folder grants, and schedule_script — can
  // NEVER auto-allow under Full access, even if a caller passes an opt-in flag.
  const canAutoAllowFullAccess = (request, evidence, options) => {
    if (isMandatoryApproval(request, evidence)) return false
    if (options?.allowFullAccess === true) return true
    return evidence?.kind === 'external-agent' || request?.toolName === 'approve_agent_action'
  }

  // Register a DS Bot local pending approval card directly without invoking DSH's
  // `approval.request()` waterfall (which auto-rejects under `danger-full-access`
  // because DSH pairs the preset with `approval: 'never'`). Fails closed with
  // `'unavailable'` when shutting down, read-only, or when DS Bot does not own the
  // session (so no UI channel can render or answer the card).
  const requestLocalApproval = (request, explicit) => {
    if (request?.signal?.aborted) return Promise.resolve('cancelled')
    if (shuttingDown || rt.readOnly?.() !== undefined || request?.agent?.session === undefined) {
      return Promise.resolve('unavailable')
    }
    const owner = ownerNow(request.agent)
    if (owner === followParent || (!owner && rt.hasLoaded?.() === false)) {
      return ownerOf(request.agent, request.signal).then(resolved => (
        resolved
          ? handleRequest(request, undefined, resolved, explicit, { directLocal: true })
          : (request.signal?.aborted ? 'cancelled' : 'unavailable')
      ))
    }
    if (!owner) return Promise.resolve('unavailable')
    return Promise.resolve(handleRequest(request, undefined, owner, explicit, { directLocal: true }))
  }

  // Async-local evidence belongs to one request, even when a script makes several
  // concurrent requests with the same outer call id. The host API stays unchanged.
  // Under Full access (`danger-full-access`), DSH pairs the preset with `approval: 'never'`
  // (which auto-rejects every `approval.request()` before any answerer sees it):
  // - Single-session local execution (explicit allowlist) proceeds without prompting.
  // - Mandatory human-approval gates bypass DSH's auto-deny and register a direct DS Bot
  //   local pending approval card so the user can still explicitly approve or reject.
  const requestActionApproval = (request, evidence, options) => {
    if (request?.signal?.aborted) return Promise.resolve('cancelled')
    if (rt.isFullAccessSession?.(request?.agent)) {
      if (canAutoAllowFullAccess(request, evidence, options)) return Promise.resolve('allowed-once')
      return requestLocalApproval(request, evidence)
    }
    return actionScope.run(evidence, () => ctx.get('approval').request(request))
  }

  const waitForLoad = async (signal) => {
    if (rt.hasLoaded?.() !== false || typeof rt.load !== 'function' || signal?.aborted) return
    const loading = Promise.resolve().then(() => rt.load()).catch(error => {
      rt.warn?.('ds-bot: approval owner load failed: %s', error?.message ?? error)
    })
    if (!signal) {
      await loading
      return
    }
    let onAbort
    const aborted = new Promise(resolve => {
      onAbort = resolve
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([loading, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  const ownerAt = (sessionId, id, seen) => {
    const group = rt.groupOwners.get(id)
    const taskOwner = rt.taskOwners?.get(id)
    const liveBotId = group?.botId ?? taskOwner?.botId ?? rt.chatOwners.get(id)
    if (liveBotId !== undefined) {
      const task = taskOwner === undefined ? undefined : rt.taskBySession?.(id)?.task
      const taskTitle = task?.title
      const roomId = group ? group.roomId : (taskOwner?.roomId ?? task?.roomId)
      return {
        sessionId, ownerSessionId: id, lineageSessionIds: [...seen], botId: liveBotId,
        ...(roomId !== undefined ? { roomId } : {}),
        ...(taskOwner ? { taskId: taskOwner.taskId, ...(taskTitle ? { taskTitle } : {}) } : {}),
      }
    }
    const past = rt.pastOwners?.get(id)
    const switching = own(rt.state?.switching, id)
    // Pure room-relay parts carry `roomId` without `botId` and stay unowned here
    // (matching `roomOwners`), never binding to a Bot or an unrelated switching record.
    const fallback = nonEmptyId(past?.botId) !== undefined || nonEmptyId(past?.roomId) !== undefined ? past : switching
    const fallbackBotId = nonEmptyId(fallback?.botId)
    if (fallbackBotId !== undefined && (typeof rt.botOf !== 'function' || rt.botOf(fallbackBotId) !== undefined)) {
      const taskRecord = rt.taskBySession?.(id)
      const matchedTask = taskRecord?.bot?.id === fallbackBotId
        ? taskRecord.task
        : (rt.botOf?.(fallbackBotId)?.tasks ?? []).find(item => item?.sessionId === id || (item?.segments ?? []).some(seg => seg?.sessionId === id))
      const taskId = nonEmptyId(fallback?.taskId) ?? nonEmptyId(matchedTask?.id)
      const taskTitle = matchedTask?.title
      const roomId = nonEmptyId(fallback?.roomId) ?? nonEmptyId(matchedTask?.roomId)
      return {
        sessionId, ownerSessionId: id, lineageSessionIds: [...seen], botId: fallbackBotId, archived: true,
        ...(roomId !== undefined ? { roomId } : {}),
        ...(taskId !== undefined ? { taskId, ...(taskTitle ? { taskTitle } : {}) } : {}),
      }
    }
    const agentOwner = rt.agentOf?.(id)
    if (agentOwner === undefined) return undefined
    return { sessionId, ownerSessionId: id, lineageSessionIds: [...seen] }
  }

  // Re-checks that the original approval owner's session is still the live, active
  // owner of the exact same Bot / group / task scope (never rotated into pastOwners,
  // state.switching, or replaced by a newer segment).
  const isActiveOwner = (owner) => {
    if (!owner || owner.archived === true || owner.botId === undefined || owner.sessionId !== owner.ownerSessionId) {
      return false
    }
    const sid = owner.ownerSessionId
    if (typeof sid !== 'string' || sid === '') return false
    if (rt.pastOwners?.has(sid) === true || own(rt.state?.switching, sid) !== undefined) return false
    const current = ownerAt(owner.sessionId, sid, new Set([sid]))
    if (!current || current.archived === true) return false
    if (current.botId !== owner.botId || current.roomId !== owner.roomId || current.taskId !== owner.taskId) {
      return false
    }
    if (typeof rt.botOf === 'function' && rt.botOf(owner.botId) === undefined) return false
    if (owner.taskId !== undefined) {
      const liveTask = rt.taskOwners?.get(sid)
      if (!liveTask || liveTask.taskId !== owner.taskId || liveTask.botId !== owner.botId) return false
      if (owner.roomId !== undefined && rt.roomOf?.(owner.roomId) === undefined) return false
      return true
    }
    if (owner.roomId !== undefined) {
      const room = rt.roomOf?.(owner.roomId)
      if (room === undefined) return false
      const liveGroup = rt.groupOwners?.get(sid)
      if (!liveGroup || liveGroup.roomId !== owner.roomId || liveGroup.botId !== owner.botId) return false
      if (room.sessions !== undefined && room.sessions[owner.botId] !== undefined && room.sessions[owner.botId] !== sid) {
        return false
      }
      return true
    }
    if (rt.chatOwners?.get(sid) !== owner.botId) return false
    const currentChat = rt.chatOf?.(owner.botId)
    if (currentChat !== undefined && currentChat !== sid) return false
    return true
  }

  async function ownerOf(agent, signal) {
    const immediate = ownerNow(agent)
    if (immediate !== undefined && immediate !== followParent) return immediate
    if (rt.hasLoaded?.() === false) await waitForLoad(signal)
    if (signal?.aborted) return undefined
    const sessionId = sessionOf(agent)
    let id = sessionId
    let header = agent?.session?.header
    let hasHeader = true
    const seen = new Set()
    while (id !== undefined && seen.size < 16) {
      if (seen.has(id)) break
      seen.add(id)
      // Check ownership before resolving `id` so subagents of archived, unloaded, or
      // missing `pastOwners`/`state.switching` parents still bind to their Bot.
      const owner = ownerAt(sessionId, id, seen)
      if (owner) return owner
      if (!hasHeader) {
        if (typeof rt.readSessionHeader === 'function') {
          try { header = await rt.readSessionHeader(id) } catch { header = undefined }
          if (signal?.aborted) return undefined
          if (header?.id !== undefined && header.id !== id) break
        } else {
          let resolved
          try { resolved = await rt.resolveAgent?.(id) } catch { resolved = undefined }
          if (signal?.aborted) return undefined
          if (sessionOf(resolved) !== id) break
          header = resolved?.session?.header
        }
        hasHeader = true
      }
      const parent = header?.parentSession
      if (!parent || header?.origin !== 'subagent') break
      id = parent
      hasHeader = false
    }
    return undefined
  }

  // ownerOf only awaits while it walks a subagent's parent chain; a directly owned
  // Session resolves here, so the request's card exists before the listener returns.
  const followParent = {}
  const ownerNow = (agent) => {
    const id = sessionOf(agent)
    if (id === undefined) return undefined
    const owner = ownerAt(id, id, new Set([id]))
    if (owner) return owner
    const parent = agent.session?.header?.parentSession
    if (parent && agent.session.header.origin === 'subagent') return followParent
    return undefined
  }
  // Archived/switching segments are superseded by a newer part whose user restrictions
  // `reviewContext` would not inspect, so they route directly to manual approval.
  const enabled = owner => owner.botId !== undefined && owner.archived !== true && (rt.roomOf(owner.roomId)?.permission ?? rt.botOf(owner.botId)?.permission) === 'review'

  // Audit truth is single-writer: the in-memory decision settles first and the
  // record of it is written after. Once an outcome is final — a completed
  // automatic verdict, a manual fallback, a withdrawal — no later event may
  // rewrite it. Cancellation, a human answering first, or a late model reply
  // therefore cannot overwrite the terminal state the audit shows.
  async function record(entry, decision) {
    const vaultShell = entry.roomId !== undefined && entry.tool === VAULT_SHELL_TOOL
    const item = {
      id: entry.id, botId: entry.botId, ...(entry.roomId ? { roomId: entry.roomId } : {}),
      tool: entry.tool, at: Date.now(), outcome: decision.decision, reason: clean((vaultShell ? undefined : redactForOwner(entry, decision.reason)) ?? copyFor(decision.reasonCode)),
      ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
      ...(decision.riskLevel ? { riskLevel: decision.riskLevel } : {}),
      ...(decision.authorization ? { authorization: decision.authorization } : {}),
      ...(entry.review?.model ? { model: entry.review.model } : {}),
    }
    rt.state.approvalReviews = [...(rt.state.approvalReviews ?? []).filter(previous => previous.id !== item.id), item].slice(-100)
    await rt.save()
  }

  // Ahead of DSH's own answerer, which would hold a hidden Session's request unseen.
  ctx.on('approval/request', (request, next) => {
    const explicit = actionScope.getStore()
    const owner = ownerNow(request.agent)
    if (owner === followParent || (!owner && rt.hasLoaded?.() === false)) {
      return ownerOf(request.agent, request.signal).then(resolved => {
        if (!resolved && request.signal?.aborted) return 'cancelled'
        return handleRequest(request, next, resolved, explicit)
      })
    }
    return handleRequest(request, next, owner, explicit)
  }, { prepend: true })

  function handleRequest(request, next, owner, explicit, { directLocal = false } = {}) {
    if (!owner) return directLocal ? 'unavailable' : next()
    if (request.signal?.aborted) return 'cancelled'
    if (shuttingDown) return directLocal ? 'unavailable' : 'cancelled'
    if (directLocal && rt.readOnly?.() !== undefined) return 'unavailable'
    const captured = executions.get(keyOf(request.agent, request.callId))
    const execution = captured?.evidence.tool === request.toolName ? captured.evidence : undefined
    const nativeShell = ['bash', 'pwsh', VAULT_SHELL_TOOL].includes(request.toolName)
    // Privacy guards can ask before the shell itself; their payload still needs its execution scope.
    const evidence = explicit && nativeShell ? { ...explicit, execution } : explicit ?? execution
    // The drift re-check exists only where the capture kept its producer: the
    // "Always allow" capture carries bare arguments for eligibility evaluation
    // and is not review evidence.
    const validateEvidence = execution && typeof captured?.readEvidence === 'function' ? async () => {
      if (JSON.stringify(await captured.readEvidence()) !== JSON.stringify(execution)) throw reviewError('stale-evidence', 'The native execution directory or arguments changed')
    } : undefined
    const id = randomUUID()
    const original = request.signal
    const linked = new AbortController()
    const reviewer = new AbortController()
    const vaultShell = owner.roomId !== undefined && request.toolName === VAULT_SHELL_TOOL
    const sanitize = value => redactForOwner(owner, value)
    const displayReason = vaultShell ? undefined : cleanDisplayReason(sanitize(request.displayReason))
    const privacy = request.privacy === true || explicit?.kind === 'privacy'
    const localHumanOnly = directLocal || privacy || isMandatoryApproval(request, evidence)
    const evidenceKind = typeof evidence?.kind === 'string' && evidence.kind !== '' ? evidence.kind : undefined
    if (privacy) rememberPrivacyId(id)
    if (localHumanOnly) rememberLocalOnlyId(id)
    const callId = typeof request.callId === 'string' && request.callId !== '' ? request.callId : undefined
    const activityTurn = owner.sessionId === owner.ownerSessionId ? rt.live?.get(owner.sessionId)?.turn : undefined
    const callTurn = typeof activityTurn === 'number' && Number.isInteger(activityTurn) ? activityTurn : undefined
    const entry = {
      id, sessionId: owner.sessionId, ownerSessionId: owner.ownerSessionId, lineageSessionIds: owner.lineageSessionIds,
      activityTurn,
      ...(callId !== undefined ? { callId } : {}),
      ...(callTurn !== undefined ? { callTurn } : {}),
      ...(owner.botId !== undefined ? { botId: owner.botId } : {}),
      ...(owner.roomId ? { roomId: owner.roomId } : {}),
      ...(owner.taskId ? { taskId: owner.taskId, ...(owner.taskTitle ? { taskTitle: owner.taskTitle } : {}) } : {}),
      ...(owner.archived === true ? { archived: true } : {}),
      tool: String(request.toolName ?? ''), reason: vaultShell ? 'Run a vault command with approval.' : sanitize(String(request.reason ?? '')).slice(0, 500),
      ...(displayReason ? { displayReason } : {}),
      ...(privacy ? { privacy: true } : {}),
      ...(localHumanOnly ? { localHumanOnly: true } : {}),
      ...(evidenceKind !== undefined ? { evidenceKind } : {}),
      detail: vaultShell ? {} : sanitize(rt.callDetail?.(owner.sessionId, request.callId, owner.ownerSessionId)) ?? {}, at: Date.now(),
    }
    const reviewMode = !directLocal && enabled(owner)
    const automatic = reviewMode && !localHumanOnly
    const forcedManualReason = reviewMode && localHumanOnly ? mandatoryManualReasonCode(request, evidence) : undefined
    if (automatic) entry.review = { status: 'reviewing' }
    else if (forcedManualReason !== undefined) {
      entry.review = { status: 'manual', reason: copyFor(forcedManualReason), reasonCode: forcedManualReason }
    }
    return new Promise((resolve, reject) => {
      let manualStarted = false
      let timer
      const localWaitContext = directLocal
        ? {
            sessionId: owner.sessionId,
            ownerSessionId: owner.ownerSessionId,
            sessionIds: [...new Set([owner.sessionId, owner.ownerSessionId, ...(owner.lineageSessionIds ?? [])].filter(Boolean))],
            ...(callId !== undefined ? { callId } : {}),
            ...(original !== undefined ? { signal: original } : {}),
          }
        : undefined
      let localWaitPaused = false
      const pauseLocalWait = () => {
        if (!directLocal || localWaitPaused) return
        localWaitPaused = true
        notifyLocalApprovalWait('pause', id, localWaitContext)
      }
      const resumeLocalWait = () => {
        if (!localWaitPaused) return
        localWaitPaused = false
        notifyLocalApprovalWait('resume', id, localWaitContext)
      }
      // The terminal audit record for the automatic path. Decided in memory
      // exactly once, then persisted; the write cannot resurrect or rewrite
      // what a later cancellation or answer has already closed. Card and audit
      // share this one terminal state: whichever branch ends the automatic
      // review first owns both, and every later branch — a late model reply,
      // the abort the timer itself triggered, a cancellation — writes nothing.
      // Cancellation and invalidation are terminal states of the automatic
      // review itself, so they record exactly once like every other outcome;
      // a request that never entered automatic review records nothing.
      let auditWritten = false
      const auditFinal = decision => {
        if (!automatic || auditWritten) return
        auditWritten = true
        void record(entry, decision).catch(error => rt.warn('ds-bot: approval audit not saved: %s', error))
      }
      const settle = (outcome, reviewed = false) => {
        if (!pending.has(id)) return false
        pending.delete(id)
        clearTimeout(timer)
        original?.removeEventListener('abort', abort)
        reviewer.abort()
        linked.abort()
        if (request.signal === linked.signal) request.signal = original
        resumeLocalWait()
        // A host shutdown is not an answer: leaving the wait open is what lets the next start
        // tell the Bot it was waiting for this approval, instead of cancelling it on the way out.
        // The signal can reach us before the teardown does, so its reason counts as well.
        if (!shuttingDown && !hostShutdownSignal(request.signal?.reason)) settleCoordWait(entry.coordWait, entry, outcome, reviewed)
        const settledTaskId = entry.taskId ?? rt.taskOwners?.get(owner.sessionId)?.taskId ?? rt.taskOwners?.get(owner.ownerSessionId)?.taskId
        emit('settled', { id, outcome, ...(entry.roomId !== undefined ? { roomId: entry.roomId } : {}), ...(settledTaskId ? { taskId: settledTaskId } : {}) })
        return true
      }
      const complete = (outcome, reviewed = false) => {
        const didSettle = settle(outcome, reviewed)
        if (didSettle) resolve(outcome)
        return didSettle
      }
      // The original request itself ended — a shell kill, a session teardown or
      // the user cancelling. That lifecycle terminal state is audited as
      // `cancelled` exactly once, before the in-memory settlement closes.
      const cancelEntry = () => {
        if (!pending.has(id)) return
        auditFinal({ decision: 'cancelled', reasonCode: 'cancelled' })
        complete('cancelled')
      }
      const abort = cancelEntry
      const manual = reasonCode => {
        if (!pending.has(id) || manualStarted) return
        manualStarted = true
        clearTimeout(timer)
        // Card copy is host-controlled: keyed by the reason code, never the
        // model's rationale or internal error text.
        if (automatic) entry.review = { ...entry.review, status: 'manual', reason: copyFor(reasonCode), ...(typeof reasonCode === 'string' ? { reasonCode } : {}) }
        changed(entry)
        // Group sessions, background tasks, and archived/switching segments (plus their
        // subagents) run in hidden Sessions owned by DS Bot's cards (group member card,
        // task deck, inbox, or Bot tail), so they never race DSH's own card or close
        // with `unavailable` when a subagent has no downstream host answerer.
        // Live own-chat children still need the host path, since their Bot may have no
        // group approval controls.
        const yieldSession = owner.archived === true || owner.taskId === undefined || owner.roomId === undefined
          ? owner.ownerSessionId
          : rt.roomOf(owner.roomId)?.sessions?.[owner.botId] ?? owner.ownerSessionId
        rt.yieldRoomTurn?.(yieldSession)
        if (directLocal || owner.roomId !== undefined || owner.taskId !== undefined || owner.archived === true) return
        request.signal = linked.signal
        Promise.resolve().then(next).then(outcome => {
          if (outcome !== 'unavailable' || owner.ownerSessionId !== owner.sessionId) complete(outcome)
        }, error => { if (settle('cancelled')) reject(error) })
      }
      entry.answer = complete
      entry.cancel = cancelEntry
      // Invalidation — fresh user input or a mode change — supersedes the
      // review rather than cancelling the request: audited as superseded once,
      // and the in-flight review's failure still opens the manual card.
      entry.cancelReview = () => {
        if (!pending.has(id)) return
        auditFinal({ decision: 'superseded', reasonCode: 'superseded' })
        reviewer.abort()
      }
      entry.coordWait = openCoordWait(entry, owner)
      entry.toManual = () => {
        if (automatic && pending.has(id) && entry.review?.status === 'reviewing') {
          manual('superseded')
        }
      }
      entry.isAborted = () => original?.aborted === true
      pending.set(id, entry)
      original?.addEventListener('abort', abort, { once: true })
      pauseLocalWait()
      emit('open', view(entry))
      // "Always allow" is offered only for direct (non-subagent) Bot/group file-tool sandbox
      // escalations (`extraDirs`), where DS Bot has a visible, revocable folder-grant store and
      // matching auto-allow escalation handler. Browser write prompts stay one-time (preauthorization
      // lives in Browser settings); shell commands, privacy gates, private Bots, local agents,
      // classic sessions, and subagent child sessions stay strictly one-time.
      if (!directLocal
        && owner.botId !== undefined
        && owner.archived !== true
        && owner.sessionId === owner.ownerSessionId
        && !privacy
        && !explicit
        && !entry.alwaysAllow
        && FILE_ESCALATION_TOOLS.has(entry.tool)
        && entry.reason.startsWith(ESCALATION)
        && execution?.arguments
        && typeof rt.resolvableExtraDirs === 'function') {
        const grantSession = request.agent?.session
        const grantContext = rt.grantContextOf?.(grantSession, owner.botId)
        const grantStillValid = () => isActiveOwner(owner)
          && (typeof rt.sameGrantContext !== 'function' || (grantContext !== undefined && rt.sameGrantContext(grantContext, grantSession, owner.botId)))
        void rt.resolvableExtraDirs({
          session: grantSession,
          botId: owner.botId,
          roomId: owner.roomId,
          name: entry.tool,
          args: execution.arguments,
        }).then((dirs) => {
          if (!pending.has(id) || entry.answering || !Array.isArray(dirs) || dirs.length === 0) return
          if (!grantStillValid()) return
          const scopeRoom = owner.roomId ? rt.roomOf(owner.roomId) : undefined
          const groupScoped = scopeRoom?.workDir !== undefined
          const scope = groupScoped ? 'group' : 'bot'
          entry.alwaysAllow = {
            kind: 'extra-dir',
            dirs,
            scope,
            ...(groupScoped && scopeRoom?.name ? { scopeName: scopeRoom.name } : {}),
          }
          entry.isActiveOwner = grantStillValid
          entry.prepareAlways = () => rt.prepareGrantExtraDirs({
            botId: owner.botId,
            roomId: owner.roomId,
            dirs,
            scope,
            sessionId: owner.ownerSessionId,
            taskId: owner.taskId,
            session: grantSession,
            context: grantContext,
          })
          changed(entry)
        }).catch(() => {})
      }
      if (original?.aborted) { cancelEntry(); return }
      if (!automatic) return manual(forcedManualReason ?? 'policy-manual')
      const timeout = new Promise((_, fail) => {
        const interrupted = () => fail(reviewError('superseded', 'Automatic review was withdrawn'))
        reviewer.signal.addEventListener('abort', interrupted, { once: true })
        // Once the model wins the race, a stalled save no longer rejects it.
        // Open the card from the timer itself so persistence cannot block it.
        timer = setTimeout(() => {
          reviewer.abort()
          if (pending.has(id) && !manualStarted) {
            manual('timeout')
            auditFinal({ decision: 'manual', reasonCode: 'timeout' })
          }
        }, REVIEW_TIMEOUT_MS)
      })
      void Promise.race([reviewApproval(rt, {
        request, owner, evidence, validateEvidence, signal: reviewer.signal, localHumanOnly,
        onModel: model => { if (pending.has(id)) { entry.review.model = model; changed(entry) } },
      }), timeout]).then(async decision => {
        if (!pending.has(id) || entry.answering) return
        if (reviewer.signal.aborted || !enabled(owner)) throw reviewError('superseded', 'Automatic review was invalidated')
        if (decision.decision === 'manual') {
          manual(decision.reasonCode)
          auditFinal(decision)
          return
        }
        // A deterministic hard-floor refusal is final when it is produced:
        // later context or evidence drift cannot reopen it as a manual card.
        if (decision.hardFloor === true) {
          if (!pending.has(id) || entry.answering) return
          complete(OUTCOMES[decision.decision], true)
          auditFinal(decision)
          return
        }
        if (JSON.stringify(await reviewContext(rt, owner, reviewer.signal)) !== JSON.stringify(decision.context)) {
          throw reviewError('stale-context', 'The conversation changed while saving the review')
        }
        await validateEvidence?.()
        // The observations the verdict relied on must still hold at settlement;
        // the final re-verify and the settlement share this synchronous chain.
        await reverifyInspections(rt, decision.observations, reviewer.signal)
        if (!pending.has(id) || entry.answering) return
        if (reviewer.signal.aborted || !enabled(owner)) throw reviewError('superseded', 'Automatic review was invalidated')
        // The verdict settles in memory before its record is written: even a
        // save that hangs forever cannot un-decide it, and nothing written
        // later can overwrite this terminal outcome.
        complete(OUTCOMES[decision.decision], true)
        auditFinal(decision)
      }).catch(error => {
        if (!pending.has(id) || entry.answering) return
        // Every automatic failure opens the human card with its own reason: a
        // review that could not conclude is not a verdict on the action. The
        // card and the audit are idempotent on their own — a superseded audit
        // written by the invalidation itself must not suppress the manual card.
        const reasonCode = error instanceof ReviewError ? error.code : 'model-failed'
        manual(reasonCode)
        auditFinal({ decision: 'manual', reasonCode })
      }).finally(() => clearTimeout(timer))
    })
  }

  const readOnlyCoordApprovals = () => {
    if (rt.readOnly?.() === undefined) return []
    const db = readableCoordDb()
    if (!db) return []
    try {
      return db.listWaits({ kind: 'approval', status: 'open', limit: 200 }).map((wait) => {
        const meta = wait.meta ?? {}
        const id = meta.approvalId ?? (wait.targetId.startsWith('approval:') ? wait.targetId.slice(9) : wait.waitId)
        return {
          id,
          sessionId: meta.sessionId ?? '',
          ...(meta.botId !== undefined ? { botId: meta.botId } : {}),
          ...(meta.roomId !== undefined ? { roomId: meta.roomId } : {}),
          ...(meta.taskId !== undefined ? { taskId: meta.taskId, ...(meta.taskTitle ? { taskTitle: meta.taskTitle } : {}) } : {}),
          tool: String(meta.tool ?? ''),
          reason: String(meta.reason ?? ''),
          detail: {},
          at: meta.at ?? wait.createdAt,
          answerable: false,
        }
      })
    } catch {
      return []
    }
  }

  const approvalsView = () => {
    const live = [...pending.values()].map(view)
    if (rt.readOnly?.() === undefined) return live
    const seen = new Set(live.map(item => item.id))
    for (const item of readOnlyCoordApprovals()) {
      if (!seen.has(item.id)) live.push(item)
    }
    return live
  }
  const approvalById = id => pending.get(String(id ?? ''))
  rt.groupTurnApprovalIds = (sessionId, turn) => [...pending.values()]
    .filter(entry => entry.sessionId === sessionId && entry.activityTurn === turn && entry.answer && !entry.privacy)
    .map(entry => entry.id)
  const approvalReviewsView = () => rt.state.approvalReviews ?? []
  const waitsForApproval = (sessionId) => {
    if ([...pending.values()].some(entry => entry.sessionId === sessionId || entry.lineageSessionIds?.includes(sessionId))) return true
    if (rt.readOnly?.() !== undefined) {
      return readOnlyCoordApprovals().some(entry => entry.sessionId === sessionId || entry.lineageSessionIds?.includes(sessionId))
    }
    return false
  }
  const hasPendingApproval = sessionId => [...pending.values()].some(
    entry => entry.sessionId === sessionId
      || entry.ownerSessionId === sessionId
      || entry.lineageSessionIds?.includes(sessionId),
  )
  function answerApproval(id, choice, options) {
    const key = String(id ?? '')
    const channel = options?.channel
    if (channel !== undefined && channel !== 'local' && isLocalOnlyApproval(key)) {
      throw Object.assign(
        new Error(isPrivacyApproval(key)
          ? 'Privacy approvals must be completed on your computer or phone'
          : 'This approval must be completed on your computer or phone'),
        { code: 'bot/refused' },
      )
    }
    const entry = pending.get(key)
    if (entry?.answer) {
      if (choice === 'always') {
        if (!entry.alwaysAllow || typeof entry.prepareAlways !== 'function') {
          throw Object.assign(new Error('Always allow is not available for this request'), { code: 'bot/refused' })
        }
        if (entry.answering) throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
        if (typeof entry.isActiveOwner === 'function' && !entry.isActiveOwner()) {
          delete entry.alwaysAllow
          delete entry.prepareAlways
          changed(entry)
          throw Object.assign(new Error('Always allow is not available for this request'), { code: 'bot/refused' })
        }
        // Two-phase validate -> settle -> commit: reserve the approval and cancel automatic
        // review synchronously while keeping the tool blocked until Phase 1 validation succeeds.
        // If validation fails, release the reservation so the approval stays open and answerable.
        // Only once validation passes and the entry is still live and unaborted do we settle
        // `allowed-once` synchronously and commit the pre-validated grant.
        entry.cancelReview()
        if (entry.isAborted?.()) {
          entry.cancel()
          throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
        }
        entry.answering = true
        return (async () => {
          let prepared
          try {
            prepared = await entry.prepareAlways()
          } catch (error) {
            if (pending.has(key)) {
              entry.answering = false
              const ownerLost = typeof entry.isActiveOwner === 'function' && !entry.isActiveOwner()
              if (ownerLost) {
                delete entry.alwaysAllow
                delete entry.prepareAlways
              }
              if (entry.isAborted?.()) entry.cancel()
              else {
                entry.toManual?.()
                if (ownerLost) changed(entry)
              }
            }
            throw error
          }
          if (!pending.has(key) || entry.isAborted?.()) {
            if (pending.has(key)) entry.cancel()
            throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
          }
          const ownerStillActive = typeof entry.isActiveOwner !== 'function' || entry.isActiveOwner()
          if (!ownerStillActive || (typeof prepared?.verifySync === 'function' && !prepared.verifySync())) {
            entry.answering = false
            if (!ownerStillActive) {
              delete entry.alwaysAllow
              delete entry.prepareAlways
            }
            entry.toManual?.()
            if (!ownerStillActive) changed(entry)
            throw Object.assign(new Error('Always allow is not available for this request'), { code: 'bot/refused' })
          }
          const settled = entry.answer('allowed-once')
          if (!settled) {
            throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
          }
          return await prepared.commit()
        })()
      }
      if (!Object.hasOwn(OUTCOMES, choice)) throw Object.assign(new Error('Choose allow or reject'), { code: 'bot/invalid' })
      if (entry.answering) throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
      entry.answer(OUTCOMES[choice])
      return
    }
    if (!Object.hasOwn(OUTCOMES, choice)) {
      throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
    }
    // Recovery path: settle a persisted open approval wait in coordination.sqlite if present.
    const existingDb = readableCoordDb()
    const db = existingDb && !existingDb.readonly ? existingDb : null
    if (db) {
      try {
        const wait = db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${key}`, limit: 1 })[0]
        if (wait !== undefined) {
          const meta = wait.meta ?? {}
          if (channel !== undefined && channel !== 'local' && isProtectedCoordWaitMeta(meta)) {
            throw Object.assign(
              new Error(isPrivacyCoordWaitMeta(meta)
                ? 'Privacy approvals must be completed on your computer or phone'
                : 'This approval must be completed on your computer or phone'),
              { code: 'bot/refused' },
            )
          }
          const outcome = OUTCOMES[choice]
          const summary = `[Approval ${outcome}] ${meta.tool || 'tool'}${meta.reason ? `: ${meta.reason}` : ''}`
          const res = db.resolveWait({
            waitId: wait.waitId,
            status: 'resolved',
            resolution: { approvalId: key, outcome, reviewed: false },
            inboxMessage: {
              kind: 'answer',
              senderAddress: 'user',
              dedupKey: `approval:${key}`,
              bodyPreview: summary,
              payload: {
                approvalId: key,
                tool: meta.tool ?? '',
                outcome,
                reviewed: false,
                role: 'approval',
                text: summary,
              },
            },
          })
          if (res?.workWoken === true) {
            void Promise.resolve(rt.kickScheduler?.({ botId: meta.botId, workId: wait.workId })).catch(() => {})
          }
          emit('settled', { id: key, outcome, ...(meta.taskId ? { taskId: meta.taskId } : {}) })
          return
        }
      } catch (error) {
        if (error?.code === 'bot/refused') throw error
        /* fall through to stale */
      }
    }
    throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
  }
  const cancelApprovals = (sessionId, turnOrOptions) => {
    const turn = Number.isInteger(turnOrOptions) ? turnOrOptions : undefined
    const scopedIds = turnOrOptions?.approvalIds instanceof Set ? turnOrOptions.approvalIds : undefined
    if (scopedIds !== undefined && scopedIds.size === 0) return false
    let cancelled = false
    for (const [id, entry] of pending) {
      if (scopedIds !== undefined && !scopedIds.has(id)) continue
      if (!entry.lineageSessionIds.includes(sessionId)) continue
      if (turn !== undefined && (entry.sessionId !== sessionId || entry.activityTurn !== turn)) continue
      entry.cancel()
      cancelled = true
    }
    return cancelled
  }
  const cancelApprovalReviews = ({ botId, roomId } = {}) => {
    for (const entry of pending.values()) {
      if (roomId !== undefined ? entry.roomId === roomId && (botId === undefined || entry.botId === botId) : botId === undefined || (entry.botId === botId && entry.roomId === undefined)) entry.cancelReview()
    }
  }
  ctx.effect?.(() => () => {
    shuttingDown = true
    for (const entry of Array.from(pending.values())) entry.cancel?.()
    pending.clear()
    approvalListeners.clear()
    executions.clear()
    actionScope.disable()
  }, 'ds-bot: approval review')
  const onApproval = listener => { approvalListeners.add(listener); return () => approvalListeners.delete(listener) }
  const isPrivacyApproval = (id) => {
    const key = String(id ?? '')
    if (key === '') return false
    if (pending.get(key)?.privacy === true || recentPrivacyIds.has(key)) return true
    const db = readableCoordDb()
    if (!db) return false
    try {
      // Check all wait statuses (open, resolved, cancelled) so legacy IM `a:` cards
      // settled on desktop or before upgrade are still recognized and scrubbed.
      const wait = db.listWaits({ kind: 'approval', targetId: `approval:${key}`, limit: 1 })[0]
      return isPrivacyCoordWaitMeta(wait?.meta)
    } catch {
      return false
    }
  }
  const isLocalOnlyApproval = (id) => {
    const key = String(id ?? '')
    if (key === '') return false
    if (isPrivacyApproval(key)) return true
    if (pending.get(key)?.localHumanOnly === true || recentLocalOnlyIds.has(key)) return true
    const db = readableCoordDb()
    if (!db) return false
    try {
      const wait = db.listWaits({ kind: 'approval', targetId: `approval:${key}`, limit: 1 })[0]
      return wait !== undefined && isProtectedCoordWaitMeta(wait.meta)
    } catch {
      return false
    }
  }
  Object.assign(rt, { approvalsView, approvalById, approvalReviewsView, waitsForApproval, hasPendingApproval, answerApproval, cancelApprovals, cancelApprovalReviews, onApproval, requestActionApproval, isPrivacyApproval, isLocalOnlyApproval })
}
