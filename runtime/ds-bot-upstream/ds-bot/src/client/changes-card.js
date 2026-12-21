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

function ChangesFilePath({ path }) {
  const raw = String(path ?? '')
  const trimmed = raw.replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (sep >= 0 && sep < raw.length - 1) {
    const dir = raw.slice(0, sep + 1)
    const base = raw.slice(sep + 1)
    return h('span', { className: 'bt-changes-path' },
      h('span', { className: 'bt-changes-dir' },
        h(MiddleEllipsis, { text: dir, kind: 'path', minLength: 14, title: null })),
      base.length > 26
        ? h('span', { className: 'bt-changes-base' },
            h(MiddleEllipsis, { text: base, kind: 'path', minLength: 26, title: null }))
        : h('span', { className: 'bt-changes-base' }, base))
  }
  return h('span', { className: 'bt-changes-base' },
    h(MiddleEllipsis, { text: raw, kind: 'path', minLength: 20, title: null }))
}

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
    collapsible: false,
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
      name: h(ChangesFilePath, { path: file.path }),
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
.bt-changes-row{width:max-content;max-width:min(600px,100%);margin:4px 0 0}
body:not([data-bt-layout=flat]) .bt-group-msg>.bt-changes-row{margin:4px 0 0 30px}
.bt-changes-row .dsb-tool-dot{display:none}
.bt-changes-row .dsb-tool-head{gap:6px}
.bt-changes-row .dsb-tool-body{padding:6px 10px 8px}
.bt-changes-add{color:var(--bt-green);font-variant-numeric:tabular-nums;font-size:12px}
.bt-changes-del{color:var(--bt-danger);font-variant-numeric:tabular-nums;font-size:12px}
.bt-changes-files{display:flex;flex-wrap:wrap;align-items:center;gap:5px 6px;min-width:0;color:var(--bt-ink-2)}
.bt-changes-file{font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:min(320px,100%)}
.bt-changes-file-btn{display:inline-flex;align-items:baseline;min-width:0;padding:2px 8px;margin:0;border:0;border-radius:6px;background:color-mix(in srgb,var(--bt-ink) 5%,transparent);box-shadow:inset 0 0 0 .5px var(--bt-line);color:var(--bt-ink);text-align:left;cursor:pointer;transition:background-color .12s ease,color .12s ease,box-shadow .12s ease}
.bt-changes-file-btn:hover{background:var(--bt-hover);box-shadow:inset 0 0 0 .5px var(--bt-line-2);color:var(--bt-accent)}
.bt-changes-file-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-changes-path{display:inline-flex;align-items:baseline;min-width:0;max-width:100%}
.bt-changes-dir{flex:0 1 auto;min-width:0;max-width:150px;color:var(--bt-ink-3);overflow:hidden}
.bt-changes-base{flex:0 1 auto;min-width:0;color:inherit;font-weight:500}
.bt-changes-file-btn:hover .bt-changes-dir{color:color-mix(in srgb,var(--bt-accent) 72%,var(--bt-ink-3))}
.bt-changes-more{font-family:inherit;background:transparent;color:var(--bt-ink-2);font-weight:500}
[data-bt-layout=flat] .bt-changes-row{margin-left:0}
@media (max-width:640px){body:not([data-bt-layout=flat]) .bt-group-msg>.bt-changes-row,.bt-changes-row{margin-left:0}}
`
