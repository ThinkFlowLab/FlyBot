// Desktop-only lazy wrapper for image-lightbox.js (~7.5 KB): only downloads when zoomed.
// Stays mounted after first open so `open: false` runs focus restoration cleanly.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../image-lightbox.js'),
  /\/image-lightbox(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyImageLightbox = createRetryableLazy(loadMod, m => m.ImageLightbox)

export function ImageLightbox(props) {
  const everOpenRef = useRef(false)
  if (props?.open) everOpenRef.current = true
  if (!everOpenRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyImageLightbox, props))
}
