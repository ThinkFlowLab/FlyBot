#!/usr/bin/env node
// Release milestone and PR merge-guard gate.
// Zero external dependencies (Node 24 ESM) so CI jobs can run it before npm ci.
//
// Modes:
//   1. Release milestone gate (default):
//      node scripts/check-release-milestone.mjs --version v0.4.2 [--repo Fei-Craft/DS-Bot]
//        [--ignore-pr <num>] [--base-ref origin/main] [--head-ref origin/dev]
//        [--allow-open] [--hotfix] [--daily-train] [--allow-missing-token] [--json]
//   2. PR merge guard (--mode pr-guard):
//      node scripts/check-release-milestone.mjs --mode pr-guard --pr <num> --current-version 0.4.1
//        [--repo Fei-Craft/DS-Bot] [--allow-missing-token] [--json]
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_REPO = 'Fei-Craft/DS-Bot'
export const DEFAULT_API_BASE = 'https://api.github.com'
export const PRODUCT_OK_LABEL = 'needs-product-ok'
export const UI_SLOT_APPROVED_LABEL = 'ui-slot-approved'
export const COMPOSER_SLOT_ALLOWLIST_FILE = 'ds-bot/test/composer-slot-allowlist.json'
export const UI_ARCH_DEBT_FILE = 'ds-bot/test/ui-architecture-debt.json'
export const STYLE_DEBT_FILE = 'ds-bot/test/style-debt.json'
export const UI_GUARD_ENFORCEMENT_FILES = Object.freeze([
  // Guard scripts, shared AST parser/facts, guard tests, and merge-guard
  // workflow. Debt/allowlist JSONs already have dedicated increase-only
  // checks (`composer-slot-allowlist-expansion` / `ui-debt-increase`), so
  // shrinking debt or allowlists stays frictionless while weakening any
  // guard still requires maintainer `ui-slot-approved`.
  'ds-bot/scripts/ui-architecture-guard.mjs',
  'ds-bot/scripts/composer-slot-guard.mjs',
  'ds-bot/scripts/style-debt.mjs',
  'ds-bot/scripts/lib/acorn.mjs',
  'ds-bot/scripts/lib/ast-facts.mjs',
  'ds-bot/test/ui-architecture-guard.test.js',
  'ds-bot/test/composer-slot-guard.test.js',
  'ds-bot/test/style-debt.test.js',
  'app/test/composer-slot-guard.test.mjs',
  'scripts/check-release-milestone.mjs',
  '.github/workflows/pr-merge-guard.yml',
])
export const RELEASE_BLOCKER_LABEL = 'release-blocker'
export const P0_LABEL = 'p0'

function itemHasLabel(item, targetLower) {
  const labels = Array.isArray(item?.labels) ? item.labels : []
  return labels.some((l) => {
    const name = typeof l === 'string' ? l : String(l?.name ?? '')
    return name.trim().toLowerCase() === targetLower
  })
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u
// Whitespace inside one Markdown paragraph: spaces/tabs plus at most one soft line break.
// A blank line (paragraph break) or a stripped-line sentinel never joins two tokens, so the
// positive and negated closing patterns share exactly the same paragraph boundary.
const SOFT_WS1 = '(?:[ \\t]+(?:\\r?\\n[ \\t]*)?|\\r?\\n[ \\t]*)'
const SOFT_WS0 = '(?:[ \\t]*(?:\\r?\\n[ \\t]*)?)'
const CLOSING_KEYWORD_RE = new RegExp(
  `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:${SOFT_WS0}:${SOFT_WS0}|${SOFT_WS1})(?:([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+))?#(\\d+)\\b`,
  'giu',
)

/** Parse a semver string (with optional leading "v"). Returns null when invalid. */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (match === null) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const preRaw = match[4] ?? null
  if (preRaw !== null) {
    const preParts = preRaw.split('.')
    if (preParts.some(part => part === '')) return null
    return {
      major,
      minor,
      patch,
      pre: preParts,
      prerelease: true,
      version: `${String(major)}.${String(minor)}.${String(patch)}-${preRaw}`,
      tag: `v${String(major)}.${String(minor)}.${String(patch)}-${preRaw}`,
    }
  }
  const version = `${String(major)}.${String(minor)}.${String(patch)}`
  return {
    major,
    minor,
    patch,
    pre: null,
    prerelease: false,
    version,
    tag: `v${version}`,
  }
}

/** Standard semver ordering: -1 when a < b, 0 when equal, 1 when a > b. */
export function compareSemver(aRaw, bRaw) {
  const a = typeof aRaw === 'string' ? parseSemver(aRaw) : aRaw
  const b = typeof bRaw === 'string' ? parseSemver(bRaw) : bRaw
  if (a === null || b === null) {
    throw new Error(`Cannot compare non-semver values: ${String(aRaw)} vs ${String(bRaw)}`)
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  if (a.pre === null && b.pre === null) return 0
  if (a.pre === null) return 1
  if (b.pre === null) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i += 1) {
    const left = a.pre[i]
    const right = b.pre[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNum = /^\d+$/u.test(left)
    const rightNum = /^\d+$/u.test(right)
    if (leftNum && rightNum) {
      const diff = BigInt(left) - BigInt(right)
      return diff < 0n ? -1 : 1
    }
    if (leftNum !== rightNum) return leftNum ? -1 : 1
    return left < right ? -1 : 1
  }
  return 0
}

/**
 * Extract issue numbers referenced with GitHub closing keywords (Fixes/Closes/Resolves #N).
 * Cross-repo references (other/repo#N) are ignored unless they match `repo`.
 */
export function extractClosingIssueNumbers(text, repo = DEFAULT_REPO) {
  const numbers = new Set()
  if (typeof text !== 'string' || text === '') return numbers
  const targetRepo = String(repo || '').toLowerCase()
  for (const match of text.matchAll(CLOSING_KEYWORD_RE)) {
    const explicitRepo = match[1] ? match[1].toLowerCase() : null
    if (explicitRepo && targetRepo && explicitRepo !== targetRepo) continue
    const num = Number(match[2])
    if (Number.isSafeInteger(num) && num > 0) numbers.add(num)
  }
  return numbers
}

const REVERT_COMMIT_RE = /^\s*(?:This\s+)?reverts?\s+commit\s+([0-9a-f]{7,40})\b/gimu
const REVERT_PREFIX_RE = /^(?:Revert|Reapply)\s+"/u
const THIS_REVERTS_LINE_RE = /^\s*(?:This\s+)?reverts?\s+commit\s+[^\r\n]*$/iu
const BLOCKQUOTE_LINE_RE = /^\s*>/u
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u
const BLOCKQUOTE_MARKER_RE = /^ {0,3}>/u
const LIST_MARKER_RE = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])(?= |$)/u
const THEMATIC_BREAK_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/u
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/u
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/u
const STRIPPED_LINE_BOUNDARY = '\x1f'
// Placeholder for an inline HTML comment inside one visible paragraph. Negation matching treats
// it as whitespace (`does not <!-- x --> fix #N` renders as one sentence); afterwards it becomes a
// hard boundary so a comment can never join a positive keyword to an issue ref.
const INLINE_COMMENT_GAP = '\x1e'
const NEG_WS1 = '(?:[ \\t\\x1e]+(?:\\r?\\n[ \\t\\x1e]*)?|\\r?\\n[ \\t\\x1e]*)'
const NEG_WS0 = '(?:[ \\t\\x1e]*(?:\\r?\\n[ \\t\\x1e]*)?)'
// HTML code elements (`<pre>` blocks and inline `<code>`) hold examples, never directives.
const HTML_CODE_OPEN_RE = /<(pre|code)(?=[\s>/])[^>]*>/iuy
const BLANK_LINE_GAP_RE = /\n[ \t]*\n/u
const CLOSING_ISSUE_REF = '(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)?#\\d+\\b'
const CLOSING_ADV = `(?:(?:fully|yet|completely|actually|auto|automatically|still)${NEG_WS1})?(?:auto[- ])?`
const ANY_CLOSING_VERB = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)'
const BARE_CLOSING_VERB = '(?:close|fix|resolve)'
const REF_SEP = `(?:${NEG_WS0}:${NEG_WS0}|${NEG_WS1})`
const NEGATED_CLOSING_START =
  `(?:(?:\\b(?:does${NEG_WS1}not|doesn['’]t|do${NEG_WS1}not|don['’]t|did${NEG_WS1}not|didn['’]t|will${NEG_WS1}not|won['’]t|would${NEG_WS1}not|wouldn['’]t|should${NEG_WS1}not|shouldn['’]t|cannot|can['’]t|not|never|neither)${NEG_WS1}${CLOSING_ADV})|(?:暂不|不会|并未|并不|不是|并非|未|不)${NEG_WS0})${ANY_CLOSING_VERB}${REF_SEP}${CLOSING_ISSUE_REF}`
const NEGATED_CLOSING_CONT =
  `(?:(?:(?:,${NEG_WS0}|${NEG_WS1})(?:or|nor)(?:${NEG_WS1}(?:does|do|did|will)(?:${NEG_WS1}it)?)?${NEG_WS1}|${NEG_WS0}\\/${NEG_WS0}|${NEG_WS0}(?:或|或者)${NEG_WS0}|、${NEG_WS0})(?:${CLOSING_ADV}${ANY_CLOSING_VERB}${REF_SEP})?${CLOSING_ISSUE_REF}` +
  `|` +
  `(?:,${NEG_WS0}(?:and${NEG_WS1})?|${NEG_WS1}and${NEG_WS1}|，${NEG_WS0}(?:和|及|以及)?${NEG_WS0}|${NEG_WS0}(?:和|及|以及)${NEG_WS0})(?:${CLOSING_ADV}${BARE_CLOSING_VERB}${REF_SEP})?${CLOSING_ISSUE_REF})`
const NEGATED_CLOSING_RE = new RegExp(`${NEGATED_CLOSING_START}(?:${NEGATED_CLOSING_CONT})*`, 'giu')
// Markdown emphasis / strikethrough delimiter runs. `*` and `~` never occur in issue refs or repo
// slugs; `_` only delimits emphasis when it is not intraword (so `my_org/my_repo#1` survives).
const MARKDOWN_EMPHASIS_RE = /~~|\*+|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu

/** Remove Markdown emphasis delimiters so matching runs on the rendered (visible) words. */
function stripMarkdownEmphasis(text) {
  return String(text).replace(MARKDOWN_EMPHASIS_RE, '')
}

/**
 * Find the `</tag>` closing an HTML code element in `rest`, skipping HTML comments so a
 * `<!-- </pre> -->` inside the element never closes it early. Returns `{ index, length }` or
 * `null` when the element is unclosed (including an unterminated comment).
 */
function findHtmlCodeClose(rest, tag) {
  const closeRe = new RegExp(`<!--|</${tag}\\s*>`, 'giu')
  let m
  while ((m = closeRe.exec(rest)) !== null) {
    if (m[0] !== '<!--') return { index: m.index, length: m[0].length }
    const endIdx = rest.indexOf('-->', m.index + 4)
    if (endIdx === -1) return null
    closeRe.lastIndex = endIdx + 3
  }
  return null
}

function stripInlineCodeAndHtmlComments(text, sentinel = STRIPPED_LINE_BOUNDARY, { commentGap = sentinel, htmlCodeRanges = null } = {}) {
  let out = ''
  let i = 0
  const len = text.length
  while (i < len) {
    if (text.startsWith('<!--', i)) {
      const endIdx = text.indexOf('-->', i + 4)
      if (endIdx !== -1) {
        // A comment opening its own line is an HTML block (it ends the paragraph), and one spanning
        // a blank line cannot sit inside a paragraph; only other comments are inline gaps.
        const lineStart = text.lastIndexOf('\n', i - 1) + 1
        const opensBlock = /^ {0,3}$/u.test(text.slice(lineStart, i))
        const spansParagraphs = BLANK_LINE_GAP_RE.test(text.slice(i, endIdx))
        out += opensBlock || spansParagraphs ? sentinel : commentGap
        i = endIdx + 3
        continue
      }
      // CommonMark HTML comment block without closing `-->` consumes through EOF.
      out += sentinel
      break
    }
    if (text[i] === '<') {
      HTML_CODE_OPEN_RE.lastIndex = i
      const open = HTML_CODE_OPEN_RE.exec(text)
      if (open) {
        const tag = open[1].toLowerCase()
        const rest = text.slice(i + open[0].length)
        const close = findHtmlCodeClose(rest, tag)
        out += sentinel
        if (close) {
          const end = i + open[0].length + close.index + close.length
          htmlCodeRanges?.push([i, end])
          i = end
          continue
        }
        // Unclosed: a `<pre>` HTML block runs to the end of the document, an inline `<code>`
        // element to the end of its paragraph (fail closed either way).
        if (tag === 'pre') {
          htmlCodeRanges?.push([i, len])
          break
        }
        const gap = BLANK_LINE_GAP_RE.exec(rest)
        if (!gap) {
          htmlCodeRanges?.push([i, len])
          break
        }
        htmlCodeRanges?.push([i, i + open[0].length + gap.index])
        i += open[0].length + gap.index
        continue
      }
    }
    if (text[i] === '`') {
      let runEnd = i
      while (runEnd < len && text[runEnd] === '`') runEnd += 1
      const tickLen = runEnd - i
      let j = runEnd
      let closeEnd = -1
      while (j < len) {
        if (text[j] === sentinel) break
        if (text[j] === '\n') {
          let k = j + 1
          while (k < len && (text[k] === ' ' || text[k] === '\t')) k += 1
          if (k < len && text[k] === '\n') break
        }
        if (text[j] === '`') {
          let cEnd = j
          while (cEnd < len && text[cEnd] === '`') cEnd += 1
          if (cEnd - j === tickLen) {
            closeEnd = cEnd
            break
          }
          j = cEnd
          continue
        }
        j += 1
      }
      if (closeEnd !== -1) {
        out += sentinel
        i = closeEnd
        continue
      }
      out += text.slice(i, runEnd)
      i = runEnd
      continue
    }
    out += text[i]
    i += 1
  }
  return out
}

function expandTabs(line) {
  if (!line.includes('\t')) return line
  let out = ''
  for (const ch of line) {
    out += ch === '\t' ? ' '.repeat(4 - (out.length % 4)) : ch
  }
  return out
}

function countLeadingSpaces(s, from = 0) {
  let i = from
  while (i < s.length && s[i] === ' ') i += 1
  return i - from
}

function classifyMarkdownLeaf(rest, canBeSetextUnderline = false) {
  if (rest.trim() === '') return { kind: 'blank' }
  if (countLeadingSpaces(rest) >= 4) return { kind: 'indented' }
  if (canBeSetextUnderline && SETEXT_UNDERLINE_RE.test(rest)) return { kind: 'other' }
  const openMatch = FENCE_OPEN_RE.exec(rest)
  // CommonMark §4.5: backtick fence info strings cannot contain backticks
  // (single-line ```Fixes #1``` is an inline code span, handled in pass 2).
  if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
    return { kind: 'fence', char: openMatch[1][0], len: openMatch[1].length }
  }
  if (THEMATIC_BREAK_RE.test(rest) || ATX_HEADING_RE.test(rest)) return { kind: 'other' }
  return { kind: 'paragraph' }
}

/**
 * Strip CommonMark fenced code blocks (3+ backticks/tildes, matching fence character & >= length,
 * including unclosed fences to the end of their container), 4-space / tab indented code blocks,
 * optional Markdown blockquotes, HTML comments, and exact-length inline code spans.
 *
 * Code blocks are detected relative to their CommonMark container (list items `-`/`*`/`+`/`1.`/`1)`
 * and `>` blockquotes, including nested and lazy-continuation lines), so a fence or indented code
 * block inside a list item (e.g. "- ```text\n  Fixes #481\n  ```") is stripped exactly like a
 * top-level one, and a fence implicitly closes when its container ends.
 */
export function stripMarkdownCode(text, { stripBlockquotes = false, sentinel = STRIPPED_LINE_BOUNDARY } = {}) {
  if (typeof text !== 'string' || text === '') return ''
  const { cleanedLines } = scanMarkdownCodeLines(text, { stripBlockquotes, sentinel })
  return stripInlineCodeAndHtmlComments(cleanedLines.join('\n'), sentinel)
}

/**
 * Per-line mask (aligned with `text.split(/\r?\n/u)`) that is `true` for every line inside a
 * fenced or indented code block or a Markdown blockquote (including lazy continuation lines),
 * using the same CommonMark container rules as `stripMarkdownCode`, plus every line touched by an
 * HTML `<pre>` / `<code>` element (the same regions `stripMarkdownCode` blanks). Lets callers
 * rewrite only visible top-level Markdown lines without touching documentation examples.
 */
export function markdownCodeLineMask(text) {
  if (typeof text !== 'string' || text === '') return []
  const { cleanedLines, masked } = scanMarkdownCodeLines(text, { stripBlockquotes: true, sentinel: STRIPPED_LINE_BOUNDARY })
  const joined = cleanedLines.join('\n')
  const htmlCodeRanges = []
  stripInlineCodeAndHtmlComments(joined, STRIPPED_LINE_BOUNDARY, { htmlCodeRanges })
  if (htmlCodeRanges.length === 0) return masked
  const lineStarts = [0]
  for (let k = 0; k < joined.length; k += 1) {
    if (joined[k] === '\n') lineStarts.push(k + 1)
  }
  const lineOf = (pos) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  for (const [start, end] of htmlCodeRanges) {
    const last = lineOf(Math.max(start, end - 1))
    for (let line = lineOf(start); line <= last; line += 1) masked[line] = true
  }
  return masked
}

function scanMarkdownCodeLines(text, { stripBlockquotes, sentinel }) {
  const lines = text.split(/\r?\n/u)
  const containers = []
  let fence = null
  let paragraphOpen = false
  const cleanedLines = []
  const masked = []
  const keep = (line) => {
    cleanedLines.push(line)
    masked.push(false)
  }
  const strip = () => {
    cleanedLines.push(sentinel)
    masked.push(true)
  }

  for (const rawLine of lines) {
    const line = expandTabs(rawLine)
    let pos = 0
    let matched = 0
    for (; matched < containers.length; matched += 1) {
      const container = containers[matched]
      if (container.type === 'quote') {
        const quoteMatch = BLOCKQUOTE_MARKER_RE.exec(line.slice(pos))
        if (!quoteMatch) break
        pos += quoteMatch[0].length
        if (line[pos] === ' ') pos += 1
      } else if (line.slice(pos).trim() === '') {
        // CommonMark §5.2: a list item can begin with at most one blank line.
        if (container.empty) break
      } else {
        if (countLeadingSpaces(line, pos) < container.indent) break
        pos += container.indent
        container.empty = false
      }
    }

    if (fence !== null) {
      if (matched >= fence.depth) {
        const closeMatch = FENCE_CLOSE_RE.exec(line.slice(pos))
        if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
          fence = null
        }
        strip()
        continue
      }
      // The fence's container ended (code lines are never lazy continuations), closing the fence.
      fence = null
      paragraphOpen = false
    }

    const unmatched = containers.splice(matched)
    let opened = 0
    while (countLeadingSpaces(line, pos) < 4) {
      const rest = line.slice(pos)
      const quoteMatch = BLOCKQUOTE_MARKER_RE.exec(rest)
      if (quoteMatch) {
        pos += quoteMatch[0].length
        if (line[pos] === ' ') pos += 1
        containers.push({ type: 'quote' })
        opened += 1
        continue
      }
      if (THEMATIC_BREAK_RE.test(rest)) break
      const interruptsParagraph = opened === 0 && unmatched.length === 0 && paragraphOpen
      // A `-` setext underline directly under an open paragraph is a heading, not a list item.
      if (interruptsParagraph && SETEXT_UNDERLINE_RE.test(rest)) break
      const listMatch = LIST_MARKER_RE.exec(rest)
      if (!listMatch) break
      const markerEnd = listMatch[0].length
      const after = rest.slice(markerEnd)
      const gap = countLeadingSpaces(after)
      const empty = after.trim() === ''
      // CommonMark §5.2: an empty item or an ordered item not starting at 1 cannot interrupt a paragraph.
      if (interruptsParagraph && (empty || (listMatch[1] !== undefined && Number(listMatch[1]) !== 1))) break
      const indent = empty || gap >= 5 ? markerEnd + 1 : markerEnd + gap
      containers.push({ type: 'item', indent, empty })
      pos = Math.min(pos + indent, line.length)
      opened += 1
    }

    const continuesParagraph = paragraphOpen && opened === 0
    const leaf = classifyMarkdownLeaf(line.slice(pos), continuesParagraph && unmatched.length === 0)
    if (unmatched.length > 0 && continuesParagraph && (leaf.kind === 'paragraph' || leaf.kind === 'indented')) {
      // Lazy paragraph continuation keeps every unmatched container open.
      containers.push(...unmatched)
    }
    // Decide quote membership only after lazy containers are restored: a lazy continuation line
    // without its own `>` marker still belongs to the blockquote paragraph (CommonMark §5.1).
    const inQuote = containers.some((c) => c.type === 'quote')
    // An indented line only continues an open paragraph; otherwise it is an indented code block.
    const nextParagraphOpen = leaf.kind === 'paragraph' || (leaf.kind === 'indented' && continuesParagraph)

    if (leaf.kind === 'blank') {
      paragraphOpen = false
      keep(rawLine)
      continue
    }
    if (stripBlockquotes && inQuote) {
      paragraphOpen = nextParagraphOpen
      strip()
      continue
    }
    if (leaf.kind === 'fence') {
      fence = { char: leaf.char, len: leaf.len, depth: containers.length }
      paragraphOpen = false
      strip()
      continue
    }
    paragraphOpen = nextParagraphOpen
    if (leaf.kind === 'indented') {
      // Fail closed: indented lines are stripped even when CommonMark would treat them as a
      // paragraph continuation, so code can never leak a closing keyword.
      strip()
      continue
    }
    keep(rawLine)
  }

  return { cleanedLines, masked }
}

function readGitCommitSubject(refSha, cwd = process.cwd(), cache = null) {
  if (!refSha || !/^[0-9a-f]{7,40}$/iu.test(refSha)) return ''
  const key = refSha.toLowerCase()
  if (cache?.has(key)) return cache.get(key)
  const subjectRes = spawnSync('git', ['show', '-s', '--format=%s', key], {
    cwd,
    encoding: 'utf8',
  })
  const subject = subjectRes.status === 0 ? (subjectRes.stdout || '').trim() : ''
  cache?.set(key, subject)
  return subject
}

/**
 * Strip the leading quoted original-subject span from a Git-generated `Revert "..."` /
 * `Reapply "..."` subject line (including nested reverts, subjects containing unescaped
 * literal double quotes, bulleted squash lines, and edited subjects with trailing
 * explanations), while preserving any author-written text outside the quoted span
 * (e.g. a trailing `Fixes #N` explanation or commit body).
 */
function stripRevertSubjectSpan(line, targetSubjects = []) {
  let cursor = line.replace(/^\s*(?:[-*]\s+)?/u, '')
  let openQuotes = 0
  while (true) {
    const match = REVERT_PREFIX_RE.exec(cursor)
    if (!match) break
    cursor = cursor.slice(match[0].length)
    openQuotes += 1
  }
  if (openQuotes === 0) return line

  // 1. When we know the reverted commit's verified original subject from git history,
  // match and consume it literally so unescaped inner double quotes (e.g. `fix: handle
  // "Ready" label (Fixes #201)`) never truncate the quoted span early, even if the
  // author also wrote quotes in a trailing explanation.
  if (targetSubjects.length > 0) {
    const sorted = [...targetSubjects].filter(Boolean).sort((a, b) => b.length - a.length)
    for (const subject of sorted) {
      let strippedSubject = subject
      let remainingQuotes = openQuotes
      while (remainingQuotes > 1) {
        const inner = REVERT_PREFIX_RE.exec(strippedSubject)
        if (!inner) break
        strippedSubject = strippedSubject.slice(inner[0].length)
        remainingQuotes -= 1
      }
      const closing = '"'.repeat(remainingQuotes)
      if (cursor.startsWith(strippedSubject + closing)) {
        const remainder = cursor.slice(strippedSubject.length + closing.length)
        if (/^(?:\s*\(#\d+\))?[^\S\r\n]*$/u.test(remainder)) return ''
        return remainder
      }
    }
  }

  // 2. Fail-closed fallback when no verified target subject is available (e.g. PR titles
  // without a known target SHA): consume through the rightmost `"` on the line so inner
  // quotes inside the reverted subject can never be mistaken for the closing quote and
  // leak a reverted `Fixes #N`. Author-written closing keywords in the body or after the
  // last quote are still preserved.
  const lastQuote = cursor.lastIndexOf('"')
  if (lastQuote === -1) return ''
  const remainder = cursor.slice(lastQuote + 1)
  if (/^(?:\s*\(#\d+\))?[^\S\r\n]*$/u.test(remainder)) return ''
  return remainder
}

/**
 * Strip auto-generated `Revert "<original subject>"` / `Reapply "<original subject>"` spans
 * (including edited subjects with trailing explanations, GitHub squash PR suffixes ` (#N)`,
 * bulleted squash lists, and merge-commit PR title lines), `This reverts commit <sha>.`
 * lines, and Markdown `>` blockquote lines so quoted original subjects or PR descriptions
 * never leak reverted closing keywords while author-written `Fixes #N` outside the quoted
 * span or in commit bodies still count.
 *
 * Stripped lines are replaced with a non-whitespace boundary sentinel (`\x1f`) rather than
 * deleted so surrounding lines (e.g. `## Follow-up fix` above a blockquote and `#123` below)
 * can never be joined across a removed line into a spurious closing directive.
 */
function stripRevertBoilerplate(body, targetSubjects = []) {
  return sanitizeClosingText(body, targetSubjects)
}

/**
 * Strip Markdown code blocks (fenced, unclosed fenced, long fenced, 4-space/tab indented),
 * inline code spans, HTML comments, Markdown blockquotes, negated closing phrases
 * (`does not close #N`, `暂不 close #N`), `This reverts commit` / `Reverts commit` trailers,
 * and auto-generated `Revert "..."` / `Reapply "..."` quoted spans before extracting closing
 * keywords.
 */
export function sanitizeClosingText(text, targetSubjects = []) {
  if (typeof text !== 'string' || text === '') return ''
  const normalizedTargets = targetSubjects.length > 0
    ? [...new Set(targetSubjects.flatMap((s) => {
      if (!s) return []
      const stripped = stripInlineCodeAndHtmlComments(String(s))
      return [String(s), stripped, stripMarkdownEmphasis(String(s)), stripMarkdownEmphasis(stripped)]
    }))]
    : []
  const { cleanedLines } = scanMarkdownCodeLines(text, { stripBlockquotes: true, sentinel: STRIPPED_LINE_BOUNDARY })
  const codeStripped = stripInlineCodeAndHtmlComments(cleanedLines.join('\n'), STRIPPED_LINE_BOUNDARY, {
    commentGap: INLINE_COMMENT_GAP,
  })
  // Match negations and closing directives against the visible text: `does **not** fix #N`
  // renders as "does not fix #N", so emphasis markers and inline comments must never split a
  // negated phrase.
  const visible = stripMarkdownEmphasis(codeStripped)
  const negatedStripped = visible.replace(
    NEGATED_CLOSING_RE,
    // Keep the line structure intact when a negated phrase spans a soft line break.
    (match) => match.split('\n').map(() => STRIPPED_LINE_BOUNDARY).join('\n'),
  ).replaceAll(INLINE_COMMENT_GAP, STRIPPED_LINE_BOUNDARY)
  return negatedStripped
    .split(/\r?\n/u)
    .map((line) => {
      if (THIS_REVERTS_LINE_RE.test(line) || BLOCKQUOTE_LINE_RE.test(line)) {
        return STRIPPED_LINE_BOUNDARY
      }
      const cleaned = stripRevertSubjectSpan(line, normalizedTargets)
      return cleaned.trim() === '' ? STRIPPED_LINE_BOUNDARY : cleaned
    })
    .join('\n')
}

export function extractEffectiveClosingIssueNumbers(text, repo = DEFAULT_REPO, targetSubjects = []) {
  return extractClosingIssueNumbers(sanitizeClosingText(text, targetSubjects), repo)
}

/**
 * Inspect `baseRef..headRef` chronologically (`git log --reverse`) to collect effective closing
 * issue numbers and effective reverted commit SHAs (respecting revert and re-revert chains).
 * Never throws when git history or refs are unavailable.
 */
export function collectGitRangeState({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  cwd = process.cwd(),
} = {}) {
  const empty = { closingIssues: new Set(), revertedShas: new Set() }
  if (!headRef || !baseRef) return empty
  // --topo-order guarantees parents are listed before their children once reversed, so a
  // revert is always processed strictly after its target even across skewed committer clocks
  // (the default date order can emit a parent after its child inside merge topologies).
  const res = spawnSync('git', ['log', '--reverse', '--topo-order', '--format=%H%x1f%B%x1e', `${baseRef}..${headRef}`], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (res.status !== 0 || !res.stdout) return empty

  const commits = []
  const bySha = new Map()
  const externalReverts = new Map()

  const findCommit = (refSha) => {
    const exact = bySha.get(refSha)
    if (exact) return exact
    let matched = null
    for (const c of commits) {
      if (c.sha.startsWith(refSha)) {
        if (matched !== null) return null
        matched = c
      }
    }
    return matched
  }

  for (const record of res.stdout.split('\x1e')) {
    if (!record) continue
    const sep = record.indexOf('\x1f')
    if (sep <= 0) continue
    const sha = record.slice(0, sep).trim().toLowerCase()
    const body = record.slice(sep + 1)
    if (!/^[0-9a-f]{7,40}$/u.test(sha)) continue
    const revertedTargets = []
    for (const match of body.matchAll(REVERT_COMMIT_RE)) {
      revertedTargets.push(match[1].toLowerCase())
    }
    const entry = {
      sha,
      subject: body.split(/\r?\n/u, 1)[0] || '',
      body,
      revertedTargets,
      active: true,
      reverters: [],
    }
    const seenTargets = new Set()
    for (const refSha of revertedTargets) {
      if (sha.startsWith(refSha)) continue
      const target = findCommit(refSha)
      const key = target ? target.sha : refSha
      if (seenTargets.has(key)) continue
      seenTargets.add(key)
      if (target) {
        target.reverters.push(entry)
      } else {
        if (!externalReverts.has(key)) externalReverts.set(key, [])
        externalReverts.get(key).push(entry)
      }
    }
    commits.push(entry)
    bySha.set(sha, entry)
  }

  // Effective-revert graph (no parity toggles): a commit stays reverted while any effective
  // revert points at it; a revert stops counting once it is effectively reverted itself.
  for (let idx = commits.length - 1; idx >= 0; idx -= 1) {
    commits[idx].active = !commits[idx].reverters.some((r) => r.active)
  }

  const externalSubjectCache = new Map()

  const closingIssues = new Set()
  const revertedShas = new Set()
  for (const c of commits) {
    if (!c.active) {
      revertedShas.add(c.sha)
    } else {
      // Strip auto-quoted Revert/Reapply subject lines (including GitHub squash/merge
      // revert PR titles), `This reverts commit` trailers, and Markdown quote lines
      // while keeping author-written closing keywords in commit bodies intact.
      const targetSubjects = []
      for (const refSha of c.revertedTargets) {
        const target = findCommit(refSha)
        const subject = target?.subject || readGitCommitSubject(refSha, cwd, externalSubjectCache)
        if (subject) targetSubjects.push(subject)
      }
      const text = stripRevertBoilerplate(c.body, targetSubjects)
      for (const num of extractClosingIssueNumbers(text, repo)) {
        closingIssues.add(num)
      }
    }
  }
  for (const [sha, reverters] of externalReverts.entries()) {
    if (reverters.some((r) => r.active)) revertedShas.add(sha)
  }
  return { closingIssues, revertedShas }
}

/**
 * Collect effective issue numbers closed by commits in `baseRef..headRef` in a local git checkout
 * (excluding commits reverted later in the same range).
 * Never throws when git history or refs are unavailable (returns an empty Set).
 */
export function collectClosingIssuesFromGit({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  cwd = process.cwd(),
} = {}) {
  return collectGitRangeState({ baseRef, headRef, repo, cwd }).closingIssues
}

/**
 * Find the GitHub Milestone matching `targetVersion` (prefers exact "vX.Y.Z", accepts "X.Y.Z").
 */
export function findMilestoneForVersion(milestones, targetVersion) {
  const parsed = parseSemver(targetVersion)
  if (parsed === null || !Array.isArray(milestones)) return null
  const exactTag = milestones.find(m => typeof m?.title === 'string' && m.title.trim() === parsed.tag)
  if (exactTag) return exactTag
  const bare = milestones.find(m => typeof m?.title === 'string' && m.title.trim() === parsed.version)
  return bare ?? null
}

/**
 * Pure evaluation of whether a release version passes the Milestone zero-open gate.
 * Open issues already fixed in `dev` (included in `resolvedIssueNumbers`, waiting for merge to
 * default branch `main` to auto-close) are listed as pending auto-close and do not block release.
 * Unmerged open PRs (except `ignorePrNumber`) always block release.
 */
export function evaluateReleaseMilestone({
  targetVersion,
  milestones = [],
  openItems = null,
  releaseBlockerItems = null,
  ignorePrNumber = null,
  resolvedIssueNumbers = [],
  allowOpen = false,
  hotfix = false,
  dailyTrain = false,
  skipPrerelease = true,
}) {
  const parsed = parseSemver(targetVersion)
  if (parsed === null) {
    return {
      ok: false,
      skipped: false,
      reason: 'invalid-version',
      message: `Invalid target release version "${String(targetVersion)}"; expected semver like v0.4.2.`,
      blockingItems: [],
      resolvedPendingMain: [],
      milestone: null,
    }
  }

  if (skipPrerelease && parsed.prerelease) {
    return {
      ok: true,
      skipped: true,
      reason: 'prerelease',
      message: `Skipping milestone gate for prerelease ${parsed.tag}.`,
      blockingItems: [],
      resolvedPendingMain: [],
      milestone: null,
    }
  }

  const milestone = findMilestoneForVersion(milestones, parsed.tag)

  if (hotfix) {
    return {
      ok: true,
      skipped: true,
      reason: 'hotfix',
      message: milestone
        ? `Hotfix mode: skipping strict milestone gate for ${parsed.tag} (milestone #${String(milestone.number)} currently has ${String(milestone.open_issues ?? 0)} open item(s)).`
        : `Hotfix mode: skipping strict milestone gate for ${parsed.tag} (no milestone required for hotfix).`,
      blockingItems: [],
      resolvedPendingMain: [],
      milestone,
    }
  }

  const ignoreNum = Number.isSafeInteger(ignorePrNumber) && ignorePrNumber > 0 ? ignorePrNumber : null
  const resolvedSet = new Set(
    [...(resolvedIssueNumbers || [])].map(Number).filter(n => Number.isSafeInteger(n) && n > 0),
  )

  const formatList = (list) => list.map(item => (
    item.number > 0
      ? `  - [${item.type}] #${String(item.number)} ${item.title}${item.url ? ` (${item.url})` : ''}`
      : `  - ${item.title}`
  )).join('\n')

  if (dailyTrain) {
    const blockingByNumber = new Map()
    const resolvedByNumber = new Map()

    const inspectCandidate = (item, requireBlockerLabel) => {
      if (!item || item.state === 'closed') return
      const num = Number(item.number)
      if (!Number.isSafeInteger(num) || num <= 0) return
      const isPr = Boolean(item.pull_request)
      if (ignoreNum !== null && num === ignoreNum && isPr) return

      const entry = {
        number: num,
        title: String(item.title || '').trim(),
        type: isPr ? 'PR' : 'Issue',
        url: String(item.html_url || ''),
      }

      if (!isPr && resolvedSet.has(num)) {
        resolvedByNumber.set(num, entry)
        return
      }

      const isBlocker = !requireBlockerLabel
        || itemHasLabel(item, RELEASE_BLOCKER_LABEL)
        || itemHasLabel(item, P0_LABEL)
      if (isBlocker) {
        blockingByNumber.set(num, entry)
      }
    }

    if (Array.isArray(releaseBlockerItems)) {
      for (const item of releaseBlockerItems) inspectCandidate(item, false)
    }
    if (Array.isArray(openItems)) {
      for (const item of openItems) inspectCandidate(item, true)
    }

    const blockingItems = [...blockingByNumber.values()].sort((a, b) => a.number - b.number)
    const resolvedPendingMain = [...resolvedByNumber.values()].sort((a, b) => a.number - b.number)

    if (blockingItems.length > 0) {
      const detail = `\n${formatList(blockingItems)}`
      const resolvedNote = resolvedPendingMain.length > 0
        ? `\nAlready fixed in release branch (pending auto-close on merge to main):\n${formatList(resolvedPendingMain)}`
        : ''
      if (allowOpen) {
        return {
          ok: true,
          skipped: false,
          allowedOpen: true,
          reason: 'release-blockers-allowed',
          message: `Warning (--allow-open): Daily release train ${parsed.tag} has ${String(blockingItems.length)} blocking issue/PR(s):${detail}${resolvedNote}`,
          blockingItems,
          resolvedPendingMain,
          milestone,
        }
      }
      return {
        ok: false,
        skipped: false,
        reason: 'release-blockers-remaining',
        message: `Daily release train ${parsed.tag} is blocked by ${String(blockingItems.length)} open release-blocker/P0 item(s):${detail}${resolvedNote}`,
        blockingItems,
        resolvedPendingMain,
        milestone,
      }
    }

    const resolvedSuffix = resolvedPendingMain.length > 0
      ? `\nResolved in release branch (will auto-close on merge to main):\n${formatList(resolvedPendingMain)}`
      : ''
    return {
      ok: true,
      skipped: false,
      reason: 'daily-train-clean',
      message: `Daily release train ${parsed.tag} passed (0 release-blocker/P0 items, ${String(resolvedPendingMain.length)} fixed pending merge to main).${resolvedSuffix}`,
      blockingItems: [],
      resolvedPendingMain,
      milestone,
    }
  }

  if (milestone === null) {
    if (allowOpen) {
      return {
        ok: true,
        skipped: false,
        allowedOpen: true,
        reason: 'milestone-not-found-allowed',
        message: `Warning (--allow-open): GitHub Milestone "${parsed.tag}" does not exist.`,
        blockingItems: [],
        resolvedPendingMain: [],
        milestone: null,
      }
    }
    return {
      ok: false,
      skipped: false,
      reason: 'milestone-not-found',
      message: `GitHub Milestone "${parsed.tag}" was not found. Create Milestone "${parsed.tag}" and close all planned issues/PRs before releasing.`,
      blockingItems: [],
      resolvedPendingMain: [],
      milestone: null,
    }
  }

  const reportedOpenCount = Number(milestone.open_issues ?? 0)

  let blockingItems = []
  const resolvedPendingMain = []
  let ignoredSelfPrCount = 0

  if (Array.isArray(openItems)) {
    for (const item of openItems) {
      if (!item || item.state === 'closed') continue
      const num = Number(item.number)
      const isPr = Boolean(item.pull_request)
      if (ignoreNum !== null && num === ignoreNum && isPr) {
        ignoredSelfPrCount += 1
        continue
      }
      const entry = {
        number: num,
        title: String(item.title || '').trim(),
        type: isPr ? 'PR' : 'Issue',
        url: String(item.html_url || ''),
      }
      // Only non-PR issues that already have a closing commit/PR in this release branch are exempted.
      if (!isPr && resolvedSet.has(num)) {
        resolvedPendingMain.push(entry)
        continue
      }
      blockingItems.push(entry)
    }
    blockingItems.sort((a, b) => a.number - b.number)
    resolvedPendingMain.sort((a, b) => a.number - b.number)
  } else if (reportedOpenCount > 0) {
    // Fail-closed when open_issues > 0 and caller did not supply the itemized list.
    blockingItems = Array.from({ length: reportedOpenCount }, (_, idx) => ({
      number: 0,
      title: `Unresolved open item #${String(idx + 1)} (item list unavailable)`,
      type: 'Item',
      url: '',
    }))
  }

  const accountedExemptions = ignoredSelfPrCount + resolvedPendingMain.length
  const expectedMinBlocking = Math.max(0, reportedOpenCount - accountedExemptions)
  const effectiveCount = Math.max(blockingItems.length, expectedMinBlocking)

  if (effectiveCount > 0) {
    const detail = blockingItems.length > 0 ? `\n${formatList(blockingItems)}` : ''
    const resolvedNote = resolvedPendingMain.length > 0
      ? `\nAlready fixed in release branch (pending auto-close on merge to main):\n${formatList(resolvedPendingMain)}`
      : ''
    if (allowOpen) {
      return {
        ok: true,
        skipped: false,
        allowedOpen: true,
        reason: 'open-items-allowed',
        message: `Warning (--allow-open): Milestone "${milestone.title}" still has ${String(effectiveCount)} open item(s):${detail}${resolvedNote}`,
        blockingItems,
        resolvedPendingMain,
        milestone,
      }
    }
    return {
      ok: false,
      skipped: false,
      reason: 'open-items-remaining',
      message: `Milestone "${milestone.title}" still has ${String(effectiveCount)} open item(s); close or move them before releasing ${parsed.tag}:${detail}${resolvedNote}`,
      blockingItems,
      resolvedPendingMain,
      milestone,
    }
  }

  const resolvedSuffix = resolvedPendingMain.length > 0
    ? `\nResolved in release branch (will auto-close on merge to main):\n${formatList(resolvedPendingMain)}`
    : ''

  return {
    ok: true,
    skipped: false,
    reason: 'milestone-clean',
    message: `Milestone "${milestone.title}" passed (0 blocking open items, ${String(resolvedPendingMain.length)} fixed pending merge to main, ${String(milestone.closed_issues ?? 0)} closed).${resolvedSuffix}`,
    blockingItems: [],
    resolvedPendingMain,
    milestone,
  }
}

/**
 * Determine the active target release Milestone for `dev`:
 * the lowest open stable semver milestone strictly greater than `currentVersion`.
 */
export function resolveActiveDevMilestone(currentVersion, milestones = []) {
  const current = parseSemver(currentVersion)
  if (current === null || !Array.isArray(milestones)) return null
  const candidates = []
  for (const m of milestones) {
    if (!m || m.state !== 'open') continue
    const parsed = parseSemver(m.title)
    if (parsed === null || parsed.prerelease) continue
    if (compareSemver(parsed, current) > 0) {
      candidates.push({ milestone: m, parsed })
    }
  }
  candidates.sort((a, b) => compareSemver(a.parsed, b.parsed))
  return candidates[0] ?? null
}

function normalizeAllowedCounts(entry, { allowArray = false } = {}) {
  if (Array.isArray(entry)) {
    if (!allowArray) return { map: {}, invalid: true }
    const map = {}
    for (const slot of entry) map[String(slot)] = 1
    return { map, invalid: false }
  }
  if (entry && typeof entry === 'object') return { map: entry, invalid: false }
  return { map: {}, invalid: entry !== undefined }
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Extract normalized touched paths from PR file records, capturing both `filename`
 * and `previous_filename` so renames of protected guard files cannot hide.
 */
export function collectPrTouchedPaths(prFiles = []) {
  const paths = new Set()
  for (const entry of prFiles ?? []) {
    if (typeof entry === 'string') {
      if (entry) paths.add(entry.replaceAll('\\', '/'))
      continue
    }
    if (entry?.filename) paths.add(String(entry.filename).replaceAll('\\', '/'))
    if (entry?.previous_filename) paths.add(String(entry.previous_filename).replaceAll('\\', '/'))
  }
  return [...paths]
}

/**
 * Evaluate whether a PR expands the closed composer-slot allowlist, increases UI architecture debt,
 * or modifies/deletes/renames any UI-guard enforcement file.
 *
 * Shrinking allowlists / lowering debt is always allowed. Any expansion, read error, truncated
 * PR file list (>3000 files), or modification to enforcement files fails closed unless the PR
 * explicitly carries the maintainer `ui-slot-approved` label (and read/truncation errors fail
 * closed regardless of label).
 */
export function evaluateUiGuardChanges({
  changedFiles = [],
  truncatedFileList = false,
  baseAllowlist = null,
  baseAllowlistError = false,
  headAllowlist = null,
  allowlistTouched = false,
  baseDebt = null,
  baseDebtError = false,
  headDebt = null,
  debtTouched = false,
  baseStyleDebt = null,
  baseStyleDebtError = false,
  headStyleDebt = null,
  styleDebtTouched = false,
  uiSlotApprovedVerified = null,
  labels = [],
} = {}) {
  const normalizedLabels = labels.map(l => (typeof l === 'string' ? l : String(l?.name ?? ''))).filter(Boolean)
  const hasUiSlotLabel = normalizedLabels.some(name => name.toLowerCase() === UI_SLOT_APPROVED_LABEL)
  // When the workflow verifies label actor permissions (`uiSlotApprovedVerified` is boolean),
  // only an admin/maintain/owner actor can satisfy `ui-slot-approved`.
  const hasUiSlotApproved = hasUiSlotLabel && uiSlotApprovedVerified !== false
  const files = new Set(collectPrTouchedPaths(changedFiles))
  const reasons = []
  const expandedSlots = []
  const increasedDebt = []
  const increasedStyleDebt = []

  if (truncatedFileList) {
    reasons.push({
      code: 'ui-guard-file-list-truncated',
      message: 'PR file list was truncated by the GitHub API (>= 3000 files); split the PR so UI guard paths can be verified completely.',
    })
  }

  if (allowlistTouched) {
    if (baseAllowlistError) {
      reasons.push({
        code: 'ui-guard-read-error',
        message: `Failed to read base ${COMPOSER_SLOT_ALLOWLIST_FILE}; refusing fail-open merge.`,
      })
    } else if (
      !headAllowlist
      || typeof headAllowlist !== 'object'
      || Array.isArray(headAllowlist)
      || !headAllowlist.allowed
      || typeof headAllowlist.allowed !== 'object'
      || Array.isArray(headAllowlist.allowed)
    ) {
      reasons.push({
        code: 'ui-slot-allowlist-expansion',
        message: `${COMPOSER_SLOT_ALLOWLIST_FILE} was deleted or has an invalid schema; restore a valid allowlist.`,
      })
    } else {
      const baseAllowed = baseAllowlist?.allowed ?? {}
      const headAllowed = headAllowlist.allowed
      let invalidCount = false
      for (const [surface, headEntry] of Object.entries(headAllowed)) {
        const baseNorm = normalizeAllowedCounts(baseAllowed[surface], { allowArray: true })
        const headNorm = normalizeAllowedCounts(headEntry, { allowArray: false })
        if (headNorm.invalid) {
          invalidCount = true
          expandedSlots.push(`${surface}:<invalid-schema>`)
          continue
        }
        for (const [slot, count] of Object.entries(headNorm.map)) {
          const prev = Number(baseNorm.map[slot] ?? 0)
          if (!isNonNegativeInt(count)) {
            invalidCount = true
            expandedSlots.push(`${surface}:${slot} (<invalid:${String(count)}>)`)
          } else if (count > prev) {
            expandedSlots.push(`${surface}:${slot} (${prev}->${count})`)
          }
        }
      }
      const baseLegacy = baseAllowlist?.forbiddenLegacy ?? {}
      const headLegacy = headAllowlist.forbiddenLegacy ?? {}
      if (headLegacy !== null && (typeof headLegacy !== 'object' || Array.isArray(headLegacy))) {
        invalidCount = true
        expandedSlots.push('forbiddenLegacy:<invalid-schema>')
      } else {
        for (const [surface, headMap] of Object.entries(headLegacy ?? {})) {
          if (!headMap || typeof headMap !== 'object' || Array.isArray(headMap)) {
            invalidCount = true
            expandedSlots.push(`forbiddenLegacy:${surface}:<invalid-schema>`)
            continue
          }
          const baseMap = baseLegacy[surface] ?? {}
          for (const [slot, count] of Object.entries(headMap)) {
            const prev = Number(baseMap[slot] ?? 0)
            if (!isNonNegativeInt(count)) {
              invalidCount = true
              expandedSlots.push(`forbiddenLegacy:${surface}:${slot} (<invalid:${String(count)}>)`)
            } else if (count > prev) {
              expandedSlots.push(`forbiddenLegacy:${surface}:${slot} (${prev}->${count})`)
            }
          }
        }
      }
      if (invalidCount) {
        reasons.push({
          code: 'ui-slot-allowlist-expansion',
          message: `${COMPOSER_SLOT_ALLOWLIST_FILE} contains non-integer or invalid counts (${expandedSlots.join(', ')}); fix the schema before merging.`,
        })
      } else if (expandedSlots.length > 0 && !hasUiSlotApproved) {
        reasons.push({
          code: 'ui-slot-allowlist-expansion',
          message: `PR expands composer-slot allowlist (${expandedSlots.join(', ')}). Persistent status belongs in DynamicIsland; adding a composer-adjacent slot requires maintainer-verified "${UI_SLOT_APPROVED_LABEL}" label.`,
        })
      }
    }
  }

  const checkDebtBaseline = ({ touched, baseErr, baseObj, headObj, filePath, code, label, bucket }) => {
    if (!touched) return
    if (baseErr) {
      reasons.push({
        code: 'ui-guard-read-error',
        message: `Failed to read base ${filePath}; refusing fail-open merge.`,
      })
    } else if (!headObj || typeof headObj !== 'object' || Array.isArray(headObj)) {
      reasons.push({
        code,
        message: `${filePath} was deleted or is invalid JSON; restore a valid debt baseline.`,
      })
    } else {
      let invalidCount = false
      for (const [kind, headFiles] of Object.entries(headObj)) {
        if (!headFiles || typeof headFiles !== 'object' || Array.isArray(headFiles)) {
          invalidCount = true
          bucket.push(`${kind}:<invalid-schema>`)
          continue
        }
        const baseFiles = baseObj?.[kind] ?? {}
        for (const [file, headValues] of Object.entries(headFiles)) {
          if (!headValues || typeof headValues !== 'object' || Array.isArray(headValues)) {
            invalidCount = true
            bucket.push(`${kind}:${file}:<invalid-schema>`)
            continue
          }
          const baseValues = baseFiles[file] ?? {}
          for (const [value, count] of Object.entries(headValues)) {
            const prev = Number(baseValues[value] ?? 0)
            if (!isNonNegativeInt(count)) {
              invalidCount = true
              bucket.push(`${kind}:${file}:${value} (<invalid:${String(count)}>)`)
            } else if (count > prev) {
              bucket.push(`${kind}:${file}:${value} (${prev}->${count})`)
            }
          }
        }
      }
      if (invalidCount) {
        reasons.push({
          code,
          message: `${filePath} contains non-integer or invalid counts (${bucket.join(', ')}); fix the schema before merging.`,
        })
      } else if (bucket.length > 0 && !hasUiSlotApproved) {
        reasons.push({
          code,
          message: `PR increases ${label} (${bucket.join(', ')}). Use canonical tokens/carriers instead of raising ${filePath} (requires maintainer-verified "${UI_SLOT_APPROVED_LABEL}" if intentional).`,
        })
      }
    }
  }

  checkDebtBaseline({
    touched: debtTouched,
    baseErr: baseDebtError,
    baseObj: baseDebt,
    headObj: headDebt,
    filePath: UI_ARCH_DEBT_FILE,
    code: 'ui-debt-increase',
    label: 'UI architecture debt',
    bucket: increasedDebt,
  })
  checkDebtBaseline({
    touched: styleDebtTouched || files.has(STYLE_DEBT_FILE),
    baseErr: baseStyleDebtError,
    baseObj: baseStyleDebt,
    headObj: headStyleDebt,
    filePath: STYLE_DEBT_FILE,
    code: 'style-debt-increase',
    label: 'style debt',
    bucket: increasedStyleDebt,
  })

  const touchedEnforcement = UI_GUARD_ENFORCEMENT_FILES.filter(f => files.has(f))
  if (touchedEnforcement.length > 0 && !hasUiSlotApproved) {
    reasons.push({
      code: 'ui-guard-enforcement-modified',
      message: `PR modifies UI guard enforcement files (${touchedEnforcement.join(', ')}) and requires maintainer-verified "${UI_SLOT_APPROVED_LABEL}" label.`,
    })
  }

  return {
    ok: reasons.length === 0,
    hasUiSlotApproved,
    expandedSlots,
    increasedDebt,
    increasedStyleDebt,
    touchedEnforcement,
    reasons,
  }
}

/**
 * Pure PR merge-guard evaluation:
 *   1. Blocks any PR carrying the `needs-product-ok` label.
 *   2. Blocks any PR targeting `dev` whose Milestone is ahead of the active `dev` release Milestone.
 *   3. Blocks any PR expanding the composer-slot allowlist, raising UI architecture debt,
 *      or editing composer-slot-guard alongside composer mount files without `ui-slot-approved`.
 */
export function evaluatePrMergeGuard({
  baseRef,
  labels = [],
  prMilestoneTitle = null,
  currentVersion,
  milestones = [],
  uiGuard = null,
}) {
  const normalizedLabels = labels.map(l => (typeof l === 'string' ? l : String(l?.name ?? ''))).filter(Boolean)
  const reasons = []

  const hasNeedsProductOk = normalizedLabels.some(name => name.toLowerCase() === PRODUCT_OK_LABEL)
  if (hasNeedsProductOk) {
    reasons.push({
      code: 'needs-product-ok',
      message: `PR has the "${PRODUCT_OK_LABEL}" label and requires maintainer product sign-off before merging.`,
    })
  }

  const uiGuardVerdict = uiGuard ? evaluateUiGuardChanges({ ...uiGuard, labels: normalizedLabels }) : null
  if (uiGuardVerdict && !uiGuardVerdict.ok) {
    reasons.push(...uiGuardVerdict.reasons)
  }

  let activeMilestone = null
  let prMilestoneParsed = null
  if (baseRef === 'dev' && typeof prMilestoneTitle === 'string' && prMilestoneTitle.trim() !== '') {
    prMilestoneParsed = parseSemver(prMilestoneTitle)
    const active = resolveActiveDevMilestone(currentVersion, milestones)
    activeMilestone = active ? active.parsed.tag : null
    if (prMilestoneParsed !== null) {
      if (active !== null && compareSemver(prMilestoneParsed, active.parsed) > 0) {
        reasons.push({
          code: 'future-milestone',
          message: `PR targets "dev" with future Milestone "${prMilestoneParsed.tag}", ahead of active release Milestone "${active.parsed.tag}". Wait until "${active.parsed.tag}" is cut or retarget the Milestone.`,
        })
      } else if (active === null) {
        const current = parseSemver(currentVersion)
        if (current !== null && compareSemver(prMilestoneParsed, current) > 0) {
          const matchingOpen = milestones.some(m => m?.state === 'open' && parseSemver(m.title)?.version === prMilestoneParsed.version)
          if (!matchingOpen) {
            reasons.push({
              code: 'future-milestone',
              message: `PR targets "dev" with Milestone "${prMilestoneParsed.tag}", which is ahead of current version "${current.tag}" and not an active open Milestone.`,
            })
          }
        }
      }
    }
  }

  if (reasons.length > 0) {
    return {
      ok: false,
      blockedByProductOk: hasNeedsProductOk,
      blockedByFutureMilestone: reasons.some(r => r.code === 'future-milestone'),
      blockedByUiGuard: Boolean(uiGuardVerdict && !uiGuardVerdict.ok),
      uiGuard: uiGuardVerdict,
      activeMilestone,
      prMilestone: prMilestoneParsed?.tag ?? prMilestoneTitle ?? null,
      reasons,
      summary: reasons.map(r => r.message).join(' '),
    }
  }

  return {
    ok: true,
    blockedByProductOk: false,
    blockedByFutureMilestone: false,
    blockedByUiGuard: false,
    uiGuard: uiGuardVerdict,
    activeMilestone,
    prMilestone: prMilestoneParsed?.tag ?? prMilestoneTitle ?? null,
    reasons: [],
    summary: activeMilestone
      ? `PR merge guard passed (active dev milestone: ${activeMilestone}).`
      : 'PR merge guard passed.',
  }
}

export class GitHubApiError extends Error {
  constructor(status, url, detail) {
    super(`GitHub API HTTP ${String(status)} for ${url}${detail ? `: ${detail}` : ''}`)
    this.name = 'GitHubApiError'
    this.status = status
    this.url = url
  }
}

function assertSameOrigin(targetUrl, allowedOrigin) {
  const parsed = new URL(targetUrl)
  if (parsed.origin !== allowedOrigin) {
    throw new Error(`Refusing cross-origin GitHub pagination redirect to ${parsed.origin} (expected ${allowedOrigin})`)
  }
  return parsed.href
}

async function fetchJson(url, { token, allowedOrigin, fetchImpl = globalThis.fetch } = {}) {
  if (allowedOrigin) assertSameOrigin(url, allowedOrigin)
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ds-bot-release-gate',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetchImpl(url, { headers })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new GitHubApiError(res.status, url, text.slice(0, 300))
  }
  return { data: await res.json(), headers: res.headers }
}

async function paginateGitHub(initialUrl, options) {
  const allowedOrigin = new URL(initialUrl).origin
  const out = []
  let nextUrl = initialUrl
  let pages = 0
  while (nextUrl && pages < 50) {
    pages += 1
    assertSameOrigin(nextUrl, allowedOrigin)
    const { data, headers } = await fetchJson(nextUrl, { ...options, allowedOrigin })
    if (!Array.isArray(data)) break
    out.push(...data)
    const link = headers.get('link') || ''
    const nextMatch = /<([^>]+)>;\s*rel="next"/u.exec(link)
    if (nextMatch) {
      nextUrl = assertSameOrigin(nextMatch[1], allowedOrigin)
    } else {
      nextUrl = null
    }
  }
  return out
}

/**
 * Collect candidate closed same-repo PR numbers from an issue's timeline `cross-referenced`
 * events. Candidate PRs are NEVER trusted via current REST `title`/`body`; callers MUST verify
 * them through `verifyMergedPrsAtMerge` (GraphQL merge-time snapshot + sanitization).
 */
export async function collectCrossReferencedClosedPrs({
  issueNumber,
  repo,
  apiBase,
  token,
  fetchImpl,
}) {
  const base = apiBase.replace(/\/+$/u, '')
  const events = await paginateGitHub(
    `${base}/repos/${repo}/issues/${String(issueNumber)}/timeline?per_page=100`,
    { token, fetchImpl },
  )
  const candidatePrs = new Set()
  for (const ev of events) {
    if (ev?.event !== 'cross-referenced') continue
    const src = ev?.source?.issue
    if (!src?.pull_request || src.state !== 'closed') continue
    if (src.repository?.full_name && src.repository.full_name.toLowerCase() !== repo.toLowerCase()) continue
    const prNum = Number(src.number)
    if (Number.isSafeInteger(prNum) && prNum > 0) candidatePrs.add(prNum)
  }
  return candidatePrs
}

export async function runReleaseMilestoneCheck({
  version,
  repo = DEFAULT_REPO,
  token = '',
  apiBase = DEFAULT_API_BASE,
  ignorePrNumber = null,
  baseRef = 'origin/main',
  headRef = '',
  cwd = process.cwd(),
  resolvedIssueNumbers = null,
  allowOpen = false,
  hotfix = false,
  dailyTrain = false,
  allowMissingToken = false,
  fetchImpl = globalThis.fetch,
}) {
  const parsed = parseSemver(version)
  if (parsed === null || parsed.prerelease) {
    return {
      ...evaluateReleaseMilestone({
        targetVersion: version,
        milestones: [],
        openItems: [],
        releaseBlockerItems: [],
        ignorePrNumber,
        allowOpen,
        hotfix,
        dailyTrain,
      }),
      gitClosingIssues: [],
      verifiedClosingIssues: [],
    }
  }

  const base = apiBase.replace(/\/+$/u, '')
  let milestones
  let openItems = []
  let releaseBlockerItems = []
  let gitClosingIssues = []
  let gitRevertedShas = new Set()
  const verifiedClosingSet = new Set()
  const resolvedSet = new Set(
    [...(resolvedIssueNumbers || [])].map(Number).filter(n => Number.isSafeInteger(n) && n > 0),
  )

  try {
    milestones = await paginateGitHub(
      `${base}/repos/${repo}/milestones?state=all&per_page=100`,
      { token, fetchImpl },
    )

    const milestone = findMilestoneForVersion(milestones, parsed.tag)
    if (milestone !== null && Number(milestone.open_issues ?? 0) > 0 && !hotfix) {
      openItems = await paginateGitHub(
        `${base}/repos/${repo}/issues?milestone=${String(milestone.number)}&state=open&per_page=100`,
        { token, fetchImpl },
      )
    }

    if (dailyTrain && !hotfix) {
      releaseBlockerItems = await paginateGitHub(
        `${base}/repos/${repo}/issues?state=open&labels=${encodeURIComponent(RELEASE_BLOCKER_LABEL)}&per_page=100`,
        { token, fetchImpl },
      )
    }

    if (!hotfix && headRef) {
      // Dynamic import keeps `scripts/check-release-milestone.mjs` standalone for
      // `pr-merge-guard.yml` sparse checkouts while sharing the exact merge-snapshot,
      // revert-filtering, and Markdown/negation verification engine with `release-auto-fixes.mjs`.
      const {
        analyzeGitReleaseRange,
        collectClosingIssuesForRelease,
        verifyCandidateIssuesInRange,
      } = await import('./release-auto-fixes.mjs')

      const range = analyzeGitReleaseRange({ baseRef, headRef, repo, cwd })
      gitRevertedShas = range.revertedShas
      const collected = await collectClosingIssuesForRelease({
        baseRef,
        headRef,
        repo,
        token,
        apiBase: base,
        cwd,
        fetchImpl,
        range,
      })
      gitClosingIssues = collected.bySource.commits
      for (const num of collected.issues) {
        resolvedSet.add(num)
        verifiedClosingSet.add(num)
      }

      // Discover additional closing PRs via timeline for open non-PR issues in the target
      // milestone and (in dailyTrain mode) open release-blocker issues, then verify every
      // candidate PR through the same GraphQL merge-snapshot pipeline (never raw REST PR text).
      const candidateIssues = new Map()
      for (const item of openItems) {
        if (item && item.state !== 'closed' && !item.pull_request) candidateIssues.set(Number(item.number), item)
      }
      if (dailyTrain) {
        for (const item of releaseBlockerItems) {
          if (item && item.state !== 'closed' && !item.pull_request) candidateIssues.set(Number(item.number), item)
        }
      }

      const pendingCandidates = [...candidateIssues.keys()].filter((num) => !resolvedSet.has(num))
      if (pendingCandidates.length > 0) {
        const timelineVerified = await verifyCandidateIssuesInRange({
          issueNumbers: pendingCandidates,
          collected,
          range,
          baseRef,
          headRef,
          repo,
          token,
          apiBase: base,
          cwd,
          fetchImpl,
        })
        for (const num of timelineVerified) {
          resolvedSet.add(num)
          verifiedClosingSet.add(num)
        }
      }
    }
  } catch (err) {
    // On fork PRs github.token may be present but restricted (401/403); gracefully skip only when allowed.
    if (allowMissingToken && (err?.status === 401 || err?.status === 403)) {
      return {
        ok: true,
        skipped: true,
        reason: 'restricted-token',
        message: `Skipping milestone API check due to restricted/missing token (${err.message}).`,
        blockingItems: [],
        resolvedPendingMain: [],
        gitClosingIssues,
        verifiedClosingIssues: [],
        milestone: null,
      }
    }
    throw err
  }

  return {
    ...evaluateReleaseMilestone({
      targetVersion: version,
      milestones,
      openItems,
      releaseBlockerItems,
      ignorePrNumber,
      resolvedIssueNumbers: [...resolvedSet],
      allowOpen,
      hotfix,
      dailyTrain,
    }),
    gitClosingIssues,
    verifiedClosingIssues: [...verifiedClosingSet].sort((a, b) => a - b),
  }
}

async function fetchRepoJsonContent({ base, repoSlug, filePath, ref, token, allowedOrigin, fetchImpl }) {
  try {
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
    const { data } = await fetchJson(
      `${base}/repos/${repoSlug}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      { token, allowedOrigin, fetchImpl },
    )
    if (!data || Array.isArray(data) || !data.content) return { value: null, error: false }
    return { value: JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')), error: false }
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) return { value: null, error: false }
    return { value: null, error: true }
  }
}

export async function runPrMergeGuard({
  prNumber,
  currentVersion,
  repo = DEFAULT_REPO,
  token = '',
  apiBase = DEFAULT_API_BASE,
  allowMissingToken = false,
  fetchImpl = globalThis.fetch,
}) {
  const base = apiBase.replace(/\/+$/u, '')
  const allowedOrigin = new URL(base).origin
  try {
    const [{ data: pr }, milestones, prFiles] = await Promise.all([
      fetchJson(`${base}/repos/${repo}/pulls/${String(prNumber)}`, { token, allowedOrigin, fetchImpl }),
      paginateGitHub(`${base}/repos/${repo}/milestones?state=open&per_page=100`, { token, fetchImpl }),
      paginateGitHub(`${base}/repos/${repo}/pulls/${String(prNumber)}/files?per_page=100`, { token, fetchImpl }),
    ])
    const changedFiles = collectPrTouchedPaths(prFiles)
    const truncatedFileList = Number.isInteger(pr?.changed_files) && prFiles.length < pr.changed_files
    const allowlistTouched = changedFiles.includes(COMPOSER_SLOT_ALLOWLIST_FILE)
    const debtTouched = changedFiles.includes(UI_ARCH_DEBT_FILE)
    const styleDebtTouched = changedFiles.includes(STYLE_DEBT_FILE)
    const enforcementTouched = UI_GUARD_ENFORCEMENT_FILES.some(f => changedFiles.includes(f))

    let uiGuard = null
    if (truncatedFileList || allowlistTouched || debtTouched || styleDebtTouched || enforcementTouched) {
      const baseRef = String(pr?.base?.sha || pr?.base?.ref || 'dev')
      const headRepoSlug = pr?.head?.repo?.full_name || repo
      const headRef = String(pr?.head?.sha || '')
      const baseAllow = allowlistTouched
        ? await fetchRepoJsonContent({ base, repoSlug: repo, filePath: COMPOSER_SLOT_ALLOWLIST_FILE, ref: baseRef, token, allowedOrigin, fetchImpl })
        : { value: null, error: false }
      const headAllow = allowlistTouched && headRef
        ? await fetchRepoJsonContent({ base, repoSlug: headRepoSlug, filePath: COMPOSER_SLOT_ALLOWLIST_FILE, ref: headRef, token, allowedOrigin, fetchImpl })
        : { value: null, error: false }
      const baseD = debtTouched
        ? await fetchRepoJsonContent({ base, repoSlug: repo, filePath: UI_ARCH_DEBT_FILE, ref: baseRef, token, allowedOrigin, fetchImpl })
        : { value: null, error: false }
      const headD = debtTouched && headRef
        ? await fetchRepoJsonContent({ base, repoSlug: headRepoSlug, filePath: UI_ARCH_DEBT_FILE, ref: headRef, token, allowedOrigin, fetchImpl })
        : { value: null, error: false }
      const baseSD = styleDebtTouched
        ? await fetchRepoJsonContent({ base, repoSlug: repo, filePath: STYLE_DEBT_FILE, ref: baseRef, token, allowedOrigin, fetchImpl })
        : { value: null, error: false }
      const headSD = styleDebtTouched && headRef
        ? await fetchRepoJsonContent({ base, repoSlug: headRepoSlug, filePath: STYLE_DEBT_FILE, ref: headRef, token, allowedOrigin, fetchImpl })
        : { value: null, error: false }
      uiGuard = {
        changedFiles,
        truncatedFileList,
        allowlistTouched,
        baseAllowlist: baseAllow.value,
        baseAllowlistError: baseAllow.error,
        headAllowlist: headAllow.error ? null : headAllow.value,
        debtTouched,
        baseDebt: baseD.value,
        baseDebtError: baseD.error,
        headDebt: headD.error ? null : headD.value,
        styleDebtTouched,
        baseStyleDebt: baseSD.value,
        baseStyleDebtError: baseSD.error,
        headStyleDebt: headSD.error ? null : headSD.value,
      }
    }

    return {
      ...evaluatePrMergeGuard({
        baseRef: String(pr?.base?.ref || ''),
        labels: Array.isArray(pr?.labels) ? pr.labels : [],
        prMilestoneTitle: pr?.milestone?.title ?? null,
        currentVersion,
        milestones,
        uiGuard,
      }),
      headSha: String(pr?.head?.sha || ''),
      baseRef: String(pr?.base?.ref || ''),
      state: String(pr?.state || ''),
    }
  } catch (err) {
    if (allowMissingToken && err instanceof GitHubApiError && (err.status === 401 || err.status === 403)) {
      return {
        ok: true,
        skipped: true,
        reason: 'restricted-token',
        summary: `Skipping PR merge guard API check due to restricted/missing token (${err.message}).`,
        reasons: [],
      }
    }
    throw err
  }
}

export function parseCliArgs(argv, env = process.env) {
  const opts = {
    mode: 'release',
    version: '',
    prNumber: null,
    currentVersion: '',
    repo: env.GITHUB_REPOSITORY || DEFAULT_REPO,
    ignorePrNumber: null,
    baseRef: 'origin/main',
    headRef: '',
    allowOpen: false,
    hotfix: false,
    dailyTrain: false,
    allowMissingToken: false,
    json: false,
    apiBase: env.GITHUB_API_URL || DEFAULT_API_BASE,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--mode') opts.mode = argv[++i] ?? ''
    else if (arg === '--version') opts.version = argv[++i] ?? ''
    else if (arg === '--pr') opts.prNumber = Number(argv[++i])
    else if (arg === '--current-version') opts.currentVersion = argv[++i] ?? ''
    else if (arg === '--repo') opts.repo = argv[++i] ?? ''
    else if (arg === '--ignore-pr') opts.ignorePrNumber = Number(argv[++i])
    else if (arg === '--base-ref') opts.baseRef = argv[++i] ?? 'origin/main'
    else if (arg === '--head-ref') opts.headRef = argv[++i] ?? ''
    else if (arg === '--api-base') opts.apiBase = argv[++i] ?? DEFAULT_API_BASE
    else if (arg === '--allow-open') opts.allowOpen = true
    else if (arg === '--hotfix') opts.hotfix = true
    else if (arg === '--daily-train') opts.dailyTrain = true
    else if (arg === '--allow-missing-token') opts.allowMissingToken = true
    else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

async function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`check-release-milestone: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ''
  try {
    let result
    if (opts.mode === 'pr-guard') {
      if (!Number.isSafeInteger(opts.prNumber) || opts.prNumber < 1 || !opts.currentVersion) {
        console.error('check-release-milestone: --mode pr-guard requires --pr <number> and --current-version <semver>')
        process.exit(2)
      }
      result = await runPrMergeGuard({
        prNumber: opts.prNumber,
        currentVersion: opts.currentVersion,
        repo: opts.repo,
        token,
        apiBase: opts.apiBase,
        allowMissingToken: opts.allowMissingToken,
      })
    } else if (opts.mode === 'release') {
      if (!opts.version) {
        console.error('check-release-milestone: --version <vX.Y.Z> is required')
        process.exit(2)
      }
      result = await runReleaseMilestoneCheck({
        version: opts.version,
        repo: opts.repo,
        token,
        apiBase: opts.apiBase,
        ignorePrNumber: opts.ignorePrNumber,
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        allowOpen: opts.allowOpen,
        hotfix: opts.hotfix,
        dailyTrain: opts.dailyTrain,
        allowMissingToken: opts.allowMissingToken,
      })
    } else {
      console.error(`check-release-milestone: unsupported --mode "${opts.mode}"`)
      process.exit(2)
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      const text = result.message || result.summary || ''
      if (result.ok) {
        console.log(text)
      } else {
        console.error(text)
      }
    }
    process.exit(result.ok ? 0 : 1)
  } catch (err) {
    console.error(`check-release-milestone: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

function isExecutedAsCli(metaUrl) {
  if (!process.argv[1]) return false
  const entry = resolve(process.argv[1])
  const self = fileURLToPath(metaUrl)
  if (entry === self) return true
  try {
    return realpathSync(entry) === realpathSync(self)
  } catch {
    return false
  }
}

if (isExecutedAsCli(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`check-release-milestone: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
