import { createContext, createElement as h, Fragment, useContext, useEffect, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ImageLightbox } from './image-lightbox.js'

export const MarkdownImageSession = createContext(null)

export function isLocalMarkdownImage(src) {
  let path = src?.trim().split(/[?#]/, 1)[0]
  if (!path || /^[/\\]{2}/.test(path)) return false
  try { path = decodeURIComponent(path) } catch { /* keep raw if malformed % */ }
  return /^(?:file:\/\/|[a-z]:[/\\])/i.test(path) || !/^[a-z][a-z\d+.-]*:/i.test(path)
}

// A reply image opens the shared lightbox on click, like images the model returns.
// Inside a link the link keeps the click, so the image stays plain.
function ZoomableImage({ src, alt, inLink = false, onError, ...props }) {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [src])
  const fail = (event) => { setFailed(true); onError?.(event) }
  if (!src || inLink || failed) return h('img', { ...props, alt, onError, src: src || undefined })
  return h(Fragment, null,
    // The image's alt names the button; a bare image gets a generic label.
    h('button', {
      type: 'button',
      className: 'dsb-md-img-btn',
      'aria-label': alt ? undefined : t('Image'),
      onClick: () => setOpen(true),
    }, h('img', { ...props, alt, src, onError: fail })),
    h(ImageLightbox, { open, src, alt: alt || t('Image'), onClose: () => setOpen(false) }))
}

function WorkspaceImage({ sessionId, path, ...props }) {
  const [src, setSrc] = useState(undefined)
  useEffect(() => {
    const controller = new AbortController()
    void call('markdown-image', { sessionId, path }, controller.signal).then(result => {
      const { mime, bytes } = result ?? {}
      if (!controller.signal.aborted && /^image\/[a-z\d.+-]+$/i.test(mime) && typeof bytes === 'string' && bytes !== '') {
        setSrc(`data:${mime};base64,${bytes}`)
      }
    }).catch(() => {})
    return () => controller.abort()
  }, [sessionId, path])
  return h(ZoomableImage, { ...props, src })
}

export function MarkdownImage({ node: _node, src, ...props }) {
  const sessionId = useContext(MarkdownImageSession)
  return sessionId && isLocalMarkdownImage(src)
    ? h(WorkspaceImage, { key: JSON.stringify([sessionId, src]), sessionId, path: src, ...props })
    : h(ZoomableImage, { ...props, src })
}
