// Workspace right-panel body and tab builders hosted inside unified `BotPanel`:
// File Tree, Multi-Format Document Preview, Turn Changes Diff Review, Interactive
// Terminal, and `sidebar.right.pane.tab` plugin slot support.
import { createElement as h, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { call, callKeepalive } from '../../../ds-bot/src/client/api.js'
import { fileSizeText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, DiffIcon, FileIcon, FolderIcon, SearchIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { CanvasIcon, ReaderIcon } from '../../../ds-bot/src/client/side-app-icons.js'
import { fileAppForPath } from '../../../ds-bot/src/client/side-apps.js'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { STORAGE } from '../../../ds-bot/src/client/storage.js'
import { ChangesReview } from './changes-review.js'
import { FilePreview, OpenInAppMenu } from './file-preview.js'
import { defaultSlots, RIGHT_PANE_TAB_SLOT, SlotComponent, SlotErrorBoundary, useSlotEntries } from './slots.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'
import { setActiveWorkspaceDrag } from './workspace-drag.js'
export { buildWorkspacePluginMenuItems, buildWorkspaceTabs } from './right-panel-tabs.js'
const WorkspaceTerminal = createRetryableLazy(
  createChunkLoader(() => import('./workspace-terminal.js'), /\/workspace-terminal(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.WorkspaceTerminal,
)

const RefreshIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M15.5 10a5.5 5.5 0 1 1-1.6-3.9' }), h('path', { d: 'M15.5 3.5v3.5H12' }))

const OpenExternalIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

const CollapseAllIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M6 5l4 3.5L14 5' }), h('path', { d: 'M6 15l4-3.5L14 15' }))

const MentionFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('circle', { cx: 10, cy: 10, r: 2.75 }), h('path', { d: 'M12.75 10v1.25a1.75 1.75 0 0 0 3.5 0V10a6.25 6.25 0 1 0-2.4 4.95' }))

const CodeFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M7 6.5L3.5 10 7 13.5' }), h('path', { d: 'M13 6.5L16.5 10 13 13.5' }), h('path', { d: 'M11 4.5L9 15.5' }))

const MarkdownFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('rect', { x: 3, y: 4.5, width: 14, height: 11, rx: 1.8 }), h('path', { d: 'M5.5 12.5V7.5l2.25 2.5L10 7.5v5' }), h('path', { d: 'M13.5 7.5v5m0 0-1.6-1.6m1.6 1.6 1.6-1.6' }))

const ImageFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('rect', { x: 3.5, y: 4, width: 13, height: 12, rx: 1.8 }), h('circle', { cx: 7.5, cy: 8, r: 1.2 }), h('path', { d: 'M4 14l3.8-3.8 2.6 2.6 2-2L16 14.5' }))

const PdfFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M5.5 3.5h6l3.5 3.5v9.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1z' }), h('path', { d: 'M11.5 3.5V7H15' }), h('path', { d: 'M7.5 12.5h5' }), h('path', { d: 'M7.5 10h2.5' }))

const SpreadsheetFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('rect', { x: 3.5, y: 4, width: 13, height: 12, rx: 1.8 }), h('path', { d: 'M3.5 8h13M3.5 12h13M8.5 4v12' }))

const JsonFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M7.5 4.5c-1.5 0-2 .8-2 2v1.8c0 1-.5 1.7-1.5 1.7 1 0 1.5.7 1.5 1.7v1.8c0 1.2.5 2 2 2' }), h('path', { d: 'M12.5 4.5c1.5 0 2 .8 2 2v1.8c0 1 .5 1.7 1.5 1.7-1 0-1.5.7-1.5 1.7v1.8c0 1.2-.5 2-2 2' }))

const ArchiveFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('rect', { x: 3.5, y: 4, width: 13, height: 12, rx: 1.8 }), h('path', { d: 'M3.5 8h13M10 8v8M8.5 11h3' }))

const MediaFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('rect', { x: 3.5, y: 4.5, width: 13, height: 11, rx: 1.8 }), h('path', { d: 'M8.5 8l4 2-4 2V8z' }))

const DatabaseFileIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('ellipse', { cx: 10, cy: 5.5, rx: 5.5, ry: 2 }), h('path', { d: 'M4.5 5.5v9c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2v-9' }), h('path', { d: 'M4.5 10c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2' }))

const CODE_ICON_EXTS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'py', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'm', 'mm', 'cs', 'php', 'sh', 'zsh', 'bash', 'fish', 'ps1', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'xhtml', 'sql', 'vue', 'svelte', 'astro', 'graphql', 'gql', 'lua', 'zig', 'dart', 'r', 'pl', 'scala', 'ex', 'exs', 'erl', 'hs', 'clj', 'groovy', 'gradle', 'nix', 'proto', 'tex', 'diff', 'patch', 'tf', 'hcl', 'ipynb'])
const MD_ICON_EXTS = new Set(['md', 'mdx', 'markdown'])
const IMG_ICON_EXTS = new Set(['png', 'apng', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'svg', 'bmp', 'ico', 'cur', 'avif'])
const SHEET_ICON_EXTS = new Set(['csv', 'tsv', 'xlsx', 'xls', 'xlsm', 'ods'])
const JSON_ICON_EXTS = new Set(['json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'geojson', 'yaml', 'yml', 'toml'])
const DOC_ICON_EXTS = new Set(['pdf', 'docx', 'doc', 'odt', 'rtf', 'epub', 'pptx', 'ppt', 'odp', 'eml'])
const ARCHIVE_ICON_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'jar', 'war', 'whl', 'vsix', 'apk', 'ipa', 'nupkg', 'xpi', 'crx'])
const MEDIA_ICON_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv', '3gp', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'weba', 'mka', 'aif', 'aiff', 'caf'])
const DB_ICON_EXTS = new Set(['sqlite', 'sqlite3', 'db'])

export function fileIconCategory(name, kind = 'file') {
  if (kind === 'dir') return 'folder'
  const lower = String(name ?? '').toLowerCase()
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.') || lower === 'makefile' || lower === 'containerfile' || lower === 'justfile') return 'code'
  const dot = lower.lastIndexOf('.')
  const ext = dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : ''
  if (DOC_ICON_EXTS.has(ext)) return 'pdf'
  if (MD_ICON_EXTS.has(ext)) return 'markdown'
  if (IMG_ICON_EXTS.has(ext)) return 'image'
  if (SHEET_ICON_EXTS.has(ext)) return 'spreadsheet'
  if (DB_ICON_EXTS.has(ext)) return 'database'
  if (ARCHIVE_ICON_EXTS.has(ext)) return 'archive'
  if (MEDIA_ICON_EXTS.has(ext)) return 'media'
  if (JSON_ICON_EXTS.has(ext)) return 'json'
  if (CODE_ICON_EXTS.has(ext)) return 'code'
  return 'file'
}

function FileTypeGlyph({ name, kind = 'file' }) {
  switch (fileIconCategory(name, kind)) {
    case 'folder': return h(FolderIcon)
    case 'markdown': return h(MarkdownFileIcon)
    case 'image': return h(ImageFileIcon)
    case 'pdf': return h(PdfFileIcon)
    case 'spreadsheet': return h(SpreadsheetFileIcon)
    case 'database': return h(DatabaseFileIcon)
    case 'archive': return h(ArchiveFileIcon)
    case 'media': return h(MediaFileIcon)
    case 'json': return h(JsonFileIcon)
    case 'code': return h(CodeFileIcon)
    default: return h(FileIcon)
  }
}

export function formatWorkspaceFileMention(relPath) {
  const clean = String(relPath ?? '').trim()
  if (!clean) return ''
  return /\s/.test(clean) ? `@"${clean}" ` : `@${clean} `
}

const MAX_TREE_DEPTH = 32
const PREVIEW_CHUNK_BYTES = 512 * 1024

function joinDisplayPath(root, rel) {
  if (!root) return rel || ''
  if (!rel) return root
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const cleanRel = rel.replace(/^[\\/]+/, '').split('/').join(sep)
  return `${cleanRoot}${sep}${cleanRel}`
}

function resolvePluginTabs(pluginEntries) {
  if (!Array.isArray(pluginEntries)) return []
  return pluginEntries
    .filter(entry => entry && typeof entry.id === 'string' && entry.component)
    .map(entry => ({
      id: `plugin:${entry.id}`,
      slotId: entry.id,
      pluginId: entry.pluginId ?? entry.meta?.pluginId ?? null,
      runtime: entry.runtime ?? entry.meta?.runtime ?? null,
      onRetry: typeof entry.onRetry === 'function' ? entry.onRetry : null,
      label: typeof entry.meta?.label === 'function' ? entry.meta.label() : (entry.meta?.label ?? entry.id),
      icon: entry.meta?.icon ?? FileIcon,
      component: entry.component,
      entry,
      teamOnly: entry.meta?.teamOnly === true,
      closable: true,
    }))
}

function isPreviewTabId(id) {
  return id === 'preview' || (typeof id === 'string' && id.startsWith('preview:'))
}

function resolveOpenPreviews(panel) {
  const out = []
  const seen = new Set()
  const previews = panel?.previews && typeof panel.previews === 'object' ? panel.previews : null
  for (const id of openTabIds(panel)) {
    if (seen.has(id) || !isPreviewTabId(id)) continue
    const entry = previews?.[id]
    if (entry && typeof entry.path === 'string' && entry.path !== '') {
      seen.add(id)
      out.push({
        id,
        path: entry.path,
        line: entry.line ?? null,
        endLine: entry.endLine ?? null,
        lineNonce: entry.lineNonce ?? 0,
        sessionId: entry.sessionId ?? null,
        botId: entry.botId ?? null,
        root: entry.root ?? null,
        fallback: typeof entry.fallback === 'function' ? entry.fallback : null,
        virtual: entry.virtual === true,
        kind: typeof entry.kind === 'string' ? entry.kind : null,
        text: typeof entry.text === 'string' ? entry.text : null,
      })
    } else if (id === 'preview' && typeof panel?.file === 'string' && panel.file !== '') {
      seen.add(id)
      out.push({
        id: 'preview',
        path: panel.file,
        line: panel.fileLine ?? null,
        endLine: panel.fileEndLine ?? null,
        lineNonce: 0,
        sessionId: panel.fileSessionId ?? null,
        root: panel.fileRoot ?? null,
        fallback: typeof panel.fileFallback === 'function' ? panel.fileFallback : null,
      })
    }
  }
  return out
}

function openTabIds(panel) {
  if (!panel || typeof panel !== 'object') return []
  if (Array.isArray(panel.tabs)) return panel.tabs.filter(id => typeof id === 'string' && id !== '')
  return typeof panel.tab === 'string' && panel.tab !== '' ? [panel.tab] : []
}

function TreeBranch({
  entries,
  depth,
  ancestors,
  expanded,
  childrenByPath,
  loadingDirs,
  truncatedDirs,
  loadingMoreDirs,
  selectedPath,
  highlightedDir,
  menuPath,
  filter,
  sessionId = '',
  rootPath = '',
  onToggleDir,
  onLoadMoreDir,
  onSelectFile,
  onContextMenu,
}) {
  if (depth >= MAX_TREE_DEPTH) return []
  const needle = filter.trim().toLowerCase()
  const rows = []
  const canDrag = Boolean(rootPath)
  const canDragOut = Boolean(rootPath && typeof window !== 'undefined' && typeof window.dsBotApp?.startDrag === 'function')
  const startDragPath = (event, entry) => {
    if (!canDrag) return
    const relPath = entry.path
    const payload = {
      sessionId: sessionId ?? '',
      path: relPath,
      root: rootPath,
      kind: entry.kind,
    }
    setActiveWorkspaceDrag(payload)
    if (event.dataTransfer) {
      try {
        event.dataTransfer.setData('application/x-dsb-workspace-file', JSON.stringify(payload))
        event.dataTransfer.setData('text/plain', formatWorkspaceFileMention(relPath).trim())
        event.dataTransfer.effectAllowed = 'copy'
      } catch { /* ignore synthetic dataTransfer errors */ }
    }
    if (canDragOut) {
      event.preventDefault()
      window.dsBotApp.startDrag({ sessionId: sessionId ?? '', path: relPath, expectedRoot: rootPath })
    }
  }
  const onRowKeyDown = (event, entry, isOpen, isCyclic) => {
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault()
      const rect = event.currentTarget?.getBoundingClientRect?.()
      onContextMenu(entry, rect ? Math.round(rect.left + 24) : 16, rect ? Math.round(rect.bottom + 4) : 16, event.currentTarget)
      return
    }
    const listEl = event.currentTarget?.closest?.('[role="tree"]')
    if (!listEl || typeof listEl.querySelectorAll !== 'function') return
    const items = Array.from(listEl.querySelectorAll('[role="treeitem"]'))
    const idx = items.indexOf(event.currentTarget)
    if (idx < 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[Math.min(idx + 1, items.length - 1)]?.focus?.()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[Math.max(idx - 1, 0)]?.focus?.()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus?.()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus?.()
    } else if (event.key === 'ArrowRight' && entry.kind === 'dir') {
      event.preventDefault()
      if (!isOpen && !isCyclic) {
        onToggleDir(entry.path)
      } else if (isOpen && idx + 1 < items.length) {
        const nextPath = items[idx + 1]?.getAttribute?.('data-tree-path') ?? ''
        if (nextPath.startsWith(`${entry.path}/`)) items[idx + 1]?.focus?.()
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (entry.kind === 'dir' && isOpen) {
        onToggleDir(entry.path)
      } else {
        const parent = parentRelDir(entry.path)
        if (parent) {
          const parentRow = items.find(el => el.getAttribute?.('data-tree-path') === parent)
          parentRow?.focus?.()
        }
      }
    }
  }
  for (const entry of entries) {
    if (entry.kind === 'dir') {
      const path = entry.path
      const isCyclic = ancestors.has(path)
      const isOpen = !isCyclic && expanded.has(path)
      const subEntries = childrenByPath[path]
      const matchesSelf = needle === '' || entry.name.toLowerCase().includes(needle)
      let childRows = []
      if (isOpen && Array.isArray(subEntries)) {
        const nextAncestors = new Set(ancestors)
        nextAncestors.add(path)
        childRows = TreeBranch({
          entries: subEntries,
          depth: depth + 1,
          ancestors: nextAncestors,
          expanded,
          childrenByPath,
          loadingDirs,
          truncatedDirs,
          loadingMoreDirs,
          selectedPath,
          highlightedDir,
          menuPath,
          filter,
          sessionId,
          rootPath,
          onToggleDir,
          onLoadMoreDir,
          onSelectFile,
          onContextMenu,
        })
      }
      if (!matchesSelf && childRows.length === 0) continue
      rows.push(h('button', {
        key: `dir:${depth}:${path}:${entry.name}`,
        type: 'button',
        role: 'treeitem',
        className: 'dsb-ft-row is-dir',
        'data-tree-path': path,
        'data-revealed': highlightedDir === path ? '' : undefined,
        style: { paddingLeft: `${10 + depth * 14}px` },
        'aria-expanded': isOpen,
        'data-path': path,
        'data-menu-open': menuPath === path ? '' : undefined,
        draggable: canDrag || undefined,
        onDragStart: canDrag ? (event => startDragPath(event, entry)) : undefined,
        onClick: () => { if (!isCyclic) onToggleDir(path) },
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          onContextMenu(entry, event.clientX, event.clientY, event.currentTarget)
        },
        onKeyDown: event => onRowKeyDown(event, entry, isOpen, isCyclic),
      },
      h('span', { className: 'dsb-ft-chev', 'data-open': isOpen || undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
      h('span', { className: 'dsb-ft-ico', 'data-file-icon': 'folder', 'aria-hidden': true }, h(FolderIcon)),
      h('span', { className: 'dsb-ft-name', title: path }, entry.name),
      loadingDirs.has(path) ? h('span', { className: 'dsb-ft-meta' }, '…') : null))
      if (isOpen && childRows.length > 0) rows.push(...childRows)
      if (isOpen && truncatedDirs?.has(path)) {
        const remaining = truncatedDirs.get(path)
        const loadingMore = loadingMoreDirs?.has(path) === true
        rows.push(h('button', {
          key: `trunc:${depth}:${path}`,
          type: 'button',
          className: 'dsb-ft-more',
          style: { paddingLeft: `${26 + depth * 14}px` },
          disabled: loadingMore,
          onClick: () => onLoadMoreDir?.(path),
        }, loadingMore
          ? t('Loading…')
          : (Number.isInteger(remaining) && remaining > 0 ? t('Load more ({count} remaining)', { count: remaining }) : t('Load more'))))
      }
    } else {
      if (needle !== '' && !entry.name.toLowerCase().includes(needle) && !entry.path.toLowerCase().includes(needle)) continue
      rows.push(h('button', {
        key: `file:${depth}:${entry.path}:${entry.name}`,
        type: 'button',
        role: 'treeitem',
        className: 'dsb-ft-row is-file',
        'data-tree-path': entry.path,
        style: { paddingLeft: `${26 + depth * 14}px` },
        'aria-current': selectedPath === entry.path ? 'true' : undefined,
        'data-path': entry.path,
        'data-menu-open': menuPath === entry.path ? '' : undefined,
        draggable: canDrag || undefined,
        onDragStart: canDrag ? (event => startDragPath(event, entry)) : undefined,
        onClick: () => onSelectFile(entry.path),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          onContextMenu(entry, event.clientX, event.clientY, event.currentTarget)
        },
        onKeyDown: event => onRowKeyDown(event, entry, false, false),
      },
      h('span', { className: 'dsb-ft-ico', 'data-file-icon': fileIconCategory(entry.name, 'file'), 'aria-hidden': true }, h(FileTypeGlyph, { name: entry.name, kind: 'file' })),
      h('span', { className: 'dsb-ft-name', title: entry.path }, entry.name),
      Number.isFinite(entry.size) ? h('span', { className: 'dsb-ft-meta' }, fileSizeText(entry.size)) : null))
    }
  }
  return rows
}

const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:(?:\/|$)/
const isAbsoluteFsPath = (value) => {
  if (typeof value !== 'string') return false
  const norm = value.trim().replace(/\\/g, '/')
  return norm.startsWith('/') || WINDOWS_DRIVE_ABS_RE.test(norm) || /^~\//.test(norm)
}
const REVEAL_HIGHLIGHT_MS = 1800

function hasEscapingDotDot(relPath) {
  let depth = 0
  for (const seg of relPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      depth -= 1
      if (depth < 0) return true
    } else {
      depth += 1
    }
  }
  return false
}

function collapseRelativeSegments(relPath) {
  const out = []
  for (const seg of relPath.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length === 0) return null
      out.pop()
    } else {
      out.push(seg)
    }
  }
  return out.join('/')
}

function normalizeFsPath(value) {
  if (typeof value !== 'string') return ''
  const s = value.trim().replace(/\\/g, '/')
  if (s === '') return ''
  if (/^\/+$/.test(s)) return '/'
  if (/^[A-Za-z]:\/+$/.test(s)) return `${s.slice(0, 2)}/`
  return s.replace(/\/+$/, '')
}

/**
 * Resolves a folder reveal target against the workspace root.
 * Returns `{ status: 'ok', path }` (workspace-relative path, `''` for root)
 * or `{ status: 'outside', raw }` when an absolute path or `..` traversal escapes the root.
 */
export function normalizeRevealPath(raw, rootPath) {
  if (typeof raw !== 'string') return { status: 'ok', path: '' }
  const p = normalizeFsPath(raw)
  if (p === '' || p === '.') return { status: 'ok', path: '' }

  const isWinAbs = WINDOWS_DRIVE_ABS_RE.test(p)
  const isPosixAbs = p.startsWith('/')
  if (isWinAbs || isPosixAbs) {
    const normRoot = normalizeFsPath(rootPath)
    if (normRoot === '') return { status: 'outside', raw: p }
    const caseInsensitive = isWinAbs || WINDOWS_DRIVE_ABS_RE.test(normRoot)
    const cmpPath = caseInsensitive ? p.toLowerCase() : p
    const cmpRoot = caseInsensitive ? normRoot.toLowerCase() : normRoot
    const rootPrefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`
    if (cmpPath !== cmpRoot && !cmpPath.startsWith(rootPrefix)) {
      return { status: 'outside', raw: p }
    }
    const remainder = p.slice(normRoot.length).replace(/^\/+/, '')
    if (remainder === '') return { status: 'ok', path: '' }
    const collapsed = collapseRelativeSegments(remainder)
    return collapsed === null ? { status: 'outside', raw: p } : { status: 'ok', path: collapsed }
  }

  if (hasEscapingDotDot(p)) return { status: 'outside', raw: p }
  const collapsed = collapseRelativeSegments(p)
  return collapsed === null ? { status: 'outside', raw: p } : { status: 'ok', path: collapsed }
}

const sideAppIconOf = app => (typeof app?.icon === 'function' ? app.icon : app?.id === 'canvas' ? CanvasIcon : app?.id === 'reader' ? ReaderIcon : FileIcon)

function FileTreeContextMenu({ menu, expanded, isSearchMode = false, openApps = [], defaultAppId = null, onOpen, onOpenInSideApp = null, onToggleDir, onOpenSearchDir = null, onReveal, onOpenDefault, onOpenInApp, onMentionFile = null, onCopyPath, onCopyRelativePath, onClose }) {
  const open = Boolean(menu)
  const [shown, leaving] = useLinger(open, 120)
  const lastMenuRef = useRef(menu)
  if (menu) lastMenuRef.current = menu
  const activeMenu = menu ?? lastMenuRef.current

  const ref = useRef(null)
  const triggerRef = useRef(null)
  const [place, setPlace] = useState(() => ({ left: activeMenu?.x ?? 16, top: activeMenu?.y ?? 16 }))
  const tick = useViewport(shown)

  useEffect(() => {
    if (!open) return
    triggerRef.current = menu?.trigger ?? (typeof document === 'undefined' ? null : document.activeElement)
  }, [open, menu])

  const closeWithFocus = useCallback(() => {
    const prev = triggerRef.current
    onClose()
    if (prev && prev.isConnected !== false && typeof prev.focus === 'function') {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => prev.focus())
      else prev.focus()
    }
  }, [onClose])

  useEscape(closeWithFocus, open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (!(event.target instanceof Element) || !event.target.closest('.dsb-ft-menu')) onClose()
    }
    const onKey = (event) => {
      stepMenuFocus(ref.current, event, triggerRef.current)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, onClose])

  useLayoutEffect(() => {
    if (!shown || !activeMenu) return
    const box = ref.current?.getBoundingClientRect?.()
    if (!box) {
      setPlace({ left: activeMenu.x, top: activeMenu.y })
      return
    }
    setPlace({
      left: Math.max(8, Math.min(activeMenu.x, window.innerWidth - box.width - 8)),
      top: Math.max(8, Math.min(activeMenu.y, viewBottom() - box.height - 8)),
    })
  }, [shown, activeMenu?.x, activeMenu?.y, tick])

  if (!shown || !activeMenu) return null
  const entry = activeMenu.entry
  const isDir = entry.kind === 'dir'
  const isOpen = isDir && expanded.has(entry.path)
  const run = fn => () => { onClose(); fn() }

  const appItems = openApps.length > 0 && typeof onOpenInApp === 'function'
    ? [
        { sep: true },
        ...openApps.map(app => ({
          key: `app:${app.id}`,
          icon: app.category === 'terminal' ? TerminalIcon : OpenExternalIcon,
          label: t('Open in {app}', { app: app.name }),
          checked: app.id === defaultAppId,
          onClick: run(() => onOpenInApp(app.id, entry.path, activeMenu.root, entry.kind)),
        })),
      ]
    : []

  const mentionItem = typeof onMentionFile === 'function'
    ? [{ key: 'mention', icon: MentionFileIcon, label: t('Mention in chat'), onClick: run(() => onMentionFile(entry.path)) }]
    : []

  const sideApp = !isDir && typeof onOpenInSideApp === 'function' ? fileAppForPath(entry.path) : undefined
  const sideAppItem = sideApp
    ? [{ key: `side-app:${sideApp.id}`, icon: sideAppIconOf(sideApp), label: t('Open in {app}', { app: sideApp.title ?? sideApp.id }), onClick: run(() => onOpenInSideApp(sideApp.id, entry.path, activeMenu.root)) }]
    : []

  const items = isDir
    ? [
        isSearchMode && onOpenSearchDir
          ? { key: 'open-in-tree', icon: FolderIcon, label: t('Open'), onClick: run(() => onOpenSearchDir(entry.path)) }
          : { key: 'toggle', icon: ChevronRightIcon, label: isOpen ? t('Collapse') : t('Expand'), onClick: run(() => onToggleDir(entry.path)) },
        ...mentionItem,
        { key: 'reveal', icon: FolderIcon, label: t('Show in folder'), onClick: run(() => onReveal(entry.path, activeMenu.root)) },
        ...appItems,
        { sep: true },
        { key: 'copy-path', icon: CopyIcon, label: t('Copy path'), onClick: run(() => onCopyPath(entry.path, activeMenu.root)) },
        { key: 'copy-rel', icon: CopyIcon, label: t('Copy relative path'), onClick: run(() => onCopyRelativePath(entry.path)) },
      ]
    : [
        { key: 'open', icon: FileIcon, label: t('Open'), onClick: run(() => onOpen(entry.path)) },
        ...sideAppItem,
        ...mentionItem,
        { key: 'reveal', icon: FolderIcon, label: t('Show in folder'), onClick: run(() => onReveal(entry.path, activeMenu.root)) },
        { key: 'open-app', icon: OpenExternalIcon, label: t('Open in default app'), onClick: run(() => onOpenDefault(entry.path, activeMenu.root)) },
        ...appItems,
        { sep: true },
        { key: 'copy-path', icon: CopyIcon, label: t('Copy path'), onClick: run(() => onCopyPath(entry.path, activeMenu.root)) },
        { key: 'copy-rel', icon: CopyIcon, label: t('Copy relative path'), onClick: run(() => onCopyRelativePath(entry.path)) },
      ]

  const node = h('div', {
    ref,
    className: 'bt-menu dsb-ft-menu',
    role: 'menu',
    'aria-label': entry.name,
    'data-leaving': leaving ? '' : undefined,
    style: place,
  },
  items.map((item, idx) => (item.sep
    ? h('div', { key: `sep:${idx}`, className: 'bt-menu-sep', role: 'separator' })
    : h('button', {
      key: item.key,
      type: 'button',
      role: 'menuitem',
      className: 'bt-menu-item',
      'data-ft-action': item.key,
      'data-default': item.checked ? '' : undefined,
      onClick: item.onClick,
    },
    h(item.icon),
    h('span', { className: item.checked !== undefined ? 'dsb-ft-openapp-item-name' : undefined }, item.label),
    item.checked ? h(CheckIcon) : null))))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

function WorkspaceRootMenu({ open, anchorRef, roots, activeRoot, onSelect, onClose }) {
  const [shown, leaving] = useLinger(open, 120)
  const menuRef = useRef(null)
  const restoreFocusRef = useRef(true)
  const [place, setPlace] = useState({ left: 16, top: 16, maxHeight: 320 })
  const tick = useViewport(shown)

  const closeWithFocus = useCallback(() => {
    restoreFocusRef.current = true
    onClose()
  }, [onClose])
  const closeWithoutFocus = useCallback(() => {
    restoreFocusRef.current = false
    onClose()
  }, [onClose])

  useEscape(closeWithFocus, open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    restoreFocusRef.current = true
    const down = (event) => {
      if (menuRef.current?.contains?.(event.target)) return
      if (anchorRef?.current?.contains?.(event.target)) return
      closeWithoutFocus()
    }
    const key = (event) => {
      if (event.key === 'Tab') { closeWithoutFocus(); return }
      if (stepMenuFocus(menuRef.current, event)) event.preventDefault()
    }
    document.addEventListener?.('pointerdown', down, true)
    document.addEventListener?.('keydown', key)
    return () => {
      document.removeEventListener?.('pointerdown', down, true)
      document.removeEventListener?.('keydown', key)
    }
  }, [open, anchorRef, closeWithoutFocus])

  useEffect(() => {
    if (!open) return undefined
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { menuRef.current?.querySelector?.('[role="menuitemradio"]')?.focus?.() })
      : null
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (restoreFocusRef.current) anchorRef?.current?.focus?.()
    }
  }, [open, anchorRef])

  useLayoutEffect(() => {
    if (!shown) return
    const trigger = anchorRef?.current?.getBoundingClientRect?.()
    const box = menuRef.current?.getBoundingClientRect?.()
    const vw = typeof window !== 'undefined' ? window.innerWidth : 800
    const vh = viewBottom()
    const width = box?.width || 240
    const rawHeight = box?.height || Math.min(320, Math.max(48, roots.length * 44 + 12))
    const margin = 8
    const anchorLeft = trigger?.left ?? margin
    const anchorBottom = trigger?.bottom ?? 48
    const anchorTop = trigger?.top ?? 20
    const spaceBelow = Math.max(0, vh - anchorBottom - 4 - margin)
    const spaceAbove = Math.max(0, anchorTop - 4 - margin)
    const openUp = rawHeight > spaceBelow && spaceAbove > spaceBelow
    const maxHeight = Math.max(80, Math.min(360, openUp ? spaceAbove : spaceBelow))
    const renderedHeight = Math.min(rawHeight, maxHeight)
    const top = openUp
      ? Math.max(margin, anchorTop - 4 - renderedHeight)
      : Math.max(margin, Math.min(anchorBottom + 4, vh - renderedHeight - margin))
    const left = Math.max(margin, Math.min(anchorLeft, vw - width - margin))
    setPlace({ left, top, maxHeight })
  }, [shown, anchorRef, roots.length, tick])

  if (!shown || roots.length === 0) return null

  const node = h('div', {
    ref: menuRef,
    className: 'bt-menu dsb-ft-root-menu',
    role: 'menu',
    'aria-label': t('Workspace folders'),
    'data-leaving': leaving ? '' : undefined,
    style: place,
  },
  roots.map((entry) => {
    const selected = entry.path === activeRoot
    return h('button', {
      key: entry.path,
      type: 'button',
      role: 'menuitemradio',
      'aria-checked': selected,
      className: 'bt-menu-item dsb-ft-root-item',
      title: entry.path,
      onClick: () => onSelect(entry.path),
    },
    h('span', { className: 'dsb-ft-root-item-copy' },
      h('span', { className: 'dsb-ft-root-item-top' },
        h('span', { className: 'dsb-ft-root-item-name' }, entry.name),
        entry.primary ? h('span', { className: 'bt-tag dsb-ft-root-primary' }, t('Working folder')) : null),
      h('span', { className: 'dsb-ft-root-item-path' }, entry.path)),
    selected ? h(CheckIcon) : null)
  }))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

const AUTO_REFRESH_STORAGE_KEY = STORAGE.previewAutoRefresh

function readSavedAutoRefresh() {
  try { return globalThis.localStorage?.getItem(AUTO_REFRESH_STORAGE_KEY) === '1' } catch { return false }
}

function writeSavedAutoRefresh(value) {
  try { globalThis.localStorage?.setItem(AUTO_REFRESH_STORAGE_KEY, value ? '1' : '0') } catch { /* ignore storage errors */ }
}

function parentRelDir(relPath) {
  if (typeof relPath !== 'string' || relPath === '') return ''
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const slash = norm.lastIndexOf('/')
  return slash > 0 ? norm.slice(0, slash) : ''
}

function resolvePreviewRelPath(entry, fileState, activeWatchRoot) {
  if (fileState?.data?.outsideWorkspace === true) return ''
  const loaded = fileState?.path === entry?.path && typeof fileState?.data?.path === 'string'
    ? fileState.data.path
    : ''
  if (loaded !== '') return loaded.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const raw = typeof entry?.path === 'string' ? entry.path : ''
  if (raw === '') return ''
  const norm = normalizeRevealPath(raw, entry?.root || activeWatchRoot || '')
  return norm.status === 'ok' ? norm.path : ''
}

function previewMatchesChange(entry, changeData, activeWatchRoot, fileState = null) {
  if (!entry?.path || !changeData || fileState?.data?.outsideWorkspace === true) return false
  const entryRoot = fileState?.data?.root || entry.root || activeWatchRoot || ''
  if (changeData.root && entryRoot && changeData.root !== entryRoot) return false
  if (changeData.overflow === true) return true
  const paths = Array.isArray(changeData.paths) ? changeData.paths : []
  if (paths.length === 0) return true
  const normTarget = resolvePreviewRelPath(entry, fileState, changeData.root || activeWatchRoot)
  if (normTarget === '') return false
  const targetParent = parentRelDir(normTarget)
  for (const raw of paths) {
    const p = String(raw ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (p === '' || p === normTarget || (targetParent !== '' && p === targetParent)) return true
  }
  return false
}

function searchIncompleteMessage(searchState) {
  if (searchState.cancelled) return t('Search cancelled — showing partial results')
  const reasons = Array.isArray(searchState.incompleteReasons) ? searchState.incompleteReasons : []
  if (reasons.includes('permission') || reasons.includes('unreadable')) {
    return t('Some folders could not be read — results may be incomplete')
  }
  return t('Results may be incomplete')
}

function FileTree({ sessionId, feed, actions, selectedPath, revealDir = null, revealNonce = 0, refreshNonce = 0, onOpenFile, onOpenInSideApp = null, active = true, activeRoot = '', folderScopeKey = '', onActiveRootChange = null, onRootsChange = null }) {
  const [rootInfo, setRootInfo] = useState({ root: '', rootName: '', roots: [], missing: false, truncated: false, total: null })
  const [childrenByPath, setChildrenByPath] = useState({})
  const [truncatedDirs, setTruncatedDirs] = useState(() => new Map())
  const [loadingMoreDirs, setLoadingMoreDirs] = useState(() => new Set())
  const [expanded, setExpanded] = useState(() => new Set())
  const [loadingDirs, setLoadingDirs] = useState(() => new Set())
  const [includeHidden, setIncludeHidden] = useState(false)
  const [respectGitignore, setRespectGitignore] = useState(true)
  const [filter, setFilter] = useState('')
  const [searchRefreshNonce, setSearchRefreshNonce] = useState(0)
  const [searchState, setSearchState] = useState({
    query: '',
    entries: [],
    searching: false,
    done: true,
    cancelled: false,
    incomplete: false,
    incompleteReasons: [],
    error: '',
  })
  const [highlightedDir, setHighlightedDir] = useState(null)
  const [revealNotice, setRevealNotice] = useState('')
  const [error, setError] = useState('')
  const [menu, setMenu] = useState(null)
  const [openApps, setOpenApps] = useState([])
  const [dirDefaults, setDirDefaults] = useState(() => ({}))
  const [appMenuOpen, setAppMenuOpen] = useState(false)
  const [rootMenuOpen, setRootMenuOpen] = useState(false)
  const appMenuRef = useRef(null)
  const rootMenuRef = useRef(null)
  const genRef = useRef(0)
  const searchRunRef = useRef(0)
  const searchAbortRef = useRef(null)
  const searchIdRef = useRef(null)
  const listRef = useRef(null)
  const handledRevealNonceRef = useRef(0)
  const pendingHiddenRevealRef = useRef(null)
  const highlightTimerRef = useRef(null)
  const watchIdRef = useRef(null)
  const watchRecursiveRef = useRef(true)
  const syncedDirsKeyRef = useRef('')
  const prevSessionRef = useRef(sessionId)
  const prevRootSelRef = useRef(activeRoot)
  const prevActiveRef = useRef(active)

  const rootPathRef = useRef('')
  rootPathRef.current = rootInfo.root
  const rootsRef = useRef([])
  rootsRef.current = rootInfo.roots
  const activeRootRef = useRef(activeRoot)
  activeRootRef.current = activeRoot
  const onActiveRootChangeRef = useRef(onActiveRootChange)
  onActiveRootChangeRef.current = onActiveRootChange
  const onRootsChangeRef = useRef(onRootsChange)
  onRootsChangeRef.current = onRootsChange
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const childrenByPathRef = useRef(childrenByPath)
  childrenByPathRef.current = childrenByPath
  const loadingMoreRef = useRef(loadingMoreDirs)
  loadingMoreRef.current = loadingMoreDirs

  const flashHighlightedDir = useCallback((dirPath) => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    setHighlightedDir(dirPath)
    if (dirPath !== null) {
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null
        setHighlightedDir(cur => (cur === dirPath ? null : cur))
      }, REVEAL_HIGHLIGHT_MS)
    }
  }, [])

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
  }, [])

  const loadDir = useCallback(async (dirPath, gen, { silent = false, hiddenOverride, rootOverride } = {}) => {
    const showHidden = hiddenOverride ?? includeHidden
    const requestedRoot = rootOverride !== undefined ? rootOverride : activeRootRef.current
    if (!silent) setLoadingDirs(current => new Set(current).add(dirPath))
    try {
      const expectedRoot = dirPath !== '' && rootPathRef.current ? rootPathRef.current : undefined
      const res = await call('workspace-list', {
        sessionId,
        path: dirPath,
        includeHidden: showHidden,
        ...(requestedRoot ? { root: requestedRoot } : {}),
        ...(expectedRoot ? { expectedRoot } : {}),
      })
      if (genRef.current !== gen) return { ok: false, stale: false }
      if (dirPath === '') {
        const nextRoots = Array.isArray(res.roots) && res.roots.length > 0
          ? res.roots
          : (res.root ? [{ path: res.root, name: res.rootName || res.root, primary: true }] : [])
        rootPathRef.current = res.root ?? ''
        rootsRef.current = nextRoots
        const loadedCount = Array.isArray(res.entries) ? res.entries.length : 0
        const totalCount = Number.isInteger(res.total) ? res.total : null
        setRootInfo({
          root: res.root ?? '',
          rootName: res.rootName ?? '',
          roots: nextRoots,
          missing: res.missing === true,
          truncated: res.truncated === true,
          total: totalCount ?? (res.truncated === true ? null : loadedCount),
        })
        onRootsChangeRef.current?.(nextRoots)
      } else {
        const loadedCount = Array.isArray(res.entries) ? res.entries.length : 0
        const remaining = Number.isInteger(res.total) ? Math.max(0, res.total - loadedCount) : null
        setTruncatedDirs((current) => {
          const isTrunc = res.truncated === true
          if (!isTrunc && !current.has(dirPath)) return current
          if (isTrunc && current.get(dirPath) === remaining) return current
          const next = new Map(current)
          if (isTrunc) next.set(dirPath, remaining)
          else next.delete(dirPath)
          return next
        })
      }
      setChildrenByPath(current => ({ ...current, [dirPath]: res.entries ?? [] }))
      setError('')
      return { ok: true, root: res.root ?? '', res }
    } catch (failure) {
      if (genRef.current !== gen) return { ok: false, stale: false }
      if (dirPath === '' && requestedRoot !== '' && failure?.code === 'bot/refused') {
        // The previously selected extra folder was removed from this Bot or group; fall back to primary.
        activeRootRef.current = ''
        onActiveRootChangeRef.current?.('')
        return await loadDir('', gen, { silent, hiddenOverride, rootOverride: '' })
      }
      const message = hostText(failure?.message ?? String(failure))
      if (dirPath !== '' && failure?.code === 'bot/stale') {
        return { ok: false, stale: true, error: message }
      }
      if (dirPath !== '' && (failure?.code === 'bot/not-found' || failure?.code === 'bot/invalid')) {
        // Expanded folder was deleted or replaced; drop it cleanly without disturbing sibling state.
        if (expandedRef.current.has(dirPath)) {
          const next = new Set(expandedRef.current)
          next.delete(dirPath)
          expandedRef.current = next
        }
        setExpanded((current) => {
          if (!current.has(dirPath)) return current
          const next = new Set(current)
          next.delete(dirPath)
          return next
        })
        setChildrenByPath((current) => {
          if (!Object.hasOwn(current, dirPath)) return current
          const next = { ...current }
          delete next[dirPath]
          return next
        })
        setTruncatedDirs((current) => {
          if (!current.has(dirPath)) return current
          const next = new Map(current)
          next.delete(dirPath)
          return next
        })
        return { ok: false, removed: true, error: message }
      }
      if (dirPath === '') setError(message)
      return { ok: false, error: message }
    } finally {
      if (!silent && genRef.current === gen) {
        setLoadingDirs((current) => {
          if (!current.has(dirPath)) return current
          const next = new Set(current)
          next.delete(dirPath)
          return next
        })
      }
    }
  }, [sessionId, includeHidden])

  const loadMoreDir = useCallback(async (dirPath) => {
    if (loadingMoreRef.current.has(dirPath)) return
    const existing = childrenByPathRef.current[dirPath] ?? []
    const gen = genRef.current
    const requestedRoot = activeRootRef.current || rootPathRef.current || ''
    const expectedRoot = rootPathRef.current || undefined
    setLoadingMoreDirs(current => new Set(current).add(dirPath))
    try {
      const res = await call('workspace-list', {
        sessionId,
        path: dirPath,
        includeHidden,
        offset: existing.length,
        ...(requestedRoot ? { root: requestedRoot } : {}),
        ...(expectedRoot ? { expectedRoot } : {}),
      })
      if (genRef.current !== gen) return
      const incoming = Array.isArray(res.entries) ? res.entries : []
      const baseSnapshot = childrenByPathRef.current[dirPath] ?? existing
      const seenSnapshot = new Set(baseSnapshot.map(entry => entry.path))
      const appendedCount = incoming.filter(entry => !seenSnapshot.has(entry.path)).length
      const mergedCount = baseSnapshot.length + appendedCount
      setChildrenByPath((current) => {
        const base = current[dirPath] ?? []
        const seen = new Set(base.map(entry => entry.path))
        const appended = incoming.filter(entry => !seen.has(entry.path))
        return appended.length > 0 ? { ...current, [dirPath]: [...base, ...appended] } : current
      })
      const totalCount = Number.isInteger(res.total) ? res.total : null
      const stillTrunc = res.truncated === true && incoming.length > 0
      if (dirPath === '') {
        setRootInfo(current => ({
          ...current,
          truncated: stillTrunc,
          total: totalCount ?? current.total,
        }))
      } else {
        const remaining = totalCount !== null ? Math.max(0, totalCount - mergedCount) : null
        setTruncatedDirs((current) => {
          const next = new Map(current)
          if (stillTrunc) next.set(dirPath, remaining)
          else next.delete(dirPath)
          return next
        })
      }
    } catch {
      // Keep already loaded entries intact on transient errors.
    } finally {
      if (genRef.current === gen) {
        setLoadingMoreDirs((current) => {
          if (!current.has(dirPath)) return current
          const next = new Set(current)
          next.delete(dirPath)
          return next
        })
      }
    }
  }, [sessionId, includeHidden])

  const refreshTree = useCallback(async ({ silent = false, reset = false } = {}) => {
    const gen = ++genRef.current
    const scrollTop = listRef.current?.scrollTop ?? 0
    const prevRoot = rootPathRef.current
    if (reset) {
      rootPathRef.current = ''
      expandedRef.current = new Set()
      setChildrenByPath({})
      setTruncatedDirs(new Map())
      setLoadingMoreDirs(new Set())
      setExpanded(new Set())
      setLoadingDirs(new Set())
      flashHighlightedDir(null)
      setError('')
      await loadDir('', gen, { silent: false })
      return
    }
    const rootRes = await loadDir('', gen, { silent })
    if (genRef.current !== gen || !rootRes?.ok) return
    if (prevRoot && rootRes.root && rootRes.root !== prevRoot) {
      // Workspace root changed (e.g. working_directory moved); reset stale expanded paths.
      expandedRef.current = new Set()
      setExpanded(new Set())
      setTruncatedDirs(new Map())
      setLoadingMoreDirs(new Set())
      flashHighlightedDir(null)
      setChildrenByPath(current => (Object.hasOwn(current, '') ? { '': current[''] } : {}))
      return
    }
    // Drop cached listings of collapsed folders so reopening them never serves stale entries.
    const openDirs = [...expandedRef.current].sort((a, b) => a.split('/').length - b.split('/').length)
    setChildrenByPath((current) => {
      const next = {}
      if (Object.hasOwn(current, '')) next[''] = current['']
      for (const dir of openDirs) {
        if (Object.hasOwn(current, dir)) next[dir] = current[dir]
      }
      return next
    })
    if (openDirs.length > 0) {
      await Promise.all(openDirs.map(dir => loadDir(dir, gen, { silent: true })))
    }
    if (listRef.current && scrollTop > 0) {
      const el = listRef.current
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { el.scrollTop = scrollTop })
      } else {
        el.scrollTop = scrollTop
      }
    }
  }, [loadDir, flashHighlightedDir])

  const refreshTreeRef = useRef(refreshTree)
  refreshTreeRef.current = refreshTree

  useEffect(() => {
    const sessionChanged = prevSessionRef.current !== sessionId
    const rootChanged = prevRootSelRef.current !== activeRoot
    prevSessionRef.current = sessionId
    prevRootSelRef.current = activeRoot
    setMenu(null)
    setRootMenuOpen(false)
    void refreshTree({ silent: false, reset: sessionChanged || rootChanged })
  }, [sessionId, includeHidden, activeRoot, folderScopeKey, refreshTree])

  useEffect(() => {
    setRevealNotice('')
    pendingHiddenRevealRef.current = null
    setAppMenuOpen(false)
    setRootMenuOpen(false)
  }, [sessionId])

  // Load installed editors/terminals and workspace-root default when the Electron bridge is available.
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    if (!bridge || typeof bridge.list !== 'function' || !rootInfo.root) {
      setOpenApps([])
      setDirDefaults({})
      return undefined
    }
    let alive = true
    setDirDefaults({})
    void bridge.list({ sessionId: sessionId ?? '', path: '', expectedRoot: rootInfo.root }).then((res) => {
      if (!alive) return
      setOpenApps(Array.isArray(res?.apps) ? res.apps : [])
      const rootDefault = typeof res?.defaultId === 'string' ? res.defaultId : null
      setDirDefaults(prev => ({ ...prev, '': rootDefault }))
    }).catch(() => {})
    return () => { alive = false }
  }, [sessionId, rootInfo.root])

  // Load the per-directory default app for the right-clicked entry's own folder (via Host canonicalization).
  const menuDirRel = menu?.entry
    ? (menu.entry.kind === 'dir' ? (menu.entry.path || '') : parentRelDir(menu.entry.path))
    : null
  useEffect(() => {
    if (menuDirRel === null || menuDirRel === '') return undefined
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    const expectedRoot = menu?.root || rootInfo.root
    if (!bridge || typeof bridge.list !== 'function' || !expectedRoot) return undefined
    let alive = true
    void bridge.list({ sessionId: sessionId ?? '', path: menuDirRel, expectedRoot }).then((res) => {
      if (!alive) return
      const dirDefault = typeof res?.defaultId === 'string' ? res.defaultId : null
      setDirDefaults(prev => (prev[menuDirRel] === dirDefault ? prev : { ...prev, [menuDirRel]: dirDefault }))
    }).catch(() => {})
    return () => { alive = false }
  }, [menuDirRel, menu?.root, sessionId, rootInfo.root])

  // When returning from a hidden tab (e.g. Preview/Terminal), refresh once cleanly.
  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (!active) {
      setMenu(null)
      setAppMenuOpen(false)
      setRootMenuOpen(false)
      return
    }
    if (!wasActive) {
      void refreshTreeRef.current({ silent: true, reset: false })
    }
  }, [active])

  // Watch the active workspace folder while Files tab is visible; rebind on root changes,
  // renew the watch and refresh on unresumed SSE `hello` reconnects (e.g. after >30 s orphan
  // watch cleanup or Host restart), skip redundant reloads on resumed 6 s rotations, and release on unload.
  useEffect(() => {
    if (!active) return undefined
    let alive = true
    let activeWatchId = null
    let watchGen = 0
    watchIdRef.current = null
    watchRecursiveRef.current = true
    const registerWatch = () => {
      const myWatchGen = ++watchGen
      const initialDirs = [...expandedRef.current].sort()
      syncedDirsKeyRef.current = initialDirs.join('\0')
      void call('workspace-watch', {
        sessionId,
        dirs: initialDirs,
        ...(activeRootRef.current ? { root: activeRootRef.current } : {}),
        ...(rootInfo.root ? { expectedRoot: rootInfo.root } : {}),
      })
        .then((res) => {
          if (!alive || myWatchGen !== watchGen) {
            if (res?.watchId) void call('workspace-unwatch', { watchId: res.watchId }).catch(() => {})
            return
          }
          const prevWatchId = activeWatchId
          activeWatchId = res?.watchId ?? null
          watchIdRef.current = activeWatchId
          watchRecursiveRef.current = res?.recursive === true
          if (prevWatchId && prevWatchId !== activeWatchId) {
            void call('workspace-unwatch', { watchId: prevWatchId }).catch(() => {})
          }
          // Sync folders expanded while the initial non-recursive watch request was still in flight.
          if (activeWatchId && !watchRecursiveRef.current) {
            const currentDirs = [...expandedRef.current].sort()
            const currentKey = currentDirs.join('\0')
            if (currentKey !== syncedDirsKeyRef.current) {
              syncedDirsKeyRef.current = currentKey
              void call('workspace-watch', {
                sessionId,
                watchId: activeWatchId,
                dirs: currentDirs,
                ...(activeRootRef.current ? { root: activeRootRef.current } : {}),
              }).catch(() => {})
            }
          }
        })
        .catch(() => {})
    }
    registerWatch()

    const off = typeof feed?.on === 'function'
      ? feed.on((event, data) => {
        if (!alive) return
        if (event === 'hello') {
          if (data?.resumed !== true) {
            registerWatch()
            if (rootPathRef.current) void refreshTreeRef.current({ silent: true, reset: false })
          }
          return
        }
        if (event !== 'workspace-changed') return
        const ids = Array.isArray(data?.watchIds) ? data.watchIds : (data?.watchId ? [data.watchId] : [])
        if (activeWatchId && ids.length > 0 && !ids.includes(activeWatchId)) return
        if (!activeWatchId && data?.root && rootPathRef.current && data.root !== rootPathRef.current) return
        void refreshTreeRef.current({ silent: true, reset: false })
      })
      : () => {}

    const onUnload = () => {
      const toClose = activeWatchId ?? watchIdRef.current
      if (!toClose) return
      callKeepalive('workspace-unwatch', { watchId: toClose })
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onUnload)
      window.addEventListener('beforeunload', onUnload)
    }

    return () => {
      alive = false
      off()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', onUnload)
        window.removeEventListener('beforeunload', onUnload)
      }
      const toClose = activeWatchId ?? watchIdRef.current
      watchIdRef.current = null
      syncedDirsKeyRef.current = ''
      if (toClose) void call('workspace-unwatch', { watchId: toClose }).catch(() => {})
    }
  }, [sessionId, active, rootInfo.root, feed])

  // On platforms without recursive fs.watch (e.g. Linux), keep expanded directories registered with the watch.
  useEffect(() => {
    if (!active || watchRecursiveRef.current || !watchIdRef.current) return
    const currentDirs = [...expanded].sort()
    const currentKey = currentDirs.join('\0')
    if (currentKey === syncedDirsKeyRef.current) return
    syncedDirsKeyRef.current = currentKey
    void call('workspace-watch', {
      sessionId,
      watchId: watchIdRef.current,
      dirs: currentDirs,
      ...(activeRootRef.current ? { root: activeRootRef.current } : {}),
    }).catch(() => {})
  }, [sessionId, active, expanded])

  // Reveal a referenced folder in the tree: consume each `revealNonce` once so later
  // Hide-dotfiles toggles never replay an old dotfolder reveal.
  useEffect(() => {
    let targetDir = null
    let usingPendingHidden = false
    if (pendingHiddenRevealRef.current !== null && includeHidden) {
      targetDir = pendingHiddenRevealRef.current
      pendingHiddenRevealRef.current = null
      usingPendingHidden = true
    } else if (revealNonce && revealDir !== null && revealNonce !== handledRevealNonceRef.current) {
      handledRevealNonceRef.current = revealNonce
      pendingHiddenRevealRef.current = null
      targetDir = revealDir
    } else {
      return undefined
    }

    let alive = true
    const run = async () => {
      setRevealNotice('')
      if (!rootPathRef.current) {
        let rootRes
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const stepGen = genRef.current
          rootRes = await loadDir('', stepGen)
          if (!alive) return
          if (rootRes.ok || genRef.current === stepGen) break
        }
        if (!rootRes?.ok && rootRes?.error) {
          setRevealNotice(rootRes.error)
          return
        }
      }
      let revealRoot = rootPathRef.current
      let norm = normalizeRevealPath(targetDir, revealRoot)
      if (norm.status === 'outside' && rootsRef.current.length > 1) {
        const byDepth = [...rootsRef.current].sort((a, b) => b.path.length - a.path.length)
        for (const candidate of byDepth) {
          const matched = normalizeRevealPath(targetDir, candidate.path)
          if (matched.status === 'ok') {
            revealRoot = candidate.path
            norm = matched
            activeRootRef.current = candidate.path
            prevRootSelRef.current = candidate.path
            onActiveRootChangeRef.current?.(candidate.path)
            const nextGen = ++genRef.current
            expandedRef.current = new Set()
            setExpanded(new Set())
            setChildrenByPath({})
            setTruncatedDirs(new Map())
            const switched = await loadDir('', nextGen, { silent: false, rootOverride: candidate.path })
            if (!alive) return
            if (!switched?.ok) {
              setRevealNotice(switched?.error || t('Could not open folder'))
              return
            }
            break
          }
        }
      }
      setFilter('')
      if (norm.status === 'outside') {
        flashHighlightedDir(null)
        setRevealNotice(t('Path is outside the workspace folder: {path}', { path: targetDir }))
        return
      }
      const rel = norm.path
      if (rel === '') {
        flashHighlightedDir(null)
        return
      }
      const segments = rel.split('/').filter(Boolean)
      const needsHidden = segments.some(seg => seg.startsWith('.'))
      if (needsHidden && !includeHidden && !usingPendingHidden) {
        pendingHiddenRevealRef.current = targetDir
        setIncludeHidden(true)
        return
      }
      const prefixes = segments.map((_, idx) => segments.slice(0, idx + 1).join('/'))
      const nextExpanded = new Set(expandedRef.current)
      for (const p of prefixes) nextExpanded.add(p)
      expandedRef.current = nextExpanded
      setExpanded((current) => {
        const next = new Set(current)
        for (const p of prefixes) next.add(p)
        return next
      })
      for (const p of prefixes) {
        if (!alive) return
        let loaded
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const stepGen = genRef.current
          loaded = await loadDir(p, stepGen, { hiddenOverride: needsHidden ? true : undefined, rootOverride: revealRoot })
          if (!alive) return
          if (loaded.ok || genRef.current === stepGen) break
        }
        if (!loaded?.ok) {
          if (loaded?.stale) void refreshTreeRef.current({ silent: false, reset: false })
          flashHighlightedDir(null)
          setRevealNotice(loaded?.error || t('Could not open folder'))
          return
        }
      }
      if (!alive) return
      flashHighlightedDir(rel)
      const scrollToRow = () => {
        const rows = listRef.current?.querySelectorAll?.('[data-tree-path]') ?? []
        for (const el of rows) {
          if (el.getAttribute('data-tree-path') === rel) {
            el.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
            break
          }
        }
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scrollToRow)
      else scrollToRow()
    }
    void run()
    return () => { alive = false }
  }, [revealDir, revealNonce, includeHidden, loadDir, flashHighlightedDir])

  const toggleDir = useCallback((dirPath) => {
    setRevealNotice('')
    const isOpen = expandedRef.current.has(dirPath)
    const nextExpanded = new Set(expandedRef.current)
    if (isOpen) nextExpanded.delete(dirPath)
    else nextExpanded.add(dirPath)
    expandedRef.current = nextExpanded
    setExpanded((current) => {
      const next = new Set(current)
      if (isOpen) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
    if (!isOpen) {
      const hasCached = Object.hasOwn(childrenByPath, dirPath)
      void loadDir(dirPath, genRef.current, { silent: hasCached }).then((res) => {
        if (res?.stale) void refreshTree({ silent: false, reset: false })
      })
    }
  }, [childrenByPath, loadDir, refreshTree])

  const collapseAll = useCallback(() => {
    expandedRef.current = new Set()
    setExpanded(new Set())
  }, [])

  const prevRefreshNonceRef = useRef(refreshNonce)
  useEffect(() => {
    if (refreshNonce === prevRefreshNonceRef.current) return
    prevRefreshNonceRef.current = refreshNonce
    setRevealNotice('')
    void refreshTree({ silent: false, reset: false })
    if (filter.trim() !== '') setSearchRefreshNonce(n => n + 1)
  }, [refreshNonce, refreshTree, filter])

  const cancelActiveSearch = useCallback((markCancelled = false) => {
    searchRunRef.current += 1
    if (searchAbortRef.current) {
      searchAbortRef.current.abort()
      searchAbortRef.current = null
    }
    const sid = searchIdRef.current
    searchIdRef.current = null
    if (sid) {
      void call('workspace-search', { sessionId, searchId: sid, cancel: true }).catch(() => {})
    }
    if (markCancelled) {
      setSearchState(cur => (cur.searching
        ? { ...cur, searching: false, done: true, cancelled: true, incomplete: true, incompleteReasons: [...new Set([...cur.incompleteReasons, 'cancelled'])] }
        : cur))
    }
  }, [sessionId])

  // Full-workspace search via `workspace-search`: streams batches progressively without an
  // artificial match cap, respects `.gitignore`, reports incomplete results, and cancels cleanly.
  useEffect(() => {
    const trimmed = filter.trim()
    cancelActiveSearch(false)
    if (trimmed === '') {
      setSearchState({
        query: '',
        entries: [],
        searching: false,
        done: true,
        cancelled: false,
        incomplete: false,
        incompleteReasons: [],
        error: '',
      })
      return undefined
    }
    const runId = ++searchRunRef.current
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    searchAbortRef.current = controller
    setSearchState({
      query: trimmed,
      entries: [],
      searching: true,
      done: false,
      cancelled: false,
      incomplete: false,
      incompleteReasons: [],
      error: '',
    })

    const run = async () => {
      let nextSearchId = ''
      try {
        while (searchRunRef.current === runId) {
          const expectedRoot = rootPathRef.current || undefined
          const selectedRoot = activeRootRef.current || undefined
          const payload = nextSearchId
            ? { sessionId, searchId: nextSearchId, ...(selectedRoot ? { root: selectedRoot } : {}), ...(expectedRoot ? { expectedRoot } : {}) }
            : { sessionId, query: trimmed, includeHidden, ...(respectGitignore ? {} : { respectGitignore: false }), ...(selectedRoot ? { root: selectedRoot } : {}), ...(expectedRoot ? { expectedRoot } : {}) }
          const res = await call('workspace-search', payload, controller?.signal)
          if (searchRunRef.current !== runId) {
            if (res?.searchId && !res.done) {
              void call('workspace-search', { sessionId, searchId: res.searchId, cancel: true }).catch(() => {})
            }
            return
          }
          const batchEntries = Array.isArray(res?.entries) ? res.entries : []
          const done = res?.done !== false
          nextSearchId = !done && typeof res?.searchId === 'string' ? res.searchId : ''
          searchIdRef.current = nextSearchId || null
          const reasons = Array.isArray(res?.incompleteReasons) ? res.incompleteReasons : []
          const incomplete = res?.incomplete === true || res?.truncated === true || reasons.length > 0
          setSearchState(cur => ({
            query: trimmed,
            entries: batchEntries.length > 0 ? [...cur.entries, ...batchEntries] : cur.entries,
            searching: !done,
            done,
            cancelled: res?.cancelled === true,
            incomplete: cur.incomplete || incomplete,
            incompleteReasons: reasons.length > 0 ? [...new Set([...cur.incompleteReasons, ...reasons])] : cur.incompleteReasons,
            error: '',
          }))
          if (done || nextSearchId === '') break
        }
      } catch (failure) {
        if (searchRunRef.current !== runId || failure?.name === 'AbortError') return
        setSearchState(cur => ({
          ...cur,
          searching: false,
          done: true,
          error: hostText(failure?.message ?? String(failure)),
        }))
      } finally {
        if (searchRunRef.current === runId) {
          searchAbortRef.current = null
          searchIdRef.current = null
        }
      }
    }
    void run()
    return () => {
      if (searchRunRef.current === runId) {
        cancelActiveSearch(false)
      }
    }
  }, [filter, sessionId, includeHidden, respectGitignore, rootInfo.root, searchRefreshNonce, cancelActiveSearch])

  const mentionFile = useCallback((relPath) => {
    const text = formatWorkspaceFileMention(relPath)
    if (!text) return
    if (typeof actions?.mentionWorkspaceFile === 'function') {
      actions.mentionWorkspaceFile(sessionId, relPath)
    } else {
      feed?.emit?.('insert-file-mention', { sessionId, path: relPath, text })
    }
  }, [actions, feed, sessionId])

  const openFileTarget = useCallback((path) => {
    setRevealNotice('')
    onOpenFile(rootPathRef.current ? { path, root: rootPathRef.current } : path)
  }, [onOpenFile])

  const openSearchDir = useCallback((dirPath) => {
    setFilter('')
    actions?.revealFolder?.({ path: dirPath, sessionId })
  }, [actions, sessionId])

  const runOpenAction = useCallback((path, action, capturedRoot) => {
    const expectedRoot = capturedRoot || rootPathRef.current || undefined
    const selectedRoot = capturedRoot || activeRootRef.current || undefined
    void call('workspace-open', {
      sessionId,
      path,
      action,
      ...(selectedRoot ? { root: selectedRoot } : {}),
      ...(expectedRoot ? { expectedRoot } : {}),
    }).catch((failure) => {
      if (failure?.code === 'bot/stale') {
        void refreshTreeRef.current({ silent: false, reset: false })
      }
      const msg = hostText(failure?.message ?? String(failure))
      if (actions?.reportError) actions.reportError(failure, 'workspace-open')
      else setError(msg)
    })
  }, [sessionId, actions])

  const copyPath = useCallback((path, relativeOnly, capturedRoot) => {
    const text = relativeOnly ? path : joinDisplayPath(capturedRoot || rootPathRef.current, path)
    void writeClipboard(text).then((ok) => {
      if (ok) actions?.notice?.(relativeOnly ? t('Relative path copied') : t('Path copied'))
    })
  }, [actions])

  const openInAppTarget = useCallback((appId, relPath = '', capturedRoot = '', entryKind = 'dir') => {
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    if (!bridge || typeof bridge.open !== 'function') return
    const root = capturedRoot || rootPathRef.current
    if (!root) return
    const targetDirRel = entryKind === 'dir' ? (relPath || '') : parentRelDir(relPath)
    setAppMenuOpen(false)
    void bridge.open(appId, { sessionId: sessionId ?? '', path: relPath || '', dirPath: '', expectedRoot: root }).then((res) => {
      const nextDefault = typeof res?.defaultId === 'string' ? res.defaultId : appId
      setDirDefaults(prev => (prev[targetDirRel] === nextDefault ? prev : { ...prev, [targetDirRel]: nextDefault }))
    }).catch((failure) => {
      const msg = hostText(failure?.message ?? String(failure))
      if (actions?.reportError) actions.reportError(failure, 'open-in-app')
      else setError(msg)
    })
  }, [sessionId, actions])

  const closeAppMenu = useCallback(() => setAppMenuOpen(false), [])
  const rootDefaultAppId = dirDefaults[''] ?? null
  const defaultApp = openApps.find(app => app.id === rootDefaultAppId) ?? openApps[0] ?? null
  const menuDefaultAppId = menuDirRel !== null && Object.hasOwn(dirDefaults, menuDirRel)
    ? dirDefaults[menuDirRel]
    : (defaultApp?.id ?? null)

  const canDrag = Boolean(rootInfo.root)
  const canDragOut = Boolean(rootInfo.root && typeof window !== 'undefined' && typeof window.dsBotApp?.startDrag === 'function')
  const isSearchingMode = filter.trim() !== ''
  const rootEntries = childrenByPath[''] ?? []
  const rows = isSearchingMode
    ? searchState.entries.map((entry) => {
      const isDir = entry.kind === 'dir'
      const parent = parentRelDir(entry.path)
      return h('button', {
        key: `sr:${entry.kind}:${entry.path}`,
        type: 'button',
        role: 'treeitem',
        className: isDir ? 'dsb-ft-row is-dir is-search-hit' : 'dsb-ft-row is-file is-search-hit',
        'data-tree-path': entry.path,
        'data-path': entry.path,
        'data-menu-open': menu?.entry?.path === entry.path ? '' : undefined,
        'aria-current': !isDir && selectedPath === entry.path ? 'true' : undefined,
        draggable: canDrag || undefined,
        onDragStart: canDrag ? ((event) => {
          const payload = {
            sessionId: sessionId ?? '',
            path: entry.path,
            root: rootInfo.root,
            kind: entry.kind,
          }
          setActiveWorkspaceDrag(payload)
          if (event.dataTransfer) {
            try {
              event.dataTransfer.setData('application/x-dsb-workspace-file', JSON.stringify(payload))
              event.dataTransfer.setData('text/plain', formatWorkspaceFileMention(entry.path).trim())
              event.dataTransfer.effectAllowed = 'copy'
            } catch { /* ignore synthetic dataTransfer errors */ }
          }
          if (canDragOut) {
            event.preventDefault()
            window.dsBotApp.startDrag({ sessionId: sessionId ?? '', path: entry.path, expectedRoot: rootInfo.root })
          }
        }) : undefined,
        onClick: () => { if (isDir) openSearchDir(entry.path); else openFileTarget(entry.path) },
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setMenu({ entry, x: event.clientX, y: event.clientY, trigger: event.currentTarget, root: rootPathRef.current })
        },
        onKeyDown: (event) => {
          const listEl = event.currentTarget?.closest?.('[role="tree"]')
          if (!listEl || typeof listEl.querySelectorAll !== 'function') return
          const items = Array.from(listEl.querySelectorAll('[role="treeitem"]'))
          const idx = items.indexOf(event.currentTarget)
          if (idx < 0) return
          if (event.key === 'ArrowDown') { event.preventDefault(); items[Math.min(idx + 1, items.length - 1)]?.focus?.() }
          else if (event.key === 'ArrowUp') { event.preventDefault(); items[Math.max(idx - 1, 0)]?.focus?.() }
          else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus?.() }
          else if (event.key === 'End') { event.preventDefault(); items[items.length - 1]?.focus?.() }
        },
      },
      h('span', { className: 'dsb-ft-ico', 'data-file-icon': fileIconCategory(entry.name, entry.kind), 'aria-hidden': true }, h(FileTypeGlyph, { name: entry.name, kind: entry.kind })),
      h('span', { className: 'dsb-ft-hit-text' },
        h('span', { className: 'dsb-ft-name', title: entry.path }, entry.name),
        parent ? h('span', { className: 'dsb-ft-sub', title: entry.path }, parent) : null),
      !isDir && Number.isFinite(entry.size) ? h('span', { className: 'dsb-ft-meta' }, fileSizeText(entry.size)) : null)
    })
    : TreeBranch({
      entries: rootEntries,
      depth: 0,
      ancestors: new Set(['']),
      expanded,
      childrenByPath,
      loadingDirs,
      truncatedDirs,
      loadingMoreDirs,
      selectedPath,
      highlightedDir,
      menuPath: menu?.entry?.path ?? null,
      filter: '',
      sessionId,
      rootPath: rootInfo.root,
      onToggleDir: toggleDir,
      onLoadMoreDir: loadMoreDir,
      onSelectFile: openFileTarget,
      onContextMenu: (entry, x, y, trigger) => setMenu({ entry, x, y, trigger, root: rootPathRef.current }),
    })

  const closeRootMenu = useCallback(() => setRootMenuOpen(false), [])
  const selectRoot = useCallback((nextRoot) => {
    setRootMenuOpen(false)
    setRevealNotice('')
    setFilter('')
    const primaryPath = rootInfo.roots.find(entry => entry.primary)?.path ?? ''
    const nextValue = nextRoot === primaryPath ? '' : nextRoot
    if (nextValue === activeRootRef.current) return
    onActiveRootChangeRef.current?.(nextValue)
  }, [rootInfo.roots])
  const multiRoots = rootInfo.roots.length > 1

  return h('div', { className: 'dsb-ft' },
    h('div', { className: 'dsb-ft-bar' },
      multiRoots
        ? h('div', { className: 'dsb-ft-root-wrap' },
          h('button', {
            ref: rootMenuRef,
            type: 'button',
            className: 'dsb-ft-root-btn',
            'aria-haspopup': 'menu',
            'aria-expanded': rootMenuOpen,
            'aria-label': t('Workspace folder: {folder}', { folder: rootInfo.rootName || t('Workspace') }),
            title: rootInfo.root,
            onClick: () => setRootMenuOpen(v => !v),
          },
          h(FolderIcon),
          h('span', { className: 'dsb-ft-root-label' }, rootInfo.rootName || t('Workspace')),
          h('span', { className: 'dsb-ft-root-count' }, String(rootInfo.roots.length)),
          h(ChevronDownIcon)),
          h(WorkspaceRootMenu, {
            open: rootMenuOpen,
            anchorRef: rootMenuRef,
            roots: rootInfo.roots,
            activeRoot: rootInfo.root,
            onSelect: selectRoot,
            onClose: closeRootMenu,
          }))
        : h('span', { className: 'dsb-ft-root', title: rootInfo.root }, rootInfo.rootName || t('Workspace')),
      h('div', { className: 'dsb-ft-actions' },
        defaultApp ? h('div', { className: 'dsb-ft-openapp' },
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm dsb-ft-openapp-btn',
            title: t('Open in {app}', { app: defaultApp.name }),
            onClick: () => openInAppTarget(defaultApp.id, '', rootInfo.root),
          }, h(OpenExternalIcon), h('span', { className: 'dsb-ft-openapp-label' }, defaultApp.name)),
          openApps.length > 1 ? h('button', {
            ref: appMenuRef,
            type: 'button',
            className: 'bt-icon-btn dsb-ft-openapp-caret',
            'aria-label': t('Open in app'),
            'aria-haspopup': 'menu',
            'aria-expanded': appMenuOpen,
            title: t('Open in app'),
            onClick: () => setAppMenuOpen(v => !v),
          }, h(ChevronDownIcon)) : null,
          h(OpenInAppMenu, {
            open: appMenuOpen && openApps.length > 1,
            anchorRef: appMenuRef,
            apps: openApps,
            defaultAppId: defaultApp.id,
            onSelect: appId => openInAppTarget(appId, '', rootInfo.root),
            onClose: closeAppMenu,
          })) : null,
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          'aria-pressed': includeHidden,
          onClick: () => {
            pendingHiddenRevealRef.current = null
            setRevealNotice('')
            setIncludeHidden(v => !v)
          },
        }, includeHidden ? t('Hide dotfiles') : t('Show hidden')),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn dsb-ft-collapse-btn',
          'aria-label': t('Collapse all'),
          title: t('Collapse all'),
          disabled: expanded.size === 0,
          onClick: collapseAll,
        }, h(CollapseAllIcon)),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn',
          'aria-label': t('Refresh'),
          title: t('Refresh'),
          onClick: () => {
            setRevealNotice('')
            void refreshTree({ silent: false, reset: false })
            if (isSearchingMode) setSearchRefreshNonce(n => n + 1)
          },
        }, h(RefreshIcon)))),
    h('div', { className: 'dsb-ft-search' },
      h('span', { className: 'dsb-ft-search-ico', 'aria-hidden': true }, h(SearchIcon)),
      h('input', {
        type: 'search',
        className: 'dsb-ft-search-input',
        value: filter,
        placeholder: t('Filter files…'),
        'aria-label': t('Filter files…'),
        onChange: (event) => {
          setRevealNotice('')
          setFilter(event.target.value)
        },
      }),
      h('button', {
        type: 'button',
        className: 'dsb-ft-gitignore-btn',
        'aria-pressed': respectGitignore,
        'aria-label': t('Use .gitignore'),
        title: respectGitignore ? t('Hiding ignored files — click to show') : t('Showing ignored files — click to hide'),
        onClick: () => setRespectGitignore(v => !v),
      }, '.gitignore'),
      isSearchingMode && searchState.searching
        ? h('button', {
          type: 'button',
          className: 'dsb-ft-search-cancel',
          onClick: () => cancelActiveSearch(true),
        }, t('Cancel'))
        : null),
    isSearchingMode && (searchState.searching || searchState.incomplete || searchState.entries.length > 0)
      ? h('div', { className: 'dsb-ft-search-status', role: 'status' },
        searchState.searching
          ? h('span', null, t('Searching…'))
          : h('span', null, searchState.entries.length === 1 ? t('1 match') : t('{count} matches', { count: searchState.entries.length })),
        searchState.incomplete
          ? h('span', { className: 'dsb-ft-search-incomplete' }, searchIncompleteMessage(searchState))
          : null)
      : null,
    revealNotice ? h('div', { className: 'dsb-rp-error dsb-ft-notice', role: 'alert' }, h('p', null, revealNotice)) : null,
    (isSearchingMode ? searchState.error : error) ? h('div', { className: 'dsb-rp-error', role: 'alert' }, h('p', null, isSearchingMode ? searchState.error : error))
      : rootInfo.missing ? h('div', { className: 'dsb-rp-empty' }, t('Workspace folder is empty'))
        : (isSearchingMode ? (searchState.searching && rows.length === 0) : (loadingDirs.has('') && rootEntries.length === 0))
          ? h('div', { className: 'dsb-rp-empty' }, isSearchingMode ? t('Searching…') : t('Loading…'))
          : rows.length === 0 ? h('div', { className: 'dsb-rp-empty' }, isSearchingMode ? t('No matching files') : t('Workspace folder is empty'))
            : h('div', { ref: listRef, className: 'dsb-ft-list', role: 'tree', 'aria-label': t('Files') },
              rows,
              !isSearchingMode && rootInfo.truncated
                ? h('button', {
                  type: 'button',
                  className: 'dsb-ft-more',
                  disabled: loadingMoreDirs.has(''),
                  onClick: () => loadMoreDir(''),
                }, loadingMoreDirs.has('')
                  ? t('Loading…')
                  : (Number.isInteger(rootInfo.total) && rootInfo.total > rootEntries.length
                    ? t('Load more ({count} remaining)', { count: rootInfo.total - rootEntries.length })
                    : t('Load more')))
                : null),
    h(FileTreeContextMenu, {
      menu,
      expanded,
      isSearchMode: isSearchingMode,
      openApps,
      defaultAppId: menuDefaultAppId,
      onOpen: openFileTarget,
      onOpenInSideApp,
      onToggleDir: toggleDir,
      onOpenSearchDir: openSearchDir,
      onReveal: (path, root) => runOpenAction(path, 'reveal', root),
      onOpenDefault: (path, root) => runOpenAction(path, 'open', root),
      onOpenInApp: openInAppTarget,
      onMentionFile: mentionFile,
      onCopyPath: (path, root) => copyPath(path, false, root),
      onCopyRelativePath: path => copyPath(path, true),
      onClose: () => setMenu(null),
    }))
}

const EMPTY_ROSTER = {}
const useNoRoster = selector => selector(EMPTY_ROSTER)

function isBotOwnChat(roster, id) {
  if (!roster || typeof id !== 'string' || id === '') return false
  if (roster.roomsById?.[id]) return false
  const bot = roster.byId?.[id]
    ?? (roster.bots ?? []).find(entry => entry.id === id || entry.sessionId === id || (entry.parts ?? []).includes(id))
  if (!bot) return false
  if (Array.isArray(bot.tasks)) {
    for (const task of bot.tasks) {
      if (task?.sessionId === id || (Array.isArray(task?.parts) && task.parts.includes(id))) return false
    }
  }
  return true
}

/**
 * Inner workspace body mounted inside unified `BotPanel`'s `.bt-panel-workspace` view.
 * Keeps `FileTree`, open `FilePreview` tabs, `WorkspaceTerminal`, and opened plugin tabs
 * mounted while their tabs stay open so expanded folders, preview state, live PTY sessions,
 * and plugin state survive switching across Details, Side chat, Browser, and workspace tabs.
 */
export function WorkspacePaneBody({ sessionId, panel, team, registry = defaultSlots, readOnly = false, visible = true, hasSubjectDetails = true, terminalFocusNonce = 0, onConsumeTerminalFocus = null, refreshNonce = 0, closeActiveTerminalRef = null }) {
  const { actions, chat: feed } = team
  const useRosterHook = typeof team?.useRoster === 'function'
    ? team.useRoster
    : (typeof team?.hooks?.useRoster === 'function' ? team.hooks.useRoster : useNoRoster)
  const folderScopeKey = useRosterHook((roster) => {
    if (!roster || !sessionId) return ''
    const room = roster.roomsById?.[sessionId]
      ?? (roster.rooms ?? []).find(entry => entry.id === sessionId || entry.sessionId === sessionId || (entry.parts ?? []).includes(sessionId))
    if (room) {
      if (room.workDir) return JSON.stringify([room.workDir, room.extraDirs ?? []])
      const memberScopes = Array.isArray(room.members)
        ? room.members.map((memberId) => {
            const member = roster.byId?.[memberId]
            return [memberId, member?.workDir ?? '', member?.extraDirs ?? []]
          })
        : []
      return JSON.stringify(['', room.extraDirs ?? [], room.memberDirs ?? {}, memberScopes])
    }
    const bot = roster.byId?.[sessionId]
      ?? (roster.bots ?? []).find(entry => entry.id === sessionId || entry.sessionId === sessionId || (entry.parts ?? []).includes(sessionId))
    if (bot) return JSON.stringify([bot.workDir ?? '', bot.extraDirs ?? []])
    return ''
  })
  const rosterSnap = useRosterHook(roster => roster)
  const isBotChat = isBotOwnChat(rosterSnap, sessionId)
  const [selectedRoot, setSelectedRoot] = useState('')
  const [workspaceRoots, setWorkspaceRoots] = useState([])
  const [fileStates, setFileStates] = useState({})
  const fileStatesRef = useRef(fileStates)
  fileStatesRef.current = fileStates
  const [autoRefresh, setAutoRefresh] = useState(readSavedAutoRefresh)
  const [mountedPluginIds, setMountedPluginIds] = useState(() => new Set())
  const [previewOpenApps, setPreviewOpenApps] = useState([])
  const [previewDefaultAppId, setPreviewDefaultAppId] = useState(null)
  const [fileTreeRefreshNonce, setFileTreeRefreshNonce] = useState(0)
  const pluginEntries = useSlotEntries(registry, RIGHT_PANE_TAB_SLOT)
  const fileReqsRef = useRef(new Map())
  const loadedKeysRef = useRef(new Map())
  const autoRefreshRef = useRef(autoRefresh)
  autoRefreshRef.current = autoRefresh
  const previewWatchRootRef = useRef('')
  const prevRefreshNonceRef = useRef(refreshNonce)

  useEffect(() => {
    setSelectedRoot('')
    setWorkspaceRoots([])
  }, [sessionId])

  const openIds = useMemo(() => openTabIds(panel), [panel])
  const openSet = useMemo(() => new Set(openIds), [openIds])
  const previewEntries = useMemo(() => resolveOpenPreviews(panel), [panel])
  const previewEntriesRef = useRef(previewEntries)
  previewEntriesRef.current = previewEntries
  const changes = panel?.changes ?? null
  const terminalNonce = panel?.terminalNonce ?? 0

  const hasFiles = openSet.has('files')
  const hasChanges = openSet.has('changes') && Boolean(changes)
  const hasTerminal = openSet.has('terminal')

  // Keep workspace roots synced for Terminal even when the Files tab is not mounted.
  useEffect(() => {
    if (!sessionId || hasFiles || !hasTerminal) return undefined
    let alive = true
    void call('workspace-list', { sessionId, path: '' })
      .then((res) => {
        if (!alive) return
        const nextRoots = Array.isArray(res?.roots) && res.roots.length > 0
          ? res.roots
          : (res?.root ? [{ path: res.root, name: res.rootName || res.root, primary: true }] : [])
        setWorkspaceRoots(nextRoots)
        setSelectedRoot(cur => (cur && !nextRoots.some(entry => entry.path === cur) ? '' : cur))
      })
      .catch(() => {})
    return () => { alive = false }
  }, [sessionId, hasFiles, hasTerminal, folderScopeKey])

  const pluginTabs = useMemo(
    () => resolvePluginTabs(pluginEntries).filter(plugin => !plugin.teamOnly || hasSubjectDetails),
    [pluginEntries, hasSubjectDetails],
  )
  const pluginById = useMemo(() => new Map(pluginTabs.map(tab => [tab.id, tab])), [pluginTabs])
  const rawTab = panel?.tab ?? openIds[0] ?? null
  const activePreview = previewEntries.find(entry => entry.id === rawTab) ?? null
  const isEligibleTab = (id) => {
    if (id === 'files') return hasFiles
    if (id === 'changes') return hasChanges
    if (id === 'terminal') return hasTerminal
    if (isPreviewTabId(id)) return previewEntries.some(e => e.id === id)
    if (typeof id === 'string' && id.startsWith('plugin:')) return pluginById.has(id)
    return false
  }
  const activeTab = isEligibleTab(rawTab)
    ? rawTab
    : (isPreviewTabId(rawTab) && hasFiles
      ? 'files'
      : openIds.find(isEligibleTab) ?? null)
  const activePlugin = pluginById.get(activeTab) ?? null
  const selectedFilePath = activePreview?.path ?? panel?.file ?? null

  const openWorkspaceFile = useCallback((path) => {
    actions.openFile?.(path)
  }, [actions])
  const openFileInSideApp = useCallback((appId, filePath, root, targetSessionId = sessionId) => {
    if (!targetSessionId || typeof actions?.openSideApp !== 'function') return
    void call('side-app-open', {
      app: appId,
      sessionId: targetSessionId,
      path: filePath,
      ...(typeof root === 'string' && root !== '' ? { root } : {}),
    }).then((answer) => {
      const file = answer?.file
      if (!file) throw new Error('Could not open this file.')
      return actions.openSideApp(targetSessionId, {
        v: 1,
        app: file.app,
        sessionId: targetSessionId,
        workspaceTag: file.workspaceTag,
        displayPath: file.displayPath,
      })
    }).catch((failure) => {
      actions?.reportError?.(failure, 'side-app-open')
    })
  }, [sessionId, actions])
  const canOpenSideApp = isBotChat && typeof actions?.openSideApp === 'function'
  const revealWorkspaceFolder = useCallback((target) => {
    actions.revealFolder?.(target)
  }, [actions])
  const consumeAutoOpenNonce = useCallback((nonce) => {
    actions.consumeTerminalNonce?.(nonce)
  }, [actions])

  const runPreviewOpenAction = useCallback((entry, state, action) => {
    const effectiveSessionId = entry.sessionId ?? sessionId
    const entryRoot = state?.data?.root || entry.root || undefined
    const targetPath = state?.data?.path || entry.path
    void call('workspace-open', {
      sessionId: effectiveSessionId,
      path: targetPath,
      action,
      ...(entry.botId ? { botId: entry.botId } : {}),
      ...(entryRoot ? { root: entryRoot, expectedRoot: entryRoot } : {}),
    }).catch((failure) => {
      actions?.reportError?.(failure, 'workspace-open')
    })
  }, [sessionId, actions])

  const openPreviewInApp = useCallback((appId, entry, state) => {
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    const entryRoot = state?.data?.root || entry.root || ''
    const targetPath = state?.data?.path || entry.path
    if (!bridge || typeof bridge.open !== 'function' || !entryRoot) {
      runPreviewOpenAction(entry, state, 'open')
      return
    }
    const effectiveSessionId = entry.sessionId ?? sessionId
    void bridge.open(appId, {
      sessionId: effectiveSessionId ?? '',
      ...(entry.botId ? { botId: entry.botId } : {}),
      path: targetPath,
      dirPath: '',
      expectedRoot: entryRoot,
    }).then((res) => {
      const nextDefault = typeof res?.defaultId === 'string' ? res.defaultId : appId
      setPreviewDefaultAppId(nextDefault)
    }).catch((failure) => {
      actions?.reportError?.(failure, 'open-in-app')
    })
  }, [sessionId, actions, runPreviewOpenAction])

  const readArchiveEntry = useCallback((entry, state, archiveEntryPath) => {
    const effectiveSessionId = entry.sessionId ?? sessionId
    const entryRoot = state?.data?.root || entry.root || undefined
    return call('workspace-read', {
      sessionId: effectiveSessionId,
      path: state?.data?.path || entry.path,
      archiveEntry: archiveEntryPath,
      ...(entry.botId ? { botId: entry.botId } : {}),
      ...(entryRoot ? { root: entryRoot, expectedRoot: entryRoot } : {}),
    })
  }, [sessionId])

  const loadMorePreviewEntry = useCallback((entry) => {
    const prev = fileStatesRef.current[entry.id]
    if (!prev?.data || prev.loadingMore || (!prev.data.hasMore && !prev.data.truncated)) return
    const reqId = fileReqsRef.current.get(entry.id) ?? 0
    const effectiveSessionId = entry.sessionId ?? sessionId
    const entryRoot = prev.data.root || entry.root || undefined
    const nextOffset = Number.isSafeInteger(prev.data.nextOffset)
      ? prev.data.nextOffset
      : (typeof TextEncoder === 'function' ? new TextEncoder().encode(prev.data.text ?? '').length : String(prev.data.text ?? '').length)
    setFileStates(current => (current[entry.id]
      ? { ...current, [entry.id]: { ...current[entry.id], loadingMore: true } }
      : current))
    void call('workspace-read', {
      sessionId: effectiveSessionId,
      path: prev.data.path || entry.path,
      offset: nextOffset,
      byteLimit: PREVIEW_CHUNK_BYTES,
      ...(prev.data.encoding ? { encoding: prev.data.encoding } : {}),
      ...(entry.botId ? { botId: entry.botId } : {}),
      ...(entryRoot ? { root: entryRoot, expectedRoot: entryRoot } : {}),
    })
      .then((res) => {
        if (fileReqsRef.current.get(entry.id) !== reqId) return
        setFileStates((current) => {
          const cur = current[entry.id]
          if (!cur?.data) return current
          const appendedText = typeof res?.text === 'string' ? `${cur.data.text ?? ''}${res.text}` : (cur.data.text ?? '')
          return {
            ...current,
            [entry.id]: {
              ...cur,
              loadingMore: false,
              data: {
                ...cur.data,
                text: appendedText,
                truncated: res?.truncated === true,
                hasMore: res?.hasMore === true,
                nextOffset: Number.isSafeInteger(res?.nextOffset) ? res.nextOffset : cur.data.nextOffset,
                totalBytes: Number.isSafeInteger(res?.totalBytes) ? res.totalBytes : cur.data.totalBytes,
              },
            },
          }
        })
      })
      .catch((failure) => {
        if (fileReqsRef.current.get(entry.id) !== reqId) return
        setFileStates(current => (current[entry.id]
          ? { ...current, [entry.id]: { ...current[entry.id], loadingMore: false } }
          : current))
        actions?.reportError?.(failure, 'workspace-read')
      })
  }, [sessionId, actions])

  const toggleAutoRefresh = useCallback(() => {
    setAutoRefresh((cur) => {
      const next = !cur
      writeSavedAutoRefresh(next)
      return next
    })
  }, [])

  const loadPreviewEntry = useCallback((entry, { silent = false, retry = false } = {}) => {
    const reqId = (fileReqsRef.current.get(entry.id) ?? 0) + 1
    fileReqsRef.current.set(entry.id, reqId)
    const effectiveSessionId = entry.sessionId ?? sessionId
    const entryKey = entry.virtual
      ? `virtual:${entry.id}:${entry.path}:${entry.text?.length ?? 0}`
      : `${effectiveSessionId ?? ''}:${entry.botId ?? ''}:${entry.root ?? ''}:${entry.path}`
    loadedKeysRef.current.set(entry.id, entryKey)
    if (entry.virtual) {
      const content = typeof entry.text === 'string' ? entry.text : ''
      setFileStates(current => ({
        ...current,
        [entry.id]: {
          key: entryKey,
          path: entry.path,
          data: {
            kind: entry.kind || 'markdown',
            path: entry.path,
            name: entry.path,
            text: content,
            size: content.length,
          },
          loading: false,
          error: '',
          updated: false,
        },
      }))
      return
    }
    if (!silent) {
      setFileStates(current => ({
        ...current,
        [entry.id]: {
          key: entryKey,
          path: entry.path,
          data: current[entry.id]?.path === entry.path ? current[entry.id].data : null,
          loading: true,
          error: '',
          updated: false,
        },
      }))
    }
    const expectedRoot = !retry && entry.root ? entry.root : undefined
    const requestedRoot = entry.root || undefined
    return call('workspace-read', {
      sessionId: effectiveSessionId,
      path: entry.path,
      ...(entry.botId ? { botId: entry.botId } : {}),
      ...(requestedRoot ? { root: requestedRoot } : {}),
      ...(expectedRoot ? { expectedRoot } : {}),
    })
      .then((res) => {
        if (fileReqsRef.current.get(entry.id) !== reqId) return
        if (res?.kind === 'dir') {
          if (res.outsideWorkspace) {
            const targetPath = res.path ?? entry.path
            actions.closeWorkspaceTab?.(entry.id)
            void call('workspace-open', {
              sessionId: effectiveSessionId,
              path: targetPath,
              action: 'reveal',
              ...(entry.botId ? { botId: entry.botId } : {}),
            }).catch((err) => {
              actions.notice?.(hostText(err?.message ?? String(err)))
            })
            return
          }
          const revealPath = res.root
            ? (res.path ? `${res.root.replace(/[\\/]+$/, '')}/${res.path}` : res.root)
            : (res.path ?? entry.path)
          actions.revealFolder?.({ path: revealPath, sessionId: effectiveSessionId })
          actions.closeWorkspaceTab?.(entry.id)
          return
        }
        setFileStates((current) => {
          const prev = current[entry.id]
          const isUnchangedMedia = silent
            && prev?.data
            && (prev.data.kind === 'video' || prev.data.kind === 'audio')
            && prev.data.kind === res?.kind
            && prev.data.mediaUrl === res?.mediaUrl
            && prev.data.size === res?.size
            && prev.data.mtimeMs === res?.mtimeMs
          return {
            ...current,
            [entry.id]: {
              key: entryKey,
              path: entry.path,
              data: isUnchangedMedia ? prev.data : res,
              loading: false,
              error: '',
              updated: false,
            },
          }
        })
      })
      .catch((failure) => {
        if (fileReqsRef.current.get(entry.id) !== reqId) return
        if (failure?.code === 'bot/refused' && entry.fallback !== null) {
          void Promise.resolve().then(() => entry.fallback()).catch(() => {
            actions.notice?.(t('Could not save this file'))
          })
          actions.closeWorkspaceTab?.(entry.id)
          return
        }
        // Treat all structured `bot/refused` errors as permanent permission/scope refusals
        // (hiding Retry / Show in folder / Open in app), except transient Host shutdown.
        const isTransientRefusal = failure?.message === 'Host is shutting down'
          || failure?.message === hostText('Host is shutting down')
        const refusedFence = failure?.code === 'bot/refused' && !isTransientRefusal
        setFileStates(current => ({
          ...current,
          [entry.id]: {
            key: entryKey,
            path: entry.path,
            data: (silent && failure?.code !== 'bot/refused') ? (current[entry.id]?.data ?? null) : null,
            loading: false,
            error: hostText(failure?.message ?? String(failure)),
            outsideWorkspace: refusedFence,
            updated: false,
          },
        }))
      })
  }, [sessionId, actions])
  const loadPreviewEntryRef = useRef(loadPreviewEntry)
  loadPreviewEntryRef.current = loadPreviewEntry

  // Load newly opened or changed preview tabs, and prune closed preview tab state.
  useEffect(() => {
    const activeIds = new Set(previewEntries.map(entry => entry.id))
    for (const id of [...loadedKeysRef.current.keys()]) {
      if (!activeIds.has(id)) {
        loadedKeysRef.current.delete(id)
        fileReqsRef.current.delete(id)
      }
    }
    setFileStates((current) => {
      const keys = Object.keys(current)
      if (keys.every(id => activeIds.has(id))) return current
      const next = {}
      for (const id of keys) if (activeIds.has(id)) next[id] = current[id]
      return next
    })
    for (const entry of previewEntries) {
      const effectiveSessionId = entry.sessionId ?? sessionId
      const entryKey = entry.virtual
        ? `virtual:${entry.id}:${entry.path}:${entry.text?.length ?? 0}`
        : `${effectiveSessionId ?? ''}:${entry.botId ?? ''}:${entry.root ?? ''}:${entry.path}`
      if (loadedKeysRef.current.get(entry.id) !== entryKey) {
        loadPreviewEntry(entry, { silent: false, retry: false })
      }
    }
  }, [previewEntries, sessionId, loadPreviewEntry])

  // Re-check errored, outside-workspace, and absolute/rooted preview tabs when the
  // active Bot or group updates its working folder or extra folders so files entering
  // or leaving the workspace immediately update their outsideWorkspace status and watch state.
  const prevPreviewScopeRef = useRef({ sessionId, folderScopeKey })
  useEffect(() => {
    const prev = prevPreviewScopeRef.current
    prevPreviewScopeRef.current = { sessionId, folderScopeKey }
    if (prev.sessionId !== sessionId || prev.folderScopeKey === folderScopeKey) return
    for (const entry of previewEntriesRef.current) {
      if (entry.virtual) continue
      const cur = fileStatesRef.current[entry.id]
      if (cur?.error) {
        loadPreviewEntryRef.current(entry, { silent: false, retry: true })
      } else if (cur?.data?.outsideWorkspace === true || isAbsoluteFsPath(entry.path) || Boolean(entry.root)) {
        loadPreviewEntryRef.current(entry, { silent: true, retry: true })
      }
    }
  }, [sessionId, folderScopeKey])

  // Watch the active preview tab's workspace so external edits show "Updated · Reload"
  // or auto-refresh silently when enabled, even if the Files tab is hidden or closed.
  const activePreviewId = activePreview?.id ?? null
  const activePreviewPath = activePreview?.path ?? ''
  const activePreviewVirtual = activePreview?.virtual === true
  const activePreviewState = activePreviewId ? fileStates[activePreviewId] : null
  const activePreviewSessionId = activePreview?.sessionId ?? sessionId
  const activePreviewBotId = activePreview?.botId ?? ''
  const activePreviewRoot = activePreviewState?.data?.root || activePreview?.root || ''
  const activePreviewOutside = activePreviewState?.data?.outsideWorkspace === true || activePreviewState?.outsideWorkspace === true
  const activePreviewAwaitingUnrootedAbs = !activePreviewState?.data && !activePreviewRoot && isAbsoluteFsPath(activePreviewPath)
  const activePreviewRelPath = activePreview
    ? resolvePreviewRelPath(activePreview, activePreviewState, activePreviewRoot)
    : ''
  const activePreviewWatchParent = parentRelDir(activePreviewRelPath)
  useEffect(() => {
    if (!visible || !activePreviewId || !activePreviewPath || activePreviewVirtual || activePreviewOutside || activePreviewAwaitingUnrootedAbs) return undefined
    let alive = true
    let watchId = null
    let watchReq = 0
    const dirs = activePreviewWatchParent ? [activePreviewWatchParent] : []

    const previewDataChanged = (prev, next) => {
      if (!prev || !next) return Boolean(prev || next)
      if (prev.kind !== next.kind || prev.size !== next.size || prev.truncated !== next.truncated) return true
      if (Number.isFinite(prev.mtimeMs) && Number.isFinite(next.mtimeMs) && prev.mtimeMs !== next.mtimeMs) return true
      if (typeof prev.text === 'string' || typeof next.text === 'string') return prev.text !== next.text
      if (typeof prev.base64 === 'string' || typeof next.base64 === 'string') return prev.base64 !== next.base64
      if (prev.sheets || next.sheets) return JSON.stringify(prev.sheets) !== JSON.stringify(next.sheets)
      return false
    }

    const registerWatch = () => {
      const req = ++watchReq
      const prevWatchId = watchId
      watchId = null
      if (prevWatchId) void call('workspace-unwatch', { watchId: prevWatchId }).catch(() => {})
      void call('workspace-watch', {
        sessionId: activePreviewSessionId,
        dirs,
        ...(activePreviewBotId ? { botId: activePreviewBotId } : {}),
        ...(activePreviewRoot ? { root: activePreviewRoot, expectedRoot: activePreviewRoot } : {}),
      })
        .then((res) => {
          if (!alive || req !== watchReq) {
            if (res?.watchId) void call('workspace-unwatch', { watchId: res.watchId }).catch(() => {})
            return
          }
          watchId = res?.watchId ?? null
          previewWatchRootRef.current = res?.root ?? activePreviewRoot ?? ''
        })
        .catch(() => {})
    }
    registerWatch()

    const checkPreviewAfterReconnect = () => {
      const entry = previewEntriesRef.current.find(item => item.id === activePreviewId)
      if (!entry) return
      if (autoRefreshRef.current) {
        loadPreviewEntryRef.current(entry, { silent: true, retry: true })
        return
      }
      const prevState = fileStatesRef.current[entry.id]
      if (!prevState?.data || prevState.updated) return
      const effectiveSessionId = entry.sessionId ?? sessionId
      const entryRoot = prevState.data?.root || entry.root || ''
      void call('workspace-read', {
        sessionId: effectiveSessionId,
        path: entry.path,
        ...(entry.botId ? { botId: entry.botId } : {}),
        ...(entryRoot ? { root: entryRoot } : {}),
      })
        .then((res) => {
          if (!alive) return
          const latest = fileStatesRef.current[entry.id]
          if (!latest?.data || latest.updated) return
          if (previewDataChanged(latest.data, res)) {
            setFileStates((current) => {
              const prev = current[entry.id]
              if (!prev || prev.updated) return current
              return { ...current, [entry.id]: { ...prev, updated: true } }
            })
          }
        })
        .catch(() => {
          if (!alive) return
          setFileStates((current) => {
            const prev = current[entry.id]
            if (!prev || prev.updated) return current
            return { ...current, [entry.id]: { ...prev, updated: true } }
          })
        })
    }

    const off = typeof feed?.on === 'function'
      ? feed.on((event, data) => {
        if (!alive) return
        if (event === 'hello') {
          if (data?.resumed !== true) {
            registerWatch()
            checkPreviewAfterReconnect()
          }
          return
        }
        if (event !== 'workspace-changed') return
        const entries = previewEntriesRef.current
        const states = fileStatesRef.current
        for (const entry of entries) {
          if (!previewMatchesChange(entry, data, previewWatchRootRef.current, states[entry.id])) continue
          if (autoRefreshRef.current) {
            loadPreviewEntryRef.current(entry, { silent: true, retry: true })
          } else {
            setFileStates((current) => {
              const prev = current[entry.id]
              if (!prev || prev.updated) return current
              return { ...current, [entry.id]: { ...prev, updated: true } }
            })
          }
        }
      })
      : () => {}

    return () => {
      alive = false
      watchReq += 1
      off()
      if (watchId) void call('workspace-unwatch', { watchId }).catch(() => {})
    }
  }, [visible, activePreviewId, activePreviewPath, activePreviewVirtual, activePreviewOutside, activePreviewAwaitingUnrootedAbs, activePreviewWatchParent, activePreviewSessionId, activePreviewBotId, activePreviewRoot, sessionId, feed])

  // Lazily mount plugin tabs only once opened/activated, keep them mounted while open,
  // and unmount them as soon as their tab is closed or unregistered.
  useEffect(() => {
    setMountedPluginIds((current) => {
      let changed = false
      const next = new Set()
      for (const id of current) {
        if (openSet.has(id) && pluginById.has(id)) next.add(id)
        else changed = true
      }
      if (activePlugin && openSet.has(activePlugin.id) && !next.has(activePlugin.id)) {
        next.add(activePlugin.id)
        changed = true
      }
      return changed ? next : current
    })
  }, [activePlugin, openSet, pluginById])

  const mountedPlugins = useMemo(() => {
    const out = []
    const seen = new Set()
    for (const id of mountedPluginIds) {
      const plugin = pluginById.get(id)
      if (plugin && openSet.has(id) && !seen.has(id)) {
        seen.add(id)
        out.push(plugin)
      }
    }
    if (activePlugin && openSet.has(activePlugin.id) && !seen.has(activePlugin.id)) {
      out.push(activePlugin)
    }
    return out
  }, [mountedPluginIds, pluginById, openSet, activePlugin])

  // Notify terminal layout whenever the terminal pane becomes visible again after hiding.
  useEffect(() => {
    if (!visible || !hasTerminal || activeTab !== 'terminal') return undefined
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof Event !== 'function') return undefined
    const fire = () => { window.dispatchEvent(new Event('resize')) }
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(fire)
      return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf) }
    }
    fire()
    return undefined
  }, [visible, hasTerminal, activeTab])

  // Load installed editors/apps for the active preview tab when the Electron bridge is available.
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
    if (!bridge || typeof bridge.list !== 'function' || !activePreview || !activePreviewRoot) {
      setPreviewOpenApps([])
      setPreviewDefaultAppId(null)
      return undefined
    }
    let alive = true
    const dirRel = parentRelDir(activePreviewRelPath)
    void bridge.list({
      sessionId: activePreviewSessionId ?? '',
      ...(activePreviewBotId ? { botId: activePreviewBotId } : {}),
      path: dirRel,
      expectedRoot: activePreviewRoot,
    }).then((res) => {
      if (!alive) return
      setPreviewOpenApps(Array.isArray(res?.apps) ? res.apps : [])
      setPreviewDefaultAppId(typeof res?.defaultId === 'string' ? res.defaultId : null)
    }).catch(() => {})
    return () => { alive = false }
  }, [activePreviewId, activePreviewRelPath, activePreviewRoot, activePreviewSessionId, activePreviewBotId])

  // Handle Mod+R refresh requests dispatched while focus is inside the right panel.
  useEffect(() => {
    if (refreshNonce === prevRefreshNonceRef.current) return
    prevRefreshNonceRef.current = refreshNonce
    if (!visible) return
    if (activePreview) {
      loadPreviewEntryRef.current(activePreview, { silent: true, retry: true })
    } else if (activeTab === 'files') {
      setFileTreeRefreshNonce(n => n + 1)
    }
  }, [refreshNonce, visible, activePreview, activeTab])

  if (!panel && mountedPlugins.length === 0) return null

  return h('div', { className: 'dsb-ws-body' },
    hasFiles
      ? h('div', { className: 'dsb-ws-pane', hidden: !visible || activeTab !== 'files' },
        h(FileTree, {
          sessionId,
          feed,
          actions,
          selectedPath: selectedFilePath,
          revealDir: panel?.revealDir ?? null,
          revealNonce: panel?.revealNonce ?? 0,
          refreshNonce: fileTreeRefreshNonce,
          onOpenFile: openWorkspaceFile,
          onOpenInSideApp: canOpenSideApp ? openFileInSideApp : null,
          active: visible && activeTab === 'files',
          activeRoot: selectedRoot,
          folderScopeKey,
          onActiveRootChange: setSelectedRoot,
          onRootsChange: setWorkspaceRoots,
        }))
      : null,
    previewEntries.map((entry) => {
      const state = fileStates[entry.id] ?? { data: null, loading: true, error: '', updated: false }
      const entrySessionId = entry.sessionId ?? sessionId
      const entryCanSideApp = typeof actions?.openSideApp === 'function' && isBotOwnChat(rosterSnap, entrySessionId)
      const previewPath = state.data?.path || entry.path
      const previewRoot = state.data?.root || entry.root || ''
      const isOutsideFile = state.data?.outsideWorkspace === true
      const isFenceError = state.outsideWorkspace === true
      const matchedSideApp = entryCanSideApp && !entry.virtual && !isFenceError && !isOutsideFile ? fileAppForPath(previewPath) : undefined
      const sideAppSpec = matchedSideApp
        ? { id: matchedSideApp.id, title: matchedSideApp.title ?? matchedSideApp.id, icon: sideAppIconOf(matchedSideApp) }
        : null
      return h('div', {
        key: entry.id,
        className: 'dsb-ws-pane',
        'data-preview-tab': entry.id,
        hidden: !visible || activeTab !== entry.id,
      },
      h(FilePreview, {
        sessionId: entrySessionId,
        botId: entry.botId ?? null,
        requestedPath: entry.path,
        file: state.data,
        line: entry.line ?? null,
        endLine: entry.endLine ?? null,
        lineNonce: entry.lineNonce ?? 0,
        loading: state.loading,
        loadingMore: state.loadingMore === true,
        error: state.error,
        updated: state.updated === true,
        onReload: entry.virtual ? null : () => loadPreviewEntry(entry, { silent: true, retry: true }),
        onLoadMore: entry.virtual ? null : () => loadMorePreviewEntry(entry),
        autoRefresh,
        onToggleAutoRefresh: entry.virtual || isOutsideFile ? null : toggleAutoRefresh,
        onRetry: entry.virtual || isFenceError ? null : () => loadPreviewEntry(entry, { silent: false, retry: true }),
        onOpenFile: openWorkspaceFile,
        onRevealFolder: revealWorkspaceFolder,
        onReadArchiveEntry: entry.virtual || isFenceError ? null : (archiveEntryPath => readArchiveEntry(entry, state, archiveEntryPath)),
        sideApp: sideAppSpec,
        onOpenInSideApp: sideAppSpec ? () => openFileInSideApp(sideAppSpec.id, previewPath, previewRoot, entrySessionId) : null,
        onOpenInDefaultApp: entry.virtual || isFenceError || isOutsideFile ? null : () => runPreviewOpenAction(entry, state, 'open'),
        onRevealInFolder: entry.virtual || isFenceError ? null : () => runPreviewOpenAction(entry, state, 'reveal'),
        openApps: !entry.virtual && !isOutsideFile && entry.id === activePreviewId ? previewOpenApps : [],
        defaultAppId: !entry.virtual && !isOutsideFile && entry.id === activePreviewId ? previewDefaultAppId : null,
        onOpenInApp: entry.virtual || isFenceError || isOutsideFile ? null : (appId => openPreviewInApp(appId, entry, state)),
      }))
    }),
    hasChanges
      ? h('div', { className: 'dsb-ws-pane', hidden: !visible || activeTab !== 'changes' },
        h(ChangesReview, {
          changes,
          initialFileIndex: changes?.initialFileIndex,
          initialPath: changes?.initialPath,
          onOpenFile: openWorkspaceFile,
        }))
      : null,
    hasTerminal
      ? h('div', { className: 'dsb-ws-pane', hidden: !visible || activeTab !== 'terminal' },
        h(SlotErrorBoundary, {
          slotName: 'workspace:terminal',
          resetKey: `terminal:${sessionId ?? ''}`,
          onError: () => { WorkspaceTerminal.reset?.() },
        },
        h(Suspense, { fallback: h('div', { className: 'dsb-rp-empty', role: 'status' }, t('Loading…')) },
          h(WorkspaceTerminal, {
            sessionId,
            feed,
            readOnly,
            roots: workspaceRoots,
            activeRoot: selectedRoot,
            autoOpenNonce: terminalNonce,
            onConsumeAutoOpenNonce: consumeAutoOpenNonce,
            active: visible && activeTab === 'terminal',
            focusNonce: terminalFocusNonce,
            onConsumeFocusNonce: onConsumeTerminalFocus,
            closeActiveRef: closeActiveTerminalRef,
          }))))
      : null,
    mountedPlugins.map((plugin) => {
      const isVisible = visible && activeTab === plugin.id
      return h('div', {
        key: plugin.id,
        className: 'dsb-ws-pane',
        'data-plugin-tab': plugin.id,
        hidden: !isVisible,
      },
      h(SlotErrorBoundary, {
        slotName: `${RIGHT_PANE_TAB_SLOT}:${plugin.slotId}`,
        resetKey: `${plugin.id}:${sessionId ?? ''}`,
        pluginId: plugin.pluginId,
        runtime: plugin.runtime,
        onRetry: (typeof plugin.component?.reset === 'function' || typeof plugin.onRetry === 'function')
          ? () => {
            plugin.component?.reset?.()
            plugin.onRetry?.()
          }
          : undefined,
      },
      h(SlotComponent, {
        entry: plugin.entry ?? { component: plugin.component, pluginId: plugin.pluginId },
        owner: { sessionId, team, actions, visible: isVisible, active: isVisible },
        registry,
      })))
    }))
}

export function RightPanel(props) {
  return h(WorkspacePaneBody, props)
}
