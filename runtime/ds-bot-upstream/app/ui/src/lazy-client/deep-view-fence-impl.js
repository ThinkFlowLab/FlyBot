// Lazy-loaded implementation of desktop Deep View Markdown fences and workspace
// image reader so cold start never bundles Deep View or its helper plumbing.
import { createElement as h, useEffect, useMemo } from 'react'
import { call } from '../../../../ds-bot/src/client/api.js'
import { language, t } from '../../../../ds-bot/src/client/i18n.js'
import * as dv from 'ds-bot/deep-view/react'
import { resolveMarkdownImagePath } from '../markdown-image.js'
import { useDeepViewInput, useDeepViewInputActions } from './deep-view-host-bridge.js'

let imageReaderInstalled = false

function decodeBase64Bytes(base64) {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

export async function readDesktopWorkspaceImage(sessionId, src, opts, signal) {
  if (!sessionId || !src) return { ok: false }
  try {
    const resolvedPath = opts?.baseDir ? resolveMarkdownImagePath(src, opts.baseDir) : src
    const payload = {
      sessionId,
      path: resolvedPath,
      ...(opts?.botId ? { botId: opts.botId } : {}),
    }
    const result = await call('markdown-image', payload, signal)
    if (signal?.aborted) return { ok: false }
    const bytes = result?.bytes
    if (typeof bytes !== 'string' || bytes === '') return { ok: false }
    return { ok: true, value: { data: decodeBase64Bytes(bytes) } }
  } catch {
    return { ok: false }
  }
}

export function ensureDeepViewWorkspaceImageReader(mod = dv, read = readDesktopWorkspaceImage) {
  if (!mod || typeof mod.setWorkspaceImageReader !== 'function') return
  if (typeof read !== 'function') return
  if (imageReaderInstalled) return
  mod.setWorkspaceImageReader(read)
  imageReaderInstalled = true
}

ensureDeepViewWorkspaceImageReader(dv, readDesktopWorkspaceImage)

function makeFenceT() {
  const active = language() || (typeof document !== 'undefined' ? document.documentElement?.lang || '' : '')
  const dict = /^zh\b/i.test(active) ? dv.uiZh : dv.uiEn
  return (key, params) => {
    const en = dv.uiEn[key]
    if (en !== undefined) {
      const translated = t(en, params)
      if (translated !== en) return translated
    }
    return dv.english(dict[key] ?? en ?? key, params)
  }
}

export function DeepViewFenceImpl({ code, language: fenceLanguage, streaming, Markdown, sessionId, botId, baseDir, inputActions, useInput, children }) {
  const bridgedActions = useDeepViewInputActions()
  const resolvedActions = inputActions ?? bridgedActions
  const resolvedUseInput = useInput ?? (resolvedActions !== undefined ? useDeepViewInput : undefined)
  const scopedResolveImage = useMemo(() => {
    if (!sessionId || (!botId && !baseDir) || typeof dv.createWorkspaceImageResolver !== 'function') return undefined
    const opts = { ...(botId ? { botId } : {}), ...(baseDir ? { baseDir } : {}) }
    return dv.createWorkspaceImageResolver(
      () => (sid, src, _opts, signal) => readDesktopWorkspaceImage(sid, src, opts, signal),
      sessionId,
    )
  }, [sessionId, botId, baseDir])
  useEffect(() => () => scopedResolveImage?.dispose(), [scopedResolveImage])

  return h(dv.DeepViewFence, {
    code,
    language: fenceLanguage,
    streaming,
    Markdown,
    sessionId,
    ...(scopedResolveImage !== undefined ? { resolveImage: scopedResolveImage } : {}),
    ...(resolvedActions !== undefined ? { inputActions: resolvedActions } : {}),
    ...(resolvedUseInput !== undefined ? { useInput: resolvedUseInput } : {}),
    t: makeFenceT(),
  }, children)
}

export function DeepViewHtmlFenceImpl({ code, language: fenceLanguage, streaming, inputActions, useInput }) {
  const bridgedActions = useDeepViewInputActions()
  const resolvedActions = inputActions ?? bridgedActions
  const resolvedUseInput = useInput ?? (resolvedActions !== undefined ? useDeepViewInput : undefined)
  return h(dv.DeepViewHtmlFence, {
    code,
    language: fenceLanguage,
    streaming,
    ...(resolvedActions !== undefined ? { inputActions: resolvedActions } : {}),
    ...(resolvedUseInput !== undefined ? { useInput: resolvedUseInput } : {}),
    t: makeFenceT(),
  })
}
