// Pure group-goal derivation helpers shared by goal.js, cells.js, header.js,
// composer.js, details-drawer.js, and the desktop lazy wrapper (single source of truth).
import { t } from './i18n.js'

const REPORTED = new Set(['reported', 'done'])
const RUNNING = new Set(['active', 'paused'])

export const isTaskReported = status => REPORTED.has(status)
export const isGoalRunning = status => RUNNING.has(status)

// The admin runs a goal, so a goal needs one among the members.
export const hasGoalAdmin = (room, roster) => room !== undefined
  && room.members?.includes(room.admin) === true && roster.byId?.[room.admin] !== undefined

// A draft is allowed while no goal is in flight; a finished one is archived away.
export const canSetGoal = (room, roster) => hasGoalAdmin(room, roster)
  && room.goal?.status !== 'active' && room.goal?.status !== 'paused'

// What the island and panel draw, as plain data: goal + live room work in, the
// capsule number, the bar's label, the stage segments, the faces and the
// panel's stage rows out.
export function goalView(goal, { roster = {}, roomWork = [] } = {}) {
  if (goal === null || goal === undefined) return null
  const stages = goal.stages ?? []
  const count = stages.length
  const at = goal.current
  const current = RUNNING.has(goal.status) ? stages[at] : undefined
  const checking = current !== undefined && (current.tasks ?? []).every(task => REPORTED.has(task.status))
  // The capsule counts the stage the goal is at, not the stages done.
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
  // A member at work in this room shows as working even before its task does.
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

// The transcript's one event line per goal change.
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
