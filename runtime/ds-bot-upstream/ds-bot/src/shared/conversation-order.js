/** @param {unknown} value */
export function activityTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export function mergeActivityTime(previous, incoming) {
  return Math.max(activityTime(previous), activityTime(incoming)) || previous
}

/**
 * Equal timestamps keep the input order, so ties match in the list and its shortcuts.
 * @template {{ item: { pinned?: boolean, createdAt?: number } }} Entry
 * @param {readonly Entry[]} entries
 * @param {(entry: Entry) => unknown} activityOf
 */
export function orderConversations(entries, activityOf) {
  return entries
    .map(entry => ({ entry, at: activityTime(activityOf(entry)) || activityTime(entry.item.createdAt) }))
    .sort((a, b) => Number(Boolean(b.entry.item.pinned)) - Number(Boolean(a.entry.item.pinned)) || b.at - a.at)
    .map(({ entry }) => entry)
}
