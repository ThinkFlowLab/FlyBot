// Minimal eager shell for inline Deep View Markdown fences (```deepui / ```deepui-html).
// Defers Deep View engine, fence i18n, and workspace image plumbing to a lazy chunk.
import { createElement as h, useEffect, useState } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('./deep-view-fence-impl.js'),
  /\/(?:deep-view-fence-impl|react|vendor-deep-view)(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let loadPromise = null

function useFenceImpl() {
  const [state, setState] = useState(() => ({ mod: cachedMod, failed: false }))
  useEffect(() => {
    if (cachedMod) { setState({ mod: cachedMod, failed: false }); return undefined }
    let live = true
    loadPromise ??= loadMod().then(
      (loaded) => { cachedMod = loaded; return loaded },
      (error) => { loadPromise = null; throw error },
    )
    void loadPromise.then(
      (loaded) => { if (live) setState({ mod: loaded, failed: false }) },
      () => { if (live) setState({ mod: null, failed: true }) },
    )
    return () => { live = false }
  }, [])
  return state
}

export function DeepViewFence(props) {
  const { mod, failed } = useFenceImpl()
  if (failed) return props.children ?? h('div', { className: 'dvui-tool-error', role: 'status' }, t('The interface could not be shown'))
  if (!mod) {
    return h('div', { className: 'dvui-fence dvui-fence-pending', role: 'status' },
      h('span', { className: 'dvui-fence-hint' }, props.streaming ? t('Preparing card…') : t('Loading card…')))
  }
  return h(mod.DeepViewFenceImpl, props)
}

export function DeepViewHtmlFence(props) {
  const { mod, failed } = useFenceImpl()
  if (failed) return h('div', { className: 'dvui-tool-error', role: 'status' }, t('The interface could not be shown'))
  if (!mod) {
    return h('div', { className: 'dvui-fence dvui-fence-pending', role: 'status' },
      h('span', { className: 'dvui-fence-hint' }, props.streaming ? t('Preparing card…') : t('Loading card…')))
  }
  return h(mod.DeepViewHtmlFenceImpl, props)
}
