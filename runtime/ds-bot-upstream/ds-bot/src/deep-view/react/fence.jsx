// Inline deepui/deep-view Markdown fence renderer.
// Adapted from @klarkxy/dsh-deep-view (Apache-2.0).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { validateViewAnswer } from '../core/index.js'
import { compileDeepUi } from '../parser.js'
import { answerText } from '../answer-text.js'
import { uiEn } from '../copy.js'
import { fillComposerDraft } from '../draft.js'
import { ComposerDraftChoice, useComposerDraftFill } from './draft-fill.jsx'
import { readLegacyFence } from '../legacy.js'
import { LegacyViewCard, WidgetCard, settledCardSummary } from './widget.jsx'
import { CheckIcon, DvuiRoot, english, useViewUi } from './ui.jsx'
import { createViewT } from '../view-keys.js'
import { createWorkspaceImageResolver, getWorkspaceImageReader } from '../workspace-image.js'

const defaultFenceT = (key, params) => english(uiEn[key] ?? key, params)

export const fenceViewT = t => createViewT(t, true)

function langTitle(code) {
  const lang = /^[ \t]*title[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/m.exec(code)
  if (!lang) return undefined
  if (lang[1] !== undefined) {
    try {
      const title = JSON.parse(`"${lang[1]}"`)
      return typeof title === 'string' ? title : undefined
    } catch {
      return undefined
    }
  }
  return (lang[2] ?? '').replace(/\\(.)/g, (_, char) => (char === 'n' ? '\n' : char === 't' ? '\t' : char))
}

export function streamTitle(code) {
  const lang = langTitle(code)
  if (lang !== undefined) return lang
  const json = /"title"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(code)
  if (!json) return undefined
  try {
    const title = JSON.parse(`"${json[1]}"`)
    return typeof title === 'string' ? title : undefined
  } catch {
    return undefined
  }
}

export function DeepViewFence(props) {
  const ui = useViewUi()
  const t = props.t ?? defaultFenceT
  const Markdown = props.Markdown ?? ui.Markdown
  const streamOwner = useRef(null)
  if (streamOwner.current === null) streamOwner.current = {}
  const compiled = useMemo(
    () => compileDeepUi(props.code, !props.streaming, streamOwner.current),
    [props.code, props.streaming],
  )
  const current = compiled.state === 'complete' ? compiled.shown : compiled.state === 'partial' ? compiled.shown : undefined
  const currentSkeletons = compiled.state === 'partial' ? compiled.skeletons ?? [] : []
  const lastGood = useRef(undefined)
  if (current !== undefined) lastGood.current = { shown: current, skeletons: currentSkeletons, code: props.code }
  if (lastGood.current !== undefined && !props.code.startsWith(lastGood.current.code)) lastGood.current = undefined
  const shown = current ?? (props.streaming ? lastGood.current?.shown : undefined)
  const skeletons = current !== undefined ? currentSkeletons : props.streaming ? lastGood.current?.skeletons ?? [] : []
  const viewT = useMemo(() => fenceViewT(t), [t])
  const autoResolveImage = useMemo(
    () => (props.resolveImage || props.sessionId === undefined ? undefined : createWorkspaceImageResolver(getWorkspaceImageReader, props.sessionId)),
    [props.resolveImage, props.sessionId],
  )
  useEffect(() => () => autoResolveImage?.dispose(), [autoResolveImage])
  const resolveImage = props.resolveImage ?? autoResolveImage
  const labels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
    footnotes: t('footnotes'),
  }), [t])
  const input = props.useInput?.(value => value) ?? { draft: '', phase: 'plain' }
  const askFill = useComposerDraftFill(input, props.inputActions)
  const [askStatus, setAskStatus] = useState(undefined)
  const onAsk = useCallback((text) => {
    const outcome = askFill.request(text)
    setAskStatus(outcome === 'filled' ? 'filled' : outcome === 'rejected' ? 'fillFailed' : undefined)
  }, [askFill])
  const settleAsk = (replace) => { setAskStatus(askFill.resolve(replace) ? 'filled' : 'fillFailed') }
  const [status, setStatus] = useState(null)
  const [draftChoice, setDraftChoice] = useState(null)
  const [filledAnswer, setFilledAnswer] = useState(null)
  const [collapsed, setCollapsed] = useState(false)
  const canFill = props.inputActions !== undefined
  const fill = useCallback((choice, replace = false) => {
    if (!shown) return
    const checked = validateViewAnswer(shown.view, choice.action, choice.values)
    if (checked.error !== undefined) {
      setStatus({ state: 'failed', text: String(checked.error) })
      setDraftChoice(null)
      return
    }
    const text = answerText(shown, choice.action, checked)
    const accepted = fillComposerDraft(input, props.inputActions, text, replace)
    setStatus(accepted ? { state: 'filled' } : { state: 'fillFailed' })
    if (accepted) {
      setFilledAnswer({ id: 'fence', action: choice.action, values: checked })
      setCollapsed(true)
    }
    setDraftChoice(null)
  }, [shown, input, props.inputActions])
  const onFillDraft = useCallback((action, values) => {
    if (input.draft.trim() !== '') setDraftChoice({ action, values })
    else fill({ action, values })
  }, [input.draft, fill])

  if (compiled.state !== 'complete' && !props.streaming) {
    const legacy = readLegacyFence(props.code)
    if (legacy) {
      return (
        <DvuiRoot className="dvui-fence">
          <LegacyViewCard legacy={legacy} t={viewT}>{props.children}</LegacyViewCard>
        </DvuiRoot>
      )
    }
    const detail = compiled.state === 'invalid' && compiled.error ? `${t('invalid')} — ${compiled.error}` : t('invalid')
    return (
      <DvuiRoot className="dvui-fence dvui-fence-failed" role="group" aria-label={t('invalid')}>
        <p className="dvui-tool-error" role="status">{detail}</p>
        {props.children ? <details className="dvui-fence-source"><summary>{t('code')}</summary><div className="dvui-fence-code">{props.children}</div></details> : null}
      </DvuiRoot>
    )
  }
  if (!shown) {
    const title = (compiled.state === 'partial' ? compiled.title : undefined) ?? streamTitle(props.code)
    return (
      <DvuiRoot className="dvui-fence dvui-fence-pending" role="status" aria-label={title ?? t('preparing')}>
        {title ? <p className="dvui-fence-title">{title}</p> : null}
        <span className="dvui-fence-hint">{t('preparing')}</span>
      </DvuiRoot>
    )
  }
  return (
    <DvuiRoot className={`dvui-fence dvui-fence-card${filledAnswer && collapsed ? ' dvui-fence-collapsed' : ''}`}>
      {filledAnswer ? (
        <button type="button" className="dvui-settled-bar" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
          <span className="dvui-settled-check" aria-hidden="true"><CheckIcon /></span>
          <span className="dvui-settled-text">{`${settledCardSummary(shown.title, shown.view, filledAnswer, viewT)} · ${t('filled')}`}</span>
          <span className="dvui-settled-toggle">{collapsed ? viewT('Expand') : viewT('Collapse')}</span>
        </button>
      ) : null}
      <WidgetCard
        title={shown.title}
        view={shown.view}
        ButtonComponent={props.ButtonComponent}
        onFillDraft={canFill && !props.streaming ? onFillDraft : undefined}
        onAsk={canFill ? onAsk : undefined}
        localOnly={!canFill || props.streaming}
        skeletons={skeletons}
        streaming={props.streaming}
        t={viewT}
        labels={labels}
        Markdown={Markdown}
        resolveImage={resolveImage}
        actions={{ copyMarkdown: true }}
      />
      {status ? (
        <p className={status.state === 'filled' ? 'dvui-status' : 'dvui-tool-error'} role={status.state === 'filled' ? 'status' : 'alert'}>
          {status.state === 'filled' ? t('filled') : status.state === 'fillFailed' ? t('fillFailed') : status.text}
        </p>
      ) : null}
      {askStatus ? <p className={askStatus === 'filled' ? 'dvui-status' : 'dvui-tool-error'} role={askStatus === 'filled' ? 'status' : 'alert'}>{t(askStatus)}</p> : null}
      {askFill.pending !== undefined ? (
        <ComposerDraftChoice
          t={t}
          onReplace={() => { settleAsk(true) }}
          onAppend={() => { settleAsk(false) }}
          onCancel={() => { askFill.cancel(); setAskStatus(undefined) }}
        />
      ) : null}
      {draftChoice ? (
        <div className="dvui-draft-choice" role="group" aria-label={t('draftConflict')}>
          <p>{t('draftConflict')}</p>
          <div className="dvui-actions">
            <button type="button" className="dvui-submit dv-q-submit" onClick={() => void fill(draftChoice, true)}>{t('replaceDraft')}</button>
            <button type="button" className="dvui-button dv-q-btn" onClick={() => void fill(draftChoice)}>{t('appendDraft')}</button>
            <button type="button" className="dvui-button dv-q-btn" onClick={() => setDraftChoice(null)}>{t('cancel')}</button>
          </div>
        </div>
      ) : null}
    </DvuiRoot>
  )
}
