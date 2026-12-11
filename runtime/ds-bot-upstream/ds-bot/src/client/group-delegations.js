// Read-only list of room-visible group delegations (active and recent settled)
// shown in group Details. Private delegations and internal anchors are filtered
// out by the host before reaching the client.

import { createElement as h, useState } from 'react'
import { Elapsed } from './cells.js'
import { t } from './i18n.js'
import { BotMark } from './mark.js'
import { elapsedLabel } from './text.js'

const TERMINAL_STATUSES = new Set(['done', 'failed', 'stopped'])
const HELD_STATUSES = new Set(['paused', 'needs_verification'])
const RECENT_VISIBLE = 5
const EMPTY_DELEGATIONS = []

const STATUS_KEY = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  paused: 'Paused',
  needs_verification: 'Needs check',
  stopping: 'Stopping',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
}

export const isTerminalDelegation = status => TERMINAL_STATUSES.has(status)

export const delegationDurationText = (entry) => {
  if (!Number.isFinite(entry?.startedAt) || !Number.isFinite(entry?.finishedAt)) return null
  return elapsedLabel(Math.max(1000, entry.finishedAt - entry.startedAt))
}

const avatarStateOf = (status) => {
  if (TERMINAL_STATUSES.has(status)) return 'idle'
  if (HELD_STATUSES.has(status)) return 'alert'
  return 'work'
}

export function GroupDelegations({ room, roster, actions, useWork }) {
  const raw = useWork(work => work?.delegations?.[room.id] ?? EMPTY_DELEGATIONS)
  const [showAll, setShowAll] = useState(false)
  const entries = Array.isArray(raw) ? raw : EMPTY_DELEGATIONS
  if (entries.length === 0) return null

  const active = entries.filter(entry => !TERMINAL_STATUSES.has(entry.status))
  const settled = entries.filter(entry => TERMINAL_STATUSES.has(entry.status))
  const visibleSettled = showAll ? settled : settled.slice(0, RECENT_VISIBLE)
  const shown = [...active, ...visibleSettled]

  const jumpToResult = (resultSeq) => {
    const sessionIds = [
      ...new Set([room.sessionId, room.id, ...(room.ownParts ?? [])].filter(Boolean)),
    ]
    actions.openSession(room.sessionId ?? room.id, {
      group: true,
      role: 'response',
      messageId: `line:${resultSeq}`,
      sessionIds,
    })
    if (typeof document !== 'undefined' && document.querySelector('[data-rightbar-fullscreen]')) {
      actions.closeOverlay?.()
    }
    if (typeof document !== 'undefined' && document.querySelector('.bt-panel[data-overlay]')) {
      actions.closePanel?.()
    }
  }

  return h('div', { className: 'bt-delegations' },
    h('div', { className: 'bt-delegations-head' },
      h('div', { className: 'bt-section-title' }, t('Delegations')),
      active.length > 0 ? h('span', { className: 'bt-delegations-count' }, String(active.length)) : null),
    h('div', { className: 'bt-delegation-list', role: 'list' }, shown.map((entry) => {
      const bot = roster.byId[entry.botId] ?? { id: entry.botId ?? '', name: t('a Bot'), color: 'gray' }
      const terminal = TERMINAL_STATUSES.has(entry.status)
      const duration = terminal ? delegationDurationText(entry) : null
      const statusText = t(STATUS_KEY[entry.status] ?? entry.status)
      return h('div', {
        key: entry.id,
        className: 'bt-delegation',
        role: 'listitem',
        'data-status': entry.status,
      },
        h('div', { className: 'bt-delegation-main' },
          h(BotMark, { bot, size: 22, state: avatarStateOf(entry.status) }),
          h('span', { className: 'bt-delegation-who' }, bot.name),
          h('span', { className: 'bt-delegation-status' }, statusText)),
        h('div', { className: 'bt-delegation-meta' },
          terminal
            ? (duration ? h('span', { className: 'bt-delegation-time' }, duration) : null)
            : (Number.isFinite(entry.startedAt) && entry.startedAt > 0
              ? h(Elapsed, { at: entry.startedAt, dot: false, className: 'bt-delegation-time' })
              : null),
          Number.isInteger(entry.resultSeq)
            ? h('button', {
              type: 'button',
              className: 'bt-delegation-link',
              onClick: () => jumpToResult(entry.resultSeq),
            }, t('View result'))
            : null))
    })),
    settled.length > RECENT_VISIBLE
      ? h('button', {
        type: 'button',
        className: 'bt-more',
        onClick: () => setShowAll(value => !value),
      }, showAll ? t('Show less') : t('Show all ({count})', { count: settled.length }))
      : null)
}

export const DELEGATIONS_CSS = `
.bt-delegations{display:flex;flex-direction:column;gap:4px}
.bt-delegations-head{display:flex;align-items:center;gap:6px}
.bt-delegations-head>.bt-section-title{margin:0}
.bt-delegations-count{padding:0 6px;border-radius:999px;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;background:var(--bt-tag-bg);color:var(--bt-tag-ink)}
.bt-delegation-list{display:flex;flex-direction:column;gap:4px}
.bt-delegation{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:12px;background:var(--bt-hover)}
.bt-delegation-main{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.bt-delegation-who{font-size:13px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-delegation-status{flex:none;padding:0 6px;border-radius:999px;font-size:11px;line-height:16px;background:var(--bt-tag-bg);color:var(--bt-tag-ink)}
.bt-delegation[data-status=running] .bt-delegation-status,.bt-delegation[data-status=queued] .bt-delegation-status{color:color-mix(in srgb,var(--bt-green) 72%,var(--bt-ink))}
.bt-delegation[data-status=waiting] .bt-delegation-status{color:var(--bt-accent)}
.bt-delegation[data-status=paused] .bt-delegation-status,.bt-delegation[data-status=needs_verification] .bt-delegation-status{color:var(--bt-warn)}
.bt-delegation[data-status=failed] .bt-delegation-status{color:var(--bt-danger)}
.bt-delegation[data-status=done] .bt-delegation-status,.bt-delegation[data-status=stopped] .bt-delegation-status{color:var(--bt-ink-2)}
.bt-delegation-meta{display:flex;align-items:center;gap:8px;flex:none}
.bt-delegation-time{font-size:11px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-delegation-link{border:0;background:transparent;padding:2px 4px;border-radius:6px;font:inherit;font-size:11px;color:var(--bt-accent);cursor:pointer;white-space:nowrap}
.bt-delegation-link:hover{background:var(--bt-hover);text-decoration:underline}
.bt-delegation-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
`
