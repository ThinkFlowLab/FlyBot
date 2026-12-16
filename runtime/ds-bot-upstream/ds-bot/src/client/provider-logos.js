// Official provider and model-family logo renderer for model lists and Usage views.
// Renders verified vector/raster marks from provider-logo-data.js with per-render
// unique SVG definition ids so multiple instances on one page never collide.
import { createElement as h } from 'react'
import { matchProviderId, providerLogoSpec, PROVIDER_LOGO_IDS } from './provider-logo-data.js'

export { matchProviderId, PROVIDER_LOGO_IDS }

let defSeq = 0

function renderNode(node, prefix, key) {
  const [tag, rawAttrs, ...kids] = node
  const props = { key }
  if (rawAttrs) {
    for (const [attr, raw] of Object.entries(rawAttrs)) {
      if (raw === undefined || raw === null) continue
      let value = raw
      if (attr === 'id' && prefix) value = `${prefix}${raw}`
      else if (prefix && typeof raw === 'string' && raw.startsWith('url(#') && raw.endsWith(')')) {
        value = `url(#${prefix}${raw.slice(5)}`
      }
      props[attr] = value
    }
  }
  if (kids.length === 0) return h(tag, props)
  return h(tag, props, ...kids.map((child, index) => renderNode(child, prefix, index)))
}

function hasDefs(nodes) {
  return nodes.some(node => node[0] === 'defs')
}

function renderMark(id, size) {
  const spec = providerLogoSpec(id)
  if (!spec) return null
  if (spec.kind === 'image') {
    const roundedClass = spec.rounded ? ' bt-pv-logo-rounded' : ''
    if (spec.darkSrc) {
      return h('span', { className: 'bt-pv-logo-dual', style: { width: size, height: size }, 'aria-hidden': true },
        h('img', { src: spec.src, width: size, height: size, alt: '', className: `bt-pv-logo-img bt-pv-only-light${roundedClass}` }),
        h('img', { src: spec.darkSrc, width: size, height: size, alt: '', className: `bt-pv-logo-img bt-pv-only-dark${roundedClass}` }))
    }
    const className = `bt-pv-logo-img${spec.invertDark ? ' bt-pv-invert-dark' : ''}${roundedClass}`
    return h('img', {
      src: spec.src,
      width: size,
      height: size,
      alt: '',
      className,
      'aria-hidden': true,
    })
  }
  const prefix = hasDefs(spec.nodes) ? `bt-pl-${++defSeq}-` : ''
  return h(
    'svg',
    { width: size, height: size, viewBox: spec.viewBox, fill: 'none', 'aria-hidden': true },
    ...spec.nodes.map((node, index) => renderNode(node, prefix, index)),
  )
}

/**
 * Renders an auto-matched official provider/model logo when recognized, or null for fallback monogram.
 */
export function ProviderLogo({ provider, providerName, model, name, prefer = 'provider', size = 18 }) {
  const id = matchProviderId({ provider, providerName, model, name, prefer })
  if (id === null) return null
  return renderMark(id, size)
}

export const PROVIDER_LOGO_CSS = `
.bt-pv-logo-img{display:block;object-fit:contain;flex:none}
.bt-pv-logo-rounded{border-radius:4px}
.bt-pv-logo-dual{display:inline-flex;align-items:center;justify-content:center;flex:none}
.bt-pv-only-dark{display:none}
body[data-ds-dark-theme] .bt-pv-only-light{display:none}
body[data-ds-dark-theme] .bt-pv-only-dark{display:block}
body[data-ds-dark-theme] .bt-pv-invert-dark{filter:invert(1)}
`
