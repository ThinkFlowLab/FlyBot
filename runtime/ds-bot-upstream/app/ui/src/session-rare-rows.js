// Rarely-rendered transcript rows split out of eager session-chat.js so normal
// cold start only pays for user/assistant rows and loads compaction, trigger, event,
// context-injection, status, and model-retry rows on demand.
import { createElement as h, memo, useEffect, useMemo, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { ChangesCard } from '../../../ds-bot/src/client/changes-card.js'
import { isAuthLikeFailure } from '../../../ds-bot/src/client/diagnostics.js'
import { SaveFileAction } from '../../../ds-bot/src/client/file-save.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronDownIcon, ChevronRightIcon, FolderIcon, LayersIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark, RoomAvatar } from '../../../ds-bot/src/client/mark.js'
import { clockLabel, elapsedLabel, messageClock } from '../../../ds-bot/src/client/text.js'
import { EventGroup } from '../../../ds-bot/src/client/transcript-grouping.js'
import { FailureCell, failureText } from '../../../ds-bot/src/client/turn-error.js'
import { DeepView, DeepViewFileRows } from '../../../ds-bot/src/client/ui/deep-view.js'
import { DeliveredImage } from './delivered-image.js'

export const CompactionRow = memo(function CompactionRow({ row }) {
  const [open, setOpen] = useState(false)
  const hasSummary = typeof row.summary === 'string' && row.summary !== ''
  const label = Number.isInteger(row.shadowedItemCount) && row.shadowedItemCount > 0
    ? t('{count} earlier messages compacted', { count: row.shadowedItemCount })
    : t('Conversation compacted')
  return h('div', { className: 'dsb-compaction', role: 'separator', 'data-open': open || undefined },
    h('div', { className: 'dsb-compaction-bar' },
      hasSummary
        ? h('button', {
          type: 'button',
          className: 'dsb-compaction-pill',
          'aria-expanded': open,
          onClick: () => setOpen(value => !value),
        },
        h('span', null, label),
        h('span', { className: 'dsb-compaction-chev', 'aria-hidden': true }, h(ChevronRightIcon)))
        : h('span', { className: 'dsb-compaction-pill', 'data-static': '' }, label)),
    open && hasSummary
      ? h(DeepView, { settled: true, className: 'dsb-compaction-summary', ariaLabel: label },
          h('div', { className: 'dsb-compaction-summary-text' }, row.summary))
      : null)
})

export const SessionEventRow = memo(function SessionEventRow({ row, selfId, roster, actions, classic = false }) {
  switch (row.eventKind) {
    case 'update': return h('div', { className: 'bt-event' }, t('Profile updated'))
    case 'resume': return h('div', { className: 'bt-event' }, t('Picked up its work after a restart'))
    case 'retry': return h('div', { className: 'bt-event' }, t('Asked to make the tool call it wrote as text'))
    case 'continue': return h('div', { className: 'bt-event' }, t('Went on after the failed turn'))
    case 'schedule': {
      const label = row.text ? t('Scheduled task: {text}', { text: row.text }) : t('Routine started')
      const body = typeof row.fullText === 'string' ? row.fullText.trim() : ''
      if (!classic || body === '') return h('div', { className: 'bt-event' }, label)
      return h('details', { className: 'dsb-trigger-row dsb-schedule-trigger', 'data-turn-trigger': 'schedule' },
        h('summary', { className: 'dsb-trigger-head' },
          h('span', { className: 'dsb-trigger-title' }, label),
          Number.isFinite(row.time) ? h('span', { className: 'dsb-trigger-time', title: clockLabel(row.time) }, messageClock(row.time)) : null,
          h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
        h('div', { className: 'dsb-trigger-body' }, body))
    }
    case 'report': {
      const room = roster.roomsById?.[row.roomId]
      return h('div', { className: 'bt-event' },
        h('span', null, t('Replies from')),
        room ? h('button', { type: 'button', onClick: () => actions.openSession(room.id) }, h(RoomAvatar, { room, roster, size: 16 }), room.name) : h('span', null, t('a group chat')))
    }
    case 'request':
    case 'reply':
    case 'stopped':
    case 'cancelled':
    case 'note':
    case 'ask_back':
    case 'answer': {
      const sender = roster.byId?.[row.botId] ?? { id: row.botId, name: row.name ?? t('a Bot'), color: 'gray' }
      const prefix = {
        stopped: t('Stopped by'),
        cancelled: t('Cancelled by'),
        note: t('Note from'),
        ask_back: t('Question from'),
        answer: t('Answer from'),
        reply: t('Reply from'),
      }[row.eventKind] ?? t('Message from')
      return h('div', { className: 'bt-event' },
        h('button', { type: 'button', className: 'bt-event-whole', title: sender.name, onClick: () => { if (selfId && sender.id) actions.openExchange(selfId, sender.id) } },
          h('span', null, prefix), h(BotMark, { bot: sender, size: 16 }), h('span', { className: 'bt-event-name' }, sender.name)))
    }
    default: return null
  }
})

export const SessionEventGroupRow = memo(function SessionEventGroupRow({ groupKey, items, roster, sessionId, children }) {
  return h(EventGroup, { groupKey, items, roster, sessionId }, children)
})

function triggerTitle(row) {
  switch (row.triggerKind) {
    case 'continue': return t('Continued')
    case 'goal': return t('Goal update')
    case 'github': return t('GitHub event')
    case 'webhook': return t('Webhook event')
    case 'job': return t('Background job update')
    case 'plugin': return t('Plugin trigger')
    case 'team': return t('Team message')
    case 'agent': return t('Agent message')
    case 'subagent': {
      switch (row.stopReason) {
        case 'completed': return t('Subagent completed')
        case 'aborted': return t('Subagent stopped')
        case 'error': return t('Subagent failed')
        case 'max-tokens': return t('Subagent reached output limit')
        case 'refusal': return t('Subagent refused')
        default: return t('Subagent finished')
      }
    }
    default: return t('Triggered turn')
  }
}

export const TurnTriggerRow = memo(function TurnTriggerRow({ row }) {
  const title = triggerTitle(row)
  if (row.compact) {
    return h('div', { className: 'dsb-trigger-compact', 'data-turn-trigger': row.triggerKind, role: 'status' }, title)
  }
  const body = typeof row.text === 'string' ? row.text.trim() : ''
  const hasTime = Number.isFinite(row.time)
  return h('details', { className: 'dsb-trigger-row', 'data-turn-trigger': row.triggerKind },
    h('summary', { className: 'dsb-trigger-head' },
      h('span', { className: 'dsb-trigger-title' }, title),
      hasTime ? h('span', { className: 'dsb-trigger-time', title: clockLabel(row.time) }, messageClock(row.time)) : null,
      h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
    body !== '' ? h('div', { className: 'dsb-trigger-body' }, body) : null)
})

export const ContextInjectionRow = memo(function ContextInjectionRow({ row }) {
  const role = row.producer?.role === 'recall' ? 'recall' : 'inject'
  const label = row.producer?.label || row.source?.kind || ''
  const title = role === 'recall' ? t('Recalled context') : t('Injected context')
  const body = typeof row.text === 'string' ? row.text.trim() : ''
  return h('details', { className: 'dsb-ctx-row', 'data-context-role': role, 'data-context-source': label || undefined },
    h('summary', { className: 'dsb-ctx-head' },
      h('span', { className: 'dsb-ctx-lead', 'aria-hidden': true },
        h('span', { className: 'dsb-ctx-ico' }, h(LayersIcon)),
        h('span', { className: 'dsb-trigger-chev' }, h(ChevronRightIcon))),
      h('span', { className: 'dsb-ctx-title' }, title),
      label ? h('span', { className: 'dsb-ctx-sep', 'aria-hidden': true }) : null,
      label ? h('span', { className: 'dsb-ctx-source' }, label) : null),
    body !== '' ? h('div', { className: 'dsb-ctx-body' }, body) : null)
})

export const TurnStatusRow = memo(function TurnStatusRow({ row }) {
  if (row.statusKind === 'max-tokens') {
    return h('div', { className: 'dsb-turn-status is-warn', 'data-turn-status': 'max-tokens', role: 'status' },
      h('span', { className: 'dsb-turn-status-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-turn-status-text' }, t('Output token limit reached — send "continue" to resume')))
  }
  if (row.statusKind === 'aborted') {
    return h('div', { className: 'dsb-turn-status is-stopped', 'data-turn-status': 'aborted', role: 'status' },
      h('span', { className: 'dsb-turn-status-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-turn-status-text' }, t('Stopped')))
  }
  return null
})

function retrySeconds(ms) {
  return Math.max(1, Math.ceil(Math.max(0, ms) / 1000))
}

function sanitizedRetryFailure(failure) {
  if (!failure || typeof failure !== 'object') return typeof failure === 'string' ? failure : ''
  if (failure.code === 'AUTH') return t('Authentication failed')
  return failure.message || failure.code || ''
}

export const ModelRetryRow = memo(function ModelRetryRow({ row }) {
  const current = row.current ?? row.attempts?.[row.attempts.length - 1]
  const delayMs = Number.isFinite(current?.delayMs) ? Math.max(0, current.delayMs) : 0
  const active = current?.retryState === 'scheduled'
  const deadline = useMemo(
    () => (Number.isFinite(current?.nextAt) ? current.nextAt : Date.now() + delayMs),
    [current?.nextAt, delayMs, current?.seq],
  )
  const [remainingSeconds, setRemainingSeconds] = useState(() => retrySeconds(deadline - Date.now()))

  useEffect(() => {
    setRemainingSeconds(retrySeconds(deadline - Date.now()))
    if (!active) return undefined
    const tickCountdown = () => {
      const next = retrySeconds(deadline - Date.now())
      setRemainingSeconds(prev => (prev === next ? prev : next))
      return next
    }
    if (tickCountdown() <= 1) return undefined
    const timer = setInterval(() => {
      if (tickCountdown() <= 1) clearInterval(timer)
    }, 250)
    return () => clearInterval(timer)
  }, [active, deadline])

  if (!current) return null
  const attempt = current.retry ?? 1
  const maxLabel = current.mode === 'normal' && Number.isInteger(current.maxRetries) ? String(current.maxRetries) : '∞'
  const seconds = active ? remainingSeconds : retrySeconds(delayMs)
  const summaryText = active
    ? t('Retrying ({attempt}/{max}) in {seconds}s…', { attempt, max: maxLabel, seconds })
    : current.retryState === 'cancelled'
      ? t('Retry cancelled ({attempt}/{max})', { attempt, max: maxLabel })
      : t('Retried ({attempt}/{max}) after {seconds}s', { attempt, max: maxLabel, seconds })
  const failureDetail = sanitizedRetryFailure(current.failure)

  return h('details', {
    className: 'dsb-retry-row',
    'data-active': active ? '' : undefined,
    'data-retry-state': current.retryState,
  },
  h('summary', { className: 'dsb-retry-summary' },
    h('span', { className: 'dsb-retry-dot', 'aria-hidden': true }),
    h('span', { className: 'dsb-retry-text', role: 'status' }, summaryText),
    h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
  h('div', { className: 'dsb-retry-details' },
    h('div', { className: 'dsb-retry-detail' },
      h('span', { className: 'dsb-retry-label' }, t('Delay')),
      h('span', null, `${Math.round(delayMs)} ms`)),
    failureDetail ? h('div', { className: 'dsb-retry-detail' },
      h('span', { className: 'dsb-retry-label' }, t('Reason')),
      h('span', null, failureDetail)) : null))
})

export const TurnErrorRow = memo(function TurnErrorRow({ row, bot, sessionId, useRoster, useTurnClock, actions }) {
  const repeatCount = Number.isInteger(row.repeatCount) && row.repeatCount > 1 ? row.repeatCount : 1
  if (typeof useRoster === 'function' && typeof useTurnClock === 'function') {
    return h(FailureCell, {
      node: { data: { ...row.error, turn: row.turn, ...(repeatCount > 1 ? { repeatCount } : {}) } },
      sessionId,
      useRoster,
      useTurnClock,
      actions,
    })
  }
  const code = row.error?.code ?? ''
  const text = failureText(code, { name: bot?.name ?? t('This Bot'), provider: t('The model service'), status: row.error?.status })
  const title = isAuthLikeFailure(code, row.error?.status) ? code : (row.error?.message || code || undefined)
  const repeatLabel = repeatCount > 1 ? t('Repeated {count} times', { count: repeatCount }) : ''
  return h('div', { className: 'bt-fail', 'data-settled': '', role: 'status', title },
    h('div', { className: 'bt-fail-head' },
      h('span', { className: 'bt-fail-dot', 'aria-hidden': true }),
      h('span', { className: 'bt-fail-text' }, text),
      repeatCount > 1
        ? h('span', { className: 'bt-fail-count', title: repeatLabel },
            h('span', { 'aria-hidden': true }, `×${repeatCount}`),
            h('span', { className: 'bt-sr' }, repeatLabel))
        : null))
})

const COLLAPSED_DELIVERABLES = 4

const OpenExternalDeliverableIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

export const DeliverablesRow = memo(function DeliverablesRow({ row, sessionId, cwd, onOpenFile, onRevealFolder, actions }) {
  const files = Array.isArray(row.files) ? row.files : []
  if (files.length === 0) return null

  const openExternal = (filePath) => {
    if (!sessionId || !filePath) return
    void call('workspace-open', {
      sessionId,
      path: filePath,
      action: 'open',
      ...(cwd ? { expectedRoot: cwd } : {}),
    }).catch(() => { actions?.notice?.(t('Could not open this file')) })
  }

  const revealInFolder = (filePath) => {
    if (!filePath) return
    if (sessionId) {
      void call('workspace-open', {
        sessionId,
        path: filePath,
        action: 'reveal',
        ...(cwd ? { expectedRoot: cwd } : {}),
      }).catch(() => {
        if (typeof onRevealFolder === 'function') onRevealFolder(filePath)
        else actions?.notice?.(t('Could not reveal this file'))
      })
      return
    }
    onRevealFolder?.(filePath)
  }

  const items = files.map((file, index) => {
    const fileIndex = Number.isInteger(file.index) ? file.index : index
    const name = String(file.path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || file.path
    const actionUrl = sessionId && Number.isInteger(row.seq)
      ? `present://file?sessionId=${encodeURIComponent(sessionId)}&seq=${row.seq}&index=${fileIndex}`
      : ''
    return {
      key: `${sessionId}:${row.seq}:${fileIndex}:${file.path}`,
      name,
      path: file.path,
      description: file.description || '',
      actionUrl,
      image: Boolean(actionUrl && /\.(?:png|jpe?g|gif|webp)$/i.test(name)),
    }
  })

  const rowActions = (item) => [
    (sessionId || typeof onRevealFolder === 'function')
      ? {
          key: 'reveal',
          dataAction: 'reveal',
          label: t('Reveal in folder'),
          icon: h(FolderIcon),
          onClick: () => revealInFolder(item.path),
        }
      : null,
    sessionId
      ? {
          key: 'open-external',
          dataAction: 'open-external',
          label: t('Open externally'),
          icon: h(OpenExternalDeliverableIcon),
          onClick: () => openExternal(item.path),
        }
      : null,
    item.actionUrl
      ? { key: 'save', render: () => h(SaveFileAction, { actionUrl: item.actionUrl }) }
      : null,
  ]

  return h(DeepViewFileRows, {
    files: items,
    collapseAt: COLLAPSED_DELIVERABLES,
    ariaLabel: t('Delivered files'),
    onOpen: typeof onOpenFile === 'function' ? item => onOpenFile(item.path) : null,
    actions: rowActions,
    renderImage: (item, card) => h(DeliveredImage, {
      key: item.key,
      card,
      actionUrl: item.actionUrl,
      name: item.name,
      description: item.description,
    }),
  })
})

const SESSION_CHANGES_CACHE_MAX = 128
const sessionChangesCache = new Map()
const sessionChangesInflight = new Map()

function readCachedSessionChanges(key) {
  if (!sessionChangesCache.has(key)) return undefined
  const value = sessionChangesCache.get(key)
  sessionChangesCache.delete(key)
  sessionChangesCache.set(key, value)
  return value
}

function writeCachedSessionChanges(key, value) {
  if (sessionChangesCache.has(key)) sessionChangesCache.delete(key)
  sessionChangesCache.set(key, value)
  if (sessionChangesCache.size > SESSION_CHANGES_CACHE_MAX) {
    const oldest = sessionChangesCache.keys().next().value
    if (oldest !== undefined) sessionChangesCache.delete(oldest)
  }
}

export const SessionChangesRow = memo(function SessionChangesRow({ row, sessionId, actions, showGroupTime = false }) {
  const cacheKey = sessionId && Number.isInteger(row.seq) ? `${sessionId}:${row.seq}` : ''
  const [changes, setChanges] = useState(() => (cacheKey ? (readCachedSessionChanges(cacheKey) ?? null) : null))
  useEffect(() => {
    if (!cacheKey) return undefined
    const cached = readCachedSessionChanges(cacheKey)
    if (cached !== undefined) {
      setChanges(cached)
      return undefined
    }
    let alive = true
    let pending = sessionChangesInflight.get(cacheKey)
    if (!pending) {
      pending = Promise.resolve(call('workspace-changes', { sessionId, seq: row.seq }))
        .then((res) => {
          if (!Array.isArray(res?.files) || res.files.length === 0) return null
          return {
            sessionId,
            seq: row.seq,
            turn: res.turn,
            total: res.total,
            added: res.added,
            deleted: res.deleted,
            files: res.files.map((file, idx) => ({
              index: Number.isInteger(file.index) ? file.index : idx,
              path: file.display ?? file.path,
              rawPath: file.path,
              added: file.added,
              deleted: file.deleted,
              ...(file.binary === true ? { binary: true } : {}),
              ...(file.oversized === true ? { oversized: true } : {}),
            })),
          }
        })
        .catch(() => null)
        .finally(() => { sessionChangesInflight.delete(cacheKey) })
      sessionChangesInflight.set(cacheKey, pending)
    }
    void pending.then((next) => {
      if (next !== null) writeCachedSessionChanges(cacheKey, next)
      if (alive && next !== null) setChanges(next)
    })
    return () => { alive = false }
  }, [cacheKey, sessionId, row.seq])
  const hasGroupTime = showGroupTime && Number.isFinite(row.groupTime)
  if (!changes && !hasGroupTime) return null
  if (!hasGroupTime) return h(ChangesCard, { changes, actions })
  return h('div', { className: 'dsb-changes-group', 'data-attached': row.attachedToAssistant ? '' : undefined },
    changes ? h(ChangesCard, { changes, actions }) : null,
    h('div', { className: 'bt-utime', title: clockLabel(row.groupTime) }, messageClock(row.groupTime)))
})

export const TurnProcessBar = memo(function TurnProcessBar({ group, children }) {
  const autoOpen = Boolean(group.running || group.errored)
  const [override, setOverride] = useState(null)
  const open = override !== null ? override : autoOpen
  const toggle = () => setOverride(prev => !(prev !== null ? prev : autoOpen))
  const duration = !group.running && !group.errored && Number.isFinite(group.durationMs) && group.durationMs > 0
    ? elapsedLabel(Math.max(1000, group.durationMs))
    : ''
  const primaryLabel = group.running
    ? t('Working…')
    : (group.stopped ? t('Stopped') : (group.failed || group.errored ? t('Failed') : t('Completed')))

  return h('div', {
    className: 'dsb-turn-proc',
    'data-turn-process': String(group.turn),
    'data-open': open ? '' : undefined,
    'data-running': group.running ? '' : undefined,
    'data-errored': group.errored ? '' : undefined,
  },
  h('button', {
    type: 'button',
    className: 'dsb-turn-proc-head',
    'aria-expanded': open,
    onClick: toggle,
  },
  group.running ? h('span', { className: 'dsb-turn-proc-dot', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-turn-proc-label' }, primaryLabel),
  duration ? h('span', { className: 'dsb-turn-proc-time' }, duration) : null,
  h('span', { className: 'dsb-turn-proc-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
  open ? h('div', { className: 'dsb-turn-proc-body' }, children) : null)
})
