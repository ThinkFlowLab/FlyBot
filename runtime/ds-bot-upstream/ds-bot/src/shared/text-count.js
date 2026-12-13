// Visible character counting for folded long messages and pasted text cards.
// Counts Unicode code points (so emoji count as 1 instead of 2 UTF-16 code units),
// normalizes CRLF line endings, and for Markdown replies strips Markdown syntax
// markers in strict O(n) linear time so the displayed length matches what the user
// actually reads and copies without risking quadratic stalls on long lines.

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const HORIZONTAL_RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const TABLE_SEP = /^ {0,3}\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^<>\s]+)>/gi
const WORD_CHAR = /[\p{L}\p{N}]/u
const ESCAPABLE_CHARS = new Set('\\`*_{}[]()#+-.!~|<>')

function closesFence(line, marker) {
  const match = FENCE_CLOSE.exec(line)?.[1]
  return match !== undefined && match[0] === marker[0] && match.length >= marker.length
}

const isSpace = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'

function isWordAt(text, index, backward) {
  if (index < 0 || index >= text.length) return false
  const code = text.charCodeAt(index)
  if (backward && code >= 0xdc00 && code <= 0xdfff && index > 0) {
    const hi = text.charCodeAt(index - 1)
    if (hi >= 0xd800 && hi <= 0xdbff) return WORD_CHAR.test(text.slice(index - 1, index + 1))
  }
  if (!backward && code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const lo = text.charCodeAt(index + 1)
    if (lo >= 0xdc00 && lo <= 0xdfff) return WORD_CHAR.test(text.slice(index, index + 2))
  }
  return WORD_CHAR.test(text[index])
}

// Single-pass O(n) masking of inline code spans and backslash-escaped Markdown
// punctuation so subsequent table, link, and emphasis passes leave literal text
// and inline code contents untouched.
function maskInlineCodeAndEscapes(line) {
  const hasTick = line.includes('`')
  const hasSlash = line.includes('\\')
  if (!hasTick && !hasSlash) return { masked: line, spans: null, open: '', close: '' }
  let open = '\uE000'
  while (line.includes(open)) open += '\uE000'
  let close = '\uE001'
  while (line.includes(close)) close += '\uE001'

  const runsByLen = new Map()
  if (hasTick) {
    let i = 0
    while (i < line.length) {
      if (line[i] === '`') {
        let run = 1
        while (i + run < line.length && line[i + run] === '`') run += 1
        let list = runsByLen.get(run)
        if (list === undefined) { list = []; runsByLen.set(run, list) }
        list.push(i)
        i += run
        continue
      }
      i += 1
    }
  }

  const cursorByLen = new Map()
  const spans = []
  const chunks = []
  let chunkStart = 0
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length && ESCAPABLE_CHARS.has(line[i + 1])) {
      if (i > chunkStart) chunks.push(line.slice(chunkStart, i))
      const idx = spans.length
      spans.push(line[i + 1])
      chunks.push(`${open}${idx}${close}`)
      i += 2
      chunkStart = i
      continue
    }
    if (line[i] === '`') {
      let run = 1
      while (i + run < line.length && line[i + run] === '`') run += 1
      const list = runsByLen.get(run)
      let cur = cursorByLen.get(run) ?? 0
      while (list !== undefined && cur < list.length && list[cur] <= i) cur += 1
      if (list !== undefined && cur < list.length) {
        const end = list[cur]
        cursorByLen.set(run, cur + 1)
        let code = line.slice(i + run, end)
        if (code.length >= 2 && code[0] === ' ' && code[code.length - 1] === ' ' && /[^ ]/.test(code)) {
          code = code.slice(1, -1)
        }
        if (i > chunkStart) chunks.push(line.slice(chunkStart, i))
        const idx = spans.length
        spans.push(code)
        chunks.push(`${open}${idx}${close}`)
        i = end + run
        chunkStart = i
        continue
      }
      cursorByLen.set(run, cur)
      i += run
      continue
    }
    i += 1
  }
  if (spans.length === 0) return { masked: line, spans: null, open: '', close: '' }
  if (chunkStart < line.length) chunks.push(line.slice(chunkStart))
  return { masked: chunks.join(''), spans, open, close }
}

function unmaskSpans(text, spans, open, close) {
  if (spans === null) return text
  const chunks = []
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf(open, cursor)
    if (start === -1) {
      chunks.push(text.slice(cursor))
      break
    }
    const end = text.indexOf(close, start + open.length)
    if (end === -1) {
      chunks.push(text.slice(cursor))
      break
    }
    if (start > cursor) chunks.push(text.slice(cursor, start))
    const idx = Number(text.slice(start + open.length, end))
    chunks.push(Number.isInteger(idx) && idx >= 0 && idx < spans.length ? spans[idx] : text.slice(start, end + close.length))
    cursor = end + close.length
  }
  return chunks.join('')
}

// Strict O(n) inline link `[label](url)`, reference `[label][ref]`, and image
// `![alt](url)` stripper using a single stack pre-pass for bracket/paren pairs.
function stripLinksAndImages(segment) {
  if (!segment.includes('[')) return segment
  const bracketMatch = new Map()
  const parenMatch = new Map()
  const bStack = []
  const pStack = []
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === '[') bStack.push(i)
    else if (ch === ']' && bStack.length > 0) bracketMatch.set(bStack.pop(), i)
    else if (ch === '(') pStack.push(i)
    else if (ch === ')' && pStack.length > 0) parenMatch.set(pStack.pop(), i)
  }
  if (bracketMatch.size === 0) return segment

  // Iterative LIFO range stack keeps nested links strictly O(n) with zero call-stack risk.
  const chunks = []
  const stack = [{ start: 0, end: segment.length }]
  while (stack.length > 0) {
    const { start, end } = stack.pop()
    let chunkStart = start
    let i = start
    while (i < end) {
      const isImage = segment[i] === '!' && i + 1 < end && segment[i + 1] === '['
      const isLink = segment[i] === '['
      if (!isImage && !isLink) {
        i += 1
        continue
      }
      const openBracket = isImage ? i + 1 : i
      const labelEnd = bracketMatch.get(openBracket)
      if (labelEnd !== undefined && labelEnd < end) {
        const afterLabel = labelEnd + 1
        let closeEnd = -1
        if (afterLabel < end && segment[afterLabel] === '(') {
          const closeParen = parenMatch.get(afterLabel)
          if (closeParen !== undefined && closeParen < end) closeEnd = closeParen + 1
        } else if (afterLabel < end && segment[afterLabel] === '[') {
          const refEnd = bracketMatch.get(afterLabel)
          if (refEnd !== undefined && refEnd < end) closeEnd = refEnd + 1
        }
        if (closeEnd !== -1) {
          if (i > chunkStart) chunks.push(segment.slice(chunkStart, i))
          const labelStart = openBracket + 1
          if (isImage) {
            chunks.push(segment.slice(labelStart, labelEnd))
            i = closeEnd
            chunkStart = i
            continue
          }
          if (closeEnd < end) stack.push({ start: closeEnd, end })
          if (labelStart < labelEnd) stack.push({ start: labelStart, end: labelEnd })
          chunkStart = end
          break
        }
      }
      i += 1
    }
    if (chunkStart < end) chunks.push(segment.slice(chunkStart, end))
  }
  return chunks.join('')
}

// Strict O(n) delimiter-run emphasis/strikethrough stripper.
function stripDelim(text, delim, checkWordBoundary) {
  if (!text.includes(delim)) return text
  const ch = delim[0]
  const d = delim.length
  const chunks = []
  let emitFrom = 0
  let openPos = -1
  let i = 0
  while (i < text.length) {
    if (text[i] !== ch) {
      i += 1
      continue
    }
    let run = 1
    while (i + run < text.length && text[i + run] === ch) run += 1
    if (run === d) {
      const before = i > 0 ? text[i - 1] : ''
      const after = i + d < text.length ? text[i + d] : ''
      const canClose = openPos !== -1
        && i > openPos + d
        && before !== ''
        && !isSpace(before)
        && (!checkWordBoundary || !isWordAt(text, i + d, false))
      if (canClose) {
        if (openPos > emitFrom) chunks.push(text.slice(emitFrom, openPos))
        chunks.push(text.slice(openPos + d, i))
        emitFrom = i + d
        openPos = -1
      } else if (openPos === -1) {
        const canOpen = after !== ''
          && !isSpace(after)
          && (!checkWordBoundary || !isWordAt(text, i - 1, true))
        if (canOpen) openPos = i
      }
    }
    i += run
  }
  if (emitFrom === 0) return text
  if (emitFrom < text.length) chunks.push(text.slice(emitFrom))
  return chunks.join('')
}

function stripEmphasis(segment) {
  let text = segment.includes('<') ? segment.replace(AUTOLINK, '$1') : segment
  text = stripDelim(text, '~~', false)
  text = stripDelim(text, '***', false)
  text = stripDelim(text, '**', false)
  text = stripDelim(text, '*', false)
  // Underscore emphasis must not eat snake_case or CJK intraword underscores.
  text = stripDelim(text, '___', true)
  text = stripDelim(text, '__', true)
  text = stripDelim(text, '_', true)
  return text
}

function stripTablePipes(line) {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return line
  if (!trimmed.startsWith('|') && !trimmed.endsWith('|')) return line
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  return inner.split('|').map(cell => cell.trim()).join(' ')
}

export function plainMarkdownText(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const kept = []
  let openFence = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (openFence !== null) {
      if (closesFence(line, openFence)) {
        openFence = null
        continue
      }
      kept.push(line)
      continue
    }
    const fence = FENCE_OPEN.exec(line)?.[1]
    if (fence !== undefined) {
      openFence = fence
      continue
    }
    if (HORIZONTAL_RULE.test(line) || TABLE_SEP.test(line)) continue
    let body = line.replace(/^(?:[ \t]*>[ \t]?)+/, '')
    if (/^ {0,3}#{1,6}[ \t]+/.test(body)) {
      body = body.replace(/^ {0,3}#{1,6}[ \t]+/, '').replace(/[ \t]+#+[ \t]*$/, '')
    } else if (/^[ \t]*[-+*][ \t]+\[[ xX]\][ \t]+/.test(body)) {
      body = body.replace(/^[ \t]*[-+*][ \t]+\[[ xX]\][ \t]+/, '')
    } else if (/^[ \t]*[-+*][ \t]+/.test(body)) {
      body = body.replace(/^[ \t]*[-+*][ \t]+/, '')
    } else if (/^[ \t]*\d+[.)][ \t]+/.test(body)) {
      body = body.replace(/^[ \t]*\d+[.)][ \t]+/, '')
    }
    const { masked, spans, open, close } = maskInlineCodeAndEscapes(body)
    const stripped = stripEmphasis(stripLinksAndImages(stripTablePipes(masked)))
    kept.push(unmaskSpans(stripped, spans, open, close))
  }
  return kept.join('\n')
}

export function codePointCount(text) {
  if (typeof text !== 'string' || text === '') return 0
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

export function visibleCharCount(text, { markdown = false } = {}) {
  if (typeof text !== 'string' || text === '') return 0
  try {
    const normalized = markdown ? plainMarkdownText(text) : text.replace(/\r\n?/g, '\n')
    return codePointCount(normalized)
  } catch {
    return codePointCount(text.replace(/\r\n?/g, '\n'))
  }
}
