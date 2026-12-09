// "@Name" is read by one rule everywhere: the group host picks who answers with it,
// and the client draws the same mentions in the bubbles, so what the user sees called
// is what gets called. Pure, so both sides import it.

export const ALL_WORDS = ['all', 'everyone', '所有人', '全体']
// The speaker names a group log and a Bot's own chat give the user ("User: …",
// "You: …"). A Bot with one of them would read as the user.
export const USER_NAMES = ['user', 'you']
// The name a group log line goes by. A Bot named before such names were refused still
// never reads as the user.
export const speakerOf = line => (line.botId !== undefined && USER_NAMES.includes(String(line.who ?? '').trim().toLowerCase()) ? `Bot "${line.who}"` : line.who)
// A letter, digit, "_" or "-" after a name means a longer word ("@Mi" in "@MiniMax"),
// and "/", "\" or a "." that goes on into a word mean a path: DSH writes a file
// reference as "@docs/guide.md", which must not call a Bot named Docs. A letter,
// digit, "_", "." or "/" before "@" means an address ("a@b", "medium.com/@Writer").
const isWordAscii = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45
const isGoesOnAt = (text, pos) => {
  if (pos >= text.length) return false
  const c = text.charCodeAt(pos)
  if (isWordAscii(c) || c === 47 || c === 92) return true
  if (c === 46 && pos + 1 < text.length) return isWordAscii(text.charCodeAt(pos + 1))
  return false
}
const isAddressBefore = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 47
// Code and Markdown links, with or without a title, are literal text.
const LITERAL = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\s]*(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g

const ALL_ENTRIES = ALL_WORDS.map(word => ({ word, lower: word.toLowerCase(), len: word.length, first: word.toLowerCase().charCodeAt(0) }))

const asciiLower = (c) => (c >= 65 && c <= 90 ? c + 32 : c)
const fitsAtLower = (text, at, lower, len, first) => {
  if (at + len > text.length) return false
  const c0 = text.charCodeAt(at)
  if (c0 < 128 && first < 128 && asciiLower(c0) !== first) return false
  if (isGoesOnAt(text, at + len)) return false
  return text.slice(at, at + len).toLowerCase() === lower
}
const overlaps = (spans, start, end) => spans.some(span => start < span.end && span.start < end)

const sortedBotsCache = new WeakMap()
function sortedBotEntries(bots) {
  if (!Array.isArray(bots) || bots.length === 0) return []
  const cached = sortedBotsCache.get(bots)
  if (cached !== undefined && cached.sourceLen === bots.length) {
    let valid = true
    const entries = cached.entries
    if (cached.validCount === bots.length) {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        if (bots[entry.index] !== entry.bot || entry.bot?.name !== entry.name) { valid = false; break }
      }
      if (valid) return entries
    }
  }
  const entries = []
  for (let i = 0; i < bots.length; i += 1) {
    const bot = bots[i]
    const name = bot?.name
    if (!name) continue
    const lower = name.toLowerCase()
    entries.push({ bot, name, lower, len: name.length, first: lower.charCodeAt(0), index: i })
  }
  entries.sort((a, b) => b.len - a.len)
  sortedBotsCache.set(bots, { sourceLen: bots.length, validCount: entries.length, entries })
  return entries
}

// What a Bot may be named: something "@" can call without a second reading.
export function nameProblem(name) {
  const text = String(name ?? '').trim()
  if (text === '') return 'A Bot needs a name'
  if (/[@`\r\n]/.test(text)) return 'A Bot name cannot contain @, ` or a line break'
  if (ALL_WORDS.includes(text.toLowerCase())) return `"${text}" calls everyone in a group, so it cannot be a Bot name`
  if (USER_NAMES.includes(text.toLowerCase())) return `"${text}" stands for the user in a chat, so it cannot be a Bot name`
  return undefined
}

// DSH writes each referenced conversation into the message once as "@label"; that one
// occurrence per listed label is a reference, not a call. Longest labels go first so
// "@K notes" is never read as the label "K".
export function referenceSpans(text, labels = []) {
  if (!labels || labels.length === 0 || text.indexOf('@') === -1) return []
  const spans = []
  for (const label of [...labels].sort((a, b) => b.length - a.length)) {
    const mention = `@${label}`
    for (let at = text.indexOf(mention); at !== -1; at = text.indexOf(mention, at + 1)) {
      const end = at + mention.length
      if ((at > 0 && isAddressBefore(text.charCodeAt(at - 1))) || isGoesOnAt(text, end) || overlaps(spans, at, end)) continue
      spans.push({ start: at, end, label })
      break
    }
  }
  return spans.sort((a, b) => a.start - b.start)
}

// Every "@Name" and "@all" outside code, links and references, in order. Longest names
// match first, so "@新 Bot 2" is never "@新 Bot"; a name may hold spaces.
export function mentionSpans(text, bots, { references = [] } = {}) {
  const value = String(text ?? '')
  let at = value.indexOf('@')
  if (at === -1) return []
  const skip = []
  if (value.indexOf('`') !== -1 || value.indexOf('](') !== -1) {
    LITERAL.lastIndex = 0
    for (let match = LITERAL.exec(value); match !== null; match = LITERAL.exec(value)) {
      skip.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  if (references.length > 0) {
    const refs = referenceSpans(value, references)
    for (let i = 0; i < refs.length; i += 1) skip.push(refs[i])
    if (skip.length > 1) skip.sort((a, b) => a.start - b.start)
  }
  const byLength = sortedBotEntries(bots)
  const spans = []
  let skipIdx = 0
  for (; at !== -1; at = value.indexOf('@', at + 1)) {
    if (at > 0 && isAddressBefore(value.charCodeAt(at - 1))) continue
    while (skipIdx < skip.length && skip[skipIdx].end <= at) skipIdx += 1
    if (skipIdx < skip.length && skip[skipIdx].start <= at) {
      at = skip[skipIdx].end - 1
      continue
    }
    let bot
    for (let i = 0; i < byLength.length; i += 1) {
      const c = byLength[i]
      if (fitsAtLower(value, at + 1, c.lower, c.len, c.first)) {
        bot = c.bot
        break
      }
    }
    let all
    if (!bot) {
      for (let i = 0; i < ALL_ENTRIES.length; i += 1) {
        const entry = ALL_ENTRIES[i]
        if (fitsAtLower(value, at + 1, entry.lower, entry.len, entry.first)) {
          all = entry.word
          break
        }
      }
    }
    if (!bot && !all) continue
    const end = at + 1 + (bot ? bot.name.length : all.length)
    spans.push(bot ? { start: at, end, bot } : { start: at, end, all: true })
    at = end - 1
  }
  return spans
}

// Resolve historical spelling against the Bot that held it when the message
// was written. The span still carries that Bot's stable id and current profile.
export function historicalMentionSpans(text, bots, time, options) {
  if (!Number.isFinite(time)) return mentionSpans(text, bots, options)
  const names = []
  for (const bot of bots) {
    if (!bot || (Number.isFinite(bot.createdAt) && bot.createdAt > time)) continue
    const prior = bot.mentionNames?.find(entry => time < entry.until)
    names.push(prior ? { name: prior.name, bot } : { name: bot.name, bot })
  }
  return mentionSpans(text, names, options).map(span => (span.bot ? { ...span, bot: span.bot.bot, renamed: span.bot.name !== span.bot.bot.name } : span))
}

export const captureMentionRefs = (text, bots, options) => mentionSpans(text, bots, options)
  .flatMap(({ start, end, bot }) => bot ? [{ start, end, botId: bot.id }] : [])

export const sliceMentionRefs = (refs, start, end) => refs?.flatMap(ref =>
  ref.start >= start && ref.end <= end ? [{ ...ref, start: ref.start - start, end: ref.end - start }] : [])

export function resolvedMentionSpans(text, bots, time, { references = [], refs } = {}) {
  if (refs === undefined) return historicalMentionSpans(text, bots, time, { references })
  const skip = referenceSpans(text, references)
  return refs.flatMap(({ start, end, botId }) => {
    if (end > text.length || text[start] !== '@' || overlaps(skip, start, end)) return []
    const bot = bots.find(item => item?.id === botId)
    return bot ? [{ start, end, bot, renamed: true }] : []
  })
}
