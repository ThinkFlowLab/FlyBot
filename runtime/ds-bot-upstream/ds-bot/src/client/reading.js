import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpIcon, ChevronDownIcon } from './icons.js'
import { t } from './i18n.js'
import { reducedMotion, stepMenuFocus, useLinger } from './motion.js'
import { syncHostAncestors } from './chat-room.js'

// A Bot reply taller than the chat's visible height is read by scrolling through it. Once
// its start has scrolled away, a pill under the header takes the reader back there; when
// the reply has sections, the pill names the one being read and lists them all.

// The pill sits GAP below DS Bot's header; a section counts as being read once its heading
// is within SLACK of the pill's bottom edge.
const GAP = 8
const PILL = 28
const MAX_WIDTH = 360
const SLACK = 24
// The pill leaves while less than this much of the reply is still below it.
const TAIL = 96
const HEADINGS = 'h1,h2,h3,h4'

// The reply's own headings, in order: not the ones in a quote, a table or a folded
// detail it embeds.
export function headingsIn(root) {
  return Array.from(root.querySelectorAll(HEADINGS)).filter(node => !node.closest('blockquote,table,details') && node.textContent.trim() !== '')
}

// The sections a reply lists: its headings' text, indented by level from the highest one
// it uses (at most two steps). Fewer than two headings make no list.
export function outlineOf(headings) {
  if (headings.length < 2) return []
  const levels = headings.map(node => Number(node.tagName.slice(1)))
  const top = Math.min(...levels)
  return headings.map((node, index) => ({ text: node.textContent.trim().replace(/\s+/g, ' '), depth: Math.min(levels[index] - top, 2) }))
}

// The section the reader is in: the last heading at or above `line`, -1 before the first.
export function sectionAt(tops, line) {
  let at = -1
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index] > line) break
    at = index
  }
  return at
}

// The band of `scroller` the reader sees: below DS Bot's floating header, which lies over
// the scroller's top in DSH and in the desktop app alike, and above DSH's composer, which
// sits inside the scroller (the desktop app's sits below it).
export function readingBand(scroller) {
  const box = scroller.getBoundingClientRect()
  const heads = Array.from(document.querySelectorAll('.bt-head, .bt-island'), node => node.getBoundingClientRect())
    .filter(rect => rect.height > 0 && rect.left < box.right && rect.right > box.left && rect.bottom > box.top && rect.bottom < box.bottom)
  const top = heads.length > 0 ? Math.max(...heads.map(rect => rect.bottom)) : box.top
  const composer = parseFloat(getComputedStyle(scroller).getPropertyValue('--bt-composer-inset')) || 0
  return { top: top + GAP, bottom: box.bottom - composer, left: box.left, right: box.right }
}

const snapPx = (value) => {
  const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  return Math.round(value * dpr) / dpr
}

// Where the pill goes for a reply at `rect`, or null when the reply's start is in view,
// the reply fits the band, or too little of it is left below the pill. `above`, the rect
// of the "N new messages ↑" pill at the same height, moves this one under it when the
// two would meet.
export function pillPlace(rect, band, above) {
  if (band.bottom <= band.top || (Number.isFinite(band.right) && band.right <= band.left)) return null
  if (rect.height <= band.bottom - band.top) return null
  const left = Math.max(rect.left, band.left + GAP)
  const top = above && above.left < left + MAX_WIDTH && above.right > left && above.bottom > band.top ? above.bottom + GAP : band.top
  if (rect.top >= band.top - GAP || rect.bottom < top + PILL + TAIL) return null
  return { top: snapPx(top), left: snapPx(left) }
}

// Whether a reply `height` tall follows the scroll. Three quarters of the band is enough:
// DSH's composer can grow and leave a band shorter than the reply without a size change
// here to say so.
export const fillsBand = (height, band) => height > (band.bottom - band.top) * 0.75

function maxWidthFor(place, band) {
  if (!place || !Number.isFinite(band.right)) return undefined
  return Math.max(120, Math.min(MAX_WIDTH, Math.floor(band.right - place.left - GAP)))
}

function applyPlace(node, place) {
  if (!node || !place) return
  const top = `${place.top}px`
  const left = `${place.left}px`
  if (node.style.top !== top) node.style.top = top
  if (node.style.left !== left) node.style.left = left
  const maxWidth = place.maxWidth === undefined ? '' : `${place.maxWidth}px`
  if (node.style.maxWidth !== maxWidth) node.style.maxWidth = maxWidth
  if (node.style.getPropertyValue('--bt-reading-max-w') !== maxWidth) {
    if (maxWidth) node.style.setProperty('--bt-reading-max-w', maxWidth)
    else node.style.removeProperty('--bt-reading-max-w')
  }
}

function placeStyle(place) {
  if (!place) return undefined
  if (place.maxWidth === undefined) return { top: place.top, left: place.left }
  return { top: place.top, left: place.left, maxWidth: place.maxWidth, '--bt-reading-max-w': `${place.maxWidth}px` }
}

// Replies are many and few are long, so one observer watches every reply's size and
// every scroll container's size. Only a long reply follows scroll and layout changes;
// ResizeObserver fires after layout and before paint, so updating active pill geometry
// synchronously there keeps the pill locked to the chat column during sidebar/panel
// drags and transitions with zero frame lag.
let sizes = null
const sized = new WeakMap()
const sizeRefs = new WeakMap()
const watchedScrollerOf = new WeakMap()

// One IntersectionObserver per scroller gates ResizeObserver/getBoundingClientRect to
// replies near the viewport so off-screen history keeps `content-visibility: auto` intact.
const nearObservers = new WeakMap()
function watchNearViewport(scroller, node, onChange) {
  if (typeof IntersectionObserver !== 'function') {
    onChange(true)
    return () => {}
  }
  let entry = nearObservers.get(scroller)
  if (!entry) {
    const listeners = new Map()
    const observer = new IntersectionObserver((records) => {
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]
        const cb = listeners.get(rec.target)
        if (cb) cb(rec.isIntersecting)
      }
    }, { root: scroller, rootMargin: '250px 0px' })
    entry = { observer, listeners }
    nearObservers.set(scroller, entry)
  }
  entry.listeners.set(node, onChange)
  entry.observer.observe(node)
  return () => {
    entry.listeners.delete(node)
    entry.observer.unobserve(node)
    if (entry.listeners.size === 0) {
      entry.observer.disconnect()
      nearObservers.delete(scroller)
    }
  }
}

function ensureSizeObserver() {
  if (sizes || typeof ResizeObserver !== 'function') return sizes
  sizes = new ResizeObserver((entries) => {
    const bands = new Map()
    const bandOf = (scroller) => {
      let band = bands.get(scroller)
      if (band === undefined) {
        band = readingBand(scroller)
        bands.set(scroller, band)
      }
      return band
    }
    const dirtyScrollers = new Set()
    for (const entry of entries) {
      const target = entry.target
      sized.get(target)?.forEach(listener => listener(bandOf))
      if (followers.has(target)) dirtyScrollers.add(target)
      const scroller = watchedScrollerOf.get(target)
      if (scroller && followers.has(scroller)) dirtyScrollers.add(scroller)
    }
    if (dirtyScrollers.size > 0) {
      measureScrollers(dirtyScrollers, bands)
      if (frame !== 0) {
        let allMeasured = true
        for (const scroller of followers.keys()) {
          if (!dirtyScrollers.has(scroller)) { allMeasured = false; break }
        }
        if (allMeasured) {
          cancelAnimationFrame(frame)
          frame = 0
        }
      }
    }
  })
  return sizes
}

function retainObserved(node) {
  const observer = ensureSizeObserver()
  if (!observer) return () => {}
  const next = (sizeRefs.get(node) ?? 0) + 1
  sizeRefs.set(node, next)
  if (next === 1) observer.observe(node)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = (sizeRefs.get(node) ?? 0) - 1
    if (count > 0) { sizeRefs.set(node, count); return }
    sizeRefs.delete(node)
    observer.unobserve(node)
  }
}

function watchSize(node, onSize, ownerScroller) {
  if (typeof ResizeObserver !== 'function') return () => {}
  const listeners = sized.get(node) ?? new Set()
  sized.set(node, listeners)
  listeners.add(onSize)
  if (ownerScroller) watchedScrollerOf.set(node, ownerScroller)
  const release = retainObserved(node)
  return () => {
    listeners.delete(onSize)
    if (listeners.size === 0) {
      sized.delete(node)
      watchedScrollerOf.delete(node)
    }
    release()
  }
}

// Long replies share scroll/resize listeners and measure their band once per frame.
// All layout reads complete before any DOM writes so multiple long replies never
// interleave reads and writes.
const followers = new Map()
const scrollerReleases = new Map()
let frame = 0
function measureScrollers(targets, precomputedBands) {
  const news = document.querySelector('.bt-news[data-direction=up]')?.getBoundingClientRect()
  const commits = []
  for (const scroller of targets) {
    const listeners = followers.get(scroller)
    if (!listeners || listeners.size === 0) continue
    const band = precomputedBands?.get(scroller) ?? readingBand(scroller)
    listeners.forEach((listener) => {
      try {
        const commit = listener(band, news)
        if (typeof commit === 'function') commits.push(commit)
      } catch (error) { reportError(error) }
    })
  }
  for (const commit of commits) {
    try { commit() } catch (error) { reportError(error) }
  }
}
function measureScroll() {
  frame = 0
  measureScrollers(followers.keys())
}
function scheduleScroll() {
  if (!frame) frame = requestAnimationFrame(measureScroll)
}
export function followScroll(scroller, onFrame) {
  if (followers.size === 0) window.addEventListener('resize', scheduleScroll)
  const listeners = followers.get(scroller) ?? new Set()
  followers.set(scroller, listeners)
  listeners.add(onFrame)
  if (listeners.size === 1) {
    scroller.addEventListener('scroll', scheduleScroll, { passive: true })
    scrollerReleases.set(scroller, retainObserved(scroller))
  }
  scheduleScroll()
  return () => {
    listeners.delete(onFrame)
    if (listeners.size === 0) {
      followers.delete(scroller)
      scroller.removeEventListener('scroll', scheduleScroll)
      scrollerReleases.get(scroller)?.()
      scrollerReleases.delete(scroller)
    }
    if (followers.size === 0) {
      window.removeEventListener('resize', scheduleScroll)
      cancelAnimationFrame(frame)
      frame = 0
    }
  }
}

const glide = (scroller, by) => scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + by), behavior: reducedMotion() ? 'auto' : 'smooth' })

function sameOutline(a, b) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index].text !== b[index].text || a[index].depth !== b[index].depth) return false
  }
  return true
}

// The pill for the reply in `box`; `active` is false while it streams or is folded.
export function ReplyGuide({ box, active }) {
  const [scroller, setScroller] = useState(null)
  const [long, setLong] = useState(false)
  // React state tracks presence, active section index, and outline content; continuous
  // geometry (top, left, maxWidth) updates the pill element directly so sidebar
  // and panel resizes stay frame-locked without per-pixel re-renders.
  const [view, setView] = useState(null)
  const [menu, setMenu] = useState(false)
  const pill = useRef(null)
  const placeRef = useRef(null)
  const pop = useRef(null)
  const trigger = useRef(null)
  const headingsRef = useRef([])
  useEffect(() => {
    const node = box.current
    if (active && node) syncHostAncestors(node)
    const own = active && node ? node.closest('[data-bt-scroll]') : null
    setScroller(own)
    if (!own) {
      setLong(false)
      headingsRef.current = []
      return undefined
    }
    const check = (bandOf) => setLong(fillsBand(node.getBoundingClientRect().height, bandOf ? bandOf(own) : readingBand(own)))
    if (typeof IntersectionObserver !== 'function') {
      const stops = [watchSize(node, check, own), watchSize(own, check)]
      return () => stops.forEach(stop => stop())
    }
    let sizeStops = null
    const stopNear = watchNearViewport(own, node, (isNear) => {
      if (isNear) {
        if (sizeStops === null) sizeStops = [watchSize(node, check, own), watchSize(own, check)]
      } else {
        if (sizeStops !== null) {
          sizeStops.forEach(stop => stop())
          sizeStops = null
        }
        setLong(false)
      }
    })
    return () => {
      stopNear()
      if (sizeStops !== null) {
        sizeStops.forEach(stop => stop())
        sizeStops = null
      }
    }
  }, [active])
  useEffect(() => {
    if (!long || !scroller) { setView(null); headingsRef.current = []; return undefined }
    return followScroll(scroller, (band, news) => {
      const node = box.current
      if (!node) return undefined
      const place = pillPlace(node.getBoundingClientRect(), band, news)
      const headings = place ? headingsIn(node) : []
      const outline = place ? outlineOf(headings) : []
      const current = sectionAt(headings.map(heading => heading.getBoundingClientRect().top), place ? place.top + PILL + SLACK : 0)
      const nextPlace = place ? { top: place.top, left: place.left, maxWidth: maxWidthFor(place, band) } : null
      const nextView = place ? { current, outline } : null
      return () => {
        headingsRef.current = headings
        if (nextPlace) {
          placeRef.current = nextPlace
          applyPlace(pill.current, nextPlace)
        }
        setView(prev => (prev && nextView && prev.current === nextView.current && sameOutline(prev.outline, nextView.outline) ? prev : nextView))
      }
    })
  }, [long, scroller])
  const activePill = view !== null
  useEffect(() => {
    const node = box.current
    if (!long || !scroller || !activePill || !node || typeof MutationObserver !== 'function') return undefined
    const syncOutline = () => {
      const headings = headingsIn(node)
      headingsRef.current = headings
      const nextOutline = outlineOf(headings)
      const top = placeRef.current?.top ?? readingBand(scroller).top
      const nextCurrent = sectionAt(headings.map(heading => heading.getBoundingClientRect().top), top + PILL + SLACK)
      setView(prev => (prev && (prev.current !== nextCurrent || !sameOutline(prev.outline, nextOutline))
        ? { current: nextCurrent, outline: nextOutline }
        : prev))
    }
    const observer = new MutationObserver(syncOutline)
    observer.observe(node, { childList: true, subtree: true, characterData: true })
    return () => observer.disconnect()
  }, [long, scroller, activePill])
  useEffect(() => { if (view === null) setMenu(false) }, [view === null])
  useEffect(() => {
    if (!menu) return undefined
    const onDown = (event) => {
      if (pop.current?.contains(event.target) || trigger.current?.contains(event.target)) return
      setMenu(false)
    }
    const onKey = (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); setMenu(false); trigger.current?.focus() }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('touchstart', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('touchstart', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [menu])
  useLayoutEffect(() => {
    if (menu) (pop.current?.querySelector('[aria-current=true]') ?? pop.current?.querySelector('button'))?.focus()
  }, [menu])
  const [shown, leaving] = useLinger(view, 120)
  useLayoutEffect(() => {
    if (shown) applyPlace(pill.current, placeRef.current)
  })
  if (!shown || !scroller) return null
  const liveHeadings = box.current ? headingsIn(box.current) : headingsRef.current
  const outline = box.current ? outlineOf(liveHeadings) : (shown.outline ?? [])
  const toStart = () => {
    setMenu(false)
    if (box.current) glide(scroller, box.current.getBoundingClientRect().top - readingBand(scroller).top + GAP)
  }
  const toSection = (index) => {
    setMenu(false)
    const headings = box.current ? headingsIn(box.current) : headingsRef.current
    const heading = headings[index]
    const top = placeRef.current?.top ?? readingBand(scroller).top
    // The heading lands under the pill, which stays while the reader is inside the reply.
    if (heading) glide(scroller, heading.getBoundingClientRect().top - top - PILL - GAP)
  }
  const label = outline[shown.current]?.text ?? t('Contents')
  return createPortal(h('div', { ref: pill, className: 'bt-reading', 'data-leaving': leaving || undefined, style: placeStyle(placeRef.current) },
    outline.length === 0
      ? h('button', { type: 'button', className: 'bt-reading-start', onClick: toStart }, h(ArrowUpIcon), t('Start of reply'))
      : [
        h('button', { key: 'start', type: 'button', className: 'bt-reading-up', 'aria-label': t('Back to the start of this reply'), title: t('Back to the start of this reply'), onClick: toStart }, h(ArrowUpIcon)),
        h('button', {
          key: 'sections', ref: trigger, type: 'button', className: 'bt-reading-section', 'aria-haspopup': 'menu', 'aria-expanded': menu,
          'aria-label': t('Sections in this reply: {section}', { section: label }), title: label,
          onClick: () => setMenu(value => !value),
          onKeyDown: (event) => { if (event.key === 'ArrowDown' && !menu) { event.preventDefault(); setMenu(true) } },
        }, h('span', { className: 'bt-reading-label' }, label), h(ChevronDownIcon)),
      ],
    menu && !leaving ? h('div', {
      ref: pop, className: 'bt-menu bt-reading-menu', role: 'menu', 'aria-label': t('Sections in this reply'),
      onKeyDown: event => stepMenuFocus(pop.current, event, trigger.current),
    }, outline.map((entry, index) => h('button', {
      key: index, type: 'button', role: 'menuitem', 'data-depth': entry.depth || undefined, 'aria-current': index === shown.current || undefined, onClick: () => toSection(index),
    }, h('span', { className: 'bt-menu-label' }, entry.text)))) : null),
  document.body)
}
