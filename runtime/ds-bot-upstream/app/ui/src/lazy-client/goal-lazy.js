// Desktop-only lazy wrapper for goal.js (~34 KB): keeps lightweight pure
// helpers (`goalView`, `goalEventText`, `hasGoalAdmin`, `canSetGoal`) synchronous while
// splitting `GoalIsland` into an on-demand chunk.
import { createElement as h, Suspense } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const REPORTED = new Set(['reported', 'done'])
const RUNNING = new Set(['active', 'paused'])

export const hasGoalAdmin = (room, roster) => room !== undefined
  && room.members?.includes(room.admin) === true && roster.byId?.[room.admin] !== undefined

export const canSetGoal = (room, roster) => hasGoalAdmin(room, roster)
  && room.goal?.status !== 'active' && room.goal?.status !== 'paused'

export function goalView(goal, { roster = {}, roomWork = [] } = {}) {
  if (goal === null || goal === undefined) return null
  const stages = goal.stages ?? []
  const count = stages.length
  const at = goal.current
  const current = RUNNING.has(goal.status) ? stages[at] : undefined
  const checking = current !== undefined && (current.tasks ?? []).every(task => REPORTED.has(task.status))
  const number = goal.status === 'drafting' ? undefined
    : goal.status === 'stopped' ? stages.filter(stage => stage.status === 'passed').length
      : current !== undefined ? at + 1
        : count
  const barLabel =
    goal.status === 'drafting' ? t('Aligning the goal with you')
      : goal.status === 'stopped' ? t('Stopped')
        : goal.status === 'complete' ? t('Goal reached')
          : goal.status === 'paused' ? (current ? t('Paused · {title}', { title: current.title }) : t('Paused'))
            : goal.idle === true ? (current ? t('Waiting for you · {title}', { title: current.title }) : t('Waiting for you'))
              : current === undefined ? t('Final check')
                : checking ? t('Checking · {title}', { title: current.title })
                  : current.title
  const segments = stages.map((stage, i) => (stage.status === 'passed' ? 'done'
    : i === at && goal.status === 'paused' ? 'paused'
      : i === at && goal.status === 'active' ? (checking ? 'checking' : 'current')
        : 'todo'))
  const working = new Set((roomWork ?? []).map(entry => entry.botId))
  const seen = new Set()
  const faces = (current?.tasks ?? [])
    .filter((task) => {
      if (seen.has(task.botId) || roster.byId?.[task.botId] === undefined) return false
      seen.add(task.botId)
      return true
    })
    .map(task => ({ bot: roster.byId[task.botId], working: working.has(task.botId) || task.status === 'working' }))
  const stageViews = stages.map((stage, i) => ({
    n: i + 1,
    title: stage.title,
    acceptance: stage.acceptance,
    status: stage.status,
    kind: stage.status === 'passed' ? 'passed'
      : i === at && RUNNING.has(goal.status) ? 'current'
        : 'upcoming',
    tasks: (stage.tasks ?? []).map(task => ({ bot: roster.byId?.[task.botId], task: task.task, status: task.status })),
    evidence: stage.evidence,
    reworks: stage.reworks ?? 0,
    feedback: stage.feedback,
  }))
  return {
    status: goal.status, idle: goal.idle === true, title: goal.title ?? '',
    number, count, segments, barLabel, faces, stages: stageViews,
  }
}

export function goalEventText(reply) {
  switch (reply?.event) {
    case 'draft': return t('Setting a goal')
    case 'start': return t('Goal set: {title} · {count} stages', { title: reply.title, count: reply.count })
    case 'pass': return reply.next === undefined
      ? t('All {count} stages passed', { count: reply.count })
      : t('Stage {n} passed · now stage {m}: {next}', { n: reply.stage, m: (reply.stage ?? 0) + 1, next: reply.next })
    case 'rework': return t('Stage {n} sent back for rework', { n: reply.stage })
    case 'revise': return t('Goal updated')
    case 'pause': return t('Goal paused')
    case 'resume': return t('Goal resumed')
    case 'complete': return t('Goal reached: {title}', { title: reply.title })
    case 'stop': return t('Goal stopped')
    default: return reply?.title ?? ''
  }
}

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/goal.js'),
  /\/goal(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyGoalIsland = createRetryableLazy(loadMod, m => m.GoalIsland)

export function GoalIsland(props) {
  return h(Suspense, { fallback: props.pill ?? null }, h(LazyGoalIsland, props))
}
