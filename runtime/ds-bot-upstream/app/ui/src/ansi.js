// Pure ANSI escape sequence parser and React renderer.
// Kept zero-dependency so tool output cards can colorize command output without
// pulling `@xterm/xterm` into the first-load desktop bundle.
import { createElement as h } from 'react'

const ESC_CODE = 0x1b
const BEL_CODE = 0x07

const FG_CODES = new Map([
  [30, 'gray'], [31, 'red'], [32, 'green'], [33, 'yellow'], [34, 'blue'], [35, 'magenta'], [36, 'cyan'], [37, 'ink'],
  [90, 'gray'], [91, 'red'], [92, 'green'], [93, 'yellow'], [94, 'blue'], [95, 'magenta'], [96, 'cyan'], [97, 'ink'],
])

/**
 * Fast check for ANSI escapes or terminal cursor-control characters (`\x1b`, `\r`, `\b`).
 * Plain command output skips full parsing completely.
 * @param {string} raw
 * @returns {boolean}
 */
export function hasAnsiSequence(raw) {
  if (typeof raw !== 'string' || raw === '') return false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === ESC_CODE || code === 0x08) return true
    if (code === 0x0d && raw.charCodeAt(i + 1) !== 0x0a) return true
  }
  return false
}

// Bound synthetic blank-cell expansion from untrusted CSI parameters so tiny sequences
// like `\x1b[200000@X` or `\x1b[5000000CX` can never stack-overflow, OOM, or stall
// quadratically, while preserving 100% of visible command output characters.
const MAX_CSI_COL_ADVANCE = 256
const MAX_CSI_INSERT = 256
const MAX_LINE_PAD_CELLS = 4096

/**
 * Parses ANSI escape sequences and terminal cursor edits into styled text spans.
 * Uses a per-line gap buffer (`left` + reversed `right`) so repeated `CSI 1 @` / `CSI 1 P`
 * edits execute in O(1) amortized time instead of quadratic array splicing.
 * @param {string} raw
 * @returns {Array<{ text: string, fg?: string, bold?: boolean, dim?: boolean }>}
 */
export function parseAnsiSpans(raw) {
  const src = String(raw ?? '')
  if (src === '') return []
  const lines = []
  // Gap buffer for the active line: cursor sits at index `left.length`.
  // `right` holds cells after the cursor in reverse order (top of `right` is at cursor).
  let left = []
  let right = []
  let padBudget = MAX_LINE_PAD_CELLS
  let fg
  let bold = false
  let dim = false

  const isBlankCell = cell => cell.ch === ' ' && !cell.fg && !cell.bold && !cell.dim

  const moveLeft = (count) => {
    let steps = Math.min(count, left.length)
    while (steps > 0) {
      right.push(left.pop())
      steps -= 1
    }
  }

  const moveRight = (count) => {
    let steps = count
    while (steps > 0 && right.length > 0) {
      left.push(right.pop())
      steps -= 1
    }
    if (steps > 0 && padBudget > 0) {
      const pad = Math.min(steps, MAX_CSI_COL_ADVANCE, padBudget)
      padBudget -= pad
      for (let p = 0; p < pad; p += 1) left.push({ ch: ' ' })
    }
  }

  const finishLine = () => {
    // Trim trailing unstyled spaces after the cursor, matching prior terminal-line semantics.
    let trimRight = 0
    while (trimRight < right.length && isBlankCell(right[trimRight])) trimRight += 1
    const outLine = left
    for (let idx = right.length - 1; idx >= trimRight; idx -= 1) {
      outLine.push(right[idx])
    }
    lines.push(outLine)
    left = []
    right = []
    padBudget = MAX_LINE_PAD_CELLS
  }

  const putChar = (ch) => {
    if (right.length > 0) right.pop()
    left.push({ ch, ...(fg ? { fg } : {}), ...(bold ? { bold: true } : {}), ...(dim ? { dim: true } : {}) })
  }

  for (let i = 0; i < src.length; i += 1) {
    const code = src.charCodeAt(i)
    if (code === 0x0d) {
      if (src.charCodeAt(i + 1) === 0x0a) {
        i += 1
        finishLine()
      } else {
        while (left.length > 0) right.push(left.pop())
      }
      continue
    }
    if (code === 0x0a) {
      finishLine()
      continue
    }
    if (code === 0x08) {
      moveLeft(1)
      continue
    }
    if (code === ESC_CODE) {
      const next = src[i + 1]
      if (next === '[') {
        let j = i + 2
        while (j < src.length && ((src.charCodeAt(j) >= 0x30 && src.charCodeAt(j) <= 0x3f) || (src.charCodeAt(j) >= 0x20 && src.charCodeAt(j) <= 0x2f))) {
          j += 1
        }
        const params = src.slice(i + 2, j)
        const finalByte = j < src.length ? src[j] : ''
        i = j < src.length ? j : src.length - 1
        if (finalByte === 'm') {
          const codes = (params === '' ? '0' : params).split(';').map(n => Number.parseInt(n, 10))
          for (let k = 0; k < codes.length; k += 1) {
            const sgr = codes[k]
            if (Number.isNaN(sgr) || sgr === 0) {
              fg = undefined
              bold = false
              dim = false
            } else if (sgr === 38 || sgr === 48) {
              const mode = codes[k + 1]
              if (mode === 5) k += 2
              else if (mode === 2) k += 4
            } else if (sgr === 1) {
              bold = true
            } else if (sgr === 2) {
              dim = true
            } else if (sgr === 22) {
              bold = false
              dim = false
            } else if (sgr === 39) {
              fg = undefined
            } else if (FG_CODES.has(sgr)) {
              fg = FG_CODES.get(sgr)
            }
          }
        } else if (finalByte === 'K') {
          const mode = params === '' ? 0 : Number.parseInt(params.split(';')[0], 10)
          if (Number.isNaN(mode) || mode === 0) {
            right.length = 0
          } else if (mode === 1) {
            for (let k = 0; k < left.length; k += 1) left[k] = { ch: ' ' }
            if (right.length > 0) right[right.length - 1] = { ch: ' ' }
          } else if (mode === 2) {
            left.length = 0
            right.length = 0
          }
        } else if (finalByte === 'J') {
          const mode = params === '' ? 0 : Number.parseInt(params.split(';')[0], 10)
          if (Number.isNaN(mode) || mode === 0) {
            right.length = 0
          } else if (mode === 2 || mode === 3) {
            lines.length = 0
            left = []
            right = []
            padBudget = MAX_LINE_PAD_CELLS
          }
        } else if (finalByte === 'D') {
          const n = Math.max(1, Number.parseInt(params, 10) || 1)
          moveLeft(n)
        } else if (finalByte === 'C') {
          const n = Math.max(1, Number.parseInt(params, 10) || 1)
          moveRight(n)
        } else if (finalByte === 'G') {
          const target = Math.max(0, (Math.max(1, Number.parseInt(params, 10) || 1)) - 1)
          if (target < left.length) moveLeft(left.length - target)
          else if (target > left.length) moveRight(target - left.length)
        } else if (finalByte === 'P') {
          const n = Math.max(1, Number.parseInt(params, 10) || 1)
          if (right.length > 0) right.length = Math.max(0, right.length - n)
        } else if (finalByte === '@') {
          const n = Math.min(Math.max(1, Number.parseInt(params, 10) || 1), MAX_CSI_INSERT, padBudget)
          padBudget -= n
          for (let p = 0; p < n; p += 1) right.push({ ch: ' ' })
        }
        continue
      }
      if (next === ']') {
        let j = i + 2
        while (j < src.length) {
          const c = src.charCodeAt(j)
          if (c === BEL_CODE) { i = j; break }
          if (c === ESC_CODE && src[j + 1] === '\\') { i = j + 1; break }
          j += 1
        }
        if (j >= src.length) i = src.length - 1
        continue
      }
      if (next === '(' || next === ')' || next === '#') {
        i = Math.min(src.length - 1, i + 2)
        continue
      }
      i = Math.min(src.length - 1, i + 1)
      continue
    }
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) continue
    putChar(src[i])
  }
  finishLine()

  const spans = []
  const pushCell = (ch, cellFg, cellBold, cellDim) => {
    const last = spans[spans.length - 1]
    if (last && last.fg === cellFg && Boolean(last.bold) === Boolean(cellBold) && Boolean(last.dim) === Boolean(cellDim)) {
      last.text += ch
    } else {
      spans.push({
        text: ch,
        ...(cellFg ? { fg: cellFg } : {}),
        ...(cellBold ? { bold: true } : {}),
        ...(cellDim ? { dim: true } : {}),
      })
    }
  }
  for (let li = 0; li < lines.length; li += 1) {
    if (li > 0) pushCell('\n', undefined, false, false)
    for (const cell of lines[li]) {
      pushCell(cell.ch, cell.fg, cell.bold, cell.dim)
    }
  }
  return spans
}

/**
 * Clips parsed ANSI spans to at most `maxLines` lines and `maxChars` characters,
 * preserving style boundaries and returning total plain-text line count.
 */
export function clipAnsiSpans(spans, maxLines, maxChars) {
  if (!Array.isArray(spans) || spans.length === 0) {
    return { shown: [], folded: false, lines: 0, plain: '' }
  }
  let plain = ''
  for (const span of spans) plain += span.text
  let totalLines = 1
  for (let i = 0; i < plain.length; i += 1) {
    if (plain.charCodeAt(i) === 10) totalLines += 1
  }
  const tooLong = totalLines > maxLines || plain.length > maxChars
  if (!tooLong) {
    return { shown: spans, folded: false, lines: totalLines, plain }
  }

  const out = []
  let lineCount = 1
  let charCount = 0
  let truncated = false

  for (const span of spans) {
    if (truncated) break
    let sliceEnd = 0
    for (let i = 0; i < span.text.length; i += 1) {
      if (charCount >= maxChars) {
        truncated = true
        break
      }
      if (span.text.charCodeAt(i) === 10) {
        if (lineCount >= maxLines) {
          truncated = true
          break
        }
        lineCount += 1
      }
      charCount += 1
      sliceEnd = i + 1
    }
    if (sliceEnd > 0) {
      out.push(sliceEnd === span.text.length ? span : { ...span, text: span.text.slice(0, sliceEnd) })
    }
  }
  out.push({ text: '\n…' })
  return { shown: out, folded: true, lines: totalLines, plain }
}

/**
 * Renders parsed ANSI spans as React children using theme-driven `.dsb-ansi` hooks.
 */
export function renderAnsiSpans(spans, keyPrefix = 'ansi') {
  if (!Array.isArray(spans) || spans.length === 0) return ''
  return spans.map((span, index) => (span.fg || span.bold || span.dim
    ? h('span', {
      key: `${keyPrefix}:${index}`,
      className: 'dsb-ansi',
      'data-fg': span.fg || undefined,
      'data-bold': span.bold || undefined,
      'data-dim': span.dim || undefined,
    }, span.text)
    : span.text))
}
