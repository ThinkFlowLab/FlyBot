import { createContext, createElement as h, Fragment, useContext, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { buildImageUrl, imageSizeCache, previewImageCache } from './image-cache.js'
import { ImageContextMenu, ImageLightbox, defaultImageFilename } from './image-lightbox.js'

export const MarkdownImageSession = createContext(null)

export function normalizeMarkdownImageContext(value) {
  if (typeof value === 'string') {
    const sessionId = value.trim()
    return sessionId ? { sessionId, botId: undefined, baseDir: undefined } : null
  }
  if (!value || typeof value !== 'object') return null
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
  if (!sessionId) return null
  const botId = typeof value.botId === 'string' && value.botId.trim() !== '' ? value.botId.trim() : undefined
  const baseDir = typeof value.baseDir === 'string' && value.baseDir.trim() !== '' ? value.baseDir.trim() : undefined
  return { sessionId, botId, baseDir }
}

export function isLocalMarkdownImage(src) {
  let path = src?.trim().split(/[?#]/, 1)[0]
  if (!path || /^[/\\]{2}/.test(path)) return false
  try { path = decodeURIComponent(path) } catch { /* keep raw if malformed % */ }
  return /^(?:file:\/\/|[a-z]:[/\\])/i.test(path) || !/^[a-z][a-z\d+.-]*:/i.test(path)
}

function isAbsoluteOrHomePath(path) {
  return /^(?:file:\/\/|\/|\\|~(?:[/\\]|$)|[a-z]:[/\\])/i.test(path)
}

// Joins a relative URI-encoded Markdown image target onto a filesystem `baseDir` by
// percent-encoding `baseDir` segments first so the host (`cleanLocalTarget`) remains
// the single authoritative decoder and special characters (`#`, `?`, `%`) in folder names survive.
export function resolveMarkdownImagePath(src, baseDir) {
  if (typeof src !== 'string') return src
  const trimmed = src.trim()
  if (!baseDir || trimmed === '') return trimmed
  const cut = trimmed.search(/[?#]/)
  const rawPath = cut === -1 ? trimmed : trimmed.slice(0, cut)
  let decoded = rawPath
  try { decoded = decodeURIComponent(rawPath) } catch { /* keep raw if malformed % */ }
  if (isAbsoluteOrHomePath(decoded)) return trimmed
  const slashBase = baseDir.replace(/\\/g, '/')
  const leadingSlash = slashBase.startsWith('/')
  const normalizedBase = slashBase.replace(/\/+$/, '')
  if (!leadingSlash && (normalizedBase === '' || normalizedBase === '.')) return trimmed
  const rawBaseSegments = normalizedBase.split('/').filter(Boolean)
  const driveRoot = !leadingSlash && /^[a-z]:$/i.test(rawBaseSegments[0] ?? '')
  const encodedBaseSegments = rawBaseSegments.map((seg, idx) => (driveRoot && idx === 0 ? seg : encodeURIComponent(seg)))
  const rawRelSegments = rawPath.replace(/\\/g, '/').split('/')
  const parts = []
  for (const segment of [...encodedBaseSegments, ...rawRelSegments]) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      const floor = driveRoot ? 1 : 0
      if (parts.length > floor && parts.at(-1) !== '..') {
        parts.pop()
      } else if (!leadingSlash && !driveRoot) {
        parts.push('..')
      }
    } else {
      parts.push(segment)
    }
  }
  const result = `${leadingSlash ? '/' : ''}${parts.join('/')}`
  return result || trimmed
}

function fallbackLabel(alt, path) {
  const cleanAlt = typeof alt === 'string' ? alt.trim() : ''
  if (cleanAlt !== '') return cleanAlt
  if (typeof path === 'string' && path.trim() !== '') {
    const clean = path.trim().split(/[?#]/, 1)[0]
    let decoded = clean
    try { decoded = decodeURIComponent(clean) } catch { /* keep raw */ }
    const name = decoded.split(/[/\\]/).filter(Boolean).at(-1)
    if (name) return name
  }
  return t('Image unavailable')
}

function ImageFallback({ alt, path, loading = false, inLink = false, onRetry }) {
  const label = loading ? (typeof alt === 'string' && alt.trim() !== '' ? alt.trim() : t('Loading image…')) : fallbackLabel(alt, path)
  const canRetry = !loading && !inLink && typeof onRetry === 'function'
  return h('span', {
    className: loading ? 'dsb-md-img-fallback is-loading' : 'dsb-md-img-fallback is-error',
    title: path || label,
    'data-bt-img-pending': loading ? '' : undefined,
  },
  h('span', {
    className: 'dsb-md-img-fallback-main',
    role: loading ? 'status' : 'img',
    'aria-label': label,
  },
  h('span', { className: 'dsb-md-img-fallback-ico', 'aria-hidden': true }, h(ImageIcon)),
  h('span', { className: 'dsb-md-img-fallback-label' }, label)),
  canRetry
    ? h('button', {
      type: 'button',
      className: 'dsb-md-img-retry',
      onClick: onRetry,
    }, t('Retry'))
    : null)
}

// A reply image opens the shared lightbox on click, like images the model returns.
// Inside a link the link keeps the click, so the image stays plain.
function ZoomableImage({ src, alt, downloadName, dimKey, inLink = false, onError, onLoad, ...props }) {
  const [open, setOpen] = useState(false)
  const [failedSrc, setFailedSrc] = useState(null)
  const [loadedSrc, setLoadedSrc] = useState(null)
  const [ctxMenu, setCtxMenu] = useState(null)
  const imgRef = useRef(null)
  const sizeKey = dimKey || (typeof src === 'string' && !src.startsWith('data:') ? `md-url:${src}` : null)
  const savedDims = sizeKey ? imageSizeCache.peek(sizeKey) : null
  const failed = Boolean(src) && failedSrc === src
  const loaded = Boolean(src) && loadedSrc === src
  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    if (img.complete && img.naturalWidth > 0) {
      if (sizeKey) imageSizeCache.set(sizeKey, img.naturalWidth, img.naturalHeight)
      setLoadedSrc(src)
    }
  }, [src, sizeKey])
  const fail = (event) => {
    if (!dimKey && sizeKey) imageSizeCache.delete(sizeKey)
    setFailedSrc(src)
    onError?.(event)
  }
  const handleLoad = (event) => {
    setLoadedSrc(src)
    if (sizeKey) imageSizeCache.set(sizeKey, event?.currentTarget?.naturalWidth, event?.currentTarget?.naturalHeight)
    onLoad?.(event)
  }
  if (!src) return h('img', { ...props, alt, onError, src: undefined })
  if (failed) return h(ImageFallback, { alt, path: src, inLink })
  const saveName = defaultImageFilename(src, alt, downloadName)
  const useSavedDims = props.width == null && props.height == null
  const imgProps = {
    ...props,
    ref: imgRef,
    alt,
    src,
    width: useSavedDims ? savedDims?.width : props.width,
    height: useSavedDims ? savedDims?.height : props.height,
    'data-bt-img-pending': !loaded && !savedDims ? '' : undefined,
    onLoad: handleLoad,
    onError: fail,
  }
  const onContextMenu = (event) => {
    event.preventDefault()
    event.stopPropagation()
    setCtxMenu({ x: event.clientX, y: event.clientY })
  }
  if (inLink) {
    return h(Fragment, null,
      h('img', { ...imgProps, onContextMenu }),
      h(ImageContextMenu, { menu: ctxMenu, src, filename: saveName, onClose: () => setCtxMenu(null) }))
  }
  return h(Fragment, null,
    // The image's alt names the button; a bare image gets a generic label.
    h('button', {
      type: 'button',
      className: 'dsb-md-img-btn',
      'aria-label': alt ? undefined : t('Image'),
      onClick: () => setOpen(true),
      onContextMenu,
    }, h('img', imgProps)),
    h(ImageContextMenu, { menu: ctxMenu, src, filename: saveName, onClose: () => setCtxMenu(null) }),
    h(ImageLightbox, { open, src, alt: alt || t('Image'), downloadName: saveName, onClose: () => setOpen(false) }))
}

const ACCESS_REVOKED_CODES = new Set([
  'bot/forbidden',
  'bot/not-found',
  'bot/refused',
  'bot/invalid',
  'HTTP_403',
  'HTTP_404',
])

function isAccessRevokedError(error) {
  if (!error || error.transport === true) return false
  if (typeof error.code === 'string' && ACCESS_REVOKED_CODES.has(error.code)) return true
  return error.status === 403 || error.status === 404
}

function WorkspaceImage({ sessionId, botId, path, alt, inLink = false, ...props }) {
  const cacheKey = `md-img:${sessionId}:${botId ?? ''}:${path}`
  const [state, setState] = useState(() => {
    const cached = previewImageCache.peek(cacheKey)
    return cached ? { status: 'ready', src: cached } : { status: 'loading', src: undefined }
  })
  const [attempt, setAttempt] = useState(0)
  const effectReleaseRef = useRef(() => {})
  useEffect(() => {
    const controller = new AbortController()
    const setRelease = (fn) => {
      effectReleaseRef.current()
      effectReleaseRef.current = fn
    }
    const payload = { sessionId, path, ...(botId ? { botId } : {}) }
    const bindResult = (result, evictOnInvalid, expectedRev) => {
      const { mime, bytes, rev } = result ?? {}
      if (/^image\/[a-z\d.+-]+$/i.test(mime) && typeof bytes === 'string' && bytes !== '') {
        const prevRev = previewImageCache.peekRev(cacheKey)
        const nextRev = typeof rev === 'string' && rev !== '' ? rev : null
        const url = previewImageCache.set(cacheKey, { ...buildImageUrl(mime, bytes, { blob: false }), rev })
        // Keep cached intrinsic dimensions when revalidation returned the same revision
        // (e.g. a peer without knownRev support returning full bytes), avoiding a stuck pending box.
        if (evictOnInvalid && (!nextRev || prevRev !== nextRev)) imageSizeCache.delete(cacheKey)
        setRelease(previewImageCache.acquire(cacheKey, url))
        setState(prev => (prev.status === 'ready' && prev.src === url ? prev : { status: 'ready', src: url }))
      } else {
        const sameRev = previewImageCache.peekRev(cacheKey) === expectedRev
        if (!expectedRev || sameRev || !previewImageCache.has(cacheKey)) {
          if (evictOnInvalid) {
            if (sameRev) previewImageCache.delete(cacheKey)
            imageSizeCache.delete(cacheKey)
            setRelease(() => {})
          }
          setState({ status: 'error', src: undefined })
        }
      }
    }
    if (attempt === 0) {
      const cached = previewImageCache.get(cacheKey)
      if (cached) {
        setRelease(previewImageCache.acquire(cacheKey, cached))
        setState(prev => (prev.status === 'ready' && prev.src === cached ? prev : { status: 'ready', src: cached }))
        const knownRev = previewImageCache.peekRev(cacheKey, cached)
        if (knownRev) {
          void call('markdown-image', { ...payload, knownRev }, controller.signal).then(result => {
            if (!controller.signal.aborted && result?.unchanged !== true) bindResult(result, true, knownRev)
          }).catch((error) => {
            if (!controller.signal.aborted && isAccessRevokedError(error)) bindResult(null, true, knownRev)
          })
        }
        return () => { controller.abort(); setRelease(() => {}) }
      }
    }
    setState({ status: 'loading', src: undefined })
    void call('markdown-image', payload, controller.signal).then(result => {
      if (!controller.signal.aborted) bindResult(result, false)
    }).catch(() => {
      if (!controller.signal.aborted) setState({ status: 'error', src: undefined })
    })
    return () => { controller.abort(); setRelease(() => {}) }
  }, [cacheKey, sessionId, botId, path, attempt])

  if (state.status === 'loading') {
    return h(ImageFallback, { alt, path, loading: true, inLink })
  }
  if (state.status === 'error' || !state.src) {
    return h(ImageFallback, { alt, path, inLink, onRetry: () => setAttempt(n => n + 1) })
  }
  return h(ZoomableImage, {
    ...props,
    alt,
    downloadName: defaultImageFilename(path, alt),
    dimKey: cacheKey,
    inLink,
    src: state.src,
    onError: (event) => {
      const cur = previewImageCache.peek(cacheKey)
      if (cur === state.src || cur === null) {
        effectReleaseRef.current()
        effectReleaseRef.current = () => {}
        if (cur === state.src) previewImageCache.delete(cacheKey)
        imageSizeCache.delete(cacheKey)
      }
      props.onError?.(event)
    },
  })
}

export function MarkdownImage({ node: _node, src, ...props }) {
  const ctx = normalizeMarkdownImageContext(useContext(MarkdownImageSession))
  if (isLocalMarkdownImage(src)) {
    if (!ctx) {
      return h(ImageFallback, { alt: props.alt, path: src, inLink: props.inLink })
    }
    const resolvedPath = resolveMarkdownImagePath(src, ctx.baseDir)
    return h(WorkspaceImage, {
      key: JSON.stringify([ctx.sessionId, ctx.botId ?? '', resolvedPath]),
      sessionId: ctx.sessionId,
      botId: ctx.botId,
      path: resolvedPath,
      ...props,
    })
  }
  return h(ZoomableImage, { ...props, src })
}
