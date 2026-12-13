// Classic Agent mode sidebar, session header, and blank-session hero for the desktop
// app's own interface (docs/plans/2026-11-21-own-frontend.md): a plain session list
// (create, rename, archive) sharing the exact same conversation view and workspace right panel.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { FishLogo } from '../../../ds-bot/src/client/dsh-primitives.js'
import { FolderMenu } from '../../../ds-bot/src/client/folder-menu.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ArchiveIcon, ChevronRightIcon, DotsIcon, FolderIcon, GlobeIcon, PencilIcon, PeopleIcon, PlusIcon, SidebarIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { useAutoHideScrollbar } from '../../../ds-bot/src/client/motion.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { relativeShort } from '../../../ds-bot/src/client/text.js'
import { activityTime } from '../../../ds-bot/src/shared/conversation-order.js'
import { BackgroundJobPanel, JOB_STATUS_LABELS, JobStopButton, jobStatusTone } from './background-job-panel.js'

const CLASSIC_BROWSER_OWNER = 'classic'

const sessionLabel = session => (!session.blank && session.title && session.title.trim() !== '' ? session.title : t('New session'))

function folderBaseName(cwd) {
  if (typeof cwd !== 'string') return ''
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

function canSwimOnHover(event) {
  if (event?.pointerType === 'touch') return false
  if (typeof document !== 'undefined') {
    const fx = document.body?.dataset?.btEffects
    if (fx === 'off' || fx === 'reduced') return false
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches
  }
  return false
}

function ClassicSessionRow({ session, agent, actions, renaming, readOnly }) {
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  useLayoutEffect(() => {
    if (!renaming) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [renaming])

  if (renaming) {
    const initialTitle = session.blank ? '' : session.title
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === initialTitle) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, session.id, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('div', { className: 'dsb-classic-row dsb-classic-editing', role: 'listitem' },
      h('input', {
        ref: inputRef,
        className: 'bt-input dsb-classic-input',
        defaultValue: initialTitle,
        placeholder: t('New session'),
        'aria-label': t('Rename'),
        onKeyDown: (event) => {
          if (event.nativeEvent?.isComposing) return
          if (event.key === 'Enter') commit(true)
          else if (event.key === 'Escape') {
            event.stopPropagation()
            commit(false)
          }
        },
        onBlur: () => commit(true),
      }))
  }

  return h('div', {
    className: 'dsb-classic-row',
    role: 'listitem',
    'data-active': session.active ? '' : undefined,
    'data-has-actions': !readOnly ? '' : undefined,
    'data-session-id': session.id,
  },
  h('button', {
    type: 'button',
    className: 'dsb-classic-btn',
    'aria-current': session.active ? 'page' : undefined,
    onClick: () => actions.openAgentSession(session.id),
    onContextMenu: (event) => {
      event.preventDefault()
      event.stopPropagation()
      actions.openMenu?.({ kind: 'agent-session', id: session.id, agentId: agent.id, x: event.clientX, y: event.clientY })
    },
  },
  session.running ? h('span', { className: 'dsb-classic-dot', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-classic-title' }, sessionLabel(session)),
  session.at > 0 ? h('span', { className: 'dsb-classic-time' }, relativeShort(session.at)) : null),
  !readOnly ? h('div', { className: 'dsb-classic-acts' },
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-act',
      'aria-label': t('Rename'),
      title: t('Rename'),
      onClick: (event) => {
        event.stopPropagation()
        actions.beginAgentRename?.(session.id)
      },
    }, h(PencilIcon)),
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-act',
      'aria-label': t('Archive'),
      title: t('Archive'),
      onClick: (event) => {
        event.stopPropagation()
        void actions.archiveAgentSession(agent.id, session.id).catch(error => actions.reportError?.(error, 'agent-archive'))
      },
    }, h(ArchiveIcon))) : null)
}

export function ClassicSidebar({ useRoster, useSessions, useSessionStatus, useUi, actions, wide, pluginRows }) {
  const roster = useRoster(value => value)
  const agent = (roster.agents ?? [])[0] ?? null
  const readOnly = Boolean(roster.readOnly)
  const renaming = useUi(value => value.renameAgent)

  const sessionIds = agent?.sessions ?? []
  const infoKey = useSessions(list => JSON.stringify(sessionIds.map((id, order) => {
    const row = list.byId[id]
    const blank = row?.blank === true
    return {
      id,
      order,
      blank,
      title: blank ? '' : (row?.displayTitle || row?.title || ''),
      at: activityTime(row?.updatedAt),
      running: row?.running === true,
      active: (row?.retainedBy?.mainView ?? 0) > 0,
    }
  }).sort((a, b) => (b.at - a.at) || (b.order - a.order))))

  const statusKey = useSessionStatus(map => JSON.stringify(sessionIds.map(id => ({
    id,
    running: map.get(id)?.running === true,
  }))))

  const sessions = useMemo(() => {
    const statuses = Object.fromEntries(JSON.parse(statusKey).map(entry => [entry.id, entry]))
    return JSON.parse(infoKey).map(entry => ({
      ...entry,
      running: statuses[entry.id]?.running ?? entry.running,
    }))
  }, [infoKey, statusKey])

  const createSession = () => {
    if (readOnly) return
    const promise = agent
      ? actions.newAgentSession(agent.id)
      : actions.addAgent()
    void Promise.resolve(promise).catch(error => actions.reportError?.(error, 'agent-session'))
  }

  const onListScroll = useAutoHideScrollbar()

  if (!wide) {
    return h('div', { className: 'dsb-classic-rail', 'data-classic-sidebar': 'rail' },
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-rail-btn',
        disabled: readOnly,
        'aria-label': t('New session'),
        title: t('New session'),
        onClick: createSession,
      }, h(PlusIcon)))
  }

  return h('div', { className: 'dsb-classic-side', 'data-classic-sidebar': 'wide' },
    h('div', { className: 'dsb-classic-head' },
      h('span', { className: 'dsb-classic-brand' },
        h('span', { className: 'dsb-classic-brand-logo', 'aria-hidden': true }, h(FishLogo, { size: 22 })),
        h('span', { className: 'dsb-classic-brand-name' }, 'DSH Agent')),
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-collapse',
        'aria-label': t('Collapse sidebar'),
        title: t('Collapse sidebar'),
        onClick: () => actions.toggleSidebar?.(),
      }, h(SidebarIcon))),
    readOnly ? h('div', { className: 'bt-hint bt-read-only dsb-classic-read-only', role: 'status' }, hostText(roster.readOnly)) : null,
    h('button', {
      type: 'button',
      className: 'dsb-classic-new',
      disabled: readOnly,
      onClick: createSession,
    },
    h('span', { className: 'dsb-classic-new-ico', 'aria-hidden': true }, h(PlusIcon)),
    h('span', { className: 'dsb-classic-new-label' }, t('New session'))),
    h('div', { className: 'dsb-classic-list', role: 'list', 'aria-label': t('Classic Agent mode'), onScroll: onListScroll },
      pluginRows,
      sessions.length === 0
        ? h('div', { className: 'dsb-classic-empty' },
          h('span', { className: 'dsb-classic-empty-mark', 'aria-hidden': true }, h(FishLogo, { size: 28 })),
          h('span', { className: 'dsb-classic-empty-text' }, t('No messages yet')))
        : sessions.map(session => h(ClassicSessionRow, {
          key: session.id,
          session,
          agent,
          actions,
          renaming: renaming === session.id,
          readOnly,
        }))))
}

const NO_STATUS_MAP = new Map()
const NO_UI_STATE = {}
const EMPTY_LIST = []
const NO_ROSTER_STATE = { browser: true }
const useNoStatus = selector => selector(NO_STATUS_MAP)
const useNoUi = selector => selector(NO_UI_STATE)
const useNoRoster = selector => selector(NO_ROSTER_STATE)

function subagentModeText(mode) {
  if (mode === 'continuable') return t('Continuable')
  if (mode === 'one-shot' || mode === 'one_shot') return t('One-shot')
  if (mode === 'external') return t('External')
  return ''
}

function usePopoverDismiss(open, rootRef, close) {
  useEscape(close, open, { priority: 25 })
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const onDown = (event) => {
      if (rootRef.current && event.target && rootRef.current.contains(event.target)) return
      close()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open, rootRef, close])
}

function ClassicSubagentMenu({ sessionId, catalog, useSessionStatus, onOpenSubagent }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  usePopoverDismiss(open, rootRef, close)

  const items = Array.isArray(catalog) ? catalog : EMPTY_LIST
  const childIds = useMemo(() => items.map(item => item.childSessionId), [items])
  const runningKey = (useSessionStatus ?? useNoStatus)(map => JSON.stringify(
    childIds.map(id => [id, map.get(id)?.running === true]),
  ))
  const runningById = useMemo(() => new Map(JSON.parse(runningKey)), [runningKey])

  if (items.length === 0) return null
  const runningCount = items.filter(item => runningById.get(item.childSessionId) === true).length

  return h('div', { ref: rootRef, className: 'dsb-classic-pop-wrap' },
    h('button', {
      type: 'button',
      className: 'dsb-classic-bar-pill',
      'data-classic-subagents': '',
      'data-active': runningCount > 0 ? '' : undefined,
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-label': t('Subagents'),
      title: t('Subagents'),
      onClick: () => setOpen(v => !v),
    },
    h(PeopleIcon),
    h('span', { className: 'dsb-classic-pill-count' }, String(items.length)),
    runningCount > 0 ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null),
    open ? h('div', { className: 'dsb-classic-popover', role: 'menu', 'aria-label': t('Subagents') },
      h('div', { className: 'dsb-classic-pop-head' }, t('Subagents')),
      h('div', { className: 'dsb-classic-pop-list' },
        items.map((item) => {
          const isRunning = runningById.get(item.childSessionId) === true
          const label = item.label || item.name || item.childSessionId
          const modeLabel = subagentModeText(item.mode)
          const clickable = item.mode !== 'external' && typeof onOpenSubagent === 'function'
          return h('button', {
            key: item.childSessionId,
            type: 'button',
            role: 'menuitem',
            className: 'dsb-classic-pop-row',
            disabled: !clickable,
            onClick: () => {
              if (!clickable) return
              onOpenSubagent({
                sessionId: item.childSessionId,
                parentSessionId: sessionId,
                mode: item.mode || 'unknown',
                label,
                name: item.name || '',
              })
              setOpen(false)
            },
          },
          h('span', { className: 'dsb-classic-pop-title', title: label }, label),
          h('span', { className: 'dsb-classic-pop-meta' },
            isRunning
              ? h('span', { className: 'dsb-tool-pill', 'data-tone': 'ok' }, t('Running'))
              : h('span', { className: 'dsb-tool-pill' }, t('Completed')),
            modeLabel ? h('span', { className: 'dsb-tool-pill' }, modeLabel) : null))
        }))) : null)
}

function ClassicJobsMenu({ sessionId, feed, readOnly }) {
  const [open, setOpen] = useState(false)
  const [jobs, setJobs] = useState(EMPTY_LIST)
  const [previewId, setPreviewId] = useState(null)
  const rootRef = useRef(null)
  const mountedRef = useRef(true)
  const close = useCallback(() => setOpen(false), [])
  usePopoverDismiss(open, rootRef, close)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refresh = useCallback(async () => {
    if (!sessionId) { setJobs(EMPTY_LIST); return }
    try {
      const res = await call('job-list', { sessionId })
      if (!mountedRef.current) return
      setJobs(Array.isArray(res?.jobs) ? res.jobs : EMPTY_LIST)
    } catch {
      if (mountedRef.current) setJobs(EMPTY_LIST)
    }
  }, [sessionId])

  useEffect(() => {
    setPreviewId(null)
    if (!sessionId) { setJobs(EMPTY_LIST); return undefined }
    void refresh()
    if (!feed || typeof feed.on !== 'function') return undefined
    return feed.on((event, data) => {
      if (event !== 'jobs') return
      if (data?.sessionId && data.sessionId !== sessionId) return
      void refresh()
    })
  }, [sessionId, feed, refresh])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  if (jobs.length === 0) return null
  const runningCount = jobs.filter(item => item?.status === 'running' || item?.status === 'stopping').length

  return h('div', { ref: rootRef, className: 'dsb-classic-pop-wrap' },
    h('button', {
      type: 'button',
      className: 'dsb-classic-bar-pill',
      'data-classic-jobs': '',
      'data-active': runningCount > 0 ? '' : undefined,
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
      'aria-label': t('Background jobs'),
      title: t('Background jobs'),
      onClick: () => setOpen(v => !v),
    },
    h(TerminalIcon),
    h('span', { className: 'dsb-classic-pill-count' }, String(runningCount > 0 ? runningCount : jobs.length)),
    runningCount > 0 ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null),
    open ? h('div', { className: 'dsb-classic-popover dsb-classic-jobs-pop', role: 'region', 'aria-label': t('Background jobs') },
      h('div', { className: 'dsb-classic-pop-head' },
        h('span', null, t('Background jobs')),
        runningCount > 0 ? h('span', { className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('{count} running', { count: runningCount })) : null),
      h('div', { className: 'dsb-classic-pop-list' },
        jobs.map((item) => {
          const isOpen = previewId === item.id
          return h('div', { key: item.id, className: 'dsb-classic-job-item' },
            h('div', { className: 'dsb-classic-job-head' },
              h('button', {
                type: 'button',
                className: 'dsb-classic-job-toggle',
                'aria-expanded': isOpen,
                onClick: () => setPreviewId(cur => (cur === item.id ? null : item.id)),
              },
              h('span', { className: 'dsb-classic-job-chev', 'data-open': isOpen ? '' : undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
              h('span', { className: 'dsb-classic-pop-title', title: item.label || item.id }, item.label || item.id)),
              h('span', { className: 'dsb-tool-pill', 'data-tone': jobStatusTone(item.status) }, t(JOB_STATUS_LABELS[item.status] ?? item.status)),
              item.status === 'running' && !readOnly
                ? h(JobStopButton, { sessionId, jobId: item.id, onStopped: () => { void refresh() } })
                : null),
            isOpen ? h('div', { className: 'dsb-classic-job-body' },
              h(BackgroundJobPanel, { sessionId, jobId: item.id, feed, readOnly, initialStatus: item.status })) : null)
        }))) : null)
}

export function ClassicHeader({
  sessionId,
  agent,
  useSessions,
  useSessionStatus,
  useUi,
  useRoster,
  actions,
  readOnly = false,
  sidebarWide = true,
  subagentCatalog = EMPTY_LIST,
  onOpenSubagent = null,
  feed = null,
}) {
  const hasRow = useSessions(list => list.byId[sessionId] !== undefined)
  const title = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row || row.blank === true) return ''
    return row.displayTitle || row.title || ''
  })
  const blank = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row) return true
    if (row.blank !== true) return false
    const outline = row.projectionValues?.turnOutline
    return !Array.isArray(outline) || outline.length === 0
  })
  const running = (useSessionStatus ?? useNoStatus)(map => map.get(sessionId)?.running === true)
  const renaming = (useUi ?? useNoUi)(value => value.renameAgent === sessionId)
  const panelView = (useUi ?? useNoUi)(value => (value.details ? value.view : null))
  const browserEnabled = (useRoster ?? useNoRoster)(value => value.browser !== false)
  const moreRef = useRef(null)
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  const inlineRename = renaming && !sidebarWide

  useLayoutEffect(() => {
    if (!inlineRename) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [inlineRename])

  const named = !blank && title.trim() !== ''
  const label = named ? title : t('New session')
  const showActions = !readOnly && Boolean(agent) && hasRow && !blank
  const canToggleRightPanel = typeof actions?.toggleRightPanel === 'function' || typeof actions?.openFiles === 'function'
  const canToggleBrowser = browserEnabled && (typeof actions?.toggleBrowser === 'function' || typeof actions?.openBrowser === 'function')

  const rightControls = (canToggleRightPanel || canToggleBrowser)
    ? h('div', { className: 'dsb-classic-bar-right' },
      canToggleBrowser ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-classic-bar-tool',
        'aria-label': t('Toggle Bot browser'),
        'aria-pressed': panelView === 'browser',
        title: t('Toggle Bot browser'),
        onClick: () => {
          if (typeof actions.toggleBrowser === 'function') actions.toggleBrowser(CLASSIC_BROWSER_OWNER)
          else actions.openBrowser?.(CLASSIC_BROWSER_OWNER)
        },
      }, h(GlobeIcon)) : null,
      canToggleRightPanel ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-classic-bar-tool',
        'aria-label': t('Toggle right panel'),
        'aria-pressed': panelView === 'workspace',
        title: t('Toggle right panel'),
        onClick: () => {
          if (typeof actions.toggleRightPanel === 'function') actions.toggleRightPanel()
          else actions.openFiles?.()
        },
      }, h(FolderIcon)) : null)
    : null

  if (inlineRename && agent) {
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === title) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, sessionId, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('header', { className: 'dsb-classic-bar dsb-classic-bar-editing' },
      h('div', { className: 'dsb-classic-bar-edit' },
        h('input', {
          ref: inputRef,
          className: 'bt-input dsb-classic-bar-input',
          defaultValue: title,
          placeholder: t('New session'),
          'aria-label': t('Rename'),
          onKeyDown: (event) => {
            if (event.nativeEvent?.isComposing) return
            if (event.key === 'Enter') commit(true)
            else if (event.key === 'Escape') {
              event.stopPropagation()
              commit(false)
            }
          },
          onBlur: () => commit(true),
        })),
      rightControls)
  }

  const openActionsMenu = (event) => {
    event.stopPropagation()
    const rect = moreRef.current?.getBoundingClientRect?.()
    const x = rect ? Math.round(rect.left) : event.clientX
    const y = rect ? Math.round(rect.bottom + 6) : event.clientY
    actions.openMenu?.({ kind: 'agent-session', id: sessionId, agentId: agent.id, x, y })
  }

  if (blank) {
    return h('header', { className: 'dsb-classic-bar', 'data-blank': '' }, rightControls)
  }

  return h('header', {
    className: 'dsb-classic-bar',
    'data-has-actions': showActions ? '' : undefined,
  },
  h('div', { className: 'dsb-classic-bar-center' },
    h('span', { className: 'dsb-classic-bar-title', title: label }, label),
    running ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null,
    showActions ? h('button', {
      ref: moreRef,
      type: 'button',
      className: 'dsb-classic-bar-more',
      'aria-label': t('Session actions'),
      'aria-haspopup': 'menu',
      title: t('Session actions'),
      onClick: openActionsMenu,
    }, h(DotsIcon)) : null),
  h('div', { className: 'dsb-classic-bar-tools' },
    h(ClassicSubagentMenu, { sessionId, catalog: subagentCatalog, useSessionStatus, onOpenSubagent }),
    h(ClassicJobsMenu, { sessionId, feed, readOnly }),
    rightControls))
}

export function AgentEmptyHero({ cwd, sessionId = null, actions, readOnly = false, noSession = false }) {
  const [hovering, setHovering] = useState(false)
  const folderName = folderBaseName(cwd)
  const canOpenFiles = typeof actions?.openFiles === 'function'
  const canSwitchFolder = !readOnly && !noSession
    && typeof actions?.setClassicWorkDir === 'function'
    && typeof actions?.folders === 'function'
  const runFolder = promise => Promise.resolve(promise).catch(error => actions?.reportError?.(error, 'folder'))

  return h('div', { className: 'dsb-agent-hero', 'data-agent-hero': '' },
    h('div', { className: 'dsb-agent-hero-head' },
      h('span', {
        className: 'dsb-agent-hero-hitbox',
        'aria-hidden': true,
        onPointerEnter: (event) => {
          if (canSwimOnHover(event)) setHovering(true)
        },
        onPointerLeave: () => setHovering(false),
      }, h(FishLogo, { size: 36, className: 'dsb-agent-hero-fish', swim: hovering })),
      h('h1', { className: 'dsb-agent-hero-title' }, 'DSH Agent')),
    noSession
      ? h('button', {
        type: 'button',
        className: 'bt-soft dsb-agent-hero-cta',
        disabled: readOnly,
        onClick: () => {
          void Promise.resolve(actions?.createClassicSession?.()).catch(error => actions?.reportError?.(error, 'agent-session'))
        },
      }, h(PlusIcon), h('span', null, t('New session')))
      : canSwitchFolder
        ? h('div', { className: 'dsb-agent-hero-folder-bar' },
          h(FolderMenu, {
            value: cwd || undefined,
            multiple: false,
            actions,
            run: runFolder,
            disabled: readOnly,
            onPick: path => runFolder(actions.setClassicWorkDir(sessionId, path)),
          }),
          canOpenFiles ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-agent-hero-files-btn',
            'aria-label': t('Files'),
            title: t('Files'),
            onClick: () => actions.openFiles(),
          }, h(FolderIcon)) : null)
        : folderName
          ? (canOpenFiles
              ? h('button', {
                type: 'button',
                className: 'dsb-agent-hero-folder',
                title: cwd,
                'aria-label': `${t('Working folder')}: ${folderName}`,
                onClick: () => actions.openFiles(),
              },
              h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
              h('span', { className: 'dsb-agent-hero-folder-name' }, folderName))
              : h('span', { className: 'dsb-agent-hero-folder is-static', title: cwd },
                h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
                h('span', { className: 'dsb-agent-hero-folder-name' }, folderName)))
          : null)
}
