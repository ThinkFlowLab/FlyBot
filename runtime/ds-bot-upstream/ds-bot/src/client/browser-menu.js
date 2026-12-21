// Shared right-panel menu and tab icon primitives extracted from browser-pane.js
// so details-drawer.js and browser-pane.js stay strictly acyclic.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CheckIcon, FileIcon, FolderIcon, SideIcon, TerminalIcon } from './icons.js'
import { stepMenuFocus, useLinger } from './motion.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { menuSideApps } from './side-apps.js'
import { t } from './i18n.js'

const icon = (paths, strokeWidth = 1.5) => function BrowserIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    paths.map((d, index) => h('path', { key: index, d })))
}

export const GlobeIcon = icon(['M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M3 10h14', 'M10 3c2 2.2 2.9 4.5 2.9 7S12 14.8 10 17c-2-2.2-2.9-4.5-2.9-7S8 5.2 10 3z'])
export const PlusTabIcon = icon(['M10 4.5v11M4.5 10h11'], 1.75)
const PanelStartIcon = icon(['M3.5 4.5h13v11h-13z', 'M3.5 7.5h13', 'M7 11h2m2 0h2'])

/** A page's favicon, or the globe while there is none or it fails to load. */
export function Favicon({ src, className }) {
  const [failed, setFailed] = useState(null)
  if (!src || failed === src) return h('span', { className: `${className} bt-ptab-globe` }, h(GlobeIcon))
  return h('img', { className, src, alt: '', 'aria-hidden': true, onError: () => setFailed(src) })
}

// The `+` popover anchored to its button. `items` holds {key, icon, label,
// onPick} and {sep:true} entries; Escape or a click outside closes it. The
// callers hide the button when the list is empty.
export function PanelMenu({ items, className, 'aria-label': label, icon: TriggerIcon = PlusTabIcon }) {
  const [open, setOpen] = useState(false)
  const [shown, leaving] = useLinger(open, 120)
  const wrap = useRef(null)
  const button = useRef(null)
  const pop = useRef(null)
  useEscape(() => { setOpen(false); button.current?.focus() }, open, { priority: ESCAPE_PRIORITY.MENU })
  useLayoutEffect(() => {
    const el = wrap.current
    const menu = pop.current
    if (!open || !el || !menu?.style) return
    const rect = el.getBoundingClientRect?.()
    if (!rect) return
    const panel = el.closest?.('.bt-panel')?.getBoundingClientRect?.()
    const leftBound = panel ? panel.left : 0
    const rightBound = panel ? panel.right : (typeof window === 'undefined' ? rect.right : window.innerWidth)
    const menuWidth = menu.offsetWidth || 184
    const pad = 8
    const minLeft = leftBound + pad
    const maxLeft = Math.max(minLeft, rightBound - pad - menuWidth)
    const spaceLeft = rect.right - leftBound
    const spaceRight = rightBound - rect.left
    const preferredLeft = spaceLeft < menuWidth + pad && spaceRight >= menuWidth + pad
      ? rect.left
      : rect.right - menuWidth
    const targetLeft = Math.max(minLeft, Math.min(preferredLeft, maxLeft))
    const rightOffset = Math.round(rect.right - (targetLeft + menuWidth))
    menu.style.right = rightOffset === 0 ? '' : `${rightOffset}px`
    const originX = Math.round(Math.max(12, Math.min(menuWidth - 12, (rect.left + rect.right) / 2 - targetLeft)))
    menu.style.transformOrigin = `${originX}px top`
  }, [open, shown])
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => { if (wrap.current && !wrap.current.contains(event.target)) setOpen(false) }
    const onKey = (event) => { stepMenuFocus(wrap.current, event, button.current) }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey) }
  }, [open])
  if (items.length === 0) return null
  return h('span', { className: 'bt-pmenu', ref: wrap },
    h('button', {
      ref: button, type: 'button', className, 'aria-label': label, title: label,
      'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(value => !value),
    }, h(TriggerIcon)),
    shown ? h('div', { ref: pop, className: 'bt-pmenu-pop', role: 'menu', 'data-leaving': leaving || undefined },
      items.map((item, index) => (item.sep
        ? h('span', { key: `sep-${index}`, className: 'bt-pmenu-sep', role: 'separator' })
        : h('button', {
          key: item.key, type: 'button', role: item.checked === undefined ? 'menuitem' : 'menuitemradio', 'aria-checked': item.checked, className: 'bt-pmenu-item',
          'data-checked': item.checked || undefined,
          onClick: () => { setOpen(false); item.onPick() },
        }, h(item.icon), h('span', null, item.label), item.checked ? h('span', { className: 'bt-pmenu-check' }, h(CheckIcon)) : null)))) : null)
}

// The menu builders in side-model.js give keys; each maps to an icon, a label
// and the action it runs. A rejected action surfaces through reportError.
export function menuItemFor(key, actions, subject) {
  const report = run => () => { void Promise.resolve(run()).catch(error => actions.reportError(error, 'panel-menu')) }
  switch (key) {
    case 'browser': return { key, icon: GlobeIcon, label: t('Browser'), onPick: report(() => actions.openBrowser(subject)) }
    case 'new-tab': return { key, icon: PlusTabIcon, label: t('New browser tab'), onPick: report(() => actions.browserNewTab(subject)) }
    case 'side': return { key, icon: SideIcon, label: t('Side chat'), onPick: report(() => actions.newSideChat(subject)) }
    case 'terminal': return { key, icon: TerminalIcon, label: t('Terminal'), onPick: report(() => actions.newTerminal()) }
    case 'files': return { key, icon: FolderIcon, label: t('Files'), onPick: report(() => actions.openFiles()) }
    case 'start': return { key, icon: PanelStartIcon, label: t('Start page'), onPick: report(() => actions.openRightStart()) }
    default: return { sep: true }
  }
}

export function sideAppMenuItems(subject, actions, onView, extraItems = [], options = undefined) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(extraItems) ? extraItems : []) {
    if (!item) continue
    if (item.key) seen.add(item.key)
    out.push(item)
  }
  for (const app of menuSideApps(options)) {
    const key = `side-app:${app.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      key,
      icon: typeof app.icon === 'function' ? app.icon : FileIcon,
      label: typeof app.label === 'function' ? app.label({ subject }) : (app.title ?? app.label ?? app.id),
      onPick: () => {
        if (typeof app.onOpen === 'function') app.onOpen({ subject, actions })
        else onView(app.id)
      },
    })
  }
  return out
}
