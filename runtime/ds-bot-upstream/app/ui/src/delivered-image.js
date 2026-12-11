import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { presentedFileTarget } from '../../../ds-bot/src/client/file-target.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { fileChunks } from '../../../ds-bot/src/shared/file-chunks.js'
import { ImageContextMenu, ImageLightbox } from './image-lightbox.js'

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024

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
