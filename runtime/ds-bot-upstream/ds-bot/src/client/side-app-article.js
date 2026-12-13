// Reader-only article helpers: selection messages, Markdown sanitizing, and
// in-folder image/link paths. Kept out of side-apps.js so persist/restore and
// tab helpers can stay on the desktop cold-start graph without this text work.
import { t } from './i18n.js'

export const REPORT_QUOTE_MAX = 2000

/** Where `quote` sits in `source`: 1-based lines when it matches exactly once, else null. */
export function lineRangeOf(source, quote) {
  const needle = String(quote ?? '').trim()
  if (needle === '' || typeof source !== 'string') return null
  const first = source.indexOf(needle)
  if (first < 0 || source.indexOf(needle, first + 1) >= 0) return null
  const startLine = source.slice(0, first).split('\n').length
  return [startLine, startLine + needle.split('\n').length - 1]
}

/**
 * The message a selection in the Reader leaves for the Bot. The path, section and
 * quoted text let the Bot find the passage again; lines appear only when the quote is
 * unique in the file, so nothing is guessed.
 */
export function revisionMessage({ displayPath, section, quote, source, request }) {
  const clean = String(quote ?? '').replace(/\r\n?/g, '\n').trim()
  const clipped = clean.length > REPORT_QUOTE_MAX ? `${clean.slice(0, REPORT_QUOTE_MAX)}…` : clean
  const range = lineRangeOf(source, clean)
  const where = [section ? `§${JSON.stringify(section)}` : '', range ? `(lines ${range[0]}-${range[1]})` : ''].filter(Boolean).join(' ')
  const head = `[Reader revision] ${displayPath}${where ? ` ${where}` : ''}`
  const quoted = clipped.split('\n').map(line => `> ${line}`).join('\n')
  const ask = String(request ?? '').trim()
  return `${head}\n${quoted}${ask ? `\n\n${ask}` : ''}`
}

// A fence line as CommonMark reads it: 0..3 leading spaces (never a tab, which starts an
// indented code block), a run of 3+ backticks or tildes, and a closing line of the same
// character at least as long with only trailing whitespace. A backtick opener whose info
// string contains a backtick is an inline code span, not a fence.
function fenceMark(line) {
  const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (open === null) return null
  if (open[1][0] === '`' && open[2].includes('`')) return null
  const bare = /^\s*$/.test(open[2])
  return { closes: fence => fence.ch === open[1][0] && open[1].length >= fence.len && bare, ch: open[1][0], len: open[1].length }
}

// Block boundaries that interrupt a paragraph in CommonMark + GFM + TeX math:
// ATX headings, blockquotes, list items (only `1.`/`1)` can interrupt a paragraph),
// thematic breaks, Setext underlines, GFM table delimiters, footnote definitions, and `$$`.
const BLOCK_BREAK = /^ {0,3}(?:#{1,6}(?:\s|$)|>|(?:[-+*]|1[.)])\s|(?:[-*_] *){3,}$|(?:=+|-+)\s*$|\[\^[^\]\s]+\]:|\$\$)|^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/

function sanitizePlain(segment) {
  return segment
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt.trim() ? `[${t('Image')}: ${alt.trim()}]` : `[${t('Image')}]`))
    .replace(/!\[/g, '!\\[')
    .replace(/<(?=[/!a-zA-Z])/g, '&lt;')
}

function isEscaped(text, index) {
  let slashes = 0
  for (let k = index - 1; k >= 0 && text[k] === '\\'; k -= 1) slashes += 1
  return slashes % 2 === 1
}

// Exact CommonMark §6.1 backtick delimiter-run scanner: a run of N backticks opens an
// inline code span ONLY when a later run of EXACTLY N backticks closes it in the same
// paragraph (and the opening run is not backslash-escaped). Unmatched runs are plain text.
function sanitizeInline(paragraph) {
  let out = ''
  let plainStart = 0
  let i = 0
  while (i < paragraph.length) {
    if (paragraph[i] !== '`') { i += 1; continue }
    if (isEscaped(paragraph, i)) { i += 1; continue }
    const openStart = i
    while (i < paragraph.length && paragraph[i] === '`') i += 1
    const runLen = i - openStart
    let j = i
    let closeEnd = -1
    while (j < paragraph.length) {
      if (paragraph[j] !== '`') { j += 1; continue }
      const candStart = j
      while (j < paragraph.length && paragraph[j] === '`') j += 1
      if (j - candStart === runLen) { closeEnd = j; break }
    }
    if (closeEnd >= 0) {
      out += sanitizePlain(paragraph.slice(plainStart, openStart))
      out += paragraph.slice(openStart, closeEnd)
      i = closeEnd
      plainStart = closeEnd
    }
  }
  out += sanitizePlain(paragraph.slice(plainStart))
  return out
}

/**
 * Markdown text the reader may hand to the renderer: raw HTML tags are shown as text
 * and images become their labels, so reading a file never loads a page, a pixel
 * or a remote address. Normal code stays as written, while `![` is unconditionally
 * neutralized across the entire preview output so no CommonMark/GFM/math parser
 * differential (Setext, tables, footnotes, math blocks) can ever smuggle an `<img>`.
 * Exact verbatim source lives in the Source tab.
 */
export function readableMarkdown(text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  let para = []
  let fence = null
  const flushPara = () => {
    if (para.length === 0) return
    out.push(sanitizeInline(para.join('\n')))
    para = []
  }
  for (const line of lines) {
    const mark = fenceMark(line)
    if (mark !== null) {
      flushPara()
      if (fence === null) fence = mark
      else if (mark.closes(fence)) fence = null
      out.push(line)
      continue
    }
    if (fence !== null) {
      out.push(line)
      continue
    }
    if (/^\s*$/.test(line)) {
      flushPara()
      out.push(line)
      continue
    }
    if (BLOCK_BREAK.test(line)) {
      flushPara()
      out.push(sanitizeInline(line))
      continue
    }
    para.push(line)
  }
  flushPara()
  // Unconditional security invariant: zero `![` sequences may reach the Markdown renderer.
  // Inserting `\` immediately after `!` can never be escaped by preceding backslashes.
  return out.join('\n').replace(/!\[/g, '!\\[')
}

// What an article may show: these types, from its own folder or one below it.
export const READER_IMAGE_TYPES = /\.(png|jpe?g|gif|webp|avif)$/i
// Past this many pictures an article keeps the rest as their labels.
export const READER_IMAGES_MAX = 24

/** The workspace path of a relative image in the article's folder subtree, or null. */
export function siblingImagePath(displayPath, src) {
  const raw = String(src ?? '').trim().split('#', 1)[0].split('?', 1)[0]
  if (raw === '' || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/') || raw.startsWith('\\') || raw.startsWith('//')) return null
  let decoded
  try { decoded = decodeURIComponent(raw) } catch { return null }
  if (decoded.includes('\\') || decoded.includes('\0') || !READER_IMAGE_TYPES.test(decoded)) return null
  const parts = String(displayPath).split('/')
  parts.pop()
  const segments = decoded.split('/').filter(part => part !== '' && part !== '.')
  if (segments.some(part => part === '..')) return null
  if (segments.length === 0) return null
  return parts.concat(segments).join('/')
}

/**
 * The article as parts in reading order: `text` runs the Markdown renderer draws, and
 * `image` entries for a picture that stands alone on its line and points into the
 * article's folder. Any other picture, and any past the cap, stays its label in the text.
 */
export function readerParts(text, displayPath) {
  const lines = String(text ?? '').split('\n')
  const parts = []
  let run = []
  let fence = null
  let images = 0
  const flush = () => { if (run.length > 0) parts.push({ kind: 'text', text: readableMarkdown(run.join('\n')) }); run = [] }
  for (const line of lines) {
    const mark = fenceMark(line)
    if (mark !== null) {
      if (fence === null) fence = mark
      else if (mark.closes(fence)) fence = null
      run.push(line)
      continue
    }
    const alone = fence === null ? /^\s{0,3}!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\s*$/.exec(line) : null
    const path = alone && images < READER_IMAGES_MAX ? siblingImagePath(displayPath, alone[2]) : null
    if (path === null) { run.push(line); continue }
    flush()
    images += 1
    parts.push({ kind: 'image', path, alt: alone[1].trim() })
  }
  flush()
  return parts
}

/** A Reader link that stays inside the panel: a relative Markdown file next to this one. */
export function siblingPath(displayPath, href) {
  const raw = String(href ?? '').split('#', 1)[0].split('?', 1)[0]
  if (raw === '' || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) return null
  let decoded
  try { decoded = decodeURIComponent(raw) } catch { return null }
  if (decoded.includes('\\')) return null
  if (!/\.(md|markdown|mdx)$/i.test(decoded)) return null
  const parts = displayPath.split('/')
  parts.pop()
  for (const part of decoded.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { if (parts.length === 0) return null; parts.pop() } else parts.push(part)
  }
  return parts.length === 0 ? null : parts.join('/')
}
