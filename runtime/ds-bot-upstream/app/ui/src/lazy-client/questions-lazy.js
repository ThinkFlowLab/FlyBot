// Desktop-only lazy wrapper for questions.js (~21 KB).
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/questions.js'),
  /\/questions(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyAskUserCell = createRetryableLazy(loadMod, m => m.AskUserCell)
const LazySettledQuestion = createRetryableLazy(loadMod, m => m.SettledQuestion)
const LazyQuestionDock = createRetryableLazy(loadMod, m => m.QuestionDock)

export function AskUserCell(props) {
  return h(Suspense, { fallback: null }, h(LazyAskUserCell, props))
}
export function SettledQuestion(props) {
  return h(Suspense, { fallback: null }, h(LazySettledQuestion, props))
}
export function QuestionDock(props) {
  const everActiveRef = useRef(false)
  const hasQuestion = props.useRoster(value => value.questions?.[props.sessionId] !== undefined)
  if (hasQuestion) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyQuestionDock, props))
}
