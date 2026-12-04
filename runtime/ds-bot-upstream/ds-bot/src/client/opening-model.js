// Pure model selector for the OpeningCover overlay (split from opening.js so desktop
// lazy overlays can compute the exact same cover model without eagerly pulling opening.js).
export function openingModel({ pending, current, roster }) {
  if (!pending || pending.target === undefined) return null
  if (current === pending.target) return null
  const bot = roster?.byId?.[pending.id]
  const room = roster?.roomsById?.[pending.id]
  // Moving to a fresh part of the same Bot or group chat is already showing that
  // conversation, so keep it visible until the fresh part lands instead of flashing
  // a full-screen cover over it. If the earlier part is archived first (`current`
  // clears), or if the wait failed, the cover steps in so the failure and recovery
  // button are never hidden behind an earlier segment.
  if (pending.failed !== true && current !== null && current !== undefined) {
    if (bot !== undefined && roster?.byId?.[current]?.id === bot.id) return null
    if (room !== undefined && roster?.roomsById?.[current]?.id === room.id) return null
  }
  return {
    id: pending.id,
    target: pending.target,
    name: bot?.name ?? room?.name ?? pending.name ?? '',
    bot,
    group: room !== undefined,
    slow: pending.slow === true,
    failed: pending.failed === true,
    reason: pending.failed === true ? (pending.reason ?? 'missing') : undefined,
  }
}
