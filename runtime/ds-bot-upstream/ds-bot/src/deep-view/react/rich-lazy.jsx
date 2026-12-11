// Dynamic-import lazy loader for heavy visual components (Flow, Math, Map).
// Uses useEffect + dynamic import() instead of React.lazy/Suspense so Vite still
// code-splits @xyflow/react, mafs, and maplibre-gl into on-demand chunks while
// minimal mock-React test harnesses without Suspense/lazy never break.
import React, { useEffect, useState } from 'react'
import { english } from './ui.jsx'

const LOADERS = {
  math: () => import('./math.jsx').then(mod => mod.MathView),
  flow: () => import('./flow.jsx').then(mod => mod.FlowView),
  map: () => import('./map.jsx').then(mod => mod.MapView),
}

const loaded = new Map()

export function RichNode(props) {
  const { node, t = english } = props
  const type = node?.type
  const [Component, setComponent] = useState(() => loaded.get(type) ?? null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const loader = LOADERS[type]
    if (!loader) {
      setComponent(null)
      return undefined
    }
    const cached = loaded.get(type)
    if (cached) {
      setComponent(() => cached)
      return undefined
    }
    let alive = true
    setFailed(false)
    void loader().then(
      (comp) => {
        if (comp) loaded.set(type, comp)
        if (alive) setComponent(() => comp ?? null)
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => { alive = false }
  }, [type])

  if (!LOADERS[type]) return null
  if (failed) return <div className="dvui-tool-error" role="status">{t('The interface could not be shown')}</div>
  if (!Component) return <div className="dvui-tool-loading" role="status">{t('Composing interface…')}</div>
  return <Component {...props} />
}
