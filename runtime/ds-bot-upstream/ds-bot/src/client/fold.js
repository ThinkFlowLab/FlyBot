import { createElement as h, useMemo, useState } from 'react'
import { t } from './i18n.js'
import { sliceMentionRefs } from '../shared/mentions.js'
import { visibleCharCount } from '../shared/text-count.js'

// A message past FOLD_AT shows folded: its first lines, then "Show all". A Bot's reply in
// its own chat is what the user reads, so it folds only past FOLD_HUGE, where rendering
// all of it would slow the chat down.
export const FOLD_AT = { chars: 1500, lines: 25 }
export const FOLD_HUGE = { chars: 20_000, lines: Infinity }
const ALWAYS = { chars: -1, lines: 0 }
const PREVIEW_LINES = 10
const PREVIEW_CHARS = 600
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const UI_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*dsh-ui(?:[ \t]|$)/i
// A closing fence is bare: a marker line carrying an info string (` ```js `) inside
// an open block is content, never a close.
const CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/
const closes = (line, open) => {
  const marker = CLOSE.exec(line)?.[1]
  return marker !== undefined && marker[0] === open[0] && marker.length >= open.length
}

// A complete (closed) ```dsh-ui card block is interactive UI rather than prose or raw code;
// folding it at FOLD_AT (25 lines / 1500 chars) would strip its language tag and turn the
// rendered card into a truncated JSON block in group chats. Unclosed/streaming/truncated
// blocks still fold normally.
function hasCompleteUiFence(text) {
  if (typeof text !== 'string' || !text.includes('dsh-ui')) return false
  const lines = text.split('\n')
  let open = null
  let isUi = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (open === null) {
      const uiMatch = UI_FENCE_OPEN.exec(line)
      if (uiMatch) { open = uiMatch[1]; isUi = true; continue }
      const anyMatch = FENCE.exec(line)
      if (anyMatch) { open = anyMatch[1]; isUi = false }
    } else if (closes(line, open)) {
      if (isUi) return true
      open = null
      isUi = false
    }
  }
  return false
}

// Cuts `text` at `end` code units, backing up one when the last character is a
// high surrogate so an emoji is not split in half.
function cutAt(text, end) {
  const code = text.charCodeAt(end - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end)
}

// More than `max` lines, counted only as far as needed.
function moreLines(text, max) {
  let lines = 1
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    if (++lines > max) return true
  }
  return false
}

// The start of a long text, cut at a line end (or inside a very long first line). In
// Markdown a code fence left open is closed, so the preview does not run on as code.
// Null when `text` is within `limit`.
// The fence a preview cut left open: the marker and its line index in `lines`.
function openedFence(lines) {
  let open = null
  let openLine = -1
  for (let i = 0; i < lines.length; i += 1) {
    const marker = FENCE.exec(lines[i])?.[1]
    if (marker === undefined) continue
    if (open === null) { open = marker; openLine = i }
    else if (closes(lines[i], open)) open = null
  }
  return open === null ? null : { marker: open, line: openLine }
}

// The block a preview's cut fence opens, read whole from the unfolded text: the
// lines between the fence and its close (or the end when it never closes), so a
// copy of the partly shown block does not stop at the fold. An indented opening
// fence indents its content the same way, and that indent is not the block's.
function blockCode(body, fenceLine, open) {
  const lines = body.split('\n')
  const indent = /^ */.exec(lines[fenceLine])[0].length
  const code = []
  for (let i = fenceLine + 1; i < lines.length; i += 1) {
    if (closes(lines[i], open)) break
    code.push(lines[i].replace(new RegExp(`^ {0,${indent}}`), ''))
  }
  return code.join('\n')
}

// The preview `head` plus `code`, the whole block its cut fence opens (null when
// the cut does not sit inside a fence).
export function foldView(text, limit = FOLD_AT, markdown = true) {
  if (text.length <= limit.chars && !moreLines(text, limit.lines)) return null
  // Blank lines first: the preview starts at the first visible character. An
  // all-blank message has nothing to preview, so it does not fold at all.
  const body = text.replace(/^(\s*\n)+/, '')
  if (body.trim() === '') return null
  let head = body.split('\n', PREVIEW_LINES).join('\n')
  if (head.length > PREVIEW_CHARS) {
    const cut = head.lastIndexOf('\n', PREVIEW_CHARS)
    head = cutAt(head, cut > 0 ? cut : PREVIEW_CHARS)
  }
  if (head.trim() === '') head = cutAt(body, PREVIEW_CHARS)
  const start = text.length - body.length
  if (!markdown) return { head, start }
  let opened = openedFence(head.split('\n'))
  if (opened !== null && head.split('\n').slice(opened.line + 1).join('').trim() === '') {
    // The cut kept only the fence marker (a card opening like ```dsh-ui on
    // its own line): an empty fence renders nothing, so pull the start of
    // the fenced text in as the preview instead.
    head = cutAt(body, PREVIEW_CHARS)
    opened = openedFence(head.split('\n'))
  }
  if (opened === null) return { head, start }
  // A fence the preview cut open loses its language tag: a downstream
  // renderer (dsh-ui cards) would otherwise claim the half message and the
  // expansion remounts its subtree looking like a no-op.
  const lines = head.split('\n')
  lines[opened.line] = opened.marker
  return {
    start,
    head: `${lines.join('\n')}\n${opened.marker}`,
    // The markdown before the block and the part of the block the preview
    // keeps: the half block is drawn outside the host's Markdown, whose own
    // copy control would hold only the part shown.
    prose: lines.slice(0, opened.line).join('\n'),
    codeHead: lines.slice(opened.line + 1).join('\n'),
    code: blockCode(body, opened.line, opened.marker),
  }
}

// The line a long message that went as a file starts with (the host's attachLong) is
// for the model; the chat shows "Show all" instead.
export { stripLongNote } from '../shared/assistant-text.js'
export { visibleCharCount } from '../shared/text-count.js'

// `shown`: the text to show now; `control`: what goes under it (null for a short text).
// `whole`, when `text` is only the start of the message: its `length`, optional
// `displayLength` (visible character count without Markdown markup), and `load()`,
// which reads it whole ({ text, whole }). `live`: still streaming, never folded.
// `markdown`: false for plain text.
export function useFold(text, { limit = FOLD_AT, whole, live = false, markdown = true, mentionRefs } = {}) {
  const [open, setOpen] = useState(false)
  const [read, setRead] = useState()
  const cut = whole !== undefined && whole.length > text.length
  const effectiveLimit = !cut && markdown && limit === FOLD_AT && text.length <= FOLD_HUGE.chars && hasCompleteUiFence(text)
    ? FOLD_HUGE
    : limit
  // A message kept only in part folds whatever the length of its start.
  const view = useMemo(() => (live ? null : foldView(text, cut ? ALWAYS : effectiveLimit, markdown)), [text, live, effectiveLimit, markdown, cut])
  // Legacy records without `displayLength` fall back to raw `whole.length`, while
  // locally unfolded prefixes always count visible characters.
  const visibleCount = useMemo(() => {
    if (view === null) return 0
    if (cut) return Number.isFinite(whole?.displayLength) ? whole.displayLength : whole.length
    return visibleCharCount(text, { markdown })
  }, [view, cut, whole?.displayLength, whole?.length, text, markdown])
  const loaded = typeof read?.text === 'string' ? read : undefined
  const loadedCount = useMemo(
    () => (loaded !== undefined && !loaded.whole && loaded.text.length > text.length
      ? visibleCharCount(loaded.text, { markdown })
      : null),
    [loaded, text.length, markdown],
  )
  if (view === null) return { shown: text, control: null, shownMentionRefs: mentionRefs }
  // Expansion and copying share the same full text, including attachment posts.
  const readWhole = async () => {
    if (typeof read?.text === 'string') return read
    setRead('loading')
    const value = await Promise.resolve().then(() => whole.load?.()).catch(() => undefined) ?? { whole: false }
    setRead(value)
    return value
  }
  const code = view.code === undefined ? undefined : !cut ? view.code : async () => {
    const loaded = await readWhole()
    const full = loaded.whole === true ? foldView(loaded.text, ALWAYS, markdown)?.code : undefined
    if (full === undefined) throw new Error('Could not read the whole code block')
    return full
  }
  const shown = code === undefined ? view.head : view.prose
  const count = visibleCount.toLocaleString()
  if (!open) {
    const show = async () => {
      setOpen(true)
      if (cut) await readWhole()
    }
    return {
      shown, folded: true, code, codeHead: view.codeHead,
      shownMentionRefs: sliceMentionRefs(mentionRefs, view.start, view.start + shown.length),
      control: h('span', { className: 'bt-fold' }, h('button', { type: 'button', className: 'bt-more', onClick: show }, t('Show all · {count} characters', { count }))),
    }
  }
  const note = !cut || read === undefined || read === 'loading' || loaded?.whole ? null
    : loadedCount !== null
      ? t('Showing the first {count} characters', { count: loadedCount.toLocaleString() })
      : t('Only the start of this message is kept here')
  return {
    shown: loaded?.text ?? text,
    shownMentionRefs: loaded === undefined ? mentionRefs : whole?.mentionRefs ?? mentionRefs,
    control: h('span', { className: 'bt-fold' },
      note ? h('span', { className: 'bt-fold-note' }, note) : null,
      h('button', { type: 'button', className: 'bt-more', onClick: () => setOpen(false) }, t('Show less'))),
  }
}
