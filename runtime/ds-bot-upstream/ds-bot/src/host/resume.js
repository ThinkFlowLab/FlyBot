// Startup recovery & one-time legacy state migration backed by `coordination.sqlite` and DSH D2.
//
// Replaces the legacy `inflight.json` dual-file persistence and backward event-log guessing.
// Holds `state.lock` (RW) before running migration or reconciliation; read-only windows never
// write to SQLite and never kick the scheduler.
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { HISTORY_SCAN_PAGES, HISTORY_TIMEOUT_MS, isWorkTool, SOURCE_KIND, STEER_CUT } from './constants.js'
import { secretWaitTargetOf } from './coordination-db.js'
import { textOf } from './text.js'
import { isActiveTask } from './threads.js'
import { terminalWorkResultText } from './work-result.js'

export const RESUME_DELAY_MS = 3000
const STARTUP_DELIVERY_CONCURRENCY = 3
const STARTUP_EARLY_DISPATCH_CONCURRENCY = 2

async function runBounded(items, concurrency, worker, onError) {
  if (items.length === 0) return
  const limit = Math.max(1, Math.min(items.length, Math.floor(Number(concurrency) || 1)))
  let next = 0
  const runners = Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      try {
        await worker(items[index], index)
      } catch (error) {
        onError?.(error, items[index], index)
      }
    }
  })
  await Promise.all(runners)
}

export const resumeText = record => [
  'DeepSeek Harness restarted while you were working on this, so your last turn stopped before it finished.',
  record?.approval ? `You were waiting for the user's approval to run ${record.approval.tool || 'a tool'}${record.approval.reason ? ` (${record.approval.reason})` : ''}; that request is gone, so ask again if you still need it.` : '',
  'Check what is already done (files, commands, messages) before you repeat anything, then finish the task and give your reply.',
].filter(Boolean).join(' ')

const isHostInterrupted = status => status.status === 'aborted'
  && (status.turnEndKind === 'interrupted' || status.cancelCause === 'interrupted' || status.cancelCause === 'disposed')

// What an orphan approval wait was asking for, as the continuation names it: the tool, the reason
// the user was shown, and which Session it belonged to. A wait without a tool says nothing useful,
// so it is skipped; a privacy approval keeps its reason out of the model's context, the same way
// its audit entry does. The reason is collapsed and redacted BEFORE it is shortened: a secret that
// straddles the cut would otherwise never match.
export const approvalOfWait = (wait, redact = value => value) => {
  const tool = typeof wait?.meta?.tool === 'string' ? wait.meta.tool.trim() : ''
  if (tool === '') return undefined
  const privacy = wait?.meta?.privacy === true
  const raw = !privacy && typeof wait?.meta?.reason === 'string' ? wait.meta.reason.replace(/\s+/g, ' ').trim() : ''
  const safe = raw === '' ? '' : redact(raw)
  const reason = safe === '' ? '' : safe.slice(0, 200)
  // A subagent's approval belongs to the Session that owns it: that is the one a restart resumes,
  // and the work id outlives the child. Both keys are written when the wait is opened.
  const owner = typeof wait?.meta?.ownerSessionId === 'string' && wait.meta.ownerSessionId !== '' ? wait.meta.ownerSessionId : undefined
  const asked = typeof wait?.meta?.sessionId === 'string' && wait.meta.sessionId !== '' ? wait.meta.sessionId : undefined
  const sessionId = owner ?? asked
  return { tool, ...(reason === '' ? {} : { reason }), ...(sessionId === undefined ? {} : { sessionId }) }
}

// The approvals one work lost, as a single line: a turn can wait on several at once, and a work's
// fixed id outlives the Session that asked, so a record only counts for the Session being resumed.
export const orphanApprovalFor = (records, sessionId) => {
  const kept = (records ?? []).filter(item => item?.sessionId === undefined || sessionId === undefined || item.sessionId === sessionId)
  if (kept.length === 0) return undefined
  const tools = [...new Set(kept.map(item => item.tool))]
  const reason = kept.find(item => item.reason !== undefined)?.reason
  return { tool: tools.join(', '), ...(reason === undefined ? {} : { reason }) }
}

// A work that was waiting on an approval when the host stopped gets one more sentence: the
// request is gone, so the Bot asks again instead of guessing it was answered.
export const continuationFor = approval => ({ role: 'resume', text: resumeText({ approval }), source: { resumed: true } })

// The shapes a host shutdown reaches an approval with: DSH cancels an agent with
// `{ kind: 'disposed' }`, and a nested abort carries that kind one level down. `interrupted` is
// deliberately absent — it only appears on session-repair `turn/end` reasons, never on the signal
// an approval sees (see `shutdownReason` for the turn/end side).
export const hostShutdownSignal = reason => reason?.kind === 'disposed'
  || (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')
const isResumeContinuation = source => source?.kind === SOURCE_KIND && source.role === 'resume' && source.resumed === true
const isForegroundInput = source => source?.kind === 'user' || isResumeContinuation(source)
const shutdownReason = reason => reason?.kind === 'interrupted'
  || (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')

// Pure session-event helpers retained for diagnostics and unit tests.
export function turnsOf(events) {
  const turns = []
  let current
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data?.turn, took: [], messages: {}, messageSeqs: {}, texts: [], toolCount: 0, reason: undefined, end: undefined }
      turns.push(current)
      continue
    }
    if (current === undefined) continue
    if (event.type === 'step/start') {
      current.stepFrom = current.texts.length
      continue
    }
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      if (isWorkTool(String(event.data?.name ?? ''))) current.toolCount += 1
      continue
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.exchangeId !== undefined) {
        current.took.push(source)
        current.messages[source.exchangeId] = { content: event.data?.content }
        if (event.seq !== undefined) current.messageSeqs[source.exchangeId] = event.seq
      }
      if (Array.isArray(source?.joined)) {
        for (const item of source.joined) {
          const info = item?.info
          if (info?.exchangeId === undefined) continue
          current.took.push(info)
          if (current.messages[info.exchangeId] === undefined) {
            current.messages[info.exchangeId] = { text: typeof item.text === 'string' ? item.text : '' }
          }
          if (event.seq !== undefined && current.messageSeqs[info.exchangeId] === undefined) {
            current.messageSeqs[info.exchangeId] = event.seq
          }
        }
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') current.texts.push(text)
      continue
    }
    if (event.type === 'turn/end') {
      current.reason = event.data?.reason
      current.end = event.seq
    }
  }
  return turns
}

const isSteerCutTurn = turn => turn?.reason?.kind === 'aborted'
  && turn.reason.reason?.kind === 'hook'
  && turn.reason.reason?.reason === STEER_CUT

function chainSteerCuts(turns, startAt) {
  let found = turns[startAt]
  let next = startAt + 1
  const finished = turn => turn.texts.slice(0, turn.stepFrom ?? turn.texts.length)
  while (isSteerCutTurn(found) && next < turns.length) {
    const follow = turns[next]
    const kept = finished(found)
    found = {
      ...follow,
      took: [...found.took, ...follow.took],
      messages: { ...found.messages, ...follow.messages },
      messageSeqs: { ...found.messageSeqs, ...follow.messageSeqs },
      texts: [...kept, ...follow.texts],
      toolCount: (found.toolCount ?? 0) + (follow.toolCount ?? 0),
      stepFrom: kept.length + (follow.stepFrom ?? follow.texts.length),
    }
    next += 1
  }
  return isSteerCutTurn(found) ? { ...found, texts: finished(found), reason: undefined } : found
}

export function turnOf(events, exchangeId) {
  const turns = turnsOf(events)
  for (let at = turns.length - 1; at >= 0; at -= 1) {
    if (!turns[at].took.some(source => source.exchangeId === exchangeId)) continue
    return chainSteerCuts(turns, at)
  }
  return undefined
}

export function answeredIn(events, exchangeId) {
  return events.some(event => event.type === 'user/message' && event.data?.source?.replyTo === exchangeId)
}

const readJsonSafe = (filePath) => {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

export function install(rt) {
  const { home } = rt
  const inflightPath = join(home, 'inflight.json')
  const apiRunsPath = join(home, 'api-runs.json')
  /** @type {{ promise: Promise<void>, skipped: boolean } | null} */
  let adopting = null
  let startupRecovery = null
  let migratedLegacy = false
  let disposed = false
  rt.ctx?.effect?.(() => () => { disposed = true }, 'ds-bot: resume lifecycle')

  // DSH 0.3.0 ships an optional `@deepseek-ai/dsh-session-auto-resume` bundle that
  // watches every non-subagent session. DS Bot owns startup resumption for all Bot
  // and group sessions, so dismiss any undecided or settled team session IDs surfaced
  // by `sessionAutoResume` to prevent duplicate recovery cards when users enable that
  // bundle. Never pass `queued` items to `decide()`: upstream ignores `queued` in
  // `dismiss` while republishing a fresh view, which would spin the watcher forever.
  rt.ctx?.inject?.(['sessionAutoResume'], (scope) => {
    const autoResume = scope.sessionAutoResume
    if (typeof autoResume?.watch !== 'function' || typeof autoResume?.decide !== 'function') return
    scope.effect(() => {
      const ac = new AbortController()
      const attempted = new Map()
      void (async () => {
        try {
          for await (const view of autoResume.watch(ac.signal)) {
            if (disposed || ac.signal.aborted) break
            const items = Array.isArray(view?.items) ? view.items : []
            const present = new Set()
            const teamIds = []
            for (const item of items) {
              const status = item?.status
              if (status !== 'awaiting-decision' && status !== 'resumed' && status !== 'failed') continue
              const sid = item.sessionId
              if (typeof sid !== 'string' || sid === '') continue
              if (rt.isBotSession?.(sid) !== true && rt.isTeamSession?.(sid) !== true) continue
              present.add(sid)
              if (attempted.get(sid) === status) continue
              attempted.set(sid, status)
              teamIds.push(sid)
            }
            for (const sid of attempted.keys()) {
              if (!present.has(sid)) attempted.delete(sid)
            }
            if (teamIds.length > 0) {
              try { autoResume.decide({ resume: [], dismiss: teamIds }) } catch {}
            }
          }
        } catch {
          // Stream ends on abort or service reload.
        }
      })()
      return () => { ac.abort() }
    }, 'ds-bot: dismiss team sessions from dsh-session-auto-resume')
  })

  // An "empty work shell" is a work row that carries nothing: no goal, no inbox content
  // (real delegations always land their initial request in the child's inbox inside the
  // same transaction that creates the work), no open child calls, and no active background
  // task. Legacy Bot-to-Bot exchanges (pre-SQLite) left such shells behind keyed by
  // exchangeId, and migration can import them. Restart recovery must never treat one as
  // unfinished work: requeueing it would dispatch a contentless ghost "(continue work)"
  // turn, and settling it loudly would spam the caller with a meaningless restart notice.
  // Whatever was truly delivered to the target Session still returns through the normal
  // late-answer path, so dropping the shell silently loses nothing.
  // Shell classification has two layers:
  //
  // `baseShellEvidence` carries every unconditional guard: user-visible state (title,
  // work reference, pause detail, recovered content), proof bytes once moved (delivery
  // keys, turns, consumed or delivered rows, started timestamp, any delivery attempt),
  // inbox content, legacy undelivered replies, live bot-task references, and every kind
  // of wait that is not caller-side bookkeeping (a question or approval it asked, a
  // secret it waits for, an ask directed at it). A work failing any of these is REAL.
  //
  // Chain guards are the second layer, and they are relational: a child of a
  // non-foreground parent is a delegation stage and never bare bookkeeping — UNLESS the
  // parent is itself nothing but a shell. That recursion cannot be resolved one work at
  // a time (an outer shell's wait on its inner shell protects the inner one while the
  // inner one's open call protects the outer one: a cyclic deadlock of evidence), so the
  // sweep classifies the whole active work set as a fixed point instead: candidates
  // start as every base-empty work, and any candidate chained to REAL work is promoted
  // out until nothing moves.
  const baseShellEvidence = (coordDb, work) => {
    if (work === undefined || work === null) return false
    if (work.kind === 'foreground') return false
    if (work.roomId !== undefined && work.roomId !== null) return false
    if (work.originKind === 'group' || work.originKind === 'request_dedup' || work.originKind === 'api') return false
    if (work.apiRunId !== undefined && work.apiRunId !== null) return false
    // Paused and verification-needed works are user-visible recovery state: they carry
    // their meaning in `pauseDetail`, never in inbox rows, so they are never shells.
    if (work.status === 'paused' || work.status === 'needs_verification') return false
    // A work whose target Bot or room is gone can never be recovered or redelivered:
    // it is abandoned visibly through `reconcileLostWorks` like any real delegation,
    // so only shells whose target still exists are ever dropped silently.
    if (typeof work.botId === 'string' && work.botId !== '' && rt.botOf?.(work.botId) === undefined) return false
    if (typeof work.title === 'string' && work.title.trim() !== '') return false
    // Recovered legacy results are content, so a work carrying them is never empty.
    if (Array.isArray(work.meta?.legacyResults) && work.meta.legacyResults.length > 0) return false
    // A v1 work recorded mid-delegation (it had handed part of itself on) is never bare
    // bookkeeping: its meaning lives in the chain below it, which v1 stored structurally.
    if (Array.isArray(work.meta?.legacyOpenChildren) && work.meta.legacyOpenChildren.length > 0) return false
    // A work a user-started task directly waits on is a durable, user-visible commitment:
    // dropping it silently would leave the task hanging or misreport what it asked for.
    if (typeof work.parentWorkId === 'string' && work.parentWorkId.startsWith('task:')) return false
    // A user-facing work reference or any attempted delivery is durable bookkeeping the
    // caller may quote back; contentless rows never carry either.
    if (typeof work.workRef === 'string' && work.workRef !== '') return false
    if ((work.deliveryAttempt ?? 0) > 0) return false
    // Any evidence a delivery was started or content was consumed means real bytes once
    // moved: inbox rows may have been compacted away since, so such a work is never a shell.
    if (typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') return false
    if (Number.isInteger(work.activeTurn)) return false
    if ((work.lastDeliveredSeq ?? 0) > 0 || (work.lastConsumedSeq ?? 0) > 0) return false
    if (work.startedAt !== undefined && work.startedAt !== null) return false
    try {
      if (coordDb.listInbox(work.workId, { limit: 1 }).length > 0) return false
      // An open ask directed AT this work is live engagement from its caller: the asker
      // awaits an answer only this work can give, so it is never empty.
      if (coordDb.listWaits({ targetWorkId: work.workId, kind: 'ask', status: 'open', limit: 1 }).length > 0) return false
      // Every non-call wait of its own (an ask it asked, a question, an approval, a secret)
      // is genuine engagement; call waits are caller-side bookkeeping decided relationally.
      // The scan is unbounded: a truncated window can leave an open question or approval
      // beyond the cutoff invisible, dropping live engagement as if it were a bare shell.
      if (coordDb.listWaits({ workId: work.workId, status: 'open', limit: null }).some(wait => wait.kind !== 'call')) return false
    } catch {
      return false
    }
    // A migrated legacy exchange whose reply was written but never delivered is real work
    // in flight: its bytes exist in the pair ledger and still go out through the late-answer
    // path, so its bookkeeping row is never bare.
    const legacyId = work.meta?.migratedFrom === 'state.works' ? work.meta?.legacyWorkId : undefined
    if (typeof legacyId === 'string' && legacyId !== '') {
      try {
        const caller = coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]?.callerBotId
        if (typeof caller === 'string' && caller !== '' && rt.undeliveredReplyOf?.(work.botId, caller, legacyId) !== undefined) return false
      } catch {
        return false
      }
    }
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      for (const task of bot?.tasks ?? []) {
        if (!isActiveTask(task)) continue
        if (task.workId === work.workId) return false
        if (task.exchangeId !== undefined && task.exchangeId === work.workId) return false
        if (typeof task.id === 'string' && task.id !== ''
          && (work.workId === `task:${task.id}` || work.logicalAddress === `task:${task.id}`)) return false
      }
    }
    return true
  }

  // Single-work conservative check for the interrupted-work loop: chain protection is
  // unconditional here (any non-foreground caller or open child involvement protects),
  // because the sweep has already collapsed nested bookkeeping chains as a fixed point.
  const emptyWorkShell = (coordDb, work) => {
    if (!baseShellEvidence(coordDb, work)) return false
    try {
      if (coordDb.listCalls({ parentWorkId: work.workId, status: 'open', limit: 1 }).length > 0) return false
      if (coordDb.listWaits({ workId: work.workId, status: 'open', limit: 1 }).length > 0) return false
      if (typeof work.parentWorkId === 'string' && work.parentWorkId !== '' && !work.parentWorkId.startsWith('fg:')) return false
      for (const call of coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: 2 })) {
        const parent = coordDb.getWork(call.parentWorkId)
        if (parent !== undefined && parent.kind !== 'foreground') return false
      }
    } catch {
      return false
    }
    return true
  }

  // Fixed-point classification of every empty shell in the active work set. Candidates
  // are the base-empty works; a candidate is promoted back to REAL while any of these
  // holds: its non-foreground parent is real (a delegation stage), a non-foreground
  // caller waiting on it is real, its own call wait targets a real child, or one of its
  // open child calls reaches a real child. Shells chained only to other shells stay
  // candidates and collapse together bottom-up.
  const collectEmptyShells = (coordDb) => {
    // Chain classification is a global fixed point, so it must see EVERY live work: a
    // truncated window treats a real child beyond the cutoff as nonexistent and drops
    // the live delegation stage above it. `limit: null` loads all non-terminal rows.
    const works = coordDb.listWorks({ activeOnly: true, limit: null })
    const byId = new Map(works.map(work => [work.workId, work]))
    const candidates = new Set()
    for (const work of works) {
      try {
        if (baseShellEvidence(coordDb, work)) candidates.add(work.workId)
      } catch { /* a work the check cannot read is never a shell */ }
    }
    const real = workId => {
      if (workId === undefined || workId === null || workId === '') return false
      // A terminal or unknown work protects nothing: the chain over it is already closed.
      // Everything else live that is not itself a bare candidate counts as real — including
      // the migration's v1 delegation rows, whose `waiting` state IS their content: the
      // chain tie always breaks toward keeping a live delegation, never toward collapsing
      // one into silence.
      return byId.has(workId) && !candidates.has(workId)
    }
    let moved = true
    while (moved) {
      moved = false
      for (const workId of [...candidates]) {
        const work = byId.get(workId)
        if (work === undefined) { candidates.delete(workId); continue }
        let protective = false
        try {
          // A work interrupted in any way is evidence of life down-chain: a candidate
          // waiting on it is watching real bytes move, so it is never bare bookkeeping.
          const liveChild = targetId => {
            if (targetId === undefined || targetId === null) return false
            const target = byId.get(targetId)
            if (target === undefined) return false
            if (!candidates.has(targetId)) return true
            // A candidate child counts as life only while it is genuinely in flight:
            // `running` means bytes are moving right now. An evidence-less `queued`
            // candidate is NOT in flight — a real queued delegation carries its initial
            // request in the inbox, so a queued candidate is by construction a contentless
            // shell whose turn would be a ghost, and counting it as life would keep the
            // whole chain of empty shells alive and let the scheduler claim it.
            return target.status === 'running'
          }
          // A non-foreground delegation parent that is itself real.
          if (typeof work.parentWorkId === 'string' && work.parentWorkId !== '' && !work.parentWorkId.startsWith('fg:') && real(work.parentWorkId)) {
            protective = true
          }
          if (!protective) {
            // Every edge is loaded unbounded: a real caller or child hiding beyond an
            // arbitrary row cutoff must never make a live delegation look bare.
            for (const call of coordDb.listCalls({ childWorkId: workId, status: 'open', limit: null })) {
              const caller = byId.get(call.parentWorkId) ?? coordDb.getWork(call.parentWorkId)
              if (caller !== undefined && caller.kind !== 'foreground' && real(caller.workId)) { protective = true; break }
            }
          }
          // Own call waits or child calls reaching live works are genuine delegations.
          if (!protective) {
            for (const wait of coordDb.listWaits({ workId, kind: 'call', status: 'open', limit: null })) {
              if (liveChild(wait.targetWorkId)) { protective = true; break }
            }
          }
          if (!protective) {
            for (const call of coordDb.listCalls({ parentWorkId: workId, status: 'open', limit: null })) {
              if (liveChild(call.childWorkId)) { protective = true; break }
            }
          }
        } catch {
          protective = true
        }
        if (protective) {
          candidates.delete(workId)
          moved = true
        }
      }
    }
    return candidates
  }

  // Repair one caller a dropped shell hung under: the silent settle closes the caller's
  // call wait without waking anyone, so a caller left in `waiting` with nothing left to
  // wait for is un-starved here — requeued when real content (e.g. a sibling child that
  // finished) already landed unread in its inbox, requeued so it can finish and report
  // upstream when it is itself a delegation, or yielded back to `idle` when a foreground
  // work truly has nothing pending. A foreground work must never ghost-dispatch over a
  // shell that carried nothing, and nothing may sit in `waiting` with zero open waits.
  // The repair must NEVER swallow its own failure: `dropEmptyShell` runs the settle and
  // this repair in ONE SQLite transaction, so a repair error must propagate and roll the
  // whole drop back atomically. Swallowing it once committed the child as `stopped` while
  // its caller stayed `waiting` with zero open waits — a silent permanent deadlock.
  const unstarveCaller = (coordDb, workId) => {
    coordDb.unstarveWaitingWork(workId, { reason: 'empty_shell_dropped' })
  }

  // Silently retire one empty shell: the call closes without waking or notifying anyone,
  // exactly as if the never-received exchange had never been tracked. The settle, the
  // caller reads and the un-starving of every affected caller commit in ONE SQLite
  // transaction: a crash between two separate commits once left a caller in `waiting`
  // with zero open required waits and nothing ever requeued it. Whatever still slipped
  // past a crash before this fix existed is healed by the startup invariant sweep.
  const dropEmptyShell = (coordDb, work) => {
    try {
      return coordDb.transaction(() => {
        // The callers are read BEFORE the settle closes the calls and their waits.
        const callerIds = new Set(coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: null }).map(call => call.parentWorkId).filter(Boolean))
        const res = coordDb.settleWork({
          workId: work.workId,
          outcome: 'stopped',
          force: true,
          notifyParents: false,
          summary: '',
          error: { code: 'coordination/empty_shell', message: 'Empty work shell dropped silently on restart' },
        })
        const droppedNow = res?.settled === true
        if (droppedNow) {
          for (const callerId of callerIds) unstarveCaller(coordDb, callerId)
        }
        return droppedNow
      })
    } catch (error) {
      rt.warn?.('ds-bot: dropping empty work shell %s failed: %s', work.workId, error?.message ?? error)
      return false
    }
  }

  // Replay one undelivered legacy reply the ledger holds for a migrated delegation: the
  // v1 writer crashed after writing the reply bytes but before delivering them, so on
  // restart the child work is still `waiting` on nothing, its call is open and the
  // caller's inbox is empty — and no new turn-end will ever fire the late-answer path.
  // Settling the child as done with the reply text is the coordDb-native delivery: the
  // call closes atomically, the reply lands in the caller's inbox as its result and the
  // caller is requeued to consume it. The ledger then gets its `delivered` mark so the
  // replay never repeats and the pair view agrees with what the caller actually saw.
  const replayUndeliveredLegacyReplies = async (coordDb) => {
    let replayed = 0
    if (typeof rt.undeliveredReplyOf !== 'function') return 0
    // The scan covers every migrated work, including terminal ones: a host that settled
    // the delegation in SQLite and THEN crashed before `markReplyDelivered` wrote its
    // ledger confirmation leaves the reply unconfirmed forever, since the active-only
    // scan never looks at already-done works again. Such entries are reconciled here —
    // the delegation can never produce or re-send anything anymore, so the ledger gets
    // its missing delivered mark instead of disagreeing with reality on every boot.
    for (const work of coordDb.listWorks({ limit: null })) {
      if (work.meta?.migratedFrom !== 'state.works') continue
      const legacyId = work.meta?.legacyWorkId
      if (typeof legacyId !== 'string' || legacyId === '') continue
      const isTerminal = id => ['done', 'failed', 'stopped'].includes(coordDb.getWork(id)?.status)
      if (isTerminal(work.workId)) {
        // Only a `done` work can have delivered a legacy reply; cancelled (`stopped`) or
        // `failed` delegations must never falsely mark an unsent reply as delivered.
        if (work.status !== 'done') continue
        let record
        try {
          record = rt.undeliveredReplyOf(work.botId, undefined, legacyId)
        } catch (error) {
          rt.warn?.('ds-bot: reading unconfirmed reply for %s failed: %s', work.workId, error?.message ?? error)
          continue
        }
        if (record === undefined) continue
        const expectedText = typeof record.text === 'string' ? record.text : ''
        // Require positive evidence that THIS exact reply actually landed in the caller's
        // inbox (`kind === 'result'`, `outcome === 'done'`, matching call & text) before
        // reconciling the missing ledger `delivered` mark.
        const matchingCalls = coordDb.listCalls({ childWorkId: work.workId, limit: null })
          .filter(call => call.status === 'done' && (record.to === undefined || call.callerBotId === record.to))
        const deliveredInInbox = matchingCalls.some((call) => {
          const rows = coordDb.listInbox(call.parentWorkId, { limit: null })
          return rows.some(msg => msg.kind === 'result'
            && msg.callId === call.callId
            && msg.payload?.outcome === 'done'
            && (msg.bodyPreview ?? '') === expectedText)
        })
        if (!deliveredInInbox) continue
        try {
          await rt.markReplyDelivered?.(record.from, record.to, legacyId)
        } catch (error) {
          rt.warn?.('ds-bot: reconciling delivered mark of %s failed: %s', work.workId, error?.message ?? error)
        }
        continue
      }
      let replyRecord
      try {
        const caller = coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: null })[0]?.callerBotId
        replyRecord = rt.undeliveredReplyOf(work.botId, typeof caller === 'string' && caller !== '' ? caller : undefined, legacyId)
      } catch (error) {
        rt.warn?.('ds-bot: reading undelivered reply for %s failed: %s', work.workId, error?.message ?? error)
        continue
      }
      if (replyRecord === undefined) continue
      const text = typeof replyRecord.text === 'string' ? replyRecord.text : ''
      // A legacy long reply carries its full text as an attachment: the ledger `text` is
      // only a preview telling the caller to read the file, so dropping `files` here would
      // deliver a truncated preview as if it were the whole answer. The attachment refs
      // ride the result's payload into the caller's dispatch exactly as they do on the
      // live delivery path.
      const files = Array.isArray(replyRecord.files) ? replyRecord.files : []
      const resultMeta = files.length > 0
        ? { files, ...(typeof replyRecord.length === 'number' ? { length: replyRecord.length } : {}) }
        : undefined
      let settled = false
      try {
        // `closeWork` resolves the legacy id to the migrated coordDb work, keeps a long
        // reply whole in its result file and settles as done with parents notified — the
        // caller wakes through the normal required-wait path instead of hanging forever.
        // Whether it fired is read from the work itself, never from its return value (a
        // parentless work settles just the same while returning undefined).
        rt.closeWork?.(legacyId, rt.botOf?.(work.botId)?.name ?? 'The other Bot', text,
          resultMeta === undefined ? {} : { resultMeta })
        settled = isTerminal(work.workId)
        if (!settled) {
          const res = coordDb.settleWork({
            workId: work.workId,
            outcome: 'done',
            force: true,
            summary: text,
            ...(resultMeta === undefined ? {} : { resultMeta }),
          })
          settled = res?.settled === true
        }
      } catch (error) {
        rt.warn?.('ds-bot: replaying undelivered reply of %s failed: %s', work.workId, error?.message ?? error)
        continue
      }
      if (!settled) continue
      try {
        await rt.markReplyDelivered?.(replyRecord.from, replyRecord.to, legacyId)
      } catch (error) {
        rt.warn?.('ds-bot: marking replayed reply of %s delivered failed: %s', work.workId, error?.message ?? error)
      }
      replayed += 1
    }
    return replayed
  }

  // Drops every shell the fixed point found, bottom-up (deepest nesting first) so each
  // caller is un-starved exactly once and no parent is requeued for a child that is
  // itself about to be dropped. One pass suffices: the fixed point already accounted for
  // every layer, and the un-starving step never creates new shells — it either idles a
  // foreground work or requeues a real one so its result can finish upstream.
  const sweepEmptyWorkShells = (coordDb) => {
    const shells = collectEmptyShells(coordDb)
    if (shells.size === 0) return 0
    const depthOf = (workId) => {
      let depth = 0
      let current = coordDb.getWork(workId)
      const seen = new Set()
      while (current?.parentWorkId && shells.has(current.parentWorkId) && !seen.has(current.workId)) {
        seen.add(current.workId)
        depth += 1
        current = coordDb.getWork(current.parentWorkId)
      }
      return depth
    }
    const ordered = [...shells]
      .map(workId => coordDb.getWork(workId))
      .filter(work => work !== undefined)
      .sort((a, b) => depthOf(b.workId) - depthOf(a.workId))
    let dropped = 0
    for (const work of ordered) {
      if (dropEmptyShell(coordDb, work)) dropped += 1
    }
    return dropped
  }

  function migrateLegacyToCoordDb() {
    if (migratedLegacy || disposed) return false
    if (rt.readOnly?.() !== undefined) return false
    const coordDb = rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return false

    const inflight = existsSync(inflightPath) ? readJsonSafe(inflightPath) : undefined
    const hasLegacyState = Object.keys(rt.state?.bots ?? {}).length > 0
      || Object.keys(rt.state?.works ?? {}).length > 0
      || Object.keys(rt.state?.roomBatches ?? {}).length > 0
      || Object.keys(rt.state?.roomReports ?? {}).length > 0

    if (!hasLegacyState && !inflight) {
      migratedLegacy = true
      return false
    }

    // Legacy `api-runs.json` is migrated exclusively by `api/runs.js:migrateLegacyApiRuns()`
    // during `rt.reconcileApiRuns()` so full `idempotency`, `output`, `error`, `taskId`,
    // and `group` target fields are preserved without stub rows shadowing them.
    coordDb.importLegacyState({
      state: rt.state,
      inflight,
      hasDeliveredReply: (from, to, id) => rt.deliveredReplyOf?.(from, to, id) !== undefined,
    })

    if (existsSync(inflightPath)) {
      try {
        renameSync(inflightPath, `${inflightPath}.migrated`)
      } catch (error) {
        rt.warn?.('ds-bot: backing up migrated inflight.json failed: %s', error?.message ?? error)
      }
    }
    migratedLegacy = true
    return true
  }

  // The composer sends through DSH directly, so it has no delivery key in SQLite.
  // Keep only a Session/turn pointer, and verify the original input in DSH after a crash.
  const pendingForegroundInputs = new Set()
  rt.ctx?.on?.('session/event', (session, event) => {
    if (disposed || typeof rt.ctx.sessionController?.page !== 'function' || rt.readOnly?.() !== undefined) return
    const sessionId = session?.id
    const starting = event.type === 'turn/start' && pendingForegroundInputs.delete(sessionId)
    const opened = event.type === 'user/message' && isForegroundInput(event.data?.source)
    const ended = event.type === 'turn/end' && !shutdownReason(event.data?.reason)
    if (!starting && !opened && !ended) return
    const botId = rt.chatOwners?.get(sessionId)
    if (botId === undefined || rt.chatOf?.(botId) !== sessionId) return
    const turn = event.data?.turn ?? (ended ? rt.latestTurnOf?.(sessionId) : rt.live?.get(sessionId)?.turn)
    if (!Number.isInteger(turn)) {
      if (opened) pendingForegroundInputs.add(sessionId)
      return
    }
    try {
      const db = ended ? rt.existingCoordDb?.() : rt.coordDb
      if (!db || db.readonly || db.isClosed()) return
      if (!ended && !db.getForegroundWork(botId)) {
        const bot = rt.state?.bots?.[botId]
        db.ensureForegroundWork({ botId, sessionId, workspaceDir: bot?.workDir, privacyScoped: bot?.private === true || bot?.privacy === true })
      }
      db.noteForegroundTurn(botId, sessionId, turn, { ended })
    } catch (error) {
      rt.warn?.('ds-bot: recording foreground turn for %s failed: %s', sessionId, error?.message ?? error)
    }
  })

  async function foregroundRecoveries(coordDb) {
    const recoveries = []
    if (typeof rt.ctx?.sessionController?.page !== 'function' || typeof rt.eventsBackwards !== 'function') return recoveries
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) break
      const tracked = coordDb.getForegroundWork(bot.id)?.meta?.directTurn
      if (!tracked || rt.chatOf?.(bot.id) !== tracked.sessionId || rt.live?.get(tracked.sessionId)?.turn !== undefined) continue
      const { sessionId, turn } = tracked
      try {
        let userInput = false
        let resumeInput = false
        let endedTurn
        let foundStart = false
        const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
        for await (const event of rt.eventsBackwards(sessionId, signal, HISTORY_SCAN_PAGES)) {
          if (event.type === 'session/end-seed' && event.data?.inherited === true) break
          if (event.type === 'turn/end') {
            if (foundStart || !shutdownReason(event.data?.reason)) break
            endedTurn = event.data?.turn
          } else if (event.type === 'user/message') {
            if (event.data?.source?.kind === 'user') userInput = true
            else if (isResumeContinuation(event.data?.source)) resumeInput = true
          } else if (event.type === 'turn/start') {
            if (foundStart || event.data?.turn !== turn || (endedTurn !== undefined && endedTurn !== turn)) break
            foundStart = true
          }
          if (foundStart && (userInput || resumeInput)) {
            const status = await rt.queryDeliveryStatus(sessionId, { turn }, { signal })
            if (status.consumed === true && isHostInterrupted(status) && status.interruptedTools?.length === 0) {
              recoveries.push({ botId: bot.id, sessionId, turn, repeatedRestart: !userInput })
            }
            break
          }
        }
      } catch (error) {
        if (rt.isCorruptSessionError?.(error)) {
          await rt.noteCorruptSession?.(sessionId, error)
        } else {
          rt.warn?.('ds-bot: checking interrupted foreground turn for %s failed: %s', sessionId, error?.message ?? error)
        }
      }
    }
    return recoveries
  }

  // Single startup/reload reconciler:
  // 1. Adopts live running DSH agents into `turns.js` UI maps (safe in read-only windows too).
  // 2. When holding `state.lock` (RW): runs idempotent legacy migration, ensures foreground works,
  //    reconciles every interrupted work against DSH D2 `queryDeliveryStatus` (never routing
  //    failed/unstarted background tasks into foreground private chat), and kicks the scheduler.
  function adoptLiveWork({ lazy = false } = {}) {
    if (adopting !== null) {
      const current = adopting
      if (lazy) return current.promise
      return current.promise.then(() => (current.skipped ? adoptLiveWork({ lazy: false }) : undefined))
    }
    const run = { promise: null, skipped: false }
    const recovery = {
      legacyTaskWorkMatcher: undefined,
      legacyTasksRecovered: false,
      roomRelayRecovered: false,
      pendingBindsRecovered: false,
    }
    run.recovery = recovery
    startupRecovery = recovery
    adopting = run
    run.promise = (async () => {
      await rt.load()
      if (disposed) return
      rt.refreshCoordDb?.()
      await rt.adoptLiveTurnMaps?.()
      if (disposed) return

      if (rt.readOnly?.() !== undefined) return
      if (lazy && typeof rt.hasExistingCoordDb === 'function' && !rt.hasExistingCoordDb()) {
        const hasLegacyWorkData = Object.keys(rt.state?.works ?? {}).length > 0
          || Object.keys(rt.state?.roomBatches ?? {}).length > 0
          || Object.keys(rt.state?.roomReports ?? {}).length > 0
          || existsSync(inflightPath)
          || existsSync(apiRunsPath)
        const hasOpenBotTasks = Object.values(rt.state?.bots ?? {}).some(
          bot => Array.isArray(bot?.tasks) && bot.tasks.some(t => t && !['done', 'completed', 'cancelled', 'failed', 'interrupted', 'stopped'].includes(t.status)),
        )
        if (!hasLegacyWorkData && !hasOpenBotTasks) {
          run.skipped = true
          return
        }
      }
      const coordDb = rt.coordDb
      if (disposed || !coordDb || coordDb.readonly || coordDb.isClosed()) return

      migrateLegacyToCoordDb()
      // Drop empty exchange shells before anything else interprets them as unfinished work:
      // `reconcileLostWorks` would otherwise abandon them loudly, and the scheduler would
      // otherwise ghost-dispatch them as contentless "(continue work)" turns.
      sweepEmptyWorkShells(coordDb)
      // Replay undelivered legacy ledger replies before reconciliation: their works are real
      // delegations in flight whose result bytes already exist, so they complete now instead
      // of hanging `waiting` forever behind an open call nobody will ever close.
      try {
        await replayUndeliveredLegacyReplies(coordDb)
      } catch (error) {
        rt.warn?.('ds-bot: replaying undelivered legacy replies failed: %s', error?.message ?? error)
      }
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      // Defer scheduler kick until post-recovery sweep completes below (`kickScheduler()`),
      // so abandoning lost works never dispatches unrelated queued tasks mid-recovery.
      rt.reconcileLostWorks?.({ kick: false })

      // Approvals this startup cancels, by work: their continuation names what was lost.
      const orphanApprovals = new Map()
      const continuationOf = (workId, sessionId) => continuationFor(orphanApprovalFor(orphanApprovals.get(workId), sessionId))
      // Cancel orphan open `approval` waits whose in-memory approval no longer exists after
      // a host restart; otherwise their `required=1` wait would permanently deadlock the work.
      try {
        const liveApprovalIds = new Set(
          (rt.approvalsView?.() ?? [])
            .filter(item => item?.answerable !== false && typeof item?.id === 'string')
            .map(item => item.id),
        )
        const openApprovalWaits = coordDb.listWaits({ kind: 'approval', status: 'open', limit: null })
        if (openApprovalWaits.length > 0) {
          coordDb.transaction(() => {
            for (const wait of openApprovalWaits) {
              const apprId = typeof wait.meta?.approvalId === 'string'
                ? wait.meta.approvalId
                : (typeof wait.targetId === 'string' && wait.targetId.startsWith('approval:')
                    ? wait.targetId.slice('approval:'.length)
                    : undefined)
              if (apprId !== undefined && liveApprovalIds.has(apprId)) continue
              // Remember what this work was waiting for: its restart continuation names it. A turn
              // can wait on several, and a work id outlives the Session that asked, so keep them all.
              const lost = approvalOfWait(wait, value => rt.redactSecrets?.(value) ?? value)
              if (lost !== undefined) {
                const list = orphanApprovals.get(wait.workId) ?? []
                list.push(lost)
                orphanApprovals.set(wait.workId, list)
              }
              coordDb.resolveWait({
                waitId: wait.waitId,
                status: 'cancelled',
                resolution: { reason: 'host_restarted' },
                wake: false,
              })
              // The cancelled wait leaves nothing to wait for: requeue the work when real
              // content is already unread in its inbox, or un-starve it from `waiting` so it
              // never deadlocks with zero open required waits.
              const openReq = coordDb.listWaits({ workId: wait.workId, status: 'open', limit: null })
                .filter(item => item.required)
              if (openReq.length === 0) {
                const work = coordDb.getWork(wait.workId)
                if (work && (work.status === 'waiting' || work.status === 'idle')) {
                  const unreadWaking = coordDb.listInbox(wait.workId, { unreadOnly: true, includeNotes: false, limit: 1 })
                  if (unreadWaking.length > 0) {
                    coordDb.requeueInterruptedWork(wait.workId, { reason: 'orphan_approval_cleared' })
                  } else if (work.status === 'waiting') {
                    coordDb.unstarveWaitingWork(wait.workId, { reason: 'orphan_approval_cleared' })
                  }
                }
              }
            }
          })
        }
      } catch (error) {
        rt.warn?.('ds-bot: cleaning orphan approval waits failed: %s', error?.message ?? error)
      }

      // Ensure every known Bot has its permanent foreground work bound to its latest session.
      for (const [id, bot] of Object.entries(rt.state?.bots ?? {})) {
        if (!bot || typeof bot !== 'object') continue
        const botId = typeof bot.id === 'string' && bot.id !== '' ? bot.id : id
        const fgSession = rt.chatOf?.(botId) ?? bot.sessionId ?? botId
        const { work } = coordDb.ensureForegroundWork({
          botId,
          sessionId: fgSession,
          workspaceDir: bot.workDir,
          privacyScoped: bot.private === true || bot.privacy === true,
        })
        if (fgSession && work.sessionId !== fgSession) {
          coordDb.rebindSession(work.workId, fgSession)
        }
      }

      const liveTaskSessions = new Set()
      for (const [sid, entry] of rt.live?.entries?.() ?? []) {
        if (entry?.turn !== undefined) liveTaskSessions.add(sid)
      }
      for (const [sid, agent] of rt.ctx?.get?.('agents')?.entries?.() ?? []) {
        if (agent?.status === 'running') liveTaskSessions.add(sid)
      }

      const deliveryStatusTimeoutMs = () => Math.max(1, Number(rt.dispatchActivationTimeoutMs) || 30_000)
      const queryStartupDeliveryStatus = async (sessionId, query) => {
        const timeoutMs = deliveryStatusTimeoutMs()
        const controller = new AbortController()
        let timer
        return Promise.race([
          rt.queryDeliveryStatus(sessionId, query, { signal: controller.signal }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = Object.assign(
                new Error(`Delivery status check for ${sessionId} did not finish within ${timeoutMs}ms`),
                { code: 'coordination/dispatch-timeout', sessionId, timeoutMs },
              )
              controller.abort(error)
              reject(error)
            }, timeoutMs)
          }),
        ]).finally(() => clearTimeout(timer))
      }
      const reconcileInterruptedDelivery = async (work, sessionId, query) => {
        let deliveryStatus
        try {
          deliveryStatus = await queryStartupDeliveryStatus(sessionId, query)
        } catch (error) {
          if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
          const corrupt = rt.isCorruptSessionError?.(error)
            ? await rt.noteCorruptSession?.(sessionId, error)
            : undefined
          if (corrupt === undefined) {
            rt.warn?.('ds-bot: delivery status check for %s failed: %s', work.workId, error?.message ?? error)
          }
          coordDb.transaction(() => {
            const current = coordDb.getWork(work.workId)
            if (!current || current.status !== work.status
              || current.claimToken !== work.claimToken
              || current.activeDeliveryKey !== work.activeDeliveryKey) {
              return
            }
            coordDb.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: corrupt !== undefined ? 'session_log_corrupt' : 'delivery_status_unreadable',
              detail: {
                sessionId,
                ...(corrupt === undefined ? {} : { logPath: corrupt.logPath, recoveryCommand: corrupt.recoveryCommand, violations: corrupt.violationSummary }),
                query,
                code: error?.code ?? null,
                message: String(error?.message ?? error),
              },
            })
          })
          return
        }
        if (deliveryStatus?.status === 'not_found' && !deliveryStatus.truncated) {
          // The original may still be parked in an earlier part for its switch retry. A failed
          // or timed-out earlier-part read is unknown, never proof that the original is absent.
          let held = 'unknown'
          try {
            held = await rt.hasHeldPartDelivery?.(sessionId, work) ?? 'unknown'
          } catch (error) {
            rt.warn?.('ds-bot: checking earlier parts for %s failed: %s', work.workId, error?.message ?? error)
          }
          // A concurrent part retry may already have moved the original claim
          // since the status query. Let that delivery finish with its original key.
          if (held === 'found' || rt.hasActiveWorkClaim?.(work.workId, work.claimToken) === true) {
            liveTaskSessions.add(sessionId)
            if (held === 'found') {
              rt.noteHeldPartDeliveryRecovery?.(work, sessionId)
              // The physical earlier-part handoff has its own activation budget and keeps
              // ownership of the original key. Startup must only establish that ownership;
              // waiting for a cold source Session here would hold unrelated binding, group,
              // and scheduler recovery hostage behind one stuck part.
              void rt.heldBack().catch(error => {
                rt.warn?.('ds-bot: handing on input kept in earlier parts failed: %s', error?.message ?? error)
              })
            }
            return
          }
          // An unreadable earlier part is not evidence that the original is gone:
          // keep its exact key under recovery ownership until a bounded re-check
          // proves it absent or the part handoff reattaches that delivery.
          if (held === 'unknown') {
            liveTaskSessions.add(sessionId)
            rt.noteHeldPartDeliveryRecovery?.(work, sessionId)
            return
          }
        }
        if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
        const reconciled = coordDb.transaction(() => {
          // Re-verify inside the write transaction that the work still holds the exact
          // status + claimToken + activeDeliveryKey snapshot we queried before `await queryDeliveryStatus`.
          // Otherwise a slow D2 query for an earlier completed turn could overwrite and
          // prematurely settle a newer running claim/turn on the same work.
          const current = coordDb.getWork(work.workId)
          if (!current || current.status !== work.status
            || current.claimToken !== work.claimToken
            || current.activeDeliveryKey !== work.activeDeliveryKey) {
            return { action: 'stale_snapshot', work: current ?? work }
          }
          let reconcileResultMeta
          if (work.kind !== 'foreground' && (deliveryStatus?.status === 'completed' || deliveryStatus?.status === 'failed')) {
            const senderName = rt.botOf?.(work.botId)?.name ?? 'The other Bot'
            const parentWork = work.parentWorkId ? coordDb.getWork(work.parentWorkId) : undefined
            const grandAsker = parentWork && parentWork.kind !== 'foreground'
              ? rt.botOf?.(coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)?.name
              : undefined
            const renderedText = terminalWorkResultText({
              outcome: deliveryStatus.status === 'completed' ? 'done' : 'failed',
              workRef: work.workRef,
              senderName,
              grandAsker,
              body: typeof deliveryStatus.assistantText === 'string' ? deliveryStatus.assistantText : '',
              failure: deliveryStatus.error,
              includeBody: deliveryStatus.status === 'completed',
            })
            reconcileResultMeta = {
              role: 'reply',
              replyTo: work.workId,
              ...(work.workRef ? { workRef: work.workRef } : {}),
              senderName,
              renderedText,
              source: {
                replyTo: work.workId,
                ...(work.workRef ? { workRef: work.workRef } : {}),
                senderName,
              },
            }
          }
          const result = coordDb.reconcileDeliveryStatus({
            workId: work.workId,
            deliveryStatus,
            autoSettle: true,
            expectedClaimToken: work.claimToken,
            expectedDeliveryKey: work.activeDeliveryKey,
            ...(reconcileResultMeta !== undefined ? { resultMeta: reconcileResultMeta } : {}),
          })
          // A direct task turn can have consumed its entire inbox before shutdown.
          // Commit its continuation with the requeue so startup sees a runnable task —
          // unless that interrupted turn was already a restart continuation, in which
          // case pause visibly as `needs_verification` to stop an endless restart loop.
          if (work.kind === 'task' && work.originKind !== 'api' && result.action === 'requeue' && deliveryStatus.consumed === true
            && isHostInterrupted(deliveryStatus)
            && coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length === 0) {
            const latestConsumed = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: Infinity }).at(-1)
            const alreadyResumed = latestConsumed?.payload?.role === 'resume' && latestConsumed?.payload?.source?.resumed === true
            if (alreadyResumed) {
              const paused = coordDb.pauseWork(work.workId, {
                status: 'needs_verification',
                reason: 'repeated_restart_interruption',
                detail: {
                  sessionId,
                  turn: deliveryStatus.turn ?? null,
                },
              })
              return { action: 'needs_verification', work: paused.work }
            }
            coordDb.receiveMessage({
              workId: work.workId,
              kind: 'request',
              payload: continuationOf(work.workId, sessionId),
            })
          }
          return result
        })
        // `reconcileDeliveryStatus` requeues works whose delivery never started (or whose
        // turn aborted before consuming anything) — and clears `active_delivery_key` /
        // `active_turn` while doing so. Emptiness must therefore be judged on the work as
        // it was BEFORE reconciliation cleared its delivery evidence: a work that once
        // carried a delivery key or turn, or whose delivery consumed anything, is never a
        // shell, whatever the reconciled row now looks like. For a genuinely bare shell the
        // requeue would be a contentless ghost turn, so it is dropped silently instead; a
        // genuinely completed shell still settles through `autoSettle` above with its
        // recovered D2 reply text.
        if (reconciled.action === 'stale_snapshot') return
        const hadDeliveryEvidence = deliveryStatus?.consumed === true
          || (typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '')
          || Number.isInteger(work.activeTurn)
        if (reconciled.action === 'requeue' && !hadDeliveryEvidence && emptyWorkShell(coordDb, reconciled.work ?? work)) {
          dropEmptyShell(coordDb, reconciled.work ?? work)
          return
        }
        if (reconciled.action === 'adopt_live') {
          liveTaskSessions.add(sessionId)
          // Reconciliation tasks are already parallel, so their first D2 reads cannot
          // starve one another. Await the adoption itself here as well: `adoptLiveWork`
          // must not finish while the Session claim or parked wake is still unattached.
          try {
            const adoption = await rt.adoptActiveDelivery?.(reconciled.work ?? work, sessionId, deliveryStatus)
            if (adoption?.retrying === true) liveTaskSessions.add(sessionId)
          } catch (error) {
            rt.warn?.('ds-bot: adopting active delivery for %s failed: %s', work.workId, error?.message ?? error)
          }
        } else if (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped') {
          if (deliveryStatus?.consumed === true || deliveryStatus?.status === 'completed') {
            rt.markWorkDeliveredPairs?.(work, work.lastDeliveredSeq ?? work.claimedInboxSeq ?? 0, sessionId)
          }
          if (reconciled.settled) {
            rt.emitWorkSettled?.({
              outcome: reconciled.action === 'settled' ? 'done' : reconciled.action,
              ...reconciled,
            })
          }
        } else if (reconciled.action === 'yielded' || deliveryStatus?.consumed === true) {
          rt.markWorkDeliveredPairs?.(work, work.lastDeliveredSeq ?? work.claimedInboxSeq ?? 0, sessionId)
        }
      }

      const interrupted = coordDb.listInterruptedWorks()
      const interruptedWorkIds = new Set(interrupted.map(work => work.workId))
      const queuedBeforeInterruptedRecovery = coordDb.listWorks({ statuses: ['queued'], limit: null })
      const isStartupLegacyTaskWork = rt.startupLegacyTaskWorkMatcher?.() ?? (work => rt.isStartupLegacyTaskWork?.(work) === true)
      recovery.legacyTaskWorkMatcher = isStartupLegacyTaskWork
      const startupLegacyWorkIds = new Set(
        queuedBeforeInterruptedRecovery
          .filter(work => isStartupLegacyTaskWork(work) === true)
          .map(work => work.workId),
      )
      const readyBeforeInterruptedRecovery = queuedBeforeInterruptedRecovery
        .filter(work => !interruptedWorkIds.has(work.workId)
          && startupLegacyWorkIds.has(work.workId) !== true
          && work.meta?.pendingSessionBind !== true
          && typeof work.sessionId === 'string'
          && work.sessionId !== ''
          && !(work.kind === 'room_work' && (work.originKind === 'group' || work.originKind === 'group_report')))
        .map(work => work.workId)
      const deliveryJobs = []
      for (const work of interrupted) {
        if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
        // Group-relay-managed room_call / room_caller works are reconciled via `groups.js` (`settleRoomBatches`),
        // never requeued into raw `dsh-adapter` dispatch bypassing `group_relay`.
        if (work.kind === 'room_work' && work.originKind === 'group') continue
        // Works already owned by an active in-process `dsh-adapter` claim are live dispatches
        // from this process, not interrupted leftovers from a previous process.
        if (rt.hasActiveWorkClaim?.(work.workId, work.claimToken) === true) {
          const liveSid = rt.resolveLogicalSession?.(work.logicalAddress) ?? work.sessionId
          if (liveSid) liveTaskSessions.add(liveSid)
          continue
        }
        const sessionId = rt.resolveLogicalSession?.(work.logicalAddress) ?? work.sessionId
        if (!sessionId) {
          if (work.kind !== 'foreground') {
            if (emptyWorkShell(coordDb, work)) {
              dropEmptyShell(coordDb, work)
              continue
            }
            const settled = coordDb.settleWork({
              workId: work.workId,
              outcome: 'failed',
              force: true,
              error: { code: 'coordination/session_missing', message: `Session for ${work.logicalAddress} is gone after restart` },
            })
            if (settled.settled) rt.emitWorkSettled?.({ outcome: 'failed', ...settled })
          }
          continue
        }

        const query = work.activeDeliveryKey
          ? { idempotencyKey: work.activeDeliveryKey }
          : (Number.isInteger(work.activeTurn) ? { turn: work.activeTurn } : undefined)

        if (!query) {
          // Direct-dispatched `task` works without a durable delivery key or unread inbox messages
          // (e.g. legacy `state.json` left-over tasks) cannot be replayed via `kickScheduler`; let
          // `reconcileTasksAfterRestart` inspect and settle them as `interrupted`.
          if (work.kind === 'task' && coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length === 0) {
            if (emptyWorkShell(coordDb, work)) dropEmptyShell(coordDb, work)
            continue
          }
          if (emptyWorkShell(coordDb, work)) {
            // A contentless shell has nothing a re-delivery could redo: it never wakes
            // the target with a ghost turn and never announces a restart failure upstream.
            dropEmptyShell(coordDb, work)
            continue
          }
          coordDb.requeueInterruptedWork(work.workId, { reason: 'restart_no_delivery_key' })
          continue
        }

        // Task retirement must never archive a Session while its interrupted delivery is
        // still being identified for adoption. Marking it before the first awaited D2 read
        // is deliberately conservative: a non-live outcome only delays archival to a later
        // restart, while a missing mark can retire the Session underneath its resumed turn.
        liveTaskSessions.add(sessionId)
        deliveryJobs.push({ work, sessionId, query })
      }

      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      // Give work that was already ready before interrupted recovery an immediate
      // scheduler pass before waiting for the slowest D2 probe, bounded so cold
      // session activations do not flood the host concurrently with reconciliation.
      const positiveConcurrency = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback)
      const earlyDispatchConcurrency = positiveConcurrency(rt.config?.startupEarlyDispatchConcurrency, STARTUP_EARLY_DISPATCH_CONCURRENCY)
      if (readyBeforeInterruptedRecovery.length > 0) {
        void runBounded(readyBeforeInterruptedRecovery, earlyDispatchConcurrency, async (workId) => {
          if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
          try {
            await rt.kickScheduler?.({ workId })
          } catch (error) {
            rt.warn?.('ds-bot: early startup dispatch failed: %s', error?.message ?? error)
          }
        })
      }
      // Cap concurrent startup D2 reads so 10-40 cold Sessions do not contend for
      // the event loop and starve each other into simultaneous 30s timeouts, while
      // keeping >1 slot so one genuinely hung Session cannot head-of-line block others.
      const deliveryConcurrency = positiveConcurrency(rt.config?.startupDeliveryConcurrency, STARTUP_DELIVERY_CONCURRENCY)
      await runBounded(deliveryJobs, deliveryConcurrency, async ({ work, sessionId, query }) => {
        if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
        if (rt.hasActiveWorkClaim?.(work.workId, work.claimToken) === true) return
        await reconcileInterruptedDelivery(work, sessionId, query)
      }, (error, { work }) => {
        rt.warn?.('ds-bot: reconciling interrupted delivery for %s failed: %s', work.workId, error?.message ?? error)
      })
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      const foreground = await foregroundRecoveries(coordDb)
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      for (const { botId, sessionId, turn, repeatedRestart } of foreground) {
        if (rt.chatOf(botId) !== sessionId || rt.live?.get(sessionId)?.turn !== undefined
          || (rt.latestTurnOf?.(sessionId) ?? 0) > turn || rt.isSwitchingPart?.(sessionId)) continue
        const work = coordDb.getForegroundWork(botId)
        if (!work || !['idle', 'queued'].includes(work.status)
          || coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length > 0) continue
        if (repeatedRestart) {
          coordDb.noteForegroundTurn(botId, sessionId, turn, { ended: true })
          const botName = rt.botOf?.(botId)?.name ?? botId
          rt.warn?.('ds-bot: stopped auto-resuming %s (%s) after repeated restart interruption on turn %d', botName, sessionId, turn)
          rt.noteFailure?.({
            level: 'warn',
            source: 'resume',
            code: 'RESTART_INTERRUPTED_AGAIN',
            text: 'work was cut off by a restart again, so automatic resume stopped; ask the Bot to continue when ready',
            bot: botName,
            where: 'own chat',
            sessionId,
          })
          continue
        }
        coordDb.transaction(() => {
          coordDb.receiveMessage({
            workId: work.workId,
            kind: 'request',
            dedupKey: `restart:${sessionId}:${turn}`,
            payload: continuationOf(work.workId, sessionId),
          })
          coordDb.noteForegroundTurn(botId, sessionId, turn, { ended: true })
        })
      }
      await rt.reconcileTasksAfterRestart?.(liveTaskSessions)
      recovery.legacyTasksRecovered = true
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      await rt.settleRoomBatches?.()
      recovery.roomRelayRecovered = true
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      await rt.reconcileApiRuns?.()
      if (disposed || coordDb.isClosed() || rt.readOnly?.() !== undefined) return
      // Recover any delegation interrupted mid-`spawnBotHandoffTask` before session binding finished:
      // the previous process is gone so its foreground turn is no longer active; bind to the callee's
      // current chat session atomically so the generic sweep does not fail it as unresolvable.
      try {
        const pendingBinds = coordDb.listWorks({ limit: null }).filter(w =>
          w && !['done', 'failed', 'stopped'].includes(w.status) && w.meta?.pendingSessionBind === true && !w.sessionId
        )
        for (const w of pendingBinds) {
          const fallbackSid = rt.resolveLogicalSession?.(w.logicalAddress) ?? rt.chatOf?.(w.botId)
          if (typeof fallbackSid === 'string' && fallbackSid !== '') {
            coordDb.rebindSession(w.workId, fallbackSid, { enqueue: true, reason: 'restart_pending_bind_recovered' })
          }
        }
      } catch (error) {
        rt.warn?.('ds-bot: recovering unbound delegations on startup failed: %s', error?.message ?? error)
      }
      recovery.pendingBindsRecovered = true
      // Invariant sweep, always last before the scheduler wakes: no live work may sit in
      // `waiting` with zero open required waits. Every wait-closing path repairs its waiter
      // atomically now, but a database recovered from a crash before those repairs existed
      // (or killed between them) self-heals here instead of deadlocking silently forever.
      try {
        const busySessionIds = new Set()
        const agents = rt.ctx?.get?.('agents')
        for (const work of coordDb.listWorks({ statuses: ['running', 'waiting', 'idle'], limit: null })) {
          const sid = work.sessionId
          if (!sid || busySessionIds.has(sid)) continue
          const agentStatus = agents?.get?.(sid)?.status
          if ((agentStatus !== undefined && agentStatus !== 'idle')
            || (rt.runningJobs?.(sid)?.length ?? 0) > 0
            || rt.hasSubagents?.(sid) === true
            || rt.waitsForApproval?.(sid) === true) {
            busySessionIds.add(sid)
          }
        }
        const pendingSecretTargetIds = new Set()
        for (const requests of Object.values(rt.state.secretRequests ?? {})) {
          if (!Array.isArray(requests)) continue
          for (const req of requests) {
            if (!req || (req.status !== 'pending' && req.answerPending !== true)) continue
            const target = secretWaitTargetOf(req)
            if (target !== undefined) pendingSecretTargetIds.add(target.targetId)
          }
        }
        coordDb.sweepStarvedWaitingWorks?.({ busySessionIds, pendingSecretTargetIds })
      } catch (error) {
        rt.warn?.('ds-bot: starved-waiter invariant sweep failed: %s', error?.message ?? error)
      }
      await rt.kickScheduler?.()
    })().finally(() => {
      if (startupRecovery === recovery) startupRecovery = null
      if (adopting === run) adopting = null
    })
    return run.promise
  }

  // Process-local tracker for direct `rt.deliver()` messages (e.g. `role: 'kickoff'`)
  // queued in DSH awaiting `user/message`, so `greetingOut()` / `unreadOf()` stays exact
  // without writing any `inflight.json` file.
  /** @type {Map<string, Map<string, {exchangeId:string, role?:string, work?:string, replyTo?:string}>>} */
  const pendingDirectBySession = new Map()
  /** @type {Map<string, string>} exchangeId -> sessionId */
  const pendingDirectIndex = new Map()

  const notePendingDelivery = (sessionId, entry) => {
    if (typeof sessionId !== 'string' || sessionId === '' || !entry?.exchangeId) return
    const previousSessionId = pendingDirectIndex.get(entry.exchangeId)
    if (previousSessionId !== undefined && previousSessionId !== sessionId) {
      const previous = pendingDirectBySession.get(previousSessionId)
      previous?.delete(entry.exchangeId)
      if (previous !== undefined && previous.size === 0) pendingDirectBySession.delete(previousSessionId)
    }
    let map = pendingDirectBySession.get(sessionId)
    if (map === undefined) pendingDirectBySession.set(sessionId, map = new Map())
    map.set(entry.exchangeId, entry)
    pendingDirectIndex.set(entry.exchangeId, sessionId)
  }

  const forgetDelivery = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    const sessionId = pendingDirectIndex.get(exchangeId)
    if (sessionId === undefined) return
    pendingDirectIndex.delete(exchangeId)
    const map = pendingDirectBySession.get(sessionId)
    map?.delete(exchangeId)
    if (map !== undefined && map.size === 0) pendingDirectBySession.delete(sessionId)
  }

  const forgetWorkDeliveries = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    for (const [sessionId, map] of pendingDirectBySession.entries()) {
      for (const [exchangeId, entry] of map.entries()) {
        if (entry.work === workId || entry.exchangeId === workId) {
          map.delete(exchangeId)
          pendingDirectIndex.delete(exchangeId)
        }
      }
      if (map.size === 0) pendingDirectBySession.delete(sessionId)
    }
  }

  const forgetSessionDeliveries = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const map = pendingDirectBySession.get(sessionId)
    if (map === undefined) return
    pendingDirectBySession.delete(sessionId)
    for (const exchangeId of map.keys()) {
      if (pendingDirectIndex.get(exchangeId) === sessionId) pendingDirectIndex.delete(exchangeId)
    }
  }

  rt.onSessionReleased?.((sessionId, { reason } = {}) => {
    if (reason !== 'idle-unload') forgetSessionDeliveries(sessionId)
  })

  // Compatibility helpers backed by `rt.coordDb` + process-local pending direct deliveries (zero `inflight.json`).
  const existingCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const activeWorksForSession = (coordDb, sessionId) => {
    if (typeof coordDb.listWorksBySessionId === 'function') {
      return coordDb.listWorksBySessionId(sessionId, { activeOnly: true, limit: null })
    }
    const single = coordDb.getWorkBySessionId?.(sessionId)
    return single && !['done', 'failed', 'stopped'].includes(single.status) ? [single] : []
  }
  const hasPendingRecovery = (sessionId) => {
    if (!sessionId) return false
    if ((pendingDirectBySession.get(sessionId)?.size ?? 0) > 0) return true
    const coordDb = existingCoordDb()
    if (!coordDb || coordDb.isClosed()) return false
    return activeWorksForSession(coordDb, sessionId).some(
      work => work.status === 'queued' || work.status === 'running' || work.activeDeliveryKey !== null,
    )
  }
  const hasPendingTaskReport = (taskId) => {
    if (!taskId) return false
    for (const map of pendingDirectBySession.values()) {
      for (const entry of map.values()) {
        if (entry.role === 'task-report' && (entry.taskId === taskId || entry.exchangeId === `task-report:${taskId}`)) {
          return true
        }
      }
    }
    const coordDb = existingCoordDb()
    if (!coordDb || coordDb.isClosed()) return false
    const work = coordDb.getWork(`task:${taskId}`) ?? coordDb.getWork(taskId)
    if (!work) return false
    return coordDb.listCalls({ childWorkId: work.workId, deliveryStatus: 'pending' }).length > 0
  }
  const unreadOf = (sessionId) => {
    if (!sessionId) return []
    const out = []
    const direct = pendingDirectBySession.get(sessionId)
    if (direct !== undefined) {
      for (const entry of direct.values()) out.push(entry)
    }
    const coordDb = existingCoordDb()
    if (coordDb && !coordDb.isClosed()) {
      for (const work of activeWorksForSession(coordDb, sessionId)) {
        for (const msg of coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false })) {
          out.push({
            ...msg,
            role: msg.payload?.role ?? msg.kind,
          })
        }
      }
    }
    return out
  }

  const startupDispatchHoldReason = (work) => {
    const recovery = startupRecovery
    if (recovery === null || work === undefined || work === null) return undefined
    if (work.meta?.pendingSessionBind === true && !recovery.pendingBindsRecovered) return 'startup_pending_session_bind'
    if (work.kind === 'room_work'
      && (work.originKind === 'group' || work.originKind === 'group_report')
      && !recovery.roomRelayRecovered) return 'startup_group_relay_recovery'
    if (!recovery.legacyTasksRecovered) {
      if (recovery.legacyTaskWorkMatcher === undefined) return 'startup_recovery_classifier_pending'
      if (recovery.legacyTaskWorkMatcher(work) === true) return 'startup_legacy_task_recovery'
    }
    return undefined
  }

  Object.assign(rt, {
    adoptLiveWork,
    isAdoptingLiveWork: () => adopting !== null,
    startupDispatchHoldReason,
    migrateLegacyToCoordDb,
    hasPendingRecovery,
    hasPendingTaskReport,
    unreadOf,
    notePendingDelivery,
    forgetDelivery,
    forgetWorkDeliveries,
  })
}
