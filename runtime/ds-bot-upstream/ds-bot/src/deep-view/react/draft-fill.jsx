// Shared composer draft-conflict prompt and hook for Deep View cards and inline HTML cards.
import React, { useCallback, useRef, useState } from 'react'
import { fillComposerDraft } from '../draft.js'

export function useComposerDraftFill(input, inputActions) {
  const [pending, setPending] = useState(undefined)
  const inputRef = useRef(input)
  inputRef.current = input
  const actionsRef = useRef(inputActions)
  actionsRef.current = inputActions
  const request = useCallback((text) => {
    if (actionsRef.current === undefined) return 'rejected'
    if (inputRef.current.draft.trim() !== '') {
      setPending(text)
      return 'pending'
    }
    return fillComposerDraft(inputRef.current, actionsRef.current, text, false) ? 'filled' : 'rejected'
  }, [])
  const resolve = useCallback((replace) => {
    const text = pending
    setPending(undefined)
    if (text === undefined) return false
    return fillComposerDraft(inputRef.current, actionsRef.current, text, replace)
  }, [pending])
  const cancel = useCallback(() => {
    setPending(undefined)
  }, [])
  return { pending, request, resolve, cancel }
}

export function ComposerDraftChoice(props) {
  const { t, onReplace, onAppend, onCancel } = props
  return (
    <div className="dvui-draft-choice" role="group" aria-label={t('draftConflict')}>
      <p>{t('draftConflict')}</p>
      <div className="dvui-actions">
        <button type="button" className="dvui-submit dv-q-submit" onClick={onReplace}>{t('replaceDraft')}</button>
        <button type="button" className="dvui-button dv-q-btn" onClick={onAppend}>{t('appendDraft')}</button>
        <button type="button" className="dvui-button dv-q-btn" onClick={onCancel}>{t('cancel')}</button>
      </div>
    </div>
  )
}
