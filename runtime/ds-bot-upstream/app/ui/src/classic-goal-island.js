// Classic `/goal` status pod rendered inside DynamicIsland (desktop Classic Agent mode).
// Composes from the canonical `IslandPod` carrier instead of a bottom composer dock.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { GoalIcon, PauseIcon, ResumeIcon, TrashIcon } from '../../../ds-bot/src/client/icons.js'
import { IslandPod } from '../../../ds-bot/src/client/ui/island.js'
import { t } from '../../../ds-bot/src/client/i18n.js'

export function ClassicGoalIslandPod({ sessionId, goal, disabled = false, actions, onUpdated }) {
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  useEffect(() => () => { mountedRef.current = false }, [])
  useEffect(() => { setBusy(false) }, [sessionId])
  if (!goal || goal.phase === 'complete') return null

  const isArmed = goal.phase === 'active' && goal.activation !== 'disarmed'
  const phaseLabel = goal.phase === 'paused'
    ? t('Paused')
    : goal.phase === 'blocked'
      ? t('Blocked')
      : goal.activation === 'disarmed'
        ? t('Waiting to continue')
        : t('Goal')
  const roundText = Number.isSafeInteger(goal.maxGoalRounds) && goal.maxGoalRounds > 0
    ? `${goal.roundsStarted ?? 0}/${goal.maxGoalRounds}`
    : ''

  const runGoalAction = async (subcommand) => {
    if (disabled || busy || typeof actions?.runSessionCommand !== 'function') return
    const originSessionId = sessionId
    setBusy(true)
    try {
      const res = await actions.runSessionCommand(originSessionId, `/goal ${subcommand}`)
      if (mountedRef.current && sessionRef.current === originSessionId && res?.controls) {
        onUpdated?.(res.controls)
      }
    } catch (error) {
      if (mountedRef.current && sessionRef.current === originSessionId) {
        actions?.reportError?.(error, 'classic-goal')
      }
    } finally {
      if (mountedRef.current && sessionRef.current === originSessionId) {
        setBusy(false)
      }
    }
  }

  return h(IslandPod, {
    icon: h(GoalIcon),
    label: h(Fragment, null,
      h('span', { className: 'bt-cgoal-island-phase' }, phaseLabel),
      h('span', { className: 'bt-cgoal-island-obj' }, goal.objective)),
    meta: roundText || null,
    expandable: false,
    barClassName: 'bt-cgoal-island-bar',
    barAttrs: {
      'data-classic-goal-island': '',
      'data-phase': goal.phase,
      title: goal.phase === 'blocked' && goal.blockedReason?.message ? goal.blockedReason.message : goal.objective,
    },
    action: h('div', { className: 'bt-cgoal-island-acts' },
      isArmed
        ? h('button', {
          type: 'button',
          className: 'bt-cgoal-island-btn',
          disabled: disabled || busy,
          'aria-label': t('Pause goal'),
          title: t('Pause goal'),
          onClick: () => { void runGoalAction('pause') },
        }, h(PauseIcon))
        : h('button', {
          type: 'button',
          className: 'bt-cgoal-island-btn',
          disabled: disabled || busy,
          'aria-label': t('Resume goal'),
          title: t('Resume goal'),
          onClick: () => { void runGoalAction('resume') },
        }, h(ResumeIcon)),
      h('button', {
        type: 'button',
        className: 'bt-cgoal-island-btn',
        disabled: disabled || busy,
        'aria-label': t('Clear goal'),
        title: t('Clear goal'),
        onClick: () => { void runGoalAction('clear') },
      }, h(TrashIcon))),
  })
}
