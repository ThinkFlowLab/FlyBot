// Plugin-bundle lazy loader for heavy Deep View visual components (Flow, Math, Map).
// `scripts/build-client.mjs` aliases `rich-lazy.jsx` to this module when building
// `ds-bot/client.js`, loading the split `assets/deep-view-rich.js` chunk on first use
// via `/api/bot/deep-view-rich.js` so `client.js` never pays ~3.5 MB of eager vendor cost.
import React, { useEffect, useState } from 'react'
import ReactDOM from 'react-dom'
import { english } from './ui.jsx'

export const DEEP_VIEW_RICH_ROUTE = 'api/bot/deep-view-rich.js'
const GLOBAL_FACTORY_KEY = '__dsBotDeepViewRich__'
const COMPONENT_KEYS = { math: 'MathView', flow: 'FlowView', map: 'MapView' }

let loadedModule = null
let pendingLoad = null

function resolveRichUrl() {
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI !== '') {
    try { return new URL(DEEP_VIEW_RICH_ROUTE, document.baseURI).href } catch {}
  }
  return `/${DEEP_VIEW_RICH_ROUTE}`
}

function makeJsx(reactMod, isStatic) {
  return function jsxElement(type, props, key) {
    const nextProps = {}
    let children
    let hasChildren = false
    if (props && typeof props === 'object') {
      for (const propKey in props) {
        if (propKey === 'children') {
          children = props[propKey]
          hasChildren = true
        } else {
          nextProps[propKey] = props[propKey]
        }
      }
    }
    if (key !== undefined) nextProps.key = key
    if (!hasChildren) return reactMod.createElement(type, nextProps)
    if (isStatic && Array.isArray(children)) return reactMod.createElement(type, nextProps, ...children)
    return reactMod.createElement(type, nextProps, children)
  }
}

export function createRichHostRequire(reactMod = React, reactDomMod = ReactDOM) {
  const jsxRuntime = {
    Fragment: reactMod.Fragment,
    jsx: makeJsx(reactMod, false),
    jsxs: makeJsx(reactMod, true),
    jsxDEV: makeJsx(reactMod, false),
  }
  return (id) => {
    if (id === 'react') return reactMod
    if (id === 'react-dom') return reactDomMod
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntime
    throw new Error(`ds-bot deep-view-rich: unsupported external module "${id}"`)
  }
}

function instantiate(factory) {
  return factory(createRichHostRequire(React, ReactDOM))
}

function loadRichModule() {
  if (loadedModule) return Promise.resolve(loadedModule)
  const existing = globalThis?.[GLOBAL_FACTORY_KEY]
  if (typeof existing === 'function') {
    try {
      loadedModule = instantiate(existing)
      return Promise.resolve(loadedModule)
    } catch (error) {
      return Promise.reject(error)
    }
  }
  if (pendingLoad) return pendingLoad
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error('Deep View rich bundle requires a browser document'))
  }
  pendingLoad = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = resolveRichUrl()
    script.async = true
    script.onload = () => {
      script.remove()
      const factory = globalThis?.[GLOBAL_FACTORY_KEY]
      if (typeof factory !== 'function') {
        pendingLoad = null
        reject(new Error('Deep View rich bundle did not register its factory'))
        return
      }
      try {
        loadedModule = instantiate(factory)
        pendingLoad = null
        resolve(loadedModule)
      } catch (error) {
        pendingLoad = null
        reject(error)
      }
    }
    script.onerror = () => {
      script.remove()
      pendingLoad = null
      reject(new Error(`Failed to load ${DEEP_VIEW_RICH_ROUTE}`))
    }
    document.head.appendChild(script)
  })
  return pendingLoad
}

export function RichNode(props) {
  const { node, t = english } = props
  const key = COMPONENT_KEYS[node?.type]
  const [Component, setComponent] = useState(() => (key && loadedModule?.[key] ? loadedModule[key] : null))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!key) {
      setComponent(null)
      return undefined
    }
    if (loadedModule?.[key]) {
      setComponent(() => loadedModule[key])
      return undefined
    }
    let alive = true
    setFailed(false)
    void loadRichModule().then(
      (mod) => {
        const comp = mod?.[key] ?? null
        if (alive) {
          if (comp) setComponent(() => comp)
          else setFailed(true)
        }
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => { alive = false }
  }, [key])

  if (!key) return null
  if (failed) return <div className="dvui-tool-error" role="status">{t('The interface could not be shown')}</div>
  if (!Component) return <div className="dvui-tool-loading" role="status">{t('Composing interface…')}</div>
  return <Component {...props} />
}
