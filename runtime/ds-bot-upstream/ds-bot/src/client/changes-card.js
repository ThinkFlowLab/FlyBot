// A group opens the Bot's conversation and its recorded turn in DSH's review tab.
import { createElement as h } from 'react'
import { DiffIcon } from './icons.js'
import { t } from './i18n.js'
import { MiddleEllipsis } from './ui/controls.js'
import { DeepViewRow } from './ui/deep-view.js'
import { DeepViewFileRows } from './ui/deep-view-blocks.js'

// The names a row shows before it counts the rest. Three fits one line at the width a
// group bubble has, even in the flat layout.
const NAMES = 3

export function ChangesCard({ changes, actions }) {
  if (changes === null || typeof changes !== 'object') return null
  const files = Array.isArray(changes.files) ? changes.files : []
  if (files.length === 0) return null
  const total = Number.isInteger(changes.total) ? changes.total : files.length
  const added = Number.isInteger(changes.added) ? changes.added : 0
  const deleted = Number.isInteger(changes.deleted) ? changes.deleted : 0
  const shown = files.slice(0, NAMES)
  const rest = Math.max(0, total - shown.length)
  return h(DeepViewRow, {
    className: 'bt-changes-row',
    headClassName: 'bt-changes',
    headDataAttrs: { 'data-bt-changes': '' },
    headTitle: t('Review these changes'),
    icon: h(DiffIcon),
    label: t(total === 1 ? '{count} file changed' : '{count} files changed', { count: total }),
    badges: [
      added > 0 ? h('span', { key: 'add', className: 'bt-changes-add' }, `+${added}`) : null,
      deleted > 0 ? h('span', { key: 'del', className: 'bt-changes-del' }, `−${deleted}`) : null,
    ].filter(Boolean),
    expanded: true,
    hasBody: true,
    showChevron: false,
    onToggle: () => actions.openChanges?.(changes),
  },
  h(DeepViewFileRows, {
    variant: 'chips',
    collapseAt: NAMES,
    moreCount: rest,
    files: shown.map((file, index) => ({
      key: `${file.index ?? index}:${file.path}`,
      index: Number.isInteger(file.index) ? file.index : index,
      path: file.path,
      name: h(MiddleEllipsis, { text: file.path, kind: 'path', title: null }),
      rawPath: file.rawPath ?? file.path,
    })),
    onOpen: (file) => actions.openChanges?.({
      ...changes,
      initialFileIndex: file.index,
      initialPath: file.rawPath,
    }),
    onMore: () => actions.openChanges?.(changes),
  }))
}

export const CHANGES_CSS = `
.bt-changes-row{width:max-content;max-width:min(560px,100%);margin:6px 0 0 30px}
.bt-changes-row .dsb-tool-dot{display:none}
.bt-changes-row .dsb-tool-head{gap:6px}
.bt-changes-row .dsb-tool-body{padding:4px 10px 7px}
.bt-changes-add{color:var(--bt-green);font-variant-numeric:tabular-nums;font-size:12px}
.bt-changes-del{color:var(--bt-danger);font-variant-numeric:tabular-nums;font-size:12px}
.bt-changes-files{display:flex;flex-wrap:wrap;gap:2px 8px;min-width:0;color:var(--bt-ink-2)}
.bt-changes-file{font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px}
.bt-changes-file-btn{padding:1px 4px;margin:-1px -4px;border:0;border-radius:6px;background:none;color:inherit;text-align:left;cursor:pointer}
.bt-changes-file-btn:hover{background:var(--bt-hover);color:var(--bt-accent)}
.bt-changes-file-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-changes-more{font-family:inherit}
[data-bt-layout=flat] .bt-changes-row{margin-left:0}
@media (max-width:640px){.bt-changes-row{margin-left:0}}
`
