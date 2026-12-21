// Inline sandboxed HTML card for a `deepui-html` fence body.
// Adapted from @klarkxy/dsh-deep-view (Apache-2.0).
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { INLINE_HTML_MAX_CHARS } from '../../contracts.js'
import { fillComposerDraft } from '../../draft.js'
import { ComposerDraftChoice } from '../draft-fill.jsx'
import { DvuiRoot, english, useViewUi } from '../ui.jsx'
import {
  CANVAS_HTML_EVENT,
  CANVAS_HTML_PING_EVENT,
  CANVAS_THEME_EVENT,
  canvasErrorReportOf,
  canvasHtmlReadyReportOf,
  canvasResizeReportOf,
  clampCanvasInlineHeight,
  formatCanvasError,
  recordCanvasError,
} from './capture.js'
import { useDvBridge } from './dv-bridge.jsx'
import { createStreamingHtmlDocument } from './stream-bootstrap.js'
import { serializeHostThemeDeclarations } from './theme-bridge.js'

const DEFAULT_INLINE_HEIGHT = 220
const HOST_HTML_FRAME_PATH = '/api/bot/deep-view-html-frame.html'
export const INLINE_HTML_RESTORE_GRACE_MS = 400
export const INLINE_HTML_MAX_RESTORES = 2

function canUseHostHtmlFrame() {
  if (typeof window === 'undefined') return false
  const protocol = window.location?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

function makeNonce() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function CanvasErrorBar({ errors, path = '', t: tProp, input, inputActions, reportKey = 'canvasReport' }) {
  const ui = useViewUi()
  const t = tProp ?? ui.t ?? english
  const [copied, setCopied] = useState(false)
  const [draftChoice, setDraftChoice] = useState(false)
  const [filled, setFilled] = useState(undefined)
  const reportText = errors.map((error, index) => `${index + 1}. ${formatCanvasError(error)}${error.count > 1 ? ` (x${error.count})` : ''}`).join('\n')
  const stateKey = `${path}\u0000${reportKey}\u0000${reportText}`
  const lastStateKey = useRef(stateKey)
  useEffect(() => {
    if (lastStateKey.current === stateKey) return
    lastStateKey.current = stateKey
    setCopied(false)
    setFilled(undefined)
    setDraftChoice(false)
  }, [stateKey])
  const fillText = () => t(reportKey, { path, list: reportText })
  const fill = useCallback((replace) => {
    const accepted = fillComposerDraft(input, inputActions, fillText(), replace)
    setFilled(accepted)
    setDraftChoice(false)
  }, [input, inputActions, reportText, reportKey, path, t])
  const copy = useCallback(() => {
    try {
      void navigator.clipboard.writeText(fillText()).then(() => setCopied(true), () => setCopied(false))
    } catch { setCopied(false) }
  }, [reportText, reportKey, path, t])
  if (errors.length === 0) return null
  return (
    <div className="dvui-canvas-errors" role="group" aria-label={t('canvasErrors')}>
      <ul className="dvui-canvas-errors-list">
        {errors.map((error, index) => (
          <li key={index}>{formatCanvasError(error)}{error.count > 1 ? ` ×${error.count}` : ''}</li>
        ))}
      </ul>
      <div className="dvui-canvas-actions dvui-actions">
        {inputActions ? (
          <button type="button" className="dvui-submit dv-q-submit" onClick={() => (input.draft.trim() === '' ? fill(false) : setDraftChoice(true))}>
            {t('fillDraft')}
          </button>
        ) : null}
        <button type="button" className="dvui-button dv-q-btn" onClick={copy}>{copied ? t('copied') : t('copy')}</button>
      </div>
      {filled === true ? <p className="dvui-status" role="status">{t('filled')}</p> : null}
      {filled === false ? <p className="dvui-tool-error" role="alert">{t('fillFailed')}</p> : null}
      {draftChoice ? (
        <div className="dvui-draft-choice" role="group" aria-label={t('draftConflict')}>
          <p>{t('draftConflict')}</p>
          <div className="dvui-actions">
            <button type="button" className="dvui-submit dv-q-submit" onClick={() => fill(true)}>{t('replaceDraft')}</button>
            <button type="button" className="dvui-button dv-q-btn" onClick={() => fill(false)}>{t('appendDraft')}</button>
            <button type="button" className="dvui-button dv-q-btn" onClick={() => setDraftChoice(false)}>{t('cancel')}</button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function useCanvasThemeBridge(iframeRef, rootRef, nonce, live) {
  const push = useCallback(() => {
    if (typeof document === 'undefined' || nonce === undefined) return
    const target = iframeRef.current?.contentWindow
    if (!target) return
    const declarations = serializeHostThemeDeclarations(document, rootRef.current)
    try {
      target.postMessage({ type: CANVAS_THEME_EVENT, nonce, declarations }, '*')
    } catch {
      // Ignore transient detached frame states.
    }
  }, [iframeRef, rootRef, nonce])

  useEffect(() => {
    if (!live || nonce === undefined || typeof document === 'undefined') return undefined
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(push) : undefined
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'],
    })
    if (document.body) {
      observer?.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-ds-dark-theme', 'data-theme'],
      })
    }
    const mql = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : undefined
    mql?.addEventListener?.('change', push)
    return () => {
      observer?.disconnect()
      mql?.removeEventListener?.('change', push)
    }
  }, [live, nonce, push])

  return push
}

export function InlineHtmlCard(props) {
  const { html, streaming } = props
  const ui = useViewUi()
  const t = props.t ?? ui.t ?? english
  const [frame, setFrame] = useState(undefined)
  const [ready, setReady] = useState(false)
  const [inlineHeight, setInlineHeight] = useState(() => (
    typeof props.initialHeight === 'number' && Number.isFinite(props.initialHeight)
      ? clampCanvasInlineHeight(props.initialHeight)
      : DEFAULT_INLINE_HEIGHT
  ))
  const [inlineOverflow, setInlineOverflow] = useState(false)
  const [errors, setErrors] = useState([])
  const errorsRef = useRef([])
  const rootRef = useRef(null)
  const iframeRef = useRef(null)
  const readyCountRef = useRef(0)
  const expectedPingRef = useRef(undefined)
  const restoreTimerRef = useRef(undefined)
  const streamResourceRef = useRef(new Set())
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const [restoreSeq, setRestoreSeq] = useState(0)
  const restoreSeqRef = useRef(0)
  restoreSeqRef.current = restoreSeq
  const input = props.useInput?.(value => value) ?? { draft: '', phase: 'plain' }
  const oversized = html.length > INLINE_HTML_MAX_CHARS

  useEffect(() => {
    const nonce = makeNonce()
    const hostNonce = makeNonce()
    if (canUseHostHtmlFrame()) {
      const hash = new URLSearchParams({ nonce, hostNonce }).toString()
      const url = `${HOST_HTML_FRAME_PATH}#${hash}`
      setFrame({ url, nonce, hostNonce })
      return undefined
    }
    if (typeof URL === 'undefined' || typeof Blob === 'undefined') return undefined
    const themeDeclarations = typeof document === 'undefined'
      ? ''
      : serializeHostThemeDeclarations(document, rootRef.current)
    const url = URL.createObjectURL(new Blob([createStreamingHtmlDocument({ nonce, hostNonce, themeDeclarations })], { type: 'text/html' }))
    setFrame({ url, nonce, hostNonce })
    return () => { if (url.startsWith('blob:')) URL.revokeObjectURL(url) }
  }, [])

  useEffect(() => {
    if (frame === undefined || typeof window === 'undefined') return undefined
    const nonce = frame.nonce
    const listener = (event) => {
      const sourceWindow = iframeRef.current?.contentWindow
      if (!sourceWindow || event.source !== sourceWindow) return
      if (canvasHtmlReadyReportOf(event.data, nonce, expectedPingRef.current)) {
        expectedPingRef.current = undefined
        readyCountRef.current += 1
        if (restoreTimerRef.current !== undefined) {
          clearTimeout(restoreTimerRef.current)
          restoreTimerRef.current = undefined
        }
        setReady(true)
        return
      }
      const report = canvasErrorReportOf(event.data, nonce)
      if (report !== undefined) {
        if (report.kind === 'resource' && streamingRef.current) streamResourceRef.current.add(report.message)
        const next = recordCanvasError(errorsRef.current, report)
        errorsRef.current = next
        setErrors(next)
        return
      }
      const resized = canvasResizeReportOf(event.data, nonce)
      if (resized !== undefined) {
        setInlineHeight(resized.height)
        setInlineOverflow(resized.overflow === true)
      }
    }
    window.addEventListener('message', listener)
    return () => window.removeEventListener('message', listener)
  }, [frame])

  const onFrameLoad = useCallback(() => {
    if (frame === undefined) return
    const seen = readyCountRef.current
    if (restoreTimerRef.current !== undefined) clearTimeout(restoreTimerRef.current)
    const pingId = makeNonce()
    expectedPingRef.current = pingId
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: CANVAS_HTML_PING_EVENT, nonce: frame.hostNonce, pingId }, '*')
    } catch {
      // Ignore transient detached frame states.
    }
    restoreTimerRef.current = setTimeout(() => {
      restoreTimerRef.current = undefined
      if (readyCountRef.current !== seen) return
      setReady(false)
      if (restoreSeqRef.current >= INLINE_HTML_MAX_RESTORES) {
        const next = recordCanvasError(errorsRef.current, { kind: 'error', message: 'Inline card frame stopped responding after navigation.' })
        errorsRef.current = next
        setErrors(next)
        return
      }
      setRestoreSeq(value => value + 1)
    }, INLINE_HTML_RESTORE_GRACE_MS)
  }, [frame])

  useEffect(() => () => {
    if (restoreTimerRef.current !== undefined) clearTimeout(restoreTimerRef.current)
  }, [])

  useEffect(() => {
    if (streaming || streamResourceRef.current.size === 0) return
    const dropped = streamResourceRef.current
    streamResourceRef.current = new Set()
    const next = errorsRef.current.filter(error => !dropped.has(error.message))
    errorsRef.current = next
    setErrors(next)
  }, [streaming])

  const dv = useDvBridge({
    iframeRef,
    nonce: frame?.nonce,
    hostNonce: frame?.hostNonce,
    live: frame !== undefined && ready,
    input,
    ...(props.inputActions !== undefined ? { inputActions: props.inputActions } : {}),
    ...(props.openSidebar !== undefined ? { openSidebar: props.openSidebar } : {}),
    reportError: (report) => {
      const next = recordCanvasError(errorsRef.current, report)
      errorsRef.current = next
      setErrors(next)
    },
  })

  useEffect(() => {
    if (frame === undefined || !ready) return
    const target = iframeRef.current?.contentWindow
    if (!target) return
    const body = oversized ? html.slice(0, INLINE_HTML_MAX_CHARS) : html
    const final = !streaming && !oversized
    try {
      target.postMessage({ type: CANVAS_HTML_EVENT, nonce: frame.hostNonce, html: body, final }, '*')
    } catch {
      // Ignore transient detached frame states.
    }
  }, [frame, ready, html, streaming, oversized])

  useEffect(() => {
    if (!oversized) return
    const message = t('canvasHtmlTooLarge', { limit: INLINE_HTML_MAX_CHARS })
    if (errorsRef.current.some(error => error.message === message)) return
    const next = recordCanvasError(errorsRef.current, { kind: 'error', message })
    errorsRef.current = next
    setErrors(next)
  }, [oversized, t])

  const pushTheme = useCanvasThemeBridge(iframeRef, rootRef, frame?.hostNonce, frame !== undefined && ready)
  useEffect(() => {
    if (ready) pushTheme()
  }, [ready, pushTheme])

  const shellStyle = props.preferredWidth !== undefined ? { maxWidth: `${props.preferredWidth}px` } : undefined
  const frameStyle = {
    height: `${inlineHeight}px`,
    ...(inlineOverflow ? { overflowY: 'auto' } : {}),
  }
  return (
    <div className="dvui-canvas-inline-shell" {...(shellStyle !== undefined ? { style: shellStyle } : {})} data-deep-view-inline-html="">
      <DvuiRoot ref={rootRef} className="dvui-canvas dvui-canvas-inline">
        {frame === undefined
          ? <p className="dvui-canvas-status" role="status">{t('canvasLoading')}</p>
          : (
            <iframe
              key={`${frame.url}:${restoreSeq}`}
              ref={iframeRef}
              onLoad={onFrameLoad}
              className="dvui-canvas-frame dvui-canvas-frame-inline"
              style={frameStyle}
              src={frame.url}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              title={t('canvasFrame')}
              data-deep-view-inline-html-frame=""
              data-card-sizing="content"
            />
          )}
        <CanvasErrorBar
          errors={errors}
          path=""
          reportKey="canvasInlineReport"
          t={t}
          input={input}
          {...(props.inputActions !== undefined ? { inputActions: props.inputActions } : {})}
        />
        {dv.status ? <p className={dv.status.tone === 'alert' ? 'dvui-tool-error' : 'dvui-status'} role={dv.status.tone === 'alert' ? 'alert' : 'status'}>{t(dv.status.copyKey)}</p> : null}
        {dv.draft.pending !== undefined ? (
          <ComposerDraftChoice
            t={t}
            onReplace={() => { dv.resolveDraft(true) }}
            onAppend={() => { dv.resolveDraft(false) }}
            onCancel={dv.cancelDraft}
          />
        ) : null}
      </DvuiRoot>
    </div>
  )
}
