// Desktop-only lazy wrapper for composer-rails.js: skips chunk download on empty
// Bot-mode cold start and only loads quote, attachment, or Classic "+" UI on demand.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadRails = createChunkLoader(
  () => import('../composer-rails.js'),
  /\/composer-rails(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyComposerQuotes = createRetryableLazy(loadRails, m => m.ComposerQuotes)
const LazyComposerAttachments = createRetryableLazy(loadRails, m => m.ComposerAttachments)
const LazyAgentComposerPlus = createRetryableLazy(loadRails, m => m.AgentComposerPlus)

export function ComposerQuotes(props) {
  if (!props?.items || props.items.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyComposerQuotes, props))
}

export function ComposerAttachments(props) {
  if (!props?.items || props.items.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyComposerAttachments, props))
}

export function AgentComposerPlus(props) {
  return h(Suspense, { fallback: null }, h(LazyAgentComposerPlus, props))
}
