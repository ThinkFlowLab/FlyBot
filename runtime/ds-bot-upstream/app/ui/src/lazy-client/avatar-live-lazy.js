// Desktop-only lazy proxy for the 3D live avatar engine (`ds-bot/src/client/avatar/live.js`).
// Flat SVG avatars paint immediately on frame 0; the 3D canvas engine loads asynchronously
// on first animation/mount so ~60 KB of 3D geometry and animation clips stay off cold start.
import { DOZE_MS, MARGIN } from '../../../../ds-bot/src/client/avatar/stage.js'

export { DOZE_MS, MARGIN }

let liveModulePromise = null
let liveModule = null

function loadLiveModule() {
  if (liveModule !== null) return Promise.resolve(liveModule)
  if (liveModulePromise === null) {
    liveModulePromise = import('../../../../ds-bot/src/client/avatar/live.js')
      .then((mod) => {
        liveModule = mod
        return mod
      })
      .catch(() => {
        liveModulePromise = null
        return null
      })
  }
  return liveModulePromise
}

export class LiveMark {
  constructor(node, opts) {
    this._node = node
    this._opts = opts
    this._destroyed = false
    this._real = null
    this._pendingActs = []
    if (liveModule !== null) {
      this._real = new liveModule.LiveMark(node, opts)
      return
    }
    node.__btLive = this
    this._started = false
    this._idleId = null
    this._timerId = null
    this._rafId = null
    // Defer loading the 3D engine until idle so cold start paints flat SVG avatars cleanly
    // without downloading/evaluating ~60 KB of 3D geometry on the critical path; wakes at
    // once if the user hovers/pokes a Bot or a Bot becomes active.
    this._start = () => {
      if (this._destroyed || this._started) return
      this._started = true
      if (this._idleId !== null && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(this._idleId)
        this._idleId = null
      }
      if (this._timerId !== null) {
        clearTimeout(this._timerId)
        this._timerId = null
      }
      if (this._rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._rafId)
        this._rafId = null
      }
      void loadLiveModule().then((mod) => {
        if (this._destroyed) return
        if (!mod) {
          this._started = false
          return
        }
        if (!this._node?.isConnected) return
        const real = new mod.LiveMark(this._node, this._opts)
        this._real = real
        for (const fn of this._pendingActs) real.act(fn)
        this._pendingActs.length = 0
      })
    }
    if (opts?.state && opts.state !== 'idle') {
      if (typeof requestAnimationFrame === 'function') this._rafId = requestAnimationFrame(this._start)
      else this._timerId = setTimeout(this._start, 0)
    } else if (typeof requestIdleCallback === 'function') {
      this._idleId = requestIdleCallback(this._start, { timeout: 900 })
    } else {
      this._timerId = setTimeout(this._start, 350)
    }
  }

  update(next) {
    if (this._real) {
      this._real.update(next)
    } else if (!this._destroyed) {
      if (next && typeof next === 'object') {
        const merged = { ...this._opts }
        for (const [k, v] of Object.entries(next)) {
          if (v !== undefined) merged[k] = v
        }
        this._opts = merged
      }
      if (next?.state && next.state !== 'idle') this._start?.()
    }
  }

  act(fn) {
    if (this._real) {
      this._real.act(fn)
    } else if (!this._destroyed && this._pendingActs.length < 8) {
      this._pendingActs.push(fn)
      this._start?.()
    }
  }

  destroy() {
    this._destroyed = true
    if (this._idleId !== null && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(this._idleId)
      this._idleId = null
    }
    if (this._timerId !== null) {
      clearTimeout(this._timerId)
      this._timerId = null
    }
    if (this._rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId)
      this._rafId = null
    }
    this._pendingActs.length = 0
    if (this._real) {
      this._real.destroy()
      this._real = null
    } else if (this._node?.__btLive === this) {
      delete this._node.__btLive
    }
  }
}
