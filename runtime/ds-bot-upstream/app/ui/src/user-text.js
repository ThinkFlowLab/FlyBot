// User message text renderer for the desktop app's own window.
// Applies a deterministic, non-overlapping priority pipeline:
//   1. Markdown blockquote blocks (`> ...`) rendered as structured quote blocks
//   2. Credential masking (per-secret reveal toggle; masked by default)
//   3. Session references (`@[label](dsh-session:<base64url>)`)
//   4. Bot @mentions (when bots are provided)
//   5. File and folder references (`@path`, `@"quoted"`, explicit paths)
//   6. Skill tokens (`/skill`)
import { createElement as h, Fragment, useMemo, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { EyeIcon, HideIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { userTextParts } from '../../../ds-bot/src/client/user-message.js'
import { detectSecrets, maskSecrets, projectSecretsToRange, projectSecretsToSlice } from '../../../ds-bot/src/shared/secret-mask.js'
import { sliceMentionRefs } from '../../../ds-bot/src/shared/mentions.js'
import { extractUserFileRefs, FileRefChip } from './file-references.js'

const URL_HOST_TAIL_RE = /^@[^\s"'`<>()[\]{}]+/
const QUOTE_LINE_RE = /^>[ \t]?/
const CODE_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const QUOTE_CLAMP_LINES = 3
const QUOTE_CLAMP_CHARS = 180
const SESSION_REF_RE = /@\[((?:\\.|[^\]\\])*)\]\(dsh-session:([A-Za-z0-9_-]+)\)/g
const SKILL_BOUNDARY_BEFORE_RE = /(?:^|[\s([{"'「『（【《〈,:;，。！？、])/u
const SKILL_BOUNDARY_AFTER_RE = /^(?:$|[\s.,;:!?)\]}"'」』）】》〉，。；：！？、])/u
const STANDALONE_SKILL_RE = /\/([a-zA-Z][a-zA-Z0-9_-]{0,63})/g

function findSliceBaseOffset(source, slice) {
  if (typeof source !== 'string' || slice === source) return 0
  const strippedOffset = source.length - source.replace(/^(\s*\n)+/, '').length
  if (source.startsWith(slice, strippedOffset)) return strippedOffset
  return source.indexOf(slice)
}

/**
 * Splits `text` into ordered quote (`> ...`) and body blocks with exact source offsets.
 * Lines inside fenced code blocks (` ``` ` / `~~~`) are never treated as quotes.
 * Ordinary messages with no blockquote lines return a single `body` block.
 */
export function splitUserMessageBlocks(text) {
  if (typeof text !== 'string' || text === '') return []
  if (!/^>/m.test(text)) {
    return [{ kind: 'body', start: 0, end: text.length, text }]
  }

  const lines = []
  let pos = 0
  let fenceChar = ''
  let fenceLen = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    const end = nl === -1 ? text.length : nl
    const rawLine = text.slice(pos, end)
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    let isFenceLine = false
    if (fenceChar !== '') {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lineNoCr)
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = ''
        fenceLen = 0
        isFenceLine = true
      }
    } else {
      const openMatch = CODE_FENCE_OPEN_RE.exec(lineNoCr)
      if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
        fenceChar = openMatch[1][0]
        fenceLen = openMatch[1].length
        isFenceLine = true
      }
    }
    const inCodeFence = fenceChar !== '' || isFenceLine
    const match = inCodeFence ? null : QUOTE_LINE_RE.exec(lineNoCr)
    lines.push({
      start: pos,
      end,
      nextStart: nl === -1 ? text.length : nl + 1,
      isQuote: match !== null,
      prefixLen: match ? match[0].length : 0,
      content: match ? lineNoCr.slice(match[0].length) : rawLine,
      contentEnd: pos + lineNoCr.length,
    })
    if (nl === -1) break
    pos = nl + 1
  }

  const blocks = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].isQuote) {
      const quoteLines = []
      while (i < lines.length && lines[i].isQuote) {
        const ln = lines[i]
        quoteLines.push({
          contentStart: ln.start + ln.prefixLen,
          contentEnd: ln.contentEnd,
          text: ln.content,
        })
        i += 1
      }
      blocks.push({ kind: 'quote', lines: quoteLines })
      continue
    }
    const startIdx = i
    while (i < lines.length && !lines[i].isQuote) i += 1
    let bodyStart = lines[startIdx].start
    let bodyEnd = lines[i - 1].end
    // Trim blank separator lines adjacent to quote blocks without disturbing internal blank lines.
    const afterQuote = blocks.length > 0 && blocks.at(-1).kind === 'quote'
    const beforeQuote = i < lines.length && lines[i].isQuote
    if (afterQuote) {
      while (bodyStart < bodyEnd && (text[bodyStart] === '\r' || text[bodyStart] === '\n')) bodyStart += 1
    }
    if (beforeQuote) {
      while (bodyEnd > bodyStart && (text[bodyEnd - 1] === '\r' || text[bodyEnd - 1] === '\n')) bodyEnd -= 1
    }
    if (bodyEnd > bodyStart) {
      blocks.push({ kind: 'body', start: bodyStart, end: bodyEnd, text: text.slice(bodyStart, bodyEnd) })
    }
  }
  return blocks
}

export function decodeSessionRefPayload(payload) {
  if (typeof payload !== 'string' || payload === '') return null
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4))
    const binary = typeof atob === 'function'
      ? atob(base64 + pad)
      : Buffer.from(base64 + pad, 'base64').toString('binary')
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const text = new TextDecoder().decode(bytes)
    const parsed = JSON.parse(text)
    if (typeof parsed === 'string' && parsed !== '') return parsed
    if (parsed && typeof parsed === 'object' && typeof parsed.sessionId === 'string' && parsed.sessionId !== '') {
      return parsed.sessionId
    }
    return null
  } catch {
    return null
  }
}

export function extractSessionRefs(text) {
  if (typeof text !== 'string' || !text.includes('(dsh-session:')) return []
  const refs = []
  SESSION_REF_RE.lastIndex = 0
  let match
  while ((match = SESSION_REF_RE.exec(text)) !== null) {
    const rawLabel = match[1].replace(/\\([\\\]])/g, '$1')
    const payload = match[2]
    const sessionId = decodeSessionRefPayload(payload)
    refs.push({
      start: match.index,
      end: match.index + match[0].length,
      raw: match[0],
      label: rawLabel || sessionId || payload,
      sessionId,
      payload,
    })
  }
  return refs
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractSkillTokens(text, skillNames) {
  if (typeof text !== 'string' || !text.includes('/')) return []
  const known = Array.isArray(skillNames)
    ? [...new Set(skillNames.filter(name => typeof name === 'string' && name.trim() !== '').map(name => name.trim()))]
      .sort((a, b) => b.length - a.length)
    : []
  const pattern = known.length > 0
    ? new RegExp(`/(${known.map(escapeRegExp).join('|')}|[a-zA-Z][a-zA-Z0-9_-]{0,63})`, 'g')
    : STANDALONE_SKILL_RE
  const tokens = []
  pattern.lastIndex = 0
  let match
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    const before = start > 0 ? text[start - 1] : ''
    const after = text.slice(end)
    if (start > 0 && !SKILL_BOUNDARY_BEFORE_RE.test(before)) continue
    if (after.startsWith('/')) continue
    if (!SKILL_BOUNDARY_AFTER_RE.test(after)) continue
    // Avoid mistaking file names like `/foo.txt` for an implicit skill unless explicitly in `skillNames`.
    if (after.startsWith('.') && !known.includes(match[1])) continue
    tokens.push({
      start,
      end,
      raw: match[0],
      name: match[1],
    })
  }
  return tokens
}

function pushTextWithSkills(segments, text, skillNames) {
  if (text === '') return
  const skills = extractSkillTokens(text, skillNames)
  if (skills.length === 0) {
    segments.push({ kind: 'text', text })
    return
  }
  let cursor = 0
  for (const skill of skills) {
    if (skill.start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, skill.start) })
    segments.push({ kind: 'skill', raw: skill.raw, name: skill.name })
    cursor = skill.end
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) })
}

function tokenizeSlice(text, { bots = [], detectFiles = true, secrets = [], time, mentionRefs, skillNames } = {}) {
  if (typeof text !== 'string' || text === '') return []
  const segments = []
  let cursor = 0

  const pushPlainFragment = (chunk, baseOffset) => {
    if (chunk === '') return
    const mentionParts = bots.length > 0
      ? userTextParts(chunk, bots, undefined, time, sliceMentionRefs(mentionRefs, baseOffset, baseOffset + chunk.length))
      : [{ text: chunk }]
    for (const part of mentionParts) {
      if (part.bot) {
        segments.push({ kind: 'mention', bot: part.bot, label: part.label })
        continue
      }
      if (!detectFiles) {
        pushTextWithSkills(segments, part.text, skillNames)
        continue
      }
      const refs = extractUserFileRefs(part.text)
      if (refs.length === 0) {
        pushTextWithSkills(segments, part.text, skillNames)
        continue
      }
      let refCursor = 0
      for (const ref of refs) {
        if (ref.start > refCursor) {
          pushTextWithSkills(segments, part.text.slice(refCursor, ref.start), skillNames)
        }
        segments.push({ kind: 'file', raw: ref.raw, target: ref.target })
        refCursor = ref.end
      }
      if (refCursor < part.text.length) {
        pushTextWithSkills(segments, part.text.slice(refCursor), skillNames)
      }
    }
  }

  const pushNonSecret = (chunk, { afterUrlPassword = false } = {}) => {
    if (chunk === '') return
    let rest = chunk
    if (afterUrlPassword && rest.startsWith('@')) {
      const tail = URL_HOST_TAIL_RE.exec(rest)
      if (tail) {
        segments.push({ kind: 'text', text: tail[0] })
        rest = rest.slice(tail[0].length)
        if (rest === '') return
      }
    }
    const baseOffset = cursor + chunk.length - rest.length
    const sessionRefs = extractSessionRefs(rest)
    if (sessionRefs.length === 0) {
      pushPlainFragment(rest, baseOffset)
      return
    }
    let sCursor = 0
    for (const ref of sessionRefs) {
      if (ref.start > sCursor) {
        pushPlainFragment(rest.slice(sCursor, ref.start), baseOffset + sCursor)
      }
      segments.push({ kind: 'session', raw: ref.raw, label: ref.label, sessionId: ref.sessionId })
      sCursor = ref.end
    }
    if (sCursor < rest.length) {
      pushPlainFragment(rest.slice(sCursor), baseOffset + sCursor)
    }
  }

  let prevKind = null
  for (const span of secrets) {
    if (span.start > cursor) {
      pushNonSecret(text.slice(cursor, span.start), { afterUrlPassword: prevKind === 'url-password' })
    }
    segments.push({ kind: 'secret', span })
    cursor = span.end
    prevKind = span.kind
  }
  if (cursor < text.length) {
    pushNonSecret(text.slice(cursor), { afterUrlPassword: prevKind === 'url-password' })
  }
  return segments
}

/**
 * Splits `text` into ordered non-overlapping segments of kinds:
 * `'text' | 'secret' | 'session' | 'mention' | 'file' | 'skill'`.
 * When `fullText` is provided (e.g. for folded messages), secret detection runs on `fullText`
 * and projects onto `text`, preventing fold cuts from unmasking credentials or changing keys.
 */
export function tokenizeUserText(text, { bots = [], detectFiles = true, fullText = null, time, mentionRefs, skillNames } = {}) {
  if (typeof text !== 'string' || text === '') return []
  const secrets = typeof fullText === 'string' && fullText !== text
    ? projectSecretsToSlice(fullText, text)
    : detectSecrets(text)
  return tokenizeSlice(text, { bots, detectFiles, secrets, time, mentionRefs, skillNames })
}

/**
 * Returns the text that Copy should put on the clipboard: keeps unrevealed credentials
 * masked and copies revealed credentials as raw text.
 */
export function copyableUserText(text, revealedKeys) {
  return maskSecrets(text ?? '', revealedKeys)
}

function SecretSpan({ span, revealed, interactive, onToggle }) {
  const toggleLabel = revealed ? t('Hide secret') : t('Reveal secret')
  const shown = revealed ? span.raw : span.masked
  return h('span', {
    className: `dsb-secret${revealed ? ' is-revealed' : ''}`,
    'data-secret-masked': revealed ? undefined : '',
    'data-secret-kind': span.kind,
  },
  h('span', { className: 'dsb-secret-val' }, shown),
  interactive
    ? h('button', {
      type: 'button',
      className: 'dsb-secret-toggle',
      'aria-pressed': revealed,
      'aria-label': toggleLabel,
      title: toggleLabel,
      onClick: (event) => {
        event.stopPropagation()
        onToggle?.(span.key)
      },
    }, revealed ? h(HideIcon) : h(EyeIcon))
    : null)
}

function renderSegments(segments, {
  interactive,
  revealedSecrets,
  onToggleSecret,
  onOpenBot,
  onOpenSession,
  onOpenSkill,
  onOpenFile,
  onRevealFolder,
  keyPrefix = '',
}) {
  const openSession = onOpenSession ?? onOpenBot
  return segments.map((seg, index) => {
    if (seg.kind === 'secret') {
      const revealed = interactive && revealedSecrets instanceof Set && revealedSecrets.has(seg.span.key)
      return h(SecretSpan, {
        key: `${keyPrefix}s:${seg.span.key}:${index}`,
        span: seg.span,
        revealed,
        interactive,
        onToggle: onToggleSecret,
      })
    }
    if (seg.kind === 'session') {
      const chipLabel = `@${seg.label}`
      if (interactive && typeof openSession === 'function' && seg.sessionId) {
        return h('button', {
          key: `${keyPrefix}sr:${index}`,
          type: 'button',
          className: 'dsb-sref-chip',
          'data-session-ref': seg.sessionId,
          title: seg.label,
          onClick: () => openSession(seg.sessionId),
        }, chipLabel)
      }
      return h('span', {
        key: `${keyPrefix}sr:${index}`,
        className: 'dsb-sref-chip is-static',
        'data-session-ref': seg.sessionId || undefined,
        title: seg.label,
      }, chipLabel)
    }
    if (seg.kind === 'mention') {
      if (!interactive || typeof onOpenBot !== 'function') {
        return h('span', { key: `${keyPrefix}m:${index}`, className: 'bt-umention is-static' },
          h(BotMark, { bot: seg.bot, size: 16 }), seg.label)
      }
      return h('button', {
        key: `${keyPrefix}m:${index}`,
        type: 'button',
        className: 'bt-umention',
        title: `@${seg.bot.name}`,
        onClick: () => onOpenBot(seg.bot.id),
      }, h(BotMark, { bot: seg.bot, size: 16 }), seg.label)
    }
    if (seg.kind === 'file') {
      return h(FileRefChip, {
        key: `${keyPrefix}f:${index}`,
        target: seg.target,
        onOpenFile,
        onRevealFolder,
      })
    }
    if (seg.kind === 'skill') {
      if (interactive && typeof onOpenSkill === 'function') {
        return h('button', {
          key: `${keyPrefix}sk:${index}`,
          type: 'button',
          className: 'dsb-skill-chip',
          'data-skill': seg.name,
          title: seg.raw,
          onClick: () => onOpenSkill(seg.name),
        }, seg.raw)
      }
      return h('span', {
        key: `${keyPrefix}sk:${index}`,
        className: 'dsb-skill-chip is-static',
        'data-skill': seg.name,
        title: seg.raw,
      }, seg.raw)
    }
    return h(Fragment, { key: `${keyPrefix}t:${index}` }, seg.text)
  })
}

function UserQuoteBlock({ lines, renderOpts, interactive }) {
  const [expanded, setExpanded] = useState(false)
  const totalChars = lines.reduce((sum, ln) => sum + ln.text.length, 0)
  const canClamp = lines.length > QUOTE_CLAMP_LINES || totalChars > QUOTE_CLAMP_CHARS
  const clamped = canClamp && !expanded
  return h('blockquote', { className: 'dsb-uquote', 'data-clamped': clamped || undefined },
    h('span', { className: 'dsb-uquote-mark', 'aria-hidden': true }, '“'),
    h('div', { className: 'dsb-uquote-body' },
      h('div', { className: 'dsb-uquote-text' },
        lines.map((ln, idx) => h(Fragment, { key: `ql:${idx}` },
          idx > 0 ? '\n' : null,
          renderSegments(ln.segments, { ...renderOpts, keyPrefix: `ql${idx}:` })))),
      canClamp && interactive
        ? h('button', {
          type: 'button',
          className: 'dsb-uquote-toggle',
          'aria-expanded': expanded,
          onClick: (event) => {
            event.stopPropagation()
            setExpanded(v => !v)
          },
        }, expanded ? t('Collapse') : t('Expand'))
        : null))
}

/**
 * Renders user message text with structured blockquote cards, credential masking,
 * per-secret reveal toggles, session references (`@[label](dsh-session:...)`),
 * Bot @mentions, clickable file/folder references, and `/skill` chips.
 */
export function UserMessageText({
  text,
  fullText = null,
  time,
  mentionRefs,
  skillNames,
  bots = [],
  revealedSecrets = null,
  onToggleSecret,
  onOpenBot,
  onOpenSession,
  onOpenSkill,
  onOpenFile,
  onRevealFolder,
  interactive = true,
  parseQuotes = true,
}) {
  const canOpenFiles = interactive && (typeof onOpenFile === 'function' || typeof onRevealFolder === 'function')
  const raw = text ?? ''
  const blocks = useMemo(() => {
    if (!parseQuotes) {
      if (raw === '') return []
      return [{
        kind: 'flat',
        segments: tokenizeUserText(raw, { bots, detectFiles: canOpenFiles, fullText, time, mentionRefs, skillNames }),
      }]
    }
    const parsed = splitUserMessageBlocks(raw)
    if (parsed.length === 0) return []
    const hasQuotes = parsed.some(b => b.kind === 'quote')
    if (!hasQuotes) {
      return [{
        kind: 'flat',
        segments: tokenizeUserText(raw, { bots, detectFiles: canOpenFiles, fullText, time, mentionRefs, skillNames }),
      }]
    }
    const candidateSource = typeof fullText === 'string' && fullText !== '' ? fullText : raw
    const foundOffset = findSliceBaseOffset(candidateSource, raw)
    const source = foundOffset >= 0 ? candidateSource : raw
    const baseOffset = foundOffset >= 0 ? foundOffset : 0
    const fullSpans = detectSecrets(source)
    return parsed.map((block) => {
      if (block.kind === 'quote') {
        return {
          kind: 'quote',
          lines: block.lines.map((ln) => {
            const secrets = projectSecretsToRange(source, fullSpans, baseOffset + ln.contentStart, baseOffset + ln.contentEnd)
            const refs = sliceMentionRefs(mentionRefs, ln.contentStart, ln.contentEnd)
            return {
              text: ln.text,
              segments: tokenizeSlice(ln.text, { bots, detectFiles: canOpenFiles, secrets, time, mentionRefs: refs, skillNames }),
            }
          }),
        }
      }
      const secrets = projectSecretsToRange(source, fullSpans, baseOffset + block.start, baseOffset + block.end)
      const refs = sliceMentionRefs(mentionRefs, block.start, block.end)
      return {
        kind: 'body',
        segments: tokenizeSlice(block.text, { bots, detectFiles: canOpenFiles, secrets, time, mentionRefs: refs, skillNames }),
      }
    })
  }, [raw, fullText, bots, canOpenFiles, time, mentionRefs, skillNames, parseQuotes])

  const renderOpts = { interactive, revealedSecrets, onToggleSecret, onOpenBot, onOpenSession, onOpenSkill, onOpenFile, onRevealFolder }
  if (blocks.length === 1 && blocks[0].kind === 'flat') {
    return renderSegments(blocks[0].segments, renderOpts)
  }
  return h('div', { className: 'dsb-ublocks' }, blocks.map((block, index) => (
    block.kind === 'quote'
      ? h(UserQuoteBlock, { key: `q:${index}`, lines: block.lines, renderOpts, interactive })
      : h('div', { key: `b:${index}`, className: 'dsb-ubody-part' }, renderSegments(block.segments, { ...renderOpts, keyPrefix: `b${index}:` }))
  )))
}
