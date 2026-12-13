import { createElement as h, useEffect, useState } from 'react'
import { call } from './api.js'
import { Elapsed } from './cells.js'
import { t } from './i18n.js'
import { BotMark } from './mark.js'
import { MemberApprovals, StopMemberWork, useMemberWork } from './member-status.js'
import { dayLabel, elapsedLabel } from './text.js'
import { Dialog } from './ui/dialog.js'

const STATUS = {
  starting: 'Starting', running: 'Running', approval: 'Waiting for your approval',
  input: 'Waiting for your answer', waiting: 'Waiting', blocked: 'Blocked',
  done: 'Done', stopped: 'Stopped', failed: 'Failed', ended: 'Ended',
}
const TOOL_STATUS = { running: 'Running', done: 'Done', failed: 'Failed', ended: 'Ended' }
const LIVE = new Set(['starting', 'running', 'approval', 'input', 'waiting', 'blocked'])

function ActivitySection({ title, text }) {
  return text ? h('section', null, h('h3', null, title), h('p', null, text)) : null
}

export function GroupActivityDialog({ selection, room, bot, actions, useWork, useComputer, readOnly }) {
  const [snapshot, setSnapshot] = useState(null)
  const [error, setError] = useState(null)
  const { entries } = useMemberWork(room, useWork, useComputer)
  const { roomId, botId, since, switching } = selection
  const entry = entries.find(item => item.id === botId)
  useEffect(() => {
    const controller = new AbortController()
    let timer
    let handle
    const load = async () => {
      try {
        const next = await call('session-page', { groupActivity: { roomId, botId, since, switching, handle } }, controller.signal)
        if (controller.signal.aborted) return
        handle = next.handle
        setSnapshot(next)
        setError(null)
        if (!LIVE.has(next.status)) return
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(failure.message)
        if (failure.code === 'bot/not-found' || failure.code === 'bot/refused') return
      }
      timer = setTimeout(load, document.hidden ? 8000 : 1500)
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [selection])
  const close = actions.closeGroupActivity
  const canAct = !error && !readOnly
  const pinned = { roomId, botId, handle: snapshot?.handle }
  const scopedActions = {
    ...actions,
    stopMemberWork: () => call('session-group-activity-stop', pinned),
    answerApproval: (id, choice) => call('session-group-activity-answer', { ...pinned, id, choice }),
  }
  const approvals = canAct && snapshot?.status === 'approval' && entry?.state === 'ask'
    ? entry.approvals.filter(item => snapshot.approvalIds.includes(item.id)).map(item => ({ ...item, alwaysAllow: undefined }))
    : []
  const rows = snapshot?.rows ?? []
  const started = snapshot?.startedAt
  const finished = snapshot?.finishedAt
  return h(Dialog, {
    label: t('View {name}’s group activity', { name: bot.name }), title: h('span', { className: 'bt-group-activity-title' },
      h(BotMark, { bot, size: 24 }), t('Activity for {name}', { name: bot.name })),
    onClose: close, focusTrap: true, size: 'lg',
    footer: [
      canAct && snapshot?.canStop ? h(StopMemberWork, { key: 'stop', room, bot, entry: { here: true, state: 'work' }, actions: scopedActions }) : null,
      h('button', { key: 'chat', type: 'button', className: 'bt-soft', onClick: () => { close(); actions.openSession(bot.id) } },
        t("Open {name}'s chat", { name: bot.name })),
    ],
  },
  h('div', { className: 'bt-group-activity-body' },
    h('div', { className: 'bt-group-activity-state' },
      h('span', null, room.name), h('strong', { role: 'status' }, snapshot ? t(STATUS[snapshot.status] ?? snapshot.status) : t('Loading…')),
      Number.isFinite(started) ? h('time', { dateTime: new Date(started).toISOString() }, dayLabel(started)) : null,
      Number.isFinite(finished) && Number.isFinite(started) ? h('span', null, elapsedLabel(Math.max(0, finished - started)))
        : Number.isFinite(started) ? h(Elapsed, { at: started, dot: false }) : null),
    error ? h('p', { role: 'alert' }, error) : null,
    h(ActivitySection, { title: t('Group message'), text: snapshot?.trigger }),
    h(ActivitySection, { title: t('Assignment'), text: snapshot?.goal }),
    h(ActivitySection, { title: t('Recent error'), text: snapshot?.recentError }),
    approvals.length ? h(MemberApprovals, { entry: { state: 'ask', approvals }, bot, actions: scopedActions }) : null,
    snapshot ? h('section', null,
      h('h3', null, Number.isInteger(snapshot.step) ? t('Execution · Step {step}', { step: snapshot.step }) : t('Execution')),
      snapshot.truncated ? h('p', null, t('Showing recent activity only.')) : null,
      rows.length ? h('ol', { className: 'bt-group-activity-log' }, rows.map(row => h('li', { key: row.seq },
        h('div', { className: 'bt-group-activity-row' },
          h('strong', null, row.kind === 'tool' ? (row.name || t('Tool call')) : t('Bot output')),
          row.status ? h('span', null, t(TOOL_STATUS[row.status] ?? row.status)) : null,
          Number.isInteger(row.step) ? h('span', null, t('Step {step}', { step: row.step })) : null),
        row.text ? h('p', null, row.text) : null)))
        : h('p', null, t('No execution steps recorded yet.'))) : null))
}

export const GROUP_ACTIVITY_CSS = `
.bt-activity-open{max-width:100%;border:0;background:none;border-radius:8px;padding:3px 6px;font:inherit;text-align:start;cursor:pointer}
.bt-activity-open:hover{background:var(--bt-hover)}
.bt-activity-open:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-group-activity-title,.bt-group-activity-state,.bt-group-activity-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-group-activity-body{display:grid;gap:16px;overflow:auto;min-height:0;padding:12px 16px 4px;font-size:13px;line-height:18px;overflow-wrap:anywhere}
.bt-group-activity-state,.bt-group-activity-row>span{color:var(--bt-ink-2)}
.bt-group-activity-state strong{color:var(--bt-ink)}
.bt-group-activity-body h3{margin:0 0 4px;font-size:13px;line-height:18px;font-weight:600}
.bt-group-activity-body p{margin:0;white-space:pre-wrap}
.bt-group-activity-log{display:grid;gap:6px;list-style:none;margin:0;padding:0}
.bt-group-activity-log li{padding:8px 12px;border:1px solid var(--bt-line-2);border-radius:12px}
.bt-group-activity-log li>p{margin-top:4px;max-height:144px;overflow:auto}
`
