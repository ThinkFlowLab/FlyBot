// Inline `deepui-html` Markdown fence renderer.
// Adapted from @klarkxy/dsh-deep-view (Apache-2.0).
import React from 'react'
import { uiEn } from '../copy.js'
import { InlineHtmlCard } from './canvas/InlineHtmlCard.jsx'
import { DvuiRoot, english } from './ui.jsx'

const defaultHtmlT = (key, params) => english(uiEn[key] ?? key, params)

export function DeepViewHtmlFence(props) {
  const t = props.t ?? defaultHtmlT
  if (props.code.trim() === '') {
    if (!props.streaming) return null
    return (
      <DvuiRoot className="dvui-fence dvui-fence-pending" role="status" aria-label={t('preparing')}>
        <span className="dvui-fence-hint">{t('preparing')}</span>
      </DvuiRoot>
    )
  }
  return (
    <InlineHtmlCard
      html={props.code}
      streaming={props.streaming}
      t={t}
      {...(props.inputActions !== undefined ? { inputActions: props.inputActions } : {})}
      {...(props.useInput !== undefined ? { useInput: props.useInput } : {})}
      {...(props.preferredWidth !== undefined ? { preferredWidth: props.preferredWidth } : {})}
    />
  )
}
