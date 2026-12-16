// Pure member-work & room-approval helpers shared by member-status.js and the desktop
// lazy wrapper (eliminates duplicated logic without pulling UI components eagerly).

const NO_WORK = { bots: {}, rooms: {}, approvals: [] }
const NO_COMPUTER = { asks: {} }

// Pending approvals belonging to this group alone: DSH tool approvals and computer
// app-access consents raised from members' hidden group Sessions, oldest first.
export function roomApprovals(room, work = NO_WORK, computer = NO_COMPUTER, roster = { byId: {} }) {
  if (!room) return []
  const byId = roster?.byId ?? {}
  const members = new Set(room.members ?? [])
  const tools = (work?.approvals ?? [])
    .filter(entry => entry.roomId === room.id && entry.answerable && byId[entry.botId] && members.has(entry.botId))
    .map(entry => ({ kind: 'tool', id: entry.id, botId: entry.botId, bot: byId[entry.botId], at: entry.at ?? 0, approval: entry }))
  const apps = Object.values(computer?.asks ?? {})
    .filter(ask => ask.roomId === room.id && byId[ask.botId] && members.has(ask.botId))
    .map(ask => ({ kind: 'computer-app', id: ask.id, botId: ask.botId, bot: byId[ask.botId], at: ask.at ?? 0, ask }))
  return [...tools, ...apps].sort((a, b) => a.at - b.at)
}

// Fast count matching `memberWorkIslandModel` so HeaderPill decides whether to
// mount the lazy MemberWorkIslandPod without pulling UI components in while idle.
export function memberWorkCount({ room, bot, roomWork = [], roomApprovalsRaw = [], roomComputerAsksRaw = [], botAwayWork = [], roster = { byId: {} } }) {
  if (room) {
    const byId = roster?.byId ?? {}
    const seen = new Set()
    let count = 0
    for (const id of room.members ?? []) {
      if (seen.has(id)) continue
      seen.add(id)
      if (!byId[id]) continue
      const approvals = roomApprovalsRaw.filter(entry => entry.botId === id && entry.roomId === room.id)
      const computerAsks = roomComputerAsksRaw.filter(ask => ask.botId === id && ask.roomId === room.id)
      if (approvals.length > 0 || computerAsks.length > 0) {
        if (approvals.some(item => !item.answerable)) count += 1
        continue
      }
      const local = roomWork.find(entry => entry.botId === id)
      if (local && local.speaking !== true) count += 1
    }
    return count
  }
  if (bot) return botAwayWork.length
  return 0
}
