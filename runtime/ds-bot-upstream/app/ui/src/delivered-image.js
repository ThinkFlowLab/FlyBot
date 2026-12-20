import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { presentedFileTarget } from '../../../ds-bot/src/client/file-target.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { fileChunks } from '../../../ds-bot/src/shared/file-chunks.js'
import { buildImageUrl, previewImageCache } from './image-cache.js'
import { ImageContextMenu, ImageLightbox, defaultImageFilename } from './image-lightbox.js'

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/
const INLINE_IMAGE_MIME_RE = /^image\/[a-z\d.+-]+$/i
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024
const IMG_RETRY_DELAYS = [400, 1200, 3000]

export function UserImageThumb({ sessionId, parent, mode, ancestors, attachment, loadImage }) {
  const name = attachment?.name || t('Image')
  const direct = attachment?.previewUrl ?? null
  const attachmentId = attachment?.attachmentId
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const cacheKey = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:p`
  const cached = !direct && sessionId && attachmentId ? previewImageCache.peek(cacheKey) : null
  const [loaded, setLoaded] = useState(cached)
  const [directFailed, setDirectFailed] = useState(false)
  const [cycle, setCycle] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const src = direct ? (directFailed ? null : direct) : loaded

  // A reused row (same domKey/key) must not keep a dead preview: a new cacheKey
  // resets to its own cached URL, and failed loads or <img> decode errors share
  // one bounded backoff budget — the host may still be inside its claim-to-commit window.
  const retryCountRef = useRef(0)
  const failedUrlRef = useRef(null)
  const freshLoadRef = useRef(false)
  const delayLoadRef = useRef(0)
  useEffect(() => {
    setLoaded(!direct && sessionId && attachmentId ? previewImageCache.peek(cacheKey) : null)
    setDirectFailed(false)
    setCycle(0)
    retryCountRef.current = 0
    failedUrlRef.current = null
    freshLoadRef.current = false
    delayLoadRef.current = 0
  }, [cacheKey, direct, sessionId, attachmentId])

  useEffect(() => {
    if (direct || !sessionId || !attachmentId || typeof loadImage !== 'function') return undefined
    let alive = true
    let timer
    let release = () => {}
    const bind = (url) => {
      release()
      release = previewImageCache.acquire(cacheKey, url)
      setLoaded(url)
    }
    const fresh = freshLoadRef.current
    freshLoadRef.current = false
    const initialDelay = delayLoadRef.current
    delayLoadRef.current = 0
    if (!fresh) {
      const hit = previewImageCache.get(cacheKey)
      if (hit && hit !== failedUrlRef.current) {
        bind(hit)
        return () => { alive = false; release() }
      }
    }
    const tryLoad = (useFresh) => {
      void loadImage(sessionId, attachmentId, { parent, mode, ancestors, preview: true, fresh: useFresh }).then((url) => {
        if (!alive) return
        if (url && url !== failedUrlRef.current) { bind(url); return }
        const n = retryCountRef.current
        if (n < IMG_RETRY_DELAYS.length) {
          retryCountRef.current = n + 1
          timer = setTimeout(() => { if (alive) tryLoad(true) }, IMG_RETRY_DELAYS[n])
        }
      })
    }
    if (initialDelay > 0) {
      timer = setTimeout(() => { if (alive) tryLoad(fresh) }, initialDelay)
    } else {
      tryLoad(fresh)
    }
    return () => { alive = false; clearTimeout(timer); release() }
  }, [direct, sessionId, parent, mode, ancestors, attachmentId, cacheKey, cycle, loadImage])

  if (!src) {
    const retryable = !direct && !!sessionId && !!attachmentId && typeof loadImage === 'function'
    return h(retryable ? 'button' : 'span', {
      ...(retryable ? {
        type: 'button',
        onClick: () => {
          retryCountRef.current = 0
          failedUrlRef.current = null
          freshLoadRef.current = true
          delayLoadRef.current = 0
          setCycle(c => c + 1)
        },
      } : {}),
      className: 'bt-ufile', title: name,
    },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(ImageIcon)),
      h('span', { className: 'bt-ufile-text' }, h('span', { className: 'bt-ufile-name' }, name)))
  }
  const loadFull = !direct && sessionId && attachmentId && typeof loadImage === 'function'
    ? () => loadImage(sessionId, attachmentId, { parent, mode, ancestors, preview: false })
    : undefined
  const downloadName = defaultImageFilename(src, name, attachment?.name)
  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'dsb-uimg-btn',
      title: name,
      'aria-label': name,
      onClick: () => setZoomed(true),
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setCtxMenu({ x: event.clientX, y: event.clientY })
      },
    }, h('img', {
      className: 'dsb-uimg', src, alt: name, loading: 'lazy',
      onError: () => {
        if (direct) { setDirectFailed(true); return }
        failedUrlRef.current = src
        setLoaded(null)
        const n = retryCountRef.current
        if (n < IMG_RETRY_DELAYS.length) {
          retryCountRef.current = n + 1
          freshLoadRef.current = true
          delayLoadRef.current = IMG_RETRY_DELAYS[n]
          setCycle(c => c + 1)
        }
      },
    })),
    h(ImageContextMenu, { menu: ctxMenu, src, loadFull, filename: downloadName, onClose: () => setCtxMenu(null) }),
    h(ImageLightbox, { open: zoomed, src, loadFull, alt: name, downloadName, onClose: () => setZoomed(false) }))
}

export function AssistantImages({ images, sessionId, parent, mode, ancestors, loadImage }) {
  const files = useMemo(() => {
    if (!Array.isArray(images) || images.length === 0) return []
    const out = []
    for (let index = 0; index < images.length; index += 1) {
      const block = images[index]
      if (block?.attachment) {
        out.push({ key: block.attachment.attachmentId ?? `asst-img:${index}`, file: block.attachment })
      } else if (
        typeof block?.data === 'string'
        && block.data !== ''
        && typeof block?.mediaType === 'string'
        && INLINE_IMAGE_MIME_RE.test(block.mediaType)
      ) {
        const previewUrl = buildImageUrl(block.mediaType, block.data, { blob: false }).url
        out.push({ key: `asst-inline:${index}:${block.name ?? ''}:${block.data.length}`, file: { name: block.name || t('Image'), previewUrl } })
      }
    }
    return out
  }, [images])
  if (files.length === 0) return null
  return h('div', { className: 'dsb-asst-images' }, files.map(({ key, file }) => h(UserImageThumb, {
    key,
    sessionId,
    parent,
    mode,
    ancestors,
    attachment: file,
    loadImage,
  })))
}

export function DeliveredImage({ card, actionUrl, name, description }) {
  const [src, setSrc] = useState(null)
  const [loadedSrc, setLoadedSrc] = useState(null)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const ref = useRef(null)

  useEffect(() => {
    const target = presentedFileTarget(actionUrl)
    if (target === null || !ref.current) return undefined
    const controller = new AbortController()
    let url
    const load = async () => {
      const parts = []
      let size = 0
      let mime
      for await (const part of fileChunks((endpoint, body) => call(endpoint, body, controller.signal), target)) {
        size += part.data.byteLength
        if (controller.signal.aborted || !IMAGE_TYPE.test(part.mime)
          || part.size > MAX_PREVIEW_BYTES || size > MAX_PREVIEW_BYTES) return
        parts.push(part.data)
        mime = part.mime
      }
      if (controller.signal.aborted || size === 0) return
      url = URL.createObjectURL(new Blob(parts, { type: mime }))
      setSrc(url)
    }
    const start = () => { void load().catch(() => {}) }
    let observer
    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        observer.disconnect()
        start()
      }, { rootMargin: '150px' })
      observer.observe(ref.current)
    } else {
      start()
    }
    return () => {
      observer?.disconnect()
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [actionUrl])

  const ready = src !== null && loadedSrc === src
  return h('div', { ref },
    src ? h(Fragment, null,
      h('button', {
        type: 'button',
        className: 'dsb-timg-btn dsb-delivered-image',
        hidden: !ready,
        title: t('Click to enlarge'),
        'aria-label': `${name} · ${t('Click to enlarge')}`,
        onClick: () => setZoomed(true),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setCtxMenu({ x: event.clientX, y: event.clientY })
        },
      }, h('img', {
        className: 'dsb-timg', src, alt: name, decoding: 'async',
        onLoad: () => setLoadedSrc(src),
        onError: () => { setSrc(null); setZoomed(false) },
      })),
      h(ImageContextMenu, { menu: ctxMenu, src, filename: name, onClose: () => setCtxMenu(null) }),
      h(ImageLightbox, { open: ready && zoomed, src, alt: name, caption: description, downloadName: name, onClose: () => setZoomed(false) })) : null,
    ready ? null : card)
}
