// Cold-start eager primitives shared by transcript cells, user attachments, and tail hosts:
// `DeepViewRow`, `DeepViewFileRows`, and `IntoTranscript`. Re-exported by `./deep-view.js`
// so heavy card frames (`DeepView`, `BlueprintSlot`, `DeepViewCode`, `DeepViewActions`)
// stay in a lazy chunk on desktop cold start.
import { createElement as h, Fragment, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, FileIcon } from '../icons.js'
import { t } from '../i18n.js'

// Unified collapsible row for tool calls, status events, change summaries, and plan records.
// Freezes `.dsb-tool*` DOM and data attributes so all tool views share one row primitive.
export function DeepViewRow({
  icon = null,
  label,
  summary = null,
  summaryTitle = undefined,
  badges = null,
  headerAction = null,
  phase = undefined,
  isError = false,
  duration = null,
  expanded = false,
  onToggle = null,
  hasBody = false,
  showChevron = true,
  collapsible = true,
  tone = undefined,
  className = '',
  headClassName = '',
  headTitle = undefined,
  headDataAttrs = null,
  dataAttrs = null,
  children = null,
}) {
  const running = phase === 'preparing' || phase === 'start'
  const interactive = hasBody || typeof onToggle === 'function'
  const headContent = [
    h('span', { key: 'dot', className: 'dsb-tool-dot', 'aria-hidden': true }),
    icon ? h('span', { key: 'ico', className: 'dsb-tool-icon', 'aria-hidden': true }, typeof icon === 'function' ? h(icon) : icon) : null,
    h('span', { key: 'name', className: 'dsb-tool-name' }, label),
    summary ? h('span', { key: 'sum', className: 'dsb-tool-summary', title: summaryTitle ?? (typeof summary === 'string' ? summary : undefined) }, summary) : null,
    h('span', { key: 'meta', className: 'dsb-tool-meta' },
      badges,
      running ? h('span', { className: 'dsb-tool-state' }, t('Running'))
        : isError && (!badges || (Array.isArray(badges) && badges.length === 0)) ? h('span', { className: 'dsb-tool-state' }, t('Error'))
          : duration ? h('span', { className: 'dsb-tool-time' }, duration) : null,
      hasBody && showChevron ? h('span', { className: 'dsb-tool-chev', 'aria-hidden': true }, h(ChevronRightIcon)) : null),
  ]
  const headButton = interactive
    ? h('button', {
        type: 'button',
        className: headClassName ? `dsb-tool-head ${headClassName}` : 'dsb-tool-head',
        title: headTitle,
        'aria-expanded': hasBody && collapsible ? expanded : undefined,
        onClick: onToggle,
        ...headDataAttrs,
      }, ...headContent)
    : h('div', {
        className: headClassName ? `dsb-tool-head ${headClassName}` : 'dsb-tool-head',
        title: headTitle,
        ...headDataAttrs,
      }, ...headContent)

  return h('div', {
    className: className ? `dsb-tool ${className}` : 'dsb-tool',
    'data-phase': phase,
    'data-error': isError || undefined,
    'data-open': expanded ? '' : undefined,
    'data-tone': tone,
    ...dataAttrs,
  },
  headerAction
    ? h('div', { className: 'dsb-tool-head-row' },
        headButton,
        h('div', { className: 'dsb-tool-head-action' }, headerAction))
    : headButton,
  expanded && hasBody ? h('div', { className: 'dsb-tool-body' }, children) : null)
}

const baseNameOf = path => String(path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || String(path ?? '')

export function DeepViewFileRows({
  files = [],
  collapseAt = 3,
  onOpen = null,
  actions = null,
  renderImage = null,
  variant = 'list',
  ariaLabel = undefined,
  className = '',
  moreCount = 0,
  onMore = null,
}) {
  const [expanded, setExpanded] = useState(false)
  const list = Array.isArray(files) ? files : []
  if (list.length === 0) return null

  if (variant === 'chips') {
    const shown = collapseAt > 0 && !expanded ? list.slice(0, collapseAt) : list
    const hiddenCount = moreCount > 0 ? moreCount : Math.max(0, list.length - shown.length)
    return h('div', { className: ['bt-changes-files', className].filter(Boolean).join(' ') },
      shown.map((file, index) => h('button', {
        key: file.key ?? `${file.index ?? index}:${file.path}`,
        type: 'button',
        className: 'bt-changes-file bt-changes-file-btn',
        'data-bt-changes-file': file.path,
        title: file.path,
        onClick: () => onOpen?.(file, index),
      }, file.name ?? file.path)),
      hiddenCount > 0
        ? h('button', {
            type: 'button',
            className: 'bt-changes-file bt-changes-more bt-changes-file-btn',
            onClick: () => (typeof onMore === 'function' ? onMore() : setExpanded(true)),
          }, t('and {count} more', { count: hiddenCount }))
        : null)
  }

  const collapsible = Number.isFinite(collapseAt) && collapseAt > 0 && list.length > collapseAt
  const visibleFiles = collapsible && !expanded ? list.slice(0, collapseAt) : list

  return h('div', {
    className: ['dsb-deliverables', className].filter(Boolean).join(' '),
    role: ariaLabel ? 'region' : undefined,
    'aria-label': ariaLabel,
  },
  visibleFiles.map((file, index) => {
    const name = file.name || baseNameOf(file.path)
    const key = file.key ?? `${file.path ?? name}:${index}`
    const rowActions = typeof actions === 'function' ? (actions(file, index) ?? []).filter(Boolean) : []
    const canOpen = typeof onOpen === 'function' && file.canOpen !== false
    const iconNode = file.icon
      ? file.icon
      : h('span', { className: 'dsb-deliverable-icon', 'aria-hidden': true }, h(FileIcon))
    const card = h('div', { key, className: 'dsb-deliverable' },
      iconNode,
      h('span', { className: 'dsb-deliverable-text' },
        canOpen
          ? h('button', {
              type: 'button',
              className: 'dsb-deliverable-link',
              title: file.path || name,
              'aria-label': t('Open {name}', { name }),
              onClick: () => onOpen(file, index),
            }, name)
          : h('span', { className: 'dsb-deliverable-name', title: file.path || name }, name),
        file.description ? h('span', { className: 'dsb-deliverable-desc' }, file.description) : null),
      rowActions.length > 0
        ? h('div', { className: 'dsb-deliverable-actions' }, rowActions.map((act, actIdx) => (
            typeof act.render === 'function'
              ? h(Fragment, { key: act.key ?? actIdx }, act.render())
              : h('button', {
                  key: act.key ?? actIdx,
                  type: 'button',
                  className: 'bt-icon-btn dsb-deliverable-act',
                  'data-deliverable-action': act.dataAction,
                  'aria-label': act.label,
                  title: act.title ?? act.label,
                  onClick: act.onClick,
                }, act.icon)
          )))
        : null)
    return typeof renderImage === 'function' && file.image === true
      ? renderImage(file, card, index)
      : card
  }),
  collapsible
    ? h('button', {
        type: 'button',
        className: 'dsb-deliverables-toggle',
        'aria-expanded': expanded,
        onClick: () => setExpanded(value => !value),
      },
      h('span', null, expanded ? t('Show fewer files') : t('Show all {count} files', { count: list.length })),
      expanded ? h(ChevronUpIcon) : h(ChevronDownIcon))
    : null)
}

const DEFAULT_COLUMN_SELECTORS = Object.freeze({
  center: '[data-bt-center], .dsb-chat',
  flow: '[data-bt-flow]',
  seat: '[data-bt-composer], .dsb-composer-root',
})

function findColumnCenter(anchor, selectors) {
  if (!anchor || typeof anchor.closest !== 'function') return null
  return anchor.closest(selectors.center) ?? null
}

function findColumnFlow(center, selectors) {
  if (!center || typeof center.querySelector !== 'function') return null
  return center.querySelector(selectors.flow) ?? null
}

function findComposerSeat(center, anchor, selectors) {
  return center?.querySelector?.(selectors.seat)
    ?? anchor?.closest?.(selectors.seat)
    ?? null
}

function movePreservingFocus(host, move) {
  const doc = host?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const active = doc?.activeElement ?? null
  const inside = Boolean(active && typeof host.contains === 'function' && host.contains(active))
  let selStart = null
  let selEnd = null
  let selDir = undefined
  if (inside && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
    selStart = active.selectionStart
    selEnd = active.selectionEnd
    selDir = active.selectionDirection
  }
  move()
  if (inside && doc?.activeElement !== active && typeof active.focus === 'function') {
    try { active.focus({ preventScroll: true }) } catch { active.focus() }
    if (selStart !== null && selEnd !== null && typeof active.setSelectionRange === 'function') {
      try { active.setSelectionRange(selStart, selEnd, selDir) } catch { /* non-selectable input */ }
    }
  }
}

/**
 * Persistent unmount-free portal host that projects its children into the current
 * column's transcript flow, or before the composer seat when `blank` is true and no
 * flow exists yet. Never inserts into the composer's own dock when no column center is found.
 */
export function IntoTranscript({ blank = false, selectors = DEFAULT_COLUMN_SELECTORS, children }) {
  const anchorRef = useRef(null)
  const hostRef = useRef(null)
  if (hostRef.current === null && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const el = document.createElement('div')
    el.className = 'bt-tail-host'
    el.style.display = 'contents'
    hostRef.current = el
  }

  useLayoutEffect(() => {
    const host = hostRef.current
    const anchor = anchorRef.current
    if (!host || !anchor) return undefined

    const detach = () => {
      if (typeof host.remove === 'function') host.remove()
      else host.parentNode?.removeChild?.(host)
    }

    const place = () => {
      const center = findColumnCenter(anchor, selectors)
      if (center === null) {
        // Never mount business cards into the composer's input dock when no
        // conversation column center exists; detach host while keeping React mounted.
        host.classList?.remove('bt-tail-blank-mode')
        if (host.parentNode !== null) detach()
        return
      }
      const flow = findColumnFlow(center, selectors)
      if (flow !== null) {
        host.classList?.remove('bt-tail-blank-mode')
        if (host.parentNode !== flow) {
          movePreservingFocus(host, () => flow.appendChild(host))
        }
        return
      }
      if (blank === true) {
        const seat = findComposerSeat(center, anchor, selectors)
        if (seat?.parentNode) {
          host.classList?.add('bt-tail-blank-mode')
          if (host.parentNode !== seat.parentNode || host.nextSibling !== seat) {
            movePreservingFocus(host, () => seat.parentNode.insertBefore(host, seat))
          }
          return
        }
      }
      if (host.parentNode !== null) detach()
    }

    place()
    if (typeof MutationObserver !== 'function') {
      return detach
    }
    const target = findColumnCenter(anchor, selectors) ?? anchor.parentElement
    if (target === null) {
      return detach
    }
    const observer = new MutationObserver(() => {
      const center = findColumnCenter(anchor, selectors)
      const flowNow = findColumnFlow(center, selectors)
      // O(1) streaming fast path: flow exists and host is already mounted inside it.
      if (flowNow !== null && host.parentNode === flowNow) return
      if (flowNow === null && !blank && host.parentNode === null) return
      if (flowNow === null && blank) {
        const seat = findComposerSeat(center, anchor, selectors)
        if (seat?.parentNode && host.parentNode === seat.parentNode && host.nextSibling === seat) return
      }
      place()
    })
    observer.observe(target, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      detach()
    }
  }, [blank, selectors.center, selectors.flow, selectors.seat])

  return h('span', { ref: anchorRef, className: 'bt-tail-anchor', hidden: true },
    hostRef.current !== null ? createPortal(children, hostRef.current) : children)
}
