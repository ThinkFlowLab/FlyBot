// Desktop-only lazy wrapper for image-lightbox.js (~7.5 KB): only downloads when zoomed or context-menu opened.
// Stays mounted after first open so `open: false` runs focus restoration cleanly.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../image-lightbox.js'),
  /\/image-lightbox(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyImageLightbox = createRetryableLazy(loadMod, m => m.ImageLightbox)
const LazyImageContextMenu = createRetryableLazy(loadMod, m => m.ImageContextMenu)

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
}
const IMAGE_NAME_RE = /^[^/\\:*?"<>|]+\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i

export function defaultImageFilename(src, alt, explicitName) {
  const direct = typeof explicitName === 'string' ? explicitName.trim() : ''
  if (direct !== '') return direct.split(/[\\/]/).filter(Boolean).at(-1) || 'image.png'
  const cleanAlt = typeof alt === 'string' ? alt.trim() : ''
  if (IMAGE_NAME_RE.test(cleanAlt)) return cleanAlt
  if (typeof src === 'string' && src !== '' && !src.startsWith('data:') && !src.startsWith('blob:')) {
    const bare = src.split(/[?#]/, 1)[0]
    let decoded = bare
    try { decoded = decodeURIComponent(bare) } catch { /* keep raw */ }
    const seg = decoded.split(/[\\/]/).filter(Boolean).at(-1)
    if (seg && IMAGE_NAME_RE.test(seg)) return seg
  }
  const dataMatch = typeof src === 'string' ? /^data:(image\/[a-z\d.+-]+);/i.exec(src) : null
  const ext = dataMatch ? (MIME_TO_EXT[dataMatch[1].toLowerCase()] ?? 'png') : 'png'
  return `image.${ext}`
}

export function ImageLightbox(props) {
  const everOpenRef = useRef(false)
  if (props?.open) everOpenRef.current = true
  if (!everOpenRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyImageLightbox, props))
}

export function ImageContextMenu(props) {
  if (!props?.menu || !props?.src) return null
  return h(Suspense, { fallback: null }, h(LazyImageContextMenu, props))
}
