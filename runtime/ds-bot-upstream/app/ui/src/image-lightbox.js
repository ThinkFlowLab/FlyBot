// Shared accessible image lightbox, right-click image context menu, copy/save helpers,
// and tool-card image thumbnail loader.
// Reuses `useEscape` from ds-bot's overlay stack so Esc closes only the topmost overlay
// without triggering approval or composer shortcuts underneath.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, CloseIcon, CopyIcon, DownloadIcon, ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ESCAPE_PRIORITY, useCloseLayer, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { decodeBase64ToBytes, fileSizeText, imageSizeCache, isInlineImageUrl, previewImageCache, reservedImageStyle, revokeBlobUrl } from './image-cache.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { LAYER } from '../../../ds-bot/src/client/ui/layers.js'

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

function parseDataImageUrl(src) {
  if (typeof src !== 'string' || !src.startsWith('data:')) return null
  const comma = src.indexOf(',')
  if (comma === -1) return null
  const meta = src.slice(5, comma)
  const payload = src.slice(comma + 1)
  const parts = meta.split(';')
  const mime = (parts[0] || 'image/png').toLowerCase()
  const isBase64 = parts.some(p => p.toLowerCase() === 'base64')
  if (isBase64) return { mime, base64: payload }
  try {
    const decoded = decodeURIComponent(payload)
    const bytes = new TextEncoder().encode(decoded)
    return { mime, base64: bytesToBase64(bytes) }
  } catch {
    return null
  }
}

function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) return ''
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64')
}

async function resolveImageData(src) {
  if (typeof src !== 'string' || src === '') return null
  const data = parseDataImageUrl(src)
  if (data) {
    const bytes = decodeBase64ToBytes(data.base64)
    const blob = bytes ? new Blob([bytes], { type: data.mime }) : null
    return { mime: data.mime, base64: data.base64, blob }
  }
  if (typeof fetch !== 'function') return null
  try {
    const res = await fetch(src)
    if (!res.ok) return null
    const blob = await res.blob()
    const mime = blob.type || 'image/png'
    const buf = await blob.arrayBuffer()
    const base64 = bytesToBase64(new Uint8Array(buf))
    return { mime, base64, blob }
  } catch {
    return null
  }
}

export async function convertBlobToPng(blob) {
  if (!blob) return null
  if (blob.type === 'image/png') return blob
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return blob
  const canvas = document.createElement('canvas')
  if (typeof canvas?.getContext !== 'function') return blob
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      try {
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const ctx = canvas.getContext('2d')
        if (!ctx) return blob
        ctx.drawImage(bitmap, 0, 0)
      } finally {
        bitmap.close?.()
      }
      const converted = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      return converted ?? blob
    } catch { /* fall through to Image element */ }
  }
  if (typeof Image === 'function' && typeof URL?.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(blob)
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = objectUrl
      })
      canvas.width = img.naturalWidth || img.width || 1
      canvas.height = img.naturalHeight || img.height || 1
      const ctx = canvas.getContext('2d')
      if (!ctx) return blob
      ctx.drawImage(img, 0, 0)
      const converted = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      return converted ?? blob
    } catch {
      return blob
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }
  return blob
}

/**
 * Copies an image (`data:`, `blob:`, or URL) to the clipboard.
 * Uses the Electron native bridge (`window.dsBotApp.copyImage`) when available, falling back
 * to `navigator.clipboard.write` with JPEG/WebP-to-PNG offscreen `<canvas>` conversion.
 */
export async function copyImageSource(src) {
  const resolved = await resolveImageData(src)
  if (!resolved) return false
  const bridge = typeof window !== 'undefined' ? window.dsBotApp : null
  if (typeof bridge?.copyImage === 'function' && resolved.base64) {
    try {
      const res = await bridge.copyImage(resolved.base64, resolved.mime)
      if (res?.ok === true) return true
    } catch { /* fall through to browser clipboard */ }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem === 'function' && resolved.blob) {
    try {
      const pngBlob = resolved.blob.type === 'image/png' ? resolved.blob : await convertBlobToPng(resolved.blob)
      const type = pngBlob?.type || 'image/png'
      await navigator.clipboard.write([new ClipboardItem({ [type]: pngBlob })])
      return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * Saves an image (`data:`, `blob:`, or URL) with `filename`.
 * Uses Electron's native Save dialog (`window.dsBotApp.saveImage`) when available,
 * falling back to an anchor `download` trigger in the browser.
 */
export async function saveImageSource(src, filename) {
  if (typeof src !== 'string' || src === '') return false
  const name = defaultImageFilename(src, '', filename)
  const bridge = typeof window !== 'undefined' ? window.dsBotApp : null
  if (typeof bridge?.saveImage === 'function') {
    const resolved = await resolveImageData(src)
    if (resolved?.base64) {
      try {
        await bridge.saveImage(resolved.base64, name)
        return true
      } catch { /* fall through to browser download */ }
    }
  }
  if (typeof document !== 'undefined' && document.body) {
    const link = document.createElement('a')
    link.href = src
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    return true
  }
  return false
}

/**
 * Portaled right-click context menu for chat images offering Copy Image and Save As.
 */
export function ImageContextMenu({ menu, src, loadFull, filename, onClose }) {
  const open = Boolean(menu && src)
  const menuRef = useRef(null)
  const [pos, setPos] = useState(() => ({ left: menu?.x ?? 16, top: menu?.y ?? 16 }))

  useEscape(() => onClose?.(), open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (!menuRef.current?.contains(event.target)) onClose?.()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', onClose, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', onClose, true)
    }
  }, [open, onClose])

  useLayoutEffect(() => {
    if (!open) return
    const pad = 8
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1280) : 1280
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800
    const rect = menuRef.current?.getBoundingClientRect?.()
    const w = rect?.width || 168
    const ht = rect?.height || 76
    const left = Math.max(pad, Math.min(vw - w - pad, Math.round(menu.x)))
    const top = Math.max(pad, Math.min(vh - ht - pad, Math.round(menu.y)))
    setPos({ left, top })
  }, [open, menu?.x, menu?.y])

  const resolveLatestSrc = useCallback(async () => {
    if (typeof loadFull === 'function') {
      try {
        const full = await Promise.resolve(loadFull())
        if (typeof full === 'string' && full !== '') {
          return { url: full, owned: full.startsWith('blob:') && full !== src }
        }
      } catch { /* fall back to preview src */ }
    }
    return { url: src, owned: false }
  }, [loadFull, src])

  if (!open) return null

  const runCopy = async () => {
    onClose?.()
    const { url, owned } = await resolveLatestSrc()
    try { await copyImageSource(url) } finally { if (owned) revokeBlobUrl(url) }
  }

  const runSave = async () => {
    onClose?.()
    const { url, owned } = await resolveLatestSrc()
    try { await saveImageSource(url, filename) } finally { if (owned) revokeBlobUrl(url) }
  }

  const node = h('div', {
    ref: menuRef,
    className: 'bt-menu dsb-img-menu',
    role: 'menu',
    'aria-label': t('Image actions'),
    style: { position: 'fixed', left: `${pos.left}px`, top: `${pos.top}px`, zIndex: LAYER.LIGHTBOX + 20 },
    onClick: event => event.stopPropagation(),
  },
  h('button', {
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-img-action': 'copy',
    onClick: () => { void runCopy() },
  }, h(CopyIcon), h('span', null, t('Copy image'))),
  h('button', {
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-img-action': 'save',
    onClick: () => { void runSave() },
  }, h(DownloadIcon), h('span', null, t('Save image as…'))))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

/**
 * Full-screen image viewer portaled to `document.body`, dismissed via Esc, backdrop click, or close button.
 * Supports Copy Image (native Electron or canvas PNG fallback), Save As for every image, and right-click menu.
 * Any full-size `blob:` URL returned by `loadFull` is owned by the lightbox and revoked on close or unmount.
 */
export function ImageLightbox({ open, src, loadFull, alt, caption, downloadName, onClose }) {
  const [fullSrc, setFullSrc] = useState(null)
  const [copyState, setCopyState] = useState('idle')
  const [ctxMenu, setCtxMenu] = useState(null)
  const ownedFullUrlRef = useRef(null)
  const copyTimerRef = useRef(0)
  const closeBtn = useRef(null)
  const returnFocus = useRef(null)

  const releaseOwnedFullUrl = useCallback(() => {
    const owned = ownedFullUrlRef.current
    if (owned !== null) {
      ownedFullUrlRef.current = null
      revokeBlobUrl(owned)
    }
  }, [])

  useEscape(() => onClose?.(), open && !ctxMenu, { priority: ESCAPE_PRIORITY.LIGHTBOX })
  useCloseLayer(() => onClose?.(), open, { priority: ESCAPE_PRIORITY.LIGHTBOX })

  useEffect(() => {
    if (open) {
      returnFocus.current = typeof document !== 'undefined' ? document.activeElement : null
      closeBtn.current?.focus?.()
      return undefined
    }
    releaseOwnedFullUrl()
    setFullSrc(null)
    setCopyState('idle')
    setCtxMenu(null)
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = 0
    }
    const prev = returnFocus.current
    returnFocus.current = null
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (prev && prev.isConnected !== false && typeof prev.focus === 'function'
      && (!active || active === document.body || active === document.documentElement)) {
      prev.focus()
    }
    return undefined
  }, [open, releaseOwnedFullUrl])

  useEffect(() => () => {
    releaseOwnedFullUrl()
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [releaseOwnedFullUrl])

  const loadFullRef = useRef(loadFull)
  loadFullRef.current = loadFull
  const srcRef = useRef(src)
  srcRef.current = src

  useEffect(() => {
    if (!open || typeof loadFullRef.current !== 'function') return undefined
    let alive = true
    void Promise.resolve(loadFullRef.current())
      .then((next) => {
        if (typeof next !== 'string' || next === '') return
        if (!alive) {
          if (next !== srcRef.current) revokeBlobUrl(next)
          return
        }
        if (ownedFullUrlRef.current !== null && ownedFullUrlRef.current !== next) {
          revokeBlobUrl(ownedFullUrlRef.current)
        }
        ownedFullUrlRef.current = next.startsWith('blob:') && next !== srcRef.current ? next : null
        setFullSrc(next)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [open])

  if (!open) return null
  const shown = fullSrc || src
  if (!shown) return null

  const label = alt || t('Image')
  const saveName = defaultImageFilename(shown, alt, downloadName)
  const copyLabel = copyState === 'copied'
    ? t('Copied')
    : copyState === 'error'
      ? t('Copy failed')
      : t('Copy image')

  const handleCopy = async () => {
    const ok = await copyImageSource(shown)
    setCopyState(ok ? 'copied' : 'error')
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => { copyTimerRef.current = 0; setCopyState('idle') }, ok ? 1200 : 1800)
  }

  const handleSave = (event) => {
    if (typeof window !== 'undefined' && typeof window.dsBotApp?.saveImage === 'function') {
      event.preventDefault()
      void saveImageSource(shown, saveName)
    }
  }

  const node = h(Dialog, {
    variant: 'lightbox',
    portal: true,
    registerEscape: false,
    label,
    onClose: () => onClose?.(),
    className: 'dsb-lightbox',
  },
  h('button', {
    ref: closeBtn,
    type: 'button',
    className: 'dsb-lightbox-close',
    'aria-label': t('Close'),
    title: t('Close'),
    onClick: () => onClose?.(),
  }, h(CloseIcon)),
  h('a', {
    className: 'dsb-lightbox-save',
    href: shown,
    download: saveName,
    onClick: handleSave,
  }, h(DownloadIcon), h('span', null, t('Save'))),
  h('button', {
    type: 'button',
    className: 'dsb-lightbox-copy',
    'data-copy-state': copyState,
    'aria-label': copyLabel,
    title: copyLabel,
    onClick: () => { void handleCopy() },
  }, copyState === 'copied' ? h(CheckIcon) : h(CopyIcon), h('span', null, copyLabel)),
  h('figure', { className: 'dsb-lightbox-fig' },
    h('img', {
      className: 'dsb-lightbox-img',
      src: shown,
      alt: label,
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setCtxMenu({ x: event.clientX, y: event.clientY })
      },
    }),
    caption ? h('figcaption', { className: 'dsb-lightbox-cap' }, caption) : null),
  h(ImageContextMenu, {
    menu: ctxMenu,
    src: shown,
    filename: saveName,
    onClose: () => setCtxMenu(null),
  }))

  return node
}

export function imageMetaLabel(attachment) {
  if (!attachment || typeof attachment !== 'object') return ''
  const orig = attachment.originalDimensions
  const w = orig?.width ?? attachment.width
  const hgt = orig?.height ?? attachment.height
  const dims = Number.isFinite(w) && Number.isFinite(hgt) && w > 0 && hgt > 0 ? `${w}×${hgt}` : ''
  const size = Number.isFinite(attachment.bytes) && attachment.bytes > 0 ? fileSizeText(attachment.bytes) : ''
  return [dims, size].filter(Boolean).join(' · ')
}

/**
 * Loads and displays a tool-result image attachment as a clickable thumbnail that opens `ImageLightbox`.
 */
export function ToolImageThumb({
  attachment,
  loadImage,
  fallbackLoader,
  alt,
  label,
  compact = false,
  showMeta = true,
  sessionId = '',
}) {
  const attachmentId = attachment?.attachmentId
  const direct = typeof attachment?.previewUrl === 'string' && attachment.previewUrl !== '' ? attachment.previewUrl : null
  const [srcState, setSrcState] = useState(() => ({ id: attachmentId, url: direct }))
  const [state, setState] = useState(direct ? 'ready' : (attachmentId ? 'loading' : 'empty'))
  const [decodedSrc, setDecodedSrc] = useState(null)
  const [failedSrc, setFailedSrc] = useState(null)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const imgRef = useRef(null)
  const dimKey = attachmentId ? `tool-img:${sessionId || ''}:${attachmentId}` : null
  const src = direct ?? (srcState.id === attachmentId ? srcState.url : null)

  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    if (img.complete && img.naturalWidth > 0) {
      if (dimKey) imageSizeCache.set(dimKey, img.naturalWidth, img.naturalHeight)
      setDecodedSrc(src)
    }
  }, [src, dimKey])

  useEffect(() => {
    if (direct) {
      setSrcState(prev => (prev.id === attachmentId && prev.url === direct ? prev : { id: attachmentId, url: direct }))
      setState('ready')
      return undefined
    }
    if (!attachmentId) {
      setSrcState(prev => (prev.id === attachmentId && prev.url === null ? prev : { id: attachmentId, url: null }))
      setState('empty')
      return undefined
    }
    let alive = true
    let releasePreview = () => {}
    setState('loading')
    const run = async () => {
      let resolved = null
      if (typeof loadImage === 'function') {
        try {
          const value = await loadImage(attachmentId, { preview: true })
          if (typeof value === 'string' && value !== '') resolved = value
        } catch { /* fall through to optional fallback loader */ }
      }
      if (!resolved && typeof fallbackLoader === 'function') {
        try {
          const value = await fallbackLoader(attachmentId)
          if (typeof value === 'string' && value !== '') resolved = value
        } catch { /* unavailable */ }
      }
      if (!alive) return
      if (resolved) {
        releasePreview = previewImageCache.acquireUrl(resolved)
        setSrcState({ id: attachmentId, url: resolved })
        setState('ready')
      } else {
        setSrcState({ id: attachmentId, url: null })
        setState('error')
      }
    }
    void run()
    return () => { alive = false; releasePreview() }
  }, [direct, attachmentId, loadImage, fallbackLoader])

  const loadFull = useCallback(() => {
    if (!attachmentId || typeof loadImage !== 'function') return Promise.resolve(null)
    return loadImage(attachmentId, { preview: false })
  }, [attachmentId, loadImage])

  const meta = imageMetaLabel(attachment)
  const caption = [label || attachment?.name || alt, meta].filter(Boolean).join(' · ')
  const title = alt || label || attachment?.name || t('Image')
  const downloadName = defaultImageFilename(src, title, attachment?.name)

  if (state === 'loading') {
    return h('div', {
      className: compact ? 'dsb-timg-placeholder is-compact' : 'dsb-timg-placeholder',
      role: 'status',
      'aria-label': t('Loading image…'),
      'data-bt-img-pending': '',
    },
    h('span', { className: 'dsb-timg-ph-ico', 'aria-hidden': true }, h(ImageIcon)),
    h('span', { className: 'dsb-timg-ph-text' }, t('Loading image…')))
  }

  if (!src) {
    return h('div', { className: compact ? 'dsb-timg-placeholder is-compact' : 'dsb-timg-placeholder' },
      h('span', { className: 'dsb-timg-ph-ico', 'aria-hidden': true }, h(ImageIcon)),
      h('span', { className: 'dsb-timg-ph-text' }, label || t('Image unavailable')),
      showMeta && meta ? h('span', { className: 'dsb-timg-ph-meta' }, meta) : null)
  }

  const savedDims = !compact && dimKey ? imageSizeCache.peek(dimKey) : null
  const imgPending = !compact && !savedDims && decodedSrc !== src && failedSrc !== src
  return h(Fragment, null,
    h('div', {
      className: compact ? 'dsb-timg-wrap is-compact' : 'dsb-timg-wrap',
      'data-bt-img-pending': imgPending ? '' : undefined,
    },
      h('button', {
        type: 'button',
        className: 'dsb-timg-btn',
        title: t('Click to enlarge'),
        'aria-label': `${title} · ${t('Click to enlarge')}`,
        onClick: () => setZoomed(true),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setCtxMenu({ x: event.clientX, y: event.clientY })
        },
      },
      h('img', {
        ref: imgRef,
        className: 'dsb-timg',
        src,
        alt: title,
        loading: isInlineImageUrl(src) ? undefined : 'lazy',
        width: savedDims?.width,
        height: savedDims?.height,
        style: reservedImageStyle(savedDims, '220px', '360px'),
        onLoad: (event) => {
          if (dimKey) imageSizeCache.set(dimKey, event?.currentTarget?.naturalWidth, event?.currentTarget?.naturalHeight)
          setDecodedSrc(src)
        },
        onError: () => {
          if (dimKey) imageSizeCache.delete(dimKey)
          setFailedSrc(src)
        },
      }),
      label ? h('span', { className: 'dsb-timg-label' }, label) : null),
      showMeta && meta && !compact ? h('div', { className: 'dsb-timg-meta' }, meta) : null),
    h(ImageContextMenu, {
      menu: ctxMenu,
      src,
      loadFull,
      filename: downloadName,
      onClose: () => setCtxMenu(null),
    }),
    h(ImageLightbox, {
      open: zoomed,
      src,
      loadFull,
      alt: title,
      caption,
      downloadName,
      onClose: () => setZoomed(false),
    }))
}
