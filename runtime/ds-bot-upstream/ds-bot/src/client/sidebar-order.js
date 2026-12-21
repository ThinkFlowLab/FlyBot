import { activityTime, orderConversations } from '../shared/conversation-order.js'
import { currentPart } from './text.js'

export function orderedTeamEntries(roster, updatedAtOf) {
  const entries = [
    ...(roster.bots ?? []).filter(bot => bot.id !== roster.mainBotId).map(item => ({ kind: 'bot', item })),
    ...(roster.rooms ?? []).map(item => ({ kind: 'room', item })),
    ...(roster.agents ?? []).map(item => ({ kind: 'agent', item })),
  ]
  return orderConversations(entries, ({ kind, item }) => {
    if (kind !== 'agent') {
      const savedAt = kind === 'bot' ? roster.botTails?.[item.id]?.lastAt : item.lastAt
      return Math.max(activityTime(updatedAtOf(currentPart(item))), activityTime(savedAt))
    }
    const ids = Array.isArray(item.sessions) ? item.sessions : []
    return ids.reduce((latest, id) => Math.max(latest, activityTime(updatedAtOf(id))), 0)
  }, { sections: roster.sections })
}
