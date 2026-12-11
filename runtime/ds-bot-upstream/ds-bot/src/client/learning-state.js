// Lightweight pending-learning hook & failed-answer memory shared by learning-card.js
// and the desktop lazy wrapper without pulling the full card renderer eagerly.
import { useEffect } from 'react'
import { answerKeepsCard } from './learning-card-model.js'
import { lruGet, lruSet } from './lru.js'
import { currentPart } from './text.js'

export const failedAnswers = new Map()
const MAX_FAILED_ANSWERS = 128

export const recordFailedAnswer = (proposal, failure) => {
  if (answerKeepsCard(failure)) lruSet(failedAnswers, proposal.id, { proposal, error: failure?.message ?? String(failure) }, MAX_FAILED_ANSWERS)
  else failedAnswers.delete(proposal.id)
}

export const clearFailedAnswer = (id) => {
  failedAnswers.delete(id)
}

export const failedAnswerError = id => lruGet(failedAnswers, id)?.error

export function usePendingLearning(sessionId, useRoster) {
  const roster = useRoster(value => value)
  const bot = roster.byId?.[sessionId]
  const proposals = bot && currentPart(bot) === sessionId ? roster.learning?.[bot.id] ?? [] : []
  const settledIds = (bot === undefined ? [] : roster.learningSettled?.[bot.id] ?? []).map(entry => entry.id)
  useEffect(() => {
    if (settledIds.length === 0) return
    for (const id of settledIds) failedAnswers.delete(id)
  }, [settledIds.join('|')])
  return { proposals, onFailure: recordFailedAnswer, onResolved: clearFailedAnswer }
}
