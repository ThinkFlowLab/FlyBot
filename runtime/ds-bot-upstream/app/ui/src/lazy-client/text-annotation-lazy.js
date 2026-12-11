// Desktop-only lazy wrapper for text-annotation.js: keeps pure quote formatting helpers
// synchronous while loading TextSelectionAction only when the user selects message text.
import { createElement as h, Fragment, Suspense, useEffect, useLayoutEffect, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const quoteMarkdown = text => text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')
const annotatedMessage = (text, annotation) => [quoteMarkdown(text), annotation.trim()].filter(Boolean).join('\n\n')

export function composeQuotedMessage(quotes, text = '') {
  const parts = []
  for (const item of Array.isArray(quotes) ? quotes : []) {
    const excerpt = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (excerpt === '') continue
    const note = typeof item?.note === 'string' ? item.note : ''
    parts.push(annotatedMessage(excerpt, note))
  }
  const body = typeof text === 'string' ? text.trim() : ''
  if (body !== '') parts.push(body)
  return parts.join('\n\n')
}

export function quotePreviewText(text, maxChars = 72) {
  const compact = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

let loadFailed = false
const baseLoadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/text-annotation.js'),
  /\/text-annotation(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadMod = (attempt = 0) => Promise.resolve()
  .then(() => baseLoadMod(attempt))
  .then(
    (mod) => { loadFailed = false; return mod },
    (err) => { loadFailed = true; throw err },
  )
const LazyTextSelectionAction = createRetryableLazy(loadMod, m => m.TextSelectionAction)

function ReadyProbe({ onReady }) {
  useLayoutEffect(() => { onReady?.() }, [onReady])
  return null
}

export function TextSelectionAction(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (loadFailed) {
      loadFailed = false
      LazyTextSelectionAction.reset()
    }
  }, [])
  if (loadFailed && !attemptedRef.current) {
    loadFailed = false
    LazyTextSelectionAction.reset()
  }
  attemptedRef.current = true
  const { onReady, ...rest } = props
  return h(
    Suspense,
    { fallback: null },
    h(Fragment, null, h(LazyTextSelectionAction, rest), onReady ? h(ReadyProbe, { onReady }) : null),
  )
}
TextSelectionAction.reset = () => {
  loadFailed = false
  LazyTextSelectionAction.reset()
}
