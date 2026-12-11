// Lightweight intent-aware hover timing and tooltip primitive (`HOVER_TIMING`,
// `createHoverGroup`, `useHoverIntent`, `measureTipPlace`, `HoverTip`).
//
// Kept independent from heavy menu/collapse carriers in `ui/popover.js` so cold-start
// chat views can render hover tooltips without pulling menu code into the eager bundle.
import { cloneElement, createElement as h, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { noHover, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'

export const TIP_EXIT_MS = 100

// Intent-aware hover delays: filter accidental pointer pass-through on first entry,
// switch immediately (0ms) while moving inside a warmed group, and cool back down
// after leaving the group. Leave delays bridge small gaps into interactive popovers.
export const HOVER_TIMING = Object.freeze({
  LIGHT_OPEN_MS: 380,
  CARD_OPEN_MS: 450,
  PREVIEW_OPEN_MS: 720,
  WARM_RESET_MS: 400,
  GROUP_GAP_MS: 65,
  BRIDGE_LEAVE_MS: 200,
  CARD_LEAVE_MS: 280,
})

// Shared state for a group of peer hover targets (toolbar buttons, list rows).
// Once any member opens, sibling targets open with 0ms delay and claim focus from
// every other member (including any still playing a leave fade); leaving every
// member resets warmth after `resetMs`.
export function createHoverGroup(resetMs = HOVER_TIMING.WARM_RESET_MS) {
  let warm = false
  let coolTimer = null
  let active = null
  const members = new Set()

  const clearCool = () => {
    if (coolTimer !== null) { clearTimeout(coolTimer); coolTimer = null }
  }

  return {
    isWarm: () => warm,
    claim(member) {
      const wasWarm = warm
      clearCool()
      warm = true
      members.add(member)
      active = member
      for (const other of members) {
        if (other !== member) other.yield?.()
      }
      return wasWarm
    },
    release(member, { cool = true } = {}) {
      const wasActive = active === member
      if (wasActive) active = null
      // Another sibling is currently active; never cool or clear warmth out from under it.
      if (active !== null) return
      if (!cool) {
        if (!wasActive) return
        clearCool()
        warm = false
        return
      }
      if (!warm) return
      clearCool()
      coolTimer = setTimeout(() => {
        coolTimer = null
        if (active === null) warm = false
      }, resetMs)
    },
    forget(member) {
      members.delete(member)
    },
    reset() {
      clearCool()
      warm = false
      active = null
      for (const member of members) member.yield?.()
    },
  }
}

// Intent-aware hover timer with group warm-up, single-active sibling handoff, and
// leave grace for interactive popovers. Returns a permanently stable controller object.
export function useHoverIntent({
  group = null,
  openDelay = HOVER_TIMING.LIGHT_OPEN_MS,
  closeDelay = 0,
  disabled = false,
  onOpen,
  onClose,
  onYield,
} = {}) {
  const box = useRef(null)
  if (box.current === null) {
    const s = { openTimer: null, closeTimer: null, open: false, mounted: true, opts: null }
    const clearOpen = () => { if (s.openTimer !== null) { clearTimeout(s.openTimer); s.openTimer = null } }
    const clearClose = () => { if (s.closeTimer !== null) { clearTimeout(s.closeTimer); s.closeTimer = null } }
    const member = {
      yield() {
        clearOpen()
        clearClose()
        const wasOpen = s.open
        s.open = false
        if (!s.mounted) return
        if (wasOpen) s.opts.onClose?.('yield')
        else s.opts.onYield?.()
      },
    }
    const openNow = (reason = 'hover') => {
      clearOpen()
      clearClose()
      if (s.open) return
      s.open = true
      const warm = Boolean(s.opts.group?.claim(member))
      s.opts.onOpen?.(reason, { warm })
    }
    const closeNow = (reason = 'leave', { cool = true } = {}) => {
      clearOpen()
      clearClose()
      const wasOpen = s.open
      s.open = false
      s.opts.group?.release(member, { cool })
      if (wasOpen) s.opts.onClose?.(reason)
    }
    const scheduleOpen = (immediate = false) => {
      const { disabled: off, openDelay: delay, group: grp } = s.opts
      if (off || (typeof window !== 'undefined' && noHover())) return
      clearClose()
      if (s.open) return
      if (immediate || delay <= 0 || grp?.isWarm()) { openNow('hover'); return }
      if (s.openTimer !== null) return
      s.openTimer = setTimeout(() => { s.openTimer = null; if (s.mounted) openNow('hover') }, delay)
    }
    const scheduleClose = (delay = s.opts.closeDelay) => {
      clearOpen()
      if (!s.open) return
      if (delay <= 0) { closeNow('leave'); return }
      if (s.closeTimer !== null) return
      s.closeTimer = setTimeout(() => { s.closeTimer = null; if (s.mounted) closeNow('leave') }, delay)
    }
    box.current = {
      s,
      member,
      clearOpen,
      clearClose,
      ctl: { scheduleOpen, scheduleClose, cancelClose: clearClose, openNow, closeNow, isOpen: () => s.open },
    }
  }
  box.current.s.opts = { group, openDelay, closeDelay, disabled, onOpen, onClose, onYield }

  useEffect(() => {
    const { s, ctl } = box.current
    if (disabled && (s.open || s.openTimer !== null)) ctl.closeNow('disabled', { cool: false })
  }, [disabled])

  useEffect(() => {
    const { s, member, clearOpen, clearClose } = box.current
    s.mounted = true
    return () => {
      s.mounted = false
      clearOpen()
      clearClose()
      if (s.open) {
        s.open = false
        group?.release(member, { cool: true })
      }
      group?.forget?.(member)
    }
  }, [group])

  return box.current.ctl
}

// Places a compact tooltip above or below its trigger within the viewport safe zone,
// clamping its center by half of its rendered width so long labels never overflow offscreen.
export function measureTipPlace(rect, side = 'top', tipWidth = 0) {
  if (!rect || (rect.width === 0 && rect.height === 0) || typeof window === 'undefined') return null
  const margin = 12
  const gap = 6
  const vw = window.innerWidth
  const vh = viewBottom()
  const maxHalf = Math.max(0, (vw - margin * 2) / 2)
  const half = Math.min(maxHalf, tipWidth > 0 ? Math.ceil(tipWidth / 2) : 40)
  const cx = Math.max(margin + half, Math.min(rect.left + rect.width / 2, vw - margin - half))
  const preferTop = side !== 'bottom'
  const above = rect.top - margin - gap
  const below = vh - rect.bottom - margin - gap
  const placeTop = preferTop ? (above >= 34 || above >= below) : !(below >= 34 || below >= above)
  return placeTop
    ? { left: Math.round(cx), bottom: Math.round(window.innerHeight - rect.top + gap), side: 'top' }
    : { left: Math.round(cx), top: Math.round(rect.bottom + gap), side: 'bottom' }
}

// Lightweight intent-aware tooltip sharing warm-up state across peer buttons.
// Attaches `aria-describedby` directly onto a valid focusable child element and uses the
// shared Escape priority stack so dismissing a tooltip never closes an underlying dialog.
export function HoverTip({
  label,
  group = null,
  side = 'top',
  openDelay = HOVER_TIMING.LIGHT_OPEN_MS,
  disabled = false,
  className = '',
  children,
}) {
  const tipId = useId()
  const wrap = useRef(null)
  const tipRef = useRef(null)
  const [suppressed, setSuppressed] = useState(false)
  const [warmOpen, setWarmOpen] = useState(false)
  const [place, setPlace] = useState(null)
  const [shownPlace, leaving] = useLinger(place, TIP_EXIT_MS)
  const active = Boolean(label) && !disabled
  const tick = useViewport(place !== null)

  const measure = () => measureTipPlace(
    wrap.current?.getBoundingClientRect?.(),
    side,
    tipRef.current?.offsetWidth || tipRef.current?.getBoundingClientRect?.().width || 0,
  )

  const hover = useHoverIntent({
    group,
    openDelay,
    closeDelay: group ? HOVER_TIMING.GROUP_GAP_MS : 0,
    disabled: !active,
    onOpen: (_reason, meta) => {
      setSuppressed(false)
      setWarmOpen(Boolean(meta?.warm))
      const next = measure()
      if (next) setPlace(next)
    },
    onClose: (reason) => {
      setSuppressed(reason === 'yield')
      setPlace(null)
    },
    onYield: () => {
      setSuppressed(true)
    },
  })

  // Refine horizontal clamping after the tooltip mounts with its real width, and on viewport moves.
  useLayoutEffect(() => {
    if (place === null) return
    const next = measure()
    if (next && (next.left !== place.left || next.top !== place.top || next.bottom !== place.bottom || next.side !== place.side)) {
      setPlace(next)
    }
  }, [place, tick, label, side])

  useEscape(() => hover.closeNow('escape', { cool: false }), place !== null, { priority: ESCAPE_PRIORITY.LIGHTBOX + 1 })

  useEffect(() => {
    if (place === null || typeof window === 'undefined') return undefined
    const hide = () => hover.closeNow('dismiss', { cool: false })
    window.addEventListener('scroll', hide, true)
    return () => { window.removeEventListener('scroll', hide, true) }
  }, [place, hover])

  const open = place !== null && active
  const targetChild = Array.isArray(children) && children.length === 1 ? children[0] : children
  const redundantA11y = typeof label === 'string' && targetChild?.props?.['aria-label'] === label
  const describedChild = open && !redundantA11y && isValidElement(targetChild)
    ? cloneElement(targetChild, {
      'aria-describedby': targetChild.props?.['aria-describedby']
        ? `${targetChild.props['aria-describedby']} ${tipId}`
        : tipId,
    })
    : children

  const portal = shownPlace && !(leaving && suppressed) && active && typeof document !== 'undefined' && document.body
    ? createPortal(h('div', {
      ref: tipRef,
      id: tipId,
      role: 'tooltip',
      className: 'bt-hover-tip',
      'data-side': shownPlace.side,
      'data-warm': warmOpen ? '' : undefined,
      'data-leaving': leaving ? '' : undefined,
      style: {
        left: shownPlace.left,
        ...(shownPlace.top !== undefined ? { top: shownPlace.top } : { bottom: shownPlace.bottom }),
      },
    }, label), document.body)
    : null

  return h('span', {
    ref: wrap,
    className: className ? `bt-tip-wrap ${className}` : 'bt-tip-wrap',
    onMouseEnter: () => hover.scheduleOpen(false),
    onMouseLeave: () => hover.scheduleClose(),
    onMouseDown: () => hover.closeNow('press', { cool: false }),
    onFocus: (event) => {
      if (event?.target?.matches?.(':focus-visible')) hover.openNow('focus')
    },
    onBlur: () => hover.closeNow('blur', { cool: false }),
  }, describedChild, portal)
}
