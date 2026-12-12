// Tool call presentation for the desktop window's own interface:
// dispatches every atomic call (and nested PTC sub-call) through the DSH-compatible
// `tool.call.toolview` slot keyed by wire tool name, falling back to `GenericToolCard`
// (name, summary, status, arguments, and foldable result).
import { createElement as h, useCallback, useMemo, useState } from 'react'
import { InlineToolApprovals } from '../../../ds-bot/src/client/approval-card.js'
import { matchCallApprovals } from '../../../ds-bot/src/client/approval-match.js'
import { writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { elapsedLabel } from '../../../ds-bot/src/client/text.js'
import { DeepViewCode, DeepViewRow, clipLongText } from '../../../ds-bot/src/client/ui/deep-view.js'
import { clipAnsiSpans, hasAnsiSequence, parseAnsiSpans, renderAnsiSpans } from './ansi.js'
import { CardErrorBoundary } from './error-boundary.js'
import { SlotOutlet, TOOL_VIEW_SLOT, slots as defaultSlots } from './slots.js'

export { clipLongText }

const SUMMARY_KEYS = ['description', 'file_path', 'path', 'command', 'cmd', 'query', 'pattern', 'url', 'to', 'bot', 'group', 'name', 'title']
const SUMMARY_MAX = 96
const FOLD_LINES = 12
const FOLD_CHARS = 1200

const NOOP_OPEN_FILE = Object.assign(() => {}, { noop: true })
const NOOP_LOAD_IMAGE = () => Promise.resolve(undefined)

export const isInteractiveOpenFile = fn => typeof fn === 'function' && fn.noop !== true

function compactLine(value) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > SUMMARY_MAX ? `${flat.slice(0, SUMMARY_MAX - 1)}…` : flat
}

export function argSummary(args) {
  if (!args) return ''
  for (const key of SUMMARY_KEYS) {
    const value = args.textPrefix?.(key, SUMMARY_MAX + 1) ?? args.text?.(key)
    if (typeof value === 'string' && value.trim() !== '') return compactLine(value)
  }
  const keys = typeof args.keys === 'function' ? args.keys() : []
  for (const key of keys) {
    const value = args.textPrefix?.(key, SUMMARY_MAX + 1) ?? args.text?.(key)
    if (typeof value === 'string' && value.trim() !== '') return compactLine(value)
  }
  return ''
}

export function formatArgs(block) {
  const raw = block?.call?.argsRaw ?? block?.argsRaw ?? ''
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const trimmed = raw.trim()
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      if (!Array.isArray(parsed) && Object.keys(parsed).length === 0) return ''
      return JSON.stringify(parsed, null, 2)
    }
  } catch { /* streaming or malformed JSON: show raw text */ }
  return trimmed === '{}' ? '' : trimmed
}

export function formatResult(block) {
  const parts = []
  for (const item of Array.isArray(block?.content) ? block.content : []) {
    if (item?.type === 'text' && typeof item.text === 'string' && item.text !== '') {
      parts.push(item.text)
    } else if (item?.type === 'image') {
      parts.push(`[image${item.attachment?.name ? `: ${item.attachment.name}` : ''}]`)
    } else if (item?.type === 'file') {
      parts.push(`[file${item.attachment?.name ? `: ${item.attachment.name}` : ''}]`)
    } else if (item !== null && item !== undefined) {
      try { parts.push(JSON.stringify(item, null, 2)) } catch { parts.push(String(item)) }
    }
  }
  return parts.join('\n')
}

function renderAnsiCode(text, { expanded, foldLines, foldChars }) {
  if (!hasAnsiSequence(text)) return null
  const parsed = parseAnsiSpans(text)
  const clipped = clipAnsiSpans(parsed, foldLines, foldChars)
  return {
    folded: clipped.folded,
    lines: clipped.lines,
    plain: clipped.plain,
    content: renderAnsiSpans(expanded || !clipped.folded ? parsed : clipped.shown),
  }
}

export function CodeSection({ label, text, error = false, ansi = false }) {
  return h(DeepViewCode, {
    label,
    text,
    error,
    ansi,
    foldLines: FOLD_LINES,
    foldChars: FOLD_CHARS,
    onCopy: writeClipboard,
    renderAnsi: ansi ? renderAnsiCode : null,
  })
}

export function formatToolDuration(block, phase) {
  const durationMs = phase === 'result' && Number.isFinite(block?.time) && Number.isFinite(block?.callTime)
    ? block.time - block.callTime
    : undefined
  return Number.isFinite(durationMs) && durationMs >= 1000 ? elapsedLabel(durationMs) : ''
}

// Stable disclosure hook matching DSH's `UseDisclosure` contract (accepting an optional initial state).
function useToolDisclosure(initial = false) {
  const [expanded, setExpanded] = useState(initial)
  const toggle = useCallback(() => setExpanded(value => !value), [])
  return useMemo(() => ({ expanded, setExpanded, toggle }), [expanded, toggle])
}

export function GenericToolCard({ callId, toolName, phase, block, useDisclosure }) {
  const disclosure = useDisclosure()
  const isError = phase === 'result' && block?.isError === true
  const summary = useMemo(() => argSummary(block?.args), [block?.args])
  const argsText = useMemo(() => formatArgs(block), [block])
  const resultText = useMemo(() => (phase === 'result' ? formatResult(block) : ''), [phase, block])
  const errorLine = useMemo(() => {
    if (!isError) return ''
    const bits = [block?.error?.code, block?.error?.reason].filter(Boolean)
    return bits.join(' · ')
  }, [isError, block?.error])
  const hasBody = argsText !== '' || resultText !== '' || errorLine !== ''
  const title = toolName || (callId ? `${t('Tool call')} · ${callId}` : t('Tool call'))
  const duration = formatToolDuration(block, phase)

  return h(DeepViewRow, {
    label: title,
    summary: summary || null,
    phase,
    isError,
    duration: duration || null,
    hasBody,
    expanded: disclosure.expanded,
    onToggle: hasBody ? disclosure.toggle : null,
  },
  argsText !== '' ? h(CodeSection, { label: t('Arguments'), text: argsText }) : null,
  errorLine !== '' ? h('div', { className: 'dsb-tool-errline', role: 'status' }, errorLine) : null,
  resultText !== '' ? h(CodeSection, { label: isError ? t('Error') : t('Result'), text: resultText, error: isError }) : null)
}

function phaseOf(block, fallback) {
  if (block?.kind === 'tool-result') return 'result'
  if (block?.phase === 'preparing' || block?.phase === 'start' || block?.phase === 'result') return block.phase
  return fallback ?? 'start'
}

function ToolCardFallbackView({ render }) {
  return render()
}

function normalizeAutoReviewReason(block) {
  const candidates = [
    block?.error?.reason,
    block?.error?.message,
    formatResult(block),
  ]
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    let text = raw.trim()
    if (text === '') continue
    if (text.startsWith('{') && text.endsWith('}')) {
      try {
        const parsed = JSON.parse(text)
        const inner = parsed?.reason ?? parsed?.message ?? parsed?.error?.reason ?? parsed?.error?.message
        if (typeof inner === 'string' && inner.trim() !== '') text = inner.trim()
      } catch { /* keep text */ }
    }
    text = text
      .replace(/^Error:\s*/i, '')
      .replace(/^AUTO_REVIEW_DENIED\s*(?:[:·—-]\s*)?/i, '')
      .trim()
    if (text !== '') return text
  }
  return ''
}

export function AutoReviewDeniedCard({ callId, toolName, phase, block, useDisclosure }) {
  const reason = useMemo(() => normalizeAutoReviewReason(block), [block])
  const disclosure = useDisclosure(reason !== '')
  const summary = useMemo(() => argSummary(block?.args), [block?.args])
  const title = toolName || (callId ? `${t('Tool call')} · ${callId}` : t('Tool call'))
  const duration = formatToolDuration(block, phase)
  const hasBody = reason !== ''

  return h(DeepViewRow, {
    label: title,
    summary: summary || null,
    phase,
    isError: true,
    duration: duration || null,
    badges: h('span', { className: 'dsb-tool-pill', 'data-tone': 'danger' }, t('Auto review rejected')),
    hasBody,
    expanded: disclosure.expanded,
    onToggle: hasBody ? disclosure.toggle : null,
    dataAttrs: { 'data-auto-review-denied': '' },
  },
  h('div', { className: 'dsb-tool-errline', role: 'status' }, reason))
}

function ToolCallBranch({
  block, turn, cwd, openFile, loadImage, registry, fallback,
  sessionId, botId, roster, actions, feed, readOnly, hooks, subagentCatalog, onOpenSubagent,
}) {
  const callId = block?.callId ?? ''
  const toolName = block?.name || block?.call?.name || ''
  const phase = phaseOf(block)
  const effectiveTurn = typeof block?.turn === 'number' ? block.turn : turn
  const matchedApprovalsKey = hooks?.useWork?.((work) => {
    if (phase === 'result') return ''
    const matched = matchCallApprovals(work?.approvals, { sessionId, botId, callId, turn: effectiveTurn })
    return matched.length > 0 ? JSON.stringify(matched) : ''
  }) ?? ''
  const matchedApprovals = useMemo(
    () => (matchedApprovalsKey ? JSON.parse(matchedApprovalsKey) : []),
    [matchedApprovalsKey],
  )
  const ownerProps = {
    useDisclosure: useToolDisclosure,
    callId,
    toolName,
    cwd,
    openFile: openFile ?? NOOP_OPEN_FILE,
    loadImage: loadImage ?? NOOP_LOAD_IMAGE,
    phase,
    block,
    sessionId,
    botId,
    roster,
    actions,
    feed,
    readOnly: Boolean(readOnly),
    hooks,
    subagentCatalog,
    onOpenSubagent,
  }
  const subCalls = Array.isArray(block?.subCalls) ? block.subCalls : []
  const autoReviewDenied = phase === 'result' && block?.error?.code === 'AUTO_REVIEW_DENIED'
  const renderFallback = () => (typeof fallback === 'function' ? fallback(ownerProps) : h(GenericToolCard, ownerProps))
  // Intercept AUTO_REVIEW_DENIED across all tool types so rejected calls display a concise
  // localized badge and single normalized reason instead of dumping raw args/error JSON.
  // Orphan tool/result with no toolName bypasses slot lookup so it never matches an unkeyed slot,
  // while still isolating render errors to this card alone.
  const card = autoReviewDenied
    ? h(CardErrorBoundary, {
      name: 'tool-card',
      resetKey: `${callId}:${phase}`,
      actions,
    }, h(AutoReviewDeniedCard, ownerProps))
    : toolName === ''
    ? h(CardErrorBoundary, {
      name: 'tool-card',
      resetKey: `${callId}:${phase}`,
      actions,
    }, h(ToolCardFallbackView, { render: renderFallback }))
    : h(SlotOutlet, {
      registry,
      name: TOOL_VIEW_SLOT,
      slotKey: toolName,
      resetKey: `${callId}:${phase}`,
      props: ownerProps,
      fallback: renderFallback,
    })
  const inlineApprovalNode = matchedApprovals.length > 0
    ? h(CardErrorBoundary, {
      name: 'tool-approval-inline',
      resetKey: `${sessionId ?? ''}:${callId}:${matchedApprovals.map(entry => entry.id).join(',')}`,
      actions,
    }, h(InlineToolApprovals, {
      approvals: matchedApprovals,
      sessionId,
      botName: botId ? (roster?.byId?.[botId]?.name ?? roster?.byId?.[sessionId]?.name ?? '') : '',
      actions,
      readOnly: Boolean(readOnly),
    }))
    : null
  const anchor = {
    className: subCalls.length > 0 ? 'dsb-tool-tree' : 'dsb-tool-wrap',
    'data-bt-anchor-key': callId ? `call:${callId}` : undefined,
    'data-bt-call-id': callId || undefined,
  }
  if (subCalls.length === 0) return h('div', anchor, card, inlineApprovalNode)
  return h('div', anchor,
    card,
    inlineApprovalNode,
    h('div', { className: 'dsb-tool-children' },
      subCalls.map((child, index) => h(ToolCallBranch, {
        key: child?.callId ? `call:${child.callId}` : `sub:${index}`,
        block: child,
        turn: effectiveTurn,
        cwd,
        openFile,
        loadImage,
        registry,
        fallback,
        sessionId,
        botId,
        roster,
        actions,
        feed,
        readOnly,
        hooks,
        subagentCatalog,
        onOpenSubagent,
      }))))
}

/**
 * Renders one tool call entry (or raw ToolCallBlock) and any nested PTC sub-calls,
 * dispatching each atomic call through `tool.call.toolview` before falling back to `GenericToolCard`.
 */
export function ToolCallCard({
  entry, block, turn, cwd, openFile, loadImage, registry = defaultSlots, fallback,
  sessionId, botId, roster, actions, feed, readOnly, hooks, subagentCatalog, onOpenSubagent,
}) {
  const target = block ?? entry?.block
  if (!target) return null
  return h(ToolCallBranch, {
    block: target, turn: turn ?? entry?.turn, cwd, openFile, loadImage, registry, fallback,
    sessionId, botId, roster, actions, feed, readOnly, hooks, subagentCatalog, onOpenSubagent,
  })
}
