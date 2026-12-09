import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon } from '../../../ds-bot/src/client/icons.js'
import { ESCAPE_PRIORITY } from '../../../ds-bot/src/client/overlay-hooks.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import {
  SHORTCUT_GROUPS,
  bindingsEqual,
  effectiveBinding,
  formatBindingCaps,
  isCommandAvailable,
  isMacPlatform,
  shortcutsForHost,
  shortcutsStore,
} from '../../../ds-bot/src/client/shortcuts-model.js'

function useShortcutOverrides(store = shortcutsStore) {
  const [overrides, setOverrides] = useState(() => store.getSnapshot())
  useEffect(() => {
    setOverrides(store.getSnapshot())
    return store.subscribe(() => setOverrides(store.getSnapshot()))
  }, [store])
  return overrides
}

const LOCALIZED_CAPS = new Set(['Mouse Back', 'Mouse Forward'])
const displayCap = cap => (LOCALIZED_CAPS.has(cap) ? t(cap) : cap)

function labelForDef(def, classic = false) {
  const key = classic && def.classicLabel ? def.classicLabel : def.label
  return def.labelVars ? t(key, def.labelVars) : t(key)
}

/**
 * Keyboard shortcuts cheatsheet modal, portaled into `document.body` and dismissed via Esc or backdrop.
 * Reads live custom bindings from `shortcutsStore` and links straight to Settings → Shortcuts.
 */
export function ShortcutsDialog({
  open,
  enterToSend = true,
  classic = false,
  hasSurface = true,
  hasBrowser = true,
  hasInbox = false,
  hasDetails = !classic,
  hasMemory = !classic,
  hasGroupSearch = !classic,
  onCustomize,
  onClose,
  store = shortcutsStore,
}) {
  const closeBtn = useRef(null)
  const overrides = useShortcutOverrides(store)

  const mac = isMacPlatform()
  const mod = mac ? '⌘' : 'Ctrl'
  const shift = mac ? '⇧' : 'Shift'

  const sections = useMemo(() => {
    const out = []
    const capabilities = { hasSurface, hasBrowser, hasInbox, hasDetails, hasMemory, hasGroupSearch }
    const desktopDefs = shortcutsForHost('desktop')
    const regularGroups = SHORTCUT_GROUPS.filter(group => group.id !== 'chats')
    for (const group of regularGroups) {
      const rows = []
      for (const def of desktopDefs) {
        if (def.group !== group.id) continue
        if (!isCommandAvailable(def, capabilities)) continue
        const binding = effectiveBinding(def.id, overrides)
        if (!binding) continue
        rows.push({
          id: def.id,
          label: labelForDef(def, classic),
          keys: formatBindingCaps(binding, mac).map(displayCap),
        })
      }
      if (group.id === 'navigation') {
        const chatDefs = desktopDefs.filter(def => def.group === 'chats')
        const allDefault = chatDefs.every(def => bindingsEqual(effectiveBinding(def.id, overrides), def.defaultBinding, mac))
        if (allDefault) {
          rows.push({
            id: 'switch-bot-range',
            label: t('Switch to conversation 1–9'),
            keys: [mod, '1–9'],
          })
        } else {
          for (const def of chatDefs) {
            const binding = effectiveBinding(def.id, overrides)
            if (!binding) continue
            rows.push({
              id: def.id,
              label: labelForDef(def, classic),
              keys: formatBindingCaps(binding, mac).map(displayCap),
            })
          }
        }
      }
      if (rows.length > 0) out.push({ id: group.id, title: t(group.label), rows })
    }
    out.push({
      id: 'fixed',
      title: t('Fixed'),
      rows: [
        ...(classic ? [] : [{ id: 'fixed:mention', keys: ['@'], label: t('Mention a Bot') }]),
        { id: 'fixed:commands', keys: ['/'], label: t('Commands') },
        { id: 'fixed:send', keys: enterToSend ? ['Enter'] : [mod, 'Enter'], label: t('Send message') },
        { id: 'fixed:newline', keys: enterToSend ? [shift, 'Enter'] : ['Enter'], label: t('New line') },
        { id: 'fixed:stop-esc', keys: ['Esc', 'Esc'], label: t('Stop generating') },
        { id: 'fixed:approval-allow', keys: ['Enter'], label: t('Allow approval (card focused)') },
        { id: 'fixed:approval-reject', keys: ['Esc'], label: t('Reject approval (card focused)') },
        { id: 'fixed:close-active', keys: [mod, 'W'], label: t('Close active tab or overlay') },
        { id: 'fixed:esc', keys: ['Esc'], label: t('Close dialog or menu') },
      ],
    })
    return out
  }, [overrides, mac, mod, shift, enterToSend, classic, hasSurface, hasBrowser, hasInbox, hasDetails, hasMemory, hasGroupSearch])

  return h(Dialog, {
    open,
    portal: true,
    focusTrap: true,
    initialFocusRef: closeBtn,
    escapePriority: ESCAPE_PRIORITY.SHORTCUTS,
    label: t('Keyboard shortcuts'),
    maskClassName: 'dsb-shortcuts-layer',
    className: 'dsb-shortcuts',
    onClose,
    header: h('div', { className: 'dsb-shortcuts-head' },
      h('h2', { className: 'dsb-shortcuts-title' }, t('Keyboard shortcuts')),
      h('div', { className: 'dsb-shortcuts-head-actions' },
        typeof onCustomize === 'function'
          ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm dsb-shortcuts-customize',
            onClick: () => { onClose?.(); onCustomize() },
          }, t('Customize'))
          : null,
        h('button', {
          ref: closeBtn,
          type: 'button',
          className: 'bt-icon-btn dsb-shortcuts-close',
          'aria-label': t('Close'),
          title: t('Close'),
          onClick: onClose,
        }, h(CloseIcon)))),
  },
  h('div', { className: 'dsb-shortcuts-list' },
    sections.map(section => h('div', { key: section.id, className: 'dsb-shortcuts-group' },
      h('div', { className: 'dsb-shortcuts-group-title' }, section.title),
      section.rows.map(row => h('div', { key: row.id, className: 'dsb-shortcuts-row' },
        h('span', { className: 'dsb-shortcuts-label' }, row.label),
        h('span', { className: 'dsb-shortcuts-keys' },
          row.keys.map((cap, index) => h('kbd', { key: index, className: 'dsb-kbd' }, cap)))))))))
}
