import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isMuted, toggleMuted } from './notifications.js'
import { inkFill } from './inks.js'
import { isMainOf } from './sources.js'
import { HEADER, currentPart, stripHeader } from './text.js'
import { GearIcon, PinIcon, UnreadIcon, PencilIcon, StarLineIcon, CopyIcon, HideIcon, TrashIcon, DuplicateIcon, FolderIcon, PlusIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, ChevronDownIcon, PeopleIcon, SignOutIcon } from './icons.js'
import { BotMark, RoomAvatar } from './mark.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { stepMenuFocus, useViewport, viewBottom } from './motion.js'
import { t } from './i18n.js'

const SECTION_COLORS = ['blue', 'orange', 'green', 'violet', 'rose']
const SUBMENU_CLOSE_MS = 150

function newSectionAction(entryId, actions) {
  return async () => {
    const sec = await actions.saveSection({ items: [entryId] })
    if (sec?.id) actions.beginSectionRename(sec.id)
  }
}

function useSectionSubmenu({ menu, menuRef, enabled, leaving, tick }) {
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState(null)
  const triggerRef = useRef(null)
  const subRef = useRef(null)
  const closeTimerRef = useRef(0)
  const focusOnOpenRef = useRef(false)
  const openRef = useRef(false)
  openRef.current = open
  const placedRef = useRef(false)
  placedRef.current = place !== null
  const sideRef = useRef('right')
  sideRef.current = place?.side === 'left' ? 'left' : 'right'
  const menuKey = `${menu.kind ?? ''}:${menu.id ?? ''}:${menu.x}:${menu.y}`

  const clearTimer = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = 0
    }
  }
  const openNow = (focusFirst = false) => {
    clearTimer()
    focusOnOpenRef.current = focusFirst
    setOpen(true)
  }
  const closeNow = (restoreFocus = false) => {
    clearTimer()
    focusOnOpenRef.current = false
    setOpen(false)
    setPlace(null)
    if (restoreFocus) triggerRef.current?.focus?.()
  }
  const scheduleClose = (delay = SUBMENU_CLOSE_MS) => {
    clearTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = 0
      focusOnOpenRef.current = false
      setOpen(false)
      setPlace(null)
    }, delay)
  }
  const focusFirstSubItem = () => {
    if (placedRef.current) {
      focusOnOpenRef.current = false
      subRef.current?.querySelector?.('button[role^="menuitem"]:not(:disabled)')?.focus?.()
    } else {
      focusOnOpenRef.current = true
    }
  }
  const activate = (fromKeyboard = false) => {
    clearTimer()
    if (!openRef.current) {
      openNow(fromKeyboard)
      return
    }
    if (fromKeyboard) focusFirstSubItem()
  }

  useEscape(() => closeNow(true), enabled && open && !leaving, { priority: ESCAPE_PRIORITY.MENU + 1 })

  useEffect(() => {
    clearTimer()
    focusOnOpenRef.current = false
    setOpen(false)
    setPlace(null)
  }, [menuKey, leaving])

  useEffect(() => () => clearTimer(), [])

  useLayoutEffect(() => {
    if (!enabled || !open) return undefined
    const position = () => {
      const triggerBox = triggerRef.current?.getBoundingClientRect?.()
      const menuBox = menuRef.current?.getBoundingClientRect?.()
      const subBox = subRef.current?.getBoundingClientRect?.()
      if (!triggerBox || !subBox) return
      const gap = 4
      const margin = 8
      const anchorRight = menuBox ? menuBox.right : triggerBox.right
      const anchorLeft = menuBox ? menuBox.left : triggerBox.left
      let side = 'right'
      let left = anchorRight + gap
      if (left + subBox.width > window.innerWidth - margin) {
        const flipped = anchorLeft - subBox.width - gap
        if (flipped >= margin || anchorLeft > window.innerWidth - anchorRight) {
          side = 'left'
          left = Math.max(margin, flipped)
        } else {
          left = Math.max(margin, window.innerWidth - subBox.width - margin)
        }
      }
      const maxTop = Math.max(margin, viewBottom() - subBox.height - margin)
      const top = Math.max(margin, Math.min(triggerBox.top - 6, maxTop))
      setPlace(prev => (prev && prev.left === left && prev.top === top && prev.side === side ? prev : { left, top, side }))
    }
    position()
    const mainEl = menuRef.current
    if (!mainEl?.addEventListener) return undefined
    mainEl.addEventListener('scroll', position, { passive: true })
    return () => mainEl.removeEventListener('scroll', position)
  }, [enabled, open, menuKey, tick])

  const hasPlace = place !== null
  useLayoutEffect(() => {
    if (!enabled || !open || !hasPlace || !focusOnOpenRef.current) return
    focusOnOpenRef.current = false
    subRef.current?.querySelector?.('button[role^="menuitem"]:not(:disabled)')?.focus?.()
  }, [enabled, open, hasPlace])

  const handleKey = (event) => {
    const triggerEl = triggerRef.current
    if (!triggerEl) return false
    const active = document.activeElement
    const inSub = Boolean(openRef.current && subRef.current?.contains?.(active))
    const flippedLeft = sideRef.current === 'left'
    if (inSub) {
      const closeKey = flippedLeft ? 'ArrowRight' : 'ArrowLeft'
      if (event.key === closeKey) {
        event.preventDefault()
        event.stopPropagation()
        closeNow(true)
        return true
      }
      return stepMenuFocus(subRef.current, event, triggerEl)
    }
    const openKey = openRef.current && flippedLeft ? 'ArrowLeft' : 'ArrowRight'
    if (active === triggerEl && event.key === openKey) {
      event.preventDefault()
      event.stopPropagation()
      if (openRef.current) focusFirstSubItem()
      else openNow(true)
      return true
    }
    return false
  }

  return { open, place, triggerRef, subRef, clearTimer, openNow, closeNow, scheduleClose, activate, handleKey }
}

function sectionMoveEntry(entry, roster, actions) {
  const sections = roster.sections ?? []
  if (sections.length === 0 && !entry.sectionId) {
    return [t('Move to new section…'), PlusIcon, newSectionAction(entry.id, actions)]
  }
  return { kind: 'section-submenu', label: t('Move to section') }
}

function renderSectionSubmenu(entry, roster, actions, sub, leaving, onError) {
  if (!sub.open) return null
  const sections = roster.sections ?? []
  const runAndClose = (fn) => () => {
    sub.closeNow(false)
    actions.closeMenu()
    void Promise.resolve(fn()).catch(onError)
  }
  const style = sub.place
    ? { left: sub.place.left, top: sub.place.top }
    : { left: 0, top: 0, visibility: 'hidden' }
  return h('div', {
    ref: sub.subRef,
    className: 'bt-menu bt-menu-sub',
    role: 'menu',
    'aria-label': t('Move to section'),
    'data-side': sub.place?.side === 'left' ? 'left' : undefined,
    'data-leaving': leaving || undefined,
    style,
    onMouseEnter: () => sub.clearTimer(),
    onMouseLeave: () => sub.scheduleClose(),
  },
  sections.map(sec => {
    const active = entry.sectionId === sec.id
    return h('button', {
      key: sec.id,
      type: 'button',
      role: 'menuitemcheckbox',
      'aria-checked': active,
      onClick: runAndClose(() => actions.setFlags(entry.id, { sectionId: active ? null : sec.id })),
    },
    h('span', { className: 'bt-menu-sec-ico', style: sec.color ? { color: inkFill(sec.color) } : undefined }, h(FolderIcon)),
    h('span', { className: 'bt-menu-label' }, sec.name),
    active ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)
  }),
  sections.length > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
  entry.sectionId ? h('button', {
    key: 'remove',
    type: 'button',
    role: 'menuitem',
    onClick: runAndClose(() => actions.setFlags(entry.id, { sectionId: null })),
  }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Remove from section'))) : null,
  h('button', {
    key: 'new',
    type: 'button',
    role: 'menuitem',
    onClick: runAndClose(newSectionAction(entry.id, actions)),
  }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Move to new section…'))))
}

const useNullWork = () => 'null'
const useNullSessions = () => null

function transcriptOf(list, id, name, hiddenTurns = []) {
  const outline = list?.projectionsBySession?.[id]?.values?.turnOutline ?? list?.byId?.[id]?.projectionValues?.turnOutline
  if (!Array.isArray(outline)) return ''
  const lines = []
  for (const entry of outline) {
    if (hiddenTurns.includes(entry.turn)) continue
    if (entry.prompt && !HEADER.test(entry.prompt)) lines.push(`**${t('You')}:** ${entry.prompt.trim()}`)
    if (entry.response) lines.push(`**${name}:** ${stripHeader(entry.response).trim()}`)
  }
  return lines.join('\n\n')
}

export function ContextMenu({ menu, roster, actions, useWork, useSessions, leaving = false }) {
  useEscape(() => actions.closeMenu(), !leaving, { priority: ESCAPE_PRIORITY.MENU })
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  const [armedDelete, setArmedDelete] = useState(false)
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  const isSpecial = menu.kind === 'agent' || menu.kind === 'agent-session' || menu.kind === 'section' || menu.kind === 'section-add'
  const sub = useSectionSubmenu({ menu, menuRef: ref, enabled: !isSpecial, leaving, tick })
  useEffect(() => {
    const onDown = (event) => { if (!(event.target instanceof Element) || !event.target.closest('.bt-menu')) actions.closeMenu() }
    const onKey = (event) => {
      if (sub.handleKey(event)) return
      if (stepMenuFocus(ref.current, event, trigger.current) && document.activeElement !== sub.triggerRef.current) {
        sub.closeNow(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [])
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    setPlace({ left: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, viewBottom() - box.height - 8)) })
  }, [menu.x, menu.y, tick])
  const bot = isSpecial ? undefined : roster.byId[menu.id]
  const room = isSpecial ? undefined : roster.roomsById[menu.id]
  // Only a Bot that is waiting on a hand-off offers to give one up. Keep hook order unconditional.
  const useReadWork = useWork ?? useNullWork
  const waitsRaw = useReadWork(work => JSON.stringify(bot ? (work.waiting?.[bot.id] ?? null) : null))
  const waits = useMemo(() => JSON.parse(waitsRaw), [waitsRaw])
  const sessionsRef = useRef(null)
  const useReadSessions = useSessions ?? useNullSessions
  useReadSessions((list) => { sessionsRef.current = list; return null })
  if (menu.kind === 'agent' || menu.kind === 'agent-session') return h(AgentMenu, { menu, roster, actions, leaving })
  if (menu.kind === 'section' || menu.kind === 'section-add') return h(SectionMenu, { menu, roster, actions, leaving })
  const entry = bot ?? room
  if (entry === undefined) return null
  const isMainBot = isMainOf(roster, menu.id)
  const isTile = roster.mainBotId === menu.id
  const mainCount = (roster.mainBotIds ?? []).length
  const isPrivate = bot?.private === true
  const deleteLabel = armedDelete
    ? t('Click again to delete')
    : (room ? t('Delete group') : t('Delete'))
  const moveEntry = isTile ? null : sectionMoveEntry(entry, roster, actions)
  const hasSectionSubmenu = Boolean(moveEntry && !Array.isArray(moveEntry))
  const groups = [
    [
      isTile ? null : [entry.pinned ? t('Unpin') : t('Pin'), PinIcon, () => actions.setFlags(menu.id, { pinned: !entry.pinned })],
      moveEntry,
      [t('Mark as Unread'), UnreadIcon, () => actions.markUnread(menu.id)],
      [isMuted(entry.id) ? t('Unmute notifications') : t('Mute notifications'), UnreadIcon, () => toggleMuted(entry.id)],
    ],
    [
      bot ? [t('Rename Bot'), PencilIcon, () => actions.renameBot(bot.id)] : null,
      bot ? [t('Edit Bot'), GearIcon, () => actions.openSettings('bots', bot.id)] : null,
      room ? [t('Group settings'), GearIcon, () => actions.openSettings('groups', room.id)] : null,
      room ? [t('Rename group'), PencilIcon, () => actions.renameBot(room.id)] : null,
      bot && !isPrivate ? [t('Duplicate'), DuplicateIcon, async () => { const copy = await actions.duplicateBot(bot.id); actions.openSession(copy.id) }] : null,
      bot && !isMainBot && !isPrivate ? [t('Make Main Bot'), StarLineIcon, () => actions.setMain(bot.id, true)] : null,
      bot && isMainBot && mainCount > 1 ? [t('Remove Main Bot role'), StarLineIcon, () => actions.setMain(bot.id, false)] : null,
    ],
    [
      [t('Copy conversation as Markdown'), CopyIcon, () => {
        const part = bot ? currentPart(bot) : menu.id
        const transcript = transcriptOf(sessionsRef.current, part, bot?.name ?? room?.name ?? t('Bot'), roster.exchangeTurns?.[part])
        if (transcript) return navigator.clipboard?.writeText(transcript)
      }],
      [t('Copy conversation ID'), CopyIcon, () => navigator.clipboard?.writeText(bot ? currentPart(bot) : menu.id)],
    ],
    bot ? (waits?.waits ?? []).map(item => [t('Give up waiting for {name}', { name: item.name ?? t('a Bot') }), SignOutIcon, () => actions.abandonWork(item.id)]) : [],
    [
      isMainBot ? null : [t('Hide from sidebar'), HideIcon, () => actions.setFlags(menu.id, { hidden: true })],
      isMainBot ? null : [deleteLabel, TrashIcon, () => (bot ? actions.deleteBot(bot.id) : actions.deleteRoom(menu.id)), true, false, true],
    ],
  ].map(group => group.filter(Boolean)).filter(group => group.length > 0)
  const mainMenu = h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': t('{name} actions', { name: bot?.name ?? room.name }), style: place, 'data-leaving': leaving || undefined },
    groups.map((group, index) => h(Fragment, { key: index },
      index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
      group.map((item) => {
        if (!Array.isArray(item)) {
          return h('button', {
            key: 'move-section',
            ref: sub.triggerRef,
            type: 'button',
            role: 'menuitem',
            'aria-haspopup': 'menu',
            'aria-expanded': sub.open,
            'data-sub-open': sub.open ? '' : undefined,
            onMouseEnter: () => sub.openNow(false),
            onMouseLeave: () => sub.scheduleClose(),
            onClick: (event) => sub.activate(event?.detail === 0),
          }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, item.label), h('span', { className: 'bt-menu-sub-chev' }, h(sub.open && sub.place?.side === 'left' ? ChevronLeftIcon : ChevronRightIcon)))
        }
        const [label, Icon, run, danger, checked, confirm] = item
        return h('button', {
          key: confirm ? 'delete' : label, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
          'data-confirm': confirm && armedDelete ? '' : undefined,
          onMouseEnter: hasSectionSubmenu && sub.open ? () => sub.scheduleClose() : undefined,
          onClick: () => {
            if (confirm && !armedDelete) { setArmedDelete(true); return }
            sub.closeNow(false)
            actions.closeMenu()
            void Promise.resolve(run()).catch(error => actions.reportError(error, 'menu'))
          },
        }, h(Icon), h('span', { className: 'bt-menu-label' }, label), checked ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)
      }))))
  return hasSectionSubmenu
    ? h(Fragment, null, mainMenu, renderSectionSubmenu(entry, roster, actions, sub, leaving, error => actions.reportError(error, 'menu')))
    : mainMenu
}

function SectionMenu({ menu, roster, actions, leaving }) {
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  useEffect(() => {
    const onKey = (event) => { stepMenuFocus(ref.current, event, trigger.current) }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    setPlace({ left: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, viewBottom() - box.height - 8)) })
  }, [menu.x, menu.y, tick])
  const sections = roster.sections ?? []
  const index = sections.findIndex(sec => sec.id === menu.id)
  const sec = sections[index]
  if (sec === undefined) return null
  if (menu.kind === 'section-add') {
    const candidates = [
      ...roster.bots.filter(bot => bot.id !== roster.mainBotId && !bot.hidden).map(bot => ({ kind: 'bot', item: bot })),
      ...roster.rooms.filter(room => !room.hidden).map(room => ({ kind: 'room', item: room })),
    ]
    return h('div', { ref, className: 'bt-menu bt-sec-add-menu', role: 'menu', 'aria-label': t('Add to {name}', { name: sec.name }), style: place, 'data-leaving': leaving || undefined },
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { actions.closeMenu(); actions.openNewChat('create', sec.id) },
      }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Create new Bot'))),
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { actions.closeMenu(); actions.openNewChat('group', sec.id) },
      }, h(PeopleIcon), h('span', { className: 'bt-menu-label' }, t('Create group chat'))),
      candidates.length > 0 ? h(Fragment, null,
        h('div', { className: 'bt-menu-sep', role: 'separator' }),
        h('div', { className: 'bt-menu-sub-head' }, t('Add existing')),
        h('div', { className: 'bt-sec-add-list' },
          candidates.map(({ kind, item }) => {
            const inside = item.sectionId === sec.id
            const otherSec = item.sectionId && !inside ? sections.find(s => s.id === item.sectionId)?.name : undefined
            return h('button', {
              key: item.id, type: 'button', role: 'menuitem',
              onClick: () => {
                actions.closeMenu()
                void Promise.resolve(actions.setFlags(item.id, { sectionId: inside ? null : sec.id })).catch(error => actions.reportError(error, 'menu'))
              },
            },
            kind === 'room' ? h(RoomAvatar, { room: item, roster, size: 18 }) : h(BotMark, { bot: item, size: 18 }),
            h('span', { className: 'bt-menu-label' }, item.name),
            inside ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : otherSec ? h('span', { className: 'bt-menu-hint' }, otherSec) : null)
          }))) : null)
  }
  const move = (delta) => {
    const next = sections.map(entry => entry.id)
    const target = index + delta
    if (target < 0 || target >= next.length) return
    const [picked] = next.splice(index, 1)
    next.splice(target, 0, picked)
    void Promise.resolve(actions.reorderSections(next)).catch(error => actions.reportError(error, 'menu'))
  }
  return h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': t('{name} actions', { name: sec.name }), style: place, 'data-leaving': leaving || undefined },
    h('button', {
      type: 'button', role: 'menuitem',
      onClick: () => { actions.closeMenu(); actions.beginSectionRename(sec.id) },
    }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, t('Rename section'))),
    h('button', {
      type: 'button', role: 'menuitem',
      onClick: () => { actions.closeMenu(); actions.openNewChat('create', sec.id) },
    }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Create new Bot'))),
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    h('div', { className: 'bt-menu-sub-head' }, t('Section color')),
    h('div', { className: 'bt-menu-colors' },
      h('button', {
        type: 'button', className: 'bt-menu-color-dot', 'aria-label': t('None'), title: t('None'), 'aria-pressed': !sec.color,
        style: { background: 'var(--bt-hover)' },
        onClick: () => { actions.closeMenu(); void Promise.resolve(actions.saveSection({ id: sec.id, color: null })).catch(error => actions.reportError(error, 'menu')) },
      }),
      SECTION_COLORS.map(color => h('button', {
        key: color, type: 'button', className: 'bt-menu-color-dot', 'aria-label': t(color[0].toUpperCase() + color.slice(1)), title: t(color[0].toUpperCase() + color.slice(1)), 'aria-pressed': sec.color === color,
        style: { background: inkFill(color) },
        onClick: () => { actions.closeMenu(); void Promise.resolve(actions.saveSection({ id: sec.id, color })).catch(error => actions.reportError(error, 'menu')) },
      }))),
    index > 0 ? h('button', { type: 'button', role: 'menuitem', onClick: () => { actions.closeMenu(); move(-1) } }, h(ChevronUpIcon), h('span', { className: 'bt-menu-label' }, t('Move section up'))) : null,
    index < sections.length - 1 ? h('button', { type: 'button', role: 'menuitem', onClick: () => { actions.closeMenu(); move(1) } }, h(ChevronDownIcon), h('span', { className: 'bt-menu-label' }, t('Move section down'))) : null,
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    h('button', {
      type: 'button', role: 'menuitem', className: 'bt-danger',
      onClick: () => { actions.closeMenu(); void Promise.resolve(actions.deleteSection(sec.id)).catch(error => actions.reportError(error, 'menu')) },
    }, h(TrashIcon), h('span', { className: 'bt-menu-label' }, t('Ungroup section'))))
}

// Menus for the DSH Agent row and its Sessions; none of the Bot entries apply.
function AgentMenu({ menu, roster, actions, leaving }) {
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  const sub = useSectionSubmenu({ menu, menuRef: ref, enabled: menu.kind === 'agent', leaving, tick })
  useEffect(() => {
    const onKey = (event) => {
      if (sub.handleKey(event)) return
      if (stepMenuFocus(ref.current, event, trigger.current) && document.activeElement !== sub.triggerRef.current) {
        sub.closeNow(false)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    setPlace({ left: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, viewBottom() - box.height - 8)) })
  }, [menu.x, menu.y, tick])
  const agent = roster.agentsById[menu.kind === 'agent' ? menu.id : menu.agentId]
  if (agent === undefined) return null
  const moveEntry = menu.kind === 'agent' ? sectionMoveEntry(agent, roster, actions) : null
  const hasSectionSubmenu = Boolean(moveEntry && !Array.isArray(moveEntry))
  const groups = menu.kind === 'agent'
    ? [
        [
          [agent.pinned ? t('Unpin') : t('Pin'), PinIcon, () => actions.setFlags(agent.id, { pinned: !agent.pinned })],
          moveEntry,
        ],
        [
          [t('Remove DSH Agent'), TrashIcon, () => actions.removeAgent(agent.id), true],
        ],
      ].map(group => group.filter(Boolean)).filter(group => group.length > 0)
    : [
        [
          [t('Rename'), PencilIcon, () => actions.beginAgentRename(menu.id)],
          typeof actions.forkSession === 'function'
            ? [t('Fork session'), DuplicateIcon, () => actions.forkSession(menu.id)]
            : null,
        ].filter(Boolean),
        [
          [t('Archive'), TrashIcon, () => actions.archiveAgentSession(agent.id, menu.id), true],
        ],
      ]
  const mainMenu = h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': menu.kind === 'agent' ? 'DSH Agent' : t('Session actions'), style: place, 'data-leaving': leaving || undefined },
    groups.map((group, index) => h(Fragment, { key: index },
      index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
      group.map((item) => {
        if (!Array.isArray(item)) {
          return h('button', {
            key: 'move-section',
            ref: sub.triggerRef,
            type: 'button',
            role: 'menuitem',
            'aria-haspopup': 'menu',
            'aria-expanded': sub.open,
            'data-sub-open': sub.open ? '' : undefined,
            onMouseEnter: () => sub.openNow(false),
            onMouseLeave: () => sub.scheduleClose(),
            onClick: (event) => sub.activate(event?.detail === 0),
          }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, item.label), h('span', { className: 'bt-menu-sub-chev' }, h(sub.open && sub.place?.side === 'left' ? ChevronLeftIcon : ChevronRightIcon)))
        }
        const [label, Icon, run, danger, checked] = item
        return h('button', {
          key: label, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
          onMouseEnter: hasSectionSubmenu && sub.open ? () => sub.scheduleClose() : undefined,
          onClick: () => { sub.closeNow(false); actions.closeMenu(); void Promise.resolve(run()).catch(error => console.warn('[ds-bot]', error)) },
        }, h(Icon), h('span', { className: 'bt-menu-label' }, label), checked ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)
      }))))
  return hasSectionSubmenu
    ? h(Fragment, null, mainMenu, renderSectionSubmenu(agent, roster, actions, sub, leaving, error => console.warn('[ds-bot]', error)))
    : mainMenu
}
