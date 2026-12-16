// Shared React primitives for Deep View: ViewUi host context, shared keyboard
// shortcut registry (useOptionKeys), DvuiRoot theme wrapper, Segmented control,
// and small inline SVG icons.
import React, { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getDocumentColorSchemeSnapshot, subscribeDocumentColorScheme } from './canvas/theme-bridge.js'
export { keyLetter, useOptionKeys } from '../option-keys.js'

const FallbackMarkdown = ({ text }) => <span>{String(text ?? '')}</span>

export const english = (key, params) => String(key).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? `{${name}}`))

const createCtx = typeof createContext === 'function' ? createContext : (fallback) => React.createContext(fallback)
const readCtx = typeof useContext === 'function' ? useContext : (ctx) => React.useContext(ctx)

export const ViewUi = createCtx({ t: english, Markdown: FallbackMarkdown })
export const useViewUi = () => readCtx(ViewUi)

const subscribeNoop = () => () => {}
const subscribeDocScheme = (listener) => (typeof document === 'undefined' ? subscribeNoop() : subscribeDocumentColorScheme(document, listener))
const getDocSchemeSnapshot = () => (typeof document === 'undefined' ? 'light' : getDocumentColorSchemeSnapshot(document))
const getServerSchemeSnapshot = () => 'light'

export function useDvuiColorScheme() {
  return useSyncExternalStore(subscribeDocScheme, getDocSchemeSnapshot, getServerSchemeSnapshot)
}

const safeForwardRef = React?.forwardRef ?? (render => props => render(props, props?.ref ?? null))

export const DvuiRoot = safeForwardRef(function DvuiRoot({ className, style, children, ...rest }, ref) {
  const scheme = useDvuiColorScheme()
  const classes = className ? `dvui-root ${className}` : 'dvui-root'
  return <div ref={ref} {...rest} className={classes} data-dvui-scheme={scheme} style={{ colorScheme: scheme, ...style }}>{children}</div>
})

export function LineIcon({ paths }) {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths.map((d, index) => <path key={index} d={d} />)}
    </svg>
  )
}

export const DotsIcon = () => <LineIcon paths={['M5 10h.01M10 10h.01M15 10h.01']} />
export const CheckIcon = () => <LineIcon paths={['M4.5 10.5l3.5 3.5 7.5-8']} />
export const DownloadIcon = () => <LineIcon paths={['M10 3.5v9', 'M6.5 9.5L10 13l3.5-3.5', 'M4 16h12']} />
export const CopyIcon = () => <LineIcon paths={['M8.5 7h6A1.5 1.5 0 0 1 16 8.5v6a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 7 14.5v-6A1.5 1.5 0 0 1 8.5 7z', 'M4 12.5V5.5A1.5 1.5 0 0 1 5.5 4H13']} />
export const TableIcon = () => <LineIcon paths={['M4.5 4h11A1.5 1.5 0 0 1 17 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5v-9A1.5 1.5 0 0 1 4.5 4z', 'M3 8.5h14M8.5 8.5V16']} />
export const InfoIcon = () => <LineIcon paths={['M10 3.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z', 'M10 9.25v4', 'M10 6.6h.01']} />
export const LinkIcon = () => (
  <svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8.5 11.5l3-3" />
    <path d="M7 9.5L5.5 11a2.5 2.5 0 0 0 3.5 3.5L10.5 13" />
    <path d="M13 10.5l1.5-1.5A2.5 2.5 0 0 0 11 5.5L9.5 7" />
  </svg>
)
export const CloseIcon = () => (
  <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
    <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
)

export function Segmented({ label, value, className, children }) {
  const root = useRef(null)
  const valueRef = useRef(value)
  valueRef.current = value
  const [indicator, setIndicator] = useState({ x: 0, y: 0, width: 0, height: 0 })
  const measureRef = useRef(() => {})
  measureRef.current = () => {
    const element = root.current
    if (!element || !element.children) return
    let active
    let fallback
    let buttonIndex = 0
    for (let i = 0; i < element.children.length; i++) {
      const child = element.children[i]
      if (child?.tagName === 'BUTTON') {
        if (child.getAttribute?.('aria-pressed') === 'true') {
          active = child
          break
        }
        if (buttonIndex === valueRef.current) fallback = child
        buttonIndex += 1
      }
    }
    const target = active ?? fallback
    const x = target ? target.offsetLeft : 0
    const y = target ? target.offsetTop : 0
    const width = target ? target.offsetWidth : 0
    const height = target ? target.offsetHeight : 0
    setIndicator(prev => (prev.x === x && prev.y === y && prev.width === width && prev.height === height ? prev : { x, y, width, height }))
  }
  const observerRef = useRef(null)
  const observedRef = useRef(new Set())
  useLayoutEffect(() => {
    const element = root.current
    if (!element || typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(() => measureRef.current())
    observer.observe(element)
    observerRef.current = observer
    const observed = observedRef.current
    observed.clear()
    observed.add(element)
    return () => {
      observer.disconnect()
      observerRef.current = null
      observed.clear()
    }
  }, [])
  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    measureRef.current()
    const observer = observerRef.current
    if (!observer || !element.children) return
    const observed = observedRef.current
    let buttonCount = 0
    for (let i = 0; i < element.children.length; i++) {
      const child = element.children[i]
      if (child?.tagName === 'BUTTON') {
        buttonCount += 1
        if (!observed.has(child)) {
          observer.observe(child)
          observed.add(child)
        }
      }
    }
    if (observed.size > buttonCount + 1) {
      for (const entry of observed) {
        if (entry !== element && entry.parentElement !== element) {
          observer.unobserve(entry)
          observed.delete(entry)
        }
      }
    }
  }, [value, children])
  return (
    <div ref={root} className={className ? `dvui-seg dv-seg ${className}` : 'dvui-seg dv-seg'} role="group" aria-label={label} data-active={value}>
      <span className="dvui-seg-indicator" aria-hidden="true" style={{ width: indicator.width, height: indicator.height, transform: `translate(${indicator.x}px, ${indicator.y}px)` }} />
      {children}
    </div>
  )
}
