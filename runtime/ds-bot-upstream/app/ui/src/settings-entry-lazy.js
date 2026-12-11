// Desktop-only retryable lazy entry for SettingsDialog so Settings code is never parsed
// during cold start, and any transient chunk failure recovers cleanly on retry or reopen.
import { Component, Suspense, createElement as h, useEffect } from 'react'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy, reloadWindowSafely, scheduleIdlePreload } from './retryable-lazy.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'

const LazySettingsDialog = createRetryableLazy(
  createChunkLoader(
    () => import('../../../ds-bot/src/client/settings.js'),
    /\/settings(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  mod => mod.SettingsDialog,
)

class SettingsEntryBoundary extends Component {
  state = { failed: false, retryCount: 0, reloadNotice: null }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error) {
    console.error('ds-bot: settings dialog failed to load', error)
    noteClientError('settings-entry', error)
    LazySettingsDialog.reset()
  }

  componentDidMount() {
    this.syncEscapeListener()
  }

  componentDidUpdate(_prevProps, prevState) {
    if (prevState.failed !== this.state.failed) this.syncEscapeListener()
  }

  componentWillUnmount() {
    this.removeEscapeListener()
  }

  onKeyDown = (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      this.props.onClose?.()
    }
  }

  syncEscapeListener() {
    if (this.state.failed) globalThis.addEventListener?.('keydown', this.onKeyDown)
    else this.removeEscapeListener()
  }

  removeEscapeListener() {
    globalThis.removeEventListener?.('keydown', this.onKeyDown)
  }

  retry() {
    this.setState(prev => ({ failed: false, retryCount: prev.retryCount + 1, reloadNotice: null }))
  }

  reload() {
    if (typeof this.props.onReload === 'function') {
      this.props.onReload()
      return
    }
    reloadWindowSafely({
      onBlocked: (reason) => { this.setState({ reloadNotice: reason }) },
    })
  }

  render() {
    if (!this.state.failed) return this.props.children
    const close = () => { this.props.onClose?.() }
    const needsReload = this.state.retryCount >= 1
    return h(Dialog, {
      variant: 'console',
      size: 'xl',
      registerEscape: false,
      label: t('Settings'),
      onClose: close,
      className: 'bt-settings',
    },
        h('div', { className: 'dsb-slot-error', role: 'alert', style: { margin: 'auto' } },
          h('span', null, this.state.reloadNotice ?? t('This view could not be shown.')),
          needsReload
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => this.reload() }, t('Reload window'))
            : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => this.retry() }, t('Retry')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Close'))))
  }
}

let overviewPreloadDone = false

export function preloadSettingsDialog() {
  LazySettingsDialog.preload?.()
  // Warm the default Overview page in parallel so opening Settings skips the
  // 2-step serial waterfall (settings.js -> settings-overview.js + providers-page.js).
  if (!overviewPreloadDone) {
    import('./settings-pages-lazy.js')
      .then((mod) => {
        if (mod.OverviewPage?.isLoaded?.()) {
          overviewPreloadDone = true
          return null
        }
        return mod.OverviewPage?.preload?.()?.then((picked) => {
          if (picked) overviewPreloadDone = true
        })
      })
      .catch(() => {})
  }
}

export function SettingsDialog(props) {
  useEffect(() => scheduleIdlePreload(() => {
    import('./settings-pages-lazy.js')
      .then((mod) => {
        mod.OverviewPage?.preload?.()
        mod.SettingsPalette?.preload?.()
        mod.AppearancePage?.preload?.()
        mod.BotModelsPage?.preload?.()
        mod.ProvidersPage?.preload?.()
        mod.ShortcutsPage?.preload?.()
        // One level into Team: a Bot's or a group's page, and New Bot.
        mod.BotSettingsForm?.preload?.()
        mod.GroupSettingsForm?.preload?.()
        mod.CreateBot?.preload?.()
      })
      .catch(() => {})
  }, 120, 400), [])
  return h(SettingsEntryBoundary, { onClose: props.actions?.closeSettings },
    h(Suspense, { fallback: null }, h(LazySettingsDialog, props)))
}

SettingsDialog.preload = preloadSettingsDialog
SettingsDialog.isLoaded = () => LazySettingsDialog.isLoaded?.() === true && overviewPreloadDone
SettingsDialog.reset = () => { LazySettingsDialog.reset() }
