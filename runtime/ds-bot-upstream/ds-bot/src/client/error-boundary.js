import { Component as ReactComponent, Fragment, createElement as h } from 'react'
import { noteClientError } from './diagnostics.js'
import { t } from './i18n.js'
import { BlueprintCard } from './deep-view-blueprint.js'

const HAS_COMPONENT = typeof ReactComponent === 'function'
const BaseComponent = HAS_COMPONENT ? ReactComponent : class {}

// Last-resort inner guard so a secondary failure inside `BlueprintCard` itself
// (e.g. broken Markdown renderer) still renders a minimal inline notice
// instead of escalating out of the ErrorBoundary.
class SafeDeepViewHost extends BaseComponent {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error) {
    console.error('ds-bot: card error fallback DeepView failed', error)
  }

  render() {
    if (this.state?.failed) {
      return typeof this.props?.fallback === 'function' ? this.props.fallback() : null
    }
    return this.props.children
  }
}

export function renderCardErrorFallback({
  key,
  name = 'card',
  title,
  message,
  actionLabel,
  onAction,
  onRetry,
  className,
} = {}) {
  const action = typeof onAction === 'function'
    ? onAction
    : (typeof onRetry === 'function' ? onRetry : null)
  const label = actionLabel || t('Retry')
  const text = message || t('This view could not be shown.')
  const view = {
    type: 'stack',
    children: [
      { type: 'callout', tone: 'bad', text: String(text) },
      ...(action ? [{ type: 'submit', id: 'retry', label }] : []),
    ],
  }
  // Distinct class hierarchy: `.bt-q-error` = card inline error bar (ui/deep-view.js),
  // `.bt-card-error` = boundary alert container, `.bt-card-error-boundary` = fallback wrapper.
  const wrapClass = ['bt-q-inline', 'bt-card-error', 'bt-card-error-boundary', className].filter(Boolean).join(' ')
  const card = h(BlueprintCard, {
    title: title || t('View'),
    view,
    onSubmit: action ? () => action() : undefined,
  })
  const minimalFallback = () => h('div', { className: 'bt-card-error-min' },
    h('span', null, text),
    action ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: action }, label) : null)

  return h('div', {
    ...(key !== undefined ? { key } : {}),
    className: wrapClass,
    role: 'alert',
    'data-boundary': name,
  }, HAS_COMPONENT ? h(SafeDeepViewHost, { fallback: minimalFallback }, card) : card)
}

export function reportCardError(name, error, actions, componentStack = '') {
  console.error(`ds-bot: card '${name}' failed`, error, componentStack)
  try {
    noteClientError(`card:${name}`, error)
  } catch { /* diagnostics must never crash recovery */ }
  try {
    actions?.telemetryClientError?.({
      errorName: typeof error?.name === 'string' ? error.name : 'Error',
      errorCode: typeof error?.code === 'string' ? error.code : undefined,
      where: `card.${name}`,
      stack: typeof error?.stack === 'string' ? error.stack : undefined,
    })
  } catch { /* telemetry must never crash recovery */ }
}

// Lightweight per-card / per-cell ErrorBoundary for chat cards in `cells.js` and `transcript-tail.js`.
// Isolates any throwing tool/question/view card to a compact fallback with Retry
// instead of taking down the surrounding transcript or application window.
export class CellErrorBoundary extends BaseComponent {
  constructor(props) {
    super(props)
    this.state = {
      failed: false,
      resetKey: props?.resetKey,
      retryCount: 0,
    }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props, state) {
    if (!state || props?.resetKey === state.resetKey) return null
    return {
      failed: false,
      resetKey: props?.resetKey,
      retryCount: 0,
    }
  }

  componentDidCatch(error, info) {
    const name = this.props?.name || 'card'
    reportCardError(name, error, this.props?.actions, info?.componentStack ?? '')
    try {
      this.props?.onError?.(error, info)
    } catch { /* caller hook must never crash recovery */ }
  }

  retry = () => {
    this.setState(prev => ({
      failed: false,
      retryCount: (prev?.retryCount ?? 0) + 1,
    }))
  }

  render() {
    if (!this.state?.failed) {
      return (this.state?.retryCount ?? 0) > 0
        ? h(Fragment, { key: this.state.retryCount }, this.props.children)
        : this.props.children
    }
    return renderCardErrorFallback({
      name: this.props?.name || 'card',
      title: this.props?.title,
      message: this.props?.message,
      onRetry: this.retry,
    })
  }
}

export function safeRenderCard(render, { key, name = 'card', title, resetKey, actions } = {}) {
  try {
    return wrapCellBoundary(render(), { key, name, title, resetKey, actions })
  } catch (error) {
    reportCardError(name, error, actions)
    return renderCardErrorFallback({ key, name, title })
  }
}

export function wrapCellBoundary(node, { key, name, title, resetKey, actions } = {}) {
  if (node === null || node === undefined) return node
  if (!HAS_COMPONENT) return node
  return h(CellErrorBoundary, {
    ...(key !== undefined ? { key } : {}),
    name,
    title,
    resetKey,
    actions,
  }, node)
}
