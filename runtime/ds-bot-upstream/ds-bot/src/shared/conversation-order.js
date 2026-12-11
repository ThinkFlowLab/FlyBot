/** @param {unknown} value */
export function activityTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export function mergeActivityTime(previous, incoming) {
  return Math.max(activityTime(previous), activityTime(incoming)) || previous
}

/**
 * Compare explicit `pinOrder` values on pinned entries.
 * Finite numbers sort ascending ahead of entries without an explicit order.
 * @param {unknown} a
 * @param {unknown} b
 */
export function comparePinOrder(a, b) {
  const aHas = typeof a === 'number' && Number.isFinite(a)
  const bHas = typeof b === 'number' && Number.isFinite(b)
  if (aHas && bHas) return a - b
  if (aHas) return -1
  if (bHas) return 1
  return 0
}

/**
 * Equal timestamps keep the input order, so ties match in the list and its shortcuts.
 * Pinned entries with an explicit `pinOrder` sort ascending ahead of unranked pinned
 * entries; when `sections` is provided, pinned entries group by section order first
 * (ungrouped ahead of sections in list order) so section-scoped `pinOrder` values never
 * interleave in flat views. Ties and unpinned entries sort by recent activity descending.
 * @template {{ item: { pinned?: boolean, pinOrder?: number, sectionId?: string, createdAt?: number } }} Entry
 * @param {readonly Entry[]} entries
 * @param {(entry: Entry) => unknown} activityOf
 * @param {{ sections?: readonly { id: string }[] }} [options]
 */
export function orderConversations(entries, activityOf, options) {
  const sections = options?.sections
  const sectionIndex = Array.isArray(sections) && sections.length > 0
    ? new Map(sections.map((section, index) => [section.id, index]))
    : null
  const bucketOf = (item) => {
    if (!sectionIndex) return 0
    const secId = item.sectionId
    return typeof secId === 'string' && sectionIndex.has(secId) ? sectionIndex.get(secId) : -1
  }
  return entries
    .map(entry => ({ entry, at: activityTime(activityOf(entry)) || activityTime(entry.item.createdAt) }))
    .sort((a, b) => {
      const pinnedDiff = Number(Boolean(b.entry.item.pinned)) - Number(Boolean(a.entry.item.pinned))
      if (pinnedDiff !== 0) return pinnedDiff
      if (a.entry.item.pinned && b.entry.item.pinned) {
        const bucketDiff = bucketOf(a.entry.item) - bucketOf(b.entry.item)
        if (bucketDiff !== 0) return bucketDiff
        const orderDiff = comparePinOrder(a.entry.item.pinOrder, b.entry.item.pinOrder)
        if (orderDiff !== 0) return orderDiff
      }
      return b.at - a.at
    })
    .map(({ entry }) => entry)
}

/**
 * Compute the next id list after moving `dragId` before or after `targetId`.
 * Supports both same-list moves and cross-container insertions (when `dragId` is not yet
 * in `ids`). Returns `null` when the move is invalid or leaves `ids` unchanged.
 * @param {readonly string[]} ids
 * @param {string} dragId
 * @param {string} targetId
 * @param {'before' | 'after'} pos
 * @returns {string[] | null}
 */
export function reorderIdList(ids, dragId, targetId, pos) {
  if (!dragId || !targetId || dragId === targetId) return null
  if (pos !== 'before' && pos !== 'after') return null
  if (!ids.includes(targetId)) return null
  const without = ids.filter(id => id !== dragId)
  const insertBase = without.indexOf(targetId)
  if (insertBase < 0) return null
  const insertAt = pos === 'after' ? insertBase + 1 : insertBase
  const next = [...without.slice(0, insertAt), dragId, ...without.slice(insertAt)]
  if (next.length === ids.length && next.every((id, index) => id === ids[index])) return null
  return next
}
