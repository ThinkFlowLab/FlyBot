// A line diff for the Side Apps' Changes view. Pure: two texts in, rows out.
export const DIFF_LINES_MAX = 5000
export const DIFF_CHARS_MAX = 1024 * 1024
// Full LCS uses one Uint32 per cell. Above this, fall back to a linear scan so a
// 5000×5000 rewrite cannot allocate ~100 MiB or freeze the panel for hundreds of ms.
export const DIFF_MATRIX_MAX = 250_000
const CONTEXT = 3

const linesOf = text => {
  const list = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  if (list.length > 0 && list.at(-1) === '') list.pop()
  return list
}

function emitSame(rows, text, from, to) {
  rows.push({ kind: 'same', text, from, to })
}

function emitDel(rows, text, from) {
  rows.push({ kind: 'del', text, from, to: null })
}

function emitAdd(rows, text, to) {
  rows.push({ kind: 'add', text, from: null, to })
}

function walkMatches(midA, midB, head, matches, rows) {
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  for (const match of matches) {
    while (i < match.i) {
      emitDel(rows, midA[i], head + i + 1)
      removed += 1
      i += 1
    }
    while (j < match.j) {
      emitAdd(rows, midB[j], head + j + 1)
      added += 1
      j += 1
    }
    emitSame(rows, midA[i], head + i + 1, head + j + 1)
    i += 1
    j += 1
  }
  while (i < midA.length) {
    emitDel(rows, midA[i], head + i + 1)
    removed += 1
    i += 1
  }
  while (j < midB.length) {
    emitAdd(rows, midB[j], head + j + 1)
    added += 1
    j += 1
  }
  return { added, removed }
}

// Longest common subsequence of the middles; deletions before the additions that replace them.
function lcsMatches(midA, midB) {
  const n = midA.length
  const m = midB.length
  const stride = m + 1
  const table = new Uint32Array((n + 1) * stride)
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * stride
    const next = (i + 1) * stride
    for (let j = m - 1; j >= 0; j -= 1) {
      table[row + j] = midA[i] === midB[j]
        ? table[next + j + 1] + 1
        : Math.max(table[next + j], table[row + j + 1])
    }
  }
  const matches = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      matches.push({ i, j })
      i += 1
      j += 1
    } else if (table[(i + 1) * stride + j] >= table[i * stride + j + 1]) i += 1
    else j += 1
  }
  return matches
}

// A common subsequence in linear time and space, used when the LCS table would be huge.
function greedyMatches(midA, midB) {
  const at = new Map()
  for (let j = 0; j < midB.length; j += 1) {
    const line = midB[j]
    const list = at.get(line)
    if (list) list.push(j)
    else at.set(line, [j])
  }
  const matches = []
  let lastJ = -1
  const cursor = new Map()
  for (let i = 0; i < midA.length; i += 1) {
    const list = at.get(midA[i])
    if (list === undefined) continue
    let start = cursor.get(midA[i]) ?? 0
    while (start < list.length && list[start] <= lastJ) start += 1
    cursor.set(midA[i], start)
    if (start >= list.length) continue
    const j = list[start]
    cursor.set(midA[i], start + 1)
    lastJ = j
    matches.push({ i, j })
  }
  return matches
}

function computeDiffLines(before, after) {
  if (String(before ?? '').length > DIFF_CHARS_MAX || String(after ?? '').length > DIFF_CHARS_MAX) return { tooLarge: true }
  const a = linesOf(before)
  const b = linesOf(after)
  if (a.length > DIFF_LINES_MAX || b.length > DIFF_LINES_MAX) return { tooLarge: true }
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  const n = midA.length
  const m = midB.length
  const rows = []
  for (let i = 0; i < head; i += 1) emitSame(rows, a[i], i + 1, i + 1)
  const matches = n * m > DIFF_MATRIX_MAX ? greedyMatches(midA, midB) : lcsMatches(midA, midB)
  const { added, removed } = walkMatches(midA, midB, head, matches, rows)
  for (let k = 0; k < tail; k += 1) emitSame(rows, a[a.length - tail + k], a.length - tail + k + 1, b.length - tail + k + 1)
  return { rows, added, removed }
}

let cachedBefore
let cachedAfter
let cachedResult

/**
 * Rows of `{ kind: 'same'|'add'|'del', text, from, to }` turning `before` into `after`;
 * `from`/`to` are 1-based line numbers on each side (null where the line is absent).
 * Repeated calls with the same string identities reuse the last result.
 * @returns {{rows: object[], added: number, removed: number}|{tooLarge: true}}
 */
export function diffLines(before, after) {
  if (before === cachedBefore && after === cachedAfter && cachedResult !== undefined) return cachedResult
  const result = computeDiffLines(before, after)
  cachedBefore = before
  cachedAfter = after
  cachedResult = result
  return result
}

/**
 * Fold runs of unchanged lines longer than the context on both sides into
 * `{ kind: 'fold', count, rows }`; `open` holds the indexes of folds the user opened.
 */
export function foldRows(rows, open = new Set()) {
  const out = []
  let at = 0
  while (at < rows.length) {
    if (rows[at].kind !== 'same') { out.push(rows[at]); at += 1; continue }
    let end = at
    while (end < rows.length && rows[end].kind === 'same') end += 1
    const run = rows.slice(at, end)
    const lead = at === 0 ? 0 : CONTEXT
    const trail = end === rows.length ? 0 : CONTEXT
    const hidden = run.length - lead - trail
    const id = out.length + lead
    if (hidden <= 1 || open.has(id)) out.push(...run)
    else {
      out.push(...run.slice(0, lead))
      out.push({ kind: 'fold', count: hidden, id, rows: run.slice(lead, run.length - trail) })
      out.push(...run.slice(run.length - trail))
    }
    at = end
  }
  return out
}

/** The numbers `3 changes` counts: separate runs of added or removed lines. */
export function changeRuns(rows) {
  let runs = 0
  let inside = false
  for (const row of rows) {
    const changed = row.kind !== 'same'
    if (changed && !inside) runs += 1
    inside = changed
  }
  return runs
}
