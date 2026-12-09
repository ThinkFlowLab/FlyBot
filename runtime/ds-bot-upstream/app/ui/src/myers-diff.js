// Linear-space Myers O(ND) line diff with Patience unique-line anchoring for very large
// files and hunk-based folding (no hard line cap; never silently drops content).

// Maximum per-subproblem edit distance before splitting a giant unrelated chunk.
// At 1500 edits, a single middle-snake pass stays well under a few milliseconds while
// keeping exact optimal Myers alignment for realistic large diffs (including >200x200).
const MAX_MYERS_D = 1500
const ANCHOR_THRESHOLD = 1000
// Total cross-subproblem diagonal-step budget so adversarial multi-anchor inputs
// (e.g. 40 anchors x 2,500 dissimilar lines) cannot stack into multi-second stalls.
const TOTAL_MYERS_WORK_BUDGET = 2_500_000
export const ASYNC_DIFF_LINE_THRESHOLD = 3000
export const ASYNC_DIFF_CHAR_THRESHOLD = 180_000

function countNewlines(text) {
  if (typeof text !== 'string' || text === '') return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

/**
 * Returns true when a diff is large enough to compute lazily / asynchronously rather
 * than blocking the renderer on mount or while collapsed.
 */
export function isLargeDiff(oldText, newText) {
  const oldStr = typeof oldText === 'string' ? oldText : ''
  const newStr = typeof newText === 'string' ? newText : ''
  if (oldStr.length + newStr.length >= ASYNC_DIFF_CHAR_THRESHOLD) return true
  return countNewlines(oldStr) + countNewlines(newStr) >= ASYNC_DIFF_LINE_THRESHOLD
}

// Keep line terminators attached to each token so adding/removing a trailing newline
// produces an exact diff rather than looking identical to an unchanged file.
function splitLineTokens(text) {
  if (text === null || text === undefined || text === '') return []
  const tokens = []
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      tokens.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) tokens.push(text.slice(start))
  return tokens
}

const tokenText = token => (token.endsWith('\n') ? token.slice(0, -1) : token)
const tokenNoNewline = token => !token.endsWith('\n')

function makeDiffRow(kind, token, nums, showNoNewline = false) {
  return {
    kind,
    ...nums,
    text: tokenText(token),
    ...(showNoNewline && kind !== 'ctx' && tokenNoNewline(token) ? { noNewline: true } : {}),
  }
}

// Finds longest increasing subsequence of unique lines present exactly once in both ranges
// (Patience diff anchors) to partition huge inputs into small independent Myers subproblems.
function findUniqueAnchors(a, a0, a1, b, b0, b1) {
  const countA = new Map()
  for (let i = a0; i < a1; i += 1) {
    const line = a[i]
    countA.set(line, countA.has(line) ? -1 : i)
  }
  const countB = new Map()
  for (let j = b0; j < b1; j += 1) {
    const line = b[j]
    if (!countA.has(line) || countA.get(line) < 0) continue
    countB.set(line, countB.has(line) ? -1 : j)
  }
  const pairs = []
  for (let j = b0; j < b1; j += 1) {
    const line = b[j]
    if (countB.get(line) !== j) continue
    const ai = countA.get(line)
    if (ai >= 0) pairs.push([ai, j])
  }
  if (pairs.length === 0) return []

  // LIS on ai (j is already strictly increasing).
  const tails = []
  const tailPairIdx = []
  const prev = new Int32Array(pairs.length).fill(-1)
  for (let idx = 0; idx < pairs.length; idx += 1) {
    const val = pairs[idx][0]
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (tails[mid] < val) lo = mid + 1
      else hi = mid
    }
    tails[lo] = val
    tailPairIdx[lo] = idx
    if (lo > 0) prev[idx] = tailPairIdx[lo - 1]
  }
  const anchors = []
  let cur = tailPairIdx[tails.length - 1]
  while (cur !== -1) {
    anchors.push(pairs[cur])
    cur = prev[cur]
  }
  anchors.reverse()
  return anchors
}

// Finds the middle snake of Myers' O(ND) linear-space algorithm for a[a0..a1) vs b[b0..b1).
// Returns `{ x, y, u, v }` in local coordinates (0..n, 0..m) or `null` if edit distance > maxD
// or the shared cross-subproblem `budget` is exhausted.
function findMiddleSnake(a, a0, a1, b, b0, b1, maxD, budget) {
  if (budget && budget.remaining <= 0) return null
  const n = a1 - a0
  const m = b1 - b0
  const delta = n - m
  const odd = (delta & 1) !== 0
  const half = Math.min(Math.ceil((n + m) / 2), maxD)
  const size = 2 * half + 3
  const offset = half + 1
  const vf = new Int32Array(size)
  const vb = new Int32Array(size)
  vf[offset + 1] = 0
  vb[offset + 1] = 0

  for (let d = 0; d <= half; d += 1) {
    if (budget) {
      budget.remaining -= (2 * d + 2)
      if (budget.remaining <= 0) return null
    }
    // Forward pass.
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k
      let x
      if (k === -d || (k !== d && vf[idx - 1] < vf[idx + 1])) {
        x = vf[idx + 1]
      } else {
        x = vf[idx - 1] + 1
      }
      let y = x - k
      const startX = x
      const startY = y
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x += 1
        y += 1
      }
      vf[idx] = x
      if (odd) {
        const backK = delta - k
        if (backK >= -(d - 1) && backK <= d - 1) {
          const bx = n - vb[offset + backK]
          if (x >= bx) {
            return { x: startX, y: startY, u: x, v: y }
          }
        }
      }
    }

    // Backward pass.
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k
      let bx
      if (k === -d || (k !== d && vb[idx - 1] < vb[idx + 1])) {
        bx = vb[idx + 1]
      } else {
        bx = vb[idx - 1] + 1
      }
      let by = bx - k
      const startBx = bx
      const startBy = by
      while (bx < n && by < m && a[a1 - 1 - bx] === b[b1 - 1 - by]) {
        bx += 1
        by += 1
      }
      vb[idx] = bx
      if (!odd) {
        const fwdK = delta - k
        if (fwdK >= -d && fwdK <= d) {
          const fx = vf[offset + fwdK]
          const rx = n - bx
          if (fx >= rx) {
            return { x: rx, y: m - by, u: n - startBx, v: m - startBy }
          }
        }
      }
    }
  }
  return null
}

// Processes one task from the explicit LIFO work stack, emitting rows in exact document
// order while staying interruptible between slices for large async diffs.
function stepDiffTask(task, a, b, out, showNoNewline, stack, budget) {
  if (task.kind === 'ctx-range') {
    for (let k = 0; k < task.len; k += 1) {
      const oi = task.a0 + k
      const ni = task.b0 + k
      out.push(makeDiffRow('ctx', a[oi], { oldNum: oi + 1, newNum: ni + 1 }))
    }
    return task.len * 2
  }
  let sA = task.a0
  let eA = task.a1
  let sB = task.b0
  let eB = task.b1

  let prefixCount = 0
  while (sA < eA && sB < eB && a[sA] === b[sB]) {
    out.push(makeDiffRow('ctx', a[sA], { oldNum: sA + 1, newNum: sB + 1 }))
    sA += 1
    sB += 1
    prefixCount += 1
  }

  let suffix = 0
  while (sA < eA - suffix && sB < eB - suffix && a[eA - 1 - suffix] === b[eB - 1 - suffix]) {
    suffix += 1
  }
  const midEA = eA - suffix
  const midEB = eB - suffix
  if (suffix > 0) stack.push({ kind: 'ctx-range', a0: midEA, b0: midEB, len: suffix })

  const n = midEA - sA
  const m = midEB - sB
  if (n === 0) {
    for (let j = sB; j < midEB; j += 1) {
      out.push(makeDiffRow('add', b[j], { newNum: j + 1 }, showNoNewline))
    }
    return prefixCount * 2 + m
  }
  if (m === 0) {
    for (let i = sA; i < midEA; i += 1) {
      out.push(makeDiffRow('del', a[i], { oldNum: i + 1 }, showNoNewline))
    }
    return prefixCount * 2 + n
  }

  const anchors = n + m >= ANCHOR_THRESHOLD ? findUniqueAnchors(a, sA, midEA, b, sB, midEB) : []
  if (anchors.length > 0) {
    // Push in reverse order onto LIFO stack so execution runs left-to-right.
    let curA = midEA
    let curB = midEB
    for (let idx = anchors.length - 1; idx >= 0; idx -= 1) {
      const [ai, bj] = anchors[idx]
      if (ai + 1 < curA || bj + 1 < curB) {
        stack.push({ kind: 'range', a0: ai + 1, a1: curA, b0: bj + 1, b1: curB })
      }
      stack.push({ kind: 'ctx-range', a0: ai, b0: bj, len: 1 })
      curA = ai
      curB = bj
    }
    if (sA < curA || sB < curB) {
      stack.push({ kind: 'range', a0: sA, a1: curA, b0: sB, b1: curB })
    }
    return prefixCount * 2
  }

  const snake = findMiddleSnake(a, sA, midEA, b, sB, midEB, MAX_MYERS_D, budget)
  if (snake === null) {
    // Edit distance exceeds budget on completely dissimilar giant blocks:
    // emit all removed then added lines without dropping a single line.
    for (let i = sA; i < midEA; i += 1) {
      out.push(makeDiffRow('del', a[i], { oldNum: i + 1 }, showNoNewline))
    }
    for (let j = sB; j < midEB; j += 1) {
      out.push(makeDiffRow('add', b[j], { newNum: j + 1 }, showNoNewline))
    }
    return prefixCount * 2 + n + m
  }
  const { x, y, u, v } = snake
  if (u < n || v < m) stack.push({ kind: 'range', a0: sA + u, a1: midEA, b0: sB + v, b1: midEB })
  if (u > x) stack.push({ kind: 'ctx-range', a0: sA + x, b0: sB + y, len: u - x })
  if (x > 0 || y > 0) stack.push({ kind: 'range', a0: sA, a1: sA + x, b0: sB, b1: sB + y })
  return prefixCount * 2
}

// Within each run of changed lines, removed lines come before added ones (as in
// git and unified diffs); the search itself may emit inserts first.
function delBeforeAdd(rows) {
  const out = []
  let dels = []
  let adds = []
  const flush = () => {
    if (dels.length > 0) out.push(...dels)
    if (adds.length > 0) out.push(...adds)
    dels = []
    adds = []
  }
  for (const row of rows) {
    if (row.kind === 'del') dels.push(row)
    else if (row.kind === 'add') adds.push(row)
    else {
      flush()
      out.push(row)
    }
  }
  flush()
  return out
}

function finalizeRows(rows) {
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind === 'add') added += 1
    else if (row.kind === 'del') removed += 1
  }
  return { rows: delBeforeAdd(rows), added, removed }
}

function makeAbortError() {
  const err = new Error('Diff computation aborted')
  err.name = 'AbortError'
  return err
}

/**
 * Computes an exact line diff using linear-space Myers O(ND) with Patience anchoring
 * and a cross-subproblem work budget. Never silently drops lines or hits a 200x200 DP wall.
 * @param {string | null} oldText
 * @param {string} newText
 * @returns {{ rows: Array<{ kind: 'ctx'|'add'|'del', oldNum?: number, newNum?: number, text: string, noNewline?: boolean }>, added: number, removed: number }}
 */
export function computeLineDiff(oldText, newText) {
  const before = oldText === null ? [] : splitLineTokens(oldText)
  const after = splitLineTokens(newText)
  const showNoNewline = oldText !== null && oldText.length > 0 && newText.length > 0
    && oldText.endsWith('\n') !== newText.endsWith('\n')

  if (before.length === 0 && after.length === 0) return { rows: [], added: 0, removed: 0 }
  if (before.length === 0) {
    return {
      rows: after.map((tok, index) => makeDiffRow('add', tok, { newNum: index + 1 })),
      added: after.length,
      removed: 0,
    }
  }
  if (after.length === 0) {
    return {
      rows: before.map((tok, index) => makeDiffRow('del', tok, { oldNum: index + 1 })),
      added: 0,
      removed: before.length,
    }
  }

  const rows = []
  const stack = [{ kind: 'range', a0: 0, a1: before.length, b0: 0, b1: after.length }]
  const budget = { remaining: TOTAL_MYERS_WORK_BUDGET }
  while (stack.length > 0) {
    stepDiffTask(stack.pop(), before, after, rows, showNoNewline, stack, budget)
  }
  return finalizeRows(rows)
}

/**
 * Interruptible time-sliced async Myers line diff for very large files.
 * Yields to the event loop every `sliceMs` milliseconds so the main thread stays
 * responsive, supports cancellation via `signal`, reports progress, and never drops lines.
 */
export async function computeLineDiffAsync(oldText, newText, { signal, onProgress, sliceMs = 8 } = {}) {
  if (signal?.aborted) throw makeAbortError()
  const before = oldText === null ? [] : splitLineTokens(oldText)
  const after = splitLineTokens(newText)
  const showNoNewline = oldText !== null && oldText.length > 0 && newText.length > 0
    && oldText.endsWith('\n') !== newText.endsWith('\n')
  const totalUnits = Math.max(1, before.length + after.length)

  if (before.length === 0 && after.length === 0) {
    onProgress?.({ done: 1, total: 1 })
    return { rows: [], added: 0, removed: 0 }
  }
  if (before.length === 0) {
    onProgress?.({ done: totalUnits, total: totalUnits })
    return {
      rows: after.map((tok, index) => makeDiffRow('add', tok, { newNum: index + 1 })),
      added: after.length,
      removed: 0,
    }
  }
  if (after.length === 0) {
    onProgress?.({ done: totalUnits, total: totalUnits })
    return {
      rows: before.map((tok, index) => makeDiffRow('del', tok, { oldNum: index + 1 })),
      added: 0,
      removed: before.length,
    }
  }

  const rows = []
  const stack = [{ kind: 'range', a0: 0, a1: before.length, b0: 0, b1: after.length }]
  const budget = { remaining: TOTAL_MYERS_WORK_BUDGET }
  let doneUnits = 0
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now()
  let sliceStart = now()

  while (stack.length > 0) {
    if (signal?.aborted) throw makeAbortError()
    doneUnits = Math.min(totalUnits, doneUnits + stepDiffTask(stack.pop(), before, after, rows, showNoNewline, stack, budget))
    if (stack.length > 0 && now() - sliceStart >= sliceMs) {
      onProgress?.({ done: doneUnits, total: totalUnits })
      await new Promise(resolve => setTimeout(resolve, 0))
      if (signal?.aborted) throw makeAbortError()
      sliceStart = now()
    }
  }
  onProgress?.({ done: totalUnits, total: totalUnits })
  return finalizeRows(rows)
}

/**
 * Groups flat diff rows into visible change hunks (with `context` unchanged lines around
 * every edit) separated by expandable unchanged gaps.
 * @param {Array<{ kind: 'ctx'|'add'|'del', oldNum?: number, newNum?: number, text: string, noNewline?: boolean }>} rows
 * @param {{ context?: number }} [options]
 * @returns {Array<{ type: 'hunk', id: string, start: number, end: number } | { type: 'gap', id: string, start: number, end: number, count: number, oldStart?: number, newStart?: number }>}
 */
export function buildDiffHunks(rows, { context = 3 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return []
  const changeRanges = []
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].kind === 'ctx') continue
    const start = Math.max(0, i - context)
    const end = Math.min(rows.length, i + context + 1)
    const last = changeRanges[changeRanges.length - 1]
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end)
    } else {
      changeRanges.push({ start, end })
    }
  }

  if (changeRanges.length === 0) {
    return [{ type: 'hunk', id: 'h:0', start: 0, end: rows.length }]
  }

  const blocks = []
  let cursor = 0
  for (let idx = 0; idx < changeRanges.length; idx += 1) {
    let { start, end } = changeRanges[idx]
    if (start > cursor) {
      // Avoid emitting a 1-line gap divider when the divider itself takes a full row
      // (both at file start and between adjacent hunks).
      if (start - cursor === 1) {
        if (blocks.length > 0 && blocks[blocks.length - 1].type === 'hunk') {
          blocks[blocks.length - 1].end = end
          cursor = end
          continue
        }
        start = cursor
      }
      if (start > cursor) {
        blocks.push({
          type: 'gap',
          id: `g:${cursor}:${start}`,
          start: cursor,
          end: start,
          count: start - cursor,
          oldStart: rows[cursor]?.oldNum,
          newStart: rows[cursor]?.newNum,
        })
      }
    }
    blocks.push({ type: 'hunk', id: `h:${start}:${end}`, start, end })
    cursor = end
  }
  if (cursor < rows.length) {
    if (rows.length - cursor === 1 && blocks.length > 0 && blocks[blocks.length - 1].type === 'hunk') {
      blocks[blocks.length - 1].end = rows.length
    } else {
      blocks.push({
        type: 'gap',
        id: `g:${cursor}:${rows.length}`,
        start: cursor,
        end: rows.length,
        count: rows.length - cursor,
        oldStart: rows[cursor]?.oldNum,
        newStart: rows[cursor]?.newNum,
      })
    }
  }
  return blocks
}
