// Pure text helpers shared by the host modules: message text, names, model refs,
// cutting and estimating text, and the clock format of chat anchors.
import { COLORS, EXTRA_COLORS, LEGACY_COLORS, OWN_CHAT_LINE_MAX } from './constants.js'

// A color id saved under its legacy name reads as the current one.
export const currentColor = color => (typeof color === 'string' && Object.hasOwn(LEGACY_COLORS, color) ? LEGACY_COLORS[color] : color)
export const isColor = color => typeof color === 'string' && (COLORS.includes(color) || EXTRA_COLORS.includes(color) || /^#[0-9a-f]{6}$/i.test(color))

export const splitRef = (ref) => {
  const index = typeof ref === 'string' ? ref.indexOf('/') : -1
  return index > 0 ? { provider: ref.slice(0, index), model: ref.slice(index + 1) } : undefined
}

export const textOf = content => (Array.isArray(content) ? content : [])
  .filter(block => block?.type === 'text' && typeof block.text === 'string')
  .map(block => block.text)
  .join('\n')
  .trim()

export const normalize = value => String(value ?? '').trim().toLowerCase()

// Some OpenAI-compatible gateways inline the model's reasoning into the visible text
// stream as `<think>…</think>` / `<thinking>…</thinking>` markup instead of a separate
// reasoning part. That markup is never user-facing: a reply published from it keeps
// only the answer. This is a single-pass state machine, not a regex loop: the text is
// walked once, code protection and reasoning depth are driven by the SAME scan, so a
// stray backtick or unclosed fence inside a reasoning span can never shield the
// reasoning (or what follows it) — inside a span only `<think>`-family tags exist.
//
// Shielded from stripping (literal content — the answer may well discuss the tag),
// recognized only OUTSIDE reasoning:
// - Fenced code blocks. Any indentation is accepted for the fence line itself (fences
//   nested in Markdown lists sit deeper than the 3 spaces CommonMark grants at top
//   level, and an indented chunk of raw backticks is code either way). A fence is a
//   run of 3+ backticks or tildes; a backtick fence's info string must not contain a
//   backtick. The closer is a line of the same fence char whose run is AT LEAST as
//   long as the opener, with only spaces/tabs around it (a trailing CR of a CRLF line
//   is not content). An unclosed fence shields through the end of the text.
// - Inline code spans: a backtick run of length k opened outside a fence, closed by
//   the next run of exactly length k in the same paragraph. The span is copied
//   verbatim in one jump, so inner runs never close it early and never open spans of
//   their own; spans cannot cross blank lines or fences; a span still open at the end
//   of the text is literal text and shields nothing.
//
// Stripped: nested `<think>`/`<thinking>` spans (case-insensitive, optional
// whitespace/attributes like `<think …>` or `</think >` on one line, self-closing
// forms dropped bare), an unclosed trailing span through the end of the text (the
// stream was cut mid-reasoning), and dangling closers outside any span.
//
// Only the join points of actually-stripped regions are normalized: whitespace
// around a strip collapses to at most one blank line (or one space when no line
// break was involved), leading/trailing whitespace of a strip at the text edge is
// dropped. Text nothing was stripped from is returned byte for byte.
const lower = text => text.toLowerCase()
const isWsChar = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'

// One forward pass over the lines indexing every maximal backtick run, then one
// backward pass linking each run to the next run of the same length in the same
// paragraph. Paragraphs split at blank lines and at valid fence-opener lines: a span
// can never cross either, so a link that would is never built. Both passes advance
// monotonically — strictly linear even on tens of thousands of runs.
const indexInlineRuns = (text) => {
  const n = text.length
  const runs = []
  let para = 0
  let ls = 0
  while (ls < n) {
    let le = text.indexOf('\n', ls)
    if (le === -1) le = n
    // A valid fence opener cuts the paragraph BEFORE its own line: runs before the
    // fence never pair with runs on or after it. (Runs inside a jumped fence are
    // never visited by the main scan, so their exact paragraph is irrelevant.)
    let p = ls
    while (p < le && (text[p] === ' ' || text[p] === '\t')) p += 1
    const fenceCh = text[p]
    if (fenceCh === '`' || fenceCh === '~') {
      let runEnd = p
      while (runEnd < le && text[runEnd] === fenceCh) runEnd += 1
      if (runEnd - p >= 3) {
        let valid = true
        if (fenceCh === '`') {
          for (let q = runEnd; q < le; q += 1) {
            if (text[q] === '`') { valid = false; break }
          }
        }
        if (valid) para += 1
      }
    }
    // Record the line's backtick runs and spot any non-whitespace in one walk.
    let blank = true
    let q = ls
    while (q < le) {
      const ch = text[q]
      if (ch === '`') {
        let runEnd = q
        while (runEnd < le && text[runEnd] === '`') runEnd += 1
        runs.push({ start: q, end: runEnd, len: runEnd - q, para })
        blank = false
        q = runEnd
      } else {
        if (!isWsChar(ch)) blank = false
        q += 1
      }
    }
    if (blank) para += 1
    ls = le + 1
  }
  // Backward pass: each run links to the next same-length run of its paragraph. Runs
  // are positional, so paragraphs are monotone and a per-length table reset on each
  // paragraph boundary answers every link in O(1).
  const links = Array.from({ length: runs.length }, () => -1)
  const lastByLen = new Map()
  let currentPara = -1
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]
    if (run.para !== currentPara) { lastByLen.clear(); currentPara = run.para }
    const next = lastByLen.get(run.len)
    if (next !== undefined) links[i] = next
    lastByLen.set(run.len, i)
  }
  const byStart = new Map()
  for (let i = 0; i < runs.length; i += 1) byStart.set(runs[i].start, i)
  return { runs, links, byStart }
}

// The end (one past the closing fence line's newline, or n for an unclosed fence) of
// the fenced code block whose opener line starts at `ls`, or -1 when no valid fence
// opens there. Line scans never overlap — the body scan starts past the opener line —
// so repeated calls over a text stay linear in total.
const fenceEndAt = (text, ls) => {
  const n = text.length
  let p = ls
  while (p < n && (text[p] === ' ' || text[p] === '\t')) p += 1
  const ch = text[p]
  if (ch !== '`' && ch !== '~') return -1
  let runEnd = p
  while (runEnd < n && text[runEnd] === ch) runEnd += 1
  const openLen = runEnd - p
  if (openLen < 3) return -1
  let lineEnd = text.indexOf('\n', runEnd)
  if (lineEnd === -1) lineEnd = n
  // A trailing CR is the CRLF line ending, not content — for the info string and for
  // the closer line's "only whitespace around the run" test alike.
  const infoEnd = lineEnd > runEnd && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
  if (ch === '`') {
    for (let q = runEnd; q < infoEnd; q += 1) if (text[q] === '`') return -1
  }
  if (lineEnd === n) return n
  let cur = lineEnd + 1
  for (;;) {
    if (cur >= n) return n
    let bodyEnd = text.indexOf('\n', cur)
    if (bodyEnd === -1) bodyEnd = n
    const lineStop = bodyEnd > cur && text[bodyEnd - 1] === '\r' ? bodyEnd - 1 : bodyEnd
    let q = cur
    while (q < lineStop && (text[q] === ' ' || text[q] === '\t')) q += 1
    if (text[q] === ch) {
      let closeRunEnd = q
      while (closeRunEnd < lineStop && text[closeRunEnd] === ch) closeRunEnd += 1
      let rest = closeRunEnd
      while (rest < lineStop && (text[rest] === ' ' || text[rest] === '\t')) rest += 1
      if (closeRunEnd - q >= openLen && rest >= lineStop) {
        return bodyEnd === n ? n : bodyEnd + 1
      }
    }
    if (bodyEnd === n) return n
    cur = bodyEnd + 1
  }
}

// A forward-only `indexOf` cursor. Query positions are monotone non-decreasing
// across the whole strip pass, so a cached hit answers every query that still sits
// behind it, and a stale cache can only mean the next occurrence lies ahead — the
// fresh scan then starts where the last one stopped scanning forward, keeping all
// scan windows disjoint: strictly linear over the whole text even when a hundred
// thousand would-be tags each ask for their closing '>'.
const forwardFinder = (text, needle) => {
  let start = -1
  let found = -1
  return (p) => {
    if (start !== -1 && p >= start) {
      if (found === -1) return -1
      if (found >= p) return found
    }
    start = p
    found = text.indexOf(needle, p)
    return found
  }
}

// Reads `<think…>`-family markup at `at` (which must be '<'): openers allow
// attributes and whitespace before '>', closers only whitespace — all on one line; a
// newline before the '>' makes it plain text. Returns { kind: 'open' | 'close', end }
// one past '>', or undefined when this is not one of the tags — unknown angle
// brackets are literal text. `findGt`/`findNl` are the pass's forward-only cursors,
// so the searches never rescan.
const parseThinkTag = (text, at, findGt, findNl) => {
  const n = text.length
  let p = at + 1
  let closing = false
  if (text[p] === '/') { closing = true; p += 1 }
  if (p >= n || (text[p] !== 't' && text[p] !== 'T')) return undefined
  const rest = lower(text.slice(p, p + 8))
  const len = rest.startsWith('thinking') ? 8 : rest.startsWith('think') ? 5 : 0
  if (len === 0) return undefined
  const boundary = text.charCodeAt(p + len)
  if (!(Number.isNaN(boundary) || boundary <= 32 || text[p + len] === '>' || text[p + len] === '/')) return undefined
  p += len
  const gt = findGt(p)
  if (gt === -1) return undefined
  const nl = findNl(p)
  if (nl !== -1 && nl < gt) return undefined
  if (closing) {
    for (let q = p; q < gt; q += 1) if (!isWsChar(text[q])) return undefined
    return { kind: 'close', end: gt + 1 }
  }
  // An opener: anything but newlines up to the closing '>' is attributes; a trailing
  // '/' (before whitespace) makes it self-closing.
  let selfClosing = false
  for (let q = gt - 1; q >= p; q -= 1) {
    if (isWsChar(text[q])) continue
    selfClosing = text[q] === '/'
    break
  }
  return { kind: 'open', selfClosing, end: gt + 1 }
}

export const stripReasoning = (input) => {
  const text = String(input ?? '')
  if (!/<\/?think/i.test(text)) return text
  const n = text.length
  const { runs, links, byStart } = indexInlineRuns(text)
  const findGt = forwardFinder(text, '>')
  const findNl = forwardFinder(text, '\n')
  let out = ''
  let depth = 0
  // Joins the text across a stripped region: leading/trailing edge whitespace of the
  // strip goes entirely, an inner join keeps at most one blank line (or one space
  // where neither side broke a line), and untouched text is never renormalized. No
  // shielded region can span a strip boundary — code opening before the strip would
  // have shielded its opener, and inside the strip no code exists — so the forward
  // whitespace skip needs no protection check.
  const joinAt = (from) => {
    // Count first, slice once: re-slicing per character would copy the whole output
    // for every trailing whitespace unit.
    let tailNL = 0
    let tailEnd = out.length
    while (tailEnd > 0 && isWsChar(out[tailEnd - 1])) {
      if (out[tailEnd - 1] === '\n') tailNL += 1
      tailEnd -= 1
    }
    out = out.slice(0, tailEnd)
    let p = from
    let headNL = 0
    while (p < n && isWsChar(text[p])) {
      if (text[p] === '\n') headNL += 1
      p += 1
    }
    if (out !== '' && p < n) {
      const newlines = tailNL + headNL
      out += newlines === 0 ? ' ' : `\n${newlines >= 2 ? '\n' : ''}`
    }
    return p
  }
  // A whitespace skip can land the scan mid-line on an indented fence's run (or even
  // inside it): contiguous scanning never can, because it validates every line at its
  // first character. The walk back stays inside one indent-and-run cluster (a strip
  // boundary can never sit behind it — the tag's own letters stop the walk), and a
  // valid fence jump then carries the scan past the whole block, so each position is
  // walked at most once.
  const landAt = (p) => {
    if (p >= n) return p
    const fc = text[p]
    if (fc !== '`' && fc !== '~') return p
    let ls = p
    while (ls > 0 && text[ls - 1] !== '\n' && (text[ls - 1] === ' ' || text[ls - 1] === '\t' || text[ls - 1] === fc)) ls -= 1
    if (ls > 0 && text[ls - 1] !== '\n') return p
    if (ls === p) return p
    const fenceEnd = fenceEndAt(text, ls)
    return fenceEnd === -1 ? p : fenceEnd
  }
  // [copyFrom, pos) is verbatim text not yet emitted; it is flushed only when a strip
  // boundary needs `out` complete. Fences and closed spans are part of that flow —
  // jumping past them IS copying them verbatim.
  let pos = 0
  let copyFrom = 0
  while (pos < n) {
    if (depth > 0) {
      // Inside reasoning only tags exist: no fences, no spans, no shielding.
      const lt = text.indexOf('<', pos)
      if (lt === -1) { pos = n; break }
      const tag = parseThinkTag(text, lt, findGt, findNl)
      if (tag === undefined) { pos = lt + 1; continue }
      if (tag.kind === 'open') {
        if (!tag.selfClosing) depth += 1
        pos = tag.end
        continue
      }
      depth -= 1
      pos = tag.end
      if (depth === 0) {
        pos = joinAt(pos)
        copyFrom = pos
        // A fence the skip lands on jumps forward INSIDE the verbatim flow — copyFrom
        // stays at the landing so the fence bytes are not dropped.
        pos = landAt(pos)
      }
      continue
    }
    // Outside reasoning: a fence opens only at a line start, and the check is a pure
    // function of position, so jumps never desynchronize it. Mid-line entries through
    // a whitespace skip are covered by `landAt` at the strip boundaries.
    if (pos === 0 || text[pos - 1] === '\n') {
      const fenceEnd = fenceEndAt(text, pos)
      if (fenceEnd !== -1) { pos = fenceEnd; continue }
    }
    const ch = text[pos]
    if (ch === '`') {
      const index = byStart.get(pos)
      if (index === undefined) { pos += 1; continue }
      const next = links[index]
      // A paired span is copied verbatim in one jump — inner runs are never examined
      // — and an unpaired run is literal text either way, skipped in one step.
      pos = next === -1 ? runs[index].end : runs[next].end
      continue
    }
    if (ch === '<') {
      const tag = parseThinkTag(text, pos, findGt, findNl)
      if (tag === undefined) { pos += 1; continue }
      out += text.slice(copyFrom, pos)
      if (tag.kind === 'open') {
        if (tag.selfClosing) {
          pos = joinAt(tag.end)
          copyFrom = pos
          pos = landAt(pos)
        } else {
          depth = 1
          pos = tag.end
        }
        continue
      }
      // A dangling closer drops like any other stray reasoning markup.
      pos = joinAt(tag.end)
      copyFrom = pos
      pos = landAt(pos)
      continue
    }
    pos += 1
  }
  if (depth === 0) out += text.slice(copyFrom, n)
  else joinAt(n)
  return out
}

export const unquote = text => String(text ?? '').trim().replace(/^["'“”「『《]+|["'“”」』》]+$/g, '').trim()

export const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The part of a long message around the first match, so a search hit stays visible.
// Both ends are snapped to a character boundary: an offset can land between the two
// halves of an astral character, and slicing there puts a lone surrogate into the chat
// line, which every platform renders as a replacement character.
export const excerpt = (text, wanted, max = OWN_CHAT_LINE_MAX) => {
  if (text.length <= max) return text
  const found = wanted === '' ? -1 : text.toLowerCase().indexOf(wanted)
  let start = found === -1 ? 0 : Math.max(0, found - 120)
  if (isLowSurrogate(text.charCodeAt(start))) start += 1
  const end = startOfCut(text, Math.min(text.length, start + max))
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}…`
}

const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = code => code >= 0xdc00 && code <= 0xdfff
// The offset to stop at so the slice never ends on the high half of a pair.
const startOfCut = (text, at) => (at > 0 && at < text.length && isHighSurrogate(text.charCodeAt(at - 1)) ? at - 1 : at)

// An upper bound: a CJK character is about one token, other text about a third.
export const estimateTokens = (text) => {
  let tokens = 0
  for (const char of text) tokens += char.codePointAt(0) > 0x2e7f ? 1 : 0.34
  return Math.ceil(tokens)
}
export const clip = (text, max, rest) => (text.length > max ? `${text.slice(0, max)}… (cut; ${rest})` : text)
// The first `max` UTF-16 units of a text, never half of a character.
export const headOf = (text, max) => (text.length <= max ? text : text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max))

export const createClock = (timeZone) => {
  const clockFormat = new Intl.DateTimeFormat('en-CA', {
    ...(timeZone ? { timeZone } : {}),
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  return time => (Number.isFinite(time) ? clockFormat.format(time).replace(',', '') : '?')
}

// The prompts in a due scheduled task's message. DSH frames it for the model: one
// task as `reminder_prompt_json: "…"`, several as `reminders_json: [{reminder_prompt}]`.
export function reminderPrompts(text) {
  const one = /^reminder_prompt_json: (.*)$/m.exec(String(text ?? ''))
  const batch = /^reminders_json: (.*)$/m.exec(String(text ?? ''))
  try {
    const prompts = [...(one ? [JSON.parse(one[1])] : []), ...(batch ? JSON.parse(batch[1]).map(entry => entry?.reminder_prompt) : [])]
    return prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '')
  } catch {
    return []
  }
}
