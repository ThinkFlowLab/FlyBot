// Desktop-only lazy wrapper for agent-badge.js + agent-logos.js (~21 KB inline SVG logos).
// Standard Bots have no `engine` and never download local-CLI agent logos on boot.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/agent-badge.js'),
  /\/agent-badge(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyAgentBadge = createRetryableLazy(loadMod, m => m.AgentBadge)

export function AgentBadge(props) {
  if (!props?.engine) return null
  return h(Suspense, { fallback: null }, h(LazyAgentBadge, props))
}
