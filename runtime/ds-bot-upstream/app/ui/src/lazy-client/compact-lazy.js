// Shared factory for compact desktop-only lazy components: isolates chunk load failures
// inside a local compact ChatErrorBoundary with working Retry reset and unmount recovery.
import { createElement as h, Suspense, useEffect, useRef } from 'react'
import { ChatErrorBoundary } from '../error-boundary.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export function createCompactLazy({
  name,
  load,
  chunkPattern,
  pick,
  shouldRender = null,
  getFallback = null,
}) {
  let loadFailed = false
  const baseLoadMod = createChunkLoader(load, chunkPattern)
  const loadMod = (attempt = 0) => Promise.resolve()
    .then(() => baseLoadMod(attempt))
    .then(
      (mod) => { loadFailed = false; return mod },
      (err) => { loadFailed = true; throw err },
    )
  const LazyComponent = createRetryableLazy(loadMod, pick)
  const reset = () => {
    loadFailed = false
    LazyComponent.reset()
  }

  function CompactLazy(props) {
    const attemptedRef = useRef(false)
    useEffect(() => () => {
      if (loadFailed) reset()
    }, [])
    if (shouldRender && !shouldRender(props)) {
      attemptedRef.current = false
      return null
    }
    if (loadFailed && !attemptedRef.current) reset()
    attemptedRef.current = true
    const fallback = getFallback ? getFallback(props) : null
    return h(
      ChatErrorBoundary,
      { name, variant: 'compact', onRetry: reset, ...(fallback ? { fallback } : {}) },
      h(Suspense, { fallback }, h(LazyComponent, props)),
    )
  }
  CompactLazy.reset = reset
  return CompactLazy
}
