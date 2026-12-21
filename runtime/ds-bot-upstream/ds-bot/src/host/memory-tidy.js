// The memory tidy. Once a day at most, for each memory that changed, a model reads all
// its entries and merges repeats, settles what contradicts, and moves details to topics.
// A merge loses words, so nothing is deleted: what leaves goes to retired.jsonl beside
// the entries, what a pass did is one batch the user can undo, a pinned entry is never
// offered, and one pass changes at most a fifth of the entries.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open as openFile, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { HEADING, MAIN, MEMORY_LIMITS, addLink, cleanEntry, cleanTopic, entryId, extractJsonCandidates, formatEntry, insertEntry, isExpired, isPinned, joinLines, parseMemory, removeLink, teamRepoNoiseProblem, topicAbout } from './memory-entries.js'
import { tidyRequest, tidySystem } from './memory-copy.js'
import { inlineUntrusted } from '../shared/quoted-text-fence.js'
import { redactSecretsForLog } from '../shared/secret-mask.js'

const EVERY_MS = 30 * 60_000
// Below this there is nothing a normal tidy would be worth a model call for
// (profile-change audits override this down to 1 entry).
const ENTRIES_MIN = 4
const SHARE_MAX = 5
const PROFILE_SHARE_MAX = 2
const PROFILE_AUDIT_SKIP_MAX = 5_000
const DRIFT_DAYS = 14
const INSTRUCTIONS_CONTEXT_MAX = 2_000
const TEAM_CORE_CONTEXT_MAX = 3_000
const RETIRED = 'retired.jsonl'
const NOTE_MAX = 120
const ITEMS_SHOWN = 20
// Bounded per-pass entry budget so large multi-topic memories never overflow context or pending.json.
const TIDY_CHARS_MIN = 4_000
const TIDY_CHARS_DEFAULT = 24_000
const TIDY_CHARS_MAX = 32_000
const PINNED_CONTEXT_MAX = 4_000
// Per-scope backoff schedule so one failing scope never starves the rest of the team.
const FAILURE_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 12 * 60 * 60_000]

const sha256 = data => createHash('sha256').update(data).digest('hex')
const entryAuditKey = entry => `${entryId(entry)}:${sha256(entry.file.lines[entry.line]).slice(0, 12)}`
const isEmptyTopicLines = lines => lines.every(line => line.trim() === '' || HEADING.test(line) || /^>\s/.test(line))
class StaleTidyError extends Error {}

async function fileSizeOfAsync(path) {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

// Reads bytes [offset, size] from `path`. Returns undefined if the file shrank below `offset`
// or is missing when `offset > 0`.
async function readTailBytesAsync(path, offset) {
  let fh
  try {
    fh = await openFile(path, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return offset === 0 ? Buffer.alloc(0) : undefined
    throw error
  }
  try {
    const { size } = await fh.stat()
    if (size < offset) return undefined
    const length = size - offset
    const buf = Buffer.alloc(length)
    let at = 0
    while (at < length) {
      const { bytesRead } = await fh.read(buf, at, length - at, offset + at)
      if (bytesRead === 0) break
      at += bytesRead
    }
    return buf.subarray(0, at)
  } finally {
    await fh.close().catch(() => {})
  }
}

// Prioritizes MEMORY.md first, then largest topics whole so duplicates and contradictions
// within the same topic stay visible together inside the pass budget. When `skipKeys` is
// supplied (multi-pass profile audits), unseen entries are prioritized first so omitted
// or modified entries are guaranteed to be inspected on subsequent passes.
function selectTidyEntries(open, budget, skipKeys) {
  const bucket = (list) => {
    const main = []
    const byTopic = new Map()
    for (const entry of list) {
      const topic = entry.file.topic
      if (topic === undefined) main.push(entry)
      else {
        let group = byTopic.get(topic)
        if (group === undefined) {
          group = []
          byTopic.set(topic, group)
        }
        group.push(entry)
      }
    }
    const orderedTopics = [...byTopic.values()].sort((a, b) => b.length - a.length)
    return [...main, ...orderedTopics.flat()]
  }
  const ordered = skipKeys && skipKeys.size > 0
    ? [...bucket(open.filter(entry => !skipKeys.has(entryAuditKey(entry)))), ...bucket(open.filter(entry => skipKeys.has(entryAuditKey(entry))))]
    : bucket(open)
  const selected = []
  let used = 0
  for (const entry of ordered) {
    const cost = entry.text.length
    if (selected.length > 0 && used + cost > budget) continue
    selected.push(entry)
    used += cost
  }
  return { selected, omitted: open.length - selected.length }
}

function selectPinnedContext(pinned, budget = PINNED_CONTEXT_MAX) {
  const main = pinned.filter(entry => entry.file.topic === undefined)
  const topics = pinned.filter(entry => entry.file.topic !== undefined)
  const kept = []
  let used = 0
  for (const entry of [...main, ...topics]) {
    if (used + entry.text.length > budget) continue
    kept.push(entry)
    used += entry.text.length
  }
  return kept
}

function roomInDraftTopic(draft, scope, topic, lineLength) {
  let topicCount = 0
  for (const [file, lines] of draft) {
    if (file !== MAIN && !isEmptyTopicLines(lines)) topicCount += 1
  }
  for (let at = 1; ; at += 1) {
    const name = at === 1 ? topic : `${topic}-${at}`
    const file = `${name}.md`
    const lines = draft.get(file)
    if (lines !== undefined && !isEmptyTopicLines(lines)) {
      if (joinLines(lines).length + lineLength + 1 <= MEMORY_LIMITS.topic) return name
      continue
    }
    if (scope.kind !== 'team' && topicCount >= MEMORY_LIMITS.topics) return undefined
    return name
  }
}

export function parseTidy(text) {
  for (const candidate of extractJsonCandidates(text)) {
    if (!candidate.includes('"changes"')) continue
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object' && Array.isArray(value.changes)) return value.changes
    } catch { /* try next candidate */ }
  }
  return undefined
}

export function installTidy(rt, memory) {
  const { ctx, config, state } = rt
  const { TEAM, ownScope, groupScope, keeperOf, scopeKey, dirOf, today, queued, recoverPending, writable, settled, loadScope, loadScopeAsync, searchEntries, searchEntriesAsync, publish, writeStep, removeStep, appendStep, truncateStep, writeText, botShot, languageNow, allEntries, entryProblem, changedSince, changedSinceAsync, noteWindow, windowUsable, USER, readdGuarded, teamCoreLinesAsync } = memory
  const readScope = loadScopeAsync ?? (async scope => loadScope(scope))
  const readSearchEntries = searchEntriesAsync ?? (async scope => searchEntries(scope))
  const hasChangedSince = changedSinceAsync ?? (async (key, time) => changedSince(key, time))
  const entriesMinFor = () => (Number.isInteger(config.memoryTidyEntriesMin) && config.memoryTidyEntriesMin > 0 ? config.memoryTidyEntriesMin : ENTRIES_MIN)
  const driftDaysFor = () => (typeof config.memoryTidyDriftDays === 'number' && Number.isFinite(config.memoryTidyDriftDays) && config.memoryTidyDriftDays >= 0 ? config.memoryTidyDriftDays : DRIFT_DAYS)
  const profileHashOf = bot => sha256(`${bot?.role ?? ''}\n${bot?.instructions ?? ''}\n${bot?.workDir ?? ''}`).slice(0, 16)
  /** @type {Set<string>} Bot scope keys whose role/instructions/workDir changed since their last tidy. */
  const profileDirty = new Set()
  /** @type {Map<string, number>} Monotonic per-scope version incremented on every profile change. */
  const profileVersion = new Map()
  // All of it sits in the memory's own folder: a private Bot's words stay in its own,
  // and an archive of a deleted Bot or group takes them along.
  const statePath = scope => join(dirOf(scope), 'tidied.json')
  const tidyDir = scope => join(dirOf(scope), 'tidy')
  const batchPath = (scope, batch) => join(tidyDir(scope), `${batch}.json`)
  const doneOf = (scope) => {
    try {
      return JSON.parse(readFileSync(statePath(scope), 'utf8'))
    } catch {
      return undefined
    }
  }
  const doneOfAsync = async (scope) => {
    try {
      return JSON.parse(await readFile(statePath(scope), 'utf8'))
    } catch {
      return undefined
    }
  }
  const staleBatchFilesAsync = async (scope, keepBatch) => {
    const dir = tidyDir(scope)
    try {
      return (await readdir(dir))
        .filter(name => name.endsWith('.json') && name !== `${keepBatch}.json`)
        .map(name => join(dir, name))
    } catch {
      return []
    }
  }

  // Every active memory with someone to read it for: a team tidy offers only
  // its topics since what every Bot always reads is the user's to change.
  function jobs() {
    const allBots = Object.values(state.bots)
    const bots = allBots
      .map(bot => ({ scope: ownScope(bot.id), keeper: bot, who: `one Bot, ${inlineUntrusted(bot.name)}` }))
    const rooms = Object.values(state.rooms).flatMap((room) => {
      const keeper = keeperOf(room)
      return keeper === undefined ? [] : [{ scope: groupScope(room.id), keeper, who: `one group chat, "${inlineUntrusted(room.name)}"` }]
    })
    const main = allBots.find(bot => rt.isMain(bot.id))
    return [...bots, ...rooms, ...(main === undefined ? [] : [{ scope: TEAM, keeper: main, who: 'the notes a team of Bots shares' }])]
  }
  const scopeEntries = (job, files) => allEntries(job.scope.kind === 'team' ? files.slice(1) : files)
  const offeredOf = (job, files) => scopeEntries(job, files).filter(entry => !isPinned(entry))
  const pinnedOf = (job, files, day) => scopeEntries(job, files).filter(entry => isPinned(entry) && !isExpired(entry, day))
  const tidyBudget = (keeper) => {
    const usable = windowUsable?.(keeper)
    if (usable === undefined) return TIDY_CHARS_DEFAULT
    return Math.min(TIDY_CHARS_MAX, Math.max(TIDY_CHARS_MIN, Math.floor(usable * 0.25)))
  }

  const maxChangesFor = (total, profileChanged) => (
    profileChanged
      ? Math.max(1, Math.floor(total / PROFILE_SHARE_MAX))
      : Math.max(1, Math.floor(total / SHARE_MAX))
  )

  async function tidy(job, { expiredOnly = false, reason = 'changed' } = {}) {
    const key = scopeKey(job.scope)
    const day = today()
    const profileChanged = reason === 'profile'
    const minEntries = profileChanged ? 1 : entriesMinFor()
    if (!expiredOnly) await noteWindow?.(job.keeper)?.catch?.(() => {})
    const files = await settled(() => readScope(job.scope))
    const offered = offeredOf(job, files)
    const pinned = pinnedOf(job, files, day)
    const ended = offered.filter(entry => isExpired(entry, day))
    const open = offered.filter(entry => !isExpired(entry, day))
    const profileEpoch = job.scope.kind === 'bot' ? (profileVersion.get(key) ?? 0) : 0
    const profileHash = job.scope.kind === 'bot' ? profileHashOf(job.keeper) : undefined
    const hadPendingProfile = job.scope.kind === 'bot' && profileDirty.has(key)
    const priorForSelection = job.scope.kind === 'bot' && profileChanged ? await doneOfAsync(job.scope) : undefined
    const priorSkipKeys = job.scope.kind === 'bot' && profileChanged
      && priorForSelection?.profileAuditTarget === profileHash
      && Array.isArray(priorForSelection?.profileAuditSkip)
      ? new Set(priorForSelection.profileAuditSkip.filter(key => typeof key === 'string' && key.includes(':')))
      : undefined
    const { selected, omitted } = selectTidyEntries(open, tidyBudget(job.keeper), priorSkipKeys)
    let profileAudited = false
    let teamCoreSnapshot = ''
    let usedLlm = false
    let skippedCrossProvider = false
    let parsedOk = false
    let changes = []
    if (job.scope.kind === 'bot' && profileChanged && open.length === 0) {
      await rt.loadSecrets?.()
      if (rt.groupVaultUnavailable?.() !== true) profileAudited = true
    } else if (!expiredOnly && selected.length >= minEntries) {
      if (job.scope.kind === 'bot' && rt.botOf(job.keeper.id) === undefined) return
      const max = maxChangesFor(selected.length + ended.length, profileChanged)
      const tidyCacheKey = job.scope.kind === 'group'
        ? `mem-tidy:group:${job.scope.roomId}`
        : job.scope.kind === 'team'
          ? 'mem-tidy:team'
          : `mem-tidy:${job.keeper.id}`
      const existingTopics = files.slice(1)
        .filter(file => file.topic !== undefined && !isEmptyTopicLines(file.lines))
        .map(file => ({ name: file.topic, about: topicAbout(file) }))
      if (job.scope.kind === 'bot' || job.scope.kind === 'group') await rt.loadSecrets?.()
      if (job.scope.kind === 'group' && rt.groupVaultUnavailable?.()) return
      const vaultUnavailable = job.scope.kind === 'bot' && rt.groupVaultUnavailable?.() === true
      // If a profile audit was triggered while the secret vault is locked, wait until
      // it unlocks rather than running blind and losing the pending profile audit.
      if (profileChanged && vaultUnavailable) return
      let crossProviderUsed = false
      const scrubReference = (text) => {
        if (typeof text !== 'string' || text === '') return ''
        return redactSecretsForLog(rt.redactSecrets?.(text) ?? text)
      }
      // Redact full unclipped role & instructions BEFORE clipping so saved secrets
      // straddling the clip boundary are never split past the redactor.
      const rawInstructions = job.scope.kind === 'bot' && !vaultUnavailable && typeof job.keeper.instructions === 'string' ? job.keeper.instructions.trim() : ''
      const scrubbedInstructions = scrubReference(rawInstructions).trim()
      const instructions = scrubbedInstructions === ''
        ? undefined
        : scrubbedInstructions.length > INSTRUCTIONS_CONTEXT_MAX
          ? `${scrubbedInstructions.slice(0, INSTRUCTIONS_CONTEXT_MAX)} […]`
          : scrubbedInstructions
      const rawRole = job.scope.kind === 'bot' && !vaultUnavailable && typeof job.keeper.role === 'string' ? job.keeper.role.trim() : ''
      const scrubbedRole = scrubReference(rawRole).trim()
      const role = scrubbedRole === '' ? undefined : scrubbedRole
      // Only pass DS Bot-owned team core memory into per-Bot tidy (never external
      // workspace AGENTS.md, which lives outside our atomic lock and DSH render contract).
      const teamCore = job.scope.kind === 'bot' && typeof teamCoreLinesAsync === 'function'
        ? await teamCoreLinesAsync(TEAM_CORE_CONTEXT_MAX).catch(() => [])
        : []
      teamCoreSnapshot = teamCore.join('\n')
      const baseTidyArgs = { entries: selected, pinned: selectPinnedContext(pinned), topics: existingTopics, omitted, today: day, language: languageNow(), teamCore }
      const request = tidyRequest({ ...baseTidyArgs, role, instructions })
      const crossProviderRequest = role === undefined && instructions === undefined ? undefined : tidyRequest(baseTidyArgs)
      const mask = job.scope.kind === 'group' ? memory.groupMemoryMask(job.scope.roomId) : undefined
      const shotOptions = crossProviderRequest === undefined && !profileChanged
        ? undefined
        : {
            ...(crossProviderRequest === undefined ? {} : { crossProviderText: mask?.(crossProviderRequest) ?? crossProviderRequest }),
            forbidCrossProvider: profileChanged,
            onCrossProvider: () => { crossProviderUsed = true },
          }
      usedLlm = true
      let reply
      try {
        reply = await botShot(job.keeper, tidySystem({ who: job.who, max, scopeKind: job.scope.kind, profileChanged }), mask?.(request) ?? request, { sessionId: job.scope.kind === 'bot' ? rt.chatOf(job.keeper.id) : job.scope.kind === 'group' ? job.scope.roomId : rt.chatOf(job.keeper.id), kind: 'memory', cacheKey: tidyCacheKey }, shotOptions)
      } catch (error) {
        if (error?.code === 'MEMORY_CROSS_PROVIDER_SKIPPED') {
          skippedCrossProvider = true
          crossProviderUsed = true
          // Do not let a deferred profile audit starve regular tidy indefinitely when
          // the scope also has enough entries and regular tidy (changed/drift) is due:
          // fall back to a profile-free pass while keeping profileAuditPending for retry.
          if (profileChanged && selected.length >= entriesMinFor()) {
            const prior = await doneOfAsync(job.scope)
            const regularChanged = prior?.day !== day && await hasChangedSince(key, prior?.time)
            const driftDays = driftDaysFor()
            const lastMs = prior?.time === undefined ? Number.NaN : Date.parse(prior.time)
            const regularDrift = prior?.day !== day && driftDays > 0 && Number.isFinite(lastMs) && Date.now() - lastMs >= driftDays * 86_400_000
            if (regularChanged || regularDrift) {
              const safeMax = maxChangesFor(selected.length + ended.length, false)
              const safeReq = tidyRequest(baseTidyArgs)
              reply = await botShot(
                job.keeper,
                tidySystem({ who: job.who, max: safeMax, scopeKind: job.scope.kind, profileChanged: false }),
                mask?.(safeReq) ?? safeReq,
                { sessionId: rt.chatOf(job.keeper.id), kind: 'memory', cacheKey: tidyCacheKey },
              )
              skippedCrossProvider = false
            }
          }
        } else {
          throw error
        }
      }
      if (!skippedCrossProvider) {
        const parsed = parseTidy(reply)
        if (parsed === undefined) {
          rt.warn('ds-bot: the memory tidy of %s got no list of changes from the model', key)
          // Do not stamp tidied.json for the rest of the day on an unparseable response
          // when no expired entries need retiring: let tick() back off and retry later.
          if (ended.length === 0) throw new Error('the memory tidy got no list of changes from the model')
        } else {
          parsedOk = true
          changes = parsed
          if (job.scope.kind === 'bot' && !vaultUnavailable && !crossProviderUsed) profileAudited = true
        }
      }
    }
    const isStaleNow = () => {
      const cur = rt.botOf(job.keeper.id)
      if (cur === undefined) return true
      if (job.scope.kind !== 'bot') return false
      return (profileVersion.get(key) ?? 0) !== profileEpoch || profileHashOf(cur) !== profileHash
    }
    let commitOutcome = { committed: false, profileAuditComplete: false }
    await queued(async () => {
      await recoverPending()
      if (isStaleNow()) return
      if (job.scope.kind === 'bot') {
        // Re-verify DS Bot-owned team core memory inside the write queue before applying
        // model-proposed retirements so concurrent team-core edits cannot drop the last copy.
        if (usedLlm && changes.length > 0 && typeof teamCoreLinesAsync === 'function') {
          const liveTeamCore = await teamCoreLinesAsync(TEAM_CORE_CONTEXT_MAX).catch(() => undefined)
          if (liveTeamCore === undefined || liveTeamCore.join('\n') !== teamCoreSnapshot) return
        }
      }
      if (isStaleNow()) return
      writable(job.scope, USER)
      commitOutcome = await applyTidy(job, key, day, changes, selected, ended, {
        expiredOnly,
        usedLlm,
        skippedCrossProvider,
        parsedOk,
        profileChanged,
        hadPendingProfile,
        profileHash,
        profileAudited,
        isStaleNow,
      })
    })
    // Consume profileDirty once a profile audit completes OR a profile pass ran/deferred
    // for today (recorded in profileAttemptDay), preventing same-day 30-minute tick loops.
    // Keep profileDirty intact when a regular/expired pass ran while the vault was locked
    // so unlocking immediately triggers the pending profile audit.
    if (commitOutcome.committed && (profileVersion.get(key) ?? 0) === profileEpoch && (commitOutcome.profileAuditComplete || profileChanged)) {
      profileDirty.delete(key)
    }
  }

  async function applyTidy(job, key, day, changes, numbered, ended, { expiredOnly = false, usedLlm = false, skippedCrossProvider = false, parsedOk = false, profileChanged = false, hadPendingProfile = false, profileHash, profileAudited = false, isStaleNow } = {}) {
    const freshPrior = await doneOfAsync(job.scope)
    const files = await readScope(job.scope)
    const offered = offeredOf(job, files)
    const byId = new Map(offered.map(entry => [entryId(entry), entry]))
    const draft = new Map(files.map(file => [file.file, [...file.lines]]))
    const main = files[0]
    const budget = { left: maxChangesFor(Math.min(offered.length, numbered.length + ended.length), profileChanged && profileAudited) }
    const retired = []
    const items = []
    const counts = { merged: 0, moved: 0, retired: 0 }
    const batch = randomUUID()
    const time = new Date().toISOString()
    const take = (entry) => { draft.set(entry.file.file, draft.get(entry.file.file).filter(line => line !== entry.file.lines[entry.line])) }
    const retire = (entry, why, extra = {}) => retired.push({ batch, time, file: entry.file.file, line: entry.file.lines[entry.line], why, ...extra })
    const unchanged = (expected) => {
      if (expected === undefined) return undefined
      const current = byId.get(entryId(expected))
      if (current?.file.file === expected.file.file && current.file.lines[current.line] === expected.file.lines[expected.line]) return current
      return undefined
    }
    const pick = at => unchanged(numbered[Number(at) - 1])
    const used = new Set()
    const removedIds = new Set()

    for (const expected of ended) {
      const entry = unchanged(expected)
      if (entry === undefined) continue
      take(entry)
      retire(entry, 'ended')
      used.add(entry)
      removedIds.add(entryId(entry))
      counts.retired += 1
      items.push({ op: 'retired', text: entry.text })
    }

    for (const change of changes) {
      const op = String(change?.op ?? '')
      if (op === 'about') {
        const name = cleanTopic(change.topic)
        const lines = draft.get(`${name}.md`)
        const text = cleanEntry(change.text).slice(0, NOTE_MAX)
        if (name === undefined || lines === undefined || text === '' || entryProblem(text) !== undefined) continue
        if (job.scope.kind === 'team' && teamRepoNoiseProblem(text) !== undefined) continue
        const kept = lines.filter(line => !/^>\s*\S/.test(line))
        const title = kept.findIndex(line => HEADING.test(line))
        while (title !== -1 && kept[title + 1] === '' && kept[title + 2] === '') kept.splice(title + 1, 1)
        kept.splice(title + 1, 0, ...(kept[title + 1] === '' ? [] : ['']), `> ${text}`)
        draft.set(`${name}.md`, kept)
        continue
      }
      if (op === 'merge') {
        const rawEntries = [...new Set((Array.isArray(change.entries) ? change.entries : []).map(pick))]
        if (rawEntries.some(entry => entry === undefined || used.has(entry))) continue
        const text = cleanEntry(change.text)
        // A merge writes new text too: it may not silently re-add what memory
        // dropped within the guard window, or launder new repo noise into team memory.
        if (rawEntries.length < 2 || rawEntries.length > budget.left || entryProblem(text) !== undefined) continue
        if (job.scope.kind === 'team' && teamRepoNoiseProblem(text, rawEntries.map(entry => entry.text)) !== undefined) continue
        if (await readdGuarded?.(job.scope, text, { liveInputs: rawEntries.map(entry => ({ id: entryId(entry), text: entry.text })) }) !== undefined) continue
        budget.left -= rawEntries.length
        // Keep the merged survivor in MEMORY.md when merging across MEMORY.md and a topic
        // (unless the merged line would push MEMORY.md past its limit), so resident entries
        // are not accidentally demoted by list order; within the same layer preserve caller order.
        const mainLimit = MEMORY_LIMITS[job.scope.kind] ?? MEMORY_LIMITS.bot
        const mainCandidate = rawEntries.find(e => e.file.topic === undefined)
        const keepMain = mainCandidate !== undefined && (
          joinLines(draft.get(MAIN)).length - mainCandidate.file.lines[mainCandidate.line].length + text.length + 64 <= mainLimit
        )
        const entries = keepMain
          ? rawEntries.toSorted((a, b) => (a.file.topic === undefined ? 0 : 1) - (b.file.topic === undefined ? 0 : 1))
          : rawEntries
        const [first, ...rest] = entries
        const line = formatEntry(text, { ...first.meta, id: entryId(first), updated: day, merged: entries.map(entryId).join(' ') })
        draft.set(first.file.file, draft.get(first.file.file).map(item => (item === first.file.lines[first.line] ? line : item)))
        rest.forEach(entry => { take(entry); removedIds.add(entryId(entry)) })
        entries.forEach(entry => { retire(entry, 'merged', { into: entryId(first) }); used.add(entry) })
        counts.merged += entries.length
        items.push({ op: 'merged', text })
        continue
      }
      const entry = pick(change?.entry)
      if (entry === undefined || used.has(entry) || budget.left < 1) continue
      if (op === 'retire') {
        budget.left -= 1
        take(entry)
        const reason = String(change.why ?? '')
        const mask = job.scope.kind === 'group' ? memory.groupMemoryMask(job.scope.roomId) : undefined
        retire(entry, (mask?.(reason) ?? reason).slice(0, NOTE_MAX) || 'retired')
        used.add(entry)
        removedIds.add(entryId(entry))
        counts.retired += 1
        items.push({ op: 'retired', text: entry.text })
      } else if (op === 'move' && entry.file.topic === undefined) {
        const raw = cleanTopic(change.topic)
        if (raw === undefined) continue
        const line = entry.file.lines[entry.line]
        const name = roomInDraftTopic(draft, job.scope, raw, line.length)
        if (name === undefined) continue
        budget.left -= 1
        take(entry)
        const base = draft.get(`${name}.md`) ?? parseMemory(`# ${name}\n`).lines
        draft.set(`${name}.md`, insertEntry(base, line))
        if (!parseMemory(joinLines(draft.get(MAIN))).links.includes(name)) draft.set(MAIN, addLink(draft.get(MAIN), name))
        used.add(entry)
        counts.moved += 1
        items.push({ op: 'moved', text: entry.text, topic: name })
      }
    }

    const dir = dirOf(job.scope)
    const touched = []
    const steps = []
    const before = new Map(files.map(file => [file.file, file.content]))
    for (const [file, lines] of draft) {
      const emptied = file !== MAIN && isEmptyTopicLines(lines)
      const was = before.get(file) ?? null
      const now = emptied ? null : lines.length === 0 ? '' : joinLines(lines)
      if (was === now || (was === '' && lines.length === 0)) continue
      touched.push({ file, before: was, after: now })
    }
    for (const item of touched.filter(entry => entry.after === null)) {
      const name = item.file.slice(0, -3)
      const lines = removeLink(draft.get(MAIN), name)
      draft.set(MAIN, lines)
    }
    const mainNow = joinLines(draft.get(MAIN))
    const mainItem = touched.find(item => item.file === MAIN)
    if (mainItem !== undefined) mainItem.after = mainNow
    else if (main.content !== mainNow && main.lines.length > 0) touched.push({ file: MAIN, before: main.content, after: mainNow })

    const remainingOpen = offered.filter(entry => !isExpired(entry, day) && !removedIds.has(entryId(entry)))
    const remainingOpenKeys = new Set(remainingOpen.map(entryAuditKey))
    const auditingProfile = job.scope.kind === 'bot' && (
      profileChanged
      || freshPrior?.profileAuditPending === true
      || (freshPrior?.profileHash !== undefined && freshPrior.profileHash !== profileHash)
    )
    const carrySkip = freshPrior?.profileAuditTarget === profileHash && Array.isArray(freshPrior?.profileAuditSkip)
      ? freshPrior.profileAuditSkip.filter(skipKey => typeof skipKey === 'string' && skipKey.includes(':'))
      : []
    const nextSkipSet = new Set(carrySkip)
    if (auditingProfile && profileAudited && budget.left > 0) {
      for (const entry of numbered) {
        const live = unchanged(entry)
        if (live !== undefined) nextSkipSet.add(entryAuditKey(live))
      }
    }
    const liveSkip = [...nextSkipSet].filter(skipKey => remainingOpenKeys.has(skipKey)).slice(0, PROFILE_AUDIT_SKIP_MAX)
    const hitCap = touched.length > 0 && budget.left === 0 && remainingOpen.length > 0
    const unseenRemain = remainingOpenKeys.size <= PROFILE_AUDIT_SKIP_MAX && remainingOpen.some(entry => !nextSkipSet.has(entryAuditKey(entry)))
    const profilePassIncomplete = auditingProfile && profileAudited && (hitCap || (budget.left > 0 && unseenRemain))
    const profileAuditComplete = profileAudited && !profilePassIncomplete
    const stampedProfileHash = profileAuditComplete ? profileHash : freshPrior?.profileHash
    const profileAuditPending = job.scope.kind === 'bot'
      && !profileAuditComplete
      && (profileChanged || hadPendingProfile || freshPrior?.profileAuditPending === true)
    const stampedProfileAttemptDay = profileAuditComplete
      ? undefined
      : profileChanged
        ? day
        : hadPendingProfile
          ? undefined
          : freshPrior?.profileAttemptDay
    const stampedProfileTarget = !profileAuditPending
      ? undefined
      : auditingProfile && profileAudited && liveSkip.length > 0
        ? profileHash
        : freshPrior?.profileAuditTarget === profileHash
          ? freshPrior.profileAuditTarget
          : undefined
    const stampedProfileSkip = stampedProfileTarget === undefined
      ? []
      : auditingProfile && profileAudited
        ? liveSkip
        : carrySkip.filter(skipKey => remainingOpenKeys.has(skipKey)).slice(0, PROFILE_AUDIT_SKIP_MAX)

    // Keep regular tidy baseline time/day orthogonal from zero-LLM skips (pure
    // cross-provider profile skip or expired-only cleanup) so 14-day drift timers
    // and same-day journal writes are never starved or swallowed.
    const ranModelPass = usedLlm && !skippedCrossProvider && parsedOk
    const advanceRegular = ranModelPass || (!usedLlm && !expiredOnly && !profileChanged)
    const stampedTime = advanceRegular ? time : freshPrior?.time
    const stampedDay = advanceRegular ? day : freshPrior?.day

    const profileFields = {
      ...(stampedProfileHash === undefined ? {} : { profileHash: stampedProfileHash }),
      ...(profileAuditPending ? { profileAuditPending: true } : {}),
      ...(stampedProfileAttemptDay === undefined ? {} : { profileAttemptDay: stampedProfileAttemptDay }),
      ...(stampedProfileTarget === undefined ? {} : { profileAuditTarget: stampedProfileTarget }),
      ...(stampedProfileSkip.length === 0 ? {} : { profileAuditSkip: stampedProfileSkip }),
    }
    const record = {
      ...(stampedTime === undefined ? {} : { time: stampedTime }),
      ...(stampedDay === undefined ? {} : { day: stampedDay }),
      ...(freshPrior?.batch === undefined ? {} : { previous: freshPrior.batch }),
      ...profileFields,
    }
    const stamp = { ...record, ...counts, ...(touched.length === 0 ? {} : { batch, batchTime: time, items: items.slice(0, ITEMS_SHOWN) }) }
    const assertFresh = () => {
      if (isStaleNow?.()) throw new StaleTidyError()
    }
    if (isStaleNow?.()) return { committed: false, profileAuditComplete: false }
    if (touched.length === 0) {
      if (rt.readOnly() === undefined) {
        // Preserve any currently-valid undoable batch (and its original batchTime so
        // no-op rechecks do not hide newer undo batches from other scopes).
        const keepBatch = typeof freshPrior?.batch === 'string' && freshPrior.batch !== ''
        const {
          time: _oldTime,
          day: _oldDay,
          profileHash: _oldProfileHash,
          profileAuditPending: _oldProfileAuditPending,
          profileAttemptDay: _oldProfileAttemptDay,
          profileAuditTarget: _oldProfileAuditTarget,
          profileAuditSkip: _oldProfileAuditSkip,
          agentsHash: _oldAgentsHash,
          ...priorBase
        } = freshPrior ?? {}
        const noopStamp = keepBatch
          ? {
              ...priorBase,
              batchTime: freshPrior.batchTime ?? freshPrior.time,
              ...(stampedTime === undefined ? {} : { time: stampedTime }),
              ...(stampedDay === undefined ? {} : { day: stampedDay }),
              ...profileFields,
            }
          : stamp
        try {
          await writeText(statePath(job.scope), JSON.stringify(noopStamp), assertFresh)
        } catch (error) {
          if (error instanceof StaleTidyError) return { committed: false, profileAuditComplete: false }
          throw error
        }
        for (const oldPath of await staleBatchFilesAsync(job.scope, keepBatch ? freshPrior.batch : '')) await unlink(oldPath).catch(() => {})
      }
      return { committed: true, profileAuditComplete }
    }
    for (const item of touched) steps.push(item.after === null ? removeStep(join(dir, item.file)) : writeStep(join(dir, item.file), item.after))
    const retiredPath = join(dir, RETIRED)
    const retiredOffset = await fileSizeOfAsync(retiredPath)
    const retiredDelta = retired.length > 0 ? `${retired.map(row => JSON.stringify(row)).join('\n')}\n` : ''
    const retiredHash = retired.length > 0 ? sha256(retiredDelta) : ''
    if (retired.length > 0) steps.push(appendStep(retiredPath, retiredDelta, retiredOffset))
    steps.push(writeStep(batchPath(job.scope, batch), JSON.stringify({ batch, scope: key, files: touched, retiredOffset, retiredLines: retired.length, retiredHash })))
    for (const oldPath of await staleBatchFilesAsync(job.scope, batch)) steps.push(removeStep(oldPath))
    steps.push(writeStep(statePath(job.scope), JSON.stringify(stamp)))
    // Check staleness synchronously inside publish()'s atomic pending.json commit guard
    // so concurrent profile edits during publish() pre-checks abort the commit.
    try {
      await publish({ op: 'tidy', scope: key, steps, row: { op: 'tidy', scope: key, batch, ...counts, actor: job.keeper.id, actorName: job.keeper.name, auto: true }, beforeCommit: assertFresh })
    } catch (error) {
      if (error instanceof StaleTidyError) return { committed: false, profileAuditComplete: false }
      throw error
    }
    return { committed: true, profileAuditComplete }
  }

  // A batch comes back whole, or not at all: a file changed since is left as it reads.
  async function undoTidy(scope, batch) {
    const key = scopeKey(scope)
    await queued(async () => {
      await recoverPending()
      writable(scope, USER)
      const last = await doneOfAsync(scope)
      if (batch === '' || last?.batch !== batch) throw new Error('That tidy is not the latest one of this memory.')
      const saved = JSON.parse(await readFile(batchPath(scope, batch), 'utf8'))
      const dir = dirOf(scope)
      const read = async (file) => { try { return await readFile(join(dir, file), 'utf8') } catch { return null } }
      const currentFiles = await Promise.all(saved.files.map(item => read(item.file)))
      if (saved.files.some((item, idx) => currentFiles[idx] !== item.after)) throw new Error('This memory has changed since that tidy, so it cannot be undone as a whole.')
      const steps = saved.files.map(item => (item.before === null ? removeStep(join(dir, item.file)) : writeStep(join(dir, item.file), item.before)))
      const retiredPath = join(dir, RETIRED)
      if (typeof saved.retiredOffset === 'number') {
        const tail = await readTailBytesAsync(retiredPath, saved.retiredOffset)
        if (tail === undefined) throw new Error('This memory has changed since that tidy, so it cannot be undone as a whole.')
        if ((saved.retiredLines ?? 0) === 0) {
          if (tail.length !== 0) throw new Error('This memory has changed since that tidy, so it cannot be undone as a whole.')
        } else {
          if (sha256(tail) !== saved.retiredHash) throw new Error('This memory has changed since that tidy, so it cannot be undone as a whole.')
          steps.push(saved.retiredOffset === 0 ? removeStep(retiredPath) : truncateStep(retiredPath, saved.retiredOffset))
        }
      } else if (typeof saved.retiredBefore === 'string') {
        steps.push(saved.retiredBefore === '' ? removeStep(retiredPath) : writeStep(retiredPath, saved.retiredBefore))
      }
      steps.push(removeStep(batchPath(scope, batch)))
      const { batch: _gone, batchTime: _batchTime, items: _items, ...rest } = last
      steps.push(writeStep(statePath(scope), JSON.stringify({ ...rest, undone: batch })))
      await publish({ op: 'tidy-undo', scope: key, steps, row: { op: 'tidy-undo', scope: key, batch, actor: 'user', actorName: 'user' } })
    })
  }

  const tidyView = (scopes) => {
    const latest = Object.entries(scopes).map(([tag, scope]) => ({ tag, ...doneOf(scope) })).filter(item => item.batch !== undefined).sort((a, b) => String(b.batchTime ?? b.time ?? '').localeCompare(String(a.batchTime ?? a.time ?? '')))[0]
    return latest === undefined ? null : { scope: latest.tag, batch: latest.batch, at: latest.batchTime ?? latest.time, merged: latest.merged, moved: latest.moved, retired: latest.retired, items: latest.items ?? [] }
  }
  const tidyViewAsync = async (scopes) => {
    const items = await Promise.all(Object.entries(scopes).map(async ([tag, scope]) => ({ tag, ...(await doneOfAsync(scope)) })))
    const latest = items.filter(item => item.batch !== undefined).sort((a, b) => String(b.batchTime ?? b.time ?? '').localeCompare(String(a.batchTime ?? a.time ?? '')))[0]
    return latest === undefined ? null : { scope: latest.tag, batch: latest.batch, at: latest.batchTime ?? latest.time, merged: latest.merged, moved: latest.moved, retired: latest.retired, items: latest.items ?? [] }
  }

  const scopeEntryCountsAsync = async (job, day) => {
    try {
      const list = (await readSearchEntries(job.scope))
        .filter(entry => (job.scope.kind !== 'team' || entry.file.topic !== undefined) && !isPinned(entry))
      let open = 0
      let expired = false
      for (const entry of list) {
        if (isExpired(entry, day)) expired = true
        else open += 1
      }
      return { open, expired }
    } catch {
      return { open: 0, expired: false }
    }
  }

  // One memory at a time: due when a Bot's profile changed, when entries changed
  // since the last tidy, when staleness drift is overdue, or when expired entries
  // wait to retire.
  const dueReasonAsync = async (job) => {
    const last = await doneOfAsync(job.scope)
    const day = today()
    const key = scopeKey(job.scope)
    if (job.scope.kind === 'bot' && rt.groupVaultUnavailable?.() !== true) {
      const dirty = profileDirty.has(key)
      const persistedPending = last?.profileAuditPending === true
        || (last?.profileHash !== undefined && last.profileHash !== profileHashOf(job.keeper))
      // Live in-session profile edits bypass the same-day gate once; persisted
      // pending profile audits (including first-time cross-provider skips with no
      // prior profileHash) retry at most once per day via orthogonal profileAttemptDay
      // so regular tidy or expired-only runs never block or starve them.
      if (dirty || (last?.profileAttemptDay !== day && persistedPending)) {
        const { open } = await scopeEntryCountsAsync(job, day)
        if (open > 0) return 'profile'
        profileDirty.delete(key)
      }
    }
    if (last?.day === day) return undefined
    if (await hasChangedSince(key, last?.time)) return 'changed'
    const { open, expired } = await scopeEntryCountsAsync(job, day)
    if (open >= entriesMinFor()) {
      const driftDays = driftDaysFor()
      if (driftDays > 0 && last?.time !== undefined) {
        const lastMs = Date.parse(last.time)
        if (Number.isFinite(lastMs) && Date.now() - lastMs >= driftDays * 86_400_000) return 'drift'
      }
    }
    return expired ? 'expired' : undefined
  }
  /** @type {Map<string, {count: number, until: number}>} */
  const failures = new Map()
  let nextJobIndex = 0
  let running = false
  const backoffFor = (count) => {
    if (typeof config.memoryTidyBackoffMs === 'number' && config.memoryTidyBackoffMs >= 0) return config.memoryTidyBackoffMs
    return FAILURE_BACKOFF_MS[Math.min(count - 1, FAILURE_BACKOFF_MS.length - 1)]
  }
  async function tick() {
    if (running || rt.readOnly() !== undefined) return
    running = true
    try {
      await rt.load()
      const list = jobs()
      if (list.length === 0) return
      const now = Date.now()
      const start = nextJobIndex % list.length
      let picked
      for (let offset = 0; offset < list.length; offset += 1) {
        const idx = (start + offset) % list.length
        const job = list[idx]
        const key = scopeKey(job.scope)
        const priorFailure = failures.get(key)
        if (priorFailure !== undefined && now < priorFailure.until) continue
        const reason = await dueReasonAsync(job)
        if (reason === undefined) continue
        picked = { job, key, reason, idx }
        break
      }
      if (picked === undefined) return
      nextJobIndex = (picked.idx + 1) % list.length
      try {
        await tidy(picked.job, { expiredOnly: picked.reason === 'expired', reason: picked.reason })
        failures.delete(picked.key)
      } catch (error) {
        const count = (failures.get(picked.key)?.count ?? 0) + 1
        failures.set(picked.key, { count, until: Date.now() + backoffFor(count) })
        rt.warn('ds-bot: the memory tidy of %s failed: %s', picked.key, error?.message ?? error)
      }
    } catch (error) {
      rt.warn('ds-bot: the memory tidy failed: %s', error?.message ?? error)
    } finally {
      running = false
    }
  }

  const persistProfilePending = (scope, key, epoch) => queued(async () => {
    await recoverPending()
    if (rt.readOnly() !== undefined) return
    if ((profileVersion.get(key) ?? 0) !== epoch) return
    const cur = rt.botOf(scope.botId)
    if (cur === undefined) return
    const freshPrior = await doneOfAsync(scope)
    const { open } = await scopeEntryCountsAsync({ scope, keeper: cur }, today())
    if (open === 0 && freshPrior?.profileAuditPending !== true) return
    const assertFresh = () => {
      if (rt.readOnly() !== undefined || (profileVersion.get(key) ?? 0) !== epoch || rt.botOf(scope.botId) === undefined) {
        throw new StaleTidyError()
      }
    }
    const {
      profileAttemptDay: _oldProfileAttemptDay,
      profileAuditTarget: _oldProfileAuditTarget,
      profileAuditSkip: _oldProfileAuditSkip,
      ...priorBase
    } = freshPrior ?? {}
    try {
      await writeText(statePath(scope), JSON.stringify({ ...priorBase, profileAuditPending: true }), assertFresh)
    } catch (error) {
      if (error instanceof StaleTidyError) return
      throw error
    }
  })

  const offBotUpdate = rt.onBotUpdate?.(({ bot, prev }) => {
    if (!bot) return
    const scope = ownScope(bot.id)
    const key = scopeKey(scope)
    if (bot.role !== prev?.role || bot.instructions !== prev?.instructions || bot.workDir !== prev?.workDir) {
      failures.delete(key)
      const epoch = (profileVersion.get(key) ?? 0) + 1
      profileVersion.set(key, epoch)
      profileDirty.add(key)
      return persistProfilePending(scope, key, epoch)
    }
  })

  if (config.memoryTidy !== false) {
    ctx.effect(() => {
      const timer = setInterval(() => void tick(), config.memoryTidyEveryMs ?? EVERY_MS)
      timer.unref?.()
      return () => {
        clearInterval(timer)
        offBotUpdate?.()
      }
    }, 'ds-bot: memory tidy')
  } else if (typeof offBotUpdate === 'function') {
    ctx.effect(() => () => offBotUpdate(), 'ds-bot: memory tidy hooks')
  }

  const tidyNow = async (key) => {
    await rt.load()
    const job = jobs().find(item => scopeKey(item.scope) === key)
    if (job === undefined) return
    const last = await doneOfAsync(job.scope)
    const dirty = job.scope.kind === 'bot' && (
      profileDirty.has(key)
      || last?.profileAuditPending === true
      || (last?.profileHash !== undefined && last.profileHash !== profileHashOf(job.keeper))
    )
    if (dirty || last?.day !== today()) {
      await tidy(job, { reason: dirty ? 'profile' : 'changed' })
      failures.delete(key)
    }
  }
  const forgetScope = (key) => {
    if (typeof key === 'string') {
      failures.delete(key)
      profileDirty.delete(key)
      profileVersion.delete(key)
    }
  }
  return { tidyView, tidyViewAsync, undoTidy, tidyNow, tidyTick: tick, forgetScope }
}
