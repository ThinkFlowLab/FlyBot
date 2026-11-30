// Canonical reaction keys and idempotent legacy-key migration shared across
// plugin mode (AssistantCell, TriggerCell, GroupReplies), desktop live views
// (AssistantRow), and earlier-part history (ChatRows / EarlierParts).
//
// Canonical keys are anchored to the immutable owning part `sessionId` plus
// the durable message identifier (`seq` for Bot DM replies; `messageId`,
// `callId:index`, or `seq` for group messages), so reactions survive segment
// rollovers, reloads, and switching between plugin mode and the desktop app.

// Matches DSH's `conversationContextKey('assistant-step', `${turn}:${step}`)`
// from `@deepseek-ai/dsh-client-ui-conversation` (`${kind.length}:${kind}${id}`).
export function assistantStepContextKey(turn, step) {
  if (!Number.isInteger(turn) || !Number.isInteger(step)) return undefined
  const kind = 'assistant-step'
  return `${kind.length}:${kind}${turn}:${step}`
}

// Chronological segment IDs after `partSessionId` for a Bot or group chat.
// Recovers pre-migration reactions that old `ChatRows` saved under whichever
// later part `sessionId` was active when the user reacted (across 1, 2, or N
// rollovers). Boundary: if an intermediate segment ID was permanently dropped
// from `bot.parts` / `room.ownParts`, legacy keys stored under that vanished
// segment ID cannot be inferred.
export function laterPartIdsOf(roster, partSessionId, activeSessionId, { room = false } = {}) {
  if (typeof partSessionId !== 'string' || partSessionId === '') return []
  const entry = room
    ? (roster?.roomsById?.[partSessionId] ?? roster?.roomsById?.[activeSessionId])
    : (roster?.byId?.[partSessionId] ?? roster?.byId?.[activeSessionId])
  const raw = room
    ? [...(entry?.ownParts ?? []), entry?.sessionId, activeSessionId]
    : [...(entry?.parts ?? []), entry?.sessionId, activeSessionId]
  const chain = []
  for (const id of raw) {
    if (typeof id === 'string' && id !== '' && !chain.includes(id)) chain.push(id)
  }
  const idx = chain.indexOf(partSessionId)
  if (idx >= 0) return chain.slice(idx + 1)
  return typeof activeSessionId === 'string' && activeSessionId !== '' && activeSessionId !== partSessionId
    ? [activeSessionId]
    : []
}

const NON_NEG_INT_KEY = /^(?:0|[1-9]\d*)$/

function uniqueKeys(canonical, candidates) {
  const legacy = []
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '' || candidate === canonical || legacy.includes(candidate)) continue
    legacy.push(candidate)
  }
  return legacy.length > 0 ? legacy : undefined
}

function isSplitLegacyEntry(entry) {
  return Boolean(
    entry
    && typeof entry === 'object'
    && typeof entry.key === 'string'
    && entry.key !== ''
    && Number.isInteger(entry.offset)
    && entry.offset >= 0
    && Number.isInteger(entry.count)
    && entry.count >= 0
    && Array.isArray(entry.targets)
    && entry.targets.length > 0,
  )
}

function splitOwnerFor(targets, idx) {
  return targets.find(
    target => target?.key
      && Number.isInteger(target.offset)
      && target.offset >= 0
      && Number.isInteger(target.count)
      && target.count > 0
      && idx >= target.offset
      && idx < target.offset + target.count,
  )
}

export function botTimeLegacyKeys({ partSessionId, sessionId, roster, time } = {}) {
  const owner = typeof partSessionId === 'string' && partSessionId !== ''
    ? partSessionId
    : (typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
  if (owner === undefined || !Number.isFinite(time)) return []
  const out = [`${owner}:${time}`]
  for (const laterId of laterPartIdsOf(roster, owner, sessionId, { room: false })) {
    const candidate = `${laterId}:${time}`
    if (!out.includes(candidate)) out.push(candidate)
  }
  return out
}

export function botReactionIdentity({ partSessionId, sessionId, roster, seq, turn, step, time, nodeKey, legacyRun } = {}) {
  const owner = typeof partSessionId === 'string' && partSessionId !== ''
    ? partSessionId
    : (typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
  if (owner === undefined) return null

  const hasSeq = Number.isInteger(seq)
  const hasTurn = Number.isInteger(turn)
  const hasTime = Number.isFinite(time)
  const key = hasSeq
    ? `${owner}:msg:${seq}`
    : hasTime
      ? `${owner}:${time}`
      : (typeof nodeKey === 'string' && nodeKey !== '' ? `${owner}:${turn ?? ''}:${nodeKey}` : undefined)
  if (key === undefined) return null

  const hasSplitRun = Boolean(
    legacyRun
    && Number.isFinite(legacyRun.time)
    && Number.isInteger(legacyRun.offset)
    && legacyRun.offset >= 0
    && Number.isInteger(legacyRun.count)
    && legacyRun.count >= 0
    && Array.isArray(legacyRun.segments)
    && legacyRun.segments.length > 1,
  )
  const sharedTimeKeys = hasSplitRun
    ? botTimeLegacyKeys({ partSessionId: owner, sessionId, roster, time: legacyRun.time })
    : []
  const sharedTimeKeySet = new Set(sharedTimeKeys)

  const candidates = []
  // Previous desktop live key (`${partSessionId}:${turn}:${seq}`).
  if (hasSeq && hasTurn) candidates.push(`${owner}:${turn}:${seq}`)
  // Previous plugin live key (`${partSessionId}:${turn}:${node.key}` where node.key is DSH's context key).
  if (typeof nodeKey === 'string' && nodeKey !== '' && turn !== undefined) {
    candidates.push(`${owner}:${turn}:${nodeKey}`)
  }
  const derivedStepKey = assistantStepContextKey(turn, step)
  if (derivedStepKey !== undefined) {
    candidates.push(`${owner}:${turn}:${derivedStepKey}`)
  }
  // Previous `ChatRows` / earlier-part time-based keys across this part and every later rollover.
  // Keys owned by a split combined run are attached as offset-aware descriptors below instead of
  // plain unshifted keys so non-first split messages keep their reactions.
  if (hasTime) {
    for (const candidate of botTimeLegacyKeys({ partSessionId: owner, sessionId, roster, time })) {
      if (!sharedTimeKeySet.has(candidate)) candidates.push(candidate)
    }
  }

  const plainLegacy = uniqueKeys(key, candidates) ?? []
  let splitLegacy = []
  if (hasSplitRun) {
    const targets = []
    for (const seg of legacyRun.segments) {
      if (!seg || !Number.isInteger(seg.offset) || seg.offset < 0 || !Number.isInteger(seg.count) || seg.count <= 0) continue
      const targetKey = Number.isInteger(seg.seq)
        ? `${owner}:msg:${seg.seq}`
        : (Number.isFinite(seg.time) ? `${owner}:${seg.time}` : undefined)
      if (targetKey !== undefined) targets.push({ key: targetKey, offset: seg.offset, count: seg.count })
    }
    if (targets.length > 0) {
      splitLegacy = sharedTimeKeys
        .filter(sharedKey => sharedKey && sharedKey !== key && !plainLegacy.includes(sharedKey))
        .map(sharedKey => ({
          key: sharedKey,
          offset: legacyRun.offset,
          count: legacyRun.count,
          targets,
        }))
    }
  }

  const legacy = [...plainLegacy, ...splitLegacy]
  return { key, legacy: legacy.length > 0 ? legacy : undefined }
}

export function postReactionIdentity({ partSessionId, sessionId, roster, seq, callId, index, messageId, time, claimedKeys } = {}) {
  const owner = typeof partSessionId === 'string' && partSessionId !== ''
    ? partSessionId
    : (typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
  if (owner === undefined) return null

  const hasMessageId = typeof messageId === 'string' && messageId !== ''
  const hasCall = typeof callId === 'string' && callId !== '' && Number.isInteger(index)
  const hasSeq = seq !== undefined && seq !== null && seq !== ''
  const hasTime = Number.isFinite(time)
  const key = hasMessageId
    ? `${owner}:post:${messageId}`
    : hasCall
      ? `${owner}:post:${callId}:${index}`
      : hasSeq
        ? `${owner}:post:${seq}`
        : hasTime
          ? `${owner}:post:${time}`
          : undefined
  if (key === undefined) return null

  const candidates = []
  // Same-part pre-migration keys (plugin `GroupReplies`, desktop `room-chat`, standalone post, earlier `parts.js`).
  if (hasCall) {
    candidates.push(`${owner}:${callId}:${index}`)
    candidates.push(`${owner}:post:${callId}:${index}`)
  }
  if (hasSeq) candidates.push(`${owner}:post:${seq}`)
  if (hasTime) candidates.push(`${owner}:post:${time}`)

  // Cross-part pre-migration keys written by old `ChatRows` under the active room `sessionId`.
  // Skip numeric/seq candidates already claimed by a rendered row of that later part so
  // segment-local sequence numbers never steal a newer part's own reaction.
  for (const laterId of laterPartIdsOf(roster, owner, sessionId, { room: true })) {
    if (hasCall) candidates.push(`${laterId}:post:${callId}:${index}`)
    if (hasSeq) {
      const candidate = `${laterId}:post:${seq}`
      if (!claimedKeys?.has(candidate)) candidates.push(candidate)
    }
    if (hasTime) {
      const candidate = `${laterId}:post:${time}`
      if (!claimedKeys?.has(candidate)) candidates.push(candidate)
    }
  }

  return { key, legacy: uniqueKeys(key, candidates) }
}

function cloneReactionEntry(entry) {
  const out = {}
  if (!entry || typeof entry !== 'object') return out
  for (const [idx, list] of Object.entries(entry)) {
    if (Array.isArray(list) && list.length > 0) out[idx] = [...list]
  }
  return out
}

function mergeBucket(target, index, list) {
  if (!Array.isArray(list) || list.length === 0) return
  const bucket = target[index] ?? (target[index] = [])
  for (const emoji of list) {
    if (!bucket.includes(emoji)) bucket.push(emoji)
  }
}

// Returns the first legacy key name that still needs reading or migration, or `null`.
// Returns a primitive string so `useSyncExternalStore` selectors stay reference-stable.
export function firstPendingLegacyKey(reactions, canonicalKey, legacyKeys) {
  if (!reactions || typeof reactions !== 'object' || !canonicalKey || !Array.isArray(legacyKeys) || legacyKeys.length === 0) {
    return null
  }
  for (const legacy of legacyKeys) {
    if (typeof legacy === 'string') {
      if (legacy && legacy !== canonicalKey && Object.hasOwn(reactions, legacy)) return legacy
      continue
    }
    if (!isSplitLegacyEntry(legacy)) continue
    const lk = legacy.key
    if (!lk || lk === canonicalKey || !Object.hasOwn(reactions, lk)) continue
    const entry = reactions[lk]
    if (!entry || typeof entry !== 'object') continue
    for (const [rawIdx, list] of Object.entries(entry)) {
      if (!Array.isArray(list) || list.length === 0 || !NON_NEG_INT_KEY.test(rawIdx)) continue
      const owner = splitOwnerFor(legacy.targets, Number(rawIdx))
      if (owner && owner.key !== lk) return lk
    }
  }
  return null
}

// Reads bubble reactions for `key`, folding any unmigrated `legacyKeys` (both plain 1:1 keys
// and offset-shifted split-run descriptors) without duplicating emojis.
export function readReactionsFor(reactions, key, legacyKeys) {
  if (!reactions || typeof reactions !== 'object' || !key) return null
  const own = reactions[key]
  if (!Array.isArray(legacyKeys) || legacyKeys.length === 0) return own ?? null
  let merged = null
  const ensureMerged = () => {
    if (merged === null) merged = cloneReactionEntry(own)
    return merged
  }
  for (const legacy of legacyKeys) {
    if (typeof legacy === 'string') {
      if (!legacy || legacy === key || !Object.hasOwn(reactions, legacy)) continue
      const entry = reactions[legacy]
      if (!entry || typeof entry !== 'object') continue
      for (const [idx, list] of Object.entries(entry)) {
        if (Array.isArray(list) && list.length > 0) mergeBucket(ensureMerged(), idx, list)
      }
      continue
    }
    if (!isSplitLegacyEntry(legacy)) continue
    const lk = legacy.key
    if (!lk || lk === key || !Object.hasOwn(reactions, lk)) continue
    const entry = reactions[lk]
    if (!entry || typeof entry !== 'object') continue
    const start = legacy.offset
    const end = start + legacy.count
    for (const [rawIdx, list] of Object.entries(entry)) {
      if (!Array.isArray(list) || list.length === 0 || !NON_NEG_INT_KEY.test(rawIdx)) continue
      const idx = Number(rawIdx)
      if (idx < start || idx >= end) continue
      mergeBucket(ensureMerged(), String(idx - start), list)
    }
  }
  return merged ?? own ?? null
}

// Idempotent migration: folds any present `legacyKeys` into `canonicalKey` (and distributes
// split combined-run legacy keys across all split targets with adjusted per-message indices)
// before deleting the legacy keys. Returns the exact input reference when nothing changed so
// `sharedMap.update` skips writing storage.
export function migrateReactionKeys(reactions, canonicalKey, legacyKeys) {
  if (!reactions || typeof reactions !== 'object' || !canonicalKey || !Array.isArray(legacyKeys) || legacyKeys.length === 0) {
    return reactions
  }
  let next = null
  const ensureNext = () => {
    if (next === null) next = { ...reactions }
    return next
  }
  const mergeInto = (targetKey, index, list) => {
    const map = ensureNext()
    const base = map[targetKey] && map[targetKey] !== reactions[targetKey]
      ? map[targetKey]
      : cloneReactionEntry(map[targetKey])
    mergeBucket(base, index, list)
    if (Object.keys(base).length > 0) map[targetKey] = base
    else delete map[targetKey]
  }

  for (const legacy of legacyKeys) {
    if (typeof legacy === 'string') {
      if (!legacy || legacy === canonicalKey) continue
      const sourceMap = next ?? reactions
      if (!Object.hasOwn(sourceMap, legacy)) continue
      const entry = sourceMap[legacy]
      const map = ensureNext()
      delete map[legacy]
      if (entry && typeof entry === 'object') {
        for (const [idx, list] of Object.entries(entry)) {
          if (Array.isArray(list) && list.length > 0) mergeInto(canonicalKey, idx, list)
        }
      }
      continue
    }
    if (!isSplitLegacyEntry(legacy)) continue
    const lk = legacy.key
    if (!lk || lk === canonicalKey) continue
    const sourceMap = next ?? reactions
    if (!Object.hasOwn(sourceMap, lk)) continue
    const entry = sourceMap[lk]
    if (!entry || typeof entry !== 'object') continue
    let movedAny = false
    let remaining = null
    for (const [rawIdx, list] of Object.entries(entry)) {
      if (!Array.isArray(list) || list.length === 0 || !NON_NEG_INT_KEY.test(rawIdx)) continue
      const idx = Number(rawIdx)
      const owner = splitOwnerFor(legacy.targets, idx)
      if (!owner || owner.key === lk) continue
      if (remaining === null) remaining = cloneReactionEntry(entry)
      delete remaining[rawIdx]
      mergeInto(owner.key, String(idx - owner.offset), list)
      movedAny = true
    }
    if (movedAny) {
      const map = ensureNext()
      if (Object.keys(remaining).length > 0) map[lk] = remaining
      else delete map[lk]
    }
  }
  return next ?? reactions
}
