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
// Parse CommonMark blockquote/list lead before a fence marker in strict O(n) time (no backtracking regex).
function parseFenceLead(value, lineStart, fencePos) {
  let i = lineStart
  let openQuotes = 0
  let afterLastQuote = lineStart
  let hasListMarker = false
  let sp = 0
  while (i < fencePos && value.charCodeAt(i) === 32 && sp < 3) { i += 1; sp += 1 }
  while (i < fencePos) {
    const c = value.charCodeAt(i)
    if (c === 62 /* > */) {
      openQuotes += 1
      i += 1
      if (i < fencePos && value.charCodeAt(i) === 32) i += 1
      afterLastQuote = i
      hasListMarker = false
    } else if (c === 45 || c === 42 || c === 43 /* - * + */) {
      i += 1
      if (i >= fencePos || value.charCodeAt(i) !== 32) return null
      while (i < fencePos && value.charCodeAt(i) === 32) i += 1
      hasListMarker = true
      continue
    } else if (c >= 48 && c <= 57 /* 0-9 */) {
      let d = 0
      while (i < fencePos && value.charCodeAt(i) >= 48 && value.charCodeAt(i) <= 57 && d < 9) { i += 1; d += 1 }
      if (i >= fencePos || (value.charCodeAt(i) !== 46 && value.charCodeAt(i) !== 41)) return null
      i += 1
      if (i >= fencePos || value.charCodeAt(i) !== 32) return null
      while (i < fencePos && value.charCodeAt(i) === 32) i += 1
      hasListMarker = true
      continue
    } else {
      return null
    }
    let leadSp = 0
    while (i < fencePos && value.charCodeAt(i) === 32 && leadSp < 3) { i += 1; leadSp += 1 }
  }
  const maxCloseSpaces = hasListMarker ? (fencePos - afterLastQuote) + 3 : 3
  return { openQuotes, maxCloseSpaces }
}
// Code spans, fenced code blocks (``` / ~~~, including inside lists/quotes), and Markdown
// links ([...](...) / [...][ref]) are literal text; exported so both host routing and mobile
// composer pickers use one O(n) rule.
export function literalSpans(text) {
  const value = String(text ?? '')
  if (value === '') return []
  const hasLink = value.indexOf('](') !== -1 || value.indexOf('][') !== -1
  if (value.indexOf('`') === -1 && value.indexOf('~') === -1 && !hasLink) return []
  const spans = []
  const len = value.length
  const matchFenceLine = (lineStart, contentEnd) => {
    // Find the first ` or ~ after optional CommonMark quote/list markers (strictly O(n)).
    let s = lineStart
    while (s < contentEnd) {
      const c = value.charCodeAt(s)
      if (c === 96 || c === 126) break
      s += 1
    }
    if (s >= contentEnd) return null
    const fenceChar = value.charCodeAt(s)
    if (s + 2 >= contentEnd || value.charCodeAt(s + 1) !== fenceChar || value.charCodeAt(s + 2) !== fenceChar) return null
    const leadInfo = parseFenceLead(value, lineStart, s)
    if (leadInfo === null) return null
    let run = 3
    while (s + run < contentEnd && value.charCodeAt(s + run) === fenceChar) run += 1
    // CommonMark backtick info strings cannot contain backticks; "```code```" on one line is inline code.
    if (fenceChar === 96) {
      for (let j = s + run; j < contentEnd; j += 1) {
        if (value.charCodeAt(j) === 96) return null
      }
    }
    const { openQuotes, maxCloseSpaces } = leadInfo
    let j = contentEnd
    while (j < len && value.charCodeAt(j) !== 10) j += 1
    let prevLineEnd = contentEnd
    let closeEnd = len
    while (j < len) {
      if (value.charCodeAt(j) === 10) j += 1
      let cPos = j
      let matchedQuotes = 0
      while (matchedQuotes < openQuotes) {
        let sp = 0
        while (cPos < len && value.charCodeAt(cPos) === 32 && sp < 3) { cPos += 1; sp += 1 }
        if (cPos < len && value.charCodeAt(cPos) === 62 /* > */) {
          cPos += 1
          if (cPos < len && value.charCodeAt(cPos) === 32) cPos += 1
          matchedQuotes += 1
        } else {
          break
        }
      }
      if (matchedQuotes < openQuotes) {
        // Blockquote container ended: close the fenced block at the end of the previous line.
        closeEnd = prevLineEnd
        break
      }
      let sp = 0
      while (cPos < len && value.charCodeAt(cPos) === 32 && sp < maxCloseSpaces) { cPos += 1; sp += 1 }
      let closeRun = 0
      while (cPos + closeRun < len && value.charCodeAt(cPos + closeRun) === fenceChar) closeRun += 1
      if (closeRun >= run) {
        let k = cPos + closeRun
        while (k < len && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9 || value.charCodeAt(k) === 13)) k += 1
        if (k === len || value.charCodeAt(k) === 10) { closeEnd = k; break }
      }
      while (j < len && value.charCodeAt(j) !== 10) j += 1
      prevLineEnd = j > 0 && value.charCodeAt(j - 1) === 13 ? j - 1 : j
    }
    return { start: s, end: closeEnd }
  }
  // Single-pass per-line backtick run index (lazy: allocated only on lines containing `` ` ``).
  // Maps run length -> sorted start offsets of maximal backtick runs on the current line,
  // with a monotonic cursor per length so backtick runs of increasing lengths (1, 2, 3..k)
  // stay strictly O(lineLen) instead of O(n^1.5).
  const indexBacktickRuns = (lineStart, lineEnd) => {
    const runs = new Map()
    let j = lineStart
    while (j < lineEnd) {
      if (value.charCodeAt(j) === 96) {
        const start = j
        while (j < lineEnd && value.charCodeAt(j) === 96) j += 1
        const runLen = j - start
        let entry = runs.get(runLen)
        if (!entry) {
          entry = { starts: [], cursor: 0 }
          runs.set(runLen, entry)
        }
        entry.starts.push(start)
      } else {
        j += 1
      }
    }
    return runs
  }
  const matchInlineCodeAt = (pos, lineEnd, btRuns) => {
    let run = 0
    while (pos + run < lineEnd && value.charCodeAt(pos + run) === 96) run += 1
    const entry = btRuns.get(run)
    if (!entry) return -1
    const afterOpen = pos + run
    while (entry.cursor < entry.starts.length && entry.starts[entry.cursor] < afterOpen) {
      entry.cursor += 1
    }
    if (entry.cursor < entry.starts.length) {
      return entry.starts[entry.cursor] + run
    }
    return -1
  }
  const matchLinkDestAfter = (pos, lineEnd, lastCloseParen) => {
    if (pos >= lineEnd) return -1
    const next = value.charCodeAt(pos)
    if (next === 40 /* ( */) {
      if (lastCloseParen < pos) return -1
      let k = pos + 1
      while (k < lineEnd && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
      if (k < lineEnd && value.charCodeAt(k) === 60 /* < */) {
        k += 1
        while (k < lineEnd && value.charCodeAt(k) !== 62 /* > */) {
          const c = value.charCodeAt(k)
          if (c === 60) return -1
          if (c === 92 && k + 1 < lineEnd) { k += 2; continue }
          k += 1
        }
        if (k >= lineEnd || value.charCodeAt(k) !== 62) return -1
        k += 1
        // After `<dest>`, only optional whitespace + optional quoted title + `)` is valid;
        // never fall through to the bare-URL paren loop.
        const hadSpace = k < lineEnd && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)
        while (k < lineEnd && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
        if (k >= lineEnd) return -1
        const q = value.charCodeAt(k)
        if (q === 41 /* ) */) return k + 1
        if (hadSpace && (q === 34 || q === 39)) {
          k += 1
          while (k < lineEnd && value.charCodeAt(k) !== q) {
            if (value.charCodeAt(k) === 92 && k + 1 < lineEnd) k += 2
            else k += 1
          }
          if (k >= lineEnd || value.charCodeAt(k) !== q) return -1
          k += 1
          while (k < lineEnd && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
          return k < lineEnd && value.charCodeAt(k) === 41 ? k + 1 : -1
        }
        return -1
      }
      let pDepth = 1
      while (k < lineEnd && pDepth > 0) {
        const c = value.charCodeAt(k)
        if (c === 92 && k + 1 < lineEnd) { k += 2; continue }
        if (c === 32 || c === 9) {
          while (k < lineEnd && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
          if (k >= lineEnd) return -1
          const q = value.charCodeAt(k)
          if (q === 41 && pDepth === 1) return k + 1
          if (q === 34 || q === 39) {
            k += 1
            while (k < lineEnd && value.charCodeAt(k) !== q) {
              if (value.charCodeAt(k) === 92 && k + 1 < lineEnd) k += 2
              else k += 1
            }
            if (k >= lineEnd || value.charCodeAt(k) !== q) return -1
            k += 1
            while (k < lineEnd && (value.charCodeAt(k) === 32 || value.charCodeAt(k) === 9)) k += 1
            return k < lineEnd && value.charCodeAt(k) === 41 && pDepth === 1 ? k + 1 : -1
          }
          return -1
        }
        if (c === 40) {
          pDepth += 1
          // CommonMark caps balanced parenthesis depth in link destinations at 32,
          // which also keeps repeated unclosed `](` inputs strictly O(n).
          if (pDepth > 33) return -1
        } else if (c === 41) {
          pDepth -= 1
        }
        k += 1
      }
      return pDepth === 0 ? k : -1
    }
    if (next === 91 /* [ */) {
      let k = pos + 1
      while (k < lineEnd) {
        const c = value.charCodeAt(k)
        if (c === 91) return -1
        if (c === 92 && k + 1 < lineEnd) { k += 2; continue }
        if (c === 93) return k + 1
        k += 1
      }
      return -1
    }
    return -1
  }
  const pushSpan = (start, end) => {
    while (spans.length > 0 && spans[spans.length - 1].start >= start) spans.pop()
    spans.push({ start, end })
  }
  let i = 0
  while (i < len) {
    let lineEnd = value.indexOf('\n', i)
    if (lineEnd === -1) lineEnd = len
    const contentEnd = lineEnd > i && value.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd
    const fence = matchFenceLine(i, contentEnd)
    if (fence !== null) {
      pushSpan(fence.start, fence.end)
      i = fence.end < len && value.charCodeAt(fence.end) === 10 ? fence.end + 1 : fence.end
      continue
    }
    // Single-pass linear scan of this line for inline code spans and balanced [...] links.
    const bracketStack = []
    let btRuns = null
    let lastCloseParen = -2
    let p = i
    while (p < contentEnd) {
      const c = value.charCodeAt(p)
      if (c === 92 /* \ */ && p + 1 < contentEnd) { p += 2; continue }
      if (c === 96 /* ` */) {
        if (btRuns === null) btRuns = indexBacktickRuns(p, contentEnd)
        const closeEnd = matchInlineCodeAt(p, contentEnd, btRuns)
        if (closeEnd !== -1) {
          // Always record inline code; if an enclosing `[` closes into a link later,
          // pushSpan pops any inner spans covered by that outer link.
          pushSpan(p, closeEnd)
          p = closeEnd
          continue
        }
        while (p < contentEnd && value.charCodeAt(p) === 96) p += 1
        continue
      }
      if (hasLink) {
        if (c === 91 /* [ */) {
          bracketStack.push(p)
          p += 1
          continue
        }
        if (c === 93 /* ] */ && bracketStack.length > 0) {
          const open = bracketStack.pop()
          if (lastCloseParen === -2 && p + 1 < contentEnd && value.charCodeAt(p + 1) === 40) {
            let q = contentEnd - 1
            while (q >= i && value.charCodeAt(q) !== 41) q -= 1
            lastCloseParen = q >= i ? q : -1
          }
          const linkEnd = matchLinkDestAfter(p + 1, contentEnd, lastCloseParen)
          if (linkEnd !== -1) {
            pushSpan(open, linkEnd)
            p = linkEnd
            continue
          }
          p += 1
          continue
        }
      }
      p += 1
    }
    i = lineEnd < len ? lineEnd + 1 : len
  }
  return spans
}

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
  const skip = literalSpans(value)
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
