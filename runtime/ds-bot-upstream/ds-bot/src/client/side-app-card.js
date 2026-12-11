// The chat row an `open_canvas` / `open_reader` call leaves: which file, and a button
// that opens it again. Everything it needs is in the call's own arguments and result, so
// a row from an earlier part draws the same, and a click reopens it with the host
// proving the file again.
import { createElement as h } from 'react'
import { CanvasIcon, ReaderIcon } from './side-app-icons.js'
import { descriptorFromResult } from './side-apps.js'
import { contentText } from './text.js'
import { t } from './i18n.js'
import { DeepViewRow } from './ui/deep-view.js'

const APPS = { open_canvas: { app: 'canvas', Icon: CanvasIcon, name: 'Canvas app' }, open_reader: { app: 'reader', Icon: ReaderIcon, name: 'Reader app' } }
export const isOpenTool = tool => Object.hasOwn(APPS, tool)

export function SideAppCard({ tool, done, isError, content, arg, sessionId, actions }) {
  const meta = APPS[tool]
  if (!meta) return null
  const descriptor = done && !isError ? descriptorFromResult(contentText(content)) : undefined
  const path = descriptor?.displayPath ?? arg('path') ?? ''
  const failed = done && (isError === true || descriptor === undefined)
  const reopen = () => {
    if (!descriptor) return
    void Promise.resolve(actions.openSideApp(sessionId, descriptor, { reopen: true })).catch(error => actions.reportError?.(error, 'side-app-open'))
  }
  return h(DeepViewRow, {
    className: 'bt-sapp-card',
    icon: meta.Icon,
    label: path.split('/').pop() || t(meta.name),
    summary: failed ? t("Couldn't open {path}", { path }) : done ? path : t('Opening {path}…', { path }),
    phase: done ? 'end' : 'start',
    isError: failed,
    headerAction: descriptor
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: reopen }, t('Open'))
      : null,
    dataAttrs: { 'data-failed': failed || undefined, 'data-app': meta.app },
  })
}
