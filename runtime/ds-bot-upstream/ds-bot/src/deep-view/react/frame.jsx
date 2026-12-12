// Sandboxed `{ type: 'html' }` view node preserved from deep-view 0.1.2 (Apache-2.0)
// for backward compatibility with DS Bot show_view blueprints.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { InlineHtmlCard } from './canvas/InlineHtmlCard.jsx'
import { useViewUi } from './ui.jsx'

const THEME_VARS = [
  ['--view-ink', '--bt-ink', '--dv-ink'],
  ['--view-ink-2', '--bt-ink-2', '--dv-ink-2'],
  ['--view-ink-3', '--bt-ink-3', '--dv-ink-3'],
  ['--view-line', '--bt-line', '--dv-line'],
  ['--view-line-2', '--bt-line-2', '--dv-line-2'],
  ['--view-card', '--bt-card', '--dv-card'],
  ['--view-main', '--bt-main', '--dv-main'],
  ['--view-hover', '--bt-hover', '--dv-hover'],
  ['--view-accent', '--bt-accent', '--dv-accent'],
  ['--view-accent-ink', '--bt-accent-ink', '--dv-accent-ink'],
  ['--view-green', '--bt-green', '--dv-green'],
  ['--view-star', '--bt-star', '--dv-star'],
  ['--view-danger', '--bt-danger', '--dv-danger'],
]

export const FRAME_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"
const HEIGHT = 'dv-view-height'
const THEME = 'dv-view-theme'
const MIN_HEIGHT = 24
const MAX_HEIGHT = 1600
const DEFAULT_HEIGHT = 120

export function clampFrameHeight(value, fallback = DEFAULT_HEIGHT) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(numeric)))
}

function scrubNavigationTags(html) {
  return String(html ?? '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:["']?\s*refresh\b[^"']*["']?|\S*refresh\S*)[^>]*>/gi, '')
    .replace(/<\/?(?:base|iframe|frame|frameset|object|embed|applet)\b[^>]*>/gi, '')
}

function canUseHostHtmlFrame() {
  if (typeof window === 'undefined') return false
  const protocol = window.location?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

export function themeVars() {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined' || !document.body) return {}
  const style = getComputedStyle(document.body)
  const vars = {}
  for (const [view, legacy, source] of THEME_VARS) {
    const value = style.getPropertyValue(source).trim() || style.getPropertyValue(legacy).trim()
    if (value === '') continue
    vars[view] = value
    vars[legacy] = value
  }
  vars['color-scheme'] = style.getPropertyValue('color-scheme').trim() || 'normal'
  return vars
}

const cssValue = value => String(value).replace(/[<>{};]/g, '')

export function frameDocument(html, vars = {}, nonce = '') {
  const root = Object.entries(vars).map(([name, value]) => `${name}:${cssValue(value)}`).join(';')
  const safeHtml = scrubNavigationTags(html)
  const report = `(()=>{try{window.open=()=>null}catch{}`
    + 'document.addEventListener(\'click\',e=>{let t=e&&e.target;while(t&&t!==document){const tag=t.nodeName&&t.nodeName.toUpperCase();if(tag===\'A\'||tag===\'AREA\'){const href=(t.getAttribute(\'href\')||t.getAttribute(\'xlink:href\')||\'\').trim();if(href&&!href.startsWith(\'#\'))e.preventDefault();return}t=t.parentNode}},true);'
    + 'document.addEventListener(\'submit\',e=>{e.preventDefault()},true);'
    + `const send=()=>parent.postMessage({type:${JSON.stringify(HEIGHT)},nonce:${JSON.stringify(nonce)},height:Math.ceil(document.documentElement.getBoundingClientRect().height)},'*');`
    + 'new ResizeObserver(send).observe(document.documentElement);addEventListener(\'load\',send);'
    + `addEventListener('message',e=>{if(e.source!==parent||!e.data||e.data.type!==${JSON.stringify(THEME)})return;for(const[k,v]of Object.entries(e.data.vars||{}))document.documentElement.style.setProperty(k,String(v))})})()`
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`
    + `<style>:root{${root}}html,body{margin:0;padding:0;background:transparent;color:var(--view-ink,var(--bt-ink));font:14px/22px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}*{box-sizing:border-box}</style>`
    + `<script>${report}</script></head><body>${safeHtml}</body></html>`
}

function SrcDocHtmlFrame({ node, tr }) {
  const frame = useRef(null)
  const loads = useRef(0)
  const [height, setHeight] = useState(() => clampFrameHeight(node.height))
  const [stopped, setStopped] = useState(false)
  const frameNonce = useMemo(() => `dvf-${Math.random().toString(36).slice(2)}`, [])
  const doc = useMemo(() => frameDocument(String(node.html ?? ''), themeVars(), frameNonce), [node.html, frameNonce])
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onMessage = (event) => {
      if (event.source !== frame.current?.contentWindow || event.data?.type !== HEIGHT) return
      if (event.data?.nonce !== frameNonce) return
      const next = Number(event.data.height)
      if (Number.isFinite(next)) setHeight(clampFrameHeight(next))
    }
    window.addEventListener('message', onMessage)
    const retheme = () => frame.current?.contentWindow?.postMessage({ type: THEME, vars: themeVars() }, '*')
    const observer = typeof MutationObserver === 'function' && typeof document !== 'undefined'
      ? new MutationObserver(retheme)
      : null
    const attrFilter = ['data-ds-dark-theme', 'data-theme', 'data-color-scheme', 'style', 'class']
    if (document.body) observer?.observe(document.body, { attributes: true, attributeFilter: attrFilter })
    if (document.documentElement) observer?.observe(document.documentElement, { attributes: true, attributeFilter: attrFilter })
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    media?.addEventListener?.('change', retheme)
    return () => {
      window.removeEventListener('message', onMessage)
      observer?.disconnect()
      media?.removeEventListener?.('change', retheme)
    }
  }, [frameNonce])
  if (stopped) return <p className="dv-view-frame-stopped">{tr('htmlFrameStopped', undefined) === 'htmlFrameStopped' ? tr('This view tried to open a page and was stopped.') : tr('htmlFrameStopped')}</p>
  return (
    <iframe
      ref={frame}
      className="dv-view-frame"
      title={String(node.summary ?? '')}
      sandbox="allow-scripts"
      data-dv-nonce={frameNonce}
      srcDoc={doc}
      referrerPolicy="no-referrer"
      style={{ height: `${height}px` }}
      onLoad={() => { loads.current += 1; if (loads.current > 1) setStopped(true) }}
    />
  )
}

export function HtmlFrame({ node, t }) {
  const ui = useViewUi()
  const tr = t ?? ui.t
  if (canUseHostHtmlFrame()) {
    return (
      <InlineHtmlCard
        html={String(node.html ?? '')}
        streaming={false}
        initialHeight={clampFrameHeight(node.height)}
        t={tr}
      />
    )
  }
  return <SrcDocHtmlFrame node={node} tr={tr} />
}

export const HTML_CSS = `
.dv-view-frame{display:block;width:100%;border:0;background:transparent}
.dv-view-frame-stopped{margin:0;font-size:13px;line-height:18px;color:var(--dv-ink-2)}
`
