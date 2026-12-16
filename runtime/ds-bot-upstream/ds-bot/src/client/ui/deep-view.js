// DeepView: DS Bot's ONE card skeleton, plus `DeepViewRow` (collapsible tool/event row)
// and `BlueprintSlot` (lazy-wired show_view renderer slot).
//
// Pure structural skeleton: zero business terms, zero imports of business modules or
// `deep-view`. Layout/placement is owned by the enclosing container (`.bt-q-inline` in
// transcript and tail, or panel body inside DynamicIsland / Inbox / details), never by
// frame props.
import { createElement as h, Fragment, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, CloseIcon, CopyIcon, FileIcon } from '../icons.js'
import { SPRING_POP, SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, spring } from '../motion.js'
import { t } from '../i18n.js'

const ACTION_CLASS = {
  primary: 'bt-q-submit',
  secondary: 'bt-q-btn',
  danger: 'bt-q-btn bt-card-btn-danger',
}

export function renderActionButton(item, index) {
  if (!item) return null
  if (typeof item !== 'object' || !('label' in item)) return item
  const cls = [ACTION_CLASS[item.variant ?? 'secondary'] ?? 'bt-q-btn', item.className].filter(Boolean).join(' ')
  const content = !item.icon && !item.kbd
    ? [item.label]
    : [
        item.icon ? item.icon : null,
        h('span', null, item.label),
        item.kbd ? h('kbd', { className: 'bt-card-kbd', 'aria-hidden': true }, item.kbd) : null,
      ]
  return h('button', {
    key: item.key ?? index,
    ref: item.ref,
    type: item.type ?? 'button',
    className: cls,
    style: item.style,
    disabled: Boolean(item.disabled || item.busy),
    'aria-busy': item.busy || undefined,
    'aria-label': item.ariaLabel,
    'aria-expanded': item.ariaExpanded,
    title: item.title,
    onClick: item.onClick,
  }, ...content)
}

function PendingFrame({
  as = 'section',
  wide = false,
  icon = null,
  dotTone = null,
  title = null,
  titleId: givenTitleId = null,
  detail = null,
  headMeta = null,
  badge = null,
  headerAction = null,
  header = null,
  onDismiss = null,
  dismissLabel = '',
  dismissTitle = '',
  dismissDisabled = false,
  error = '',
  buttons = null,
  footer = null,
  hidden = false,
  busy = false,
  className = '',
  headClassName = '',
  footClassName = '',
  role = 'group',
  ariaLabel = undefined,
  ariaDescribedBy = undefined,
  tabIndex = undefined,
  cardRef = null,
  dataAttrs = null,
  onSubmit = undefined,
  onFocus = undefined,
  onBlur = undefined,
  onFocusCapture = undefined,
  onPointerDownCapture = undefined,
  onKeyDown = undefined,
  onKeyDownCapture = undefined,
  onKeyUpCapture = undefined,
  onCompositionStartCapture = undefined,
  onCompositionEndCapture = undefined,
  children = null,
}) {
  const autoTitleId = useId()
  const titleId = givenTitleId ?? (title ? autoTitleId : undefined)
  const cardClasses = ['bt-q', wide ? 'bt-q-wide' : '', className].filter(Boolean).join(' ')
  const shownIcon = icon ? h('span', { className: 'bt-card-icon', 'aria-hidden': true }, icon) : null
  const shownDot = !icon && dotTone ? h('span', { className: 'bt-card-dot', 'data-tone': dotTone, 'aria-hidden': true }) : null
  const hasHead = Boolean(shownIcon || shownDot || title || detail || headMeta || badge || headerAction || onDismiss)
  const footNode = footer !== null && footer !== undefined
    ? footer
    : Array.isArray(buttons) && buttons.some(Boolean)
      ? h('div', { className: footClassName ? `bt-q-foot ${footClassName}` : 'bt-q-foot' },
          buttons.map(renderActionButton))
      : null

  return h(as, {
    ref: cardRef,
    className: cardClasses,
    role: as === 'form' ? undefined : role,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabel ? undefined : titleId,
    'aria-describedby': ariaDescribedBy,
    'aria-busy': busy || undefined,
    tabIndex,
    onSubmit,
    onFocus,
    onBlur,
    onFocusCapture,
    onPointerDownCapture,
    onKeyDown,
    onKeyDownCapture,
    onKeyUpCapture,
    onCompositionStartCapture,
    onCompositionEndCapture,
    style: hidden ? { display: 'none' } : undefined,
    ...dataAttrs,
  },
  header !== null
    ? header
    : (hasHead ? h('div', { className: headClassName ? `bt-q-head ${headClassName}` : 'bt-q-head' },
        shownDot,
        shownIcon,
        h('div', { className: 'bt-q-text' },
          title ? h('div', { className: 'bt-q-title', id: titleId }, title) : null,
          detail ? h('div', { className: 'bt-q-detail' }, detail) : null,
          headMeta),
        badge,
        headerAction ? h('div', { className: 'bt-q-head-action' }, headerAction) : null,
        onDismiss ? h('button', {
          type: 'button',
          className: 'bt-q-x',
          'aria-label': dismissLabel || t('Dismiss'),
          title: dismissTitle || dismissLabel || t('Dismiss'),
          disabled: dismissDisabled,
          onClick: onDismiss,
        }, h(CloseIcon)) : null) : null),
  children,
  error ? h('div', { className: 'bt-q-error', role: 'alert' }, error) : null,
  footNode)
}

// Compact settled frame left in the transcript, optionally expandable.
// Uses `<div class="bt-q-head">` (with role="button" + Enter/Space when expandable) and
// `<div class="bt-q-title">` to prevent button-in-button or div-in-p invalid HTML.
// Interactive header controls belong in `headerAction`, rendered as a sibling outside
// the expandable toggle target. `badge` MUST be non-interactive.
function SettledFrame({
  title = null,
  detail = null,
  headMeta = null,
  icon = null,
  dotTone = null,
  badge = null,
  headerAction = null,
  checked = false,
  checkedLabel = '',
  dismissed = false,
  answered = false,
  wide = false,
  expandable = false,
  open = false,
  onToggle = null,
  onCardClick = null,
  cardRef = null,
  bodyRef = null,
  showBody = false,
  leaving = false,
  foldTop = 44,
  className = '',
  headClassName = '',
  ariaLabel = undefined,
  dataAttrs = null,
  summary = null,
  children = null,
}) {
  const cardClasses = [
    'bt-q',
    'bt-q-settled',
    wide ? 'bt-q-wide' : '',
    answered ? 'bt-q-answered' : '',
    dismissed ? 'bt-q-dismissed' : '',
    className,
  ].filter(Boolean).join(' ')
  const statusTrailing = badge
    ?? (checked ? h('span', { className: 'bt-q-check', title: checkedLabel || t('Done') }, h(CheckIcon)) : null)
  const shownIcon = icon ? h('span', { className: 'bt-card-icon', 'aria-hidden': true }, icon) : null
  const shownDot = !icon && dotTone ? h('span', { className: 'bt-card-dot', 'data-tone': dotTone, 'aria-hidden': true }) : null

  const onHeadKeyDown = (event) => {
    if (!expandable || typeof onToggle !== 'function') return
    if (event.key !== 'Enter' && event.key !== ' ') return
    if (event.target !== event.currentTarget && event.target?.closest?.('button, a, input, textarea, select')) return
    event.preventDefault()
    onToggle(event)
  }

  const headContent = [
    shownDot,
    shownIcon,
    h('div', { key: 'text', className: 'bt-q-text' },
      title ? h('div', { className: 'bt-q-title' }, title) : null,
      detail ? h('div', { className: 'bt-q-detail' }, detail) : null,
      headMeta),
    statusTrailing,
    expandable ? h('span', { key: 'chev', className: 'bt-q-chevron', 'aria-hidden': true }, h(ChevronDownIcon)) : null,
  ]

  let head = null
  if (expandable) {
    const foldHead = h('div', {
      role: 'button',
      tabIndex: 0,
      className: ['bt-q-head', 'bt-q-fold', headClassName].filter(Boolean).join(' '),
      'aria-expanded': open,
      title: open ? t('Show less') : t('Show more'),
      onClick: onToggle,
      onKeyDown: onHeadKeyDown,
    }, ...headContent)
    head = headerAction
      ? h('div', { className: 'bt-q-head-row' }, foldHead, h('div', { className: 'bt-q-head-action' }, headerAction))
      : foldHead
  } else if (shownDot || shownIcon || title || detail || headMeta || statusTrailing || headerAction) {
    head = h('div', { className: headClassName ? `bt-q-head ${headClassName}` : 'bt-q-head' },
      ...headContent,
      headerAction ? h('div', { className: 'bt-q-head-action' }, headerAction) : null)
  }

  return h('div', {
    ref: cardRef,
    className: cardClasses,
    role: 'group',
    'aria-label': ariaLabel ?? (typeof title === 'string' ? title : undefined),
    'data-open': open ? '' : undefined,
    'data-folding': leaving ? '' : undefined,
    'data-expandable': expandable ? '' : undefined,
    onClick: expandable && !open ? onCardClick : undefined,
    ...dataAttrs,
  },
  head,
  !open ? summary : null,
  showBody ? h('div', {
    ref: bodyRef,
    className: 'bt-q-expand',
    'data-leaving': leaving ? '' : undefined,
    style: leaving ? { '--bt-fold-top': `${foldTop}px` } : undefined,
  }, children) : null)
}

export function DeepView(props) {
  const { settled = false, children, ...rest } = props
  const kids = children === undefined ? [] : Array.isArray(children) ? children : [children]
  return h(settled ? SettledFrame : PendingFrame, rest, ...kids)
}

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
        'aria-expanded': hasBody ? expanded : undefined,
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

// Single blueprint renderer slot, wired exclusively by `../deep-view-blueprint.js`.
let blueprintRenderer = null
const blueprintListeners = new Set()

function subscribeBlueprintRenderer(listener) {
  blueprintListeners.add(listener)
  return () => { blueprintListeners.delete(listener) }
}

/**
 * Registers the `show_view` blueprint renderer. Must only be called by `../deep-view-blueprint.js`.
 * @param {((props: object) => any) | null} renderer
 */
export function setBlueprintRenderer(renderer) {
  if (blueprintRenderer === renderer) return
  blueprintRenderer = renderer
  for (const listener of blueprintListeners) listener()
}

export function getBlueprintRenderer() {
  return blueprintRenderer
}

// Stable blueprint exit: falls back gracefully to a plain DeepView notice when the
// lazy blueprint renderer is not mounted yet, and re-renders automatically once
// `setBlueprintRenderer` registers a renderer.
export function BlueprintSlot(props) {
  const renderer = useSyncExternalStore(
    subscribeBlueprintRenderer,
    getBlueprintRenderer,
    getBlueprintRenderer,
  )
  if (renderer === null) {
    return h(DeepView, {
      title: props?.title ?? null,
      icon: props?.icon ?? null,
      wide: props?.wide === true,
      className: props?.className ?? '',
    }, h('div', { className: 'bt-q-detail' }, t('This view could not be shown.')))
  }
  return h(renderer, props)
}

// -------------------------------------------------------------------------
// Cold-start display & action blocks (also re-exported from `deep-view-blocks.js`
// so interactive form/option/diff primitives stay out of the eager desktop bundle).

export function clipLongText(text, foldLines = 12, foldChars = 1200) {
  if (typeof text !== 'string' || text === '') return { shown: '', folded: false, lines: 0 }
  const split = text.split('\n')
  const tooLong = split.length > foldLines || text.length > foldChars
  if (!tooLong) return { shown: text, folded: false, lines: split.length }
  let head = split.slice(0, foldLines).join('\n')
  if (head.length > foldChars) head = head.slice(0, foldChars)
  return { shown: `${head}\n…`, folded: true, lines: split.length }
}

const defaultCopyText = (text) => {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return navigator.clipboard.writeText(text).then(() => true, () => false)
  }
  return Promise.resolve(false)
}

export function DeepViewCode({
  label = null,
  text = '',
  error = false,
  ansi = false,
  foldLines = 12,
  foldChars = 1200,
  copyable = true,
  onCopy = null,
  renderAnsi = null,
  className = '',
}) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const ansiResult = useMemo(() => {
    if (!ansi || typeof renderAnsi !== 'function') return null
    return renderAnsi(text, { expanded, foldLines, foldChars })
  }, [ansi, renderAnsi, text, expanded, foldLines, foldChars])
  const clipped = useMemo(
    () => (ansiResult ? { folded: ansiResult.folded, lines: ansiResult.lines, shown: '' } : clipLongText(text, foldLines, foldChars)),
    [ansiResult, text, foldLines, foldChars],
  )
  const copyText = ansiResult?.plain ?? text
  const content = ansiResult ? ansiResult.content : (expanded || !clipped.folded ? text : clipped.shown)

  const copy = () => {
    const runCopy = typeof onCopy === 'function' ? onCopy(copyText) : defaultCopyText(copyText)
    void Promise.resolve(runCopy).then((ok) => {
      if (ok === false) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    })
  }

  if (label === null && !copyable) {
    return h('pre', { className: ['bt-approval-code', className].filter(Boolean).join(' '), 'data-error': error || undefined },
      h('code', null, content))
  }

  return h('div', { className: ['dsb-tool-sec', className].filter(Boolean).join(' '), 'data-error': error || undefined },
    (label !== null || copyable)
      ? h('div', { className: 'dsb-tool-sec-head' },
          label !== null ? h('span', { className: 'dsb-tool-sec-label' }, label) : null,
          copyable
            ? h('button', {
                type: 'button',
                className: 'bt-mini dsb-tool-copy',
                'aria-label': copied ? t('Copied') : t('Copy'),
                title: copied ? t('Copied') : t('Copy'),
                onClick: copy,
              }, copied ? h(CheckIcon) : h(CopyIcon))
            : null)
      : null,
    h('pre', { className: 'dsb-tool-pre' }, h('code', null, content)),
    clipped.folded
      ? h('button', {
          type: 'button',
          className: 'dsb-tool-fold',
          'aria-expanded': expanded,
          onClick: () => setExpanded(value => !value),
        }, expanded ? t('Show less') : t('Show all {count} lines', { count: clipped.lines }))
      : null)
}

export function DeepViewActions({ actions: items = [], start = null, className = '' }) {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  if (list.length === 0 && !start) return null
  return h('div', { className: ['bt-q-foot', start ? 'bt-q-foot-split' : '', className].filter(Boolean).join(' ') },
    start ? h('div', { className: 'bt-q-foot-start' }, start) : null,
    start
      ? h('div', { className: 'bt-q-foot-end' }, list.map(renderActionButton))
      : list.map(renderActionButton))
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

export const DEEP_VIEW_CSS = `
.bt-q{--bt-q-py:14px;--bt-q-px:16px;margin:0;width:100%;max-width:var(--bt-chat-w,748px);display:flex;flex-direction:column;gap:12px;--bt-q-edge:color-mix(in srgb,var(--bt-ink) 10%,transparent);--bt-q-rule:color-mix(in srgb,var(--bt-ink) 8%,transparent);--bt-q-rule-2:color-mix(in srgb,var(--bt-ink) 5%,transparent);background:var(--bt-card);box-shadow:0 1px 3px rgba(0,0,0,.04),inset 0 0 0 1px var(--bt-q-edge);border-radius:16px;padding:var(--bt-q-py) var(--bt-q-px);box-sizing:border-box;color:var(--bt-ink);font-family:var(--bt-font);animation:bt-q-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-veil-in .2s ease-out backwards}
body[data-ds-dark-theme] .bt-q{--bt-q-edge:color-mix(in srgb,var(--bt-ink) 16%,transparent);--bt-q-rule:color-mix(in srgb,var(--bt-ink) 12%,transparent);--bt-q-rule-2:color-mix(in srgb,var(--bt-ink) 8%,transparent)}
@keyframes bt-q-in{from{transform:translateY(10px) scale(.97)}}
.bt-q-inline{display:flex;margin:4px 0 6px}
.bt-q-inline>.bt-q{margin:0;max-width:min(550px,86%)}
.bt-q-inline>.bt-q.bt-q-wide{max-width:var(--bt-chat-w,748px)}
.bt-dialog-log .bt-q-inline{margin:8px 0 4px}
.bt-q-hold{width:100%;display:flex}
/* A pending card the settled reply already claimed hides in the same frame so the fold-in never shows two copies. */
.bt-q-inline:has(>.bt-q-hold[data-claimed]),.bt-q-inline[data-claimed]{display:none}
.bt-q-hold>.bt-q{margin:0;max-width:min(550px,86%)}
.bt-q-hold>.bt-q.bt-q-wide{max-width:var(--bt-chat-w,748px)}
.bt-q-settled{animation:none}
.bt-q-head{display:flex;align-items:flex-start;gap:8px;min-width:0}
.bt-q-head-row{display:flex;align-items:center;gap:4px;min-width:0}
.bt-q-head-row>.bt-q-head{flex:1 1 auto}
.bt-q-head-action{flex:none;display:inline-flex;align-items:center;gap:4px}
.bt-q-text{flex:1 1 0;min-width:0;display:flex;flex-direction:column}
.bt-q-title{margin:0;font-size:15px;line-height:22px;font-weight:600;overflow-wrap:anywhere}
.bt-q-detail{font-size:13px;line-height:18px;color:var(--bt-ink-2)}
:where(.bt-card-icon){flex:none;display:inline-flex;align-items:center;justify-content:center;min-height:22px}
:where(.bt-card-dot){flex:none;width:8px;height:8px;margin-top:5px;border-radius:50%;corner-shape:round;background:var(--bt-accent)}
:where(.bt-card-dot[data-tone=star]){background:var(--bt-star)}
:where(.bt-card-dot[data-tone=warn]){background:var(--bt-warn)}
:where(.bt-card-dot[data-tone=danger]){background:var(--bt-danger)}
:where(.bt-card-dot[data-tone=green]){background:var(--bt-green)}
.bt-q-x{position:relative;flex:none;width:20px;height:20px;border:0;padding:0;border-radius:6px;background:none;color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-q-x::after{content:"";position:absolute;inset:-4px}
.bt-q-x svg{width:14px;height:14px}
.bt-q-x:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-q-x:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-q-error{margin:0;padding:6px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger);font-size:12px;line-height:16px;overflow-wrap:anywhere}
:where(.bt-card-kbd){display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;margin-left:5px;border-radius:4px;background:color-mix(in srgb,currentColor 14%,transparent);font:500 10px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;opacity:.8}
.bt-q-submit,.bt-q-btn{flex:none;height:36px;padding:0 14px;border:0;border-radius:999px;font:inherit;font-size:14px;font-weight:500;cursor:pointer;transition:opacity .12s ease,background-color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-q-submit{background:var(--bt-accent);color:var(--bt-accent-ink);animation:bt-q-submit-in ${SPRING_TAP.duration}ms ${SPRING_TAP.easing} backwards,bt-veil-in .16s ease-out backwards}
@keyframes bt-q-submit-in{from{transform:translateX(8px) scale(.9)}}
.bt-q-submit:hover:not(:disabled){opacity:.86}
.bt-q-submit:disabled,.bt-q-btn:disabled{opacity:.4;cursor:default}
.bt-q-btn{background:var(--bt-hover);color:var(--bt-ink)}
.bt-q-btn:hover:not(:disabled){background:var(--bt-active)}
.bt-q-btn.bt-card-btn-danger{color:var(--bt-danger)}
.bt-q-btn.bt-card-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--bt-danger) 10%,transparent)}
.bt-q-submit .bt-card-kbd{background:transparent;box-shadow:inset 0 0 0 1px color-mix(in srgb,currentColor 44%,transparent);font-weight:600;opacity:1}
.bt-q-submit:focus-visible,.bt-q-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-q-foot{display:flex;justify-content:flex-end;align-items:center;flex-wrap:wrap;gap:8px}
:where(.bt-q-foot>button){display:inline-flex;align-items:center;justify-content:center;gap:4px}
.bt-q-check{flex:none;display:inline-flex;align-items:center;color:var(--bt-ink-2);animation:bt-check-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
.bt-q-settled .bt-q-check{animation:none}
.bt-q-check svg{width:16px;height:16px}
.bt-q-badge{flex:none;height:20px;padding:0 7px;border-radius:999px;border:1px dotted var(--bt-line-2);color:var(--bt-ink-2);font-size:12px;line-height:18px;box-sizing:border-box}
.bt-q-badge[data-accent]{border-style:solid;border-color:color-mix(in srgb,var(--bt-accent) 28%,transparent);background:color-mix(in srgb,var(--bt-accent) 10%,transparent);color:var(--bt-ink);font-weight:500}
.bt-q.bt-q-settled{position:relative;--bt-q-py:12px;--bt-q-px:16px;gap:6px;padding:var(--bt-q-py) var(--bt-q-px);transition:box-shadow .15s ease,background-color .15s ease}
.bt-q-answered .bt-q-title,.bt-q-dismissed .bt-q-title{color:var(--bt-ink-2)}
.bt-q.bt-q-settled[data-expandable]:not([data-open]){cursor:pointer}
.bt-q.bt-q-settled[data-expandable]:not([data-open]):hover{--bt-q-edge:color-mix(in srgb,var(--bt-ink) 18%,transparent)}
body[data-ds-dark-theme] .bt-q.bt-q-settled[data-expandable]:not([data-open]):hover{--bt-q-edge:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
.bt-q-fold{width:calc(100% + var(--bt-q-px) * 2);margin:calc(var(--bt-q-py) * -1) calc(var(--bt-q-px) * -1);padding:var(--bt-q-py) var(--bt-q-px);border:0;border-radius:16px;background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer;align-items:center;box-sizing:border-box;user-select:none;transition:background-color .12s ease}
.bt-q-head-row>.bt-q-fold{width:auto;margin:0;padding:0;border-radius:10px}
.bt-q-fold:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-q.bt-q-settled[data-open]>.bt-q-fold{border-radius:16px 16px 0 0}
.bt-q.bt-q-settled[data-open]>.bt-q-fold:hover{background:color-mix(in srgb,var(--bt-hover) 55%,transparent)}
.bt-q-chevron{flex:none;width:20px;height:20px;border-radius:6px;color:var(--bt-ink-3);display:inline-flex;align-items:center;justify-content:center;transition:transform ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing},color .12s ease}
.bt-q.bt-q-settled:hover .bt-q-chevron{color:var(--bt-ink-2)}
.bt-q.bt-q-settled[data-open] .bt-q-chevron{transform:rotate(180deg);color:var(--bt-ink-2)}
.bt-q-settled .bt-q-title{font-size:14px;line-height:20px;font-weight:500}
.bt-q.bt-q-settled>.bt-q-fold:has(+.bt-q-summary){padding-bottom:6px;margin-bottom:-6px;border-bottom:0;border-radius:16px 16px 0 0}
.bt-q-summary{margin-top:0}
.bt-q.bt-q-settled[data-folding]>.bt-q-summary{animation:bt-summary-in .14s ease-out .07s backwards}
.bt-q-expand{display:flex;flex-direction:column;gap:10px;min-width:0;margin-top:6px;padding-top:10px;border-top:1px solid var(--bt-q-rule);animation:bt-expand-in .18s ease-out backwards}
.bt-q-expand[data-leaving]{position:absolute;top:var(--bt-fold-top,44px);left:var(--bt-q-px,16px);right:var(--bt-q-px,16px);margin-top:0;z-index:1;border-top-color:transparent;pointer-events:none;animation:bt-expand-out .09s ease-out forwards}
@keyframes bt-expand-in{from{opacity:0;transform:translateY(-4px)}}
@keyframes bt-expand-out{to{opacity:0;transform:translateY(-4px)}}
@keyframes bt-summary-in{from{opacity:0;transform:translateY(3px)}}
.bt-q-kv-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:3px 8px;font-size:13px;line-height:18px;min-width:0}
.bt-q-kv-key{flex:none;max-width:45%;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-q-kv-val{flex:1 1 auto;min-width:0;text-align:end;color:var(--bt-ink);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-tail{display:flex;flex-direction:column;gap:6px;width:100%;min-width:0}
.bt-tail:empty{display:none}
.bt-tail>.bt-q-inline{margin:0}
.bt-tail-host{display:contents}
.bt-tail-blank-mode>.bt-tail{margin:auto auto 0;width:100%;max-width:var(--bt-chat-w,748px)}
.bt-tail [data-leaving]{pointer-events:none;animation:bt-dock-out .15s ease-out forwards}
@keyframes bt-dock-out{to{opacity:0;transform:translateY(6px) scale(.98)}}
.bt-card-error-boundary{width:100%}
.bt-card-error-min{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-radius:12px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-line);font-size:13px;color:var(--bt-ink-2)}
.dsb-tool{max-width:calc(var(--bt-msg-w,.86) * 100%);margin:2px 0;border-radius:12px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-line);overflow:hidden;box-sizing:border-box}
body[data-bt-layout=flat] .dsb-tool{max-width:calc(var(--bt-flat-w,1) * 100%)}
.dsb-tool[data-error]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--bt-danger) 35%,transparent)}
.dsb-tool-head-row{display:flex;align-items:center;gap:4px;min-width:0}
.dsb-tool-head-row>.dsb-tool-head{flex:1 1 auto;min-width:0;width:auto}
.dsb-tool-head-action{flex:none;display:inline-flex;align-items:center;padding-right:8px}
.dsb-tool-action{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:28px;min-width:28px;padding:0 10px;border:0;border-radius:6px;background:var(--bt-hover);box-shadow:inset 0 0 0 1px var(--bt-line);color:var(--bt-ink);font:inherit;font-size:11.5px;line-height:16px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.dsb-tool-action:hover:not(:disabled){background:var(--bt-active);color:var(--bt-accent)}
.dsb-tool-action:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.dsb-tool-head{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:6px 10px;border:0;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer;box-sizing:border-box;transition:background-color .12s ease}
.dsb-tool-head:hover:not(:disabled){background:var(--bt-hover)}
.dsb-tool-head:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.dsb-tool-head:disabled{cursor:default}
.dsb-tool-dot{flex:none;width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-green)}
.dsb-tool[data-phase=preparing] .dsb-tool-dot,.dsb-tool[data-phase=start] .dsb-tool-dot{background:var(--bt-accent);animation:dsb-tool-pulse 1.3s ease-in-out infinite}
.dsb-tool[data-error] .dsb-tool-dot{background:var(--bt-danger);animation:none}
@keyframes dsb-tool-pulse{0%,100%{opacity:1}50%{opacity:.35}}
.dsb-tool-icon{flex:none;display:inline-flex;align-items:center;color:var(--bt-ink-2)}
.dsb-tool-icon svg{width:14px;height:14px}
.dsb-tool-name{flex:none;font-weight:500;color:var(--bt-ink);white-space:nowrap}
.dsb-tool-summary{flex:1 1 auto;min-width:0;color:var(--bt-ink-2);font-family:var(--bt-mono);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsb-tool-meta{flex:none;margin-left:auto;display:inline-flex;align-items:center;gap:6px}
.dsb-tool-state,.dsb-tool-time{flex:none;margin-left:auto;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsb-tool-summary+.dsb-tool-state,.dsb-tool-summary+.dsb-tool-time{margin-left:0}
.dsb-tool[data-error] .dsb-tool-state{color:var(--bt-danger)}
.dsb-tool-chev{flex:none;display:inline-flex;align-items:center;color:var(--bt-ink-3);transition:transform .16s ease}
.dsb-tool-name+.dsb-tool-chev{margin-left:auto}
.dsb-tool-chev svg{width:13px;height:13px}
.dsb-tool[data-open] .dsb-tool-chev{transform:rotate(90deg)}
.dsb-tool-body{display:flex;flex-direction:column;gap:8px;min-width:0;padding:8px 10px 10px;border-top:1px solid var(--bt-line)}
.dsb-tool-sec{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsb-tool-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsb-tool-sec-label{font-size:11px;line-height:16px;font-weight:500;color:var(--bt-ink-3)}
.dsb-tool-sec[data-error] .dsb-tool-sec-label{color:var(--bt-danger)}
.dsb-tool-copy{flex:none;min-width:28px;min-height:28px;padding:0;display:inline-grid;place-items:center}
.dsb-tool-copy svg{width:13px;height:13px}
.dsb-tool-pre{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-ink) 4.5%,transparent);color:var(--bt-ink);font-family:var(--bt-mono);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:360px;overflow:auto;box-sizing:border-box}
.dsb-tool-sec[data-error] .dsb-tool-pre{background:var(--bt-danger-soft);color:var(--bt-ink)}
.dsb-tool-fold{align-self:flex-start;min-height:28px;padding:4px 8px;border:0;border-radius:6px;background:none;color:var(--bt-accent);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsb-tool-fold:hover{background:var(--bt-hover)}
.dsb-tool-fold:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.dsb-tool-pill{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:20px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
.dsb-tool-pill[data-tone=ok]{background:color-mix(in srgb,var(--bt-green) 13%,transparent);color:color-mix(in srgb,var(--bt-green) 72%,var(--bt-ink))}
.dsb-tool-pill[data-tone=warn]{background:color-mix(in srgb,var(--bt-warn) 14%,transparent);color:var(--bt-warn)}
.dsb-tool-pill[data-tone=danger]{background:var(--bt-danger-soft);color:var(--bt-danger)}
.bt-fail-row{max-width:100%}
.bt-fail-row .dsb-tool-head{flex-wrap:wrap;align-items:flex-start;padding:8px 10px}
.bt-fail-row .dsb-tool-dot{margin-top:6px}
.bt-fail-row .dsb-tool-name{flex:1 1 0;min-width:0;white-space:normal;overflow-wrap:anywhere}
.bt-fail-row .dsb-tool-meta{order:1;margin-top:1px}
.bt-fail-row .dsb-tool-summary{order:2;flex:1 0 100%;white-space:normal;overflow:visible;text-overflow:clip;padding-left:15px}
.bt-fail-row-reason{display:block;font-family:var(--bt-mono);font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
@media (max-width:640px){.bt-q{--bt-q-py:12px;--bt-q-px:14px;width:100%;max-width:none}.bt-q-inline>.bt-q,.bt-q-hold>.bt-q{width:100%;max-width:100%}}
@media (prefers-reduced-motion:reduce){.bt-q{animation:bt-fade .12s ease-out backwards}.bt-q-settled,.bt-q-submit,.bt-q-expand,.bt-q.bt-q-settled[data-folding]>.bt-q-summary,.bt-tail [data-leaving]{animation:none}.bt-q-chevron,:where(.bt-q-foot>button){transition:none}}
`
