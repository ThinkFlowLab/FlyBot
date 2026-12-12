import { PAGE_LOADING, reducedMotion } from './effects.js'

// A Settings page change runs as a view transition. The browser keeps the old page on
// screen until the new one has rendered, so a slow mount never shows an empty pane (#2618),
// and the title, the tab row and the page each move from where they were to where they
// land. The root's class names those elements only while a change runs, and its attribute
// says which way the change goes (styles.js).
export const PAGE_MOVING = 'bt-page-move'
export const PAGE_MOVE = 'data-bt-page-move'
export { PAGE_LOADING }
// The longest the old page holds the screen while the new one mounts.
const LAND_MS = 300

const quiet = promise => { promise?.catch?.(() => {}) }

// Which way a page change goes: one level in or back out, along the rail, or along the
// tab row of one domain. `null` when the page stays.
export function pageMove(from, to) {
  if (!from || !to || from.key === to.key) return null
  if (from.nav !== to.nav) return to.navIndex >= from.navIndex ? 'down' : 'up'
  if (to.depth !== from.depth) return to.depth > from.depth ? 'in' : 'out'
  if (from.tab >= 0 && to.tab >= 0 && from.tab !== to.tab) return to.tab > from.tab ? 'right' : 'left'
  return 'swap'
}

export function pageTransition(doc = globalThis.document) {
  let current = null
  const root = () => doc.documentElement
  // Lets the transition go on with the new page, or drops it when nothing moved.
  const settle = (entry, move) => {
    if (!entry?.resolve) return
    clearTimeout(entry.timer)
    entry.watch?.disconnect()
    const resolve = entry.resolve
    entry.resolve = null
    if (move && current === entry) root().setAttribute(PAGE_MOVE, move)
    else entry.transition?.skipTransition?.()
    resolve()
  }
  const start = (update) => {
    if (typeof doc?.startViewTransition !== 'function' || reducedMotion()) {
      update()
      return
    }
    // A newer change takes over: the browser skips the older transition, and the older
    // one's route, if it has not run yet, never does.
    settle(current, null)
    const entry = { transition: null, resolve: null, timer: 0, move: null, watch: null }
    current = entry
    root().classList.add(PAGE_MOVING)
    root().removeAttribute(PAGE_MOVE)
    try {
      // The page may render inside `update`, so the landing is ready before it runs.
      entry.transition = doc.startViewTransition(() => new Promise((resolve) => {
        if (current !== entry) {
          resolve()
          return
        }
        entry.resolve = resolve
        entry.timer = setTimeout(() => settle(entry, entry.move), LAND_MS)
        update()
      }))
    } catch {
      current = null
      root().classList.remove(PAGE_MOVING)
      update()
      return
    }
    quiet(entry.transition.ready)
    quiet(entry.transition.updateCallbackDone)
    const done = () => {
      if (current !== entry) return
      current = null
      root().classList.remove(PAGE_MOVING)
      root().removeAttribute(PAGE_MOVE)
    }
    entry.transition.finished.then(done, done)
  }
  // The new route has rendered in `box`; `move` names the way the page went, null if it
  // stayed. A page still loading its code keeps the old one up until it is in, or until
  // the change has waited LAND_MS in all.
  const land = (move, box) => {
    const entry = current
    if (!entry?.resolve) return
    const loading = () => box?.querySelector?.(`[${PAGE_LOADING}]`) != null
    if (!move || !loading() || typeof MutationObserver !== 'function') {
      settle(entry, move)
      return
    }
    entry.move = move
    entry.watch?.disconnect()
    entry.watch = new MutationObserver(() => { if (!loading()) settle(entry, move) })
    entry.watch.observe(box, { childList: true, subtree: true })
  }
  // Settings is closing: the change that has not run stays undone, and one under way
  // stops, so no picture of the page outlives the dialog.
  const cancel = () => {
    const entry = current
    if (!entry) return
    current = null
    settle(entry, null)
    entry.transition?.skipTransition?.()
    root().classList.remove(PAGE_MOVING)
    root().removeAttribute(PAGE_MOVE)
  }
  return {
    start,
    land,
    cancel,
    // Whether a change is waiting for its page to render.
    pending: () => Boolean(current?.resolve),
    // Whether a change has started and not yet finished.
    busy: () => current !== null,
  }
}
