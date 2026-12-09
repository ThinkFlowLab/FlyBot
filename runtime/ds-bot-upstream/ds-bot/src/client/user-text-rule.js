import { resolvedMentionSpans } from '../shared/mentions.js'

// DSH 0.2.2-rc.1 draws a user's text by rules: each rule finds the next piece of the
// original text it owns, and a keyed slot draws that piece. Its file rule ends an "@word"
// at the first space, so "@新 Bot" came out as a file "新". This rule claims the whole
// name first, by the same reading the group host calls Bots with.
export const BOT_MENTION_ID = 'bot-mention'

// A lower order wins when two rules find a piece at the same place: DSH's session rule
// is 10, its skill rule 20 and its file and folder rules 30.
const ORDER = 5

const EMPTY_REFERENCES = Object.freeze([])
const DEFAULT_MAX_CACHE = 64

function sameReferences(a, b) {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

function sameRefs(a, b) {
  if (a === b) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.start !== b[i]?.start || a[i]?.end !== b[i]?.end || a[i]?.botId !== b[i]?.botId) return false
  }
  return true
}

function findSpanFrom(spans, sorted, from) {
  if (spans.length === 0) return undefined
  if (!sorted) return spans.find(item => item.start >= from)
  let lo = 0
  let hi = spans.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (spans[mid].start < from) lo = mid + 1
    else hi = mid
  }
  return lo < spans.length ? spans[lo] : undefined
}

// The rule knows every Bot of the team; which of them a chat may call is for the node
// to decide, because a rule sees no Session.
export function botMentionRule(bots, { resolve = resolvedMentionSpans, maxCache = DEFAULT_MAX_CACHE } = {}) {
  const named = bots.filter(bot => bot?.name)
  const cache = new Map()

  const spansFor = (text, time, references, refs) => {
    const hit = cache.get(text)
    if (hit !== undefined && hit.time === time && sameReferences(hit.references, references) && sameRefs(hit.refs, refs)) {
      cache.delete(text)
      cache.set(text, hit)
      return hit
    }
    const resolved = resolve(text, named, time, { references, refs })
    const spans = []
    let sorted = true
    for (const item of resolved) {
      if (item.bot === undefined) continue
      if (spans.length > 0 && item.start < spans[spans.length - 1].start) sorted = false
      spans.push({
        start: item.start,
        end: item.end,
        botId: item.bot.id,
        label: item.renamed ? item.bot.name : text.slice(item.start + 1, item.end),
      })
    }
    const entry = {
      time,
      references: references.length > 0 ? [...references] : EMPTY_REFERENCES,
      refs: refs === undefined ? undefined : refs.map(ref => ({ start: ref.start, end: ref.end, botId: ref.botId })),
      spans,
      sorted,
    }
    if (maxCache > 0) {
      if (cache.has(text)) cache.delete(text)
      else if (cache.size >= maxCache) cache.delete(cache.keys().next().value)
      cache.set(text, entry)
    }
    return entry
  }

  return {
    id: BOT_MENTION_ID,
    order: ORDER,
    match(text, from, context) {
      if (named.length === 0 || typeof text !== 'string' || from >= text.length || !text.includes('@')) return undefined
      const rawTime = context.read('botMentionTime')
      const time = Number.isFinite(rawTime) ? rawTime : undefined
      const references = context.read('sessionLabels') ?? EMPTY_REFERENCES
      const refs = context.read('botMentionRefs')
      const entry = spansFor(text, time, references, refs)
      const span = findSpanFrom(entry.spans, entry.sorted, from)
      if (span === undefined) return undefined
      return { id: BOT_MENTION_ID, start: span.start, end: span.end, data: { botId: span.botId, label: span.label } }
    },
  }
}

// Keeps one rule registered for the roster's Bots. A new rule makes DSH read every
// message again, so it is replaced only when a Bot's id or name changed.
export function installBotMentionRule(userText, roster) {
  let key
  let off
  const sync = () => {
    const bots = roster.getSnapshot().bots ?? []
    const next = JSON.stringify(bots.filter(bot => bot?.name).map(bot => [bot.id, bot.name, bot.createdAt, bot.mentionNames]))
    if (next === key) return
    key = next
    // A rule's id is unique in the registry, so the old one goes first.
    off?.()
    off = userText.register(botMentionRule(bots))
  }
  sync()
  const offRoster = roster.subscribe(sync)
  return () => { offRoster(); off?.() }
}
