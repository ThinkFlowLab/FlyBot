// Desktop-only lazy wrapper for `composer-menus.js` so cold start never downloads or parses
// `@mention` / `/command` menu builders, `at-menu.js`, or `command-actions.js` until the user
// actually opens a trigger menu or submits a slash command.
import { createElement as h, Suspense, useEffect, useState } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
export {
  BUILTIN_COMMAND_ALIASES,
  activeComposerTrigger,
  aliasesOfCommand,
  applyTriggerText,
  formatClassicFileMention,
  resolveClassicCommand,
} from '../composer-triggers.js'

const loadComposerMenusChunk = createChunkLoader(
  () => import('../composer-menus.js'),
  /\/composer-menus(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let inflight = null

export function loadComposerMenus() {
  if (cachedMod) return Promise.resolve(cachedMod)
  if (!inflight) {
    inflight = loadComposerMenusChunk(0)
      .catch(() => loadComposerMenusChunk(1))
      .then((mod) => {
        cachedMod = mod
        return mod
      })
      .finally(() => { inflight = null })
  }
  return inflight
}

export function useComposerMenusModule(active) {
  const [mod, setMod] = useState(() => cachedMod)
  useEffect(() => {
    if (!active) return undefined
    if (cachedMod) {
      if (mod !== cachedMod) setMod(cachedMod)
      return undefined
    }
    let alive = true
    void loadComposerMenus()
      .then((loaded) => { if (alive) setMod(loaded) })
      .catch(() => {})
    return () => { alive = false }
  }, [active, mod])
  return cachedMod ?? mod
}

const LazyComposerMenu = createRetryableLazy(loadComposerMenusChunk, m => m.ComposerMenu)

export function ComposerMenu(props) {
  if (cachedMod) return h(cachedMod.ComposerMenu, props)
  if (!Array.isArray(props?.items) || props.items.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyComposerMenu, props))
}
