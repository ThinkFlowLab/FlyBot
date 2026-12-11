// Searching a group's own book. The ledger keeps every line of a group whole, so a
// search reads that book instead of a second store. A hit carries its neighbours so
// the message can be read in context. Text stays whole: the list snippets it, and
// opening a hit shows the line.
import { searchTextFor } from './search-text.js'
import { searchWordsOf } from './memory-entries.js'

const SEARCH_MAX = 20
const TERMS_MAX = 8
const QUERY_MAX = 200
const FALLBACK_SCAN_MAX = 2_000
const BM25_K1 = 1.2
const BM25_B = 0.75

// One result line: only real chat messages (skipping ledger anchors, round summaries,
// notices, lookups, and blank/working/approval records).
function lineOf(record) {
  if (record === undefined || record.event !== undefined || record.kind !== undefined) return undefined
  if (typeof record.text !== 'string' || record.text.trim() === '') return undefined
  const line = { seq: record.seq, time: record.time, text: record.text }
  if (record.botId !== undefined) line.botId = record.botId
  if (record.who !== undefined) line.name = record.who
  return line
}

const neighborOf = (records, start, step) => {
  for (let i = start; i >= 0 && i < records.length; i += step) {
    const line = lineOf(records[i])
    if (line !== undefined) return line
  }
  return undefined
}

// Tier-2 lexical fallback when exact substring matching finds zero hits across the whole
// book (for example unsegmented long Chinese queries or camelCase/snake_case identifier
// variations). Returns top-ranked hits (`hasMore: false` because score-ordered results
// cannot safely paginate via the UI's descending-`seq` `before` cursor).
function fallbackRankGroupBook(records, query, { offset }) {
  const asked = searchWordsOf(query)
  if (asked.size < 2) return { results: [], hasMore: false }
  const docs = []
  const seenIn = new Map()
  const floor = Math.max(0, records.length - FALLBACK_SCAN_MAX)
  for (let at = records.length - 1; at >= floor; at -= 1) {
    const record = records[at]
    const hit = lineOf(record)
    if (hit === undefined) continue
    const words = searchWordsOf(record.text)
    if (words.size === 0) continue
    const matched = []
    for (const w of words) {
      if (asked.has(w)) {
        matched.push(w)
        seenIn.set(w, (seenIn.get(w) ?? 0) + 1)
      }
    }
    docs.push({ at, hit, wordCount: words.size, matched })
  }
  if (docs.length === 0) return { results: [], hasMore: false }
  const avgLen = docs.reduce((s, d) => s + d.wordCount, 0) / docs.length
  const idf = w => Math.log(1 + (docs.length - seenIn.get(w) + 0.5) / (seenIn.get(w) + 0.5))
  const minHits = Math.min(2, asked.size)
  const scored = []
  for (const doc of docs) {
    if (doc.matched.length < minHits) continue
    const norm = BM25_K1 * (1 - BM25_B + BM25_B * doc.wordCount / Math.max(avgLen, 1))
    let score = 0
    for (const w of doc.matched) score += idf(w) * (BM25_K1 + 1) / (1 + norm)
    scored.push({ ...doc, score })
  }
  scored.sort((a, b) => (b.score - a.score) || (b.hit.seq - a.hit.seq))
  const page = scored.slice(offset, offset + SEARCH_MAX)
  return {
    results: page.map(doc => ({
      ...doc.hit,
      before: neighborOf(records, doc.at - 1, -1),
      after: neighborOf(records, doc.at + 1, 1),
    })),
    hasMore: false,
    approximate: true,
  }
}

// Newest first, every word must be in the line, at most SEARCH_MAX hits. Records are
// oldest first, as the ledger keeps them. `before` (oldest seq already shown) and
// `offset` continue into older hits. hasMore is true only when a further match
// exists: filling the page does not by itself mean the book was cut.
// Falls back to BM25 token ranking only when exact substring matching matches zero rows.
export function searchGroupBook(records, query, options) {
  const rawQuery = String(query ?? '').slice(0, QUERY_MAX)
  const terms = [...new Set(rawQuery.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, TERMS_MAX)
  if (terms.length === 0) return { results: [], hasMore: false }
  const lower = searchTextFor(records)
  const page = options ?? {}
  const offset = Number.isInteger(page.offset) && page.offset > 0 ? page.offset : 0
  const before = Number.isInteger(page.before) ? page.before : undefined
  const results = []
  let skipped = 0
  let exactMatchedAny = false
  let hasMore = false
  for (let at = records.length - 1; at >= 0; at -= 1) {
    const record = records[at]
    if (before !== undefined && !(Number.isInteger(record?.seq) && record.seq < before)) continue
    const hit = lineOf(record)
    if (hit === undefined) continue
    const text = lower(at, record.text)
    if (text === '' || !terms.every(term => text.includes(term))) continue
    exactMatchedAny = true
    if (skipped < offset) {
      skipped += 1
      continue
    }
    if (results.length === SEARCH_MAX) {
      hasMore = true
      break
    }
    results.push({
      ...hit,
      before: neighborOf(records, at - 1, -1),
      after: neighborOf(records, at + 1, 1),
    })
  }
  if (!exactMatchedAny && before === undefined) return fallbackRankGroupBook(records, rawQuery, { offset })
  return { results, hasMore }
}
