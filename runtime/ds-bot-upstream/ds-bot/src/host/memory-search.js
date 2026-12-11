// Ranking saved entries against a question. Entries are few, so this runs in memory over
// the scopes the caller may read: visibility is settled before anything is scored. FTS5's
// trigrams, which the chat index uses, cannot match a Chinese word of two characters.
import { searchWordsOf } from './memory-entries.js'

const K1 = 1.2
const B = 0.75
// Non-enumerable corpus metadata attached to ranked hits so callers comparing the public
// 4-key shape `{ entry, score, hits, covers }` stay unaffected while `pickRecalled` sees
// exact corpus size and document frequency.
const RANK_META = Symbol('rankMeta')

export const entryWords = entry => searchWordsOf(`${entry.text} ${entry.file?.topic ?? ''}`)

// An entry may bring its words along, worked out once while its file is unchanged.
export function rankEntries(entries, query) {
  const asked = searchWordsOf(query)
  if (asked.size === 0) return []
  const docs = entries.map(entry => ({ entry, words: entry.words ?? entryWords(entry), hits: [] }))
  const average = docs.reduce((sum, doc) => sum + doc.words.size, 0) / Math.max(docs.length, 1)
  const seenIn = new Map()
  for (const doc of docs) for (const word of doc.words) if (asked.has(word)) {
    doc.hits.push(word)
    seenIn.set(word, (seenIn.get(word) ?? 0) + 1)
  }
  const idf = word => Math.log(1 + (docs.length - seenIn.get(word) + 0.5) / (seenIn.get(word) + 0.5))
  return docs.flatMap((doc) => {
    const hits = doc.hits
    if (hits.length === 0) return []
    const norm = K1 * (1 - B + B * doc.words.size / Math.max(average, 1))
    let score = 0
    let bestDf = Infinity
    for (const word of hits) {
      const df = seenIn.get(word)
      score += idf(word) * (K1 + 1) / (1 + norm)
      if (df < bestDf) bestDf = df
    }
    const item = { entry: doc.entry, score, hits: hits.length, covers: hits.length / doc.words.size }
    Object.defineProperty(item, RANK_META, { value: { corpusSize: docs.length, bestDf } })
    return [item]
  }).sort((a, b) => b.score - a.score)
}

// What the turn's first step brings along: only what shares enough signal with what was said,
// without disqualifying informative multi-clause CJK or English entries via raw doc length,
// and allowing a single highly distinctive rare entity (e.g. "Redis", "高铁", "海鲜", "国航")
// on larger corpora while blocking generic low-IDF collisions.
const AUTO_MIN_HITS = 2
const AUTO_MIN_COVER = 0.3
const AUTO_MIN_QUERY_COVER = 0.35
const AUTO_MIN_MULTI_HITS = 3
const AUTO_MIN_MULTI_SCORE = 2.5
const AUTO_HIGH_SCORE = 4.0
const AUTO_SINGLE_ENTITY_MIN_CORPUS = 10
const AUTO_SINGLE_ENTITY_MAX_DF = 2
const AUTO_SINGLE_ENTITY_MAX_SCORE = 2.5

// Maximum IDF of a unique term (df = 1) in a corpus of size N.
const uniqueIdf = corpusSize => Math.log(1 + (corpusSize - 0.5) / 1.5)
// Corpus-size-aware BM25 score floors: filter out low-IDF generic term collisions on larger
// corpora while keeping rare-term matches reachable on smaller corpora.
const queryCoverFloor = corpusSize => (corpusSize >= 4 ? 2.2 : corpusSize === 3 ? 1.4 : corpusSize === 2 ? 0.8 : 0.4)
const docCoverFloor = corpusSize => (corpusSize >= 6 ? 1.8 : 0)
const singleEntityFloor = corpusSize => Math.min(AUTO_SINGLE_ENTITY_MAX_SCORE, 0.75 * uniqueIdf(corpusSize))

export function pickRecalled(ranked, max, query) {
  if (ranked.length === 0) return []
  const askedSize = query === undefined ? 0 : searchWordsOf(query).size
  const defaultCorpusSize = ranked[0]?.[RANK_META]?.corpusSize ?? ranked.length
  return ranked.filter((hit) => {
    const meta = hit[RANK_META]
    const corpusSize = meta?.corpusSize ?? defaultCorpusSize
    const bestDf = meta?.bestDf ?? Infinity
    if (hit.hits < AUTO_MIN_HITS) {
      // Allow a single rare entity hit when the corpus is large enough to prove rarity (IDF).
      return hit.hits === 1
        && corpusSize >= AUTO_SINGLE_ENTITY_MIN_CORPUS
        && bestDf <= AUTO_SINGLE_ENTITY_MAX_DF
        && bestDf / corpusSize <= 0.1
        && hit.score >= singleEntityFloor(corpusSize)
    }
    if (hit.covers >= AUTO_MIN_COVER && hit.score >= docCoverFloor(corpusSize)) return true
    if (askedSize > 0 && hit.hits / askedSize >= AUTO_MIN_QUERY_COVER && hit.score >= queryCoverFloor(corpusSize)) return true
    if (hit.hits >= AUTO_MIN_MULTI_HITS && hit.score >= AUTO_MIN_MULTI_SCORE) return true
    return hit.score >= AUTO_HIGH_SCORE
  }).slice(0, max)
}
