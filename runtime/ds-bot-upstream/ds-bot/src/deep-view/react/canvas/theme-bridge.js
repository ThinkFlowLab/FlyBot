// Read-only bridge serializing the host's active `--dsw-*` / `--bt-*` CSS custom
// properties and `color-scheme` into opaque sandboxed inline HTML cards, plus a
// singleton document color-scheme store for React `<DvuiRoot>` components.

export const OFFICIAL_THEME_TOKEN_NAMES = [
  '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3', '--dsw-alias-bg-layer-4', '--dsw-alias-bg-module-platform', '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-border-l3', '--dsw-alias-border-l4',
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary', '--dsw-alias-label-caption', '--dsw-alias-label-dimmed', '--dsw-alias-label-error', '--dsw-alias-label-primary-foreground',
  '--dsw-alias-interactive-bg-hover', '--dsw-alias-interactive-bg-active', '--dsw-alias-interactive-bg-hover-danger',
  '--dsw-alias-brand-primary', '--dsw-alias-button-primary-fill', '--dsw-alias-button-primary-hover', '--dsw-alias-button-tool-bar-fill', '--dsw-alias-button-tool-bar-hover', '--dsw-alias-button-ghost-active-fill', '--dsw-alias-button-ghost-active-border',
  '--dsw-alias-state-business-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-state-error-primary', '--dsw-alias-state-idle-primary',
  '--dsw-radius-sm', '--dsw-radius-md', '--dsw-radius-lg', '--dsw-radius-panel',
  '--dsw-elevation-soft', '--dsw-elevation-stroke', '--dsw-elevation-stroke-color', '--dsw-elevation-panel', '--dsw-elevation-prominent',
  '--dsw-menu-surface-fill', '--dsw-menu-backdrop-filter', '--dsw-mask-blur', '--dsw-alias-bg-mask-1', '--dsw-alias-menu-icon', '--dsw-alias-scrollbar-bg-l2', '--dsw-alias-scrollbar-hover-l2', '--dsw-shadow-lv3',
  '--dsw-focus-ring-width', '--dsw-focus-ring-color', '--dsw-font-markdown-code-font-family', '--ds-transition-duration', '--ds-ease-in-out', '--ds-font-family-code',
]

// Fallbacks from DS Bot's `--bt-*` tokens when running in Electron Desktop without DSH's stylesheet.
const BT_FALLBACKS = [
  ['--dsw-alias-bg-base', '--bt-main'],
  ['--dsw-alias-bg-layer-1', '--bt-card'],
  ['--dsw-alias-bg-layer-2', '--bt-hover'],
  ['--dsw-alias-bg-layer-3', '--bt-active'],
  ['--dsw-alias-border-l1', '--bt-line'],
  ['--dsw-alias-border-l2', '--bt-line'],
  ['--dsw-alias-border-l3', '--bt-line-2'],
  ['--dsw-alias-border-l4', '--bt-line-2'],
  ['--dsw-alias-label-primary', '--bt-ink'],
  ['--dsw-alias-label-secondary', '--bt-ink-2'],
  ['--dsw-alias-label-tertiary', '--bt-ink-3'],
  ['--dsw-alias-label-dimmed', '--bt-ink-3'],
  ['--dsw-alias-label-error', '--bt-danger'],
  ['--dsw-alias-label-primary-foreground', '--bt-accent-ink'],
  ['--dsw-alias-interactive-bg-hover', '--bt-hover'],
  ['--dsw-alias-interactive-bg-active', '--bt-active'],
  ['--dsw-alias-brand-primary', '--bt-accent'],
  ['--dsw-alias-button-primary-fill', '--bt-accent'],
  ['--dsw-alias-state-business-primary', '--bt-accent'],
  ['--dsw-alias-state-success-primary', '--bt-green'],
  ['--dsw-alias-state-warn-primary', '--bt-star'],
  ['--dsw-alias-state-error-primary', '--bt-danger'],
]

function parseColorRgb(raw) {
  const value = raw.trim()
  if (value.startsWith('#')) {
    const hex = value.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16)
      const g = Number.parseInt(hex[1] + hex[1], 16)
      const b = Number.parseInt(hex[2] + hex[2], 16)
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b]
    } else if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b]
    }
    return undefined
  }
  const rgbMatch = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/iu.exec(value)
  if (rgbMatch) return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])]
  return undefined
}

function readCssProperty(element, style, name) {
  const computed = style?.getPropertyValue?.(name)?.trim()
  if (computed) return computed
  const inline = element?.style?.getPropertyValue?.(name)?.trim()
  return inline ?? ''
}

export function inferColorScheme(doc, rootStyle, scopedTarget, scopedStyle) {
  const body = doc?.body
  if (body && typeof body.hasAttribute === 'function' && body.hasAttribute('data-ds-dark-theme')) return 'dark'
  const root = doc?.documentElement
  if (root) {
    const attrTheme = (root.getAttribute?.('data-theme') ?? root.getAttribute?.('data-color-scheme') ?? '').toLowerCase()
    if (attrTheme.includes('dark')) return 'dark'
    if (attrTheme.includes('light')) return 'light'
    if (root.classList?.contains?.('dark')) return 'dark'
    if (root.classList?.contains?.('light')) return 'light'
  }
  const rawScheme = readCssProperty(scopedTarget, scopedStyle, 'color-scheme')
    || readCssProperty(root, rootStyle, 'color-scheme')
    || scopedStyle?.colorScheme
    || rootStyle?.colorScheme
    || ''
  const cssScheme = rawScheme.toLowerCase()
  if (cssScheme.includes('dark') && !cssScheme.includes('light')) return 'dark'
  if (cssScheme.includes('light') && !cssScheme.includes('dark')) return 'light'
  const bg = readCssProperty(scopedTarget, scopedStyle, '--dsw-alias-bg-base')
    || readCssProperty(root, rootStyle, '--dsw-alias-bg-base')
    || readCssProperty(body, rootStyle, '--bt-main')
  const rgb = parseColorRgb(bg)
  if (rgb) {
    const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
    return lum < 128 ? 'dark' : 'light'
  }
  const view = doc?.defaultView
  const matchMediaFn = typeof view?.matchMedia === 'function'
    ? view.matchMedia.bind(view)
    : (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : undefined)
  if (matchMediaFn && matchMediaFn('(prefers-color-scheme: dark)').matches) return 'dark'
  return 'light'
}

function safeCssValue(value) {
  return value.length > 0 && value.length <= 240 && !/[{};<>\\\r\n]/u.test(value)
}

export function readDocumentColorScheme(doc) {
  if (!doc?.documentElement && !doc?.body) return 'light'
  const view = doc.defaultView
  const compute = typeof view?.getComputedStyle === 'function'
    ? view.getComputedStyle.bind(view)
    : (typeof getComputedStyle === 'function' ? getComputedStyle : undefined)
  const rootStyle = compute && doc.documentElement ? compute(doc.documentElement) : undefined
  return inferColorScheme(doc, rootStyle)
}

const schemeStores = new WeakMap()

export function getDocumentColorSchemeSnapshot(doc) {
  if (!doc) return 'light'
  const store = schemeStores.get(doc)
  if (store?.cleanup) return store.scheme
  return readDocumentColorScheme(doc)
}

export function subscribeDocumentColorScheme(doc, listener) {
  if (!doc) return () => {}
  let store = schemeStores.get(doc)
  if (!store) {
    store = { listeners: new Set(), scheme: readDocumentColorScheme(doc) }
    schemeStores.set(doc, store)
  }
  store.listeners.add(listener)
  if (!store.cleanup && (doc.documentElement || doc.body)) {
    store.scheme = readDocumentColorScheme(doc)
    const notify = () => {
      const next = readDocumentColorScheme(doc)
      if (next === store.scheme) return
      store.scheme = next
      for (const fn of [...store.listeners]) {
        try { fn() } catch { /* isolate subscriber failures */ }
      }
    }
    const Observer = typeof MutationObserver === 'function'
      ? MutationObserver
      : doc.defaultView?.MutationObserver
    const observer = typeof Observer === 'function' ? new Observer(notify) : undefined
    if (doc.documentElement) {
      observer?.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'],
      })
    }
    if (doc.body) {
      observer?.observe(doc.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme'],
      })
    }
    const view = doc.defaultView
    const matchMediaFn = typeof view?.matchMedia === 'function'
      ? view.matchMedia.bind(view)
      : (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : undefined)
    const mq = matchMediaFn?.('(prefers-color-scheme: dark)')
    mq?.addEventListener?.('change', notify)
    store.cleanup = () => {
      observer?.disconnect()
      mq?.removeEventListener?.('change', notify)
    }
  }
  return () => {
    store.listeners.delete(listener)
    if (store.listeners.size === 0 && store.cleanup) {
      store.cleanup()
      store.cleanup = undefined
    }
  }
}

export function applyDvuiColorScheme(root, doc = root?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)) {
  const scheme = readDocumentColorScheme(doc)
  if (root && root.getAttribute?.('data-dvui-scheme') !== scheme) {
    root.setAttribute?.('data-dvui-scheme', scheme)
  }
  const style = root?.style
  if (style && style.colorScheme !== scheme) style.colorScheme = scheme
  return scheme
}

export function serializeHostThemeDeclarations(doc, scopeElement) {
  if (!doc?.documentElement && !doc?.body) return ''
  const view = doc.defaultView
  const compute = typeof view?.getComputedStyle === 'function'
    ? view.getComputedStyle.bind(view)
    : (typeof getComputedStyle === 'function' ? getComputedStyle : undefined)
  const rootStyle = compute && doc.documentElement ? compute(doc.documentElement) : undefined
  const bodyStyle = compute && doc.body ? compute(doc.body) : undefined
  const scopedTarget = scopeElement ?? doc.querySelector?.('.dvui-root')
  const scopedStyle = compute && scopedTarget ? compute(scopedTarget) : undefined
  const scheme = inferColorScheme(doc, rootStyle, scopedTarget, scopedStyle)
  const declarations = [`color-scheme:${scheme}`]
  const seen = new Set()
  for (const token of OFFICIAL_THEME_TOKEN_NAMES) {
    const value = readCssProperty(scopedTarget, scopedStyle, token)
      || readCssProperty(doc.documentElement, rootStyle, token)
      || readCssProperty(doc.body, bodyStyle, token)
    if (safeCssValue(value)) {
      declarations.push(`${token}:${value}`)
      seen.add(token)
    }
  }
  for (const [dswToken, btToken] of BT_FALLBACKS) {
    if (seen.has(dswToken)) continue
    const value = readCssProperty(scopedTarget, scopedStyle, btToken)
      || readCssProperty(doc.body, bodyStyle, btToken)
      || readCssProperty(doc.documentElement, rootStyle, btToken)
    if (safeCssValue(value)) {
      declarations.push(`${dswToken}:${value}`)
      seen.add(dswToken)
    }
  }
  return declarations.join(';')
}
