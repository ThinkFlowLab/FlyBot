// Edge scroll-fade measurement and React hook (`measureScrollFade`, `useScrollFade`).
// Kept independent from heavy popover/menu carriers so `select-menu.js` and settings
// strips can apply scroll-edge masks without pulling menu code into eager bundles.
import { useLayoutEffect } from 'react'

// Measures whether a scroll box has hidden overflow at its start/end edges and returns
// the fade token ('top'|'bottom'|'both' for y; 'start'|'end'|'both' for x; '' if none).
export function measureScrollFade(el, axis = 'y', threshold = 2) {
  if (!el) return ''
  if (axis === 'x') {
    const max = (el.scrollWidth ?? 0) - (el.clientWidth ?? 0)
    if (max <= threshold) return ''
    const pos = Math.abs(el.scrollLeft ?? 0)
    const start = pos > threshold
    const end = pos < max - threshold
    return start && end ? 'both' : start ? 'start' : end ? 'end' : ''
  }
  const max = (el.scrollHeight ?? 0) - (el.clientHeight ?? 0)
  if (max <= threshold) return ''
  const top = (el.scrollTop ?? 0) > threshold
  const bottom = (el.scrollTop ?? 0) < max - threshold
  return top && bottom ? 'both' : top ? 'top' : bottom ? 'bottom' : ''
}

// Keeps `data-fade` (vertical) or `data-fade-x` (horizontal) synced on a scrollable element
// so CSS can apply edge fade masks only where clipped content exists. Re-measures on scroll,
// element/child resize, DOM child/text mutations, and `syncKey` changes (e.g. element tag swap).
export function useScrollFade(ref, { axis = 'y', active = true, threshold = 2, syncKey = null } = {}) {
  useLayoutEffect(() => {
    if (!active) return undefined
    const el = ref?.current
    if (!el) return undefined
    const attr = axis === 'x' ? 'data-fade-x' : 'data-fade'
    const sync = () => {
      const next = measureScrollFade(el, axis, threshold)
      if (next) el.setAttribute?.(attr, next)
      else el.removeAttribute?.(attr)
    }
    const observed = new WeakSet()
    let resizeObserver = null
    const observeChildren = () => {
      if (!resizeObserver) return
      for (const child of el.children ?? []) {
        if (!child || typeof child !== 'object' || observed.has(child)) continue
        observed.add(child)
        resizeObserver.observe(child)
      }
    }
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(sync)
      resizeObserver.observe(el)
      observeChildren()
    }
    let mutationObserver = null
    if (typeof MutationObserver === 'function') {
      mutationObserver = new MutationObserver(() => {
        observeChildren()
        sync()
      })
      mutationObserver.observe(el, { childList: true, subtree: true, characterData: true })
    }
    sync()
    el.addEventListener?.('scroll', sync, { passive: true })
    return () => {
      el.removeEventListener?.('scroll', sync)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [ref, axis, active, threshold, syncKey])
}
