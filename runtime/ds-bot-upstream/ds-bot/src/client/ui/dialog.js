// Canonical Dialog carrier (`Dialog`, `DIALOG_CSS`, `DIALOG_VARIANTS`).
//
// One rendering path, nine declarative variants. A variant picks the
// geometry, scrim, layer, focus-trap default, aria-modal default and Escape
// stack priority from the `DIALOG_VARIANTS` table below; props override the
// table entry. Masked variants automatically get:
// - Backdrop scrim with frameless-window top drag band (`data-bt-dialog-mask`)
// - Escape priority stack (`useEscape`) + Cmd/Ctrl+W close layer
// - `SPRING_SHAPE` rise / sink entrance & exit (`[data-leaving]`)
// - Consistent focus & ARIA dialog semantics
//
// Maskless variants (`sheet`, `anchored`, `inline`, `coach`, `stage`) render
// the dialog node directly into their host surface: no mask element, and
// `inline` additionally never registers Escape and never sets `aria-modal`.
//
// Legacy props (`maskClassName`, `scrimClassName`, `closeOnBackdrop`,
// `portal`, `size: 'sm'|'md'|'lg'`) keep working for existing callers, but
// new code must use `variant` / `layer` / `scrim` — the architecture guard
// flags `maskClassName`/`scrimClassName` on Dialog calls as carrier escapes.
import { createElement as h, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { CloseIcon } from '../icons.js'
import { SPRING_SHAPE, spring } from '../motion.js'
import { ESCAPE_PRIORITY, useCloseLayer, useEscape, useModalFocusTrap } from '../overlay-hooks.js'
import { ownedPopups } from '../popup-ownership.js'
import { t } from '../i18n.js'

const mask = (layer, scrim, escapePriority) => ({ layer, scrim, frame: 'card', mask: true, trap: false, ariaModal: true, autoFocus: true, escapePriority, dismiss: 'escape+backdrop' })
const bare = (layer, escapePriority, dismiss, extra = {}) => ({ layer, scrim: 'none', frame: 'none', mask: false, trap: false, ariaModal: false, autoFocus: false, escapePriority, dismiss, ...extra })

export const DIALOG_VARIANTS = Object.freeze({
  modal: mask('MODAL', 'dim', ESCAPE_PRIORITY.DIALOG),
  console: mask('CONSOLE', 'blur', ESCAPE_PRIORITY.DIALOG),
  palette: mask('PALETTE', 'dim', ESCAPE_PRIORITY.PALETTE),
  sheet: bare(null, ESCAPE_PRIORITY.DIALOG, 'none'),
  lightbox: { ...mask('LIGHTBOX', 'dark', ESCAPE_PRIORITY.LIGHTBOX), frame: 'none' },
  anchored: bare('POPOVER', ESCAPE_PRIORITY.INLINE_ACTION, 'escape+outside', { frame: 'card' }),
  inline: bare(null, null, 'none'),
  coach: bare('COACH', ESCAPE_PRIORITY.TOUR, 'none'),
  stage: bare(null, ESCAPE_PRIORITY.DIALOG, 'none'),
})

function resolvePortalTarget(portalTarget, portal) {
  if (typeof document === 'undefined') return null
  const body = document.body ?? null
  if (portalTarget === undefined || portalTarget === null) return portal ? body : null
  if (portalTarget === 'body' || portalTarget === 'popup') return body
  if (typeof portalTarget === 'object' && portalTarget.nodeType === 1) return portalTarget
  return body
}

function anchorStyle(anchor) {
  const rect = anchor?.rect
  if (!rect || typeof rect !== 'object') return null
  const style = {}
  for (const key of ['left', 'top', 'right', 'bottom']) {
    if (rect[key] !== undefined) style[key] = rect[key]
  }
  return Object.keys(style).length > 0 ? style : null
}

export function Dialog({
  open = true,
  leaving = false,
  as = 'div',
  label = undefined,
  ariaLabelledBy = undefined,
  title = null,
  size = 'md',
  onClose = null,
  onSubmit = undefined,
  closeOnBackdrop = true,
  escapePriority = undefined,
  className = '',
  maskClassName = '',
  scrimClassName = '',
  scrimStyle = undefined,
  onKeyDownCapture = undefined,
  dialogRef: externalRef = null,
  layerRef = null,
  ariaModal = undefined,
  autoFocus = undefined,
  focusTrap = undefined,
  initialFocusRef = null,
  portal = false,
  header = null,
  footer = null,
  dataAttrs = null,
  variant = 'modal',
  role = 'dialog',
  layer = undefined,
  local = false,
  anchor = null,
  portalTarget = undefined,
  width = undefined,
  height = undefined,
  maxHeight = undefined,
  frame = undefined,
  dismiss = undefined,
  scrim = undefined,
  busy = false,
  onBackdrop = undefined,
  registerEscape = undefined,
  style = undefined,
  children = null,
}) {
  const cfg = DIALOG_VARIANTS[variant] ?? DIALOG_VARIANTS.modal
  const effectiveLayer = layer === undefined ? cfg.layer : layer
  const effectiveScrim = scrim ?? cfg.scrim
  const effectiveFrame = frame ?? cfg.frame
  const dismissMode = dismiss ?? cfg.dismiss
  const ariaModalEffective = ariaModal ?? cfg.ariaModal
  const autoFocusEffective = autoFocus ?? cfg.autoFocus
  const trapEffective = focusTrap ?? cfg.trap
  const escapePriorityEffective = escapePriority ?? cfg.escapePriority ?? ESCAPE_PRIORITY.DIALOG
  const hasMask = cfg.mask
  const backdropEnabled = dismiss !== undefined ? dismiss.includes('backdrop') : closeOnBackdrop
  const outsideEnabled = dismissMode.includes('outside')
  const escapeEnabled = cfg.escapePriority !== null
    && (registerEscape ?? true)
    && typeof onClose === 'function'

  const internalRef = useRef(null)
  const ref = externalRef ?? internalRef
  const maskRef = useRef(null)
  const downOnMask = useRef(false)
  const downInside = useRef(false)
  const setMaskRef = (node) => {
    maskRef.current = node
    if (typeof layerRef === 'function') layerRef(node)
    else if (layerRef && typeof layerRef === 'object') layerRef.current = node
  }
  const setBareRef = (node) => {
    if (typeof ref === 'function') ref(node)
    else if (ref && typeof ref === 'object') ref.current = node
    if (!hasMask) {
      if (typeof layerRef === 'function') layerRef(node)
      else if (layerRef && typeof layerRef === 'object') layerRef.current = node
    }
  }

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor

  useEscape(() => { onCloseRef.current?.() }, open && !leaving && escapeEnabled, { priority: escapePriorityEffective })
  useCloseLayer(() => { onCloseRef.current?.() }, open && !leaving && (hasMask || variant === 'sheet') && escapeEnabled, { priority: escapePriorityEffective })
  useModalFocusTrap(ref, open && !leaving && trapEffective, { initialFocusRef, isolateRootRef: maskRef })

  useEffect(() => {
    if (!open || leaving || !autoFocusEffective || trapEffective) return
    // Never steal focus from an element inside the dialog that already got
    // it (e.g. an autoFocused search input in a palette).
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (active && active !== document.body && ref.current?.contains?.(active)) return
    ref.current?.focus?.({ preventScroll: true })
  }, [open, leaving, autoFocusEffective, trapEffective, ref])

  // Maskless outside dismissal (`escape+outside`): a press outside the dialog
  // node (and outside popups it owns, and outside any `anchor.within` ref) closes.
  useEffect(() => {
    if (!open || leaving || !outsideEnabled || typeof document === 'undefined') return undefined
    const onDown = (event) => {
      if (typeof onCloseRef.current !== 'function') return
      const node = ref.current
      if (!node || event.target instanceof Node === false) return
      if (node.contains(event.target)) return
      if (ownedPopups([node]).some(popup => popup.contains?.(event.target))) return
      for (const within of anchorRef.current?.within ?? []) {
        const el = within && typeof within === 'object' && 'current' in within ? within.current : within
        if (el?.contains?.(event.target)) return
      }
      onCloseRef.current()
    }
    document.addEventListener('mousedown', onDown, true)
    return () => { document.removeEventListener('mousedown', onDown, true) }
  }, [open, leaving, outsideEnabled, ref])

  if (!open && !leaving) return null

  const sizeClass = size === 'sm' ? 'bt-ui-dialog-sm' : size === 'lg' ? 'bt-ui-dialog-lg' : size === 'xl' ? 'bt-ui-dialog-xl' : ''
  const dialogClasses = ['bt-ui-dialog', sizeClass, className].filter(Boolean).join(' ')
  const maskClasses = ['bt-ui-dialog-mask', maskClassName].filter(Boolean).join(' ')
  const handleBackdrop = () => {
    if (backdropEnabled && !leaving) (onBackdrop ?? onClose)?.()
  }

  const dims = {}
  if (width !== undefined) dims.width = width
  if (height !== undefined) dims.height = height
  if (maxHeight !== undefined) dims.maxHeight = maxHeight
  const nodeStyle = { ...(dataAttrs?.style ?? {}), ...(anchorStyle(anchor) ?? {}), ...(style ?? {}), ...dims }
  if (!hasMask && typeof effectiveLayer === 'number') nodeStyle.zIndex = effectiveLayer

  const dialogNode = h(as, {
    ref: layerRef ? setBareRef : ref,
    tabIndex: -1,
    className: dialogClasses,
    role,
    'aria-modal': ariaModalEffective ? true : undefined,
    'aria-label': label,
    'aria-labelledby': ariaLabelledBy,
    'data-variant': variant,
    'data-frame': effectiveFrame,
    'data-layer': !hasMask && typeof effectiveLayer === 'string' ? effectiveLayer : undefined,
    'data-leaving': leaving ? '' : undefined,
    'aria-busy': busy || undefined,
    'data-busy': busy ? '' : undefined,
    ...dataAttrs,
    onSubmit,
    onMouseDown: (event) => {
      downInside.current = true
      dataAttrs?.onMouseDown?.(event)
    },
    onKeyDownCapture: hasMask ? undefined : (onKeyDownCapture ?? dataAttrs?.onKeyDownCapture),
    style: Object.keys(nodeStyle).length > 0 ? nodeStyle : undefined,
  },
  header !== null
    ? header
    : (title !== null
        ? h('div', { className: 'bt-ui-dialog-head' },
            h('h2', { className: 'bt-ui-dialog-title' }, title),
            onClose ? h('button', {
              type: 'button',
              className: 'bt-icon-btn bt-ui-dialog-close',
              'aria-label': t('Close'),
              title: t('Close'),
              onClick: onClose,
            }, h(CloseIcon)) : null)
        : null),
  children,
  footer ? h('div', { className: 'bt-ui-dialog-foot' }, footer) : null)

  const node = hasMask ? h('div', {
    ref: setMaskRef,
    className: maskClasses,
    style: scrimStyle,
    'data-bt-dialog-mask': '',
    'data-variant': variant,
    'data-scrim': effectiveScrim,
    'data-layer': typeof effectiveLayer === 'string' ? effectiveLayer : undefined,
    'data-local': local ? '' : undefined,
    'data-has-scrim': scrimClassName ? '' : undefined,
    'data-leaving': leaving ? '' : undefined,
    onKeyDownCapture,
    onMouseDown: !scrimClassName ? (event) => {
      if (event.button === 0 && event.target === event.currentTarget) {
        downOnMask.current = true
        downInside.current = false
        handleBackdrop()
      }
    } : undefined,
    onClick: !scrimClassName ? (event) => {
      const fromMask = downOnMask.current
      const fromInside = downInside.current
      downOnMask.current = false
      downInside.current = false
      if (!fromMask && !fromInside && event.target === event.currentTarget) handleBackdrop()
    } : undefined,
  },
  scrimClassName ? h('div', {
    className: scrimClassName,
    'data-bt-dialog-scrim': '',
    'aria-hidden': true,
    onClick: handleBackdrop,
  }) : null,
  dialogNode) : dialogNode

  const target = resolvePortalTarget(portalTarget, portal)
  return target ? createPortal(node, target) : node
}

export const DIALOG_CSS = `
:where(.bt-ui-dialog-mask){position:fixed;inset:0;z-index:var(--bt-z-modal);display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;animation:bt-veil-in .18s ease-out backwards}
:where(.bt-ui-dialog-mask[data-layer="CONSOLE"]){z-index:var(--bt-z-console)}
:where(.bt-ui-dialog-mask[data-layer="CONSOLE_CHILD"]){z-index:var(--bt-z-console-child)}
:where(.bt-ui-dialog-mask[data-layer="PALETTE"]){z-index:var(--bt-z-palette)}
:where(.bt-ui-dialog-mask[data-layer="MODAL"]){z-index:var(--bt-z-modal)}
:where(.bt-ui-dialog-mask[data-layer="ALERT"]){z-index:var(--bt-z-alert)}
:where(.bt-ui-dialog-mask[data-layer="LIGHTBOX"]){z-index:var(--bt-z-lightbox)}
:where(.bt-ui-dialog-mask[data-scrim="dim"]){background:rgba(0,0,0,.32)}
:where(.bt-ui-dialog-mask[data-scrim="dark"]){background:rgba(0,0,0,.46)}
:where(.bt-ui-dialog-mask[data-scrim="blur"]){background:var(--bt-palette-scrim,rgba(0,0,0,.28));-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
:where(.bt-ui-dialog-mask[data-scrim="none"]){background:transparent}
:where(.bt-ui-dialog-mask[data-variant="console"]){inset:var(--bt-chrome-top,0px) 0 0;padding:0;font-family:var(--bt-font)}
:where(.bt-ui-dialog-mask[data-variant="console"][data-scrim="blur"]){background:rgba(0,0,0,.32)}
:where(body[data-ds-dark-theme] .bt-ui-dialog-mask[data-variant="console"][data-scrim="blur"]){background:rgba(0,0,0,.5)}
:where(.bt-ui-dialog-mask[data-variant="palette"]){inset:var(--bt-chrome-top,0px) 0 0;align-items:flex-start;padding-top:12vh}
:where(.bt-ui-dialog-mask[data-variant="palette"][data-scrim="dim"]){background:rgba(0,0,0,.18)}
:where(body[data-ds-dark-theme] .bt-ui-dialog-mask[data-variant="palette"][data-scrim="dim"]){background:rgba(0,0,0,.38)}
:where(.bt-ui-dialog-mask[data-variant="palette"][data-local]){position:absolute;inset:0;z-index:20;padding-top:84px;border-radius:inherit;background:var(--bt-palette-scrim)}
:where(.bt-ui-dialog-mask[data-variant="lightbox"]){display:grid;place-items:center;background:rgba(0,0,0,.72)}
:where(.bt-ui-dialog-mask[data-has-scrim]){background:transparent}
:where(.bt-ui-dialog-mask[data-leaving]){opacity:0;pointer-events:none;transition:opacity .16s ease}
:where(:is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-ui-dialog-mask:not([data-variant="console"]):not([data-variant="palette"]):not([data-variant="lightbox"]):not([data-local])){padding-top:max(20px,var(--bt-titlebar-h,var(--dsb-band,40px)))}
:where(:is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-ui-dialog-mask:not([data-has-scrim]))::before,:where(:is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-ui-dialog-mask[data-has-scrim]>[data-bt-dialog-scrim])::before{content:"";position:absolute;inset:0 0 auto;height:var(--bt-modal-drag-h,var(--bt-titlebar-h,var(--dsb-band,40px)));-webkit-app-region:drag;app-region:drag;z-index:1}
:where(:is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-ui-dialog-mask[data-leaving]:not([data-has-scrim]))::before,:where(:is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-ui-dialog-mask[data-leaving][data-has-scrim]>[data-bt-dialog-scrim])::before{-webkit-app-region:initial;app-region:initial}
:where(.bt-ui-dialog){position:relative;z-index:2;width:min(520px,100%);max-height:min(760px,calc(100% - 16px));border-radius:16px;background:var(--bt-main);border:.5px solid var(--bt-line-2);box-shadow:0 24px 80px rgba(0,0,0,.24);color:var(--bt-ink);outline:none;overflow:hidden;-webkit-app-region:no-drag;app-region:no-drag;animation:bt-dialog-rise ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards}
:where(.bt-ui-dialog:not([data-frame="none"]):not([data-variant="console"]):not([data-variant="anchored"])){display:flex;flex-direction:column}
:where(.bt-ui-dialog-sm){width:min(420px,100%)}
:where(.bt-ui-dialog-lg){width:min(680px,100%)}
:where(.bt-ui-dialog-xl){width:min(1100px,100%);height:min(780px,calc(100% - 16px))}
:where(.bt-ui-dialog[data-variant="console"]){max-height:none}
:where(.bt-ui-dialog[data-variant="palette"]){width:min(560px,100%)}
:where(.bt-ui-dialog[data-variant="anchored"]){width:auto;max-height:none;overflow:visible;border-radius:12px}
:where(.bt-ui-dialog[data-variant="sheet"],.bt-ui-dialog[data-variant="stage"]){z-index:2}
:where(.bt-ui-dialog[data-frame="none"]){width:auto;max-height:none;background:transparent;border:0;border-radius:0;box-shadow:none;overflow:visible;animation:none}
:where(.bt-ui-dialog[data-layer="POPOVER"]){z-index:var(--bt-z-popover)}
:where(.bt-ui-dialog[data-layer="COACH"]){z-index:var(--bt-z-coach)}
:where(.bt-ui-dialog-mask[data-leaving]>.bt-ui-dialog){animation:bt-dialog-sink .16s ease forwards}
:where(.bt-ui-dialog[data-frame="none"][data-leaving]){animation:none}
:where(.bt-ui-dialog-head){display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 16px 0}
:where(.bt-ui-dialog-title){margin:0;font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink)}
:where(.bt-ui-dialog-close){flex:none}
:where(.bt-ui-dialog-foot){display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:12px 16px 16px}
:where(.bt-ui-dialog-mask button){transition:background-color .12s ease,color .12s ease,${/* @__PURE__ */ spring(SPRING_SHAPE, 'transform')}}
@media (prefers-reduced-motion:reduce){:where(.bt-ui-dialog-mask,.bt-ui-dialog,.bt-ui-dialog-mask[data-leaving]>.bt-ui-dialog){animation:none;transition:none}}
`
