// Unified expandable `EventGroup`, `RelayEvent`, `MemoryEvent`, and `GroupReplies`
// components shared by DM `SessionTranscript`, `ChatRows`, and `ToolCell`.
// Re-exports pure compaction helpers from `./transcript-compaction.js`.
import { createElement as h, Fragment, useEffect, useState } from 'react'
import { CellEmpty } from './cell-empty.js'
import { ChangesCard } from './changes-card.js'
import { goalEventText } from './goal-model.js'
import { t } from './i18n.js'
import { ChevronDownIcon, GoalIcon, MemoryIcon } from './icons.js'
import { BotMark, toolState } from './mark.js'
import { lruGet, lruSet } from './memo.js'
import { postReactionIdentity } from './reaction-key.js'
import { contentText, isScheduleChangeText, toolArgs, toolName } from './text.js'
import { GroupFailureEvent } from './turn-error.js'
import { compressedRelayPreview, parseReplies, relayRange, stackReplies } from '../shared/group-replies.js'
import { compactGroupReplies, walkCalls } from './transcript-compaction.js'
export {
  compactChatRows,
  compactGroupReplies,
  compactSessionRows,
  groupFailureSignature,
  isFoldableChatEventRow,
  isFoldableRelay,
  turnErrorSignature,
} from './transcript-compaction.js'

const ROLE_PREFIX = { stopped: 'Stopped by', cancelled: 'Cancelled by', note: 'Note from', ask_back: 'Question from', answer: 'Answer from', reply: 'Reply from' }
const GROUP_ACTION_RE = /^(Created group|Updated|Nothing changed in|Deleted|Posted in) "([^"]+)"/
const MEMORY_SAVED = /^(Saved to|Updated in|Removed from) /
const MEMORY_ALREADY = /^Already in /
const MEMORY_TEAM = /^(team|团队|共享)$/i
const MEMORY_OWN = /^(own|me|mine|self|yours?|自己|我)$/i
const MEMORY_GROUP = /^(group|this group|群|本群|群聊)$/i
const joinLabel = (p, n) => (!n ? p : /[:：]$/.test(p) ? `${p}${n}` : `${p} ${n}`)

function findRosterBot(roster, ref) {
  if (!ref || !roster) return undefined
  if (roster.byId?.[ref]) return roster.byId[ref]
  const low = String(ref).toLowerCase()
  return Array.isArray(roster.bots) ? roster.bots.find(b => typeof b?.name === 'string' && b.name.toLowerCase() === low) : undefined
}

export function summarizeEventGroup(items, { roster = null, sessionId = '' } = {}) {
  const bots = []
  const seen = new Set()
  const addBot = (bot) => {
    const key = bot?.id || bot?.name
    if (!key || seen.has(key)) return
    seen.add(key)
    bots.push(bot)
  }
  let preview = ''
  const self = roster?.byId?.[sessionId]
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    if (item.kind === 'event') {
      const evKind = item.eventKind ?? item.role
      switch (evKind) {
        case 'update': preview = t('Profile updated'); break
        case 'resume': preview = t('Picked up its work after a restart'); break
        case 'retry': preview = t('Asked to make the tool call it wrote as text'); break
        case 'continue': preview = t('Went on after the failed turn'); break
        case 'schedule': preview = item.text ? t('Scheduled task: {text}', { text: item.text }) : t('Routine started'); break
        case 'report': preview = joinLabel(t('Replies from'), roster?.roomsById?.[item.roomId]?.name ?? t('a group chat')); break
        default: {
          const sender = roster?.byId?.[item.botId] ?? { id: item.botId, name: item.name ?? t('a Bot'), color: 'gray' }
          addBot(sender)
          preview = joinLabel(t(ROLE_PREFIX[evKind] ?? 'Message from'), sender.name)
          break
        }
      }
      continue
    }
    if (item.kind === 'tool' && item.block) {
      for (const call of walkCalls(item.block)) {
        const tool = toolName(call)
        const { text: arg } = toolArgs(call)
        const res = contentText(call.content)
        switch (tool) {
          case 'wait_for_script':
            preview = arg('action') === 'kill' ? t('Stopped script') : arg('action') === 'status' ? t('Checked script status') : t('Script finished')
            break
          case 'message_bot': {
            const target = findRosterBot(roster, arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(t('Messaged'), target.name); break
          }
          case 'delegate_work': {
            const target = findRosterBot(roster, arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(/^Paused work\b/.test(res) ? t('Paused delegation to') : t('Delegated to'), target.name); break
          }
          case 'note_bot': {
            const target = findRosterBot(roster, arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(t('Left a note for'), target.name); break
          }
          case 'cancel_work': {
            const raw = arg('target')
            const target = findRosterBot(roster, raw)
            if (target) { addBot(target); preview = joinLabel(t('Cancelled work for'), target.name) }
            else preview = raw ? t('Cancelled work {ref}', { ref: raw }) : t('Cancelled work')
            break
          }
          case 'ask_back': preview = t('Asked caller for input'); break
          case 'answer_work': preview = t('Answered teammate'); break
          case 'stop_bot': {
            const target = findRosterBot(roster, arg('bot')) ?? { name: arg('bot') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(t('Stopped'), target.name); break
          }
          case 'create_bot': {
            const created = findRosterBot(roster, arg('name'))
            if (created) { addBot(created); preview = joinLabel(t('Created'), created.name) }
            break
          }
          case 'update_bot': {
            const target = findRosterBot(roster, arg('name')) ?? findRosterBot(roster, arg('bot')) ?? (!arg('bot') ? self : undefined)
            if (target) { addBot(target); preview = joinLabel(t('Updated'), target.name) }
            break
          }
          case 'create_group':
          case 'update_group':
          case 'delete_group':
          case 'post_to_group': {
            const m = GROUP_ACTION_RE.exec(res)
            const verb = { create_group: 'Created group', update_group: 'Updated group', delete_group: 'Deleted group', post_to_group: 'Posted in' }[tool]
            if (m) preview = joinLabel(t(verb), m[2])
            break
          }
          case 'read_group_chat': {
            const room = (roster?.rooms ?? []).find(r => r?.name === arg('group'))
            if (room) preview = joinLabel(t('Read'), room.name)
            break
          }
          case 'bot_remember':
          case 'remember':
          case 'bot_forget':
          case 'forget': {
            if (MEMORY_ALREADY.test(res)) { preview = t('Already saved'); break }
            const named = String(arg('scope') ?? '').trim()
            const team = MEMORY_TEAM.test(named)
            const other = team || named === '' ? undefined : findRosterBot(roster, named)
            const target = other && other.id !== self?.id ? other : self
            if (target) {
              if (target !== self && !MEMORY_OWN.test(named) && !MEMORY_GROUP.test(named)) addBot(target)
              preview = team ? t('Team memory updated') : target === self ? t('Memory updated') : t("Updated {name}'s memory", { name: target.name })
            }
            break
          }
          default: break
        }
      }
      continue
    }
    if (item.reply) {
      const r = item.reply
      const bot = roster?.byId?.[r.botId] ?? (r.name ? { id: r.botId, name: r.name, color: r.color ?? 'gray' } : null)
      if (r.kind === 'goal' || r.kind === 'folder') preview = r.text ? String(r.text) : t('Goal updated')
      else if (bot?.name) preview = bot.name
      addBot(bot)
    }
  }
  return { bots: bots.slice(0, 3), preview }
}

const MAX_EXPANDED_GROUPS = 200
const expandedEventGroups = new Set()

export function EventGroup({ groupKey, items, roster = null, sessionId = '', count, bots, preview, className = '', children }) {
  const [open, setOpen] = useState(() => Boolean(groupKey && expandedEventGroups.has(groupKey)))
  const list = Array.isArray(items) ? items : null
  const derived = list !== null && bots === undefined && preview === undefined
    ? summarizeEventGroup(list, { roster, sessionId })
    : null
  const shown = Array.isArray(derived ? derived.bots : bots) ? (derived ? derived.bots : bots).slice(0, 3) : []
  const labelPreview = derived ? derived.preview : (preview ?? '')
  const total = count ?? list?.length ?? 0
  const toggle = () => setOpen((prev) => {
    const next = !prev
    if (groupKey) {
      if (next) {
        expandedEventGroups.delete(groupKey)
        expandedEventGroups.add(groupKey)
        if (expandedEventGroups.size > MAX_EXPANDED_GROUPS) {
          expandedEventGroups.delete(expandedEventGroups.values().next().value)
        }
      } else {
        expandedEventGroups.delete(groupKey)
      }
    }
    return next
  })
  return h('div', { className: className ? `bt-event-group ${className}` : 'bt-event-group', 'data-open': open ? '' : undefined, 'data-event-count': String(total) },
    h('button', { type: 'button', className: 'bt-event-group-toggle', 'aria-expanded': open, onClick: toggle },
      shown.length > 0 ? h('span', { className: 'bt-event-group-marks', 'aria-hidden': true }, shown.map((bot, i) => h('span', { key: bot.id ?? bot.name ?? i, className: 'bt-event-group-mark' }, h(BotMark, { bot, size: 15 })))) : null,
      h('span', { className: 'bt-event-group-label' }, t('{count} activity updates', { count: total })),
      labelPreview ? h('span', { className: 'bt-event-group-sep', 'aria-hidden': true }, '·') : null,
      labelPreview ? h('span', { className: 'bt-event-group-preview' }, labelPreview) : null,
      h('span', { className: 'bt-event-group-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
    open ? h('div', { className: 'bt-event-group-list' }, children) : null)
}

function memoryFailure(code) {
  if (!code) return undefined
  switch (code) {
    case 'memory/empty': return t('Write something to save')
    case 'memory/no-match': return t('No saved entry matched')
    case 'memory/refused':
    case 'memory/denied': return t('The memory refused this change')
    default: return t('The memory could not be changed')
  }
}

export function MemoryEvent({ sessionId, scope, tool, result, failed, code, roster, actions, findBot }) {
  const self = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const named = String(scope ?? '').trim()
  const team = MEMORY_TEAM.test(named)
  const other = team || named === '' ? undefined : findBot(named)
  const target = other && other.id !== self?.id ? other : self
  const panel = team ? self?.id
    : MEMORY_OWN.test(named) ? self?.id
      : MEMORY_GROUP.test(named) ? room?.id
        : named === '' ? (room?.id ?? self?.id)
          : other?.id
  if (!failed && MEMORY_ALREADY.test(result)) {
    return h('div', { className: 'bt-event' },
      panel === undefined ? h('span', null, h(MemoryIcon), t('Already saved')) : h('button', { type: 'button', onClick: () => actions.openMemory(panel) }, h(MemoryIcon), t('Already saved')))
  }
  if (!failed && MEMORY_SAVED.test(result)) {
    if (!target) return h(CellEmpty)
    const label = team ? t('Team memory updated') : target === self ? t('Memory updated') : t("Updated {name}'s memory", { name: target.name })
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', title: result, onClick: () => actions.openMemory(target.id) }, h(MemoryIcon), label))
  }
  const reason = memoryFailure(code)
  const label = failed
    ? ((tool === 'forget' || tool === 'bot_forget') ? t("Couldn't remove from memory") : t("Couldn't save to memory"))
    : t('Memory not changed')
  return h('div', { className: 'bt-event bt-event-error', role: 'status', title: code },
    h('span', null, h(MemoryIcon), label),
    reason ? h('span', null, ` · ${reason}`) : null,
    panel === undefined ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openMemory(panel) }, t('Manage')))
}

function helperFailureReason(reply) {
  let why
  switch (reply.stopReason) {
    case 'max-tokens': why = t('Reached the output limit'); break
    case 'aborted': why = t('Stopped before finishing'); break
    case 'refusal': why = t('Declined the task'); break
    case 'error': why = t('Run failed'); break
    default: why = reply.stopReason ? `${t('Run failed')} (${reply.stopReason})` : (reply.text || t('Run failed')); break
  }
  return reply.helper ? `${reply.helper} (${why})` : why
}

function RoomPauseEvent({ reply, bot, room, canResume, actions }) {
  const [busy, setBusy] = useState(false)
  const onContinue = () => {
    if (busy || !room?.id) return
    setBusy(true)
    Promise.resolve(actions.resumeRoomPause(room.id))
      .catch(error => actions.reportError?.(error, 'room-pause'))
      .finally(() => setBusy(false))
  }
  return h('div', { className: 'bt-event' },
    h('span', null, reply.idle
      ? t('{names} went back and forth {count} times without progress and paused. Write here to go on', { count: reply.count, names: [bot.name, ...(reply.names ?? [])].join(t(' and ')) })
      : t('Paused after {count} Bot relays. Waiting: {names}', { count: reply.count, names: (reply.names ?? []).join(t(' and ')) })),
    canResume
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onContinue }, t('Continue'))
      : null)
}

export function RelayEvent({ reply, bot, room, sessionId, actions, latestPaused = false }) {
  if (reply.kind === 'failed') {
    return h(GroupFailureEvent, { reply, bot })
  }
  if (reply.kind === 'helper-failed') {
    return h('div', { className: 'bt-event bt-event-error', role: 'status', title: reply.text || undefined },
      t("{name}'s background helper did not finish: {reason}. Ask it to go on if it still matters.", { name: bot.name, reason: helperFailureReason(reply) }))
  }
  if (reply.kind === 'lookup') {
    return h('div', { className: 'bt-event' },
      reply.text ? t('{name} looked up its own chat for “{text}”', { name: bot.name, text: reply.text }) : t('{name} looked up its own chat', { name: bot.name }))
  }
  if (reply.kind === 'missed') {
    return h('div', { className: 'bt-event' }, t("{name} didn't answer in time", { name: bot.name }))
  }
  if (reply.kind === 'admin-passed') {
    return h('div', { className: 'bt-event' },
      t('{name} did not answer or delegate to anyone. The user can address a member with @Name.', { name: bot.name }))
  }
  if (reply.kind === 'paused') {
    const canResume = latestPaused && room?.idlePaused !== undefined && typeof actions?.resumeRoomPause === 'function'
    return h(RoomPauseEvent, { reply, bot, room, canResume, actions })
  }
  if (reply.kind === 'resumed') {
    return h('div', { className: 'bt-event' }, t('{name} was cut off by a restart and picked its work back up', { name: bot.name }))
  }
  if (reply.kind === 'cut') {
    return h('div', { className: 'bt-event' }, t('{name} was cut off by a restart again and stopped', { name: bot.name }))
  }
  if (reply.kind === 'approval' || reply.kind === 'working') {
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', className: 'bt-event-whole', onClick: () => actions.showDetails(sessionId) },
        h(BotMark, { bot, size: 16 }), h('span', { className: 'bt-event-name' }, t(reply.kind === 'working' ? '{name} started on it' : '{name} paused for your approval', { name: bot.name }))))
  }
  if (reply.kind === 'folder') {
    return h('div', { className: 'bt-event' }, reply.text)
  }
  if (reply.kind === 'schedule') {
    if (isScheduleChangeText(reply.text)) return null
    return h('div', { className: 'bt-event' }, reply.text ? t('Scheduled task: {text}', { text: reply.text.slice(0, 80) }) : t('Routine started'))
  }
  if (reply.kind === 'stopped') {
    return h('div', { className: 'bt-event' }, t("You stopped {name}'s work", { name: bot.name }))
  }
  if (reply.kind === 'done') {
    const line = h('div', { className: 'bt-event' }, t('{name} finished its work', { name: bot.name }))
    return reply.changes === undefined ? line : h(Fragment, null, line, h(ChangesCard, { changes: reply.changes, actions }))
  }
  return null
}

const MAX_SETTLED_ROWS = 120
export const settledRows = new Map()

export function GroupReplies({ sessionId, callId, done, content, roster, actions, useRoster, useUi, useWork, openFile, parts }) {
  const { GroupMessage, EarlierUser, Shimmer, workPhrase } = parts
  const [live, setLive] = useState({ replies: [], speaking: [] })
  useEffect(() => {
    if (done) return undefined
    let stop = false
    let timer
    let seen = ''
    let delay = 1000
    const tick = async () => {
      try {
        const result = await actions.roomProgress(sessionId)
        if (stop) return
        if (Array.isArray(result)) {
          delay = 1000
          const entry = result.find(item => item.callId === callId) ?? result[0]
          const key = entry ? JSON.stringify([entry.replies, entry.speaking]) : ''
          if (entry && key !== seen) { seen = key; setLive({ replies: entry.replies ?? [], speaking: [entry.speaking ?? []].flat() }) }
        } else {
          delay = Math.min(delay * 2, 30_000)
        }
      } catch {
        if (stop) return
        delay = Math.min(delay * 2, 30_000)
      }
      timer = setTimeout(tick, document.hidden ? Math.max(5000, delay) : delay)
    }
    void tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [done, sessionId, callId])
  const resultText = done ? contentText(content) : ''
  const range = done ? relayRange(resultText) : undefined
  const preview = compressedRelayPreview(resultText)
  const [recovered, setRecovered] = useState(null)
  useEffect(() => {
    if (preview === undefined) return undefined
    let stop = false
    void actions.groupRelayReplies(sessionId, preview).then(replies => {
      if (!stop) setRecovered({ sessionId, preview, replies })
    })
    return () => { stop = true }
  }, [sessionId, preview])
  const rowsKey = range === undefined ? undefined : `${sessionId}:${range.from}:${range.to ?? ''}:${range.anchor ?? ''}`
  const [view, setView] = useState(() => (rowsKey === undefined ? null : lruGet(settledRows, rowsKey) ?? null))
  const quiet = view?.open === true && view.active !== true
  const quietRevision = useRoster?.(value => (quiet ? value.revision : undefined))
  const quietKey = quiet ? (quietRevision ?? roster.revision) : undefined
  useEffect(() => {
    if (rowsKey === undefined) return undefined
    const known = lruGet(settledRows, rowsKey)
    if (known !== undefined) { setView(known); return undefined }
    let stop = false
    let timer
    let seen = ''
    let delay = 1000
    const tick = async () => {
      try {
        const next = await actions.groupRows(sessionId, range.from, range.to, range.anchor)
        if (stop) return
        if (next !== null && Array.isArray(next?.rows)) {
          delay = 1000
          if (!next.open) lruSet(settledRows, rowsKey, next, MAX_SETTLED_ROWS)
          const key = JSON.stringify(next)
          if (key !== seen) { seen = key; setView(next) }
          if (!next.open || next.active !== true) return
        } else {
          delay = Math.min(delay * 2, 30_000)
        }
      } catch {
        if (stop) return
        delay = Math.min(delay * 2, 30_000)
      }
      timer = setTimeout(tick, document.hidden ? Math.max(5000, delay) : delay)
    }
    void tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [rowsKey, quietKey])
  let replies = live.replies
  let broken = false
  if (range !== undefined) {
    replies = view?.rows ?? live.replies
  } else if (done) {
    const restored = recovered?.sessionId === sessionId && recovered.preview === preview ? recovered.replies : null
    if (Array.isArray(restored)) replies = restored
    else {
      const parsed = parseReplies(resultText)
      replies = parsed.replies.length ? parsed.replies : live.replies
      broken = parsed.broken
    }
  }
  const pending = range !== undefined ? (view?.open ? view.speaking ?? [] : []) : done ? [] : live.speaking
  const doing = JSON.parse(useWork?.(work => JSON.stringify(pending.map((id) => {
    const entry = work.rooms?.[roster.roomsById[sessionId]?.id]?.find(item => item.botId === id)
    return entry ? [entry.tool, entry.tool ? workPhrase(entry) : '', entry.since, entry.switching === true] : []
  }))) ?? '[]')
  if (replies.length === 0 && pending.length === 0) {
    return broken ? h('div', { className: 'bt-group-replies' }, h('div', { className: 'bt-event' }, t('The group replies could not be shown'))) : h(CellEmpty)
  }
  const room = roster.roomsById[sessionId]
  const stacked = stackReplies(replies)
  const compacted = compactGroupReplies(stacked)
  const latestRound = range === undefined || view?.open === true
  let lastPausedIndex = -1
  if (latestRound) {
    for (let at = compacted.length - 1; at >= 0; at -= 1) {
      if (compacted[at].reply?.kind === 'paused') { lastPausedIndex = at; break }
    }
  }
  const renderRelayEntry = (entry, at) => {
    const { reply, index } = entry
    const bot = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
    if (reply.kind === 'goal') {
      return h('div', { key: `goal-${index}`, className: 'bt-event', title: reply.text || undefined },
        h('span', { className: 'bt-event-ico', 'aria-hidden': true }, h(GoalIcon)), goalEventText(reply))
    }
    return h(RelayEvent, { key: `${reply.botId ?? reply.kind}-${index}`, reply, bot, room, sessionId, actions, latestPaused: at === lastPausedIndex })
  }
  return h('div', { className: 'bt-group-replies' },
    compacted.map((entry, at) => {
      if (entry.kind === 'event-group') {
        const gKey = `${sessionId}:${callId ?? ''}:event-group:${entry.index}`
        return h(EventGroup, { key: `event-group-${entry.index}`, groupKey: gKey, items: entry.items, roster, sessionId },
          entry.items.map(sub => renderRelayEntry(sub, -1)))
      }
      const { reply, index, texts, roomSeqs, files, time, duration, claims, changes, mentionRefsByText, mentionTimesByText } = entry
      const bot = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
      if (reply.kind === 'user') {
        return h(EarlierUser, {
          key: `user-${index}`,
          row: { ...reply, time },
          sessionId,
          roster,
          actions,
          showTime: true,
        })
      }
      if (reply.kind === 'goal' || reply.kind !== undefined) {
        return renderRelayEntry(entry, at)
      }
      const postMessageId = Number.isInteger(reply.roomSeq) ? `line:${reply.roomSeq}` : undefined
      const postMessageIds = roomSeqs.length > 1 ? roomSeqs.map(seq => `line:${seq}`) : undefined
      const reactionId = postReactionIdentity({
        partSessionId: sessionId,
        sessionId,
        roster,
        callId,
        index,
        messageId: postMessageId,
        time,
      })
      return h(GroupMessage, { key: `${reply.botId}-${index}`, bot, texts, files, openFile, room, sessionId, roster, actions, msgKey: reactionId?.key, legacyMsgKeys: reactionId?.legacy, anchorSessionId: sessionId, messageId: postMessageId, messageIds: postMessageIds, useUi, time, duration, claims, changes, mentionRefsByText, mentionTimesByText })
    }),
    pending.map((id, at) => {
      const bot = roster.byId[id]
      if (!bot) return null
      const [tool, phrase, since, switching] = doing[at] ?? []
      const text = phrase ? `${bot.name} · ${phrase}…` : t('{name} is typing…', { name: bot.name })
      const canOpen = room && actions.openGroupActivity
      const label = t('View {name}’s group activity', { name: bot.name })
      return h(canOpen ? 'button' : 'div', {
        key: `pending-${id}`, className: canOpen ? 'bt-activity bt-activity-open' : 'bt-activity',
        ...(canOpen ? { type: 'button', title: label, 'aria-label': `${text} · ${label}`, onClick: () => actions.openGroupActivity(room.id, id, since, switching) } : {}),
      },
        h(BotMark, { bot: bot, size: 22, state: tool ? toolState(tool) : 'thinking' }),
        h(Shimmer, null, text))
    }))
}
