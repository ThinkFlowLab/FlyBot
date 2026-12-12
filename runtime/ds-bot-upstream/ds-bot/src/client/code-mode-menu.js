import { createElement as h, Fragment } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon } from './icons.js'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { t } from './i18n.js'

const VALID_MODES = new Set(['off', 'hybrid', 'script', 'code-only'])

export const CODE_MODE_OPTIONS = Object.freeze([
  Object.freeze({ id: null, label: 'Default', desc: 'Follow the profile setting (off unless enabled).' }),
  Object.freeze({ id: 'off', label: 'Off', desc: 'Call each tool directly.' }),
  Object.freeze({ id: 'hybrid', label: 'Hybrid', desc: 'Direct tools plus run_code; MCP tools run inside scripts.' }),
  Object.freeze({ id: 'script', label: 'Script', desc: 'Orchestrate tools via run_code; interactive tools stay direct.' }),
  Object.freeze({ id: 'code-only', label: 'Code only', desc: 'Run all visible tools inside run_code.' }),
])

const normalizeCodeMode = value => (VALID_MODES.has(value) ? value : null)

const optionOf = (value) => {
  const id = normalizeCodeMode(value)
  return CODE_MODE_OPTIONS.find(entry => entry.id === id) ?? CODE_MODE_OPTIONS[0]
}

export function codeModeHint(value) {
  return t(optionOf(value).desc)
}

function optionRow(option, current, pick) {
  const label = t(option.label)
  const desc = t(option.desc)
  return h('button', {
    key: option.id ?? 'default',
    type: 'button',
    role: 'menuitemradio',
    'aria-checked': option.id === current,
    className: 'bt-preset-item',
    title: desc,
    onClick: () => pick(option.id),
  },
  h('span', { className: 'bt-preset-copy' },
    h('span', { className: 'bt-preset-name' }, label),
    h('span', { className: 'bt-preset-desc' }, desc)),
  h('span', { className: 'bt-model-tick', 'aria-hidden': true }, option.id === current ? h(CheckIcon) : null))
}

// Per-Bot code mode selector: follows the profile default or sets an explicit mode
// ('off', 'hybrid', 'script', 'code-only') that applies immediately on live sessions.
export function CodeModeMenu({ value, onPick, disabled = false }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu()
  const current = normalizeCodeMode(value)
  const active = optionOf(current)
  const toggle = () => {
    if (isOpen) close()
    else open()
  }
  const pick = (id) => {
    close()
    const next = normalizeCodeMode(id)
    if (next !== current) onPick(next)
  }
  const node = h('div', {
    ref: menu,
    className: `bt-menu bt-model-menu bt-preset-menu${shownPlace?.bottom !== undefined ? ' bt-menu-up' : ''}`,
    role: 'menu',
    'aria-label': t('Code mode'),
    style: shownPlace,
    'data-leaving': leaving || undefined,
  }, h('div', { className: 'bt-model-scroll' }, CODE_MODE_OPTIONS.map(option => optionRow(option, current, pick))))
  return h(Fragment, null,
    h('button', {
      ref: button,
      type: 'button',
      className: 'bt-model-trigger bt-preset-trigger',
      'aria-haspopup': 'menu',
      'aria-expanded': isOpen,
      'aria-label': t('Code mode: {mode}', { mode: t(active.label) }),
      onClick: toggle,
      disabled,
    },
    h('span', { className: 'bt-model-copy' },
      h('span', { className: 'bt-model-name' }, t(active.label))),
    h(Caret)),
    // The menu lives in the document, so it is not cut off by the panel it opens from.
    shownPlace ? createPortal(node, document.body) : null)
}
