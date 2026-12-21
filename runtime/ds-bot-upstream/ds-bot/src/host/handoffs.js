// Hand-offs: Bot-to-Bot delegations, ask_back/answer_work, wait-graph cycle checks,
// hard-signal no-progress detection, large result files, and read-only views.
//
// All coordination state lives in SQLite (`rt.coordDb`): works, calls, inbox, waits, ready.
// No state.works / closedWorks / pairLoops / abandonedWorks / imReplyOrigins / workSeq,
// and no hardcoded WORK_ASK_BACK_LIMIT or WORK_REWORK_CHECKPOINT counters.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { LATE_ANSWER, TEXT_KEPT } from './constants.js'
import { CoordinationError } from './coordination-db.js'
import { replaceFileSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { normalizeImOrigin, sameImOrigin } from './im/origin.js'
import { headOf, textOf } from './text.js'
import { terminalWorkContinuation, terminalWorkResultText } from './work-result.js'
import { mentionSpans } from '../shared/mentions.js'
import {
  foregroundAddress,
  install as installThreads,
  ownChatSessions,
  returnAddress,
  roomMemberAddress,
  taskAddress,
} from './threads.js'

const TERMINAL_STATUSES = new Set(['done', 'failed', 'stopped'])

// --- Admission dedup (#2551): goal-level keys and external-reference claim keys.
// The key is the explicit delegation goal, never the display title: titles are labels
// distinct jobs can share, while the goal is the assignment itself.
// Normalization is verbatim-after-whitespace/case by design: deliberately rewording a
// task bypasses goal dedup, because fuzzy matching would produce false positives against
// legitimately distinct tasks. The reworded case is covered by claim keys (#issue refs).
export function normalizeGoalKey(text) {
  if (typeof text !== 'string') return undefined
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase()
  if (normalized === '') return undefined
  // Keys are equality tokens, not the goal itself: long goals hash down so work meta
  // never duplicates a multi-KB delegation body verbatim.
  return normalized.length > 300 ? `sha256:${createHash('sha256').update(normalized).digest('hex')}` : normalized
}

// Well-known external references a delegation names: issue/PR tokens and `org/repo#1234`
// qualified tokens, lowercased. URLs like `github.com/x/y/issues/1234` reduce to the same
// `x/y#1234` key so one task reads as one claim however it is written.
// False positives are refused by construction: `#1`–`#99` list indices never key without an
// explicit issue/PR context word, hex colors (`#123abc`, `#a1b2c3`) never key because a key
// is all digits and never continues into a hex letter, file line anchors (`src/app.js#12`)
// never key because a qualified reference rejects file-extension repo names and the bare
// two-digit anchor is below the bare-token threshold.
const FILE_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'swift', 'kt', 'php', 'css', 'scss', 'html', 'vue', 'svelte', 'json', 'yaml', 'yml', 'toml', 'xml', 'sql', 'sh', 'bash', 'zsh', 'md', 'txt'])
const isQualifiedClaim = (qualifier) => {
  const repo = qualifier.split('/').at(-1) ?? ''
  const dot = repo.lastIndexOf('.')
  if (dot <= 0) return true
  return !FILE_EXTENSIONS.has(repo.slice(dot + 1).toLowerCase())
}
export function extractClaimKeys(text) {
  if (typeof text !== 'string' || text === '') return []
  const keys = new Set()
  for (const match of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)s?\/(\d+)/gi)) {
    keys.add(`${match[1].toLowerCase()}#${match[2]}`)
  }
  // Qualified `org/repo#123` references (any length, never file line anchors).
  for (const match of text.matchAll(/(?<![\w/#])([\w.-]+\/[\w.-]+)#(\d{1,7})(?![\da-fA-F])/g)) {
    if (isQualifiedClaim(match[1])) keys.add(`${match[1].toLowerCase()}#${match[2]}`)
  }
  // Bare `#123` references: three to seven digits starting non-zero, so list indices
  // `#1`–`#99` never claim and hex colors like `#000` / `#000000` never key. Exactly
  // six digits is the classic CSS hex length: without a context word it is ambiguous,
  // so it never keys bare (an explicit `issue #123456` still claims through the
  // context pattern below, and 3/4/5/7-digit issue numbers key normally).
  for (const match of text.matchAll(/(?<![\w/#])#([1-9]\d{2,6})(?![\da-fA-F])/g)) {
    if (match[1].length === 6) continue
    keys.add(`#${match[1]}`)
  }
  // Short or hex-ambiguous references count only with an explicit issue/PR context word
  // or GH- prefix.
  for (const match of text.matchAll(/(?<![\w/#])(?:issues?|pulls?|prs?|gh)\s*-?\s*#(\d{1,7})(?![\da-fA-F])/gi)) {
    keys.add(`#${match[1]}`)
  }
  // GitHub's own `GH-123` cross-reference spelling.
  for (const match of text.matchAll(/(?<![\w/])gh-(\d{1,7})(?![\da-zA-Z])/gi)) {
    keys.add(`#${match[1]}`)
  }
  return [...keys]
}

// Two claim keys name the same reference when they are identical, or when one is the bare
// `#123` form of the other's qualified `org/repo#123`: within one Bot's own scope a bare
// reference almost always names the same issue as its qualified spelling. Two qualified
// references with different qualifiers never equate, however close the numbers look.
export const sameClaimKey = (a, b) => {
  if (a === b) return true
  const pa = /^#(\d+)$/.exec(a)
  const pb = /^#(\d+)$/.exec(b)
  if (pa !== null && pb !== null) return false
  const bare = pa ?? pb
  const other = (pa !== null ? b : a)
  if (bare === null) return false
  return other.endsWith(`#${bare[1]}`)
}

// A leading `@Name` (or several) is an addressing envelope, not part of the assignment:
// the same batch reaching a Bot through a private delegate_work and a group @mention must
// key identically (#2551 incident: same task admitted three times). Mentions resolve through
// the same `mentionSpans` parser the product itself uses, so a multi-word Bot name
// ("@Writer Bot do X") strips its WHOLE name: a naive single-token regex leaves the rest of
// the name in the text, and private vs group delegations of the same task key differently.
// Without a roster the conservative regex strips only names it can fully delimit.
export const stripLeadingMentions = (text, bots) => {
  let body = String(text ?? '')
  const roster = Array.isArray(bots) ? bots.filter(bot => bot?.name) : []
  if (roster.length > 0) {
    while (true) {
      const trimmed = body.trimStart()
      if (!trimmed.startsWith('@')) return trimmed
      const span = mentionSpans(trimmed, roster).find(item => item.start === 0)
      if (span === undefined) return trimmed
      body = trimmed.slice(span.end).replace(/^[,:]?\s+/, '')
    }
  }
  return body.replace(/^(?:@[\p{L}\p{N}_.-]+[,:]?\s+)+/u, '')
}

// Two claim-key sets overlap in scope when one is a subset of (or equal to) the other.
// Disjoint sibling keys (#101 vs #102) never overlap: sub-batches of one epic parallelize,
// while one broad claim (#100 epic) and a narrower one inside it (#100) do collide.
export const claimScopesOverlap = (a, b) => {
  if (a.length === 0 || b.length === 0) return false
  const small = a.length <= b.length ? a : b
  const large = small === a ? b : a
  return small.every(key => large.some(other => sameClaimKey(key, other)))
}
const claimKeyIntersection = (a, b) => a.filter(key => b.some(other => sameClaimKey(key, other)))

// Statuses in which a revision can honestly merge into a work: anything else either ignores
// inbox input entirely (group `room_work` executions read the room log, not their inbox) or
// is suspended waiting for the user (`paused` / `needs_verification`), where pretending the
// input joined a running execution would be a lie. `stopping` works are already terminating
// and never block a fresh admission at all.
const REVISE_HELD_STATUSES = new Set(['paused', 'needs_verification'])
export const isRoomLogWork = work => work?.kind === 'room_work' && work?.originKind === 'group'

// Whether a caller may merge input into an existing duplicate work: the same delegator
// adding to its own assignment, any member topping up a work inside the same room, or the
// callee's own foreground chat (whose inbox is the Bot's single input surface). A revision
// from an unrelated caller or a different room is never injected into someone else's work.
export const reviseAuthorized = (db, existing, { callerBotId, roomId } = {}) => {
  if (existing === undefined || typeof callerBotId !== 'string' || callerBotId === '') return false
  if (existing.kind === 'foreground') return true
  if (roomId !== undefined && existing.roomId === roomId) return true
  const origCaller = existing.meta?.callerBotId
    ?? db.listCalls({ childWorkId: existing.workId, limit: 1 })[0]?.callerBotId
  return origCaller !== undefined && origCaller === callerBotId
}

// The one merge path shared by private delegations and group fan-outs: writes the repeated
// input as a `revise` inbox message of the existing execution and reports exactly what
// happened. Never throws for expected refusals, never writes into a group `room_work`, never
// pretends a paused work consumed input, and never merges across caller/room boundaries.
export function mergeDuplicateRevision(db, {
  existing,
  callerBotId,
  roomId,
  roomName,
  text,
  dedupKey,
  senderAddress,
  senderBotId,
  senderName,
  extraPayload,
}) {
  if (existing === undefined) return { merged: false, skipped: 'no_work' }
  if (isRoomLogWork(existing)) return { merged: false, skipped: 'room_log' }
  if (REVISE_HELD_STATUSES.has(existing.status)) return { merged: false, skipped: 'held' }
  if (!reviseAuthorized(db, existing, { callerBotId, roomId })) return { merged: false, skipped: 'unauthorized' }
  const body = String(text ?? '').trim()
  if (body === '') return { merged: false, skipped: 'empty' }
  const tag = existing.workRef !== undefined && existing.workRef !== null ? ` #${existing.workRef}` : ''
  const where = typeof roomName === 'string' && roomName !== '' ? ` in "${roomName}"` : ''
  // Preserve a no-wake reservation while a brand-new `task` work is still idle
  // awaiting its background session binding (`tools.js` `willSpawnPeerTask`): appending
  // the revision with `wake: false` keeps it durable without waking the fallback
  // foreground session before binding finishes and enqueues everything together.
  const preserveNoWake = existing.meta?.pendingSessionBind === true
    || (existing.kind === 'task' && existing.status === 'idle')
  let received
  try {
    received = db.receiveMessage({
      workId: existing.workId,
      kind: 'revise',
      dedupKey,
      senderAddress,
      senderBotId: senderBotId ?? callerBotId,
      bodyPreview: headOf(body.replace(/\s+/g, ' '), 400),
      ...(preserveNoWake ? { wake: false } : {}),
      payload: {
        ...(extraPayload ?? {}),
        role: 'revise',
        text: body,
        renderedText: `[Update from ${senderName ?? 'a teammate'}${where} to work${tag} already in progress · added information, not a new task · do not restart; continue your current execution with this in mind]\n${body}`,
        source: {
          senderName: senderName ?? 'teammate',
          ...extraPayload?.source,
          mergedInto: existing.workId,
          ...(existing.workRef !== undefined && existing.workRef !== null ? { workRef: existing.workRef } : {}),
          ...(roomId !== undefined ? { roomId } : {}),
        },
      },
    })
  } catch {
    return { merged: false, skipped: 'error' }
  }
  return {
    merged: received?.accepted === true,
    readyEnqueued: received?.readyEnqueued === true,
    ...(received?.accepted !== true ? { skipped: received?.reason ?? 'rejected' } : {}),
  }
}

const minutes = (since) => {
  const count = Math.floor((Date.now() - since) / 60_000)
  return count < 1 ? 'for less than a minute' : `for ${count} min`
}
// A card can wait for days.
const forHowLong = (since) => {
  const hours = Math.floor((Date.now() - since) / 3_600_000)
  if (hours < 1) return minutes(since)
  if (hours < 24) return `for ${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.floor(hours / 24)
  return `for ${days} day${days === 1 ? '' : 's'}`
}

export function install(rt) {
  if (typeof rt.resolveLogicalSession !== 'function') installThreads(rt)

  const { ctx, state } = rt
  const nameOf = id => rt.botOf(id)?.name
  const writes = () => rt.readOnly?.() === undefined
  const hasCoordDb = () => rt.coordDb != null && !rt.coordDb.isClosed?.()
  const existingCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (hasCoordDb() ? rt.coordDb : null))
  const hasExistingCoordDb = () => existingCoordDb() !== null
  const writableCoordDb = () => hasCoordDb() && rt.coordDb.readonly !== true && writes()

  // Bounded LRU in-memory cache of full result bodies written during this process lifetime
  // (resultText() transparently falls back to <home>/handoff-results/<id>.txt on eviction),
  // and bounded fallback map for non-work reply exchange IM origins (never written to state.json).
  const whole = new Map()
  const unbackedWhole = new Map()
  let wholeChars = 0
  const WHOLE_CACHE_MAX = 32
  const WHOLE_CACHE_MAX_CHARS = 4 * 1024 * 1024
  const setWhole = (id, body) => {
    unbackedWhole.delete(id)
    if (whole.has(id)) {
      wholeChars -= whole.get(id).length
      whole.delete(id)
    }
    if (body.length > WHOLE_CACHE_MAX_CHARS) return
    whole.set(id, body)
    wholeChars += body.length
    while (whole.size > WHOLE_CACHE_MAX || wholeChars > WHOLE_CACHE_MAX_CHARS) {
      const oldest = whole.keys().next().value
      if (oldest === undefined) break
      wholeChars -= whole.get(oldest).length
      whole.delete(oldest)
    }
  }
  const setUnbackedWhole = (id, body) => {
    const prev = whole.get(id)
    if (prev !== undefined) {
      wholeChars -= prev.length
      whole.delete(id)
    }
    unbackedWhole.set(id, body)
  }
  const deleteWhole = (id) => {
    unbackedWhole.delete(id)
    const prev = whole.get(id)
    if (prev !== undefined) {
      wholeChars -= prev.length
      whole.delete(id)
    }
  }
  const transientImOrigins = new Map()
  const TRANSIENT_IM_MAX = 200
  // Bounded process-local cache of abandoned work metadata so late subagent/reply checks stay O(1).
  const abandonedCache = new Map()
  const ABANDONED_CACHE_MAX = 100
  // In-memory held answer text for turns whose upstream delegation was refused.
  const heldAnswers = new Map()
  let disposed = false
  const activePrunes = new Set()

  let workRefSeq = null
  const resetWorkRefSeq = () => { workRefSeq = null }
  const nextWorkRef = () => {
    if (workRefSeq === null) {
      let maxSeq = 0
      if (hasCoordDb()) {
        for (const work of rt.coordDb.listWorks({ limit: 10_000 })) {
          const match = /^W(\d+)$/i.exec(String(work.workRef ?? ''))
          if (match !== null) {
            const n = Number.parseInt(match[1], 10)
            if (Number.isInteger(n) && n > maxSeq) maxSeq = n
          }
        }
      }
      workRefSeq = maxSeq
    }
    workRefSeq += 1
    return `W${workRefSeq}`
  }

  const normalizeRef = (ref) => {
    const text = String(ref ?? '').trim()
    const match = /^#?(w\d+)$/i.exec(text)
    return match === null ? undefined : match[1].toUpperCase()
  }

  // --- Large result files (`<home>/handoff-results/`) ---
  const homeDir = resolve(rt.home)
  const resultsDir = join(homeDir, 'handoff-results')
  // Directories of the handoff-results chain whose entry flush genuinely ran
  // in THIS process. The set starts empty on every startup — a process cannot
  // know whether its predecessor crashed between mkdir and fsync, so the first
  // write of a process re-proves the chain. Entries are added only after the
  // flush actually succeeded, so an interrupted (EIO), permission-blocked
  // (EACCES), or impossible flush is retried by the next write instead of being
  // lost forever.
  const syncedDirs = new Set()
  // Directories whose entry flush is still OWED. Every write flushes each of
  // them again, and a directory only leaves this set behind the fsync that
  // genuinely ran — never behind a mere attempt or a heuristic exemption. This
  // is what keeps a failed flush retryable at all: without it, a recursive
  // mkdir that fails to flush an intermediate ancestor on its first write never
  // retries it, because the second write's mkdir creates nothing new and the
  // candidate chain shrinks to homeDir alone.
  const pendingSyncDirs = new Set()
  let ancestorChainSeeded = false
  const resultPath = name => join(resultsDir, name)
  const resultName = (id) => {
    const text = String(id)
    return `${/^[A-Za-z0-9_-]{1,80}$/.test(text) ? text : createHash('sha256').update(text).digest('hex')}.txt`
  }
  const keptName = (file) => {
    if (typeof file !== 'string') return undefined
    const base = file.startsWith('handoff-results/') ? file.slice('handoff-results/'.length) : file
    return /^[A-Za-z0-9_-]+\.txt$/.test(base) ? base : undefined
  }
  let startupSweepDone = typeof ctx?.effect !== 'function'
  // A new file is not a crash orphan while its result is still being committed.
  const uncommittedStartupResults = new Set()
  const finishStartupSweep = () => {
    startupSweepDone = true
    uncommittedStartupResults.clear()
  }

  function keepResult(id, text) {
    const body = String(text ?? '')
    if (body.length <= TEXT_KEPT || !writes()) return undefined
    const name = resultName(id)
    const path = resultPath(name)
    // Unique random suffix: a leftover temp from a dead process can never be
    // truncated/reused by a later write, so the 0600 create-mode always applies
    // to a freshly created file and no stale bytes survive inside the window.
    const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    // Detect the deepest already-existing ancestor BEFORE calling recursive
    // mkdirSync so that even if mkdirSync creates partial levels and throws
    // partway through, every ancestor from homeDir up to that existing base is
    // already recorded as owed in pendingSyncDirs for the next retry.
    let deepestExisting = resultsDir
    while (!existsSync(deepestExisting)) {
      const parent = dirname(deepestExisting)
      if (parent === deepestExisting) break
      deepestExisting = parent
    }
    if (deepestExisting !== resultsDir) {
      for (let dir = homeDir; ;) {
        syncedDirs.delete(dir)
        pendingSyncDirs.add(dir)
        if (dir === deepestExisting) break
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    let createdDir
    try {
      // mkdirSync recursive resolves to the first (outermost) directory it
      // actually created — undefined when every level already existed.
      createdDir = mkdirSync(resultsDir, { recursive: true })
    } catch (error) {
      rt.warn?.('ds-bot: result of work %s not kept whole: %s', id, error)
      // Keep disk-failed results in unbackedWhole so LRU eviction of disk-backed entries cannot drop them.
      setUnbackedWhole(id, body)
      return undefined
    }
    // Every directory that gained an entry from this mkdir must be flushed
    // BEFORE the result file publishes durably inside it: the entry for
    // handoff-results/ lives in homeDir, the entry for a newly created homeDir
    // lives in its own parent, and so on up to the parent of the outermost
    // created directory. On a fresh host instance / restart, `ancestorChainSeeded`
    // starts false, so the first write also seeds every ancestor from homeDir up
    // to the filesystem root — re-proving any intermediate ancestor whose flush
    // failed in a previous process before restart.
    if (createdDir !== undefined) {
      const stop = dirname(resolve(createdDir))
      for (let dir = homeDir; ;) {
        syncedDirs.delete(dir)
        pendingSyncDirs.add(dir)
        if (dir === stop) break
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    if (!ancestorChainSeeded) {
      ancestorChainSeeded = true
      for (let dir = homeDir; ;) {
        if (!syncedDirs.has(dir)) pendingSyncDirs.add(dir)
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    } else if (!syncedDirs.has(homeDir)) {
      pendingSyncDirs.add(homeDir)
    }
    // Direct iteration is safe: the loop body is fully synchronous and the
    // only mutations are this loop's own delete() calls, which a live Set
    // iterator tolerates by contract.
    for (const dir of pendingSyncDirs) {
      try {
        const proven = syncDirSync(dir)
        // Windows flushes nothing (documented no-op), so there is no debt to
        // retry; on POSIX a directory the filesystem cannot fsync stays owed
        // and warns explicitly instead of silently pretending it is durable.
        if (proven === true || process.platform === 'win32') {
          pendingSyncDirs.delete(dir)
          syncedDirs.add(dir)
        } else {
          rt.warn?.('ds-bot: the handoff-results directory chain could not be flushed at %s (directory fsync unsupported), so a power loss may lose it', dir)
        }
      } catch (error) {
        rt.warn?.('ds-bot: the handoff-results directory chain could not be flushed at %s, so a power loss may lose it: %s', dir, error)
      }
    }
    try {
      // Flushed before the rename publishes it: after a crash or power loss, a
      // renamed result file whose bytes never reached the disk can come back
      // empty, and the coordination row pointing at it would read as a lost
      // result instead of the whole text (#2238). The temp file carries mode
      // 0o600 — result bodies are user content and never world-readable.
      writeFileFlushedSync(temp, body, { encoding: 'utf8', mode: 0o600 })
      replaceFileSync(temp, path)
    } catch (error) {
      rt.warn?.('ds-bot: result of work %s not kept whole: %s', id, error)
      try { rmSync(temp, { force: true }) } catch {}
      // Keep disk-failed results in unbackedWhole so LRU eviction of disk-backed entries cannot drop them.
      setUnbackedWhole(id, body)
      return undefined
    }
    // The rename is already published atomically, so a directory-fsync failure
    // can never un-publish it: the file is already what a reader finds, and the
    // owed flush only decides whether the entry survives a power loss before the
    // next write flushes this directory. Warn and keep the result counted as kept.
    try {
      const resultsProven = syncDirSync(resultsDir)
      if (resultsProven !== true && process.platform !== 'win32') {
        rt.warn?.('ds-bot: result of work %s is kept but its directory could not be flushed (directory fsync unsupported), so a power loss before the next write may lose the file', id)
      }
    } catch (error) {
      rt.warn?.('ds-bot: result of work %s is kept but its directory could not be flushed, so a power loss before the next write may lose the file: %s', id, error)
    }
    setWhole(id, body)
    if (!startupSweepDone) uncommittedStartupResults.add(name)
    return name
  }

  function readResultFile(refOrName) {
    const name = keptName(refOrName)
    if (name === undefined) return undefined
    try {
      return readFileSync(resultPath(name), 'utf8')
    } catch {
      return undefined
    }
  }

  function resultText(result) {
    if (result == null) return { text: '', whole: true }
    if (result.id !== undefined) {
      if (unbackedWhole.has(result.id)) return { text: unbackedWhole.get(result.id), whole: true }
      if (whole.has(result.id)) {
        const hit = whole.get(result.id)
        whole.delete(result.id)
        whole.set(result.id, hit)
        return { text: hit, whole: true }
      }
    }
    const ref = result.file ?? result.resultRef ?? result.bodyRef
    const fromDisk = readResultFile(ref)
    if (fromDisk !== undefined && (result.length === undefined || fromDisk.length === result.length)) {
      return { text: fromDisk, whole: true }
    }
    const fallback = result.text ?? result.resultSummary ?? result.bodyPreview ?? ''
    if (result.length === undefined || fallback.length >= result.length) {
      return { text: fallback, whole: true }
    }
    return { text: fallback, whole: false }
  }

  function pruneOrphanResultFiles() {
    const run = (async () => {
      if (disposed || !writes()) return
      let entries
      try {
        entries = await readdir(resultsDir)
      } catch {
        return
      }
      if (entries.length === 0 || disposed || !writes()) return
      const used = new Set()
      const dbExistsOnDisk = typeof rt.hasExistingCoordDb === 'function' ? rt.hasExistingCoordDb() : hasCoordDb()
      if (dbExistsOnDisk) {
        const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        if (!db || db.isClosed?.()) return
        const activeNonFg = new Set()
        try {
          for (const work of db.listWorks({ limit: 5000 })) {
            const isActive = !TERMINAL_STATUSES.has(work.status)
            if (isActive && work.kind !== 'foreground') activeNonFg.add(work.workId)
            if (isActive || work.parentWorkId === null) {
              const name = keptName(work.resultRef)
              if (name !== undefined) used.add(name)
              for (const legacy of Array.isArray(work.meta?.legacyResults) ? work.meta.legacyResults : []) {
                const legacyName = keptName(legacy?.file ?? legacy?.resultRef ?? legacy?.bodyRef)
                if (legacyName !== undefined) used.add(legacyName)
              }
            }
          }
          for (const call of db.listCalls({ limit: 5000 })) {
            if (!activeNonFg.has(call.parentWorkId)) continue
            const name = keptName(call.resultRef)
            if (name !== undefined) used.add(name)
          }
        } catch {
          return
        }
      }
      // Do not yield after reading the references: a retry can replace a file at the same path.
      for (const file of entries) {
        if (disposed || !writes()) return
        const name = keptName(file)
        if (name === undefined || used.has(name) || uncommittedStartupResults.has(name)) continue
        try { unlinkSync(resultPath(name)) } catch {}
      }
    })()
    activePrunes.add(run)
    run.then(
      () => activePrunes.delete(run),
      () => activePrunes.delete(run),
    )
    return run
  }

  async function waitForResultPrunes() {
    if (activePrunes.size > 0) await Promise.allSettled(activePrunes)
  }

  // --- Coordination DB helpers ---

  const executionKindOf = (botId) => {
    const cap = rt.localAgentCapability?.(botId)
    if (cap?.executionKind) return cap.executionKind
    const bot = rt.botOf(botId)
    const ref = bot?.model ?? bot?.appliedModel ?? rt.cachedDefault?.()
    return (rt.localAgentBadge?.(ref) !== undefined || rt.isLocalAgentRef?.(ref) === true) ? 'local_cli' : 'dsh'
  }

  function ensureForegroundWorkForBot(botId) {
    if (!hasCoordDb() || typeof botId !== 'string' || botId === '') return undefined
    const existing = rt.coordDb.getForegroundWork(botId)
    if (existing !== undefined) return existing
    if (!writableCoordDb()) return undefined
    const bot = rt.botOf(botId)
    return rt.coordDb.ensureForegroundWork({
      botId,
      workId: `fg:${botId}`,
      logicalAddress: foregroundAddress(botId),
      sessionId: rt.chatOf?.(botId) ?? botId,
      workspaceDir: bot?.workDir ?? rt.teamFolder?.(),
      executionKind: executionKindOf(botId),
      privacyScoped: bot?.private === true,
    }).work
  }

  // Maps a `coordDb` work + optional incoming call into a unified object that exposes
  // canonical SQLite fields alongside legacy compatibility aliases (`ref`, `from`, `to`, `state`).
  const mapWorkCompat = (work, call) => {
    if (work === undefined) return undefined
    const db = existingCoordDb()
    const incoming = call ?? (db !== null
      ? (db.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]
        ?? db.listCalls({ childWorkId: work.workId, limit: 1 })[0])
      : undefined)
    const openAsk = db !== null && !TERMINAL_STATUSES.has(work.status)
      ? db.listWaits({ workId: work.workId, kind: 'ask', status: 'open', limit: 1 })[0]
      : undefined
    const legacyState = TERMINAL_STATUSES.has(work.status)
      ? (work.status === 'stopped' ? 'cancelled' : work.status === 'done' ? 'closed' : 'failed')
      : work.status === 'paused' || work.status === 'needs_verification'
        ? 'paused'
        : openAsk !== undefined
          ? 'need_input'
          : 'open'
    return {
      ...work,
      id: work.workId,
      ref: work.workRef ?? undefined,
      from: incoming?.callerBotId ?? (work.parentWorkId && db !== null ? db.getWork(work.parentWorkId)?.botId : undefined),
      to: work.botId,
      parent: work.parentWorkId ?? undefined,
      room: work.roomId ?? undefined,
      toSession: work.sessionId ?? undefined,
      goal: work.title ?? undefined,
      state: legacyState,
      ...(openAsk?.meta?.question ? { question: openAsk.meta.question } : {}),
      ...(incoming ? { callId: incoming.callId, returnAddress: incoming.returnAddress } : {}),
    }
  }

  function findDbWork(refOrId) {
    const db = existingCoordDb()
    if (db === null) return undefined
    const key = String(refOrId ?? '').trim()
    if (key === '') return undefined
    const direct = db.getWork(key)
      ?? db.getWork(`handoff:${key}`)
      ?? db.getWork(`task:${key}`)
      ?? db.getWorkByLogicalAddress(key)
    if (direct !== undefined) return direct
    const ref = normalizeRef(key)
    if (ref !== undefined) {
      const byRef = db.getWorkByRef(ref)
      if (byRef !== undefined) return byRef
    }
    const call = db.getCall(key)
    if (call !== undefined) return db.getWork(call.childWorkId)
    return undefined
  }

  function resolveWork(refOrId) {
    const work = findDbWork(refOrId)
    if (work === undefined || TERMINAL_STATUSES.has(work.status)) return undefined
    const compat = mapWorkCompat(work)
    return { id: work.workId, work: compat, dbWork: work }
  }

  function closedWorkOf(refOrId) {
    const work = findDbWork(refOrId)
    if (work === undefined || !TERMINAL_STATUSES.has(work.status)) return undefined
    const compat = mapWorkCompat(work)
    const isAbandoned = work.status === 'stopped' && (work.error?.abandoned === true || abandonedCache.has(work.workId))
    return {
      id: work.workId,
      ref: work.workRef ?? undefined,
      from: compat.from,
      to: work.botId,
      status: isAbandoned ? 'abandoned' : work.status === 'stopped' ? 'cancelled' : work.status === 'done' ? 'closed' : 'failed',
      at: work.finishedAt ?? work.updatedAt,
      work: compat,
    }
  }

  const workRefOf = id => findDbWork(id)?.workRef ?? undefined
  const workStateOf = (id) => {
    const resolved = resolveWork(id)
    return resolved?.work?.state
  }

  // The work a turn does: the request it answers, or the work a result that came back goes on with.
  const workOf = (info) => {
    if (info === undefined) return undefined
    const direct = info.workId ?? (typeof info.coordWorkId === 'string' && !info.coordWorkId.startsWith('fg:') ? info.coordWorkId : undefined)
    if (direct !== undefined) return direct
    const raw = info.role === 'request' && info.audience !== 'user' ? info.exchangeId : info.work
    return typeof raw === 'string' && !raw.startsWith('fg:') ? raw : undefined
  }

  function resolveWorkForSession(sessionId, { ensureForeground = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const db = ensureForeground ? (hasCoordDb() ? rt.coordDb : null) : existingCoordDb()
    if (db === null) return undefined
    const liveEntry = rt.live?.get(sessionId)
    const liveInfo = liveEntry?.info
    // Honor an explicit `coordWorkId` on the active turn (including `fg:<botId>` foreground
    // turns) before falling back to session-wide lookup so an unrelated queued/waiting task
    // work sharing the Bot's chat session can never hijack `parentWorkId`.
    if (typeof liveInfo?.coordWorkId === 'string' && liveInfo.coordWorkId !== '') {
      const fromCoord = db.getWork(liveInfo.coordWorkId)
      if (fromCoord !== undefined && !TERMINAL_STATUSES.has(fromCoord.status)) return fromCoord
    }
    const activeId = workOf(liveInfo)
    if (activeId !== undefined) {
      const fromLive = findDbWork(activeId)
      if (fromLive !== undefined && !TERMINAL_STATUSES.has(fromLive.status)) return fromLive
    }
    const taskOwner = rt.taskOwners?.get(sessionId)
    if (taskOwner?.taskId) {
      const taskWork = db.getWork(`task:${taskOwner.taskId}`) ?? db.getWorkBySessionId(sessionId)
      if (taskWork !== undefined && !TERMINAL_STATUSES.has(taskWork.status)) return taskWork
    }
    const groupOwner = rt.groupOwners?.get(sessionId)
    const ownChatBotId = !taskOwner && !groupOwner
      ? (rt.chatOwners?.get(sessionId) ?? (() => {
          const sidBot = rt.selfOf?.(sessionId)
          return sidBot !== undefined && rt.chatOf?.(sidBot) === sessionId ? sidBot : undefined
        })())
      : undefined
    if (ownChatBotId !== undefined) {
      // A direct user turn in a Bot's own chat always belongs to its foreground work, never
      // to a queued/waiting/paused delegated `task` work bound to the same chat session.
      const isDirectUserTurn = liveEntry?.turn !== undefined && (liveEntry.userInput === true || liveInfo === undefined)
      if (!isDirectUserTurn) {
        const runningBySession = db.getWorkBySessionId(sessionId)
        if (runningBySession !== undefined && runningBySession.status === 'running') return runningBySession
      }
      const fg = db.getForegroundWork(ownChatBotId)
      if (fg !== undefined) return fg
      if (ensureForeground) return ensureForegroundWorkForBot(ownChatBotId)
      return undefined
    }
    const bySession = db.getWorkBySessionId(sessionId)
    if (bySession !== undefined && !TERMINAL_STATUSES.has(bySession.status)) return bySession
    if (groupOwner?.roomId && groupOwner?.botId) {
      const roomWork = db.getWorkByLogicalAddress(roomMemberAddress(groupOwner.roomId, groupOwner.botId))
      if (roomWork !== undefined && !TERMINAL_STATUSES.has(roomWork.status)) return roomWork
    }
    const botId = rt.selfOf?.(sessionId)
    if (botId !== undefined) {
      const fg = db.getForegroundWork(botId)
      if (fg !== undefined) return fg
      if (ensureForeground) return ensureForegroundWorkForBot(botId)
    }
    return undefined
  }

  // Walks upstream along open `call` waits and calls to find every Bot currently waiting
  // (directly or transitively) on any work in `workIds`.
  function upstreamOf(workIds) {
    const bots = new Set()
    const db = existingCoordDb()
    if (db === null) return bots
    const queue = []
    const visited = new Set()
    for (const rawId of workIds ?? []) {
      const work = findDbWork(rawId)
      if (work !== undefined && !visited.has(work.workId)) {
        visited.add(work.workId)
        queue.push(work.workId)
      }
    }
    while (queue.length > 0) {
      const currentId = queue.shift()
      const incomingWaits = db.listWaits({ targetWorkId: currentId, kind: 'call', status: 'open', limit: 200 })
      for (const wait of incomingWaits) {
        const parent = db.getWork(wait.workId)
        if (parent !== undefined && !TERMINAL_STATUSES.has(parent.status)) {
          if (parent.botId) bots.add(parent.botId)
          if (!visited.has(parent.workId)) {
            visited.add(parent.workId)
            queue.push(parent.workId)
          }
        }
      }
      const incomingCalls = db.listCalls({ childWorkId: currentId, status: 'open', limit: 200 })
      for (const call of incomingCalls) {
        if (call.callerBotId) bots.add(call.callerBotId)
        if (call.parentWorkId && !visited.has(call.parentWorkId)) {
          visited.add(call.parentWorkId)
          queue.push(call.parentWorkId)
        }
      }
    }
    return bots
  }

  // Admission dedup scan (#2551/#2359), called INSIDE the admission transaction so it is
  // atomic with the write it guards: a delegation collides only with an active work of the
  // SAME callee Bot carrying the same goal key or overlapping claim keys. The query is
  // indexed on `(bot_id, status)` and scoped to that one Bot: no team-wide scan, and no
  // cross-Bot false positives where different Bots legitimately reference the same issue
  // for different jobs. Claims auto-release when their work settles, so completed/cancelled
  // work never blocks re-assignment.
  //
  // Privacy isolation is strict: a `privacyScoped` work never matches for an outside caller
  // (its goal, references and even its work ref must not leak through the refusal message),
  // and a private Bot's foreground inbox only matches input the same caller sent.
  //
  // Whether the caller may be TOLD about the matched work. Dedup itself is independent of
  // disclosure: a collision with work the caller cannot see still protects (a second
  // execution would duplicate its side effects), but its work ref, id, status and where it
  // runs never cross into the refusal. Group work is visible to the room's members (a
  // non-member does not even know the group exists); private foreground input is visible
  // only to the sender of that input.
  const callerSeesWork = (work, room, callerBotId) => {
    if (work.roomId !== undefined && work.roomId !== null) {
      if (room === undefined) return false
      return rt.isMain?.(callerBotId) === true || room.members.includes(callerBotId)
    }
    return true
  }

  // The foreground input the callee is actively working on, read straight from the live
  // session: a direct USER prompt lands in the session event log / DSH inbox queue and is
  // NEVER mirrored into the SQLite coordination inbox, so scanning inbox rows alone misses
  // exactly the #2359 case (the user asked the Bot itself, and a peer delegation re-ran it).
  const foregroundInputTexts = (botId) => {
    const texts = []
    const bot = rt.botOf(botId)
    for (const sessionId of [...new Set(bot === undefined ? [rt.chatOf?.(botId)] : ownChatSessions(bot))]) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
      const events = agent?.session?.snapshotEvents?.() ?? agent?.session?.events ?? []
      const lastStart = events.findLastIndex(ev => ev?.type === 'turn/start')
      const turnEvents = lastStart === -1 ? [] : events.slice(lastStart + 1)
      if (rt.live?.get?.(sessionId)?.turn !== undefined) {
        for (const ev of turnEvents) {
          if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
            const text = textOf(ev.data?.content ?? ev.data?.message?.content)
            if (text.trim() !== '') texts.push(text)
          }
        }
      }
      // User input still queued in the session inbox is about to drive the next turn:
      // a delegation for the same task would parallelize it the same way.
      for (const lane of [agent?.inbox?.nextTurn, agent?.inbox?.nextStep]) {
        for (const msg of Array.isArray(lane) ? lane : []) {
          if (msg?.source?.kind !== 'user') continue
          const text = textOf(msg.content)
          if (text.trim() !== '') texts.push(text)
        }
      }
    }
    return texts
  }

  // Every unread `request`/`revise` inbox row of the work, regardless of count: fixed-limit
  // ascending reads silently truncate the tail (the 11th unread row never matched, and the
  // "latest" row read backwards was simply the oldest ten's last), so reads paginate to the end.
  const inboxRequestsOf = (db, workId) => {
    const rows = []
    const seen = new Set()
    let afterSeq = 0
    while (true) {
      const page = db.listInbox(workId, { afterSeq, unreadOnly: true, includeNotes: false, limit: 500 })
      if (page.length === 0) break
      for (const msg of page) {
        if (msg.seq <= afterSeq || seen.has(msg.seq)) break
        seen.add(msg.seq)
        if (msg.kind === 'request' || msg.kind === 'revise') rows.push(msg)
      }
      const maxSeq = Math.max(...page.map(msg => msg.seq))
      if (maxSeq <= afterSeq || page.length < 500) break
      afterSeq = maxSeq
    }
    return rows
  }

  // The rows the active execution was dispatched on (delivered or consumed, still driving
  // the running turn). Batch membership is an exact SEQUENCE range, never a timestamp
  // inference: `(claimed_from_seq, max(claimed_inbox_seq, last_delivered_seq)]`.
  // `claimed_from_seq` freezes the waking claim batch boundary at claim time — independent
  // of `last_consumed_seq`, which `capConsumedWatermark` may hold behind an earlier unread
  // session-scoped note — so rows of a completed earlier batch can NEVER be misclassified
  // as in-flight, not even when an ack and the next claim land in the same millisecond or
  // an unread scoped note sits at a lower seq. Any request/revise row already read or
  // dropped inside a non-contiguous claimed span is listed in `meta.claimedPriorReadSeqs`
  // and excluded here. A `queued` (unclaimed) work has no active batch at all: only its
  // unread rows are pending. Timestamps play no role: `read_at` is not monotonic across
  // claims (one millisecond can hold an ack and the next claim) and `claimed_at` is NULL on
  // an unclaimed work, so either inference collapses exactly in the cases that matter.
  // Rows claimed before the `claimed_from_seq` column existed (NULL) skip this scan —
  // strictly narrower than the old timestamp guess, and transient until the next claim.
  const inflightRequestsOf = (db, work) => {
    if (work.status !== 'running') return []
    const fromSeq = work.claimedFromSeq
    if (!Number.isInteger(fromSeq)) return []
    const upto = Math.max(work.claimedInboxSeq ?? 0, work.lastDeliveredSeq ?? 0)
    if (upto <= fromSeq) return []
    const priorRead = Array.isArray(work.meta?.claimedPriorReadSeqs) && work.meta.claimedPriorReadSeqs.length > 0
      ? new Set(work.meta.claimedPriorReadSeqs)
      : undefined
    const rows = []
    let afterSeq = Math.max(0, fromSeq)
    while (true) {
      const page = db.listInbox(work.workId, { afterSeq, includeNotes: false, limit: 500 })
      if (page.length === 0) break
      let maxSeq = afterSeq
      for (const msg of page) {
        if (msg.seq <= afterSeq) continue
        maxSeq = Math.max(maxSeq, msg.seq)
        if (msg.seq <= fromSeq || msg.seq > upto) continue
        if (priorRead?.has(msg.seq)) continue
        if (msg.kind !== 'request' && msg.kind !== 'revise') continue
        rows.push(msg)
      }
      if (maxSeq >= upto || page.length < 500) break
      afterSeq = maxSeq
    }
    return rows
  }

  // Foreground work is NOT skipped (#2359): when the callee is actively executing a
  // matching prompt in its own chat — a direct user prompt in the live session, or an
  // unread / in-flight `request`/`revise` inbox message — a background delegation for the
  // same task would parallelize exactly that execution, so it collides and merges into the
  // foreground inbox instead.
  function scanDuplicateAdmission(db, { calleeBotId, goalKey, claimKeys = [], excludeWorkId, callerBotId, excludeExchangeId } = {}) {
    const keys = [...new Set(claimKeys.filter(key => typeof key === 'string' && key !== ''))]
    if (goalKey === undefined && keys.length === 0) return { collision: undefined }
    const works = db.listWorks({ botId: calleeBotId, activeOnly: true, limit: 1000 })
    const roster = Object.values(rt.state?.bots ?? {})
    const scanText = (text) => {
      if (typeof text !== 'string' || text.trim() === '') return undefined
      if (goalKey !== undefined && normalizeGoalKey(stripLeadingMentions(text, roster)) === goalKey) return { via: 'goal' }
      const textKeys = extractClaimKeys(text)
      const overlap = claimKeyIntersection(keys, textKeys)
      if (overlap.length > 0 && claimScopesOverlap(keys, textKeys)) return { via: 'claim', overlap }
      return undefined
    }
    // A direct USER prompt the callee is executing lives only in the live session — never
    // in any SQLite row — so this scan runs even when the Bot has NO foreground Work row at
    // all (a brand-new Bot answering its first message). The collision still reports the
    // foreground work: when none exists yet, the scan ensures it (the row is the Bot's
    // single input surface and would be created by the first inbox write anyway), so the
    // repeated input can merge there and the refusal names where the execution runs.
    const fgRow = db.getForegroundWork?.(calleeBotId)
    const activeFg = fgRow !== undefined && !TERMINAL_STATUSES.has(fgRow.status) && fgRow.status !== 'stopping' ? fgRow : undefined
    const fgPrivate = activeFg?.privacyScoped === true
      || (activeFg === undefined && rt.botOf(calleeBotId)?.private === true)
    const fgOrigCaller = activeFg?.meta?.callerBotId
      ?? (activeFg !== undefined ? db.listCalls({ childWorkId: activeFg.workId, limit: 1 })[0]?.callerBotId : undefined)
    const fgInvisibleToCaller = fgPrivate === true && (callerBotId === undefined || fgOrigCaller !== callerBotId)
    if (!fgInvisibleToCaller) {
      for (const text of foregroundInputTexts(calleeBotId)) {
        const hit = scanText(text)
        if (hit !== undefined) {
          const ensured = activeFg ?? ensureForegroundWorkForBot(calleeBotId)
          if (ensured !== undefined) {
            const room = ensured.roomId !== undefined && ensured.roomId !== null ? rt.roomOf?.(ensured.roomId) : undefined
            return { collision: { work: ensured, via: hit.via, overlap: hit.overlap, foregroundInput: true, callerSees: callerSeesWork(ensured, room, callerBotId) } }
          }
        }
      }
    }
    for (const work of works) {
      if (work.workId === excludeWorkId || work.status === 'stopping' || work.originKind === 'request_dedup') continue
      if (work.privacyScoped === true) {
        // A private work is invisible outside its own exchange: it never matches an
        // outside caller, so nothing about it can leak into a refusal.
        const origCaller = work.meta?.callerBotId
          ?? db.listCalls({ childWorkId: work.workId, limit: 1 })[0]?.callerBotId
        if (callerBotId === undefined || origCaller !== callerBotId) continue
      }
      const room = work.roomId !== undefined && work.roomId !== null ? rt.roomOf?.(work.roomId) : undefined
      const callerSees = callerSeesWork(work, room, callerBotId)
      if (work.kind === 'foreground') {
        const candidates = inboxRequestsOf(db, work.workId)
        // `inflightRequestsOf` self-gates on `status === 'running'` and exact sequence
        // bounds: a `queued` work contributes nothing here — its pending input is the
        // unread rows above, never rows an earlier batch already consumed.
        for (const msg of inflightRequestsOf(db, work)) {
          if (!candidates.some(row => row.seq === msg.seq)) candidates.push(msg)
        }
        const fgMetaKeys = Array.isArray(work.meta?.claimKeys) ? work.meta.claimKeys : []
        if (goalKey !== undefined && typeof work.meta?.goalKey === 'string' && work.meta.goalKey === goalKey) {
          return { collision: { work, via: 'goal', callerSees } }
        }
        if (fgMetaKeys.length > 0 && claimScopesOverlap(keys, fgMetaKeys)) {
          return { collision: { work, via: 'claim', overlap: claimKeyIntersection(keys, fgMetaKeys), callerSees } }
        }
        for (const msg of candidates) {
          // A private Bot's foreground inbox matches only input the same caller sent:
          // anything else is invisible across the privacy boundary.
          if (work.privacyScoped === true && msg.senderBotId !== callerBotId) continue
          if (goalKey !== undefined && typeof msg.payload?.goalKey === 'string' && msg.payload.goalKey === goalKey) {
            return { collision: { work, via: 'goal', foregroundSeq: msg.seq, callerSees } }
          }
          const msgKeys = Array.isArray(msg.payload?.claimKeys)
            ? msg.payload.claimKeys.filter(key => typeof key === 'string' && key !== '')
            : []
          if (msgKeys.length > 0 && claimScopesOverlap(keys, msgKeys)) {
            return { collision: { work, via: 'claim', overlap: claimKeyIntersection(keys, msgKeys), foregroundSeq: msg.seq, callerSees } }
          }
          const hit = scanText(msg.payload?.text ?? msg.bodyPreview ?? '')
          if (hit !== undefined) return { collision: { work, via: hit.via, overlap: hit.overlap, foregroundSeq: msg.seq, callerSees } }
        }
        continue
      }
      const wGoal = typeof work.meta?.goalKey === 'string' ? work.meta.goalKey : undefined
      const wKeys = Array.isArray(work.meta?.claimKeys) ? work.meta.claimKeys.filter(key => typeof key === 'string' && key !== '') : []
      if (goalKey !== undefined && wGoal !== undefined && wGoal === goalKey) {
        return { collision: { work, via: 'goal', callerSees } }
      }
      if (wKeys.length > 0 && claimScopesOverlap(keys, wKeys)) {
        return { collision: { work, via: 'claim', overlap: claimKeyIntersection(keys, wKeys), callerSees } }
      }
    }
    // An invite in a group — already waking the callee in an active round or queued in a
    // post the next round will consume — executes the task without any work row of its own,
    // so work scans alone miss it and a private delegation re-ran the task in parallel.
    // The collision carries no work: nothing can merge (the group execution reads the room
    // log, which the private input never reaches), so the refusal protects without
    // pretending the input joined anything. Privacy is strict in both directions: a private
    // Bot's invite matches only for the poster that caused it, and a non-member caller is
    // protected but told nothing about the room.
    for (const invite of rt.scanGroupInvites?.(calleeBotId, { excludeExchangeId }) ?? []) {
      const room = rt.roomOf?.(invite.roomId)
      if (room === undefined) continue
      if (rt.botOf(calleeBotId)?.private === true && (callerBotId === undefined || invite.posterId !== callerBotId)) continue
      const hit = scanText(invite.text)
      if (hit !== undefined) {
        const callerSees = rt.isMain?.(callerBotId) === true || room.members.includes(callerBotId)
        return { collision: { via: hit.via, overlap: hit.overlap, invite, callerSees } }
      }
    }
    return { collision: undefined }
  }

  const duplicateRefusal = ({ collision, calleeBotId, merged, goalKey, mergeSkipped }) => {
    const existing = collision?.work
    // Disclosure boundary: the refusal names work ids, refs, statuses and where the existing
    // execution lives only when the caller is allowed to see that work at all (a room member
    // for group work). An outside caller gets the fact that the task is already underway —
    // never the invisible group's work id, ref or `room_log` handling.
    const visible = collision?.callerSees !== false
    const ref = visible && existing?.workRef !== undefined && existing?.workRef !== null ? ` #${existing.workRef}` : ''
    const targetName = nameOf(calleeBotId) ?? calleeBotId ?? 'the target Bot'
    const place = collision?.invite !== undefined
      ? (visible ? 'in the group' : '')
      : existing?.kind === 'foreground' ? 'in its own chat' : visible ? `as work${ref}` : ''
    const held = mergeSkipped === 'held'
    const stateWord = held
      ? (existing?.status === 'needs_verification' ? 'paused (needs verification)' : 'paused')
      : undefined
    const message = collision?.via === 'goal'
      ? held && visible
        ? `Not sent: ${targetName} already has this exact task as work${ref}, which is ${stateWord}, so it was not started a second time (a second execution would duplicate its side effects).`
        : `Not sent: ${targetName} is already executing this exact task${place === '' ? '' : ` ${place}`}, so it was not started a second time (a second execution would duplicate its side effects).`
      : held && visible
        ? `Not sent: ${targetName} already claimed ${(collision?.overlap ?? []).join(', ')}${existing !== undefined ? ` in work${ref}` : ''}, which is ${stateWord} — this task overlaps with it, so it was not started a second time (a second execution would duplicate its side effects).`
        : `Not sent: ${targetName} already claimed ${(collision?.overlap ?? []).join(', ')}${existing !== undefined && place !== '' ? ` ${place}` : ''} — this task overlaps with it, so it was not started a second time (a second execution would duplicate its side effects).`
    const tail = merged
      ? ' What you sent was added as a revision to that work: the existing execution reads it, so nothing is lost and nothing runs twice.'
      : held && visible
        ? ' Nothing was delivered anywhere: the work is suspended, so added input would sit unread. Cancel the existing work first, or rephrase the goal so it does not name the same references.'
        : mergeSkipped === 'destination_mismatch' && visible
          ? ` Nothing was delivered anywhere: that existing work replies to its original caller or group rather than directly to the user in ${targetName}'s chat. Wait for its result or cancel the existing work first if you want a user-facing reply.`
          : mergeSkipped === 'room_log' && visible
          ? ' Nothing was delivered anywhere: the existing group execution reads the room log, where this message already stands. If this really is a separate task, cancel the existing work first or rephrase the goal so it does not name the same references.'
          : collision?.invite !== undefined
            ? (visible
              ? ' Nothing was delivered anywhere: input for that execution goes through the group. If this really is a separate task, rephrase the goal so it does not name the same references.'
              : ' Nothing was delivered anywhere. If this really is a separate task, rephrase the goal so it does not name the same references.')
            : ' Nothing was delivered anywhere. If this really is a separate task, cancel the existing work first or rephrase the goal so it does not name the same references.'
    const error = new CoordinationError('coordination/duplicate_goal', `${message}${tail}`, {
      ...(visible ? {
        existingWorkId: existing?.workId,
        existingWorkRef: existing?.workRef,
        ...(mergeSkipped !== undefined ? { mergeSkipped } : {}),
        ...(held ? { existingStatus: existing?.status } : {}),
      } : {}),
      callerSees: visible,
      executorBotId: existing?.botId ?? collision?.ownerBotId,
      via: collision?.via,
      merged,
      goalKey,
    })
    // Idempotency truth for `requests.js` (#P1): a duplicate refusal is definitive, never
    // `uncertain`. When the input was actually merged into the existing execution it WAS
    // delivered (a same-request_id retry must replay the receipt, never spawn the work);
    // when nothing was delivered anywhere it is cleanly `unsent` and the name is free.
    error.requestOutcome = merged === true ? 'delivered' : 'unsent'
    error.requestReceipt = error.message
    return error
  }

  // Creates a tracked delegation (`childWork + call + wait(kind='call') + initial inbox(request)`)
  // in a single atomic SQLite transaction, enforcing wait-graph cycle detection (both work-level
  // and Bot-level) and privacy boundaries. Admission dedup (#2551/#2359) refuses a second active
  // work for the same `(callee, goal)` or overlapping claim keys BEFORE any child work exists:
  // the caller's content is merged as a revision into the existing execution (never re-executed,
  // never lost) for same-Bot duplicates, and the refusal names the existing executor.
  function createCall({
    workId,
    callId,
    parentWorkId,
    callerBotId,
    calleeBotId,
    returnAddr,
    visibleScope,
    roomId,
    explicitPublish = false,
    title,
    imOrigin,
    priority = 'interactive',
    workspaceDir,
    workspaceMode,
    initialMessage,
    meta,
    sessionId,
    deferSessionBind = false,
    assignRef = true,
  }) {
    if (!writableCoordDb()) {
      throw new CoordinationError('coordination/readonly', 'Coordination database is not writable')
    }
    const callerBot = rt.botOf(callerBotId)
    const calleeBot = rt.botOf(calleeBotId)
    const cleanOrigin = normalizeImOrigin(imOrigin)
    const privacyScoped = Boolean(callerBot?.private === true || calleeBot?.private === true)
    const effectiveScope = visibleScope ?? (privacyScoped ? 'private' : (roomId ? 'room' : 'direct'))
    const roster = Object.values(state.bots ?? {})
    const goalKey = normalizeGoalKey(stripLeadingMentions(String(title ?? ''), roster))
    const claimKeys = extractClaimKeys(String(title ?? ''))

    const outcome = rt.coordDb.transaction(() => {
      const parent = (parentWorkId ? rt.coordDb.getWork(parentWorkId) : undefined)
        ?? ensureForegroundWorkForBot(callerBotId)
      if (parent === undefined) {
        throw new CoordinationError('coordination/not_found', `Parent work for caller ${callerBotId} not found`)
      }

      const id = workId ?? `w_${randomUUID()}`
      // Content-level dedup: refuse a second executor for the same task. The initial
      // message becomes a revision of the existing work so the input is merged into the
      // single execution instead of spawning a parallel one (#2359: a notice turned into
      // a fresh background session re-ran the same side-effecting commands) — but ONLY when
      // the existing execution can actually consume a revision: never a group `room_work`
      // (its inbox is skipped, the callee reads the room log), never a `paused` /
      // `needs_verification` work (input there would sit unread while the refusal pretends
      // it merged), and never across caller/room authorization boundaries.
      const scan = scanDuplicateAdmission(rt.coordDb, { calleeBotId, goalKey, claimKeys, excludeWorkId: id, callerBotId })
      if (scan.collision !== undefined) {
        const collisionWork = scan.collision.work
        const initPayload = initialMessage?.payload ?? {}
        const initText = typeof initPayload.text === 'string' ? initPayload.text : (initialMessage?.bodyPreview ?? '')
        const cleanReviseText = stripLeadingMentions(initText, roster).trim()
        const reviseExchangeId = initPayload.pairExchange?.id ?? `revise:${id}`
        const merge = initialMessage === undefined
          ? { merged: false, skipped: 'no_message' }
          : mergeDuplicateRevision(rt.coordDb, {
              existing: collisionWork,
              callerBotId,
              roomId,
              text: cleanReviseText,
              dedupKey: initialMessage.dedupKey !== undefined ? `revise:${initialMessage.dedupKey}` : `revise:call:${id}`,
              senderAddress: initialMessage.senderAddress ?? parent.logicalAddress ?? foregroundAddress(callerBotId),
              senderBotId: initialMessage.senderBotId ?? callerBotId,
              senderName: callerBot?.name ?? 'a teammate',
              extraPayload: {
                source: initPayload.source ?? {},
                ...(Array.isArray(initPayload.files) && initPayload.files.length > 0 ? { files: initPayload.files } : {}),
                ...(initPayload.length !== undefined ? { length: initPayload.length } : {}),
                ...(collisionWork !== undefined && callerBotId !== calleeBotId ? {
                  pairExchange: {
                    id: reviseExchangeId,
                    from: callerBotId,
                    to: calleeBotId,
                    work: collisionWork.workId,
                  },
                } : {}),
              },
            })
        return {
          duplicate: {
            collision: scan.collision,
            merged: merge.merged === true,
            mergeSkipped: merge.skipped,
            mergedWorkId: merge.merged === true ? collisionWork?.workId : undefined,
            shouldKick: merge.merged === true && !(collisionWork?.kind === 'task' && collisionWork?.status === 'idle'),
            ...(merge.merged === true && collisionWork !== undefined && callerBotId !== calleeBotId ? {
              pairRecord: {
                id: reviseExchangeId,
                from: callerBotId,
                to: calleeBotId,
                role: 'request',
                text: cleanReviseText,
                sessionId: collisionWork.sessionId ?? rt.chatOf?.(calleeBotId),
                workRef: collisionWork.workRef ?? undefined,
                work: collisionWork.workId,
                ...(Array.isArray(initPayload.files) && initPayload.files.length > 0 ? { files: initPayload.files } : {}),
                ...(initPayload.length !== undefined ? { length: initPayload.length } : {}),
                ...(roomId ? { roomId } : {}),
              },
            } : {}),
          },
        }
      }
      // Bot-level cycle guard: refuse delegating back to a Bot already waiting on this work chain.
      const waitingBots = upstreamOf([parent.workId])
      if (waitingBots.has(calleeBotId)) {
        throw new CoordinationError(
          'coordination/wait_cycle',
          `Delegation from ${callerBotId} (${parent.workId}) to ${calleeBotId} would form a wait cycle`,
          { suggestedAction: 'ask', upstreamBotId: calleeBotId, parentWorkId: parent.workId },
        )
      }

      const cId = callId ?? `c_${id}`
      const ref = assignRef && roomId === undefined ? nextWorkRef() : undefined
      const effectiveReturn = returnAddr ?? parent.logicalAddress ?? foregroundAddress(callerBotId)
      const childAddress = roomId ? roomMemberAddress(roomId, calleeBotId) : taskAddress(id)
      const childPrivacy = privacyScoped || parent.privacyScoped === true
      const effectiveSessionId = deferSessionBind
        ? sessionId
        : (sessionId ?? (roomId ? rt.roomOf(roomId)?.sessions?.[calleeBotId] : rt.chatOf?.(calleeBotId)))
      const callerDisplayName = callerBot?.name ?? 'teammate'

      const { work: childWork } = rt.coordDb.createWork({
        workId: id,
        ...(ref !== undefined ? { workRef: ref } : {}),
        botId: calleeBotId,
        kind: roomId ? 'room_work' : 'task',
        logicalAddress: childAddress,
        status: 'idle',
        priority,
        parentWorkId: parent.workId,
        ...(roomId ? { roomId } : {}),
        ...(typeof title === 'string' && title.trim() !== '' ? { title: headOf(title.trim().replace(/\s+/g, ' '), 80) } : {}),
        originKind: roomId ? 'group' : 'bot',
        ...(cleanOrigin ? { imOrigin: cleanOrigin } : {}),
        visibility: childPrivacy ? 'private' : effectiveScope,
        privacyScoped: childPrivacy,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        executionKind: executionKindOf(calleeBotId),
        workspaceDir: workspaceDir ?? calleeBot?.workDir ?? rt.teamFolder?.(),
        workspaceMode: workspaceMode ?? ((workspaceDir ?? calleeBot?.workDir ?? rt.teamFolder?.()) ? 'write' : 'isolated'),
        meta: {
          ...(meta ?? {}),
          ...(deferSessionBind ? { pendingSessionBind: true } : {}),
          callerBotId,
          returnAddress: effectiveReturn,
          ...(goalKey !== undefined ? { goalKey } : {}),
          ...(claimKeys.length > 0 ? { claimKeys } : {}),
        },
      })

      const initPayload = initialMessage?.payload ?? {}
      const initText = typeof initPayload.text === 'string' ? initPayload.text : (initialMessage?.bodyPreview ?? '')
      const defaultRendered = initText !== ''
        ? `[Work${ref ? ` #${ref}` : ''} from ${callerDisplayName} · reply closes work; call ask_back if blocked]\n${initText}`
        : undefined
      const callRes = rt.coordDb.createCall({
        callId: cId,
        parentWorkId: parent.workId,
        childWorkId: childWork.workId,
        callerBotId,
        calleeBotId,
        returnAddress: effectiveReturn,
        visibleScope: childPrivacy && !explicitPublish && effectiveScope === 'room' ? 'private' : effectiveScope,
        ...(roomId ? { roomId } : {}),
        explicitPublish,
        initialMessage: initialMessage === undefined
          ? undefined
          : {
              ...initialMessage,
              senderAddress: initialMessage.senderAddress ?? effectiveReturn,
              senderBotId: initialMessage.senderBotId ?? callerBotId,
              payload: {
                ...initPayload,
                ...(initPayload.renderedText === undefined && defaultRendered !== undefined ? { renderedText: defaultRendered } : {}),
                source: {
                  senderName: callerDisplayName,
                  ...(initPayload.source ?? {}),
                },
                workId: childWork.workId,
                callId: cId,
                ...(ref ? { workRef: ref } : {}),
                returnAddress: effectiveReturn,
              },
            },
        meta,
      })

      return {
        ...callRes,
        work: callRes.childWork,
        workId: childWork.workId,
        workRef: ref,
        returnAddress: effectiveReturn,
      }
    })
    if (outcome?.duplicate !== undefined) {
      if (outcome.duplicate.pairRecord !== undefined) {
        recordPairExchangeBestEffort({
          ...outcome.duplicate.pairRecord,
          delivered: typeof rt.markPairExchangeDelivered !== 'function',
        }, 'duplicate call')
      }
      // The transaction has committed, so a merged revision is durable: wake the callee's
      // scheduler so an idle/queued/waiting work actually picks the revision up promptly
      // instead of waiting for the next unrelated tick.
      if (outcome.duplicate.shouldKick === true && outcome.duplicate.mergedWorkId !== undefined) {
        void rt.kickScheduler?.({ botId: calleeBotId, workId: outcome.duplicate.mergedWorkId })?.catch?.(() => {})
      }
      throw duplicateRefusal({
        collision: outcome.duplicate.collision,
        calleeBotId,
        merged: outcome.duplicate.merged,
        goalKey,
        mergeSkipped: outcome.duplicate.mergeSkipped,
      })
    }
    return outcome
  }

  // Compatibility wrapper for callers that still invoke `rt.openWork(id, opts)`.
  function openWork(id, { from, to, parent, fromRoom, room, name, child, fromPart, toSession, toTaskId, imOrigin, goal } = {}) {
    if (!writableCoordDb() || typeof id !== 'string' || id === '') return undefined
    const ownerBot = to ?? from
    if (!ownerBot) return undefined
    if (from && to && room === undefined && child === undefined) {
      const parentWork = (parent ? findDbWork(parent) : undefined)
        ?? (fromPart ? resolveWorkForSession(fromPart) : undefined)
        ?? ensureForegroundWorkForBot(from)
      const res = createCall({
        workId: id,
        parentWorkId: parentWork?.workId,
        callerBotId: from,
        calleeBotId: to,
        returnAddr: returnAddress(rt, { fromRoom, fromPart, botId: from, workId: parentWork?.workId }),
        title: goal ?? name,
        imOrigin,
        sessionId: toSession,
        meta: { ...(toTaskId ? { taskId: toTaskId } : {}), ...(fromRoom ? { fromRoom } : {}), ...(fromPart ? { fromPart } : {}) },
      })
      return mapWorkCompat(res.work, res.call)
    }
    const parentWork = parent ? findDbWork(parent) : undefined
    const bot = rt.botOf(ownerBot)
    const cleanOrigin = normalizeImOrigin(imOrigin)
    const { work } = rt.coordDb.createWork({
      workId: id,
      botId: ownerBot,
      kind: room ? 'room_work' : 'task',
      logicalAddress: room ? roomMemberAddress(room, ownerBot) : taskAddress(id),
      status: 'idle',
      priority: 'background',
      ...(parentWork ? { parentWorkId: parentWork.workId } : {}),
      ...(room ? { roomId: room } : {}),
      ...(typeof (goal ?? name) === 'string' && (goal ?? name).trim() !== '' ? { title: headOf(String(goal ?? name).trim().replace(/\s+/g, ' '), 80) } : {}),
      originKind: child ? 'task' : room ? 'group' : 'bot',
      ...(cleanOrigin ? { imOrigin: cleanOrigin } : {}),
      privacyScoped: bot?.private === true,
      ...(toSession ? { sessionId: toSession } : {}),
      executionKind: executionKindOf(ownerBot),
      workspaceDir: bot?.workDir ?? rt.teamFolder?.(),
      meta: {
        ...(name ? { name } : {}),
        ...(child ? { child, taskId: toTaskId ?? child } : {}),
        ...(fromRoom ? { fromRoom } : {}),
        ...(fromPart ? { fromPart } : {}),
      },
    })
    if (parentWork !== undefined && from !== undefined) {
      rt.coordDb.createCall({
        callId: `c_${id}`,
        parentWorkId: parentWork.workId,
        childWorkId: work.workId,
        callerBotId: from,
        calleeBotId: ownerBot,
        returnAddress: returnAddress(rt, { fromRoom, fromPart, botId: from, workId: parentWork.workId }) ?? parentWork.logicalAddress,
        visibleScope: bot?.private === true ? 'private' : (room ? 'room' : 'direct'),
        ...(room ? { roomId: room } : {}),
      })
    }
    return mapWorkCompat(work)
  }

  function setWorkTargetSession(id, toSession) {
    if (!writableCoordDb()) return
    const work = findDbWork(id)
    if (work === undefined) return
    rt.coordDb.rebindSession(work.workId, toSession || null)
  }

  // Worker asks the caller a blocking question without closing the work.
  // Enforces ask-cycle detection via `rt.coordDb.askBack`; no hardcoded round limit.
  function askBackWork(idOrRef, question, { bodyRef, bodyPreview, payload, meta } = {}) {
    if (!writableCoordDb()) return { error: 'readonly' }
    const work = findDbWork(idOrRef)
    if (work === undefined) return { error: 'not_found' }
    if (TERMINAL_STATUSES.has(work.status)) return { error: `state_${work.status}`, work: mapWorkCompat(work) }
    const call = rt.coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]
    const targetWorkId = call?.parentWorkId ?? work.parentWorkId
    if (!targetWorkId) return { error: 'no_caller', work: mapWorkCompat(work) }
    const targetWork = rt.coordDb.getWork(targetWorkId)
    if (targetWork === undefined || TERMINAL_STATUSES.has(targetWork.status)) {
      return { error: 'caller_terminal', work: mapWorkCompat(work) }
    }
    const fullQuestion = String(question ?? '').trim()
    const boundedQuestion = headOf(fullQuestion, 400)
    const workerName = nameOf(work.botId) ?? 'teammate'
    const tag = work.workRef ? ` #${work.workRef}` : ''
    try {
      const res = rt.coordDb.askBack({
        askerWorkId: work.workId,
        targetWorkId,
        bodyRef,
        bodyPreview: bodyPreview ?? boundedQuestion,
        payload: {
          role: 'ask_back',
          askWork: work.workId,
          ...(work.workRef ? { workRef: work.workRef } : {}),
          question: fullQuestion,
          renderedText: `[Work${tag} · ${workerName} asks before continuing · call answer_work to unblock or cancel_work to stop]\n${payload?.text ?? fullQuestion}`,
          source: {
            askWork: work.workId,
            senderName: workerName,
            ...(work.workRef ? { workRef: work.workRef } : {}),
            ...(payload?.source ?? {}),
          },
          ...(payload ?? {}),
        },
        meta: {
          question: boundedQuestion,
          ...(call ? { callId: call.callId, callerBotId: call.callerBotId } : {}),
          ...(meta ?? {}),
        },
      })
      return {
        status: 'asked',
        id: work.workId,
        work: mapWorkCompat(rt.coordDb.getWork(work.workId), call),
        wait: res.wait,
        message: res.message,
        targetWorkId,
        callerBotId: call?.callerBotId ?? targetWork.botId,
      }
    } catch (error) {
      if (error?.code === 'coordination/ask_cycle') {
        return {
          error: 'ask_cycle',
          suggestedAction: error.details?.suggestedAction ?? 'user_question',
          cycle: error.details?.cycle ?? [],
          work: mapWorkCompat(work, call),
        }
      }
      throw error
    }
  }

  // Caller answers an ask_back question and unblocks the worker atomically in SQLite.
  function answerWork(idOrRef, answerText = '', { senderBotId, senderAddress, bodyRef, payload } = {}) {
    if (!writableCoordDb()) return { error: 'readonly' }
    const work = findDbWork(idOrRef)
    if (work === undefined) return { error: 'not_found' }
    if (TERMINAL_STATUSES.has(work.status)) return { error: `state_${work.status}`, work: mapWorkCompat(work) }
    const askWait = rt.coordDb.listWaits({ workId: work.workId, kind: 'ask', status: 'open', limit: 1 })[0]
    if (askWait === undefined) return { error: `state_${work.status}`, work: mapWorkCompat(work) }
    const text = String(answerText ?? '').trim()
    const callerName = (senderBotId ? nameOf(senderBotId) : undefined) ?? 'the caller'
    const tag = work.workRef ? ` #${work.workRef}` : ''
    const res = rt.coordDb.resolveWait({
      waitId: askWait.waitId,
      status: 'resolved',
      resolution: { answerPreview: headOf(text, 400) },
      inboxMessage: {
        kind: 'answer',
        senderBotId,
        senderAddress,
        bodyRef,
        bodyPreview: headOf(text, 400),
        payload: {
          role: 'answer',
          work: work.workId,
          ...(work.workRef ? { workRef: work.workRef } : {}),
          text,
          renderedText: `[Work${tag} · ${callerName} answered your question · continue and reply when done]\n${text}`,
          source: {
            work: work.workId,
            senderName: callerName,
            ...(work.workRef ? { workRef: work.workRef } : {}),
            ...(payload?.source ?? {}),
          },
          ...(payload ?? {}),
        },
      },
    })
    return {
      status: 'answered',
      id: work.workId,
      work: mapWorkCompat(res.work),
      wait: res.wait,
      workWoken: res.workWoken,
    }
  }

  // Cancels an open/waiting/paused work cleanly in a single SQLite transaction.
  function cancelWork(idOrRef, { reason = '', by, cascadeChildren = true } = {}) {
    if (!writableCoordDb()) return undefined
    const work = findDbWork(idOrRef)
    if (work === undefined || TERMINAL_STATUSES.has(work.status)) return undefined
    const incoming = rt.coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]
    const cleanReason = reason.trim() || 'Cancelled'
    const targetName = nameOf(work.botId) ?? work.title ?? 'The other Bot'
    const tag = work.workRef ? ` #${work.workRef}` : ''
    const res = rt.coordDb.stopWork(work.workId, {
      reason: cleanReason,
      by,
      cascadeChildren,
      captureExecution: true,
      summary: cleanReason,
      ...(typeof by === 'string' && by !== '' && by !== 'user' && by !== 'system' ? { suppressParentBotId: by } : {}),
      resultMeta: {
        role: 'reply',
        replyTo: work.workId,
        ...(work.workRef ? { workRef: work.workRef } : {}),
        senderName: targetName,
        renderedText: `[Work${tag} stopped · ${targetName}]\n${cleanReason}`,
        source: {
          replyTo: work.workId,
          ...(work.workRef ? { workRef: work.workRef } : {}),
          senderName: targetName,
        },
      },
    })
    deleteWhole(work.workId)
    if (res.wokenParents?.length > 0 || res.wokenAskers?.length > 0) {
      void rt.kickScheduler?.().catch(() => {})
    }
    return {
      id: work.workId,
      workId: work.workId,
      ref: work.workRef ?? undefined,
      from: incoming?.callerBotId ?? (work.parentWorkId ? rt.coordDb.getWork(work.parentWorkId)?.botId : undefined),
      to: work.botId,
      room: work.roomId ?? undefined,
      parent: work.parentWorkId ?? undefined,
      toSession: work.sessionId ?? undefined,
      state: work.status,
      work: res.work,
      settledCalls: res.settledCalls,
      wokenParents: res.wokenParents,
      wokenAskers: res.wokenAskers,
      stoppedChildren: res.stoppedChildren,
      executionSnapshots: res.executionSnapshots,
    }
  }

  function pauseWork(idOrRef, { reason = 'paused', detail, status = 'paused', pauseChain = false } = {}) {
    if (!writableCoordDb()) return { paused: false, reason: 'readonly', pausedWorkIds: [] }
    const work = findDbWork(idOrRef)
    if (work === undefined) return { paused: false, reason: 'not_found', pausedWorkIds: [] }
    const res = rt.coordDb.pauseWork(work.workId, { reason, detail, status, pauseChain })
    if (res.wokenParents?.length > 0) {
      void rt.kickScheduler?.().catch(() => {})
    }
    return res
  }

  function resumeWork(idOrRef, { resumeChain = true, resetProgress = true, reason = 'user_resume' } = {}) {
    if (!writableCoordDb()) return { resumed: false, resumedWorkIds: [], queuedWorkIds: [] }
    const work = findDbWork(idOrRef)
    if (work === undefined) return { resumed: false, resumedWorkIds: [], queuedWorkIds: [] }
    if (work.roomId && work.originKind === 'group' && typeof rt.resumeRoomPause === 'function') {
      if (work.status !== 'paused' && work.status !== 'needs_verification') {
        return { resumed: false, resumedWorkIds: [], queuedWorkIds: [] }
      }
      void rt.resumeRoomPause(work.roomId, { workId: work.workId }).catch(() => {})
      return { resumed: true, resumedWorkIds: [work.workId], queuedWorkIds: [] }
    }
    const res = rt.coordDb.resumeWork(work.workId, { resumeChain, resetProgress, reason })
    if (res.resumed && res.queuedWorkIds.length > 0) {
      void rt.kickScheduler?.().catch(() => {})
    }
    return res
  }

  // Hard-signal stagnation check: compares `(chainRevisionSum, workspaceDigest, outputDigest, errorSignature)`.
  // Normal chains making progress run arbitrarily many steps; stagnation pauses ONLY this causal chain.
  function recordWorkProgress({
    workId,
    unresolvedKey,
    workspaceDigest = '',
    outputDigest = '',
    errorSignature = '',
    revision,
    threshold,
    pauseOnStagnation = true,
    reason,
  }) {
    if (!writableCoordDb()) return { progressed: true, stagnant: false, paused: false, pausedWorkIds: [] }
    const work = findDbWork(workId)
    if (work === undefined) return { progressed: true, stagnant: false, paused: false, pausedWorkIds: [] }
    return rt.coordDb.recordProgressCheck({
      workId: work.workId,
      unresolvedKey,
      workspaceDigest,
      outputDigest,
      errorSignature,
      ...(revision !== undefined ? { revision } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      pauseOnStagnation,
      reason,
    })
  }

  function closeWork(id, name, text, extra = {}) {
    if (!writableCoordDb()) return undefined
    const work = findDbWork(id)
    if (work === undefined || TERMINAL_STATUSES.has(work.status) || work.kind === 'foreground') return undefined
    const body = String(text ?? '')
    const file = keepResult(work.workId, body)
    if (body.length > TEXT_KEPT) {
      try { rt.coordDb.updateApiMeta?.(work.workId, { resultLength: body.length }) } catch {}
    }
    const outcome = extra?.abandoned === true ? 'stopped' : extra?.failed === true ? 'failed' : 'done'
    const callerMeta = extra?.resultMeta && typeof extra.resultMeta === 'object' ? extra.resultMeta : undefined
    let resultMeta = callerMeta
    if (extra?.deliverDirect !== true && (callerMeta === undefined || typeof callerMeta.renderedText !== 'string' || callerMeta.renderedText === '')) {
      const senderName = callerMeta?.senderName ?? name ?? nameOf(work.botId) ?? 'The other Bot'
      const parentWork = work.parentWorkId ? rt.coordDb.getWork(work.parentWorkId) : undefined
      const grandAsker = parentWork && parentWork.kind !== 'foreground'
        ? nameOf(rt.coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)
        : undefined
      const renderedText = terminalWorkResultText({
        outcome,
        workRef: work.workRef,
        senderName,
        grandAsker,
        body,
        failure: extra?.error,
        includeBody: true,
      })
      resultMeta = {
        role: 'reply',
        replyTo: work.workId,
        ...(work.workRef ? { workRef: work.workRef } : {}),
        senderName,
        ...(body.length > TEXT_KEPT ? { resultLength: body.length } : {}),
        ...callerMeta,
        renderedText,
        source: {
          replyTo: work.workId,
          ...(work.workRef ? { workRef: work.workRef } : {}),
          senderName,
          ...callerMeta?.source,
        },
      }
    }
    const res = rt.coordDb.settleWork({
      workId: work.workId,
      outcome,
      force: true,
      summary: headOf(body, TEXT_KEPT),
      ...(file ? { resultRef: file } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
      ...(resultMeta !== undefined ? { resultMeta } : {}),
      ...(extra?.deliverDirect === true ? { notifyParents: false } : {}),
    })
    if (res.settled && file !== undefined) uncommittedStartupResults.delete(file)
    if (res.wokenAskers?.length > 0 || (extra?.deliverDirect !== true && res.wokenParents?.length > 0)) {
      void rt.kickScheduler?.().catch(() => {})
    }
    return work.parentWorkId ?? undefined
  }

  function dropWork(id) {
    if (!writableCoordDb()) return
    const work = findDbWork(id)
    if (work === undefined || TERMINAL_STATUSES.has(work.status)) return
    rt.coordDb.stopWork(work.workId, { reason: 'dropped', cascadeChildren: false, notifyParents: false })
    deleteWhole(work.workId)
  }

  // Gives up waiting on one child work/call: settles it as stopped with an explicit result
  // in SQLite so the parent wakes immediately once required waits reach zero, and any late
  // result is archived without resurrecting the work.
  function abandonWork(idOrRef, reason = 'user', { kick = true, onWake } = {}) {
    if (!writableCoordDb()) return false
    let work = findDbWork(idOrRef)
    if (work === undefined) {
      const wait = rt.coordDb.listWaits({ status: 'open', limit: 500 }).find(w => w.waitId === idOrRef || w.targetId === idOrRef)
      if (wait?.targetWorkId) work = rt.coordDb.getWork(wait.targetWorkId)
    }
    if (work === undefined || TERMINAL_STATUSES.has(work.status)) return false
    const incoming = rt.coordDb.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]
    const targetName = work.roomId
      ? `the group chat "${rt.roomOf(work.roomId)?.name ?? 'a group chat'}"`
      : work.meta?.child !== undefined
        ? (work.apiMeta?.name ?? work.meta?.name ?? work.title ?? 'subagent')
        : (nameOf(work.botId) ?? work.title ?? 'the other Bot')
    const tag = work.workRef ? ` #${work.workRef}` : ''
    const summary = reason === 'gone'
      ? `${targetName} is no longer on the team, so no reply can come back for work${tag}. The user gave up waiting for that answer: this counts as its result.`
      : reason === 'restart'
        ? `Work${tag} handed to ${targetName} did not complete before DeepSeek Harness restarted. This counts as its result.`
        : `No reply came back from ${targetName}, and the user gave up waiting for work${tag}. This counts as its result.`

    if (abandonedCache.size >= ABANDONED_CACHE_MAX) {
      abandonedCache.delete(abandonedCache.keys().next().value)
    }
    abandonedCache.set(work.workId, {
      at: Date.now(),
      from: incoming?.callerBotId,
      to: work.botId,
      room: work.roomId ?? undefined,
      parent: work.parentWorkId ?? undefined,
      name: targetName,
      reason,
      waiting: incoming?.callerBotId,
    })

    if (reason === 'gone') rt.dropRoomReport?.(work.workId)
    const parentWork = work.parentWorkId ? rt.coordDb.getWork(work.parentWorkId) : undefined
    const grandAsker = parentWork && parentWork.kind !== 'foreground'
      ? nameOf(rt.coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)
      : undefined
    const goesOn = terminalWorkContinuation(grandAsker)
    const header = reason === 'restart'
      ? `[Work${tag} · ${targetName} did not complete before restart${goesOn}]`
      : `[Waiting given up · ${targetName} did not hand back this work; go on with the work it was for${goesOn}]`
    const res = rt.coordDb.settleWork({
      workId: work.workId,
      outcome: 'stopped',
      force: true,
      summary,
      resultMeta: {
        role: 'reply',
        abandoned: true,
        abandonedReason: reason,
        replyTo: work.workId,
        ...(work.workRef ? { workRef: work.workRef } : {}),
        senderName: targetName,
        renderedText: `${header}\n${summary}`,
        source: {
          replyTo: work.workId,
          ...(work.workRef ? { workRef: work.workRef } : {}),
          senderName: targetName,
          abandoned: true,
        },
      },
      error: { code: 'work/abandoned', message: reason, abandoned: true },
      // #3975-R3/P1-1: 'gone' means this work's TARGET no longer exists. When the target is
      // the Bot itself — either a plain bot work (SQL NULL maps to `null`, never undefined)
      // or a room work whose owner is ALSO off the roster (a gone room alone still has live
      // members who must receive their re-anchored reports) — its zombie report rows must
      // never be re-anchored onto a dead roster entry's foreground.
      ...(reason === 'gone' && (work.roomId == null || rt.botOf?.(work.botId) === undefined) && typeof work.botId === 'string' && work.botId !== '' ? { deletingBotId: work.botId } : {}),
    })
    if (res.settled) void rt.abortWorkExecution?.(work, { reason: `abandoned:${reason}`, by: reason }).catch(() => {})
    const woke = res.wokenParents?.length > 0 || res.wokenAskers?.length > 0
    if (woke) {
      onWake?.()
      if (kick !== false) void rt.kickScheduler?.().catch(() => {})
    }
    return true
  }

  function takeAbandoned(id) {
    const entry = abandonedCache.get(id)
    if (entry === undefined) return undefined
    abandonedCache.delete(id)
    return entry
  }

  // --- Queries & compatibility helpers ---

  const owns = (botId, workId) => {
    if (!botId || !workId) return false
    const work = findDbWork(workId)
    return work !== undefined && !TERMINAL_STATUSES.has(work.status) && work.botId === botId
  }

  const waits = (workId) => {
    const db = existingCoordDb()
    if (db === null || !workId) return false
    const work = findDbWork(workId)
    if (work === undefined || TERMINAL_STATUSES.has(work.status)) return false
    return db.listWaits({ workId: work.workId, status: 'open', limit: 1 }).length > 0
  }

  const hold = (workId, text) => {
    if (!workId || !text) return
    heldAnswers.set(workId, headOf(String(text), TEXT_KEPT))
    if (heldAnswers.size > 100) heldAnswers.delete(heldAnswers.keys().next().value)
  }
  const hasHeldWork = workId => heldAnswers.has(workId)

  const askedBy = (workId) => {
    const db = existingCoordDb()
    if (db === null) return undefined
    const work = findDbWork(workId)
    if (work === undefined) return undefined
    const call = db.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]
      ?? db.listCalls({ childWorkId: work.workId, limit: 1 })[0]
    return {
      kind: 'bot',
      role: 'request',
      exchangeId: work.workId,
      workId: work.workId,
      ...(work.workRef ? { workRef: work.workRef } : {}),
      ...(call?.callerBotId ? { senderSessionId: call.callerBotId } : {}),
      ...(call?.returnAddress ? { returnAddress: call.returnAddress } : {}),
      ...(work.meta?.fromPart ? { senderPart: work.meta.fromPart } : {}),
      ...(work.meta?.fromRoom ? { senderRoomId: work.meta.fromRoom } : {}),
    }
  }
  function answerText(workId, reply, botName, { consume = true } = {}) {
    const said = reply !== '' ? reply : (heldAnswers.get(workId) ?? '')
    if (consume) heldAnswers.delete(workId)
    const db = existingCoordDb()
    if (db === null) return said || `${botName} finished without a reply.`
    const work = findDbWork(workId)
    if (work === undefined) return said || `${botName} finished without a reply.`
    const formatEntry = (label, resObj) => {
      const { text, whole: isWhole } = resultText(resObj)
      const body = isWhole || resObj.length === undefined
        ? text
        : `${text}\n[cut; ${resObj.length} characters in all, the rest was not kept]`
      return `${label}:\n${body}`
    }
    const settledChildren = db.listCalls({ parentWorkId: work.workId, limit: 50 })
      .filter(call => call.status !== 'open' && !String(call.childWorkId ?? '').startsWith('room-report:'))
    const results = settledChildren.map((call) => {
      const childWork = db.getWork(call.childWorkId)
      const childName = childWork?.meta?.child !== undefined
        ? (childWork.apiMeta?.name ?? childWork.meta?.name ?? childWork.title ?? 'subagent')
        : (nameOf(call.calleeBotId) ?? 'teammate')
      const origLength = childWork?.apiMeta?.resultLength ?? call.meta?.resultLength
      return formatEntry(childName, {
        id: call.childWorkId,
        resultRef: call.resultRef,
        resultSummary: call.resultSummary,
        ...(origLength !== undefined ? { length: origLength } : {}),
      })
    })
    for (const legacy of Array.isArray(work.meta?.legacyResults) ? work.meta.legacyResults : []) {
      results.push(formatEntry(legacy.name ?? 'teammate', legacy))
    }
    return results.length === 0
      ? (said || `${botName} finished without a reply.`)
      : [said || `${botName} finished and wrote nothing more.`, `[Handed back to ${botName} for this work]`, ...results].join('\n\n')
  }

  const sameWork = (id, parent) => {
    const work = findDbWork(id)
    const p = parent ? findDbWork(parent) : undefined
    return (work?.parentWorkId ?? undefined) === (p?.workId ?? undefined)
  }

  const needInputWorksFor = (callerId) => {
    const db = existingCoordDb()
    if (db === null || !callerId) return []
    const openAsks = db.listWaits({ kind: 'ask', status: 'open', limit: 200 })
    const out = []
    for (const askWait of openAsks) {
      const target = askWait.targetWorkId ? db.getWork(askWait.targetWorkId) : undefined
      if (target?.botId !== callerId) continue
      const askerWork = db.getWork(askWait.workId)
      if (askerWork === undefined || TERMINAL_STATUSES.has(askerWork.status)) continue
      out.push({ id: askerWork.workId, work: mapWorkCompat(askerWork), wait: askWait })
    }
    return out
  }

  const openWorksBetween = (fromId, toId) => {
    const db = existingCoordDb()
    if (db === null || !fromId || !toId) return []
    const openCalls = db.listCalls({ status: 'open', limit: 500 })
      .filter(call => call.callerBotId === fromId && call.calleeBotId === toId)
    const out = []
    for (const call of openCalls) {
      const child = db.getWork(call.childWorkId)
      if (child !== undefined && !TERMINAL_STATUSES.has(child.status)) {
        out.push({ id: child.workId, work: mapWorkCompat(child, call), call })
      }
    }
    return out
  }

  const workImOrigin = (id) => {
    const work = findDbWork(id)
    if (work === undefined) return undefined
    if (work.meta?.imOriginMixed === true) return { mixed: true }
    return work.imOrigin ?? undefined
  }

  function rememberImReplyOrigin(id, imOrigin) {
    const isMixed = imOrigin?.mixed === true
    const cleanOrigin = isMixed ? undefined : normalizeImOrigin(imOrigin)
    if (typeof id !== 'string' || id === '' || (!isMixed && cleanOrigin === undefined)) return
    transientImOrigins.set(id, isMixed ? { mixed: true, at: Date.now() } : { ...cleanOrigin, at: Date.now() })
    if (transientImOrigins.size > TRANSIENT_IM_MAX) {
      transientImOrigins.delete(transientImOrigins.keys().next().value)
    }
  }

  function imReplyOrigin(id) {
    if (typeof id !== 'string' || id === '') return undefined
    const fromDb = workImOrigin(id)
    if (fromDb !== undefined) return fromDb
    return transientImOrigins.get(id)
  }

  // Compatibility no-ops for removed heuristic pair-loop counters (replaced by hard-signal `recordWorkProgress`).
  const checkPairLoop = () => ({ ok: true })
  const noteWorkCompleted = () => {}
  const resetPairLoop = () => {}
  // Release a held foreground work (`paused` / `needs_verification`) when the user writes
  // directly in that Bot's chat so future delegated results still wake it after WorkPauseCard
  // removal, without lazily creating `coordination.sqlite`, clearing `session_log_corrupt`,
  // replaying unverified pre-crash deliveries under a fresh delivery key, or re-running
  // interrupted child works (`resumeChain: false`).
  const resetBotLoops = (botId) => {
    if (typeof botId !== 'string' || botId === '' || !writes()) return
    try {
      const db = existingCoordDb()
      if (db === null || db.isClosed?.() || db.readonly === true) return
      let releasedSession
      const res = db.transaction(() => {
        const fg = db.getForegroundWork(botId)
        if (fg === undefined || (fg.status !== 'paused' && fg.status !== 'needs_verification')) return null
        if (fg.pauseReason === 'session_log_corrupt') return null
        releasedSession = fg.sessionId
        if (fg.status === 'needs_verification') {
          const attemptedBound = Math.max(
            Number.isInteger(fg.lastConsumedSeq) ? fg.lastConsumedSeq : 0,
            Number.isInteger(fg.lastDeliveredSeq) ? fg.lastDeliveredSeq : 0,
            Number.isInteger(fg.claimedInboxSeq) ? fg.claimedInboxSeq : 0,
          )
          if (attemptedBound > 0) db.ackInbox(fg.workId, attemptedBound)
        }
        return db.resumeWork(fg.workId, { resumeChain: false, resetProgress: true, reason: 'user_message' })
      })
      if (!res?.resumed || res.queuedWorkIds.length === 0) return
      const currentSession = rt.chatOf?.(botId)
      const hasLiveTurn = (sid) => typeof sid === 'string' && sid !== '' && rt.live?.get?.(sid)?.turn !== undefined
      if (!hasLiveTurn(currentSession) && !hasLiveTurn(releasedSession)) {
        void rt.kickScheduler?.({ workId: res.work?.workId }).catch(() => {})
      }
    } catch (error) {
      rt.warn?.('ds-bot: releasing held foreground work for %s on user message failed: %s', botId, error?.message ?? error)
    }
  }
  const markWorkWorked = () => {}
  const taken = () => {}
  const lateWork = () => {}
  const answerMissed = () => {}
  const mergeWorkImOrigin = (id, nextImOrigin) => {
    const existing = imReplyOrigin(id)
    const cleanNext = normalizeImOrigin(nextImOrigin)
    if (existing !== undefined && existing.mixed !== true && !sameImOrigin(existing, cleanNext)) {
      rememberImReplyOrigin(id, { mixed: true })
    }
  }

  // --- Client-compatible Read-Only Views (safe in readonly windows) ---

  // Per Bot, the Bots and groups it waits for, and the Bots it does that work for.
  function waitingView() {
    const view = {}
    const db = existingCoordDb()
    if (db === null) return view
    const add = (list, id) => { if (id !== undefined && !list.includes(id)) list.push(id) }
    const openWaits = db.listWaits({ status: 'open', limit: 500 })
    for (const wait of openWaits) {
      if (wait.kind !== 'call' && wait.kind !== 'ask') continue
      const ownerWork = db.getWork(wait.workId)
      if (ownerWork === undefined || ownerWork.kind === 'foreground' || TERMINAL_STATUSES.has(ownerWork.status)) continue
      if (ownerWork.status === 'running' || (ownerWork.sessionId && rt.live?.get?.(ownerWork.sessionId)?.turn !== undefined)) continue
      const owner = ownerWork.botId
      const targetWork = wait.targetWorkId ? db.getWork(wait.targetWorkId) : undefined
      if (targetWork === undefined || TERMINAL_STATUSES.has(targetWork.status)) continue
      if (wait.kind === 'call' && typeof wait.targetId === 'string' && wait.targetId !== '') {
        const callRow = db.getCall?.(wait.targetId)
        if (callRow !== undefined && TERMINAL_STATUSES.has(callRow.status)) continue
      }
      const since = wait.createdAt ?? targetWork.createdAt
      const entry = view[owner] ??= { bots: [], rooms: [], for: [], waits: [] }
      if (targetWork.roomId) {
        add(entry.rooms, targetWork.roomId)
        entry.waits.push({ id: targetWork.workId, room: targetWork.roomId, name: rt.roomOf(targetWork.roomId)?.name, at: since })
      } else {
        add(entry.bots, targetWork.botId)
        entry.waits.push({ id: targetWork.workId, to: targetWork.botId, name: nameOf(targetWork.botId) ?? targetWork.title, at: since })
      }
      const incoming = db.listCalls({ childWorkId: ownerWork.workId, status: 'open', limit: 1 })[0]
      if (incoming?.callerBotId && incoming.callerBotId !== owner) add(entry.for, incoming.callerBotId)
    }
    return view
  }

  function pausedWorksView() {
    const out = []
    const seenIds = new Set()
    const db = existingCoordDb()
    if (db !== null) {
      const paused = db.listWorks({ statuses: ['paused', 'needs_verification'], limit: 200 })
      for (const work of paused) {
        if (work.originKind === 'request_dedup') continue
        const call = db.listCalls({ childWorkId: work.workId, limit: 1 })[0]
        const parentWork = work.parentWorkId ? db.getWork(work.parentWorkId) : undefined
        const from = call?.callerBotId ?? parentWork?.botId ?? null
        const detail = work.pauseDetail ?? {}
        const id = work.meta?.legacyWorkId ?? work.workId
        seenIds.add(id)
        seenIds.add(work.workId)
        out.push({
          id,
          ref: work.workRef ?? null,
          from,
          fromName: from ? (nameOf(from) ?? null) : null,
          to: work.botId ?? null,
          toName: nameOf(work.botId) ?? null,
          reason: work.pauseReason ?? (work.status === 'needs_verification' ? 'interrupted_tools' : 'paused'),
          kind: detail.kind ?? (work.status === 'needs_verification' ? 'needs_verification' : 'no_progress'),
          goal: work.title ?? headOf(detail.message ?? detail.text ?? '', 200),
          ...(detail.question ? { question: headOf(detail.question, 200) } : {}),
          ...(detail.count !== undefined ? { bounces: detail.count } : {}),
          ...(work.roomId ? { roomId: work.roomId } : {}),
          at: typeof detail.at === 'number' ? detail.at : (work.updatedAt ?? work.createdAt),
        })
      }
    }
    // Project any not-yet-migrated legacy `state.works` paused entries (e.g. before `adoptLiveWork`
    // or in read-only windows) using the exact same id/timestamp so inbox baselines stay stable.
    for (const [id, lw] of Object.entries(state.works ?? {})) {
      if (!lw || typeof lw !== 'object' || lw.state !== 'paused') continue
      if (seenIds.has(id) || seenIds.has(`handoff:${id}`)) continue
      seenIds.add(id)
      const detail = lw.paused ?? {}
      out.push({
        id,
        ref: lw.ref ?? null,
        from: lw.from ?? null,
        fromName: lw.from ? (nameOf(lw.from) ?? null) : null,
        to: lw.to ?? null,
        toName: lw.to ? (nameOf(lw.to) ?? null) : null,
        reason: detail.reason ?? 'paused',
        kind: detail.kind ?? 'no_progress',
        goal: lw.goal ?? headOf(detail.message ?? detail.text ?? '', 200),
        ...(detail.question ? { question: headOf(detail.question, 200) } : {}),
        ...(detail.bounces !== undefined ? { bounces: detail.bounces } : {}),
        at: typeof detail.at === 'number' ? detail.at : (lw.at ?? 0),
      })
    }
    return out.sort((a, b) => a.at - b.at)
  }

  // Startup sweep for works whose target Bot or group no longer exists.
  // Abandon the full batch before kicking the scheduler so a parent with multiple
  // lost children (open + paused) receives all abandoned results in one batched wake,
  // and only kick when at least one parent/asker actually woke (or defer via `kick: false`
  // during startup recovery so `adoptLiveWork` runs its single post-recovery kick).
  function reconcileLostWorks({ kick = true } = {}) {
    if (!hasExistingCoordDb() || !writableCoordDb()) return
    const active = rt.coordDb.listWorks({ activeOnly: true, limit: 1000 })
    let wokeAny = false
    for (const work of active) {
      if (work.kind === 'foreground' || work.originKind === 'request_dedup') continue
      const targetGone = work.roomId ? rt.roomOf(work.roomId) === undefined : rt.botOf(work.botId) === undefined
      if (targetGone) abandonWork(work.workId, 'gone', { kick: false, onWake: () => { wokeAny = true } })
    }
    if (kick !== false && wokeAny) void rt.kickScheduler?.().catch(() => {})
  }

  // A deleted Bot answers no more work and waits for none.
  function forgetBot(botId, { onOutgoing } = {}) {
    if (!hasExistingCoordDb() || !writableCoordDb() || !botId) return []
    const active = rt.coordDb.listWorks({ botId, activeOnly: true, limit: 500 })
    const waiting = []
    for (const work of active) {
      if (work.originKind === 'request_dedup') continue
      if (work.kind !== 'foreground') waiting.push(askedBy(work.workId))
      rt.coordDb.stopWork(work.workId, { reason: 'Bot was deleted', by: botId, cascadeChildren: false, deletingBotId: botId })
    }
    const outgoingCalls = rt.coordDb.listCalls({ status: 'open', limit: 500 })
      .filter(call => call.callerBotId === botId && call.calleeBotId !== botId)
    const outgoing = []
    for (const call of outgoingCalls) {
      const snapshot = cancelWork(call.childWorkId, { by: botId, reason: 'The calling Bot was deleted.' })
      if (snapshot !== undefined) outgoing.push(snapshot)
    }
    if (typeof onOutgoing === 'function') onOutgoing(outgoing)
    void rt.kickScheduler?.().catch(() => {})
    return waiting.filter(Boolean)
  }

  // What a Bot is doing, in one line for the Bots that work with it.
  function statusOf(botId) {
    const chat = rt.chatOf(botId)
    const bot = rt.botOf(botId)
    const own = bot === undefined ? [chat] : ownChatSessions(bot)
    const sessions = [...new Set([...own, ...(rt.groupSessionsOf?.(botId) ?? [])])]
    const place = (sessionId) => {
      const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
      if (room) return `in group "${room.name}"`
      const task = rt.taskBySession?.(sessionId)?.task
      if (task !== undefined) return `in background task "${task.title}"`
      return 'in its own chat'
    }
    const forWhom = (sessionId, info) => {
      if (rt.groupOwners.has(sessionId)) return info?.askedBy && nameOf(info.askedBy) ? `, for ${nameOf(info.askedBy)}` : ''
      const workId = workOf(info)
      const work = workId ? resolveWork(workId)?.work : undefined
      const asker = info?.role === 'request' || info?.role === 'stopped' ? info.senderSessionId : work?.from
      if (asker !== undefined) return nameOf(asker) ? `, for ${nameOf(asker)}` : ''
      return info === undefined ? ', for the user' : ''
    }
    const doing = (entry) => {
      const what = rt.doingOf?.(entry) ?? {}
      if (what.tool) {
        const age = Number.isFinite(what.toolSince) ? ` (${minutes(what.toolSince)})` : ''
        return `: running ${what.tool}${what.target ? ` on ${what.target}` : ''}${age}`
      }
      return what.said ? `: "${what.said.slice(0, 100)}"` : ''
    }
    const lines = []
    const approval = (rt.approvalsView?.() ?? []).find(entry => entry.botId === botId)
    const switching = [...(rt.switchJobs?.() ?? [])].find(job => job.botId === botId)
    const running = sessions.filter(sessionId => rt.live.get(sessionId)?.turn !== undefined)
    if (approval !== undefined) lines.push(`waiting for the user's approval to run ${approval.tool || 'a tool'} ${place(approval.sessionId)} (${minutes(approval.at)})`)
    else if (switching !== undefined) lines.push(`moving on to a fresh part of its ${switching.roomId ? `conversation in group "${rt.roomOf(switching.roomId)?.name ?? '?'}"` : 'own chat'}`)
    for (const sessionId of approval === undefined && switching === undefined ? running : []) {
      const entry = rt.live.get(sessionId)
      lines.push(`working ${place(sessionId)} ${minutes(entry.since ?? Date.now())}${forWhom(sessionId, entry.info)}${doing(entry)}`)
    }
    const db = existingCoordDb()
    if (db !== null) {
      const activeWorks = db.listWorks({ botId, activeOnly: true, limit: 100 })
      for (const work of activeWorks) {
        if (work.originKind === 'request_dedup') continue
        if (work.status === 'paused' || work.status === 'needs_verification') {
          if (work.status === 'needs_verification' && work.kind !== 'foreground') {
            // #1656: a delegated work interrupted mid-turn must never read as "still working"
            // or as waiting for the user — it is held for verification and its caller decides.
            lines.push(`interrupted work ${work.workRef ?? work.workId} (paused awaiting verification after a mid-turn transport failure; its caller was notified to cancel it or delegate it afresh)`)
          } else {
            lines.push(`paused work ${work.workRef ?? work.workId} (${work.pauseReason ?? work.status}; use cancel_work to drop it if no longer needed)`)
          }
          continue
        }
        const openWaits = db.listWaits({ workId: work.workId, status: 'open', limit: 20 })
        const askWaits = openWaits.filter(w => w.kind === 'ask')
        const callWaits = openWaits.filter((w) => {
          if (w.kind !== 'call') return false
          if (typeof w.targetId === 'string' && w.targetId !== '') {
            const callRow = db.getCall?.(w.targetId)
            if (callRow !== undefined && TERMINAL_STATUSES.has(callRow.status)) return false
          }
          return true
        })
        if (askWaits.length > 0) {
          const target = askWaits[0].targetWorkId ? db.getWork(askWaits[0].targetWorkId) : undefined
          lines.push(`waiting for ${nameOf(target?.botId) ?? 'the caller'} to answer a question on ${work.workRef ?? work.workId}`)
        } else if (callWaits.length > 0 && work.status !== 'running') {
          let stalledWaitCount = 0
          const describeCallWait = (w) => {
            const child = w.targetWorkId ? db.getWork(w.targetWorkId) : undefined
            const label = child?.roomId
              ? `group "${rt.roomOf(child.roomId)?.name ?? 'a group'}"`
              : (nameOf(child?.botId) ?? child?.title ?? 'a teammate')
            const childStrandedWaiting = child !== undefined
              && child.status === 'waiting'
              && child.kind !== 'foreground'
              && child.activeDeliveryKey === null
              && (child.lastConsumedSeq ?? 0) > 0
              && db.listWaits({ workId: child.workId, status: 'open', limit: 1 }).length === 0
              && (child.sessionId === null || (
                (rt.runningJobs?.(child.sessionId)?.length ?? 0) === 0
                && rt.hasSubagents?.(child.sessionId) !== true
                && rt.waitsForApproval?.(child.sessionId) !== true
              ))
            const stalledStatus = !child || TERMINAL_STATUSES.has(child.status)
              ? 'stalled'
              : ['paused', 'needs_verification', 'idle', 'stopping'].includes(child.status)
                ? child.status
                : childStrandedWaiting
                  ? 'waiting'
                  : undefined
            if (stalledStatus === undefined) return label
            stalledWaitCount += 1
            const ref = child?.workRef ? ` #${child.workRef}` : ''
            return `${label}${ref} (${stalledStatus})`
          }
          const names = [...new Set(callWaits.map(describeCallWait))]
          const unreadResults = db.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 100 })
            .filter(msg => msg.kind === 'result')
          const blockedHint = stalledWaitCount > 0 && unreadResults.length > 0
            ? ` (${unreadResults.length} unread result${unreadResults.length === 1 ? '' : 's'} held behind ${stalledWaitCount} stalled wait${stalledWaitCount === 1 ? '' : 's'}; use cancel_work to clear a stuck wait)`
            : ''
          lines.push(`waiting for ${names.join(' and ')} to hand back work${blockedHint}`)
        }
      }
      if (lines.length === 0) {
        for (const work of activeWorks) {
          if (work.kind === 'foreground' || work.originKind === 'request_dedup' || work.apiRunId !== null) continue
          if (work.kind === 'room_work' && work.originKind === 'group') continue
          if (work.status === 'queued') {
            lines.push(`queued work ${work.workRef ?? work.workId} (waiting to run)`)
          }
        }
      }
    }
    if (lines.length === 0) lines.push('idle')
    for (const [kind, card] of [['question', state.questions?.[chat]], ['view', state.views?.[chat]]]) {
      if (card !== undefined) lines.push(`a ${kind} card in its own chat has waited for the user's answer ${forHowLong(card.askedAt)}`)
    }
    if (db !== null) {
      const fg = db.getForegroundWork(botId)
      if (fg !== undefined) {
        const unread = new Map()
        for (const msg of db.listInbox(fg.workId, { unreadOnly: true, includeNotes: false, limit: 100 })) {
          const name = nameOf(msg.senderBotId)
          if (name !== undefined) unread.set(name, (unread.get(name) ?? 0) + 1)
        }
        if (unread.size > 0) lines.push(`not read yet: ${[...unread].map(([name, count]) => `${count} from ${name}`).join(', ')}`)
      }
    }
    return lines.join('; ')
  }

  // Records a Bot-to-Bot message in `pair-*.jsonl` (consumed by `exchangesOf` / UI history)
  // when messages flow directly through `rt.coordDb` + `rt.kickScheduler()` instead of `rt.deliver()`.
  // Callers pass `delivered: false` when enqueuing through `coordDb`; `dsh-adapter.js` appends the
  // `delivered` mark via `markPairExchangeDelivered()` once the message actually enters the DSH Session.
  const pairBook = (a, b) => `pair-${[String(a), String(b)].sort().join('-')}`
  const deliveredPairMarks = new Set()
  function recordPairExchange({
    id,
    from,
    to,
    role,
    text,
    sessionId,
    workRef,
    follows,
    length,
    displayLength,
    files,
    replyTo,
    audience,
    roomId,
    work,
    delivered = true,
  }) {
    if (!writes() || typeof rt.ledger?.append !== 'function') return undefined
    if (rt.hasLoaded?.() && typeof rt.teamWriteAccess === 'function' && rt.teamWriteAccess() === undefined) return undefined
    if (typeof from !== 'string' || typeof to !== 'string' || from === '' || to === '' || from === to) return undefined
    if (rt.botOf(from) === undefined || rt.botOf(to) === undefined) return undefined
    const entryId = typeof id === 'string' && id !== '' ? id : randomUUID()
    const book = pairBook(from, to)
    const now = Date.now()
    rt.ledger.append(book, {
      id: entryId,
      from,
      to,
      role,
      text: String(text ?? ''),
      time: now,
      ...(workRef ? { workRef } : {}),
      ...(follows ? { follows } : {}),
      ...(length !== undefined
        ? {
            length,
            ...(Number.isFinite(displayLength) ? { displayLength } : {}),
            ...(Array.isArray(files) ? { files } : {}),
          }
        : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(audience === 'user' ? { audience } : {}),
      ...(roomId ? { roomId } : {}),
    })
    if (delivered) {
      deliveredPairMarks.add(`${book}\u0000${entryId}`)
      if (deliveredPairMarks.size > 4000) deliveredPairMarks.delete(deliveredPairMarks.values().next().value)
      rt.ledger.append(book, {
        event: 'delivered',
        id: entryId,
        sessionId: sessionId ?? rt.chatOf?.(to),
        time: now,
        ...(typeof work === 'string' && work !== '' ? { work } : {}),
      })
    }
    const written = rt.ledger.written?.(book)
    if (written && typeof written.then === 'function') {
      return written.then(() => entryId)
    }
    return entryId
  }

  function recordPairExchangeBestEffort(entry, context) {
    try {
      const out = (rt.recordPairExchange ?? recordPairExchange)(entry)
      if (out && typeof out.catch === 'function') {
        void out.catch((err) => {
          rt.warn?.('ds-bot: recording pair exchange%s failed: %s', context ? ` (${context})` : '', err?.message ?? err)
        })
      }
    } catch (err) {
      rt.warn?.('ds-bot: recording pair exchange%s failed: %s', context ? ` (${context})` : '', err?.message ?? err)
    }
  }

  function markPairExchangeDelivered({
    id,
    from,
    to,
    sessionId,
    work,
  }) {
    if (!writes() || typeof rt.ledger?.append !== 'function') return undefined
    if (typeof id !== 'string' || id === '') return undefined
    if (typeof from !== 'string' || typeof to !== 'string' || from === '' || to === '' || from === to) return undefined
    if (rt.botOf(from) === undefined || rt.botOf(to) === undefined) return undefined
    const book = pairBook(from, to)
    const markKey = `${book}\u0000${id}`
    if (deliveredPairMarks.has(markKey)) return id
    // Durable dedup across process restarts / `onAdopted` clears: if `pair-*.jsonl` already
    // holds `{ event: 'delivered', id }`, warm the in-memory set and skip appending again (#2694).
    const existing = typeof rt.ledger.records === 'function' ? rt.ledger.records(book) : undefined
    if (Array.isArray(existing) && existing.some(rec => rec?.event === 'delivered' && rec?.id === id)) {
      deliveredPairMarks.add(markKey)
      if (deliveredPairMarks.size > 4000) deliveredPairMarks.delete(deliveredPairMarks.values().next().value)
      return id
    }
    deliveredPairMarks.add(markKey)
    if (deliveredPairMarks.size > 4000) deliveredPairMarks.delete(deliveredPairMarks.values().next().value)
    rt.ledger.append(book, {
      event: 'delivered',
      id,
      sessionId: sessionId ?? rt.chatOf?.(to),
      time: Date.now(),
      ...(typeof work === 'string' && work !== '' ? { work } : {}),
    })
    const written = rt.ledger.written?.(book)
    if (written && typeof written.then === 'function') {
      return written.then(() => id)
    }
    return id
  }

  // Subagent sub-work lifecycle helpers backed by `coordDb` (`meta.child`).
  const findSubWork = (childId, { activeOnly = false, exclude } = {}) => {
    const db = existingCoordDb()
    if (db === null || typeof childId !== 'string' || childId === '') return undefined
    const candidates = db.listWorks({ activeOnly, limit: 500 })
      .filter(w => w.meta?.child === childId && !(exclude?.has?.(w.workId)))
    return candidates.at(-1)
  }
  const settleSubWork = (id, text, child) => {
    const work = findDbWork(id) ?? findSubWork(child, { activeOnly: true }) ?? findSubWork(child, { activeOnly: false })
    if (work === undefined) return undefined
    if (TERMINAL_STATUSES.has(work.status)) {
      const abandoned = takeAbandoned(work.workId)
      if (abandoned !== undefined) {
        const subName = abandoned.name ?? work.apiMeta?.name ?? work.meta?.name ?? work.title ?? 'subagent'
        const parentWork = work.parentWorkId ? existingCoordDb()?.getWork?.(work.parentWorkId) : undefined
        const targetBot = abandoned.waiting ?? abandoned.from ?? parentWork?.botId ?? work.botId
        const body = String(text ?? '').trim()
        if (targetBot !== undefined && body !== '' && typeof rt.deliver === 'function') {
          const targetSession = (parentWork?.logicalAddress ? rt.resolveLogicalSession?.(parentWork.logicalAddress) : undefined)
            ?? parentWork?.sessionId
            ?? rt.chatOf?.(targetBot)
          void rt.deliver({
            fromName: subName,
            toId: targetBot,
            ...(targetSession ? { sessionId: targetSession } : {}),
            role: 'reply',
            text: `${LATE_ANSWER}${body}`,
            replyTo: work.workId,
          }).catch(error => rt.warn?.('ds-bot: late subagent answer not sent: %s', error))
        }
      }
      return undefined
    }
    return closeWork(work.workId, work.apiMeta?.name ?? work.meta?.name ?? 'subagent', text, { deliverDirect: true })
  }
  const subWorkRun = (childId, seen) => {
    const work = findSubWork(childId, { activeOnly: false, exclude: seen })
    if (work === undefined) return undefined
    seen?.add?.(work.workId)
    return {
      id: work.workId,
      parent: work.parentWorkId ?? undefined,
      name: work.apiMeta?.name ?? work.meta?.name ?? work.title ?? 'subagent',
    }
  }
  const nameSubWork = (childId, label) => {
    if (!writableCoordDb() || typeof label !== 'string' || label.trim() === '') return
    const work = findSubWork(childId, { activeOnly: true }) ?? findSubWork(childId, { activeOnly: false })
    if (work === undefined) return
    try { rt.coordDb.updateApiMeta?.(work.workId, { name: label.trim() }) } catch {}
  }

  const offWorkSettled = rt.onWorkSettled?.(({ work, outcome, settledCalls, summary, error, notifyParents, suppressParentBotId } = {}) => {
    if (work) {
      const name = keptName(work.resultRef)
      if (name !== undefined) uncommittedStartupResults.delete(name)
      void pruneOrphanResultFiles().catch(() => {})
    }
    if (notifyParents === false || error?.abandoned === true || work?.error?.abandoned === true) return
    if (!work || !Array.isArray(settledCalls) || settledCalls.length === 0) return
    const replyText = summary
      || work.resultSummary
      || (outcome === 'failed' ? (error?.message ?? work.error?.message ?? 'Work failed.') : outcome === 'stopped' ? (error?.message ?? 'Work stopped.') : '(no reply text)')
    for (const call of settledCalls) {
      if (!call?.callerBotId || !call?.calleeBotId || call.callerBotId === call.calleeBotId) continue
      if (suppressParentBotId !== undefined && call.callerBotId === suppressParentBotId) continue
      const deliveredImmediately = typeof rt.markPairExchangeDelivered !== 'function'
      recordPairExchangeBestEffort({
        id: `reply:${call.callId ?? work.workId}`,
        from: call.calleeBotId,
        to: call.callerBotId,
        role: 'reply',
        text: replyText,
        sessionId: rt.resolveLogicalSession?.(call.returnAddress) ?? rt.chatOf?.(call.callerBotId),
        workRef: work.workRef ?? undefined,
        replyTo: work.workId,
        ...(call.roomId ? { roomId: call.roomId } : {}),
        ...(call.parentWorkId ? { work: call.parentWorkId } : {}),
        delivered: deliveredImmediately,
      }, `settled work ${work.workId}`)
    }
  })

  const offAdopted = rt.onAdopted?.(() => {
    whole.clear()
    unbackedWhole.clear()
    wholeChars = 0
    heldAnswers.clear()
    deliveredPairMarks.clear()
    resetWorkRefSeq()
  })
  ctx?.effect?.(() => {
    const timer = setTimeout(() => {
      if (disposed) return
      void (typeof rt.adoptLiveWork === 'function' ? rt.adoptLiveWork({ lazy: true }) : rt.load())
        .then(() => {
          if (disposed) return
          reconcileLostWorks()
          rt.pruneOrphanRequests?.()
          return pruneOrphanResultFiles()
        })
        .catch(error => rt.warn?.('ds-bot: lost waits not settled: %s', error))
        .finally(finishStartupSweep)
    }, 0)
    timer.unref?.()
    return async () => {
      disposed = true
      clearTimeout(timer)
      finishStartupSweep()
      offWorkSettled?.()
      offAdopted?.()
      await waitForResultPrunes()
      whole.clear()
    unbackedWhole.clear()
    wholeChars = 0
      heldAnswers.clear()
      transientImOrigins.clear()
      abandonedCache.clear()
    }
  }, 'ds-bot: lost hand-offs')

  Object.assign(rt, {
    workOf,
    openCall: createCall,
    createCall,
    scanDuplicateAdmission,
    mergeDuplicateRevision,
    openWork,
    setWorkTargetSession,
    closeWork,
    dropWork,
    takenWork: taken,
    lateWork,
    answerMissed,
    ownsWork: owns,
    waitsWork: waits,
    holdWork: hold,
    hasHeldWork,
    workAsker: askedBy,
    workImOrigin,
    mergeWorkImOrigin,
    rememberImReplyOrigin,
    imReplyOrigin,
    answerText,
    upstreamOf,
    sameWork,
    forgetBotWork: forgetBot,
    statusOf,
    waitingView,
    pausedWorksView,
    settleSubWork,
    subWorkRun,
    nameSubWork,
    abandonWork,
    abandonedWork: takeAbandoned,
    reconcileLostWorks,
    resolveWork,
    resolveWorkForSession,
    ensureForegroundWorkForBot,
    closedWorkOf,
    workRefOf,
    workStateOf,
    markWorkWorked,
    askBackWork,
    answerWork,
    cancelWork,
    pauseWork,
    resumeWork,
    recordWorkProgress,
    needInputWorksFor,
    openWorksBetween,
    noteWorkCompleted,
    checkPairLoop,
    resetPairLoop,
    resetBotLoops,
    keepResultFile: keepResult,
    waitForResultPrunes,
    readResultFile,
    // Atomically check admission dedup for `deliver_to: 'user'` delegations before
    // enqueuing into the recipient's foreground chat so a user-chat handoff cannot
    // spawn a parallel duplicate execution when the callee already has the same task.
    admitUserDelegation({
      callerBotId,
      calleeBotId,
      title,
      dedupKey,
      senderAddress,
      senderBotId,
      senderName,
      text,
      payload,
      bodyPreview,
      fgWorkId,
    }) {
      if (!writableCoordDb()) {
        throw new CoordinationError('coordination/readonly', 'Coordination database is not writable')
      }
      const roster = Object.values(state.bots ?? {})
      const goalKey = normalizeGoalKey(stripLeadingMentions(String(title ?? ''), roster))
      const claimKeys = extractClaimKeys(String(title ?? ''))
      const outcome = rt.coordDb.transaction(() => {
        const scan = scanDuplicateAdmission(rt.coordDb, { calleeBotId, goalKey, claimKeys, callerBotId })
        if (scan.collision !== undefined) {
          const existing = scan.collision.work
          // A `deliver_to: 'user'` delegation asks the callee to answer the user directly in
          // its own foreground chat. Merging into a non-foreground execution (`task` or
          // `room_work`) would keep that execution's private/group return address and never
          // deliver to the user, so only collisions with an existing `foreground` work are
          // destination-compatible for revision merging; anything else returns an explicit
          // `unsent` refusal instead of pretending the user-directed request was delivered.
          if (existing?.kind !== 'foreground') {
            return {
              duplicate: {
                collision: scan.collision,
                merged: false,
                mergeSkipped: existing !== undefined ? 'destination_mismatch' : undefined,
                mergedWorkId: undefined,
                shouldKick: false,
              },
            }
          }
          const cleanReviseText = stripLeadingMentions(String(text ?? ''), roster).trim()
          const reviseExchangeId = payload?.pairExchange?.id ?? (dedupKey !== undefined ? `revise:${dedupKey}` : `revise:${randomUUID()}`)
          const merge = mergeDuplicateRevision(rt.coordDb, {
            existing,
            callerBotId,
            text: cleanReviseText,
            dedupKey: dedupKey !== undefined ? `revise:${dedupKey}` : undefined,
            senderAddress,
            senderBotId: senderBotId ?? callerBotId,
            senderName,
            extraPayload: {
              source: payload?.source ?? {},
              ...(Array.isArray(payload?.files) && payload.files.length > 0 ? { files: payload.files } : {}),
              ...(payload?.length !== undefined ? { length: payload.length } : {}),
              ...(callerBotId !== calleeBotId ? {
                pairExchange: {
                  id: reviseExchangeId,
                  from: callerBotId,
                  to: calleeBotId,
                  work: existing.workId,
                },
              } : {}),
            },
          })
          return {
            duplicate: {
              collision: scan.collision,
              merged: merge.merged === true,
              mergeSkipped: merge.skipped,
              mergedWorkId: merge.merged === true ? existing.workId : undefined,
              shouldKick: merge.merged === true,
              ...(merge.merged === true && callerBotId !== calleeBotId ? {
                pairRecord: {
                  id: reviseExchangeId,
                  from: callerBotId,
                  to: calleeBotId,
                  role: 'request',
                  text: cleanReviseText,
                  sessionId: existing.sessionId ?? rt.chatOf?.(calleeBotId),
                  work: existing.workId,
                  audience: 'user',
                  ...(Array.isArray(payload?.files) && payload.files.length > 0 ? { files: payload.files } : {}),
                  ...(payload?.length !== undefined ? { length: payload.length } : {}),
                },
              } : {}),
            },
          }
        }
        const received = rt.coordDb.receiveMessage({
          workId: fgWorkId,
          kind: 'request',
          dedupKey,
          senderAddress,
          senderBotId,
          bodyPreview,
          payload: {
            ...(payload ?? {}),
            ...(goalKey !== undefined ? { goalKey } : {}),
            ...(claimKeys.length > 0 ? { claimKeys } : {}),
          },
          priority: 'foreground',
          wake: true,
        })
        return {
          admitted: true,
          deduplicated: received.deduplicated === true,
          seq: received.message?.seq,
        }
      })
      if (outcome?.duplicate !== undefined) {
        if (outcome.duplicate.pairRecord !== undefined) {
          recordPairExchangeBestEffort({
            ...outcome.duplicate.pairRecord,
            delivered: typeof rt.markPairExchangeDelivered !== 'function',
          }, 'duplicate user delegation')
        }
        if (outcome.duplicate.shouldKick === true && outcome.duplicate.mergedWorkId !== undefined) {
          void rt.kickScheduler?.({ botId: calleeBotId, workId: outcome.duplicate.mergedWorkId })?.catch?.(() => {})
        }
        throw duplicateRefusal({
          collision: outcome.duplicate.collision,
          calleeBotId,
          merged: outcome.duplicate.merged,
          goalKey,
          mergeSkipped: outcome.duplicate.mergeSkipped,
        })
      }
      return outcome
    },
    ...(typeof rt.recordPairExchange === 'function' ? {} : { recordPairExchange }),
    ...(typeof rt.markPairExchangeDelivered === 'function' ? {} : { markPairExchangeDelivered }),
  })
}
