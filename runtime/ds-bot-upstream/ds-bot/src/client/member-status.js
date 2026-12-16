import { createElement as h, Fragment, useState } from 'react'
import { BotMark, RoomAvatar, colorOf, toolState } from './mark.js'
import { inkText } from './inks.js'
import { ChevronDownIcon, ChevronRightIcon } from './icons.js'
import { Elapsed, Shimmer, workPhrase } from './cells.js'
import { SPRING_TAP, spring } from './motion.js'
import { AppAccessCard, ToolApprovalCard } from './approval-card.js'
import { IslandPanel, IslandPod, useIslandExit } from './ui/island.js'
import { t } from './i18n.js'
import { OPEN, STATUS_KEY, taskUrgency } from './task-board.js'
import { memberWorkCount, roomApprovals } from './member-model.js'
export { memberWorkCount, roomApprovals }

// -------------------------------------------------------------------------
// What a group's members are doing: inside the top Dynamic Island, one pod for
// non-speaking members at work in this group (or from a Bot's own chat, the
// groups it is at work in); and per member in the details panel, where the
// approvals their group turns wait on are answered.

const NO_WORK = { bots: {}, rooms: {}, approvals: [] }
const NO_COMPUTER = { asks: {} }
const FACES_MAX = 3

// Only work in this group counts here; work elsewhere shows on the Bot's own chat
// (its 'in {group}' island pod and sidebar group tag), not in every group it is in (#473).
export function memberWork(room, work = NO_WORK, computer = NO_COMPUTER) {
  const here = work.rooms?.[room.id] ?? []
  const asks = Object.values(computer?.asks ?? {})
  const seen = new Set()
  const out = []
  for (const id of room.members ?? []) {
    if (seen.has(id)) continue
    seen.add(id)
    const approvals = (work.approvals ?? []).filter(entry => entry.botId === id && (entry.roomId === undefined || entry.roomId === room.id))
    const computerAsks = asks.filter(ask => ask.botId === id && ask.roomId === room.id)
    const local = here.find(entry => entry.botId === id)
    const doing = local ? { ...local, roomId: room.id } : undefined
    const waiting = approvals.length > 0 || computerAsks.length > 0
    out.push({ id, approvals, computerAsks, doing, here: local !== undefined, state: waiting ? 'ask' : doing ? 'work' : 'idle' })
  }
  return out
}

// The busy members, those waiting for an approval first.
export function busyMembers(room, work, roster, computer = NO_COMPUTER) {
  const busy = memberWork(room, work, computer).filter(entry => entry.state !== 'idle' && roster.byId[entry.id])
  return [...busy.filter(entry => entry.state === 'ask'), ...busy.filter(entry => entry.state === 'work')]
    .map(entry => ({ ...entry, bot: roster.byId[entry.id] }))
}

// The capsule leaves out the round's current speaker, which its round shows.
const dockMembers = busy => busy.filter(entry => !(entry.state === 'work' && entry.here && entry.doing.speaking === true))

export const workState = doing => (doing?.switching ? 'thinking' : toolState(doing?.tool ?? ''))

// The groups a Bot is at work in.
export function botGroupWork(botId, work, roster) {
  return Object.entries(work.rooms ?? {}).flatMap(([roomId, entries]) => {
    const entry = entries.find(item => item.botId === botId)
    const room = roster.roomsById[roomId]
    return entry && room ? [{ room, doing: entry, since: entry.since }] : []
  })
}

export function summaryText(busy) {
  const asks = busy.filter(entry => entry.state === 'ask')
  const workers = busy.filter(entry => entry.state === 'work')
  const names = asks.slice(0, 2).map(entry => entry.bot.name)
  const waiting = asks.length === 0 ? ''
    : asks.length === 1 ? t('{name} is waiting for your approval', { name: names[0] })
      : asks.length === 2 ? t('{first} and {second} are waiting for your approval', { first: names[0], second: names[1] })
        : t('{first}, {second} and {count} more are waiting for your approval', { first: names[0], second: names[1], count: asks.length - 2, total: asks.length })
  const first = workers[0]
  const doing = first ? `${first.bot.name} · ${workPhrase(first.doing)}…${workers.length > 1 ? ` +${workers.length - 1}` : ''}` : ''
  return { waiting, doing }
}

// Entries surfaced in the group's member-work pod: excludes the round's current
// speaker (which the inline activity row draws), keeps DM approvals out of group
// islands (#1623), and skips room approvals that ApprovalIslandPod already displays.
function roomIslandEntries(room, work, roster, computer) {
  const roomOnlyWork = { ...work, approvals: (work?.approvals ?? []).filter(entry => entry.roomId === room.id) }
  const busy = dockMembers(busyMembers(room, roomOnlyWork, roster, computer))
  if (busy.length === 0) return []
  return busy.filter((entry) => {
    if (entry.state !== 'ask') return true
    return entry.approvals.some(item => !item.answerable)
  })
}

// Pure data model for MemberWorkIslandPod (both group chats and a Bot's own DM).
export function memberWorkIslandModel({ sessionId, roster, work = NO_WORK, computer = NO_COMPUTER, roomWork, roomApprovalsRaw, roomComputerAsksRaw, botAwayWork }) {
  const room = roster?.roomsById?.[sessionId]
  if (room) {
    const scopedWork = roomWork !== undefined || roomApprovalsRaw !== undefined
      ? { bots: {}, rooms: { [room.id]: roomWork ?? [] }, approvals: roomApprovalsRaw ?? [] }
      : work
    const scopedComputer = roomComputerAsksRaw !== undefined ? { asks: roomComputerAsksRaw } : computer
    const items = roomIslandEntries(room, scopedWork, roster, scopedComputer)
    if (items.length === 0) return null
    const asks = items.filter(entry => entry.state === 'ask')
    const workers = items.filter(entry => entry.state === 'work')
    const waiting = asks.length > 0 ? summaryText(asks).waiting : ''
    const firstWorker = workers[0]
    const doing = firstWorker ? `${firstWorker.bot.name} · ${workPhrase(firstWorker.doing)}…` : ''
    const expandable = items.length > 1
    const first = items[0]
    const ariaLabel = [
      waiting,
      firstWorker ? `${firstWorker.bot.name} · ${workPhrase(firstWorker.doing)}…${workers.length > 1 ? ` +${workers.length - 1}` : ''}` : '',
    ].filter(Boolean).join(' · ')
    return {
      kind: 'room',
      room,
      items,
      expandable,
      dotTone: asks.length > 0 ? 'star' : 'green',
      waiting,
      doing,
      count: expandable ? items.length : null,
      ariaLabel,
      faces: items.slice(0, FACES_MAX).map(entry => ({ bot: entry.bot, ask: entry.state === 'ask', state: workState(entry.doing) })),
      activity: !expandable && first.state === 'work' && first.here
        ? { roomId: room.id, botId: first.bot.id, since: first.doing?.since, switching: first.doing?.switching === true }
        : undefined,
    }
  }
  const bot = roster?.byId?.[sessionId]
  if (!bot) return null
  if (botAwayWork === undefined && work?.bots?.[bot.id] !== undefined && work.bots[bot.id].roomId === undefined) return null
  const groups = botAwayWork ?? botGroupWork(bot.id, work, roster)
  if (groups.length === 0) return null
  const [first] = groups
  const expandable = groups.length > 1
  const doing = `${t('in {name}', { name: first.room.name })} · ${workPhrase(first.doing)}…`
  return {
    kind: 'dm',
    bot,
    groups,
    expandable,
    dotTone: 'green',
    waiting: '',
    doing,
    count: expandable ? groups.length : null,
    ariaLabel: `${doing}${groups.length > 1 ? ` +${groups.length - 1}` : ''}`,
    faces: [],
  }
}

// Live member / cross-group work pod rendered inside the top Dynamic Island.
export function MemberWorkIslandPod({
  sessionId,
  roster,
  work = NO_WORK,
  computer = NO_COMPUTER,
  roomWork,
  roomApprovalsRaw,
  roomComputerAsksRaw,
  botAwayWork,
  open = false,
  onToggle,
  onClose,
  actions = {},
}) {
  const model = memberWorkIslandModel({ sessionId, roster, work, computer, roomWork, roomApprovalsRaw, roomComputerAsksRaw, botAwayWork })
  if (!model) return null

  const openMember = (entry) => {
    onClose?.()
    if (entry.state === 'work' && entry.here && typeof actions.openGroupActivity === 'function') {
      actions.openGroupActivity(model.room.id, entry.bot.id, entry.doing?.since, entry.doing?.switching === true)
    } else {
      actions.showDetails?.(model.room.id)
    }
  }

  const openRoom = (roomId) => {
    onClose?.()
    actions.openSession?.(roomId)
  }

  const onBarClick = () => {
    if (model.expandable) {
      onToggle?.()
      return
    }
    if (model.kind === 'dm') {
      actions.openSession?.(model.groups[0].room.id)
      return
    }
    if (model.activity && typeof actions.openGroupActivity === 'function') {
      actions.openGroupActivity(model.activity.roomId, model.activity.botId, model.activity.since, model.activity.switching)
    } else {
      actions.showDetails?.(model.room.id)
    }
  }

  const labelNode = model.waiting && model.doing
    ? h('span', { className: 'bt-mw-bar-text' },
      h('span', { className: 'bt-mw-ask' }, model.waiting),
      h('span', { className: 'bt-mw-dot' }, '·'),
      h('span', { className: 'bt-mw-doing' }, h(Shimmer, null, model.doing)))
    : model.waiting
      ? h('span', { className: 'bt-mw-ask' }, model.waiting)
      : h(Shimmer, null, model.doing)

  const facesNode = model.faces.length > 0
    ? h('span', { className: 'bt-goal-faces', 'aria-hidden': true },
      model.faces.map(face => h('span', { key: face.bot.id, className: 'bt-goal-face' },
        h(BotMark, { bot: face.bot, size: 18, state: face.ask ? 'alert' : face.state }))))
    : null

  const panel = model.expandable
    ? h(IslandPanel, {
      label: model.kind === 'dm'
        ? t('Group chats · {count}', { count: model.groups.length })
        : t('Members · {count}', { count: model.items.length }),
      className: 'bt-mw-island-panel',
    },
    h('div', { className: 'bt-mw-island-list', role: 'list' },
      model.kind === 'dm'
        ? model.groups.map(item => h('div', { key: item.room.id, className: 'bt-mw-island-row', role: 'listitem' },
          h('button', { type: 'button', className: 'bt-mw-island-btn', onClick: () => openRoom(item.room.id) },
            h(RoomAvatar, { room: item.room, roster, size: 22 }),
            h('span', { className: 'bt-mw-island-text' },
              h('span', { className: 'bt-mw-island-name' }, item.room.name),
              h('span', { className: 'bt-mw-island-sub' },
                h('span', { className: 'bt-member-what' }, h(Shimmer, null, `${workPhrase(item.doing)}…`)),
                typeof item.since === 'number' ? h(Elapsed, { at: item.since, className: 'bt-member-time' }) : null)),
            h('span', { className: 'bt-mw-go', 'aria-hidden': true }, h(ChevronRightIcon)))))
        : model.items.map((entry) => {
          const at = entry.state === 'ask'
            ? (entry.approvals?.[0]?.at ?? entry.computerAsks?.[0]?.at)
            : entry.doing?.since
          return h('div', { key: entry.id, className: 'bt-mw-island-row', role: 'listitem' },
            h('button', { type: 'button', className: 'bt-mw-island-btn', onClick: () => openMember(entry) },
              h(BotMark, { bot: entry.bot, size: 20, state: entry.state === 'ask' ? 'alert' : workState(entry.doing) }),
              h('span', { className: 'bt-mw-island-text' },
                h('span', { className: 'bt-mw-island-name', style: { color: inkText(colorOf(entry.bot)) } }, entry.bot.name),
                h('span', { className: entry.state === 'ask' ? 'bt-mw-island-sub bt-mw-ask' : 'bt-mw-island-sub' },
                  h('span', { className: 'bt-member-what' },
                    entry.state === 'ask' ? t('Waiting for your approval') : h(Shimmer, null, `${workPhrase(entry.doing)}…`)),
                  typeof at === 'number' ? h(Elapsed, { at, className: 'bt-member-time' }) : null))),
            h(StopMemberWork, { entry, bot: entry.bot, room: model.room, actions }))
        })))
    : null

  return h(IslandPod, {
    dotTone: model.dotTone,
    label: labelNode,
    count: model.count,
    faces: facesNode,
    action: !model.expandable ? h('span', { className: 'bt-mw-go', 'aria-hidden': true }, h(ChevronRightIcon)) : null,
    open: model.expandable && open,
    expandable: model.expandable,
    onClick: onBarClick,
    barClassName: 'bt-mw-island-bar',
    barAttrs: {
      'aria-label': model.ariaLabel,
      'data-member-island': model.kind,
    },
    panel,
  })
}

// The clock, and a count after the text, stay whole at the end; only the text is cut.
const stateLine = (className, at, what, after = null) => h('span', { className },
  h('span', { className: 'bt-member-what' }, what),
  after,
  typeof at === 'number' ? h(Elapsed, { at, className: 'bt-member-time' }) : null)

// Island, member details and Inbox name the Bot on the card when several Bots mix.
const whoMeta = (bot, at) => h('span', { className: 'bt-mw-head' },
  h('span', { className: 'bt-mw-who', style: { color: inkText(colorOf(bot)) } }, bot.name),
  typeof at === 'number' ? h(Elapsed, { at, className: 'bt-mw-time' }) : null)

// Answering here resolves the request and withdraws the Bot's own DSH card,
// so group, task and own-chat approvals all get buttons.
export function ApprovalCard({ approval, bot, actions, showBot = false, readOnly = false }) {
  return h(ToolApprovalCard, {
    approval,
    actions,
    readOnly,
    className: 'bt-approval-fill',
    icon: showBot ? h(BotMark, { bot, size: 18, state: 'alert' }) : null,
    headMeta: showBot ? whoMeta(bot, approval.at) : null,
    ariaLabel: t('{name} is waiting for your approval', { name: bot.name }),
    onOpenChat: () => actions.openSession(bot.id),
    openChatLabel: t("Open {name}'s chat", { name: bot.name }),
  })
}

export function ComputerAppApprovalCard({ ask, bot, actions, showBot = false, readOnly = false }) {
  return h(AppAccessCard, {
    ask,
    botName: bot.name,
    actions,
    readOnly,
    as: 'div',
    className: 'bt-approval-fill',
    icon: showBot ? h(BotMark, { bot, size: 18, state: 'alert' }) : null,
    headMeta: showBot ? whoMeta(bot, ask.at) : null,
  })
}

// A block the Bot reported itself has no task.blocked; updatedAt is not used, since
// every note refreshes it.
const taskSince = task => (task.status === 'blocked' && typeof task.blocked?.at === 'number' ? task.blocked.at : task.startedAt)

// A member's open board tasks in this group alone (#473), the most urgent first.
// Tasks of one status keep the board's order: by startedAt, the task's creation,
// oldest first.
export function memberTasks(room, botId) {
  const open = Object.values(room?.tasks ?? {})
    .filter(task => task.botId === botId && OPEN.includes(task.status))
    .sort((a, b) => taskUrgency(a.status) - taskUrgency(b.status) || a.startedAt - b.startedAt)
  if (open.length === 0) return null
  return { top: open[0], more: open.length - 1 }
}

// A member's second line in the group's details: what it is doing here, its most
// urgent open task here, or its role.
export function MemberState({ entry, bot, room }) {
  if (entry?.state === 'ask') {
    const at = entry.approvals?.[0]?.at ?? entry.computerAsks?.[0]?.at
    return stateLine('bt-member-state bt-mw-ask', at, t('Waiting for your approval'))
  }
  if (entry?.state !== 'work') {
    const tasks = memberTasks(room, bot.id)
    if (tasks) {
      const { top, more } = tasks
      return stateLine(top.status === 'blocked' ? 'bt-member-state bt-mw-ask' : 'bt-member-state', taskSince(top),
        `${t(STATUS_KEY[top.status] ?? top.status)} · ${top.goal}`,
        more > 0 ? h('span', { className: 'bt-member-more' }, `+${more}`) : null)
    }
    return bot.role ? stateLine('bt-member-state', undefined, bot.role) : null
  }
  return stateLine('bt-member-state', entry.doing.since, h(Shimmer, null, `${workPhrase(entry.doing)}…`))
}

// Work in this group can be stopped from its details, since the user cannot reach the
// member's group Session otherwise; a turn waiting for an approval still holds its work.
export function StopMemberWork({ entry, bot, room, actions }) {
  const [stopping, setStopping] = useState(false)
  if (!entry?.here || (entry.state !== 'work' && entry.state !== 'ask')) return null
  const stop = () => {
    setStopping(true)
    void Promise.resolve(actions.stopMemberWork(room.id, bot.id))
      .catch(error => actions.reportError(error, 'stop'))
      .finally(() => setStopping(false))
  }
  return h('button', { type: 'button', className: 'bt-member-stop', disabled: stopping, 'aria-label': `${t('Stop')} · ${bot.name}`, onClick: stop }, t('Stop'))
}

// The group's work stops all at once from its details: DSH's own stop reaches only the
// round, and a member the round moved on from keeps working.
export function StopRoomWork({ room, entries, actions }) {
  const [stopping, setStopping] = useState(false)
  if (!entries.some(entry => entry.here)) return null
  const stop = () => {
    setStopping(true)
    void Promise.resolve(actions.stopRoomWork(room.id))
      .catch(error => actions.reportError(error, 'stop'))
      .finally(() => setStopping(false))
  }
  const label = t('Stop all work in this group')
  return h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: stopping, 'aria-label': label, title: label, onClick: stop }, t('Stop all'))
}

export function MemberApprovals({ entry, bot, actions, readOnly = false }) {
  if (entry?.state !== 'ask') return null
  return h('div', { className: 'bt-member-cards' },
    (entry.approvals ?? []).map(approval => h(ApprovalCard, { key: `t:${approval.id}`, approval, bot, actions, readOnly })),
    (entry.computerAsks ?? []).map(ask => h(ComputerAppApprovalCard, { key: `c:${ask.id}`, ask, bot, actions, readOnly })))
}

function approvalSummary(approvals) {
  const seen = new Set()
  const bots = []
  for (const item of approvals) {
    if (!item.bot || seen.has(item.bot.id)) continue
    seen.add(item.bot.id)
    bots.push(item.bot)
  }
  const label = bots.length === 0 ? t('Waiting for your approval')
    : bots.length === 1 ? t('{name} is waiting for your approval', { name: bots[0].name })
      : bots.length === 2 ? t('{first} and {second} are waiting for your approval', { first: bots[0].name, second: bots[1].name })
        : t('{first}, {second} and {count} more are waiting for your approval', { first: bots[0].name, second: bots[1].name, count: bots.length - 2, total: bots.length })
  return { bots, label }
}

// The approval row and expandable cards rendered inside the top header island
// (for a group chat or a Bot with background-task approvals).
export function ApprovalIslandPod({ approvals, open, room, targetId = room?.id, actions, readOnly = false }) {
  const hasApprovals = Boolean(approvals && approvals.length > 0)
  const panelSlot = useIslandExit(hasApprovals && open, hasApprovals
    ? h('div', { className: 'bt-apv-panel', role: 'region', 'aria-label': t('Waiting for your approval') },
        approvals.map(item => (item.kind === 'computer-app'
          ? h(ComputerAppApprovalCard, { key: `c:${item.id}`, ask: item.ask, bot: item.bot, actions, showBot: true, readOnly })
          : h(ApprovalCard, { key: `t:${item.id}`, approval: item.approval, bot: item.bot, actions, showBot: true, readOnly }))))
    : null)
  if (!hasApprovals) return null
  const { bots, label } = approvalSummary(approvals)
  return h(Fragment, null,
    h('button', {
      type: 'button', className: 'bt-apv-bar', 'aria-expanded': open,
      onClick: () => actions.toggleApproval?.(targetId),
    },
    h('span', { className: 'bt-apv-dot', 'aria-hidden': true }),
    h('span', { className: 'bt-apv-label' }, label),
    approvals.length > 1 ? h('span', { className: 'bt-apv-count' }, approvals.length) : null,
    bots.length > 0 ? h('span', { className: 'bt-goal-faces', 'aria-hidden': true },
      bots.slice(0, FACES_MAX).map(bot => h('span', { key: bot.id, className: 'bt-goal-face' },
        h(BotMark, { bot, size: 18, state: 'alert' }))),
      bots.length > FACES_MAX ? h('span', { className: 'bt-goal-more' }, `+${bots.length - FACES_MAX}`) : null) : null,
    h('span', { className: 'bt-goal-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
    panelSlot)
}

export function useMemberWork(room, useWork, useComputer) {
  const work = useWork?.(value => value) ?? NO_WORK
  const computer = useComputer?.(value => value) ?? NO_COMPUTER
  return { entries: room ? memberWork(room, work, computer) : [] }
}

export const MEMBER_CSS = `
.bt-mw-island-bar{min-height:30px;padding:4px 14px;font-size:12px;line-height:16px}
.bt-mw-island-bar .bt-island-pod-dot{width:8px;height:8px}
.bt-mw-island-bar .bt-island-pod-label{font-weight:400;color:var(--bt-ink-2)}
.bt-mw-island-bar .bt-goal-faces{margin-left:0}
.bt-mw-island-bar[aria-expanded=true] .bt-goal-faces{display:none}
.bt-mw-bar-text{display:flex;align-items:center;gap:5px;min-width:0;max-width:100%}
.bt-mw-bar-text>*{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-mw-ask{color:var(--bt-warn)}
.bt-mw-bar-text>.bt-mw-ask{flex:0 1 auto}
.bt-mw-dot{flex:none;color:var(--bt-ink-3)}
.bt-mw-doing{flex:0 1 auto}
.bt-mw-go{flex:none;display:inline-flex;align-items:center;color:var(--bt-ink-3);transition:color .12s ease}
.bt-mw-island-bar:hover .bt-mw-go,.bt-mw-island-btn:hover .bt-mw-go{color:var(--bt-ink-2)}
.bt-mw-island-panel .bt-island-panel-body{gap:2px;padding:6px 8px 8px}
.bt-mw-island-list{display:flex;flex-direction:column;gap:2px}
.bt-mw-island-row{display:flex;align-items:center;gap:8px;min-width:0;border-radius:10px;padding:0 6px;transition:background-color .12s ease}
.bt-mw-island-row:hover{background:var(--bt-hover)}
.bt-mw-island-btn{flex:1;min-width:0;display:flex;align-items:center;gap:8px;padding:6px 2px;border:0;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;border-radius:8px}
.bt-mw-island-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-mw-island-btn>.bt-mark{flex:none}
.bt-mw-island-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.bt-mw-island-name{font-size:13px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-mw-island-sub{display:flex;align-items:center;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-mw-island-sub.bt-mw-ask{color:var(--bt-warn)}
.bt-members{display:flex;flex-direction:column;gap:2px;margin:0 -8px}
.bt-members-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.bt-members-head>.bt-section-title{margin:0}
/* The button hangs over the title's line, so the list below does not move when it appears. */
.bt-members-head>.bt-soft-sm{margin:-6px 0}
.bt-members-head>.bt-soft-sm:disabled{opacity:.5;cursor:default}
.bt-member{display:flex;flex-direction:column;border-radius:12px;animation:bt-rise .18s ease-out backwards}
.bt-member-row{position:relative;display:flex;align-items:center;gap:8px;min-height:48px;padding:0 8px;border-radius:12px;transition:background-color .12s ease}
.bt-member-row:hover{background:var(--bt-hover)}
.bt-member-open{flex:1;min-width:0;display:flex;align-items:center;gap:10px;padding:8px 0;border:0;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer}
.bt-member-open>.bt-mark{flex:none}
.bt-member-text{display:flex;flex-direction:column;min-width:0;gap:1px}
.bt-member-line{display:flex;align-items:center;gap:6px;min-width:0}
.bt-member-name{min-width:0;font-size:14px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-member-line>.bt-tag{font-size:11px;line-height:15px;padding:0 5px}
.bt-member-state{display:flex;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-member-what{min-width:0;overflow:hidden;text-overflow:ellipsis}
.bt-member-more{flex:none;margin-left:.3em}
.bt-member-time{flex:none;margin-left:.3em;font-variant-numeric:tabular-nums}
.bt-member-state.bt-mw-ask{color:var(--bt-warn)}
.bt-member-stop{flex:none;height:28px;padding:0 11px;border:0;border-radius:999px;background:var(--bt-main);box-shadow:inset 0 0 0 .5px var(--bt-line-2);color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;white-space:nowrap;cursor:pointer;touch-action:manipulation;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-member-stop:hover:not(:disabled){background:color-mix(in srgb,var(--bt-ink) 12%,var(--bt-main));color:var(--bt-ink)}
.bt-member-stop:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-member-stop:active:not(:disabled){scale:.94}
.bt-member-stop:disabled{opacity:.5;cursor:default}
.bt-member-cards{display:flex;flex-direction:column;gap:6px;padding:2px 8px 8px 50px}
.bt-mw-head{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px}
.bt-mw-who{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-approval .bt-mw-head{gap:4px}
.bt-approval .bt-mw-time{margin-left:0}
.bt-mw-time{flex:none;margin-left:auto;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
@media (prefers-reduced-motion:reduce){.bt-member{animation:none}.bt-member-stop{transition:opacity .12s ease,background-color .12s ease,color .12s ease}}
`
